import type { ClarifyQuestionRequest, MemoryEntry, ToolApprovalRequest } from "@cloudless/shared";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";

import { ApprovalCard } from "../../components/chat/ApprovalCard";
import { ClarifyCard } from "../../components/chat/ClarifyCard";
import { MemoryChips } from "../../components/chat/TurnActivity";
import type { MemoryEvent } from "../chatStore";

const noAnswer = () => Promise.resolve();

// ─────────────────────────────── Clarifying questions ───────────────────────────────

const question = (patch: Partial<ClarifyQuestionRequest> = {}): ClarifyQuestionRequest => ({
  id: "q1", conversationId: "c", question: "Which folder should I tidy?",
  options: [{ label: "Downloads" }, { label: "Desktop" }], ...patch,
});
const clarify = (request: ClarifyQuestionRequest) =>
  renderToStaticMarkup(createElement(ClarifyCard, { request, onAnswer: noAnswer }));

it("offers a typed answer only when the question asks for one outright", () => {
  const asked = clarify(question({ allowCustom: true }));
  expect(asked).toContain("<input");
  expect(asked).toContain('aria-label="Something else"');

  // Left out or false, only the offered answers can be sent: the server takes nothing else.
  for (const request of [question(), question({ allowCustom: false })]) {
    const html = clarify(request);
    expect(html).not.toContain("<input");
    expect(html).not.toContain("<form");
    expect(html).toContain("Downloads");
    expect(html).toContain("Desktop");
  }

  // Anything but a real `true` counts as not asked for.
  expect(clarify(question({ allowCustom: "true" as unknown as boolean }))).not.toContain("<input");
});

it("does not invent a typed answer for a question with no options", () => {
  const open = clarify(question({ options: [], allowCustom: true }));
  expect(open).toContain('aria-label="Your answer"');
  expect(open).toContain("The reply carries on as soon as you answer.");

  // Nothing to pick and nothing to type: the card says how to move on instead of offering a dead box.
  for (const request of [question({ options: [] }), question({ options: [], allowCustom: false })]) {
    const html = clarify(request);
    expect(html).not.toContain("<input");
    expect(html).toContain("Stop the reply to move on.");
  }
});

// ─────────────────────────────────── Approvals ───────────────────────────────────

const approval = (patch: Partial<ToolApprovalRequest> = {}): ToolApprovalRequest => ({
  id: "ap1", conversationId: "c", toolName: "workspace_write_file", label: "Write notes.md",
  detail: "notes.md (12 bytes, 1 line)", risk: "write", ...patch,
});
const card = (request: ToolApprovalRequest) =>
  renderToStaticMarkup(createElement(ApprovalCard, { approval: request, onDecide: noAnswer }));

it("shows 'Allow for this chat' on an ordinary file write and nowhere else", () => {
  const write = card(approval());
  expect(write).toContain("Allow once");
  expect(write).toContain("Allow for this chat");
  expect(write).toContain("Deny");

  const others = [
    approval({ highRisk: true, highRiskReason: "Overwrites your keys." }),
    approval({ toolName: "workspace_run_command", label: "Run command", detail: "pnpm test", risk: "command" }),
    approval({ toolName: "workspace_run_command", detail: "rm -rf build", risk: "command", highRisk: true }),
    approval({ toolName: "remember", label: "Save to memory", detail: "Likes short answers" }),
    approval({ toolName: "search_past_chats", label: "Search past chats", detail: "astro deploy", risk: "command" }),
    approval({ toolName: "some_new_tool" }),
  ];
  for (const request of others) {
    const html = card(request);
    expect(html).toContain("Allow once");
    expect(html).toContain("Deny");
    expect(html).not.toContain("Allow for this chat");
  }
});

it("describes saving to memory and searching past chats in their own words", () => {
  const save = card(
    approval({
      toolName: "remember", label: "Save to memory", detail: "Likes short answers",
      fullContent: "Likes short answers\nand plain words",
    }),
  );
  expect(save).toContain("Save to memory");
  expect(save).toContain("Likes short answers");
  expect(save).toContain("This changes what Cloudless remembers.");
  expect(save).toContain("Show full note");
  // It is neither a file in the folder nor a command, and is not dressed up as a warning.
  expect(save).not.toContain("changes a file in your folder");
  expect(save).not.toContain("Take care");

  const search = card(
    approval({ toolName: "search_past_chats", label: "Search past chats", detail: "astro deploy", risk: "command" }),
  );
  expect(search).toContain("Search past chats");
  expect(search).toContain("astro deploy");
  expect(search).toContain("This reads your earlier chats.");
  expect(search).not.toContain("runs on your computer");
  // Nothing more to open when the short look is the whole of it.
  expect(search).not.toContain("Show full");

  // A file write and a command keep the words they had.
  expect(card(approval())).toContain("This changes a file in your folder.");
  expect(card(approval({ toolName: "workspace_run_command", risk: "command" }))).toContain("This runs on your computer.");
});

// ─────────────────────────────────── Memory chips ───────────────────────────────────

const entry: MemoryEntry = { id: "m1", category: "preferences", content: "Likes short answers", createdAt: 1, updatedAt: 2 };
const chip = (patch: Partial<MemoryEvent> = {}): MemoryEvent => ({ eventId: "e1", action: "add", entry, ...patch });
const chips = (events: MemoryEvent[]) =>
  renderToStaticMarkup(createElement(MemoryChips, { events, onUndo: noAnswer }));

it("offers Undo on a standing change, and says so plainly once the memory has moved on", () => {
  const standing = chips([chip()]);
  expect(standing).toContain("Remembered");
  expect(standing).toContain("Undo");
  expect(standing).not.toContain("Already changed");

  // Changed in Settings or by a later reply: the chip stays, marked, with nothing left to press.
  const changed = chips([chip({ conflict: true })]);
  expect(changed).toContain("Remembered");
  expect(changed).toContain("Already changed");
  expect(changed).not.toContain("<button");

  const undone = chips([chip({ undone: true })]);
  expect(undone).toContain("Undone");
  expect(undone).not.toContain("<button");

  // Two changes to one entry are two chips, each with its own Undo.
  const twice = chips([
    chip({ eventId: "e1", action: "patch", previousContent: "A" }),
    chip({ eventId: "e2", action: "patch", previousContent: "A" }),
  ]);
  expect(twice.match(/<button/g)).toHaveLength(2);
});
