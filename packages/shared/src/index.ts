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
  /** Detected dedicated GPU memory (or usable Apple Silicon unified GPU budget) in GB, when known. */
  gpuMemoryGB?: number;
  isAppleSilicon: boolean;
  /** The macOS product version, for example "26.2", when this is a Mac and it could be read. */
  macOSVersion?: string;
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

/** The licence a model's publisher gives it under. Shown wherever the model is listed. */
export interface ModelLicense {
  /** Short name, for example "Apache 2.0". */
  name: string;
  /** Where the publisher states the licence. */
  url: string;
  /** A line the licence asks to be shown with the model. */
  notice?: string;
}

/** Curated capability and compatibility metadata used to rank a model for each computer. */
export interface ModelRankingProfile {
  /** Overall general capability score (1–100). */
  quality: number;
  /** Coding and tool-use capability score (1–100). */
  coding?: number;
  /** Multi-step reasoning and math capability score (1–100). */
  reasoning?: number;
  /** Active parameters per token in billions (e.g. 3 for a 35B-A3B sparse model). */
  activeParamsB: number;
  /** Publisher release date (YYYY-MM-DD). */
  releasedAt?: string;
  /** Minimum llama.cpp build number required to load this model (e.g. 12969 for Qwen 4). */
  minLlamaBuild?: number;
  /** Whether this model is eligible for the automatic Fast/Balanced/Smart trio. Defaults to true for general models. */
  defaultEligible?: boolean;
}

/** Plain-language hardware fit tier computed for this specific computer. */
export type ModelFit = "best" | "great" | "good" | "tight" | "too_large";

/** Machine-specific ranking computed by the server for a model on this computer. */
export interface ModelMachineRank {
  /** Overall suitability score (0–100) for this computer. */
  score: number;
  /** Fit classification for this computer's memory and processor. */
  fit: ModelFit;
  /** Short plain-language summary of how it fits here, e.g. "Great fit" or "May run slowly here". */
  fitLabel: string;
  /** Estimated runtime memory footprint in GB (weights plus working headroom). */
  estimatedMemoryGB: number;
  /** Estimated reply pace on this computer. */
  speedEstimate: "fast" | "steady" | "slow";
  /** Role-specific suitability scores (0–100) used when picking Fast, Balanced and Smart. */
  roleScores: Record<ModelRole, number>;
  /** For a long-context model: the windows this computer gets, their memory and speed, in plain words. */
  contextNote?: string;
}

/** Status of the local model catalog and its optional background updates. */
export interface CatalogStatus {
  source: "bundled" | "cached" | "remote";
  /** ISO date or timestamp of the active catalog snapshot. */
  updatedAt: string | null;
  /** Epoch milliseconds of the last completed refresh check, or null if never checked. */
  lastCheckedAt: number | null;
  /** Total verified models available to this computer's engine. */
  modelCount: number;
  /** Models added or refreshed beyond the built-in catalog. */
  addedCount: number;
  checking?: boolean;
  error?: string | null;
}

export interface CatalogRefreshResult {
  status: CatalogStatus;
  changed: boolean;
  addedIds: string[];
  updatedIds: string[];
  models: ModelState[];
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
    | "Hermes"
    | "Poolside"
    | "MiniCPM"
    | "Bonsai"
    | "Mellum"
    | "MiMo"
    | "Ornith"
    | "Flint"
    | "Spark"
    | "Muse"
    | "Custom";
  /** Set on a model the person added themselves: a file from their computer, or a Hugging Face link. */
  source?: CustomModelSource;
  /** An installed chat file that also belongs to a supported picture pipeline. */
  pictureImportName?: string;
  role: ModelRole;
  roleLabel: string;
  /** Optional intent specialty: when manually installed, Auto prefers this model for matching turns. */
  specialty?: "coding" | "reasoning";
  tagline: string;
  description: string;
  supportsReasoning: boolean;
  contextLength: number;
  /**
   * Set on a model the person added: the longest context the file supports. `contextLength` is the
   * window Cloudless sized to this computer; a window chosen in the advanced controls can go up to this.
   */
  nativeContextLength?: number;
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
  /** The publisher's licence for the model. Every catalog model has one; a test checks it. */
  license?: ModelLicense;
  /** Curated ranking metadata for machine-aware recommendations and Auto routing. */
  ranking?: ModelRankingProfile;
}

export type CustomModelSource = "user-file" | "user-link";

/** What Cloudless found when it looked at a model the person wants to add, before anything is copied or downloaded. */
export interface CustomPictureInspection {
  modelId: string;
  missingBytes: number;
  files: { role: ImageModelFileRole; name: string; sizeBytes: number; sha256: string; available: boolean; remainingBytes?: number }[];
}

export interface CustomModelInspection {
  picture?: CustomPictureInspection;
  source: CustomModelSource;
  /** True when the model can be added on this computer. When false, `reasons` says why. */
  ok: boolean;
  reasons: string[];
  /** Things worth knowing that don't stop it, such as "no chat template". */
  notes: string[];
  name: string;
  /** The file this will use: the picked file's name, or the file chosen from the repo. */
  fileName: string;
  /** For a link: the Hugging Face repo and pinned commit. */
  repo?: string;
  revision?: string;
  sizeBytes: number;
  quantization: string;
  parameterLabel: string;
  architecture: string | null;
  /** The context window Cloudless will use, chosen to fit this computer's memory. */
  contextLength: number;
  /** The longest context the model supports. */
  nativeContextLength: number | null;
  estimatedMemoryGB: number;
  fit: ModelFit | null;
  fitLabel: string | null;
  speedEstimate: "fast" | "steady" | "slow" | null;
  supportsReasoning: boolean;
  /** True when the repo also has a vision add-on, so the model can read pictures. */
  vision: boolean;
  /** Other single-file versions in the repo, smallest first, for when the person wants a different one. */
  alternatives?: { fileName: string; sizeBytes: number; quantization: string; fits: boolean }[];
  /** Set when this exact model is already added. */
  existingModelId: string | null;
}

export interface CustomModelRequest {
  installedModelId?: string;
  /** Only these missing picture components were approved at inspection. */
  pictureDownload?: { modelId: string; hashes: string[] };
  /** A .gguf file on this computer (absolute path). */
  path?: string;
  /** A Hugging Face link or `owner/repo`. */
  url?: string;
}

export interface ModelState {
  definition: ModelDefinition;
  recommended: boolean;
  recommendedRole: ModelRole | null;
  /** Machine-aware fit and ranking computed for this computer. */
  rank?: ModelMachineRank;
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
  /** The Whisper model that answers dictation now, with its licence. Left out on the Faster-Whisper path. */
  model?: SpeechModelInfo;
  /** True while a more accurate Whisper model downloads in the background. Dictation keeps working. */
  upgrading?: boolean;
}

/** A Whisper model voice dictation can use. */
export interface SpeechModelInfo {
  id: string;
  displayName: string;
  license: ModelLicense;
}

/**
 * What a picture model file is to the image engine. `checkpoint` holds everything in one file;
 * the others are the three parts of a newer model.
 */
export type ImageModelFileRole = "checkpoint" | "diffusion" | "text_encoder" | "vae";

/** One pinned file of a picture model. */
export interface ImageModelFile {
  role: ImageModelFileRole;
  hfRepo: string;
  hfRevision: string;
  /** Path of the file inside the repository. */
  hfFile: string;
  /** Name in the picture models folder. Unique across the catalog, so no two models share a file. */
  localName: string;
  sizeBytes: number;
  sha256: string;
  downloadUrl: string;
  /** The licence of the work this file holds, when it is not the model's own. */
  license?: ModelLicense;
}

export interface ImageModelDefinition {
  id: string;
  displayName: string;
  shortName: string;
  tagline: string;
  /** Smallest computer memory this model runs well on, with the chat model put away. */
  minRamGB: number;
  /** All files together. */
  sizeBytes: number;
  files: ImageModelFile[];
  steps: number;
  cfgScale: number;
  /** sd-cli sampling method. Absent means the engine's own choice for older models (`euler_a`). */
  sampler?: "euler" | "euler_a";
  /** Explicit noise schedule required by distilled models such as Qwen Image 2.1 Turbo. */
  sigmas?: number[];
  custom?: boolean;
  /** Flow shift for models that need one set by hand. */
  flowShift?: number;
  defaultWidth: number;
  defaultHeight: number;
  /** The publisher's licence for the model. Every catalog model has one; a test checks it. */
  license?: ModelLicense;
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
  /** This computer has the memory the model needs, so Settings can offer it. */
  fitsThisComputer?: boolean;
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
  additionalModelsRequested?: boolean;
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
  /**
   * What a model that can see wrote down about this turn's pictures, kept on the first image
   * attachment. Server-only: it is never read from a request and never sent in a response.
   */
  seenText?: string;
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
  /**
   * `FOUND_WORKFLOW_IN_USE_NOTE` while a found workflow is in use in this chat, and
   * `FOUND_WORKFLOW_USED_EARLIER_NOTE` once one has been. The card shows it as one line.
   */
  foundWorkflowNote?: string;
  /**
   * Set when `risk` is "connection": what the card says about the connection. It never holds the
   * program's arguments, its settings or a full path.
   */
  connection?: ConnectionCardInfo;
  risk: "write" | "command" | "connection";
}

/** What an approval card may show about a connection. */
export interface ConnectionCardInfo {
  /** The connection's name, e.g. "notes". */
  name: string;
  /** The apps that set it up, e.g. ["Cursor"]. */
  sources: string[];
  /** The program it runs, e.g. "npx" or "npx (some-package)". */
  program: string;
  /** The connection's own name for the tool this card is about. Absent when the card is about starting it. */
  tool?: string;
  /** True when "Allow" is kept for later chats. False when it covers this one step only. */
  remembered: boolean;
}

/** How the user answered an approval. "allow_always" stores a grant for that exact command in that folder. */
export type ToolApprovalDecision = "allow" | "allow_session" | "allow_always" | "deny";

/**
 * Which set of tools, guidance and chrome a conversation has. Decided from thread state, not per
 * message, and it only moves "up" (chat -> make, anything -> project) so the tool prefix stays stable.
 */
export type AgentSurface = "chat" | "make" | "project";

/** Optional tool groups added to a surface by a clear trigger. Once added they stay for the thread. */
export type ToolGroup = "browser" | "device" | "research" | "computer";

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

export interface WebSource {
  title: string;
  url: string;
  domain: string;
  publishedAt?: string;
  /** True when Cloudless read the page body (via web_fetch or search enrichment). */
  read?: boolean;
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
  /** Set only on a `use_workflow` step: which workflow, and where it came from. Never the workflow's text. */
  workflow?: UseWorkflowStep;
  /** Web sources returned or read by this step (`web_search` / `web_fetch`), used for the Sources row. */
  sources?: WebSource[];
  /** Count of web pages whose content was read during a `web_search` enrichment pass. */
  pagesRead?: number;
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

/**
 * One job a model did for the model that answers, written by the server. It holds who did it, how
 * it ended and how long each part took. It never holds the prompt or the result text.
 */
export interface ModelUse {
  id: string;
  /** What was needed. "see": read this turn's pictures for a model that cannot. */
  need: "see";
  /** What started it. "recipe": a fixed step the server runs, not a model's own ask. */
  origin: "recipe";
  modelId: string;
  modelName: string;
  outcome: "ok" | "failed" | "timed_out" | "cancelled" | "not_available";
  /** The result looked like an attempt to give instructions. It was still passed on, fenced. */
  flagged?: true;
  /** The call had to download the model's picture reader first. */
  fetchedProjector?: true;
  loadMs: number | null;
  promptTokensPerSecond: number | null;
  tokensPerSecond: number | null;
  /** The whole call, load included. */
  durationMs: number;
  /** The engine of the answering model, loaded right after, and how long that load took. */
  authorEngine: "llama" | "mlx" | null;
  authorLoadMs: number | null;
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
  /** Jobs other models did for this turn, oldest first, at most 20. Absent when there were none, and on older records. */
  modelUses?: ModelUse[];
  /** Mid-turn guidance messages applied during this run. Absent when zero and on older records. */
  steers?: number;
  /** The linked folder the run worked in. Absent for runs without one, and on older records. */
  workspacePath?: string;
}

/** A mid-turn steering note waiting to be picked up at the next step of an active reply. */
export interface PendingSteer {
  id: string;
  content: string;
  attachments?: ChatAttachment[];
  createdAt: number;
  status: "pending" | "applied";
}

/** How a mid-turn steering message was handled by the server. */
export type SteerDelivery = "redirected" | "next_step" | "started" | "idle";

export interface SteerResponse {
  ok: true;
  delivery: SteerDelivery;
  steerId?: string;
  message?: ChatMessage;
}

/** A follow-up message stored on the server to run after the active reply finishes. */
export interface QueuedFollowUp {
  id: string;
  conversationId: string;
  content: string;
  attachments?: ChatAttachment[] | null;
  modelId?: string | null;
  mode?: "image" | null;
  clientMessageId: string;
  position: number;
  status: "queued" | "held";
  error?: string | null;
  createdAt: number;
  updatedAt: number;
}

/** Live execution state for a conversation, used to reattach after reload or across windows. */
export interface LiveRunSnapshot {
  active: boolean;
  runId: string | null;
  surface: AgentSurface | null;
  startedAt: number | null;
  /** Highest event sequence number emitted by the active run so far. */
  seq: number;
  /** The run was stopped and is still finishing. Older servers leave this out. */
  stopping?: boolean;
  pendingApprovals: ToolApprovalRequest[];
  pendingClarify: ClarifyQuestionRequest | null;
  pendingSteers: PendingSteer[];
  queued: QueuedFollowUp[];
}

export interface ConversationActivity {
  /** Runs for messages still in the conversation, oldest first, at most 50. */
  runs: RunRecord[];
}

export type MemoryCategory = "preferences" | "notes";
export type MemorySource = "user" | "assistant" | "learned";

export interface MemoryEntry {
  id: string;
  category: MemoryCategory;
  content: string;
  createdAt: number;
  updatedAt: number;
  /** Where this memory came from. Absent on older records (treated as user/assistant). */
  source?: MemorySource;
  /** The conversation that produced a learned memory, if any. */
  sourceConversationId?: string | null;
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
  /** Last time this workflow was used in a chat, in epoch ms. Absent or null when never used. */
  lastUsedAt?: number | null;
  /** Number of times this workflow has been used. Absent on older records. */
  useCount?: number;
}

/* Found workflows: files other AI apps keep on this computer. A person only ever reads the word "workflow". */

/** "saved": the person wrote it in Cloudless. "found": Cloudless read it from a folder on this computer. */
export type WorkflowKind = "saved" | "found";

/**
 * Where a found workflow came from. "shared": the folder AI apps share. "app": one app's own folder.
 * "chosen": a folder the person added in Settings. A code, never a path.
 */
export const FOUND_WORKFLOW_SOURCES = ["shared", "app", "chosen"] as const;
export type FoundWorkflowSource = (typeof FOUND_WORKFLOW_SOURCES)[number];

/** The line a person reads for each source, in Settings and in the note under a workflow step. */
export const FOUND_WORKFLOW_SOURCE_LABELS: Record<FoundWorkflowSource, string> = {
  shared: "From a folder your AI apps share",
  app: "From another AI app's folder",
  chosen: "From a folder you chose",
};

/**
 * Why a found workflow is held back, one code per gate. Logs and responses carry the code, never file text.
 *
 * Set aside, never used while the reason holds:
 * - "unreadable": could not be read (not a plain text file, too large, no name or description).
 * - "not_allowed": asks for things Cloudless does not allow.
 * - "other_app": written for another app. It names that app's own tools, or says to start a background agent.
 * - "needs_helpers": needs its own helper files (scripts, linked sibling files, a references folder).
 * - "needs_workflow": tells the reader to use another found workflow.
 * - "too_long": too long for this computer.
 * - "turned_off": the person switched it off (its id is in `hiddenWorkflowIds`).
 *
 * Ready with a limit, used only where the reason says:
 * - "project_only": only in a chat with a linked folder (it has shell steps or names command-line programs).
 * - "unity_only": only when the linked folder is a Unity project.
 * - "name_only": only when the message asks for it by name.
 */
export const FOUND_WORKFLOW_REASONS = [
  "unreadable",
  "not_allowed",
  "other_app",
  "needs_helpers",
  "needs_workflow",
  "project_only",
  "unity_only",
  "too_long",
  "name_only",
  "turned_off",
] as const;
export type FoundWorkflowReason = (typeof FOUND_WORKFLOW_REASONS)[number];

/**
 * Why a workflow the message named was not used, as the end of the line "Panel review was not
 * used: ...". The server writes that line into the step and the app writes it again from the reason
 * code, so both read the words here.
 */
export const FOUND_WORKFLOW_NOT_USED_BECAUSE: Readonly<Record<FoundWorkflowReason, string>> = Object.freeze({
  unreadable: "it could not be read",
  not_allowed: "it asks for things Cloudless does not allow",
  other_app: "it asks for tools this app does not have",
  needs_helpers: "it needs its own helper files",
  needs_workflow: "it relies on another workflow",
  project_only: "it works only in a chat with a connected folder",
  unity_only: "it works only in a Unity project",
  too_long: "it is too long for this computer",
  name_only: "it is used only when you ask for it by name",
  turned_off: "you turned it off",
});

/**
 * "ready": Cloudless may use it, everywhere or where `reason` says. "set_aside": Cloudless does not use it.
 * A workflow the person switched off is set aside with the reason "turned_off", unless another gate already set it aside.
 */
export type FoundWorkflowStatus = "ready" | "set_aside";

/**
 * What an id of a found workflow looks like. It is a hash of the file's real path, so it never holds the path.
 * The id of a saved workflow fits the same pattern.
 */
export const FOUND_WORKFLOW_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

/** One row of the "Found on this computer" list. Never holds the file's text or its path. */
export interface FoundWorkflowSummary {
  /** Matches `FOUND_WORKFLOW_ID_PATTERN`. The same file keeps its id across scans and restarts. */
  id: string;
  /** The name in plain words, e.g. "Roasting". Built only from the checked name. */
  title: string;
  /** One line, at most 200 characters, secrets removed. */
  description: string;
  source: FoundWorkflowSource;
  status: FoundWorkflowStatus;
  /** Always set on a set-aside row. On a ready row it is the one limit on where the workflow is used, if any. */
  reason?: FoundWorkflowReason;
  /** The row's switch. False exactly when this id is in `hiddenWorkflowIds`. */
  enabled: boolean;
}

/** The one tool a chat uses to switch a connection on for the rest of the message. */
export const USE_CONNECTION_TOOL = "use_connection";

/** Every tool that comes from a connection starts with this. No built-in tool does. */
export const CONNECTION_TOOL_PREFIX = "mcp_";

/** True for the name of a tool that comes from a connection. */
export function isConnectionToolName(name: string): boolean {
  return name.startsWith(CONNECTION_TOOL_PREFIX);
}

/** What an id of a connection looks like. It is a hash, so it never holds a name, a path or a setting. */
export const CONNECTION_ID_PATTERN = /^c[a-f0-9]{23}$/;

/** At most this many connections can be switched off one by one. */
export const MAX_HIDDEN_CONNECTION_IDS = 200;

/**
 * - `allowed`: the person said yes once, so it runs without asking.
 * - `ask`: Cloudless asks the first time a chat needs it.
 * - `off`: its switch is off.
 * - `unsupported`: it lives on the internet, not on this computer. Cloudless cannot use those yet.
 */
export type ConnectionState = "allowed" | "ask" | "off" | "unsupported";

/** One row of the "Connections" list. Never holds the program's arguments, its settings or a full path. */
export interface ConnectionSummary {
  /** Matches `CONNECTION_ID_PATTERN`. The same entry keeps its id while the app that set it up still lists it. */
  id: string;
  name: string;
  /** The apps that set it up, e.g. ["Claude", "Cursor"]. */
  sources: string[];
  /** The program it runs, e.g. "npx (some-package)". Empty for `unsupported`. */
  program: string;
  state: ConnectionState;
  /** The row's switch. False exactly when this id is in `hiddenConnectionIds`. */
  enabled: boolean;
}

/** The answer of GET /api/connections. Refused with 403 when the session is not privileged. */
export interface ConnectionsResponse {
  /** The `connectionsEnabled` switch. When false the list is empty and nothing was read. */
  enabled: boolean;
  /** The `webAccessEnabled` switch. When false no connection is used, whatever its row says. */
  webAccess: boolean;
  /** By name. Empty when nothing was found. */
  connections: ConnectionSummary[];
}

/** Effective local access for the open chat, as reported by the authenticated desktop server. */
export interface ChatPermissions {
  web: boolean;
  folder: string | null;
  folderUnconfirmed: boolean;
  savedCommands: number;
  sessionApprovals: number;
  connections: { enabled: boolean; allowed: number; ask: number };
}

/** A folder the person added, as its row in Settings shows it. */
export interface FoundWorkflowFolder {
  /** The path the person chose, as stored in `workflowFolders`. The only path this feature ever returns. */
  path: string;
  /** How many workflows in the list came from this folder. */
  count: number;
}

/** The two things Cloudless says when a folder the person picked adds no row. */
export const FOUND_WORKFLOW_MESSAGES = {
  alreadyLooksThere: "Cloudless already looks there",
  noneFound: "No workflows found in that folder",
} as const;

/** The answer of GET /api/found-workflows. Refused with 403 when the session is not privileged. */
export interface FoundWorkflowsResponse {
  /** The `foundWorkflowsEnabled` switch. When false the list is empty and nothing was scanned. */
  enabled: boolean;
  /** `ready` and `setAside` add up to the length of `workflows`. `folders` is how many folders held at least one. */
  counts: { ready: number; setAside: number; folders: number };
  /** The added folders, in the order of `workflowFolders`. */
  folders: FoundWorkflowFolder[];
  /** Ready rows first, then set aside, each by title. Empty when nothing was found. */
  workflows: FoundWorkflowSummary[];
  /**
   * One of `FOUND_WORKFLOW_MESSAGES`, set when the last PATCH /api/settings that sent `workflowFolders` asked for a
   * folder that added no row. It stays until the next such PATCH, so a second read does not lose it. Show it only
   * on the read that follows the person's own pick.
   */
  message?: string;
}

/** The workflow whose card is in a chat's prompt right now. Server-only: no route returns it. */
export interface AttachedWorkflow {
  /** A saved workflow's id, or a found workflow's id. Matches `FOUND_WORKFLOW_ID_PATTERN` either way. */
  workflowId: string;
  kind: WorkflowKind;
  /** The checked name the picker matches on, e.g. "roasting". For a saved workflow, its name. */
  name: string;
  /** The name as the step line shows it, e.g. "Roasting". */
  title: string;
  /** Set for a found workflow, never for a saved one. */
  source?: FoundWorkflowSource;
  /** The exact text placed in the prompt. Stored with secrets removed, so later turns reuse it unchanged. */
  card: string;
  /** Hash of the workflow text the card was built from. A later turn can tell that the file has changed. */
  contentHash: string;
  /** True when the card was cut to fit this computer. */
  shortened: boolean;
  /**
   * Set for a found workflow that works only with a connected folder ("project") or only in a Unity
   * project ("unity"). Kept with the card, so the limit still holds on a later turn when the file is gone.
   */
  needs?: "project" | "unity";
  /** The user message it attached on. An edit or a new answer at or before this message drops the card. */
  messageId: string;
  /**
   * The run that turn started. The card stays while that run is paused or unfinished. null until the run
   * exists: store the workflow again with the id once it does.
   */
  runId: string | null;
  /** When it attached, in milliseconds since 1970. */
  attachedAt: number;
  /**
   * How many turns in a row kept the card only because the message was a short follow-up. Left out
   * at zero. Asking for the workflow again starts the count over.
   */
  followUps?: number;
}

/** What Cloudless stores per chat about workflows. Server-only, and deleted with the chat. */
export interface AttachedWorkflowState {
  /** null when no card is in the prompt. */
  attached: AttachedWorkflow | null;
  /** Workflows the person stopped in this chat, oldest first, at most 20. They are not attached here again. */
  removedIds: string[];
}

/** The name of the step that says a workflow is in use. It is not a tool call and is never counted as one. */
export const USE_WORKFLOW_STEP = "use_workflow";

/**
 * The name of the step that says a model that can see is reading this turn's pictures for one that
 * cannot. Like `USE_WORKFLOW_STEP` it is sent by the server, is not a tool call and is never counted as one.
 */
export const LOOK_AT_PICTURE_STEP = "look_at_picture";

/** Details of a `use_workflow` step. Sent on its `tool_call` event and kept on the step in the run record. */
export interface UseWorkflowStep {
  /** The name in plain words, e.g. "Weekly update". The closed activity line names it. */
  title: string;
  kind: WorkflowKind;
  /** Set for a found workflow, never for a saved one. */
  source?: FoundWorkflowSource;
  /** The card was cut to fit this computer. */
  shortened?: boolean;
  /** Set when the message named a workflow that was not used. Nothing was attached on this turn. */
  notUsed?: FoundWorkflowReason;
}

/** The line an approval card shows in a chat where a found workflow is in use. */
export const FOUND_WORKFLOW_IN_USE_NOTE = "A workflow found on this computer is in use in this chat.";
/** The line it shows once the workflow's steps have left the prompt: what the model wrote while following them is still in the chat. */
export const FOUND_WORKFLOW_USED_EARLIER_NOTE = "A workflow found on this computer was used earlier in this chat.";

/** How many folders a person can add for Cloudless to look in. */
export const MAX_WORKFLOW_FOLDERS = 5;
/** How many found workflows a person can switch off. */
export const MAX_HIDDEN_WORKFLOW_IDS = 500;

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
  /** The seat the helper runs in on this computer. */
  tier: ModelRole;
  /** The size the caller asked for. Absent when it asked for none and the helper ran on the caller's model. */
  asked?: ModelRole;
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
  /**
   * True once a found workflow has been attached in this chat, and it stays true. Absent means no.
   * Links and approval cards in such a chat ask first. The web also sets it when a `use_workflow`
   * step with kind "found" and no `notUsed` arrives, because the chat is not read again mid-reply.
   */
  foundWorkflowUsed?: boolean;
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
  /** Live state when a detached turn is running right now. Absent when idle. */
  live?: LiveRunSnapshot | null;
  /** Server-stored follow-ups waiting for this conversation. Absent when empty. */
  queued?: QueuedFollowUp[];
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

export interface FolderTask {
  id: string;
  workflowId: string;
  time: string | null;
  nextRun: number | null;
  lastRun: number | null;
  report: string | null;
  error: string | null;
}

export interface FolderTaskState {
  task: FolderTask | null;
  revision: string;
  running: boolean;
}

export interface FolderContext {
  instructions: string;
  memory: string;
  revision: string;
  chats: { conversationId: string; title: string; updatedAt: number; preview: string }[];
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

/**
 * A linked folder's changes. With Git they are the folder's own, since its last commit. Without Git
 * they are what Cloudless changed in this chat, from the copies it keeps for Undo.
 */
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
  /** Opted in to downloading more recommendations during the current setup. */
  additionalModelsRequested?: boolean;
  dismissedModelIds?: string[];
  systemPrompt: string;
  localApiEnabled: boolean;
  /** Lets Cloudless use local web search and page-reading tools when needed. Turn off for strict offline mode. */
  webAccessEnabled?: boolean;
  /** Lets Cloudless remember concise user preferences and project notes across chats (frozen per chat for KV cache). */
  memoryEnabled?: boolean;
  /** Lets Cloudless quietly review finished tasks when idle to pick up useful notes. On unless set to false. */
  autoLearnEnabled?: boolean;
  temperature: number;
  storageBudgetGB?: number;
  autoCleanupEnabled?: boolean;
  /** Preferred local inference engine on Apple Silicon ("auto" uses Apple MLX when ready, falling back to llama.cpp). */
  inferenceEngine?: EnginePreference;
  /** Lets Cloudless use workflows that other AI apps keep on this computer. On unless set to false. */
  foundWorkflowsEnabled?: boolean;
  /**
   * Extra folders to look in, at most `MAX_WORKFLOW_FOLDERS`, each the real path of an existing folder.
   * Absent when there are none. Only a privileged session can read or change it: other sessions never
   * receive the key, and a PATCH that sends it is refused with 403.
   */
  workflowFolders?: string[];
  /** Ids of found workflows the person switched off, at most `MAX_HIDDEN_WORKFLOW_IDS`. */
  hiddenWorkflowIds?: string[];
  /**
   * Lets Cloudless use the connections other AI apps set up on this computer. On unless set to false.
   * Only a privileged session can change it.
   */
  connectionsEnabled?: boolean;
  /**
   * Ids of connections the person switched off, at most `MAX_HIDDEN_CONNECTION_IDS`.
   * Only a privileged session can change it.
   */
  hiddenConnectionIds?: string[];
  /** The picture model the person chose in Settings. Absent or null: Cloudless picks one for this computer. */
  imageModelId?: string | null;
  /**
   * Choices the person made for single models, by model id. A model with no entry, or a field left
   * out, uses Cloudless's own choice.
   */
  modelControls?: Record<string, ModelControls>;
}

/** What the person chose for one model. Each field left out means Cloudless picks. */
export interface ModelControls {
  /** The context window in tokens. Never past the model's own limit. */
  contextWindowTokens?: number;
  /**
   * "off", "on", or one of the model's own reasoning efforts (such as "low" or "high"), taken from
   * `ModelControlOptions.thinking`. Only values that model's chat template accepts are saved.
   */
  thinking?: string;
  temperature?: number;
}

/** Context windows offered in the model controls, in tokens, up to each model's own limit. */
export const CONTEXT_WINDOW_CHOICES: readonly number[] = [2_048, 4_096, 8_192, 16_384, 32_768, 65_536, 131_072, 262_144, 524_288, 1_048_576];

/** What one installed model lets the person choose, from `GET /api/models/:id/controls`. */
export interface ModelControlOptions {
  modelId: string;
  /** The window Cloudless picks by itself on this computer. */
  automaticContextTokens: number;
  /** The longest window the model supports. */
  maxContextTokens: number;
  /** Context windows in tokens, including a model limit between presets. */
  contextChoices: number[];
  defaultTemperature: number;
  /** Thinking choices this model's chat template accepts, besides Automatic. Empty when it has none. */
  thinking: { value: string; label: string }[];
  /** What is saved for this model now. */
  chosen: ModelControls;
}

export type ServerEvent =
  | { type: "setup_update"; status: SetupStatus }
  | { type: "models_update"; models: ModelState[] }
  | { type: "model_update"; model: ModelState }
  | { type: "catalog_update"; catalog: CatalogStatus }
  | { type: "image_models_update"; models: ImageModelState[] }
  | { type: "storage_update"; summary: StorageSummary }
  | { type: "acceleration_update"; acceleration: AccelerationInfo }
  | { type: "conversation_run_state"; conversationId: string; active: boolean; runId: string | null; queuedCount: number }
  | { type: "title_updated"; conversationId: string; title: string }
  | { type: "active_runs_snapshot"; activeConversationIds: string[] }
  | { type: "memory_learned"; conversationId: string; entry: MemoryEntry }
  | { type: "heartbeat"; timestamp: number };

export type ChatStreamEvent =
  | { type: "user_message"; message: ChatMessage; seq?: number }
  /**
   * `download` is set while the wait is a one-time download for the model, not the model starting:
   * the file that lets it see pictures. Sent again as the download moves on.
   */
  | { type: "model_loading"; modelId: string; modelName: string; download?: { receivedBytes: number; totalBytes: number }; seq?: number }
  | { type: "model_ready"; modelId: string; seq?: number }
  /** `workflow` is set only when `name` is `USE_WORKFLOW_STEP`. That step is sent by the server, not asked for by the model. */
  | { type: "tool_call"; id: string; name: string; label: string; detail?: string; workflow?: UseWorkflowStep; seq?: number }
  | {
      type: "tool_result";
      id: string;
      name: string;
      label: string;
      ok: boolean;
      summary?: string;
      sources?: WebSource[];
      pagesRead?: number;
      seq?: number;
    }
  | { type: "approval_required"; approval: ToolApprovalRequest; seq?: number }
  | { type: "approval_resolved"; approvalId: string; decision: ToolApprovalDecision; seq?: number }
  | { type: "run_started"; runId: string; surface: AgentSurface; seq?: number }
  /** Sent right before `done` (or `error`) with the turn's final record. `run.messageId` matches `done.message.id`. */
  | { type: "run_finished"; run: RunRecord; seq?: number }
  /** A long command is still running. Sent about every 15 seconds so the reply never looks frozen. */
  | { type: "tool_progress"; id: string; elapsedMs: number; tail?: string; seq?: number }
  | { type: "subagent_update"; subagent: SubagentUpdate; seq?: number }
  | { type: "preview_updated"; snapshot: BrowserPreviewSnapshot; seq?: number }
  | { type: "context_compacted"; summarizedMessages: number; summaryPreview: string; seq?: number }
  | {
      type: "memory_updated";
      action: "add" | "patch" | "remove";
      entry: MemoryEntry;
      previousContent?: string;
      seq?: number;
    }
  | { type: "plan_updated"; steps: PlanStep[]; seq?: number }
  | { type: "clarify_required"; request: ClarifyQuestionRequest; seq?: number }
  | { type: "clarify_resolved"; requestId: string; answer: string; seq?: number }
  | { type: "steer_queued"; steer: PendingSteer; seq?: number }
  | { type: "steer_applied"; steerId: string; message: ChatMessage; mode: "redirect" | "next_step"; seq?: number }
  | { type: "steer_cancelled"; steerId: string; seq?: number }
  | { type: "queue_updated"; queued: QueuedFollowUp[]; seq?: number }
  | { type: "turn_reattached"; runId: string; surface: AgentSurface; seq?: number }
  | {
      type: "image_status";
      stage: "preparing_engine" | "downloading_model" | "generating";
      modelName: string;
      progress?: number;
      detail: string;
      seq?: number;
    }
  | { type: "image_generated"; image: GeneratedImage; seq?: number }
  | { type: "reasoning_delta"; delta: string; seq?: number }
  | { type: "content_delta"; delta: string; seq?: number }
  /** Drops streamed pre-tool prose from an intermediate round so only the real reply stays visible. */
  | { type: "content_reset"; content?: string; seq?: number }
  | { type: "title_updated"; conversationId: string; title: string; seq?: number }
  | { type: "done"; message: ChatMessage; seq?: number }
  | { type: "error"; error: string; seq?: number };

/** How the desktop folder dialog opens. Each field is optional, and leaving them all out gives the plain dialog. */
export interface FolderPickOptions {
  /** Open at the home folder instead of where the dialog was last. */
  startAtHome?: boolean;
  /** Show hidden folders, so a folder whose name starts with a dot can be picked. */
  showHidden?: boolean;
  /** A short plain title for the dialog. The desktop app ignores one that is too long. */
  title?: string;
}

/** How the desktop app opens a link. */
export interface OpenExternalOptions {
  /** Show the full address and ask before opening. Sent for a link in a chat that has used a found workflow. */
  confirmFirst?: boolean;
}

export interface DesktopBridge {
  platform: string;
  isDesktop: boolean;
  version: string;
  getServerUrl: () => Promise<string>;
  /** Opens a link in the browser. With `confirmFirst` the app asks first, and resolves without opening on "no". */
  openExternal: (url: string, options?: OpenExternalOptions) => Promise<void>;
  /**
   * Tells the app whether the chat on screen has used a found workflow. While true, links the window
   * opens by itself (a new window or a navigation away) ask first too. Send false when leaving such a chat.
   */
  setConfirmExternalLinks?: (active: boolean) => Promise<void>;
  setTheme: (theme: ThemePreference) => Promise<void>;
  showItemInFolder: (path: string) => Promise<void>;
  getModelsDir: () => Promise<string>;
  pickFolder?: (options?: FolderPickOptions) => Promise<string | null>;
  /** Opens a file dialog for a .gguf model. Resolves to the file's path, or null when cancelled. */
  pickModelFile?: () => Promise<string | null>;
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

/** Exact excerpts kept with the question, even after the library changes. */
export interface LibraryHit {
  name: string;
  page: number | null;
  passage: number;
  text: string;
}

export interface LibraryResult {
  files: { id: string; collection: string; name: string; passages: number; linked?: boolean }[];
  hits: LibraryHit[];
}

export const LIBRARY_MIME = "text/x-cloudless-passage";
