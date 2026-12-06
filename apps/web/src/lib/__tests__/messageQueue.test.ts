import type { ChatMessage, ChatStreamEvent } from "@cloudless/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import {
  forgetConversation,
  newClientMessageId,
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
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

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
  expect(queueMessage(id, "second", { modelId: "smart", attachments: [picture], mode: "image" })).toEqual({ queued: true });
  expect(session().queued).toMatchObject({ content: "second", attachments: [picture] });
  // Nothing goes out while the first reply is still being written.
  expect(posts(fetch)).toHaveLength(1);

  first.emit({ type: "user_message", message: message("u1", "user", "first") });
  first.emit({ type: "done", message: message("a1", "assistant", "one") });
  first.close();
  await turn;
  await settle();

  expect(posts(fetch)).toHaveLength(2);
  // An ordinary send has no name of its own. Only a queued message, which can be tried twice, does.
  expect(bodyOf(posts(fetch)[0]!)).not.toHaveProperty("clientMessageId");
  expect(bodyOf(posts(fetch)[1]!)).toEqual({
    clientMessageId: expect.stringMatching(UUID),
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
  const fetch = vi.fn((path: string): Promise<Response> => {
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
  const fetch = vi.fn((path: string): Promise<Response> => {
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
  expect(queueMessage(id, "one", { attachments: [file("a.txt")] })).toEqual({ queued: true });
  expect(queueMessage(id, "two", { attachments: [file("a.txt"), file("b.txt")] })).toEqual({ queued: true });
  expect(session().queued).toMatchObject({
    content: "one\n\ntwo",
    attachments: [file("a.txt"), file("b.txt")],
  });
  // A picture request and an ordinary message are different turns.
  expect(queueMessage(id, "paint this", { mode: "image" })).toEqual({
    queued: false,
    reason: "Another message is already waiting. Edit or cancel it first.",
  });
  // Five files is all one message carries.
  expect(queueMessage(id, "more", { attachments: ["c", "d", "e", "f"].map((name) => file(`${name}.txt`)) })).toEqual({
    queued: false,
    reason:
      "A message carries up to 5 files, so “f.txt” can't join the message that is already waiting. Edit or cancel that one first.",
  });
  expect(session().queued?.content).toBe("one\n\ntwo");
  expect(session().queued?.attachments).toHaveLength(2);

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

it("keeps two different files that share a name and a size when queued messages are joined", () => {
  const first = { name: "notes.txt", size: 3, content: "abc" };
  const other = { name: "notes.txt", size: 3, content: "xyz" };
  const retake = { ...picture, dataUrl: "data:image/png;base64,BBBB" };
  expect(queueMessage(id, "one", { attachments: [first, picture] })).toEqual({ queued: true });
  // The true repeats are dropped. The files that only look alike are kept.
  expect(queueMessage(id, "two", { attachments: [other, { ...first }, retake, { ...picture }] })).toEqual({ queued: true });
  expect(session().queued?.attachments).toEqual([first, picture, other, retake]);
  expect(session().queued?.options.attachments).toEqual([first, picture, other, retake]);
});

it("refuses a join whose pictures would be more than one message can carry, and says why", () => {
  const heavy = (name: string) => ({ ...picture, name, size: 2_000_000, dataUrl: `data:image/png;base64,${name}` });
  expect(queueMessage(id, "one", { attachments: [heavy("a"), heavy("b"), heavy("c")] })).toEqual({ queued: true });
  // Five files in all, which the count allows, but 10 MB of pictures, which the server does not.
  expect(queueMessage(id, "two", { attachments: [heavy("d"), heavy("e")] })).toEqual({
    queued: false,
    reason:
      "The pictures on one message can add up to about 8 MB, so “e” can't join the message that is already waiting. Edit or cancel that one first.",
  });
  // Nothing was half-joined: what waits is exactly what waited before.
  expect(session().queued).toMatchObject({ content: "one" });
  expect(session().queued?.attachments.map((entry) => entry.name)).toEqual(["a", "b", "c"]);

  // A single message that is itself too heavy never enters the queue either.
  takeQueued(id);
  const five = ["a", "b", "c", "d", "e"].map(heavy);
  expect(queueMessage(id, "alone", { attachments: five })).toMatchObject({ queued: false });
  expect(session().queued).toBeNull();
});

/** A request the test answers when it chooses, to look at the moment in between. */
function pendingRequest() {
  let resolve!: (response: Response) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<Response>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

/** Leaves a message held in the queue, as it is after a reply was stopped. */
async function holdQueued(fetch: ReturnType<typeof vi.fn>, text = "second") {
  const first = openReply();
  fetch.mockResolvedValueOnce(first.response);
  const turn = sendMessage(id, "first");
  await settle();
  queueMessage(id, text, { attachments: [picture] });
  first.emit({ type: "user_message", message: message("u1", "user", "first") });
  first.emit({ type: "done", message: message("a1", "assistant", "cut short", true) });
  first.close();
  await turn;
  await settle();
  expect(session().queued).toMatchObject({ content: text });
}

it("keeps the queued message until the server takes it, and gives it back when the send fails first", async () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  await holdQueued(fetch);

  const request = pendingRequest();
  fetch.mockReturnValueOnce(request.promise);
  sendQueued(id);
  await settle();

  // On its way: shown as sent, still held in the queue, and not to be taken, joined or sent twice.
  expect(session().queued).toMatchObject({ content: "second", sending: true, error: null });
  expect(session().messages.map((entry) => entry.content)).toEqual(["first", "cut short", "second"]);
  expect(takeQueued(id)).toBeNull();
  expect(queueMessage(id, "third")).toEqual({
    queued: false,
    reason: "Your last message is still on its way. Send this one in a moment.",
  });
  sendQueued(id);
  expect(posts(fetch)).toHaveLength(2);

  // The link drops before the server answers. The store then looks for a saved copy and finds none.
  fetch.mockRejectedValue(new TypeError("unreachable"));
  request.reject(new TypeError("unreachable"));
  await settle();

  const held = session().queued;
  expect(held).toMatchObject({ content: "second", attachments: [picture], sending: false });
  expect(held?.error).toBeTruthy();
  // It is not left looking sent, and the reason sits with the message instead of over the conversation.
  expect(session().messages.map((entry) => entry.content)).toEqual(["first", "cut short"]);
  expect(session().error).toBeNull();
  expect(session().stream).toBeNull();

  // Nothing was lost: it can be sent again, and this time the server takes it.
  const retry = openReply();
  fetch.mockReset();
  fetch.mockResolvedValueOnce(retry.response);
  sendQueued(id);
  await settle();
  expect(bodyOf(posts(fetch)[0]!)).toMatchObject({ content: "second", attachments: [picture] });
  expect(session().queued).toBeNull();
  expect(session().messages.at(-1)?.content).toBe("second");
  retry.emit({ type: "done", message: message("a2", "assistant", "two") });
  retry.close();
  await settle();
  expect(session().queued).toBeNull();
});

it("gives a refused queued message back with the server's reason, ready to edit", async () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  await holdQueued(fetch);

  fetch
    .mockResolvedValueOnce(Response.json({ error: "Attachments exceed the per-message limit" }, { status: 400 }))
    .mockRejectedValue(new TypeError("unreachable"));
  sendQueued(id);
  await settle();

  expect(session().queued).toMatchObject({
    content: "second",
    sending: false,
    error: "Attachments exceed the per-message limit",
  });
  expect(session().messages.map((entry) => entry.content)).toEqual(["first", "cut short"]);

  // Edit takes it out whole, files and all.
  expect(takeQueued(id)).toMatchObject({ content: "second", attachments: [picture] });
  expect(session().queued).toBeNull();
});

it("lets go of the queued message once the server has it, even if the reply then fails", async () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  await holdQueued(fetch);

  const reply = openReply();
  fetch.mockResolvedValueOnce(reply.response).mockRejectedValue(new TypeError("unreachable"));
  sendQueued(id);
  await settle();
  // The server answered, so the message is its to keep. It is not queued a second time.
  expect(session().queued).toBeNull();

  reply.emit({ type: "user_message", message: message("u2", "user", "second") });
  reply.emit({ type: "error", error: "The model stopped unexpectedly." });
  reply.close();
  await settle();
  expect(session().queued).toBeNull();
  expect(session().error).toBe("The model stopped unexpectedly.");
  // The message stays in the conversation, where "Try again" can reach it.
  expect(session().messages.map((entry) => entry.content)).toEqual(["first", "cut short", "second"]);
});

it("says in plain words that a reply broke off part-way, not what the browser called it", async () => {
  const reply = openReply();
  // The store looks for the saved copy after a reply that never finished.
  const fetch = vi.fn().mockResolvedValueOnce(reply.response).mockRejectedValue(new TypeError("unreachable"));
  vi.stubGlobal("fetch", fetch);

  const turn = sendMessage(id, "hello");
  await settle();
  reply.emit({ type: "user_message", message: message("u1", "user", "hello") });
  reply.emit({ type: "content_delta", delta: "half a rep" });
  await settle();
  // The link to the server drops after the reply has begun.
  reply.fail(new TypeError("network error"));
  await turn;
  await settle();

  expect(session().stream).toBeNull();
  expect(session().error).toBe("The reply couldn't be finished. Please try again.");
  // What had arrived is kept, and nothing is sent on the person's behalf.
  expect(session().messages.map((entry) => entry.content)).toEqual(["hello", "half a rep"]);
  expect(posts(fetch)).toHaveLength(1);
});

it("keeps the server's own reason, and its own words when it cannot be reached", async () => {
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ error: "That model isn't installed yet." }, { status: 400 }))
    .mockRejectedValue(new TypeError("Failed to fetch"));
  vi.stubGlobal("fetch", fetch);

  await sendMessage(id, "hello");
  await settle();
  expect(session().error).toBe("That model isn't installed yet.");

  await sendMessage(id, "hello again");
  await settle();
  expect(session().error).toBe("Cloudless isn't responding right now. Give it a moment and try again.");
});

it("does not bring a queued message back for a conversation deleted while it was being sent", async () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  await holdQueued(fetch);

  const request = pendingRequest();
  fetch.mockImplementationOnce((_path: string, init?: RequestInit) => {
    init?.signal?.addEventListener("abort", () => request.reject(new DOMException("Aborted", "AbortError")));
    return request.promise;
  });
  sendQueued(id);
  await settle();
  forgetConversation(id);
  await settle();
  expect(session().queued).toBeNull();
  expect(session().messages).toEqual([]);
});

it("sends a queued message under the same name on every try, so the server can tell a repeat", async () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  await holdQueued(fetch);
  const name = session().queued?.clientMessageId;
  expect(name).toMatch(UUID);
  /** The name on each try of the queued message so far, leaving out the first, ordinary send. */
  const tries = () => posts(fetch).map(bodyOf).filter((body) => body.content === "second").map((body) => body.clientMessageId);

  // First try: the link drops before the server answers, though the server may have the message.
  const request = pendingRequest();
  fetch.mockReturnValueOnce(request.promise);
  sendQueued(id);
  await settle();
  expect(session().queued).toMatchObject({ sending: true, clientMessageId: name });
  fetch.mockRejectedValue(new TypeError("unreachable"));
  request.reject(new TypeError("unreachable"));
  await settle();
  expect(session().queued).toMatchObject({ content: "second", sending: false, clientMessageId: name });

  // Second try fails the same way.
  sendQueued(id);
  await settle();
  expect(session().queued).toMatchObject({ content: "second", sending: false, clientMessageId: name });
  expect(session().queued?.error).toBeTruthy();

  // Third try gets through.
  const retry = openReply();
  fetch.mockImplementation((path: unknown, init?: RequestInit) =>
    String(path).endsWith("/messages") && init?.method === "POST"
      ? Promise.resolve(retry.response)
      : Promise.reject(new TypeError("unreachable")),
  );
  sendQueued(id);
  await settle();
  retry.emit({ type: "done", message: message("a2", "assistant", "two") });
  retry.close();
  await settle();

  // Three tries, one name: the server can keep the first it took and drop the rest.
  expect(tries()).toEqual([name, name, name]);
  expect(session().queued).toBeNull();
});

it("names each queued message once: a join keeps the name, a new message gets a new one", async () => {
  queueMessage(id, "one");
  const first = session().queued?.clientMessageId;
  expect(first).toMatch(UUID);
  // Joined before anything was sent: still one message, still one name.
  expect(queueMessage(id, "two")).toEqual({ queued: true });
  expect(session().queued).toMatchObject({ content: "one\n\ntwo", clientMessageId: first });

  // Taken back to edit and queued afresh: a new message, so a new name.
  takeQueued(id);
  queueMessage(id, "three");
  const second = session().queued?.clientMessageId;
  expect(second).toMatch(UUID);
  expect(second).not.toBe(first);
});

it("will not add words to a message the server may already hold under its name", async () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  await holdQueued(fetch);
  const name = session().queued?.clientMessageId;
  fetch.mockRejectedValue(new TypeError("unreachable"));
  sendQueued(id);
  await settle();
  expect(session().queued).toMatchObject({ content: "second", sending: false, clientMessageId: name });

  const refused = queueMessage(id, "and one more thing");
  expect(refused.queued).toBe(false);
  expect(refused).toMatchObject({ reason: expect.stringMatching(/didn't send/) });
  expect(session().queued).toMatchObject({ content: "second", clientMessageId: name });
});

it("still names messages apart where the window has no random source of its own", () => {
  const names = new Set<string>();
  for (const crypto of [undefined, {}, { getRandomValues: (bytes: Uint8Array) => bytes.fill(7) }]) {
    vi.stubGlobal("crypto", crypto);
    const made = [newClientMessageId(), newClientMessageId()];
    for (const name of made) expect(name).toMatch(UUID);
    if (!crypto || !("getRandomValues" in crypto)) expect(made[0]).not.toBe(made[1]);
    made.forEach((name) => names.add(name));
  }
  expect(names.size).toBeGreaterThanOrEqual(5);
});
