import { randomBytes } from "node:crypto";
import type {
  AgentSurface,
  ChatAttachment,
  ChatStreamEvent,
  ClarifyQuestionRequest,
  LiveRunSnapshot,
  PendingSteer,
  QueuedFollowUp,
  ToolApprovalRequest,
} from "@cloudless/shared";

/** What phase a running task is in right now, so a steer knows whether to redirect immediately or wait for the current tool. */
export type TaskPhase = "preparing" | "model" | "tools" | "approval" | "clarify" | "image" | "finishing";

export interface SteerTicket {
  id: string;
  content: string;
  attachments?: ChatAttachment[];
  clientMessageId?: string;
  createdAt: number;
}

export interface SequencedEvent {
  seq: number;
  event: ChatStreamEvent;
  /** Exact per-sequence text pieces for coalesced delta entries so nonzero `afterSeq` never duplicates text. */
  pieces?: Array<{ seq: number; delta: string }>;
}

export type TaskEventListener = (seq: number, event: ChatStreamEvent) => void;

/** Maximum buffered events kept per live run before consecutive text deltas are coalesced. */
const MAX_EVENT_LOG = 1_500;

/**
 * Server-owned live execution state for one conversation turn.
 *
 * Inspired by T3 Code's EventStore + detached session lifecycle and Hermes's two-phase
 * steer/redirect control (`interrupt_control.py`):
 * - Every emitted event gets a monotonic `seq`, is buffered in an in-memory log for reload/reconnect
 *   replay, and fans out to every attached SSE subscriber.
 * - `turnController` represents a hard stop (Stop button, chat delete, shutdown, or non-detached
 *   client disconnect).
 * - `roundController` represents only the current model inference call. Steering during inference
 *   aborts ONLY `roundController` ("steer"), preserving completed work and immediately pivoting
 *   without killing any tool.
 * - Steering during tool execution never kills the running tool; it buffers a ticketed steer that
 *   drains immediately when the current tool finishes (skipping remaining unstarted tools in the
 *   stale batch).
 * - Steering while waiting on an approval card or clarifying question immediately dismisses that
 *   stale wait and pivots the turn.
 */
export class ActiveTask {
  readonly conversationId: string;
  readonly startedAt = Date.now();
  readonly detached: boolean;
  readonly turnController = new AbortController();

  runId: string | null = null;
  surface: AgentSurface = "chat";
  phase: TaskPhase = "preparing";
  private roundController: AbortController | null = null;
  private waitInterrupt: (() => void) | null = null;
  private finished = false;
  private seq = 0;
  private readonly log: SequencedEvent[] = [];
  private readonly subscribers = new Set<TaskEventListener>();
  private readonly pendingSteers: SteerTicket[] = [];
  private readonly pendingApprovals = new Map<string, ToolApprovalRequest>();
  private pendingClarify: ClarifyQuestionRequest | null = null;
  /** Completion promise resolved once the task's finally block releases it. */
  readonly done: Promise<void>;
  private resolveDone!: () => void;

  constructor(conversationId: string, options: { detached?: boolean } = {}) {
    this.conversationId = conversationId;
    this.detached = Boolean(options.detached);
    this.done = new Promise<void>((resolve) => {
      this.resolveDone = resolve;
    });
  }

  get signal(): AbortSignal {
    return this.turnController.signal;
  }

  get isFinished(): boolean {
    return this.finished;
  }

  get currentSeq(): number {
    return this.seq;
  }

  setPhase(phase: TaskPhase): void {
    this.phase = phase;
  }

  /**
   * Starts a per-round child AbortController linked to the turn's hard-stop signal.
   * Aborting the round for a live redirect never aborts the turn itself.
   */
  beginModelRound(): { controller: AbortController; release: () => void } {
    const controller = new AbortController();
    const onTurnAbort = () => controller.abort(this.turnController.signal.reason ?? "stop");
    if (this.turnController.signal.aborted) {
      onTurnAbort();
    } else {
      this.turnController.signal.addEventListener("abort", onTurnAbort, { once: true });
    }
    this.roundController = controller;
    this.phase = "model";
    return {
      controller,
      release: () => {
        this.turnController.signal.removeEventListener("abort", onTurnAbort);
        if (this.roundController === controller) this.roundController = null;
      },
    };
  }

  /** Registers a hook to dismiss a waiting approval or clarify card if the user steers instead. */
  setWaitInterrupt(handler: (() => void) | null): void {
    this.waitInterrupt = handler;
  }

  /** True when the current model round was interrupted specifically by a live user steer. */
  wasRedirectedBySteer(controller: AbortController): boolean {
    return controller.signal.aborted && controller.signal.reason === "steer" && !this.turnController.signal.aborted;
  }

  /** Appends an event to the task's replay log and fans it out to every attached SSE subscriber. */
  emit(event: ChatStreamEvent): number {
    this.seq += 1;
    const seq = this.seq;

    // Track structural state so live snapshots stay exact.
    if (event.type === "run_started") {
      this.runId = event.runId;
      this.surface = event.surface;
    } else if (event.type === "approval_required") {
      this.pendingApprovals.set(event.approval.id, event.approval);
    } else if (event.type === "approval_resolved") {
      this.pendingApprovals.delete(event.approvalId);
    } else if (event.type === "clarify_required") {
      this.pendingClarify = event.request;
    } else if (event.type === "clarify_resolved") {
      if (this.pendingClarify?.id === event.requestId) this.pendingClarify = null;
    }

    // Coalesce adjacent text/reasoning deltas in the replay buffer while preserving per-seq boundaries
    // so reconnecting subscribers with nonzero `afterSeq` only receive unseen suffixes.
    const previous = this.log.at(-1);
    if (
      previous &&
      ((previous.event.type === "content_delta" && event.type === "content_delta") ||
        (previous.event.type === "reasoning_delta" && event.type === "reasoning_delta"))
    ) {
      const pieces = previous.pieces ?? [{ seq: previous.seq, delta: previous.event.delta }];
      pieces.push({ seq, delta: event.delta });
      previous.pieces = pieces;
      previous.seq = seq;
      previous.event = { ...previous.event, delta: previous.event.delta + event.delta } as ChatStreamEvent;
    } else {
      this.log.push({ seq, event });
      if (this.log.length > MAX_EVENT_LOG) {
        // Drop oldest pure delta entries first, keeping structural events intact.
        const deltaIndex = this.log.findIndex(
          (entry) => entry.event.type === "content_delta" || entry.event.type === "reasoning_delta" || entry.event.type === "tool_progress",
        );
        if (deltaIndex !== -1) this.log.splice(deltaIndex, 1);
        else this.log.shift();
      }
    }

    for (const listener of [...this.subscribers]) {
      try {
        listener(seq, event);
      } catch {
        // A broken subscriber never affects the running task or other subscribers.
      }
    }
    return seq;
  }

  /**
   * Attaches a listener to this task, replaying all buffered events with `seq > afterSeq`
   * synchronously before subscribing to live events.
   */
  subscribe(afterSeq: number, listener: TaskEventListener): () => void {
    for (const entry of this.log) {
      if (entry.seq <= afterSeq) continue;
      let toEmit = entry.event;
      if (
        afterSeq > 0 &&
        entry.pieces &&
        (entry.event.type === "content_delta" || entry.event.type === "reasoning_delta")
      ) {
        const unseen = entry.pieces
          .filter((piece) => piece.seq > afterSeq)
          .map((piece) => piece.delta)
          .join("");
        if (!unseen) continue;
        toEmit = { ...entry.event, delta: unseen } as ChatStreamEvent;
      }
      try {
        listener(entry.seq, toEmit);
      } catch {
        return () => {};
      }
    }
    if (this.finished) return () => {};
    this.subscribers.add(listener);
    return () => {
      this.subscribers.delete(listener);
    };
  }

  /**
   * Submits a mid-turn steering message.
   * - During inference (`model`): immediately aborts only the active model round so the loop pivots now.
   * - During `approval` / `clarify`: dismisses the waiting card so the loop pivots immediately.
   * - During `tools` / `preparing` / `image`: queues the steer for the next step without killing the running tool.
   */
  steer(input: { content: string; attachments?: ChatAttachment[]; clientMessageId?: string }): {
    delivery: "redirected" | "next_step";
    steer: PendingSteer;
  } | null {
    if (this.finished || this.turnController.signal.aborted) return null;
    const text = input.content.trim();
    const attachments = input.attachments?.length ? input.attachments : undefined;
    if (!text && !attachments) return null;

    // Idempotency: if the same clientMessageId is already pending, return it without duplicating.
    if (input.clientMessageId) {
      const existing = this.pendingSteers.find((entry) => entry.clientMessageId === input.clientMessageId);
      if (existing) {
        return {
          delivery: this.phase === "model" || this.phase === "approval" || this.phase === "clarify" ? "redirected" : "next_step",
          steer: this.toPendingSteer(existing),
        };
      }
    }

    const ticket: SteerTicket = {
      id: `steer_${randomBytes(8).toString("hex")}`,
      content: text,
      ...(attachments ? { attachments } : {}),
      ...(input.clientMessageId ? { clientMessageId: input.clientMessageId } : {}),
      createdAt: Date.now(),
    };
    this.pendingSteers.push(ticket);
    const pending = this.toPendingSteer(ticket);
    this.emit({ type: "steer_queued", steer: pending });

    if (this.phase === "model" && this.roundController && !this.roundController.signal.aborted) {
      this.roundController.abort("steer");
      return { delivery: "redirected", steer: pending };
    }
    if ((this.phase === "approval" || this.phase === "clarify") && this.waitInterrupt) {
      const interrupt = this.waitInterrupt;
      this.waitInterrupt = null;
      interrupt();
      return { delivery: "redirected", steer: pending };
    }
    return { delivery: "next_step", steer: pending };
  }

  /** Withdraws an unconsumed steer by ticket id (Hermes `withdraw_steer` pattern). */
  withdrawSteer(steerId: string): boolean {
    const index = this.pendingSteers.findIndex((entry) => entry.id === steerId);
    if (index === -1) return false;
    this.pendingSteers.splice(index, 1);
    this.emit({ type: "steer_cancelled", steerId });
    return true;
  }

  hasPendingSteer(): boolean {
    return this.pendingSteers.length > 0;
  }

  /** Atomically drains all pending steers in arrival order. */
  drainPendingSteers(): SteerTicket[] {
    if (this.pendingSteers.length === 0) return [];
    return this.pendingSteers.splice(0, this.pendingSteers.length);
  }

  /** Hard-stops the turn (Stop button, chat delete, shutdown, or non-detached disconnect). */
  stop(reason: string = "user"): void {
    if (reason === "user" || reason === "shutdown" || reason === "delete") {
      // Explicit hard stop clears unconsumed steers so they do not surprise the user later.
      const dropped = this.pendingSteers.splice(0, this.pendingSteers.length);
      for (const ticket of dropped) this.emit({ type: "steer_cancelled", steerId: ticket.id });
    }
    if (!this.turnController.signal.aborted) {
      this.turnController.abort(reason);
    }
  }

  markFinished(): void {
    if (this.finished) return;
    this.finished = true;
    this.roundController = null;
    this.waitInterrupt = null;
    this.pendingApprovals.clear();
    this.pendingClarify = null;
    this.subscribers.clear();
    this.resolveDone();
  }

  snapshot(queued: QueuedFollowUp[]): LiveRunSnapshot {
    return {
      active: !this.finished,
      runId: this.runId,
      surface: this.surface,
      startedAt: this.startedAt,
      seq: this.seq,
      pendingApprovals: [...this.pendingApprovals.values()],
      pendingClarify: this.pendingClarify,
      pendingSteers: this.pendingSteers.map((ticket) => this.toPendingSteer(ticket)),
      queued,
    };
  }

  private toPendingSteer(ticket: SteerTicket): PendingSteer {
    return {
      id: ticket.id,
      content: ticket.content,
      ...(ticket.attachments ? { attachments: ticket.attachments } : {}),
      createdAt: ticket.createdAt,
      status: "pending",
    };
  }
}

/**
 * Registry of all live server-owned conversation tasks.
 */
export class TaskRunner {
  private readonly tasks = new Map<string, ActiveTask>();

  has(conversationId: string): boolean {
    return this.tasks.has(conversationId);
  }

  get(conversationId: string): ActiveTask | undefined {
    return this.tasks.get(conversationId);
  }

  /** Claims the active slot for a conversation synchronously before any await. */
  claim(conversationId: string, options: { detached?: boolean } = {}): ActiveTask | null {
    if (this.tasks.has(conversationId)) return null;
    const task = new ActiveTask(conversationId, options);
    this.tasks.set(conversationId, task);
    return task;
  }

  /** Releases the slot only if `task` is still the registered instance (ABA-safe). */
  release(task: ActiveTask): void {
    task.markFinished();
    if (this.tasks.get(task.conversationId) === task) {
      this.tasks.delete(task.conversationId);
    }
  }

  listActive(): Array<{ conversationId: string; runId: string | null }> {
    return [...this.tasks.values()].map((task) => ({
      conversationId: task.conversationId,
      runId: task.runId,
    }));
  }

  stopAll(reason = "shutdown"): void {
    for (const task of [...this.tasks.values()]) {
      task.stop(reason);
    }
  }

  async waitForAll(): Promise<void> {
    await Promise.allSettled([...this.tasks.values()].map((task) => task.done));
  }
}
