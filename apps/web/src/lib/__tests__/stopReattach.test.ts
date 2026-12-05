// @vitest-environment jsdom
import type { ChatMessage, ChatStreamEvent } from "@cloudless/shared";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { forgetConversation, loadConversation, primeConversation, sendMessage, stopGeneration, useChatSession } from "../chatStore";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function openSse(signal?: AbortSignal | null) {
  const encoder = new TextEncoder();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start: (c) => void (controller = c) });
  // As a real fetch does: aborting the request ends its body with an AbortError.
  signal?.addEventListener("abort", () => controller.error(new DOMException("The operation was aborted.", "AbortError")), { once: true });
  return {
    response: new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } }),
    emit: (event: ChatStreamEvent) => controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`)),
  };
}

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("a reply the person stopped that is still winding down on the server", () => {
  const chatId = "stop-reattach-chat";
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
    forgetConversation(chatId);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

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

  it("stays stopping when the app reattaches to it", async () => {
    primeConversation(chatId);
    const question: ChatMessage = {
      id: "m_q", conversationId: chatId, role: "user", content: "Run the long command", attachments: null,
      createdAt: 1, reasoning: null, reasoningDurationMs: null, modelId: null, tokensPerSecond: null, aborted: false,
    };
    let stopRequests = 0;
    let liveStreams = 0;
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith(`/api/conversations/${chatId}/messages`) && init?.method === "POST") {
        const reply = openSse(init.signal);
        queueMicrotask(() => {
          reply.emit({ type: "user_message", message: question });
          reply.emit({ type: "content_delta", delta: "Working on it" });
        });
        return reply.response;
      }
      if (url.endsWith(`/api/conversations/${chatId}/stop`) && init?.method === "POST") {
        stopRequests += 1;
        return json({ ok: true });
      }
      if (url.endsWith(`/api/conversations/${chatId}`)) {
        // The server is still finishing the stopped run (a command taking its time to exit).
        return json({
          conversation: { id: chatId, title: "Chat", modelId: "fast", createdAt: 1, updatedAt: 1 },
          messages: [question],
          live: {
            active: true, runId: "run_1", surface: "chat", startedAt: 1, seq: 2, stopping: true,
            pendingApprovals: [], pendingClarify: null, pendingSteers: [], queued: [],
          },
          queued: [],
        });
      }
      if (url.includes(`/api/conversations/${chatId}/activity`)) return json({ runs: [] });
      if (url.includes(`/api/conversations/${chatId}/stream`)) {
        liveStreams += 1;
        return openSse(init?.signal).response;
      }
      return json({});
    });
    vi.stubGlobal("fetch", fetchMock);

    void sendMessage(chatId, "Run the long command", { modelId: "fast" });
    await vi.waitFor(() => expect(readSession(chatId).stream?.content).toContain("Working on it"));

    stopGeneration(chatId);
    expect(readSession(chatId).stream?.stopping).toBe(true);
    // The server does not end the reply within the grace period, so the app lets go of the request
    // and reattaches to the run that is still winding down.
    await vi.waitFor(() => expect(liveStreams).toBe(1), { timeout: 6000 });
    await wait(25);

    const session = readSession(chatId);
    expect(session.stream).not.toBeNull();
    expect(session.stream?.stopping).toBe(true);
    // Stop is not offered again for a reply that is already stopping.
    stopGeneration(chatId);
    expect(stopRequests).toBe(1);
  }, 10_000);

  it("is not carried over to a newer run that started before the app reattached", async () => {
    const live = openSse();
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.endsWith(`/api/conversations/${chatId}`)) {
        return json({
          conversation: { id: chatId, title: "Chat", modelId: "fast", createdAt: 1, updatedAt: 1 },
          messages: [],
          live: {
            active: true, runId: "run_stopped", surface: "chat", startedAt: 1, seq: 4, stopping: true,
            pendingApprovals: [], pendingClarify: null, pendingSteers: [], queued: [],
          },
          queued: [],
        });
      }
      if (url.includes(`/api/conversations/${chatId}/activity`)) return json({ runs: [] });
      if (url.includes(`/api/conversations/${chatId}/stream`)) return live.response;
      return json({});
    }));

    await loadConversation(chatId);
    await vi.waitFor(() => expect(readSession(chatId).stream?.stopping).toBe(true));
    // By the time the stream connected, the stopped run had ended and another window started a new one.
    live.emit({ type: "run_started", runId: "run_newer", surface: "chat" });
    await vi.waitFor(() => expect(readSession(chatId).stream?.runId).toBe("run_newer"));
    expect(readSession(chatId).stream?.stopping).toBe(false);
  });
});
