import type { ChatMessage, ChatStreamEvent } from "@cloudless/shared";
import { afterEach, expect, it, vi } from "vitest";
import { forgetConversation, loadConversation, sendMessage, useChatSession } from "../chatStore";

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

afterEach(() => {
  forgetConversation(id);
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
