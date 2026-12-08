import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { ChatMessage, ChatStreamEvent, HardwareProfile } from "@cloudless/shared";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { StreamCompletionOptions } from "../engineTypes.js";
import { resolveCloudlessPaths } from "../paths.js";
import { AdaptiveInferenceRouter } from "../runtime/backendRouter.js";
import { EngineStoppedError } from "../runtime/engineFailure.js";
import { LlamaRuntime } from "../runtime/llamaRuntime.js";
import { MlxRuntime } from "../runtime/mlxRuntime.js";
import { ActiveTask } from "../runtime/taskRunner.js";

function liveTask() {
  const task = new ActiveTask("conversation", { detached: true });
  onTestFinished(() => task.markFinished());
  return task;
}

function replay(task: ActiveTask, afterSeq = 0) {
  const entries: Array<[number, ChatStreamEvent]> = [];
  task.subscribe(afterSeq, (seq, event) => entries.push([seq, event]))();
  return entries;
}

describe("active task replay bounds", () => {
  it("bounds individual pieces in a single long delta run and replays the exact retained suffix", () => {
    const task = liveTask();
    const { maxEvents } = task.getBufferStats();
    const count = 3 * maxEvents + 17;
    for (let i = 1; i <= count; i++) task.emit({ type: "content_delta", delta: String(i % 10) });
    expect(task.getBufferStats()).toMatchObject({
      bufferedEvents: maxEvents, bufferedBytes: maxEvents, droppedEvents: count - maxEvents, archivedEvents: 0,
    });
    const suffix = (n: number) => Array.from({ length: n }, (_, i) => (count - n + i + 1) % 10).join("");
    expect(replay(task)).toEqual([[count, { type: "content_delta", delta: suffix(maxEvents) }]]);
    const received = vi.fn();
    const unsubscribe = task.subscribe(count - 7, received);
    expect(received.mock.calls).toEqual([[count, { type: "content_delta", delta: suffix(7) }]]);
    task.emit({ type: "reasoning_delta", delta: "x" });
    unsubscribe();
    task.emit({ type: "content_delta", delta: "y" });
    expect(received.mock.calls.slice(1)).toEqual([[count + 1, { type: "reasoning_delta", delta: "x" }]]);
  });

  it("bounds UTF-8 bytes across mixed types and preserves sequence gaps for oversized live-only events", () => {
    const task = liveTask();
    const { maxBytes } = task.getBufferStats();
    const part = "🌊".repeat(maxBytes / 8);
    task.emit({ type: "content_delta", delta: part });
    task.emit({ type: "reasoning_delta", delta: part });
    task.emit({ type: "reasoning_delta", delta: "kept" });
    const live = vi.fn();
    const off = task.subscribe(task.currentSeq, live);
    const huge = part.repeat(3);
    task.emit({ type: "tool_progress", id: "tool", elapsedMs: 1, tail: huge });
    task.emit({ type: "reasoning_delta", delta: "after gap" });
    off();
    expect(live).toHaveBeenCalledWith(4, { type: "tool_progress", id: "tool", elapsedMs: 1, tail: huge });
    expect(replay(task, 2)).toEqual([
      [3, { type: "reasoning_delta", delta: "kept" }], [5, { type: "reasoning_delta", delta: "after gap" }],
    ]);
    expect(task.getBufferStats()).toMatchObject({ bufferedBytes: maxBytes / 2 + 13, droppedEvents: 2 });
  });

  it("retains every control transition in order even when control history alone exceeds both limits", () => {
    const task = liveTask();
    const msg: ChatMessage = {
      id: "m", conversationId: "c", role: "user", content: "hi", createdAt: 1, reasoning: null,
      reasoningDurationMs: null, tokensPerSecond: null, modelId: null, aborted: false,
    };
    const controls: ChatStreamEvent[] = [
      { type: "user_message", message: msg }, { type: "run_started", runId: "run", surface: "chat" },
      { type: "plan_updated", steps: [] },
      { type: "steer_queued", steer: { id: "s", content: "hi", status: "pending", createdAt: 1 } },
      { type: "steer_applied", steerId: "s", message: msg, mode: "redirect" },
      { type: "steer_cancelled", steerId: "s2" }, { type: "queue_updated", queued: [] },
      { type: "approval_required", approval: { id: "a", conversationId: "c", toolName: "t", label: "", detail: "", risk: "write" } },
      { type: "approval_resolved", approvalId: "a", decision: "allow" },
      { type: "clarify_required", request: { id: "q", conversationId: "c", question: "?", options: [] } },
      { type: "clarify_resolved", requestId: "q", answer: "a" }, { type: "content_reset" },
      { type: "done", message: { ...msg, role: "assistant" } }, { type: "error", error: "error" },
    ];
    const { maxBytes, maxEvents } = task.getBufferStats();
    for (const event of controls) task.emit(event);
    const large: ChatStreamEvent = { type: "error", error: "界".repeat(Math.ceil(maxBytes / 3)) };
    const largeSeq = task.emit(large);
    for (let n = 0; n <= maxEvents; n++) task.emit({ type: "queue_updated", queued: [] });
    expect(task.getBufferStats()).toMatchObject({ archivedEvents: largeSeq + 1, bufferedEvents: maxEvents, droppedEvents: 0 });
    expect(task.getBufferStats().bufferedBytes).toBeLessThanOrEqual(maxBytes);
    const all = replay(task);
    expect(all.slice(0, largeSeq)).toEqual([...controls, large].map((ev, i) => [i + 1, ev]));
    expect(all.map(([seq]) => seq)).toEqual(Array.from({ length: task.currentSeq }, (_, i) => i + 1));
    expect(replay(task, largeSeq - 1)[0]).toEqual([largeSeq, large]);
    expect(replay(task, task.currentSeq)).toEqual([]);
    expect(task.snapshot([])).toMatchObject({ runId: "run", pendingApprovals: [], pendingClarify: null });
    task.markFinished();
    expect(task.getBufferStats()).toMatchObject({ archivedEvents: 0, bufferedBytes: 0, bufferedEvents: 0 });
  });

  it("interrupts a round when a queued steer arrives between draining the queue and starting inference", () => {
    const task = liveTask();
    task.steer({ content: "redirect" });
    const stale = task.beginModelRound();
    expect(task.wasRedirectedBySteer(stale.controller)).toBe(true);
    expect(task.drainPendingSteers()).toHaveLength(1);
    const current = task.beginModelRound();
    stale.release();
    expect(current.controller.signal.aborted).toBe(false);
    expect(task.steer({ content: "again" })?.delivery).toBe("redirected");
    expect(task.wasRedirectedBySteer(current.controller)).toBe(true);
    task.stop();
    expect(task.wasRedirectedBySteer(current.controller)).toBe(false);
    current.release();
  });
});

const hardware = { tier: "standard", isAppleSilicon: true, gpuAcceleration: "metal" } as HardwareProfile;
const turn: StreamCompletionOptions = {
  modelId: "qwen3.5-9b", modelPath: "/fixture/model.gguf", contextLength: 4096,
  messages: [{ role: "system", content: "stable instructions" }, { role: "user", content: "write it" }],
  tools: [{ type: "function", function: { name: "lookup", description: "lookup", parameters: { type: "object" } } }],
};
function warm<T extends LlamaRuntime | MlxRuntime>(runtime: T, port = 1234): T {
  Object.assign(runtime, { activeModelId: turn.modelId, server: { port, modelId: turn.modelId, contextSize: turn.contextLength, exited: false, thinkingControls: { toggle: true, efforts: [] } } });
  return runtime;
}

function frame(delta: Record<string, unknown>) {
  return `data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`;
}
const done = "data: [DONE]\n\n";
const answer = () => new Response(frame({ content: "answer" }) + done);
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe.each(["mlx", "llama"] as const)("%s completion transport", (engine) => {
  const runtimeAt = (port?: number) => {
    const paths = resolveCloudlessPaths();
    return warm(engine === "mlx" ? new MlxRuntime(paths, hardware) : new LlamaRuntime(paths, hardware), port);
  };

  it("closes the redirected HTTP response and immediately serves another round on the same worker", async () => {
    let requests = 0;
    let disconnected!: () => void;
    const closed = new Promise<void>((resolve) => { disconnected = resolve; });
    const http = createServer((_req, res) => {
      res.setHeader("Content-Type", "text/event-stream");
      if (++requests === 1) {
        res.once("close", disconnected);
        res.write(frame({ content: "partial" }) + frame({ content: "stale" }));
      } else res.end(frame({ content: "next" }) + done);
    });
    http.listen(0, "127.0.0.1");
    await once(http, "listening");
    onTestFinished(async () => {
      const stopped = once(http, "close");
      http.close();
      http.closeAllConnections();
      await stopped;
    });
    const runtime = runtimeAt((http.address() as AddressInfo).port);
    const stop = vi.spyOn(runtime, "stop");
    const task = liveTask();
    const { controller, release } = task.beginModelRound();
    const chunks = vi.fn(() => { task.steer({ content: "next" }); });
    const first = await runtime.streamChatCompletion({ ...turn, signal: controller.signal }, chunks);
    release();
    expect(first).toMatchObject({ content: "partial", aborted: true });
    expect(chunks).toHaveBeenCalledTimes(1);
    expect(task.wasRedirectedBySteer(controller)).toBe(true);
    task.drainPendingSteers();
    const next = task.beginModelRound();
    await expect(runtime.streamChatCompletion({ ...turn, signal: next.controller.signal }, vi.fn()))
      .resolves.toMatchObject({ content: "next", aborted: false });
    next.release();
    await closed;
    expect(requests).toBe(2);
    expect(stop).not.toHaveBeenCalled();
  });

  it("cancels a pending reader even if fetch ignores abort and cancellation rejects", async () => {
    let reading!: () => void;
    const pending = new Promise<void>((resolve) => { reading = resolve; });
    const cancel = vi.fn(async () => { throw new Error("already reset"); });
    const body = new ReadableStream<Uint8Array>({ pull: reading, cancel }, { highWaterMark: 0 });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(body)));
    const runtime = runtimeAt();
    const controller = new AbortController();
    const result = runtime.streamChatCompletion({ ...turn, signal: controller.signal }, vi.fn());
    await pending;
    controller.abort("steer");
    await expect(result).resolves.toMatchObject({ aborted: true, content: "" });
    expect(cancel).toHaveBeenCalledExactlyOnceWith("steer");
    expect(body.locked).toBe(false);
    expect(runtime.getActiveModelId()).toBe(turn.modelId);
  });

  it("preserves prompt and tool prefixes and suppresses structured and split inline reasoning when disabled", async () => {
    const text = frame({ reasoning_content: "structured" }) + frame({ content: "<thi" }) +
      frame({ content: "nk>inline</think>answer" }) + done;
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => new Response(text));
    vi.stubGlobal("fetch", fetch);
    const runtime = runtimeAt();
    const chunks = vi.fn();
    const initial = await runtime.streamChatCompletion(turn, vi.fn());
    expect(initial.reasoning).toBe("structuredinline");
    const messages: StreamCompletionOptions["messages"] = [
      ...turn.messages, { role: "assistant", content: null, tool_calls: [
        { id: "c1", type: "function", function: { name: "lookup", arguments: "{}" } },
      ] }, { role: "tool", tool_call_id: "c1", content: "result" },
    ];
    const result = await runtime.streamChatCompletion({ ...turn, messages, enableThinking: false }, chunks);
    expect(result).toMatchObject({ content: "answer", reasoning: null, reasoningDurationMs: null, aborted: false });
    expect(chunks.mock.calls).toEqual([[{ type: "content", delta: "answer" }]]);
    const [first, second] = fetch.mock.calls.map(([, init]) => JSON.parse(String(init.body)));
    expect(first.chat_template_kwargs).toBeUndefined();
    expect(second.chat_template_kwargs).toEqual({ enable_thinking: false });
    expect(second.messages).toEqual(messages);
    expect(JSON.stringify(second.messages.slice(0, 2))).toBe(JSON.stringify(first.messages));
    expect(second.tools).toEqual(first.tools);
    if (engine === "llama") expect([first.cache_prompt, second.cache_prompt]).toEqual([true, true]);
  });

  if (engine === "mlx") {
    it("checks a newly loaded tokenizer before the first byte of an unsupported effort request", async () => {
      const fetch = vi.fn();
      vi.stubGlobal("fetch", fetch);
      await expect(runtimeAt().streamChatCompletion({ ...turn, thinkingChoice: "high" }, vi.fn()))
        .rejects.toThrow("MLX tokenizer does not support");
      expect(fetch).not.toHaveBeenCalled();
    });
  }

  it("steering during busy-response cleanup cancels the scheduled retry", async () => {
    const controller = new AbortController();
    const busy = new Response(new ReadableStream({
      cancel() { controller.abort("steer"); },
    }), { status: 503 });
    const fetch = vi.fn(async () => busy);
    vi.stubGlobal("fetch", fetch);
    const runtime = runtimeAt();
    const stop = vi.spyOn(runtime, "stop");
    await expect(runtime.streamChatCompletion({ ...turn, signal: controller.signal }, vi.fn()))
      .resolves.toMatchObject({ aborted: true });
    expect(fetch).toHaveBeenCalledOnce();
    expect(stop).not.toHaveBeenCalled();
  });

  it.each(["UND_ERR_SOCKET", "ECONNRESET"])("does not replay an accepted completion after %s before headers", async (code) => {
    let accepted = 0;
    const fetch = vi.fn(async () => {
      // The engine accepted the POST, but its socket closed before response headers.
      accepted += 1;
      if (accepted === 1) {
        throw new TypeError("fetch failed", { cause: Object.assign(new Error("reset"), { code }) });
      }
      return answer();
    });
    vi.stubGlobal("fetch", fetch);
    const runtime = runtimeAt();
    const stop = vi.spyOn(runtime, "stop").mockResolvedValue();
    await expect(runtime.streamChatCompletion(turn, vi.fn()))
      .rejects.toMatchObject({ name: "EngineStoppedError" });
    expect(accepted).toBe(1);
    expect(stop).toHaveBeenCalledOnce();
  });

  it("retries a busy worker once with the identical request and cancels the rejected body", async () => {
    const cancel = vi.fn();
    const busy = new Response(new ReadableStream({ cancel }), { status: 503 });
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => answer()).mockResolvedValueOnce(busy);
    vi.stubGlobal("fetch", fetch);
    const runtime = runtimeAt();
    await expect(runtime.streamChatCompletion({ ...turn, enableThinking: false }, vi.fn()))
      .resolves.toMatchObject({ content: "answer", aborted: false });
    expect(cancel).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls[1]).toEqual(fetch.mock.calls[0]);
  });
});

describe("adaptive router during redirects", () => {
  function setup() {
    const paths = resolveCloudlessPaths();
    const mlx = warm(new MlxRuntime(paths, hardware));
    vi.spyOn(mlx, "isAvailable").mockReturnValue(true);
    const detect = vi.spyOn(mlx, "detectMlx").mockResolvedValue(mlx.getDetection());
    const llama = new LlamaRuntime(paths, hardware);
    const fallback = vi.spyOn(llama, "streamChatCompletion");
    const stop = vi.spyOn(mlx, "stop").mockResolvedValue();
    return { router: new AdaptiveInferenceRouter(paths, hardware, { mlx, llama }), mlx, detect, fallback, stop };
  }

  it("detaches from a pending shared detection on steer and reuses that probe for the next request", async () => {
    const { router, mlx, detect, fallback, stop } = setup();
    let finishDetection!: () => void;
    detect.mockImplementationOnce(() => new Promise((resolve) => {
      finishDetection = () => resolve(mlx.getDetection());
    }));
    vi.stubGlobal("fetch", vi.fn(async () => answer()));
    const controller = new AbortController();
    const first = router.streamChatCompletion({ ...turn, signal: controller.signal }, vi.fn());
    controller.abort("steer");
    await expect(first).resolves.toMatchObject({ aborted: true });
    const next = router.streamChatCompletion(turn, vi.fn());
    finishDetection();
    await expect(next).resolves.toMatchObject({ content: "answer", engine: "mlx" });
    expect(detect).toHaveBeenCalledOnce();
    expect(fallback).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
  });

  it("retries a failed engine probe on the next request", async () => {
    const { router, detect } = setup();
    detect.mockRejectedValueOnce(new Error("probe interrupted"));
    vi.stubGlobal("fetch", vi.fn(async () => answer()));
    await router.streamChatCompletion(turn, vi.fn());
    await router.streamChatCompletion(turn, vi.fn());
    await router.streamChatCompletion(turn, vi.fn());
    expect(detect).toHaveBeenCalledTimes(2);
  });

  it("handles an abort exception after partial output without reporting an engine failure", async () => {
    const { router, mlx, fallback, stop } = setup();
    const controller = new AbortController();
    vi.spyOn(mlx, "streamChatCompletion").mockImplementationOnce(async (_options, onChunk) => {
      onChunk({ type: "content", delta: "partial" });
      throw new Error("socket closed during redirect");
    });
    await expect(router.streamChatCompletion({ ...turn, signal: controller.signal }, () => controller.abort("steer")))
      .resolves.toMatchObject({ aborted: true });
    vi.stubGlobal("fetch", vi.fn(async () => answer()));
    await expect(router.streamChatCompletion(turn, vi.fn())).resolves.toMatchObject({ engine: "mlx", aborted: false });
    expect(stop).not.toHaveBeenCalled();
    expect(fallback).not.toHaveBeenCalled();
  });

  it("does not replay an ambiguous MLX completion through llama", async () => {
    const { router, mlx, fallback } = setup();
    const lost = new EngineStoppedError("connection lost before headers");
    vi.spyOn(mlx, "streamChatCompletion").mockRejectedValueOnce(lost);
    fallback.mockRejectedValue(new Error("unexpected replay"));
    await expect(router.streamChatCompletion(turn, vi.fn())).rejects.toBe(lost);
    expect(fallback).not.toHaveBeenCalled();
  });

  it("falls back for a persistently busy warm worker but tries MLX again on the next request", async () => {
    const { router, fallback } = setup();
    fallback.mockResolvedValueOnce({
      engine: "llama", aborted: false, content: "fallback", reasoning: null, loadMs: null,
      promptTokensPerSecond: null, tokensPerSecond: null, reasoningDurationMs: null,
    });
    const fetch = vi.fn(async () => answer())
      .mockResolvedValueOnce(new Response("busy", { status: 503 }))
      .mockResolvedValueOnce(new Response("still busy", { status: 503 }));
    vi.stubGlobal("fetch", fetch);
    await expect(router.streamChatCompletion(turn, vi.fn())).resolves.toMatchObject({ content: "fallback" });
    await expect(router.streamChatCompletion(turn, vi.fn())).resolves.toMatchObject({ content: "answer", engine: "mlx" });
    expect(fallback).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledTimes(3);
  });
});

describe("live run snapshot after a stop", () => {
  it("says the run is stopping until it finishes, and a steer does not", () => {
    const task = liveTask();
    expect(task.snapshot([]).stopping).toBe(false);
    // A steer interrupts one round. It is not a stop.
    const round = task.beginModelRound();
    expect(task.steer({ content: "Shorter, please" })?.delivery).toBe("redirected");
    expect(task.wasRedirectedBySteer(round.controller)).toBe(true);
    round.release();
    expect(task.snapshot([]).stopping).toBe(false);
    task.stop("user");
    expect(task.snapshot([])).toMatchObject({ active: true, stopping: true });
    task.markFinished();
    expect(task.snapshot([]).active).toBe(false);
  });
});
