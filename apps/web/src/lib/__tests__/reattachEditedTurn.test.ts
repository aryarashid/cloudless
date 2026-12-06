// @vitest-environment jsdom
import type { ChatMessage, ChatStreamEvent } from "@cloudless/shared";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { forgetConversation, loadConversation, setConversationRunActive, useChatSession } from "../chatStore";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function openSse(signal?: AbortSignal | null) {
  const encoder = new TextEncoder();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start: (c) => void (controller = c) });
  signal?.addEventListener("abort", () => controller.error(new DOMException("The operation was aborted.", "AbortError")), { once: true });
  return {
    response: new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } }),
    emit: (event: ChatStreamEvent) => controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`)),
    close: () => controller.close(),
  };
}

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });

const chatId = "reattach-edited-chat";
const message = (id: string, role: ChatMessage["role"], content: string, extra: Partial<ChatMessage> = {}): ChatMessage => ({
  id, conversationId: chatId, role, content, attachments: null, createdAt: 1, reasoning: null,
  reasoningDurationMs: null, modelId: null, tokensPerSecond: null, aborted: false, ...extra,
});
const conversation = { id: chatId, title: "Chat", modelId: "fast", createdAt: 1, updatedAt: 1 };
const liveRun = {
  active: true, runId: "run_1", surface: "chat", startedAt: 1, seq: 1, stopping: false,
  pendingApprovals: [], pendingClarify: null, pendingSteers: [], queued: [],
};

describe("a window that reattaches to a turn another window started", () => {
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

  function readSession() {
    let latest!: ReturnType<typeof useChatSession>;
    function Probe() {
      latest = useChatSession(chatId);
      return null;
    }
    act(() => {
      root.render(createElement(Probe));
    });
    return latest;
  }

  /**
   * This window shows `shown`; then another window starts a turn and this one attaches to it. Once
   * the turn is over, the server holds `saved` and has no run left to attach to.
   */
  async function attachAfter(shown: ChatMessage[], live: boolean, saved: ChatMessage[]) {
    const stream = openSse();
    let loads = 0;
    let streams = 0;
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.endsWith(`/api/conversations/${chatId}`)) {
        loads += 1;
        return loads === 1
          ? json({ conversation, messages: shown, ...(live ? { live: liveRun } : {}), queued: [] })
          : json({ conversation, messages: saved, queued: [] });
      }
      if (url.includes(`/api/conversations/${chatId}/activity`)) return json({ runs: [] });
      if (url.includes(`/api/conversations/${chatId}/stream`)) {
        streams += 1;
        return streams === 1 ? stream.response : new Response(null, { status: 204 });
      }
      return json({});
    }));
    await loadConversation(chatId);
    if (!live) setConversationRunActive(chatId, true);
    await vi.waitFor(() => expect(readSession().stream).not.toBeNull());
    return stream;
  }

  const contents = () => readSession().messages.map((entry) => [entry.id, entry.content]);

  it("shows the edited question and its new answer, not the ones the edit replaced", async () => {
    const original = message("m_q", "user", "Summarise old.txt", {
      attachments: [{ name: "old.txt", size: 3, content: "old" }],
    });
    // The other window edited the question and swapped its file. The server keeps the question's id.
    const edited = message("m_q", "user", "Summarise new.txt", {
      attachments: [{ name: "new.txt", size: 3, content: "new" }],
    });
    const answer = message("m_b", "assistant", "New answer");
    const stream = await attachAfter([original, message("m_a", "assistant", "Old answer")], false, [edited, answer]);

    stream.emit({ type: "user_message", message: edited });
    stream.emit({ type: "content_delta", delta: "New answer" });
    await vi.waitFor(() => expect(readSession().stream?.content).toBe("New answer"));
    // The app's event feed says the run is over a moment before the reply's last event lands.
    setConversationRunActive(chatId, false);
    stream.emit({ type: "done", message: answer });
    stream.close();

    await vi.waitFor(() => expect(readSession().stream).toBeNull());
    expect(contents()).toEqual([["m_q", "Summarise new.txt"], ["m_b", "New answer"]]);
    expect(readSession().messages[0]?.attachments?.map((file) => file.name)).toEqual(["new.txt"]);
  });

  it("drops the answer a regenerate replaced", async () => {
    const question = message("m_q", "user", "Name a colour");
    const answer = message("m_b", "assistant", "Blue");
    const stream = await attachAfter([question, message("m_a", "assistant", "Red")], false, [question, answer]);

    stream.emit({ type: "user_message", message: question });
    stream.emit({ type: "content_delta", delta: "Blue" });
    await vi.waitFor(() => expect(readSession().stream?.content).toBe("Blue"));
    setConversationRunActive(chatId, false);
    stream.emit({ type: "done", message: answer });
    stream.close();

    await vi.waitFor(() => expect(readSession().stream).toBeNull());
    expect(contents()).toEqual([["m_q", "Name a colour"], ["m_b", "Blue"]]);
  });

  it("still keeps guidance sent during the turn when it replays after a reload", async () => {
    const question = message("m_q", "user", "Write the report");
    const steer = message("m_s", "user", "Keep it short");
    // Reloaded mid-turn: the saved history already holds the question and the guidance.
    const earlier = [message("m_0", "user", "Hi"), message("m_1", "assistant", "Hello")];
    const reply = message("m_r", "assistant", "Short report");
    const stream = await attachAfter([...earlier, question, steer], true, [...earlier, question, steer, reply]);

    stream.emit({ type: "user_message", message: question });
    stream.emit({ type: "content_delta", delta: "Report" });
    stream.emit({ type: "steer_applied", steerId: "steer_1", message: steer, mode: "steer" } as ChatStreamEvent);
    stream.emit({ type: "done", message: reply });
    stream.close();

    await vi.waitFor(() => expect(readSession().stream).toBeNull());
    expect(contents()).toEqual([
      ["m_0", "Hi"], ["m_1", "Hello"], ["m_q", "Write the report"], ["m_s", "Keep it short"], ["m_r", "Short report"],
    ]);
  });
});
