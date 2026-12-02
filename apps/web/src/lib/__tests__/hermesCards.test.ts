import { FOUND_WORKFLOW_IN_USE_NOTE } from "@cloudless/shared";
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

/** The card's buttons, in order. */
const buttons = (html: string) =>
  [...html.matchAll(/<button[^>]*>(?:<svg[\s\S]*?<\/svg>)?([^<]*)<\/button>/g)].map((match) =>
    match[1]?.replaceAll("&#x27;", "'").trim(),
  );

it("shows 'Allow for this chat' on an ordinary file change and nowhere else", () => {
  expect(buttons(card(approval()))).toEqual(expect.arrayContaining(["Allow", "Allow for this chat", "Don't allow"]));
  // Editing shares the same grant as writing.
  expect(card(approval({ toolName: "workspace_edit_file" }))).toContain("Allow for this chat");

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
    expect(html).toContain(">Allow</button>");
    expect(html).toContain("Don&#x27;t allow");
    expect(html).not.toContain("Allow for this chat");
    expect(html).not.toContain("Always allow in this folder");
  }
});

const command = (patch: Partial<ToolApprovalRequest> = {}) =>
  approval({
    toolName: "workspace_run_command", label: "Run a command", detail: "pnpm test --run", risk: "command",
    title: "Run the tests?", purpose: "Check the fix works", canAlwaysAllow: true, ...patch,
  });

it("asks in plain words, and shows the exact command before anyone allows it", () => {
  const html = card(command());
  expect(html).toContain("Run the tests?");
  expect(html).toContain("Check the fix works");
  // The title is written from the assistant's own words, so it can't stand in for the command.
  // "Always allow in this folder" keeps this exact text, so the text is on show from the start.
  expect(html).toContain("pnpm test --run");
  expect(html).toContain('aria-expanded="true"');
  expect(html).toContain("Hide command");
  // Allow first, then keep it for this folder, then say no.
  const order = buttons(html).filter((label) => label && label !== "Hide command");
  expect(order).toEqual(["Allow", "Always allow in this folder", "Don't allow"]);
  // A one-time command with a title shows its text too.
  expect(card(command({ canAlwaysAllow: false }))).toContain("pnpm test --run");
  // Without its own title the request keeps its label.
  expect(card(command({ title: undefined }))).toContain("Run a command");
});

it("says on the card when a workflow found on this computer is in use, and only then", () => {
  const plain = card(command());
  const noted = card(command({ foundWorkflowNote: FOUND_WORKFLOW_IN_USE_NOTE }));
  expect(noted).toContain(`${FOUND_WORKFLOW_IN_USE_NOTE}</span></p>`);
  // The line is read before the command it is about.
  expect(noted.indexOf(FOUND_WORKFLOW_IN_USE_NOTE)).toBeLessThan(noted.indexOf("pnpm test --run"));
  // It is a note, not a new question: the answers on offer stay the same.
  expect(buttons(noted)).toEqual(buttons(plain));

  // No line from the server, or one that says nothing, adds nothing to the card.
  for (const html of [plain, card(command({ foundWorkflowNote: "   " }))]) {
    expect(html).not.toContain('role="note"');
    expect(html).not.toContain("workflow");
  }
  // A risky request keeps its warning and gains the line beside it.
  const risky = card(command({ highRisk: true, highRiskReason: "Deletes files for good.", foundWorkflowNote: FOUND_WORKFLOW_IN_USE_NOTE }));
  expect(risky).toContain("Deletes files for good.");
  expect(risky).toContain(FOUND_WORKFLOW_IN_USE_NOTE);
});

it("keeps a risky or unexplained command on show, and never offers to keep a risky one", () => {
  const risky = card(command({ detail: "rm -rf build", highRisk: true, highRiskReason: "Deletes files for good." }));
  expect(risky).toContain("Deletes files for good.");
  expect(risky).toContain("rm -rf build");
  expect(risky).not.toContain("Always allow in this folder");
  // An older server sends no title or purpose: the command is the only explanation, so it shows.
  expect(card(command({ title: undefined, purpose: undefined }))).toContain("pnpm test --run");
  // The purpose is the assistant's own words, so on its own it never hides what would run.
  expect(card(command({ title: undefined }))).toContain("pnpm test --run");
});

it("shows a proposed edit as a diff behind 'Show changes'", () => {
  const diff = "--- a/app.ts\n+++ b/app.ts\n@@ -1,2 +1,2 @@\n const a = 1;\n-const b = 2;\n+const b = 3;\n";
  const titled = card(approval({ toolName: "workspace_edit_file", title: "Change 1 line in app.ts?", fullContent: diff, contentKind: "diff" }));
  expect(titled).toContain("Change 1 line in app.ts?");
  expect(titled).toContain("Show changes");
  expect(titled).not.toContain("const b = 3;");
  // A risky change starts open, and reads as a diff rather than raw text.
  const open = card(
    approval({
      toolName: "workspace_edit_file", fullContent: diff, contentKind: "diff",
      highRisk: true, highRiskReason: "Changes a file outside the project.",
    }),
  );
  expect(open).toContain("Hide changes");
  expect(open).toContain("bg-diff-add-surface");
  expect(open).not.toContain("+++ b/app.ts");
});

it("keeps a file write's short summary on show and the whole file one click away", () => {
  const html = card(approval({ fullContent: "the whole new file" }));
  expect(html).toContain("notes.md (12 bytes, 1 line)");
  expect(html).toContain("Show changes");
  expect(html).not.toContain("the whole new file");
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
