import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { randomBytes } from "node:crypto";
import { constants as fsConstants, createWriteStream, existsSync, type WriteStream } from "node:fs";
import { access, mkdir, open, readdir, realpath, rename, rm, stat } from "node:fs/promises";
import os from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import path from "node:path";
import type { HardwareProfile } from "@cloudless/shared";
import type {
  CloudlessPaths,
  IStorageManager,
  StreamChunk,
  StreamCompletionOptions,
  StreamCompletionResult,
} from "../engineTypes.js";
import {
  extractInlineToolCalls,
  flattenImageParts,
  hasInlineToolCallMarkup,
  InlineToolCallStreamFilter,
  stripInlineToolCallBlocks,
  ToolCallAccumulator,
  type ToolCallDeltaChunk,
} from "./agentTools.js";
import { canReuseEngine, describeLostEngine, isLostEngineConnection } from "./engineFailure.js";
import { ReplyFormatParser } from "./harmonyStream.js";
import { effectiveContextLength } from "../hardware/profiler.js";
import { chatTemplateKwargs, mlxThinkingControls, thinkingOptions } from "./modelControls.js";
import { normalizeMessagesForChatTemplate } from "./agentOrchestrator.js";
import {
  getModelDefinition,
  getMlxBlobEtagsForModel,
  getMlxFilesForModel,
  getMlxRepoForModel,
  getMlxRevisionForModel,
  getMlxSizeBytesForModel,
  isMlxUnloadable,
} from "../models/catalog.js";
import { kvQuantFor, longContextProfileFor, longContextTierFor, type LongContextTier } from "../models/longContext.js";
import {
  buildMlxServeArgs,
  detectMacOSVersion,
  ensureMlxServe,
  mlxServeAllowed,
  MLX_SERVE_KEY_ENV,
} from "./mlxServe.js";
import {
  buildTitleMessages,
  cleanTitle,
  errorMessageFrom,
  getFreePort,
  InferenceWatchdog,
  isTextDelta,
  isToolCallDelta,
  lastLines,
  ProbeProcesses,
  ThinkStreamParser,
} from "./llamaRuntime.js";

/**
 * `mlx_lm.server` answers /health before the weights load, so this only covers
 * process start. A cold `import mlx_lm` was measured at 56 s on this Mac.
 */
const HEALTH_TIMEOUT_MS = 3 * 60 * 1000;
/**
 * The first load of a model fetches its MLX weights from Hugging Face, so the
 * warm-up request gets a long deadline. Later loads read the local cache.
 */
const DEFAULT_LOAD_TIMEOUT_MS = 30 * 60 * 1000;
/** A long-context weights download (35-49 GB) runs in the background; this only bounds a stuck one. */
const PACK_DOWNLOAD_TIMEOUT_MS = 12 * 60 * 60 * 1000;
const PACK_RETRY_MS = 10 * 60 * 1000;
/** mlx-serve's own stall limit (it counts prefill as silence). A cold 1M prefill takes 5 min on an M5 Max, about 20 on older chips. */
const MLX_SERVE_STALL_SECONDS = 3600;
/** How often a silent mlx-serve prefill is checked for progress. */
const PREFILL_POLL_MS = 5000;
const DETECT_TIMEOUT_MS = 20_000;
const STOP_GRACE_MS = 3000;
const LOG_ROTATE_BYTES = 5 * 1024 * 1024;
/** Runs the server module directly; works on old and new mlx-lm releases alike. */
const SERVER_BOOTSTRAP =
  "import sys; sys.argv[0] = 'mlx_lm.server'; from mlx_lm.server import main; main()";
/**
 * Resolves an immutable 40-char Hugging Face snapshot into HF_HOME before mlx_lm.server loads it.
 * Checks offline cache first, validating every pinned required file (passed as JSON in argv[3], or
 * strict structural fallback checking config.json, tokenizer vocabulary, and complete shards) both
 * before accepting local_files_only=True AND after online snapshot_download().
 */
export const PINNED_SNAPSHOT_BOOTSTRAP = [
  "import glob, json, os, re, sys",
  "from huggingface_hub import snapshot_download",
  "repo, rev = sys.argv[1], sys.argv[2]",
  "required = json.loads(sys.argv[3]) if len(sys.argv) > 3 and sys.argv[3] else []",
  "offline = len(sys.argv) > 4 and sys.argv[4] == '1'",
  "def _nonempty(p): return os.path.isfile(p) and os.path.getsize(p) > 0",
  "def _complete(snap):",
  "    if not snap or not os.path.isdir(snap): return False",
  "    if required:",
  "        return all(_nonempty(os.path.join(snap, rel)) for rel in required)",
  "    if not _nonempty(os.path.join(snap, 'config.json')): return False",
  "    if not any(_nonempty(os.path.join(snap, t)) for t in ('tokenizer.json', 'tokenizer.model', 'vocab.json')): return False",
  "    idx = os.path.join(snap, 'model.safetensors.index.json')",
  "    if os.path.isfile(idx):",
  "        try:",
  "            with open(idx, 'r', encoding='utf-8') as f:",
  "                wm = json.load(f).get('weight_map') or {}",
  "            shards = set(wm.values())",
  "            return bool(shards) and all(_nonempty(os.path.join(snap, s)) for s in shards)",
  "        except Exception:",
  "            return False",
  "    weights = glob.glob(os.path.join(snap, '*.safetensors')) + glob.glob(os.path.join(snap, '*.npz'))",
  "    if not weights: return False",
  "    for w in weights:",
  "        m = re.search(r'-(\\d+)-of-(\\d+)\\.(?:safetensors|npz)$', os.path.basename(w))",
  "        if m:",
  "            # Sharded weights require model.safetensors.index.json and every numbered shard.",
  "            return False",
  "    return any(_nonempty(w) for w in weights)",
  "local = None",
  "try:",
  "    cand = snapshot_download(repo_id=repo, revision=rev, local_files_only=True)",
  "    if _complete(cand): local = cand",
  "except Exception:",
  "    local = None",
  "if not local and offline:",
  "    sys.stderr.write('CLOUDLESS_MLX_OFFLINE_MISS\\n')",
  "    sys.exit(3)",
  "store = os.getenv('CLOUDLESS_MAC_APP_STORE') == '1'",
  "files = ['*.json', '*.safetensors', '*.npz', '*.model', '*.tiktoken', '*.txt', '*.jinja'] if store else None",
  "options = {'allow_patterns': files} if store else {}",
  "out = local if local else snapshot_download(repo_id=repo, revision=rev, **options)",
  "if not _complete(out):",
  "    raise RuntimeError('Incomplete MLX snapshot: missing required model files')",
  "print(out)",
].join("\n");
/**
 * Pinned mlx-lm release installed into Cloudless's managed venv.
 * When this moves, check `MLX_UNLOADABLE_MODEL_IDS` in the catalog again: a newer release may load those builds.
 */
const PINNED_MLX_LM_SPEC = "mlx-lm==0.32.2";
/** No browser origin may call the local server. */
const NO_BROWSER_ORIGIN = "http://127.0.0.1:1";

export type MlxSource = "env" | "managed" | "path" | "system";

export interface MlxDetection {
  supported: boolean;
  available: boolean;
  source: MlxSource | null;
  /** Command that starts the server, before the per-launch arguments. */
  command: { cmd: string; args: string[] } | null;
  /** Python interpreter belonging to this MLX installation, used for pinned snapshot resolution. */
  python?: { cmd: string; args: string[] } | null;
  version: string | null;
  /** `uv` was found, so Cloudless can install an isolated MLX on request. */
  canInstallMlx: boolean;
  uvPath: string | null;
}

/**
 * Strict offline mode is on and this model's MLX weights aren't fully cached, so MLX would have to
 * download them. Not a broken MLX: the router quietly uses the installed GGUF instead.
 */
export class MlxOfflineError extends Error {
  constructor() {
    super("Apple MLX weights for this model aren't downloaded yet, and Cloudless is offline.");
    this.name = "MlxOfflineError";
  }
}

const OFFLINE_MISS_MARKER = "CLOUDLESS_MLX_OFFLINE_MISS";

export interface MlxRuntimeOptions {
  /** False while strict offline mode is on: MLX may then only use weights already on disk. */
  isNetworkAllowed?: () => boolean;
  loadTimeoutMs?: number;
  platform?: NodeJS.Platform;
  arch?: string;
}

interface MlxServer {
  thinkingControls: Awaited<ReturnType<typeof mlxThinkingControls>>;
  child: ChildProcess;
  lastUsedAt?: number;
  port: number;
  modelId: string;
  repo: string;
  exited: boolean;
  /** mlx-serve for long-context models; absent means `mlx_lm.server`. */
  flavor?: "mlx-lm" | "mlx-serve";
  /** Bearer key mlx-serve requires on every request but /health. */
  apiKey?: string | null;
  /** The window mlx-serve was started with. mlx-serve sizes its memory for it, so a new window means a restart. */
  contextSize?: number;
  /** top_p and top_k; absent means mlx_lm.server's long-standing defaults. */
  sampling?: { topP: number; topK: number };
}

const MLX_LM_SAMPLING = Object.freeze({ topP: 0.95, topK: 64 });

/**
 * mlx-serve reads the thinking switches as top-level fields. It also turns thinking back on for any
 * `reasoning_effort`, "off" included (checked against v26.12.4), so "off" is sent as
 * `enable_thinking: false` alone.
 */
export function thinkingFields(
  server: Pick<MlxServer, "flavor" | "thinkingControls">,
  options: { thinkingChoice?: string; enableThinking?: boolean },
): Record<string, unknown> {
  const fields = chatTemplateKwargs(options, server.thinkingControls);
  if (server.flavor !== "mlx-serve" || !fields.chat_template_kwargs) return fields;
  const { enable_thinking, reasoning_effort } = fields.chat_template_kwargs;
  if (enable_thinking === false) return { enable_thinking: false };
  return {
    ...(enable_thinking !== undefined ? { enable_thinking } : {}),
    ...(reasoning_effort !== undefined ? { reasoning_effort } : {}),
  };
}

function authHeaders(server: { apiKey?: string | null }): Record<string, string> {
  return server.apiKey ? { Authorization: `Bearer ${server.apiKey}` } : {};
}

/** Prompt tokens mlx-serve has read for the request in flight, or null when it cannot say. */
export async function readPrefillProgress(
  server: { port: number; apiKey?: string | null },
  signal: AbortSignal,
): Promise<number | null> {
  try {
    const response = await fetch(`http://127.0.0.1:${server.port}/metrics.json`, {
      headers: { Accept: "application/json", ...authHeaders(server) },
      signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return null;
    }
    const metrics = (await response.json()) as { gauges?: { prefill_tokens_live?: unknown } };
    const live = metrics.gauges?.prefill_tokens_live;
    return typeof live === "number" && Number.isFinite(live) && live > 0 ? live : null;
  } catch {
    return null;
  }
}

interface SseChunk {
  choices?: Array<{
    delta?: {
      content?: string | null;
      reasoning?: string | null;
      reasoning_content?: string | null;
      tool_calls?: ToolCallDeltaChunk[];
    };
    finish_reason?: string | null;
  }>;
  usage?: { completion_tokens?: number };
  error?: unknown;
}

function abortError(): Error {
  const error = new Error("The request was stopped.");
  error.name = "AbortError";
  return error;
}

async function isExecutable(filePath: string): Promise<boolean> {
  try {
    const info = await stat(filePath);
    if (!info.isFile()) return false;
    await access(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Native Apple silicon inference through Apple MLX (`mlx_lm.server`).
 *
 * Events:
 * - `active_model_changed` `{ activeModelId, loadingModelId }`
 * - `server_exit` `{ modelId, code, signal, unexpected }`
 * - `mlx_update` `MlxDetection & { installing, installProgress, installDetail }`
 */
export class MlxRuntime extends EventEmitter {
  private detection: MlxDetection;
  private detectPromise: Promise<MlxDetection> | null = null;
  private installPromise: Promise<MlxDetection> | null = null;
  private installing = false;
  private installProgress = 0;
  private installDetail = "";

  private server: MlxServer | null = null;
  private activeModelId: string | null = null;
  private loadingModelId: string | null = null;
  private switchChain: Promise<void> = Promise.resolve();
  private stopEpoch = 0;
  private activeLoadAbort: AbortController | null = null;
  private stderrTail = "";
  private logStream: WriteStream | null = null;
  private exitHookInstalled = false;
  private readonly loadTimeoutMs: number;
  private readonly isNetworkAllowed: () => boolean;
  private readonly platform: NodeJS.Platform;
  private readonly arch: string;
  private storageManager: IStorageManager | null = null;
  private readonly probes = new ProbeProcesses();
  /** macOS product version, read once at detection. mlx-serve needs 26.2. */
  private macOSVersion: [number, number] | null = null;

  constructor(
    private readonly paths: CloudlessPaths,
    private readonly hardware: HardwareProfile,
    options: MlxRuntimeOptions = {},
  ) {
    super();
    this.loadTimeoutMs = options.loadTimeoutMs ?? DEFAULT_LOAD_TIMEOUT_MS;
    this.isNetworkAllowed = options.isNetworkAllowed ?? (() => true);
    this.platform = options.platform ?? process.platform;
    this.arch = options.arch ?? process.arch;
    this.detection = {
      supported: this.isSupported(),
      available: false,
      source: null,
      command: null,
      version: null,
      canInstallMlx: false,
      uvPath: null,
    };
  }

  /** MLX runs only on Apple silicon Macs. */
  isSupported(): boolean {
    return this.platform === "darwin" && this.arch === "arm64";
  }

  isAvailable(): boolean {
    return this.detection.available;
  }

  canInstallMlx(): boolean {
    return this.detection.canInstallMlx && !this.detection.available;
  }

  getDetection(): MlxDetection {
    return { ...this.detection };
  }

  getInstallState(): { installing: boolean; progress: number; detail: string } {
    return {
      installing: this.installing,
      progress: this.installProgress,
      detail: this.installDetail,
    };
  }

  private get venvDir(): string {
    return path.join(this.paths.runtimeDir, "mlx");
  }

  private get managedPython(): string {
    return path.join(this.venvDir, "bin", "python");
  }

  /* ------------------------------ detection ------------------------------ */

  detectMlx(): Promise<MlxDetection> {
    this.detectPromise ??= this.doDetect().finally(() => {
      this.detectPromise = null;
    });
    return this.detectPromise;
  }

  private async doDetect(): Promise<MlxDetection> {
    const supported = this.isSupported();
    if (!supported) {
      this.detection = { ...this.detection, supported, available: false, canInstallMlx: false };
      return this.getDetection();
    }

    const [found, uvPath, macOSVersion] = await Promise.all([this.findMlx(), this.findUv(), detectMacOSVersion(this.platform)]);
    this.macOSVersion = macOSVersion;
    this.detection = {
      supported,
      available: found !== null,
      source: found?.source ?? null,
      command: found?.command ?? null,
      python: found?.python ?? null,
      version: found?.version ?? null,
      canInstallMlx: uvPath !== null,
      uvPath,
    };
    this.emitUpdate();
    return this.getDetection();
  }

  private async findMlx(): Promise<{
    source: MlxSource;
    command: { cmd: string; args: string[] };
    python: { cmd: string; args: string[] } | null;
    version: string | null;
  } | null> {
    // 1. An explicit Python, then Cloudless's own isolated venv.
    const pythons: Array<{ python: string; source: MlxSource }> = [];
    const fromEnv = process.env.CLOUDLESS_MLX_PYTHON?.trim();
    if (fromEnv) pythons.push({ python: fromEnv, source: "env" });
    const store = process.env.CLOUDLESS_MAC_APP_STORE === "1";
    if (!store) pythons.push({ python: this.managedPython, source: "managed" });
    for (const { python, source } of pythons) {
      if (!(await isExecutable(python))) continue;
      const version = await importMlxVersion(python, this.probes);
      if (version !== null) {
        return {
          source,
          command: { cmd: python, args: [...(store ? ["-P", "-s", "-B"] : []), "-c", SERVER_BOOTSTRAP] },
          python: { cmd: python, args: store ? ["-P", "-s", "-B"] : [] },
          version,
        };
      }
    }

    if (store) return null;
    // 2. `mlx_lm.server` installed with pipx, uv tool or Homebrew.
    const server = await findOnPath("mlx_lm.server", this.probes);
    if (server) {
      const python = await resolvePythonForExecutable(server, this.probes);
      return { source: "path", command: { cmd: server, args: [] }, python, version: null };
    }

    // 3. The system Python, when it already has mlx-lm.
    const system = await findOnPath("python3", this.probes);
    if (system) {
      const version = await importMlxVersion(system, this.probes);
      if (version !== null) {
        return {
          source: "system",
          command: { cmd: system, args: ["-c", SERVER_BOOTSTRAP] },
          python: { cmd: system, args: [] },
          version,
        };
      }
    }
    return null;
  }

  private findUv(): Promise<string | null> {
    return process.env.CLOUDLESS_MAC_APP_STORE === "1" ? Promise.resolve(null) : findOnPath("uv", this.probes);
  }

  /* ------------------------------- install ------------------------------- */

  /**
   * Installs mlx-lm into `runtimeDir/mlx` with uv. The venv's Python is a
   * uv-managed one kept inside Cloudless's data folder, so the user's own
   * Python (and Homebrew upgrades to it) never comes into play.
   */
  installMlx(
    onProgress?: (progress: number, detail: string) => void,
    signal?: AbortSignal,
  ): Promise<MlxDetection> {
    this.installPromise ??= this.doInstall(onProgress, signal).finally(() => {
      this.installPromise = null;
    });
    return this.installPromise;
  }

  private async doInstall(
    onProgress?: (progress: number, detail: string) => void,
    signal?: AbortSignal,
  ): Promise<MlxDetection> {
    if (!this.isSupported()) throw new Error("Apple MLX needs a Mac with Apple silicon.");
    const current = await this.detectMlx();
    if (current.available) return current;
    const uv = current.uvPath;
    if (!uv) throw new Error("Installing Apple MLX needs uv (https://docs.astral.sh/uv/).");

    const report = (progress: number, detail: string) => {
      this.installProgress = progress;
      this.installDetail = detail;
      this.emitUpdate();
      onProgress?.(progress, detail);
    };
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      UV_PYTHON_INSTALL_DIR: path.join(this.paths.runtimeDir, "mlx-python"),
      UV_PYTHON_PREFERENCE: "only-managed",
      VIRTUAL_ENV: undefined,
      PYTHONHOME: undefined,
    };
    const staging = path.join(this.paths.runtimeDir, `.mlx-install-${Date.now()}-${process.pid}`);

    this.installing = true;
    try {
      await mkdir(this.paths.runtimeDir, { recursive: true });
      report(0.05, "Preparing Apple MLX");
      await runCancellable(uv, ["venv", "--python", "3.12", staging], env, signal, 10 * 60 * 1000);
      report(0.25, "Installing Apple MLX");
      const stagingPython = path.join(staging, "bin", "python");
      await runCancellable(
        uv,
        ["pip", "install", "--python", stagingPython, PINNED_MLX_LM_SPEC],
        env,
        signal,
        20 * 60 * 1000,
      );
      report(0.9, "Checking Apple MLX");
      if ((await importMlxVersion(stagingPython, this.probes)) === null) {
        throw new Error("Apple MLX installed but couldn't be loaded.");
      }
      if (signal?.aborted) throw abortError();
      await rm(this.venvDir, { recursive: true, force: true });
      await rename(staging, this.venvDir);
      const detected = await this.detectMlx();
      if (!detected.available) throw new Error("Apple MLX installed but couldn't be found.");
      report(1, "Apple MLX ready");
      return detected;
    } catch (error) {
      if (signal?.aborted) throw abortError();
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Couldn't install Apple MLX: ${lastLines(message, 2)}`);
    } finally {
      this.installing = false;
      await rm(staging, { recursive: true, force: true }).catch(() => undefined);
      this.emitUpdate();
    }
  }

  /* ----------------------------- model server ---------------------------- */

  getActiveModelId(): string | null {
    return this.activeModelId;
  }

  getLoadingModelId(): string | null {
    return this.loadingModelId;
  }

  isServing(modelId: string): boolean {
    return this.activeModelId === modelId && this.server !== null && !this.server.exited;
  }

  /** Serving this model with the window this turn asks for. mlx-serve is restarted for a new window. */
  private isServingWindow(modelId: string, contextLength: number): boolean {
    if (!this.isServing(modelId)) return false;
    const server = this.server!;
    if (server.flavor !== "mlx-serve") return true;
    return server.contextSize === this.windowFor(modelId, contextLength);
  }

  private windowFor(modelId: string, contextLength: number): number {
    return effectiveContextLength(contextLength, this.hardware.tier, process.env, this.hardware.totalMemoryGB, modelId);
  }

  /**
   * The long-context tier mlx-serve runs this model at on this Mac, or null when the model stays on
   * mlx_lm.server or llama.cpp. mlx-serve needs macOS 26.2, and in the Mac App Store build the helper
   * the app carries.
   */
  longContextTier(modelId: string): LongContextTier | null {
    if (!this.isSupported()) return null;
    if (!mlxServeAllowed(process.env, this.macOSVersion)) return null;
    return longContextTierFor(modelId, this.hardware.totalMemoryGB);
  }

  /**
   * Whether this runtime should take the model's next turn on this Mac.
   *
   * A long-context model's mlx-serve weights are 35-49 GB. Until they are all on disk the model keeps
   * running on llama.cpp, and this starts the download in the background, so no chat waits on it.
   */
  canServe(modelId: string): boolean {
    const tier = this.longContextTier(modelId);
    if (tier) {
      if (this.longContextPackReady(tier)) return true;
      this.prefetchLongContextPack(modelId, tier);
      return false;
    }
    return getMlxRepoForModel(modelId) !== null && !isMlxUnloadable(modelId);
  }

  private packSnapshotDir(tier: LongContextTier): string {
    const { repo, revision } = tier.pack;
    return path.join(this.paths.dataDir, "mlx-cache", "hub", `models--${repo.replace(/\//g, "--")}`, "snapshots", revision);
  }

  /** Every pinned file is in the snapshot. huggingface_hub links a file there only once it is complete. */
  longContextPackReady(tier: LongContextTier): boolean {
    const snapshot = this.packSnapshotDir(tier);
    return tier.pack.files.every((file) => existsSync(path.join(snapshot, file)));
  }

  /** Long-context weight downloads in flight, and when a failed one may be tried again. */
  private readonly packDownloads = new Map<string, Promise<void>>();
  private readonly packRetryAfter = new Map<string, number>();
  private readonly packAbort = new AbortController();

  private prefetchLongContextPack(modelId: string, tier: LongContextTier): void {
    const key = tier.pack.repo;
    if (this.packDownloads.has(key) || (this.packRetryAfter.get(key) ?? 0) > Date.now()) return;
    if (!this.isNetworkAllowed() || !this.detection.available || !this.detection.command) return;
    const run = this.downloadLongContextPack(modelId, tier)
      .then(
        () => {
          this.packRetryAfter.delete(key);
          this.writeLog(`\n[${new Date().toISOString()}] long-context weights ready: ${key}\n`);
        },
        (error: unknown) => {
          this.packRetryAfter.set(key, Date.now() + PACK_RETRY_MS);
          this.writeLog(`\n[${new Date().toISOString()}] long-context weights failed: ${key}: ${error instanceof Error ? error.message : String(error)}\n`);
        },
      )
      .finally(() => {
        this.packDownloads.delete(key);
        this.installDetail = "";
        this.emitUpdate();
      });
    this.packDownloads.set(key, run);
  }

  private async downloadLongContextPack(modelId: string, tier: LongContextTier): Promise<void> {
    const { pack } = tier;
    const command = this.detection.command;
    if (!command) throw new Error("Apple MLX isn't installed.");
    const python =
      this.detection.python ??
      (this.detection.source === "path" ? await resolvePythonForExecutable(command.cmd, this.probes) : { cmd: command.cmd, args: [] });
    if (!python) throw new Error("Could not find Python for the installed Apple MLX runtime to fetch pinned weights.");
    const mlxCacheDir = path.join(this.paths.dataDir, "mlx-cache");
    const repoDir = path.join(mlxCacheDir, "hub", `models--${pack.repo.replace(/\//g, "--")}`);
    const reservationId = `mlx-serve:${pack.repo}`;
    let reserved = false;
    if (this.storageManager) {
      const [cachedBytes, baselineRepoBytes] = await Promise.all([
        cachedMlxRevisionBytes(repoDir, pack.revision, new Set(pack.blobEtags)),
        directoryBytes(repoDir),
      ]);
      const remaining = Math.max(0, pack.bytes - cachedBytes);
      if (remaining > 0) {
        const space = await this.storageManager.ensureSpaceForDownload(remaining, {
          protectedModelIds: new Set([modelId]),
          reservationId,
          // Optional, like every MLX copy: the GGUF already runs, so nothing installed is removed for it.
          autoCleanupEnabled: false,
        });
        if (!space.ok) throw new Error(space.message ?? "Not enough storage budget for the long-context weights.");
        this.storageManager.setReservationReconciler?.(reservationId, async () => {
          const written = Math.max(0, (await directoryBytes(repoDir)) - baselineRepoBytes);
          return Math.max(0, remaining - written);
        });
        reserved = true;
      }
    }
    try {
      await mkdir(mlxCacheDir, { recursive: true });
      this.installDetail = "Downloading long-context weights";
      this.emitUpdate();
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        ...storePythonEnv(command.cmd),
        PYTHONUNBUFFERED: "1",
        HF_HUB_DISABLE_TELEMETRY: "1",
        HF_HOME: mlxCacheDir,
      };
      await this.resolvePinnedSnapshot(python, pack.repo, pack.revision, pack.files, env, this.packAbort.signal, false, PACK_DOWNLOAD_TIMEOUT_MS);
    } finally {
      if (reserved) this.storageManager?.releaseDownloadBytes?.(reservationId);
    }
  }

  async supportsThinkingChoice(modelId: string, choice: string): Promise<boolean | undefined> {
    if (this.longContextTier(modelId)) {
      const controls = longContextProfileFor(modelId)!.thinking;
      return thinkingOptions({ ...controls, efforts: [...controls.efforts] }).some(option => option.value === choice);
    }
    const repo = getMlxRepoForModel(modelId);
    const revision = getMlxRevisionForModel(modelId);
    if (!repo || !revision) return false;
    const snapshot = path.join(this.paths.dataDir, "mlx-cache", "hub", "models--" + repo.replaceAll("/", "--"), "snapshots", revision);
    // With no snapshot yet, let the normal MLX load run and check its tokenizer before generating.
    if (!this.isServing(modelId) && !existsSync(path.join(snapshot, "tokenizer_config.json"))) return undefined;
    const controls = this.isServing(modelId) ? this.server!.thinkingControls : await mlxThinkingControls(snapshot);
    return thinkingOptions(controls).some(option => option.value === choice);
  }

  /** Wires storage budget checks before uncached MLX weight warm-ups. */
  setStorageManager(storageManager: IStorageManager | null): void {
    this.storageManager = storageManager;
  }

  ensureModelLoaded(modelId: string, contextLength: number, signal?: AbortSignal, onRecovery?: () => void): Promise<void> {
    if (signal?.aborted) return Promise.reject(abortError());
    const epoch = this.stopEpoch;
    let started = false;
    const run = this.switchChain.then(() => {
      started = true;
      return this.loadModel(modelId, contextLength, epoch, signal, onRecovery);
    });
    this.switchChain = run.catch(() => undefined);
    if (!signal) return run;
    return new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        if (!started) reject(abortError());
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

  private async loadModel(
    modelId: string,
    contextLength: number,
    epoch: number,
    signal?: AbortSignal,
    onRecovery?: () => void,
  ): Promise<void> {
    const assertNotStopped = () => {
      if (signal?.aborted) throw abortError();
      if (epoch !== this.stopEpoch) throw new Error("Apple MLX was stopped.");
    };
    assertNotStopped();
    const current = this.server;
    if (current && this.isServingWindow(modelId, contextLength)) {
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
    const longTier = this.longContextTier(modelId);
    const pack = longTier?.pack ?? null;
    const repo = pack?.repo ?? getMlxRepoForModel(modelId);
    if (!repo) throw new Error("This model has no Apple MLX build.");
    const revision = pack?.revision ?? getMlxRevisionForModel(modelId);
    const mlxCacheDir = path.join(this.paths.dataDir, "mlx-cache");
    const mlxRepoCacheDir = path.join(mlxCacheDir, "hub", `models--${repo.replace(/\//g, "--")}`);
    const reservationId = `mlx:${modelId}`;
    let reservedMlx = false;
    if (this.storageManager) {
      // Reserve against the pinned MLX repo's actual total bytes, never the smaller GGUF file size.
      const estimatedBytes = pack?.bytes ?? getMlxSizeBytesForModel(modelId) ?? getModelDefinition(modelId)?.sizeBytes ?? 0;
      // Count only bytes belonging to the target pinned revision (including exact-ETag resumable partials).
      const expectedBlobs = pack?.blobEtags ?? getMlxBlobEtagsForModel(modelId);
      const [cachedBytes, baselineRepoBytes] = await Promise.all([
        cachedMlxRevisionBytes(mlxRepoCacheDir, revision, expectedBlobs ? new Set(expectedBlobs) : null),
        directoryBytes(mlxRepoCacheDir),
      ]);
      const remainingMlx = Math.max(0, estimatedBytes - cachedBytes);
      if (remainingMlx > 0) {
        const space = await this.storageManager.ensureSpaceForDownload(remainingMlx, {
          protectedModelIds: new Set([modelId]),
          reservationId,
          // The MLX copy is optional: the GGUF already runs, so never remove installed models for it.
          autoCleanupEnabled: false,
        });
        if (!space.ok) {
          throw new Error(space.message ?? "Not enough storage budget to cache Apple MLX weights.");
        }
        // Reconcile the live reservation against new bytes written to mlxRepoCacheDir
        // since this warm-up started, so concurrent downloads never double-count MLX growth.
        this.storageManager.setReservationReconciler?.(reservationId, async () => {
          const currentRepoBytes = await directoryBytes(mlxRepoCacheDir);
          const writtenSinceStart = Math.max(0, currentRepoBytes - baselineRepoBytes);
          return Math.max(0, remainingMlx - writtenSinceStart);
        });
        reservedMlx = true;
      }
    }
    const stopAbort = new AbortController();
    this.activeLoadAbort = stopAbort;
    const effectiveSignal = signal ? AbortSignal.any([signal, stopAbort.signal]) : stopAbort.signal;
    try {
      if (!this.detection.available) await this.detectMlx();
      const command = this.detection.command;
      if (!command) throw new Error("Apple MLX isn't installed.");

      await this.stopServer();
      this.setModelState(null, modelId);

      const childEnv: NodeJS.ProcessEnv = {
        ...process.env,
        ...storePythonEnv(command.cmd),
        PYTHONUNBUFFERED: "1",
        HF_HUB_DISABLE_TELEMETRY: "1",
        HF_HOME: mlxCacheDir,
      };
      const offline = !this.isNetworkAllowed();
      // Strict offline mode: neither the snapshot check nor the server may reach Hugging Face.
      if (offline) childEnv.HF_HUB_OFFLINE = "1";
      await mkdir(mlxCacheDir, { recursive: true });
      assertNotStopped();

      // Resolve pinned 40-char Hugging Face commit into HF_HOME so MLX never tracks a floating branch.
      if (process.env.CLOUDLESS_MAC_APP_STORE === "1" && !revision) throw new Error("This model has no pinned Apple MLX weights.");
      let modelTarget = repo;
      if (revision) {
        const python =
          this.detection.python ??
          (this.detection.source === "path" ? await resolvePythonForExecutable(command.cmd, this.probes) : { cmd: command.cmd, args: [] });
        if (!python) {
          this.setModelState(null, null);
          throw new Error("Could not find Python for the installed Apple MLX runtime to resolve pinned weights.");
        }
        try {
          const requiredFiles = pack?.files ?? getMlxFilesForModel(modelId) ?? [];
          const snapshotPath = await this.resolvePinnedSnapshot(
            python,
            repo,
            revision,
            requiredFiles,
            childEnv,
            effectiveSignal,
            offline,
          );
          if (snapshotPath) modelTarget = snapshotPath;
        } catch (error) {
          this.setModelState(null, null);
          if (signal?.aborted) throw abortError();
          if (epoch !== this.stopEpoch) throw new Error("Apple MLX was stopped.");
          throw error;
        }
        assertNotStopped();
      }

      if (process.env.CLOUDLESS_MAC_APP_STORE === "1") childEnv.HF_HUB_OFFLINE = "1";
      let port: number;
      try {
        port = await getFreePort();
        assertNotStopped();
      } catch (error) {
        this.setModelState(null, null);
        throw error;
      }
      const maxTokens = this.windowFor(modelId, contextLength);
      let spawnCmd = command.cmd;
      let args: string[];
      let spawnEnv = childEnv;
      let apiKey: string | null = null;
      let thinkingControls: MlxServer["thinkingControls"];
      let sampling: { topP: number; topK: number } = { ...MLX_LM_SAMPLING };
      if (longTier) {
        const profile = longContextProfileFor(modelId)!;
        try {
          spawnCmd = await ensureMlxServe({
            runtimeDir: this.paths.runtimeDir,
            signal: effectiveSignal,
            onProgress: (fraction) => {
              this.installDetail = `Downloading the long-context engine (${Math.round(fraction * 100)}%)`;
              this.emitUpdate();
            },
          });
        } catch (error) {
          this.setModelState(null, null);
          throw error;
        } finally {
          this.installDetail = "";
        }
        assertNotStopped();
        apiKey = randomBytes(24).toString("hex");
        // mlx-serve needs no Python or Hugging Face settings: it reads the resolved snapshot folder.
        spawnEnv = { ...process.env, [MLX_SERVE_KEY_ENV]: apiKey };
        await mkdir(this.paths.logsDir, { recursive: true });
        args = buildMlxServeArgs({
          modelDir: modelTarget,
          port,
          contextSize: maxTokens,
          kvQuant: kvQuantFor(longTier, maxTokens),
          logFile: path.join(this.paths.logsDir, "mlx-serve.log"),
          stallSeconds: MLX_SERVE_STALL_SECONDS,
        });
        thinkingControls = { ...profile.thinking, efforts: [...profile.thinking.efforts] };
        sampling = { ...profile.sampling };
      } else {
        args = [
          ...command.args,
          "--model",
          modelTarget,
          "--host",
          "127.0.0.1",
          "--port",
          String(port),
          "--allowed-origins",
          NO_BROWSER_ORIGIN,
          // The server default is 512, which would cut answers short.
          "--max-tokens",
          String(maxTokens),
        ];
        thinkingControls = await mlxThinkingControls(modelTarget);
      }

      this.stderrTail = "";
      await this.openLog();
      this.writeLog(
        `\n[${new Date().toISOString()}] starting ${longTier ? "mlx-serve" : `${command.cmd} mlx_lm.server`} ${repo} (${revision ?? "unpinned"}) :${port}${longTier ? ` ctx ${maxTokens}` : ""}\n`,
      );

      assertNotStopped();
      let child: ChildProcess;
      try {
        child = spawn(spawnCmd, args, {
          stdio: ["ignore", "pipe", "pipe"],
          env: spawnEnv,
        });
      } catch (error) {
        this.setModelState(null, null);
        throw error;
      }
      const server: MlxServer = {
        thinkingControls,
        child,
        port,
        modelId,
        repo,
        exited: false,
        flavor: longTier ? "mlx-serve" : "mlx-lm",
        apiKey,
        contextSize: maxTokens,
        sampling,
      };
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
        child.once("error", (error) => fail(`Couldn't start Apple MLX: ${error.message}`));
        child.once("exit", (code, exitSignal) => {
          server.exited = true;
          const unexpected = this.server === server;
          if (unexpected) {
            this.server = null;
            if (this.activeModelId === modelId || this.loadingModelId === modelId) this.setModelState(null, null);
          }
          this.emit("server_exit", { modelId, code, signal: exitSignal, unexpected });
          fail(`Apple MLX stopped while loading (${exitSignal ?? `code ${code}`}). ${lastLines(this.stderrTail)}`);
        });
      });
      exited.catch(() => undefined);

      const loadAbort = new AbortController();
      const waitSignal = AbortSignal.any([loadAbort.signal, effectiveSignal]);
      try {
        // mlx-serve loads its weights before it answers /health, so it gets the full load time.
        await Promise.race([this.waitForHealth(port, waitSignal, longTier ? this.loadTimeoutMs : HEALTH_TIMEOUT_MS), exited]);
        assertNotStopped();
        // Weights load (and download, the first time) on the first request.
        await Promise.race([this.warmUp(server, waitSignal), exited]);
        assertNotStopped();
      } catch (error) {
        if (this.server === server) await this.stopServer();
        this.setModelState(null, null);
        if (signal?.aborted) throw abortError();
        if (epoch !== this.stopEpoch) throw new Error("Apple MLX was stopped.");
        throw error;
      } finally {
        loadAbort.abort();
      }
      server.lastUsedAt = Date.now();
      this.setModelState(modelId, null);
    } catch (error) {
      // Any exit before the server is ready (including a Stop that lands while the old server is
      // still shutting down) must not leave this model shown as loading.
      if (this.loadingModelId === modelId) this.setModelState(null, null);
      throw error;
    } finally {
      if (this.activeLoadAbort === stopAbort) this.activeLoadAbort = null;
      if (reservedMlx) this.storageManager?.releaseDownloadBytes?.(reservationId);
    }
  }

  private async resolvePinnedSnapshot(
    python: { cmd: string; args: string[] },
    repo: string,
    revision: string,
    requiredFiles: readonly string[],
    env: NodeJS.ProcessEnv,
    signal?: AbortSignal,
    offline = false,
    timeoutMs = this.loadTimeoutMs,
  ): Promise<string> {
    let output: string;
    try {
      output = await runCancellableOutput(
        python.cmd,
        [...python.args, "-c", PINNED_SNAPSHOT_BOOTSTRAP, repo, revision, JSON.stringify(requiredFiles), offline ? "1" : "0"],
        env,
        signal,
        timeoutMs,
      );
    } catch (error) {
      if (offline && error instanceof Error && error.message.includes(OFFLINE_MISS_MARKER)) throw new MlxOfflineError();
      throw error;
    }
    const lines = output
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    return lines.at(-1) ?? "";
  }

  private async waitForHealth(port: number, signal: AbortSignal, timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (signal.aborted) throw new Error("Stopped waiting for Apple MLX.");
      try {
        const response = await fetch(`http://127.0.0.1:${port}/health`, {
          signal: AbortSignal.any([signal, AbortSignal.timeout(2000)]),
        });
        await response.body?.cancel().catch(() => undefined);
        if (response.status === 200) return;
      } catch {
        // not listening yet
      }
      await delay(250, undefined, { signal });
    }
    throw new Error("Apple MLX took too long to start.");
  }

  private async warmUp(server: MlxServer, signal: AbortSignal): Promise<void> {
    let response: Response;
    try {
      response = await fetch(`http://127.0.0.1:${server.port}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...authHeaders(server) },
        signal: AbortSignal.any([signal, AbortSignal.timeout(this.loadTimeoutMs)]),
        body: JSON.stringify({
          model: "default_model",
          messages: [{ role: "user", content: "Hi" }],
          max_tokens: 1,
          stream: false,
        }),
      });
    } catch (error) {
      if (error instanceof Error && error.name === "TimeoutError") {
        throw new Error("The Apple MLX model took too long to load.");
      }
      throw error;
    }
    const text = await response.text().catch(() => "");
    if (!response.ok) {
      throw new Error(`Apple MLX couldn't load this model (${response.status}). ${errorMessageFrom(text)}`);
    }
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
    let completionTokens: number | null = null;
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
      let tokensPerSecond: number | null = null;
      if (firstTokenAt !== null) {
        const seconds = (end - firstTokenAt) / 1000;
        const tokens = (completionTokens ?? tokenCount) - 1;
        if (seconds > 0 && tokens > 0) tokensPerSecond = tokens / seconds;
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
        engine: "mlx",
        loadMs,
        promptTokensPerSecond: null,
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
    let needsLoad = !this.isServingWindow(options.modelId, options.contextLength);
    if (needsLoad) options.onModelLoading?.();
    const onRecovery = () => {
      if (!needsLoad) options.onModelLoading?.();
      needsLoad = true;
    };
    const loadStartedAt = performance.now();
    try {
      await this.ensureModelLoaded(options.modelId, options.contextLength, options.signal, onRecovery);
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
    if (!server) throw new Error("Apple MLX isn't running.");
    if (options.thinkingChoice && !thinkingOptions(server.thinkingControls).some(option => option.value === options.thinkingChoice)) {
      // No output has streamed, so the router can honor the choice through the installed GGUF.
      throw new Error("The MLX tokenizer does not support the saved thinking setting.");
    }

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
    // mlx-serve says nothing but keep-alives while it reads a long prompt (minutes at 1M), so its
    // prefill counter stands in for llama.cpp's prompt_progress until the first token arrives.
    let pollingPrefill = server.flavor === "mlx-serve";
    let prefillTimer: NodeJS.Timeout | undefined;
    const pollPrefill = async () => {
      if (!pollingPrefill || firstTokenAt !== null) return;
      const processed = await readPrefillProgress(server, watchdog.signal);
      if (!pollingPrefill || firstTokenAt !== null) return;
      if (processed !== null) watchdog.receivedPromptProgress(processed);
      prefillTimer = setTimeout(() => void pollPrefill(), PREFILL_POLL_MS);
    };
    if (pollingPrefill) prefillTimer = setTimeout(() => void pollPrefill(), PREFILL_POLL_MS);
    try {
      const response = await watchdog.fetch(`http://127.0.0.1:${server.port}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "text/event-stream", ...authHeaders(server) },
        body: JSON.stringify({
          model: "default_model",
          // Both MLX servers run text-only here; image turns go to llama.cpp, and stray image parts
          // become a short placeholder note.
          messages: normalizeMessagesForChatTemplate(flattenImageParts(options.messages)),
          stream: true,
          stream_options: { include_usage: true },
          temperature: options.temperature ?? 0.7,
          top_p: (server.sampling ?? MLX_LM_SAMPLING).topP,
          top_k: (server.sampling ?? MLX_LM_SAMPLING).topK,
          max_tokens: options.maxTokens ?? this.windowFor(options.modelId, options.contextLength),
          ...(options.tools?.length ? { tools: options.tools, tool_choice: options.toolChoice ?? "auto" } : {}),
          ...(options.tools?.length && options.parallelToolCalls !== undefined ? { parallel_tool_calls: options.parallelToolCalls } : {}),
          ...thinkingFields(server, options),
        }),
      });
      if (!response.ok || !response.body) {
        const text = await response.text().catch(() => "");
        throw new Error(`Apple MLX returned an error (${response.status}). ${errorMessageFrom(text)}`);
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
          // Lines starting with ":" are keep-alive comments sent while the model loads.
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
          const usageTokens = parsed.usage?.completion_tokens;
          if (typeof usageTokens === "number" && usageTokens > 0) completionTokens = usageTokens;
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
          const reasoningDelta = delta.reasoning ?? delta.reasoning_content;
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
      pollingPrefill = false;
      clearTimeout(prefillTimer);
      server.lastUsedAt = Date.now();
      watchdog.clear();
    }
    return finish();
  }

  async generateQuickTitle(modelId: string, userMessage: string, assistantMessage: string): Promise<string | null> {
    const server = this.server;
    if (!this.isServing(modelId) || !server) return null;
    try {
      const response = await fetch(`http://127.0.0.1:${server.port}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...authHeaders(server) },
        signal: AbortSignal.timeout(15_000),
        body: JSON.stringify({
          model: "default_model",
          stream: false,
          max_tokens: 24,
          temperature: 0.2,
          ...thinkingFields(server, { enableThinking: false }),
          messages: buildTitleMessages(userMessage, assistantMessage),
        }),
      });
      if (!response.ok) return null;
      const json = (await response.json()) as { choices?: Array<{ message?: { content?: string | null } }> };
      return cleanTitle(json.choices?.[0]?.message?.content ?? "");
    } catch {
      return null;
    }
  }

  /* ------------------------------- shutdown ------------------------------ */

  async stop(): Promise<void> {
    this.stopEpoch += 1;
    this.activeLoadAbort?.abort();
    await this.stopServer();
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
   * Final shutdown only: stops detection probes (`which`, the Python import
   * check) that are still running and waits until they are gone. Unlike stop(),
   * which also runs on model switches, no further probes start after this.
   */
  stopProbes(): Promise<void> {
    this.packAbort.abort();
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
    process.once("exit", () => {
      if (this.server && !this.server.exited) this.server.child.kill("SIGKILL");
    });
  }

  private async openLog(): Promise<void> {
    if (this.logStream && !this.logStream.destroyed && !this.logStream.writableEnded) return;
    this.logStream = null;
    try {
      await mkdir(this.paths.logsDir, { recursive: true });
      const logPath = path.join(this.paths.logsDir, "mlx-server.log");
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

  private emitUpdate(): void {
    this.emit("mlx_update", {
      ...this.getDetection(),
      installing: this.installing,
      installProgress: this.installProgress,
      installDetail: this.installDetail,
    });
  }
}

/* ------------------------------------------------------------------------ */
/* Helpers                                                                  */
/* ------------------------------------------------------------------------ */

/**
 * Checks that `python` can import mlx_lm without importing it: a cold import
 * pulls in transformers and can take close to a minute.
 */
const MLX_PROBE = [
  "import importlib.util, sys",
  "spec = importlib.util.find_spec('mlx_lm')",
  "sys.exit(3) if spec is None else None",
  "from importlib import metadata",
  "v = 'unknown'",
  "try:\n    v = metadata.version('mlx-lm')\nexcept Exception:\n    pass",
  "sys.stdout.write(v)",
].join("\n");

function storePythonEnv(python: string): NodeJS.ProcessEnv {
  return process.env.CLOUDLESS_MAC_APP_STORE === "1"
    ? { PYTHONHOME: path.resolve(path.dirname(python), "../Resources"), PYTHONPATH: undefined }
    : {};
}

async function importMlxVersion(python: string, probes: ProbeProcesses): Promise<string | null> {
  try {
    const { stdout } = await probes.exec(
      python,
      [...(process.env.CLOUDLESS_MAC_APP_STORE === "1" ? ["-P", "-s", "-B"] : []), "-c", MLX_PROBE],
      { timeout: DETECT_TIMEOUT_MS, env: { ...process.env, PYTHONHOME: undefined, ...storePythonEnv(python) } },
    );
    return stdout.trim() || "unknown";
  } catch {
    return null;
  }
}

/**
 * Finds a tool on PATH, then in the usual install folders. Apps opened from
 * the Dock get a bare PATH, so Homebrew and ~/.local are checked directly.
 */
async function findOnPath(name: string, probes: ProbeProcesses): Promise<string | null> {
  try {
    const { stdout } = await probes.exec("which", [name], { timeout: 1500 });
    const found = stdout.split(/\r?\n/).map((line) => line.trim()).find(Boolean);
    if (found && (await isExecutable(found))) return found;
  } catch {
    // not on PATH
  }
  const home = os.homedir();
  for (const dir of ["/opt/homebrew/bin", "/usr/local/bin", path.join(home, ".local", "bin"), path.join(home, ".cargo", "bin")]) {
    const candidate = path.join(dir, name);
    if (existsSync(candidate) && (await isExecutable(candidate))) return candidate;
  }
  return null;
}

/** Runs a command that the caller can cancel; resolves with stdout or rejects with tail output. */
function runCancellableOutput(
  cmd: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  signal: AbortSignal | undefined,
  timeoutMs: number,
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    const child = spawn(cmd, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let tail = "";
    child.stdout?.on("data", (data: Buffer) => {
      const chunk = data.toString("utf8");
      stdout = (stdout + chunk).slice(-4000);
      tail = (tail + chunk).slice(-2000);
    });
    child.stderr?.on("data", (data: Buffer) => {
      tail = (tail + data.toString("utf8")).slice(-2000);
    });
    let killTimer: NodeJS.Timeout | undefined;
    const kill = () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.kill("SIGTERM");
      killTimer ??= setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      }, Math.min(1500, STOP_GRACE_MS));
      killTimer.unref?.();
    };
    const timer = setTimeout(kill, timeoutMs);
    signal?.addEventListener("abort", kill, { once: true });
    child.once("error", (error) => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      signal?.removeEventListener("abort", kill);
      reject(error);
    });
    child.once("exit", (code, exitSignal) => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      signal?.removeEventListener("abort", kill);
      if (signal?.aborted) reject(abortError());
      else if (code === 0) resolve(stdout);
      else reject(new Error(`${path.basename(cmd)} ${args[0]} failed (${exitSignal ?? `code ${code}`}): ${lastLines(tail, 2)}`));
    });
  });
}

function runCancellable(
  cmd: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  signal: AbortSignal | undefined,
  timeoutMs: number,
): Promise<void> {
  return runCancellableOutput(cmd, args, env, signal, timeoutMs).then(() => undefined);
}

/**
 * Finds the Python interpreter backing a PATH-installed `mlx_lm.server` console script
 * by inspecting its `#!` shebang, then sibling `python3`/`python` binaries in the same bin folder.
 */
export async function resolvePythonForExecutable(
  executablePath: string,
  probes: ProbeProcesses = new ProbeProcesses(),
): Promise<{ cmd: string; args: string[] } | null> {
  const resolved = await realpath(executablePath).catch(() => executablePath);
  try {
    const handle = await open(resolved, "r");
    try {
      const buf = Buffer.alloc(512);
      const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
      const firstLine = buf.subarray(0, bytesRead).toString("utf8").split(/\r?\n/, 1)[0]?.trim() ?? "";
      const isPythonPath = (candidate: string) => /^python(\d+(\.\d+)*)?$/i.test(path.basename(candidate));
      if (firstLine.startsWith("#!")) {
        const shebang = firstLine.slice(2).trim();
        // Handle `#!/usr/bin/env [-S] python3` as well as direct Python interpreter paths (including paths with spaces).
        if (shebang === "/usr/bin/env" || shebang.startsWith("/usr/bin/env ")) {
          const rest = shebang.slice("/usr/bin/env".length).trim().split(/\s+/).filter(Boolean);
          const candidate = rest.find((token) => !token.startsWith("-"));
          if (candidate && isPythonPath(candidate)) {
            if (path.isAbsolute(candidate) && (await isExecutable(candidate))) return { cmd: candidate, args: [] };
            const onPath = await findOnPath(candidate, probes);
            if (onPath) return { cmd: onPath, args: [] };
            return { cmd: "/usr/bin/env", args: [candidate] };
          }
        } else if (shebang) {
          if (isPythonPath(shebang) && (await isExecutable(shebang))) return { cmd: shebang, args: [] };
          const [interp] = shebang.split(/\s+/);
          if (interp && isPythonPath(interp) && (await isExecutable(interp))) return { cmd: interp, args: [] };
        }
      }
    } finally {
      await handle.close();
    }
  } catch {
    // Non-readable or binary executable; fall through to sibling Python check.
  }
  for (const dir of new Set([path.dirname(resolved), path.dirname(executablePath)])) {
    for (const name of ["python3", "python"]) {
      const sibling = path.join(dir, name);
      if (await isExecutable(sibling)) return { cmd: sibling, args: [] };
    }
  }
  return null;
}

/**
 * Measures bytes already cached specifically for `revision` inside a Hugging Face
 * `models--*` repo cache directory. Follows snapshot symlinks (deduplicating by
 * realpath) so an unrelated older revision in `snapshots/<old>` contributes 0 bytes.
 * For resumable `blobs/<etag>.incomplete` partials, matches exact blob ETags from
 * `expectedBlobEtags` when supplied (even if an older snapshot directory is present),
 * avoiding both false credits for stale partials and false refusals on tight budgets.
 */
export async function cachedMlxRevisionBytes(
  mlxRepoCacheDir: string,
  revision: string | null,
  expectedBlobEtags?: ReadonlySet<string> | null,
): Promise<number> {
  if (!revision) return directoryBytes(mlxRepoCacheDir);
  const snapshotsRoot = path.join(mlxRepoCacheDir, "snapshots");
  const snapshotDir = path.join(snapshotsRoot, revision);
  const seen = new Set<string>();
  const walk = async (dir: string, depth: number): Promise<number> => {
    if (depth < 0) return 0;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return 0;
    }
    let total = 0;
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        total += await walk(full, depth - 1);
      } else if (entry.isFile() || entry.isSymbolicLink()) {
        const target = await realpath(full).catch(() => full);
        if (seen.has(target)) continue;
        seen.add(target);
        const info = await stat(target).catch(() => null);
        if (info?.isFile()) total += info.size;
      }
    }
    return total;
  };
  let total = await walk(snapshotDir, 6);

  const blobsDir = path.join(mlxRepoCacheDir, "blobs");
  const blobEntries = await readdir(blobsDir, { withFileTypes: true }).catch(() => []);
  if (expectedBlobEtags && expectedBlobEtags.size > 0) {
    for (const entry of blobEntries) {
      if (!entry.isFile() || !entry.name.endsWith(".incomplete")) continue;
      // Match ONLY the exact canonical Hugging Face Hub partial filename `<etag>.incomplete`.
      const etag = entry.name.slice(0, -".incomplete".length);
      if (!expectedBlobEtags.has(etag)) continue;
      // Skip if the completed blob for this ETag is already counted via snapshots/<revision>.
      const completedPath = await realpath(path.join(blobsDir, etag)).catch(() => path.join(blobsDir, etag));
      if (seen.has(completedPath)) continue;
      const full = path.join(blobsDir, entry.name);
      const target = await realpath(full).catch(() => full);
      if (seen.has(target)) continue;
      seen.add(target);
      const info = await stat(target).catch(() => null);
      if (info?.isFile()) total += info.size;
    }
  } else {
    // Fallback when no ETag list was supplied: only credit `.incomplete` if no other snapshot exists.
    const siblingRevisions = await readdir(snapshotsRoot, { withFileTypes: true }).catch(() => []);
    const hasOtherRevision = siblingRevisions.some((entry) => entry.isDirectory() && entry.name !== revision);
    if (!hasOtherRevision) {
      for (const entry of blobEntries) {
        if (!entry.isFile() || !entry.name.endsWith(".incomplete")) continue;
        const full = path.join(blobsDir, entry.name);
        const target = await realpath(full).catch(() => full);
        if (seen.has(target)) continue;
        seen.add(target);
        const info = await stat(target).catch(() => null);
        if (info?.isFile()) total += info.size;
      }
    }
  }

  return total;
}

async function directoryBytes(dir: string, depth = 6): Promise<number> {
  if (depth < 0) return 0;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  let total = 0;
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) total += await directoryBytes(full, depth - 1);
    else if (entry.isFile()) total += await stat(full).then((s) => s.size, () => 0);
  }
  return total;
}
