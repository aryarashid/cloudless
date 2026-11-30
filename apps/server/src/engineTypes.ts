import type { EventEmitter } from "node:events";
import type {
  GeneratedImage,
  HardwareProfile,
  ImageModelDefinition,
  ImageModelState,
  ModelDefinition,
  ModelState,
  RuntimeSource,
  SetupStatus,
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

export interface ChatCompletionInputMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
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
  contextLength: number;
  messages: ChatCompletionInputMessage[];
  tools?: ToolDefinition[];
  temperature?: number;
  enableThinking?: boolean;
  signal?: AbortSignal;
  onModelLoading?: () => void;
  onModelReady?: () => void;
}

export interface StreamCompletionResult {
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
  getInstalledModels(): ModelState[];
  startDownload(modelId: string): Promise<ModelState>;
  pauseDownload?(modelId: string): void;
  cancelDownload(modelId: string): void;
  deleteModel(modelId: string): Promise<void>;
  markActive(modelId: string | null, loadingModelId?: string | null): void;
  getCatalog(): ModelDefinition[];
}

export interface ILlamaRuntime extends EventEmitter {
  detectRuntime(): Promise<{ path: string | null; source: RuntimeSource }>;
  ensureRuntime(onProgress?: (progress: number, detail: string) => void): Promise<string>;
  getRuntimeInfo(): { ready: boolean; source: RuntimeSource; path: string | null; progress: number };
  getActiveModelId(): string | null;
  getLoadingModelId(): string | null;
  ensureModelLoaded(modelId: string, modelPath: string, contextLength: number, signal?: AbortSignal): Promise<void>;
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

export interface IImageRuntime extends EventEmitter {
  initialize(): Promise<void>;
  getModels(): ImageModelState[];
  getRecommendedModel(): ImageModelDefinition;
  deleteModel(modelId: string): Promise<void>;
  generateImage(options: ImageGenerationOptions): Promise<GeneratedImage>;
  getImagePath(imageId: string): string | null;
  deleteImageFile(imageId: string): Promise<void>;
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
