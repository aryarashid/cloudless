/** The parts of Electron's powerSaveBlocker this uses, so the logic can be tested without Electron. */
export interface PowerBlocker {
  start(): number;
  stop(id: number): void;
  isStarted(id: number): boolean;
}

export interface KeepAwake {
  /** True keeps the computer from sleeping; anything else lets it sleep again. */
  set(active: unknown): void;
  /** Lets the computer sleep again. Called when the window closes, the renderer goes away, or the app quits. */
  release(): void;
  readonly active: boolean;
}

/**
 * Keeps the computer awake while a reply is working. The window asks with true when a reply
 * starts and false when the last one ends. One blocker is held however often it asks, and it is
 * let go when the window that asked goes away, so a closed or crashed window never keeps the
 * computer up.
 */
export function createKeepAwake(blocker: PowerBlocker): KeepAwake {
  let id: number | null = null;

  const release = () => {
    if (id === null) return;
    const held = id;
    id = null;
    try {
      if (blocker.isStarted(held)) blocker.stop(held);
    } catch {
      // Already gone: nothing left to let go of.
    }
  };

  return {
    set(active) {
      if (active !== true) {
        release();
        return;
      }
      if (id !== null && blocker.isStarted(id)) return;
      id = blocker.start();
    },
    release,
    get active() {
      return id !== null;
    },
  };
}
