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
const entry = (
  entryId: string,
  content: string,
  category: MemoryEntry["category"] = "preferences",
  updatedAt = 2,
): MemoryEntry => ({ id: entryId, category, content, createdAt: 1, updatedAt });
const question: ClarifyQuestionRequest = {
  id: "q1", conversationId: id, question: "Which folder should I tidy?",
  options: [{ label: "Downloads", description: "Sort by type" }, { label: "Desktop" }],
};
const approval = (approvalId: string, patch: Partial<ToolApprovalRequest> = {}): ToolApprovalRequest => ({
  id: approvalId, conversationId: id, toolName: "workspace_run_command", label: "Run a command",
  detail: "rm -rf build", risk: "command", ...patch,
});
const fileWrite = (approvalId: string, patch: Partial<ToolApprovalRequest> = {}): ToolApprovalRequest =>
  approval(approvalId, { toolName: "workspace_write_file", label: "Write notes.md", detail: "notes.md", risk: "write", ...patch });
const question1: ChatMessage = {
  id: "u1", conversationId: id, role: "user", content: "remember this", attachments: null, createdAt: 1,
  reasoning: null, reasoningDurationMs: null, modelId: null, tokensPerSecond: null, aborted: false,
};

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
/** The chips of the reply being written, and the name of one of them. */
const live = () => session().stream?.memoryEvents ?? [];
const liveId = (index: number) => live()[index]?.eventId ?? "missing";
const memoryCalls = (calls: Array<{ path: string }>) => calls.filter((call) => call.path.startsWith("/api/memory"));
/** A server that refuses every memory change with a 409, and reports memory as holding `entries`. */
const refusing = (words: string, ...entries: MemoryEntry[]) => (path: string, init?: RequestInit) =>
  path === "/api/memory" && (init?.method ?? "GET") === "GET"
    ? Response.json({
        preferences: entries.filter((item) => item.category === "preferences"),
        notes: entries.filter((item) => item.category === "notes"),
      })
    : Response.json({ error: words }, { status: 409 });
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

it("lists what a reply remembered, in order, each under its own name, and keeps it with the finished reply", async () => {
  const stream = openReply();
  serve(stream);
  const turn = sendMessage(id, "remember I like short answers");
  await settle();
  expect(live()).toEqual([]);

  stream.emit({ type: "memory_updated", action: "add", entry: entry("m1", "Likes short answers") });
  stream.emit({
    type: "memory_updated", action: "patch", entry: entry("m2", "Works in Astro", "notes"), previousContent: "Works in Next",
  });
  stream.emit({ type: "memory_updated", action: "remove", entry: entry("m3", "Old note", "notes") });
  await settle();
  expect(live()).toEqual([
    { eventId: expect.any(String), action: "add", entry: entry("m1", "Likes short answers") },
    {
      eventId: expect.any(String), action: "patch", entry: entry("m2", "Works in Astro", "notes"),
      previousContent: "Works in Next",
    },
    { eventId: expect.any(String), action: "remove", entry: entry("m3", "Old note", "notes") },
  ]);
  expect(new Set(live().map((event) => event.eventId)).size).toBe(3);

  stream.emit({ type: "done", message: reply });
  stream.close();
  await turn;
  expect(session().turnNotes[reply.id]?.memoryEvents.map((event) => event.action)).toEqual(["add", "patch", "remove"]);
  expect(session().strandedMemory).toEqual([]);
});

it("undoes a new memory by removing it at the revision the reply left, while the reply is still being written", async () => {
  const stream = openReply();
  const calls = serve(stream);
  const turn = sendMessage(id, "remember this");
  await settle();
  stream.emit({ type: "memory_updated", action: "add", entry: entry("m1", "Likes short answers", "preferences", 1712) });
  await settle();

  expect(await undoMemoryUpdate(id, liveId(0))).toBe("undone");
  expect(calls).toEqual([{ path: "/api/memory/m1?expectedUpdatedAt=1712", method: "DELETE", body: undefined }]);
  expect(live()).toMatchObject([{ action: "add", undone: true }]);

  // A second click on the same chip sends nothing more.
  expect(await undoMemoryUpdate(id, liveId(0))).toBe("undone");
  expect(calls).toHaveLength(1);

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
    type: "memory_updated", action: "patch", entry: entry("m2", "Works in Astro", "notes", 9), previousContent: "Works in Next",
  });
  stream.emit({ type: "done", message: reply });
  stream.close();
  await turn;

  const before = session().turnNotes;
  const rewrite = before[reply.id]?.memoryEvents[1]?.eventId ?? "missing";
  expect(await undoMemoryUpdate(id, rewrite)).toBe("undone");
  expect(calls).toEqual([
    { path: "/api/memory/m2", method: "PATCH", body: { content: "Works in Next", expectedUpdatedAt: 9 } },
  ]);

  const notes = session().turnNotes[reply.id];
  expect(notes?.memoryEvents.map((event) => event.undone ?? false)).toEqual([false, true]);
  // Everything else about the reply is left exactly as it was.
  expect(notes?.compaction).toBe(before[reply.id]?.compaction);
  expect(notes?.memoryEvents[0]).toBe(before[reply.id]?.memoryEvents[0]);
});

it("tells two rewrites of one memory apart by the chip that was clicked", async () => {
  const stream = openReply();
  const calls = serve(stream);
  const turn = sendMessage(id, "keep changing it");
  await settle();
  // Same entry, same action, and even the same earlier wording: only the name sets them apart.
  stream.emit({ type: "memory_updated", action: "patch", entry: entry("m1", "B", "preferences", 5), previousContent: "A" });
  stream.emit({ type: "memory_updated", action: "patch", entry: entry("m1", "C", "preferences", 6), previousContent: "A" });
  await settle();

  await undoMemoryUpdate(id, liveId(1));
  expect(calls.at(-1)).toEqual({ path: "/api/memory/m1", method: "PATCH", body: { content: "A", expectedUpdatedAt: 6 } });
  expect(live().map((event) => event.undone ?? false)).toEqual([false, true]);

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

  await undoMemoryUpdate(id, liveId(0));
  expect(calls).toEqual([{ path: "/api/memory", method: "POST", body: { category: "notes", content: "Old note" } }]);
  expect(live()[0]?.undone).toBe(true);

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
  expect(await undoMemoryUpdate(id, liveId(0))).toBe("undone");
  expect(live()[0]?.undone).toBe(true);

  status = 500;
  await expect(undoMemoryUpdate(id, liveId(1))).rejects.toThrow("Cloudless couldn't change that.");
  expect(live()[1]).not.toHaveProperty("undone");
  expect(live()[1]).not.toHaveProperty("conflict");

  // A rewrite with nothing to go back to is refused before anything is sent.
  stream.emit({ type: "memory_updated", action: "patch", entry: entry("m4", "New words") });
  await settle();
  await expect(undoMemoryUpdate(id, liveId(2))).rejects.toThrow("earlier wording");
  // So is a chip this conversation does not hold.
  await expect(undoMemoryUpdate(id, "no-such-chip")).rejects.toThrow("can't be undone");

  stream.close();
  await turn;
});

it("leaves a memory alone when it was changed after the reply, and marks the chip instead", async () => {
  const stream = openReply();
  // Both were edited in Settings since, so memory now holds them at a later revision.
  const calls = serve(
    stream,
    refusing("This memory was already edited since then.", entry("m1", "One!", "preferences", 20), entry("m2", "Newer", "notes", 21)),
  );
  const turn = sendMessage(id, "remember two things");
  await settle();
  stream.emit({ type: "memory_updated", action: "add", entry: entry("m1", "One", "preferences", 11) });
  stream.emit({
    type: "memory_updated", action: "patch", entry: entry("m2", "New", "notes", 12), previousContent: "Old",
  });
  await settle();

  // The server refuses, and nothing is thrown at the person.
  expect(await undoMemoryUpdate(id, liveId(0))).toBe("conflict");
  expect(await undoMemoryUpdate(id, liveId(1))).toBe("conflict");
  expect(calls).toEqual([
    { path: "/api/memory/m1?expectedUpdatedAt=11", method: "DELETE", body: undefined },
    { path: "/api/memory/m2", method: "PATCH", body: { content: "Old", expectedUpdatedAt: 12 } },
    // A refused rewrite is looked at once, to be sure the entry really did move on.
    { path: "/api/memory", method: "GET", body: undefined },
  ]);
  expect(live()).toMatchObject([{ conflict: true }, { conflict: true }]);
  expect(live().some((event) => event.undone)).toBe(false);

  // A marked chip is settled: asking again reaches no one.
  expect(await undoMemoryUpdate(id, liveId(0))).toBe("conflict");
  expect(await undoMemoryUpdate(id, liveId(1))).toBe("conflict");
  expect(calls).toHaveLength(3);

  // The mark travels with the finished reply.
  stream.emit({ type: "done", message: reply });
  stream.close();
  await turn;
  expect(session().turnNotes[reply.id]?.memoryEvents.map((event) => event.conflict)).toEqual([true, true]);
});

it("does not call a rewrite 'changed' when it was refused for another reason", async () => {
  const stream = openReply();
  // Nobody touched m2. The old words are simply remembered elsewhere already, which is also a 409.
  let answer = refusing("That is already remembered.", entry("m2", "New", "notes", 12), entry("m9", "Old", "notes", 3));
  serve(stream, (path, init) => answer(path, init));
  const turn = sendMessage(id, "I moved to Astro");
  await settle();
  stream.emit({
    type: "memory_updated", action: "patch", entry: entry("m2", "New", "notes", 12), previousContent: "Old",
  });
  await settle();

  await expect(undoMemoryUpdate(id, liveId(0))).rejects.toThrow("That is already remembered.");
  expect(live()[0]).not.toHaveProperty("conflict");
  expect(live()[0]).not.toHaveProperty("undone");

  // When memory cannot be read either, nothing is concluded: the chip keeps its Undo.
  answer = () => Response.json({ error: "This memory was already edited since then." }, { status: 409 });
  await expect(undoMemoryUpdate(id, liveId(0))).rejects.toThrow("already edited since then");
  expect(live()[0]).not.toHaveProperty("conflict");

  // Once the entry is seen to have moved on, the same refusal is a conflict.
  answer = refusing("This memory was already edited since then.", entry("m2", "Newest", "notes", 30));
  expect(await undoMemoryUpdate(id, liveId(0))).toBe("conflict");

  stream.close();
  await turn;
});

// ───────────────────── Memory chips outlive a reply that does not finish ─────────────────────

it("keeps what a reply remembered when the reply then fails, and can still undo it", async () => {
  const stream = openReply();
  const calls = serve(stream);
  const turn = sendMessage(id, "remember this");
  await settle();
  stream.emit({ type: "memory_updated", action: "add", entry: entry("m1", "Likes short answers", "preferences", 7) });
  await settle();
  stream.emit({ type: "error", error: "The model ran out of room." });
  stream.close();
  await turn;

  expect(session()).toMatchObject({ stream: null, error: "The model ran out of room." });
  expect(session().strandedMemory).toMatchObject([{ action: "add", entry: { id: "m1" } }]);

  const kept = session().strandedMemory[0]?.eventId ?? "missing";
  expect(await undoMemoryUpdate(id, kept)).toBe("undone");
  expect(memoryCalls(calls)).toEqual([{ path: "/api/memory/m1?expectedUpdatedAt=7", method: "DELETE", body: undefined }]);
  expect(session().strandedMemory).toMatchObject([{ undone: true }]);
});

it("keeps what a reply remembered when it is stopped and the stream closes with no final message", async () => {
  const stream = openReply();
  serve(stream, refusing("This memory was already edited since then.", entry("m2", "Newer", "notes", 8)));
  const turn = sendMessage(id, "remember this");
  await settle();
  stream.emit({
    type: "memory_updated", action: "patch", entry: entry("m2", "New", "notes", 4), previousContent: "Old",
  });
  stream.emit({ type: "content_delta", delta: "Noted, and" });
  await settle();
  stopGeneration(id);
  stream.close();
  await turn;

  expect(session().stream).toBeNull();
  expect(session().error).toBeNull();
  // The half-written reply is on screen, and the chip sits under the conversation.
  expect(session().messages.at(-1)).toMatchObject({ role: "assistant", content: "Noted, and", aborted: true });
  expect(session().strandedMemory).toMatchObject([{ action: "patch", previousContent: "Old" }]);

  // A chip kept this way is still checked against the entry's revision.
  const kept = session().strandedMemory[0]?.eventId ?? "missing";
  expect(await undoMemoryUpdate(id, kept)).toBe("conflict");
  expect(session().strandedMemory).toMatchObject([{ conflict: true }]);
});

it("keeps a stopped reply's memory chip when that reply is tried again", async () => {
  // Stopped, and the server says so with a final message: the chip stays with that message.
  let stream = openReply();
  serve(stream);
  let turn = sendMessage(id, "remember this");
  await settle();
  stream.emit({ type: "user_message", message: question1 });
  stream.emit({ type: "memory_updated", action: "add", entry: entry("m1", "One", "preferences", 3) });
  stream.emit({ type: "memory_updated", action: "add", entry: entry("m2", "Two", "preferences", 4) });
  await settle();
  stopGeneration(id);
  stream.emit({ type: "done", message: { ...reply, content: "", aborted: true } });
  stream.close();
  await turn;
  expect(session().turnNotes[reply.id]?.memoryEvents).toHaveLength(2);
  expect(session().strandedMemory).toEqual([]);
  const [first, second] = session().turnNotes[reply.id]?.memoryEvents.map((event) => event.eventId) ?? [];

  // One of the two is taken back before trying again. It has nothing left to offer afterwards.
  await undoMemoryUpdate(id, second ?? "missing");

  // A retry the server never takes puts the old reply back, chips and all.
  stream = openReply();
  serve(stream);
  turn = sendMessage(id, "", { regenerate: true });
  await settle();
  expect(session().messages.map((message) => message.id)).toEqual([question1.id]);
  stream.close();
  await turn;
  expect(session().messages.map((message) => message.id)).toEqual([question1.id, reply.id]);
  expect(session().turnNotes[reply.id]?.memoryEvents).toHaveLength(2);
  expect(session().strandedMemory).toEqual([]);

  // A retry the server takes replaces the old reply. What it remembered still stands, so the chip stays.
  stream = openReply();
  const calls = serve(stream);
  turn = sendMessage(id, "", { regenerate: true });
  await settle();
  stream.emit({ type: "user_message", message: question1 });
  await settle();
  expect(session().strandedMemory.map((event) => event.eventId)).toEqual([first]);
  expect(session().turnNotes[reply.id]).toBeUndefined();
  stream.emit({ type: "done", message: { ...reply, id: "a2" } });
  stream.close();
  await turn;

  expect(session().messages.map((message) => message.id)).toEqual([question1.id, "a2"]);
  expect(session().strandedMemory.map((event) => event.eventId)).toEqual([first]);
  expect(await undoMemoryUpdate(id, first ?? "missing")).toBe("undone");
  expect(memoryCalls(calls)).toEqual([{ path: "/api/memory/m1?expectedUpdatedAt=3", method: "DELETE", body: undefined }]);
  expect(session().strandedMemory).toMatchObject([{ undone: true }]);
});

// ─────────────────────────────────── Approvals ───────────────────────────────────

it("offers 'for this chat' only for an ordinary file write, and says why a request is high risk", () => {
  expect(approvalDecisions(fileWrite("ap1"))).toEqual(["allow", "allow_session", "deny"]);
  expect(approvalDecisions(fileWrite("ap1", { highRisk: false }))).toEqual(["allow", "allow_session", "deny"]);
  expect(approvalDecisions(fileWrite("ap1", { highRisk: true }))).toEqual(["allow", "deny"]);

  // Commands, memory and past chats are asked about every time, high risk or not.
  expect(approvalDecisions(approval("ap1"))).toEqual(["allow", "deny"]);
  expect(approvalDecisions(approval("ap1", { highRisk: true }))).toEqual(["allow", "deny"]);
  expect(approvalDecisions(approval("ap1", { toolName: "remember", risk: "write" }))).toEqual(["allow", "deny"]);
  expect(approvalDecisions(approval("ap1", { toolName: "search_past_chats" }))).toEqual(["allow", "deny"]);
  // So is anything this side has not been told about.
  expect(approvalDecisions(approval("ap1", { toolName: "some_new_tool", risk: "write" }))).toEqual(["allow", "deny"]);
  expect(approvalDecisions(approval("ap1", { toolName: "constructor", risk: "write" }))).toEqual(["allow", "deny"]);

  expect(highRiskNote(approval("ap1"))).toBeNull();
  // A reason on its own does not make a request high risk.
  expect(highRiskNote(approval("ap1", { highRiskReason: "Deletes files" }))).toBeNull();
  expect(highRiskNote(approval("ap1", { highRisk: true, highRiskReason: " Deletes the build folder for good. " }))).toBe(
    "Deletes the build folder for good.",
  );
  expect(highRiskNote(approval("ap1", { highRisk: true }))).toBe("High-risk command");
  expect(highRiskNote(approval("ap1", { highRisk: true, highRiskReason: "   " }))).toBe("High-risk command");
});

it("never sends 'for this chat' for anything but an ordinary file write, whatever was asked for", async () => {
  const stream = openReply();
  const calls = serve(stream);
  const turn = sendMessage(id, "clean up");
  await settle();

  const risky = fileWrite("ap1", { highRisk: true, highRiskReason: "Overwrites your keys." });
  stream.emit({ type: "approval_required", approval: risky });
  stream.emit({ type: "approval_required", approval: approval("ap2", { detail: "pnpm test" }) });
  stream.emit({
    type: "approval_required",
    approval: approval("ap3", { toolName: "remember", label: "Save to memory", detail: "Likes short answers", risk: "write" }),
  });
  stream.emit({
    type: "approval_required",
    approval: approval("ap4", { toolName: "search_past_chats", label: "Search past chats", detail: "astro deploy" }),
  });
  stream.emit({ type: "approval_required", approval: fileWrite("ap5") });
  await settle();
  // The warning travels with the request, for the card to show.
  expect(session().stream?.pendingApprovals[0]).toEqual(risky);

  for (const approvalId of ["ap1", "ap2", "ap3", "ap4", "ap5", "gone"]) {
    await resolveApproval(id, approvalId, "allow_session");
  }
  expect(calls.map((call) => [call.path.split("/").at(-1), call.body])).toEqual([
    ["ap1", { decision: "allow" }],
    ["ap2", { decision: "allow" }],
    ["ap3", { decision: "allow" }],
    ["ap4", { decision: "allow" }],
    ["ap5", { decision: "allow_session" }],
    // A request this side no longer holds is never waved through for the chat either.
    ["gone", { decision: "allow" }],
  ]);
  expect(session().stream?.pendingApprovals).toEqual([]);

  // Denying is passed on as it is.
  stream.emit({ type: "approval_required", approval: approval("ap6", { highRisk: true }) });
  await settle();
  await resolveApproval(id, "ap6", "deny");
  expect(calls.at(-1)?.body).toEqual({ decision: "deny" });

  stream.close();
  await turn;
});
