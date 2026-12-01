import type { ChatMessage, ChatStreamEvent } from "@cloudless/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { forgetConversation, loadConversation, sendMessage, useChatSession } from "../chatStore";
import { api } from "../api";

vi.mock("react", async (load) => ({
  ...await load<typeof import("react")>(),
  useSyncExternalStore: (_subscribe: unknown, read: () => unknown) => read(),
}));

const id = "chat";
const files = [{ name: "question.txt", size: 3, content: "one" }];
const question: ChatMessage = {
  id: "user", conversationId: id, role: "user", content: "old", attachments: files,
  createdAt: 1, reasoning: null, reasoningDurationMs: null, modelId: "fast", tokensPerSecond: null, aborted: false,
};
const answer: ChatMessage = { ...question, id: "answer", role: "assistant", content: "old reply", attachments: null };
const original = [question, answer, { ...question, id: "later" }, { ...answer, id: "last" }];

// These tests queue their fetch answers in order. The activity read has its own stub so it never
// takes an answer meant for the history or the reply.
beforeEach(() => {
  vi.spyOn(api, "getActivity").mockResolvedValue({ runs: [] });
});

afterEach(() => {
  forgetConversation(id);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("sends a files-only edit with explicit thinking and replaces the entire saved suffix", async () => {
  const edited = { ...question, content: "" };
  const fresh = { ...answer, id: "new-answer", content: "new reply" };
  const events: ChatStreamEvent[] = [{ type: "user_message", message: edited }, { type: "done", message: fresh }];
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ messages: original }))
    .mockResolvedValueOnce(new Response(events.map(e => `data: ${JSON.stringify(e)}\n\n`).join("")));
  vi.stubGlobal("fetch", fetch);
  await loadConversation(id);
  await sendMessage(id, "", { modelId: "fast", editMessageId: question.id, attachments: files, enableThinking: false });
  const [path, request] = fetch.mock.calls[1]!;
  expect(path).toBe("/api/conversations/chat/messages");
  expect(JSON.parse(request.body)).toEqual({
    content: "", modelId: "fast", editMessageId: question.id, attachments: files, enableThinking: false,
  });
  expect(useChatSession(id).messages).toEqual([edited, fresh]);
});

it("restores the whole local history when an edit is rejected and the reload fails", async () => {
  vi.stubGlobal("fetch", vi.fn()
    .mockResolvedValueOnce(Response.json({ messages: original }))
    .mockResolvedValueOnce(Response.json({ error: "Message exceeds context" }, { status: 400 }))
    .mockRejectedValueOnce(new TypeError("unreachable")));
  await loadConversation(id);
  await sendMessage(id, "too long", { editMessageId: question.id });
  expect(useChatSession(id)).toMatchObject({ messages: original, stream: null, error: "Message exceeds context" });
  // "Try again" must resend this edit, not regenerate the last question in the chat.
  expect(useChatSession(id).failedEdit).toEqual({ messageId: question.id, text: "too long" });
});

it("forgets a failed edit once another turn starts", async () => {
  const fresh = { ...answer, id: "new-answer", content: "new reply" };
  const events: ChatStreamEvent[] = [{ type: "user_message", message: { ...question, id: "next" } }, { type: "done", message: fresh }];
  vi.stubGlobal("fetch", vi.fn()
    .mockResolvedValueOnce(Response.json({ messages: original }))
    .mockResolvedValueOnce(Response.json({ error: "Message exceeds context" }, { status: 400 }))
    .mockRejectedValueOnce(new TypeError("unreachable"))
    .mockResolvedValueOnce(new Response(events.map(e => `data: ${JSON.stringify(e)}\n\n`).join(""))));
  await loadConversation(id);
  await sendMessage(id, "too long", { editMessageId: question.id });
  expect(useChatSession(id).failedEdit).not.toBeNull();
  await sendMessage(id, "a new question", { modelId: "fast" });
  expect(useChatSession(id).failedEdit).toBeNull();
});

it.each([false, true])("ignores a history load that finishes after a new reply (failure: %s)", async (fails) => {
  let finish!: (response: Response) => void;
  const history = new Promise<Response>((resolve) => { finish = resolve; });
  const fresh = { ...answer, id: "new-answer", content: "new reply" };
  const events: ChatStreamEvent[] = [
    { type: "user_message", message: question },
    { type: "done", message: fresh },
  ];
  vi.stubGlobal("fetch", vi.fn()
    .mockReturnValueOnce(history)
    .mockResolvedValueOnce(new Response(events.map(e => `data: ${JSON.stringify(e)}\n\n`).join(""))));

  const loading = loadConversation(id);
  await sendMessage(id, "new question");
  finish(fails ? Response.json({ error: "Old load failed" }, { status: 500 }) : Response.json({ messages: original }));
  await loading;

  expect(useChatSession(id)).toMatchObject({ messages: [question, fresh], loading: false, loadError: null });
});

it("does not restore a forgotten conversation when its history load finishes", async () => {
  let finish!: (response: Response) => void;
  vi.stubGlobal("fetch", vi.fn().mockReturnValue(new Promise<Response>((resolve) => { finish = resolve; })));
  const loading = loadConversation(id);
  // Let the API reach fetch before deleting the conversation.
  await Promise.resolve();
  forgetConversation(id);
  finish(Response.json({ messages: original }));
  await loading;
  expect(useChatSession(id)).toMatchObject({ messages: [], loaded: false, loading: false, loadError: null });
});

it("ignores buffered reply events after a conversation is forgotten", async () => {
  let emit!: (event: ChatStreamEvent) => void;
  let finish!: () => void;
  const onTitle = vi.fn();
  const onSettled = vi.fn();
  vi.spyOn(api, "streamMessage").mockImplementation((_id, _body, onEvent) => {
    emit = onEvent;
    return new Promise<void>((resolve) => { finish = resolve; });
  });
  const sending = sendMessage(id, "hello", { hooks: { onTitle, onSettled } });
  forgetConversation(id);
  emit({ type: "user_message", message: question });
  emit({ type: "done", message: answer });
  emit({ type: "title_updated", conversationId: id, title: "Forgotten" });
  finish();
  await sending;
  expect(useChatSession(id)).toMatchObject({ messages: [], loaded: false, stream: null });
  expect(onTitle).not.toHaveBeenCalled();
  expect(onSettled).not.toHaveBeenCalled();
});

it("does not end a newer reply when a forgotten stream finishes aborting", async () => {
  const pending: { emit: (event: ChatStreamEvent) => void; finish: () => void }[] = [];
  vi.spyOn(api, "streamMessage").mockImplementation((_id, _body, emit) =>
    new Promise<void>((finish) => { pending.push({ emit, finish }); }),
  );
  const reconcile = vi.spyOn(api, "getConversation").mockRejectedValue(new Error("offline"));
  const old = sendMessage(id, "old");
  forgetConversation(id);
  const current = sendMessage(id, "current");
  pending[0]!.finish();
  await old;
  const state = useChatSession(id);
  // Finish both promises even when the assertions below fail.
  pending[1]!.emit({ type: "done", message: answer });
  pending[1]!.finish();
  await current;
  expect(state.stream).not.toBeNull();
  expect(state.messages.map(message => message.content)).toEqual(["current"]);
  expect(reconcile).not.toHaveBeenCalled();
});
