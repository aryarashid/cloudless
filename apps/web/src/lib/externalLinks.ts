import { createContext, useSyncExternalStore } from "react";

import { desktopBridge, openExternal } from "./utils";

/**
 * Where a link in a reply goes when it is clicked. In most chats it opens in the person's browser
 * at once. In a chat that has used a workflow found on this computer, the full address is shown and
 * the person is asked first: the desktop app asks in its own window, and a browser tab asks here.
 */

/** True inside a chat that has used a workflow found on this computer. */
export const ConfirmLinksContext = createContext(false);

/** A link waiting for the person's answer, as the question shows it. */
export interface PendingLink {
  /** The whole address, as the browser reads it and as it will be opened. */
  address: string;
  /** The site it goes to. Empty for a mail link. */
  site: string;
}

/** What the question in the page says. The desktop app asks the same thing in its own window. */
export const LINK_QUESTION = {
  title: "Open this link?",
  why: "A workflow found on this computer was used in this chat, so Cloudless asks before it opens a link.",
  site: "Site",
  email: "This link starts an email.",
  open: "Open",
  cancel: "Cancel",
} as const;

const ASKED_ABOUT = new Set(["http:", "https:", "mailto:"]);

/** A web or mail link read the way the browser will read it, so the question shows where it really goes. */
export function readLink(value: string): PendingLink | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  return ASKED_ABOUT.has(url.protocol) ? { address: url.href, site: url.host } : null;
}

let pending: PendingLink | null = null;
const listeners = new Set<() => void>();

function setPending(next: PendingLink | null): void {
  pending = next;
  for (const listener of listeners) listener();
}

/** The link the page is asking about, if any. */
export const pendingLink = (): PendingLink | null => pending;

export function usePendingLink(): PendingLink | null {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    pendingLink,
    () => null,
  );
}

/** Opens a link from a reply. `confirmFirst` is set in a chat that has used a found workflow. */
export function openLink(url: string, confirmFirst: boolean): void {
  if (!confirmFirst) {
    openExternal(url);
    return;
  }
  const desktop = desktopBridge();
  if (desktop) {
    // The app shows the address and asks. If the call fails the link stays closed.
    void desktop.openExternal(url, { confirmFirst: true }).catch(() => undefined);
    return;
  }
  // One question at a time, so the address on screen is always the one "Open" opens.
  const link = readLink(url);
  if (link && !pending) setPending(link);
}

/** The part of a click this file needs, so the handlers can be tried without a page. */
interface LinkClick {
  button: number;
  preventDefault: () => void;
}

/**
 * What a link in a reply does when it is clicked. A click never navigates the app window. In a chat
 * that asks first, a middle click would open the link with no question, so it takes the same path.
 * `external` says the link is a web or mail link. Any other link goes nowhere.
 */
export function replyLinkHandlers(
  href: string | undefined,
  external: boolean,
  confirmFirst: boolean,
): { onClick: (event: LinkClick) => void; onAuxClick?: (event: LinkClick) => void } {
  const follow = (event: LinkClick) => {
    event.preventDefault();
    if (external && href) openLink(href, confirmFirst);
  };
  if (!confirmFirst) return { onClick: follow };
  return {
    onClick: follow,
    onAuxClick: (event) => {
      if (event.button === 1) follow(event);
    },
  };
}

/** The person's answer to the question in the page. Only "Open" opens the link. */
export function answerPendingLink(open: boolean): void {
  const link = pending;
  if (!link) return;
  setPending(null);
  if (open) window.open(link.address, "_blank", "noopener,noreferrer");
}

/**
 * Tells the desktop app whether the chat on screen has used a found workflow, so links the window
 * would open by itself ask first too. Nothing to tell in a browser or an older app.
 */
export function confirmWindowLinks(active: boolean): void {
  void desktopBridge()
    ?.setConfirmExternalLinks?.(active)
    ?.catch(() => undefined);
}
