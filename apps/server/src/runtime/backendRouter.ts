import { EventEmitter } from "node:events";
import type { AccelerationInfo, EnginePreference, HardwareProfile, RuntimeSource } from "@cloudless/shared";
import type {
  CloudlessPaths,
  ILlamaRuntime,
  IStorageManager,
  StreamChunk,
  StreamCompletionOptions,
  StreamCompletionResult,
} from "../engineTypes.js";
import { gpuBackendOf, type GpuBackend } from "../hardware/profiler.js";
import { getMlxRepoForModel, isMlxUnloadable } from "../models/catalog.js";
import { messagesHaveImages } from "./agentTools.js";
import { EngineStoppedError } from "./engineFailure.js";
import { InferenceStallError, LlamaRuntime } from "./llamaRuntime.js";
import { MlxOfflineError, MlxRuntime, type MlxDetection } from "./mlxRuntime.js";

export type { AccelerationInfo, EnginePreference };

/** The parts of {@link MlxRuntime} the router uses. Tests pass a fake. */
export interface MlxEngine extends EventEmitter {
  isAvailable(): boolean;
  canInstallMlx(): boolean;
  detectMlx(): Promise<MlxDetection>;
  installMlx(onProgress?: (progress: number, detail: string) => void, signal?: AbortSignal): Promise<MlxDetection>;
  getInstallState?(): { installing: boolean; progress: number; detail: string };
  isServing(modelId: string): boolean;
  /** Has an engine and weights for this model on this Mac (mlx_lm.server, or mlx-serve for long context). */
  canServe?(modelId: string): boolean;
  supportsThinkingChoice?(modelId: string, choice: string): Promise<boolean | undefined>;
  getActiveModelId(): string | null;
  getLoadingModelId(): string | null;
  ensureModelLoaded(modelId: string, contextLength: number, signal?: AbortSignal): Promise<void>;
  setStorageManager?(storageManager: IStorageManager | null): void;
  streamChatCompletion(
    options: StreamCompletionOptions,
    onChunk: (chunk: StreamChunk) => void,
  ): Promise<StreamCompletionResult>;
  generateQuickTitle(modelId: string, userMessage: string, assistantMessage: string): Promise<string | null>;
  stop(): Promise<void>;
  stopProbes?(): Promise<void>;
}

type LlamaEngine = ILlamaRuntime & { getInstalledBackend?(): GpuBackend; stopProbes?(): Promise<void> };

export interface AdaptiveInferenceRouterDeps {
  llama?: LlamaEngine;
  mlx?: MlxEngine;
  preference?: EnginePreference;
  /** Optional check so `/api/system` reports vision available only when a multimodal model is installed. */
  hasVisionModel?: () => boolean;
  /** False in strict offline mode, when MLX may only use weights already on disk. */
  isNetworkAllowed?: () => boolean;
}

const BACKEND_LABELS: Record<GpuBackend, string> = {
  metal: "Apple Metal",
  cuda: "NVIDIA CUDA",
  rocm: "AMD ROCm",
  vulkan: "Vulkan",
  cpu: "CPU",
};

function abortedResult(engine: StreamCompletionResult["engine"]): StreamCompletionResult {
  return {
    engine, loadMs: null, promptTokensPerSecond: null,
    content: "", reasoning: null, reasoningDurationMs: null, tokensPerSecond: null, aborted: true,
  };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Picks the fastest engine for each request and keeps chat working when one
 * fails:
 * - Apple silicon with MLX installed and an MLX build of the model: Apple MLX.
 *   A load failure falls back to llama.cpp on Metal for the rest of the session.
 * - Everything else: llama.cpp (Metal, CUDA, ROCm, Vulkan or CPU, chosen by
 *   the engine download ladder).
 *
 * Only one engine holds a model at a time. Setup and readiness stay tied to
 * llama.cpp, since it is the fallback every machine needs.
 *
 * Events: the `ILlamaRuntime` set (`active_model_changed`, `runtime_update`,
 * `server_exit`) plus `acceleration_update` with {@link AccelerationInfo} and
 * `mlx_update` while MLX installs.
 */
export class AdaptiveInferenceRouter extends EventEmitter implements ILlamaRuntime {
  readonly llama: LlamaEngine;
  readonly mlx: MlxEngine;
  private preference: EnginePreference;
  private lastEngine: "mlx" | "llama" | null = null;
  /** Models MLX failed to load this session; they go straight to llama.cpp. */
  private readonly mlxFailed = new Map<string, string>();
  private lastFallback: { modelId: string; reason: string } | null = null;
  private stopEpoch = 0;
  private detectPromise: Promise<void> | null = null;
  private autoOptimizePromise: Promise<boolean> | null = null;
  private readonly hasVisionModel?: () => boolean;
  private lastModelState = { activeModelId: null as string | null, loadingModelId: null as string | null };
  /** Bumped on every engine choice, so a finishing MLX install never overrides a newer one. */
  private preferenceRevision = 0;
  private readonly isNetworkAllowed: () => boolean;
  /** Models whose MLX weights aren't cached; skipped while offline instead of retried each turn. */
  private readonly mlxOfflineMisses = new Set<string>();

  constructor(
    paths: CloudlessPaths,
    private readonly hardware: HardwareProfile,
    deps: AdaptiveInferenceRouterDeps = {},
  ) {
    super();
    this.llama = deps.llama ?? new LlamaRuntime(paths, hardware);
    this.isNetworkAllowed = deps.isNetworkAllowed ?? (() => true);
    this.mlx = deps.mlx ?? new MlxRuntime(paths, hardware, { isNetworkAllowed: this.isNetworkAllowed });
    this.preference = deps.preference ?? "auto";
    this.hasVisionModel = deps.hasVisionModel;

    // Engine handovers (an image turn moving from MLX to llama.cpp) show up in the UI as they happen.
    const syncModelState = () => {
      this.emitModelState();
      this.emitAcceleration();
    };
    this.llama.on("active_model_changed", syncModelState);
    this.mlx.on("active_model_changed", syncModelState);
    this.llama.on("runtime_update", (info) => this.emit("runtime_update", info));
    this.llama.on("server_exit", (event) => this.emit("server_exit", { ...event, engine: "llama.cpp" }));
    this.mlx.on("server_exit", (event) => this.emit("server_exit", { ...event, engine: "mlx" }));
    this.mlx.on("mlx_update", (event) => {
      this.emit("mlx_update", event);
      this.emitAcceleration();
    });
  }

  /* ------------------------------ selection ------------------------------ */

  /** Shares a successful detection, including a confirmed absence of MLX. */
  private ensureDetected(signal?: AbortSignal): Promise<void> {
    if (!this.hardware.isAppleSilicon) return Promise.resolve();
    this.detectPromise ??= this.mlx
      .detectMlx()
      .then(() => this.emitAcceleration())
      .catch(() => { this.detectPromise = null; });
    if (!signal) return this.detectPromise;
    if (signal.aborted) return Promise.resolve();
    // Detection is shared. A stopped turn can detach while the next turn reuses the probe.
    const detection = this.detectPromise;
    return new Promise<void>((resolve) => {
      const done = () => {
        signal.removeEventListener("abort", done);
        resolve();
      };
      signal.addEventListener("abort", done, { once: true });
      void detection.then(done);
    });
  }

  /** True when this model should run on Apple MLX right now. */
  private shouldUseMlx(modelId: string): boolean {
    if (this.mlxOfflineMisses.size > 0) {
      if (this.isNetworkAllowed()) this.mlxOfflineMisses.clear();
      else if (this.mlxOfflineMisses.has(modelId)) return false;
    }
    return (
      this.hardware.isAppleSilicon &&
      this.preference !== "llama" &&
      this.mlx.isAvailable() &&
      (this.mlx.canServe ? this.mlx.canServe(modelId) : getMlxRepoForModel(modelId) !== null && !isMlxUnloadable(modelId)) &&
      !this.mlxFailed.has(modelId)
    );
  }

  private noteMlxFailure(modelId: string, error: unknown): void {
    if (error instanceof MlxOfflineError) {
      // Not a failure: the GGUF answers now, and MLX gets its turn once Cloudless is back online.
      this.mlxOfflineMisses.add(modelId);
      return;
    }
    const reason = messageOf(error);
    this.mlxFailed.set(modelId, reason);
    this.lastFallback = { modelId, reason };
    this.emitAcceleration();
  }

  private async releaseLlama(): Promise<void> {
    if (this.llama.getActiveModelId() || this.llama.getLoadingModelId()) await this.llama.stop();
  }

  private async releaseMlx(): Promise<void> {
    if (this.mlx.getActiveModelId() || this.mlx.getLoadingModelId()) await this.mlx.stop();
  }

  /* --------------------------- ILlamaRuntime API -------------------------- */

  detectRuntime(): Promise<{ path: string | null; source: RuntimeSource }> {
    void this.ensureDetected();
    return this.llama.detectRuntime();
  }

  ensureRuntime(onProgress?: (progress: number, detail: string) => void): Promise<string> {
    void this.ensureDetected();
    return this.llama.ensureRuntime(onProgress);
  }

  getRuntimeInfo(): { ready: boolean; source: RuntimeSource; path: string | null; progress: number } {
    return this.llama.getRuntimeInfo();
  }

  getActiveModelId(): string | null {
    return this.mlx.getActiveModelId() ?? this.llama.getActiveModelId();
  }

  getLoadingModelId(): string | null {
    return this.mlx.getLoadingModelId() ?? this.llama.getLoadingModelId();
  }

  supportsVision(): boolean {
    if (!this.llama.supportsVision?.()) return false;
    return this.hasVisionModel ? this.hasVisionModel() : true;
  }

  async ensureModelLoaded(
    modelId: string,
    modelPath: string,
    contextLength: number,
    signal?: AbortSignal,
    mmprojPath?: string | null,
  ): Promise<void> {
    const epoch = this.stopEpoch;
    signal?.throwIfAborted();
    if (!mmprojPath && this.preference !== "llama") await this.ensureDetected(signal);
    signal?.throwIfAborted();
    if (epoch !== this.stopEpoch) throw new Error("Inference router was stopped.");
    if (!mmprojPath && this.shouldUseMlx(modelId)) {
      try {
        await this.releaseLlama();
        signal?.throwIfAborted();
        if (epoch !== this.stopEpoch) throw new Error("Inference router was stopped.");
        if (signal) await this.mlx.ensureModelLoaded(modelId, contextLength, signal);
        else await this.mlx.ensureModelLoaded(modelId, contextLength);
        this.lastEngine = "mlx";
        this.emitAcceleration();
        return;
      } catch (error) {
        if (signal?.aborted || epoch !== this.stopEpoch) throw error;
        this.noteMlxFailure(modelId, error);
        await this.mlx.stop().catch(() => undefined);
        if (signal?.aborted || epoch !== this.stopEpoch) throw error;
      }
    }
    if (epoch !== this.stopEpoch) throw new Error("Inference router was stopped.");
    await this.releaseMlx();
    signal?.throwIfAborted();
    if (epoch !== this.stopEpoch) throw new Error("Inference router was stopped.");
    if (mmprojPath) await this.llama.ensureModelLoaded(modelId, modelPath, contextLength, signal, mmprojPath);
    else if (signal) await this.llama.ensureModelLoaded(modelId, modelPath, contextLength, signal);
    else await this.llama.ensureModelLoaded(modelId, modelPath, contextLength);
    this.lastEngine = "llama";
    this.emitAcceleration();
  }

  async streamChatCompletion(
    options: StreamCompletionOptions,
    onChunk: (chunk: StreamChunk) => void,
  ): Promise<StreamCompletionResult> {
    const epoch = this.stopEpoch;
    const needsVision = Boolean(options.mmprojPath) || messagesHaveImages(options.messages);
    const selectedEngine = () => !needsVision && this.shouldUseMlx(options.modelId) ? "mlx" : "llama";
    if (options.signal?.aborted) return abortedResult(selectedEngine());
    // MLX detection can take seconds. A text-only engine cannot serve a vision turn.
    if (!needsVision && this.preference !== "llama") await this.ensureDetected(options.signal);
    if (options.signal?.aborted || epoch !== this.stopEpoch) return abortedResult(selectedEngine());

    // Fire loading/ready once, even when a failed MLX load hands over to llama.cpp.
    let loadingSent = false;
    let readySent = false;
    const routed: StreamCompletionOptions = {
      ...options,
      onModelLoading: () => {
        if (loadingSent) return;
        loadingSent = true;
        options.onModelLoading?.();
      },
      onModelReady: () => {
        if (readySent) return;
        readySent = true;
        options.onModelReady?.();
      },
    };

    // Vision turns require llama.cpp with `--mmproj`; mlx_lm.server is text-only.
    const useMlx = !needsVision && this.shouldUseMlx(options.modelId) &&
      (!options.thinkingChoice || (await this.mlx.supportsThinkingChoice?.(options.modelId, options.thinkingChoice)) !== false);
    if (options.signal?.aborted || epoch !== this.stopEpoch) return abortedResult(selectedEngine());
    if (useMlx) {
      let streamed = false;
      try {
        await this.releaseLlama();
        if (options.signal?.aborted || epoch !== this.stopEpoch) return abortedResult("mlx");
        // MLX calls onModelReady only after its load succeeds, so a failed load never reports ready.
        const result = await this.mlx.streamChatCompletion(routed, (chunk) => {
          streamed = true;
          onChunk(chunk);
        });
        if (!result.aborted && epoch === this.stopEpoch) {
          this.lastEngine = "mlx";
          this.emitAcceleration();
        }
        return result;
      } catch (error) {
        // A reply already under way can't be replayed through another engine, and a watchdog stall
        // already restarted MLX so surface its recovery message instead of failing over.
        // A lost connection before headers can also hide an accepted generation.
        if (options.signal?.aborted || epoch !== this.stopEpoch) return abortedResult("mlx");
        if (streamed || error instanceof InferenceStallError || error instanceof EngineStoppedError) throw error;
        // A request on a loaded worker can fail transiently. Only a load failure
        // disqualifies the model for the session.
        if ((loadingSent && !readySent) || error instanceof MlxOfflineError) {
          this.noteMlxFailure(options.modelId, error);
        }
        await this.mlx.stop().catch(() => undefined);
        if (options.signal?.aborted || epoch !== this.stopEpoch) return abortedResult("mlx");
      }
    }

    await this.releaseMlx();
    if (options.signal?.aborted || epoch !== this.stopEpoch) return abortedResult("llama");
    const result = await this.llama.streamChatCompletion(routed, onChunk);
    if (!result.aborted && epoch === this.stopEpoch) {
      this.lastEngine = "llama";
      this.emitAcceleration();
    }
    return result;
  }

  generateQuickTitle(
    modelId: string,
    modelPath: string,
    contextLength: number,
    userMessage: string,
    assistantMessage: string,
  ): Promise<string | null> {
    if (this.mlx.isServing(modelId)) return this.mlx.generateQuickTitle(modelId, userMessage, assistantMessage);
    return this.llama.generateQuickTitle(modelId, modelPath, contextLength, userMessage, assistantMessage);
  }

  async stop(): Promise<void> {
    this.stopEpoch += 1;
    await Promise.all([this.llama.stop(), this.mlx.stop()]);
  }

  /**
   * Final shutdown only: stops engine probes that are still running and waits
   * until they are gone. stop() leaves them alone because it also runs on model
   * switches, and the detection result is kept for the session.
   */
  async stopProbes(): Promise<void> {
    await Promise.all([this.llama.stopProbes?.(), this.mlx.stopProbes?.()]);
  }

  /* ---------------------------- acceleration API --------------------------- */

  getPreference(): EnginePreference {
    return this.preference;
  }

  /**
   * `auto` and `mlx` both use MLX when it can run the model; `mlx` also clears
   * this session's MLX failures so they get another try. `llama` always uses
   * llama.cpp and frees any model MLX holds.
   */
  async setPreference(preference: EnginePreference): Promise<void> {
    this.preferenceRevision += 1;
    if (preference === this.preference && preference !== "mlx") return;
    if (preference === "llama") await this.releaseMlx();
    this.preference = preference;
    this.lastEngine = null;
    if (preference === "mlx") this.mlxFailed.clear();
    this.emitAcceleration();
  }

  /** Installs an isolated Apple MLX (uv venv) and starts routing to it. */
  async enableMlx(
    onProgress?: (progress: number, detail: string) => void,
    signal?: AbortSignal,
  ): Promise<AccelerationInfo> {
    const revision = this.preferenceRevision;
    await this.mlx.installMlx(onProgress, signal);
    this.detectPromise = Promise.resolve();
    this.mlxFailed.clear();
    this.lastFallback = null;
    // Asking for MLX lifts a llama.cpp lock, unless the person picked an engine again while it installed.
    if (this.preference === "llama" && revision === this.preferenceRevision) this.preference = "auto";
    this.emitAcceleration();
    return this.getAccelerationInfo();
  }

  /**
   * Quietly installs Apple MLX in the background on Apple Silicon when `uv` is
   * available and the user has not locked the engine to llama.cpp. Never throws
   * or blocks startup/chat; chat runs on llama.cpp Metal until MLX is ready.
   */
  autoOptimizeMlx(): Promise<boolean> {
    if (
      !this.hardware.isAppleSilicon ||
      this.preference === "llama" ||
      process.env.CLOUDLESS_DISABLE_AUTO_MLX === "1"
    ) {
      return Promise.resolve(false);
    }
    this.autoOptimizePromise ??= (async () => {
      try {
        await this.ensureDetected();
        if (this.preference === "llama" || this.mlx.isAvailable() || !this.mlx.canInstallMlx()) {
          return this.mlx.isAvailable();
        }
        await this.mlx.installMlx();
        this.detectPromise = Promise.resolve();
        this.mlxFailed.clear();
        this.lastFallback = null;
        // Preserve any preference change made by the user while background install ran.
        this.emitAcceleration();
        return this.mlx.isAvailable();
      } catch {
        return false;
      } finally {
        this.autoOptimizePromise = null;
      }
    })();
    return this.autoOptimizePromise;
  }

  getAccelerationInfo(): AccelerationInfo {
    const mlxAvailable = this.hardware.isAppleSilicon && this.mlx.isAvailable();
    const installState = this.mlx.getInstallState?.();
    const mlxInstalling = Boolean(installState?.installing);
    const canInstallMlx = this.hardware.isAppleSilicon && !mlxAvailable && this.mlx.canInstallMlx();
    const servingModel = this.getActiveModelId() ?? this.getLoadingModelId();

    let engine: "mlx" | "llama";
    if (this.mlx.getActiveModelId() || this.mlx.getLoadingModelId()) engine = "mlx";
    else if (this.llama.getActiveModelId() || this.llama.getLoadingModelId()) engine = "llama";
    else if (this.lastEngine) engine = this.lastEngine;
    else engine = this.hardware.isAppleSilicon && this.preference !== "llama" && mlxAvailable ? "mlx" : "llama";
    // A model MLX can't run goes to llama.cpp even when MLX is otherwise preferred.
    if (engine === "mlx" && servingModel && !this.shouldUseMlx(servingModel) && !this.mlx.isServing(servingModel)) {
      engine = "llama";
    }

    const base = {
      mlxAvailable,
      canInstallMlx,
      preference: this.preference,
      ...(mlxInstalling
        ? {
            mlxInstalling: true,
            mlxInstallProgress: installState?.progress ?? 0,
            mlxInstallDetail: installState?.detail ?? "Setting up Apple MLX",
          }
        : {}),
    };
    if (engine === "mlx") {
      return {
        ...base,
        activeEngine: "mlx",
        backend: "mlx",
        label: "Apple MLX",
        detail: "Native Apple silicon inference with MLX, 4-bit weights.",
      };
    }

    const installed = this.llama.getInstalledBackend?.() ?? gpuBackendOf(this.hardware);
    const backend: AccelerationInfo["backend"] = installed === "rocm" ? "vulkan" : installed;
    const label = BACKEND_LABELS[installed];
    let detail: string;
    switch (installed) {
      case "metal":
        detail = "llama.cpp on the Apple GPU with Metal and Flash Attention.";
        break;
      case "cuda":
        detail = "llama.cpp on the NVIDIA GPU with CUDA and Flash Attention.";
        break;
      case "rocm":
        detail = "llama.cpp on the AMD GPU with ROCm.";
        break;
      case "vulkan":
        detail = "llama.cpp on the GPU with Vulkan.";
        break;
      default:
        detail = "llama.cpp on the CPU.";
    }
    const fallback = this.lastFallback;
    const fellBack = fallback && (servingModel ? servingModel === fallback.modelId : this.lastEngine === "llama");
    if (fellBack && this.hardware.isAppleSilicon && this.preference !== "llama" && mlxAvailable) {
      detail = `Apple MLX couldn't load this model, so Cloudless switched to ${label}. ${detail}`;
    }
    return { ...base, activeEngine: "llama.cpp", backend, label, detail };
  }

  private emitAcceleration(): void {
    this.emit("acceleration_update", this.getAccelerationInfo());
  }

  private emitModelState(): void {
    const next = { activeModelId: this.getActiveModelId(), loadingModelId: this.getLoadingModelId() };
    if (
      next.activeModelId === this.lastModelState.activeModelId &&
      next.loadingModelId === this.lastModelState.loadingModelId
    ) {
      return;
    }
    this.lastModelState = next;
    this.emit("active_model_changed", next);
  }
}
