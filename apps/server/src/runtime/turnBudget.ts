/**
 * Step budget for one turn.
 *
 * Every turn starts with a budget for its surface (chat, make, project). Small top-ups for steers,
 * repairs and continuations stay under STEP_CEILING, as before. A long piece of work in a linked
 * folder can go further on its own: when the budget runs out while the turn is still changing
 * files, passing commands or finishing plan steps, the budget grows by AUTO_EXTENSION_ROUNDS, up to
 * LONG_HORIZON_CEILING. A turn that only reads, repeats itself or keeps failing still pauses at the
 * budget, so the user can say "keep going".
 */

/** The ceiling for the small top-ups a turn gets for steers, repairs and continuations. */
export const STEP_CEILING = 40;
/** Steps one turn may never pass, however much progress it makes. */
export const LONG_HORIZON_CEILING = 120;
/** Steps added each time a productive turn reaches its budget. */
export const AUTO_EXTENSION_ROUNDS = 12;
/** Progress must be this recent (in steps) for the budget to grow. */
export const PROGRESS_WINDOW_ROUNDS = 8;

export interface ExtensionContext {
  /** The step about to run (0-based). */
  round: number;
  /** Only work in a linked folder or on the computer grows on its own. */
  eligible: boolean;
  /** The loop guard has nudged or asked for a final answer: the turn is stuck, not productive. */
  stuck: boolean;
  /** Steps in the turn's checklist, if it has one. */
  plan?: ReadonlyArray<{ status: string }>;
}

export class TurnProgress {
  private lastProgressRound = -1;
  private extensions = 0;
  private currentRound = 0;

  /** The step now running, so progress noted by tool callbacks lands on it. */
  setRound(round: number): void {
    this.currentRound = round;
  }

  /** A file changed, a command passed, or a plan step was finished during the current step. */
  noteProgress(): void {
    this.lastProgressRound = this.currentRound;
  }

  get extensionCount(): number {
    return this.extensions;
  }

  /** Upper bound for the small top-ups. It rises with each automatic extension. */
  ceiling(): number {
    return Math.min(LONG_HORIZON_CEILING, STEP_CEILING + this.extensions * AUTO_EXTENSION_ROUNDS);
  }

  /** Whether the turn made progress in the last PROGRESS_WINDOW_ROUNDS steps before `round`. */
  recentlyProductive(round: number): boolean {
    return this.lastProgressRound >= 0 && round - this.lastProgressRound <= PROGRESS_WINDOW_ROUNDS;
  }

  /**
   * Called when the turn reaches its last step. Returns the new budget when the turn earns more
   * steps, or null when it should wrap up.
   */
  tryExtend(budget: number, context: ExtensionContext): number | null {
    if (!context.eligible || context.stuck) return null;
    if (!this.recentlyProductive(context.round)) return null;
    // A checklist with every step finished means the work is done; let the turn write its answer.
    if (context.plan && context.plan.length > 0 && context.plan.every((step) => step.status === "done" || step.status === "skipped")) {
      return null;
    }
    const next = Math.min(LONG_HORIZON_CEILING, budget + AUTO_EXTENSION_ROUNDS);
    if (next <= budget) return null;
    this.extensions += 1;
    return next;
  }
}
