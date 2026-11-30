import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { BrowserPreviewSnapshot, ChatStreamEvent, HardwareProfile, ModelState } from "@cloudless/shared";
import type {
  ChatCompletionInputMessage,
  CloudlessPaths,
  IBrowserPreviewController,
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
  SUMMARY_HEADER,
  trimMessagesToContext,
  type OrchestratorDeps,
  type ResolvedSubagentModel,
} from "../runtime/agentOrchestrator.js";
import { CloudlessDatabase } from "../storage/database.js";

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
  return { content, reasoning: null, reasoningDurationMs: null, tokensPerSecond: 30, aborted: false, finishReason: "stop", ...extra };
}

/* ------------------------------------------------------------------------ */
/* Context trimming                                                          */
/* ------------------------------------------------------------------------ */

describe("group-aware context trimming", () => {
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

async function startHarness(stream: StreamFn, extras: { browserPreview?: IBrowserPreviewController; imageRuntime?: IImageRuntime } = {}) {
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
  const server = createApiServer({ db, hardware, modelManager, runtime, setup, paths, ...extras });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const post = (route: string, body: unknown) =>
    fetch(`${base}${route}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const conversation = async () => ((await (await post("/api/conversations", { modelId: "auto" })).json()) as { id: string }).id;
  return {
    dir, db, base, post, conversation, calls,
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
  it("suspends workspace commands on an approval gate and honors allow_session and deny", async () => {
    const commands = ["echo approved-run", "echo second-run"];
    const h = await startHarness(async (opts, onChunk, call) => {
      if (call === 1 || call === 3) {
        return result("", { toolCalls: [{ id: `c${call}`, name: "workspace_run_command", arguments: JSON.stringify({ command: commands[call === 1 ? 0 : 1] }) }] });
      }
      if (call === 5) {
        return result("", { toolCalls: [{ id: "c5", name: "workspace_write_file", arguments: JSON.stringify({ path: "notes.txt", content: "hi" }) }] });
      }
      const last = opts.messages.at(-1);
      onChunk({ type: "content", delta: "done" });
      return result(`done ${String(last?.content).slice(0, 20)}`);
    });
    try {
      const id = await h.conversation();
      const link = await h.post(`/api/conversations/${id}/workspace`, { path: h.dir });
      expect(link.status).toBe(200);

      // Turn 1: approve for the session.
      const first = await readEvents(await h.post(`/api/conversations/${id}/messages`, { content: "run the tests" }), async (event) => {
        if (event.type !== "approval_required") return;
        expect(event.approval.detail).toBe("echo approved-run");
        expect(event.approval.risk).toBe("command");
        const wrong = await h.post(`/api/conversations/other/approvals/${event.approval.id}`, { decision: "allow" });
        expect(wrong.status).toBe(404);
        const ok = await h.post(`/api/conversations/${id}/approvals/${event.approval.id}`, { decision: "allow_session" });
        expect(ok.status).toBe(200);
      });
      expect(first.some((e) => e.type === "approval_resolved" && e.decision === "allow_session")).toBe(true);
      const firstResult = first.find((e) => e.type === "tool_result");
      expect(firstResult?.type === "tool_result" && firstResult.ok).toBe(true);
      expect(String(h.calls[1]?.messages.at(-1)?.content)).toContain("approved-run");

      // Turn 2: the same tool is already allowed for this conversation.
      const second = await readEvents(await h.post(`/api/conversations/${id}/messages`, { content: "again" }));
      expect(second.some((e) => e.type === "approval_required")).toBe(false);
      expect(String(h.calls[3]?.messages.at(-1)?.content)).toContain("second-run");

      // Turn 3: writing a file is a different tool and asks again; deny it.
      const third = await readEvents(await h.post(`/api/conversations/${id}/messages`, { content: "save notes" }), async (event) => {
        if (event.type === "approval_required") {
          expect(event.approval.risk).toBe("write");
          await h.post(`/api/conversations/${id}/approvals/${event.approval.id}`, { decision: "deny" });
        }
      });
      expect(third.some((e) => e.type === "approval_resolved" && e.decision === "deny")).toBe(true);
      const denied = JSON.parse(String(h.calls[5]?.messages.at(-1)?.content)) as { denied?: boolean };
      expect(denied.denied).toBe(true);
      expect(third.some((event) => event.type === "done")).toBe(true);
    } finally {
      await h.close();
    }
  });

  it("sends vision images on the latest turn, strips data from echoes, and falls back to text when the engine refuses", async () => {
    const png = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex").toString("base64");
    const h = await startHarness(async (opts, onChunk, call) => {
      const user = opts.messages.findLast((m) => m.role === "user");
      if (call === 1) {
        expect(Array.isArray(user?.content)).toBe(true);
        throw new Error("image input is not supported");
      }
      expect(typeof user?.content).toBe("string");
      expect(String(user?.content)).toContain("cannot view images");
      onChunk({ type: "content", delta: "I can't see it" });
      return result("I can't see it");
    });
    try {
      const id = await h.conversation();
      const events = await readEvents(await h.post(`/api/conversations/${id}/messages`, {
        content: "what is in this picture?",
        attachments: [{ name: "shot.png", content: "", size: 16, kind: "image", dataUrl: `data:image/png;base64,${png}` }],
      }));
      const echo = events.find((e) => e.type === "user_message");
      expect(echo?.type === "user_message" && echo.message.attachments?.[0]?.dataUrl).toBeFalsy();
      expect(events.some((e) => e.type === "done")).toBe(true);
      expect(h.db.listMessages(id)[0]?.attachments?.[0]?.dataUrl).toContain("base64");

      const bad = await h.post(`/api/conversations/${id}/messages`, {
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
    const browserPreview: IBrowserPreviewController = {
      open: async () => snapshot, snapshot: async () => snapshot,
      click: async (selector) => { clicked.push(selector); return snapshot; },
      type: async () => snapshot, evaluate: async () => ({ value: 42 }),
      resize: async (width, height) => ({ ...snapshot, width, height }), reload: async () => snapshot,
    };
    const h = await startHarness(async (_opts, onChunk, call) => {
      if (call === 1) return result("", { toolCalls: [{ id: "b1", name: "browser_click", arguments: JSON.stringify({ ref: "e1" }) }] });
      onChunk({ type: "content", delta: "clicked" });
      return result("clicked");
    }, { browserPreview });
    try {
      const inline = await h.post("/api/visual-frame/inline", { html: "<p>no images</p>" });
      expect(await inline.json()).toEqual({ html: "<p>no images</p>" });

      expect((await (await h.post("/api/preview/resize", { width: 390, height: 844 })).json() as BrowserPreviewSnapshot).width).toBe(390);
      expect(await (await h.post("/api/preview/evaluate", { expression: "6*7" })).json()).toEqual({ value: 42 });
      expect((await h.post("/api/preview/click", {})).status).toBe(400);
      expect((await fetch(`${h.base}/api/devices`)).status).toBe(503);

      const id = await h.conversation();
      const events = await readEvents(await h.post(`/api/conversations/${id}/messages`, { content: "click go" }));
      expect(clicked).toEqual(["#go"]);
      expect(events.some((e) => e.type === "preview_updated")).toBe(true);
      expect(h.calls[0]?.tools?.some((t) => t.function.name === "browser_click")).toBe(true);
      expect(h.calls[0]?.tools?.some((t) => t.function.name === "run_agent_swarm")).toBe(true);
    } finally {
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
