import type { ChatMessage, ModelState } from "@cloudless/shared";
import { createElement, isValidElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";

import { ChatView } from "../../components/chat/ChatView";
import { LinkConfirmDialog } from "../../components/chat/LinkConfirmDialog";
import { AlertDialog, AlertDialogClose } from "../../components/ui/alert-dialog";
import { Button } from "../../components/ui/button";
import type { ChatSession } from "../chatStore";
import { answerPendingLink, LINK_QUESTION, replyLinkHandlers, usePendingLink } from "../externalLinks";

// The chat on screen tells each link in its replies whether to ask before it opens, and the
// question a browser tab shows is answered only by its own two buttons.

vi.mock("../externalLinks", async (load) => {
  const real = await load<typeof import("../externalLinks")>();
  return {
    ...real,
    replyLinkHandlers: vi.fn(real.replyLinkHandlers),
    usePendingLink: vi.fn(real.usePendingLink),
    answerPendingLink: vi.fn(),
  };
});

const msg = (id: string, role: "user" | "assistant", content: string): ChatMessage => ({
  id, conversationId: "c", role, content, attachments: null, createdAt: 1,
  reasoning: null, reasoningDurationMs: null, modelId: "fast", tokensPerSecond: null, aborted: false,
});
const guide = "https://roasting.example/guide";
const chart = "https://roasting.example/chart.png";

const chat = (foundWorkflowUsed: boolean) => {
  const session: ChatSession = {
    messages: [msg("u1", "user", "Roast my plan"), msg("a1", "assistant", `Read [the guide](${guide}) and [the notes](notes.md).\n\n![A chart](${chart})`)],
    loaded: true, loading: false, loadError: null, stream: null, error: null, failedEdit: null, failedImage: null,
    failedRunGuard: null, queued: null, preview: null, turnNotes: {}, strandedMemory: [], orphanRun: null, foundWorkflowUsed,
  };
  return renderToStaticMarkup(
    createElement(ChatView, {
      conversationId: "c", session, models: [], selectedModel: { definition: { id: "fast" } } as ModelState,
      warmingModel: undefined, modelSelector: null, onSend: () => undefined, onEditMessage: () => undefined,
      onRegenerate: () => undefined, onRetryFailed: () => undefined, onStop: () => undefined, onRetryLoad: () => undefined,
    }),
  );
};

beforeEach(() => {
  vi.mocked(replyLinkHandlers).mockClear();
  vi.mocked(answerPendingLink).mockClear();
});

it("has every link in a reply ask first once the chat has used a found workflow", () => {
  const html = chat(true);
  expect(html).toContain(`href="${guide}"`);
  // The link, a link that is not a web address, and the picture that is shown as a link.
  expect(vi.mocked(replyLinkHandlers).mock.calls).toEqual([
    [guide, true, true],
    ["notes.md", false, true],
    [chart, true, true],
  ]);
});

it("leaves the links in every other chat as they were", () => {
  const html = chat(false);
  expect(html).toContain(`href="${guide}"`);
  expect(vi.mocked(replyLinkHandlers).mock.calls).toEqual([
    [guide, true, false],
    ["notes.md", false, false],
    [chart, true, false],
  ]);
  // The question is not on the page until a link is clicked.
  expect(html).not.toContain("Open this link?");
});

type Part = ReactElement<Record<string, unknown>>;
/** Every element the dialog hands to React, so its buttons can be used without a browser. */
function parts(node: unknown, out: Part[] = []): Part[] {
  if (Array.isArray(node)) for (const child of node) parts(child, out);
  else if (isValidElement(node)) {
    out.push(node as Part);
    parts((node.props as { children?: unknown }).children, out);
  }
  return out;
}
/** The words inside an element. */
function words(node: unknown): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(words).join("");
  return isValidElement(node) ? words((node.props as { children?: unknown }).children) : "";
}

it("asks in the page with the site and the whole address, and opens the link only on Open", () => {
  const link = { address: "https://roasting.example/beans?roast=dark", site: "roasting.example" };
  vi.mocked(usePendingLink).mockReturnValueOnce(link);
  const dialog = parts(LinkConfirmDialog());
  const frame = dialog.find((part) => part.type === AlertDialog);
  expect(frame?.props.open).toBe(true);

  const said = dialog.filter((part) => part.type === "span").map(words);
  expect(words(frame)).toContain("Open this link?");
  expect(said).toEqual(["Site: roasting.example", link.address, LINK_QUESTION.why]);

  // Cancel comes first, so the focus starts there and the Return key never opens the link.
  const buttons = dialog.filter((part) => part.type === AlertDialogClose || part.type === Button);
  expect(buttons.map(words)).toEqual(["Cancel", "Open"]);
  (buttons[1]!.props.onClick as () => void)();
  expect(vi.mocked(answerPendingLink).mock.calls).toEqual([[true]]);

  // Closing it any other way, by Cancel or the Escape key, is a no.
  const onOpenChange = frame!.props.onOpenChange as (open: boolean) => void;
  onOpenChange(true);
  onOpenChange(false);
  expect(vi.mocked(answerPendingLink).mock.calls).toEqual([[true], [false]]);

  // With no link waiting the dialog is shut. An address with no site, such as one for email, has no site line.
  vi.mocked(usePendingLink).mockReturnValueOnce(null);
  expect(parts(LinkConfirmDialog()).find((part) => part.type === AlertDialog)?.props.open).toBe(false);
  vi.mocked(usePendingLink).mockReturnValueOnce({ address: "mailto:sam@roasting.example", site: "" });
  const mail = parts(LinkConfirmDialog()).filter((part) => part.type === "span").map(words);
  expect(mail).toEqual([LINK_QUESTION.email, "mailto:sam@roasting.example", LINK_QUESTION.why]);
});
