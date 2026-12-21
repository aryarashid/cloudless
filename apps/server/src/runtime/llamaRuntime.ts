import {
  execFile,
  spawn,
  type ChildProcess,
  type ExecFileOptionsWithStringEncoding,
  type PromiseWithChild,
} from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { constants as fsConstants, createReadStream, createWriteStream, type WriteStream } from "node:fs";
import { access, chmod, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import net from "node:net";
import { canReuseEngine, describeLostEngine, isLostEngineConnection } from "./engineFailure.js";
import { chatTemplateKwargs, readThinkingControls } from "./modelControls.js";
import { ReplyFormatParser } from "./harmonyStream.js";
import { llamaLongContextSettings } from "../models/longContext.js";
import { effectiveContextLength, gpuBackendOf, type GpuBackend } from "../hardware/profiler.js";
import { normalizeMessagesForChatTemplate } from "./agentOrchestrator.js";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import type { HardwareProfile, HardwareTier, RuntimeSource } from "@cloudless/shared";
import type {
  ChatCompletionInputMessage,
  CloudlessPaths,
  ILlamaRuntime,
  StreamChunk,
  StreamCompletionOptions,
  StreamCompletionResult,
} from "../engineTypes.js";
import {
  extractInlineToolCalls,
  flattenImageParts,
  hasInlineToolCallMarkup,
  InlineToolCallStreamFilter,
  messagesHaveImages,
  stripInlineToolCallBlocks,
  ToolCallAccumulator,
  type ToolCallDeltaChunk,
} from "./agentTools.js";

const execFileAsync = promisify(execFile);

// Git Bash can put GNU tar first on PATH. It treats C: as a remote host and cannot read ZIPs.
export function engineArchiveTool(platform = process.platform, systemRoot = process.env.SystemRoot) {
  return platform === "win32" ? path.win32.join(systemRoot || "C:\\Windows", "System32", "tar.exe") : "tar";
}

const USER_AGENT = "Cloudless/1.0 (local runtime installer)";
const RELEASES_API = "https://api.github.com/repos/ggml-org/llama.cpp/releases?per_page=15";
/** Tested pinned build used directly (avoiding unauthenticated GitHub API rate limits) with SHA-256 verification. */
export const PINNED_LLAMA_TAG = "b12973";
export const PINNED_LLAMA_BUILD = 12973;
const FALLBACK_TAG = PINNED_LLAMA_TAG;
const PINNED_ASSET_DIGESTS: Readonly<Record<string, string>> = Object.freeze({
  "llama-b12973-bin-macos-arm64.tar.gz": "532a020383a8f6a6431a5ea84bf8c65e5cfa8e6be6a89d1f6ef40d5a283b366e",
  "llama-b12973-bin-macos-x64.tar.gz": "2a80b40f2e5aab0fea20d3bd06e9ab3cae88188d15dcc2d5957609b08b2365b3",
  "llama-b12973-bin-win-cpu-arm64.zip": "2320f956b28cd5cca150f891c1b1ad28c1d24637c45170a4ac4ebe984e7140b5",
  "llama-b12973-bin-win-cpu-x64.zip": "617e10f8d9ad0029660fa2507c330e2141f98fb29c8712af6f4e4af7a2b3785f",
  "llama-b12973-bin-win-vulkan-x64.zip": "773341304d3cec928b746586ecc2d7d08a8a03e12dbaef13bc01b5353b1de87e",
  "llama-b12973-bin-win-cuda-12.4-x64.zip": "a66111df88e53aef4cfb17309be34b5f368b8a072168efbf8764b49a7dff7aa2",
  "cudart-llama-bin-win-cuda-12.4-x64.zip": "8c79a9b226de4b3cacfd1f83d24f962d0773be79f1e7b75c6af4ded7e32ae1d6",
  "llama-b12973-bin-ubuntu-x64.tar.gz": "ab43171d0d7abe93d89c5eb87f4e0979ed1f576a151e60ffda3562d6fd347b04",
  "llama-b12973-bin-ubuntu-arm64.tar.gz": "465f5a667489d0f5505cafe40157e19b85d41cc1850cf3cac4d8e5189933d265",
  "llama-b12973-bin-ubuntu-vulkan-x64.tar.gz": "aadbc4fdc0ea7fea4ed613768fa225f8fe2742b6d85c3cfb8363a8748b2297fa",
  "llama-b12973-bin-ubuntu-vulkan-arm64.tar.gz": "8ec919d3c2cb9ea3d4e9809d5121db68707c516f265f5a99f7ed91eab38bafcb",
  "llama-b12973-bin-ubuntu-cuda-12.8-x64.tar.gz": "82b3f9079add7d141315bb194bd8b2e875b8c00f1960f9e16227be2a38733f36",
  "cudart-llama-b12973-bin-ubuntu-cuda-12.8-x64.tar.gz": "3e17b4e70e317ae2074fa100e1483526e9666b557eea2b7ec156a0f5d231738b",
  "llama-b12973-bin-ubuntu-rocm-10.0-x64.tar.gz": "216f580f73752de2696061f605bb90b8f576b78abbbeb2890f10db3b713d610b",
});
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
export interface RuntimeFeatures {
  flashAttnMode: boolean;
  parallel: boolean;
  cacheReuse: boolean;
  cacheRam: boolean;
  noUiFlag: "--no-ui" | "--no-webui" | null;
  apiKey: boolean;
  mmproj: boolean;
  /** `--spec-type` accepts `ngram-mod`: draft tokens copied from the text already in the context. */
  ngramModSpeculation: boolean;
  /** `--spec-ngram-mod-n-match` sets how many context tokens a guess must match. */
  ngramModMatch: boolean;
}

export interface ServerArgsInput {
  modelPath: string;
  mmprojPath: string | null;
  port: number;
  contextSize: number;
  tier: HardwareTier;
  gpuOffload: boolean;
  backend: GpuBackend;
  /**
   * The backend is known from the build, not guessed from the GPU: a runtime
   * Cloudless downloaded for this machine, or any build on Apple silicon (Metal).
   */
  backendConfirmed: boolean;
  features: RuntimeFeatures;
  /** 8-bit KV cache, for a long-context model's largest windows (see models/longContext.ts). */
  kvCacheType?: "q8_0";
}

/** The llama-server argument list for one model. An argv array, never a shell string. */
export function buildServerArgs(input: ServerArgsInput): string[] {
  const { features, backend } = input;
  const args = [
    "--model",
    input.modelPath,
    "--host",
    "127.0.0.1",
    "--port",
    String(input.port),
    "--ctx-size",
    String(input.contextSize),
    "--jinja",
  ];
  if (input.mmprojPath) args.push("--mmproj", input.mmprojPath);
  if (input.gpuOffload) args.push("-ngl", "99");
  const metalOrCuda = backend === "metal" || backend === "cuda";
  // Flash Attention: faster prefill and a smaller KV cache. Metal and CUDA
  // support it for every catalog model (verified on Qwen3 and Gemma 3 with
  // b12847); elsewhere the server's own `auto` decides.
  if (features.flashAttnMode && metalOrCuda) args.push("--flash-attn", "on");
  // One chat at a time: one slot gets the whole context instead of a
  // quarter of it, and the KV cache stays sized to --ctx-size.
  if (features.parallel) args.push("--parallel", "1");
  // Reuse cached chunks of a shifted prompt (long chats past the window).
  if (features.cacheReuse) args.push("--cache-reuse", "256");
  if (features.cacheRam) args.push("--cache-ram", String(PROMPT_CACHE_MIB_BY_TIER[input.tier]));
  // A quantized V cache needs Flash Attention, so 8-bit KV goes only where that is on.
  if (input.kvCacheType && features.flashAttnMode && metalOrCuda) {
    args.push("--cache-type-k", input.kvCacheType, "--cache-type-v", input.kvCacheType);
  }
  // Speculative decoding with no draft model: when the reply starts repeating text
  // already in the context word for word (a changed version of a page the model
  // wrote, a pasted file quoted back), the server guesses the next tokens from that
  // text and checks them in one batch, keeping only the guesses the model would have
  // picked itself. Those replies come out several times faster on Metal and CUDA and
  // about twice as fast on the CPU, while chat and new code stay about the same. A
  // file read from a linked folder reaches the model as JSON with numbered lines, so
  // a rewrite of it has nothing to copy and gains little. Batched checks round
  // slightly differently, so a reply can differ in small ways from one made without
  // it (as with the prompt cache), at the same quality. A 32-token match finds fewer
  // but surer guesses than the default 24 and was faster on rewrites. Measure with
  // scripts/bench-speculation.mjs. Off with a vision projector: the pinned build
  // handles both, but other builds have refused the pair, and a refused load would
  // stop pictures working. Off on Vulkan and ROCm, which are not measured, and when
  // the backend is only guessed (a Vulkan build on an NVIDIA machine would pay for
  // every check).
  const cheapCheck = (metalOrCuda && input.gpuOffload) || backend === "cpu";
  if (
    features.ngramModSpeculation &&
    cheapCheck &&
    input.backendConfirmed &&
    !input.mmprojPath
  ) {
    args.push("--spec-type", "ngram-mod");
    if (features.ngramModMatch) args.push("--spec-ngram-mod-n-match", "32");
  }
  // We never use the built-in web chat; skip serving it.
  if (features.noUiFlag) args.push(features.noUiFlag);
  return args;
}

/**
 * Short helper processes (`--help`, `which`, a Python import check) that the
 * engines start without anyone waiting for them. Final shutdown stops them and
 * waits until they are gone, so nothing Cloudless started outlives it.
 */
export class ProbeProcesses {
  private readonly running = new Set<ChildProcess>();
  private stopped = false;

  /** Like the promisified execFile. After stopAll() it rejects without starting anything. */
  exec(
    file: string,
    args: readonly string[],
    options: ExecFileOptionsWithStringEncoding,
  ): PromiseWithChild<{ stdout: string; stderr: string }> {
    if (this.stopped) {
      const refused = Promise.reject(new Error("Cloudless is shutting down.")) as PromiseWithChild<{
        stdout: string;
        stderr: string;
      }>;
      return refused;
    }
    const run = execFileAsync(file, args, options);
    const { child } = run;
    // No pid means the process never started; it reports `error` and no `exit`.
    if (child.pid !== undefined) {
      this.running.add(child);
      child.once("exit", () => this.running.delete(child));
    }
    return run;
  }

  /**
   * Final shutdown only. The execFile promise settles when the kill is sent,
   * not when the process is gone, so this waits for each `exit`.
   */
  async stopAll(): Promise<void> {
    this.stopped = true;
    await Promise.all(
      [...this.running].map(
        (child) =>
          new Promise<void>((resolve) => {
            if (child.exitCode !== null || child.signalCode !== null) return resolve();
            child.once("exit", () => resolve());
            child.kill("SIGKILL");
          }),
      ),
    );
  }
}

async function probeRuntimeFeatures(binary: string, probes: ProbeProcesses): Promise<RuntimeFeatures> {
  let text = "";
  try {
    const { stdout, stderr } = await probes.exec(binary, ["--help"], {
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
  return parseRuntimeFeatures(text);
}

/** Reads which optional flags a llama-server build accepts from its `--help` text. */
export function parseRuntimeFeatures(text: string): RuntimeFeatures {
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
    mmproj: has("--mmproj"),
    // The value list sits on the flag's own help line. These flags were renamed
    // once already, so match the exact value, not just the flag.
    ngramModSpeculation: /^\s*(?:-[\w-]+,\s*)?--spec-type\s[^\n]*?(?:^|[\s,[|])ngram-mod(?=[\s,\]|]|$)/m.test(text),
    ngramModMatch: has("--spec-ngram-mod-n-match"),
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

export function getFreePort(): Promise<number> {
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

/* ------------------------------------------------------------------------ */
/* Release asset ladder                                                     */
/* ------------------------------------------------------------------------ */

/**
 * llama.cpp release asset suffixes for this machine, best first. Each entry
 * after the first is the fallback when the one before it is missing from the
 * release or fails to start (no CUDA driver, no Vulkan loader, no ROCm).
 * A `*` matches a version segment, for builds whose toolkit version moves.
 * Exported for tests.
 */
export function releaseAssetCandidates(
  platform: NodeJS.Platform,
  arch: string,
  gpuAcceleration: GpuBackend,
): string[] {
  if (platform === "darwin") {
    if (arch === "arm64") return ["macos-arm64.tar.gz"];
    if (arch === "x64") return ["macos-x64.tar.gz"];
    return [];
  }
  if (platform === "win32") {
    if (arch === "arm64") return ["win-cpu-arm64.zip"];
    if (arch !== "x64") return [];
    if (gpuAcceleration === "cuda") return ["win-cuda-12.4-x64.zip", "win-vulkan-x64.zip", "win-cpu-x64.zip"];
    if (gpuAcceleration === "vulkan" || gpuAcceleration === "rocm") return ["win-vulkan-x64.zip", "win-cpu-x64.zip"];
    return ["win-cpu-x64.zip"];
  }
  if (platform === "linux") {
    if (arch === "x64") {
      if (gpuAcceleration === "cuda") {
        return ["ubuntu-cuda-12.8-x64.tar.gz", "ubuntu-vulkan-x64.tar.gz", "ubuntu-x64.tar.gz"];
      }
      if (gpuAcceleration === "rocm") return ["ubuntu-rocm-*-x64.tar.gz", "ubuntu-vulkan-x64.tar.gz", "ubuntu-x64.tar.gz"];
      if (gpuAcceleration === "vulkan") return ["ubuntu-vulkan-x64.tar.gz", "ubuntu-x64.tar.gz"];
      return ["ubuntu-x64.tar.gz"];
    }
    if (arch === "arm64") {
      if (gpuAcceleration !== "cpu") return ["ubuntu-vulkan-arm64.tar.gz", "ubuntu-arm64.tar.gz"];
      return ["ubuntu-arm64.tar.gz"];
    }
  }
  return [];
}

/** The GPU backend a release asset suffix was built for. */
export function backendForAsset(suffix: string): GpuBackend {
  if (suffix.startsWith("macos-arm64")) return "metal";
  if (/(^|-)cuda-/.test(suffix)) return "cuda";
  if (/(^|-)rocm-/.test(suffix)) return "rocm";
  if (/(^|-)vulkan-/.test(suffix)) return "vulkan";
  return "cpu";
}

function suffixPattern(suffix: string): string {
  return suffix
    .split("*")
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("[\\d.]+");
}

export interface ReleaseAssetPlan {
  suffix: string;
  backend: GpuBackend;
  tag: string;
  main: { name: string; url: string; sha256?: string };
  /** CUDA runtime DLLs/libraries that must sit beside the binary. */
  cudart: { name: string; url: string; sha256?: string } | null;
}

interface GithubReleaseInfo {
  draft?: boolean;
  tag_name?: string;
  assets?: Array<{ name: string; browser_download_url: string; digest?: string }>;
}

function sha256Of(name: string, digest?: string): string | undefined {
  if (digest?.startsWith("sha256:")) return digest.slice("sha256:".length).toLowerCase();
  return PINNED_ASSET_DIGESTS[name];
}

/**
 * Pairs each candidate with a concrete asset (and its CUDA runtime from the
 * same release). Falls back to the pinned build when the API gave nothing.
 * Candidates with no matching asset are dropped. Exported for tests.
 */
export function planReleaseAssets(
  candidates: readonly string[],
  releases: readonly GithubReleaseInfo[] | null,
  fallbackTag: string = FALLBACK_TAG,
): ReleaseAssetPlan[] {
  const plans: ReleaseAssetPlan[] = [];
  for (const suffix of candidates) {
    const backend = backendForAsset(suffix);
    const needsCudart = backend === "cuda";
    const mainPattern = new RegExp(`^llama-.+-bin-${suffixPattern(suffix)}$`);
    const cudartPattern = new RegExp(`^cudart-llama-(?:.+-)?bin-${suffixPattern(suffix)}$`);
    let found: ReleaseAssetPlan | null = null;
    for (const release of releases ?? []) {
      if (release.draft) continue;
      const main = release.assets?.find((a) => mainPattern.test(a.name));
      if (!main) continue;
      const cudart = needsCudart ? release.assets?.find((a) => cudartPattern.test(a.name)) : undefined;
      if (needsCudart && !cudart) continue;
      found = {
        suffix,
        backend,
        tag: release.tag_name ?? "",
        main: { name: main.name, url: main.browser_download_url, sha256: sha256Of(main.name, main.digest) },
        cudart: cudart
          ? { name: cudart.name, url: cudart.browser_download_url, sha256: sha256Of(cudart.name, cudart.digest) }
          : null,
      };
      break;
    }
    if (!found && (!releases || releases.length === 0)) {
      const concreteSuffix = suffix === "ubuntu-rocm-*-x64.tar.gz" && fallbackTag === FALLBACK_TAG
        ? "ubuntu-rocm-10.0-x64.tar.gz"
        : suffix;
      if (!concreteSuffix.includes("*")) {
        const base = `https://github.com/ggml-org/llama.cpp/releases/download/${fallbackTag}`;
        const name = `llama-${fallbackTag}-bin-${concreteSuffix}`;
        // Windows CUDA runtimes carry no build tag; Linux ones do.
        const cudartName = concreteSuffix.startsWith("win-")
          ? `cudart-llama-bin-${concreteSuffix}`
          : `cudart-llama-${fallbackTag}-bin-${concreteSuffix}`;
        found = {
          suffix,
          backend,
          tag: fallbackTag,
          main: { name, url: `${base}/${name}`, sha256: sha256Of(name) },
          cudart: needsCudart
            ? { name: cudartName, url: `${base}/${cudartName}`, sha256: sha256Of(cudartName) }
            : null,
        };
      }
    }
    if (found) plans.push(found);
  }
  return plans;
}

/** Lets a binary find shared libraries that sit beside it (Linux). */
function runtimeEnv(binary: string, extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = { ...process.env, ...extra };
  if (process.platform !== "linux") return env;
  const dir = path.dirname(binary);
  const current = env.LD_LIBRARY_PATH;
  env.LD_LIBRARY_PATH = current ? `${dir}:${current}` : dir;
  return env;
}

const DEVICE_PATTERN: Partial<Record<GpuBackend, RegExp>> = {
  cuda: /^\s*CUDA\d+:/m,
  vulkan: /^\s*Vulkan\d+:/m,
  rocm: /^\s*(ROCm|HIP)\d+:/m,
};

/**
 * Checks that a freshly unpacked binary starts, and that a GPU build actually
 * sees its GPU. Recent builds load GPU backends as plugins and quietly run on
 * the CPU when the driver is missing, so `--version` alone is not enough.
 * Output this code doesn't recognise counts as a pass. Exported for tests.
 */
export function judgeDeviceListing(backend: GpuBackend, output: string): boolean {
  const pattern = DEVICE_PATTERN[backend];
  if (!pattern) return true;
  if (!/Available devices:/i.test(output)) return true;
  return pattern.test(output);
}

async function probeLlamaBinary(binary: string, backend: GpuBackend): Promise<{ ok: boolean; detail: string }> {
  const exec = async (args: string[]) => {
    try {
      const { stdout, stderr } = await execFileAsync(binary, args, {
        cwd: path.dirname(binary),
        timeout: 20_000,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
        env: runtimeEnv(binary),
      });
      return { ok: true, text: `${stdout}\n${stderr}` };
    } catch (error) {
      const failed = error as { stdout?: string; stderr?: string; message?: string };
      return { ok: false, text: `${failed.stdout ?? ""}\n${failed.stderr ?? ""}\n${failed.message ?? ""}` };
    }
  };
  const version = await exec(["--version"]);
  if (!version.ok) return { ok: false, detail: `the ${backend} build didn't start (${lastLines(version.text, 2)})` };
  if (!DEVICE_PATTERN[backend]) return { ok: true, detail: "" };
  const devices = await exec(["--list-devices"]);
  if (devices.ok && !judgeDeviceListing(backend, devices.text)) {
    return { ok: false, detail: `the ${backend} build found no usable GPU` };
  }
  return { ok: true, detail: "" };
}

interface EngineMarker {
  /** The candidate ladder this install was chosen from. */
  ladder: string[];
  /** Suffix that passed verification and the startup probe. */
  installed: string;
  backend: GpuBackend;
  tag: string;
  asset?: string;
  /** Direct child of runtimeDir containing this complete build. */
  directory?: string;
  /**
   * The pin (see {@link pinKey}) whose builds all downloaded but would not start here. That pin is not
   * fetched again; a new pin or a new ladder tries once more.
   */
  declinedPin?: string;
}

/** A build that downloaded and checked out but cannot run on this computer. Fetching it again won't help. */
class EngineRejected extends Error {}

/** A download failure that another attempt can fix: a drop, a stall or a busy server. */
class EngineDownloadRetryable extends Error {}

/** Filesystem failures that retrying the network cannot fix. */
const FATAL_FILE_ERRORS = new Set(["ENOSPC", "EDQUOT", "EACCES", "EPERM", "EROFS", "EISDIR", "ENOTDIR"]);

function isRetryableEngineDownloadError(error: unknown): boolean {
  if (error instanceof EngineDownloadRetryable) return true;
  if (!(error instanceof Error)) return false;
  if (FATAL_FILE_ERRORS.has((error as { code?: string }).code ?? "")) return false;
  // Plain Errors are our own fatal ones (HTTP 4xx, rate limits). Network failures come
  // from fetch and the body stream as TypeError("fetch failed") or "terminated".
  return error instanceof TypeError || /terminated|ECONNRESET|ETIMEDOUT|EPIPE|socket|other side closed/i.test(
    `${error.message} ${String((error as { cause?: unknown }).cause ?? "")}`,
  );
}

async function sizeOnDisk(file: string): Promise<number> {
  return stat(file).then((info) => info.size, () => 0);
}

/** Names the pinned builds for a ladder, so a change to either is seen. */
function pinKey(ladder: readonly string[], plans: readonly ReleaseAssetPlan[]): string {
  return `${ladder.join("|")}@${plans.map((plan) => `${plan.tag}:${plan.main.name}`).join(",")}`;
}

const MARKER_FILE = ".cloudless-engine.json";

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

/** Prompt for a short conversation title. Shared by every engine. */
export function buildTitleMessages(userMessage: string, assistantMessage: string): ChatCompletionInputMessage[] {
  const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…` : text);
  return [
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
  ];
}

export function cleanTitle(raw: string): string | null {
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

export class InferenceStallError extends Error {
  constructor() {
    super("The local model stopped responding. Try sending your message again.");
    this.name = "InferenceStallError";
  }
}

function timeoutFromEnv(value: string | undefined, fallback: number): number {
  const ms = Number(value);
  return Number.isInteger(ms) && ms > 0 && ms <= 2_147_483_647 ? ms : fallback;
}

/** Tracks silence on one completion request, including the wait for response headers. */
export class InferenceWatchdog {
  private readonly controller = new AbortController();
  readonly signal: AbortSignal;
  private readonly firstTokenMs = timeoutFromEnv(process.env.CLOUDLESS_FIRST_TOKEN_TIMEOUT_MS, 90_000);
  private readonly interTokenMs = timeoutFromEnv(process.env.CLOUDLESS_STALL_TIMEOUT_MS, 45_000);
  private transportTimer?: NodeJS.Timeout;
  private progressTimer?: NodeJS.Timeout;
  private terminalTimer?: NodeJS.Timeout;
  private terminalSeen = false;
  /** Prompt tokens the engine last reported as read, so a repeated report is not taken as progress. */
  private promptProcessed = -1;

  constructor(userSignal?: AbortSignal) {
    this.signal = userSignal ? AbortSignal.any([userSignal, this.controller.signal]) : this.controller.signal;
  }

  async fetch(url: string, init: RequestInit): Promise<Response> {
    this.signal.throwIfAborted();
    this.clear();
    this.terminalSeen = false;
    this.promptProcessed = -1;
    this.transportTimer = this.arm(this.firstTokenMs);
    this.progressTimer = this.arm(this.firstTokenMs);
    // Retry only an explicit refusal. A socket reset before headers does not prove
    // that the engine rejected this POST: it may already be generating a reply.
    // Replaying it would queue duplicate work behind that unseen generation.
    for (let attempt = 0; ; attempt++) {
      const response = await fetch(url, { ...init, signal: this.signal });
      if (attempt || (response.status !== 503 && response.status !== 429)) return response;
      void response.body?.cancel().catch(() => undefined);
      await delay(75, undefined, { signal: this.signal });
    }
  }

  async *readBody(body: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
    const reader = body.getReader();
    let closed = false;
    const cancel = () => {
      if (closed) return;
      closed = true;
      // A transport may reject cancellation, or wait for its peer to close. Neither
      // should delay the redirected round. cancel() settles outstanding read()s.
      void reader.cancel(this.signal.reason).catch(() => undefined);
    };
    this.signal.addEventListener("abort", cancel, { once: true });
    try {
      for (;;) {
        this.signal.throwIfAborted();
        const { done, value } = await reader.read();
        this.signal.throwIfAborted();
        if (done) {
          closed = true;
          return;
        }
        yield value;
      }
    } finally {
      this.signal.removeEventListener("abort", cancel);
      cancel();
      reader.releaseLock();
    }
  }

  receivedBytes(): void {
    clearTimeout(this.transportTimer);
    this.transportTimer = this.arm(this.interTokenMs);
  }

  receivedProgress(): void {
    if (this.terminalSeen) return;
    clearTimeout(this.progressTimer);
    this.progressTimer = this.arm(this.interTokenMs);
  }

  /**
   * The engine reports how much of a long prompt it has read before the first token. Each report
   * that moves forward grants a fresh first-token budget, so a big prompt on a slow computer is not
   * mistaken for a hang. A report that repeats the same count is not progress.
   */
  receivedPromptProgress(processed: unknown): void {
    if (this.terminalSeen || typeof processed !== "number" || !Number.isFinite(processed)) return;
    if (processed <= this.promptProcessed) return;
    this.promptProcessed = processed;
    clearTimeout(this.progressTimer);
    clearTimeout(this.transportTimer);
    this.progressTimer = this.arm(this.firstTokenMs);
    this.transportTimer = this.arm(this.firstTokenMs);
  }

  /** Starts a non-extendable finish deadline once the first terminal frame arrives. */
  receivedTerminal(): void {
    if (this.terminalSeen) return;
    this.terminalSeen = true;
    clearTimeout(this.progressTimer);
    this.terminalTimer = this.arm(this.interTokenMs);
  }

  get stallError(): InferenceStallError | undefined {
    return this.controller.signal.reason;
  }

  private arm(ms: number): NodeJS.Timeout {
    return setTimeout(() => {
      if (!this.signal.aborted) this.controller.abort(new InferenceStallError());
    }, ms).unref();
  }

  clear(): void {
    clearTimeout(this.transportTimer);
    clearTimeout(this.progressTimer);
    clearTimeout(this.terminalTimer);
  }
}

export function isTextDelta(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

export function isToolCallDelta(call: ToolCallDeltaChunk | null): boolean {
  if (!call || typeof call !== "object") return false;
  const { id, function: fn } = call;
  const fields = [id, fn?.name, fn?.arguments];
  return fields.every((field) => field == null || typeof field === "string") && fields.some(isTextDelta);
}

interface ServerProcess {
  thinkingControls: Awaited<ReturnType<typeof readThinkingControls>>;
  child: ChildProcess;
  lastUsedAt?: number;
  port: number;
  modelId: string;
  mmprojPath: string | null;
  /** The `--ctx-size` this server runs with. */
  contextSize: number;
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
  /** A failed upgrade is retried on the next app start, not every setup refresh. */
  private managedUpgradeAttempted = false;

  private server: ServerProcess | null = null;
  private activeModelId: string | null = null;
  private loadingModelId: string | null = null;
  private switchChain: Promise<void> = Promise.resolve();
  private logStream: WriteStream | null = null;
  private stderrTail = "";
  private exitHookInstalled = false;
  private readonly features = new Map<string, Promise<RuntimeFeatures>>();
  /** Probed `--mmproj` support for the active llama-server binary; null until probed. */
  private mmprojSupported: boolean | null = null;
  /** Bumped by stop(); loads queued before a stop give up instead of spawning. */
  private stopEpoch = 0;
  /** Backend of the managed build that passed the probe, when known. */
  private installedBackend: GpuBackend | null = null;
  private readonly probes = new ProbeProcesses();
  /**
   * Engine download pacing. A connection with no new bytes for `stallMs` is dropped and resumed.
   * Attempts that receive nothing use `retryDelaysMs`; a download that has not received a byte
   * yet gets only the first entry, so an offline start still fails quickly.
   */
  private readonly engineDownload = { stallMs: 60_000, retryDelaysMs: [1_000, 3_000, 10_000, 30_000] };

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
    if (this.server && !this.server.exited && this.binaryPath) {
      return { path: this.binaryPath, source: this.source };
    }
    if (this.source === "downloading") return { path: null, source: "downloading" };
    const name = this.binaryName;
    const candidates: Array<{ path: string; source: RuntimeSource }> = [];

    const fromEnv = process.env.CLOUDLESS_LLAMA_SERVER_PATH?.trim();
    if (process.env.CLOUDLESS_MAC_APP_STORE === "1") {
      if (fromEnv && await isExecutable(fromEnv)) return this.setRuntime(fromEnv, "bundled");
      this.binaryPath = null;
      this.source = "missing";
      this.progress = 0;
      return { path: null, source: "missing" };
    }
    if (fromEnv) candidates.push({ path: fromEnv, source: "bundled" });
    const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
    if (resourcesPath) {
      candidates.push(
        { path: path.join(resourcesPath, "runtime", process.arch, name), source: "bundled" },
        { path: path.join(resourcesPath, "runtime", name), source: "bundled" },
      );
    }
    candidates.push({ path: await this.managedBinaryPath(), source: "managed" });
    if (process.platform !== "win32") {
      candidates.push(
        { path: "/opt/homebrew/bin/llama-server", source: "system" },
        { path: "/usr/local/bin/llama-server", source: "system" },
      );
    }

    for (const candidate of candidates) {
      if (!(await isExecutable(candidate.path))) continue;
      // Only our managed install follows the pin. Bundled and system engines
      // retain their own update policy. A failed upgrade stays usable this run.
      if (candidate.source === "managed" && !this.managedUpgradeAttempted && !(await this.managedMatchesPin())) {
        this.binaryPath = null;
        this.source = "missing";
        this.progress = 0;
        this.emitRuntime();
        return { path: null, source: "missing" };
      }
      return this.setRuntime(candidate.path, candidate.source);
    }

    try {
      const finder = process.platform === "win32" ? "where" : "which";
      const { stdout } = await this.probes.exec(finder, [name], { timeout: 3000, windowsHide: true });
      const found = stdout.split(/\r?\n/).map((l) => l.trim()).find(Boolean);
      if (found && (await isExecutable(found))) return this.setRuntime(found, "system");
    } catch {
      // not on PATH
    }

    if (this.getRuntimeInfo().source !== "downloading") {
      this.binaryPath = null;
      this.source = "missing";
      this.progress = 0;
      this.emitRuntime();
    }
    return { path: null, source: "missing" };
  }

  private setRuntime(binaryPath: string, source: RuntimeSource) {
    if (this.binaryPath !== binaryPath) this.mmprojSupported = null;
    this.binaryPath = binaryPath;
    this.source = source;
    this.progress = 1;
    void this.getFeatures(binaryPath).catch(() => undefined);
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
    const known = this.binaryPath;
    if (known && this.source !== "downloading") {
      if (await isExecutable(known)) return known;
      // The engine went away while the app was open (uninstalled, quarantined by antivirus, its
      // folder removed). Forget it and find or fetch it again, instead of failing every load.
      // Another caller may have started a fresh install during the check; leave that alone.
      if (this.binaryPath === known && (this.source as RuntimeSource) !== "downloading") {
        this.writeLog(`[${new Date().toISOString()}] engine at ${known} is gone; looking for it again\n`);
        this.features.delete(known);
        this.binaryPath = null;
        this.source = "missing";
        this.progress = 0;
        this.emitRuntime();
      }
    }
    if (!this.ensurePromise) {
      this.ensurePromise = this.doEnsureRuntime(onProgress).finally(() => {
        this.ensurePromise = null;
      });
    }
    return this.ensurePromise;
  }

  /** The GPU backend the running engine build uses, best known. */
  getInstalledBackend(): GpuBackend {
    if (this.installedBackend) return this.installedBackend;
    const wanted = gpuBackendOf(this.hardware);
    // A bundled or system build: Metal on Apple silicon, otherwise assume the ladder's top pick.
    return wanted;
  }

  /** The ladder for this machine, best first. */
  private get ladder(): string[] {
    return releaseAssetCandidates(process.platform, process.arch, gpuBackendOf(this.hardware));
  }

  private get markerPath(): string {
    return path.join(this.paths.runtimeDir, MARKER_FILE);
  }

  private async readMarker(): Promise<EngineMarker | null> {
    try {
      const parsed = JSON.parse(await readFile(this.markerPath, "utf8")) as Partial<EngineMarker>;
      if (!Array.isArray(parsed.ladder) || typeof parsed.installed !== "string") return null;
      return parsed as EngineMarker;
    } catch {
      return null;
    }
  }

  private async writeMarker(marker: EngineMarker): Promise<void> {
    const temporary = `${this.markerPath}.${randomBytes(8).toString("hex")}.tmp`;
    try {
      await writeFile(temporary, JSON.stringify(marker, null, 2));
      await rename(temporary, this.markerPath);
    } finally {
      await rm(temporary, { force: true }).catch(() => undefined);
    }
  }

  private async managedBinaryPath(): Promise<string> {
    const marker = await this.readMarker();
    // Never allow marker content to select or delete files outside runtimeDir.
    const directory = marker?.directory;
    return path.join(this.paths.runtimeDir, typeof directory === "string" && /^\.build-[a-f0-9]+$/.test(directory) ? directory : "", this.binaryName);
  }

  private async managedMatchesPin(): Promise<boolean> {
    const marker = await this.readMarker();
    if (!marker) return false;
    if (marker.backend) this.installedBackend = marker.backend;
    const plans = planReleaseAssets(this.ladder, null);
    if (marker.ladder.join("|") !== this.ladder.join("|")) return false;
    // No pinned build for this ladder: a managed engine came from a fetched release, so keep it.
    if (plans.length === 0) return true;
    if (marker.declinedPin === pinKey(this.ladder, plans)) return true;
    return plans.some((plan) =>
      marker.tag === plan.tag && marker.installed === plan.suffix &&
      (marker.asset === undefined || marker.asset === plan.main.name),
    );
  }

  private async removeOldManagedBuild(oldBinary: string, newBinary: string): Promise<void> {
    if (oldBinary === newBinary || (this.server && !this.server.exited)) return;
    const oldDir = path.dirname(oldBinary);
    if (oldDir !== this.paths.runtimeDir) {
      if (path.dirname(oldDir) === this.paths.runtimeDir && /^\.build-[a-f0-9]+$/.test(path.basename(oldDir))) {
        await rm(oldDir, { recursive: true, force: true });
      }
      return;
    }
    // Legacy installs shared runtimeDir with MLX, speech and image engines.
    // Remove only llama.cpp binaries/libraries, never those engines' folders.
    for (const entry of await readdir(this.paths.runtimeDir, { withFileTypes: true })) {
      const isLlamaFile = /^(?:(?:llama|ggml)(?:-[\w-]+)?(?:\.exe)?|ggml-metal\.(?:metal|metallib)|(?:lib)?(?:llama[^.]*|ggml[^.]*|mtmd|cudart[^.]*|cublas[^.]*|nvrtc[^.]*)(?:\.\d+)*\.(?:dll|dylib|so(?:\.\d+)*))$/.test(entry.name);
      const isLlamaLicense = entry.isFile() && entry.name === "LICENSE" &&
        /ggml|Georgi Gerganov|llama\.cpp/i.test(await readFile(path.join(this.paths.runtimeDir, entry.name), "utf8"));
      if ((entry.isFile() || entry.isSymbolicLink()) && (isLlamaFile || isLlamaLicense)) {
        await rm(path.join(this.paths.runtimeDir, entry.name), { force: true });
      }
    }
  }

  private async doEnsureRuntime(
    onProgress?: (progress: number, detail: string) => void,
  ): Promise<string> {
    const detected = await this.detectRuntime();
    if (detected.path) return detected.path;
    if (process.env.CLOUDLESS_MAC_APP_STORE === "1") throw new Error("The bundled chat engine is missing. Reinstall Cloudless from the Mac App Store.");

    const report = (progress: number, detail: string) => {
      this.progress = progress;
      this.emitRuntime();
      onProgress?.(progress, detail);
    };

    const ladder = this.ladder;
    const existingManaged = await this.managedBinaryPath();
    this.managedUpgradeAttempted = true;
    let declined: string | null = null;
    this.source = "downloading";
    report(0, "Finding the AI engine");
    try {
      if (ladder.length === 0) {
        throw new Error(`Cloudless doesn't support ${process.platform} on ${process.arch} yet.`);
      }
      const pinnedPlans = planReleaseAssets(ladder, null);
      const plans = pinnedPlans.length > 0 ? pinnedPlans : planReleaseAssets(ladder, await fetchReleases());
      if (plans.length === 0) throw new Error("No engine build was found for this computer.");
      await mkdir(this.paths.runtimeDir, { recursive: true });

      const failures: string[] = [];
      let rejected = 0;
      for (const [index, plan] of plans.entries()) {
        const label = plans.length > 1 ? ` (${describeBackend(plan.backend)})` : "";
        try {
          const binary = await this.installPlan(plan, (fraction, detail) => report(fraction, `${detail}${label}`));
          this.installedBackend = plan.backend;
          this.features.delete(binary);
          report(1, "AI engine ready");
          const selected = this.setRuntime(binary, "managed").path;
          await this.removeOldManagedBuild(existingManaged, binary).catch(() => undefined);
          return selected;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          failures.push(message);
          if (error instanceof EngineRejected) rejected += 1;
          this.writeLog(`[${new Date().toISOString()}] engine ${plan.main.name} failed: ${message}\n`);
          if (index < plans.length - 1) report(0, "Trying another AI engine build");
        }
      }
      // Every pinned build downloaded but none would start here: stop fetching this pin on each launch.
      if (pinnedPlans.length > 0 && rejected === plans.length) declined = pinKey(ladder, pinnedPlans);
      throw new Error(failures[failures.length - 1] ?? "The engine couldn't start.");
    } catch (error) {
      // Keep the old engine. A network or checksum failure leaves the marker as it was, so the next
      // app start tries the pin again.
      if (await isExecutable(existingManaged)) {
        const old = await this.readMarker();
        this.installedBackend = old?.backend ?? null;
        if (declined) {
          await this.writeMarker({
            ...(old ?? { installed: "kept", backend: "cpu", tag: "" }),
            ladder,
            declinedPin: declined,
          }).catch(() => undefined);
        }
        return this.setRuntime(existingManaged, "managed").path;
      }
      this.binaryPath = null;
      this.source = "missing";
      this.progress = 0;
      this.emitRuntime();
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Couldn't set up the AI engine: ${message}`);
    }
  }

  /**
   * Downloads and unpacks one build into a staging folder, adds its CUDA
   * runtime, and probes it. Only a build that passes is moved into runtimeDir,
   * so a failed GPU build never leaves files beside the next one.
   */
  private async installPlan(
    plan: ReleaseAssetPlan,
    report: (progress: number, detail: string) => void,
  ): Promise<string> {
    const stamp = randomBytes(12).toString("hex");
    const buildDir = path.join(this.paths.runtimeDir, `.build-${stamp}`);
    let committed = false;
    const archivePath = path.join(this.paths.runtimeDir, `.download-${stamp}-${plan.main.name}`);
    const cudartArchive = plan.cudart
      ? path.join(this.paths.runtimeDir, `.download-${stamp}-${plan.cudart.name}`)
      : null;
    const stagingDir = path.join(this.paths.runtimeDir, `.staging-${stamp}`);
    const share = plan.cudart ? 0.75 : 0.9;
    try {
      if (!plan.main.sha256 || (plan.cudart && !plan.cudart.sha256)) {
        throw new Error("No SHA-256 digest is available for this AI engine build.");
      }
      await this.downloadFile(plan.main.url, archivePath, (fraction) =>
        report(fraction * share, "Downloading the AI engine"),
        plan.main.sha256,
      );
      if (plan.cudart && cudartArchive) {
        await this.downloadFile(plan.cudart.url, cudartArchive, (fraction) =>
          report(share + fraction * (0.9 - share), "Downloading the GPU runtime"),
          plan.cudart.sha256,
        );
      }
      report(0.92, "Unpacking the AI engine");
      const mainDir = path.join(stagingDir, "main");
      await mkdir(mainDir, { recursive: true });
      // bsdtar (macOS, Windows 10+) and GNU tar both read .tar.gz; bsdtar also reads .zip.
      const tar = engineArchiveTool();
      await execFileAsync(tar, ["-xf", archivePath, "-C", mainDir], { timeout: 120_000, windowsHide: true });
      const extracted = await findFileRecursive(mainDir, this.binaryName);
      if (!extracted) throw new EngineRejected("The engine download did not contain llama-server.");
      const sourceDir = path.dirname(extracted);

      if (cudartArchive) {
        const cudartDir = path.join(stagingDir, "cudart");
        await mkdir(cudartDir, { recursive: true });
        await execFileAsync(tar, ["-xf", cudartArchive, "-C", cudartDir], { timeout: 120_000, windowsHide: true });
        // The CUDA runtime libraries must sit beside the binary.
        for (const file of await listFilesRecursive(cudartDir)) {
          await rename(file, path.join(sourceDir, path.basename(file)));
        }
      }

      if (process.platform !== "win32") await chmod(extracted, 0o755);
      if (process.platform === "darwin") {
        await execFileAsync("xattr", ["-dr", "com.apple.quarantine", stagingDir]).catch(() => undefined);
      }

      report(0.96, "Checking the AI engine");
      const probe = await probeLlamaBinary(extracted, plan.backend);
      if (!probe.ok) throw new EngineRejected(probe.detail);

      // Publish the complete verified build with one rename. Until the marker
      // switches atomically, detection still selects the complete old build.
      await rename(sourceDir, buildDir);
      const binary = path.join(buildDir, this.binaryName);
      await this.writeMarker({
        ladder: this.ladder,
        installed: plan.suffix,
        backend: plan.backend,
        tag: plan.tag,
        asset: plan.main.name,
        directory: path.basename(buildDir),
      });
      committed = true;
      return binary;
    } finally {
      if (!committed) await rm(buildDir, { recursive: true, force: true });
      await rm(archivePath, { force: true }).catch(() => undefined);
      if (cudartArchive) await rm(cudartArchive, { force: true }).catch(() => undefined);
      await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private async downloadFile(
    url: string,
    destination: string,
    onProgress: (fraction: number) => void,
    expectedSha256?: string,
  ): Promise<void> {
    // A slow link is fine as long as bytes keep arriving: there is no cap on the whole transfer.
    // A drop or stall resumes from the bytes already on disk instead of failing the build.
    const { retryDelaysMs } = this.engineDownload;
    let failuresWithoutProgress = 0;
    // The most bytes ever on disk in this call. Only a new high-water mark resets the budget, so a
    // server that ignores Range and drops at varying points cannot keep the loop going forever.
    let mostBytes = 0;
    let total = 0;
    for (;;) {
      try {
        total = await this.downloadFileAttempt(url, destination, onProgress, total);
        break;
      } catch (error) {
        const after = await sizeOnDisk(destination);
        failuresWithoutProgress = after > mostBytes ? 0 : failuresWithoutProgress + 1;
        mostBytes = Math.max(mostBytes, after);
        // Before the first byte, allow one quick retry only, so being offline is not a long wait.
        const budget = mostBytes > 0 ? retryDelaysMs.length : Math.min(1, retryDelaysMs.length);
        if (!isRetryableEngineDownloadError(error) || failuresWithoutProgress > budget) {
          await rm(destination, { force: true }).catch(() => undefined);
          throw error;
        }
        const message = error instanceof Error ? error.message : String(error);
        this.writeLog(`[${new Date().toISOString()}] engine download interrupted at ${after} bytes (${message}); resuming\n`);
        await new Promise((resolve) => setTimeout(resolve, retryDelaysMs[Math.max(0, failuresWithoutProgress - 1)]));
      }
    }
    if (expectedSha256) {
      const hash = createHash("sha256");
      for await (const chunk of createReadStream(destination)) hash.update(chunk as Buffer);
      if (hash.digest("hex") !== expectedSha256.toLowerCase()) {
        await rm(destination, { force: true }).catch(() => undefined);
        throw new Error("The downloaded AI engine failed its integrity check (SHA-256 mismatch).");
      }
    }
    onProgress(1);
  }

  /** One HTTP request, resuming from the bytes in `destination`. Resolves with the full size, or 0 if unknown. */
  private async downloadFileAttempt(
    url: string,
    destination: string,
    onProgress: (fraction: number) => void,
    knownTotal: number,
  ): Promise<number> {
    let offset = await sizeOnDisk(destination);
    const stall = new AbortController();
    let stallTimer: NodeJS.Timeout | undefined;
    const armStall = () => {
      clearTimeout(stallTimer);
      stallTimer = setTimeout(() => stall.abort(), this.engineDownload.stallMs);
    };
    armStall();
    try {
      const headers: Record<string, string> = { "User-Agent": USER_AGENT };
      if (offset > 0) headers.Range = `bytes=${offset}-`;
      const response = await fetch(url, { headers, redirect: "follow", signal: stall.signal });
      if (response.status === 416) {
        // The bytes on disk do not fit the file the server has. Start over.
        await response.body?.cancel().catch(() => undefined);
        await rm(destination, { force: true });
        throw new EngineDownloadRetryable("The engine download restarted after a size mismatch");
      }
      if (!response.ok || !response.body) {
        await response.body?.cancel().catch(() => undefined);
        if (response.status === 403 || response.status === 429) {
          throw new Error("GitHub rate-limited the engine download. Wait a few minutes and try again.");
        }
        const message = `Engine download failed (${response.status})`;
        if (response.status >= 500 || response.status === 408) throw new EngineDownloadRetryable(message);
        throw new Error(message);
      }
      let total: number;
      if (response.status === 206) {
        const range = /^bytes (\d+)-\d+\/(\d+|\*)$/i.exec(response.headers.get("content-range")?.trim() ?? "");
        if (!range || Number(range[1]) !== offset) {
          await response.body.cancel().catch(() => undefined);
          await rm(destination, { force: true });
          throw new EngineDownloadRetryable("The engine download restarted after a range mismatch");
        }
        total = range[2] === "*" ? knownTotal : Number(range[2]);
      } else {
        // A full reply: the server ignored the Range header, or there was nothing to resume.
        offset = 0;
        total = Number(response.headers.get("content-length") ?? 0);
      }
      let received = offset;
      let lastReport = 0;
      const body = Readable.fromWeb(response.body as unknown as WebReadableStream<Uint8Array>);
      body.on("data", (chunk: Buffer) => {
        armStall();
        received += chunk.length;
        const now = Date.now();
        if (total > 0 && now - lastReport > 150) {
          lastReport = now;
          onProgress(Math.min(received / total, 1));
        }
      });
      await pipeline(body, createWriteStream(destination, { flags: offset > 0 ? "a" : "w" }));
      if (total > 0 && received < total) {
        throw new EngineDownloadRetryable(`The engine download ended early at ${received} of ${total} bytes`);
      }
      return total;
    } catch (error) {
      if (stall.signal.aborted) throw new EngineDownloadRetryable("The engine download stalled");
      throw error;
    } finally {
      clearTimeout(stallTimer);
    }
  }

  /* ----------------------------- model server ---------------------------- */

  getActiveModelId(): string | null {
    return this.activeModelId;
  }

  getLoadingModelId(): string | null {
    return this.loadingModelId;
  }

  supportsVision(): boolean {
    return this.mmprojSupported !== false;
  }

  ensureModelLoaded(
    modelId: string,
    modelPath: string,
    contextLength: number,
    signal?: AbortSignal,
    mmprojPath?: string | null,
    onRecovery?: () => void,
  ): Promise<void> {
    if (signal?.aborted) {
      const error = new Error("The request was stopped.");
      error.name = "AbortError";
      return Promise.reject(error);
    }
    const epoch = this.stopEpoch;
    let started = false;
    const run = this.switchChain.then(() => {
      started = true;
      return this.loadModel(modelId, modelPath, contextLength, epoch, signal, mmprojPath ?? null, onRecovery);
    });
    // Keep the chain alive after a failure so the next request can try again.
    this.switchChain = run.catch(() => undefined);
    if (!signal) return run;
    // If the user stops while queued behind a background warm-up, detach immediately.
    return new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        if (started) return;
        const error = new Error("The request was stopped.");
        error.name = "AbortError";
        reject(error);
      };
      signal.addEventListener("abort", onAbort, { once: true });
      run.then(
        () => {
          signal.removeEventListener("abort", onAbort);
          resolve();
        },
        (error) => {
          signal.removeEventListener("abort", onAbort);
          reject(error);
        },
      );
    });
  }

  private isServing(modelId: string, mmprojPath: string | null = null, contextSize?: number): boolean {
    if (this.activeModelId !== modelId || this.server === null || this.server.exited) return false;
    // A context window chosen in the advanced controls changes --ctx-size, which needs a restart.
    if (contextSize !== undefined && this.server.contextSize !== contextSize) return false;
    // If a turn needs a vision projector, require that exact projector to be loaded;
    // text turns reuse an already-loaded vision server without triggering a restart.
    if (mmprojPath && this.server.mmprojPath !== mmprojPath) return false;
    return true;
  }

  private getFeatures(binary: string): Promise<RuntimeFeatures> {
    let probe = this.features.get(binary);
    if (!probe) {
      const pending = probeRuntimeFeatures(binary, this.probes).then((features) => {
        // A failed probe (timeout, crash) must not pin "no optional flags" for the session.
        if (!features.parallel && this.features.get(binary) === pending) {
          this.features.delete(binary);
        } else {
          this.mmprojSupported = features.mmproj;
        }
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
    signal?: AbortSignal,
    mmprojPath: string | null = null,
    onRecovery?: () => void,
  ): Promise<void> {
    const assertNotStopped = () => {
      if (signal?.aborted) {
        const error = new Error("The request was stopped.");
        error.name = "AbortError";
        throw error;
      }
      if (epoch !== this.stopEpoch) throw new Error("The AI engine was stopped.");
    };
    assertNotStopped();
    const tier = this.hardware.tier;
    const longContext = llamaLongContextSettings(
      modelId,
      this.hardware.totalMemoryGB,
      effectiveContextLength(contextLength, tier, process.env, this.hardware.totalMemoryGB, modelId),
    );
    const contextSize = longContext.contextTokens;
    const current = this.server;
    if (current && this.isServing(modelId, mmprojPath, contextSize)) {
      const healthy = await canReuseEngine(current, signal);
      assertNotStopped();
      if (healthy && this.server === current && !current.exited) return;
      onRecovery?.();
      if (this.server === current) {
        await this.stopServer();
        this.setModelState(null, null);
        assertNotStopped();
      }
    }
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

    let resolvedMmproj: string | null = null;
    if (mmprojPath) {
      if (!features.mmproj) {
        this.setModelState(null, null);
        throw new Error(
          "This llama-server binary does not support local image vision (--mmproj). Update your runtime to send pictures.",
        );
      }
      try {
        await access(mmprojPath, fsConstants.R_OK);
        resolvedMmproj = mmprojPath;
      } catch {
        this.setModelState(null, null);
        throw new Error("This model's vision projector file is missing. Try sending the image again.");
      }
    }

    let port: number;
    try {
      port = await getFreePort();
      assertNotStopped();
    } catch (error) {
      this.setModelState(null, null);
      throw error;
    }
    const args = buildServerArgs({
      modelPath,
      mmprojPath: resolvedMmproj,
      port,
      contextSize,
      tier,
      gpuOffload: this.hardware.gpuAcceleration !== "cpu",
      backend: this.installedBackend ?? gpuBackendOf(this.hardware),
      backendConfirmed: this.installedBackend !== null || this.hardware.isAppleSilicon,
      features,
      ...(longContext.kvCacheType ? { kvCacheType: longContext.kvCacheType } : {}),
    });

    // Passed by environment so it never shows in `ps` output or the log.
    const apiKey = features.apiKey ? randomBytes(24).toString("hex") : null;

    this.stderrTail = "";
    await this.openLog();
    this.writeLog(`\n[${new Date().toISOString()}] starting ${binary} ${args.join(" ")}\n`);

    const thinkingControls = await readThinkingControls(modelPath);
    let child: ChildProcess;
    try {
      assertNotStopped();
      child = spawn(binary, args, {
        cwd: path.dirname(binary),
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        env: runtimeEnv(binary, apiKey ? { LLAMA_API_KEY: apiKey } : undefined),
      });
    } catch (error) {
      this.setModelState(null, null);
      throw error;
    }
    const server: ServerProcess = { thinkingControls, child, port, modelId, mmprojPath: resolvedMmproj, contextSize, exited: false, apiKey };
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
    const waitSignal = signal ? AbortSignal.any([healthAbort.signal, signal]) : healthAbort.signal;
    try {
      await Promise.race([this.waitForHealth(port, waitSignal), exited]);
      assertNotStopped();
    } catch (error) {
      if (this.server === server) await this.stopServer();
      this.setModelState(null, null);
      if (signal?.aborted) {
        const abortErr = new Error("The request was stopped.");
        abortErr.name = "AbortError";
        throw abortErr;
      }
      throw error;
    } finally {
      healthAbort.abort();
    }
    server.lastUsedAt = Date.now();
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
      await delay(250, undefined, { signal });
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
    let promptTokensPerSecond: number | null = null;
    let loadMs: number | null = null;
    let aborted = false;
    let finishReason: string | null = null;
    const toolAcc = new ToolCallAccumulator();
    // Raw content including any inline <tool_call> blocks; `content` holds only what was shown.
    let rawContent = "";
    const filterInlineToolCalls = Boolean(
      options.tools?.length
        || options.stripInlineToolCalls
        || options.messages.some((message) => message.role === "tool" || Boolean(message.tool_calls?.length)),
    );
    const toolFilter = filterInlineToolCalls ? new InlineToolCallStreamFilter() : null;

    const parser = new ReplyFormatParser(new ThinkStreamParser());
    const finish = (): StreamCompletionResult => {
      const end = Date.now();
      if (reasoningStart !== null && reasoningEnd === null) reasoningEnd = end;
      let tokensPerSecond = serverTps;
      if (tokensPerSecond === null && firstTokenAt !== null && tokenCount > 1) {
        const seconds = (end - firstTokenAt) / 1000;
        if (seconds > 0) tokensPerSecond = (tokenCount - 1) / seconds;
      }
      let finalContent = content.trim();
      let toolCalls = toolAcc.finish();
      // gpt-oss writes its calls in Harmony text when the engine does not parse them for it.
      if (toolCalls.length === 0 && options.tools?.length && parser.toolCalls.length) toolCalls = [...parser.toolCalls];
      if (toolCalls.length === 0 && options.tools?.length && /<tool_call>/i.test(rawContent)) {
        const fallback = extractInlineToolCalls(rawContent.trim());
        if (fallback.toolCalls.length > 0) {
          finalContent = fallback.cleanedContent;
          toolCalls = fallback.toolCalls;
        }
      }
      if (filterInlineToolCalls && hasInlineToolCallMarkup(finalContent)) {
        finalContent = stripInlineToolCallBlocks(finalContent);
      }
      return {
        engine: "llama",
        loadMs,
        promptTokensPerSecond,
        content: finalContent,
        reasoning: reasoning.trim() ? reasoning.trim() : null,
        reasoningDurationMs:
          reasoningStart !== null && reasoningEnd !== null ? reasoningEnd - reasoningStart : null,
        tokensPerSecond: tokensPerSecond !== null ? Math.round(tokensPerSecond * 10) / 10 : null,
        aborted,
        ...(finishReason ? { finishReason } : {}),
        ...(toolCalls.length > 0 ? { toolCalls } : {}),
      };
    };

    if (options.signal?.aborted) {
      aborted = true;
      return finish();
    }

    // Always go through the switch queue so a request never races a model swap.
    const mmprojPath = options.mmprojPath ?? null;
    let needsLoad = !this.isServing(
      options.modelId,
      mmprojPath,
      llamaLongContextSettings(
        options.modelId,
        this.hardware.totalMemoryGB,
        effectiveContextLength(options.contextLength, this.hardware.tier, process.env, this.hardware.totalMemoryGB, options.modelId),
      ).contextTokens,
    );
    if (needsLoad) options.onModelLoading?.();
    const onRecovery = () => {
      if (!needsLoad) options.onModelLoading?.();
      needsLoad = true;
    };
    const loadStartedAt = performance.now();
    try {
      await this.ensureModelLoaded(
        options.modelId,
        options.modelPath,
        options.contextLength,
        options.signal,
        mmprojPath,
        onRecovery,
      );
      if (needsLoad) loadMs = performance.now() - loadStartedAt;
    } catch (error) {
      if (options.signal?.aborted || (error instanceof Error && error.name === "AbortError")) {
        aborted = true;
        return finish();
      }
      throw error;
    }
    if (needsLoad) options.onModelReady?.();
    if (options.signal?.aborted) {
      aborted = true;
      return finish();
    }
    const server = this.server;
    if (!server) throw new Error("The AI engine isn't running.");

    let contentStarted = false;
    const handle = (chunk: StreamChunk) => {
      if (options.signal?.aborted) return;
      const now = Date.now();
      if (chunk.type === "reasoning") {
        if (options.enableThinking === false) return;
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
      rawContent += delta;
      const visible = toolFilter ? toolFilter.push(delta) : delta;
      if (!visible) return;
      content += visible;
      onChunk({ type: "content", delta: visible });
    };
    const flushContent = () => {
      for (const piece of parser.flush()) handle(piece);
      const tail = toolFilter?.flush();
      if (tail && !options.signal?.aborted) {
        content += tail;
        onChunk({ type: "content", delta: tail });
      }
    };

    const watchdog = new InferenceWatchdog(options.signal);
    try {
      const send = (messages: StreamCompletionOptions["messages"]) => watchdog.fetch(`http://127.0.0.1:${server.port}/v1/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "text/event-stream",
          ...authHeaders(server),
        },
        body: JSON.stringify({
          model: options.modelId,
          messages: normalizeMessagesForChatTemplate(messages),
          stream: true,
          temperature: options.temperature ?? 0.7,
          cache_prompt: true,
          // Reports prompt reading as it goes, so the stall watchdog can tell a long prompt from a hang.
          return_progress: true,
          ...(options.maxTokens !== undefined ? { max_tokens: options.maxTokens } : {}),
          ...(options.responseFormat ? { response_format: options.responseFormat } : {}),
          ...(options.tools?.length ? { tools: options.tools, tool_choice: options.toolChoice ?? "auto" } : {}),
          ...(options.tools?.length && options.parallelToolCalls !== undefined ? { parallel_tool_calls: options.parallelToolCalls } : {}),
          ...chatTemplateKwargs(options, server.thinkingControls),
        }),
      });
      let response = await send(options.messages);
      if (!response.ok && !mmprojPath && messagesHaveImages(options.messages)) {
        // This model was loaded without a vision projector. Retry once with image placeholders
        // so the turn still works instead of failing.
        await response.text().catch(() => "");
        response = await send(flattenImageParts(options.messages));
      }
      if (!response.ok || !response.body) {
        const text = await response.text().catch(() => "");
        throw new Error(`The AI engine returned an error (${response.status}). ${errorMessageFrom(text)}`);
      }

      const decoder = new TextDecoder();
      let pending = "";
      let done = false;
      let sawFinish = false;
      for await (const raw of watchdog.readBody(response.body)) {
        if (raw.byteLength) watchdog.receivedBytes();
        pending += decoder.decode(raw, { stream: true });
        let newline: number;
        while ((newline = pending.indexOf("\n")) !== -1) {
          watchdog.signal.throwIfAborted();
          const line = pending.slice(0, newline).replace(/\r$/, "");
          pending = pending.slice(newline + 1);
          if (!line.startsWith("data:")) continue;
          const data = line.slice(5).trim();
          if (!data) continue;
          if (data === "[DONE]") {
            watchdog.receivedProgress();
            done = true;
            sawFinish = true;
            break;
          }
          let parsed: SseChunk;
          try {
            parsed = JSON.parse(data) as SseChunk;
          } catch {
            continue;
          }
          if (!parsed) continue;
          if (parsed.error) throw new Error(errorMessageFrom(JSON.stringify(parsed)));
          if (parsed.prompt_progress) watchdog.receivedPromptProgress(parsed.prompt_progress.processed);
          const tps = parsed.timings?.predicted_per_second;
          if (typeof tps === "number" && Number.isFinite(tps) && tps > 0) serverTps = tps;
          const promptTps = parsed.timings?.prompt_per_second;
          if (typeof promptTps === "number" && Number.isFinite(promptTps) && promptTps > 0) {
            promptTokensPerSecond = promptTps;
          }
          const choice = Array.isArray(parsed.choices) ? parsed.choices[0] : undefined;
          if (isTextDelta(choice?.finish_reason) && choice.finish_reason.trim()) {
            watchdog.receivedTerminal();
            sawFinish = true;
            finishReason = choice.finish_reason;
          }
          const delta = choice?.delta;
          if (!delta) continue;
          const toolCalls = Array.isArray(delta.tool_calls) ? delta.tool_calls.filter(isToolCallDelta) : undefined;
          if (toolCalls?.length) {
            watchdog.receivedProgress();
            firstTokenAt ??= Date.now();
            tokenCount += 1;
            toolAcc.push(toolCalls);
          }
          const reasoningDelta = delta.reasoning_content ?? delta.reasoning;
          const contentDelta = delta.content;
          if (isTextDelta(reasoningDelta) || isTextDelta(contentDelta)) {
            watchdog.receivedProgress();
            firstTokenAt ??= Date.now();
            tokenCount += 1;
          }
          if (isTextDelta(reasoningDelta)) handle({ type: "reasoning", delta: reasoningDelta });
          if (isTextDelta(contentDelta)) for (const piece of parser.push(contentDelta)) handle(piece);
        }
        if (done) break;
      }
      watchdog.signal.throwIfAborted();
      flushContent();
      if (!sawFinish || options.signal?.aborted) aborted = true;
    } catch (error) {
      if (options.signal?.aborted) {
        aborted = true;
        return finish();
      }
      if (watchdog.stallError) {
        // A model switch may already have replaced the worker for this turn.
        if (this.server === server) await this.stop();
        throw watchdog.stallError;
      }
      if (error instanceof Error && error.name === "AbortError") {
        aborted = true;
        return finish();
      }
      if (isLostEngineConnection(error)) {
        const lost = await describeLostEngine(server.child);
        // A worker that dropped the connection but still runs is not trusted with the next turn.
        if (this.server === server) await this.stop();
        throw lost;
      }
      throw error;
    } finally {
      server.lastUsedAt = Date.now();
      watchdog.clear();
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
          ...chatTemplateKwargs({ enableThinking: false }, server.thinkingControls),
          messages: buildTitleMessages(userMessage, assistantMessage),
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

  /**
   * Final shutdown only: stops engine probes (`--help`, `which`) that are still
   * running and waits until they are gone. Unlike stop(), which also runs on
   * model switches, the runtime starts no further probes after this.
   */
  stopProbes(): Promise<void> {
    return this.probes.stopAll();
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
    delta?: {
      content?: string | null;
      reasoning_content?: string | null;
      reasoning?: string | null;
      tool_calls?: ToolCallDeltaChunk[];
    };
    finish_reason?: string | null;
  }>;
  timings?: { predicted_per_second?: number; prompt_per_second?: number };
  /** Sent while the engine reads the prompt when the request asks for `return_progress`. */
  prompt_progress?: { processed?: unknown; total?: unknown };
  error?: unknown;
}

export function lastLines(text: string, count = 3): string {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(-count)
    .join(" | ");
}

export function errorMessageFrom(text: string): string {
  try {
    const parsed = JSON.parse(text) as { error?: { message?: string } | string };
    if (typeof parsed.error === "string") return parsed.error;
    if (parsed.error?.message) return parsed.error.message;
  } catch {
    // not JSON
  }
  return text.slice(0, 300);
}

async function fetchReleases(): Promise<GithubReleaseInfo[] | null> {
  try {
    const response = await fetch(RELEASES_API, {
      headers: { "User-Agent": USER_AGENT, Accept: "application/vnd.github+json" },
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) return null;
    const releases = (await response.json()) as unknown;
    return Array.isArray(releases) ? (releases as GithubReleaseInfo[]) : null;
  } catch {
    return null;
  }
}

async function listFilesRecursive(dir: string, depth = 3): Promise<string[]> {
  const out: string[] = [];
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isFile()) out.push(full);
    else if (entry.isDirectory() && depth > 0) out.push(...(await listFilesRecursive(full, depth - 1)));
  }
  return out;
}

function describeBackend(backend: GpuBackend): string {
  switch (backend) {
    case "metal":
      return "Apple Metal";
    case "cuda":
      return "NVIDIA CUDA";
    case "rocm":
      return "AMD ROCm";
    case "vulkan":
      return "Vulkan";
    default:
      return "CPU";
  }
}
