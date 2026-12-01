import type { ChatMessage, RunCheck, RunToolEvent } from "@cloudless/shared";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";

import { MessageBubble, StreamingBubble } from "../../components/chat/MessageBubble";
import { ActivityLine, RunStatusLine } from "../../components/chat/TurnActivity";
import type { StreamState, ToolActivityItem, TurnNotes } from "../chatStore";

const reply: ChatMessage = {
  id: "a1", conversationId: "c", role: "assistant", content: "All fixed.", attachments: null, createdAt: 1,
  reasoning: null, reasoningDurationMs: null, modelId: "fast", tokensPerSecond: 42, aborted: false,
};
const saved = (id: string, name: string, detail: string, ok = true): RunToolEvent => ({
  id, name, label: name, detail, ok, startedAt: 1, endedAt: 2,
});
const check: RunCheck = { command: "pnpm test", kind: "test", outcome: "exit_ok", exitCode: 0, durationMs: 900, tail: "ok", at: 3 };
const notes = (patch: Partial<TurnNotes> = {}): TurnNotes => ({
  subagents: [], compaction: null, planSteps: [], memoryEvents: [], ...patch,
});
const bubble = (props: Record<string, unknown>) =>
  renderToStaticMarkup(createElement(MessageBubble, { message: reply, modelName: "Fast", ...props }));
const noUndo = () => Promise.resolve({ restored: 0, unavailable: 0, failed: 0 });

// ─────────────────────────────── The activity line ───────────────────────────────

it("says the step under way in one line, with elapsed time for a long command", () => {
  const steps: ToolActivityItem[] = [
    { id: "t1", name: "workspace_read_file", label: "Reading file", detail: "src/app.ts", status: "done" },
    { id: "t2", name: "workspace_run_command", label: "Running command", detail: "pnpm test", status: "running", elapsedMs: 12_400 },
  ];
  const html = renderToStaticMarkup(createElement(ActivityLine, { live: true, steps }));
  expect(html).toContain("Running pnpm test");
  expect(html).toContain("12s");
  // The finished step is not listed beside it: the line updates in place.
  expect(html).not.toContain("Reading app.ts");
});

it("keeps a long live run to one line instead of a growing list", () => {
  const steps: ToolActivityItem[] = Array.from({ length: 30 }, (_, index) => ({
    id: `t${index}`, name: "workspace_read_file", label: "Reading file", detail: `file${index}.ts`,
    status: index === 29 ? "running" : "done",
  }));
  const stream = {
    phase: "tooling", content: "", reasoning: "", reasoningStartedAt: null, reasoningEndedAt: null, modelId: null,
    loadingModelName: null, image: null, images: [], toolEvents: steps, imageRequested: false, pendingApprovals: [],
    subagents: [], compaction: null, planSteps: [], pendingClarify: null, memoryEvents: [], stopping: false,
  } satisfies StreamState;
  const html = renderToStaticMarkup(
    createElement(StreamingBubble, { stream, modelName: null, onDecideApproval: () => Promise.resolve() }),
  );
  expect(html.match(/Reading file\d+\.ts/g)).toEqual(["Reading file29.ts"]);
  expect(html).not.toContain("Local tool activity");
});

it("sums up a finished reply's steps the same way after a reload", () => {
  const tools = [saved("t1", "workspace_read_file", "a.ts"), saved("t2", "workspace_run_command", "pnpm test")];
  const html = bubble({ notes: notes({ tools, toolCount: 2 }) });
  expect(html).toContain("Read 1 file, ran 1 command");
  expect(html).not.toMatch(/tool call|workspace_/i);
});

// ─────────────────────────────────── The receipt ───────────────────────────────────

it("leaves a short receipt under a reply that changed files and ran a check", () => {
  const files = [
    { path: "a.ts", action: "edited" as const, undoToken: "u1" },
    { path: "b.ts", action: "created" as const, undoToken: "u2" },
    { path: "a.ts", action: "edited" as const },
  ];
  const html = bubble({
    notes: notes({ files, lastCheck: check, toolCount: 3 }),
    onOpenChanges: () => undefined,
    onUndoChanges: noUndo,
  });
  expect(html).toContain("2 files changed");
  expect(html).toContain("Tests pass");
  expect(html).toContain("Undo these changes");

  // No undo handles, or already undone: no undo offered.
  expect(bubble({ notes: notes({ files: [{ path: "a.ts", action: "edited" }] }), onUndoChanges: noUndo })).not.toContain(
    "Undo these changes",
  );
  expect(
    bubble({ notes: notes({ files, filesUndone: true }), onUndoChanges: noUndo }),
  ).not.toContain("Undo these changes");
  // A reply that only ran a check still says how it went.
  expect(bubble({ notes: notes({ lastCheck: { ...check, kind: "build", outcome: "exit_error" } }) })).toContain(
    "Build failed",
  );
  expect(bubble({ notes: notes({ lastCheck: { ...check, outcome: "timed_out" } }) })).toContain("Timed out");
});

// ──────────────────────────────── Paused and stopped ────────────────────────────────

it("offers to keep going after a paused turn, on the latest reply only", () => {
  const paused = notes({ status: "paused", budgetReached: true, toolCount: 9 });
  const latest = bubble({ notes: paused, isLast: true, onContinue: () => undefined });
  expect(latest).toContain("Paused to check in. 9 steps so far.");
  expect(latest).toContain("Keep going");
  const older = bubble({ notes: paused });
  expect(older).toContain("Paused to check in. 9 steps so far.");
  expect(older).not.toContain("Keep going");
});

it("says a turn stopped when the window closed, with a way to carry on", () => {
  const html = renderToStaticMarkup(
    createElement(RunStatusLine, { status: "interrupted", steps: 4, onAction: () => undefined }),
  );
  expect(html).toContain("Stopped when the window closed.");
  expect(html).toContain("Continue");
  const paused = renderToStaticMarkup(createElement(RunStatusLine, { status: "paused", steps: 2, onAction: () => undefined }));
  expect(paused).toContain("Paused to check in. 2 steps so far.");
  expect(paused).toContain("Keep going");
});

it("S21: offers to paint a cut-off picture again, never to carry on in words", () => {
  const retry = renderToStaticMarkup(
    createElement(RunStatusLine, {
      status: "interrupted", steps: 0, image: true, onAction: () => undefined, onRetryImage: () => undefined,
    }),
  );
  expect(retry).toContain("Stopped when the window closed.");
  expect(retry).toContain("Try again");
  expect(retry).not.toContain("Continue");
  // Where painting again is not offered, the note stands alone.
  const plain = renderToStaticMarkup(
    createElement(RunStatusLine, { status: "interrupted", steps: 0, image: true, onAction: () => undefined }),
  );
  expect(plain).toContain("Stopped when the window closed.");
  expect(plain).not.toContain("Continue");
  expect(plain).not.toContain("Try again");
  expect(plain).not.toContain("<button");
});

// ─────────────────────────────────── Failed ───────────────────────────────────

const STALLED = "The local model stopped responding. Try sending your message again.";
const cutShort: ChatMessage = { ...reply, content: "Half an", tokensPerSecond: null, aborted: true };

it("says a reply failed, with the saved reason, instead of calling it stopped", () => {
  const html = bubble({ message: cutShort, notes: notes({ status: "failed", error: STALLED }), isLast: true });
  expect(html).toContain(`This reply couldn&#x27;t be finished. ${STALLED}`);
  expect(html).not.toContain("Stopped");
  // An older reply says the same. The line does not depend on being the latest.
  expect(bubble({ message: cutShort, notes: notes({ status: "failed", error: STALLED }) })).toContain(
    `This reply couldn&#x27;t be finished. ${STALLED}`,
  );
});

it("says a reply failed even when no reason was saved", () => {
  const html = bubble({ message: cutShort, notes: notes({ status: "failed", error: null }) });
  expect(html).toContain(">This reply couldn&#x27;t be finished.<");
  expect(html).not.toContain("Stopped");
});

it("says a reply failed before anything was written, and keeps its receipt", () => {
  const files = [{ path: "a.ts", action: "edited" as const, undoToken: "u1" }];
  const html = bubble({
    message: { ...cutShort, content: "" },
    notes: notes({ status: "failed", error: STALLED, files, toolCount: 1 }),
    onUndoChanges: noUndo,
  });
  expect(html).toContain(`Failed before anything was written. ${STALLED}`);
  expect(html).not.toContain("Stopped before anything was written.");
  expect(html).not.toContain("couldn&#x27;t be finished");
  expect(html).toContain("1 file changed");
  expect(html).toContain("Undo these changes");
});

it("never offers to keep going on a failed reply, even one that had reached its step budget", () => {
  const html = bubble({
    message: cutShort,
    notes: notes({ status: "failed", error: STALLED, budgetReached: true, toolCount: 9 }),
    isLast: true,
    onContinue: () => undefined,
  });
  expect(html).toContain("This reply couldn&#x27;t be finished.");
  expect(html).not.toContain("Paused to check in");
  expect(html).not.toContain("Keep going");
});

it("reads a stopped reply exactly as before", () => {
  // Pressing Stop leaves no note, or one whose status is "stopped". Neither says anything about failing.
  for (const stopped of [undefined, notes({ status: "stopped", toolCount: 1 })]) {
    const html = bubble({ message: cutShort, notes: stopped, isLast: true });
    expect(html).toContain(">Stopped<");
    expect(html).not.toMatch(/couldn&#x27;t be finished|failed/i);
    const empty = bubble({ message: { ...cutShort, content: "" }, notes: stopped, isLast: true });
    expect(empty).toContain(">Stopped before anything was written.<");
    expect(empty).not.toMatch(/couldn&#x27;t be finished|failed/i);
  }
});

// ─────────────────────────────────── Chrome ───────────────────────────────────

it("keeps the speed inside the reply's details, never on show by default", () => {
  const html = bubble({ isLast: true });
  expect(html).toMatch(/<span[^>]*opacity-0[^>]*>42 tok\/s<\/span>/);
});
