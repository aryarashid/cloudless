import {
  FOUND_WORKFLOW_IN_USE_NOTE,
  type ChatMessage,
  type ChatStreamEvent,
  type RunRecord,
  type RunToolEvent,
  type ToolApprovalRequest,
} from "@cloudless/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { api, readActivity } from "../api";
import {
  forgetConversation,
  foundWorkflowNote,
  loadConversation,
  primeConversation,
  sendMessage,
  useChatSession,
} from "../chatStore";
import { pausedLine, stepNote, stepTotal, toolSummary } from "../runActivity";

// The line that says a workflow is in use, followed from what the server sends to what a person
// reads: off the live stream, and out of a saved record after a reload.

vi.mock("react", async (load) => ({
  ...(await load<typeof import("react")>()),
  useSyncExternalStore: (_subscribe: unknown, read: () => unknown) => read(),
}));

const id = "workflow-chat";
const session = () => useChatSession(id);
const settle = () => new Promise((resolve) => setTimeout(resolve, 15));

const msg = (messageId: string, role: "user" | "assistant", content = "text"): ChatMessage => ({
  id: messageId, conversationId: id, role, content, attachments: null, createdAt: 1,
  reasoning: null, reasoningDurationMs: null, modelId: "fast", tokensPerSecond: null, aborted: false,
});

const run = (patch: Partial<RunRecord> = {}): RunRecord => ({
  id: "r1", conversationId: id, userMessageId: "u1", messageId: "a1", status: "done", surface: "chat",
  startedAt: 1, updatedAt: 2, rounds: 1, tools: [], toolCount: 0, plan: [], subagents: [], compaction: null,
  memoryEvents: [], files: [], lastCheck: null, ...patch,
});

const read = (stepId: string, file: string): RunToolEvent => ({
  id: stepId, name: "workspace_read_file", label: "Reading file", detail: file, ok: true, startedAt: 1,
});
const weekly: RunToolEvent = {
  id: "w1", name: "use_workflow", label: "Following your saved steps: Weekly update", ok: true, startedAt: 1,
  workflow: { title: "Weekly update", kind: "saved" },
};
const roasting: RunToolEvent = {
  id: "w1", name: "use_workflow", label: "Following a workflow found on this computer: Roasting", ok: true, startedAt: 1,
  workflow: { title: "Roasting", kind: "found", source: "shared", shortened: true },
};

function openReply() {
  const encoder = new TextEncoder();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start: (c) => void (controller = c) });
  return {
    response: new Response(body),
    emit: (event: ChatStreamEvent) => controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`)),
    close: () => controller.close(),
  };
}

/** Sends a message and plays the server's events for the reply. */
async function reply(events: ChatStreamEvent[]) {
  primeConversation(id);
  const stream = openReply();
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(stream.response));
  const turn = sendMessage(id, "Write the weekly update");
  await settle();
  stream.emit({ type: "user_message", message: msg("u1", "user") });
  for (const event of events) stream.emit(event);
  stream.close();
  await turn;
}

const called = (step: RunToolEvent): ChatStreamEvent[] => [
  { type: "tool_call", id: step.id, name: step.name, label: step.label, detail: step.detail, workflow: step.workflow },
  { type: "tool_result", id: step.id, name: step.name, label: step.label, ok: true },
];

/** The closed line under a reply, built the way the reply's bubble builds it. */
const closedLine = (messageId = "a1") => {
  const notes = session().turnNotes[messageId];
  return toolSummary(notes?.tools ?? [], stepTotal(notes?.tools ?? [], notes?.toolCount));
};

beforeEach(() => {
  vi.stubGlobal("window", { setTimeout, clearTimeout });
  vi.spyOn(api, "getActivity").mockResolvedValue({ runs: [] });
});

afterEach(() => {
  forgetConversation(id);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("names the workflow under a reply that just finished, and does not count its line as a step", async () => {
  await reply([
    ...called(weekly),
    ...called(read("t1", "notes.md")),
    ...called(read("t2", "plan.md")),
    { type: "done", message: msg("a1", "assistant") },
  ]);
  const notes = session().turnNotes.a1;
  expect(notes?.tools?.[0]?.workflow).toEqual({ title: "Weekly update", kind: "saved" });
  expect(notes?.toolCount).toBe(2);
  expect(closedLine()).toBe("Used your steps: Weekly update, read 2 files");
});

it("keeps only what it knows from a live workflow step", async () => {
  await reply([
    {
      type: "tool_call", id: "w1", name: "use_workflow", label: roasting.label, detail: "/home/sam/steps/roasting",
      workflow: { ...roasting.workflow!, source: "/home/sam/steps" as never, path: "/home/sam/steps" } as never,
    },
    { type: "tool_result", id: "w1", name: "use_workflow", label: roasting.label, ok: true, summary: "/home/sam/steps/roasting" },
    // Only the workflow line carries these details.
    { type: "tool_call", id: "t1", name: "workspace_read_file", label: "Reading file", detail: "a.md", workflow: weekly.workflow },
    { type: "tool_result", id: "t1", name: "workspace_read_file", label: "Reading file", ok: true },
    { type: "done", message: msg("a1", "assistant") },
  ]);
  const [line, step] = session().turnNotes.a1?.tools ?? [];
  expect(line?.workflow).toEqual({ title: "Roasting", kind: "found", shortened: true });
  expect(stepNote(line!)).toBe("Shortened to fit this computer");
  expect(step?.workflow).toBeUndefined();
  expect(closedLine()).toBe("Used steps from this computer: Roasting, read 1 file");
});

it("reads the workflow line from a saved record after a reload", async () => {
  const saved = run({ tools: [roasting, read("t1", "beans.md"), read("t2", "roast.md")], toolCount: 2 });
  vi.spyOn(api, "getConversation").mockResolvedValue({ id, messages: [msg("u1", "user"), msg("a1", "assistant")] } as never);
  vi.spyOn(api, "getActivity").mockResolvedValue(readActivity({ runs: [JSON.parse(JSON.stringify(saved))] }));
  await loadConversation(id);
  await settle();
  const notes = session().turnNotes.a1;
  expect(notes?.toolCount).toBe(2);
  expect(notes?.tools?.[0]?.workflow).toEqual(roasting.workflow);
  expect(closedLine()).toBe("Used steps from this computer: Roasting, read 2 files");
  expect(stepNote(notes!.tools![0]!)).toBe("From a folder your AI apps share. Shortened to fit this computer.");
});

it("rebuilds a record's count from its list without the workflow line", () => {
  // A record with no count of its own is counted from the list.
  const bare = { ...run({ tools: [weekly, read("t1", "a.md"), read("t2", "b.md")] }), toolCount: undefined };
  expect(readActivity({ runs: [bare] }).runs[0]?.toolCount).toBe(2);
  expect(readActivity({ runs: [run({ tools: [weekly] })] }).runs[0]?.toolCount).toBe(0);
  // Steps the record no longer lists are still counted.
  expect(readActivity({ runs: [run({ tools: [weekly, read("t9", "z.md")], toolCount: 40 })] }).runs[0]?.toolCount).toBe(40);
  // Details the reader does not know never reach the screen, and no other step carries any.
  const odd = run({
    tools: [
      { ...weekly, workflow: { title: "Weekly update", kind: "saved", source: "/home/sam", notUsed: "because" } as never },
      { ...read("t1", "a.md"), workflow: weekly.workflow },
      { ...weekly, id: "w2", workflow: { title: "", kind: "found" } },
    ],
  });
  const [first, second, third] = readActivity({ runs: [odd] }).runs[0]?.tools ?? [];
  expect(first?.workflow).toEqual({ title: "Weekly update", kind: "saved" });
  expect(second?.workflow).toBeUndefined();
  expect(third?.workflow).toBeUndefined();
});

it("counts a paused turn's steps without the workflow line", async () => {
  const paused = run({ status: "paused", budgetReached: true, tools: [weekly, read("t1", "a.md"), read("t2", "b.md")], toolCount: 2 });
  await reply([
    ...called(weekly),
    ...called(read("t1", "a.md")),
    ...called(read("t2", "b.md")),
    { type: "run_finished", run: paused },
    { type: "done", message: msg("a1", "assistant") },
  ]);
  const notes = session().turnNotes.a1;
  expect(notes).toMatchObject({ status: "paused", toolCount: 2 });
  expect(pausedLine(stepTotal(notes?.tools ?? [], notes?.toolCount))).toBe("Paused to check in. 2 steps so far.");

  // The same turn found when the chat opens, paused before it wrote anything.
  forgetConversation(id);
  const orphan = { ...paused, messageId: null, toolCount: undefined };
  vi.spyOn(api, "getConversation").mockResolvedValue({ id, messages: [msg("u1", "user")] } as never);
  vi.spyOn(api, "getActivity").mockResolvedValue(readActivity({ runs: [orphan] }));
  await loadConversation(id);
  await settle();
  const cutOff = session().orphanRun!;
  expect(cutOff.status).toBe("paused");
  expect(pausedLine(stepTotal(cutOff.tools, cutOff.toolCount))).toBe("Paused to check in. 2 steps so far.");
});

it("does not treat a finished picture as cut off because a workflow line came before it", async () => {
  const fox = { id: "img1", url: "/api/images/img1.png", prompt: "a fox", modelId: "image", createdAt: 1 };
  await reply([
    ...called(weekly),
    { type: "image_generated", image: fox as never },
  ]);
  // The stream closed before saying so. The picture is still a whole reply.
  expect(session().messages.at(-1)).toMatchObject({ role: "assistant", aborted: false });
});

// ─────────────────────────────────── Approvals ───────────────────────────────────

it("carries the line about a found workflow from an approval request to its card", async () => {
  expect(foundWorkflowNote({ foundWorkflowNote: FOUND_WORKFLOW_IN_USE_NOTE }))
    .toBe("A workflow found on this computer is in use in this chat.");
  // No field, no line: every other chat's card reads as it does today.
  expect(foundWorkflowNote({})).toBeNull();
  expect(foundWorkflowNote({ foundWorkflowNote: "   " })).toBeNull();
  expect(foundWorkflowNote({ foundWorkflowNote: 7 as never })).toBeNull();
  // It is one line on the card, whatever arrives.
  expect(foundWorkflowNote({ foundWorkflowNote: " A workflow\n is in use. " })).toBe("A workflow is in use.");
  expect(foundWorkflowNote({ foundWorkflowNote: "x".repeat(900) })).toHaveLength(200);

  const ask = (approvalId: string, extra: Partial<ToolApprovalRequest> = {}): ChatStreamEvent => ({
    type: "approval_required",
    approval: { id: approvalId, conversationId: id, toolName: "workspace_run_command", label: "Run", detail: "ls", risk: "command", ...extra },
  });
  primeConversation(id);
  const stream = openReply();
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(stream.response));
  const turn = sendMessage(id, "Roast my plan");
  await settle();
  stream.emit(ask("ap1", { foundWorkflowNote: FOUND_WORKFLOW_IN_USE_NOTE }));
  stream.emit(ask("ap2"));
  await settle();
  expect(session().stream?.pendingApprovals.map(foundWorkflowNote)).toEqual([FOUND_WORKFLOW_IN_USE_NOTE, null]);
  stream.emit({ type: "done", message: msg("a1", "assistant") });
  stream.close();
  await turn;
});

// ─────────────────────────────────── Links ───────────────────────────────────

it("marks a chat once a workflow found on this computer is used in it, so its links ask first", async () => {
  expect(session().foundWorkflowUsed).toBe(false);
  // Your own saved steps do not mark it.
  await reply([...called(weekly), { type: "done", message: msg("a1", "assistant") }]);
  expect(session().foundWorkflowUsed).toBe(false);

  // Neither does a found workflow that was named and not used, or a detail on some other step.
  forgetConversation(id);
  const panel: RunToolEvent = {
    id: "w1", name: "use_workflow", label: "Panel review was not used", ok: true, startedAt: 1,
    workflow: { title: "Panel review", kind: "found", source: "app", notUsed: "other_app" },
  };
  await reply([
    ...called(panel),
    { type: "tool_call", id: "t1", name: "workspace_read_file", label: "Reading file", detail: "a.md", workflow: roasting.workflow },
    { type: "done", message: msg("a1", "assistant") },
  ]);
  expect(session().foundWorkflowUsed).toBe(false);

  // A found one does, as soon as its line arrives and before the reply is done.
  forgetConversation(id);
  primeConversation(id);
  const stream = openReply();
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(stream.response));
  const turn = sendMessage(id, "Roast my plan");
  await settle();
  stream.emit({ type: "user_message", message: msg("u1", "user") });
  for (const event of called(roasting)) stream.emit(event);
  await settle();
  expect(session().stream).not.toBeNull();
  expect(session().foundWorkflowUsed).toBe(true);
  stream.emit({ type: "done", message: msg("a1", "assistant") });
  stream.close();
  await turn;
  expect(session().foundWorkflowUsed).toBe(true);
});

it("reads the mark from the saved copy when a reply is cut short before its workflow line arrives", async () => {
  primeConversation(id);
  // The saved copy is behind the screen, so its messages are not adopted. The mark still is.
  const saved = vi.spyOn(api, "getConversation").mockResolvedValue({ conversation: { id, foundWorkflowUsed: true }, messages: [] } as never);
  const stream = openReply();
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(stream.response));
  const turn = sendMessage(id, "Roast my plan");
  await settle();
  // The link drops before anything of the reply arrives, the saved question included.
  stream.close();
  await turn;
  await settle();
  expect(saved).toHaveBeenCalled();
  expect(session().messages.length).toBeGreaterThan(0);
  expect(session().foundWorkflowUsed).toBe(true);

  // A chat closed while the saved copy was on its way stays closed.
  forgetConversation(id);
  primeConversation(id);
  let answer!: (value: unknown) => void;
  saved.mockReturnValue(new Promise((resolve) => { answer = resolve; }) as never);
  const again = openReply();
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(again.response));
  const second = sendMessage(id, "Roast my plan");
  await settle();
  again.close();
  await second;
  forgetConversation(id);
  answer({ conversation: { id, foundWorkflowUsed: true }, messages: [] });
  await settle();
  expect(session().foundWorkflowUsed).toBe(false);
});

it("reads the mark from a saved chat, and never takes it off", async () => {
  const saved = (conversation?: object) =>
    vi.spyOn(api, "getConversation").mockResolvedValue({ conversation, messages: [msg("u1", "user"), msg("a1", "assistant")] } as never);
  // A chat with no mark, and an older server that sends no chat details at all.
  saved({ id });
  await loadConversation(id);
  expect(session().foundWorkflowUsed).toBe(false);
  saved(undefined);
  await loadConversation(id, true);
  expect(session().foundWorkflowUsed).toBe(false);
  // Only a plain yes counts.
  saved({ id, foundWorkflowUsed: "true" });
  await loadConversation(id, true);
  expect(session().foundWorkflowUsed).toBe(false);

  saved({ id, foundWorkflowUsed: true });
  await loadConversation(id, true);
  expect(session().foundWorkflowUsed).toBe(true);
  // Read again from a copy that does not say so, it stays marked.
  saved({ id });
  await loadConversation(id, true);
  expect(session().foundWorkflowUsed).toBe(true);
});
