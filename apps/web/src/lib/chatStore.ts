import type {
  BrowserPreviewSnapshot,
  ChatAttachment,
  ChatMessage,
  ChatStreamEvent,
  ClarifyQuestionRequest,
  GeneratedImage,
  MemoryEntry,
  PlanStep,
  SubagentUpdate,
  ToolApprovalRequest,
} from "@cloudless/shared";
import { useSyncExternalStore } from "react";

import { api, ApiError, isAbortError } from "./api";
import { mergeAttachments, mergeProblems } from "./attachments";
import { rememberPreview } from "./preview";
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
  /** Tool calls that are waiting for the person to allow or deny them. */
  pendingApprovals: ToolApprovalRequest[];
  /** Helpers the reply handed part of its work to, in the order they started. */
  subagents: SubagentUpdate[];
  /** Set once older messages were summarized to make room during this turn. */
  compaction: ContextCompaction | null;
  /** The steps the reply set out for itself, as it last reported them. */
  planSteps: PlanStep[];
  /** A question the reply stopped to ask. It waits here until the person answers. */
  pendingClarify: ClarifyQuestionRequest | null;
  /** What the reply chose to remember or forget during this turn, in order. */
  memoryEvents: MemoryEvent[];
  stopping: boolean;
}

/** One change the reply made to what Cloudless remembers. */
export interface MemoryEvent {
  /** This change's own name, so one chip is never taken for another on the same entry. */
  eventId: string;
  action: "add" | "patch" | "remove";
  /** The entry as this change left it. Its `updatedAt` is the revision an undo is checked against. */
  entry: MemoryEntry;
  /** What the entry said before it was changed. */
  previousContent?: string;
  /** The person took the change back. */
  undone?: boolean;
  /** The entry was changed again afterwards, so undoing left the newer words alone. */
  conflict?: boolean;
}

/** How an undo ended: the change was taken back, or the entry had moved on and was left as it is. */
export type MemoryUndoResult = "undone" | "conflict";

export interface ContextCompaction {
  summarizedMessages: number;
  summaryPreview: string;
}

/** What went on behind a finished reply. Kept for this session only; the saved message has no room for it. */
export interface TurnNotes {
  subagents: SubagentUpdate[];
  compaction: ContextCompaction | null;
  planSteps: PlanStep[];
  memoryEvents: MemoryEvent[];
}

/** A message written while a reply was still arriving. It is sent the moment that reply finishes. */
export interface QueuedMessage {
  content: string;
  attachments: ChatAttachment[];
  options: SendOptions;
  /**
   * This message's own name, given when it was queued and sent along on every try. A send can fail
   * on this side after the server has taken the message. The name lets the server see the next try
   * for what it is, so the message is never added twice.
   */
  clientMessageId: string;
  /** It has been on the wire at least once, so what it says is now fixed to its name. */
  attempted?: boolean;
  /**
   * On its way, and the server has not yet said it arrived. It is shown as a sent message meanwhile,
   * and cannot be edited, joined or sent again. It leaves the queue only once the server has it.
   */
  sending?: boolean;
  /** Why the last try did not reach the server. The message waits here to be sent again or edited. */
  error?: string | null;
}

/** Whether a message joined the queue, and if not, what to tell the person. */
export type QueueResult = { queued: true } | { queued: false; reason: string };

export interface ChatSession {
  messages: ChatMessage[];
  /** The conversation's saved messages have been fetched at least once. */
  loaded: boolean;
  loading: boolean;
  loadError: string | null;
  stream: StreamState | null;
  /** The last reply failed. Shown under the conversation with a way to retry. */
  error: string | null;
  /**
   * An edit the server never took (it was rejected, or the link dropped first). The history went
   * back to how it was, so this is the only copy of what was typed. "Try again" sends it again.
   */
  failedEdit: { messageId: string; text: string } | null;
  /** Waiting for the reply in progress to finish. Held, not sent, after a stop or a failure. */
  queued: QueuedMessage | null;
  /** The built-in browser as the assistant last left it. */
  preview: BrowserPreviewSnapshot | null;
  /** Helpers and summaries behind finished replies, by message id. */
  turnNotes: Readonly<Record<string, TurnNotes>>;
  /**
   * Memory changes whose reply is not there to carry them: it was stopped, it failed, or it was
   * replaced. The changes themselves still stand, so their chips stay under the conversation.
   */
  strandedMemory: readonly MemoryEvent[];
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
  failedEdit: null,
  queued: null,
  preview: null,
  turnNotes: {},
  strandedMemory: [],
};

const LOCAL_PREFIX = "local-";
/** How long to wait for the server to close a stopped reply before closing it from this side. */
const STOP_GRACE_MS = 2500;
/** Streamed text is painted at most this often, so a fast model cannot flood React with renders. */
const FLUSH_INTERVAL_MS = 40;

const sessions = new Map<string, ChatSession>();
const sessionListeners = new Map<string, Set<() => void>>();
const controllers = new Map<string, AbortController>();
const historyLoads = new Map<string, AbortController>();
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

function cancelHistoryLoad(conversationId: string): void {
  historyLoads.get(conversationId)?.abort();
  historyLoads.delete(conversationId);
}

export async function loadConversation(conversationId: string, force = false): Promise<void> {
  const session = getSession(conversationId);
  if (session.loading || session.stream || (session.loaded && !force)) return;
  const controller = new AbortController();
  historyLoads.set(conversationId, controller);
  setSession(conversationId, { loading: true, loadError: null });
  try {
    const { messages } = await api.getConversation(conversationId, controller.signal);
    // A newer turn owns the history even if it has already finished streaming.
    if (historyLoads.get(conversationId) !== controller) return;
    setSession(conversationId, {
      messages: messages.filter((message) => message.role !== "system"),
      loaded: true,
      loading: false,
    });
  } catch (error) {
    if (historyLoads.get(conversationId) !== controller) return;
    setSession(conversationId, {
      loading: false,
      loadError: errorMessage(error, "This conversation couldn't be opened."),
    });
  } finally {
    if (historyLoads.get(conversationId) === controller) historyLoads.delete(conversationId);
  }
}

/** Marks a brand-new conversation as loaded, so the first message does not wait on a fetch. */
export function primeConversation(conversationId: string): void {
  cancelHistoryLoad(conversationId);
  setSession(conversationId, { messages: [], loaded: true, loading: false, loadError: null });
}

export function forgetConversation(conversationId: string): void {
  cancelHistoryLoad(conversationId);
  controllers.get(conversationId)?.abort();
  controllers.delete(conversationId);
  pendingText.delete(conversationId);
  if (sessions.has(conversationId)) {
    setSession(conversationId, { ...EMPTY_SESSION });
    sessions.delete(conversationId);
  }
}

// ─────────────────────────────────── Sending ───────────────────────────────────

/**
 * The saved copy of a sent message comes back without its pictures, to keep the reply stream light.
 * They are put back from what was sent, so the thumbnails stay and "Try again" still carries them.
 */
function withPictures(saved: ChatMessage, sent: readonly ChatAttachment[] | null | undefined): ChatMessage {
  const files = saved.attachments;
  if (!sent || !files?.some((file) => file.kind === "image" && !file.dataUrl)) return saved;
  const attachments = files.map((file, index) => {
    if (file.kind !== "image" || file.dataUrl) return file;
    const original =
      sent[index]?.name === file.name ? sent[index] : sent.find((entry) => entry.name === file.name && entry.dataUrl);
    return original?.dataUrl ? { ...file, dataUrl: original.dataUrl } : file;
  });
  return { ...saved, attachments };
}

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

export function sendMessage(conversationId: string, content: string, options: SendOptions = {}): Promise<void> {
  return deliver(conversationId, content, options, null);
}

/**
 * Sends one turn. `fromQueue` is the waiting message this turn carries, when there is one: it stays
 * in the queue until the server takes it, and goes back to waiting if the server never does.
 */
async function deliver(
  conversationId: string,
  content: string,
  options: SendOptions,
  fromQueue: QueuedMessage | null,
): Promise<void> {
  const session = getSession(conversationId);
  if (session.stream) return;

  cancelHistoryLoad(conversationId);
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
    loading: false,
    loadError: null,
    error: null,
    failedEdit: null,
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
      pendingApprovals: [],
      subagents: [],
      compaction: null,
      planSteps: [],
      pendingClarify: null,
      memoryEvents: [],
      stopping: false,
    },
  });

  // Written from the stream callback, so kept on an object the compiler does not narrow.
  let acknowledged = false;
  /** The waiting message, for as long as it is unknown whether the server has it. */
  const pending: { entry: QueuedMessage | null } = { entry: fromQueue };
  // The server has the message now, so its place in the queue is given up.
  const arrived = () => {
    if (controllers.get(conversationId) !== controller) return;
    const { entry } = pending;
    if (!entry) return;
    pending.entry = null;
    if (getSession(conversationId).queued === entry) setSession(conversationId, { queued: null });
  };
  const outcome: { finished: boolean; stopped: boolean; failure: string | null } = {
    finished: false,
    stopped: false,
    failure: null,
  };

  const handle = (event: ChatStreamEvent) => {
    if (controllers.get(conversationId) !== controller) return;
    switch (event.type) {
      case "user_message": {
        acknowledged = true;
        arrived();
        const current = getSession(conversationId).messages;
        let index = current.findLastIndex(
          (message) =>
            message.role === "user" && (isLocalMessage(message) || message.id === event.message.id),
        );
        // A regenerated turn reuses the last question, so it replaces that one and adds nothing.
        if (index === -1 && (options.regenerate || editMessageId)) {
          index = current.findLastIndex((message) => message.role === "user");
        }
        const sent = options.attachments ?? (index === -1 ? undefined : current[index]?.attachments);
        const next = [...(index === -1 ? current : current.slice(0, index)), withPictures(event.message, sent)];
        setSession(conversationId, { messages: next });
        // The server has taken the turn, so any reply it replaces is gone for good.
        keepReplacedMemory(conversationId);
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
      case "approval_required": {
        const current = getSession(conversationId).stream;
        if (current && event.approval?.id) {
          patchStream(conversationId, {
            pendingApprovals: [
              ...current.pendingApprovals.filter((entry) => entry.id !== event.approval.id),
              event.approval,
            ],
          });
        }
        break;
      }
      case "approval_resolved":
        dropApproval(conversationId, event.approvalId);
        break;
      case "subagent_update": {
        const current = getSession(conversationId).stream;
        const update = event.subagent;
        if (current && update?.id) {
          const known = current.subagents.some((entry) => entry.id === update.id);
          patchStream(conversationId, {
            subagents: known
              ? current.subagents.map((entry) => (entry.id === update.id ? { ...entry, ...update } : entry))
              : [...current.subagents, update],
          });
        }
        break;
      }
      case "preview_updated":
        // Kept on the conversation, not the turn, so the Browser tab still shows it afterwards.
        if (event.snapshot) {
          setSession(conversationId, { preview: event.snapshot });
          rememberPreview(event.snapshot);
        }
        break;
      case "context_compacted":
        if (Number.isFinite(event.summarizedMessages) && event.summarizedMessages > 0) {
          patchStream(conversationId, {
            compaction: {
              summarizedMessages: event.summarizedMessages,
              summaryPreview: typeof event.summaryPreview === "string" ? event.summaryPreview : "",
            },
          });
        }
        break;
      case "plan_updated":
        // Each report is the whole plan as it now stands, so it replaces the last one.
        patchStream(conversationId, { planSteps: readPlanSteps(event.steps) });
        break;
      case "clarify_required":
        if (event.request?.id && typeof event.request.question === "string") {
          patchStream(conversationId, {
            pendingClarify: {
              ...event.request,
              options: Array.isArray(event.request.options)
                ? event.request.options.filter((option) => typeof option?.label === "string" && option.label.trim())
                : [],
            },
          });
        }
        break;
      case "clarify_resolved":
        dropClarify(conversationId, event.requestId);
        break;
      case "memory_updated": {
        const current = getSession(conversationId).stream;
        if (current && event.entry?.id && typeof event.entry.content === "string") {
          patchStream(conversationId, {
            memoryEvents: [
              ...current.memoryEvents,
              {
                eventId: newMemoryEventId(),
                action: event.action === "patch" || event.action === "remove" ? event.action : "add",
                entry: event.entry,
                ...(typeof event.previousContent === "string" ? { previousContent: event.previousContent } : {}),
              },
            ],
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
        arrived();
        outcome.finished = true;
        const finished = getSession(conversationId);
        // Read before the stream is put away: a stopped turn must never set off the queued message.
        outcome.stopped = Boolean(finished.stream?.stopping) || Boolean(event.message.aborted);
        const painted = finished.stream?.images ?? [];
        // The saved reply normally lists its pictures. If it does not, keep the ones just shown.
        const message =
          painted.length > 0 && !event.message.images?.length
            ? { ...event.message, images: painted }
            : event.message;
        const notes = finished.stream ? turnNotesOf(finished.stream) : null;
        setSession(conversationId, {
          messages: [...finished.messages, message],
          stream: null,
          ...(notes ? { turnNotes: { ...finished.turnNotes, [message.id]: notes } } : {}),
        });
        keepReplacedMemory(conversationId);
        break;
      }
      case "error":
        outcome.failure = asText(event.error, REPLY_FAILED);
        // A reply that failed is no longer waiting on an answer.
        patchStream(conversationId, { pendingClarify: null });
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
        clientMessageId: fromQueue?.clientMessageId,
      },
      handle,
      controller.signal,
      arrived,
    );
  } catch (error) {
    if (!isAbortError(error) && !controller.signal.aborted) {
      outcome.failure = errorMessage(error, REPLY_FAILED);
    }
  }

  // A forgotten turn may finish aborting after another turn has begun in this chat.
  if (controllers.get(conversationId) !== controller) return;
  controllers.delete(conversationId);

  if (!outcome.finished) {
    // The stream closed without a final message: it was stopped, it failed, or the link dropped.
    flushText(conversationId);
    const current = getSession(conversationId);
    if (current.stream) {
      const stopped = current.stream.stopping || controller.signal.aborted;
      const partial = partialReply(conversationId, current.stream);
      // A waiting message the server never took goes back to waiting, with the reason beside it.
      // Its copy in the conversation comes away again, so it is not shown as sent when it was not.
      const unsent = pending.entry && current.queued === pending.entry ? pending.entry : null;
      pending.entry = null;
      // What the reply remembered before it ended is already saved, so its chips outlive the reply.
      const remembered = current.stream.memoryEvents;
      setSession(conversationId, {
        messages: unsent || (!acknowledged && (options.regenerate || editMessageId)) ? session.messages :
          partial ? [...current.messages, partial] : current.messages,
        stream: null,
        error: unsent ? null : (outcome.failure ?? (stopped || partial ? null : REPLY_FAILED)),
        // Stopping an edit is a choice; only one that failed is kept for another try.
        failedEdit: editMessageId && !acknowledged && !stopped ? { messageId: editMessageId, text: content } : null,
        ...(unsent
          ? { queued: { ...unsent, sending: false, error: stopped ? null : (outcome.failure ?? REPLY_FAILED) } }
          : {}),
        ...(remembered.length > 0 ? { strandedMemory: [...current.strandedMemory, ...remembered] } : {}),
      });
      void reconcile(conversationId);
    }
  }

  options.hooks?.onSettled?.(conversationId);

  // Only a reply that finished on its own carries on to the queued message. After a stop, a
  // failure or a dropped link it stays where it is, for the person to send, edit or cancel.
  if (outcome.finished && !outcome.stopped && !outcome.failure && getSession(conversationId).queued) {
    // A task of its own, so the finished reply is on screen before the next question goes out.
    window.setTimeout(() => sendQueued(conversationId), 0);
  }
}

function turnNotesOf(stream: StreamState): TurnNotes | null {
  if (
    stream.subagents.length === 0 &&
    !stream.compaction &&
    stream.planSteps.length === 0 &&
    stream.memoryEvents.length === 0
  ) {
    return null;
  }
  // A helper still marked as running when the reply ended did not report back. It is not left spinning.
  const subagents = stream.subagents.map((entry) =>
    entry.status === "running" ? { ...entry, status: "done" as const } : entry,
  );
  return {
    subagents,
    compaction: stream.compaction,
    planSteps: stream.planSteps,
    memoryEvents: stream.memoryEvents,
  };
}

const PLAN_STATUSES: ReadonlySet<string> = new Set(["pending", "in_progress", "done", "skipped"]);

/** The plan as the server sent it, without anything that could not be shown as a step. */
function readPlanSteps(value: unknown): PlanStep[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry: unknown, index) => {
    if (!entry || typeof entry !== "object") return [];
    const step = entry as Partial<PlanStep>;
    if (typeof step.label !== "string" || !step.label.trim()) return [];
    return [
      {
        id: typeof step.id === "string" && step.id ? step.id : `step-${index + 1}`,
        label: step.label.trim(),
        status: typeof step.status === "string" && PLAN_STATUSES.has(step.status) ? step.status : "pending",
      },
    ];
  });
}

// ─────────────────────────────────── Queue ───────────────────────────────────

let clientMessageCounter = 0;

/**
 * A name for one message that no other message will share. Shaped like a UUID wherever it is made,
 * including in a window that offers no random source of its own.
 */
export function newClientMessageId(): string {
  const source = globalThis.crypto as Crypto | undefined;
  if (typeof source?.randomUUID === "function") return source.randomUUID();
  const bytes = new Uint8Array(16);
  if (typeof source?.getRandomValues === "function") {
    source.getRandomValues(bytes);
  } else {
    // No random source at all: the time, a count and Math.random still keep two messages apart.
    clientMessageCounter += 1;
    const seed = `${Date.now().toString(16)}${clientMessageCounter.toString(16)}`;
    for (let index = 0; index < bytes.length; index += 1) {
      bytes[index] = (Math.floor(Math.random() * 256) ^ seed.charCodeAt(index % seed.length)) & 0xff;
    }
  }
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const cannotJoin = () => "can't join the message that is already waiting. Edit or cancel that one first";
const cannotFit = () => "can't go in this message. Remove a file and send it again";

/**
 * Holds a message until the reply in progress finishes. A second message joins the one already
 * waiting, so nothing typed is lost. When the two cannot be joined, or the files would not fit in
 * one message, nothing changes and the reason comes back for the person to read.
 */
export function queueMessage(conversationId: string, content: string, options: SendOptions = {}): QueueResult {
  const { queued } = getSession(conversationId);
  if (queued?.sending) {
    return { queued: false, reason: "Your last message is still on its way. Send this one in a moment." };
  }
  // Once a message has been tried, the server may already hold it under its name. Adding to it
  // now would send different words under that name, and the server would keep the old ones.
  if (queued?.attempted) {
    return {
      queued: false,
      reason: "A message that didn't send is still waiting. Send it again, edit it or cancel it first.",
    };
  }
  if (queued && (queued.options.mode ?? null) !== (options.mode ?? null)) {
    return { queued: false, reason: "Another message is already waiting. Edit or cancel it first." };
  }
  // Checked whole, files and picture sizes alike, so what waits is always something the server takes.
  const merged = mergeAttachments(queued?.attachments ?? [], options.attachments ?? []);
  const [problem] = mergeProblems(merged, queued ? cannotJoin : cannotFit);
  if (problem) return { queued: false, reason: problem };
  const attachments = merged.attachments;
  setSession(conversationId, {
    queued: {
      content: [queued?.content ?? "", content].filter((part) => part.trim()).join("\n\n"),
      attachments,
      // The newest choice of model and hooks wins. Everything else was checked to match.
      options: { ...queued?.options, ...options, attachments },
      // Nothing has been sent yet, so the message that grows keeps the name it began with.
      clientMessageId: queued?.clientMessageId ?? newClientMessageId(),
    },
  });
  return { queued: true };
}

/**
 * Takes the waiting message out of the queue, for example to edit it or to drop it. A message
 * already on its way stays put: it may have arrived, and taking it back would send it twice.
 */
export function takeQueued(conversationId: string): QueuedMessage | null {
  const { queued } = getSession(conversationId);
  if (!queued || queued.sending) return null;
  setSession(conversationId, { queued: null });
  return queued;
}

/**
 * Sends the waiting message now. Does nothing while a reply is still being written. The message
 * keeps its place in the queue until the server takes it, so a send that fails loses nothing.
 */
export function sendQueued(conversationId: string): void {
  const session = getSession(conversationId);
  const waiting = session.queued;
  if (!waiting || waiting.sending || session.stream) return;
  // The same name on every try, so a message the server took before the link dropped stays single.
  const entry: QueuedMessage = { ...waiting, sending: true, error: null, attempted: true };
  setSession(conversationId, { queued: entry });
  void deliver(conversationId, entry.content, entry.options, entry);
}

// ────────────────────────────────── Approvals ──────────────────────────────────

export type ApprovalDecision = "allow" | "allow_session" | "deny";

/** The only requests that may be allowed for the rest of a chat. Everything else is asked each time. */
const SESSION_GRANT_TOOLS: ReadonlySet<string> = new Set(["workspace_write_file"]);

/**
 * The answers a request may be given. Only writing a file in the chat's folder can be allowed for
 * the rest of the chat. Commands, saving to memory, searching past chats, and anything that could
 * do lasting damage are allowed one time or not at all.
 */
export function approvalDecisions(
  approval: Pick<ToolApprovalRequest, "highRisk" | "toolName">,
): ApprovalDecision[] {
  return approval.highRisk !== true && SESSION_GRANT_TOOLS.has(approval.toolName)
    ? ["allow", "allow_session", "deny"]
    : ["allow", "deny"];
}

/** Why a request deserves a second look, in plain words. Null for an ordinary one. */
export function highRiskNote(approval: Pick<ToolApprovalRequest, "highRisk" | "highRiskReason">): string | null {
  if (approval.highRisk !== true) return null;
  return approval.highRiskReason?.trim() || "High-risk command";
}

function dropApproval(conversationId: string, approvalId: string): void {
  const { stream } = getSession(conversationId);
  if (!stream || !stream.pendingApprovals.some((entry) => entry.id === approvalId)) return;
  patchStream(conversationId, {
    pendingApprovals: stream.pendingApprovals.filter((entry) => entry.id !== approvalId),
  });
}

/** Answers a tool's request to run. The card goes away once the server has the answer. */
export async function resolveApproval(
  conversationId: string,
  approvalId: string,
  decision: ApprovalDecision,
): Promise<void> {
  const approval = getSession(conversationId).stream?.pendingApprovals.find((entry) => entry.id === approvalId);
  // Whatever was clicked, "for this chat" is only sent for a request known to offer it. Any other
  // request, and one this side no longer holds, is allowed this one time.
  const offered: ApprovalDecision[] = approval ? approvalDecisions(approval) : ["allow", "deny"];
  const answer = offered.includes(decision) ? decision : "allow";
  await api.resolveApproval(conversationId, approvalId, answer);
  dropApproval(conversationId, approvalId);
}

// ───────────────────────────── Clarifying questions ─────────────────────────────

function dropClarify(conversationId: string, requestId: string): void {
  const { stream } = getSession(conversationId);
  if (stream?.pendingClarify?.id === requestId) patchStream(conversationId, { pendingClarify: null });
}

/** Answers a question the reply stopped to ask. The card goes away once the server has the answer. */
export async function answerClarification(conversationId: string, requestId: string, answer: string): Promise<void> {
  await api.answerClarification(conversationId, requestId, answer);
  dropClarify(conversationId, requestId);
}

// ──────────────────────────────────── Memory ────────────────────────────────────

let memoryEventCounter = 0;
const newMemoryEventId = () => `memory-${Date.now().toString(36)}-${(memoryEventCounter += 1)}`;

/** A change that can still be taken back: not undone already, and not overtaken by a newer edit. */
const stillStands = (event: MemoryEvent) => !event.undone && !event.conflict;

/** Finds one change by its own name: in the reply being written, behind a finished one, or stranded. */
function findMemoryEvent(session: ChatSession, eventId: string): MemoryEvent | undefined {
  const match = (event: MemoryEvent) => event.eventId === eventId;
  const live = session.stream?.memoryEvents.find(match);
  if (live) return live;
  for (const notes of Object.values(session.turnNotes)) {
    const found = notes.memoryEvents.find(match);
    if (found) return found;
  }
  return session.strandedMemory.find(match);
}

/** Marks one change, wherever it is now kept. Everything else keeps what it was already showing. */
function markMemoryEvent(conversationId: string, eventId: string, mark: Pick<MemoryEvent, "undone" | "conflict">): void {
  const session = getSession(conversationId);
  const has = (events: readonly MemoryEvent[]) => events.some((event) => event.eventId === eventId);
  const revise = (events: readonly MemoryEvent[]) =>
    events.map((event) => (event.eventId === eventId ? { ...event, ...mark } : event));
  if (session.stream && has(session.stream.memoryEvents)) {
    patchStream(conversationId, { memoryEvents: revise(session.stream.memoryEvents) });
    return;
  }
  for (const [messageId, notes] of Object.entries(session.turnNotes)) {
    if (!has(notes.memoryEvents)) continue;
    setSession(conversationId, {
      turnNotes: { ...session.turnNotes, [messageId]: { ...notes, memoryEvents: revise(notes.memoryEvents) } },
    });
    return;
  }
  if (has(session.strandedMemory)) setSession(conversationId, { strandedMemory: revise(session.strandedMemory) });
}

/**
 * A reply that was regenerated or edited away takes its notes with it, but what it remembered is
 * still saved. Its standing changes move under the conversation, so they can still be taken back.
 */
function keepReplacedMemory(conversationId: string): void {
  const session = getSession(conversationId);
  const shown = new Set(session.messages.map((message) => message.id));
  const gone = Object.keys(session.turnNotes).filter((messageId) => !shown.has(messageId));
  if (gone.length === 0) return;
  const turnNotes = { ...session.turnNotes };
  const kept: MemoryEvent[] = [];
  for (const messageId of gone) {
    kept.push(...(turnNotes[messageId]?.memoryEvents.filter(stillStands) ?? []));
    delete turnNotes[messageId];
  }
  setSession(conversationId, {
    turnNotes,
    ...(kept.length > 0 ? { strandedMemory: [...session.strandedMemory, ...kept] } : {}),
  });
}

/**
 * Whether an entry is no longer as a change left it. Asked only after the server has refused a
 * rewrite, which it also does when the old words are already remembered somewhere else. Null when
 * memory cannot be read, so nothing is concluded from a guess.
 */
async function memoryMovedOn(entry: MemoryEntry): Promise<boolean | null> {
  try {
    const memory = await api.getMemory();
    const current = [...memory.preferences, ...memory.notes].find((item) => item.id === entry.id);
    return !current || current.updatedAt !== entry.updatedAt;
  } catch {
    return null;
  }
}

/**
 * Takes back one thing a reply chose to remember. A new entry is removed, a rewritten one gets its
 * old words back, and a forgotten one is remembered again. The server only goes ahead when the
 * entry is still as that change left it. If it was edited since, in Settings or by a later reply,
 * nothing is overwritten: the chip is marked and "conflict" comes back.
 */
export async function undoMemoryUpdate(conversationId: string, eventId: string): Promise<MemoryUndoResult> {
  const target = findMemoryEvent(getSession(conversationId), eventId);
  if (!target) throw new Error("That can't be undone from here.");
  if (target.undone) return "undone";
  if (target.conflict) return "conflict";
  const { entry, action, previousContent } = target;
  const expectedUpdatedAt = Number.isFinite(entry.updatedAt) ? entry.updatedAt : undefined;
  try {
    if (action === "add") {
      try {
        await api.deleteMemory(entry.id, expectedUpdatedAt);
      } catch (error) {
        // Already gone, for example removed in Settings. That is what undoing asked for.
        if (!(error instanceof ApiError) || error.status !== 404) throw error;
      }
    } else if (action === "patch") {
      if (typeof previousContent !== "string") throw new Error("There's no earlier wording to go back to.");
      await api.updateMemory(entry.id, previousContent, expectedUpdatedAt);
    } else {
      await api.addMemory(entry.category, previousContent ?? entry.content);
    }
  } catch (error) {
    const refused = error instanceof ApiError && error.status === 409 && expectedUpdatedAt !== undefined;
    // Changed since this reply touched it. The newer words win, and the chip says so. Removing is
    // only ever refused for that reason. A rewrite is checked first, so that a refusal for some
    // other reason is passed on in the server's words and the chip keeps its Undo.
    if (refused && (action === "add" || (action === "patch" && (await memoryMovedOn(entry)) === true))) {
      markMemoryEvent(conversationId, eventId, { conflict: true });
      return "conflict";
    }
    throw error;
  }
  // The chip may have moved while the request was away, so it is found again by its name.
  markMemoryEvent(conversationId, eventId, { undone: true });
  return "undone";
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
      keepReplacedMemory(conversationId);
    }
  } catch {
    // The local copy stays on screen. It is refreshed the next time the conversation opens.
  }
}

export function stopGeneration(conversationId: string): void {
  const { stream } = getSession(conversationId);
  if (!stream || stream.stopping) return;
  // A stopped reply is no longer waiting on an answer.
  patchStream(conversationId, { stopping: true, pendingClarify: null });
  const controller = controllers.get(conversationId);
  void api.stopConversation(conversationId).catch(() => controller?.abort());
  // The server normally ends the stream with `done`. If it does not, close it from here.
  window.setTimeout(() => {
    if (controllers.get(conversationId) === controller) controller?.abort();
  }, STOP_GRACE_MS);
}

export function dismissError(conversationId: string): void {
  if (getSession(conversationId).error) setSession(conversationId, { error: null, failedEdit: null });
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
