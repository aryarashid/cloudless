import type {
  BrowserPreviewSnapshot,
  ChatAttachment,
  ChatMessage,
  ChatStreamEvent,
  ClarifyQuestionRequest,
  GeneratedImage,
  LiveRunSnapshot,
  MemoryEntry,
  PendingSteer,
  PlanStep,
  QueuedFollowUp,
  RunCheck,
  RunFileChange,
  RunRecord,
  RunStatus,
  RunToolEvent,
  SteerDelivery,
  SubagentUpdate,
  ToolApprovalDecision,
  ToolApprovalRequest,
  ToolGroup,
  UseWorkflowStep,
  WebSource,
} from "@cloudless/shared";
import { useSyncExternalStore } from "react";

import { api, ApiError, isAbortError, readActivity } from "./api";
import { mergeAttachments, mergeProblems } from "./attachments";
import { readWorkflowStep } from "./foundWorkflows";
import { rememberPreview } from "./preview";
import { countSteps, isWorkflowLine, stepTotal, undoTokensNewestFirst, usedFoundWorkflow } from "./runActivity";
import { showError } from "./toast";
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
  /** When this side first heard of the step. */
  startedAt?: number;
  /** How long a long step has been running, as the server last reported it. */
  elapsedMs?: number;
  /** The last lines a long command printed, as the server last reported them. */
  tail?: string;
  /** Only on the line that says a workflow is in use: which one, and where it came from. */
  workflow?: UseWorkflowStep;
  /** Web pages found or read by this step. */
  sources?: WebSource[];
  /** Number of pages whose bodies were read during a search step. */
  pagesRead?: number;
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
  /** Set while the wait is a one-time download for the model (what it needs to see pictures). */
  loadingDownload?: { receivedBytes: number; totalBytes: number } | null;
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
  /** The server's name for this turn's record, once it has said. */
  runId?: string | null;
  /** The turn's record as the server finished it, when that came before the saved reply. */
  run?: RunRecord | null;
  /** Mid-turn steering notes waiting for the current step to finish before pivoting. */
  pendingSteers?: PendingSteer[];
  /** Highest SSE sequence number received for this live run (for gapless reconnect). */
  lastSeq?: number;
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

/**
 * What went on behind a finished reply. Built live while the reply streams, and rebuilt from the
 * server's run records when a conversation opens, so it survives a reload or a restart. The run
 * fields are absent for a reply from before run records existed.
 */
export interface TurnNotes {
  subagents: SubagentUpdate[];
  compaction: ContextCompaction | null;
  planSteps: PlanStep[];
  memoryEvents: MemoryEvent[];
  /** The steps the reply took, oldest first. The record keeps the newest ones only. */
  tools?: RunToolEvent[];
  /** Every step the reply took, including any the record no longer lists. */
  toolCount?: number;
  /** Files the reply created or changed, in the order it first touched them. */
  files?: RunFileChange[];
  /** The last command the reply ran, with its real outcome. */
  lastCheck?: RunCheck | null;
  /** How the turn ended, when the server recorded it. */
  status?: RunStatus;
  /** Why the turn failed, in the server's words. Null when it did not fail or no reason was saved. */
  error?: string | null;
  /** The turn stopped at its step budget with work left. */
  budgetReached?: boolean;
  runId?: string;
  /** The reply's file changes were taken back (or found to be past undoing). */
  filesUndone?: boolean;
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
  /**
   * The question of a picture request that failed before a picture was saved, kept beside `error`.
   * "Try again" paints again while that question is still the last message, even though the
   * cut-off note (`orphanRun`) went when the failed try began.
   */
  failedImage: string | null;
  /**
   * The cut-off run a picture retry named (`expectedRunId`), when that retry failed before the
   * server took it. Kept beside `failedImage`, so Try again names the same run and a window that
   * fell behind still cannot replace a newer turn.
   */
  failedRunGuard: string | null;
  /** Waiting for the reply in progress to finish. Held, not sent, after a stop or a failure. */
  queued: QueuedMessage | null;
  /** Durable server-backed follow-ups waiting to run automatically after the current reply finishes. */
  serverQueue?: readonly QueuedFollowUp[];
  /** The built-in browser as the assistant last left it. */
  preview: BrowserPreviewSnapshot | null;
  /** Helpers and summaries behind finished replies, by message id. */
  turnNotes: Readonly<Record<string, TurnNotes>>;
  /**
   * Memory changes whose reply is not there to carry them: it was stopped, it failed, or it was
   * replaced. The changes themselves still stand, so their chips stay under the conversation.
   */
  strandedMemory: readonly MemoryEvent[];
  /**
   * The latest turn, when it ended without a saved reply because the app or window closed (or it
   * paused before writing anything), shown under the last question with a way to carry on. Also a
   * turn that failed before anything was saved, found when the chat opens: it is shown under its
   * question with a way to ask again.
   */
  orphanRun: RunRecord | null;
  /**
   * A workflow found on this computer has been used in this chat. Links in it ask before they
   * open. Once set it stays set.
   */
  foundWorkflowUsed: boolean;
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
  failedImage: null,
  failedRunGuard: null,
  queued: null,
  serverQueue: [],
  preview: null,
  turnNotes: {},
  strandedMemory: [],
  orphanRun: null,
  foundWorkflowUsed: false,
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
/** Reads of what each reply did. Kept apart from history loads, because a new turn does not make them stale. */
const activityLoads = new Map<string, AbortController>();
/** Turns started per conversation, so a read can tell whether a turn began while it was away. */
const turnCounts = new Map<string, number>();
const pendingText = new Map<string, { content: string; reasoning: string }>();
const flushTimers = new Map<string, number>();

const streamingListeners = new Set<() => void>();
const serverActiveIds = new Set<string>();
const streamGenerations = new Map<string, number>();
const pendingAutoAttach = new Map<string, { hooks?: SendHooks; afterController: AbortController }>();
const reattachRetries = new Map<string, number>();
const MAX_REATTACH_RETRIES = 5;
const REATTACH_RETRY_DELAY_MS = 500;
let streamingSnapshot = "";

function nextStreamGeneration(conversationId: string): number {
  const next = (streamGenerations.get(conversationId) ?? 0) + 1;
  streamGenerations.set(conversationId, next);
  return next;
}

function refreshStreamingSnapshot(): void {
  const active = new Set<string>(serverActiveIds);
  for (const [key, session] of sessions) {
    if (session.stream !== null) active.add(key);
  }
  const next = [...active].sort().join("\n");
  if (next === streamingSnapshot) return;
  streamingSnapshot = next;
  for (const listener of streamingListeners) listener();
}

/**
 * Attaches to a newly started server run when idle, or defers one attach until the *preceding*
 * local stream finishes draining. If `/api/events` already started attaching a newer stream while
 * the HTTP request was in flight (`streamGenBefore` advanced), does nothing so a failing new run
 * never triggers a redundant 204 reattach that clears its error banner.
 */
function scheduleAutoAttach(
  conversationId: string,
  options: { hooks?: SendHooks; streamGenBefore: number; controllerBefore: AbortController | null },
): void {
  const streamGenNow = streamGenerations.get(conversationId) ?? 0;
  if (streamGenNow !== options.streamGenBefore) return;
  const session = getSession(conversationId);
  const currentController = controllers.get(conversationId) ?? null;
  if (!session.stream && !currentController) {
    pendingAutoAttach.delete(conversationId);
    void attachToLiveStream(conversationId, null, options.hooks);
    return;
  }
  if (options.controllerBefore && currentController === options.controllerBefore) {
    pendingAutoAttach.set(conversationId, {
      hooks: options.hooks,
      afterController: options.controllerBefore,
    });
  }
}

/** Reattaches to a server-active run if the previous stream just closed while a follow-up started. */
function maybeAttachPendingServerRun(
  conversationId: string,
  hooks?: SendHooks,
  completedController?: AbortController,
): void {
  const pending = pendingAutoAttach.get(conversationId);
  const matchesCompleted = Boolean(pending && (!completedController || pending.afterController === completedController));
  if (!serverActiveIds.has(conversationId) && !matchesCompleted) return;
  window.setTimeout(() => {
    const currentPending = pendingAutoAttach.get(conversationId);
    const hasPending = Boolean(
      currentPending && (!completedController || currentPending.afterController === completedController),
    );
    const attachHooks = hasPending ? (currentPending?.hooks ?? hooks) : hooks;
    if (hasPending) pendingAutoAttach.delete(conversationId);
    const session = sessions.get(conversationId);
    if (
      session &&
      (hasPending || (serverActiveIds.has(conversationId) && session.loaded)) &&
      !session.stream &&
      !controllers.has(conversationId)
    ) {
      void attachToLiveStream(conversationId, null, attachHooks);
    }
  }, 0);
}

/** Updates server-reported live run status (from `/api/events` `conversation_run_state`). */
export function setConversationRunActive(conversationId: string, active: boolean): void {
  const had = serverActiveIds.has(conversationId);
  if (active) serverActiveIds.add(conversationId);
  else serverActiveIds.delete(conversationId);
  if (had !== active) refreshStreamingSnapshot();
  // If this conversation is already loaded and a background/server-drained turn just started, reattach cleanly.
  const session = sessions.get(conversationId);
  if (active) {
    if (session?.loaded && !session.stream && !controllers.has(conversationId)) {
      void attachToLiveStream(conversationId);
    }
  } else if (had && session?.loaded && !session.stream && !controllers.has(conversationId)) {
    // Run finished on the server while no local stream was attached (e.g. after a disconnect): load the saved reply.
    reattachRetries.delete(conversationId);
    void reconcile(conversationId);
  }
}

/**
 * Replaces the known server-active run set with an authoritative snapshot sent when `/api/events`
 * connects or reconnects, clearing any runs that finished while disconnected.
 */
export function reconcileActiveServerRuns(activeConversationIds: readonly string[]): void {
  const next = new Set(activeConversationIds.filter((id) => typeof id === "string" && id.length > 0));
  const removed: string[] = [];
  for (const id of serverActiveIds) {
    if (!next.has(id)) removed.push(id);
  }
  let changed = removed.length > 0 || next.size !== serverActiveIds.size;
  if (!changed) {
    for (const id of next) {
      if (!serverActiveIds.has(id)) {
        changed = true;
        break;
      }
    }
  }
  serverActiveIds.clear();
  for (const id of next) serverActiveIds.add(id);
  if (changed) refreshStreamingSnapshot();
  for (const id of next) {
    const session = sessions.get(id);
    if (session?.loaded && !session.stream && !controllers.has(id)) {
      void attachToLiveStream(id);
    }
  }
  for (const id of removed) {
    const session = sessions.get(id);
    if (session?.loaded && !session.stream && !controllers.has(id)) {
      reattachRetries.delete(id);
      void reconcile(id);
    }
  }
}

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
    refreshStreamingSnapshot();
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
    loadingDownload: null,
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

function resetContent(conversationId: string, content: string): void {
  const pending = pendingText.get(conversationId);
  if (pending) {
    pending.content = "";
    if (!pending.reasoning) {
      pendingText.delete(conversationId);
      const timer = flushTimers.get(conversationId);
      if (timer !== undefined) {
        window.clearTimeout(timer);
        flushTimers.delete(conversationId);
      }
    }
  }
  const { stream } = getSession(conversationId);
  if (!stream) return;
  const nextPhase: StreamPhase =
    !content && stream.phase === "writing"
      ? stream.toolEvents.some((entry) => entry.status === "running")
        ? "tooling"
        : "sending"
      : stream.phase;
  setSession(conversationId, { stream: { ...stream, content, phase: nextPhase } });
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
  // Read alongside the history, and laid beside it only once the messages are in.
  const activity = startActivityLoad(conversationId, { orphans: true });
  try {
    const { conversation, messages, live, queued } = await api.getConversation(conversationId, controller.signal);
    // A newer turn owns the history even if it has already finished streaming.
    if (historyLoads.get(conversationId) !== controller) {
      activity.cancel();
      return;
    }
    const visible = messages.filter((message) => message.role !== "system");
    const serverQueue = Array.isArray(queued) ? queued : [];
    setSession(conversationId, {
      messages: visible,
      loaded: true,
      loading: false,
      serverQueue,
      failedRunGuard: guardAfterReload(getSession(conversationId), visible),
      // An older server sends no chat details. A mark already here is kept either way.
      foundWorkflowUsed: getSession(conversationId).foundWorkflowUsed || conversation?.foundWorkflowUsed === true,
    });
    activity.ready();
    if (live?.active && !getSession(conversationId).stream && !controllers.has(conversationId)) {
      void attachToLiveStream(conversationId, live);
    }
  } catch (error) {
    activity.cancel();
    if (historyLoads.get(conversationId) !== controller) return;
    setSession(conversationId, {
      loading: false,
      loadError: errorMessage(error, "This conversation couldn't be opened."),
    });
  } finally {
    if (historyLoads.get(conversationId) === controller) historyLoads.delete(conversationId);
  }
}

const turnCount = (conversationId: string) => turnCounts.get(conversationId) ?? 0;

/**
 * A kept run guard after the history is read again. It stays while its question is still the last
 * message: another window's reply may not be saved yet, and dropping the guard then would let Try
 * again replace that reply once it is.
 */
function guardAfterReload(session: ChatSession, messages: readonly ChatMessage[]): string | null {
  const last = messages.at(-1);
  return last?.role === "user" && last.id === session.failedImage ? session.failedRunGuard : null;
}

/**
 * Starts reading what each reply did. `ready` lays the notes beside the messages once both are in;
 * `cancel` drops the read. A read is never allowed to replace notes already on screen: those came
 * from a reply that finished in this session, which is newer than anything the read can hold.
 */
function startActivityLoad(conversationId: string, { orphans }: { orphans: boolean }) {
  activityLoads.get(conversationId)?.abort();
  const controller = new AbortController();
  activityLoads.set(conversationId, controller);
  const turnsAtStart = turnCount(conversationId);
  // An older server has no record of runs. The conversation opens the same without them.
  const runs = api.getActivity(conversationId, controller.signal).then(
    (activity) => activity.runs,
    () => null,
  );
  const current = () => activityLoads.get(conversationId) === controller;
  return {
    ready: () => {
      void runs.then((list) => {
        if (!current()) return;
        activityLoads.delete(conversationId);
        if (list) applyRuns(conversationId, list, orphans && turnCount(conversationId) === turnsAtStart);
      });
    },
    cancel: () => {
      if (!current()) return;
      controller.abort();
      activityLoads.delete(conversationId);
    },
  };
}

/** The run that started last. Later in the list wins a tie. */
function latestRun(runs: readonly RunRecord[]): RunRecord | null {
  let latest: RunRecord | null = null;
  for (const run of runs) if (!latest || run.startedAt >= latest.startedAt) latest = run;
  return latest;
}

/**
 * The latest turn, when it ended with nothing saved. A cut-off or paused one can be carried on. A
 * failed one can only be asked again, so it counts only while its question is still the last message.
 */
function orphanOf(latest: RunRecord | null, messages: readonly ChatMessage[]): RunRecord | null {
  if (!latest || latest.messageId !== null) return null;
  if (latest.status === "interrupted" || latest.status === "paused") return latest;
  const last = messages.at(-1);
  return latest.status === "failed" && last?.role === "user" && last.id === latest.userMessageId ? latest : null;
}

/**
 * The latest turn was a picture that was cut off or failed before it was saved, and its question is
 * still the last message, so asking again paints again. Carrying on in words would answer a picture
 * request with text.
 */
export function canRetryImageRun(session: Pick<ChatSession, "orphanRun" | "messages">): boolean {
  const run = session.orphanRun;
  if (!run || run.kind !== "image" || run.messageId !== null) return false;
  if (run.status !== "interrupted" && run.status !== "failed") return false;
  const last = session.messages.at(-1);
  return last?.role === "user" && last.id === run.userMessageId;
}

/**
 * A reply that is a picture and nothing else, so asking again means painting again. A cut-off one is
 * a chat turn that stopped after its tool picture and before any text, so it is asked again in words.
 */
export const isImageReply = (message: ChatMessage | undefined): boolean =>
  message?.role === "assistant" && (message.images?.length ?? 0) > 0 && !message.content.trim() && !message.aborted;

/**
 * Whether an edited question is painted again. The reply under it says so when there is one. A picture
 * that failed or was cut off before it was saved leaves no reply, so the latest turn says what it was.
 */
export function editedQuestionWasImage(
  session: Pick<ChatSession, "messages" | "orphanRun" | "failedImage">,
  question: ChatMessage,
): boolean {
  const index = session.messages.findIndex((message) => message.id === question.id);
  if (index === -1) return false;
  if (isImageReply(session.messages[index + 1])) return true;
  return index === session.messages.length - 1 && (canRetryImageRun(session) || session.failedImage === question.id);
}

/** What asking the last question again sends: its text, and how to send it. */
export interface AskAgainRequest {
  content: string;
  options: Pick<SendOptions, "regenerate" | "attachments" | "mode" | "expectedUserMessageId" | "expectedRunId">;
}

/**
 * How to ask the last question again (Regenerate, or Try again under a failed or cut-off turn).
 * A question the server has is regenerated, naming that question (and, for a cut-off picture, its
 * run), so a window that fell behind another cannot replace a newer turn. A question that never
 * reached the server is simply sent again, files and all. A picture is painted again, not answered
 * in words: after a picture reply, after a picture cut off before it was saved, and after a picture
 * request that failed, in this window or before the chat was opened. A retry of a cut-off picture
 * that failed before the server took it names the same run again, so the guard it failed with still holds.
 */
export function askAgainRequest(
  session: Pick<ChatSession, "messages" | "orphanRun" | "failedImage" | "failedRunGuard">,
  imageAvailable: boolean,
): AskAgainRequest | null {
  const question = session.messages.findLast((message) => message.role === "user");
  if (!question) return null;
  const last = session.messages.at(-1);
  const cutOffImage = canRetryImageRun(session);
  const failedImage = session.failedImage !== null && last?.role === "user" && last.id === session.failedImage;
  const reached = !isLocalMessage(question);
  const runGuard = cutOffImage && session.orphanRun ? session.orphanRun.id : failedImage ? session.failedRunGuard : null;
  return {
    content: question.content,
    options: {
      regenerate: reached,
      attachments: question.attachments ?? undefined,
      mode: imageAvailable && (isImageReply(last) || cutOffImage || failedImage) ? "image" : undefined,
      ...(reached ? { expectedUserMessageId: question.id } : {}),
      ...(reached && runGuard ? { expectedRunId: runGuard } : {}),
    },
  };
}

function applyRuns(conversationId: string, runs: readonly RunRecord[], findOrphan: boolean): void {
  const session = getSession(conversationId);
  const shown = new Set(session.messages.map((message) => message.id));
  let turnNotes = session.turnNotes;
  for (const run of runs) {
    // A run still under way, perhaps in another window, has nothing final to show yet.
    if (!run.messageId || run.status === "running" || !shown.has(run.messageId) || turnNotes[run.messageId]) continue;
    const notes = notesFromRun(run);
    if (!notes) continue;
    if (turnNotes === session.turnNotes) turnNotes = { ...turnNotes };
    (turnNotes as Record<string, TurnNotes>)[run.messageId] = notes;
  }
  const latest = latestRun(runs);
  const patch: Partial<ChatSession> = {};
  if (turnNotes !== session.turnNotes) patch.turnNotes = turnNotes;
  if (findOrphan && !session.stream) {
    const orphan = orphanOf(latest, session.messages);
    if (orphan?.id !== session.orphanRun?.id) patch.orphanRun = orphan;
  }
  if (Object.keys(patch).length > 0) setSession(conversationId, patch);
}

/** A saved step, from one seen live. */
function savedStep(item: ToolActivityItem): RunToolEvent {
  return {
    id: item.id,
    name: item.name,
    label: item.label,
    ...(item.detail ? { detail: item.detail } : {}),
    ...(item.status === "running" ? {} : { ok: item.status === "done" }),
    ...(item.summary ? { summary: item.summary } : {}),
    startedAt: item.startedAt ?? 0,
    ...(item.workflow ? { workflow: item.workflow } : {}),
    ...(item.sources?.length ? { sources: item.sources } : {}),
    ...(item.pagesRead ? { pagesRead: item.pagesRead } : {}),
  };
}

/** Lays a run's record over notes built live. What the reply showed live stays as it was. */
function withRun(notes: TurnNotes, run: RunRecord): TurnNotes {
  // Live steps carry what this side saw; the record may hold more, so the longer list wins.
  const tools = run.tools.length >= (notes.tools?.length ?? 0) ? run.tools : notes.tools;
  return {
    ...notes,
    subagents: notes.subagents.length > 0 ? notes.subagents : settledHelpers(run.subagents),
    compaction: notes.compaction ?? run.compaction,
    planSteps: notes.planSteps.length > 0 ? notes.planSteps : readPlanSteps(run.plan),
    tools,
    toolCount: stepTotal(tools ?? [], Math.max(run.toolCount, notes.toolCount ?? 0)),
    files: run.files,
    lastCheck: run.lastCheck,
    status: run.status,
    error: failureReason(run),
    budgetReached: run.budgetReached === true,
    runId: run.id,
  };
}

/** Why a run failed, when it did and the server saved a reason that can be shown. */
export function failureReason(run: RunRecord): string | null {
  return run.status === "failed" && typeof run.error === "string" && run.error.trim() ? run.error.trim() : null;
}

/** Notes for a reply, rebuilt from its saved run. Null when the run did nothing worth showing. */
function notesFromRun(run: RunRecord): TurnNotes | null {
  const notes = withRun(
    {
      subagents: [],
      compaction: null,
      planSteps: [],
      // Each change gets a name of its own, so its chip can be undone like one seen live.
      memoryEvents: run.memoryEvents.map((event) => ({
        eventId: newMemoryEventId(),
        action: event.action === "patch" || event.action === "remove" ? event.action : "add",
        entry: event.entry,
        ...(typeof event.previousContent === "string" ? { previousContent: event.previousContent } : {}),
      })),
    },
    run,
  );
  return worthNoting(notes) ? notes : null;
}

function worthNoting(notes: TurnNotes): boolean {
  return (
    notes.subagents.length > 0 ||
    notes.compaction !== null ||
    notes.planSteps.length > 0 ||
    notes.memoryEvents.length > 0 ||
    (notes.tools?.length ?? 0) > 0 ||
    (notes.toolCount ?? 0) > 0 ||
    (notes.files?.length ?? 0) > 0 ||
    Boolean(notes.lastCheck) ||
    notes.budgetReached === true ||
    notes.status === "paused" ||
    notes.status === "interrupted" ||
    // Without its note, the saved part of a failed reply would read as one the person stopped.
    notes.status === "failed"
  );
}

/** A helper still marked as running when the reply ended did not report back. It is not left spinning. */
function settledHelpers(helpers: readonly SubagentUpdate[]): SubagentUpdate[] {
  return helpers.map((entry) => (entry.status === "running" ? { ...entry, status: "done" as const } : entry));
}

/** Puts a run's record on the reply it belongs to, once that reply is on screen. */
function attachRun(conversationId: string, messageId: string, run: RunRecord): void {
  const session = getSession(conversationId);
  if (!session.messages.some((message) => message.id === messageId)) return;
  const existing = session.turnNotes[messageId];
  const notes = existing ? withRun(existing, run) : notesFromRun(run);
  if (notes) setSession(conversationId, { turnNotes: { ...session.turnNotes, [messageId]: notes } });
}

/** Marks a brand-new conversation as loaded, so the first message does not wait on a fetch. */
export function primeConversation(conversationId: string): void {
  cancelHistoryLoad(conversationId);
  setSession(conversationId, { messages: [], loaded: true, loading: false, loadError: null });
}

export function forgetConversation(conversationId: string): void {
  cancelHistoryLoad(conversationId);
  activityLoads.get(conversationId)?.abort();
  activityLoads.delete(conversationId);
  turnCounts.delete(conversationId);
  controllers.get(conversationId)?.abort();
  controllers.delete(conversationId);
  const timer = flushTimers.get(conversationId);
  if (timer !== undefined) {
    window.clearTimeout(timer);
    flushTimers.delete(conversationId);
  }
  pendingText.delete(conversationId);
  reattachRetries.delete(conversationId);
  pendingAutoAttach.delete(conversationId);
  streamGenerations.delete(conversationId);
  if (serverActiveIds.delete(conversationId)) refreshStreamingSnapshot();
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

/**
 * The saved message, with the pixels this window already holds for pictures it still carries. Matched
 * by the stored copy's address, never by name: another window may have swapped in a new picture.
 */
function keepStoredPictures(saved: ChatMessage, shown: readonly ChatAttachment[] | null | undefined): ChatMessage {
  const files = saved.attachments;
  if (!shown || !files?.some((file) => file.kind === "image" && !file.dataUrl && file.imageUrl)) return saved;
  const attachments = files.map((file) => {
    if (file.kind !== "image" || file.dataUrl || !file.imageUrl) return file;
    const original = shown.find((entry) => entry.imageUrl === file.imageUrl && entry.dataUrl);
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
    // A finished picture is a whole reply, even if the stream closed before saying so. Only a
    // chat turn reports steps, so a picture that came with one is a chat turn cut off before its text.
    // The line that says a workflow is in use is not a step.
    aborted: stream.images.length === 0 || Boolean(stream.content.trim()) || countSteps(stream.toolEvents) > 0,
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
  /**
   * With `regenerate`: the question this window is asking again. The server refuses when another
   * window has since added a newer one. Sent only with `regenerate`.
   */
  expectedUserMessageId?: string;
  /** With `regenerate`: the cut-off run this window retries. Refused when a newer run exists. */
  expectedRunId?: string;
  /** Rewrite this earlier question. Everything after it is dropped and answered afresh. */
  editMessageId?: string;
  attachments?: ChatAttachment[];
  /** Whether the model thinks before answering. Left out, the server decides. */
  enableThinking?: boolean;
  /** "image" always paints a picture. Left out, the server decides from the wording. */
  mode?: "image";
  /** Workbench tabs opened in this chat (Browser, Device), so the reply can use what they show. */
  surfaceHints?: ToolGroup[];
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
  nextStreamGeneration(conversationId);
  turnCounts.set(conversationId, turnCount(conversationId) + 1);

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
    failedImage: null,
    failedRunGuard: null,
    // A new turn carries on from where the last one stopped, so its note goes.
    orphanRun: null,
    stream: {
      phase: "sending",
      content: "",
      reasoning: "",
      reasoningStartedAt: null,
      reasoningEndedAt: null,
      modelId: options.modelId ?? null,
      loadingModelName: null,
      loadingDownload: null,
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
      runId: null,
      run: null,
      pendingSteers: [],
      lastSeq: 0,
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
  const outcome: { finished: boolean; stopped: boolean; failure: string | null; replyId: string | null } = {
    finished: false,
    stopped: false,
    failure: null,
    // The saved reply, so a run reported after it can still find its place.
    replyId: null,
  };

  const handle = (event: ChatStreamEvent) => {
    if (controllers.get(conversationId) !== controller) return;
    reattachRetries.delete(conversationId);
    if (typeof event.seq === "number" && Number.isFinite(event.seq)) {
      const current = getSession(conversationId).stream;
      if (current && event.seq > (current.lastSeq ?? 0)) {
        patchStream(conversationId, { lastSeq: event.seq });
      }
    }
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
          loadingDownload: event.download ?? null,
          modelId: event.modelId || getSession(conversationId).stream?.modelId || null,
        });
        break;
      case "model_ready":
        if (getSession(conversationId).stream?.phase === "loading_model") {
          patchStream(conversationId, { phase: "sending", loadingModelName: null, loadingDownload: null });
        }
        break;
      case "tool_call": {
        flushText(conversationId);
        const workflow = isWorkflowLine(event) ? readWorkflowStep(event.workflow) : undefined;
        // The chat is not read again mid-reply, so its links start asking from this line on.
        if (usedFoundWorkflow({ name: event.name, workflow }) && !getSession(conversationId).foundWorkflowUsed) {
          setSession(conversationId, { foundWorkflowUsed: true });
        }
        const current = getSession(conversationId).stream;
        if (current) {
          const item: ToolActivityItem = {
            id: event.id,
            name: event.name,
            label: event.label,
            detail: event.detail,
            status: "running",
            startedAt: Date.now(),
            ...(workflow ? { workflow } : {}),
          };
          patchStream(conversationId, {
            phase: "tooling",
            loadingModelName: null,
            loadingDownload: null,
            toolEvents: [...current.toolEvents.filter((entry) => entry.id !== event.id), item],
          });
        }
        break;
      }
      case "tool_result": {
        const current = getSession(conversationId).stream;
        if (current) {
          const sources = Array.isArray(event.sources) && event.sources.length > 0 ? event.sources : undefined;
          const pagesRead =
            typeof event.pagesRead === "number" && Number.isFinite(event.pagesRead) && event.pagesRead > 0
              ? Math.floor(event.pagesRead)
              : undefined;
          patchStream(conversationId, {
            toolEvents: current.toolEvents.map((entry) =>
              entry.id === event.id
                ? {
                    ...entry,
                    status: event.ok ? "done" : "error",
                    summary: event.summary,
                    ...(sources ? { sources } : {}),
                    ...(pagesRead ? { pagesRead } : {}),
                  }
                : entry,
            ),
          });
        }
        break;
      }
      case "tool_progress": {
        const current = getSession(conversationId).stream;
        const elapsedMs = Number.isFinite(event.elapsedMs) ? Math.max(0, event.elapsedMs) : null;
        if (!current || elapsedMs === null) break;
        if (!current.toolEvents.some((entry) => entry.id === event.id && entry.status === "running")) break;
        patchStream(conversationId, {
          toolEvents: current.toolEvents.map((entry) =>
            entry.id === event.id
              ? { ...entry, elapsedMs, ...(typeof event.tail === "string" ? { tail: event.tail } : {}) }
              : entry,
          ),
        });
        break;
      }
      case "run_started":
        if (typeof event.runId === "string" && event.runId) patchStream(conversationId, { runId: event.runId });
        break;
      case "run_finished": {
        const [run] = readActivity([event.run]).runs;
        if (!run) break;
        if (getSession(conversationId).stream) {
          patchStream(conversationId, { run });
          break;
        }
        // Reported after the saved reply: it belongs to that reply.
        const messageId = run.messageId ?? outcome.replyId;
        if (messageId) attachRun(conversationId, messageId, run);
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
          const action = event.action === "patch" || event.action === "remove" ? event.action : "add";
          const alreadySeen = current.memoryEvents.some(
            (existing) =>
              existing.entry.id === event.entry.id
              && existing.action === action
              && existing.entry.updatedAt === event.entry.updatedAt,
          );
          if (!alreadySeen) {
            patchStream(conversationId, {
              memoryEvents: [
                ...current.memoryEvents,
                {
                  eventId: newMemoryEventId(),
                  action,
                  entry: event.entry,
                  ...(typeof event.previousContent === "string" ? { previousContent: event.previousContent } : {}),
                },
              ],
            });
          }
        }
        break;
      }
      case "image_status":
        patchStream(conversationId, {
          phase: "imaging",
          loadingModelName: null,
          loadingDownload: null,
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
      case "content_reset":
        resetContent(conversationId, typeof event.content === "string" ? event.content : "");
        break;
      case "steer_queued": {
        const current = getSession(conversationId).stream;
        if (current && event.steer?.id) {
          const existing = current.pendingSteers ?? [];
          patchStream(conversationId, {
            pendingSteers: [...existing.filter((item) => item.id !== event.steer.id), event.steer],
          });
        }
        break;
      }
      case "steer_applied": {
        const sessionNow = getSession(conversationId);
        const current = sessionNow.stream;
        const nextMessages =
          event.message?.id && !sessionNow.messages.some((m) => m.id === event.message.id)
            ? [...sessionNow.messages, event.message]
            : sessionNow.messages;
        setSession(conversationId, {
          messages: nextMessages,
          ...(current
            ? {
                stream: {
                  ...current,
                  pendingSteers: (current.pendingSteers ?? []).filter((item) => item.id !== event.steerId),
                  pendingClarify: null,
                },
              }
            : {}),
        });
        break;
      }
      case "steer_cancelled": {
        const current = getSession(conversationId).stream;
        if (current) {
          patchStream(conversationId, {
            pendingSteers: (current.pendingSteers ?? []).filter((item) => item.id !== event.steerId),
          });
        }
        break;
      }
      case "queue_updated":
        if (Array.isArray(event.queued)) {
          setSession(conversationId, { serverQueue: event.queued });
        }
        break;
      case "turn_reattached":
        if (typeof event.seq === "number" && Number.isFinite(event.seq)) {
          patchStream(conversationId, { lastSeq: event.seq });
        }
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
        outcome.replyId = message.id;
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
        // What a regenerate expects to replace. The server takes these only with regenerate.
        expectedUserMessageId: options.regenerate ? options.expectedUserMessageId : undefined,
        expectedRunId: options.regenerate ? options.expectedRunId : undefined,
        enableThinking: options.enableThinking,
        // A regenerated turn reuses the saved question, files included.
        attachments: options.regenerate ? undefined : attachments,
        editMessageId,
        mode: options.mode === "image" ? "image" : undefined,
        clientMessageId: fromQueue?.clientMessageId,
        // Left out when there are none, so an older server sees the same request as before.
        surfaceHints: options.surfaceHints?.length ? [...new Set(options.surfaceHints)] : undefined,
      },
      handle,
      controller.signal,
      arrived,
    );
  } catch (error) {
    if (!isAbortError(error) && !controller.signal.aborted) {
      // Only the server's own reason is shown. A link that drops mid-reply has no words worth showing.
      outcome.failure = error instanceof ApiError ? error.message : REPLY_FAILED;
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
      const messages = unsent || (!acknowledged && (options.regenerate || editMessageId)) ? session.messages :
        partial ? [...current.messages, partial] : current.messages;
      // The server said the turn failed. The part shown here says so at once, and still does if the
      // saved copy cannot be read back. That copy brings the rest of the run's record with it.
      const failedRun = current.stream.run?.status === "failed" ? current.stream.run : null;
      const failedNote: TurnNotes | null =
        failedRun && partial && messages.at(-1) === partial
          ? {
              subagents: [], compaction: null, planSteps: [], memoryEvents: [],
              status: "failed", error: failureReason(failedRun), runId: failedRun.id,
            }
          : null;
      const error = unsent ? null : (outcome.failure ?? (stopped || partial ? null : REPLY_FAILED));
      // A picture request that failed before a picture was saved is painted again by Try again, for
      // as long as its question is the last message. A stop is a choice, so it is not kept.
      const question = messages.at(-1);
      const failedImage =
        error && !stopped && options.mode === "image" && current.stream.images.length === 0 && question?.role === "user"
          ? question.id
          : null;
      // A guarded retry the server never took keeps its guard for the next try.
      const failedRunGuard =
        failedImage && !acknowledged && options.regenerate && options.expectedRunId ? options.expectedRunId : null;
      setSession(conversationId, {
        messages,
        stream: null,
        error,
        failedImage,
        failedRunGuard,
        // Stopping an edit is a choice; only one that failed is kept for another try.
        failedEdit: editMessageId && !acknowledged && !stopped ? { messageId: editMessageId, text: content } : null,
        ...(unsent
          ? { queued: { ...unsent, sending: false, error: stopped ? null : (outcome.failure ?? REPLY_FAILED) } }
          : {}),
        ...(remembered.length > 0 ? { strandedMemory: [...current.strandedMemory, ...remembered] } : {}),
        ...(failedNote && partial ? { turnNotes: { ...current.turnNotes, [partial.id]: failedNote } } : {}),
      });
      void reconcile(conversationId);
    }
  }

  options.hooks?.onSettled?.(conversationId);

  // Only a reply that finished on its own carries on to the queued message. After a stop, a
  // failure or a dropped link it stays where it is, for the person to send, edit or cancel.
  if (pendingAutoAttach.get(conversationId)?.afterController === controller) {
    maybeAttachPendingServerRun(conversationId, options.hooks, controller);
  } else if (outcome.finished && !outcome.stopped && !outcome.failure && getSession(conversationId).queued) {
    // A task of its own, so the finished reply is on screen before the next question goes out.
    window.setTimeout(() => sendQueued(conversationId), 0);
  } else if (outcome.finished && !outcome.stopped) {
    maybeAttachPendingServerRun(conversationId, options.hooks, controller);
  }
}

function turnNotesOf(stream: StreamState): TurnNotes | null {
  const tools = stream.toolEvents.map(savedStep);
  const live: TurnNotes = {
    subagents: settledHelpers(stream.subagents),
    compaction: stream.compaction,
    planSteps: stream.planSteps,
    memoryEvents: stream.memoryEvents,
    // Without a record from the server, the steps seen live still leave their summary behind.
    ...(tools.length > 0 ? { tools, toolCount: countSteps(tools) } : {}),
  };
  const notes = stream.run ? withRun(live, stream.run) : live;
  return worthNoting(notes) ? notes : null;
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

export type ApprovalDecision = ToolApprovalDecision;

/**
 * The only requests that may be allowed for the rest of a chat. Writing and editing share one grant
 * on the server, so allowing either for the chat covers both. Everything else is asked each time.
 */
const SESSION_GRANT_TOOLS: ReadonlySet<string> = new Set(["workspace_write_file", "workspace_edit_file"]);
/** Grant names the server sends when "for this chat" is allowed: file changes, and local pages online. */
const SESSION_GRANT_KEYS: ReadonlySet<string> = new Set(["workspace_files", "local_preview_online"]);

/** What deciding which answers to offer needs to know about a request. */
export type ApprovalPolicyInput = Pick<ToolApprovalRequest, "toolName"> &
  Partial<Pick<ToolApprovalRequest, "highRisk" | "canAlwaysAllow" | "risk">> & { grantKey?: string };

/**
 * The answers a request may be given. Anything that could do lasting damage is allowed one time or
 * not at all. An ordinary command the server says may be kept can be allowed in this folder from
 * now on. Writing or editing a file in the chat's folder can be allowed for the rest of the chat.
 * Saving to memory, searching past chats, a connection, and the rest get a plain yes or no.
 */
export function approvalDecisions(approval: ApprovalPolicyInput): ApprovalDecision[] {
  if (approval.highRisk === true) return ["allow", "deny"];
  // A connection is allowed or not. What a yes keeps is decided by the server, never by a wider button.
  if (approval.risk === "connection") return ["allow", "deny"];
  if (approval.canAlwaysAllow === true) return ["allow", "allow_always", "deny"];
  if (
    SESSION_GRANT_TOOLS.has(approval.toolName) ||
    (typeof approval.grantKey === "string" && SESSION_GRANT_KEYS.has(approval.grantKey))
  ) {
    return ["allow", "allow_session", "deny"];
  }
  return ["allow", "deny"];
}

/** Why a request deserves a second look, in plain words. Null for an ordinary one. */
export function highRiskNote(approval: Pick<ToolApprovalRequest, "highRisk" | "highRiskReason">): string | null {
  if (approval.highRisk !== true) return null;
  return approval.highRiskReason?.trim() || "High-risk command";
}

/**
 * The line a request carries while a workflow found on this computer is in use in its chat, as one
 * short line for the card. Null for every other request.
 */
export function foundWorkflowNote(approval: Pick<ToolApprovalRequest, "foundWorkflowNote">): string | null {
  const note = approval.foundWorkflowNote;
  if (typeof note !== "string") return null;
  return note.replace(/\s+/g, " ").trim().slice(0, 200) || null;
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
  // Whatever was clicked, "for this chat" and "always" are only sent for a request known to offer
  // them. Any other request, and one this side no longer holds, is allowed this one time.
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

/** After an interrupted reply, adopt the server's saved copy when it has caught up, or reattach if still running. */
async function reconcile(conversationId: string, hooks?: SendHooks): Promise<void> {
  const current = getSession(conversationId);
  try {
    const { conversation, messages, live, queued } = await api.getConversation(conversationId);
    const unchanged = getSession(conversationId) === current;
    // A reply cut short may have used a found workflow before its line arrived here, so the mark
    // is read whether or not the saved messages are adopted. A chat closed meanwhile stays closed.
    if (conversation?.foundWorkflowUsed === true && sessions.has(conversationId) && !getSession(conversationId).foundWorkflowUsed) {
      setSession(conversationId, { foundWorkflowUsed: true });
    }
    if (!unchanged) return;
    const saved = messages.filter((message) => message.role !== "system");
    const localOnly = current.messages.some(isLocalMessage);
    const savedLast = saved.at(-1);
    const currentLast = current.messages.at(-1);
    const recoveredCompletedReply =
      Boolean(savedLast && savedLast.role === "assistant" && !savedLast.aborted) &&
      (currentLast?.id !== savedLast!.id || currentLast?.aborted === true);
    // Preserve failedEdit banners and unaccepted-send errors if another window changed the chat.
    const clearRecoveredError = !current.failedEdit && (Boolean(live?.active) || recoveredCompletedReply);
    if (saved.length >= current.messages.length || !localOnly) {
      setSession(conversationId, {
        messages: saved,
        failedRunGuard: clearRecoveredError ? null : guardAfterReload(current, saved),
        serverQueue: Array.isArray(queued) ? queued : [],
        ...(clearRecoveredError ? { error: null, failedImage: null } : {}),
      });
      keepReplacedMemory(conversationId);
      // The saved copy of a cut-short reply can carry what it did. A dropped link is not the app
      // closing, so no "stopped when the app closed" note is raised from here.
      startActivityLoad(conversationId, { orphans: false }).ready();
    }
    if (live?.active && sessions.has(conversationId) && !getSession(conversationId).stream && !controllers.has(conversationId)) {
      const attempts = reattachRetries.get(conversationId) ?? 0;
      if (attempts < MAX_REATTACH_RETRIES) {
        reattachRetries.set(conversationId, attempts + 1);
        window.setTimeout(() => {
          const latest = sessions.get(conversationId);
          if (latest && !latest.stream && !controllers.has(conversationId)) {
            void attachToLiveStream(conversationId, live, hooks);
          }
        }, REATTACH_RETRY_DELAY_MS);
      }
    } else if (!live?.active) {
      reattachRetries.delete(conversationId);
    }
  } catch {
    // The local copy stays on screen. It is refreshed the next time the conversation opens.
  }
}

// ──────────────────────────────── Undoing a run ────────────────────────────────

/** How undoing a reply's file changes went, counted per change. */
export interface RunUndoResult {
  restored: number;
  /** Past undoing: the file changed since, or the server no longer holds the undo (it restarted). */
  unavailable: number;
  /** Refused for some other reason. These can be tried again. */
  failed: number;
}

/**
 * Takes back the files a reply changed, newest change first, through the folder's own undo. Never
 * overwrites newer edits: the server leaves a file that changed since as it is. Keeps going past a
 * change that cannot be undone, and counts each outcome for the caller to report.
 */
export async function undoRunChanges(conversationId: string, messageId: string): Promise<RunUndoResult> {
  const notes = getSession(conversationId).turnNotes[messageId];
  const result: RunUndoResult = { restored: 0, unavailable: 0, failed: 0 };
  if (!notes || notes.filesUndone) return result;
  for (const token of undoTokensNewestFirst(notes.files ?? [])) {
    try {
      const outcome = await api.undoWorkspaceApply(conversationId, token);
      if (outcome?.restored === false) result.unavailable += 1;
      else result.restored += 1;
    } catch (error) {
      if (error instanceof ApiError && (error.status === 404 || error.status === 410)) result.unavailable += 1;
      else result.failed += 1;
    }
  }
  if (result.failed === 0) {
    // Found again by id: the notes may have been replaced while the undo was away.
    const session = getSession(conversationId);
    const latest = session.turnNotes[messageId];
    if (latest) setSession(conversationId, { turnNotes: { ...session.turnNotes, [messageId]: { ...latest, filesUndone: true } } });
  }
  return result;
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
  if (getSession(conversationId).error) {
    setSession(conversationId, { error: null, failedEdit: null, failedImage: null, failedRunGuard: null });
  }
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

// ───────────────────── Detached stream reattach & live steer ─────────────────────

/**
 * Reattaches to a server-owned detached run (e.g. after switching chats, reloading the window,
 * or when the server auto-drains the next queued follow-up) and replays buffered SSE events.
 */
export async function attachToLiveStream(
  conversationId: string,
  live?: LiveRunSnapshot | null,
  hooks?: SendHooks,
): Promise<void> {
  if (getSession(conversationId).stream || controllers.has(conversationId)) return;
  const controller = new AbortController();
  controllers.set(conversationId, controller);
  nextStreamGeneration(conversationId);
  // Drop any trailing local partial assistant placeholder left by a mid-stream disconnect before
  // replaying from seq=0, so replayed tokens and the final saved reply never appear twice.
  const existingMessages = getSession(conversationId).messages;
  let cleanedMessages = existingMessages;
  while (
    cleanedMessages.length > 0 &&
    isLocalMessage(cleanedMessages[cleanedMessages.length - 1]!) &&
    cleanedMessages[cleanedMessages.length - 1]!.role === "assistant"
  ) {
    cleanedMessages = cleanedMessages.slice(0, -1);
  }
  setSession(conversationId, {
    ...(cleanedMessages !== existingMessages ? { messages: cleanedMessages } : {}),
    error: null,
    orphanRun: null,
    ...(live?.queued ? { serverQueue: live.queued } : {}),
    stream: {
      phase: "sending",
      content: "",
      reasoning: "",
      reasoningStartedAt: null,
      reasoningEndedAt: null,
      modelId: null,
      loadingModelName: null,
      loadingDownload: null,
      image: null,
      images: [],
      toolEvents: [],
      imageRequested: false,
      pendingApprovals: live?.pendingApprovals ? [...live.pendingApprovals] : [],
      subagents: [],
      compaction: null,
      planSteps: [],
      pendingClarify: live?.pendingClarify ?? null,
      memoryEvents: [],
      // A run stopped before this attach is still finishing. Stop is not offered for it again.
      stopping: live?.stopping === true,
      runId: live?.runId ?? null,
      run: null,
      pendingSteers: live?.pendingSteers ? [...live.pendingSteers] : [],
      lastSeq: 0,
    },
  });

  const outcome: { finished: boolean; stopped: boolean; failure: string | null; replyId: string | null } = {
    finished: false,
    stopped: false,
    failure: null,
    replyId: null,
  };

  const handle = (event: ChatStreamEvent) => {
    if (controllers.get(conversationId) !== controller) return;
    reattachRetries.delete(conversationId);
    if (typeof event.seq === "number" && Number.isFinite(event.seq)) {
      const current = getSession(conversationId).stream;
      if (current && event.seq > (current.lastSeq ?? 0)) {
        patchStream(conversationId, { lastSeq: event.seq });
      }
    }
    switch (event.type) {
      case "user_message": {
        const current = getSession(conversationId).messages;
        const savedIndex = current.findIndex((m) => m.id === event.message.id);
        if (savedIndex === -1) {
          const localIndex = current.findLastIndex((m) => m.role === "user" && isLocalMessage(m));
          const next =
            localIndex !== -1 && localIndex === current.length - 1
              ? [...current.slice(0, localIndex), event.message]
              : [...current, event.message];
          setSession(conversationId, { messages: next });
        } else {
          // The question this turn answers is the newest one the server holds: another window may have
          // edited it or asked it again, which replaced it and dropped everything after it. Guidance
          // sent during the turn and the reply itself replay after this, so nothing of the turn is lost.
          // A message this window has not managed to send yet stays, so it can still be retried.
          const shown = current[savedIndex]!;
          const unsent = current.slice(savedIndex + 1).filter(isLocalMessage);
          const next = [...current.slice(0, savedIndex), keepStoredPictures(event.message, shown.attachments), ...unsent];
          if (next.length !== current.length || shown.content !== event.message.content ||
            JSON.stringify(shown.attachments ?? null) !== JSON.stringify(event.message.attachments ?? null)) {
            setSession(conversationId, { messages: next });
            keepReplacedMemory(conversationId);
          }
        }
        break;
      }
      case "model_loading":
        patchStream(conversationId, {
          phase: "loading_model",
          loadingModelName: event.modelName || null,
          loadingDownload: event.download ?? null,
          modelId: event.modelId || getSession(conversationId).stream?.modelId || null,
        });
        break;
      case "model_ready":
        if (getSession(conversationId).stream?.phase === "loading_model") {
          patchStream(conversationId, { phase: "sending", loadingModelName: null, loadingDownload: null });
        }
        break;
      case "tool_call": {
        flushText(conversationId);
        const workflow = isWorkflowLine(event) ? readWorkflowStep(event.workflow) : undefined;
        if (usedFoundWorkflow({ name: event.name, workflow }) && !getSession(conversationId).foundWorkflowUsed) {
          setSession(conversationId, { foundWorkflowUsed: true });
        }
        const current = getSession(conversationId).stream;
        if (current) {
          const item: ToolActivityItem = {
            id: event.id,
            name: event.name,
            label: event.label,
            detail: event.detail,
            status: "running",
            startedAt: Date.now(),
            ...(workflow ? { workflow } : {}),
          };
          patchStream(conversationId, {
            phase: "tooling",
            loadingModelName: null,
            loadingDownload: null,
            toolEvents: [...current.toolEvents.filter((entry) => entry.id !== event.id), item],
          });
        }
        break;
      }
      case "tool_result": {
        const current = getSession(conversationId).stream;
        if (current) {
          const sources = Array.isArray(event.sources) && event.sources.length > 0 ? event.sources : undefined;
          const pagesRead =
            typeof event.pagesRead === "number" && Number.isFinite(event.pagesRead) && event.pagesRead > 0
              ? Math.floor(event.pagesRead)
              : undefined;
          patchStream(conversationId, {
            toolEvents: current.toolEvents.map((entry) =>
              entry.id === event.id
                ? {
                    ...entry,
                    status: event.ok ? "done" : "error",
                    summary: event.summary,
                    ...(sources ? { sources } : {}),
                    ...(pagesRead ? { pagesRead } : {}),
                  }
                : entry,
            ),
          });
        }
        break;
      }
      case "tool_progress": {
        const current = getSession(conversationId).stream;
        const elapsedMs = Number.isFinite(event.elapsedMs) ? Math.max(0, event.elapsedMs) : null;
        if (!current || elapsedMs === null) break;
        if (!current.toolEvents.some((entry) => entry.id === event.id && entry.status === "running")) break;
        patchStream(conversationId, {
          toolEvents: current.toolEvents.map((entry) =>
            entry.id === event.id
              ? { ...entry, elapsedMs, ...(typeof event.tail === "string" ? { tail: event.tail } : {}) }
              : entry,
          ),
        });
        break;
      }
      case "run_started":
        if (typeof event.runId === "string" && event.runId) {
          // The snapshot can already be out of date when replay starts. Its cards belong to its run.
          const previousRunId = getSession(conversationId).stream?.runId;
          const changedRun = previousRunId && event.runId !== previousRunId;
          patchStream(conversationId, {
            runId: event.runId,
            ...(changedRun ? { stopping: false, pendingApprovals: [], pendingClarify: null, pendingSteers: [] } : {}),
          });
        }
        break;
      case "run_finished": {
        const [run] = readActivity([event.run]).runs;
        if (!run) break;
        if (getSession(conversationId).stream) {
          patchStream(conversationId, { run });
        } else {
          const messageId = run.messageId ?? outcome.replyId;
          if (messageId) attachRun(conversationId, messageId, run);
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
          const action = event.action === "patch" || event.action === "remove" ? event.action : "add";
          const alreadySeen = current.memoryEvents.some(
            (existing) =>
              existing.entry.id === event.entry.id
              && existing.action === action
              && existing.entry.updatedAt === event.entry.updatedAt,
          );
          if (!alreadySeen) {
            patchStream(conversationId, {
              memoryEvents: [
                ...current.memoryEvents,
                {
                  eventId: newMemoryEventId(),
                  action,
                  entry: event.entry,
                  ...(typeof event.previousContent === "string" ? { previousContent: event.previousContent } : {}),
                },
              ],
            });
          }
        }
        break;
      }
      case "image_status":
        patchStream(conversationId, {
          phase: "imaging",
          loadingModelName: null,
          loadingDownload: null,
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
      case "content_reset":
        resetContent(conversationId, typeof event.content === "string" ? event.content : "");
        break;
      case "steer_queued": {
        const current = getSession(conversationId).stream;
        if (current && event.steer?.id) {
          const existing = current.pendingSteers ?? [];
          patchStream(conversationId, {
            pendingSteers: [...existing.filter((item) => item.id !== event.steer.id), event.steer],
          });
        }
        break;
      }
      case "steer_applied": {
        const sessionNow = getSession(conversationId);
        const current = sessionNow.stream;
        const nextMessages =
          event.message?.id && !sessionNow.messages.some((m) => m.id === event.message.id)
            ? [...sessionNow.messages, event.message]
            : sessionNow.messages;
        setSession(conversationId, {
          messages: nextMessages,
          ...(current
            ? {
                stream: {
                  ...current,
                  pendingSteers: (current.pendingSteers ?? []).filter((item) => item.id !== event.steerId),
                  pendingClarify: null,
                },
              }
            : {}),
        });
        break;
      }
      case "steer_cancelled": {
        const current = getSession(conversationId).stream;
        if (current) {
          patchStream(conversationId, {
            pendingSteers: (current.pendingSteers ?? []).filter((item) => item.id !== event.steerId),
          });
        }
        break;
      }
      case "queue_updated":
        if (Array.isArray(event.queued)) setSession(conversationId, { serverQueue: event.queued });
        break;
      case "title_updated":
        hooks?.onTitle?.(event.conversationId || conversationId, event.title);
        break;
      case "done": {
        flushText(conversationId);
        outcome.finished = true;
        const finished = getSession(conversationId);
        if (event.message.aborted || finished.stream?.stopping) outcome.stopped = true;
        const painted = finished.stream?.images ?? [];
        const message =
          painted.length > 0 && !event.message.images?.length
            ? { ...event.message, images: painted }
            : event.message;
        const notes = finished.stream ? turnNotesOf(finished.stream) : null;
        outcome.replyId = message.id;
        // The reply goes after the turn's question, ahead of any message this window has not sent yet.
        let unsentFrom = finished.messages.length;
        while (unsentFrom > 0 && isLocalMessage(finished.messages[unsentFrom - 1]!)) unsentFrom -= 1;
        const nextMessages = finished.messages.some((m) => m.id === message.id)
          ? finished.messages
          : [...finished.messages.slice(0, unsentFrom), message, ...finished.messages.slice(unsentFrom)];
        setSession(conversationId, {
          messages: nextMessages,
          stream: null,
          ...(notes ? { turnNotes: { ...finished.turnNotes, [message.id]: notes } } : {}),
        });
        break;
      }
      case "error":
        outcome.failure = asText(event.error, REPLY_FAILED);
        patchStream(conversationId, { pendingClarify: null });
        break;
      default:
        break;
    }
  };

  try {
    const attached = await api.streamLiveRun(conversationId, 0, handle, controller.signal);
    if (!attached && controllers.get(conversationId) === controller) {
      // The run finished just before we attached; reconcile saved messages.
      setSession(conversationId, { stream: null });
      void reconcile(conversationId);
    }
  } catch (error) {
    if (!isAbortError(error) && !controller.signal.aborted) {
      outcome.failure = error instanceof ApiError ? error.message : REPLY_FAILED;
    }
  }

  if (controllers.get(conversationId) !== controller) return;
  controllers.delete(conversationId);

  if (!outcome.finished) {
    flushText(conversationId);
    const current = getSession(conversationId);
    if (current.stream) {
      setSession(conversationId, { stream: null, ...(outcome.failure ? { error: outcome.failure } : {}) });
      void reconcile(conversationId, hooks);
    }
  } else {
    reattachRetries.delete(conversationId);
  }
  hooks?.onSettled?.(conversationId);
  if (pendingAutoAttach.get(conversationId)?.afterController === controller) {
    maybeAttachPendingServerRun(conversationId, hooks, controller);
  } else if (outcome.finished && !outcome.stopped && !outcome.failure && getSession(conversationId).queued) {
    window.setTimeout(() => sendQueued(conversationId), 0);
  } else if (outcome.finished) {
    maybeAttachPendingServerRun(conversationId, hooks, controller);
  }
}

/**
 * Steers an active reply in place. If the reply finished right before the request landed,
 * sends the message as a normal turn once any local stream state finishes settling so nothing is lost.
 */
export async function steerMessage(
  conversationId: string,
  content: string,
  options: SendOptions = {},
): Promise<{ ok: true; delivery: SteerDelivery } | { ok: false; error: string }> {
  const clientMessageId = newClientMessageId();
  try {
    const response = await api.steerConversation(conversationId, {
      content,
      ...(options.attachments?.length ? { attachments: options.attachments } : {}),
      clientMessageId,
    });
    if (response.delivery === "idle") {
      // Turn already finished on the server. If the browser is still draining the final SSE frames
      // of that reply, defer until the stream settles instead of hitting deliver()'s active-stream guard.
      if (getSession(conversationId).stream) {
        const deferred = queueMessage(conversationId, content, options);
        if (!deferred.queued) {
          return { ok: false, error: deferred.reason };
        }
      } else {
        void sendMessage(conversationId, content, options);
      }
    }
    return { ok: true, delivery: response.delivery };
  } catch (error) {
    return { ok: false, error: errorMessage(error, "Could not guide this reply.") };
  }
}

/** Cancels a pending mid-turn steer ticket before the model consumes it. */
export async function cancelPendingSteer(conversationId: string, steerId: string): Promise<boolean> {
  const current = getSession(conversationId).stream;
  if (current) {
    patchStream(conversationId, {
      pendingSteers: (current.pendingSteers ?? []).filter((item) => item.id !== steerId),
    });
  }
  try {
    const res = await api.withdrawSteer(conversationId, steerId);
    return res.cancelled;
  } catch {
    return false;
  }
}

/** Enqueues a durable server-side follow-up message to send automatically once the current reply finishes. */
export async function enqueueServerFollowUp(
  conversationId: string,
  content: string,
  options: SendOptions = {},
): Promise<{ ok: true } | { ok: false; error: string }> {
  const streamGenBefore = streamGenerations.get(conversationId) ?? 0;
  const controllerBefore = controllers.get(conversationId) ?? null;
  try {
    const res = await api.enqueueFollowUp(conversationId, {
      content,
      ...(options.attachments?.length ? { attachments: options.attachments } : {}),
      ...(options.mode === "image" ? { mode: "image" } : {}),
      ...(options.modelId ? { modelId: options.modelId } : {}),
    });
    setSession(conversationId, { serverQueue: res.queue });
    if (res.started) {
      scheduleAutoAttach(conversationId, { hooks: options.hooks, streamGenBefore, controllerBefore });
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, error: errorMessage(error, "Could not queue that message.") };
  }
}

export async function updateServerFollowUp(
  conversationId: string,
  queueId: string,
  content: string,
): Promise<boolean> {
  try {
    const res = await api.updateQueuedFollowUp(conversationId, queueId, content);
    setSession(conversationId, { serverQueue: res.queue });
    return true;
  } catch {
    return false;
  }
}

export async function deleteServerFollowUp(conversationId: string, queueId: string): Promise<boolean> {
  const previous = getSession(conversationId).serverQueue ?? [];
  setSession(conversationId, { serverQueue: previous.filter((item) => item.id !== queueId) });
  try {
    const res = await api.deleteQueuedFollowUp(conversationId, queueId);
    setSession(conversationId, { serverQueue: res.queue });
    return true;
  } catch {
    setSession(conversationId, { serverQueue: previous });
    return false;
  }
}

export async function promoteServerFollowUp(
  conversationId: string,
  queueId: string,
  hooks?: SendHooks,
): Promise<boolean> {
  const streamGenBefore = streamGenerations.get(conversationId) ?? 0;
  const controllerBefore = controllers.get(conversationId) ?? null;
  try {
    const res = await api.promoteQueuedToSteer(conversationId, queueId);
    setSession(conversationId, { serverQueue: res.queue });
    if (res.delivery === "idle") {
      scheduleAutoAttach(conversationId, { hooks, streamGenBefore, controllerBefore });
    }
    return true;
  } catch (error) {
    showError(errorMessage(error, "Could not send that queued message now."));
    return false;
  }
}
