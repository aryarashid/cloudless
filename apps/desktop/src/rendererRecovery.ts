/** Why Electron says a window's page process ended. */
export interface RenderProcessGoneDetails {
  reason?: string;
  exitCode?: number;
}

export type RendererCrashAction = "ignore" | "reload" | "ask";

export interface RendererCrashPolicy {
  /** Decides what to do about one ended page process. */
  onGone(details?: RenderProcessGoneDetails): RendererCrashAction;
  /** Forgets earlier crashes, after the person chose to reload. */
  reset(): void;
}

/**
 * Reloads a crashed window on its own a few times, then asks. The count covers a time window and
 * is not cleared when a page loads, so a page that loads and then crashes again cannot loop forever.
 */
export function createRendererCrashPolicy(
  { maxReloads = 3, windowMs = 60_000, now = Date.now }: { maxReloads?: number; windowMs?: number; now?: () => number } = {},
): RendererCrashPolicy {
  let crashes: number[] = [];
  return {
    onGone(details) {
      // A page that closed normally (the window closing, or the app quitting) is not a crash.
      if (details?.reason === "clean-exit") return "ignore";
      const at = now();
      crashes = crashes.filter((time) => at - time < windowMs);
      crashes.push(at);
      return crashes.length <= maxReloads ? "reload" : "ask";
    },
    reset() {
      crashes = [];
    },
  };
}

/** The dialog shown when the window keeps crashing. Button 0 reloads, button 1 quits. */
export function rendererCrashDialog(details?: RenderProcessGoneDetails) {
  const why = details?.reason === "oom" ? "It ran out of memory. " : "";
  return {
    type: "error" as const,
    title: "Cloudless window stopped",
    message: "The Cloudless window keeps stopping.",
    detail: `The window stopped several times in a minute. ${why}Your chats are kept. Reload to try again, or quit and reopen Cloudless.`,
    buttons: ["Reload", "Quit Cloudless"],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  };
}
