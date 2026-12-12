import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";

/** Counts whole seconds since `since`, ticking once a second while `running`. */
export function useElapsedSeconds(since: number | null, running: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [running]);
  return since === null ? 0 : Math.max(0, Math.floor((now - since) / 1000));
}

/**
 * Below this width the sidebar floats over the chat instead of sitting beside it. Keep in step
 * with the `narrow` variant in index.css.
 */
export const NARROW_QUERY = "(max-width: 719.98px)";

export function useMediaQuery(query: string): boolean {
  return useSyncExternalStore(
    (listener) => {
      const list = window.matchMedia(query);
      list.addEventListener("change", listener);
      return () => list.removeEventListener("change", listener);
    },
    () => window.matchMedia(query).matches,
    () => false,
  );
}

/** The window is too narrow to show the sidebar and the chat side by side. */
export const useIsNarrow = () => useMediaQuery(NARROW_QUERY);

/**
 * A function whose identity never changes but which always runs the latest version. Lets a
 * memoised row take a handler without re-rendering every time its parent does.
 */
export function useStableCallback<Args extends unknown[], Result>(
  callback: (...args: Args) => Result,
): (...args: Args) => Result {
  const latest = useRef(callback);
  useLayoutEffect(() => {
    latest.current = callback;
  });
  return useCallback((...args: Args) => latest.current(...args), []);
}
