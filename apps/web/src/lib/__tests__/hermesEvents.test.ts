import type {
  ChatMessage,
  ChatStreamEvent,
  ClarifyQuestionRequest,
  MemoryEntry,
  PlanStep,
  ToolApprovalRequest,
} from "@cloudless/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import {
  answerClarification,
  approvalDecisions,
  forgetConversation,
  highRiskNote,
  primeConversation,
  resolveApproval,
  sendMessage,
  stopGeneration,
  undoMemoryUpdate,
  useChatSession,
} from "../chatStore";

vi.mock("react", async (load) => ({
  ...(await load<typeof import("react")>()),
  useSyncExternalStore: (_subscribe: unknown, read: () => unknown) => read(),
}));

const id = "hermes-chat";

const reply: ChatMessage = {
  id: "a1", conversationId: id, role: "assistant", content: "done", attachments: null, createdAt: 1,
  reasoning: null, reasoningDurationMs: null, modelId: "smart", tokensPerSecond: null, aborted: false,
};
const entry = (entryId: string, content: string, category: MemoryEntry["category"] = "preferences"): MemoryEntry => ({
  id: entryId, category, content, createdAt: 1, updatedAt: 2,
});
const question: ClarifyQuestionRequest = {
  id: "q1", conversationId: id, question: "Which folder should I tidy?",
  options: [{ label: "Downloads", description: "Sort by type" }, { label: "Desktop" }],
};
const approval = (approvalId: string, patch: Partial<ToolApprovalRequest> = {}): ToolApprovalRequest => ({
  id: approvalId, conversationId: id, toolName: "workspace_run_command", label: "Run a command",
  detail: "rm -rf build", risk: "command", ...patch,
});

function openReply() {
  const encoder = new TextEncoder();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start: (c) => void (controller = c) });
  return {
    response: new Response(body),
    emit: (event: ChatStreamEvent) => controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`)),
    /** A bare payload under a named SSE event, the other shape the server may use. */
    emitNamed: (name: string, payload: unknown) =>
      controller.enqueue(encoder.encode(`event: ${name}\ndata: ${JSON.stringify(payload)}\n\n`)),
    close: () => controller.close(),
  };
}

/** Routes the reply stream to `stream` and records every other request for the test to read. */
function serve(stream: ReturnType<typeof openReply>, answer: (path: string, init?: RequestInit) => Response = () => Response.json({ ok: true })) {
  const calls: Array<{ path: string; method: string; body: unknown }> = [];
  const fetch = vi.fn((path: string, init?: RequestInit) => {
    if (path.endsWith("/messages")) return Promise.resolve(stream.response);
    calls.push({ path, method: init?.method ?? "GET", body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined });
    return Promise.resolve(answer(path, init));
  });
  vi.stubGlobal("fetch", fetch);
  return calls;
}

const session = () => useChatSession(id);
const settle = () => new Promise((resolve) => setTimeout(resolve, 15));

beforeEach(() => {
  vi.stubGlobal("window", { setTimeout, clearTimeout });
  primeConversation(id);
});

afterEach(() => {
  forgetConversation(id);
  vi.unstubAllGlobals();
});

// ─────────────────────────────────── Plan ───────────────────────────────────

it("keeps the latest plan while a reply is written and leaves it with the finished reply", async () => {
  const stream = openReply();
  serve(stream);
  const turn = sendMessage(id, "tidy my notes");
  await settle();
  expect(session().stream?.planSteps).toEqual([]);

  const first: PlanStep[] = [
    { id: "s1", label: "Read the notes", status: "in_progress" },
    { id: "s2", label: "Group them", status: "pending" },
  ];
  stream.emit({ type: "plan_updated", steps: first });
  await settle();
  expect(session().stream?.planSteps).toEqual(first);

  // Each report is the whole plan, so the second one replaces the first.
  const second: PlanStep[] = [
    { id: "s1", label: "Read the notes", status: "done" },
    { id: "s2", label: "Group them", status: "in_progress" },
    { id: "s3", label: "Write a summary", status: "skipped" },
  ];
  stream.emit({ type: "plan_updated", steps: second });
  await settle();
  expect(session().stream?.planSteps).toEqual(second);

  stream.emit({ type: "done", message: reply });
  stream.close();
  await turn;
  expect(session().stream).toBeNull();
  expect(session().turnNotes[reply.id]?.planSteps).toEqual(second);
});

it("reads a plan sent bare under a named event and drops steps it cannot show", async () => {
  const stream = openReply();
  serve(stream);
  const turn = sendMessage(id, "plan it");
  await settle();

  stream.emitNamed("plan_updated", [
    { id: "s1", label: "  Look around  ", status: "done" },
    { label: "No id here", status: "nonsense" },
    { id: "s3", label: "   " },
    null,
  ]);
  await settle();
  expect(session().stream?.planSteps).toEqual([
    { id: "s1", label: "Look around", status: "done" },
    { id: "step-2", label: "No id here", status: "pending" },
  ]);

  stream.close();
  await turn;
});

// ──────────────────────────────── Clarifying questions ────────────────────────────────

it("holds a question until the server says it was answered", async () => {
  const stream = openReply();
  serve(stream);
  const turn = sendMessage(id, "tidy a folder");
  await settle();
  expect(session().stream?.pendingClarify).toBeNull();

  stream.emit({ type: "clarify_required", request: question });
  await settle();
  expect(session().stream?.pendingClarify).toEqual(question);

  // An answer to some other question leaves this one waiting.
  stream.emit({ type: "clarify_resolved", requestId: "other", answer: "Desktop" });
  await settle();
  expect(session().stream?.pendingClarify?.id).toBe("q1");

  stream.emit({ type: "clarify_resolved", requestId: "q1", answer: "Downloads" });
  await settle();
  expect(session().stream?.pendingClarify).toBeNull();

  stream.close();
  await turn;
});

it("sends the chosen answer and takes the question away once it has landed", async () => {
  const stream = openReply();
  const calls = serve(stream);
  const turn = sendMessage(id, "tidy a folder");
  await settle();
  stream.emitNamed("clarify_required", question);
  await settle();
  expect(session().stream?.pendingClarify?.question).toBe("Which folder should I tidy?");

  await answerClarification(id, "q1", "Downloads");
  expect(calls).toEqual([
    { path: "/api/conversations/hermes-chat/clarify/q1", method: "POST", body: { answer: "Downloads" } },
  ]);
  expect(session().stream?.pendingClarify).toBeNull();

  stream.close();
  await turn;
});

it("keeps the question on screen when the answer does not go through", async () => {
  const stream = openReply();
  serve(stream, () => Response.json({ error: "That question has closed." }, { status: 409 }));
  const turn = sendMessage(id, "tidy a folder");
  await settle();
  stream.emit({ type: "clarify_required", request: question });
  await settle();

  await expect(answerClarification(id, "q1", "Desktop")).rejects.toThrow("That question has closed.");
  expect(session().stream?.pendingClarify?.id).toBe("q1");

  stream.close();
  await turn;
});

it("stops waiting on a question when the reply fails, is stopped, or ends", async () => {
  // Fails.
  let stream = openReply();
  serve(stream);
  let turn = sendMessage(id, "one");
  await settle();
  stream.emit({ type: "clarify_required", request: question });
  await settle();
  stream.emit({ type: "error", error: "The model ran out of room." });
  await settle();
  expect(session().stream?.pendingClarify).toBeNull();
  stream.close();
  await turn;
  expect(session()).toMatchObject({ stream: null, error: "The model ran out of room." });

  // Is stopped.
  stream = openReply();
  serve(stream);
  turn = sendMessage(id, "two");
  await settle();
  stream.emit({ type: "clarify_required", request: question });
  await settle();
  stopGeneration(id);
  expect(session().stream?.pendingClarify).toBeNull();
  stream.close();
  await turn;

  // Ends with the question never answered.
  stream = openReply();
  serve(stream);
  turn = sendMessage(id, "three");
  await settle();
  stream.emit({ type: "clarify_required", request: question });
  await settle();
  stream.emit({ type: "done", message: reply });
  stream.close();
  await turn;
  expect(session().stream).toBeNull();
});

// ──────────────────────────────────── Memory ────────────────────────────────────

it("lists what a reply remembered, in order, and keeps it with the finished reply", async () => {
  const stream = openReply();
  serve(stream);
  const turn = sendMessage(id, "remember I like short answers");
  await settle();
  expect(session().stream?.memoryEvents).toEqual([]);

  stream.emit({ type: "memory_updated", action: "add", entry: entry("m1", "Likes short answers") });
  stream.emit({
    type: "memory_updated", action: "patch", entry: entry("m2", "Works in Astro", "notes"), previousContent: "Works in Next",
  });
  stream.emit({ type: "memory_updated", action: "remove", entry: entry("m3", "Old note", "notes") });
  await settle();
  expect(session().stream?.memoryEvents).toEqual([
    { action: "add", entry: entry("m1", "Likes short answers") },
    { action: "patch", entry: entry("m2", "Works in Astro", "notes"), previousContent: "Works in Next" },
    { action: "remove", entry: entry("m3", "Old note", "notes") },
  ]);

  stream.emit({ type: "done", message: reply });
  stream.close();
  await turn;
  expect(session().turnNotes[reply.id]?.memoryEvents.map((event) => event.action)).toEqual(["add", "patch", "remove"]);
});

it("undoes a new memory by removing it, while the reply is still being written", async () => {
  const stream = openReply();
  const calls = serve(stream);
  const turn = sendMessage(id, "remember this");
  await settle();
  stream.emit({ type: "memory_updated", action: "add", entry: entry("m1", "Likes short answers") });
  await settle();

  await undoMemoryUpdate(id, "m1", "add");
  expect(calls).toEqual([{ path: "/api/memory/m1", method: "DELETE", body: undefined }]);
  expect(session().stream?.memoryEvents).toEqual([
    { action: "add", entry: entry("m1", "Likes short answers"), undone: true },
  ]);

  // The mark stays with the reply once it is finished.
  stream.emit({ type: "done", message: reply });
  stream.close();
  await turn;
  expect(session().turnNotes[reply.id]?.memoryEvents[0]?.undone).toBe(true);
});

it("undoes a rewritten memory after the reply has finished, touching only that reply's notes", async () => {
  const stream = openReply();
  const calls = serve(stream);
  const turn = sendMessage(id, "I moved to Astro");
  await settle();
  stream.emit({ type: "context_compacted", summarizedMessages: 4, summaryPreview: "Earlier talk" });
  stream.emit({ type: "memory_updated", action: "add", entry: entry("m1", "Likes short answers") });
  stream.emit({
    type: "memory_updated", action: "patch", entry: entry("m2", "Works in Astro", "notes"), previousContent: "Works in Next",
  });
  stream.emit({ type: "done", message: reply });
  stream.close();
  await turn;

  const before = session().turnNotes;
  await undoMemoryUpdate(id, "m2", "patch", "Works in Next");
  expect(calls).toEqual([{ path: "/api/memory/m2", method: "PATCH", body: { content: "Works in Next" } }]);

  const notes = session().turnNotes[reply.id];
  expect(notes?.memoryEvents.map((event) => event.undone ?? false)).toEqual([false, true]);
  // Everything else about the reply is left exactly as it was.
  expect(notes?.compaction).toBe(before[reply.id]?.compaction);
  expect(notes?.memoryEvents[0]).toBe(before[reply.id]?.memoryEvents[0]);
});

it("tells two rewrites of one memory apart by what it said before", async () => {
  const stream = openReply();
  const calls = serve(stream);
  const turn = sendMessage(id, "keep changing it");
  await settle();
  stream.emit({ type: "memory_updated", action: "patch", entry: entry("m1", "B"), previousContent: "A" });
  stream.emit({ type: "memory_updated", action: "patch", entry: entry("m1", "C"), previousContent: "B" });
  await settle();

  await undoMemoryUpdate(id, "m1", "patch", "B");
  expect(calls.at(-1)).toEqual({ path: "/api/memory/m1", method: "PATCH", body: { content: "B" } });
  expect(session().stream?.memoryEvents.map((event) => event.undone ?? false)).toEqual([false, true]);

  stream.close();
  await turn;
});

it("brings back a forgotten memory by remembering it again", async () => {
  const stream = openReply();
  const calls = serve(stream);
  const turn = sendMessage(id, "forget the old note");
  await settle();
  stream.emit({ type: "memory_updated", action: "remove", entry: entry("m3", "Old note", "notes") });
  await settle();

  await undoMemoryUpdate(id, "m3", "remove");
  expect(calls).toEqual([{ path: "/api/memory", method: "POST", body: { category: "notes", content: "Old note" } }]);
  expect(session().stream?.memoryEvents[0]?.undone).toBe(true);

  stream.close();
  await turn;
});

it("counts a memory that is already gone as undone, and leaves the chip alone on a real failure", async () => {
  const stream = openReply();
  let status = 404;
  serve(stream, () => Response.json({ error: "Cloudless couldn't change that." }, { status }));
  const turn = sendMessage(id, "remember two things");
  await settle();
  stream.emit({ type: "memory_updated", action: "add", entry: entry("m1", "One") });
  stream.emit({ type: "memory_updated", action: "add", entry: entry("m2", "Two") });
  await settle();

  // Removed in Settings in the meantime: nothing is left to undo.
  await undoMemoryUpdate(id, "m1", "add");
  expect(session().stream?.memoryEvents[0]?.undone).toBe(true);

  status = 500;
  await expect(undoMemoryUpdate(id, "m2", "add")).rejects.toThrow("Cloudless couldn't change that.");
  expect(session().stream?.memoryEvents[1]?.undone).toBeUndefined();

  // A rewrite with nothing to go back to is refused before anything is sent.
  stream.emit({ type: "memory_updated", action: "patch", entry: entry("m4", "New words") });
  await settle();
  await expect(undoMemoryUpdate(id, "m4", "patch")).rejects.toThrow("earlier wording");

  stream.close();
  await turn;
});

// ─────────────────────────────── High-risk approvals ───────────────────────────────

it("offers a high-risk request once or not at all, and says why", () => {
  expect(approvalDecisions(approval("ap1"))).toEqual(["allow", "allow_session", "deny"]);
  expect(approvalDecisions(approval("ap1", { highRisk: false }))).toEqual(["allow", "allow_session", "deny"]);
  expect(approvalDecisions(approval("ap1", { highRisk: true }))).toEqual(["allow", "deny"]);

  expect(highRiskNote(approval("ap1"))).toBeNull();
  // A reason on its own does not make a request high risk.
  expect(highRiskNote(approval("ap1", { highRiskReason: "Deletes files" }))).toBeNull();
  expect(highRiskNote(approval("ap1", { highRisk: true, highRiskReason: " Deletes the build folder for good. " }))).toBe(
    "Deletes the build folder for good.",
  );
  expect(highRiskNote(approval("ap1", { highRisk: true }))).toBe("High-risk command");
  expect(highRiskNote(approval("ap1", { highRisk: true, highRiskReason: "   " }))).toBe("High-risk command");
});

it("never allows a high-risk request for the whole chat, whatever was asked for", async () => {
  const stream = openReply();
  const calls = serve(stream);
  const turn = sendMessage(id, "clean up");
  await settle();

  const risky = approval("ap1", { highRisk: true, highRiskReason: "Deletes files for good." });
  stream.emit({ type: "approval_required", approval: risky });
  stream.emit({ type: "approval_required", approval: approval("ap2", { detail: "pnpm test" }) });
  await settle();
  // The warning travels with the request, for the card to show.
  expect(session().stream?.pendingApprovals[0]).toEqual(risky);

  await resolveApproval(id, "ap1", "allow_session");
  await resolveApproval(id, "ap2", "allow_session");
  expect(calls).toEqual([
    { path: "/api/conversations/hermes-chat/approvals/ap1", method: "POST", body: { decision: "allow" } },
    { path: "/api/conversations/hermes-chat/approvals/ap2", method: "POST", body: { decision: "allow_session" } },
  ]);
  expect(session().stream?.pendingApprovals).toEqual([]);

  // Denying a high-risk request is passed on as it is.
  stream.emit({ type: "approval_required", approval: approval("ap3", { highRisk: true }) });
  await settle();
  await resolveApproval(id, "ap3", "deny");
  expect(calls.at(-1)?.body).toEqual({ decision: "deny" });

  stream.close();
  await turn;
});
