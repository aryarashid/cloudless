import { EventEmitter, once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage, ChatStreamEvent, HardwareProfile, ModelState, SetupStatus } from "@cloudless/shared";
import type { ILlamaRuntime, IModelManager, ISetupOrchestrator } from "../engineTypes.js";
import { ensureCloudlessDirs, resolveCloudlessPaths } from "../paths.js";
import { createApiServer } from "../routes/api.js";
import { CloudlessDatabase } from "../storage/database.js";

const hardware: HardwareProfile = {
  platform: "darwin", arch: "arm64", cpuModel: "Apple M1", cpuCores: 8,
  totalMemoryBytes: 8 * 1024 ** 3, totalMemoryGB: 8, availableMemoryGB: 6,
  freeDiskBytes: 100 * 1024 ** 3, freeDiskGB: 100, gpuAcceleration: "metal",
  gpuName: "Apple M1", isAppleSilicon: true, tier: "compact", tierLabel: "Compact",
  summary: "Apple M1 with 8 GB",
};

const modelId = "fixture-fast";
const definition = {
  id: modelId, displayName: "Fixture Fast", shortName: "Fast", family: "Qwen", role: "fast",
  roleLabel: "Fast", tagline: "Quick replies", description: "A test model",
  supportsReasoning: true, contextLength: 2048, parameterLabel: "1B", minRamGB: 4,
  recommendedRamGB: 8, sizeBytes: 1000, hfRepo: "fixture/model", hfFile: "fast.gguf",
  downloadUrl: "https://huggingface.co/fixture/model/resolve/main/fast.gguf", quantization: "Q4_K_M",
} satisfies ModelState["definition"];

const text = { prompt: "What is two plus two?", reasoning: "Add two twice.", answer: "It is four." };
const completion = {
  content: text.answer, reasoning: text.reasoning, reasoningDurationMs: 8, tokensPerSecond: 12, aborted: false,
};

function fakeEngine(dataDir: string) {
  const model: ModelState = {
    definition, recommended: true, recommendedRole: "fast", status: "installed",
    downloadedBytes: definition.sizeBytes, totalBytes: definition.sizeBytes, progress: 1,
    speedBytesPerSec: 0, etaSeconds: null, error: null, isActive: true, isLoading: false,
    localPath: join(dataDir, "models", definition.hfFile),
  };
  const manager: IModelManager = Object.assign(new EventEmitter(), {
    initialize: async () => {}, getHardware: () => hardware, getModels: () => [model],
    getModel: (id: string) => id === modelId ? model : undefined,
    getRecommendedModels: () => [model], getInstalledModels: () => [model],
    startDownload: async () => model, cancelDownload: () => {}, deleteModel: async () => {},
    markActive: () => {}, getCatalog: () => [definition],
  });
  const runtimePath = join(dataDir, "runtime", "llama-server");
  const runtimeInfo = { ready: true, source: "bundled" as const, path: runtimePath, progress: 1 };
  const stream = vi.fn<ILlamaRuntime["streamChatCompletion"]>(async (options, emit) => {
    options.onModelReady?.();
    emit({ type: "reasoning", delta: text.reasoning });
    emit({ type: "content", delta: "It is " });
    emit({ type: "content", delta: "four." });
    return completion;
  });
  const runtime: ILlamaRuntime = Object.assign(new EventEmitter(), {
    detectRuntime: async () => runtimeInfo, ensureRuntime: async () => runtimePath,
    getRuntimeInfo: () => runtimeInfo, getActiveModelId: () => modelId, getLoadingModelId: () => null,
    ensureModelLoaded: async () => {}, streamChatCompletion: stream,
    generateQuickTitle: async () => null, stop: async () => {},
  });
  const status: SetupStatus = {
    phase: "ready", runtimeReady: true, runtimeSource: "bundled", runtimePath, runtimeProgress: 1,
    hardware, recommendedModelIds: [modelId], readyForChat: true, backgroundDownloadsActive: false,
    activeModelId: modelId, loadingModelId: null, headline: "Ready", detail: "", error: null,
  };
  const setup: ISetupOrchestrator = Object.assign(new EventEmitter(), {
    getStatus: () => status, startAutoSetup: async () => {}, refresh: async () => status,
  });
  return { modelManager: manager, runtime, setup, stream };
}

let dataDir: string;
let db: CloudlessDatabase;
let paths: ReturnType<typeof resolveCloudlessPaths>;
let server: ReturnType<typeof createApiServer> | undefined;
let base: string;

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "cloudless-test-"));
  vi.stubEnv("CLOUDLESS_DATA_DIR", dataDir);
  paths = resolveCloudlessPaths();
  expect(paths.dataDir).toBe(dataDir);
  await ensureCloudlessDirs(paths);
  db = new CloudlessDatabase(paths.dbPath);
});

afterEach(async () => {
  try {
    if (server) {
      await server.closeAll();
      const api = server;
      await new Promise<void>((resolve, reject) => {
        api.close(error => error ? reject(error) : resolve());
        api.closeAllConnections();
      });
      server = undefined;
    }
    db?.close();
  } finally {
    vi.unstubAllEnvs();
    if (dataDir) await rm(dataDir, { recursive: true, force: true });
  }
});

function message(conversationId: string, id: string, content: string, createdAt: number): ChatMessage {
  return {
    id, conversationId, role: "user", content, reasoning: null, reasoningDurationMs: null,
    modelId, createdAt, tokensPerSecond: null, aborted: false,
  };
}

describe("CloudlessDatabase", () => {
  it("creates, finds, renames, pins and deletes conversations", () => {
    const a = db.createConversation(modelId, "Weekend meals");
    const b = db.createConversation(modelId, "Book club");
    expect(db.listConversations().map(c => c.id).sort()).toEqual([a.id, b.id].sort());
    expect(db.listConversations("weekend").map(c => c.id)).toEqual([a.id]);
    db.updateConversation(a.id, { title: "Menu", pinned: true });
    expect(db.getConversation(a.id)).toMatchObject({ title: "Menu", pinned: true, modelId });
    db.deleteConversation(a.id);
    expect(db.listConversations().map(c => c.id)).toEqual([b.id]);
  });

  it("truncates a message history without affecting another conversation", () => {
    const a = db.createConversation(modelId);
    const b = db.createConversation(modelId);
    const first = db.addMessage(message(a.id, "first", "One", 1));
    // Two messages can be saved in the same millisecond. The ID identifies the anchor.
    const second = db.addMessage(message(a.id, "second", "Two", 1));
    const other = db.addMessage(message(b.id, "other", "Other", 3));
    expect(db.listMessages(a.id)).toEqual([first, second]);
    expect(db.listConversations("Two").map(c => c.id)).toEqual([a.id]);
    expect(db.getConversation(a.id)).toMatchObject({ messageCount: 2, lastMessagePreview: "Two" });
    db.deleteMessagesAfter(a.id, first.id);
    expect(db.listMessages(a.id)).toEqual([first]);
    expect(db.listMessages(b.id)).toEqual([other]);
    db.deleteConversation(a.id);
    expect(db.listMessages(a.id)).toEqual([]);
  });

  it("preserves separate settings patches across database reopen", () => {
    const defaults = db.getSettings();
    expect(defaults.localApiEnabled).toBe(false);
    db.updateSettings({ theme: "dark", temperature: 0.25 });
    db.updateSettings({ systemPrompt: "Be concise." });
    db.close();
    db = new CloudlessDatabase(paths.dbPath);
    expect(db.getSettings()).toEqual({ ...defaults, theme: "dark", temperature: 0.25, systemPrompt: "Be concise." });
  });
});

async function startApi() {
  const engine = fakeEngine(dataDir);
  const api = createApiServer({ db, paths, hardware, ...engine });
  server = api;
  await new Promise<void>((resolve, reject) => {
    api.once("error", reject);
    api.listen(0, "127.0.0.1", resolve);
  });
  const address = api.address();
  if (!address || typeof address === "string") throw new Error("Expected a loopback port");
  base = `http://127.0.0.1:${address.port}`;
  return engine;
}

function request(path: string, method = "GET", body?: unknown) {
  return fetch(base + path, {
    method, headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(4000),
  });
}

async function json(path: string, method = "GET", body?: unknown) {
  const response = await request(path, method, body);
  expect(response.ok, `${method} ${path}: HTTP ${response.status}`).toBe(true);
  return response.json();
}

async function readChat(response: Response): Promise<ChatStreamEvent[]> {
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toContain("text/event-stream");
  return (await response.text()).trim().split(/\r?\n\r?\n/).map(frame => {
    const data = frame.split(/\r?\n/).filter(line => line.startsWith("data:"));
    return JSON.parse(data.map(line => line.slice(5)).join("\n"));
  });
}

describe("local HTTP API", () => {
  it("exposes health, hardware, setup and model state", async () => {
    const engine = await startApi();
    expect(await json("/api/health")).toMatchObject({ ok: true, readyForChat: true, activeModelId: modelId });
    expect(await json("/api/system")).toMatchObject({
      hardware, paths: { dataDir, modelsDir: paths.modelsDir }, runtime: engine.runtime.getRuntimeInfo(),
    });
    expect(await json("/api/setup/status")).toEqual(engine.setup.getStatus());
    expect(await json("/api/models")).toEqual(engine.modelManager.getModels());
  });

  it("creates, lists, searches, reads, updates and deletes conversations", async () => {
    await startApi();
    const created = await json("/api/conversations", "POST", { modelId, title: "Packing list" });
    const route = `/api/conversations/${created.id}`;
    expect(created).toMatchObject({ id: expect.any(String), title: "Packing list", modelId });
    expect(await json("/api/conversations")).toEqual([created]);
    expect(await json("/api/conversations?search=absent")).toEqual([]);
    expect(await json(route)).toEqual({ conversation: created, messages: [] });
    expect(await json(route, "PATCH", { title: "Luggage", pinned: true })).toMatchObject({ title: "Luggage", pinned: true });
    expect(await json("/api/conversations?search=luggage")).toMatchObject([{ id: created.id, pinned: true }]);
    expect((await request(route, "DELETE")).ok).toBe(true);
    expect((await request(route)).status).toBe(404);
    expect(await json("/api/conversations")).toEqual([]);
  });

  it("streams reasoning and answer deltas and persists the messages sent over SSE", async () => {
    const { stream } = await startApi();
    const conversation = db.createConversation(modelId);
    const events = await readChat(await request(`/api/conversations/${conversation.id}/messages`, "POST", { content: text.prompt }));
    expect(events.filter(e => ["user_message", "reasoning_delta", "content_delta", "done", "error"].includes(e.type)))
      .toMatchObject([
        { type: "user_message", message: { role: "user", content: text.prompt } },
        { type: "reasoning_delta", delta: text.reasoning },
        { type: "content_delta", delta: "It is " }, { type: "content_delta", delta: "four." },
        { type: "done", message: { role: "assistant", ...completion, modelId } },
      ]);
    expect(stream).toHaveBeenCalledOnce();
    expect(stream.mock.calls[0]?.[0].messages).toContainEqual({ role: "user", content: text.prompt });
    const messages = events.flatMap(e => e.type === "user_message" || e.type === "done" ? [e.message] : []);
    expect(db.listMessages(conversation.id)).toEqual(messages);
  });

  it("stops an in-flight generation and persists the partial answer as aborted", async () => {
    const { stream } = await startApi();
    const lifecycle = new EventEmitter();
    const started = once(lifecycle, "started");
    stream.mockImplementationOnce(async ({ signal }, emit) => {
      if (!signal) throw new Error("Expected a generation abort signal");
      emit({ type: "content", delta: "Partial" });
      lifecycle.emit("started");
      if (!signal.aborted) await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
      return { ...completion, reasoning: null, content: "Partial", aborted: true };
    });
    const conversation = db.createConversation(modelId);
    const route = `/api/conversations/${conversation.id}`;
    const response = await request(route + "/messages", "POST", { content: text.prompt });
    await started;
    expect((await request(route + "/stop", "POST")).ok).toBe(true);
    const events = await readChat(response);
    expect(events).toContainEqual({ type: "done", message: expect.objectContaining({ aborted: true, content: "Partial" }) });
    expect(db.listMessages(conversation.id).at(-1)).toMatchObject({ role: "assistant", aborted: true, content: "Partial" });
  });

  it("returns OpenAI streaming deltas and terminates with [DONE]", async () => {
    await startApi();
    await json("/api/settings", "PATCH", { localApiEnabled: true });
    const response = await request("/v1/chat/completions", "POST", {
      model: modelId, messages: [{ role: "user", content: text.prompt }], stream: true,
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const data = (await response.text()).trim().split(/\r?\n\r?\n/).map(frame => {
      expect(frame).toMatch(/^data:/);
      return frame.slice(5).trim();
    });
    expect(data.pop()).toBe("[DONE]");
    const choices = data.map(payload => {
      const chunk = JSON.parse(payload);
      expect(chunk).toMatchObject({ object: "chat.completion.chunk", model: modelId });
      return chunk.choices[0];
    });
    expect(choices.map(c => c.delta.content ?? "").join("")).toBe(text.answer);
    expect(choices.map(c => c.delta.reasoning_content ?? "").join("")).toBe(text.reasoning);
    expect(choices.at(-1)?.finish_reason).toBe("stop");
  });

  it("gates both OpenAI endpoints on the saved local API setting", async () => {
    const { stream } = await startApi();
    const prompt = { model: modelId, messages: [{ role: "user", content: text.prompt }], stream: false };
    expect(await json("/api/settings")).toMatchObject({ localApiEnabled: false });
    expect((await request("/v1/models")).status).toBe(403);
    expect((await request("/v1/chat/completions", "POST", prompt)).status).toBe(403);
    expect(stream).not.toHaveBeenCalled();
    expect(await json("/api/settings", "PATCH", { localApiEnabled: true, theme: "dark" })).toMatchObject({ localApiEnabled: true, theme: "dark" });
    expect(await json("/api/settings")).toEqual(db.getSettings());
    const models = await request("/v1/models");
    expect(models.status).toBe(200);
    expect(await models.json()).toMatchObject({ object: "list", data: [{ id: modelId }] });
    const chat = await request("/v1/chat/completions", "POST", prompt);
    expect(chat.status).toBe(200);
    expect(await chat.json()).toMatchObject({ choices: [{ message: { role: "assistant", content: text.answer } }] });
    expect(stream).toHaveBeenCalledOnce();
  });
});
