import { useSyncExternalStore } from "react";

import { FALLBACK_THEMES, FRAME_TOKENS, type FrameTheme, type FrameToken } from "./visualFrame";

/**
 * Where each colour a visual may use comes from in the app's own theme. The names differ on
 * purpose: inside a visual `--accent` is the brand colour and `--muted` is quiet text, which is what
 * someone drawing a chart expects, while the app uses those names for surfaces.
 */
const SOURCES: Partial<Record<FrameToken, string>> = {
  "--bg": "--card",
  "--surface": "--secondary",
  "--fg": "--foreground",
  "--muted": "--muted-foreground",
  "--border": "--input",
  "--accent": "--primary",
  "--highlight": "--highlight",
  "--chart-1": "--chart-1",
  "--chart-2": "--chart-2",
  "--chart-3": "--chart-3",
  "--chart-4": "--chart-4",
  "--chart-5": "--chart-5",
  "--chart-6": "--chart-6",
};

function readTheme(): FrameTheme {
  const root = document.documentElement;
  const dark = root.classList.contains("dark");
  const fallback = dark ? FALLBACK_THEMES.dark : FALLBACK_THEMES.light;
  const style = window.getComputedStyle(root);
  const tokens = { ...fallback.tokens };
  for (const token of FRAME_TOKENS) {
    const source = SOURCES[token];
    const value = source ? style.getPropertyValue(source).trim() : "";
    // A value that still points at another variable would mean nothing inside the frame.
    if (value && !value.includes("var(")) tokens[token] = value;
  }
  return { dark, tokens };
}

let current: FrameTheme | null = null;
let observer: MutationObserver | null = null;
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (!observer) {
    // Anything read before the watcher started may be out of date.
    current = null;
    // One watcher for every visual on screen. The theme is a class on <html>.
    observer = new MutationObserver(() => {
      const next = readTheme();
      if (current && current.dark === next.dark) return;
      current = next;
      for (const notify of listeners) notify();
    });
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      observer?.disconnect();
      observer = null;
      current = null;
    }
  };
}

const snapshot = (): FrameTheme => (current ??= readTheme());

/** The live theme, in the names a visual uses. Changes when the app switches light and dark. */
export function useFrameTheme(): FrameTheme {
  return useSyncExternalStore(subscribe, snapshot, () => FALLBACK_THEMES.light);
}

/** The theme right now, for a one-off such as saving a file. */
export const currentFrameTheme = (): FrameTheme => (observer ? snapshot() : readTheme());
