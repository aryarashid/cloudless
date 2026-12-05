/**
 * Turn loop guard & per-conversation crash guard.
 *
 * Combines Hermes's stuck-loop detection with T3 Code's crash-loop breaker so a small local model
 * cannot burn its entire step budget repeating failing or oscillating tool calls, and a repeatedly
 * failing conversation pauses its follow-up queue instead of spinning.
 */

export interface RoundToolSummary {
  name: string;
  arguments: string;
  ok: boolean;
  content: string;
}

export type LoopGuardVerdict =
  | { action: "continue" }
  | { action: "nudge"; note: string }
  | { action: "force_final"; reason: string };

const NUDGE_NOTE =
  "You are repeating the same steps without making progress. Try a different approach, or stop calling tools and explain clearly what you found and what is blocking you.";

export class TurnLoopGuard {
  private lastFingerprint: string | null = null;
  private previousFingerprint: string | null = null;
  private exactRepeatStreak = 0;
  private oscillationStreak = 0;
  private consecutiveFailureRounds = 0;
  private sameToolFailureKey: string | null = null;
  private sameToolFailureStreak = 0;
  private nudged = false;

  /**
   * Evaluates one completed tool round and returns whether the loop should continue,
   * inject a one-time course-correction nudge, or force a clean final answer.
   */
  observeRound(calls: readonly RoundToolSummary[]): LoopGuardVerdict {
    if (calls.length === 0) return { action: "continue" };

    const fingerprint = calls
      .map((call) => `${call.name}:${call.arguments.trim()}=>${call.ok ? "ok" : "err"}:${call.content}`)
      .join("\n");
    const successes = calls.filter((call) => call.ok).length;

    // 1. Exact consecutive repetition (same calls + same outcomes).
    if (fingerprint === this.lastFingerprint) {
      this.exactRepeatStreak += 1;
    } else {
      // 2. Two-step ping-pong oscillation (A -> B -> A -> B).
      if (this.previousFingerprint !== null && fingerprint === this.previousFingerprint && fingerprint !== this.lastFingerprint) {
        this.oscillationStreak += 1;
      } else {
        this.oscillationStreak = 0;
      }
      this.previousFingerprint = this.lastFingerprint;
      this.lastFingerprint = fingerprint;
      this.exactRepeatStreak = 0;
    }

    // 3. Consecutive all-failure rounds.
    this.consecutiveFailureRounds = successes === 0 ? this.consecutiveFailureRounds + 1 : 0;

    // 4. Same tool failing repeatedly even with slightly varied arguments.
    if (successes === 0 && calls.length === 1) {
      const key = calls[0]!.name;
      if (key === this.sameToolFailureKey) this.sameToolFailureStreak += 1;
      else {
        this.sameToolFailureKey = key;
        this.sameToolFailureStreak = 1;
      }
    } else {
      this.sameToolFailureKey = null;
      this.sameToolFailureStreak = 0;
    }

    // Hard wrap-up thresholds (matches existing 2-repeat / 2-failure guarantees while catching oscillation).
    if (this.exactRepeatStreak >= 2 || this.consecutiveFailureRounds >= 2) {
      return { action: "force_final", reason: this.exactRepeatStreak >= 2 ? "repeated_round" : "consecutive_failures" };
    }
    if (this.oscillationStreak >= 2 || this.sameToolFailureStreak >= 3) {
      if (!this.nudged) {
        this.nudged = true;
        return { action: "nudge", note: NUDGE_NOTE };
      }
      return { action: "force_final", reason: this.oscillationStreak >= 2 ? "oscillation" : "repeated_tool_failure" };
    }
    return { action: "continue" };
  }

  /** A user steer gives fresh direction, so loop counters reset cleanly. */
  resetOnSteer(): void {
    this.lastFingerprint = null;
    this.previousFingerprint = null;
    this.exactRepeatStreak = 0;
    this.oscillationStreak = 0;
    this.consecutiveFailureRounds = 0;
    this.sameToolFailureKey = null;
    this.sameToolFailureStreak = 0;
    this.nudged = false;
  }
}

/**
 * Tracks consecutive runtime failures per conversation so auto-draining queued follow-ups
 * stops safely if the engine or task keeps crashing.
 */
export class ConversationCrashGuard {
  private readonly crashes = new Map<string, number[]>();
  private readonly windowMs: number;
  private readonly maxCrashes: number;

  constructor(options: { windowMs?: number; maxCrashes?: number } = {}) {
    this.windowMs = options.windowMs ?? 120_000;
    this.maxCrashes = options.maxCrashes ?? 3;
  }

  recordFailure(conversationId: string, now = Date.now()): boolean {
    const cutoff = now - this.windowMs;
    const recent = (this.crashes.get(conversationId) ?? []).filter((ts) => ts >= cutoff);
    recent.push(now);
    this.crashes.set(conversationId, recent);
    return recent.length >= this.maxCrashes;
  }

  recordSuccess(conversationId: string): void {
    this.crashes.delete(conversationId);
  }

  isTripped(conversationId: string, now = Date.now()): boolean {
    const cutoff = now - this.windowMs;
    const recent = (this.crashes.get(conversationId) ?? []).filter((ts) => ts >= cutoff);
    if (recent.length === 0) {
      this.crashes.delete(conversationId);
      return false;
    }
    this.crashes.set(conversationId, recent);
    return recent.length >= this.maxCrashes;
  }

  forget(conversationId: string): void {
    this.crashes.delete(conversationId);
  }
}
