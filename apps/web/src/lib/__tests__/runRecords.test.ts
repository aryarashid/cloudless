import type { ChatMessage, ChatStreamEvent, ConversationActivity, GeneratedImage, RunRecord } from "@cloudless/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { api, ApiError, readActivity } from "../api";
import { modelErrorLabel } from "../models";
import { collectSources, liveToolText, toolSummary } from "../runActivity";
import {
  approvalDecisions,
  askAgainRequest,
  canRetryImageRun,
  dismissError,
  editedQuestionWasImage,
  failureReason,
  forgetConversation,
  isImageReply,
  loadConversation,
  primeConversation,
  resolveApproval,
  type SendOptions,
  sendMessage,
  stopGeneration,
  undoRunChanges,
  useChatSession,
} from "../chatStore";

vi.mock("react", async (load) => ({
  ...(await load<typeof import("react")>()),
  useSyncExternalStore: (_subscribe: unknown, read: () => unknown) => read(),
}));

const id = "runs-chat";
const session = () => useChatSession(id);
const settle = () => new Promise((resolve) => setTimeout(resolve, 15));

const msg = (messageId: string, role: "user" | "assistant", content = "text"): ChatMessage => ({
  id: messageId, conversationId: id, role, content, attachments: null, createdAt: 1,
  reasoning: null, reasoningDurationMs: null, modelId: "fast", tokensPerSecond: null, aborted: false,
});

const run = (patch: Partial<RunRecord> = {}): RunRecord => ({
  id: "r1", conversationId: id, userMessageId: "u1", messageId: "a1", status: "done", surface: "project",
  startedAt: 1, updatedAt: 2, rounds: 3, tools: [], toolCount: 0, plan: [], subagents: [], compaction: null,
  memoryEvents: [], files: [], lastCheck: null, ...patch,
});

const worked = run({
  tools: [
    { id: "t1", name: "workspace_read_file", label: "Reading file", detail: "app.ts", ok: true, startedAt: 1, endedAt: 2 },
    { id: "t2", name: "workspace_run_command", label: "Running command", detail: "pnpm test", ok: true, startedAt: 2, endedAt: 3 },
  ],
  toolCount: 2,
  files: [{ path: "app.ts", action: "edited", undoToken: "u-1" }],
  lastCheck: { command: "pnpm test", kind: "test", outcome: "exit_ok", exitCode: 0, durationMs: 900, tail: "ok", at: 3 },
  memoryEvents: [{ action: "add", entry: { id: "m1", category: "notes", content: "Uses pnpm", createdAt: 1, updatedAt: 1 } }],
  plan: [{ id: "p1", label: "Fix the bug", status: "done" }],
});

function openReply() {
  const encoder = new TextEncoder();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start: (c) => void (controller = c) });
  return {
    response: new Response(body),
    emit: (event: ChatStreamEvent) => controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`)),
    emitNamed: (name: string, payload: unknown) =>
      controller.enqueue(encoder.encode(`event: ${name}\ndata: ${JSON.stringify(payload)}\n\n`)),
    close: () => controller.close(),
  };
}

beforeEach(() => {
  vi.stubGlobal("window", { setTimeout, clearTimeout });
});

afterEach(() => {
  forgetConversation(id);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// ─────────────────────────────────── Client ───────────────────────────────────

it("reads the activity route and keeps only runs it can show", async () => {
  const fetch = vi.fn().mockResolvedValue(Response.json({ runs: [worked, { id: 4 }, null, run({ id: "r2", tools: "x" as never })] }));
  vi.stubGlobal("fetch", fetch);
  const activity = await api.getActivity(id);
  expect(fetch.mock.calls[0]?.[0]).toBe(`/api/conversations/${id}/activity`);
  expect(activity.runs.map((entry) => entry.id)).toEqual(["r1", "r2"]);
  // A malformed list inside a run is read as empty, not passed on.
  expect(activity.runs[1]?.tools).toEqual([]);
  expect(readActivity([worked]).runs).toHaveLength(1);
  expect(readActivity(null).runs).toEqual([]);
});

// ─────────────────────────────── Loading history ───────────────────────────────

function serveHistory(
  messages: ChatMessage[],
  activity: Promise<ConversationActivity> | ConversationActivity | (() => Promise<ConversationActivity>),
) {
  vi.spyOn(api, "getConversation").mockResolvedValue({ id, messages } as never);
  return vi.spyOn(api, "getActivity").mockImplementation(() =>
    typeof activity === "function" ? activity() : Promise.resolve(activity),
  );
}

it("rebuilds each reply's notes from its run when the conversation opens", async () => {
  serveHistory([msg("u1", "user"), msg("a1", "assistant")], { runs: [worked, run({ id: "r0", messageId: "gone" })] });
  await loadConversation(id);
  await settle();
  const notes = session().turnNotes.a1;
  expect(notes).toMatchObject({
    runId: "r1", status: "done", toolCount: 2, files: worked.files, lastCheck: worked.lastCheck,
    planSteps: worked.plan,
  });
  expect(notes?.tools?.map((entry) => entry.name)).toEqual(["workspace_read_file", "workspace_run_command"]);
  // Memory changes come back with names of their own, so each chip can still be undone.
  expect(notes?.memoryEvents[0]).toMatchObject({ action: "add", entry: { id: "m1" } });
  expect(notes?.memoryEvents[0]?.eventId).toEqual(expect.any(String));
  // A run whose reply is not in the history is not shown anywhere.
  expect(Object.keys(session().turnNotes)).toEqual(["a1"]);
  expect(session().orphanRun).toBeNull();
});

it("opens the conversation even when its activity cannot be read", async () => {
  serveHistory([msg("u1", "user"), msg("a1", "assistant")], () => Promise.reject(new ApiError("Not found", 404)));
  await loadConversation(id);
  await settle();
  expect(session()).toMatchObject({ loaded: true, loading: false, loadError: null, turnNotes: {} });
});

it("does not wait on activity before the history can be used", async () => {
  let finish!: (value: ConversationActivity) => void;
  serveHistory([msg("u1", "user"), msg("a1", "assistant")], new Promise((resolve) => { finish = resolve; }));
  await loadConversation(id);
  expect(session()).toMatchObject({ loaded: true, loading: false });
  finish({ runs: [worked] });
  await settle();
  expect(session().turnNotes.a1?.runId).toBe("r1");
});

it("shows an interrupted latest run under the last question, and only the latest", async () => {
  serveHistory([msg("u1", "user"), msg("a1", "assistant"), msg("u2", "user")], {
    runs: [worked, run({ id: "r2", userMessageId: "u2", messageId: null, status: "interrupted", toolCount: 4 })],
  });
  await loadConversation(id);
  await settle();
  expect(session().orphanRun).toMatchObject({ id: "r2", status: "interrupted" });

  forgetConversation(id);
  serveHistory([msg("u1", "user"), msg("a1", "assistant")], {
    runs: [run({ id: "r0", messageId: null, status: "interrupted", startedAt: 0 }), worked],
  });
  await loadConversation(id);
  await settle();
  expect(session().orphanRun).toBeNull();
});

it("S21: offers to paint again only for a cut-off picture whose question is still the last message", async () => {
  const picture = run({ id: "r2", userMessageId: "u2", messageId: null, status: "interrupted", surface: "chat", rounds: 0, kind: "image" });
  serveHistory([msg("u1", "user"), msg("a1", "assistant"), msg("u2", "user", "a red fox in snow")], { runs: [worked, picture] });
  await loadConversation(id);
  await settle();
  expect(session().orphanRun).toMatchObject({ id: "r2", kind: "image" });
  expect(canRetryImageRun(session())).toBe(true);

  // A text turn that was cut off carries on in words instead.
  expect(canRetryImageRun({ ...session(), orphanRun: { ...picture, kind: undefined } })).toBe(false);
  // A saved record from before runs had a kind is treated as text.
  const { kind: _kind, ...older } = picture;
  expect(canRetryImageRun({ ...session(), orphanRun: older })).toBe(false);
  // The question is no longer the last message, so painting again would answer the wrong one.
  expect(canRetryImageRun({ ...session(), messages: [...session().messages, msg("a2", "assistant")] })).toBe(false);
  expect(canRetryImageRun({ ...session(), orphanRun: { ...picture, userMessageId: "u1" } })).toBe(false);
  expect(canRetryImageRun({ ...session(), orphanRun: null })).toBe(false);
});

it("S21: paints again in image mode, as a regenerate of the same question", async () => {
  serveHistory([msg("u1", "user", "a red fox in snow")], {
    runs: [run({ id: "r1", messageId: null, status: "interrupted", surface: "chat", rounds: 0, kind: "image" })],
  });
  await loadConversation(id);
  await settle();
  expect(canRetryImageRun(session())).toBe(true);
  const reply = openReply();
  const fetch = vi.fn().mockResolvedValue(reply.response);
  vi.stubGlobal("fetch", fetch);
  const sent = sendMessage(id, "a red fox in snow", { modelId: "fast", regenerate: true, mode: "image" });
  await settle();
  const body = JSON.parse(String(fetch.mock.calls[0]?.[1]?.body));
  expect(body).toMatchObject({ content: "a red fox in snow", regenerate: true, mode: "image" });
  // The question is not sent twice, and the note goes once the new turn starts.
  expect(session().messages.filter((message) => message.role === "user")).toHaveLength(1);
  expect(session().orphanRun).toBeNull();
  reply.close();
  await sent.catch(() => undefined);
});

/** Sends what Try again or Regenerate would send for the session as it stands. */
function askAgain(imageAvailable = true) {
  const again = askAgainRequest(session(), imageAvailable);
  if (!again) throw new Error("Nothing to ask again");
  return sendMessage(id, again.content, { modelId: "fast", ...again.options });
}

const sentBody = (fetch: ReturnType<typeof vi.fn>, call = 0) => JSON.parse(String(fetch.mock.calls[call]?.[1]?.body));

it("R4-S21: Try again on a cut-off picture that fails still paints again on the next try", async () => {
  const question = msg("u1", "user", "a red fox in snow");
  serveHistory([question], {
    runs: [run({ id: "r1", messageId: null, status: "interrupted", surface: "chat", rounds: 0, kind: "image" })],
  });
  await loadConversation(id);
  await settle();
  expect(askAgainRequest(session(), true)).toEqual({
    content: "a red fox in snow",
    options: { regenerate: true, attachments: undefined, mode: "image", expectedUserMessageId: "u1", expectedRunId: "r1" },
  });

  // The server takes the retry, then the picture fails before it is saved.
  const reply = openReply();
  const fetch = vi.fn().mockResolvedValue(reply.response);
  vi.stubGlobal("fetch", fetch);
  const sent = askAgain();
  await settle();
  expect(sentBody(fetch)).toMatchObject({ regenerate: true, mode: "image", expectedUserMessageId: "u1", expectedRunId: "r1" });
  reply.emit({ type: "user_message", message: question });
  reply.emit({ type: "image_status", stage: "downloading_model", modelName: "Image", detail: "" });
  await settle();
  const startedAt = session().stream?.image?.startedAt;
  expect(startedAt).toEqual(expect.any(Number));
  reply.emit({ type: "image_status", stage: "generating", modelName: "Image", progress: 0.2, detail: "" });
  await settle();
  expect(session().stream?.image).toMatchObject({ startedAt, stage: "generating", progress: 0.2 });
  reply.emit({ type: "error", error: "The picture couldn't be made." });
  reply.close();
  await sent;
  await settle();
  expect(session()).toMatchObject({ error: "The picture couldn't be made.", failedImage: "u1", orphanRun: null, stream: null });

  // The banner's Try again paints again, though the cut-off note is gone.
  expect(askAgainRequest(session(), true)?.options).toEqual({
    regenerate: true, attachments: undefined, mode: "image", expectedUserMessageId: "u1",
  });
  // Without a picture engine it cannot paint, so it asks in words.
  expect(askAgainRequest(session(), false)?.options.mode).toBeUndefined();
  // Once the error is put away, so is the picture retry.
  dismissError(id);
  expect(session().failedImage).toBeNull();
  expect(askAgainRequest(session(), true)?.options.mode).toBeUndefined();
});

it("R4-S21: a first picture request that fails paints again on Try again, whether or not the server took it", async () => {
  serveHistory([], { runs: [] });
  await loadConversation(id);
  await settle();

  // Refused before the server saved the question: it is sent again as a new picture request.
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ error: "Local image generation is unavailable." }, { status: 503 })));
  await sendMessage(id, "a blue whale", { modelId: "fast", mode: "image" });
  await settle();
  const local = session().messages.at(-1)!;
  expect(local).toMatchObject({ role: "user", content: "a blue whale" });
  expect(session()).toMatchObject({ error: "Local image generation is unavailable.", failedImage: local.id });
  expect(askAgainRequest(session(), true)?.options).toEqual({ regenerate: false, attachments: undefined, mode: "image" });

  // Taken by the server, then failed: regenerated as a picture, naming the saved question.
  const question = msg("u9", "user", "a blue whale");
  vi.spyOn(api, "getConversation").mockResolvedValue({ id, messages: [question] } as never);
  const reply = openReply();
  const fetch = vi.fn().mockResolvedValue(reply.response);
  vi.stubGlobal("fetch", fetch);
  const sent = askAgain();
  await settle();
  // The next send puts the old flag away.
  expect(session().failedImage).toBeNull();
  expect(sentBody(fetch)).toMatchObject({ content: "a blue whale", mode: "image" });
  expect(sentBody(fetch).regenerate).toBeUndefined();
  reply.emit({ type: "user_message", message: question });
  reply.emit({ type: "error", error: "The picture couldn't be made." });
  reply.close();
  await sent;
  await settle();
  expect(session()).toMatchObject({ error: "The picture couldn't be made.", failedImage: "u9" });
  expect(askAgainRequest(session(), true)?.options).toEqual({
    regenerate: true, attachments: undefined, mode: "image", expectedUserMessageId: "u9",
  });
});

it("R4-S21: a stopped picture request is not kept for painting again", async () => {
  const question = msg("u1", "user", "a red fox in snow");
  serveHistory([question], { runs: [] });
  await loadConversation(id);
  await settle();
  const reply = openReply();
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(reply.response));
  vi.spyOn(api, "stopConversation").mockResolvedValue(undefined as never);
  const sent = sendMessage(id, question.content, { modelId: "fast", regenerate: true, mode: "image" });
  await settle();
  reply.emit({ type: "user_message", message: question });
  await settle();
  stopGeneration(id);
  // Even when the stop comes back as an error, a stop is a choice.
  reply.emit({ type: "error", error: "Image generation stopped" });
  reply.close();
  await sent;
  await settle();
  expect(session().failedImage).toBeNull();
});

// ───────────────────── A chat turn cut off right after its tool picture ─────────────────────

const fox: GeneratedImage = {
  id: "i1", prompt: "a red fox in snow", modelId: "image", modelName: "Image", width: 512, height: 512,
  url: "/api/images/i1", createdAt: 1, durationMs: 900,
};
const pictureOnly = (messageId: string, aborted: boolean): ChatMessage => ({
  ...msg(messageId, "assistant", ""), images: [fox], aborted,
});

it("asks again in words after a saved reply that was cut off right after its tool picture", async () => {
  // Only a chat turn cut off after its tool picture saves an aborted reply with a picture and no text.
  serveHistory([msg("u1", "user", "Explain foxes, with a picture"), pictureOnly("a1", true)], { runs: [] });
  await loadConversation(id);
  await settle();
  expect(isImageReply(session().messages.at(-1))).toBe(false);
  expect(askAgainRequest(session(), true)).toEqual({
    content: "Explain foxes, with a picture",
    options: { regenerate: true, attachments: undefined, mode: undefined, expectedUserMessageId: "u1" },
  });
});

it("still paints again after a picture reply that finished", async () => {
  serveHistory([msg("u1", "user", "a red fox in snow"), pictureOnly("a1", false)], { runs: [] });
  await loadConversation(id);
  await settle();
  expect(isImageReply(session().messages.at(-1))).toBe(true);
  expect(askAgainRequest(session(), true)?.options.mode).toBe("image");
  // A reply with words beside its picture was never a picture reply.
  expect(isImageReply({ ...pictureOnly("a1", false), content: "Here is a fox." })).toBe(false);
});

/** Sends a turn, plays the server's events, then drops the link before any final message. */
async function cutOff(content: string, options: SendOptions, events: ChatStreamEvent[]) {
  primeConversation(id);
  // The saved copy cannot be read back, so the part shown on this side is what Try again sees.
  vi.spyOn(api, "getConversation").mockRejectedValue(new ApiError("Cloudless isn't responding right now.", 0));
  const reply = openReply();
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(reply.response));
  const sent = sendMessage(id, content, { modelId: "fast", ...options });
  await settle();
  reply.emit({ type: "user_message", message: msg("u1", "user", content) });
  for (const event of events) reply.emit(event);
  reply.close();
  await sent;
  await settle();
}

const painting: ChatStreamEvent = { type: "image_status", stage: "generating", modelName: "Image", progress: 0.5, detail: "" };
const toolPicture: ChatStreamEvent[] = [
  { type: "tool_call", id: "t1", name: "generate_image", label: "Making a picture" },
  painting,
  { type: "image_generated", image: fox },
  { type: "tool_result", id: "t1", name: "generate_image", label: "Making a picture", ok: true },
];

it("asks again in words right after a chat turn is cut off after its tool picture", async () => {
  await cutOff("Explain foxes, with a picture", {}, toolPicture);
  expect(session().messages.at(-1)).toMatchObject({ role: "assistant", content: "", images: [fox], aborted: true });
  expect(askAgainRequest(session(), true)?.options).toEqual({
    regenerate: true, attachments: undefined, mode: undefined, expectedUserMessageId: "u1",
  });
});

it("asks again in words when a helper's step made the picture before the cut-off", async () => {
  await cutOff("Explain foxes, with a picture", {}, [
    { type: "tool_call", id: "t1", name: "delegate_subagent", label: "Handing off" },
    painting,
    { type: "image_generated", image: fox },
  ]);
  expect(session().messages.at(-1)).toMatchObject({ images: [fox], aborted: true });
  expect(askAgainRequest(session(), true)?.options.mode).toBeUndefined();
});

it("asks again in words after a chat turn fails right after its tool picture", async () => {
  const failed = run({ id: "r9", userMessageId: "u1", messageId: "a9", status: "failed", error: STALLED, surface: "chat" });
  await cutOff("Explain foxes, with a picture", {}, [
    ...toolPicture,
    { type: "run_finished", run: failed },
    { type: "error", error: STALLED },
  ]);
  expect(session()).toMatchObject({ error: STALLED, failedImage: null });
  expect(session().messages.at(-1)).toMatchObject({ images: [fox], aborted: true });
  // The banner's Try again answers the question. It does not paint the question's words.
  expect(askAgainRequest(session(), true)?.options.mode).toBeUndefined();
});

it("still paints again when a picture turn's stream closes after the picture and before its final message", async () => {
  // Asked for with the Image toggle.
  await cutOff("a red fox in snow", { mode: "image" }, [painting, { type: "image_generated", image: fox }]);
  expect(session().messages.at(-1)).toMatchObject({ role: "assistant", images: [fox], aborted: false });
  expect(askAgainRequest(session(), true)?.options.mode).toBe("image");

  // Sent to the picture engine by Auto, with no toggle: no step is reported, so it is still a whole reply.
  forgetConversation(id);
  await cutOff("Paint a red fox in snow", {}, [
    { type: "run_started", runId: "r1", surface: "chat" },
    painting,
    { type: "image_generated", image: fox },
  ]);
  expect(session().messages.at(-1)).toMatchObject({ role: "assistant", images: [fox], aborted: false });
  expect(askAgainRequest(session(), true)?.options.mode).toBe("image");
});

it("R4-S22: Regenerate names the question it replaces, and only a regenerate sends expected ids", async () => {
  serveHistory([msg("u1", "user", "What is two plus two?"), msg("a1", "assistant", "Four.")], { runs: [worked] });
  await loadConversation(id);
  await settle();
  expect(askAgainRequest(session(), true)).toEqual({
    content: "What is two plus two?",
    options: { regenerate: true, attachments: undefined, mode: undefined, expectedUserMessageId: "u1" },
  });
  const reply = openReply();
  const fetch = vi.fn().mockResolvedValue(reply.response);
  vi.stubGlobal("fetch", fetch);
  const sent = askAgain();
  await settle();
  expect(sentBody(fetch)).toMatchObject({ regenerate: true, expectedUserMessageId: "u1" });
  expect(sentBody(fetch).expectedRunId).toBeUndefined();
  reply.close();
  await sent.catch(() => undefined);
  await settle();

  // A plain send never carries them, even if asked to.
  const second = openReply();
  const plain = vi.fn().mockResolvedValue(second.response);
  vi.stubGlobal("fetch", plain);
  const next = sendMessage(id, "Thanks", { modelId: "fast", expectedUserMessageId: "u1", expectedRunId: "r1" });
  await settle();
  expect(sentBody(plain).expectedUserMessageId).toBeUndefined();
  expect(sentBody(plain).expectedRunId).toBeUndefined();
  second.close();
  await next.catch(() => undefined);
});

it("R4-S22: a chat changed in another window shows the server's plain message, not a crash", async () => {
  serveHistory([msg("u1", "user", "What is two plus two?"), msg("a1", "assistant", "Four.")], { runs: [worked] });
  await loadConversation(id);
  await settle();
  const before = session().messages;
  const changed = "This chat changed in another window. Reload it to see the latest.";
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ error: changed }, { status: 409 })));
  await askAgain();
  await settle();
  expect(session()).toMatchObject({ error: changed, stream: null });
  expect(session().messages).toEqual(before);
});

describe("R5-S1 a picture retry keeps the run guard it failed with", () => {
  const changed = "This chat changed in another window. Reload it to see the latest.";
  const question = msg("u1", "user", "a red fox in snow");
  const cutOff = run({ id: "r1", messageId: null, status: "interrupted", surface: "chat", rounds: 0, kind: "image" });
  const refuse = () => Promise.resolve(Response.json({ error: changed }, { status: 409 }));

  /** Opens the chat with a cut-off picture, then holds the next history reads until `release`. */
  async function openCutOffPicture() {
    serveHistory([question], { runs: [cutOff] });
    await loadConversation(id);
    await settle();
    expect(canRetryImageRun(session())).toBe(true);
    let release!: (messages: ChatMessage[]) => void;
    const held = new Promise<ChatMessage[]>((resolve) => { release = resolve; });
    const history = vi.spyOn(api, "getConversation").mockImplementation(
      () => held.then((messages) => ({ id, messages })) as never,
    );
    history.mockClear();
    return { release, history };
  }

  it("names the same run on the banner's Try again after a 409, before the history comes back", async () => {
    const { release, history } = await openCutOffPicture();
    const fetch = vi.fn().mockImplementation(refuse);
    vi.stubGlobal("fetch", fetch);
    await askAgain();
    await settle();
    expect(sentBody(fetch)).toMatchObject({ regenerate: true, mode: "image", expectedUserMessageId: "u1", expectedRunId: "r1" });
    expect(session()).toMatchObject({ error: changed, failedImage: "u1", failedRunGuard: "r1", orphanRun: null, stream: null });
    // The conflict starts a history reload at once.
    expect(history).toHaveBeenCalledTimes(1);
    expect(askAgainRequest(session(), true)?.options).toEqual({
      regenerate: true, attachments: undefined, mode: "image", expectedUserMessageId: "u1", expectedRunId: "r1",
    });

    // The banner's Try again goes out with the same guard, so the server refuses it again.
    await askAgain();
    await settle();
    expect(sentBody(fetch, 1)).toMatchObject({ regenerate: true, mode: "image", expectedUserMessageId: "u1", expectedRunId: "r1" });
    expect(session()).toMatchObject({ error: changed, failedImage: "u1", failedRunGuard: "r1" });

    // The history comes back with the other window's reply: it is shown, and no guard is left over.
    release([question, msg("a2", "assistant", "A fox.")]);
    await settle();
    expect(session().messages.map((message) => message.id)).toEqual(["u1", "a2"]);
    expect(session().failedRunGuard).toBeNull();
  });

  it("keeps the guard while a reload still ends in the same question, and drops it once it does not", async () => {
    const { release } = await openCutOffPicture();
    vi.stubGlobal("fetch", vi.fn().mockImplementation(refuse));
    await askAgain();
    await settle();
    // The other window's reply is not saved yet, so the reload still ends in the question.
    release([question]);
    await settle();
    expect(session()).toMatchObject({ failedImage: "u1", failedRunGuard: "r1" });
    expect(askAgainRequest(session(), true)?.options.expectedRunId).toBe("r1");

    // Opening the chat again works the same way.
    vi.spyOn(api, "getConversation").mockResolvedValue({ id, messages: [question] } as never);
    await loadConversation(id, true);
    await settle();
    expect(session().failedRunGuard).toBe("r1");
    vi.spyOn(api, "getConversation").mockResolvedValue({ id, messages: [question, msg("a2", "assistant")] } as never);
    await loadConversation(id, true);
    await settle();
    expect(session().failedRunGuard).toBeNull();
    expect(askAgainRequest(session(), true)?.options.expectedRunId).toBeUndefined();
  });

  it("puts the guard away with the error", async () => {
    await openCutOffPicture();
    vi.stubGlobal("fetch", vi.fn().mockImplementation(refuse));
    await askAgain();
    await settle();
    expect(session().failedRunGuard).toBe("r1");
    dismissError(id);
    expect(session()).toMatchObject({ error: null, failedImage: null, failedRunGuard: null });
    expect(askAgainRequest(session(), true)?.options.expectedRunId).toBeUndefined();
  });

  it("keeps no guard after a send that succeeds", async () => {
    await openCutOffPicture();
    vi.stubGlobal("fetch", vi.fn().mockImplementation(refuse));
    await askAgain();
    await settle();
    expect(session().failedRunGuard).toBe("r1");

    // The banner's Try again is taken and finishes.
    const reply = openReply();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(reply.response));
    const sent = askAgain();
    await settle();
    // The new turn puts the old guard away at once.
    expect(session().failedRunGuard).toBeNull();
    reply.emit({ type: "user_message", message: question });
    reply.emit({ type: "done", message: { ...msg("a2", "assistant", ""), images: [{ id: "i1", url: "/i1.png" }] as never } });
    reply.close();
    await sent;
    await settle();
    expect(session()).toMatchObject({ error: null, failedImage: null, failedRunGuard: null });
    expect(askAgainRequest(session(), true)?.options.expectedRunId).toBeUndefined();
  });

  it("keeps no guard for a failed picture send that carried none", async () => {
    serveHistory([question], { runs: [] });
    await loadConversation(id);
    await settle();
    const fetch = vi.fn().mockImplementation(refuse);
    vi.stubGlobal("fetch", fetch);
    await sendMessage(id, question.content, { modelId: "fast", regenerate: true, mode: "image", expectedUserMessageId: "u1" });
    await settle();
    expect(sentBody(fetch).expectedRunId).toBeUndefined();
    expect(session()).toMatchObject({ error: changed, failedImage: "u1", failedRunGuard: null });
    expect(askAgainRequest(session(), true)?.options).toEqual({
      regenerate: true, attachments: undefined, mode: "image", expectedUserMessageId: "u1",
    });
  });

  it("keeps no guard when the guarded retry is stopped", async () => {
    await openCutOffPicture();
    let fail!: (error: unknown) => void;
    vi.stubGlobal("fetch", vi.fn().mockReturnValue(new Promise((_resolve, reject) => { fail = reject; })));
    vi.spyOn(api, "stopConversation").mockRejectedValue(new Error("offline"));
    const sent = askAgain();
    await settle();
    stopGeneration(id);
    await settle();
    fail(new DOMException("The operation was aborted.", "AbortError"));
    await sent;
    await settle();
    expect(session()).toMatchObject({ error: null, failedImage: null, failedRunGuard: null });
  });
});

it("never lets a late activity read replace notes from a reply that just finished", async () => {
  let finish!: (value: ConversationActivity) => void;
  serveHistory([msg("u1", "user"), msg("a1", "assistant")], new Promise((resolve) => { finish = resolve; }));
  await loadConversation(id);

  const stream = openReply();
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(stream.response));
  const turn = sendMessage(id, "again");
  await settle();
  stream.emit({ type: "user_message", message: msg("u2", "user") });
  stream.emit({ type: "tool_call", id: "t9", name: "workspace_run_command", label: "Running command", detail: "ls" });
  stream.emit({ type: "tool_result", id: "t9", name: "workspace_run_command", label: "Running command", ok: true });
  stream.emit({ type: "done", message: msg("a2", "assistant") });
  stream.close();
  await turn;
  const live = session().turnNotes.a2;
  expect(live?.tools?.map((entry) => entry.id)).toEqual(["t9"]);

  // The old read lands now. It still fills in the older reply, and leaves the new one alone.
  finish({ runs: [worked, run({ id: "r2", userMessageId: "u2", messageId: "a2", status: "done", tools: [], toolCount: 0 })] });
  await settle();
  expect(session().turnNotes.a2).toBe(live);
  expect(session().turnNotes.a1?.runId).toBe("r1");
  expect(session().orphanRun).toBeNull();
});

it("drops an activity read for a conversation that was forgotten", async () => {
  let finish!: (value: ConversationActivity) => void;
  serveHistory([msg("u1", "user"), msg("a1", "assistant")], new Promise((resolve) => { finish = resolve; }));
  await loadConversation(id);
  forgetConversation(id);
  finish({ runs: [worked] });
  await settle();
  expect(session()).toMatchObject({ loaded: false, turnNotes: {} });
});

// ─────────────────────────────── Live run events ───────────────────────────────

it("follows a run as it streams and keeps its record on the finished reply", async () => {
  primeConversation(id);
  const stream = openReply();
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(stream.response));
  const turn = sendMessage(id, "fix it");
  await settle();
  stream.emit({ type: "run_started", runId: "r7", surface: "project" });
  stream.emit({ type: "user_message", message: msg("u7", "user") });
  stream.emit({ type: "tool_call", id: "t1", name: "workspace_run_command", label: "Running command", detail: "pnpm test" });
  stream.emitNamed("tool_progress", { id: "t1", elapsedMs: 12_000, tail: "PASS app.test.ts" });
  await settle();
  expect(session().stream?.runId).toBe("r7");
  expect(session().stream?.toolEvents[0]).toMatchObject({ id: "t1", status: "running", elapsedMs: 12_000 });
  // Progress for a step that is not known is ignored.
  stream.emit({ type: "tool_progress", id: "nope", elapsedMs: 5 });
  stream.emit({ type: "tool_result", id: "t1", name: "workspace_run_command", label: "Running command", ok: true });

  const record = run({
    id: "r7", userMessageId: "u7", messageId: "a7", status: "paused", budgetReached: true, toolCount: 9,
    tools: [{ id: "t1", name: "workspace_run_command", label: "Running command", detail: "pnpm test", ok: true, startedAt: 1 }],
    lastCheck: worked.lastCheck, files: worked.files,
  });
  // The bare record under a named event, the other shape the server may use.
  stream.emitNamed("run_finished", record);
  stream.emit({ type: "done", message: msg("a7", "assistant") });
  stream.close();
  await turn;
  expect(session().turnNotes.a7).toMatchObject({
    runId: "r7", status: "paused", budgetReached: true, toolCount: 9, files: worked.files, lastCheck: worked.lastCheck,
  });
});

it("attaches a run that is reported after the reply was saved", async () => {
  primeConversation(id);
  const stream = openReply();
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(stream.response));
  const turn = sendMessage(id, "fix it");
  await settle();
  stream.emit({ type: "user_message", message: msg("u8", "user") });
  stream.emit({ type: "done", message: msg("a8", "assistant") });
  stream.emit({ type: "run_finished", run: run({ id: "r8", userMessageId: "u8", messageId: null, files: worked.files }) });
  stream.close();
  await turn;
  expect(session().turnNotes.a8).toMatchObject({ runId: "r8", files: worked.files });
});

it("keeps a summary of the steps even when the server sends no run record", async () => {
  primeConversation(id);
  const stream = openReply();
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(stream.response));
  const turn = sendMessage(id, "look");
  await settle();
  stream.emit({ type: "tool_call", id: "t1", name: "workspace_read_file", label: "Reading file", detail: "a.ts" });
  stream.emit({ type: "tool_result", id: "t1", name: "workspace_read_file", label: "Reading file", ok: false, summary: "Not found" });
  stream.emit({ type: "done", message: msg("a1", "assistant") });
  stream.close();
  await turn;
  expect(session().turnNotes.a1?.tools).toMatchObject([{ id: "t1", name: "workspace_read_file", ok: false, summary: "Not found" }]);
  expect(session().turnNotes.a1?.toolCount).toBe(1);
});

// ─────────────────────────────────── A failed turn ───────────────────────────────────

const STALLED = "The local model stopped responding. Try sending your message again.";
const half = (messageId: string): ChatMessage => ({ ...msg(messageId, "assistant", "Half an"), aborted: true });

it("keeps why a turn failed on its saved reply after a reload", async () => {
  serveHistory([msg("u1", "user"), half("a1")], { runs: [run({ status: "failed", error: STALLED })] });
  await loadConversation(id);
  await settle();
  // A failed run with no steps is still worth showing: without it the reply would read "Stopped".
  expect(session().turnNotes.a1).toMatchObject({ runId: "r1", status: "failed", error: STALLED });
  expect(session().orphanRun).toBeNull();
});

it("says a turn failed right after it fails, on the saved copy of its partial reply", async () => {
  primeConversation(id);
  const stream = openReply();
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(stream.response));
  const failed = run({ id: "r9", userMessageId: "u9", messageId: "a9", status: "failed", error: STALLED });
  serveHistory([msg("u9", "user"), half("a9")], { runs: [failed] });
  const turn = sendMessage(id, "write a lot");
  await settle();
  stream.emit({ type: "run_started", runId: "r9", surface: "chat" });
  stream.emit({ type: "user_message", message: msg("u9", "user") });
  stream.emit({ type: "content_delta", delta: "Half an" });
  // The order the server uses: the failed run, then the error, and no final message.
  stream.emit({ type: "run_finished", run: failed });
  stream.emit({ type: "error", error: STALLED });
  stream.close();
  await turn;
  await settle();
  expect(session()).toMatchObject({ stream: null, error: STALLED });
  expect(session().messages.map((message) => message.id)).toEqual(["u9", "a9"]);
  expect(session().turnNotes.a9).toMatchObject({ runId: "r9", status: "failed", error: STALLED });
});

it("says a turn failed on the part still on screen when the saved copy cannot be read back", async () => {
  primeConversation(id);
  const stream = openReply();
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(stream.response));
  vi.spyOn(api, "getConversation").mockRejectedValue(new ApiError("Cloudless isn't responding right now.", 0));
  const entry = { id: "m1", category: "notes" as const, content: "Uses pnpm", createdAt: 1, updatedAt: 1 };
  const turn = sendMessage(id, "write a lot");
  await settle();
  stream.emit({ type: "user_message", message: msg("u9", "user") });
  stream.emit({ type: "memory_updated", action: "add", entry });
  stream.emit({ type: "content_delta", delta: "Half an" });
  stream.emit({
    type: "run_finished",
    run: run({ id: "r9", userMessageId: "u9", messageId: "a9", status: "failed", error: STALLED, files: worked.files }),
  });
  stream.emit({ type: "error", error: STALLED });
  stream.close();
  await turn;
  await settle();
  const part = session().messages.at(-1);
  expect(part).toMatchObject({ role: "assistant", content: "Half an", aborted: true });
  expect(session().turnNotes[part!.id]).toMatchObject({ runId: "r9", status: "failed", error: STALLED });
  // What it remembered is kept once, under the conversation, as for any reply that did not finish.
  expect(session().turnNotes[part!.id]?.memoryEvents).toEqual([]);
  expect(session().strandedMemory).toHaveLength(1);
});

it("does not call a stopped turn failed when its stream closes without a final message", async () => {
  primeConversation(id);
  const stream = openReply();
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(stream.response));
  vi.spyOn(api, "getConversation").mockRejectedValue(new ApiError("Cloudless isn't responding right now.", 0));
  vi.spyOn(api, "stopConversation").mockResolvedValue(undefined as never);
  const turn = sendMessage(id, "write a lot");
  await settle();
  stream.emit({ type: "user_message", message: msg("u9", "user") });
  stream.emit({ type: "content_delta", delta: "Half an" });
  await settle();
  stopGeneration(id);
  stream.emit({ type: "run_finished", run: run({ id: "r9", userMessageId: "u9", messageId: null, status: "stopped" }) });
  stream.close();
  await turn;
  await settle();
  expect(session()).toMatchObject({ stream: null, error: null, turnNotes: {} });
  expect(session().messages.at(-1)).toMatchObject({ content: "Half an", aborted: true });
});

it("keeps a reason only for a failed run, and only one it can show", async () => {
  serveHistory([msg("u1", "user"), half("a1"), msg("u2", "user"), msg("a2", "assistant")], {
    runs: [
      // Nothing readable was saved as the reason. The reply still says it failed.
      run({ status: "failed", error: 42 as never }),
      run({ id: "r2", userMessageId: "u2", messageId: "a2", status: "done", toolCount: 1, error: "left over" }),
    ],
  });
  await loadConversation(id);
  await settle();
  expect(session().turnNotes.a1).toMatchObject({ status: "failed", error: null });
  expect(session().turnNotes.a2).toMatchObject({ status: "done", error: null });
});

it("leaves a stopped turn without a note, so it reads as it always has", async () => {
  serveHistory([msg("u1", "user"), half("a1")], { runs: [run({ status: "stopped" })] });
  await loadConversation(id);
  await settle();
  expect(session().turnNotes).toEqual({});
});

// ───────────────────── A turn that failed before anything was saved ─────────────────────

const failedEarly = (patch: Partial<RunRecord> = {}) =>
  run({ id: "r1", messageId: null, status: "failed", error: STALLED, surface: "chat", rounds: 0, ...patch });

it("shows a reply that failed before any text under its question after a reload, with the saved reason", async () => {
  serveHistory([msg("u1", "user", "What is two plus two?")], { runs: [failedEarly()] });
  await loadConversation(id);
  await settle();
  expect(session().orphanRun).toMatchObject({ id: "r1", status: "failed" });
  expect(failureReason(session().orphanRun!)).toBe(STALLED);
  // Try again asks the same way the banner's Try again did before the reload.
  expect(askAgainRequest(session(), true)).toEqual({
    content: "What is two plus two?",
    options: { regenerate: true, attachments: undefined, mode: undefined, expectedUserMessageId: "u1" },
  });

  // With no reason saved the turn is still told as failed.
  forgetConversation(id);
  serveHistory([msg("u1", "user")], { runs: [failedEarly({ error: null })] });
  await loadConversation(id);
  await settle();
  expect(session().orphanRun).toMatchObject({ id: "r1", status: "failed" });
  expect(failureReason(session().orphanRun!)).toBeNull();
});

it("shows nothing for a failed turn once its question is no longer the last thing in the chat", async () => {
  // A newer question was sent after the one that failed.
  serveHistory([msg("u1", "user"), msg("u2", "user")], { runs: [failedEarly()] });
  await loadConversation(id);
  await settle();
  expect(session().orphanRun).toBeNull();

  // The question has a reply under it after all.
  forgetConversation(id);
  serveHistory([msg("u1", "user"), msg("a1", "assistant")], { runs: [failedEarly()] });
  await loadConversation(id);
  await settle();
  expect(session().orphanRun).toBeNull();

  // The failed turn was not the latest one for this chat.
  forgetConversation(id);
  serveHistory([msg("u1", "user"), msg("a1", "assistant"), msg("u2", "user")], {
    runs: [failedEarly({ startedAt: 0 }), worked],
  });
  await loadConversation(id);
  await settle();
  expect(session().orphanRun).toBeNull();
});

it("shows nothing for a failed turn while another window is answering the same question", async () => {
  serveHistory([msg("u1", "user")], {
    runs: [failedEarly(), run({ id: "r2", messageId: null, status: "running", surface: "chat", startedAt: 5 })],
  });
  await loadConversation(id);
  await settle();
  expect(session().orphanRun).toBeNull();
});

it("paints again after a reload when the turn that failed was a picture request", async () => {
  serveHistory([msg("u1", "user", "a red fox in snow")], { runs: [failedEarly({ kind: "image" })] });
  await loadConversation(id);
  await settle();
  expect(session().orphanRun).toMatchObject({ id: "r1", status: "failed", kind: "image" });
  expect(canRetryImageRun(session())).toBe(true);
  // It names the failed run, as a cut-off picture does, so a window that fell behind cannot replace a newer turn.
  expect(askAgainRequest(session(), true)?.options).toEqual({
    regenerate: true, attachments: undefined, mode: "image", expectedUserMessageId: "u1", expectedRunId: "r1",
  });
  // Without a picture engine it cannot paint, so it asks in words.
  expect(askAgainRequest(session(), false)?.options.mode).toBeUndefined();
});

it("paints an edited question again when its picture failed or was cut off before it was saved", async () => {
  // Failed before the chat was opened: no reply sits under the question, so the run says what it was.
  serveHistory([msg("u1", "user", "a red fox in snow")], { runs: [failedEarly({ kind: "image" })] });
  await loadConversation(id);
  await settle();
  const question = session().messages.at(-1)!;
  expect(editedQuestionWasImage(session(), question)).toBe(true);

  // Cut off when the window closed.
  const cutOffPicture = run({ id: "r1", messageId: null, status: "interrupted", surface: "chat", rounds: 0, kind: "image" });
  expect(editedQuestionWasImage({ ...session(), orphanRun: cutOffPicture }, question)).toBe(true);
  // Failed in this window, where the banner holds the failure and no run is kept.
  expect(editedQuestionWasImage({ ...session(), orphanRun: null, failedImage: "u1" }, question)).toBe(true);

  // A text turn that failed or was cut off is still asked in words.
  expect(editedQuestionWasImage({ ...session(), orphanRun: { ...cutOffPicture, kind: undefined } }, question)).toBe(false);
  expect(editedQuestionWasImage({ ...session(), orphanRun: null }, question)).toBe(false);
  // An earlier question is told by the reply under it, not by the latest run.
  const earlier = msg("u0", "user", "What is a fox?");
  const withEarlier = { ...session(), messages: [earlier, msg("a0", "assistant", "A small wild dog."), question] };
  expect(editedQuestionWasImage(withEarlier, earlier)).toBe(false);
  expect(editedQuestionWasImage({ ...withEarlier, orphanRun: null, failedImage: "u1" }, earlier)).toBe(false);
  // A picture reply under the question still means paint again, and a cut-off one still means words.
  const painted = { ...session(), orphanRun: null, messages: [question, pictureOnly("a1", false)] };
  expect(editedQuestionWasImage(painted, question)).toBe(true);
  expect(editedQuestionWasImage({ ...painted, messages: [question, pictureOnly("a1", true)] }, question)).toBe(false);
  // A question that is not in the chat is never a picture.
  expect(editedQuestionWasImage(session(), msg("gone", "user"))).toBe(false);
});

it("takes the failed note away once Try again starts a new turn", async () => {
  serveHistory([msg("u1", "user", "What is two plus two?")], { runs: [failedEarly()] });
  await loadConversation(id);
  await settle();
  expect(session().orphanRun?.id).toBe("r1");
  const reply = openReply();
  const fetch = vi.fn().mockResolvedValue(reply.response);
  vi.stubGlobal("fetch", fetch);
  const sent = askAgain();
  await settle();
  expect(sentBody(fetch)).toMatchObject({ content: "What is two plus two?", regenerate: true, expectedUserMessageId: "u1" });
  expect(sentBody(fetch).mode).toBeUndefined();
  expect(sentBody(fetch).expectedRunId).toBeUndefined();
  expect(session().orphanRun).toBeNull();
  // The question is asked again, not added a second time.
  expect(session().messages.map((message) => message.id)).toEqual(["u1"]);
  reply.emit({ type: "user_message", message: msg("u1", "user", "What is two plus two?") });
  reply.emit({ type: "done", message: msg("a1", "assistant", "Four.") });
  reply.close();
  await sent;
  expect(session()).toMatchObject({ orphanRun: null, error: null });
});

it("leaves a failure seen in this window to its banner, without a second note under the question", async () => {
  primeConversation(id);
  const failed = failedEarly({ id: "r9", userMessageId: "u9" });
  serveHistory([msg("u9", "user", "What is two plus two?")], { runs: [failed] });
  const stream = openReply();
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(stream.response));
  const turn = sendMessage(id, "What is two plus two?");
  await settle();
  stream.emit({ type: "run_started", runId: "r9", surface: "chat" });
  stream.emit({ type: "user_message", message: msg("u9", "user", "What is two plus two?") });
  stream.emit({ type: "run_finished", run: failed });
  stream.emit({ type: "error", error: STALLED });
  stream.close();
  await turn;
  await settle();
  expect(session()).toMatchObject({ stream: null, error: STALLED, orphanRun: null });
  expect(session().messages.map((message) => message.id)).toEqual(["u9"]);
});

it("sends which Workbench tabs were used, and nothing when there are none", async () => {
  primeConversation(id);
  const first = openReply();
  const second = openReply();
  const fetch = vi.fn().mockResolvedValueOnce(first.response).mockResolvedValueOnce(second.response);
  vi.stubGlobal("fetch", fetch);
  let turn = sendMessage(id, "click the button", { surfaceHints: ["browser"] });
  await settle();
  first.emit({ type: "done", message: msg("a1", "assistant") });
  first.close();
  await turn;
  turn = sendMessage(id, "hi", { surfaceHints: [] });
  await settle();
  second.emit({ type: "done", message: msg("a2", "assistant") });
  second.close();
  await turn;
  const bodies = fetch.mock.calls.map((call) => JSON.parse((call[1] as { body: string }).body) as Record<string, unknown>);
  expect(bodies[0]?.surfaceHints).toEqual(["browser"]);
  expect("surfaceHints" in (bodies[1] ?? {})).toBe(false);
});

it("clears an interrupted run once a new turn starts", async () => {
  serveHistory([msg("u1", "user")], { runs: [run({ id: "r1", messageId: null, status: "interrupted" })] });
  await loadConversation(id);
  await settle();
  expect(session().orphanRun?.id).toBe("r1");
  const stream = openReply();
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(stream.response));
  const turn = sendMessage(id, "Continue where you left off.");
  await settle();
  expect(session().orphanRun).toBeNull();
  stream.emit({ type: "done", message: msg("a1", "assistant") });
  stream.close();
  await turn;
});

// ─────────────────────────────────── Undo ───────────────────────────────────

it("undoes a reply's file changes newest first and says what could not be put back", async () => {
  serveHistory([msg("u1", "user"), msg("a1", "assistant")], {
    runs: [run({
      files: [
        { path: "a.ts", action: "edited", undoToken: "t1" },
        { path: "b.ts", action: "created", undoToken: "t2" },
        { path: "c.ts", action: "created", undoToken: "t3" },
        { path: "d.ts", action: "created" },
      ],
    })],
  });
  await loadConversation(id);
  await settle();
  const undo = vi.spyOn(api, "undoWorkspaceApply").mockImplementation((_conversation, token) => {
    if (token === "t3") return Promise.reject(new ApiError("Undo is no longer available for this workspace.", 404));
    if (token === "t2") return Promise.resolve({ path: "b.ts", restored: false });
    return Promise.resolve({ path: "a.ts", restored: true });
  });
  const result = await undoRunChanges(id, "a1");
  expect(undo.mock.calls.map((call) => call[1])).toEqual(["t3", "t2", "t1"]);
  expect(result).toEqual({ restored: 1, unavailable: 2, failed: 0 });
  expect(session().turnNotes.a1?.filesUndone).toBe(true);
});

it("reports a failed undo without marking the changes as undone", async () => {
  serveHistory([msg("u1", "user"), msg("a1", "assistant")], {
    runs: [run({ files: [{ path: "a.ts", action: "edited", undoToken: "t1" }] })],
  });
  await loadConversation(id);
  await settle();
  vi.spyOn(api, "undoWorkspaceApply").mockRejectedValue(new ApiError("The folder is not linked.", 400));
  expect(await undoRunChanges(id, "a1")).toEqual({ restored: 0, unavailable: 0, failed: 1 });
  expect(session().turnNotes.a1?.filesUndone).toBeFalsy();
});

// ────────────────────────────────── Approvals ──────────────────────────────────

it("offers 'always allow' only on an ordinary command the server says may be kept", async () => {
  const command = { toolName: "workspace_run_command", highRisk: false, canAlwaysAllow: true };
  expect(approvalDecisions(command)).toEqual(["allow", "allow_always", "deny"]);
  expect(approvalDecisions({ ...command, highRisk: true })).toEqual(["allow", "deny"]);
  expect(approvalDecisions({ ...command, canAlwaysAllow: undefined })).toEqual(["allow", "deny"]);
  // One "allow for this chat" covers both ways of changing a file.
  expect(approvalDecisions({ toolName: "workspace_edit_file" })).toEqual(["allow", "allow_session", "deny"]);
  expect(approvalDecisions({ toolName: "workspace_write_file" })).toEqual(["allow", "allow_session", "deny"]);

  primeConversation(id);
  const stream = openReply();
  const calls: unknown[] = [];
  vi.stubGlobal("fetch", vi.fn((path: string, init?: RequestInit) => {
    if (path.endsWith("/messages")) return Promise.resolve(stream.response);
    calls.push(JSON.parse(String(init?.body)));
    return Promise.resolve(Response.json({ ok: true }));
  }));
  const turn = sendMessage(id, "run it");
  await settle();
  stream.emit({
    type: "approval_required",
    approval: { id: "ap1", conversationId: id, toolName: "workspace_run_command", label: "Run", detail: "ls", risk: "command", canAlwaysAllow: true },
  });
  stream.emit({
    type: "approval_required",
    approval: { id: "ap2", conversationId: id, toolName: "workspace_run_command", label: "Run", detail: "rm -rf x", risk: "command", highRisk: true, canAlwaysAllow: true },
  });
  await settle();
  await resolveApproval(id, "ap1", "allow_always");
  // A high-risk command is never kept, whatever was clicked.
  await resolveApproval(id, "ap2", "allow_always");
  expect(calls).toEqual([{ decision: "allow_always" }, { decision: "allow" }]);
  stream.emit({ type: "done", message: msg("a1", "assistant") });
  stream.close();
  await turn;
});

// ─────────────────────────────── Web sources & model errors ───────────────────────────────

it("carries web sources and pagesRead through live SSE, saved runs, and activity summaries", async () => {
  primeConversation(id);
  const stream = openReply();
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(stream.response));
  const turn = sendMessage(id, "best local coding models");
  await settle();
  const sources = [
    { title: "Local Coding 2026", url: "https://benchlm.ai/local-coding", domain: "benchlm.ai", publishedAt: "2026-12-01", read: true },
    { title: "Docs", url: "https://ollama.com/library", domain: "ollama.com" },
  ];
  stream.emit({ type: "tool_call", id: "ws1", name: "web_search", label: "Searching the web", detail: "best local coding models 2026" });
  stream.emit({
    type: "tool_result",
    id: "ws1",
    name: "web_search",
    label: "Searching the web",
    ok: true,
    summary: "2 results, read 1 page",
    sources,
    pagesRead: 1,
  });
  stream.emit({ type: "done", message: msg("a1", "assistant", "Here are the latest models.") });
  stream.close();
  await turn;

  const tools = session().turnNotes.a1?.tools ?? [];
  expect(tools[0]?.sources).toEqual(sources);
  expect(tools[0]?.pagesRead).toBe(1);
  expect(toolSummary(tools)).toBe("Searched the web, read 1 webpage");
  expect(liveToolText({ name: "web_fetch", detail: "https://www.benchlm.ai/local-coding" })).toBe("Reading benchlm.ai");
  expect(
    collectSources([
      {
        name: "web_search",
        sources: [
          { title: "Bad", url: "javascript:alert(1)", domain: "evil" },
          { title: "Unread", url: "https://a.example/1", domain: "a.example" },
          { title: "Read", url: "https://b.example/2", domain: "b.example", read: true },
        ],
      },
    ]).map((s) => s.url),
  ).toEqual(["https://b.example/2", "https://a.example/1"]);

  // readActivity preserves valid https sources and strips unsafe URLs.
  const loaded = readActivity({
    runs: [
      run({
        tools: [
          {
            id: "ws1",
            name: "web_search",
            label: "Searching the web",
            ok: true,
            startedAt: 1,
            pagesRead: 2,
            sources: [
              ...sources,
              { title: "Unsafe", url: "javascript:void(0)", domain: "bad" },
            ],
          },
        ],
      }),
    ],
  });
  expect(loaded.runs[0]?.tools[0]?.pagesRead).toBe(2);
  expect(loaded.runs[0]?.tools[0]?.sources).toEqual(sources);

  expect(modelErrorLabel("Not enough space within your 80 GB storage limit.")).toContain("Storage");
  expect(modelErrorLabel("Model file is no longer available (HTTP 404).")).toContain("try again");
  expect(modelErrorLabel(null)).toBe("The download didn't finish");
});
