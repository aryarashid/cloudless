import { expect, it, vi } from "vitest";

import { createExternalLinks, isAppAddress, linkNotOpenedNote, linkQuestion, OPEN_BUTTON } from "./externalLinks";

const CANCEL_BUTTON = 1;
const why = "A workflow found on this computer was used in this chat, so Cloudless asks before it opens a link.";
const whyNot = "A workflow found on this computer was used in this chat, so Cloudless opens a link only after it has shown you the full address.";

/** The address line of a question, with the label taken off. */
function shownAddress(value: string): string {
  const detail = linkQuestion(new URL(value)).detail!;
  const start = detail.indexOf("Address: ") + "Address: ".length;
  return detail.slice(start, detail.indexOf("\n\n", start));
}

/** Stand-ins for the dialog and the system browser. Each question waits until the test answers it. */
function fakeParts() {
  const answers: Array<{ resolve: (response: number) => void; reject: (error: Error) => void }> = [];
  const ask = vi.fn((_question: unknown) => new Promise<number>((resolve, reject) => { answers.push({ resolve, reject }); }));
  const open = vi.fn(async (_href: string) => {});
  return { ask, open, answers, links: createExternalLinks({ ask, open }) };
}

it("asks with the site, the full address, why it asks, and Open and Cancel", () => {
  expect(linkQuestion(new URL("https://example.com/a?b=1#c"))).toEqual({
    type: "question",
    message: "Open this link?",
    detail: `Site: example.com\n\nAddress: https://example.com/a?b=1#c\n\n${why}`,
    buttons: ["Open", "Cancel"],
    defaultId: CANCEL_BUTTON,
    cancelId: CANCEL_BUTTON,
    noLink: true,
  });
  expect(OPEN_BUTTON).toBe(0);
});

it("says an email link starts an email, with no site line", () => {
  const { detail } = linkQuestion(new URL("mailto:a@b.co?subject=Hello"));
  expect(detail).toBe(`This link starts an email.\n\nAddress: mailto:a@b.co?subject=Hello\n\n${why}`);
});

it("always shows the whole site name, in the question and in the note about a link that is too long", () => {
  const longest = `${"a".repeat(61)}.${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(63)}`;
  expect(longest.length).toBe(253);
  const sites = [longest, "example.com:8443", "[2001:db8::1]:8443", "xn--pple-43d.com", `${"data-".repeat(40)}x.example.com`];
  for (const site of sites) {
    const short = new URL(`https://${site}/`);
    expect(linkQuestion(short).detail, site).toContain(`Site: ${site}\n`);
    expect(shownAddress(short.href).startsWith(`https://${site}/`), site).toBe(true);
    const long = new URL(`https://${site}/${"p".repeat(5_000)}?q=${"v".repeat(5_000)}`);
    expect(linkNotOpenedNote(long).detail, site).toContain(`Site: ${site}\n`);
  }
});

it("shows a lookalike name the way the browser will read it", () => {
  // The first letter is a Cyrillic one that looks like a Latin "a".
  expect(linkQuestion(new URL("https://\u0430pple.com/")).detail).toContain("Site: xn--pple-43d.com\n");
  expect(linkQuestion(new URL("https://example.com\\@evil.example/x")).detail).toContain("Site: example.com\n");
});

it("shows an address of up to 2,000 characters in full, with no part left out", () => {
  for (const length of [20, 300, 301, 1_999, 2_000]) {
    const href = `https://example.com/${"a".repeat(length - "https://example.com/".length)}`;
    expect(href.length).toBe(length);
    expect(shownAddress(href)).toBe(href);
    expect(linkQuestion(new URL(href)).detail).not.toContain("not shown");
  }
});

it("never asks to open an address it cannot show in full", () => {
  const href = `https://example.com/start${"m".repeat(2_000)}?token=end-of-the-address`;
  expect(() => linkQuestion(new URL(href))).toThrow("This link's address is too long to show.");
  expect(linkNotOpenedNote(new URL(href))).toEqual({
    type: "info",
    message: "This link was not opened",
    detail: `Site: example.com\n\nIts address is ${href.length.toLocaleString("en-US")} characters long, too long to show in full.\n\n${whyNot}`,
    buttons: ["OK"],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  });
  expect(linkNotOpenedNote(new URL(`mailto:a@b.co?body=${"x".repeat(3_000)}`)).detail).toMatch(/^This link starts an email\.\n\nIts address is 3,0\d\d characters long/);
});

it("says a link is too long and opens nothing, whichever button is pressed", async () => {
  const href = `https://example.com/${"a".repeat(2_000)}`;
  for (const answer of [0, 1, -1]) {
    const { links, ask, open, answers } = fakeParts();
    const fromPage = links.openFromBridge(href, { confirmFirst: true });
    expect(ask.mock.calls).toEqual([[linkNotOpenedNote(new URL(href))]]);
    answers[0]!.resolve(answer);
    await fromPage;
    links.setConfirmWindowLinks(true);
    links.openFromWindow(href);
    expect(ask).toHaveBeenCalledTimes(2);
    answers[1]!.resolve(answer);
    await Promise.resolve();
    await Promise.resolve();
    expect(open, String(answer)).not.toHaveBeenCalled();
  }
  // A chat that does not ask opens the same link at once, as before.
  const { links, ask, open } = fakeParts();
  await links.openFromBridge(href);
  expect(ask).not.toHaveBeenCalled();
  expect(open.mock.calls).toEqual([[href]]);
});

it("shows nothing that cannot be seen", () => {
  const tricky = [
    "https://example.com/pa\u200Bth?q=\u202Egnp.exe#f\u200B\u2066x",
    "https://example.com/a\tb\nc\rd",
    "https://example.com/\u0007bell\u0000null",
    "mailto:\u202Ea@b.co?subject=hi\u200Bthere&body=x\ny",
  ];
  for (const value of tricky) {
    const { message, detail } = linkQuestion(new URL(value));
    expect(`${message}${detail}`, JSON.stringify(value)).toMatch(/^[\x20-\x7e\n]+$/);
  }
});

it("uses plain words for the question", () => {
  for (const value of ["https://example.com/", "mailto:a@b.co", `https://example.com/${"a".repeat(900)}`, `https://example.com/${"a".repeat(2_500)}`]) {
    const question = value.length > 2_000 ? linkNotOpenedNote(new URL(value)) : linkQuestion(new URL(value));
    const words = `${question.message} ${question.detail}`.replace(new URL(value).href, "");
    expect(words).not.toMatch(/skill|\bMCP\b|\bURL\b|\u2014/i);
  }
});

it("does not ask about a link whose site name is too long to show whole", async () => {
  const url = new URL(`https://${"a".repeat(254)}/`);
  expect(() => linkQuestion(url)).toThrow("This link's site name is too long to show.");
  const { links, ask, open } = fakeParts();
  await expect(links.openFromBridge(url.href, { confirmFirst: true })).rejects.toThrow("too long to show");
  links.setConfirmWindowLinks(true);
  links.openFromWindow(url.href);
  await Promise.resolve();
  expect(ask).not.toHaveBeenCalled();
  expect(open).not.toHaveBeenCalled();
});

it("opens a link from the page straight away when the page does not ask to confirm, as before", async () => {
  for (const options of [undefined, null, {}, { confirmFirst: false }, { confirmFirst: "true" }, { confirmFirst: 1 }, true, "confirmFirst", [true]]) {
    const { links, ask, open } = fakeParts();
    await links.openFromBridge("https://example.com/a?b=1#c", options);
    expect(open.mock.calls, JSON.stringify(options)).toEqual([["https://example.com/a?b=1#c"]]);
    expect(ask).not.toHaveBeenCalled();
  }
});

it("passes on a failure to open, as before", async () => {
  const { links, open } = fakeParts();
  open.mockRejectedValue(new Error("No browser."));
  await expect(links.openFromBridge("https://example.com/")).rejects.toThrow("No browser.");
});

it("opens only web and email links, whether it asks first or not", async () => {
  const refused = [
    "file:///etc/hosts", "javascript:alert(1)", "data:text/html,<p>hi</p>", "vscode://file/etc/hosts", "tel:+15550100",
    "smb://server/share", "ftp://example.com/file", "about:blank", "blob:https://example.com/id",
    "https://user:pass@example.com/", "not a link", "", undefined, null, 42, {},
  ];
  const { links, ask, open } = fakeParts();
  for (const value of refused) {
    await expect(links.openFromBridge(value), String(value)).rejects.toThrow();
    await expect(links.openFromBridge(value, { confirmFirst: true }), String(value)).rejects.toThrow();
    for (const confirm of [false, true]) {
      links.setConfirmWindowLinks(confirm);
      expect(() => links.openFromWindow(value), String(value)).not.toThrow();
    }
  }
  await expect(links.openFromBridge("file:///etc/hosts", { confirmFirst: true }))
    .rejects.toThrow("Only web and email links can be opened.");
  expect(ask).not.toHaveBeenCalled();
  expect(open).not.toHaveBeenCalled();

  for (const value of ["http://example.com/", "https://example.com/", "mailto:a@b.co"]) {
    await links.openFromBridge(value);
    expect(open).toHaveBeenLastCalledWith(value);
  }
});

it("asks first when the page says so, and opens the address it showed only on Open", async () => {
  const { links, ask, open, answers } = fakeParts();
  const url = new URL("https://example.com/a?b=1#c");
  let settled = false;
  const opening = links.openFromBridge("https://example.com/a?b=1#c", { confirmFirst: true }).then(() => { settled = true; });
  await Promise.resolve();
  expect(ask.mock.calls).toEqual([[linkQuestion(url)]]);
  expect(open).not.toHaveBeenCalled();
  expect(settled).toBe(false);

  answers[0]!.resolve(OPEN_BUTTON);
  await opening;
  expect(open.mock.calls).toEqual([[url.href]]);
  expect(linkQuestion(url).detail).toContain(`Address: ${open.mock.calls[0]![0]}\n`);
});

it("opens nothing on Cancel, on any other answer, or when the question cannot be shown", async () => {
  for (const response of [CANCEL_BUTTON, -1, 2, Number.NaN, undefined, null, "0", true, [0]]) {
    const { links, open, answers } = fakeParts();
    const opening = links.openFromBridge("https://example.com/", { confirmFirst: true });
    await Promise.resolve();
    answers[0]!.resolve(response as number);
    await expect(opening).resolves.toBeUndefined();
    expect(open, String(response)).not.toHaveBeenCalled();
  }
  const { links, open, answers } = fakeParts();
  const opening = links.openFromBridge("https://example.com/", { confirmFirst: true });
  await Promise.resolve();
  answers[0]!.reject(new Error("There is no window to ask in."));
  await expect(opening).resolves.toBeUndefined();
  expect(open).not.toHaveBeenCalled();
});

it("opens a link the window opens by itself straight away, as before", async () => {
  const { links, ask, open } = fakeParts();
  links.openFromWindow("https://example.com/a");
  expect(open.mock.calls).toEqual([["https://example.com/a"]]);
  expect(ask).not.toHaveBeenCalled();
});

it("drops a failure to open a link the window opens by itself, as before", async () => {
  const unhandled: unknown[] = [];
  const note = (reason: unknown) => { unhandled.push(reason); };
  process.on("unhandledRejection", note);
  try {
    const links = createExternalLinks({
      ask: async () => OPEN_BUTTON,
      open: () => Promise.reject(new Error("No browser.")),
    });
    expect(() => links.openFromWindow("https://example.com/a")).not.toThrow();
    links.setConfirmWindowLinks(true);
    expect(() => links.openFromWindow("https://example.com/b")).not.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(unhandled).toEqual([]);
  } finally {
    process.off("unhandledRejection", note);
  }
});

it("asks about links the window opens by itself only while the page says to", async () => {
  const { links, ask, open, answers } = fakeParts();
  expect(links.confirmsWindowLinks).toBe(false);
  for (const notTrue of [false, undefined, null, "true", 1, {}]) {
    links.setConfirmWindowLinks(true);
    links.setConfirmWindowLinks(notTrue);
    expect(links.confirmsWindowLinks, String(notTrue)).toBe(false);
  }

  links.setConfirmWindowLinks(true);
  links.openFromWindow("https://example.com/one");
  await Promise.resolve();
  expect(ask.mock.calls).toEqual([[linkQuestion(new URL("https://example.com/one"))]]);
  expect(open).not.toHaveBeenCalled();
  answers[0]!.resolve(CANCEL_BUTTON);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(open).not.toHaveBeenCalled();

  links.openFromWindow("https://example.com/two");
  await Promise.resolve();
  answers[1]!.resolve(OPEN_BUTTON);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(open.mock.calls).toEqual([["https://example.com/two"]]);

  links.setConfirmWindowLinks(false);
  links.openFromWindow("https://example.com/three");
  expect(open).toHaveBeenLastCalledWith("https://example.com/three");
  expect(ask).toHaveBeenCalledTimes(2);
});

it("keeps the two ways of asking apart", async () => {
  const { links, ask, open } = fakeParts();
  // The page's own flag decides for a link it sends, whatever was said about the window's links.
  links.setConfirmWindowLinks(true);
  await links.openFromBridge("https://example.com/sent");
  expect(open.mock.calls).toEqual([["https://example.com/sent"]]);
  expect(ask).not.toHaveBeenCalled();

  links.setConfirmWindowLinks(false);
  void links.openFromBridge("https://example.com/flagged", { confirmFirst: true });
  await Promise.resolve();
  expect(ask).toHaveBeenCalledTimes(1);
  expect(open).toHaveBeenCalledTimes(1);
});

it("asks once for a double click, and opens the link once", async () => {
  const { links, ask, open, answers } = fakeParts();
  const first = links.openFromBridge("https://example.com/a", { confirmFirst: true });
  const second = links.openFromBridge("https://example.com/a", { confirmFirst: true });
  links.setConfirmWindowLinks(true);
  links.openFromWindow("https://example.com/a");
  await Promise.resolve();
  expect(ask).toHaveBeenCalledTimes(1);
  answers[0]!.resolve(OPEN_BUTTON);
  await Promise.all([first, second]);
  expect(open.mock.calls).toEqual([["https://example.com/a"]]);
});

it("does not open another link that arrives while a question is on screen", async () => {
  const { links, ask, open, answers } = fakeParts();
  const first = links.openFromBridge("https://example.com/a", { confirmFirst: true });
  // The question blocks the window, so the person cannot have clicked this one.
  await expect(links.openFromBridge("https://example.com/other", { confirmFirst: true })).resolves.toBeUndefined();
  links.setConfirmWindowLinks(true);
  links.openFromWindow("https://example.com/third");
  await Promise.resolve();
  expect(ask).toHaveBeenCalledTimes(1);
  answers[0]!.resolve(OPEN_BUTTON);
  await first;
  expect(open.mock.calls).toEqual([["https://example.com/a"]]);

  // Once it is answered, the next click asks again, even for the same link.
  const again = links.openFromBridge("https://example.com/a", { confirmFirst: true });
  await Promise.resolve();
  expect(ask).toHaveBeenCalledTimes(2);
  answers[1]!.resolve(CANCEL_BUTTON);
  await again;
  expect(open).toHaveBeenCalledTimes(1);
});

it("counts every address outside the app as an external link", () => {
  const app = "http://127.0.0.1:24317";
  for (const inside of [app, `${app}/`, `${app}/chat/1?x=1#y`, "HTTP://127.0.0.1:24317/settings"]) {
    expect(isAppAddress(inside, app), inside).toBe(true);
    expect(isAppAddress(inside, `${app}/index.html`), inside).toBe(true);
  }
  const outside = [
    "https://example.com/", "https://127.0.0.1:24317/", "http://127.0.0.1:24318/", "http://127.0.0.1/", "http://localhost:24317/",
    "http://127.0.0.1:24317.example.com/", "http://127.0.0.1:24317@example.com/", "http://example.com/http://127.0.0.1:24317/",
    "mailto:a@b.co", "file:///etc/hosts", "about:blank", "data:text/html,<p>hi</p>", "blob:null/id", "not a link", "", undefined, null, 42,
  ];
  for (const value of outside) expect(isAppAddress(value, app), String(value)).toBe(false);
  // Two addresses with no origin of their own are never the same place.
  expect(isAppAddress("data:text/html,a", "data:text/html,a")).toBe(false);
  expect(isAppAddress(`${app}/`, "not a link")).toBe(false);
});
