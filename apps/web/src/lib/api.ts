import type {
  AppSettings,
  ChatAttachment,
  ChatStreamEvent,
  Conversation,
  ConversationWithMessages,
  ModelState,
  ServerEvent,
  SetupStatus,
} from "@cloudless/shared";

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

/**
 * Where the Cloudless server lives. In the desktop app the bridge supplies it; in a browser the
 * page talks to its own origin, which Vite proxies to the server during development.
 */
export function getServerUrl(): Promise<string> {
  if (!serverUrlPromise) {
    const desktop = desktopBridge();
    const pending: Promise<string> = desktop
      ? desktop.getServerUrl().then((url) => url.replace(/\/+$/, ""))
      : Promise.resolve("");
    serverUrlPromise = pending;
    // A failed lookup is not cached, so the next call asks the desktop app again.
    pending.catch(() => {
      if (serverUrlPromise === pending) serverUrlPromise = undefined;
    });
  }
  return serverUrlPromise;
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
  } catch {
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
  const text = await response.text();
  return (text ? JSON.parse(text) : undefined) as T;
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

  const drain = () => {
    for (;;) {
      const end = buffer.search(/\r\n|\n|\r/);
      if (end === -1) return;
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
};

const CHAT_EVENT_KEYS: Record<string, string> = {
  user_message: "message",
  done: "message",
  reasoning_delta: "delta",
  content_delta: "delta",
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
  /** Whether the model thinks before answering. Left out, the server decides from the model. */
  enableThinking?: boolean;
  attachments?: ChatAttachment[];
  /** Rewrites this earlier question and drops everything that came after it. */
  editMessageId?: string;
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
  downloadModel: (modelId: string) =>
    request<ModelState>(`/api/models/${id(modelId)}/download`, { method: "POST", body: {} }),
  cancelModelDownload: (modelId: string) =>
    request<{ ok: true }>(`/api/models/${id(modelId)}/cancel`, { method: "POST", body: {} }),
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
  updateConversation: (
    conversationId: string,
    body: { title?: string; modelId?: string; pinned?: boolean },
  ) =>
    request<Conversation>(`/api/conversations/${id(conversationId)}`, { method: "PATCH", body }),
  deleteConversation: (conversationId: string) =>
    request<{ ok: true }>(`/api/conversations/${id(conversationId)}`, { method: "DELETE" }),
  stopConversation: (conversationId: string) =>
    request<{ ok: true }>(`/api/conversations/${id(conversationId)}/stop`, {
      method: "POST",
      body: {},
    }),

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
  ): Promise<void> => {
    const response = await open(`/api/conversations/${id(conversationId)}/messages`, {
      method: "POST",
      headers: { Accept: "text/event-stream", "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal,
    });
    await readSse(response, (message) => {
      const event = parseEvent<ChatStreamEvent>(message, (type) => CHAT_EVENT_KEYS[type] ?? null);
      if (event) onEvent(event);
    });
  },

  // Settings
  getSettings: (signal?: AbortSignal) => request<AppSettings>("/api/settings", { signal }),
  updateSettings: (patch: Partial<AppSettings>) =>
    request<AppSettings>("/api/settings", { method: "PATCH", body: patch }),
};

export { isAbort as isAbortError };
