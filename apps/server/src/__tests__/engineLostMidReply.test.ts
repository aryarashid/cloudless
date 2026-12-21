import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import type { HardwareProfile } from "@cloudless/shared";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { StreamCompletionOptions } from "../engineTypes.js";
import { resolveCloudlessPaths } from "../paths.js";
import { EngineStoppedError, isLostEngineConnection } from "../runtime/engineFailure.js";
import { LlamaRuntime } from "../runtime/llamaRuntime.js";
import { MlxRuntime } from "../runtime/mlxRuntime.js";

const turn: StreamCompletionOptions = {
  modelId: "test-model",
  modelPath: "/unused/test.gguf",
  contextLength: 4096,
  messages: [{ role: "user", content: "Hello" }],
};
const hardware = { tier: "standard" } as HardwareProfile;

/** A runtime whose "engine" is a stand-in HTTP server and a separate stand-in process. */
async function fixture(backend: "llama" | "mlx", options: { closedPort?: boolean; idle?: boolean } = {}) {
  const http = createServer();
  const response = new Promise<ServerResponse>((resolve) => {
    http.once("request", (_req, res) => {
      res.setHeader("Content-Type", "text/event-stream");
      resolve(res);
    });
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const address = http.address();
  if (!address || typeof address === "string") throw new Error("Expected a TCP port");
  const closeHttp = async () => {
    if (!http.listening) return;
    const closed = once(http, "close");
    http.close();
    http.closeAllConnections();
    await closed;
  };
  onTestFinished(closeHttp);
  if (options.closedPort) await closeHttp();

  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 60000)"], { stdio: "ignore" });
  const childExit = once(child, "exit");
  onTestFinished(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await childExit;
  });
  const runtime = backend === "llama" ? new LlamaRuntime(resolveCloudlessPaths(), hardware) : new MlxRuntime(resolveCloudlessPaths(), hardware);
  Object.assign(runtime, {
    activeModelId: turn.modelId,
    server: {
      port: address.port, child, modelId: turn.modelId, contextSize: turn.contextLength, exited: false, apiKey: null,
      lastUsedAt: options.idle ? Date.now() - 600_000 : Date.now(),
    },
  });
  return { runtime, child, childExit, response, http };
}

const frame = (delta: Record<string, unknown>) => `data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`;

describe.each(["llama", "mlx"] as const)("%s engine lost mid-reply", (backend) => {
  it("retires an unresponsive idle worker before sending any prompt", async () => {
    const { runtime, child, response } = await fixture(backend, { idle: true });
    // Stop at the reload boundary. The fixture has no MLX build or llama binary.
    if (runtime instanceof LlamaRuntime) vi.spyOn(runtime, "ensureRuntime").mockRejectedValue(new Error("reloading"));
    const onChunk = vi.fn();
    const onModelLoading = vi.fn();
    const result = runtime.streamChatCompletion({ ...turn, onModelLoading }, onChunk).catch((error: unknown) => error);
    const res = await response;
    expect(res.req.url).toBe("/health");
    expect(res.req.method).toBe("GET");
    // Deliberately leave the connection open until the health check times out.
    const disconnected = once(res, "close");
    expect(await result).toBeInstanceOf(Error);
    await disconnected;
    expect(onChunk).not.toHaveBeenCalled();
    expect(onModelLoading).toHaveBeenCalledOnce();
    expect(child.signalCode).toBe("SIGTERM");
    expect(runtime.getActiveModelId()).toBeNull();
  });

  it("reuses a healthy worker after idle and skips the probe on the next warm turn", async () => {
    const { runtime, child, response, http } = await fixture(backend, { idle: true });
    const onModelLoading = vi.fn();
    const first = runtime.streamChatCompletion({ ...turn, onModelLoading }, vi.fn());
    const probe = await response;
    expect(probe.req.url).toBe("/health");
    const requests: string[] = [];
    http.on("request", (req, res) => {
      requests.push(req.method + " " + req.url);
      res.end(frame({ content: "answer" }) + "data: [DONE]\n\n");
    });
    probe.end("ok");
    await expect(first).resolves.toMatchObject({ content: "answer", aborted: false });
    await expect(runtime.streamChatCompletion(turn, vi.fn())).resolves.toMatchObject({ content: "answer", aborted: false });
    expect(requests).toEqual(["POST /v1/chat/completions", "POST /v1/chat/completions"]);
    expect(onModelLoading).not.toHaveBeenCalled();
    expect(child.signalCode).toBeNull();
  });

  it("honors Stop during the health check without replacing the idle worker", async () => {
    const { runtime, child, response } = await fixture(backend, { idle: true });
    const controller = new AbortController();
    const onModelLoading = vi.fn();
    const result = runtime.streamChatCompletion({ ...turn, onModelLoading, signal: controller.signal }, vi.fn());
    const probe = await response;
    expect(probe.req.url).toBe("/health");
    controller.abort();
    await expect(result).resolves.toMatchObject({ aborted: true });
    expect(onModelLoading).not.toHaveBeenCalled();
    expect(child.signalCode).toBeNull();
    expect(runtime.getActiveModelId()).toBe(turn.modelId);
  });

  it("says the engine stopped, not 'terminated', when its process dies part way through", async () => {
    const { runtime, child, childExit, response } = await fixture(backend);
    const onChunk = vi.fn();
    const result = runtime.streamChatCompletion(turn, onChunk).then(() => null, (error: unknown) => error);
    const res = await response;
    res.write(frame({ content: "Half a" }));
    await vi.waitFor(() => expect(onChunk).toHaveBeenCalled());
    child.kill("SIGTERM");
    await childExit;
    res.socket!.destroy();

    const error = await result;
    expect(error).toBeInstanceOf(EngineStoppedError);
    expect((error as Error).message).toBe(
      "The local AI engine stopped unexpectedly while writing this reply. Send your message again to restart it.",
    );
    expect(runtime.getActiveModelId()).toBeNull();
  });

  it("points at memory when the system killed the engine", async () => {
    const { runtime, child, childExit, response } = await fixture(backend);
    const onChunk = vi.fn();
    const result = runtime.streamChatCompletion(turn, onChunk).then(() => null, (error: unknown) => error);
    const res = await response;
    res.write(frame({ content: "Working" }));
    await vi.waitFor(() => expect(onChunk).toHaveBeenCalled());
    // The socket closes a moment before the exit is reported, as it does when the system kills it.
    res.socket!.destroy();
    child.kill("SIGKILL");
    await childExit;

    const error = await result;
    expect(error).toBeInstanceOf(EngineStoppedError);
    expect((error as Error).message).toMatch(/ran low on memory\. Close other apps or choose a smaller model, then send your message again\.$/);
  });

  it("stops a worker that dropped the connection but still runs, so the next turn starts it fresh", async () => {
    const { runtime, child, response } = await fixture(backend);
    const onChunk = vi.fn();
    const result = runtime.streamChatCompletion(turn, onChunk).then(() => null, (error: unknown) => error);
    const res = await response;
    res.write(frame({ reasoning_content: "Thinking" }));
    await vi.waitFor(() => expect(onChunk).toHaveBeenCalled());
    res.socket!.destroy();

    const error = await result;
    expect(error).toBeInstanceOf(EngineStoppedError);
    expect((error as Error).message).toBe(
      "The local AI engine lost its connection while writing this reply. Send your message again to restart it.",
    );
    expect(child.signalCode).toBe("SIGTERM");
    expect(runtime.getActiveModelId()).toBeNull();
  });

  it("says the engine is gone, not 'fetch failed', when nothing answers", async () => {
    const { runtime, child, childExit } = await fixture(backend, { closedPort: true });
    child.kill("SIGTERM");
    await childExit;
    const error = await runtime.streamChatCompletion(turn, vi.fn()).then(() => null, (failure: unknown) => failure);
    expect(error).toBeInstanceOf(EngineStoppedError);
    expect((error as Error).message).not.toMatch(/fetch failed|terminated/);
  });
});

describe("isLostEngineConnection", () => {
  it("matches only a closed or refused engine socket", () => {
    const withCause = (message: string, cause: unknown) => Object.assign(new TypeError(message), { cause });
    expect(isLostEngineConnection(new TypeError("terminated"))).toBe(true);
    expect(isLostEngineConnection(withCause("fetch failed", Object.assign(new Error("connect"), { code: "ECONNREFUSED" })))).toBe(true);
    expect(isLostEngineConnection(withCause("terminated", Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" })))).toBe(true);
    expect(isLostEngineConnection(withCause("fetch failed", Object.assign(new Error("bad"), { code: "ECONNRESET" })))).toBe(true);
    // Our own mistakes and the engine's own error replies keep their messages.
    expect(isLostEngineConnection(withCause("fetch failed", new TypeError("Invalid header value")))).toBe(false);
    expect(isLostEngineConnection(new TypeError("Cannot read properties of undefined"))).toBe(false);
    expect(isLostEngineConnection(new Error("The AI engine returned an error (500)."))).toBe(false);
    expect(isLostEngineConnection("terminated")).toBe(false);
  });
});
