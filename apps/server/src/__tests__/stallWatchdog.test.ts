import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import type { HardwareProfile } from "@cloudless/shared";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { StreamCompletionOptions } from "../engineTypes.js";
import { resolveCloudlessPaths } from "../paths.js";
import { InferenceStallError, LlamaRuntime } from "../runtime/llamaRuntime.js";
import { MlxRuntime } from "../runtime/mlxRuntime.js";

const turn: StreamCompletionOptions = {
  modelId: "test-model",
  modelPath: "/unused/test.gguf",
  contextLength: 4096,
  messages: [{ role: "user", content: "Hello" }],
};
const hardware = { tier: "standard" } as HardwareProfile;

async function fixture(backend: "llama" | "mlx") {
  const http = createServer();
  const response = new Promise<ServerResponse>((resolve) => {
    http.once("request", (_req, res) => {
      res.setHeader("Content-Type", "text/event-stream");
      resolve(res);
    });
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  onTestFinished(async () => {
    const closed = once(http, "close");
    http.close();
    http.closeAllConnections();
    await closed;
  });
  const address = http.address();
  if (!address || typeof address === "string") throw new Error("Expected a TCP port");

  // Keep the HTTP fixture independent of the child so a closed socket proves
  // that fetch itself was aborted, even when the runtime also killed its worker.
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 60000)"], { stdio: "ignore" });
  const childExit = once(child, "exit");
  onTestFinished(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await childExit;
  });
  const paths = resolveCloudlessPaths();
  const runtime = backend === "llama" ? new LlamaRuntime(paths, hardware) : new MlxRuntime(paths, hardware);
  Object.assign(runtime, {
    activeModelId: turn.modelId,
    server: { port: address.port, child, modelId: turn.modelId, contextSize: turn.contextLength, exited: false, apiKey: null },
  });
  return { runtime, child, response };
}

function timeouts(first: number, inter: number): void {
  vi.stubEnv("CLOUDLESS_FIRST_TOKEN_TIMEOUT_MS", String(first));
  vi.stubEnv("CLOUDLESS_STALL_TIMEOUT_MS", String(inter));
}

function frame(delta: Record<string, unknown>): string {
  return `data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`;
}

afterEach(() => vi.unstubAllEnvs());

describe.each(["llama", "mlx"] as const)("%s inference stall watchdog", (backend) => {
  it.each(["no headers", "headers only"])("recovers before the first byte (%s)", async (phase) => {
    timeouts(200, 10_000);
    const { runtime, child, response } = await fixture(backend);
    const failure = expect(runtime.streamChatCompletion(turn, vi.fn())).rejects.toMatchObject({
      name: "InferenceStallError",
      message: "The local model stopped responding. Try sending your message again.",
    });
    const res = await response;
    const disconnected = once(res, "close");
    if (phase === "headers only") res.flushHeaders();
    await failure;
    await disconnected;
    expect(res.writableEnded).toBe(false);
    expect(child.signalCode).toBe("SIGTERM");
    expect(runtime.getActiveModelId()).toBeNull();
  });

  it("aborts a silent stream after a reasoning token and stops the worker", async () => {
    timeouts(10_000, 150);
    const { runtime, child, response } = await fixture(backend);
    const onChunk = vi.fn();
    const failure = expect(runtime.streamChatCompletion(turn, onChunk)).rejects.toBeInstanceOf(InferenceStallError);
    const res = await response;
    const disconnected = once(res, "close");
    res.write(frame({ reasoning_content: "Considering" }));
    await failure;
    await disconnected;
    expect(onChunk).toHaveBeenCalledWith({ type: "reasoning", delta: "Considering" });
    expect(child.signalCode).toBe("SIGTERM");
    expect(runtime.getActiveModelId()).toBeNull();
  });

  it.each(["before the first token", "after a token"])("stops a worker sending only SSE noise %s", async (phase) => {
    const afterToken = phase === "after a token";
    timeouts(afterToken ? 2000 : 240, afterToken ? 240 : 2000);
    const { runtime, child, response } = await fixture(backend);
    const onChunk = vi.fn();
    const failure = expect(runtime.streamChatCompletion(turn, onChunk)).rejects.toBeInstanceOf(InferenceStallError);
    const res = await response;
    const disconnected = once(res, "close");
    if (afterToken) res.write(frame({ content: "partial" }));
    const noise = [
      ": keep-alive\n\n", "  \n\n", "data: \n\n", "data: {broken}\n\n",
      "data: null\n\n", frame({}), frame({ role: "assistant", content: "" }),
      frame({ reasoning: 5, tool_calls: [null, {}, { index: 0, function: { arguments: "" } }] }),
    ].join("");
    res.write(noise);
    const heartbeat = setInterval(() => res.write(noise), 25);
    // Bound the fixture even if a regression lets heartbeats sustain the request.
    const end = setTimeout(() => res.end("data: [DONE]\n\n"), 800);
    try {
      await failure;
      await disconnected;
      expect(res.writableEnded).toBe(false);
      expect(child.signalCode).toBe("SIGTERM");
      expect(runtime.getActiveModelId()).toBeNull();
      expect(onChunk).toHaveBeenCalledTimes(afterToken ? 1 : 0);
    } finally {
      clearInterval(heartbeat);
      clearTimeout(end);
    }
  });

  it("allows slow prefill and refreshes progress on reasoning, tool calls, content, and finish reason", async () => {
    timeouts(2000, 200);
    const { runtime, child, response } = await fixture(backend);
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    onTestFinished(() => { fetchSpy.mockRestore(); });
    const result = runtime.streamChatCompletion(turn, vi.fn());
    const assertion = expect(result).resolves.toMatchObject({
      aborted: false, reasoning: "thinking", content: "answer",
      toolCalls: [{ name: "clock" }],
    });
    const res = await response;
    res.flushHeaders();
    await delay(250);
    for (const event of [
      frame({ content: "a" }),
      frame({ reasoning_content: "thinking" }),
      frame({ tool_calls: [{ index: 0, id: "c1", function: { name: "clock" } }] }),
      frame({ tool_calls: [{ index: 0, function: { arguments: "{}" } }] }),
      frame({ content: "nswer" }),
      'data: {"choices":[{"finish_reason":"stop"}]}\n\n',
    ]) {
      res.write(event);
      await delay(70);
      res.write(": keep-alive\n\n");
      await delay(70);
    }
    // A complete SSE turn can finish before the server closes its HTTP response.
    res.write("data: [DONE]\n\n");
    await assertion;
    await delay(240);
    expect(fetchSpy.mock.calls[0]?.[1]?.signal?.aborted).toBe(false);
    expect(child.killed).toBe(false);
  });

  it("starts the first-byte deadline after model loading and warmup", async () => {
    timeouts(150, 150);
    const { runtime, child, response } = await fixture(backend);
    vi.spyOn(runtime, "ensureModelLoaded").mockImplementationOnce(() => delay(300));
    const result = runtime.streamChatCompletion(turn, vi.fn());
    (await response).end(frame({ content: "ready" }) + "data: [DONE]\n\n");
    await expect(result).resolves.toMatchObject({ content: "ready", aborted: false });
    expect(child.killed).toBe(false);
  });

  it.each(["before headers", "after content"])("preserves user Stop %s", async (phase) => {
    timeouts(300, 150);
    const { runtime, child, response } = await fixture(backend);
    const controller = new AbortController();
    const result = runtime.streamChatCompletion({ ...turn, signal: controller.signal }, () => controller.abort());
    const res = await response;
    const disconnected = once(res, "close");
    if (phase === "before headers") controller.abort();
    else res.write(frame({ content: "partial" }));
    await expect(result).resolves.toMatchObject({ aborted: true, content: phase === "before headers" ? "" : "partial" });
    await disconnected;
    expect(child.killed).toBe(false);
    expect(runtime.getActiveModelId()).toBe(turn.modelId);
  });
});

/** A llama-server `return_progress` frame: no text, only how much of the prompt it has read. */
function promptProgress(processed: number, total = 32_768): string {
  return `data: ${JSON.stringify({
    choices: [{ finish_reason: null, index: 0, delta: { role: "assistant", content: null } }],
    object: "chat.completion.chunk",
    prompt_progress: { total, cache: 0, processed, time_ms: processed },
  })}\n\n`;
}

describe("llama prompt reading longer than the first-token budget", () => {
  it("keeps a long prompt alive while the engine reports it reading further", async () => {
    // Reading takes three times the first-token budget, and each gap is longer than the token budget.
    timeouts(500, 100);
    const { runtime, child, response } = await fixture("llama");
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    onTestFinished(() => { fetchSpy.mockRestore(); });
    const result = runtime.streamChatCompletion(turn, vi.fn());
    const res = await response;
    res.flushHeaders();
    for (const processed of [2048, 4096, 6144, 8192]) {
      await delay(250);
      res.write(promptProgress(processed));
    }
    await delay(250);
    res.end(frame({ content: "Read it all." }) + 'data: {"choices":[{"finish_reason":"stop"}]}\n\n' + "data: [DONE]\n\n");
    await expect(result).resolves.toMatchObject({ content: "Read it all.", aborted: false });
    expect(child.killed).toBe(false);
    expect(runtime.getActiveModelId()).toBe(turn.modelId);
    const body = JSON.parse(String(fetchSpy.mock.calls[0]?.[1]?.body)) as Record<string, unknown>;
    expect(body.return_progress).toBe(true);
  });

  it("still stops a worker that repeats the same progress without reading further", async () => {
    timeouts(200, 2000);
    const { runtime, child, response } = await fixture("llama");
    const failure = expect(runtime.streamChatCompletion(turn, vi.fn())).rejects.toBeInstanceOf(InferenceStallError);
    const res = await response;
    const disconnected = once(res, "close");
    res.write(promptProgress(512));
    const repeat = setInterval(() => res.write(promptProgress(512)), 40);
    const end = setTimeout(() => res.end("data: [DONE]\n\n"), 1500);
    try {
      await failure;
      await disconnected;
      expect(child.signalCode).toBe("SIGTERM");
      expect(runtime.getActiveModelId()).toBeNull();
    } finally {
      clearInterval(repeat);
      clearTimeout(end);
    }
  });

  it("ignores progress frames with a missing or invalid count", async () => {
    timeouts(200, 2000);
    const { runtime, child, response } = await fixture("llama");
    const failure = expect(runtime.streamChatCompletion(turn, vi.fn())).rejects.toBeInstanceOf(InferenceStallError);
    const res = await response;
    const junk = [{}, { processed: "4096" }, { processed: null }, { processed: Number.MAX_VALUE * 10 }];
    let index = 0;
    const repeat = setInterval(() => {
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {} }], prompt_progress: junk[index++ % junk.length] })}\n\n`);
    }, 40);
    const end = setTimeout(() => res.end("data: [DONE]\n\n"), 1500);
    try {
      await failure;
      expect(child.signalCode).toBe("SIGTERM");
    } finally {
      clearInterval(repeat);
      clearTimeout(end);
    }
  });
});
