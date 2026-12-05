import type {
  BrowserPreviewSnapshot,
  ChatMessage,
  ChatStreamEvent,
  SubagentUpdate,
  ToolApprovalRequest,
} from "@cloudless/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import {
  forgetConversation,
  primeConversation,
  resolveApproval,
  sendMessage,
  useChatSession,
} from "../chatStore";

vi.mock("react", async (load) => ({
  ...(await load<typeof import("react")>()),
  useSyncExternalStore: (_subscribe: unknown, read: () => unknown) => read(),
}));

const id = "events-chat";

const reply: ChatMessage = {
  id: "a1", conversationId: id, role: "assistant", content: "done", attachments: null, createdAt: 1,
  reasoning: null, reasoningDurationMs: null, modelId: "smart", tokensPerSecond: null, aborted: false,
};
const approval = (approvalId: string, detail: string): ToolApprovalRequest => ({
  id: approvalId, conversationId: id, toolName: "workspace_run_command", label: "Run a command", detail, risk: "command",
});
const helper = (helperId: string, patch: Partial<SubagentUpdate> = {}): SubagentUpdate => ({
  id: helperId, role: "Researcher", task: "Read the docs", modelName: "Fast", tier: "fast", status: "running", ...patch,
});
const snapshot: BrowserPreviewSnapshot = {
  sessionId: "s1", url: "http://localhost:5173/", title: "Timer", width: 1280, height: 800,
  consoleErrors: ["ReferenceError: start is not defined"], pageErrors: [], failedRequests: [], brokenImages: 0,
  overflowX: false, interactiveElements: [], textPreview: "Focus timer", screenshotUrl: "/api/images/preview_ab12",
  mode: "chromium",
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

it("lists tool calls waiting for an answer and clears each one as it is resolved", async () => {
  const stream = openReply();
  const fetch = vi.fn((path: string) =>
    Promise.resolve(path.includes("/approvals/") ? Response.json({ ok: true }) : stream.response),
  );
  vi.stubGlobal("fetch", fetch);

  const turn = sendMessage(id, "run the tests");
  await settle();
  expect(session().stream?.pendingApprovals).toEqual([]);

  stream.emit({ type: "approval_required", approval: approval("ap1", "pnpm test") });
  stream.emitNamed("approval_required", approval("ap2", "rm -rf dist"));
  // The same request arriving twice is still one card.
  stream.emit({ type: "approval_required", approval: approval("ap1", "pnpm test") });
  await settle();
  expect(session().stream?.pendingApprovals.map((entry) => entry.id)).toEqual(["ap2", "ap1"]);

  stream.emit({ type: "approval_resolved", approvalId: "ap2", decision: "deny" });
  await settle();
  expect(session().stream?.pendingApprovals.map((entry) => entry.detail)).toEqual(["pnpm test"]);

  // Answering from the card posts the decision and puts the card away without waiting for the echo.
  await resolveApproval(id, "ap1", "allow");
  const [path, init] = fetch.mock.calls.find(([called]) => called.includes("/approvals/"))! as unknown as [
    string,
    { method: string; body: string },
  ];
  expect(path).toBe("/api/conversations/events-chat/approvals/ap1");
  expect(init.method).toBe("POST");
  expect(JSON.parse(init.body)).toEqual({ decision: "allow" });
  expect(session().stream?.pendingApprovals).toEqual([]);

  // The echo of an approval that is already gone changes nothing.
  stream.emit({ type: "approval_resolved", approvalId: "ap1", decision: "allow" });
  stream.emit({ type: "done", message: reply });
  stream.close();
  await turn;
  expect(session().stream).toBeNull();
});

it("follows each helper from start to finish and keeps a summary on the finished reply", async () => {
  const stream = openReply();
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(stream.response));

  const turn = sendMessage(id, "build it");
  await settle();
  stream.emit({ type: "subagent_update", subagent: helper("s1") });
  stream.emitNamed("subagent_update", helper("s2", { role: "Coder", tier: "balanced", modelName: "Balanced" }));
  stream.emit({ type: "context_compacted", summarizedMessages: 12, summaryPreview: "Earlier: chose the layout." });
  await settle();
  expect(session().stream?.subagents.map((entry) => [entry.role, entry.status])).toEqual([
    ["Researcher", "running"],
    ["Coder", "running"],
  ]);
  expect(session().stream?.compaction).toEqual({ summarizedMessages: 12, summaryPreview: "Earlier: chose the layout." });

  stream.emit({
    type: "subagent_update",
    subagent: helper("s1", { status: "done", summary: "Found the API in docs/api.md", durationMs: 4200 }),
  });
  await settle();
  // Updated in place: the order it started in is the order it is shown in.
  expect(session().stream?.subagents).toMatchObject([
    { id: "s1", status: "done", summary: "Found the API in docs/api.md", durationMs: 4200 },
    { id: "s2", status: "running" },
  ]);
  expect(session().turnNotes).toEqual({});

  stream.emit({ type: "done", message: reply });
  stream.close();
  await turn;

  const notes = session().turnNotes[reply.id];
  expect(notes?.compaction?.summarizedMessages).toBe(12);
  // A helper that never reported back is not left spinning on a finished reply.
  expect(notes?.subagents.map((entry) => entry.status)).toEqual(["done", "done"]);
  // The same object on every read, so a memoised message row is not redrawn.
  expect(session().turnNotes[reply.id]).toBe(notes);
});

it("keeps the browser snapshot after the reply ends, and leaves quiet replies without notes", async () => {
  const stream = openReply();
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(stream.response));

  const turn = sendMessage(id, "open the page");
  await settle();
  stream.emit({ type: "preview_updated", snapshot });
  // Malformed events are ignored without ending the reply.
  stream.emit({ type: "approval_required" } as unknown as ChatStreamEvent);
  stream.emit({ type: "subagent_update" } as unknown as ChatStreamEvent);
  stream.emit({ type: "context_compacted", summarizedMessages: 0, summaryPreview: "" });
  await settle();
  expect(session().preview).toEqual(snapshot);
  expect(session().stream).toMatchObject({ pendingApprovals: [], subagents: [], compaction: null });

  stream.emit({ type: "done", message: reply });
  stream.close();
  await turn;
  expect(session().stream).toBeNull();
  expect(session().preview).toEqual(snapshot);
  expect(session().turnNotes).toEqual({});
});

it("keeps a sent picture on screen when the saved copy comes back without it", async () => {
  const stream = openReply();
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(stream.response));
  const picture = {
    name: "sketch.png", size: 3, content: "", kind: "image" as const, mimeType: "image/png",
    dataUrl: "data:image/png;base64,AAAA",
  };
  const notes = { name: "notes.txt", size: 2, content: "hi" };

  const turn = sendMessage(id, "what is this?", { attachments: [notes, picture] });
  await settle();
  expect(session().messages[0]?.attachments).toEqual([notes, picture]);

  // The server leaves the picture's data out of what it sends back.
  const { dataUrl: _dataUrl, ...bare } = picture;
  stream.emit({
    type: "user_message",
    message: { ...reply, id: "u1", role: "user", content: "what is this?", attachments: [notes, bare] },
  });
  await settle();
  expect(session().messages[0]).toMatchObject({ id: "u1", attachments: [notes, picture] });

  stream.emit({ type: "done", message: reply });
  stream.close();
  await turn;
  expect(session().messages[0]?.attachments?.[1]?.dataUrl).toBe(picture.dataUrl);
});

it("clears flushed and buffered pre-tool text on content_reset while keeping reasoning and steps", async () => {
  const stream = openReply();
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(stream.response));

  const turn = sendMessage(id, "list my repos");
  await settle();
  stream.emit({ type: "reasoning_delta", delta: "Checking tools." });
  stream.emit({ type: "content_delta", delta: "Two quick questions:" });
  // Wait past the 40ms text flush interval so content is committed to stream state.
  await new Promise((resolve) => setTimeout(resolve, 60));
  expect(session().stream?.content).toBe("Two quick questions:");
  expect(session().stream?.reasoning).toBe("Checking tools.");

  // Queue another delta still sitting in the buffer, then reset before it flushes.
  stream.emit({ type: "content_delta", delta: " Let me do that:" });
  stream.emit({ type: "content_reset" });
  stream.emit({ type: "tool_call", id: "t1", name: "use_connection", label: "Using a connection" });
  await new Promise((resolve) => setTimeout(resolve, 60));
  expect(session().stream?.content).toBe("");
  expect(session().stream?.reasoning).toBe("Checking tools.");
  expect(session().stream?.phase).toBe("tooling");

  stream.emit({ type: "content_delta", delta: "Connect a folder from the top bar." });
  await new Promise((resolve) => setTimeout(resolve, 60));
  expect(session().stream?.content).toBe("Connect a folder from the top bar.");

  stream.emit({ type: "done", message: { ...reply, content: "Connect a folder from the top bar." } });
  stream.close();
  await turn;
  expect(session().messages.at(-1)?.content).toBe("Connect a folder from the top bar.");
});
