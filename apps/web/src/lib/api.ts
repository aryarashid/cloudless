import type {
  AccelerationInfo,
  AppSettings,
  BrowserPreviewSnapshot,
  CatalogRefreshResult,
  CustomModelInspection,
  CustomModelRequest,
  CatalogStatus,
  ChatAttachment,
  ChatStreamEvent,
  ConnectionsResponse,
  Conversation,
  ConversationActivity,
  ConversationWithMessages,
  EnginePreference,
  FolderContext,
  FolderTaskState,
  FoundWorkflowsResponse,
  HardwareProfile,
  ImageModelState,
  LiveRunSnapshot,
  MemoryCategory,
  MemoryEntry,
  MemorySnapshot,
  MemorySource,
  ModelControlOptions,
  ModelControls,
  ModelState,
  QueuedFollowUp,
  RunRecord,
  SavedWorkflow,
  ServerEvent,
  SetupStatus,
  SimulatorDevice,
  SpeechStatus,
  SteerResponse,
  StorageCleanupResult,
  StorageSummary,
  ToolApprovalDecision,
  ToolGroup,
  WebSource,
  WorkspaceApplyResult,
  WorkspaceEntry,
  WorkspaceGitStatus,
  WorkspaceInfo,
} from "@cloudless/shared";

import { readConnections } from "./connections";
import { readFoundWorkflows, readWorkflowStep } from "./foundWorkflows";
import { isWorkflowLine, stepTotal } from "./runActivity";
import { desktopBridge } from "./utils";

/** A failed request, carrying a message that is safe to show to the person. */
export class ApiError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

const UNREACHABLE_MESSAGE = "Cloudless isn't responding right now. Give it a moment and try again.";

// ─────────────────────────────── Server address ───────────────────────────────

let serverUrlPromise: Promise<string> | undefined;
/** The address once known. Empty in a browser, where the page and the server share an origin. */
let resolvedServerUrl = "";

/**
 * Where the Cloudless server lives. In the desktop app the bridge supplies it; in a browser the
 * page talks to its own origin, which Vite proxies to the server during development.
 */
export function getServerUrl(): Promise<string> {
  if (!serverUrlPromise) {
    const desktop = desktopBridge();
    const pending: Promise<string> = desktop
      ? desktop.getServerUrl().then((url) => {
          resolvedServerUrl = url.replace(/\/+$/, "");
          return resolvedServerUrl;
        })
      : Promise.resolve("");
    serverUrlPromise = pending;
    // A failed lookup is not cached, so the next call asks the desktop app again.
    pending.catch(() => {
      if (serverUrlPromise === pending) serverUrlPromise = undefined;
    });
  }
  return serverUrlPromise;
}

/**
 * Turns a path the server handed out, such as a generated image's `/api/images/…`, into an address
 * an `<img>` can load. Anything already absolute passes through untouched.
 */
export function resolveApiUrl(url: string): string {
  if (!url || /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(url)) return url;
  return `${resolvedServerUrl}${url.startsWith("/") ? "" : "/"}${url}`;
}

/** The OpenAI-compatible address other apps on this computer can use. */
export async function getLocalApiUrl(): Promise<string> {
  const base = await getServerUrl().catch(() => "");
  if (base) return `${base}/v1`;
  // In development the page is served by Vite, so point at the server itself.
  return import.meta.env.DEV ? "http://127.0.0.1:4317/v1" : `${window.location.origin}/v1`;
}

// ────────────────────────────────── Requests ──────────────────────────────────

interface RequestOptions {
  method?: "GET" | "POST" | "PATCH" | "DELETE";
  body?: unknown;
  signal?: AbortSignal;
}

function isAbort(error: unknown): boolean {
  return error instanceof DOMException && error.name === "AbortError";
}

async function readErrorMessage(response: Response): Promise<string> {
  try {
    const text = await response.text();
    if (text) {
      try {
        const parsed: unknown = JSON.parse(text);
        if (parsed && typeof parsed === "object") {
          const record = parsed as Record<string, unknown>;
          const message = record.error ?? record.message;
          if (typeof message === "string" && message.trim()) return message;
        }
      } catch {
        if (text.length < 200 && !text.trimStart().startsWith("<")) return text;
      }
    }
  } catch (error) {
    if (isAbort(error)) throw error;
    // Fall through to the generic message.
  }
  return response.status >= 500
    ? "Something went wrong inside Cloudless. Please try again."
    : "That didn't work. Please try again.";
}

async function open(path: string, init: RequestInit): Promise<Response> {
  let base: string;
  try {
    base = await getServerUrl();
  } catch {
    throw new ApiError(UNREACHABLE_MESSAGE, 0);
  }
  let response: Response;
  try {
    response = await fetch(`${base}${path}`, { cache: "no-store", ...init });
  } catch (error) {
    if (isAbort(error)) throw error;
    throw new ApiError(UNREACHABLE_MESSAGE, 0);
  }
  if (!response.ok) throw new ApiError(await readErrorMessage(response), response.status);
  return response;
}

async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const hasBody = options.body !== undefined;
  const response = await open(path, {
    method: options.method ?? "GET",
    headers: hasBody
      ? { Accept: "application/json", "Content-Type": "application/json" }
      : { Accept: "application/json" },
    body: hasBody ? JSON.stringify(options.body) : undefined,
    signal: options.signal,
  });
  if (response.status === 204) return undefined as T;
  let text: string;
  try {
    text = await response.text();
  } catch (error) {
    if (isAbort(error)) throw error;
    throw new ApiError(UNREACHABLE_MESSAGE, 0);
  }
  try {
    return (text ? JSON.parse(text) : undefined) as T;
  } catch {
    throw new ApiError("Cloudless sent an unreadable response. Please try again.", response.status);
  }
}

const id = (value: string) => encodeURIComponent(value);

// ───────────────────────────── Server-sent events ─────────────────────────────

export interface SseMessage {
  /** The `event:` field, or "message" when the server sent none. */
  event: string;
  data: string;
}

/**
 * Reads a `text/event-stream` body and reports each complete event. Works for POST responses,
 * which `EventSource` cannot do, and copes with events split across network chunks.
 */
export async function readSse(
  response: Response,
  onMessage: (message: SseMessage) => void,
): Promise<void> {
  if (!response.body) return;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let event = "message";
  let data: string[] = [];

  const dispatch = () => {
    if (data.length > 0) onMessage({ event, data: data.join("\n") });
    event = "message";
    data = [];
  };

  const handleLine = (line: string) => {
    if (line === "") return dispatch();
    if (line.startsWith(":")) return; // A comment, used by servers as a keep-alive.
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") event = value;
    else if (field === "data") data.push(value);
  };

  let splitCR = false;
  const drain = () => {
    if (!buffer) return;
    if (splitCR && buffer.startsWith("\n")) buffer = buffer.slice(1);
    splitCR = false;
    for (;;) {
      const end = buffer.search(/\r\n|\n|\r/);
      if (end === -1) return;
      splitCR = buffer[end] === "\r" && end === buffer.length - 1;
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + (buffer.startsWith("\r\n", end) ? 2 : 1));
      handleLine(line);
    }
  };

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      drain();
    }
    buffer += decoder.decode();
    drain();
    if (buffer) handleLine(buffer);
    dispatch();
  } finally {
    reader.releaseLock();
  }
}

/** Parses an event's JSON. The `type` may be inside the payload or carried by the SSE event name. */
function parseEvent<T extends { type: string }>(message: SseMessage, wrapKey?: (type: string) => string | null): T | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(message.data);
  } catch {
    return null;
  }
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const record = parsed as Record<string, unknown>;
    if (typeof record.type === "string") return record as T;
    if (message.event === "message") return null;
    const key = wrapKey?.(message.event);
    // A bare payload under a named event, for example `event: setup_update` with the status as data.
    if (key && !(key in record)) return { type: message.event, [key]: record } as unknown as T;
    return { ...record, type: message.event } as T;
  }
  if (message.event !== "message") {
    const key = wrapKey?.(message.event);
    if (key) return { type: message.event, [key]: parsed } as unknown as T;
  }
  return null;
}

const SERVER_EVENT_KEYS: Record<string, string> = {
  setup_update: "status",
  models_update: "models",
  model_update: "model",
  image_models_update: "models",
  storage_update: "summary",
  acceleration_update: "acceleration",
  catalog_update: "catalog",
};

const CHAT_EVENT_KEYS: Record<string, string> = {
  user_message: "message",
  done: "message",
  image_generated: "image",
  approval_required: "approval",
  subagent_update: "subagent",
  preview_updated: "snapshot",
  plan_updated: "steps",
  clarify_required: "request",
  run_finished: "run",
  reasoning_delta: "delta",
  content_delta: "delta",
  content_reset: "content",
  error: "error",
};

export interface EventSubscription {
  onEvent: (event: ServerEvent) => void;
  /** The stream connected, or reconnected. A good moment to refetch everything. */
  onOpen: () => void;
  onDisconnect: () => void;
}

/** Subscribes to `/api/events`, reconnecting with a short backoff until `stop` is called. */
export function subscribeToEvents(handlers: EventSubscription): () => void {
  let stopped = false;
  let attempt = 0;
  let retryTimer: number | undefined;
  let controller: AbortController | undefined;

  const connect = async () => {
    controller = new AbortController();
    try {
      const response = await open("/api/events", {
        headers: { Accept: "text/event-stream" },
        signal: controller.signal,
      });
      if (stopped) return;
      attempt = 0;
      handlers.onOpen();
      await readSse(response, (message) => {
        const event = parseEvent<ServerEvent>(message, (type) => SERVER_EVENT_KEYS[type] ?? null);
        if (event && !stopped) handlers.onEvent(event);
      });
    } catch {
      // Handled below: any ending is a reason to reconnect.
    }
    if (stopped) return;
    handlers.onDisconnect();
    const delay = Math.min(400 * 2 ** attempt, 4000);
    attempt += 1;
    retryTimer = window.setTimeout(() => void connect(), delay);
  };

  void connect();

  return () => {
    stopped = true;
    window.clearTimeout(retryTimer);
    controller?.abort();
  };
}

// ─────────────────────────────────── Client ───────────────────────────────────

export interface SendMessageBody {
  content: string;
  modelId?: string;
  regenerate?: boolean;
  /** With regenerate: the question being asked again. The server answers 409 if it is no longer the last. */
  expectedUserMessageId?: string;
  /** With regenerate: the cut-off run being retried. The server answers 409 if a newer run exists. */
  expectedRunId?: string;
  /** Whether the model thinks before answering. Left out, the server decides from the model. */
  enableThinking?: boolean;
  attachments?: ChatAttachment[];
  /** Rewrites this earlier question and drops everything that came after it. */
  editMessageId?: string;
  /** "image" always paints a picture. Left out, the server decides from the wording. */
  mode?: "image";
  /**
   * Names this one message, the same on every try. The server keeps a message it has already taken
   * under this name, so sending it again after a dropped link cannot add it twice.
   */
  clientMessageId?: string;
  /** Workbench tabs the person opened in this chat, so the reply can use what they show. */
  surfaceHints?: ToolGroup[];
}

// ─────────────────────────────── Tolerant readers ───────────────────────────────

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** A list that may arrive bare or wrapped, for example `[…]` or `{ models: […] }`. */
function asList<T>(value: unknown, ...keys: string[]): T[] {
  if (Array.isArray(value)) return value as T[];
  const record = asRecord(value);
  for (const key of keys) {
    if (record && Array.isArray(record[key])) return record[key] as T[];
  }
  return [];
}

const RUN_STATUSES: ReadonlySet<string> = new Set(["running", "done", "paused", "stopped", "interrupted", "failed"]);
const objects = (value: unknown): Record<string, unknown>[] =>
  Array.isArray(value) ? value.flatMap((entry) => (asRecord(entry) ? [entry as Record<string, unknown>] : [])) : [];
const finite = (value: unknown, fallback = 0) => (typeof value === "number" && Number.isFinite(value) ? value : fallback);

const SAFE_SOURCE_URL = /^https?:\/\//i;

function readWebSources(value: unknown): WebSource[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: WebSource[] = [];
  for (const entry of value) {
    const rec = asRecord(entry);
    if (!rec) continue;
    const url = typeof rec.url === "string" ? rec.url.trim() : "";
    const title = typeof rec.title === "string" ? rec.title.trim() : "";
    const domain = typeof rec.domain === "string" ? rec.domain.trim() : "";
    if (!url || !SAFE_SOURCE_URL.test(url) || !title || !domain) continue;
    out.push({
      title,
      url,
      domain,
      ...(typeof rec.publishedAt === "string" && rec.publishedAt.trim() ? { publishedAt: rec.publishedAt.trim() } : {}),
      ...(rec.read === true ? { read: true } : {}),
    });
    if (out.length >= 10) break;
  }
  return out.length > 0 ? out : undefined;
}

/**
 * One saved turn, read with care: a record from an older or newer server keeps what can be shown
 * and drops the rest. Null when it is not a run at all.
 */
function readRun(value: unknown): RunRecord | null {
  const record = asRecord(value);
  if (!record || typeof record.id !== "string" || !record.id) return null;
  const status = typeof record.status === "string" && RUN_STATUSES.has(record.status) ? record.status : "done";
  const tools = objects(record.tools).filter((tool) => typeof tool.id === "string" && typeof tool.name === "string");
  const check = asRecord(record.lastCheck);
  const compaction = asRecord(record.compaction);
  return {
    ...(record as unknown as RunRecord),
    status: status as RunRecord["status"],
    messageId: typeof record.messageId === "string" && record.messageId ? record.messageId : null,
    startedAt: finite(record.startedAt),
    updatedAt: finite(record.updatedAt),
    rounds: finite(record.rounds),
    budgetReached: record.budgetReached === true,
    tools: tools.map((tool) => {
      const sources = readWebSources(tool.sources);
      const pagesRead =
        typeof tool.pagesRead === "number" && Number.isFinite(tool.pagesRead) && tool.pagesRead > 0
          ? Math.floor(tool.pagesRead)
          : undefined;
      return {
        ...(tool as unknown as RunRecord["tools"][number]),
        label: typeof tool.label === "string" ? tool.label : "",
        detail: typeof tool.detail === "string" ? tool.detail : undefined,
        startedAt: finite(tool.startedAt),
        // Only the line that says a workflow is in use carries these, and only the known ones are kept.
        workflow: isWorkflowLine(tool as { name: string }) ? readWorkflowStep(tool.workflow) : undefined,
        ...(sources ? { sources } : { sources: undefined }),
        ...(pagesRead ? { pagesRead } : { pagesRead: undefined }),
      };
    }),
    toolCount: stepTotal(tools as { name: string }[], finite(record.toolCount)),
    plan: objects(record.plan) as unknown as RunRecord["plan"],
    subagents: objects(record.subagents).filter((entry) => typeof entry.id === "string") as unknown as RunRecord["subagents"],
    compaction:
      compaction && typeof compaction.summarizedMessages === "number" && compaction.summarizedMessages > 0
        ? {
            summarizedMessages: compaction.summarizedMessages,
            summaryPreview: typeof compaction.summaryPreview === "string" ? compaction.summaryPreview : "",
          }
        : null,
    memoryEvents: objects(record.memoryEvents).filter((event) => {
      const entry = asRecord(event.entry);
      return Boolean(entry && typeof entry.id === "string" && typeof entry.content === "string");
    }) as unknown as RunRecord["memoryEvents"],
    files: objects(record.files).flatMap((file) =>
      typeof file.path === "string" && file.path
        ? [
            {
              path: file.path,
              action: file.action === "created" ? ("created" as const) : ("edited" as const),
              ...(typeof file.undoToken === "string" && file.undoToken ? { undoToken: file.undoToken } : {}),
            },
          ]
        : [],
    ),
    lastCheck:
      check && typeof check.kind === "string" && typeof check.outcome === "string"
        ? {
            command: typeof check.command === "string" ? check.command : "",
            kind: check.kind as NonNullable<RunRecord["lastCheck"]>["kind"],
            outcome: check.outcome as NonNullable<RunRecord["lastCheck"]>["outcome"],
            exitCode: typeof check.exitCode === "number" ? check.exitCode : null,
            durationMs: finite(check.durationMs),
            tail: typeof check.tail === "string" ? check.tail : "",
            at: finite(check.at),
          }
        : null,
  };
}

/** What a conversation's replies did, oldest first. A bare list and `{ runs }` are both read. */
export function readActivity(value: unknown): ConversationActivity {
  return { runs: asList<unknown>(value, "runs").flatMap((entry) => readRun(entry) ?? []) };
}

/**
 * The folder a conversation ended up linked to. The server may answer with the conversation, the
 * folder's details, or a wrapper around either, so every shape is read.
 */
export function readWorkspacePath(value: unknown, requested: string | null): string | null {
  const record = asRecord(value);
  if (!record) return requested;
  for (const candidate of [record, asRecord(record.conversation), asRecord(record.workspace)]) {
    if (!candidate) continue;
    if (candidate.workspacePath === null) return null;
    if (typeof candidate.workspacePath === "string") return candidate.workspacePath || null;
  }
  for (const candidate of [asRecord(record.workspace), asRecord(record.info), record]) {
    if (candidate && typeof candidate.path === "string" && candidate.path) return candidate.path;
  }
  return requested;
}

/**
 * What the server knows about a linked folder, read from the same answer that lists its files.
 * Null when the server sent only the list, as older ones do.
 */
export function readWorkspaceInfo(value: unknown): WorkspaceInfo | null {
  const outer = asRecord(value);
  const record = asRecord(outer?.workspace) ?? asRecord(outer?.info);
  if (!record || typeof record.path !== "string" || !record.path) return null;
  const instructionFile = typeof record.instructionFile === "string" ? record.instructionFile.trim() : "";
  return {
    path: record.path,
    name: typeof record.name === "string" && record.name ? record.name : record.path,
    isGitRepo: record.isGitRepo === true,
    branch: typeof record.branch === "string" && record.branch ? record.branch : null,
    instructionFile: instructionFile || null,
    ignoreInstructionFile: record.ignoreInstructionFile === true,
  };
}

/** How much each kind of memory may hold when the server does not say. */
export const MEMORY_LIMITS: Record<MemoryCategory, number> = { preferences: 1500, notes: 2000 };

function memoryEntries(value: unknown, category: MemoryCategory): MemoryEntry[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    const record = asRecord(entry);
    if (!record || typeof record.id !== "string" || !record.id || typeof record.content !== "string") return [];
    const createdAt = typeof record.createdAt === "number" ? record.createdAt : 0;
    const source = record.source;
    const validSource: MemorySource | undefined =
      source === "user" || source === "assistant" || source === "learned" ? source : undefined;
    return [
      {
        id: record.id,
        category,
        content: record.content,
        createdAt,
        updatedAt: typeof record.updatedAt === "number" ? record.updatedAt : createdAt,
        ...(validSource ? { source: validSource } : {}),
        ...(typeof record.sourceConversationId === "string"
          ? { sourceConversationId: record.sourceConversationId }
          : {}),
      },
    ];
  });
}

/** Everything Cloudless remembers. Whatever the server left out is filled in from what it did send. */
export function readMemorySnapshot(value: unknown): MemorySnapshot {
  const outer = asRecord(value);
  const record = asRecord(outer?.memory) ?? outer ?? {};
  const preferences = memoryEntries(record.preferences, "preferences");
  const notes = memoryEntries(record.notes, "notes");
  const count = (entry: unknown, entries: MemoryEntry[]) =>
    typeof entry === "number" && Number.isFinite(entry) && entry >= 0
      ? entry
      : entries.reduce((total, item) => total + item.content.length, 0);
  const limit = (entry: unknown, fallback: number) =>
    typeof entry === "number" && Number.isFinite(entry) && entry > 0 ? entry : fallback;
  return {
    preferences,
    notes,
    preferencesChars: count(record.preferencesChars, preferences),
    preferencesLimit: limit(record.preferencesLimit, MEMORY_LIMITS.preferences),
    notesChars: count(record.notesChars, notes),
    notesLimit: limit(record.notesLimit, MEMORY_LIMITS.notes),
    enabled: record.enabled !== false,
  };
}

/** One saved workflow, or null for an entry that cannot be used. */
export function readWorkflow(value: unknown): SavedWorkflow | null {
  const outer = asRecord(value);
  const record = asRecord(outer?.workflow) ?? outer;
  if (!record || typeof record.id !== "string" || !record.id || typeof record.name !== "string") return null;
  const createdAt = typeof record.createdAt === "number" ? record.createdAt : 0;
  return {
    id: record.id,
    name: record.name,
    description: typeof record.description === "string" ? record.description : "",
    instructions: typeof record.instructions === "string" ? record.instructions : "",
    createdAt,
    updatedAt: typeof record.updatedAt === "number" ? record.updatedAt : createdAt,
  };
}

/** What a workflow is made of. The server adds the rest. */
export interface WorkflowDraft {
  name: string;
  description: string;
  instructions: string;
}

const stringsIn = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];

/** One look at the browser page. Anything the server left out is filled with a harmless default. */
export function readPreviewSnapshot(value: unknown): BrowserPreviewSnapshot {
  const outer = asRecord(value);
  const record = asRecord(outer?.snapshot) ?? outer;
  if (!record || typeof record.url !== "string") throw new ApiError("The page couldn't be shown.", 0);
  const size = (entry: unknown) => (typeof entry === "number" && Number.isFinite(entry) && entry > 0 ? entry : 0);
  return {
    sessionId: typeof record.sessionId === "string" ? record.sessionId : "",
    url: record.url,
    title: typeof record.title === "string" ? record.title : "",
    width: size(record.width),
    height: size(record.height),
    consoleErrors: stringsIn(record.consoleErrors),
    pageErrors: stringsIn(record.pageErrors),
    failedRequests: stringsIn(record.failedRequests),
    brokenImages: size(record.brokenImages),
    overflowX: record.overflowX === true,
    interactiveElements: Array.isArray(record.interactiveElements)
      ? (record.interactiveElements as BrowserPreviewSnapshot["interactiveElements"])
      : [],
    textPreview: typeof record.textPreview === "string" ? record.textPreview : "",
    ...(typeof record.screenshotUrl === "string" && record.screenshotUrl ? { screenshotUrl: record.screenshotUrl } : {}),
    mode: record.mode === "static-fallback" ? "static-fallback" : "chromium",
  };
}

/** One simulator or emulator, or null for an entry that cannot be used. */
export function readDevice(value: unknown): SimulatorDevice | null {
  const record = asRecord(value);
  if (!record || typeof record.id !== "string" || !record.id) return null;
  return {
    id: record.id,
    name: typeof record.name === "string" && record.name.trim() ? record.name : record.id,
    platform: record.platform === "android" ? "android" : "ios",
    runtime: typeof record.runtime === "string" ? record.runtime : "",
    state: record.state === "booted" ? "booted" : "shutdown",
  };
}

const preview = async (action: string, body: object, signal?: AbortSignal) =>
  readPreviewSnapshot(await request<unknown>(`/api/preview/${action}`, { method: "POST", body, signal }));

const device = (action: string, body: object) =>
  request<unknown>(`/api/devices/${action}`, { method: "POST", body });

/** What runs the models on this computer, as `GET /api/system` reports it. */
export type { AccelerationInfo };

export interface SystemInfo {
  hardware: HardwareProfile;
  paths: { dataDir: string; modelsDir: string };
  /** Older servers leave this out. */
  acceleration?: AccelerationInfo;
  /** The model in use can look at pictures. Left out or false, it reads text only. */
  visionAvailable?: boolean;
}

/** Pictures are offered only once the server has said the model can see them. */
export function readVisionAvailable(system: unknown): boolean {
  return asRecord(system)?.visionAvailable === true;
}

export interface WorkspaceFile {
  path: string;
  content: string;
  size: number;
}

export const api = {
  // Setup
  getSetupStatus: (signal?: AbortSignal) => request<SetupStatus>("/api/setup/status", { signal }),
  startSetup: (force = false) =>
    request<SetupStatus>("/api/setup/start", { method: "POST", body: { force } }),
  /** Holds the background downloads. What has arrived so far is kept. */
  pauseSetup: () => request<SetupStatus>("/api/setup/pause", { method: "POST", body: {} }),
  resumeSetup: () => request<SetupStatus>("/api/setup/resume", { method: "POST", body: {} }),

  // Models
  listModels: (signal?: AbortSignal) => request<ModelState[]>("/api/models", { signal }),
  getCatalogStatus: (signal?: AbortSignal) => request<CatalogStatus>("/api/models/catalog/status", { signal }),
  refreshCatalog: () => request<CatalogRefreshResult>("/api/models/catalog/refresh", { method: "POST", body: {} }),
  downloadModel: (modelId: string) =>
    request<ModelState>(`/api/models/${id(modelId)}/download`, { method: "POST", body: {} }),
  cancelModelDownload: (modelId: string) =>
    request<{ ok: true }>(`/api/models/${id(modelId)}/cancel`, { method: "POST", body: {} }),
  inspectCustomModel: (body: CustomModelRequest) =>
    request<CustomModelInspection>("/api/models/custom/inspect", { method: "POST", body }),
  addCustomModel: (body: CustomModelRequest) =>
    request<{ modelId: string; inspection: CustomModelInspection; model: ModelState | null }>("/api/models/custom/add", { method: "POST", body }),
  deleteModel: (modelId: string) =>
    request<{ ok: true }>(`/api/models/${id(modelId)}`, { method: "DELETE" }),
  activateModel: (modelId: string) =>
    request<{ ok: true; activeModelId: string }>(`/api/models/${id(modelId)}/activate`, {
      method: "POST",
      body: {},
    }),

  // Conversations
  listConversations: (search?: string, signal?: AbortSignal) => {
    const query = search?.trim() ? `?search=${encodeURIComponent(search.trim())}` : "";
    return request<Conversation[]>(`/api/conversations${query}`, { signal });
  },
  createConversation: (body: { modelId?: string; title?: string } = {}) =>
    request<Conversation>("/api/conversations", { method: "POST", body }),
  getConversation: (conversationId: string, signal?: AbortSignal) =>
    request<ConversationWithMessages>(`/api/conversations/${id(conversationId)}`, { signal }),
  /** What each reply in the conversation did: steps, files, the last check, and how it ended. */
  getActivity: async (conversationId: string, signal?: AbortSignal): Promise<ConversationActivity> =>
    readActivity(await request<unknown>(`/api/conversations/${id(conversationId)}/activity`, { signal })),
  updateConversation: (
    conversationId: string,
    body: { title?: string; modelId?: string; pinned?: boolean; ignoreInstructionFile?: boolean },
  ) =>
    request<Conversation>(`/api/conversations/${id(conversationId)}`, { method: "PATCH", body }),
  deleteConversation: (conversationId: string) =>
    request<{ ok: true }>(`/api/conversations/${id(conversationId)}`, { method: "DELETE" }),
  stopConversation: (conversationId: string) =>
    request<{ ok: true }>(`/api/conversations/${id(conversationId)}/stop`, {
      method: "POST",
      body: {},
    }),
  /** Answers a tool that asked before writing a file or running a command. */
  resolveApproval: (
    conversationId: string,
    approvalId: string,
    decision: ToolApprovalDecision,
  ) =>
    request<unknown>(`/api/conversations/${id(conversationId)}/approvals/${id(approvalId)}`, {
      method: "POST",
      body: { decision },
    }),

  /** Answers a question the reply stopped to ask. The reply carries on once the server has it. */
  answerClarification: (conversationId: string, requestId: string, answer: string) =>
    request<unknown>(`/api/conversations/${id(conversationId)}/clarify/${id(requestId)}`, {
      method: "POST",
      body: { answer },
    }),

  library: (body: Record<string, string>) =>
    request<import("@cloudless/shared").LibraryResult>("/api/library", { method: "POST", body }),

  // Attachments
  /** Reads the text out of a PDF, Word or Excel file. The file never leaves this computer. */
  extractAttachment: async (
    file: { name: string; mimeType: string; base64: string },
    signal?: AbortSignal,
  ): Promise<ChatAttachment> => {
    const result = asRecord(await request<unknown>("/api/attachments/extract", { method: "POST", body: file, signal }));
    const record = asRecord(result?.attachment) ?? result;
    if (!record || typeof record.content !== "string") {
      throw new ApiError("That document couldn't be read.", 0);
    }
    return {
      name: typeof record.name === "string" && record.name ? record.name : file.name,
      size: typeof record.size === "number" && record.size >= 0 ? record.size : record.content.length,
      content: record.content,
      mimeType: typeof record.mimeType === "string" ? record.mimeType : "text/plain",
      kind: "document",
    };
  },

  /** The whole conversation as Markdown, ready to save as a file. */
  exportConversation: async (conversationId: string, signal?: AbortSignal) => {
    const response = await open(`/api/conversations/${id(conversationId)}/export`, {
      headers: { Accept: "text/markdown" },
      signal,
    });
    const filename = /filename="([a-z0-9_-]+\.md)"/i.exec(response.headers.get("content-disposition") ?? "")?.[1];
    return { markdown: await response.text(), filename };
  },

  /**
   * Sends a message and reports the reply as it is written. Resolves when the stream closes,
   * whether or not a `done` event arrived, so the caller decides how to finish the turn.
   */
  streamMessage: async (
    conversationId: string,
    body: SendMessageBody,
    onEvent: (event: ChatStreamEvent) => void,
    signal?: AbortSignal,
    /** The server took the message and began its reply. Before this, nothing is known to have arrived. */
    onAccepted?: () => void,
  ): Promise<void> => {
    const response = await open(`/api/conversations/${id(conversationId)}/messages`, {
      method: "POST",
      headers: {
        Accept: "text/event-stream",
        "Content-Type": "application/json",
        // Detached execution keeps turns alive across view switches and reloads.
        "X-Cloudless-Detached": "1",
      },
      body: JSON.stringify(body),
      signal,
    });
    onAccepted?.();
    await readSse(response, (message) => {
      const event = parseEvent<ChatStreamEvent>(message, (type) => CHAT_EVENT_KEYS[type] ?? null);
      if (event) onEvent(event);
    });
  },

  /** Returns the current live run snapshot and server-side follow-up queue for one conversation. */
  getLiveRun: (conversationId: string, signal?: AbortSignal) =>
    request<LiveRunSnapshot>(`/api/conversations/${id(conversationId)}/live`, { signal }),

  /**
   * Reattaches to a detached live run's SSE stream starting after `afterSeq`.
   * Resolves to `false` when the server replies 204 (the run already finished).
   */
  streamLiveRun: async (
    conversationId: string,
    afterSeq: number,
    onEvent: (event: ChatStreamEvent) => void,
    signal?: AbortSignal,
  ): Promise<boolean> => {
    const query = afterSeq > 0 ? `?afterSeq=${encodeURIComponent(afterSeq)}` : "";
    const response = await open(`/api/conversations/${id(conversationId)}/stream${query}`, {
      headers: { Accept: "text/event-stream" },
      signal,
    });
    if (response.status === 204) return false;
    await readSse(response, (message) => {
      const event = parseEvent<ChatStreamEvent>(message, (type) => CHAT_EVENT_KEYS[type] ?? null);
      if (event) onEvent(event);
    });
    return true;
  },

  /** Sends mid-turn steering guidance to a live run without killing active tools. */
  steerConversation: (
    conversationId: string,
    body: { content: string; attachments?: ChatAttachment[]; clientMessageId?: string },
  ) =>
    request<SteerResponse>(`/api/conversations/${id(conversationId)}/steer`, {
      method: "POST",
      body,
    }),

  /** Withdraws an unconsumed steering ticket before the model acts on it. */
  withdrawSteer: (conversationId: string, steerId: string) =>
    request<{ ok: true; cancelled: boolean }>(
      `/api/conversations/${id(conversationId)}/steer/${id(steerId)}`,
      { method: "DELETE" },
    ),

  /** Lists durable server-side follow-up messages waiting for this conversation. */
  listQueue: (conversationId: string, signal?: AbortSignal) =>
    request<{ queue: QueuedFollowUp[] }>(`/api/conversations/${id(conversationId)}/queue`, { signal }),

  /** Adds a durable follow-up message to send automatically once the current reply finishes. */
  enqueueFollowUp: (
    conversationId: string,
    body: { content: string; attachments?: ChatAttachment[]; mode?: "image"; modelId?: string },
  ) =>
    request<{ item: QueuedFollowUp; queue: QueuedFollowUp[]; started?: boolean }>(
      `/api/conversations/${id(conversationId)}/queue`,
      { method: "POST", body },
    ),

  /** Updates the text of a queued follow-up message. */
  updateQueuedFollowUp: (conversationId: string, queueId: string, content: string) =>
    request<{ item: QueuedFollowUp; queue: QueuedFollowUp[] }>(
      `/api/conversations/${id(conversationId)}/queue/${id(queueId)}`,
      { method: "PATCH", body: { content } },
    ),

  /** Removes a queued follow-up message. */
  deleteQueuedFollowUp: (conversationId: string, queueId: string) =>
    request<{ ok: true; queue: QueuedFollowUp[] }>(
      `/api/conversations/${id(conversationId)}/queue/${id(queueId)}`,
      { method: "DELETE" },
    ),

  /** Promotes a queued follow-up message to immediate mid-turn steering. */
  promoteQueuedToSteer: (conversationId: string, queueId: string) =>
    request<SteerResponse & { queue: QueuedFollowUp[] }>(
      `/api/conversations/${id(conversationId)}/queue/${id(queueId)}/steer`,
      { method: "POST", body: {} },
    ),

  // Images
  listImageModels: async (signal?: AbortSignal) =>
    asList<ImageModelState>(await request<unknown>("/api/image-models", { signal }), "models"),
  deleteImageModel: (modelId: string) =>
    request<unknown>(`/api/image-models/${id(modelId)}`, { method: "DELETE" }),
  /** The picture itself, for saving. An `<a download>` cannot save from another origin. */
  fetchImage: async (url: string, signal?: AbortSignal): Promise<Blob> => {
    let response: Response;
    try {
      response = await fetch(resolveApiUrl(url), { signal });
    } catch (error) {
      if (isAbort(error)) throw error;
      throw new ApiError(UNREACHABLE_MESSAGE, 0);
    }
    if (!response.ok) throw new ApiError("That image couldn't be loaded.", response.status);
    return response.blob();
  },

  /**
   * Rewrites a page so the pictures it shows from `/api/images/…` travel inside it. Used before a
   * page is saved, because a saved file has no Cloudless server to ask.
   */
  inlineVisualImages: async (html: string, signal?: AbortSignal): Promise<string> => {
    const result = asRecord(
      await request<unknown>("/api/visual-frame/inline", { method: "POST", body: { html }, signal }),
    );
    if (typeof result?.html !== "string" || !result.html.trim()) {
      throw new ApiError("The page's images couldn't be packed in.", 0);
    }
    return result.html;
  },

  // The browser page. There is one for the whole app, shared with whatever a reply opens.
  previewOpen: (url: string, size: { width: number; height: number }) => preview("open", { url, ...size }),
  /** Looks at the page again without changing it. */
  previewSnapshot: (signal?: AbortSignal) => preview("snapshot", {}, signal),
  previewReload: () => preview("reload", {}),
  previewResize: (size: { width: number; height: number }) => preview("resize", size),

  // Simulators and emulators on this computer
  listDevices: async (signal?: AbortSignal): Promise<SimulatorDevice[]> =>
    asList<unknown>(await request<unknown>("/api/devices", { signal }), "devices").flatMap(
      (entry) => readDevice(entry) ?? [],
    ),
  /** Starts a device. Resolves to the device as it now stands, when the server says. */
  bootDevice: async (deviceId: string): Promise<SimulatorDevice | null> =>
    readDevice(asRecord(await device("boot", { deviceId }))?.device),
  shutdownDevice: async (deviceId: string): Promise<void> => {
    await device("shutdown", { deviceId });
  },
  /** Takes a picture of the device's screen and resolves to where it can be loaded from. */
  deviceScreenshot: async (deviceId: string): Promise<string> => {
    const result = asRecord(await device("screenshot", { deviceId }));
    const url = typeof result?.url === "string" ? result.url : result?.screenshotUrl;
    if (typeof url !== "string" || !url) throw new ApiError("The screen couldn't be captured.", 0);
    return url;
  },
  openUrlOnDevice: async (deviceId: string, url: string): Promise<void> => {
    await device("open-url", { deviceId, url });
  },
  /** Touches the screen at a point, in the screen's own pixels. Android only. */
  tapDevice: async (deviceId: string, x: number, y: number): Promise<void> => {
    await device("tap", { deviceId, x, y });
  },

  // Storage
  getStorage: (signal?: AbortSignal) => request<StorageSummary>("/api/storage", { signal }),
  /** Removes a model file left behind by an older version. Its id starts with `legacy:`. */
  deleteStorageItem: (itemId: string) =>
    request<{ ok: true }>(`/api/storage/item/${id(itemId)}`, { method: "DELETE" }),
  getSystem: (signal?: AbortSignal) => request<SystemInfo>("/api/system", { signal }),
  setInferenceEngine: (preference: EnginePreference) =>
    request<{ ok: true; acceleration: AccelerationInfo }>("/api/system/engine", {
      method: "POST",
      body: { preference },
    }),
  installMlx: () =>
    request<{ ok: true; acceleration: AccelerationInfo }>("/api/system/engine/mlx/install", {
      method: "POST",
      body: {},
    }),
  getSpeechStatus: (signal?: AbortSignal) => request<SpeechStatus>("/api/speech/status", { signal }),
  transcribeAudio: async (
    wavBytes: Uint8Array,
    language?: string,
    signal?: AbortSignal,
  ): Promise<{ text: string; engine: string; durationMs: number; model?: string }> => {
    const query = language ? `?language=${encodeURIComponent(language)}` : "";
    const copy = new Uint8Array(wavBytes.byteLength);
    copy.set(wavBytes);
    const response = await open(`/api/speech/transcribe${query}`, {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "audio/wav" },
      body: new Blob([copy.buffer], { type: "audio/wav" }),
      signal,
    });
    let text: string;
    try {
      text = await response.text();
    } catch (error) {
      if (isAbort(error)) throw error;
      throw new ApiError(UNREACHABLE_MESSAGE, 0);
    }
    try {
      return JSON.parse(text) as { text: string; engine: string; durationMs: number; model?: string };
    } catch {
      throw new ApiError("Cloudless sent an unreadable response. Please try again.", response.status);
    }
  },
  cleanupStorage: (aggressive = false) =>
    request<StorageCleanupResult>("/api/storage/cleanup", { method: "POST", body: { aggressive } }),

  // Workspace: a local folder linked to one conversation
  folderTask: (conversationId: string, body?: {
    action: "save" | "remove" | "run"; revision: string; workflowId: string; time: string | null;
  }, signal?: AbortSignal) => request<FolderTaskState>(`/api/conversations/${id(conversationId)}/workspace/task`,
    { method: body ? "POST" : "GET", body, signal }),
  getFolderContext: (conversationId: string, signal?: AbortSignal) =>
    request<FolderContext>(`/api/conversations/${id(conversationId)}/workspace/context`, { signal }),
  saveFolderContext: (conversationId: string, body: Pick<FolderContext, "instructions" | "memory" | "revision">) =>
    request<FolderContext>(`/api/conversations/${id(conversationId)}/workspace/context`, { method: "POST", body }),
  setWorkspace: async (conversationId: string, path: string | null): Promise<string | null> =>
    readWorkspacePath(
      await request<unknown>(`/api/conversations/${id(conversationId)}/workspace`, {
        method: "POST",
        body: { path },
      }),
      path,
    ),
  /** The folder's files together with what the server knows about the folder itself. */
  getWorkspace: async (
    conversationId: string,
    signal?: AbortSignal,
  ): Promise<{ info: WorkspaceInfo | null; entries: WorkspaceEntry[] }> => {
    const result = await request<unknown>(`/api/conversations/${id(conversationId)}/workspace/tree`, { signal });
    return { info: readWorkspaceInfo(result), entries: asList<WorkspaceEntry>(result, "entries", "tree") };
  },
  getWorkspaceFile: (conversationId: string, path: string, signal?: AbortSignal) =>
    request<WorkspaceFile>(
      `/api/conversations/${id(conversationId)}/workspace/file?path=${encodeURIComponent(path)}`,
      { signal },
    ),
  applyWorkspaceFile: (conversationId: string, path: string, content: string) =>
    request<WorkspaceApplyResult>(`/api/conversations/${id(conversationId)}/workspace/apply`, {
      method: "POST",
      body: { path, content },
    }),
  undoWorkspaceApply: (conversationId: string, undoToken: string) =>
    request<{ path?: string; restored?: boolean }>(
      `/api/conversations/${id(conversationId)}/workspace/undo`,
      { method: "POST", body: { undoToken } },
    ),
  getWorkspaceGit: (conversationId: string, signal?: AbortSignal) =>
    request<WorkspaceGitStatus>(`/api/conversations/${id(conversationId)}/workspace/git`, { signal }),

  // Memory: short things Cloudless keeps about the person and their work, on this computer only
  getMemory: async (signal?: AbortSignal): Promise<MemorySnapshot> =>
    readMemorySnapshot(await request<unknown>("/api/memory", { signal })),
  addMemory: async (category: MemoryCategory, content: string): Promise<void> => {
    await request<unknown>("/api/memory", { method: "POST", body: { category, content } });
  },
  /**
   * `expectedUpdatedAt` is the revision the caller last saw. With it, the server refuses with a 409
   * when the entry has changed since, so a newer edit is never overwritten or removed unseen.
   */
  updateMemory: async (entryId: string, content: string, expectedUpdatedAt?: number): Promise<void> => {
    await request<unknown>(`/api/memory/${id(entryId)}`, {
      method: "PATCH",
      body: expectedUpdatedAt === undefined ? { content } : { content, expectedUpdatedAt },
    });
  },
  deleteMemory: async (entryId: string, expectedUpdatedAt?: number): Promise<void> => {
    const query = expectedUpdatedAt === undefined ? "" : `?expectedUpdatedAt=${encodeURIComponent(expectedUpdatedAt)}`;
    await request<unknown>(`/api/memory/${id(entryId)}${query}`, { method: "DELETE" });
  },

  // Workflows: instructions the person saved to use again
  listWorkflows: async (signal?: AbortSignal): Promise<SavedWorkflow[]> =>
    asList<unknown>(await request<unknown>("/api/workflows", { signal }), "workflows").flatMap(
      (entry) => readWorkflow(entry) ?? [],
    ),
  /** Resolves to the saved workflow when the server sends it back, and to null when it does not. */
  createWorkflow: async (draft: WorkflowDraft): Promise<SavedWorkflow | null> =>
    readWorkflow(await request<unknown>("/api/workflows", { method: "POST", body: draft })),
  updateWorkflow: async (workflowId: string, patch: Partial<WorkflowDraft>): Promise<SavedWorkflow | null> =>
    readWorkflow(await request<unknown>(`/api/workflows/${id(workflowId)}`, { method: "PATCH", body: patch })),
  deleteWorkflow: async (workflowId: string): Promise<void> => {
    await request<unknown>(`/api/workflows/${id(workflowId)}`, { method: "DELETE" });
  },
  /**
   * The workflows other AI apps keep on this computer. Resolves to null when the server will not
   * share the list with this session (or is too old to have one), so Settings leaves the section out.
   */
  listFoundWorkflows: async (signal?: AbortSignal): Promise<FoundWorkflowsResponse | null> => {
    try {
      return readFoundWorkflows(await request<unknown>("/api/found-workflows", { signal }));
    } catch (error) {
      if (error instanceof ApiError && (error.status === 403 || error.status === 404)) return null;
      throw error;
    }
  },
  /**
   * The connections other AI apps set up on this computer. Resolves to null when the server will
   * not share the list with this session (or is too old to have one), so Settings leaves the section out.
   */
  listConnections: async (signal?: AbortSignal): Promise<ConnectionsResponse | null> => {
    try {
      return readConnections(await request<unknown>("/api/connections", { signal }));
    } catch (error) {
      if (error instanceof ApiError && (error.status === 403 || error.status === 404)) return null;
      throw error;
    }
  },
  /** Forgets that a connection was allowed, so Cloudless asks again. Resolves to the list as it is afterwards. */
  forgetConnection: async (connectionId: string): Promise<ConnectionsResponse | null> =>
    readConnections(await request<unknown>(`/api/connections/${id(connectionId)}/grant`, { method: "DELETE" })),

  getModelControls: (modelId: string, signal?: AbortSignal) =>
    request<ModelControlOptions>(`/api/models/${id(modelId)}/controls`, { signal }),
  updateModelControls: (modelId: string, patch: { [K in keyof ModelControls]?: ModelControls[K] | null }) =>
    request<ModelControlOptions>(`/api/models/${id(modelId)}/controls`, { method: "PATCH", body: patch }),

  // Settings
  chatPermissions: (conversationId: string | null, signal?: AbortSignal) =>
    request<import("@cloudless/shared").ChatPermissions>(`/api/permissions${conversationId ? "?conversationId=" + id(conversationId) : ""}`, { signal }),
  getSettings: (signal?: AbortSignal) => request<AppSettings>("/api/settings", { signal }),
  updateSettings: (patch: Partial<AppSettings>) =>
    request<AppSettings>("/api/settings", { method: "PATCH", body: patch }),
};

export { isAbort as isAbortError };
