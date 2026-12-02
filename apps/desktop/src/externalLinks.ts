import type { MessageBoxOptions } from "electron";

import { externalUrl } from "./externalUrl";

/** The answer that opens the link. Any other answer, or none, opens nothing. */
export const OPEN_BUTTON = 0;
const CANCEL_BUTTON = 1;

// No real site has a longer name, and a name this long still fits the question.
const LONGEST_SITE_NAME = 253;
// An address up to this long is shown whole. A longer one keeps its start and its end.
const WHOLE_ADDRESS = 300;
const KEPT_START = 200;
const KEPT_END = 80;

const WHY = "A workflow found on this computer was used in this chat, so Cloudless asks before it opens a link.";

/** The address as the question shows it: whole, or cut in the middle with a line that says how much is missing. */
function shownAddress(url: URL): string {
  const href = url.href;
  // The start always holds the whole site name, so the cut never falls inside it.
  const start = Math.max(KEPT_START, `${url.protocol}//${url.host}/`.length);
  if (href.length <= Math.max(WHOLE_ADDRESS, start + KEPT_END)) return href;
  const leftOut = href.length - start - KEPT_END;
  return `${href.slice(0, start)}\n[${leftOut.toLocaleString("en-US")} more characters are not shown here]\n${href.slice(-KEPT_END)}`;
}

/**
 * The question asked before a link opens. It names the site on a line of its own and shows the
 * address that will open, taken from the parsed link, so it holds no hidden characters and reads
 * the way the browser will read it. Cancel is the default button, so the Return key never opens the link.
 * Throws for a link whose site name is too long to show whole: such a link is not opened.
 */
export function linkQuestion(url: URL): MessageBoxOptions {
  if (url.hostname.length > LONGEST_SITE_NAME) throw new Error("This link's site name is too long to show.");
  const where = url.protocol === "mailto:" ? "This link starts an email." : `Site: ${url.host}`;
  return {
    type: "question",
    message: "Open this link?",
    detail: `${where}\n\nAddress: ${shownAddress(url)}\n\n${WHY}`,
    buttons: ["Open", "Cancel"],
    defaultId: CANCEL_BUTTON,
    cancelId: CANCEL_BUTTON,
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
    const question = linkQuestion(url);
    const done = (async () => {
      let answer: unknown;
      try {
        answer = await parts.ask(question);
      } catch {
        // The question could not be shown, so nothing opens.
        return;
      }
      if (answer === OPEN_BUTTON) await parts.open(href);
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
