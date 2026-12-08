import type { MemoryCategory, MemoryEntry, RunRecord } from "@cloudless/shared";
import { isPromptInjectionMemory, MEMORY_LIMITS, normalizeMemoryContent } from "./memoryGuard.js";
import { redactSecrets } from "./secretRedactor.js";

/**
 * Digest of one completed turn passed into the idle learning loop.
 * Holds only concise structured facts — never raw tool dumps or full file contents.
 */
export interface TurnLearningDigest {
  conversationId: string;
  runId: string;
  modelId: string;
  userPrompt: string;
  steers: readonly string[];
  assistantSummary: string;
  run: RunRecord;
  /** True when the conversation contains untrusted external data (web, connections, found workflows, attachments). */
  tainted: boolean;
  workspaceName?: string | null;
}

export interface LearnedMemoryCandidate {
  category: MemoryCategory;
  content: string;
}

export interface LearningLoopDeps {
  isEnabled: () => boolean;
  getActiveModelId: () => string | null;
  listMemories: () => MemoryEntry[];
  addMemory: (category: MemoryCategory, content: string, options: { source: "learned"; sourceConversationId: string }) => MemoryEntry;
  /** Removes one memory. With it, a full category makes room by dropping its oldest untouched learned notes. */
  removeMemory?: (id: string) => void;
  /** Runs a single low-token extraction on the already-loaded model. Never swaps models. */
  extractNotes: (prompt: string, modelId: string, signal: AbortSignal) => Promise<string>;
  onLearned?: (conversationId: string, entry: MemoryEntry) => void;
  /** Quiet window after the last live turn ends before background review runs. Default 15 seconds. */
  idleSettleMs?: number;
}

const DEFAULT_IDLE_SETTLE_MS = 15_000;
const MAX_LEARNED_PER_REVIEW = 2;
const MAX_NOTE_CHARS = 180;
const MIN_NOTE_CHARS = 12;

export const LEARNING_SYSTEM_PROMPT = [
  "You extract at most 2 concise, reusable facts from a finished assistant task so Cloudless improves over time.",
  "Return ONLY a JSON object with shape: {\"notes\":[{\"category\":\"preferences\"|\"notes\",\"content\":\"...\"}]}",
  "Use \"preferences\" for lasting user style/workflow preferences (e.g. from user corrections or steering).",
  "Use \"notes\" for concrete project facts, check commands, or pitfalls discovered after fixing a failure.",
  "Each content must be one plain sentence under 160 characters. Never include secrets, tokens, or one-off task details.",
  "If nothing durable is worth remembering, return {\"notes\":[]}.",
].join("\n");

/**
 * Heuristic gate (inspired by Hermes `review_signals.py`): only review turns that carry a genuine
 * learning signal, so ordinary Q&A costs zero extra local compute.
 */
export function shouldReviewTurn(digest: TurnLearningDigest): boolean {
  if (digest.tainted) return false;
  if (digest.run.status !== "done") return false;
  // Signal 1: User steered or corrected the assistant mid-turn.
  if (digest.steers.length > 0) return true;
  // Signal 2: A tool failed and a later step in the same run succeeded (failure-then-fix discovery).
  let sawFailure = false;
  for (const tool of digest.run.tools) {
    if (tool.ok === false) sawFailure = true;
    else if (sawFailure && tool.ok === true) return true;
  }
  // Signal 3: Multi-step project task that modified files or passed a check.
  if (digest.run.toolCount >= 4 && (digest.run.files.length > 0 || digest.run.lastCheck?.outcome === "exit_ok")) {
    return true;
  }
  return false;
}

/** Builds a compact, secret-redacted prompt summarizing what happened in the finished turn. */
export function buildLearningPrompt(digest: TurnLearningDigest, existingMemories: readonly MemoryEntry[]): string {
  const lines: string[] = [];
  if (digest.workspaceName) lines.push(`Project folder: ${redactSecrets(digest.workspaceName.slice(0, 120)).text}`);
  lines.push(`User request: ${redactSecrets(digest.userPrompt.slice(0, 400)).text}`);
  if (digest.steers.length > 0) {
    lines.push("Mid-turn user guidance:");
    for (const steer of digest.steers.slice(0, 3)) {
      lines.push(`- ${redactSecrets(steer.slice(0, 240)).text}`);
    }
  }
  if (digest.run.files.length > 0) {
    const names = [...new Set(digest.run.files.map((f) => redactSecrets(f.path).text))].slice(0, 8);
    lines.push(`Files changed: ${names.join(", ")}`);
  }
  if (digest.run.lastCheck) {
    lines.push(`Check run: ${redactSecrets(digest.run.lastCheck.command.slice(0, 160)).text} (${digest.run.lastCheck.outcome})`);
  }
  const failures = digest.run.tools.filter((t) => t.ok === false).slice(0, 3);
  if (failures.length > 0) {
    lines.push(
      `Issues hit earlier: ${failures
        .map((t) => `${t.label}${t.summary ? ` (${redactSecrets(t.summary.slice(0, 140)).text})` : ""}`)
        .join("; ")}`,
    );
  }
  if (digest.assistantSummary.trim()) {
    lines.push(`Outcome: ${redactSecrets(digest.assistantSummary.slice(0, 400)).text}`);
  }
  if (existingMemories.length > 0) {
    lines.push("Already remembered (do not repeat):");
    for (const entry of existingMemories.slice(0, 12)) {
      lines.push(`- ${entry.content.slice(0, 120)}`);
    }
  }
  return lines.join("\n");
}

function normalizeForDedup(text: string): string {
  return text.normalize("NFKC").toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

/** Parses and validates JSON output from the idle learning pass, screening every candidate. */
export function parseLearnedCandidates(raw: string, existing: readonly MemoryEntry[]): LearnedMemoryCandidate[] {
  const trimmed = raw.trim();
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start === -1 || end <= start) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed.slice(start, end + 1));
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== "object" || !Array.isArray((parsed as { notes?: unknown }).notes)) return [];

  const existingNorms = existing.map((entry) => normalizeForDedup(entry.content));
  const accepted: LearnedMemoryCandidate[] = [];
  for (const item of (parsed as { notes: unknown[] }).notes) {
    if (accepted.length >= MAX_LEARNED_PER_REVIEW) break;
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const category: MemoryCategory = record.category === "preferences" ? "preferences" : "notes";
    if (typeof record.content !== "string") continue;
    // Screen RAW content before normalization or redaction so secrets and multiline role injections
    // cannot slip past isPromptInjectionMemory().
    if (isPromptInjectionMemory(record.content)) continue;
    if (redactSecrets(record.content).redactedCount > 0) continue;
    const cleaned = normalizeMemoryContent(record.content);
    if (cleaned.length < MIN_NOTE_CHARS || cleaned.length > MAX_NOTE_CHARS) continue;
    if (/\[REDACTED(?::[^\]]+)?\]/i.test(cleaned)) continue;
    const norm = normalizeForDedup(cleaned);
    if (!norm) continue;
    const isDup =
      existingNorms.some((prev) => prev === norm || (prev.length >= 20 && (prev.includes(norm) || norm.includes(prev)))) ||
      accepted.some((prev) => normalizeForDedup(prev.content) === norm);
    if (isDup) continue;
    accepted.push({ category, content: cleaned });
  }
  return accepted;
}

/**
 * Foreground-first idle background review queue (inspired by Hermes `review_idle_queue.py` + `background_review.py`).
 *
 * - Coalesces by conversationId (newest finished turn wins).
 * - Waits until zero live turns are active for `idleSettleMs` before running.
 * - Immediately cancels any in-flight review when a new live turn starts so foreground chat is never slowed.
 * - Runs only on the already-loaded model (never triggers a model swap).
 */
export class LearningIdleQueue {
  private readonly pending = new Map<string, TurnLearningDigest>();
  private liveTurns = 0;
  private timer: NodeJS.Timeout | null = null;
  private activeReview: AbortController | null = null;
  private stopped = false;
  private readonly idleSettleMs: number;

  constructor(private readonly deps: LearningLoopDeps) {
    this.idleSettleMs = deps.idleSettleMs ?? DEFAULT_IDLE_SETTLE_MS;
  }

  noteTurnStarted(): void {
    this.liveTurns += 1;
    this.clearTimer();
    if (this.activeReview && !this.activeReview.signal.aborted) {
      this.activeReview.abort("live_turn");
    }
  }

  noteTurnFinished(): void {
    this.liveTurns = Math.max(0, this.liveTurns - 1);
    if (this.liveTurns === 0 && this.pending.size > 0 && !this.stopped) {
      this.schedule();
    }
  }

  enqueue(digest: TurnLearningDigest): boolean {
    if (this.stopped || !this.deps.isEnabled() || !shouldReviewTurn(digest)) return false;
    this.pending.set(digest.conversationId, digest);
    if (this.liveTurns === 0 && !this.activeReview) this.schedule();
    return true;
  }

  pendingCount(): number {
    return this.pending.size;
  }

  stop(): void {
    this.stopped = true;
    this.clearTimer();
    this.pending.clear();
    if (this.activeReview && !this.activeReview.signal.aborted) {
      this.activeReview.abort("shutdown");
    }
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private schedule(): void {
    this.clearTimer();
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.drainOne();
    }, this.idleSettleMs);
    this.timer.unref();
  }

  /**
   * Learned notes roll over instead of stopping when a category is full: the oldest learned notes
   * the user never edited go first, until the new one fits. Notes the user wrote or edited are
   * never removed, so when only those fill the category the new note is skipped as before.
   */
  private makeRoom(category: MemoryCategory, incomingChars: number): void {
    const remove = this.deps.removeMemory;
    if (!remove) return;
    const inCategory = this.deps.listMemories().filter((entry) => entry.category === category);
    let used = inCategory.reduce((sum, entry) => sum + entry.content.length, 0);
    const limit = MEMORY_LIMITS[category];
    if (used + incomingChars <= limit) return;
    const removable = inCategory
      .filter((entry) => entry.source === "learned" && entry.updatedAt === entry.createdAt)
      .sort((a, b) => a.createdAt - b.createdAt);
    const freeable = removable.reduce((sum, entry) => sum + entry.content.length, 0);
    // Only remove anything when the removals are enough for the new note.
    if (used - freeable + incomingChars > limit) return;
    for (const entry of removable) {
      if (used + incomingChars <= limit) break;
      remove(entry.id);
      used -= entry.content.length;
    }
  }

  private async drainOne(): Promise<void> {
    if (this.stopped || this.liveTurns > 0 || this.activeReview || this.pending.size === 0) return;
    if (!this.deps.isEnabled()) {
      this.pending.clear();
      return;
    }
    const next = this.pending.entries().next();
    if (next.done) return;
    const [conversationId, digest] = next.value;
    this.pending.delete(conversationId);

    // Never swap models for background learning: run only if the model is still the active loaded one.
    const activeModel = this.deps.getActiveModelId();
    if (!activeModel || activeModel !== digest.modelId) {
      if (this.pending.size > 0 && this.liveTurns === 0 && !this.stopped) this.schedule();
      return;
    }

    const controller = new AbortController();
    this.activeReview = controller;
    try {
      const existing = this.deps.listMemories();
      const prompt = buildLearningPrompt(digest, existing);
      const raw = await this.deps.extractNotes(prompt, digest.modelId, controller.signal);
      if (controller.signal.aborted || this.stopped || !this.deps.isEnabled()) return;
      const candidates = parseLearnedCandidates(raw, this.deps.listMemories());
      for (const candidate of candidates) {
        try {
          this.makeRoom(candidate.category, candidate.content.length);
          const saved = this.deps.addMemory(candidate.category, candidate.content, {
            source: "learned",
            sourceConversationId: digest.conversationId,
          });
          this.deps.onLearned?.(digest.conversationId, saved);
        } catch {
          // Capacity or validation limit reached; skip silently.
        }
      }
    } catch {
      // Best-effort background learning: never surfaces errors to the user.
    } finally {
      if (this.activeReview === controller) this.activeReview = null;
      if (this.pending.size > 0 && this.liveTurns === 0 && !this.stopped) this.schedule();
    }
  }
}
