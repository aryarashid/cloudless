import type { MessageBoxOptions } from "electron";

import { externalUrl } from "./externalUrl";

/** The answer that opens the link. Any other answer, or none, opens nothing. */
export const OPEN_BUTTON = 0;
const CANCEL_BUTTON = 1;

// No real site has a longer name, and a name this long still fits the question.
const LONGEST_SITE_NAME = 253;
// An address up to this long is shown whole. A longer one is not opened from a chat that asks first.
const LONGEST_ADDRESS = 2_000;

const WHY = "A workflow found on this computer was used in this chat, so Cloudless asks before it opens a link.";
const WHY_NOT = "A workflow found on this computer was used in this chat, so Cloudless opens a link only after it has shown you the full address.";

const whereItGoes = (url: URL): string => {
  if (url.hostname.length > LONGEST_SITE_NAME) throw new Error("This link's site name is too long to show.");
  return url.protocol === "mailto:" ? "This link starts an email." : `Site: ${url.host}`;
};

/**
 * The question asked before a link opens. It names the site on a line of its own and shows the
 * whole address that will open, taken from the parsed link, so it holds no hidden characters, reads
 * the way the browser will read it, and leaves no part out. Cancel is the default button, so the
 * Return key never opens the link. Throws for a link whose site name or address is too long to show
 * whole: such a link is not opened.
 */
export function linkQuestion(url: URL): MessageBoxOptions {
  const where = whereItGoes(url);
  if (url.href.length > LONGEST_ADDRESS) throw new Error("This link's address is too long to show.");
  return {
    type: "question",
    message: "Open this link?",
    detail: `${where}\n\nAddress: ${url.href}\n\n${WHY}`,
    buttons: ["Open", "Cancel"],
    defaultId: CANCEL_BUTTON,
    cancelId: CANCEL_BUTTON,
    noLink: true,
  };
}

/**
 * What the person is told when a link's address is too long to show whole. Part of such an address
 * could hide what it sends, so the link is not opened and there is nothing to choose.
 */
export function linkNotOpenedNote(url: URL): MessageBoxOptions {
  return {
    type: "info",
    message: "This link was not opened",
    detail: `${whereItGoes(url)}\n\nIts address is ${url.href.length.toLocaleString("en-US")} characters long, too long to show in full.\n\n${WHY_NOT}`,
    buttons: ["OK"],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  };
}

/** True for an address inside the app itself. Every other address is an external link. */
export function isAppAddress(value: unknown, appAddress: string): boolean {
  try {
    const origin = new URL(value as string).origin;
    // Addresses with no origin of their own, such as data: links, all report "null".
    return origin !== "null" && origin === new URL(appAddress).origin;
  } catch {
    return false;
  }
}

/** The parts of Electron this uses, so the logic can be tested without Electron. */
export interface ExternalLinkParts {
  /** Shows the question and resolves with the number of the button pressed. */
  ask(question: MessageBoxOptions): Promise<number>;
  /** Hands the address to the system, which opens the browser or the email app. */
  open(href: string): Promise<void>;
}

export interface ExternalLinks {
  /**
   * Opens a link the page sent. It asks first only when the page sent `confirmFirst: true`, and then
   * resolves without opening unless the person chose Open. Rejects for a link that may not be opened.
   */
  openFromBridge(value: unknown, options?: unknown): Promise<void>;
  /** Opens a link the window opens by itself: a new window, or a navigation away from the app. Never throws. */
  openFromWindow(value: unknown): void;
  /** True makes links the window opens by itself ask first. Anything else stops that. */
  setConfirmWindowLinks(active: unknown): void;
  readonly confirmsWindowLinks: boolean;
}

/**
 * Opens web and email links for the window, and nothing else. A chat that has used a workflow found
 * on this computer may hold a link written by that workflow, so in such a chat the person sees the
 * full address and chooses Open before anything leaves the app. Without that, links open at once.
 */
export function createExternalLinks(parts: ExternalLinkParts): ExternalLinks {
  let confirmWindowLinks = false;
  let asking: { href: string; done: Promise<void> } | undefined;

  // One question at a time. The question blocks the window, so a second request for the same link
  // is a double click and shares the answer, and a request for another link was not clicked at all.
  const askThenOpen = (url: URL): Promise<void> => {
    const href = url.href;
    if (asking) return asking.href === href ? asking.done : Promise.resolve();
    // An address too long to show whole gets a note in place of the question, and no way to open it.
    const whole = href.length <= LONGEST_ADDRESS;
    const question = whole ? linkQuestion(url) : linkNotOpenedNote(url);
    const done = (async () => {
      let answer: unknown;
      try {
        answer = await parts.ask(question);
      } catch {
        // The question could not be shown, so nothing opens.
        return;
      }
      if (whole && answer === OPEN_BUTTON) await parts.open(href);
    })().finally(() => { asking = undefined; });
    asking = { href, done };
    return done;
  };

  return {
    async openFromBridge(value, options) {
      const url = externalUrl(value);
      const confirmFirst = typeof options === "object" && options !== null &&
        (options as { confirmFirst?: unknown }).confirmFirst === true;
      await (confirmFirst ? askThenOpen(url) : parts.open(url.href));
    },
    openFromWindow(value) {
      try {
        const url = externalUrl(value);
        void (confirmWindowLinks ? askThenOpen(url) : parts.open(url.href)).catch(() => {});
      } catch {
        // Ignore links that are not web or email links.
      }
    },
    setConfirmWindowLinks(active) {
      confirmWindowLinks = active === true;
    },
    get confirmsWindowLinks() {
      return confirmWindowLinks;
    },
  };
}
