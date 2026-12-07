// @vitest-environment jsdom
import type { ChatMessage, ChatStreamEvent, PendingSteer, QueuedFollowUp } from "@cloudless/shared";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { Composer, type ComposerProps } from "../../components/chat/Composer";
import { TooltipProvider } from "../../components/ui/tooltip";
import {
  cancelPendingSteer,
  enqueueServerFollowUp,
  forgetConversation,
  loadConversation,
  primeConversation,
  promoteServerFollowUp,
  reconcileActiveServerRuns,
  sendMessage,
  setConversationRunActive,
  steerMessage,
  useChatSession,
  useStreamingConversationIds,
} from "../chatStore";
import * as toast from "../toast";
import { buildFrameDocument, FALLBACK_THEMES } from "../visualFrame";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function openSse() {
  const encoder = new TextEncoder();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start: (c) => void (controller = c) });
  return {
    response: new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } }),
    emit: (event: ChatStreamEvent) => controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`)),
    close: () => controller.close(),
  };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 25));

describe("Composer steer-by-default and queue UI", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  function renderComposer(overrides: Partial<ComposerProps> = {}) {
    const onSend = vi.fn().mockResolvedValue(true);
    const props: ComposerProps = {
      conversationKey: "steer-ui-chat",
      onSend,
      onStop: vi.fn(),
      streaming: true,
      canSend: true,
      modelSelector: null,
      ...overrides,
    };
    act(() => {
      root.render(createElement(TooltipProvider, null, createElement(Composer, props)));
    });
    return { onSend };
  }

  function typeIntoComposer(text: string) {
    const textarea = container.querySelector("textarea")!;
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
      setter.call(textarea, text);
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    return textarea;
  }

  it("steers by default on Enter while streaming, and queues on Alt+Enter or the secondary queue button", async () => {
    const { onSend } = renderComposer({ streaming: true });
    const textarea = typeIntoComposer("Use dark theme instead");

    // Primary button while streaming is "Guide this reply", secondary button is "Send when this reply finishes".
    const steerBtn = container.querySelector('button[aria-label="Guide this reply"]');
    const queueBtn = container.querySelector('button[aria-label="Send when this reply finishes"]');
    expect(steerBtn).not.toBeNull();
    expect(queueBtn).not.toBeNull();

    // Plain Enter steers!
    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend).toHaveBeenLastCalledWith("Use dark theme instead", [], { delivery: "steer" });

    // Alt+Enter queues!
    typeIntoComposer("Then write tests");
    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", altKey: true, bubbles: true, cancelable: true }));
    });
    expect(onSend).toHaveBeenCalledTimes(2);
    expect(onSend).toHaveBeenLastCalledWith("Then write tests", [], { delivery: "queue" });

    // Clicking the secondary queue button queues too!
    typeIntoComposer("And check mobile layout");
    await act(async () => {
      (container.querySelector('button[aria-label="Send when this reply finishes"]') as HTMLButtonElement).click();
    });
    expect(onSend).toHaveBeenCalledTimes(3);
    expect(onSend).toHaveBeenLastCalledWith("And check mobile layout", [], { delivery: "queue" });
  });

  it("renders pending steer pills and server queue rows with Cancel and Guide now actions", async () => {
    const onCancelSteer = vi.fn();
    const onPromoteServerQueued = vi.fn();
    const onRemoveServerQueued = vi.fn();
    const pendingSteers: PendingSteer[] = [
      { id: "steer_1", content: "Focus on the login flow", createdAt: 1, status: "pending" },
    ];
    const serverQueue: QueuedFollowUp[] = [
      {
        id: "q_1",
        conversationId: "steer-ui-chat",
        content: "Summarize the diff afterwards",
        attachments: null,
        modelId: null,
        mode: null,
        clientMessageId: "cm_1",
        position: 0,
        status: "queued",
        createdAt: 2,
        updatedAt: 2,
      },
    ];

    renderComposer({
      streaming: true,
      pendingSteers,
      onCancelSteer,
      serverQueue,
      onPromoteServerQueued,
      onRemoveServerQueued,
    });

    expect(container.textContent).toContain("Guiding next step:");
    expect(container.textContent).toContain("Focus on the login flow");
    expect(container.textContent).toContain("Up next:");
    expect(container.textContent).toContain("Summarize the diff afterwards");

    const guideNowBtn = Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.trim() === "Guide now");
    expect(guideNowBtn).toBeDefined();
    await act(async () => {
      guideNowBtn!.click();
    });
    expect(onPromoteServerQueued).toHaveBeenCalledWith("q_1");

    const steerGroup = container.querySelector('[aria-label="Guiding next step"]')!;
    const cancelSteerBtn = Array.from(steerGroup.querySelectorAll("button")).find((b) => b.textContent?.trim() === "Cancel");
    await act(async () => {
      cancelSteerBtn!.click();
    });
    expect(onCancelSteer).toHaveBeenCalledWith("steer_1");
  });
});

describe("chatStore detached reattach, steer fallback, and visualFrame storage shim", () => {
  const chatId = "reattach-chat";
  let container: HTMLDivElement;
  let root: Root;

  function readSession(id: string) {
    let latest!: ReturnType<typeof useChatSession>;
    function Probe() {
      latest = useChatSession(id);
      return null;
    }
    act(() => {
      root.render(createElement(Probe));
    });
    return latest;
  }

  function readStreamingIds() {
    let latest!: ReadonlySet<string>;
    function Probe() {
      latest = useStreamingConversationIds();
      return null;
    }
    act(() => {
      root.render(createElement(Probe));
    });
    return latest;
  }

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    forgetConversation(chatId);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("reattaches to an active detached run on loadConversation and hydrates serverQueue", async () => {
    const liveStream = openSse();
    const queuedItem: QueuedFollowUp = {
      id: "q1",
      conversationId: chatId,
      content: "Next task",
      attachments: null,
      modelId: null,
      mode: null,
      clientMessageId: "c1",
      position: 0,
      status: "queued",
      createdAt: 10,
      updatedAt: 10,
    };
    const finalMsg: ChatMessage = {
      id: "m_done",
      conversationId: chatId,
      role: "assistant",
      content: "Replayed and completed!",
      attachments: null,
      createdAt: 20,
      reasoning: null,
      reasoningDurationMs: null,
      modelId: "fast",
      tokensPerSecond: 30,
      aborted: false,
    };

    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith(`/api/conversations/${chatId}`)) {
        return new Response(
          JSON.stringify({
            conversation: { id: chatId, title: "Live", modelId: "fast", createdAt: 1, updatedAt: 1 },
            messages: [],
            live: {
              active: true,
              runId: "run_1",
              surface: "chat",
              startedAt: 1,
              seq: 2,
              pendingApprovals: [],
              pendingClarify: null,
              pendingSteers: [],
              queued: [queuedItem],
            },
            queued: [queuedItem],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes(`/api/conversations/${chatId}/activity`)) {
        return new Response(JSON.stringify({ runs: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (url.includes(`/api/conversations/${chatId}/stream`)) {
        return liveStream.response;
      }
      return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
    });
    vi.stubGlobal("fetch", fetchMock);

    await loadConversation(chatId);
    await settle();

    // Stream should now be attached and serverQueue hydrated.
    let session = readSession(chatId);
    expect(session.stream).not.toBeNull();
    expect(session.serverQueue).toHaveLength(1);

    liveStream.emit({ type: "content_delta", delta: "Replayed and completed!" });
    liveStream.emit({ type: "done", message: finalMsg });
    liveStream.close();
    await settle();

    session = readSession(chatId);
    expect(session.stream).toBeNull();
    expect(session.messages.some((m) => m.id === "m_done")).toBe(true);
  });

  it("falls back to sendMessage when steerConversation returns delivery=idle and tracks server active state", async () => {
    primeConversation(chatId);
    const fallbackStream = openSse();
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith(`/api/conversations/${chatId}/steer`) && init?.method === "POST") {
        return new Response(JSON.stringify({ ok: true, delivery: "idle" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.endsWith(`/api/conversations/${chatId}/messages`) && init?.method === "POST") {
        return fallbackStream.response;
      }
      if (url.includes(`/steer/s1`) && init?.method === "DELETE") {
        return new Response(JSON.stringify({ ok: true, cancelled: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
    });
    vi.stubGlobal("fetch", fetchMock);

    const res = await steerMessage(chatId, "Pivot now", { modelId: "fast" });
    expect(res).toEqual({ ok: true, delivery: "idle" });
    await settle();
    expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith(`/api/conversations/${chatId}/messages`))).toBe(true);
    expect(await cancelPendingSteer(chatId, "s1")).toBe(true);

    fallbackStream.close();
    await settle();

    setConversationRunActive("other-chat", true);
    expect(readStreamingIds().has("other-chat")).toBe(true);
    // Reconnect snapshot clears conversations that finished while disconnected.
    reconcileActiveServerRuns(["still-running"]);
    expect(readStreamingIds().has("other-chat")).toBe(false);
    expect(readStreamingIds().has("still-running")).toBe(true);
    reconcileActiveServerRuns([]);
    expect(readStreamingIds().size).toBe(0);
  });

  it("defers idle steering fallback until an open local stream finishes instead of dropping the message", async () => {
    const firstStream = openSse();
    const secondStream = openSse();
    const postedBodies: string[] = [];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith(`/api/conversations/${chatId}`) && (!init?.method || init.method === "GET")) {
        return new Response(
          JSON.stringify({
            conversation: { id: chatId, title: "Live", modelId: "fast", createdAt: 1, updatedAt: 1 },
            messages: [],
            live: {
              active: true,
              runId: "run_open",
              surface: "chat",
              startedAt: Date.now(),
              seq: 1,
              pendingApprovals: [],
              pendingClarify: null,
              pendingSteers: [],
              queued: [],
            },
            queued: [],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes(`/api/conversations/${chatId}/stream`)) {
        return firstStream.response;
      }
      if (url.endsWith(`/api/conversations/${chatId}/steer`) && init?.method === "POST") {
        return new Response(JSON.stringify({ ok: true, delivery: "idle" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.endsWith(`/api/conversations/${chatId}/messages`) && init?.method === "POST") {
        postedBodies.push(String(init.body ?? ""));
        return secondStream.response;
      }
      return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
    });
    vi.stubGlobal("fetch", fetchMock);

    await loadConversation(chatId);
    await settle();
    expect(readSession(chatId).stream).not.toBeNull();

    // Server already finished, so /steer returns idle while the browser stream is still open.
    const res = await steerMessage(chatId, "Do not drop me", { modelId: "fast" });
    expect(res).toEqual({ ok: true, delivery: "idle" });
    expect(readSession(chatId).queued?.content).toBe("Do not drop me");
    expect(postedBodies).toHaveLength(0);

    // Once the first stream settles with `done`, the deferred message sends automatically.
    firstStream.emit({
      type: "done",
      message: {
        id: "m_1",
        conversationId: chatId,
        role: "assistant",
        content: "First finished",
        attachments: null,
        createdAt: 10,
        reasoning: null,
        reasoningDurationMs: null,
        modelId: "fast",
        tokensPerSecond: 20,
        aborted: false,
      },
    });
    firstStream.close();
    await settle();

    expect(postedBodies.some((body) => body.includes("Do not drop me"))).toBe(true);
    secondStream.close();
    await settle();
  });

  it("injects an in-memory localStorage/sessionStorage shim and unhandledrejection forwarding into VisualFrame HTML", () => {
    const html = buildFrameDocument("<!doctype html><html><body><button id=\"start\">Start</button></body></html>", {
      kind: "html",
      theme: FALLBACK_THEMES.light,
      title: "Game",
    });
    expect(html).toContain("makeMemoryStorage");
    expect(html).toContain("localStorage");
    expect(html).toContain("sessionStorage");
    expect(html).toContain("unhandledrejection");
  });

  it("reattaches to an unfinished detached run after an unexpected stream disconnect", async () => {
    const firstStream = openSse();
    const secondStream = openSse();
    let streamCalls = 0;
    const finalMsg: ChatMessage = {
      id: "m_after_reconnect",
      conversationId: chatId,
      role: "assistant",
      content: "Recovered after drop",
      attachments: null,
      createdAt: 30,
      reasoning: null,
      reasoningDurationMs: null,
      modelId: "fast",
      tokensPerSecond: 25,
      aborted: false,
    };

    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith(`/api/conversations/${chatId}`)) {
        return new Response(
          JSON.stringify({
            conversation: { id: chatId, title: "Live", modelId: "fast", createdAt: 1, updatedAt: 1 },
            messages: [],
            live: {
              active: true,
              runId: "run_drop",
              surface: "chat",
              startedAt: Date.now(),
              seq: 2,
              pendingApprovals: [],
              pendingClarify: null,
              pendingSteers: [],
              queued: [],
            },
            queued: [],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes(`/api/conversations/${chatId}/stream`)) {
        streamCalls += 1;
        return streamCalls === 1 ? firstStream.response : secondStream.response;
      }
      return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
    });
    vi.stubGlobal("fetch", fetchMock);

    await loadConversation(chatId);
    await settle();
    expect(streamCalls).toBe(1);

    // Drop the first stream without `done` while server still reports `live.active: true`.
    firstStream.close();
    await new Promise((r) => setTimeout(r, 600));
    expect(streamCalls).toBe(2);

    secondStream.emit({ type: "content_delta", delta: "Recovered after drop" });
    secondStream.emit({ type: "done", message: finalMsg });
    secondStream.close();
    await settle();

    const session = readSession(chatId);
    expect(session.stream).toBeNull();
    expect(session.messages.some((m) => m.id === "m_after_reconnect")).toBe(true);
  });

  it("attaches to the live stream when enqueueServerFollowUp auto-starts on an idle server turn", async () => {
    primeConversation(chatId);
    const liveStream = openSse();
    let streamAttached = 0;
    const finalMsg: ChatMessage = {
      id: "m_auto_started",
      conversationId: chatId,
      role: "assistant",
      content: "Auto-started follow-up answer",
      attachments: null,
      createdAt: 40,
      reasoning: null,
      reasoningDurationMs: null,
      modelId: "fast",
      tokensPerSecond: 30,
      aborted: false,
    };

    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith(`/api/conversations/${chatId}/queue`) && init?.method === "POST") {
        return new Response(
          JSON.stringify({
            item: {
              id: "q_auto",
              conversationId: chatId,
              clientMessageId: "c_auto",
              content: "Run right away",
              attachments: null,
              modelId: "fast",
              mode: null,
              position: 1,
              status: "queued",
              error: null,
              createdAt: 1,
              updatedAt: 1,
            },
            queue: [],
            started: true,
          }),
          { status: 201, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes(`/api/conversations/${chatId}/stream`)) {
        streamAttached += 1;
        return liveStream.response;
      }
      return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
    });
    vi.stubGlobal("fetch", fetchMock);

    const res = await enqueueServerFollowUp(chatId, "Run right away", { modelId: "fast" });
    expect(res).toEqual({ ok: true });
    await settle();

    expect(streamAttached).toBe(1);
    expect(readSession(chatId).stream).not.toBeNull();

    liveStream.emit({ type: "content_delta", delta: "Auto-started follow-up answer" });
    liveStream.emit({ type: "done", message: finalMsg });
    liveStream.close();
    await settle();

    const session = readSession(chatId);
    expect(session.stream).toBeNull();
    expect(session.messages.some((m) => m.id === "m_auto_started")).toBe(true);
  });

  it("shows the server error when Send now cannot promote a queued follow-up", async () => {
    const error = "This reply is still stopping. Try again when it finishes.";
    vi.stubGlobal("fetch", vi.fn(async () =>
      new Response(JSON.stringify({ error }), { status: 409, headers: { "Content-Type": "application/json" } }),
    ));
    const showError = vi.spyOn(toast, "showError").mockImplementation(() => {});

    expect(await promoteServerFollowUp(chatId, "q_1")).toBe(false);
    expect(showError).toHaveBeenCalledWith(error);
  });

  it("attaches to a promoted idle follow-up once an open local stream finishes draining", async () => {
    const firstStream = openSse();
    const secondStream = openSse();
    let streamCalls = 0;

    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith(`/api/conversations/${chatId}`) && (!init?.method || init.method === "GET")) {
        return new Response(
          JSON.stringify({
            conversation: { id: chatId, title: "Live", modelId: "fast", createdAt: 1, updatedAt: 1 },
            messages: [],
            live: {
              active: true,
              runId: "run_first",
              surface: "chat",
              startedAt: 1,
              seq: 1,
              pendingApprovals: [],
              pendingClarify: null,
              pendingSteers: [],
              queued: [],
            },
            queued: [],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes(`/api/conversations/${chatId}/stream`)) {
        streamCalls += 1;
        return streamCalls === 1 ? firstStream.response : secondStream.response;
      }
      if (url.endsWith(`/api/conversations/${chatId}/queue/q_1/steer`) && init?.method === "POST") {
        return new Response(JSON.stringify({ ok: true, delivery: "idle", queue: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
    });
    vi.stubGlobal("fetch", fetchMock);

    await loadConversation(chatId);
    await settle();
    expect(streamCalls).toBe(1);

    // Promote returns delivery="idle" while firstStream is still draining its final frames.
    expect(await promoteServerFollowUp(chatId, "q_1")).toBe(true);
    firstStream.emit({
      type: "done",
      message: {
        id: "m_turn1",
        conversationId: chatId,
        role: "assistant",
        content: "Turn 1 done",
        attachments: null,
        createdAt: 10,
        reasoning: null,
        reasoningDurationMs: null,
        modelId: "fast",
        tokensPerSecond: 20,
        aborted: false,
      },
    });
    firstStream.close();
    await settle();

    expect(streamCalls).toBe(2);
    secondStream.emit({
      type: "done",
      message: {
        id: "m_turn2",
        conversationId: chatId,
        role: "assistant",
        content: "Promoted turn done",
        attachments: null,
        createdAt: 20,
        reasoning: null,
        reasoningDurationMs: null,
        modelId: "fast",
        tokensPerSecond: 20,
        aborted: false,
      },
    });
    secondStream.close();
    await settle();

    expect(readSession(chatId).messages.some((m) => m.id === "m_turn2")).toBe(true);
  });

  it("clears the dropped-stream error banner when reconcile recovers a completed detached reply", async () => {
    primeConversation(chatId);
    const droppedStream = openSse();
    const userMsg: ChatMessage = {
      id: "m_user_1",
      conversationId: chatId,
      role: "user",
      content: "Will finish after disconnect",
      attachments: null,
      createdAt: 10,
      reasoning: null,
      reasoningDurationMs: null,
      modelId: "fast",
      tokensPerSecond: null,
      aborted: false,
    };
    const completedReply: ChatMessage = {
      id: "m_assistant_1",
      conversationId: chatId,
      role: "assistant",
      content: "Finished cleanly on the server",
      attachments: null,
      createdAt: 20,
      reasoning: null,
      reasoningDurationMs: null,
      modelId: "fast",
      tokensPerSecond: 24,
      aborted: false,
    };

    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith(`/api/conversations/${chatId}/messages`) && init?.method === "POST") {
        return droppedStream.response;
      }
      if (url.endsWith(`/api/conversations/${chatId}`) && (!init?.method || init.method === "GET")) {
        return new Response(
          JSON.stringify({
            conversation: { id: chatId, title: "Chat", modelId: "fast", createdAt: 1, updatedAt: 20 },
            messages: [userMsg, completedReply],
            queued: [],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes(`/api/conversations/${chatId}/activity`)) {
        return new Response(JSON.stringify({ runs: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
    });
    vi.stubGlobal("fetch", fetchMock);

    const sending = sendMessage(chatId, "Will finish after disconnect", { modelId: "fast" });
    await settle();
    // Connection drops before any assistant tokens arrive; server finishes the detached turn anyway.
    droppedStream.emit({ type: "user_message", message: userMsg });
    droppedStream.close();
    await sending;
    await settle();

    const session = readSession(chatId);
    expect(session.messages.some((m) => m.id === "m_assistant_1")).toBe(true);
    expect(session.error).toBeNull();
  });

  it("keeps the error banner when reconcile finds an aborted partial reply from a real failure", async () => {
    primeConversation(chatId);
    const failedStream = openSse();
    const userMsg: ChatMessage = {
      id: "m_user_fail",
      conversationId: chatId,
      role: "user",
      content: "Trigger engine error",
      attachments: null,
      createdAt: 10,
      reasoning: null,
      reasoningDurationMs: null,
      modelId: "fast",
      tokensPerSecond: null,
      aborted: false,
    };
    const abortedPartial: ChatMessage = {
      id: "m_assistant_fail",
      conversationId: chatId,
      role: "assistant",
      content: "Half-written before crash",
      attachments: null,
      createdAt: 20,
      reasoning: null,
      reasoningDurationMs: null,
      modelId: "fast",
      tokensPerSecond: null,
      aborted: true,
    };

    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith(`/api/conversations/${chatId}/messages`) && init?.method === "POST") {
        return failedStream.response;
      }
      if (url.endsWith(`/api/conversations/${chatId}`) && (!init?.method || init.method === "GET")) {
        return new Response(
          JSON.stringify({
            conversation: { id: chatId, title: "Chat", modelId: "fast", createdAt: 1, updatedAt: 20 },
            messages: [userMsg, abortedPartial],
            queued: [],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes(`/api/conversations/${chatId}/activity`)) {
        return new Response(JSON.stringify({ runs: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
    });
    vi.stubGlobal("fetch", fetchMock);

    const sending = sendMessage(chatId, "Trigger engine error", { modelId: "fast" });
    await settle();
    failedStream.emit({ type: "user_message", message: userMsg });
    failedStream.emit({ type: "error", error: "The local model ran out of memory." });
    failedStream.close();
    await sending;
    await settle();

    const session = readSession(chatId);
    expect(session.messages.some((m) => m.id === "m_assistant_fail")).toBe(true);
    expect(session.error).toBe("The local model ran out of memory.");
  });

  it("drops stale local partial assistant placeholders when reattaching after a mid-stream disconnect", async () => {
    primeConversation(chatId);
    const firstStream = openSse();
    const reattachStream = openSse();
    const userMsg: ChatMessage = {
      id: "m_user_partial",
      conversationId: chatId,
      role: "user",
      content: "Write a response",
      attachments: null,
      createdAt: 10,
      reasoning: null,
      reasoningDurationMs: null,
      modelId: "fast",
      tokensPerSecond: null,
      aborted: false,
    };
    const finalReply: ChatMessage = {
      id: "m_assistant_final",
      conversationId: chatId,
      role: "assistant",
      content: "Part 1 and Part 2.",
      attachments: null,
      createdAt: 20,
      reasoning: null,
      reasoningDurationMs: null,
      modelId: "fast",
      tokensPerSecond: 25,
      aborted: false,
    };

    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith(`/api/conversations/${chatId}/messages`) && init?.method === "POST") {
        return firstStream.response;
      }
      if (url.endsWith(`/api/conversations/${chatId}`) && (!init?.method || init.method === "GET")) {
        return new Response(
          JSON.stringify({
            conversation: { id: chatId, title: "Chat", modelId: "fast", createdAt: 1, updatedAt: 10 },
            messages: [userMsg],
            live: {
              active: true,
              runId: "run_partial",
              surface: "chat",
              startedAt: 10,
              seq: 2,
              pendingApprovals: [],
              pendingClarify: null,
              pendingSteers: [],
              queued: [],
            },
            queued: [],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes(`/api/conversations/${chatId}/stream`)) {
        return reattachStream.response;
      }
      return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
    });
    vi.stubGlobal("fetch", fetchMock);

    const sending = sendMessage(chatId, "Write a response", { modelId: "fast" });
    await settle();
    firstStream.emit({ type: "user_message", message: userMsg });
    firstStream.emit({ type: "content_delta", delta: "Part 1 " });
    // Wait for flushText interval (40ms) then drop the connection mid-reply.
    await new Promise((r) => setTimeout(r, 60));
    firstStream.close();
    await sending;

    // Wait for reconcile's 500ms reattach timer.
    await new Promise((r) => setTimeout(r, 600));
    expect(readSession(chatId).stream).not.toBeNull();
    // Stale local partial placeholder must be cleared before replay/done so the reply never duplicates.
    expect(readSession(chatId).messages.filter((m) => m.role === "assistant")).toHaveLength(0);

    reattachStream.emit({ type: "user_message", message: userMsg });
    reattachStream.emit({ type: "content_delta", delta: "Part 1 and Part 2." });
    reattachStream.emit({ type: "done", message: finalReply });
    reattachStream.close();
    await settle();

    const session = readSession(chatId);
    expect(session.stream).toBeNull();
    expect(session.messages.filter((m) => m.role === "assistant")).toHaveLength(1);
    expect(session.messages.at(-1)?.id).toBe("m_assistant_final");
  });

  it("does not schedule a redundant attach or clear an OOM error when /api/events attaches before the queue response arrives", async () => {
    primeConversation(chatId);
    const runStream = openSse();
    let streamCalls = 0;
    let resolveQueuePost!: (response: Response) => void;
    const queuePostDeferred = new Promise<Response>((resolve) => {
      resolveQueuePost = resolve;
    });

    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith(`/api/conversations/${chatId}/queue`) && init?.method === "POST") {
        return queuePostDeferred;
      }
      if (url.includes(`/api/conversations/${chatId}/stream`)) {
        streamCalls += 1;
        if (streamCalls === 1) return runStream.response;
        return new Response(null, { status: 204 });
      }
      if (url.endsWith(`/api/conversations/${chatId}`) && (!init?.method || init.method === "GET")) {
        return new Response(
          JSON.stringify({
            conversation: { id: chatId, title: "Chat", modelId: "fast", createdAt: 1, updatedAt: 10 },
            messages: [],
            queued: [],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes(`/api/conversations/${chatId}/activity`)) {
        return new Response(JSON.stringify({ runs: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
    });
    vi.stubGlobal("fetch", fetchMock);

    const enqueuePromise = enqueueServerFollowUp(chatId, "Trigger OOM", { modelId: "fast" });
    await settle();

    // /api/events announces the auto-started run BEFORE POST /queue's HTTP response lands.
    setConversationRunActive(chatId, true);
    await settle();
    expect(streamCalls).toBe(1);
    expect(readSession(chatId).stream).not.toBeNull();

    // Now the HTTP response arrives with started=true. It must recognize this run is already attached.
    resolveQueuePost(
      new Response(
        JSON.stringify({
          item: {
            id: "q_oom",
            conversationId: chatId,
            clientMessageId: "c_oom",
            content: "Trigger OOM",
            attachments: null,
            modelId: "fast",
            mode: null,
            position: 1,
            status: "queued",
            error: null,
            createdAt: 1,
            updatedAt: 1,
          },
          queue: [],
          started: true,
        }),
        { status: 201, headers: { "Content-Type": "application/json" } },
      ),
    );
    expect(await enqueuePromise).toEqual({ ok: true });

    // The newly attached turn fails with OOM and the server announces idle.
    runStream.emit({ type: "error", error: "The local model ran out of memory." });
    runStream.close();
    setConversationRunActive(chatId, false);
    await settle();

    expect(streamCalls).toBe(1);
    expect(readSession(chatId).error).toBe("The local model ran out of memory.");
  });
});
