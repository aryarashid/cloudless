import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { BrowserPreviewSnapshot, ChatStreamEvent, HardwareProfile, ModelState } from "@cloudless/shared";
import type {
  ChatCompletionInputMessage,
  CloudlessPaths,
  IBrowserPreviewController,
  IDeviceBridgeController,
  IImageRuntime,
  ILlamaRuntime,
  IModelManager,
  ISetupOrchestrator,
  StreamCompletionOptions,
  StreamCompletionResult,
  StreamChunk,
} from "../engineTypes.js";
import { getModelDefinition } from "../models/catalog.js";
import { createApiServer } from "../routes/api.js";
import {
  compactHistoryIfNeeded,
  executeOrchestratorTool,
  groupMessages,
  messageTokenCost,
  planSwarm,
  runAgentSwarm,
  runSubagent,
  SUMMARY_HEADER,
  trimMessagesToContext,
  type OrchestratorDeps,
  type ResolvedSubagentModel,
} from "../runtime/agentOrchestrator.js";
import { CloudlessDatabase } from "../storage/database.js";
import { InferenceStallError } from "../runtime/llamaRuntime.js";

const tmpDirs: string[] = [];
function makeTmpDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tmpDirs.length) rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

function result(content: string, extra: Partial<StreamCompletionResult> = {}): StreamCompletionResult {
  return { engine: "llama", loadMs: null, promptTokensPerSecond: null, content, reasoning: null, reasoningDurationMs: null, tokensPerSecond: 30, aborted: false, finishReason: "stop", ...extra };
}

/* ------------------------------------------------------------------------ */
/* Context trimming                                                          */
/* ------------------------------------------------------------------------ */

describe("group-aware context trimming", () => {
  it("S17: always fits the budget, even with a huge system prompt, tool-call arguments and images", () => {
    const budget = (contextLength: number) => Math.max(1024, Math.floor(contextLength * 0.75));
    const image = { type: "image_url" as const, image_url: { url: "data:image/png;base64,AAAA" } };
    const history: ChatCompletionInputMessage[] = [];
    for (let i = 0; i < 6; i++) {
      history.push({ role: "user", content: [{ type: "text", text: `turn ${i}` }, image, image] });
      history.push({ role: "assistant", content: "", tool_calls: [{ id: `w${i}`, type: "function", function: { name: "workspace_write_file", arguments: JSON.stringify({ path: "a.ts", content: "y".repeat(40_000) }) } }] });
      history.push({ role: "tool", tool_call_id: `w${i}`, content: JSON.stringify({ ok: true }) });
      history.push({ role: "assistant", content: "z".repeat(5_000) });
    }
    const active: ChatCompletionInputMessage[] = [
      { role: "user", content: [{ type: "text", text: "now do it again" }, image, image, image] },
      { role: "assistant", content: "", tool_calls: [{ id: "big", type: "function", function: { name: "workspace_write_file", arguments: JSON.stringify({ path: "b.ts", content: "q".repeat(60_000) }) } }] },
      { role: "tool", tool_call_id: "big", content: JSON.stringify({ ok: true, diff: "d".repeat(30_000) }) },
    ];
    let sawCompacted = false;
    for (const contextLength of [1024, 2048, 4096, 8192]) {
      for (const systemSize of [10, 20_000, 200_000]) {
        const messages: ChatCompletionInputMessage[] = [{ role: "system", content: "s".repeat(systemSize) }, ...history, ...active];
        const trimmed = trimMessagesToContext(messages, contextLength);
        const total = trimmed.reduce((sum, message) => sum + messageTokenCost(message), 0);
        expect(total, `${contextLength}/${systemSize}`).toBeLessThanOrEqual(budget(contextLength));
        if (trimmed.some((m) => m.tool_calls?.some((c) => c.function.arguments.includes("_compacted")))) sawCompacted = true;
        if (contextLength === 1024 && systemSize === 200_000) {
          // The tightest case reaches the last stages: a clamped system prompt, and the request itself kept.
          expect(String(trimmed[0]?.content).length).toBeLessThan(systemSize);
          expect(trimmed.filter((m) => m.role === "user")).toHaveLength(1);
          expect(JSON.stringify(trimmed)).toContain("now do it again");
        }
        expect(trimmed[0]?.role).toBe("system");
        expect(trimmed.some((m) => m.role === "user")).toBe(true);
        // No orphaned tool results, and every remaining tool-call argument is valid JSON.
        const callIds = new Set(trimmed.flatMap((m) => m.tool_calls?.map((c) => c.id) ?? []));
        for (const m of trimmed) {
          if (m.role === "tool") expect(callIds.has(m.tool_call_id!)).toBe(true);
          for (const c of m.tool_calls ?? []) expect(() => JSON.parse(c.function.arguments)).not.toThrow();
        }
      }
    }
    // Some budgets keep the write call but only after compacting its huge arguments.
    expect(sawCompacted).toBe(true);
  });

  it("S17: reserves room for tool schemas and compacts tool-call arguments before clamping the request", () => {
    const request = `Please ${"carefully ".repeat(400)}refactor the module`;
    const messages: ChatCompletionInputMessage[] = [
      { role: "system", content: "You are helpful." },
      { role: "user", content: request },
      { role: "assistant", content: "", tool_calls: [{ id: "w", type: "function", function: { name: "workspace_write_file", arguments: JSON.stringify({ path: "a.ts", content: "q".repeat(12_000) }) } }] },
      { role: "tool", tool_call_id: "w", content: JSON.stringify({ ok: true }) },
    ];
    const total = (list: ChatCompletionInputMessage[]) => list.reduce((sum, m) => sum + messageTokenCost(m), 0);
    // The request fits once the bulky arguments go: it stays whole and the arguments are compacted.
    const trimmed = trimMessagesToContext(messages, 4096);
    expect(trimmed.find((m) => m.role === "user")?.content).toBe(request);
    expect(trimmed.find((m) => m.tool_calls)?.tool_calls?.[0]?.function.arguments).toContain("_compacted");
    expect(total(trimmed)).toBeLessThanOrEqual(3072);

    // Reserved tokens come out of the budget.
    const reserved = trimMessagesToContext(messages, 8192, 5_000);
    expect(total(reserved)).toBeLessThanOrEqual(6144 - 5_000);
    expect(total(trimMessagesToContext(messages, 8192))).toBeGreaterThan(6144 - 5_000);
    // Absurd reservations still leave a small, valid prompt.
    const tiny = trimMessagesToContext(messages, 2048, 1_000_000);
    expect(total(tiny)).toBeLessThanOrEqual(256);
    expect(tiny.some((m) => m.role === "user")).toBe(true);
  });

  it("never drops the user request or the active tool exchange when a tool result is huge", () => {
    const huge = JSON.stringify({ ok: true, markdown: "x".repeat(200_000) });
    const messages: ChatCompletionInputMessage[] = [
      { role: "system", content: "You are helpful." },
      { role: "user", content: "old question" },
      { role: "assistant", content: "old answer" },
      { role: "user", content: "Read this page and summarize it" },
      { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "web_fetch", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "c1", name: "web_fetch", content: huge },
    ];
    const trimmed = trimMessagesToContext(messages, 4096);
    expect(trimmed[0]?.role).toBe("system");
    expect(trimmed.some((m) => m.role === "user" && m.content === "Read this page and summarize it")).toBe(true);
    const toolIndex = trimmed.findIndex((m) => m.role === "tool");
    expect(toolIndex).toBeGreaterThan(0);
    expect(trimmed[toolIndex - 1]?.tool_calls?.[0]?.id).toBe("c1");
    const tool = trimmed[toolIndex]!;
    expect(Buffer.byteLength(tool.content as string)).toBeLessThanOrEqual(16 * 1024);
    expect(JSON.parse(tool.content as string).truncated).toBe(true);
    const total = trimmed.reduce((sum, m) => sum + messageTokenCost(m), 0);
    expect(total).toBeLessThanOrEqual(Math.floor(4096 * 0.75) + 64);
  });

  it("drops earlier tool exchanges as whole groups and starts history on a user turn", () => {
    const groups = groupMessages([
      { role: "user", content: "a" },
      { role: "assistant", content: null, tool_calls: [{ id: "t", type: "function", function: { name: "x", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "t", content: "r" },
      { role: "tool", tool_call_id: "orphan?", content: "r2" },
      { role: "assistant", content: "done" },
    ]);
    expect(groups.map((g) => g.length)).toEqual([1, 3, 1]);

    const filler = "y".repeat(6_000);
    const trimmed = trimMessagesToContext([
      { role: "system", content: "sys" },
      { role: "user", content: filler },
      { role: "assistant", content: null, tool_calls: [{ id: "t1", type: "function", function: { name: "x", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "t1", content: filler },
      { role: "assistant", content: "earlier reply" },
      { role: "user", content: "latest" },
    ], 2048);
    expect(trimmed.map((m) => m.role)).toEqual(["system", "user"]);
    expect(trimmed[1]?.content).toBe("latest");
  });

  it("counts images at a fixed cost instead of data URL length", () => {
    const withImage: ChatCompletionInputMessage = {
      role: "user",
      content: [{ type: "text", text: "what is this" }, { type: "image_url", image_url: { url: `data:image/png;base64,${"A".repeat(500_000)}` } }],
    };
    expect(messageTokenCost(withImage)).toBeLessThan(1_000);
    const trimmed = trimMessagesToContext([{ role: "system", content: "s" }, withImage], 4096);
    expect(Array.isArray(trimmed[1]?.content)).toBe(true);
  });
});

/* ------------------------------------------------------------------------ */
/* Rolling compaction                                                        */
/* ------------------------------------------------------------------------ */

describe("rolling context compaction", () => {
  const long = (n: number) => `${"word ".repeat(n)}`.trim();
  function history(count: number): { messages: ChatCompletionInputMessage[]; keys: string[] } {
    const messages: ChatCompletionInputMessage[] = [{ role: "system", content: "base system" }];
    const keys: string[] = [];
    for (let i = 0; i < count; i++) {
      messages.push({ role: i % 2 === 0 ? "user" : "assistant", content: `${i}: ${long(300)}` });
      keys.push(`m${i}`);
    }
    return { messages, keys };
  }

  it("leaves short conversations alone", async () => {
    const { messages, keys } = history(4);
    let calls = 0;
    const out = await compactHistoryIfNeeded({ messages, keys, contextLength: 1024, summarize: async () => { calls++; return "s"; } });
    expect(calls).toBe(0);
    expect(out.messages).toBe(messages);
  });

  it("summarizes older turns into the system message, then reuses the cached summary", async () => {
    const { messages, keys } = history(13);
    const transcripts: string[] = [];
    const summarize = async (t: string) => { transcripts.push(t); return "- user is building a portfolio\n- uses /api/images/abc"; };
    const first = await compactHistoryIfNeeded({ messages, keys, contextLength: 4096, summarize });
    expect(transcripts).toHaveLength(1);
    expect(first.compacted?.summarizedMessages).toBeGreaterThan(0);
    expect(first.messages[0]?.role).toBe("system");
    expect(first.messages[0]?.content).toContain("base system");
    expect(first.messages[0]?.content).toContain(SUMMARY_HEADER);
    expect(first.messages.filter((m) => m.role === "system")).toHaveLength(1);
    expect(first.messages[1]?.role).toBe("user");
    expect(first.messages.at(-1)?.content).toContain("12:");

    // Next turn: one more short exchange. The cached summary still fits, so no new summary call.
    const next = history(13);
    next.messages.push({ role: "assistant", content: "ok" }, { role: "user", content: "and now?" });
    next.keys.push("m13", "m14");
    const second = await compactHistoryIfNeeded({ ...next, contextLength: 4096, summarize, cache: first.cache });
    expect(transcripts).toHaveLength(1);
    expect(second.messages[0]?.content).toContain(SUMMARY_HEADER);
    expect(second.messages.at(-1)?.content).toBe("and now?");

    // An edited early message changes its key, so the cache no longer applies.
    const edited = history(13);
    edited.keys[0] = "m0-edited";
    await compactHistoryIfNeeded({ ...edited, contextLength: 4096, summarize, cache: first.cache });
    expect(transcripts).toHaveLength(2);
  });

  it("propagates summary failures so callers can fall back to trimming", async () => {
    const { messages, keys } = history(13);
    await expect(compactHistoryIfNeeded({ messages, keys, contextLength: 4096, summarize: async () => "" })).rejects.toThrow();
  });
});

/* ------------------------------------------------------------------------ */
/* Subagents and swarm scheduling                                            */
/* ------------------------------------------------------------------------ */

const MODELS: Record<string, ResolvedSubagentModel> = {
  fast: { modelId: "m-fast", modelPath: "/m/fast", contextLength: 8192, modelName: "Fast", tier: "fast" },
  balanced: { modelId: "m-bal", modelPath: "/m/bal", contextLength: 8192, modelName: "Balanced", tier: "balanced" },
  smart: { modelId: "m-smart", modelPath: "/m/smart", contextLength: 8192, modelName: "Smart", tier: "smart" },
};

function swarmDeps(
  stream: (opts: StreamCompletionOptions) => StreamCompletionResult,
  overrides: Partial<OrchestratorDeps> = {},
): { deps: OrchestratorDeps; events: ChatStreamEvent[]; loads: string[]; queueDepth: () => number } {
  const events: ChatStreamEvent[] = [];
  const loads: string[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const deps: OrchestratorDeps = {
    runtime: {
      streamChatCompletion: async (opts: StreamCompletionOptions) => {
        loads.push(opts.modelId);
        return stream(opts);
      },
    },
    useRuntime: async (run) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try { return await run(); } finally { inFlight--; }
    },
    resolveModel: (tier) => MODELS[tier ?? "balanced"]!,
    activeModelId: () => "m-smart",
    parentModelId: "m-bal",
    caps: { imageAvailable: false, webAccessEnabled: false, workspacePath: "/tmp/workspace" },
    toolContext: { signal: new AbortController().signal, generatedImages: [] },
    emit: (event) => events.push(event),
    ...overrides,
  };
  return { deps, events, loads, queueDepth: () => maxInFlight };
}

describe("local multi-agent orchestrator", () => {
  it("groups swarm tasks by model: loaded model first, parent model last, results in task order", async () => {
    const { deps, events, loads, queueDepth } = swarmDeps((opts) => {
      const task = String(opts.messages.find((m) => m.role === "user")?.content);
      return result(`report for ${task}`);
    });
    const tasks = [
      { role: "a", task: "T0", tier: "balanced" as const, readOnly: true },
      { role: "b", task: "T1", tier: "fast" as const, readOnly: true },
      { role: "c", task: "T2", tier: "smart" as const, readOnly: true },
      { role: "d", task: "T3", tier: "fast" as const, readOnly: true },
    ];
    const plan = planSwarm(tasks, deps);
    expect(plan.map((g) => g.model.modelId)).toEqual(["m-smart", "m-fast", "m-bal"]);
    const results = await runAgentSwarm(tasks, deps);
    expect(loads).toEqual(["m-smart", "m-fast", "m-fast", "m-bal"]);
    expect(results.map((r) => r.summary)).toEqual(["report for T0", "report for T1", "report for T2", "report for T3"]);
    expect(queueDepth()).toBe(1);
    const updates = events.filter((e) => e.type === "subagent_update");
    expect(updates).toHaveLength(8);
    expect(updates.filter((e) => e.type === "subagent_update" && e.subagent.status === "done")).toHaveLength(4);
    // Each helper's record says which size its call asked for.
    const asked = new Map(updates.flatMap((e) => e.type === "subagent_update" ? [[e.subagent.role, e.subagent.asked]] : []));
    expect(Object.fromEntries(asked)).toEqual({ a: "balanced", b: "fast", c: "smart", d: "fast" });
  });

  it("keeps each helper's own size when two sizes share one model, whichever comes first", async () => {
    // A set where the Balanced seat is empty: balanced and smart both run on the Smart-seat model.
    const shared = (tier: "balanced" | "smart"): ResolvedSubagentModel => ({ ...MODELS.smart!, tier });
    for (const order of [["balanced", "smart"], ["smart", "balanced"]] as const) {
      const thinking = new Map<string, boolean | undefined>();
      const { deps, events, loads } = swarmDeps((opts) => {
        thinking.set(String(opts.messages.find((m) => m.role === "user")?.content), opts.enableThinking);
        return result("ok");
      }, { resolveModel: (tier) => (tier === "fast" ? MODELS.fast! : shared(tier === "smart" ? "smart" : "balanced")) });
      const results = await runAgentSwarm(order.map((tier) => ({ role: tier, task: `task ${tier}`, tier, readOnly: true })), deps);
      expect(loads).toEqual(["m-smart", "m-smart"]);
      expect(results.map((r) => r.tier)).toEqual([...order]);
      const shown = new Map(events.flatMap((e) => e.type === "subagent_update" ? [[e.subagent.role, e.subagent.tier]] : []));
      expect(Object.fromEntries(shown)).toEqual({ balanced: "balanced", smart: "smart" });
      // Only the smart helper keeps the model's own thinking default.
      expect(thinking.get("task balanced")).toBe(false);
      expect(thinking.get("task smart")).toBeUndefined();
    }
  });

  it("leaves the asked-for size out of a helper's record when its call named none", async () => {
    const { deps, events } = swarmDeps(() => result("done"));
    await runSubagent({ role: "plain", task: "T", readOnly: true }, deps);
    const updates = events.flatMap((e) => e.type === "subagent_update" ? [e.subagent] : []);
    expect(updates.length).toBeGreaterThan(0);
    expect(updates.every((u) => !("asked" in u))).toBe(true);
  });

  it("enforces read-only tools at dispatch, caps summaries, and refuses nested delegation", async () => {
    let round = 0;
    const seenTools: string[][] = [];
    const { deps, events } = swarmDeps((opts) => {
      round++;
      seenTools.push(opts.tools?.map((t) => t.function.name) ?? []);
      if (round === 1) {
        return result("", {
          toolCalls: [
            { id: "w1", name: "workspace_write_file", arguments: JSON.stringify({ path: "a.txt", content: "x" }) },
            { id: "d1", name: "delegate_subagent", arguments: JSON.stringify({ role: "x", task: "y" }) },
          ],
        });
      }
      const toolResults = opts.messages.filter((m) => m.role === "tool").map((m) => String(m.content));
      expect(toolResults.every((c) => c.includes("not available here"))).toBe(true);
      return result("z".repeat(10_000));
    });
    const outcome = await executeOrchestratorTool(
      { id: "c", name: "delegate_subagent", arguments: JSON.stringify({ role: "reviewer", task: "Review the code" }) },
      deps,
      0,
    );
    expect(outcome.ok).toBe(true);
    const payload = JSON.parse(outcome.content) as { summary: string; role: string };
    expect(payload.role).toBe("reviewer");
    expect(Buffer.byteLength(payload.summary)).toBeLessThanOrEqual(4 * 1024);
    expect(seenTools[0]).toContain("workspace_read_file");
    expect(seenTools[0]).not.toContain("workspace_write_file");
    expect(seenTools[0]).not.toContain("delegate_subagent");
    expect(events.some((e) => e.type === "subagent_update" && e.subagent.status === "running")).toBe(true);

    const nested = await executeOrchestratorTool(
      { id: "n", name: "run_agent_swarm", arguments: JSON.stringify({ tasks: [{ role: "x", task: "y" }] }) },
      deps,
      1,
    );
    expect(nested.ok).toBe(false);
    expect(nested.content).toContain("cannot start other subagents");

    const tooMany = await executeOrchestratorTool(
      { id: "m", name: "run_agent_swarm", arguments: JSON.stringify({ tasks: Array.from({ length: 5 }, () => ({ role: "x", task: "y" })) }) },
      deps,
      0,
    );
    expect(tooMany.ok).toBe(false);
  });

  it("reports a failing subagent without failing the swarm", async () => {
    const { deps, events } = swarmDeps((opts) => {
      if (opts.modelId === "m-fast") throw new Error("engine crashed");
      return result("fine");
    });
    const results = await runAgentSwarm([
      { role: "a", task: "one", tier: "fast", readOnly: true },
      { role: "b", task: "two", tier: "smart", readOnly: true },
    ], deps);
    expect(results.map((r) => r.ok)).toEqual([false, true]);
    expect(events.some((e) => e.type === "subagent_update" && e.subagent.status === "error")).toBe(true);
  });
});

/* ------------------------------------------------------------------------ */
/* HTTP contracts: approvals, vision, preview, extraction, regenerate         */
/* ------------------------------------------------------------------------ */

const hardware: HardwareProfile = {
  platform: "darwin", arch: "arm64", cpuModel: "Apple M4", cpuCores: 10,
  totalMemoryBytes: 16 * 1024 ** 3, totalMemoryGB: 16, availableMemoryGB: 10,
  freeDiskBytes: 200 * 1024 ** 3, freeDiskGB: 200, isAppleSilicon: true, gpuName: "Apple M4",
  gpuAcceleration: "metal", tier: "standard", tierLabel: "Standard", summary: "Apple M4 · 16 GB",
};

const INSTALLED: ModelState[] = [{
  definition: getModelDefinition("qwen3.5-9b")!,
  status: "installed", progress: 1, downloadedBytes: 1, totalBytes: 1, speedBytesPerSec: 0, etaSeconds: null,
  localPath: "/tmp/9b.gguf", error: null, recommended: true, recommendedRole: "smart", isActive: false, isLoading: false,
}];

type StreamFn = (opts: StreamCompletionOptions, onChunk: (chunk: StreamChunk) => void, call: number) => Promise<StreamCompletionResult>;

const HARNESS_TOKEN = "orchestrator-test-token";

async function startHarness(stream: StreamFn, options: {
  browserPreview?: IBrowserPreviewController;
  deviceBridge?: IDeviceBridgeController;
  imageRuntime?: IImageRuntime;
  supportsVision?: boolean;
} = {}) {
  const { supportsVision, ...extras } = options;
  const dir = makeTmpDir("cloudless-orch-api-");
  const db = new CloudlessDatabase(path.join(dir, "db.sqlite"));
  let call = 0;
  const calls: StreamCompletionOptions[] = [];
  const runtime = Object.assign(new EventEmitter(), {
    detectRuntime: async () => ({ path: "/bin/llama", source: "bundled" as const }),
    ensureRuntime: async () => "/bin/llama",
    getRuntimeInfo: () => ({ ready: true, source: "bundled" as const, path: "/bin/llama", progress: 1 }),
    getActiveModelId: () => "qwen3.5-9b",
    getLoadingModelId: () => null,
    ensureModelLoaded: async () => {},
    streamChatCompletion: async (opts: StreamCompletionOptions, onChunk: (chunk: StreamChunk) => void) => {
      calls.push(opts);
      call += 1;
      return stream(opts, onChunk, call);
    },
    generateQuickTitle: async () => null,
    stop: async () => {},
    ...(supportsVision === undefined ? {} : { supportsVision: () => supportsVision }),
  }) as unknown as ILlamaRuntime;
  const modelManager = Object.assign(new EventEmitter(), {
    initialize: async () => {}, getHardware: () => hardware, getModels: () => INSTALLED,
    getModel: (id: string) => INSTALLED.find((m) => m.definition.id === id), getRecommendedModels: () => INSTALLED,
    getInstalledModels: () => INSTALLED, startDownload: async () => INSTALLED[0]!, cancelDownload: () => {},
    deleteModel: async () => {}, markActive: () => {}, getCatalog: () => INSTALLED.map((m) => m.definition),
  }) as unknown as IModelManager;
  const setup = Object.assign(new EventEmitter(), {
    getStatus: () => ({ readyForChat: true }), startAutoSetup: async () => {}, refresh: async () => ({}),
  }) as unknown as ISetupOrchestrator;
  const paths: CloudlessPaths = {
    dataDir: dir, modelsDir: dir, imageModelsDir: dir, imagesDir: dir, runtimeDir: dir, sdRuntimeDir: dir,
    dbPath: path.join(dir, "db.sqlite"), logsDir: dir,
  };
  const server = createApiServer({ db, hardware, modelManager, runtime, setup, paths, apiToken: HARNESS_TOKEN, ...extras });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const send = (method: string, route: string, body?: unknown) => fetch(`${base}${route}`, {
    method,
    headers: { "X-Cloudless-Token": HARNESS_TOKEN, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const post = (route: string, body: unknown) => send("POST", route, body);
  const conversation = async () => ((await (await post("/api/conversations", { modelId: "auto" })).json()) as { id: string }).id;
  return {
    dir, db, base, post, send, conversation, calls,
    async close() { await server.closeAll(); db.close(); },
  };
}

/** Reads an SSE response, calling `onEvent` for each event as it arrives. */
async function readEvents(res: Response, onEvent: (event: ChatStreamEvent) => void | Promise<void> = () => {}): Promise<ChatStreamEvent[]> {
  const events: ChatStreamEvent[] = [];
  const decoder = new TextDecoder();
  let pending = "";
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    pending += decoder.decode(chunk, { stream: true });
    let idx: number;
    while ((idx = pending.indexOf("\n\n")) !== -1) {
      const frame = pending.slice(0, idx);
      pending = pending.slice(idx + 2);
      if (!frame.startsWith("data: ")) continue;
      const event = JSON.parse(frame.slice(6)) as ChatStreamEvent;
      events.push(event);
      await onEvent(event);
    }
  }
  return events;
}

describe("agent HTTP contracts", () => {
  it("suspends workspace commands on an approval gate, approves commands one at a time, and keeps allow_session for writes", async () => {
    const commands = ["echo approved-run", "echo second-run"];
    const h = await startHarness(async (opts, onChunk, call) => {
      if (call === 1 || call === 3) {
        return result("", { toolCalls: [{ id: `c${call}`, name: "workspace_run_command", arguments: JSON.stringify({ command: commands[call === 1 ? 0 : 1] }) }] });
      }
      if (call === 5 || call === 7) {
        const file = call === 5 ? "notes.txt" : "more.txt";
        return result("", { toolCalls: [{ id: `c${call}`, name: "workspace_write_file", arguments: JSON.stringify({ path: file, content: "hi" }) }] });
      }
      const last = opts.messages.at(-1);
      onChunk({ type: "content", delta: "done" });
      return result(`done ${String(last?.content).slice(0, 20)}`);
    });
    try {
      const id = await h.conversation();
      const link = await h.post(`/api/conversations/${id}/workspace`, { path: h.dir });
      expect(link.status).toBe(200);

      // Turn 1: commands refuse allow_session (the approval keeps waiting), then run once.
      const first = await readEvents(await h.post(`/api/conversations/${id}/messages`, { content: "run the tests" }), async (event) => {
        if (event.type !== "approval_required") return;
        expect(event.approval.detail).toBe("echo approved-run");
        expect(event.approval.risk).toBe("command");
        const wrong = await h.post(`/api/conversations/other/approvals/${event.approval.id}`, { decision: "allow" });
        expect(wrong.status).toBe(404);
        const session = await h.post(`/api/conversations/${id}/approvals/${event.approval.id}`, { decision: "allow_session" });
        expect(session.status).toBe(400);
        expect(((await session.json()) as { error: string }).error).toContain("one at a time");
        const ok = await h.post(`/api/conversations/${id}/approvals/${event.approval.id}`, { decision: "allow" });
        expect(ok.status).toBe(200);
      });
      expect(first.some((e) => e.type === "approval_resolved" && e.decision === "allow")).toBe(true);
      const firstResult = first.find((e) => e.type === "tool_result");
      expect(firstResult?.type === "tool_result" && firstResult.ok).toBe(true);
      expect(String(h.calls[1]?.messages.at(-1)?.content)).toContain("approved-run");

      // Turn 2: the next command asks again; deny it.
      const second = await readEvents(await h.post(`/api/conversations/${id}/messages`, { content: "again" }), async (event) => {
        if (event.type === "approval_required") {
          expect(event.approval.detail).toBe("echo second-run");
          await h.post(`/api/conversations/${id}/approvals/${event.approval.id}`, { decision: "deny" });
        }
      });
      expect(second.some((e) => e.type === "approval_resolved" && e.decision === "deny")).toBe(true);
      const denied = JSON.parse(String(h.calls[3]?.messages.at(-1)?.content)) as { denied?: boolean };
      expect(denied.denied).toBe(true);
      expect(second.some((event) => event.type === "done")).toBe(true);

      // Turn 3: file writes can still be allowed for the session...
      const third = await readEvents(await h.post(`/api/conversations/${id}/messages`, { content: "save notes" }), async (event) => {
        if (event.type === "approval_required") {
          expect(event.approval.risk).toBe("write");
          expect((await h.post(`/api/conversations/${id}/approvals/${event.approval.id}`, { decision: "allow_session" })).status).toBe(200);
        }
      });
      expect(third.some((e) => e.type === "approval_resolved" && e.decision === "allow_session")).toBe(true);
      expect(existsSync(path.join(h.dir, "notes.txt"))).toBe(true);

      // Turn 4: ...so the next write runs without asking.
      const fourth = await readEvents(await h.post(`/api/conversations/${id}/messages`, { content: "save more" }));
      expect(fourth.some((e) => e.type === "approval_required")).toBe(false);
      expect(existsSync(path.join(h.dir, "more.txt"))).toBe(true);
    } finally {
      await h.close();
    }
  });

  it("S1/S3: scopes approvals to the pinned workspace and denies them when the folder is relinked or the chat deleted", async () => {
    const root = realpathSync(makeTmpDir("cloudless-s1-"));
    const a = path.join(root, "a");
    const b = path.join(root, "b");
    mkdirSync(a);
    mkdirSync(b);
    const steps: Record<number, { name: string; args: Record<string, unknown> }> = {
      1: { name: "workspace_run_command", args: { command: "touch one" } },
      3: { name: "workspace_write_file", args: { path: "two", content: "2" } },
      5: { name: "workspace_write_file", args: { path: "three", content: "3" } },
      7: { name: "workspace_write_file", args: { path: "four", content: "4" } },
      9: { name: "workspace_write_file", args: { path: "notes.txt", content: `${"line\n".repeat(50)}tail` } },
      11: { name: "workspace_run_command", args: { command: "touch six" } },
    };
    const h = await startHarness(async (_opts, onChunk, call) => {
      const step = steps[call];
      if (step) return result("", { toolCalls: [{ id: `t${call}`, name: step.name, arguments: JSON.stringify(step.args) }] });
      onChunk({ type: "content", delta: "ok" });
      return result("ok");
    });
    try {
      const id = await h.conversation();
      const link = (target: string) => h.post(`/api/conversations/${id}/workspace`, { path: target });
      const turn = (content: string, onApproval?: (approval: Extract<ChatStreamEvent, { type: "approval_required" }>["approval"]) => Promise<void>) =>
        h.post(`/api/conversations/${id}/messages`, { content }).then((res) => readEvents(res, async (event) => {
          if (event.type === "approval_required") await onApproval?.(event.approval);
        }));
      expect((await link(a)).status).toBe(200);

      // Relinking while an approval waits denies it at once; nothing runs in either folder.
      const first = await turn("one", async (approval) => {
        expect(approval.workspacePath).toBe(a);
        expect((await link(b)).status).toBe(200);
      });
      expect(first.some((e) => e.type === "approval_resolved" && e.decision === "deny")).toBe(true);
      expect(existsSync(path.join(a, "one")) || existsSync(path.join(b, "one"))).toBe(false);

      // A session grant in folder b covers later turns in b...
      await turn("two", async (approval) => {
        expect(approval.workspacePath).toBe(b);
        await h.post(`/api/conversations/${id}/approvals/${approval.id}`, { decision: "allow_session" });
      });
      expect(existsSync(path.join(b, "two"))).toBe(true);
      const third = await turn("three");
      expect(third.some((e) => e.type === "approval_required")).toBe(false);
      expect(existsSync(path.join(b, "three"))).toBe(true);

      // ...but relinking (even to the same folder) clears it.
      expect((await link(b)).status).toBe(200);
      const fourth = await turn("four", async (approval) => {
        await h.post(`/api/conversations/${id}/approvals/${approval.id}`, { decision: "deny" });
      });
      expect(fourth.some((e) => e.type === "approval_required")).toBe(true);
      expect(existsSync(path.join(b, "four"))).toBe(false);

      // Write approvals carry the folder and the complete content.
      await turn("five", async (approval) => {
        expect(approval).toMatchObject({ risk: "write", workspacePath: b, fullContent: `${"line\n".repeat(50)}tail` });
        expect(approval.detail).toContain("notes.txt");
        await h.post(`/api/conversations/${id}/approvals/${approval.id}`, { decision: "deny" });
      });

      // Deleting the conversation denies a waiting approval.
      await turn("six", async () => {
        expect((await h.send("DELETE", `/api/conversations/${id}`)).status).toBe(200);
      });
      expect(existsSync(path.join(b, "six"))).toBe(false);
    } finally {
      await h.close();
    }
  });

  it("does not retry a stalled engine as text when the turn has images", async () => {
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAMAAAACAQMAAACnuvRZAAAAA1BMVEX/AAAZ4gk3AAAADElEQVQI12NgYGAAAAAEAAEnNCcKAAAAAElFTkSuQmCC";
    const h = await startHarness(async () => { throw new InferenceStallError(); }, { supportsVision: true });
    try {
      const id = await h.conversation();
      const events = await readEvents(await h.post(`/api/conversations/${id}/messages`, {
        content: "what is this?",
        attachments: [{ name: "shot.png", content: "", size: 16, kind: "image", dataUrl: `data:image/png;base64,${png}` }],
      }));
      expect(h.calls).toHaveLength(1);
      expect(events.find((e) => e.type === "error")).toMatchObject({ error: expect.stringContaining("stopped responding") });
    } finally {
      await h.close();
    }
  });

  it("stores vision images on disk, sends them on the latest turn, and falls back to text when the engine refuses", async () => {
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAMAAAACAQMAAACnuvRZAAAAA1BMVEX/AAAZ4gk3AAAADElEQVQI12NgYGAAAAAEAAEnNCcKAAAAAElFTkSuQmCC";
    const dataUrl = `data:image/png;base64,${png}`;
    const sentImages: string[] = [];
    const h = await startHarness(async (opts, onChunk, call) => {
      const user = opts.messages.findLast((m) => m.role === "user");
      if (Array.isArray(user?.content)) {
        for (const part of user.content) if (part.type === "image_url") sentImages.push(part.image_url.url);
      }
      if (call === 1) {
        expect(Array.isArray(user?.content)).toBe(true);
        throw new Error("image input is not supported");
      }
      if (call === 2) {
        expect(typeof user?.content).toBe("string");
        expect(String(user?.content)).toContain("cannot view images");
      }
      onChunk({ type: "content", delta: "I can't see it" });
      return result("I can't see it");
    }, { supportsVision: true });
    try {
      const id = await h.conversation();
      const events = await readEvents(await h.post(`/api/conversations/${id}/messages`, {
        content: "what is in this picture?",
        attachments: [{ name: "shot.png", content: "", size: 16, kind: "image", dataUrl }],
      }));
      const echo = events.find((e) => e.type === "user_message");
      expect(echo?.type === "user_message" && echo.message.attachments?.[0]?.dataUrl).toBeFalsy();
      expect(events.some((e) => e.type === "done")).toBe(true);
      expect(sentImages[0]).toBe(dataUrl);

      // S15: SQLite keeps a local URL, not base64; the bytes live on disk and are served by magic bytes.
      const stored = h.db.listMessages(id)[0]!.attachments![0]!;
      expect(stored.dataUrl).toBeUndefined();
      expect(stored.imageUrl).toMatch(/^\/api\/images\/attach_[a-f0-9]{32}$/);
      expect(readdirSync(path.join(h.dir, "attachments"))).toHaveLength(1);
      const served = await h.send("GET", stored.imageUrl!);
      expect(served.status).toBe(200);
      expect(served.headers.get("content-type")).toBe("image/png");
      expect(Buffer.from(await served.arrayBuffer()).toString("base64")).toBe(png);
      const reload = await (await h.send("GET", `/api/conversations/${id}`)).json() as { messages: Array<{ attachments?: Array<{ dataUrl?: string; imageUrl?: string }> }> };
      expect(reload.messages[0]?.attachments?.[0]).toMatchObject({ imageUrl: stored.imageUrl });
      expect(reload.messages[0]?.attachments?.[0]?.dataUrl).toBeUndefined();

      // Editing the message re-sends the stored reference; the model gets the image again from disk.
      const userId = h.db.listMessages(id)[0]!.id;
      await readEvents(await h.post(`/api/conversations/${id}/messages`, {
        content: "and now?", editMessageId: userId,
        attachments: [{ name: "shot.png", content: "", kind: "image", imageUrl: stored.imageUrl }],
      }));
      expect(sentImages.at(-1)).toBe(dataUrl);
      expect(h.db.listMessages(id)[0]!.attachments![0]!.imageUrl).toBe(stored.imageUrl);
      expect((await h.post(`/api/conversations/${id}/messages`, {
        content: "x", attachments: [{ name: "a.png", kind: "image", imageUrl: "/api/images/../../etc/passwd" }],
      })).status).toBe(400);

      // Deleting the conversation removes the stored file.
      expect((await h.send("DELETE", `/api/conversations/${id}`)).status).toBe(200);
      expect(readdirSync(path.join(h.dir, "attachments"))).toHaveLength(0);
      expect((await h.send("GET", stored.imageUrl!)).status).toBe(404);

      const other = await h.conversation();
      const bad = await h.post(`/api/conversations/${other}/messages`, {
        content: "x", attachments: [{ name: "a.gif", content: "", kind: "image", dataUrl: "data:image/gif;base64,AAAA" }],
      });
      expect(bad.status).toBe(400);
    } finally {
      await h.close();
    }
  });

  it("extracts documents into attachments that round-trip into a chat message", async () => {
    const h = await startHarness(async (opts, onChunk) => {
      expect(String(opts.messages.at(-1)?.content)).toContain("quarterly numbers");
      onChunk({ type: "content", delta: "ok" });
      return result("ok");
    });
    try {
      const extract = await h.post("/api/attachments/extract", {
        name: "notes.md", mimeType: "text/markdown", base64: Buffer.from("# Notes\n\nquarterly numbers").toString("base64"),
      });
      expect(extract.status).toBe(200);
      const attachment = await extract.json() as { name: string; size: number; content: string; kind: string; mimeType: string };
      expect(attachment.kind).toBe("document");
      expect(attachment.mimeType).toBe("text/plain");
      const id = await h.conversation();
      const events = await readEvents(await h.post(`/api/conversations/${id}/messages`, { content: "summarize", attachments: [attachment] }));
      expect(events.some((e) => e.type === "done")).toBe(true);

      const garbage = await h.post("/api/attachments/extract", { name: "x.bin", base64: Buffer.from([0, 1, 2, 3, 0, 0, 0, 0]).toString("base64") });
      expect(garbage.status).toBe(422);
    } finally {
      await h.close();
    }
  });

  it("inlines images for downloads, serves preview routes, and emits preview_updated from browser tools", async () => {
    const snapshot: BrowserPreviewSnapshot = {
      sessionId: "s", url: "http://localhost:5173/", title: "Demo", width: 1024, height: 768,
      consoleErrors: ["boom"], pageErrors: [], failedRequests: [], brokenImages: 0, overflowX: false,
      interactiveElements: [{ ref: "e1", tag: "button", label: "Go", selector: "#go" }], textPreview: "Hello", mode: "static-fallback",
    };
    const clicked: string[] = [];
    const opened: unknown[] = [];
    let closedExternal = 0;
    const closeOptions: unknown[] = [];
    const clickOptions: unknown[] = [];
    const deviceCalls: unknown[] = [];
    const browserPreview: IBrowserPreviewController = {
      open: async (options) => { opened.push(options); return snapshot; }, snapshot: async () => snapshot,
      click: async (selector, options) => { clicked.push(selector); clickOptions.push(options); return snapshot; },
      type: async () => snapshot, evaluate: async () => ({ value: 42 }),
      resize: async (width, height) => ({ ...snapshot, width, height }), reload: async () => snapshot,
      closeIfExternal: async (options) => { closedExternal += 1; closeOptions.push(options); },
    };
    const deviceBridge = {
      listDevices: async () => [], boot: async (_id: string, options?: { signal?: AbortSignal }) => { deviceCalls.push(options?.signal); },
      shutdown: async () => {}, screenshot: async () => ({ url: "/api/images/x" }), openUrl: async () => {},
      tap: async () => {}, inputText: async () => {},
    };
    const h = await startHarness(async (_opts, onChunk, call) => {
      // S23: the agent inspects the page in this turn before it may click.
      if (call === 1) return result("", { toolCalls: [{ id: "b0", name: "browser_snapshot", arguments: "{}" }] });
      if (call === 2) return result("", { toolCalls: [{ id: "b1", name: "browser_click", arguments: JSON.stringify({ ref: "e1" }) }] });
      onChunk({ type: "content", delta: "clicked" });
      return result("clicked");
    }, { browserPreview, deviceBridge });
    try {
      const inline = await h.post("/api/visual-frame/inline", { html: "<p>no images</p>" });
      expect(await inline.json()).toEqual({ html: "<p>no images</p>" });

      expect((await (await h.post("/api/preview/resize", { width: 390, height: 844 })).json() as BrowserPreviewSnapshot).width).toBe(390);
      expect(await (await h.post("/api/preview/evaluate", { expression: "6*7" })).json()).toEqual({ value: 42 });
      expect((await h.post("/api/preview/click", {})).status).toBe(400);

      // S7 routes: a Browser-tab open is user-initiated; going offline closes public pages.
      // S7: every preview call carries the policy revision and an abort signal.
      await h.post("/api/preview/open", { url: "https://example.com" });
      expect(opened.at(-1)).toMatchObject({ userInitiated: true, allowExternalNetwork: true, policyRevision: 0 });
      expect((opened.at(-1) as { signal?: unknown }).signal).toBeInstanceOf(AbortSignal);
      expect(closedExternal).toBe(0);
      expect((await h.send("PATCH", "/api/settings", { webAccessEnabled: false })).status).toBe(200);
      expect(closedExternal).toBe(1);
      expect(closeOptions.at(-1)).toMatchObject({ policyRevision: 1 });
      await h.post("/api/preview/open", { url: "http://127.0.0.1:5173" });
      expect(opened.at(-1)).toMatchObject({ userInitiated: true, allowExternalNetwork: false, policyRevision: 1 });
      expect(closedExternal).toBe(2);
      await h.send("PATCH", "/api/settings", { webAccessEnabled: true });
      expect((await h.post("/api/devices/boot", { deviceId: "d" })).status).toBe(200);
      expect(deviceCalls.at(-1)).toBeInstanceOf(AbortSignal);

      const id = await h.conversation();
      // The Browser tab is open in this chat, so the client sends the "browser" hint.
      const events = await readEvents(await h.post(`/api/conversations/${id}/messages`, { content: "click go", surfaceHints: ["browser"] }));
      expect(clicked).toEqual(["#go"]);
      expect(clickOptions.at(-1)).toMatchObject({ expectedSessionId: "s", allowExternalNetwork: true, policyRevision: 2 });
      expect((clickOptions.at(-1) as { signal?: unknown }).signal).toBeInstanceOf(AbortSignal);
      expect(events.some((e) => e.type === "preview_updated")).toBe(true);
      expect(h.calls[0]?.tools?.some((t) => t.function.name === "browser_click")).toBe(true);
      // Helpers in parallel are for research work; a click in a plain chat does not offer them.
      expect(h.calls[0]?.tools?.some((t) => t.function.name === "run_agent_swarm")).toBe(false);
    } finally {
      await h.close();
    }
  });

  it("S7: switching web access off aborts an agent web search that is already in flight", async () => {
    const realFetch = globalThis.fetch;
    let searchStarted!: () => void;
    const started = new Promise<void>((resolve) => { searchStarted = resolve; });
    let searchSignal: AbortSignal | undefined;
    // Only the search engine request hangs; the test's own HTTP calls go through.
    globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      if (!String(input instanceof Request ? input.url : input).includes("duckduckgo")) return realFetch(input, init);
      searchSignal = init?.signal ?? undefined;
      searchStarted();
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    }) as typeof fetch;
    let toolResult = "";
    const h = await startHarness(async (opts, onChunk, call) => {
      if (call === 1) return result("", { toolCalls: [{ id: "w1", name: "web_search", arguments: JSON.stringify({ query: "news" }) }] });
      toolResult = String(opts.messages.at(-1)?.content ?? "");
      onChunk({ type: "content", delta: "done" });
      return result("done");
    });
    try {
      const id = await h.conversation();
      const chat = readEvents(await h.post(`/api/conversations/${id}/messages`, { content: "search the web for news", mode: "chat" }));
      await started;
      expect((await h.send("PATCH", "/api/settings", { webAccessEnabled: false })).status).toBe(200);
      await chat;
      expect(searchSignal?.aborted).toBe(true);
      expect(toolResult).toMatch(/turned off/);
    } finally {
      globalThis.fetch = realFetch;
      await h.close();
    }
  });

  it("regenerates a chat reply that also made an image as chat, not as a standalone image", async () => {
    const imageCalls: string[] = [];
    const imageRuntime = Object.assign(new EventEmitter(), {
      initialize: async () => {}, getModels: () => [], getRecommendedModel: () => ({}) as never, deleteModel: async () => {},
      generateImage: async ({ prompt }: { prompt: string }) => {
        imageCalls.push(prompt);
        return { id: "img_2", prompt, modelId: "x", modelName: "X", width: 768, height: 512, url: "/api/images/img_2", createdAt: 2, durationMs: 1 };
      },
      getImagePath: () => null, deleteImageFile: async () => {}, stop: async () => {},
    }) as unknown as IImageRuntime;
    const h = await startHarness(async (_opts, onChunk) => {
      onChunk({ type: "content", delta: "<html>site</html>" });
      return result("<html>site</html>");
    }, { imageRuntime });
    try {
      const id = await h.conversation();
      const user = h.db.addMessage({ conversationId: id, role: "user", content: "build me a site with a hero image", modelId: null });
      h.db.addMessage({
        conversationId: id, role: "assistant", content: "<html>old</html>", modelId: "qwen3.5-9b",
        images: [{ id: "img_1", prompt: "hero", modelId: "x", modelName: "X", width: 768, height: 512, url: "/api/images/img_1", createdAt: 1, durationMs: 1 }],
      });
      expect(user.id).toBeTruthy();
      const events = await readEvents(await h.post(`/api/conversations/${id}/messages`, { regenerate: true }));
      expect(imageCalls).toEqual([]);
      expect(h.calls).toHaveLength(1);
      expect(events.some((e) => e.type === "done")).toBe(true);

      // A reply that was only an image still regenerates as an image.
      const id2 = await h.conversation();
      h.db.addMessage({ conversationId: id2, role: "user", content: "a red fox in snow", modelId: null });
      h.db.addMessage({
        conversationId: id2, role: "assistant", content: "", modelId: "x",
        images: [{ id: "img_3", prompt: "a red fox in snow", modelId: "x", modelName: "X", width: 768, height: 512, url: "/api/images/img_3", createdAt: 1, durationMs: 1 }],
      });
      const again = await readEvents(await h.post(`/api/conversations/${id2}/messages`, { regenerate: true }));
      expect(imageCalls).toEqual(["a red fox in snow"]);
      expect(again.some((e) => e.type === "done")).toBe(true);
    } finally {
      await h.close();
    }
  });
});
