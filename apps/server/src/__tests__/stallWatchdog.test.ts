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
    server: { port: address.port, child, modelId: turn.modelId, exited: false, apiKey: null },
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

  it("allows slow prefill and keeps a stream alive on every kind of byte", async () => {
    timeouts(2000, 180);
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
    const tool = { index: 0, id: "c1", function: { name: "clock", arguments: "{}" } };
    for (const bytes of [
      frame({ reasoning_content: "thinking" }),
      ": heartbeat\n\n", ": heartbeat\n\n", ": heartbeat\n\n",
      "da", "ta: ", "{}\n\n",
      frame({ tool_calls: [tool] }),
      frame({ tool_calls: [{ index: 0, function: { arguments: "" } }] }),
      frame({ content: "answer" }),
    ]) {
      res.write(bytes);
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
