import type { DesktopBridge } from "@cloudless/shared";
import { cx, type CxOptions } from "class-variance-authority";
import { twMerge } from "tailwind-merge";

/** Joins class names and resolves conflicting Tailwind utilities, last one wins. */
export function cn(...inputs: CxOptions): string {
  return twMerge(cx(...inputs));
}

/** The Electron preload bridge. Undefined when Cloudless runs in a plain browser tab. */
export function desktopBridge(): DesktopBridge | undefined {
  return typeof window === "undefined" ? undefined : window.cloudless;
}

const bridge = desktopBridge();
const navigatorPlatform = typeof navigator === "undefined" ? "" : navigator.platform;

export const isDesktop = Boolean(bridge);
export const isMac = bridge ? bridge.platform === "darwin" : /Mac|iPhone|iPad/.test(navigatorPlatform);
/** Only the macOS desktop window draws traffic lights over the page. */
export const isMacDesktop = bridge?.platform === "darwin";

/** Height of the draggable strip along the top of every screen. */
export const TITLEBAR_HEIGHT = 48;
/** Space the macOS traffic lights need at the left edge of the titlebar. */
export const TRAFFIC_LIGHT_INSET = 78;

/** Popups keep clear of the titlebar in the desktop window, where it holds the window controls. */
export function nativeTitlebarHeight(): number {
  return isDesktop ? TITLEBAR_HEIGHT : 0;
}

export function isModKey(event: { metaKey: boolean; ctrlKey: boolean }): boolean {
  return isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
}

/** "⌘N" on a Mac, "Ctrl+N" elsewhere. */
export function shortcutLabel(key: string): string {
  return isMac ? `⌘${key}` : `Ctrl+${key}`;
}

export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // The async clipboard is refused without focus or a secure origin, so fall back to a selection copy.
    const field = document.createElement("textarea");
    field.value = text;
    field.setAttribute("readonly", "");
    field.style.position = "fixed";
    field.style.opacity = "0";
    document.body.append(field);
    field.select();
    let copied = false;
    try {
      copied = document.execCommand("copy");
    } catch {
      copied = false;
    }
    field.remove();
    return copied;
  }
}

/** Opens a link in the person's browser, never inside the app window. */
export function openExternal(url: string): void {
  const desktop = desktopBridge();
  if (desktop) {
    void desktop.openExternal(url).catch(() => undefined);
    return;
  }
  window.open(url, "_blank", "noopener,noreferrer");
}

export function readStored(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function writeStored(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Storage can be blocked. The setting then lasts for this session only.
  }
}

export function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}
