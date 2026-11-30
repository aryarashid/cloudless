import type { BrowserPreviewSnapshot, SimulatorDevice } from "@cloudless/shared";
import { useSyncExternalStore } from "react";

// ─────────────────────────────── The browser page ───────────────────────────────

export type PreviewSize = "desktop" | "mobile";

export const PREVIEW_SIZES: Record<PreviewSize, { width: number; height: number }> = {
  desktop: { width: 1280, height: 800 },
  mobile: { width: 390, height: 844 },
};

/** Which of the two sizes a page is closest to. */
export function previewSizeOf(snapshot: Pick<BrowserPreviewSnapshot, "width">): PreviewSize {
  return snapshot.width > 0 && snapshot.width <= 600 ? "mobile" : "desktop";
}

const ON_THIS_COMPUTER = /^(localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::1\])(?::\d+)?(?:[/?#]|$)/i;

/**
 * Turns what was typed into an address the browser can open. A bare "localhost:5173" becomes http,
 * a bare "example.com" becomes https. Null when it is not a web address at all.
 */
export function previewAddress(typed: string): string | null {
  const text = typed.trim();
  if (!text || /\s/.test(text)) return null;
  let candidate = text;
  if (!/^https?:\/\//i.test(text)) {
    // Something like "file:" or "javascript:" is not a page to open. "localhost:3000" is.
    if (/^[a-z][a-z0-9+.-]*:(?!\d)/i.test(text)) return null;
    candidate = `${ON_THIS_COMPUTER.test(text) ? "http" : "https"}://${text}`;
  }
  try {
    const url = new URL(candidate);
    if (!url.hostname || url.username || url.password) return null;
    // A single word such as "hello" is a search, not an address.
    if (!url.hostname.includes(".") && !ON_THIS_COMPUTER.test(url.host)) return null;
    return url.href;
  } catch {
    return null;
  }
}

/** The app's own wording for the reasons a page could not be opened. */
export function previewProblem(message: string): string {
  if (/busy/i.test(message)) return "The page is busy. Try again in a moment.";
  if (/loopback HTTP or public HTTPS/i.test(message)) {
    return "Only pages on this computer (http://localhost) and public https sites can be opened.";
  }
  if (/ERR_CONNECTION_REFUSED/i.test(message)) return "Nothing is answering at that address.";
  if (/ERR_NAME_NOT_RESOLVED/i.test(message)) return "That site couldn't be found.";
  if (/ERR_INTERNET_DISCONNECTED|ERR_NETWORK/i.test(message)) return "This computer isn't connected to the internet.";
  if (/timed? ?out/i.test(message)) return "The page took too long to load.";
  return message.trim() || "The page couldn't be opened.";
}

/** No page is open yet. This is the ordinary starting point, not a failure. */
export function isNothingOpen(message: string): boolean {
  return /preview first/i.test(message);
}

/** The live browser belongs to the desktop app. Elsewhere there is nothing to drive. */
export function isBrowserMissing(message: string, status: number): boolean {
  return status === 503 || /HTML preview first|desktop browser|not available/i.test(message);
}

/**
 * Decides whether a picture that failed to load may be taken again without being asked. It may,
 * once. A fresh picture has a fresh address each time, so counting by address would retry forever
 * when none of them can be shown. The allowance comes back only when a picture does load, or when
 * the person asks for a new one themselves.
 */
export interface RecoveryLatch {
  /** Call when a picture fails. True means take one more, and that was the only one. */
  tryRecover: () => boolean;
  /** Call when a picture loads, or when the person refreshes, opens, taps or navigates. */
  reset: () => void;
}

export function createRecoveryLatch(): RecoveryLatch {
  let spent = false;
  return {
    tryRecover: () => {
      if (spent) return false;
      spent = true;
      return true;
    },
    reset: () => {
      spent = false;
    },
  };
}

export interface PageProblem {
  kind: "Console" | "Page" | "Network" | "Pictures";
  text: string;
}

/** Everything that went wrong on the page, in the order a person would want to read it. */
export function pageProblems(snapshot: BrowserPreviewSnapshot): PageProblem[] {
  const list: PageProblem[] = [
    ...snapshot.pageErrors.map((text): PageProblem => ({ kind: "Page", text })),
    ...snapshot.consoleErrors.map((text): PageProblem => ({ kind: "Console", text })),
    ...snapshot.failedRequests.map((text): PageProblem => ({ kind: "Network", text })),
  ];
  if (snapshot.brokenImages > 0) {
    list.push({
      kind: "Pictures",
      text: snapshot.brokenImages === 1 ? "1 picture didn't load." : `${snapshot.brokenImages} pictures didn't load.`,
    });
  }
  return list.filter((problem) => problem.text.trim());
}

// There is one browser page for the whole app, so the last look at it is kept in one place. A reply
// that opens a page and the Browser tab both write here, and the tab redraws when it changes.

let latest: BrowserPreviewSnapshot | null = null;
const listeners = new Set<() => void>();

export function rememberPreview(snapshot: BrowserPreviewSnapshot | null): void {
  if (latest === snapshot) return;
  latest = snapshot;
  for (const listener of listeners) listener();
}

export const latestPreview = (): BrowserPreviewSnapshot | null => latest;

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useLatestPreview(): BrowserPreviewSnapshot | null {
  return useSyncExternalStore(subscribe, latestPreview, latestPreview);
}

// ─────────────────────────────── Simulators ───────────────────────────────

/**
 * A name for a device that stays the same while it starts and stops. An Android emulator changes
 * its id each time, so it is known by its name. An iPhone simulator keeps its id.
 */
export function deviceKey(device: SimulatorDevice): string {
  return device.platform === "android" ? `android:${device.name}` : `ios:${device.id}`;
}

/** The name to show. Android emulators are named like files, with underscores for spaces. */
export function deviceLabel(device: SimulatorDevice): string {
  return device.platform === "android" ? device.name.replace(/_+/g, " ").trim() || device.name : device.name;
}

/** Running devices first, then by name. Newer systems come before older ones of the same name. */
export function sortDevices(devices: readonly SimulatorDevice[]): SimulatorDevice[] {
  return [...devices].sort(
    (a, b) =>
      Number(b.state === "booted") - Number(a.state === "booted") ||
      a.name.localeCompare(b.name, undefined, { numeric: true }) ||
      b.runtime.localeCompare(a.runtime, undefined, { numeric: true }),
  );
}

/** Only an Android emulator can be touched from here. An iPhone simulator can only be looked at. */
export const canTap = (device: SimulatorDevice): boolean => device.platform === "android" && device.state === "booted";

/**
 * Where on the real screen a click on its picture lands, in whole pixels. The picture is usually
 * drawn smaller than the screen it shows.
 */
export function devicePoint(
  click: { x: number; y: number },
  shown: { width: number; height: number },
  screen: { width: number; height: number },
): { x: number; y: number } | null {
  if (!(shown.width > 0 && shown.height > 0 && screen.width > 0 && screen.height > 0)) return null;
  const clamp = (value: number, max: number) => Math.max(0, Math.min(max - 1, Math.round(value)));
  return {
    x: clamp((click.x / shown.width) * screen.width, screen.width),
    y: clamp((click.y / shown.height) * screen.height, screen.height),
  };
}
