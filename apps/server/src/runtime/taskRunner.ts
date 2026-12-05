import { randomBytes } from "node:crypto";
import { closeSync, openSync, readSync, unlinkSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  AgentSurface,
  ChatAttachment,
  ChatStreamEvent,
  ClarifyQuestionRequest,
  LiveRunSnapshot,
  PendingSteer,
  QueuedFollowUp,
  RunStatus,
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

// Count original sequence pieces as well as UTF-8 payload bytes. Coalescing is a replay
// optimization and must never let a long stretch of identical event types bypass either cap.
const MAX_BUFFER_EVENTS = 16_384;
const MAX_BUFFER_BYTES = 2 * 1024 * 1024;

function isTextEvent(event: ChatStreamEvent): event is Extract<ChatStreamEvent, { delta: string }> {
  return event.type === "content_delta" || event.type === "reasoning_delta";
}

function canDrop(event: ChatStreamEvent): boolean {
  return isTextEvent(event) || event.type === "tool_progress" || event.type === "image_status";
}

/** Older state transitions remain replayable without keeping their payloads or an index in RAM. */
class ControlArchive {
  private readonly path = join(tmpdir(), `cloudless-replay-${randomBytes(16).toString("hex")}`);
  private readonly fd = openSync(this.path, "wx+", 0o600);
  private end = 0;
  lastSeq = 0;
  count = 0;

  constructor() {
    // An anonymous file on POSIX also disappears if the server exits unexpectedly.
    if (process.platform !== "win32") {
      try {
        unlinkSync(this.path);
      } catch (error) {
        closeSync(this.fd);
        throw error;
      }
    }
  }

  append(seq: number, event: ChatStreamEvent): void {
    const payload = Buffer.from(JSON.stringify(event));
    const header = Buffer.allocUnsafe(12);
    header.writeDoubleLE(seq);
    header.writeUInt32LE(payload.length, 8);
    let position = this.end;
    for (const buffer of [header, payload]) {
      let offset = 0;
      while (offset < buffer.length) {
        const n = writeSync(this.fd, buffer, offset, buffer.length - offset, position);
        if (!n) throw new Error("Could not write task replay record.");
        offset += n;
        position += n;
      }
    }
    // A failed write leaves the previous records intact. The next append starts at this.end.
    this.end = position;
    this.lastSeq = seq;
    this.count++;
  }

  *entriesAfter(afterSeq: number): Generator<SequencedEvent> {
    if (afterSeq >= this.lastSeq) return;
    const read = (buffer: Buffer, position: number) => {
      let offset = 0;
      while (offset < buffer.length) {
        const n = readSync(this.fd, buffer, offset, buffer.length - offset, position + offset);
        if (!n) throw new Error("Incomplete task replay record.");
        offset += n;
      }
    };
    const header = Buffer.allocUnsafe(12);
    for (let position = 0; position < this.end;) {
      read(header, position);
      const seq = header.readDoubleLE();
      const length = header.readUInt32LE(8);
      position += header.length;
      if (seq > afterSeq) {
        const payload = Buffer.allocUnsafe(length);
        read(payload, position);
        yield { seq, event: JSON.parse(payload.toString("utf8")) as ChatStreamEvent };
      }
      position += length;
    }
  }

  close(): void {
    closeSync(this.fd);
    if (process.platform === "win32") unlinkSync(this.path);
  }
}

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
  /** Final run outcome recorded when the task releases its slot (done, stopped, failed, paused, interrupted). */
  finalStatus: RunStatus | null = null;
  private roundController: AbortController | null = null;
  private waitInterrupt: (() => void) | null = null;
  private finished = false;
  private seq = 0;
  private readonly log: Array<{ seq: number; event: ChatStreamEvent; bytes: number } | undefined> = [];
  private head = 0;
  private bufferedEvents = 0;
  private bufferedBytes = 0;
  private droppedEvents = 0;
  private archive?: ControlArchive;
  private readonly subscribers = new Set<TaskEventListener>();
  private readonly pendingSteers: SteerTicket[] = [];
  private readonly discardedSteers: SteerTicket[] = [];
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
    // Another steer may have arrived while the previous batch was being applied.
    if (this.pendingSteers.length) controller.abort("steer");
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
    if (this.finished) return this.seq;
    const seq = this.seq + 1;
    this.bufferEvent(seq, event);
    this.seq = seq;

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

    for (const listener of [...this.subscribers]) {
      try {
        listener(seq, event);
      } catch {
        // A broken subscriber never affects the running task or other subscribers.
      }
    }
    return seq;
  }

  /** Payload bytes exclude object overhead, which the independent event cap bounds. */
  getBufferStats() {
    return {
      bufferedEvents: this.bufferedEvents,
      bufferedBytes: this.bufferedBytes,
      maxEvents: MAX_BUFFER_EVENTS,
      maxBytes: MAX_BUFFER_BYTES,
      archivedEvents: this.archive?.count ?? 0,
      droppedEvents: this.droppedEvents,
    };
  }

  private evict(seq: number, event: ChatStreamEvent): void {
    if (canDrop(event)) {
      this.droppedEvents++;
    } else {
      this.archive ??= new ControlArchive();
      this.archive.append(seq, event);
    }
  }

  private bufferEvent(seq: number, event: ChatStreamEvent): void {
    const bytes = Buffer.byteLength(isTextEvent(event) ? event.delta : JSON.stringify(event));
    if (bytes > MAX_BUFFER_BYTES && canDrop(event)) {
      this.droppedEvents++;
      return;
    }
    while (
      this.bufferedEvents > 0 &&
      (this.bufferedEvents >= MAX_BUFFER_EVENTS || this.bufferedBytes + bytes > MAX_BUFFER_BYTES)
    ) {
      const oldest = this.log[this.head]!;
      this.evict(oldest.seq, oldest.event);
      this.log[this.head] = undefined;
      this.head = (this.head + 1) % MAX_BUFFER_EVENTS;
      this.bufferedBytes -= oldest.bytes;
      this.bufferedEvents--;
    }
    if (bytes > MAX_BUFFER_BYTES) {
      this.evict(seq, event);
      return;
    }
    this.log[(this.head + this.bufferedEvents) % MAX_BUFFER_EVENTS] = { seq, event, bytes };
    this.bufferedEvents++;
    this.bufferedBytes += bytes;
  }

  private *replayAfter(afterSeq: number): Generator<SequencedEvent> {
    if (afterSeq >= this.seq) return;
    if (this.archive) yield* this.archive.entriesAfter(afterSeq);

    let pieces: string[] = [];
    let deltaType: "content_delta" | "reasoning_delta" | undefined;
    let lastSeq = 0;
    for (let i = 0; i < this.bufferedEvents; i++) {
      const { seq, event } = this.log[(this.head + i) % MAX_BUFFER_EVENTS]!;
      if (seq <= afterSeq) continue;
      if (deltaType && (event.type !== deltaType || seq !== lastSeq + 1)) {
        yield { seq: lastSeq, event: { type: deltaType, delta: pieces.join("") } };
        pieces = [];
        deltaType = undefined;
      }
      if (isTextEvent(event)) {
        pieces.push(event.delta);
        deltaType = event.type;
        lastSeq = seq;
      } else {
        yield { seq, event };
      }
    }
    if (deltaType) yield { seq: lastSeq, event: { type: deltaType, delta: pieces.join("") } };
  }

  /** Replays retained events after the cursor synchronously, then delivers live events. */
  subscribe(afterSeq: number, listener: TaskEventListener): () => void {
    for (const { seq, event } of this.replayAfter(afterSeq)) {
      try {
        listener(seq, event);
      } catch {
        return () => {};
      }
      if (this.finished) return () => {};
    }
    if (this.finished) return () => {};
    const live: TaskEventListener = (seq, event) => {
      if (seq > afterSeq) listener(seq, event);
    };
    this.subscribers.add(live);
    return () => { this.subscribers.delete(live); };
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
    const [removed] = this.pendingSteers.splice(index, 1);
    if (removed) this.discardedSteers.push(removed);
    this.emit({ type: "steer_cancelled", steerId });
    return true;
  }

  /** Atomically drains steers dropped by withdrawal or explicit stop so stored uploads can be cleaned up. */
  drainDiscardedSteers(): SteerTicket[] {
    if (this.discardedSteers.length === 0) return [];
    return this.discardedSteers.splice(0, this.discardedSteers.length);
  }

  hasPendingSteer(): boolean {
    return this.pendingSteers.length > 0;
  }

  /** Atomically drains all pending steers in arrival order. */
  drainPendingSteers(): SteerTicket[] {
    if (this.pendingSteers.length === 0) return [];
    return this.pendingSteers.splice(0, this.pendingSteers.length);
  }

  /** Restores unprocessed steers to the front of the pending queue if applying an earlier steer failed. */
  requeueSteersFront(tickets: readonly SteerTicket[]): void {
    if (tickets.length === 0 || this.finished) return;
    this.pendingSteers.unshift(...tickets);
  }

  /** Hard-stops the turn (Stop button, chat delete, shutdown, or non-detached disconnect). */
  stop(reason: string = "user"): void {
    if (reason === "user" || reason === "shutdown" || reason === "delete") {
      // Explicit hard stop clears unconsumed steers so they do not surprise the user later.
      const dropped = this.pendingSteers.splice(0, this.pendingSteers.length);
      for (const ticket of dropped) {
        this.discardedSteers.push(ticket);
        this.emit({ type: "steer_cancelled", steerId: ticket.id });
      }
    }
    if (!this.turnController.signal.aborted) {
      this.turnController.abort(reason);
    }
  }

  markFinished(status?: RunStatus): void {
    if (this.finished) return;
    this.finished = true;
    if (status !== undefined) this.finalStatus = status;
    this.roundController?.abort("finished");
    this.roundController = null;
    this.waitInterrupt = null;
    this.pendingApprovals.clear();
    this.pendingClarify = null;
    this.subscribers.clear();
    this.archive?.close();
    this.archive = undefined;
    this.log.length = 0;
    this.bufferedEvents = 0;
    this.bufferedBytes = 0;
    this.resolveDone();
  }

  snapshot(queued: QueuedFollowUp[]): LiveRunSnapshot {
    return {
      active: !this.finished,
      runId: this.runId,
      surface: this.surface,
      startedAt: this.startedAt,
      seq: this.seq,
      // Only a hard stop aborts the turn. A steer aborts one round and is not a stop.
      stopping: this.turnController.signal.aborted,
      pendingApprovals: [...this.pendingApprovals.values()],
      pendingClarify: this.pendingClarify,
      pendingSteers: this.pendingSteers.map((ticket) => this.toPendingSteer(ticket)),
      queued,
    };
  }

  private toPendingSteer(ticket: SteerTicket): PendingSteer {
    const attachments = ticket.attachments?.map(({ dataUrl: _dataUrl, seenText: _seenText, ...file }) => file);
    return {
      id: ticket.id,
      content: ticket.content,
      ...(attachments?.length ? { attachments } : {}),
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
  release(task: ActiveTask, status?: RunStatus): void {
    task.markFinished(status);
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
