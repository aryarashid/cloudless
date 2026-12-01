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

export type DesktopMenuAction =
  | "new-chat"
  | "open-settings"
  | "toggle-sidebar"
  | "export-chat"
  | "check-updates";

export type PromptIntent = "chat" | "writing" | "chart" | "image" | "coding" | "reasoning";

export interface UpdateState {
  status: "idle" | "checking" | "available" | "downloading" | "ready" | "up-to-date" | "error";
  version?: string | null;
  progress?: number | null;
  releaseUrl?: string | null;
  message?: string | null;
}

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

export interface ModelMmprojDefinition {
  hfFile: string;
  sizeBytes: number;
  sha256: string;
  downloadUrl: string;
}

export interface ModelDefinition {
  id: string;
  displayName: string;
  shortName: string;
  family:
    | "Qwen"
    | "Gemma"
    | "OpenAI"
    | "Inkling"
    | "Mistral"
    | "DeepSeek"
    | "Llama"
    | "GLM"
    | "NVIDIA"
    | "Phi"
    | "Hermes";
  role: ModelRole;
  roleLabel: string;
  /** Optional intent specialty: when manually installed, Auto prefers this model for matching turns. */
  specialty?: "coding" | "reasoning";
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
  hfRevision?: string;
  sha256?: string;
  downloadUrl: string;
  quantization: string;
  /** Optional multimodal vision projector GGUF (`--mmproj`) verified at the same pinned revision. */
  mmproj?: ModelMmprojDefinition;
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
  /** True when this model's verified `--mmproj` vision projector is present on disk. */
  visionReady?: boolean;
  lastUsedAt?: number | null;
}

export type EnginePreference = "auto" | "mlx" | "llama";

export interface AccelerationInfo {
  activeEngine: "mlx" | "llama.cpp";
  backend: "mlx" | "metal" | "cuda" | "vulkan" | "cpu";
  label: string;
  detail: string;
  mlxAvailable: boolean;
  canInstallMlx: boolean;
  preference: EnginePreference;
  mlxInstalling?: boolean;
  mlxInstallProgress?: number;
  mlxInstallDetail?: string;
}

export interface SpeechStatus {
  available: boolean;
  canInstall: boolean;
  engine: "whisper-cli" | "mlx-whisper" | "faster-whisper" | null;
  modelReady: boolean;
  installing: boolean;
  detail: string;
}

export interface ImageModelDefinition {
  id: string;
  displayName: string;
  shortName: string;
  tagline: string;
  minRamGB: number;
  sizeBytes: number;
  hfRepo: string;
  hfFile: string;
  hfRevision?: string;
  sha256?: string;
  downloadUrl: string;
  steps: number;
  cfgScale: number;
  defaultWidth: number;
  defaultHeight: number;
}

export interface ImageModelState {
  definition: ImageModelDefinition;
  recommended: boolean;
  status: ModelDownloadStatus;
  downloadedBytes: number;
  totalBytes: number;
  progress: number;
  speedBytesPerSec: number;
  etaSeconds: number | null;
  error: string | null;
  localPath: string | null;
  lastUsedAt?: number | null;
}

export interface GeneratedImage {
  id: string;
  prompt: string;
  modelId: string;
  modelName: string;
  width: number;
  height: number;
  url: string;
  createdAt: number;
  durationMs: number | null;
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
  backgroundDownloadsPaused?: boolean;
  activeModelId: string | null;
  loadingModelId: string | null;
  headline: string;
  detail: string;
  error: string | null;
}

export interface ChatAttachment {
  name: string;
  size: number;
  content: string;
  mimeType?: string;
  /** "text" (default), "image" (vision dataUrl), or "document" (extracted PDF/DOCX/XLSX text). */
  kind?: "text" | "image" | "document";
  /** Base64 data URI for vision image attachments (image/png, image/jpeg, image/webp). */
  dataUrl?: string;
  /** Local /api/images/<id> URL for persisted image attachment thumbnails. */
  imageUrl?: string;
}

export interface ToolApprovalRequest {
  id: string;
  conversationId: string;
  toolName: string;
  label: string;
  detail: string;
  /** Destination workspace root pinned when the approval was requested. */
  workspacePath?: string;
  /** Complete proposed file content or diff so the user can inspect the full change before deciding. */
  fullContent?: string;
  /** What `fullContent` holds: the whole new file, or a unified diff of the change. Absent means "file". */
  contentKind?: "file" | "diff";
  /** The decision in plain words, e.g. "Run the tests?" or "Change 3 lines in app.ts?". Falls back to `label`. */
  title?: string;
  /** Why the assistant wants to do this, in its own short words. */
  purpose?: string;
  /** Offer "Always allow in this folder": this exact command is then allowed without asking in this folder. */
  canAlwaysAllow?: boolean;
  /** The session grant "Allow for this chat" would store. Sent only when the server accepts that answer. */
  grantKey?: string;
  /** True for destructive shell patterns (e.g. rm -rf, git reset --hard, curl | sh); never inherits session grants. */
  highRisk?: boolean;
  /** Plain-language explanation of why this action is high risk. */
  highRiskReason?: string;
  risk: "write" | "command";
}

/** How the user answered an approval. "allow_always" stores a grant for that exact command in that folder. */
export type ToolApprovalDecision = "allow" | "allow_session" | "allow_always" | "deny";

/**
 * Which set of tools, guidance and chrome a conversation has. Decided from thread state, not per
 * message, and it only moves "up" (chat -> make, anything -> project) so the tool prefix stays stable.
 */
export type AgentSurface = "chat" | "make" | "project";

/** Optional tool groups added to a surface by a clear trigger. Once added they stay for the thread. */
export type ToolGroup = "browser" | "device" | "research";

export interface SurfaceState {
  surface: AgentSurface;
  groups: ToolGroup[];
}

/** How a command ended. Only "exit_ok" means the command itself reported success. */
export type CommandOutcome = "exit_ok" | "exit_error" | "timed_out" | "stopped" | "output_limit" | "spawn_error";

/** What kind of check a command looks like, so the UI can say "Tests pass" only for a real test run. */
export type CheckKind = "test" | "build" | "lint" | "typecheck" | "other";

export interface RunCheck {
  /** The command as run (secrets redacted). */
  command: string;
  kind: CheckKind;
  outcome: CommandOutcome;
  exitCode: number | null;
  durationMs: number;
  /** The last lines of output (redacted, at most 1,500 characters). */
  tail: string;
  at: number;
}

export interface RunFileChange {
  path: string;
  action: "created" | "edited";
  /** Undo handle from the workspace edit, while the server still holds it. */
  undoToken?: string;
}

export interface RunToolEvent {
  id: string;
  name: string;
  /** Plain-language line, e.g. "Reading app.ts". */
  label: string;
  detail?: string;
  /** Unset while the tool is still running. */
  ok?: boolean;
  summary?: string;
  startedAt: number;
  endedAt?: number;
}

/**
 * running: in progress. done: finished normally. paused: stopped at the step budget with work left.
 * stopped: the user pressed Stop. interrupted: the window closed, the connection dropped, or the
 * app quit while it ran. failed: ended with an error.
 */
export type RunStatus = "running" | "done" | "paused" | "stopped" | "interrupted" | "failed";

export interface RunMemoryEvent {
  action: "add" | "patch" | "remove";
  entry: MemoryEntry;
  previousContent?: string;
}

/** The durable record of one assistant turn: what it did, so it survives reload and restart. */
export interface RunRecord {
  id: string;
  conversationId: string;
  /** The user message this turn answered. */
  userMessageId: string;
  /** The saved assistant reply, once there is one. */
  messageId: string | null;
  status: RunStatus;
  surface: AgentSurface;
  /** "image" for a turn that only painted a picture. Absent for every other turn, and on older records. */
  kind?: "image";
  startedAt: number;
  updatedAt: number;
  /** Model rounds used. */
  rounds: number;
  /** The turn stopped at its step budget with tool calls still wanted. */
  budgetReached?: boolean;
  /** Error text when status is "failed" (one plain sentence). */
  error?: string | null;
  /** Most recent tool activity, oldest first, at most 80 entries. */
  tools: RunToolEvent[];
  /** Total tool calls in the turn, including any dropped from `tools`. */
  toolCount: number;
  plan: PlanStep[];
  subagents: SubagentUpdate[];
  compaction: { summarizedMessages: number; summaryPreview: string } | null;
  memoryEvents: RunMemoryEvent[];
  /** Each file change the turn made, in order, at most 100. A file edited twice is listed twice. */
  files: RunFileChange[];
  /** The last command the turn ran, with its real outcome. */
  lastCheck: RunCheck | null;
}

export interface ConversationActivity {
  /** Runs for messages still in the conversation, oldest first, at most 50. */
  runs: RunRecord[];
}

export type MemoryCategory = "preferences" | "notes";

export interface MemoryEntry {
  id: string;
  category: MemoryCategory;
  content: string;
  createdAt: number;
  updatedAt: number;
}

export interface MemorySnapshot {
  preferences: MemoryEntry[];
  notes: MemoryEntry[];
  preferencesChars: number;
  preferencesLimit: number;
  notesChars: number;
  notesLimit: number;
  enabled: boolean;
}

export interface SavedWorkflow {
  id: string;
  name: string;
  description: string;
  instructions: string;
  createdAt: number;
  updatedAt: number;
}

export interface PlanStep {
  id: string;
  label: string;
  status: "pending" | "in_progress" | "done" | "skipped";
}

export interface ClarifyOption {
  label: string;
  description?: string;
}

export interface ClarifyQuestionRequest {
  id: string;
  conversationId: string;
  question: string;
  options: ClarifyOption[];
  allowCustom?: boolean;
}

export interface SubagentUpdate {
  id: string;
  role: string;
  task: string;
  modelName: string;
  tier: ModelRole;
  status: "running" | "done" | "error";
  summary?: string;
  durationMs?: number;
}

export interface BrowserInteractiveElement {
  ref: string;
  tag: string;
  role?: string;
  label: string;
  selector: string;
}

export interface BrowserPreviewSnapshot {
  sessionId: string;
  url: string;
  title: string;
  width: number;
  height: number;
  consoleErrors: string[];
  pageErrors: string[];
  failedRequests: string[];
  brokenImages: number;
  overflowX: boolean;
  interactiveElements: BrowserInteractiveElement[];
  textPreview: string;
  screenshotUrl?: string;
  mode: "chromium" | "static-fallback";
}

export interface SimulatorDevice {
  id: string;
  name: string;
  platform: "ios" | "android";
  runtime: string;
  state: "booted" | "shutdown";
}

export interface Conversation {
  id: string;
  title: string;
  modelId: string;
  workspacePath?: string | null;
  /** When true, Cloudless ignores any root AGENTS.md / CLAUDE.md / .cursorrules in this conversation's workspace. */
  ignoreInstructionFile?: boolean;
  createdAt: number;
  updatedAt: number;
  pinned: boolean;
  messageCount: number;
  lastMessagePreview: string;
}

export interface ClarificationRecord {
  question: string;
  answer: string;
}

export interface ChatMessage {
  id: string;
  conversationId: string;
  role: "user" | "assistant" | "system";
  content: string;
  attachments?: ChatAttachment[] | null;
  images?: GeneratedImage[] | null;
  clarifications?: ClarificationRecord[] | null;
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

export const UNLIMITED_STORAGE_BUDGET_GB = 2000;

export interface StorageUsageItem {
  id: string;
  label: string;
  kind: "chat_model" | "image_model" | "images" | "database" | "logs" | "partial";
  bytes: number;
  lastUsedAt: number | null;
  deletable: boolean;
}

export interface StorageSummary {
  totalUsedBytes: number;
  freeDiskBytes: number;
  budgetBytes: number;
  budgetGB: number;
  autoCleanupEnabled: boolean;
  modelsBytes: number;
  imageModelsBytes: number;
  generatedImagesBytes: number;
  enginesBytes?: number;
  cacheAndLogsBytes: number;
  reclaimableBytes: number;
  items: StorageUsageItem[];
  lastCleanedAt: number | null;
}

export interface StorageCleanupResult {
  freedBytes: number;
  removedFiles: number;
  evictedModelIds: string[];
  summary: StorageSummary;
}

export interface WorkspaceInfo {
  path: string;
  name: string;
  isGitRepo: boolean;
  branch: string | null;
  /** Detected project instruction file at the workspace root (AGENTS.md, CLAUDE.md, or .cursorrules), if any. */
  instructionFile?: string | null;
  /** True when the user toggled off auto-loading the detected instruction file for this conversation. */
  ignoreInstructionFile?: boolean;
}

export interface WorkspaceEntry {
  path: string;
  name: string;
  kind: "file" | "dir";
  size?: number;
}

export interface WorkspaceGitStatus {
  isGitRepo: boolean;
  branch: string | null;
  changedFiles: Array<{ path: string; status: string }>;
  diff: string;
}

export interface WorkspaceApplyResult {
  path: string;
  created: boolean;
  undoToken: string;
  diff: string;
}

export interface AppSettings {
  theme: ThemePreference;
  defaultModelId: string | null;
  autoSetupCompleted: boolean;
  dismissedModelIds?: string[];
  systemPrompt: string;
  localApiEnabled: boolean;
  /** Lets Cloudless use local web search and page-reading tools when needed. Turn off for strict offline mode. */
  webAccessEnabled?: boolean;
  /** Lets Cloudless remember concise user preferences and project notes across chats (frozen per chat for KV cache). */
  memoryEnabled?: boolean;
  temperature: number;
  storageBudgetGB?: number;
  autoCleanupEnabled?: boolean;
  /** Preferred local inference engine on Apple Silicon ("auto" uses Apple MLX when ready, falling back to llama.cpp). */
  inferenceEngine?: EnginePreference;
}

export type ServerEvent =
  | { type: "setup_update"; status: SetupStatus }
  | { type: "models_update"; models: ModelState[] }
  | { type: "model_update"; model: ModelState }
  | { type: "image_models_update"; models: ImageModelState[] }
  | { type: "storage_update"; summary: StorageSummary }
  | { type: "acceleration_update"; acceleration: AccelerationInfo }
  | { type: "heartbeat"; timestamp: number };

export type ChatStreamEvent =
  | { type: "user_message"; message: ChatMessage }
  | { type: "model_loading"; modelId: string; modelName: string }
  | { type: "model_ready"; modelId: string }
  | { type: "tool_call"; id: string; name: string; label: string; detail?: string }
  | { type: "tool_result"; id: string; name: string; label: string; ok: boolean; summary?: string }
  | { type: "approval_required"; approval: ToolApprovalRequest }
  | { type: "approval_resolved"; approvalId: string; decision: ToolApprovalDecision }
  | { type: "run_started"; runId: string; surface: AgentSurface }
  /** Sent right before `done` (or `error`) with the turn's final record. `run.messageId` matches `done.message.id`. */
  | { type: "run_finished"; run: RunRecord }
  /** A long command is still running. Sent about every 15 seconds so the reply never looks frozen. */
  | { type: "tool_progress"; id: string; elapsedMs: number; tail?: string }
  | { type: "subagent_update"; subagent: SubagentUpdate }
  | { type: "preview_updated"; snapshot: BrowserPreviewSnapshot }
  | { type: "context_compacted"; summarizedMessages: number; summaryPreview: string }
  | {
      type: "memory_updated";
      action: "add" | "patch" | "remove";
      entry: MemoryEntry;
      previousContent?: string;
    }
  | { type: "plan_updated"; steps: PlanStep[] }
  | { type: "clarify_required"; request: ClarifyQuestionRequest }
  | { type: "clarify_resolved"; requestId: string; answer: string }
  | {
      type: "image_status";
      stage: "preparing_engine" | "downloading_model" | "generating";
      modelName: string;
      progress?: number;
      detail: string;
    }
  | { type: "image_generated"; image: GeneratedImage }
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
  pickFolder?: () => Promise<string | null>;
  checkForUpdates?: () => Promise<UpdateState>;
  installUpdate?: () => Promise<void>;
  onUpdateState?: (listener: (state: UpdateState) => void) => () => void;
  onMenuAction?: (listener: (action: DesktopMenuAction) => void) => () => void;
  /** Keeps the computer from sleeping while a reply is working. Pass false when it finishes. */
  setKeepAwake?: (active: boolean) => Promise<void>;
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
