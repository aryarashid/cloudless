export type HardwareTier = "compact" | "standard" | "performance" | "workstation";
export type GpuAcceleration = "metal" | "cuda" | "vulkan" | "cpu";
export type ModelRole = "fast" | "balanced" | "smart";
export type ModelDownloadStatus =
  | "not_installed"
  | "queued"
  | "downloading"
  | "verifying"
  | "installed"
  | "error";

export type SetupPhase =
  | "idle"
  | "detecting"
  | "preparing_runtime"
  | "downloading_first"
  | "warming_up"
  | "ready"
  | "error";

export type RuntimeSource = "bundled" | "managed" | "system" | "downloading" | "missing";

export type ThemePreference = "system" | "light" | "dark";

export interface HardwareProfile {
  platform: "darwin" | "win32" | "linux";
  arch: "arm64" | "x64";
  cpuModel: string;
  cpuCores: number;
  totalMemoryBytes: number;
  totalMemoryGB: number;
  availableMemoryGB: number;
  freeDiskBytes: number;
  freeDiskGB: number;
  gpuAcceleration: GpuAcceleration;
  gpuName: string;
  isAppleSilicon: boolean;
  tier: HardwareTier;
  tierLabel: string;
  summary: string;
}

export interface ModelDefinition {
  id: string;
  displayName: string;
  shortName: string;
  family: "Qwen" | "Gemma" | "Llama";
  role: ModelRole;
  roleLabel: string;
  tagline: string;
  description: string;
  supportsReasoning: boolean;
  contextLength: number;
  parameterLabel: string;
  minRamGB: number;
  recommendedRamGB: number;
  sizeBytes: number;
  hfRepo: string;
  hfFile: string;
  downloadUrl: string;
  quantization: string;
}

export interface ModelState {
  definition: ModelDefinition;
  recommended: boolean;
  recommendedRole: ModelRole | null;
  status: ModelDownloadStatus;
  downloadedBytes: number;
  totalBytes: number;
  progress: number;
  speedBytesPerSec: number;
  etaSeconds: number | null;
  error: string | null;
  isActive: boolean;
  isLoading: boolean;
  localPath: string | null;
}

export interface SetupStatus {
  phase: SetupPhase;
  runtimeReady: boolean;
  runtimeSource: RuntimeSource;
  runtimePath: string | null;
  runtimeProgress: number;
  hardware: HardwareProfile;
  recommendedModelIds: string[];
  readyForChat: boolean;
  backgroundDownloadsActive: boolean;
  activeModelId: string | null;
  loadingModelId: string | null;
  headline: string;
  detail: string;
  error: string | null;
}

export interface Conversation {
  id: string;
  title: string;
  modelId: string;
  createdAt: number;
  updatedAt: number;
  pinned: boolean;
  messageCount: number;
  lastMessagePreview: string;
}

export interface ChatMessage {
  id: string;
  conversationId: string;
  role: "user" | "assistant" | "system";
  content: string;
  reasoning: string | null;
  reasoningDurationMs: number | null;
  modelId: string | null;
  createdAt: number;
  tokensPerSecond: number | null;
  aborted: boolean;
}

export interface ConversationWithMessages {
  conversation: Conversation;
  messages: ChatMessage[];
}

export interface AppSettings {
  theme: ThemePreference;
  defaultModelId: string | null;
  autoSetupCompleted: boolean;
  systemPrompt: string;
  localApiEnabled: boolean;
  temperature: number;
}

export type ServerEvent =
  | { type: "setup_update"; status: SetupStatus }
  | { type: "models_update"; models: ModelState[] }
  | { type: "model_update"; model: ModelState }
  | { type: "heartbeat"; timestamp: number };

export type ChatStreamEvent =
  | { type: "user_message"; message: ChatMessage }
  | { type: "model_loading"; modelId: string; modelName: string }
  | { type: "model_ready"; modelId: string }
  | { type: "reasoning_delta"; delta: string }
  | { type: "content_delta"; delta: string }
  | { type: "title_updated"; conversationId: string; title: string }
  | { type: "done"; message: ChatMessage }
  | { type: "error"; error: string };

export interface DesktopBridge {
  platform: string;
  isDesktop: boolean;
  version: string;
  getServerUrl: () => Promise<string>;
  openExternal: (url: string) => Promise<void>;
  setTheme: (theme: ThemePreference) => Promise<void>;
  showItemInFolder: (path: string) => Promise<void>;
  getModelsDir: () => Promise<string>;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  const decimals = idx >= 3 ? 1 : idx >= 2 ? 0 : 0;
  return `${value.toFixed(decimals)} ${units[idx]}`;
}

export function formatEta(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds) || seconds <= 0) return "";
  const totalSeconds = Math.ceil(seconds);
  if (totalSeconds < 60) return `${totalSeconds}s left`;
  const mins = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  if (mins < 60) return secs > 0 ? `${mins}m ${secs}s left` : `${mins}m left`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `${hrs}h ${remMins}m left`;
}
