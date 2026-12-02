import { afterEach, expect, it, vi } from "vitest";

import {
  answerPendingLink,
  confirmWindowLinks,
  LINK_QUESTION,
  openLink,
  pendingLink,
  readLink,
  replyLinkHandlers,
} from "../externalLinks";

// Where a link in a reply goes when it is clicked: straight to the browser in most chats, and
// through a question first in a chat that has used a workflow found on this computer.

const link = "https://roasting.example/beans?roast=dark";

/** The desktop app's window, with the calls the page makes to it. */
function desktop() {
  const openExternal = vi.fn().mockResolvedValue(undefined);
  const setConfirmExternalLinks = vi.fn().mockResolvedValue(undefined);
  const open = vi.fn();
  vi.stubGlobal("window", { cloudless: { openExternal, setConfirmExternalLinks }, open });
  return { openExternal, setConfirmExternalLinks, open };
}

/** A browser tab, which has no desktop app behind it. */
function browser() {
  const open = vi.fn();
  vi.stubGlobal("window", { open });
  return { open };
}

afterEach(() => {
  answerPendingLink(false);
  vi.unstubAllGlobals();
});

it("opens a link as it always has in a chat that used no found workflow", () => {
  const app = desktop();
  openLink(link, false);
  // One argument, as before: nothing asks.
  expect(app.openExternal.mock.calls).toEqual([[link]]);
  expect(app.open).not.toHaveBeenCalled();
  expect(pendingLink()).toBeNull();

  const tab = browser();
  openLink(link, false);
  expect(tab.open.mock.calls).toEqual([[link, "_blank", "noopener,noreferrer"]]);
  expect(pendingLink()).toBeNull();
});

it("hands the link to the desktop app to ask first in a chat that used a found workflow", () => {
  const app = desktop();
  openLink(link, true);
  expect(app.openExternal.mock.calls).toEqual([[link, { confirmFirst: true }]]);
  // The app asks in its own window. The page neither opens the link nor asks a second time.
  expect(app.open).not.toHaveBeenCalled();
  expect(pendingLink()).toBeNull();

  // A window that will not take the call is not a reason to open the link another way.
  app.openExternal.mockRejectedValueOnce(new Error("closed"));
  expect(() => openLink(link, true)).not.toThrow();
  expect(app.open).not.toHaveBeenCalled();
});

it("asks in the page before opening when there is no desktop app", () => {
  const tab = browser();
  openLink(link, true);
  expect(tab.open).not.toHaveBeenCalled();
  expect(pendingLink()).toEqual({ address: link, site: "roasting.example" });

  // A second link while the question is up does not change what the question is about.
  openLink("https://renovate.example/", true);
  expect(pendingLink()?.address).toBe(link);

  // No: nothing opens, and the question is gone.
  answerPendingLink(false);
  expect(tab.open).not.toHaveBeenCalled();
  expect(pendingLink()).toBeNull();

  // Yes: the address that was shown is the one that opens, once.
  openLink(link, true);
  answerPendingLink(true);
  expect(tab.open.mock.calls).toEqual([[link, "_blank", "noopener,noreferrer"]]);
  expect(pendingLink()).toBeNull();
  answerPendingLink(true);
  expect(tab.open).toHaveBeenCalledTimes(1);
});

it("shows the address as the browser reads it, with the site it really goes to", () => {
  expect(readLink("https://roasting.example/a b")).toEqual({ address: "https://roasting.example/a%20b", site: "roasting.example" });
  // A name before an @ is not the site.
  expect(readLink("https://weekly-update.example@roasting.example/x")).toEqual({
    address: "https://weekly-update.example@roasting.example/x",
    site: "roasting.example",
  });
  expect(readLink("HTTP://Roasting.Example:8080")).toEqual({ address: "http://roasting.example:8080/", site: "roasting.example:8080" });
  expect(readLink("mailto:sam@roasting.example")).toEqual({ address: "mailto:sam@roasting.example", site: "" });
  // Anything that is not a web or mail link is never asked about, and never opened.
  for (const bad of ["javascript:alert(1)", "file:///home/sam/notes", "data:text/html,hi", "roasting.example", "", "  "]) {
    expect(readLink(bad), bad).toBeNull();
  }
  const tab = browser();
  openLink("javascript:alert(1)", true);
  expect(pendingLink()).toBeNull();
  expect(tab.open).not.toHaveBeenCalled();
});

it("tells the desktop app when the chat on screen has used a found workflow, and when it has not", () => {
  const app = desktop();
  confirmWindowLinks(true);
  confirmWindowLinks(false);
  expect(app.setConfirmExternalLinks.mock.calls).toEqual([[true], [false]]);

  app.setConfirmExternalLinks.mockRejectedValueOnce(new Error("closed"));
  expect(() => confirmWindowLinks(true)).not.toThrow();
  // An older desktop app has no such call, and a browser has no app at all.
  vi.stubGlobal("window", { cloudless: { openExternal: vi.fn() } });
  expect(() => confirmWindowLinks(true)).not.toThrow();
  browser();
  expect(() => confirmWindowLinks(true)).not.toThrow();
});

it("takes a click on a link in a reply, and a middle click too once the chat asks first", () => {
  const app = desktop();
  const click = (button = 0) => ({ button, preventDefault: vi.fn() });

  // Any chat: a click never navigates the app window.
  const plain = replyLinkHandlers(link, true, false);
  const first = click();
  plain.onClick(first);
  expect(first.preventDefault).toHaveBeenCalled();
  expect(app.openExternal.mock.calls).toEqual([[link]]);
  // As today, a middle click is left alone there.
  expect(plain.onAuxClick).toBeUndefined();

  // A chat that asks first: both go through the question.
  app.openExternal.mockClear();
  const asking = replyLinkHandlers(link, true, true);
  asking.onClick(click());
  const middle = click(1);
  asking.onAuxClick?.(middle);
  expect(middle.preventDefault).toHaveBeenCalled();
  expect(app.openExternal.mock.calls).toEqual([[link, { confirmFirst: true }], [link, { confirmFirst: true }]]);
  // The right button opens the menu, not the link.
  const right = click(2);
  asking.onAuxClick?.(right);
  expect(right.preventDefault).not.toHaveBeenCalled();
  expect(app.openExternal).toHaveBeenCalledTimes(2);

  // A link that is not a web or mail link goes nowhere, in either kind of chat.
  app.openExternal.mockClear();
  for (const confirmFirst of [false, true]) {
    const event = click();
    replyLinkHandlers("javascript:alert(1)", false, confirmFirst).onClick(event);
    expect(event.preventDefault).toHaveBeenCalled();
  }
  replyLinkHandlers(undefined, false, true).onClick(click());
  expect(app.openExternal).not.toHaveBeenCalled();
  expect(app.open).not.toHaveBeenCalled();
});

it("asks in plain words", () => {
  expect(LINK_QUESTION.title).toBe("Open this link?");
  expect(LINK_QUESTION.why).toBe("A workflow found on this computer was used in this chat, so Cloudless asks before it opens a link.");
  expect([LINK_QUESTION.open, LINK_QUESTION.cancel]).toEqual(["Open", "Cancel"]);
  for (const text of Object.values(LINK_QUESTION)) {
    expect(text).not.toMatch(/[_/\\\u2014`]|skill|mcp|index|frontmatter|token/i);
  }
});
