import type { ChatMessage, ChatStreamEvent } from "@cloudless/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import {
  forgetConversation,
  primeConversation,
  queueMessage,
  sendMessage,
  sendQueued,
  stopGeneration,
  takeQueued,
  useChatSession,
} from "../chatStore";

vi.mock("react", async (load) => ({
  ...(await load<typeof import("react")>()),
  useSyncExternalStore: (_subscribe: unknown, read: () => unknown) => read(),
}));

const id = "queue-chat";
const picture = {
  name: "sketch.png",
  size: 4,
  content: "",
  kind: "image" as const,
  mimeType: "image/png",
  dataUrl: "data:image/png;base64,AAAA",
};

function message(messageId: string, role: "user" | "assistant", content: string, aborted = false): ChatMessage {
  return {
    id: messageId, conversationId: id, role, content, attachments: null, createdAt: 1,
    reasoning: null, reasoningDurationMs: null, modelId: "fast", tokensPerSecond: null, aborted,
  };
}

/** A reply the test writes one event at a time, so it can act while the reply is still open. */
function openReply() {
  const encoder = new TextEncoder();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start: (c) => void (controller = c) });
  return {
    response: new Response(body),
    emit: (event: ChatStreamEvent) => controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`)),
    close: () => controller.close(),
    fail: (reason: unknown) => controller.error(reason),
  };
}

const session = () => useChatSession(id);
const posts = (fetch: ReturnType<typeof vi.fn>) =>
  fetch.mock.calls.filter(([path, init]) => String(path).endsWith("/messages") && init?.method === "POST");
const bodyOf = (call: unknown[]) => JSON.parse((call[1] as { body: string }).body) as Record<string, unknown>;
/** Lets the store's own timers and stream reads run. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 15));

beforeEach(() => {
  vi.stubGlobal("window", { setTimeout, clearTimeout });
  primeConversation(id);
});

afterEach(() => {
  forgetConversation(id);
  vi.unstubAllGlobals();
});

it("sends the queued text, files and mode the moment the reply finishes", async () => {
  const first = openReply();
  const second = openReply();
  const fetch = vi.fn().mockResolvedValueOnce(first.response).mockResolvedValueOnce(second.response);
  vi.stubGlobal("fetch", fetch);

  const turn = sendMessage(id, "first", { modelId: "fast" });
  await settle();
  expect(queueMessage(id, "second", { modelId: "smart", attachments: [picture], mode: "image" })).toBe(true);
  expect(session().queued).toMatchObject({ content: "second", attachments: [picture] });
  // Nothing goes out while the first reply is still being written.
  expect(posts(fetch)).toHaveLength(1);

  first.emit({ type: "user_message", message: message("u1", "user", "first") });
  first.emit({ type: "done", message: message("a1", "assistant", "one") });
  first.close();
  await turn;
  await settle();

  expect(posts(fetch)).toHaveLength(2);
  expect(bodyOf(posts(fetch)[1]!)).toEqual({
    content: "second", modelId: "smart", attachments: [picture], mode: "image",
  });
  expect(session().queued).toBeNull();
  expect(session().stream).not.toBeNull();
  expect(session().messages.map((entry) => entry.content)).toEqual(["first", "one", "second"]);

  second.emit({ type: "done", message: message("a2", "assistant", "two") });
  second.close();
  await settle();
  expect(session().stream).toBeNull();
});

it("holds the queued message after Stop, and sends it only when asked", async () => {
  const first = openReply();
  const second = openReply();
  const fetch = vi.fn((path: string) => {
    if (path.endsWith("/stop")) return Promise.resolve(Response.json({ ok: true }));
    return Promise.resolve(posts(fetch).length === 1 ? first.response : second.response);
  });
  vi.stubGlobal("fetch", fetch);

  const turn = sendMessage(id, "first");
  await settle();
  queueMessage(id, "second");
  stopGeneration(id);
  // The server ends a stopped reply with `done`, like any other.
  first.emit({ type: "done", message: message("a1", "assistant", "partial") });
  first.close();
  await turn;
  await settle();

  expect(posts(fetch)).toHaveLength(1);
  expect(session().queued?.content).toBe("second");
  expect(session().stream).toBeNull();

  sendQueued(id);
  await settle();
  expect(posts(fetch)).toHaveLength(2);
  expect(bodyOf(posts(fetch)[1]!).content).toBe("second");
  second.emit({ type: "done", message: message("a2", "assistant", "two") });
  second.close();
  await settle();
});

it("holds the queued message when the reply was stopped elsewhere or never finished", async () => {
  const aborted = openReply();
  const dropped = openReply();
  const fetch = vi.fn()
    .mockResolvedValueOnce(aborted.response)
    .mockResolvedValueOnce(dropped.response)
    // The store looks for the saved copy after a reply that never finished.
    .mockRejectedValue(new TypeError("unreachable"));
  vi.stubGlobal("fetch", fetch);

  let turn = sendMessage(id, "first");
  await settle();
  queueMessage(id, "second");
  aborted.emit({ type: "done", message: message("a1", "assistant", "cut short", true) });
  aborted.close();
  await turn;
  await settle();
  expect(posts(fetch)).toHaveLength(1);
  expect(session().queued?.content).toBe("second");

  // The link drops before `done`: still nothing is sent on the person's behalf.
  turn = sendMessage(id, "again");
  await settle();
  dropped.emit({ type: "content_delta", delta: "half a rep" });
  dropped.close();
  await turn;
  await settle();
  expect(posts(fetch)).toHaveLength(2);
  expect(session().queued?.content).toBe("second");
});

it("sends a held message once a later reply finishes on its own", async () => {
  const stopped = openReply();
  const retried = openReply();
  const last = openReply();
  const replies = [stopped, retried, last];
  const fetch = vi.fn((path: string) => {
    if (path.endsWith("/stop")) return Promise.resolve(Response.json({ ok: true }));
    return Promise.resolve(replies[posts(fetch).length - 1]!.response);
  });
  vi.stubGlobal("fetch", fetch);

  let turn = sendMessage(id, "first");
  await settle();
  queueMessage(id, "second");
  stopGeneration(id);
  stopped.emit({ type: "done", message: message("a1", "assistant", "partial") });
  stopped.close();
  await turn;
  await settle();
  expect(posts(fetch)).toHaveLength(1);

  // "Try again" runs to the end, so the message that is still waiting follows it.
  turn = sendMessage(id, "first");
  await settle();
  retried.emit({ type: "done", message: message("a2", "assistant", "whole") });
  retried.close();
  await turn;
  await settle();
  expect(posts(fetch)).toHaveLength(3);
  expect(bodyOf(posts(fetch)[2]!).content).toBe("second");
  last.emit({ type: "done", message: message("a3", "assistant", "two") });
  last.close();
  await settle();
});

it("joins a second queued message to the first, and refuses what cannot be joined", () => {
  const file = (name: string) => ({ name, size: 3, content: "abc" });
  expect(queueMessage(id, "one", { attachments: [file("a.txt")] })).toBe(true);
  expect(queueMessage(id, "two", { attachments: [file("a.txt"), file("b.txt")] })).toBe(true);
  expect(session().queued).toMatchObject({
    content: "one\n\ntwo",
    attachments: [file("a.txt"), file("b.txt")],
  });
  // A picture request and an ordinary message are different turns.
  expect(queueMessage(id, "paint this", { mode: "image" })).toBe(false);
  // Five files is all one message carries.
  expect(queueMessage(id, "more", { attachments: ["c", "d", "e", "f"].map((name) => file(`${name}.txt`)) })).toBe(false);
  expect(session().queued?.content).toBe("one\n\ntwo");

  expect(takeQueued(id)?.content).toBe("one\n\ntwo");
  expect(session().queued).toBeNull();
  expect(takeQueued(id)).toBeNull();
});

it("sends nothing for a conversation that was deleted while its reply was open", async () => {
  const first = openReply();
  // Like the real network, the open reply ends when its request is aborted.
  const fetch = vi.fn((_path: string, init?: RequestInit) => {
    init?.signal?.addEventListener("abort", () => first.fail(new DOMException("Aborted", "AbortError")));
    return Promise.resolve(first.response);
  });
  vi.stubGlobal("fetch", fetch);

  const turn = sendMessage(id, "first");
  await settle();
  queueMessage(id, "second");
  forgetConversation(id);
  await turn;
  await settle();

  expect(posts(fetch)).toHaveLength(1);
  expect(session().queued).toBeNull();
});
