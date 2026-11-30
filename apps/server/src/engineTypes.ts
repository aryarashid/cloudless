import type { EventEmitter } from "node:events";
import type {
  HardwareProfile,
  ModelDefinition,
  ModelState,
  RuntimeSource,
  SetupStatus,
} from "@cloudless/shared";

export interface CloudlessPaths {
  dataDir: string;
  modelsDir: string;
  runtimeDir: string;
  dbPath: string;
  logsDir: string;
}

export interface ChatCompletionInputMessage {
  role: "system" | "user" | "assistant";
  content: string;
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
  cancelDownload(modelId: string): Promise<void>;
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
  ensureModelLoaded(modelId: string, modelPath: string, contextLength: number): Promise<void>;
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

export interface ISetupOrchestrator extends EventEmitter {
  getStatus(): SetupStatus;
  startAutoSetup(options?: { force?: boolean }): Promise<void>;
  pauseBackgroundDownloads?(): void;
  resumeBackgroundDownloads?(): void;
  refresh(): Promise<SetupStatus>;
}
