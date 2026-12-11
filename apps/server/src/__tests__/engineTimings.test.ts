import { setTimeout as delay } from "node:timers/promises";
import type { HardwareProfile } from "@cloudless/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CloudlessPaths, StreamCompletionOptions } from "../engineTypes.js";
import { effectiveContextLength } from "../hardware/profiler.js";
import { LlamaRuntime } from "../runtime/llamaRuntime.js";
import { MlxRuntime } from "../runtime/mlxRuntime.js";
import { AdaptiveInferenceRouter } from "../runtime/backendRouter.js";

const paths = {} as CloudlessPaths;
const hardware = { tier: "standard", isAppleSilicon: true } as HardwareProfile;
const turn: StreamCompletionOptions = {
  modelId: "qwen3.5-9b",
  modelPath: "/unused/model.gguf",
  contextLength: 4096,
  messages: [{ role: "user", content: "Hello" }],
};

function fixture(backend: "llama" | "mlx", warm = true) {
  const runtime = backend === "llama" ? new LlamaRuntime(paths, hardware) : new MlxRuntime(paths, hardware);
  const ready = () => Object.assign(runtime, {
    activeModelId: turn.modelId,
    server: { port: 9999, modelId: turn.modelId, contextSize: turn.contextLength, exited: false, apiKey: null },
  });
  if (warm) ready();
  vi.spyOn(runtime, "ensureModelLoaded").mockImplementation(async () => {
    if (runtime.getActiveModelId() === turn.modelId) return;
    await delay(15);
    ready();
  });
  vi.spyOn(runtime, "stop").mockImplementation(async () => {
    Object.assign(runtime, { activeModelId: null, server: null });
  });
  return runtime;
}

function stream(timings?: Record<string, unknown>) {
  const fetchMock = vi.fn(async () => new Response(
    'data: {"choices":[{"delta":{"content":"Hello"}}]}\n\n' +
    `data: ${JSON.stringify({ choices: [{ finish_reason: "stop" }], ...(timings ? { timings } : {}) })}\n\n` +
    "data: [DONE]\n\n",
    { headers: { "Content-Type": "text/event-stream" } },
  ));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("llama request options and timings", () => {
  it("sends maxTokens as max_tokens", async () => {
    const runtime = fixture("llama");
    const fetchMock = stream();
    await runtime.streamChatCompletion({ ...turn, maxTokens: 1024 }, vi.fn());
    expect(JSON.parse(String(vi.mocked(fetch).mock.calls[0]?.[1]?.body))).toMatchObject({ max_tokens: 1024 });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("keeps the request body unchanged when maxTokens is absent", async () => {
    const runtime = fixture("llama");
    stream();
    await runtime.streamChatCompletion(turn, vi.fn());
    expect(vi.mocked(fetch).mock.calls[0]?.[1]?.body).toBe(JSON.stringify({
      model: turn.modelId, messages: turn.messages, stream: true, temperature: 0.7, cache_prompt: true, return_progress: true,
    }));
  });

  it("reads prompt speed separately from generation speed", async () => {
    const runtime = fixture("llama");
    stream({ prompt_per_second: 456.78, predicted_per_second: 32.14 });
    const result = await runtime.streamChatCompletion(turn, vi.fn());
    expect(result).toMatchObject({ promptTokensPerSecond: 456.78, tokensPerSecond: 32.1 });
  });

  it.each([undefined, {}, { prompt_per_second: "fast" }, { prompt_per_second: 0 }, { prompt_per_second: -1 }])(
    "returns null for missing or invalid prompt speed (%j)", async (timings) => {
      const runtime = fixture("llama");
      stream(timings);
      const result = await runtime.streamChatCompletion(turn, vi.fn());
      expect(result.promptTokensPerSecond).toBeNull();
    },
  );
});

describe.each(["llama", "mlx"] as const)("%s load timing", (backend) => {
  it("reports load time only on the call that needs a model", async () => {
    const runtime = fixture(backend, false);
    stream();
    const first = await runtime.streamChatCompletion(turn, vi.fn());
    expect(first.loadMs).toBeTypeOf("number");
    expect(first.loadMs).toBeGreaterThan(0);
    expect(first.engine).toBe(backend);
    const second = await runtime.streamChatCompletion(turn, vi.fn());
    expect(second).toMatchObject({ engine: backend, loadMs: null, promptTokensPerSecond: null });
    await runtime.stop();
    const reloaded = await runtime.streamChatCompletion(turn, vi.fn());
    expect(reloaded.loadMs).toBeGreaterThan(0);
  });

  it("returns null timings when stopped before loading", async () => {
    const runtime = fixture(backend, false);
    const result = await runtime.streamChatCompletion({ ...turn, signal: AbortSignal.abort() }, vi.fn());
    expect(result).toMatchObject({ engine: backend, loadMs: null, promptTokensPerSecond: null, aborted: true });
    expect(runtime.ensureModelLoaded).not.toHaveBeenCalled();
  });
});

describe("MLX request options", () => {
  it("uses maxTokens and preserves the existing default", async () => {
    const runtime = fixture("mlx");
    stream();
    await runtime.streamChatCompletion({ ...turn, maxTokens: 1024 }, vi.fn());
    await runtime.streamChatCompletion(turn, vi.fn());
    const requests = vi.mocked(fetch).mock.calls.map((call) => JSON.parse(String(call[1]?.body)));
    expect(requests[0].max_tokens).toBe(1024);
    expect(requests[1].max_tokens).toBe(effectiveContextLength(turn.contextLength, hardware.tier));
  });
});

describe("router engine results", () => {
  function routerFixture(preference: "llama" | "mlx") {
    const llama = fixture("llama") as LlamaRuntime;
    const mlx = fixture("mlx") as MlxRuntime;
    vi.spyOn(mlx, "isAvailable").mockReturnValue(true);
    vi.spyOn(mlx, "detectMlx").mockResolvedValue({
      supported: true, available: true, source: "managed", command: null,
      version: null, canInstallMlx: false, uvPath: null,
    });
    stream();
    return { router: new AdaptiveInferenceRouter(paths, hardware, { llama, mlx, preference }), mlx };
  }

  it.each(["llama", "mlx"] as const)("preserves the %s result", async (backend) => {
    const { router } = routerFixture(backend);
    expect(await router.streamChatCompletion(turn, vi.fn())).toMatchObject({
      engine: backend, content: "Hello", loadMs: null, promptTokensPerSecond: null,
    });
  });

  it("reports llama after an MLX failure", async () => {
    const { router, mlx } = routerFixture("mlx");
    vi.spyOn(mlx, "streamChatCompletion").mockRejectedValueOnce(new Error("Load failed"));
    expect(await router.streamChatCompletion(turn, vi.fn())).toMatchObject({ engine: "llama", content: "Hello" });
  });

  it.each(["llama", "mlx"] as const)("labels a stopped %s route with null timings", async (backend) => {
    const { router } = routerFixture(backend);
    expect(await router.streamChatCompletion({ ...turn, signal: AbortSignal.abort() }, vi.fn())).toMatchObject({
      engine: backend, loadMs: null, promptTokensPerSecond: null, aborted: true,
    });
  });
});
