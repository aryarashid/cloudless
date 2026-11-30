import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { constants as fsConstants, createWriteStream, type WriteStream } from "node:fs";
import { access, chmod, mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import net from "node:net";
import { effectiveContextLength } from "../hardware/profiler.js";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { promisify } from "node:util";
import type { HardwareProfile, HardwareTier, RuntimeSource } from "@cloudless/shared";
import type {
  CloudlessPaths,
  ILlamaRuntime,
  StreamChunk,
  StreamCompletionOptions,
  StreamCompletionResult,
} from "../engineTypes.js";

const execFileAsync = promisify(execFile);
const USER_AGENT = "Cloudless/1.0 (local runtime installer)";
const RELEASES_API = "https://api.github.com/repos/ggml-org/llama.cpp/releases?per_page=15";
/** Known-good build, used only when the GitHub API is unreachable or rate limited. */
const FALLBACK_TAG = "b12847";
const HEALTH_TIMEOUT_MS = 5 * 60 * 1000;
const STOP_GRACE_MS = 3000;
const LOG_ROTATE_BYTES = 5 * 1024 * 1024;

/* ------------------------------------------------------------------------ */
/* <think> tag stream parser                                                */
/* ------------------------------------------------------------------------ */

const OPEN_TAG = "<think>";
const CLOSE_TAG = "</think>";

/**
 * Splits streamed text into reasoning and content. Tags may be cut at any
 * token boundary (`<thi` + `nk>`), so a possible tag prefix at the end of a
 * chunk is held back until the next chunk decides it.
 */
export class ThinkStreamParser {
  private buffer = "";
  private inThink = false;

  get isThinking(): boolean {
    return this.inThink;
  }

  push(chunk: string): StreamChunk[] {
    const out: StreamChunk[] = [];
    let text = this.buffer + chunk;
    this.buffer = "";

    for (;;) {
      if (this.inThink) {
        const idx = text.indexOf(CLOSE_TAG);
        if (idx === -1) break;
        this.emit(out, "reasoning", text.slice(0, idx));
        text = text.slice(idx + CLOSE_TAG.length);
        this.inThink = false;
        continue;
      }
      const openIdx = text.indexOf(OPEN_TAG);
      const closeIdx = text.indexOf(CLOSE_TAG);
      if (openIdx === -1 && closeIdx === -1) break;
      if (closeIdx !== -1 && (openIdx === -1 || closeIdx < openIdx)) {
        // Stray closing tag outside a block: drop the tag, keep the text.
        this.emit(out, "content", text.slice(0, closeIdx));
        text = text.slice(closeIdx + CLOSE_TAG.length);
        continue;
      }
      this.emit(out, "content", text.slice(0, openIdx));
      text = text.slice(openIdx + OPEN_TAG.length);
      this.inThink = true;
    }

    const hold = this.partialTagLength(text);
    this.emit(out, this.inThink ? "reasoning" : "content", text.slice(0, text.length - hold));
    this.buffer = text.slice(text.length - hold);
    return out;
  }

  /** Releases anything held back. An unclosed block stays reasoning. */
  flush(): StreamChunk[] {
    const out: StreamChunk[] = [];
    this.emit(out, this.inThink ? "reasoning" : "content", this.buffer);
    this.buffer = "";
    return out;
  }

  reset(): void {
    this.buffer = "";
    this.inThink = false;
  }

  private partialTagLength(text: string): number {
    const tags = this.inThink ? [CLOSE_TAG] : [OPEN_TAG, CLOSE_TAG];
    let best = 0;
    for (const tag of tags) {
      for (let k = Math.min(tag.length - 1, text.length); k > best; k -= 1) {
        if (text.endsWith(tag.slice(0, k))) {
          best = k;
          break;
        }
      }
    }
    return best;
  }

  private emit(out: StreamChunk[], type: StreamChunk["type"], delta: string): void {
    if (!delta) return;
    const last = out[out.length - 1];
    if (last && last.type === type) last.delta += delta;
    else out.push({ type, delta });
  }
}

/* ------------------------------------------------------------------------ */
/* Helpers                                                                  */
/* ------------------------------------------------------------------------ */

/**
 * Host RAM for llama-server's prompt cache. With one slot, this is what keeps a
 * conversation's prefix warm across title requests and chat switches
 * (measured: 2813 of 2843 prompt tokens reused vs 3 with the cache off).
 * The server default is 8 GiB, too much for an 8 GB laptop.
 */
const PROMPT_CACHE_MIB_BY_TIER: Record<HardwareTier, number> = {
  compact: 512,
  standard: 1024,
  performance: 2048,
  workstation: 4096,
};

/** Optional llama-server flags, probed per binary so a system or newer build never fails on an unknown flag. */
interface RuntimeFeatures {
  flashAttnMode: boolean;
  parallel: boolean;
  cacheReuse: boolean;
  cacheRam: boolean;
  noUiFlag: "--no-ui" | "--no-webui" | null;
  apiKey: boolean;
}

async function probeRuntimeFeatures(binary: string): Promise<RuntimeFeatures> {
  let text = "";
  try {
    const { stdout, stderr } = await execFileAsync(binary, ["--help"], {
      cwd: path.dirname(binary),
      timeout: 15_000,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
    });
    text = `${stdout}\n${stderr}`;
  } catch (error) {
    // Some builds exit non-zero after printing help.
    const failed = error as { stdout?: string; stderr?: string };
    text = `${failed.stdout ?? ""}\n${failed.stderr ?? ""}`;
  }
  const has = (flag: string) =>
    new RegExp(`(^|[\\s,])${flag.replace(/[-]/g, "\\-")}(?=[\\s,=]|$)`, "m").test(text);
  return {
    // Older builds take a bare boolean `-fa`; only pass `on` when the help says so.
    flashAttnMode: /--flash-attn\s+\[on\|off\|auto\]/.test(text),
    parallel: has("--parallel"),
    cacheReuse: has("--cache-reuse"),
    cacheRam: has("--cache-ram"),
    noUiFlag: has("--no-ui") ? "--no-ui" : has("--no-webui") ? "--no-webui" : null,
    apiKey: has("--api-key"),
  };
}

async function isExecutable(filePath: string): Promise<boolean> {
  try {
    const info = await stat(filePath);
    if (!info.isFile()) return false;
    if (process.platform === "win32") return true;
    await access(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => (port ? resolve(port) : reject(new Error("No free port"))));
    });
  });
}

function releaseAssetSuffix(platform: NodeJS.Platform, arch: string): string | null {
  if (platform === "darwin") return arch === "arm64" ? "macos-arm64.tar.gz" : "macos-x64.tar.gz";
  if (platform === "linux") {
    if (arch === "x64") return "ubuntu-x64.tar.gz";
    if (arch === "arm64") return "ubuntu-arm64.tar.gz";
    return null;
  }
  if (platform === "win32") {
    if (arch === "x64") return "win-cpu-x64.zip";
    if (arch === "arm64") return "win-cpu-arm64.zip";
    return null;
  }
  return null;
}

async function findFileRecursive(dir: string, name: string, depth = 4): Promise<string | null> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const entry of entries) {
    if (entry.isFile() && entry.name === name) return path.join(dir, entry.name);
  }
  if (depth <= 0) return null;
  for (const entry of entries) {
    if (entry.isDirectory()) {
      const found = await findFileRecursive(path.join(dir, entry.name), name, depth - 1);
      if (found) return found;
    }
  }
  return null;
}

function cleanTitle(raw: string): string | null {
  let text = raw.replace(/<think>[\s\S]*?(<\/think>|$)/g, "").replace(/<\/?think>/g, "");
  text =
    text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? "";
  text = text
    .replace(/^(title|conversation title)\s*[:\-–]\s*/i, "")
    .replace(/^[#>*_`\-\s]+|[*_`]+$/g, "")
    .replace(/\*\*|__|`/g, "")
    .replace(/^["'“”‘’«»\s]+|["'“”‘’«»\s]+$/g, "")
    .replace(/[.!?,;:]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return null;
  const words = text.split(" ");
  if (words.length > 6) text = words.slice(0, 5).join(" ");
  if (text.length > 60) text = `${text.slice(0, 57).trimEnd()}…`;
  return text;
}

/* ------------------------------------------------------------------------ */
/* Runtime                                                                  */
/* ------------------------------------------------------------------------ */

interface ServerProcess {
  child: ChildProcess;
  port: number;
  modelId: string;
  exited: boolean;
  /** Per-launch secret, so other local apps and web pages can't drive the model. */
  apiKey: string | null;
}

function authHeaders(server: ServerProcess): Record<string, string> {
  return server.apiKey ? { Authorization: `Bearer ${server.apiKey}` } : {};
}

/**
 * Events:
 * - `active_model_changed` `{ activeModelId, loadingModelId }`
 * - `runtime_update` `{ ready, source, path, progress }`
 * - `server_exit` `{ modelId, code, signal, unexpected }`
 */
export class LlamaRuntime extends EventEmitter implements ILlamaRuntime {
  private binaryPath: string | null = null;
  private source: RuntimeSource = "missing";
  private progress = 0;
  private ensurePromise: Promise<string> | null = null;

  private server: ServerProcess | null = null;
  private activeModelId: string | null = null;
  private loadingModelId: string | null = null;
  private switchChain: Promise<void> = Promise.resolve();
  private logStream: WriteStream | null = null;
  private stderrTail = "";
  private exitHookInstalled = false;
  private readonly features = new Map<string, Promise<RuntimeFeatures>>();
  /** Bumped by stop(); loads queued before a stop give up instead of spawning. */
  private stopEpoch = 0;

  constructor(
    private readonly paths: CloudlessPaths,
    private readonly hardware: HardwareProfile,
  ) {
    super();
  }

  /* ---------------------------- runtime binary --------------------------- */

  private get binaryName(): string {
    return process.platform === "win32" ? "llama-server.exe" : "llama-server";
  }

  async detectRuntime(): Promise<{ path: string | null; source: RuntimeSource }> {
    const name = this.binaryName;
    const candidates: Array<{ path: string; source: RuntimeSource }> = [];

    const fromEnv = process.env.CLOUDLESS_LLAMA_SERVER_PATH?.trim();
    if (fromEnv) candidates.push({ path: fromEnv, source: "bundled" });
    const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
    if (resourcesPath) {
      candidates.push({ path: path.join(resourcesPath, "runtime", name), source: "bundled" });
    }
    candidates.push({ path: path.join(this.paths.runtimeDir, name), source: "managed" });
    if (process.platform !== "win32") {
      candidates.push(
        { path: "/opt/homebrew/bin/llama-server", source: "system" },
        { path: "/usr/local/bin/llama-server", source: "system" },
      );
    }

    for (const candidate of candidates) {
      if (await isExecutable(candidate.path)) return this.setRuntime(candidate.path, candidate.source);
    }

    try {
      const finder = process.platform === "win32" ? "where" : "which";
      const { stdout } = await execFileAsync(finder, [name], { timeout: 3000, windowsHide: true });
      const found = stdout.split(/\r?\n/).map((l) => l.trim()).find(Boolean);
      if (found && (await isExecutable(found))) return this.setRuntime(found, "system");
    } catch {
      // not on PATH
    }

    if (this.source !== "downloading") {
      this.binaryPath = null;
      this.source = "missing";
      this.progress = 0;
      this.emitRuntime();
    }
    return { path: null, source: "missing" };
  }

  private setRuntime(binaryPath: string, source: RuntimeSource) {
    this.binaryPath = binaryPath;
    this.source = source;
    this.progress = 1;
    this.emitRuntime();
    return { path: binaryPath, source };
  }

  getRuntimeInfo(): { ready: boolean; source: RuntimeSource; path: string | null; progress: number } {
    return {
      ready: this.binaryPath !== null && this.source !== "downloading",
      source: this.source,
      path: this.binaryPath,
      progress: this.progress,
    };
  }

  async ensureRuntime(onProgress?: (progress: number, detail: string) => void): Promise<string> {
    if (this.binaryPath && this.source !== "downloading") return this.binaryPath;
    if (!this.ensurePromise) {
      this.ensurePromise = this.doEnsureRuntime(onProgress).finally(() => {
        this.ensurePromise = null;
      });
    }
    return this.ensurePromise;
  }

  private async doEnsureRuntime(
    onProgress?: (progress: number, detail: string) => void,
  ): Promise<string> {
    const detected = await this.detectRuntime();
    if (detected.path) return detected.path;

    const report = (progress: number, detail: string) => {
      this.progress = progress;
      this.emitRuntime();
      onProgress?.(progress, detail);
    };

    this.source = "downloading";
    report(0, "Finding the AI engine");
    try {
      const asset = await this.resolveReleaseAsset();
      await mkdir(this.paths.runtimeDir, { recursive: true });
      const stamp = Date.now();
      const archivePath = path.join(this.paths.runtimeDir, `.download-${stamp}-${asset.name}`);
      const stagingDir = path.join(this.paths.runtimeDir, `.staging-${stamp}`);
      try {
        await this.downloadFile(asset.url, archivePath, (fraction) =>
          report(fraction * 0.9, "Downloading the AI engine"),
        );
        report(0.92, "Unpacking the AI engine");
        await mkdir(stagingDir, { recursive: true });
        // bsdtar (macOS, Windows 10+) and GNU tar both read .tar.gz; bsdtar also reads .zip.
        await execFileAsync("tar", ["-xf", archivePath, "-C", stagingDir], {
          timeout: 120_000,
          windowsHide: true,
        });
        const extracted = await findFileRecursive(stagingDir, this.binaryName);
        if (!extracted) throw new Error("The engine download did not contain llama-server.");

        // Move everything beside the binary (shared libraries included) into runtimeDir.
        const sourceDir = path.dirname(extracted);
        for (const entry of await readdir(sourceDir)) {
          const target = path.join(this.paths.runtimeDir, entry);
          await rm(target, { recursive: true, force: true });
          await rename(path.join(sourceDir, entry), target);
        }
      } finally {
        await rm(archivePath, { force: true });
        await rm(stagingDir, { recursive: true, force: true });
      }

      const binary = path.join(this.paths.runtimeDir, this.binaryName);
      if (process.platform !== "win32") await chmod(binary, 0o755);
      if (process.platform === "darwin") {
        await execFileAsync("xattr", ["-dr", "com.apple.quarantine", this.paths.runtimeDir]).catch(
          () => undefined,
        );
      }
      this.features.delete(binary);
      report(1, "AI engine ready");
      return this.setRuntime(binary, "managed").path;
    } catch (error) {
      this.binaryPath = null;
      this.source = "missing";
      this.progress = 0;
      this.emitRuntime();
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Couldn't set up the AI engine: ${message}`);
    }
  }

  private async resolveReleaseAsset(): Promise<{ name: string; url: string }> {
    const suffix = releaseAssetSuffix(process.platform, process.arch);
    if (!suffix) {
      throw new Error(`Cloudless doesn't support ${process.platform} on ${process.arch} yet.`);
    }
    const pattern = new RegExp(`^llama-.+-bin-${suffix.replace(/\./g, "\\.")}$`);
    try {
      const response = await fetch(RELEASES_API, {
        headers: { "User-Agent": USER_AGENT, Accept: "application/vnd.github+json" },
        signal: AbortSignal.timeout(15_000),
      });
      if (response.ok) {
        const releases = (await response.json()) as Array<{
          draft?: boolean;
          prerelease?: boolean;
          assets?: Array<{ name: string; browser_download_url: string }>;
        }>;
        for (const release of releases) {
          if (release.draft) continue;
          const asset = release.assets?.find((a) => pattern.test(a.name));
          if (asset) return { name: asset.name, url: asset.browser_download_url };
        }
      }
    } catch {
      // fall through to the pinned build
    }
    const name = `llama-${FALLBACK_TAG}-bin-${suffix}`;
    return {
      name,
      url: `https://github.com/ggml-org/llama.cpp/releases/download/${FALLBACK_TAG}/${name}`,
    };
  }

  private async downloadFile(
    url: string,
    destination: string,
    onProgress: (fraction: number) => void,
  ): Promise<void> {
    const response = await fetch(url, {
      headers: { "User-Agent": USER_AGENT },
      redirect: "follow",
      signal: AbortSignal.timeout(15 * 60 * 1000),
    });
    if (!response.ok || !response.body) {
      throw new Error(`Engine download failed (${response.status})`);
    }
    const total = Number(response.headers.get("content-length") ?? 0);
    let received = 0;
    let lastReport = 0;
    const body = Readable.fromWeb(response.body as unknown as WebReadableStream<Uint8Array>);
    body.on("data", (chunk: Buffer) => {
      received += chunk.length;
      const now = Date.now();
      if (total > 0 && now - lastReport > 150) {
        lastReport = now;
        onProgress(Math.min(received / total, 1));
      }
    });
    await pipeline(body, createWriteStream(destination));
    onProgress(1);
  }

  /* ----------------------------- model server ---------------------------- */

  getActiveModelId(): string | null {
    return this.activeModelId;
  }

  getLoadingModelId(): string | null {
    return this.loadingModelId;
  }

  ensureModelLoaded(modelId: string, modelPath: string, contextLength: number): Promise<void> {
    const epoch = this.stopEpoch;
    const run = this.switchChain.then(() => this.loadModel(modelId, modelPath, contextLength, epoch));
    // Keep the chain alive after a failure so the next request can try again.
    this.switchChain = run.catch(() => undefined);
    return run;
  }

  private isServing(modelId: string): boolean {
    return (
      this.activeModelId === modelId && this.server !== null && !this.server.exited
    );
  }

  private getFeatures(binary: string): Promise<RuntimeFeatures> {
    let probe = this.features.get(binary);
    if (!probe) {
      const pending = probeRuntimeFeatures(binary).then((features) => {
        // A failed probe (timeout, crash) must not pin "no optional flags" for the session.
        if (!features.parallel && this.features.get(binary) === pending) this.features.delete(binary);
        return features;
      });
      probe = pending;
      this.features.set(binary, probe);
    }
    return probe;
  }

  private async loadModel(
    modelId: string,
    modelPath: string,
    contextLength: number,
    epoch: number,
  ): Promise<void> {
    const assertNotStopped = () => {
      if (epoch !== this.stopEpoch) throw new Error("The AI engine was stopped.");
    };
    assertNotStopped();
    if (this.isServing(modelId)) return;
    const binary = await this.ensureRuntime();
    const features = await this.getFeatures(binary);
    assertNotStopped();

    await this.stopServer();
    this.setModelState(null, modelId);

    try {
      await access(modelPath, fsConstants.R_OK);
    } catch {
      this.setModelState(null, null);
      throw new Error("This model's file is missing. Try downloading it again.");
    }

    let port: number;
    try {
      port = await getFreePort();
      assertNotStopped();
    } catch (error) {
      this.setModelState(null, null);
      throw error;
    }
    const tier = this.hardware.tier;
    const ctx = effectiveContextLength(contextLength, tier);
    const args = [
      "--model",
      modelPath,
      "--host",
      "127.0.0.1",
      "--port",
      String(port),
      "--ctx-size",
      String(ctx),
      "--jinja",
    ];
    if (this.hardware.gpuAcceleration !== "cpu") args.push("-ngl", "99");
    // Flash Attention: faster prefill and a smaller KV cache. Metal and CUDA
    // support it for every catalog model (verified on Qwen3 and Gemma 3 with
    // b12847); elsewhere the server's own `auto` decides.
    const gpu = this.hardware.gpuAcceleration;
    if (features.flashAttnMode && (gpu === "metal" || gpu === "cuda")) args.push("--flash-attn", "on");
    // One chat at a time: one slot gets the whole context instead of a
    // quarter of it, and the KV cache stays sized to --ctx-size.
    if (features.parallel) args.push("--parallel", "1");
    // Reuse cached chunks of a shifted prompt (long chats past the window).
    if (features.cacheReuse) args.push("--cache-reuse", "256");
    if (features.cacheRam) args.push("--cache-ram", String(PROMPT_CACHE_MIB_BY_TIER[tier]));
    // We never use the built-in web chat; skip serving it.
    if (features.noUiFlag) args.push(features.noUiFlag);

    // Passed by environment so it never shows in `ps` output or the log.
    const apiKey = features.apiKey ? randomBytes(24).toString("hex") : null;

    this.stderrTail = "";
    await this.openLog();
    this.writeLog(`\n[${new Date().toISOString()}] starting ${binary} ${args.join(" ")}\n`);

    let child: ChildProcess;
    try {
      assertNotStopped();
      child = spawn(binary, args, {
        cwd: path.dirname(binary),
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        env: apiKey ? { ...process.env, LLAMA_API_KEY: apiKey } : process.env,
      });
    } catch (error) {
      this.setModelState(null, null);
      throw error;
    }
    const server: ServerProcess = { child, port, modelId, exited: false, apiKey };
    this.server = server;
    this.installExitHook();

    const onOutput = (data: Buffer) => {
      const text = data.toString("utf8");
      this.writeLog(text);
      this.stderrTail = (this.stderrTail + text).slice(-4000);
    };
    child.stdout?.on("data", onOutput);
    child.stderr?.on("data", onOutput);

    const exited = new Promise<never>((_, reject) => {
      const fail = (detail: string) => {
        server.exited = true;
        reject(new Error(detail));
      };
      child.once("error", (error) => fail(`Couldn't start the AI engine: ${error.message}`));
      child.once("exit", (code, signal) => {
        server.exited = true;
        const unexpected = this.server === server;
        if (unexpected) {
          this.server = null;
          if (this.activeModelId === modelId || this.loadingModelId === modelId) {
            this.setModelState(null, null);
          }
        }
        this.emit("server_exit", { modelId, code, signal, unexpected });
        fail(
          `The AI engine stopped while loading (${signal ?? `code ${code}`}). ${lastLines(this.stderrTail)}`,
        );
      });
    });
    exited.catch(() => undefined);

    // Stops the health poll as soon as the race settles, so a server that
    // crashed while loading doesn't leave a loop polling a dead port for minutes.
    const healthAbort = new AbortController();
    try {
      await Promise.race([this.waitForHealth(port, healthAbort.signal), exited]);
      assertNotStopped();
    } catch (error) {
      if (this.server === server) await this.stopServer();
      this.setModelState(null, null);
      throw error;
    } finally {
      healthAbort.abort();
    }
    this.setModelState(modelId, null);
  }

  private async waitForHealth(port: number, signal: AbortSignal): Promise<void> {
    const deadline = Date.now() + HEALTH_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (signal.aborted) throw new Error("Stopped waiting for the AI model.");
      try {
        const response = await fetch(`http://127.0.0.1:${port}/health`, {
          signal: AbortSignal.any([signal, AbortSignal.timeout(2000)]),
        });
        await response.body?.cancel().catch(() => undefined);
        if (response.status === 200) return;
        // 503 means the model is still loading.
      } catch {
        // server not listening yet, or aborted (checked at the top)
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(done, 250);
        function done() {
          clearTimeout(timer);
          signal.removeEventListener("abort", done);
          resolve();
        }
        signal.addEventListener("abort", done, { once: true });
      });
    }
    throw new Error("The AI model took too long to load.");
  }

  private setModelState(activeModelId: string | null, loadingModelId: string | null): void {
    if (this.activeModelId === activeModelId && this.loadingModelId === loadingModelId) return;
    this.activeModelId = activeModelId;
    this.loadingModelId = loadingModelId;
    this.emit("active_model_changed", { activeModelId, loadingModelId });
  }

  /* ------------------------------- chatting ------------------------------ */

  async streamChatCompletion(
    options: StreamCompletionOptions,
    onChunk: (chunk: StreamChunk) => void,
  ): Promise<StreamCompletionResult> {
    let content = "";
    let reasoning = "";
    let reasoningStart: number | null = null;
    let reasoningEnd: number | null = null;
    let firstTokenAt: number | null = null;
    let tokenCount = 0;
    let serverTps: number | null = null;
    let aborted = false;

    const finish = (): StreamCompletionResult => {
      const end = Date.now();
      if (reasoningStart !== null && reasoningEnd === null) reasoningEnd = end;
      let tokensPerSecond = serverTps;
      if (tokensPerSecond === null && firstTokenAt !== null && tokenCount > 1) {
        const seconds = (end - firstTokenAt) / 1000;
        if (seconds > 0) tokensPerSecond = (tokenCount - 1) / seconds;
      }
      return {
        content: content.trim(),
        reasoning: reasoning.trim() ? reasoning.trim() : null,
        reasoningDurationMs:
          reasoningStart !== null && reasoningEnd !== null ? reasoningEnd - reasoningStart : null,
        tokensPerSecond: tokensPerSecond !== null ? Math.round(tokensPerSecond * 10) / 10 : null,
        aborted,
      };
    };

    if (options.signal?.aborted) {
      aborted = true;
      return finish();
    }

    // Always go through the switch queue so a request never races a model swap.
    const needsLoad = !this.isServing(options.modelId);
    if (needsLoad) options.onModelLoading?.();
    await this.ensureModelLoaded(options.modelId, options.modelPath, options.contextLength);
    if (needsLoad) options.onModelReady?.();
    if (options.signal?.aborted) {
      aborted = true;
      return finish();
    }
    const server = this.server;
    if (!server) throw new Error("The AI engine isn't running.");

    const parser = new ThinkStreamParser();
    let contentStarted = false;
    const handle = (chunk: StreamChunk) => {
      const now = Date.now();
      if (chunk.type === "reasoning") {
        reasoningStart ??= now;
        reasoning += chunk.delta;
        onChunk(chunk);
        return;
      }
      let delta = chunk.delta;
      if (!contentStarted) {
        // Drop the blank lines models put after </think>.
        delta = delta.replace(/^\s+/, "");
        if (!delta) return;
        contentStarted = true;
        if (reasoningStart !== null) reasoningEnd ??= now;
      }
      content += delta;
      onChunk({ type: "content", delta });
    };

    try {
      const response = await fetch(`http://127.0.0.1:${server.port}/v1/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "text/event-stream",
          ...authHeaders(server),
        },
        body: JSON.stringify({
          model: options.modelId,
          messages: options.messages,
          stream: true,
          temperature: options.temperature ?? 0.7,
          cache_prompt: true,
          // Qwen3 reads this to skip (or force) its thinking block; templates
          // without the variable ignore it (verified with Gemma 3 on b12847).
          ...(typeof options.enableThinking === "boolean"
            ? { chat_template_kwargs: { enable_thinking: options.enableThinking } }
            : {}),
        }),
        signal: options.signal,
      });
      if (!response.ok || !response.body) {
        const text = await response.text().catch(() => "");
        throw new Error(`The AI engine returned an error (${response.status}). ${errorMessageFrom(text)}`);
      }

      const decoder = new TextDecoder();
      let pending = "";
      let done = false;
      for await (const raw of response.body as unknown as AsyncIterable<Uint8Array>) {
        pending += decoder.decode(raw, { stream: true });
        let newline: number;
        while ((newline = pending.indexOf("\n")) !== -1) {
          const line = pending.slice(0, newline).replace(/\r$/, "");
          pending = pending.slice(newline + 1);
          if (!line.startsWith("data:")) continue;
          const data = line.slice(5).trim();
          if (!data) continue;
          if (data === "[DONE]") {
            done = true;
            break;
          }
          let parsed: SseChunk;
          try {
            parsed = JSON.parse(data) as SseChunk;
          } catch {
            continue;
          }
          if (parsed.error) throw new Error(errorMessageFrom(JSON.stringify(parsed)));
          const tps = parsed.timings?.predicted_per_second;
          if (typeof tps === "number" && Number.isFinite(tps) && tps > 0) serverTps = tps;
          const delta = parsed.choices?.[0]?.delta;
          if (!delta) continue;
          const reasoningDelta = delta.reasoning_content ?? delta.reasoning;
          const contentDelta = delta.content;
          if (reasoningDelta || contentDelta) {
            firstTokenAt ??= Date.now();
            tokenCount += 1;
          }
          if (reasoningDelta) handle({ type: "reasoning", delta: reasoningDelta });
          if (contentDelta) for (const piece of parser.push(contentDelta)) handle(piece);
        }
        if (done) break;
      }
      for (const piece of parser.flush()) handle(piece);
    } catch (error) {
      if (options.signal?.aborted || (error instanceof Error && error.name === "AbortError")) {
        for (const piece of parser.flush()) handle(piece);
        aborted = true;
        return finish();
      }
      throw error;
    }
    return finish();
  }

  async generateQuickTitle(
    modelId: string,
    _modelPath: string,
    _contextLength: number,
    userMessage: string,
    assistantMessage: string,
  ): Promise<string | null> {
    // A title is never worth swapping models for.
    const server = this.server;
    if (!this.isServing(modelId) || !server) return null;
    const clip = (text: string, max: number) =>
      text.length > max ? `${text.slice(0, max)}…` : text;
    try {
      const response = await fetch(`http://127.0.0.1:${server.port}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...authHeaders(server) },
        signal: AbortSignal.timeout(15_000),
        body: JSON.stringify({
          model: modelId,
          stream: false,
          max_tokens: 24,
          temperature: 0.2,
          // Qwen3 would otherwise spend the whole budget thinking.
          chat_template_kwargs: { enable_thinking: false },
          messages: [
            {
              role: "system",
              content:
                "You write titles for chat conversations. Describe the topic in 2 to 5 words, like a short headline (for example: Multiplying small numbers, Weekend trip ideas, Fixing a Python error). Do not answer the question. Reply with the title only.",
            },
            {
              role: "user",
              content: `Conversation:\n<user>${clip(userMessage, 800)}</user>\n<assistant>${clip(
                assistantMessage,
                600,
              )}</assistant>\n\nWrite the title for this conversation.`,
            },
          ],
        }),
      });
      if (!response.ok) return null;
      const json = (await response.json()) as {
        choices?: Array<{ message?: { content?: string | null } }>;
      };
      return cleanTitle(json.choices?.[0]?.message?.content ?? "");
    } catch {
      return null;
    }
  }

  /* ------------------------------- shutdown ------------------------------ */

  /**
   * Stops the model server now, including one that is still loading, and
   * cancels loads queued before this call. The runtime stays usable: the next
   * ensureModelLoaded() starts a fresh server.
   */
  async stop(): Promise<void> {
    this.stopEpoch += 1;
    // Kill right away: a loading server must not hold the queue for minutes.
    await this.stopServer();
    // Then run once more behind anything already queued, so nothing that was
    // mid-spawn survives the stop.
    const queued = this.switchChain.then(() => this.stopServer());
    this.switchChain = queued.catch(() => undefined);
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      queued.catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, STOP_GRACE_MS * 2);
      }),
    ]);
    clearTimeout(timer);
    this.setModelState(null, null);
    this.closeLog();
  }

  private async stopServer(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (!server || server.exited) return;
    const { child } = server;
    const exited = new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) resolve();
      else child.once("exit", () => resolve());
    });
    child.kill("SIGTERM");
    const timer = setTimeout(() => {
      if (!server.exited) child.kill("SIGKILL");
    }, STOP_GRACE_MS);
    await exited;
    clearTimeout(timer);
    server.exited = true;
  }

  private installExitHook(): void {
    if (this.exitHookInstalled) return;
    this.exitHookInstalled = true;
    // Never leave an orphaned llama-server holding gigabytes of memory.
    process.once("exit", () => {
      if (this.server && !this.server.exited) this.server.child.kill("SIGKILL");
    });
  }

  private async openLog(): Promise<void> {
    if (this.logStream && !this.logStream.destroyed && !this.logStream.writableEnded) return;
    this.logStream = null;
    try {
      await mkdir(this.paths.logsDir, { recursive: true });
      const logPath = path.join(this.paths.logsDir, "llama-server.log");
      // Keep one previous log; never let it grow without bound.
      const size = await stat(logPath).then((info) => info.size, () => 0);
      if (size > LOG_ROTATE_BYTES) await rename(logPath, `${logPath}.1`).catch(() => undefined);
      const stream = createWriteStream(logPath, { flags: "a" });
      stream.on("error", () => {
        stream.destroy();
        if (this.logStream === stream) this.logStream = null;
      });
      this.logStream = stream;
    } catch {
      this.logStream = null;
    }
  }

  private writeLog(text: string): void {
    const stream = this.logStream;
    if (stream && !stream.destroyed && !stream.writableEnded) stream.write(text);
  }

  private closeLog(): void {
    const stream = this.logStream;
    this.logStream = null;
    stream?.end();
  }

  private emitRuntime(): void {
    this.emit("runtime_update", this.getRuntimeInfo());
  }
}

interface SseChunk {
  choices?: Array<{
    delta?: { content?: string | null; reasoning_content?: string | null; reasoning?: string | null };
  }>;
  timings?: { predicted_per_second?: number };
  error?: unknown;
}

function lastLines(text: string, count = 3): string {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(-count)
    .join(" | ");
}

function errorMessageFrom(text: string): string {
  try {
    const parsed = JSON.parse(text) as { error?: { message?: string } | string };
    if (typeof parsed.error === "string") return parsed.error;
    if (parsed.error?.message) return parsed.error.message;
  } catch {
    // not JSON
  }
  return text.slice(0, 300);
}
