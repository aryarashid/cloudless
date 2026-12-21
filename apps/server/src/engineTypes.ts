import type { EventEmitter } from "node:events";
import type {
  BrowserPreviewSnapshot,
  GeneratedImage,
  HardwareProfile,
  ImageModelDefinition,
  ImageModelState,
  ModelDefinition,
  ModelState,
  RuntimeSource,
  SetupStatus,
  SimulatorDevice,
  SpeechStatus,
  StorageCleanupResult,
  StorageSummary,
} from "@cloudless/shared";

export interface CloudlessPaths {
  dataDir: string;
  modelsDir: string;
  imageModelsDir: string;
  imagesDir: string;
  runtimeDir: string;
  sdRuntimeDir: string;
  dbPath: string;
  logsDir: string;
}

export interface ToolDefinition {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface ToolCallRecord {
  id: string;
  name: string;
  arguments: string;
}

export type ChatContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };

export interface ChatCompletionInputMessage {
  role: "system" | "user" | "assistant" | "tool";
  /** Plain text, or OpenAI-style multimodal parts when the user attached images. */
  content: string | null | ChatContentPart[];
  tool_calls?: Array<{
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }>;
  tool_call_id?: string;
  name?: string;
}

export interface StreamChunk {
  type: "reasoning" | "content";
  delta: string;
}

export interface StreamCompletionOptions {
  modelId: string;
  modelPath: string;
  /** Optional verified `--mmproj` vision projector path for multimodal turns. */
  mmprojPath?: string | null;
  contextLength: number;
  messages: ChatCompletionInputMessage[];
  tools?: ToolDefinition[];
  /**
   * "none" keeps the tools in the prompt, so it reads the same as the rounds before and the engine
   * reuses its cache, but asks for no tool calls. The default is "auto".
   */
  toolChoice?: "auto" | "none" | "required" | { type: "function"; function: { name: string } };
  parallelToolCalls?: boolean;
  responseFormat?: { type: "json_object" | "json_schema"; json_schema?: unknown };
  /** Strip inline `<tool_call>...</tool_call>` markup from visible output even when no tools are offered (for example on a final round after tool calls). */
  stripInlineToolCalls?: boolean;
  temperature?: number;
  maxTokens?: number;
  enableThinking?: boolean;
  /** Explicit choice from this model’s supported thinking options. */
  thinkingChoice?: string;
  signal?: AbortSignal;
  onModelLoading?: () => void;
  onModelReady?: () => void;
}

export interface StreamCompletionResult {
  /** The selected backend, even when the call stops before generating. */
  engine: "llama" | "mlx";
  /** Time waiting for a cold model to become ready, or null when already loaded. */
  loadMs: number | null;
  promptTokensPerSecond: number | null;
  content: string;
  reasoning: string | null;
  reasoningDurationMs: number | null;
  tokensPerSecond: number | null;
  aborted: boolean;
  finishReason?: string | null;
  toolCalls?: ToolCallRecord[];
}

export interface ImageGenerationOptions {
  prompt: string;
  modelId?: string;
  width?: number;
  height?: number;
  signal?: AbortSignal;
  onStatus?: (status: {
    stage: "preparing_engine" | "downloading_model" | "generating";
    modelName: string;
    progress?: number;
    detail: string;
  }) => void;
}

export interface IModelManager extends EventEmitter {
  initialize(): Promise<void>;
  getHardware(): HardwareProfile;
  getModels(): ModelState[];
  getModel(modelId: string): ModelState | undefined;
  getRecommendedModels(): ModelState[];
  /** Picks the recommended models again after the storage limit changed. */
  refreshRecommendation?(): void;
  /** Reconciles model states after the active catalog changes (e.g. live catalog update). */
  syncCatalog?(): Promise<void>;
  getInstalledModels(): ModelState[];
  /** `makeRoom: false` never removes another model to fit this one. Setup's background downloads use it. */
  startDownload(modelId: string, options?: { makeRoom?: boolean }): Promise<ModelState>;
  pauseDownload?(modelId: string): void;
  cancelDownload(modelId: string): void;
  deleteModel(modelId: string): Promise<void>;
  markActive(modelId: string | null, loadingModelId?: string | null): void;
  getCatalog(): ModelDefinition[];
  /** Returns the verified local `--mmproj` path if already on disk, else null. */
  getMmprojPath?(modelId: string): string | null;
  /**
   * Ensures a multimodal model's verified `--mmproj` projector is downloaded on disk. `keep` names
   * other models that making room for it must not remove.
   */
  ensureMmproj?(modelId: string, signal?: AbortSignal, keep?: readonly string[]): Promise<string | null>;
  /** How far the projector download for a model has got. Null when none is running. */
  getMmprojDownload?(modelId: string): { receivedBytes: number; totalBytes: number } | null;
  /** Resolved `.part` file paths currently being written (weights + vision projectors). */
  getActivePartPaths?(): ReadonlySet<string>;
  /** Model IDs with an active weight or vision-projector download that must not be evicted. */
  getBusyModelIds?(): ReadonlySet<string>;
  /** Keeps a model from auto-clean for a chat turn. Returns the release. */
  holdForTurn?(modelId: string): () => void;
  /** Models chat turns hold. Auto-clean leaves them alone. */
  getTurnHeldModelIds?(): ReadonlySet<string>;
}

export interface ILlamaRuntime extends EventEmitter {
  detectRuntime(): Promise<{ path: string | null; source: RuntimeSource }>;
  ensureRuntime(onProgress?: (progress: number, detail: string) => void): Promise<string>;
  getRuntimeInfo(): { ready: boolean; source: RuntimeSource; path: string | null; progress: number };
  getActiveModelId(): string | null;
  getLoadingModelId(): string | null;
  supportsVision?(): boolean;
  ensureModelLoaded(
    modelId: string,
    modelPath: string,
    contextLength: number,
    signal?: AbortSignal,
    mmprojPath?: string | null,
  ): Promise<void>;
  streamChatCompletion(
    options: StreamCompletionOptions,
    onChunk: (chunk: StreamChunk) => void,
  ): Promise<StreamCompletionResult>;
  generateQuickTitle(
    modelId: string,
    modelPath: string,
    contextLength: number,
    userMessage: string,
    assistantMessage: string,
  ): Promise<string | null>;
  stop(): Promise<void>;
}

export interface ISpeechRuntime {
  getStatus(): Promise<SpeechStatus>;
  transcribeWav(
    wavBuffer: Buffer,
    options?: { language?: string; signal?: AbortSignal },
  ): Promise<{ text: string; engine: string; durationMs: number; model?: string }>;
}

export interface IImageRuntime extends EventEmitter {
  initialize(): Promise<void>;
  getModels(): ImageModelState[];
  getRecommendedModel(): ImageModelDefinition;
  deleteModel(modelId: string): Promise<void>;
  generateImage(options: ImageGenerationOptions): Promise<GeneratedImage>;
  getImagePath(imageId: string): string | null;
  deleteImageFile(imageId: string): Promise<void>;
  /**
   * A finished image is held against storage cleanup until its message is saved. Call this once
   * the message is stored (or the turn has ended without one) to hand it back to normal cleanup.
   */
  releaseImageHolds?(imageIds: readonly string[]): void;
  /** True when this computer has the memory the picture model needs. */
  fitsThisComputer?(modelId: string): boolean;
  /** Uses this picture model from now on; null goes back to the automatic pick. False when it does not fit. */
  setChosenModel?(modelId: string | null): boolean;
  stop(): Promise<void>;
}

export interface IStorageManager extends EventEmitter {
  initialize(): Promise<void>;
  recordModelUsed(modelId: string): void;
  getLastUsedAt(modelId: string): number | null;
  getSummary(options?: { budgetGB?: number; autoCleanupEnabled?: boolean }): Promise<StorageSummary>;
  runHygiene(options?: {
    aggressive?: boolean;
    budgetGB?: number;
    autoCleanupEnabled?: boolean;
    referencedImageIds?: ReadonlySet<string>;
    protectedModelIds?: ReadonlySet<string>;
  }): Promise<StorageCleanupResult>;
  ensureSpaceForDownload(
    requiredBytes: number,
    options?: {
      budgetGB?: number;
      autoCleanupEnabled?: boolean;
      referencedImageIds?: ReadonlySet<string>;
      protectedModelIds?: ReadonlySet<string>;
      reservationId?: string;
      /** Local imports check physical space only if cloning fails. */
      budgetOnly?: boolean;
      /** The download's own stop signal. Once it fires, no model is removed to make room. */
      signal?: AbortSignal;
    },
  ): Promise<{ ok: boolean; freedBytes: number; message?: string }>;
  reserveDownloadBytes?(id: string, bytes: number): void;
  setReservationReconciler?(id: string, getRemainingBytes: () => Promise<number> | number): void;
  releaseDownloadBytes?(id: string): void;
}

export interface ISetupOrchestrator extends EventEmitter {
  getStatus(): SetupStatus;
  startAutoSetup(options?: { force?: boolean }): Promise<void>;
  pauseBackgroundDownloads?(): void;
  resumeBackgroundDownloads?(): void;
  refresh(): Promise<SetupStatus>;
}

/**
 * Optional interactive browser preview (Chromium via the desktop bridge, or a static fallback).
 * Mirrors `BrowserPreviewService` in runtime/browserPreview.ts so it plugs in directly.
 */
export interface IBrowserPreviewController {
  open(options: {
    url?: string;
    html?: string;
    width?: number;
    height?: number;
    /** True for direct user actions in the Browser tab; agents must not open arbitrary loopback services silently. */
    userInitiated?: boolean;
    /** False in strict offline mode: blocks public HTTPS navigations and external subresources. */
    allowExternalNetwork?: boolean;
    /** Authoritative monotonically increasing offline-policy revision from the server. */
    policyRevision?: number;
    signal?: AbortSignal;
  }): Promise<BrowserPreviewSnapshot>;
  snapshot(options?: { allowExternalNetwork?: boolean; policyRevision?: number; signal?: AbortSignal }): Promise<BrowserPreviewSnapshot>;
  click(
    selector: string,
    options?: { expectedSessionId?: string; allowExternalNetwork?: boolean; policyRevision?: number; signal?: AbortSignal },
  ): Promise<BrowserPreviewSnapshot>;
  type(
    selector: string,
    text: string,
    clear?: boolean,
    options?: { expectedSessionId?: string; allowExternalNetwork?: boolean; policyRevision?: number; signal?: AbortSignal },
  ): Promise<BrowserPreviewSnapshot>;
  evaluate(
    expression: string,
    options?: { expectedSessionId?: string; allowExternalNetwork?: boolean; policyRevision?: number; signal?: AbortSignal },
  ): Promise<{ value: unknown }>;
  resize(
    width: number,
    height: number,
    options?: { expectedSessionId?: string; allowExternalNetwork?: boolean; policyRevision?: number; signal?: AbortSignal },
  ): Promise<BrowserPreviewSnapshot>;
  reload(options?: { allowExternalNetwork?: boolean; policyRevision?: number; signal?: AbortSignal }): Promise<BrowserPreviewSnapshot>;
  closeIfExternal?(options?: { policyRevision?: number; signal?: AbortSignal }): Promise<void>;
  close?(): Promise<void>;
  isChromiumAvailable?(): boolean;
}

export interface DeviceScreenshot {
  /** Local URL such as /api/images/<id>, served by the image route. */
  url: string;
  width?: number;
  height?: number;
}

/** Optional iOS Simulator / Android Emulator bridge. */
export interface IDeviceBridgeController {
  listDevices(): Promise<SimulatorDevice[]>;
  boot(deviceId: string, options?: { signal?: AbortSignal }): Promise<SimulatorDevice | void>;
  shutdown(deviceId: string, options?: { signal?: AbortSignal }): Promise<void>;
  screenshot(deviceId: string, options?: { signal?: AbortSignal }): Promise<DeviceScreenshot>;
  openUrl(deviceId: string, url: string, options?: { signal?: AbortSignal }): Promise<void>;
  tap(deviceId: string, x: number, y: number, options?: { signal?: AbortSignal }): Promise<void>;
  inputText(deviceId: string, text: string, options?: { signal?: AbortSignal }): Promise<void>;
}
