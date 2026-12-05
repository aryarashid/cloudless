// @vitest-environment jsdom
import type { ChatMessage, ChatStreamEvent, PendingSteer, QueuedFollowUp } from "@cloudless/shared";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { Composer, type ComposerProps } from "../../components/chat/Composer";
import { TooltipProvider } from "../../components/ui/tooltip";
import {
  cancelPendingSteer,
  forgetConversation,
  loadConversation,
  primeConversation,
  reconcileActiveServerRuns,
  setConversationRunActive,
  steerMessage,
  useChatSession,
  useStreamingConversationIds,
} from "../chatStore";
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
});
