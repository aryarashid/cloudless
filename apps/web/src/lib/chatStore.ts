import type { ChatAttachment, ChatMessage, ChatStreamEvent, GeneratedImage } from "@cloudless/shared";
import { useSyncExternalStore } from "react";

import { api, isAbortError } from "./api";
import { errorMessage } from "./utils";

/** What the assistant is doing right now, in the order it usually happens. */
export type StreamPhase = "sending" | "loading_model" | "thinking" | "tooling" | "writing" | "imaging";

export interface ToolActivityItem {
  id: string;
  name: string;
  label: string;
  detail?: string;
  status: "running" | "done" | "error";
  summary?: string;
}

/** Where a picture is in its making. */
export interface ImageProgress {
  stage: "preparing_engine" | "downloading_model" | "generating";
  modelName: string;
  /** From 0 to 1, or null while there is nothing to measure. */
  progress: number | null;
  detail: string;
}

/** Progress arrives as a fraction or as a percentage, depending on the stage that reports it. */
export function normalizeProgress(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  return Math.min(1, value > 1 ? value / 100 : value);
}

export interface StreamState {
  phase: StreamPhase;
  content: string;
  reasoning: string;
  reasoningStartedAt: number | null;
  reasoningEndedAt: number | null;
  modelId: string | null;
  /** Set while the model is being loaded into memory. */
  loadingModelName: string | null;
  /** Set while a picture is being made. */
  image: ImageProgress | null;
  /** Pictures finished during this turn, shown until the saved reply arrives. */
  images: GeneratedImage[];
  /** Local tools invoked during this turn (image generation, HTML check, web search, workspace). */
  toolEvents: ToolActivityItem[];
  /** The turn was asked to paint, either by the Image toggle or by repeating an image reply. */
  imageRequested: boolean;
  stopping: boolean;
}

export interface ChatSession {
  messages: ChatMessage[];
  /** The conversation's saved messages have been fetched at least once. */
  loaded: boolean;
  loading: boolean;
  loadError: string | null;
  stream: StreamState | null;
  /** The last reply failed. Shown under the conversation with a way to retry. */
  error: string | null;
}

export interface SendHooks {
  onTitle?: (conversationId: string, title: string) => void;
  /** The turn ended, successfully or not. */
  onSettled?: (conversationId: string) => void;
}

const EMPTY_SESSION: ChatSession = {
  messages: [],
  loaded: false,
  loading: false,
  loadError: null,
  stream: null,
  error: null,
};

const LOCAL_PREFIX = "local-";
/** How long to wait for the server to close a stopped reply before closing it from this side. */
const STOP_GRACE_MS = 2500;
/** Streamed text is painted at most this often, so a fast model cannot flood React with renders. */
const FLUSH_INTERVAL_MS = 40;

const sessions = new Map<string, ChatSession>();
const sessionListeners = new Map<string, Set<() => void>>();
const controllers = new Map<string, AbortController>();
const pendingText = new Map<string, { content: string; reasoning: string }>();
const flushTimers = new Map<string, number>();

const streamingListeners = new Set<() => void>();
let streamingSnapshot = "";

let localCounter = 0;
const localId = () => `${LOCAL_PREFIX}${Date.now().toString(36)}-${(localCounter += 1)}`;

export const isLocalMessage = (message: ChatMessage) => message.id.startsWith(LOCAL_PREFIX);

function getSession(conversationId: string): ChatSession {
  return sessions.get(conversationId) ?? EMPTY_SESSION;
}

function setSession(conversationId: string, patch: Partial<ChatSession>): ChatSession {
  const previous = getSession(conversationId);
  const next = { ...previous, ...patch };
  sessions.set(conversationId, next);
  for (const listener of sessionListeners.get(conversationId) ?? []) listener();
  if ((previous.stream === null) !== (next.stream === null)) {
    streamingSnapshot = [...sessions]
      .filter(([, session]) => session.stream !== null)
      .map(([key]) => key)
      .join("\n");
    for (const listener of streamingListeners) listener();
  }
  return next;
}

function patchStream(conversationId: string, patch: Partial<StreamState>): void {
  const { stream } = getSession(conversationId);
  if (stream) setSession(conversationId, { stream: { ...stream, ...patch } });
}

// ───────────────────────────── Streamed text batching ─────────────────────────────

function flushText(conversationId: string): void {
  const timer = flushTimers.get(conversationId);
  if (timer !== undefined) {
    window.clearTimeout(timer);
    flushTimers.delete(conversationId);
  }
  const pending = pendingText.get(conversationId);
  if (!pending) return;
  pendingText.delete(conversationId);
  const { stream } = getSession(conversationId);
  if (!stream) return;

  const now = Date.now();
  const next: StreamState = {
    ...stream,
    content: stream.content + pending.content,
    reasoning: stream.reasoning + pending.reasoning,
    loadingModelName: null,
  };
  if (pending.reasoning && next.reasoningStartedAt === null) next.reasoningStartedAt = now;
  if (pending.content) {
    if (next.reasoningStartedAt !== null && next.reasoningEndedAt === null) {
      next.reasoningEndedAt = now;
    }
    next.phase = "writing";
  } else if (pending.reasoning && next.phase !== "writing") {
    next.phase = "thinking";
  }
  setSession(conversationId, { stream: next });
}

function queueText(conversationId: string, kind: "content" | "reasoning", delta: string): void {
  if (!delta) return;
  const pending = pendingText.get(conversationId) ?? { content: "", reasoning: "" };
  pending[kind] += delta;
  pendingText.set(conversationId, pending);
  if (!flushTimers.has(conversationId)) {
    flushTimers.set(
      conversationId,
      window.setTimeout(() => flushText(conversationId), FLUSH_INTERVAL_MS),
    );
  }
}

// ─────────────────────────────────── Loading ───────────────────────────────────

export async function loadConversation(conversationId: string, force = false): Promise<void> {
  const session = getSession(conversationId);
  if (session.loading || session.stream || (session.loaded && !force)) return;
  setSession(conversationId, { loading: true, loadError: null });
  try {
    const { messages } = await api.getConversation(conversationId);
    // A reply that started while this was loading owns the message list now.
    if (getSession(conversationId).stream) {
      setSession(conversationId, { loading: false });
      return;
    }
    setSession(conversationId, {
      messages: messages.filter((message) => message.role !== "system"),
      loaded: true,
      loading: false,
    });
  } catch (error) {
    setSession(conversationId, {
      loading: false,
      loadError: errorMessage(error, "This conversation couldn't be opened."),
    });
  }
}

/** Marks a brand-new conversation as loaded, so the first message does not wait on a fetch. */
export function primeConversation(conversationId: string): void {
  setSession(conversationId, { messages: [], loaded: true, loading: false, loadError: null });
}

export function forgetConversation(conversationId: string): void {
  controllers.get(conversationId)?.abort();
  controllers.delete(conversationId);
  pendingText.delete(conversationId);
  if (sessions.has(conversationId)) {
    setSession(conversationId, { ...EMPTY_SESSION });
    sessions.delete(conversationId);
  }
}

// ─────────────────────────────────── Sending ───────────────────────────────────

function partialReply(conversationId: string, stream: StreamState): ChatMessage | null {
  if (!stream.content.trim() && !stream.reasoning.trim() && stream.images.length === 0) return null;
  const reasoningEnd = stream.reasoningEndedAt ?? Date.now();
  return {
    id: localId(),
    conversationId,
    role: "assistant",
    content: stream.content,
    images: stream.images.length > 0 ? stream.images : null,
    reasoning: stream.reasoning || null,
    reasoningDurationMs:
      stream.reasoningStartedAt === null ? null : reasoningEnd - stream.reasoningStartedAt,
    modelId: stream.modelId,
    createdAt: Date.now(),
    tokensPerSecond: null,
    // A finished picture is a whole reply, even if the stream closed before saying so.
    aborted: stream.images.length === 0 || Boolean(stream.content.trim()),
  };
}

function asText(value: unknown, fallback: string): string {
  if (typeof value === "string" && value.trim()) return value;
  if (value && typeof value === "object") {
    const message = (value as Record<string, unknown>).message;
    if (typeof message === "string" && message.trim()) return message;
  }
  return fallback;
}

const REPLY_FAILED = "The reply couldn't be finished. Please try again.";

export interface SendOptions {
  modelId?: string;
  /** Replace the last reply instead of adding a new message. */
  regenerate?: boolean;
  /** Rewrite this earlier question. Everything after it is dropped and answered afresh. */
  editMessageId?: string;
  attachments?: ChatAttachment[];
  /** Whether the model thinks before answering. Left out, the server decides. */
  enableThinking?: boolean;
  /** "image" always paints a picture. Left out, the server decides from the wording. */
  mode?: "image";
  hooks?: SendHooks;
}

export async function sendMessage(
  conversationId: string,
  content: string,
  options: SendOptions = {},
): Promise<void> {
  const session = getSession(conversationId);
  if (session.stream) return;

  const controller = new AbortController();
  controllers.set(conversationId, controller);

  const attachments = options.attachments?.length ? options.attachments : undefined;
  let messages = [...session.messages];
  const editIndex = options.editMessageId
    ? messages.findIndex((message) => message.id === options.editMessageId && message.role === "user")
    : -1;
  // A question the server never saved, or one no longer on screen, is sent as a new message.
  const editMessageId =
    editIndex === -1 || isLocalMessage(messages[editIndex] as ChatMessage)
      ? undefined
      : options.editMessageId;
  if (options.regenerate) {
    while (messages.at(-1)?.role === "assistant") messages = messages.slice(0, -1);
  } else if (editIndex !== -1) {
    const edited = messages[editIndex] as ChatMessage;
    messages = [...messages.slice(0, editIndex), { ...edited, content, attachments: attachments ?? null }];
  } else {
    // Anything still local at the end never reached the server, so the new message replaces it.
    while (messages.length > 0 && isLocalMessage(messages[messages.length - 1] as ChatMessage)) {
      messages = messages.slice(0, -1);
    }
    messages.push({
      id: localId(),
      conversationId,
      role: "user",
      content,
      attachments: attachments ?? null,
      reasoning: null,
      reasoningDurationMs: null,
      modelId: null,
      createdAt: Date.now(),
      tokensPerSecond: null,
      aborted: false,
    });
  }

  setSession(conversationId, {
    messages,
    loaded: true,
    error: null,
    stream: {
      phase: "sending",
      content: "",
      reasoning: "",
      reasoningStartedAt: null,
      reasoningEndedAt: null,
      modelId: options.modelId ?? null,
      loadingModelName: null,
      image: null,
      images: [],
      toolEvents: [],
      imageRequested: options.mode === "image",
      stopping: false,
    },
  });

  // Written from the stream callback, so kept on an object the compiler does not narrow.
  let acknowledged = false;
  const outcome: { finished: boolean; failure: string | null } = { finished: false, failure: null };

  const handle = (event: ChatStreamEvent) => {
    switch (event.type) {
      case "user_message": {
        acknowledged = true;
        const current = getSession(conversationId).messages;
        let index = current.findLastIndex(
          (message) =>
            message.role === "user" && (isLocalMessage(message) || message.id === event.message.id),
        );
        // A regenerated turn reuses the last question, so it replaces that one and adds nothing.
        if (index === -1 && (options.regenerate || editMessageId)) {
          index = current.findLastIndex((message) => message.role === "user");
        }
        const next = [...(index === -1 ? current : current.slice(0, index)), event.message];
        setSession(conversationId, { messages: next });
        break;
      }
      case "model_loading":
        patchStream(conversationId, {
          phase: "loading_model",
          loadingModelName: event.modelName || null,
          modelId: event.modelId || getSession(conversationId).stream?.modelId || null,
        });
        break;
      case "model_ready":
        if (getSession(conversationId).stream?.phase === "loading_model") {
          patchStream(conversationId, { phase: "sending", loadingModelName: null });
        }
        break;
      case "tool_call": {
        flushText(conversationId);
        const current = getSession(conversationId).stream;
        if (current) {
          const item: ToolActivityItem = {
            id: event.id,
            name: event.name,
            label: event.label,
            detail: event.detail,
            status: "running",
          };
          patchStream(conversationId, {
            phase: "tooling",
            loadingModelName: null,
            toolEvents: [...current.toolEvents.filter((entry) => entry.id !== event.id), item],
          });
        }
        break;
      }
      case "tool_result": {
        const current = getSession(conversationId).stream;
        if (current) {
          patchStream(conversationId, {
            toolEvents: current.toolEvents.map((entry) =>
              entry.id === event.id
                ? { ...entry, status: event.ok ? "done" : "error", summary: event.summary }
                : entry,
            ),
          });
        }
        break;
      }
      case "image_status":
        patchStream(conversationId, {
          phase: "imaging",
          loadingModelName: null,
          image: {
            stage: event.stage,
            modelName: event.modelName || "",
            progress: normalizeProgress(event.progress),
            detail: typeof event.detail === "string" ? event.detail : "",
          },
        });
        break;
      case "image_generated": {
        const current = getSession(conversationId).stream;
        if (current && event.image?.id && !current.images.some((image) => image.id === event.image.id)) {
          patchStream(conversationId, { image: null, images: [...current.images, event.image] });
        }
        break;
      }
      case "reasoning_delta":
        queueText(conversationId, "reasoning", event.delta);
        break;
      case "content_delta":
        queueText(conversationId, "content", event.delta);
        break;
      case "title_updated":
        options.hooks?.onTitle?.(event.conversationId || conversationId, event.title);
        break;
      case "done": {
        flushText(conversationId);
        outcome.finished = true;
        const finished = getSession(conversationId);
        const painted = finished.stream?.images ?? [];
        // The saved reply normally lists its pictures. If it does not, keep the ones just shown.
        const message =
          painted.length > 0 && !event.message.images?.length
            ? { ...event.message, images: painted }
            : event.message;
        setSession(conversationId, { messages: [...finished.messages, message], stream: null });
        break;
      }
      case "error":
        outcome.failure = asText(event.error, REPLY_FAILED);
        break;
      default:
        break;
    }
  };

  try {
    await api.streamMessage(
      conversationId,
      {
        content,
        modelId: options.modelId,
        regenerate: options.regenerate || undefined,
        enableThinking: options.enableThinking,
        // A regenerated turn reuses the saved question, files included.
        attachments: options.regenerate ? undefined : attachments,
        editMessageId,
        mode: options.mode === "image" ? "image" : undefined,
      },
      handle,
      controller.signal,
    );
  } catch (error) {
    if (!isAbortError(error) && !controller.signal.aborted) {
      outcome.failure = errorMessage(error, REPLY_FAILED);
    }
  }

  if (controllers.get(conversationId) === controller) controllers.delete(conversationId);

  if (!outcome.finished) {
    // The stream closed without a final message: it was stopped, it failed, or the link dropped.
    flushText(conversationId);
    const current = getSession(conversationId);
    if (current.stream) {
      const stopped = current.stream.stopping || controller.signal.aborted;
      const partial = partialReply(conversationId, current.stream);
      setSession(conversationId, {
        messages: !acknowledged && (options.regenerate || editMessageId) ? session.messages :
          partial ? [...current.messages, partial] : current.messages,
        stream: null,
        error: outcome.failure ?? (stopped || partial ? null : REPLY_FAILED),
      });
      void reconcile(conversationId);
    }
  }

  options.hooks?.onSettled?.(conversationId);
}

/** After an interrupted reply, adopt the server's saved copy when it has caught up. */
async function reconcile(conversationId: string): Promise<void> {
  const current = getSession(conversationId);
  try {
    const { messages } = await api.getConversation(conversationId);
    if (getSession(conversationId) !== current) return;
    const saved = messages.filter((message) => message.role !== "system");
    const localOnly = current.messages.some(isLocalMessage);
    if (saved.length >= current.messages.length || !localOnly) {
      setSession(conversationId, { messages: saved });
    }
  } catch {
    // The local copy stays on screen. It is refreshed the next time the conversation opens.
  }
}

export function stopGeneration(conversationId: string): void {
  const { stream } = getSession(conversationId);
  if (!stream || stream.stopping) return;
  patchStream(conversationId, { stopping: true });
  const controller = controllers.get(conversationId);
  void api.stopConversation(conversationId).catch(() => controller?.abort());
  // The server normally ends the stream with `done`. If it does not, close it from here.
  window.setTimeout(() => {
    if (controllers.get(conversationId) === controller) controller?.abort();
  }, STOP_GRACE_MS);
}

export function dismissError(conversationId: string): void {
  if (getSession(conversationId).error) setSession(conversationId, { error: null });
}

// ──────────────────────────────────── Hooks ────────────────────────────────────

export function useChatSession(conversationId: string | null): ChatSession {
  return useSyncExternalStore(
    (listener) => {
      if (!conversationId) return () => undefined;
      const listeners = sessionListeners.get(conversationId) ?? new Set<() => void>();
      sessionListeners.set(conversationId, listeners);
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) sessionListeners.delete(conversationId);
      };
    },
    () => (conversationId ? getSession(conversationId) : EMPTY_SESSION),
  );
}

const EMPTY_STREAMING_IDS: ReadonlySet<string> = new Set();
let cachedStreamingSnapshot = "";
let cachedStreamingIds: ReadonlySet<string> = EMPTY_STREAMING_IDS;

/** Ids of the conversations that are writing a reply right now. */
export function useStreamingConversationIds(): ReadonlySet<string> {
  const snapshot = useSyncExternalStore(
    (listener) => {
      streamingListeners.add(listener);
      return () => streamingListeners.delete(listener);
    },
    () => streamingSnapshot,
  );
  if (snapshot !== cachedStreamingSnapshot) {
    cachedStreamingSnapshot = snapshot;
    cachedStreamingIds = snapshot ? new Set(snapshot.split("\n")) : EMPTY_STREAMING_IDS;
  }
  return cachedStreamingIds;
}

export function isStreaming(conversationId: string): boolean {
  return getSession(conversationId).stream !== null;
}
