import { ggufHeader } from "./ggufFixture.js";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, stat, truncate, utimes, writeFile } from "node:fs/promises";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ModelBusyError, ModelManager } from "../models/manager.js";
import { AdaptiveInferenceRouter } from "../runtime/backendRouter.js";
import { ImageRuntime } from "../runtime/imageRuntime.js";
import { StorageManager } from "../storage/storageManager.js";
import { SetupOrchestrator } from "../runtime/setupOrchestrator.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage, ChatStreamEvent, HardwareProfile, ModelState, ServerEvent, SetupStatus } from "@cloudless/shared";
import type { ILlamaRuntime, IModelManager, ISetupOrchestrator } from "../engineTypes.js";
import { ensureCloudlessDirs, resolveCloudlessPaths } from "../paths.js";
import { createApiServer, createRuntimeScheduler, MAX_IMAGE_PIXELS, MAX_IMAGE_SIDE, parseImageHeader } from "../routes/api.js";
import { buildCapabilityGuidance } from "../runtime/agentTools.js";
import { buildLayeredSystemPrompt, formatCurrentDateLine, routingHintFrom } from "../runtime/agentOrchestrator.js";
import { SYSTEM_GUIDANCE } from "../runtime/promptRouter.js";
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
  // Tool schemas share the window with the messages (S17), so the fixture needs room for them.
  supportsReasoning: true, contextLength: 8192, parameterLabel: "1B", minRamGB: 4,
  recommendedRamGB: 8, sizeBytes: 1000, hfRepo: "fixture/model", hfFile: "fast.gguf",
  downloadUrl: "https://huggingface.co/fixture/model/resolve/main/fast.gguf", quantization: "Q4_K_M",
} satisfies ModelState["definition"];

const text = { prompt: "What is two plus two?", reasoning: "Add two twice.", answer: "It is four." };
const completion = {
  content: text.answer, reasoning: text.reasoning, reasoningDurationMs: 8, tokensPerSecond: 12, aborted: false,
};
const engineCompletion = { ...completion, engine: "llama" as const, loadMs: null, promptTokensPerSecond: null };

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
    startDownload: async () => model, cancelDownload: async () => {}, deleteModel: async () => {},
    markActive: () => {}, getCatalog: () => [definition],
  });
  const runtimePath = join(dataDir, "runtime", "llama-server");
  const runtimeInfo = { ready: true, source: "bundled" as const, path: runtimePath, progress: 1 };
  const stream = vi.fn<ILlamaRuntime["streamChatCompletion"]>(async (options, emit) => {
    options.onModelReady?.();
    emit({ type: "reasoning", delta: text.reasoning });
    emit({ type: "content", delta: "It is " });
    emit({ type: "content", delta: "four." });
    return engineCompletion;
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
/** Sent as X-Cloudless-Token by request() when a test starts an authenticated server. */
let requestToken: string | undefined;

beforeEach(async () => {
  requestToken = undefined;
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
  it("omits stored reasoning from prompt history without changing the saved chat", () => {
    const { id } = db.createConversation(modelId);
    const question = db.addMessage({ conversationId: id, role: "user", content: "Explain.",
      attachments: [{ kind: "document", name: "Notes.txt", size: 10, content: "Some notes" }] });
    const answer = db.addMessage({ conversationId: id, role: "assistant", content: "Explanation",
      reasoning: "Prior work".repeat(1000), reasoningDurationMs: 42 });
    expect(db.listMessages(id, { forPrompt: true })).toEqual([question, { ...answer, reasoning: null }]);
    expect(db.listMessages(id)).toEqual([question, answer]);
  });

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

  it("keeps the same sidebar preview for long documents and whitespace-heavy tables", () => {
    const a = db.createConversation(modelId);
    const contents = ["Notes   from today.\n".repeat(2500), "Heading" + "\t\n".repeat(2000) + "Table   entries ".repeat(40), " ".repeat(1800) + "End"];
    for (const [index, content] of contents.entries()) {
      db.addMessage(message(a.id, String(index), content, index + 1));
      expect(db.listConversations()[0]?.lastMessagePreview).toBe(content.replace(/\s+/g, " ").trim().slice(0, 160));
    }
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

  it("still opens a chat when one message's stored files, pictures or questions are damaged", () => {
    const chat = db.createConversation(modelId);
    const first = db.addMessage(message(chat.id, "first", "Before", 1));
    db.addMessage(message(chat.id, "damaged", "Keep this text", 2));
    db.addMessage(message(chat.id, "valid-shape", "Not a list", 3));
    const last = db.addMessage(message(chat.id, "last", "After", 4));
    const handle = new DatabaseSync(paths.dbPath);
    try {
      // Cut-off JSON on one message, and valid JSON of the wrong shape on another.
      handle.prepare("UPDATE messages SET attachments = ?, images = ?, clarifications = ? WHERE id = ?")
        .run('[{"name":"notes.txt","si', "{not json", '[{"question"', "damaged");
      handle.prepare("UPDATE messages SET attachments = ?, images = ?, clarifications = ? WHERE id = ?")
        .run('{"name":"notes.txt"}', "42", '"text"', "valid-shape");
    } finally {
      handle.close();
    }
    const messages = db.listMessages(chat.id);
    expect(messages.map(item => item.id)).toEqual(["first", "damaged", "valid-shape", "last"]);
    expect(messages[0]).toEqual(first);
    expect(messages[3]).toEqual(last);
    for (const damaged of [messages[1]!, messages[2]!]) {
      expect(damaged.attachments).toBeNull();
      expect(damaged.images).toBeNull();
      expect(damaged).not.toHaveProperty("clarifications");
    }
    expect(messages[1]!.content).toBe("Keep this text");
    expect(db.getMessage(chat.id, "damaged")).toMatchObject({ content: "Keep this text", attachments: null, images: null });
  });

  it("reports pictures in use as unknown, never as unused, when one message's saved list is damaged", () => {
    const chat = db.createConversation(modelId);
    const picture = (id: string) => ({
      id, prompt: "p", url: `/api/images/${id}`, width: 1, height: 1, modelId: "m", modelName: "M", durationMs: 1, createdAt: 1,
    });
    const attached = "/api/images/attach_" + "a".repeat(32);
    db.addMessage({ ...message(chat.id, "healthy", "Fine", 1), images: [picture("kept")], attachments: [{ name: "a.png", size: 1, content: "", imageUrl: attached }] });
    expect(db.listReferencedImageIds()).toEqual(new Set(["kept"]));
    expect(db.referencedAttachmentUrls([attached, "/api/images/attach_" + "b".repeat(32)])).toEqual(new Set([attached]));
    db.addMessage(message(chat.id, "damaged", "Keep this text", 2));
    const other = "/api/images/attach_" + "c".repeat(32);
    // Cut off mid-id, wrong shapes, and a list with a hole or an entry with no id.
    for (const [images, attachments] of <Array<[string, string]>>[
      ['[{"id":"lost-pic', `[{"name":"b.png","imageUrl":"${other.slice(0, 30)}`],
      // Cut off before the image link, so only the JSON check can find it.
      ['[{"id":"lost-pic', '[{"name":"b.png","imag'],
      ["42", `{"imageUrl":"${other}"}`],
      ["{}", `[null,{"imageUrl":"${other}"}]`],
      ['[{"prompt":"no id"}]', `"${other}"`],
    ]) {
      const handle = new DatabaseSync(paths.dbPath);
      try {
        handle.prepare("UPDATE messages SET images = ?, attachments = ? WHERE id = ?").run(images, attachments, "damaged");
      } finally {
        handle.close();
      }
      expect(db.listReferencedImageIds()).toBeNull();
      // Any file the damaged message might show counts as in use.
      expect(db.referencedAttachmentUrls([attached, other])).toEqual(new Set([attached, other]));
    }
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

  it("still opens when the saved settings are damaged, with web access and auto cleanup off", () => {
    const defaults = db.getSettings();
    db.close();
    // Cut-off JSON, and valid JSON of the wrong shape.
    for (const damaged of ['{"theme":"dark","webAccessEnabled":fa', "[]", '"dark"', "null", "42"]) {
      const handle = new DatabaseSync(paths.dbPath);
      try {
        handle.prepare("UPDATE settings SET value = ? WHERE id = 1").run(damaged);
      } finally {
        handle.close();
      }
      db = new CloudlessDatabase(paths.dbPath);
      const settings = db.getSettings();
      // Fail safe: a person who had turned these off must not find them silently back on.
      expect(settings).toEqual({ ...defaults, webAccessEnabled: false, autoCleanupEnabled: false });
      // A change from Settings writes a clean row, so the damage does not outlive the next save.
      expect(db.updateSettings({ theme: "light" })).toMatchObject({ theme: "light", webAccessEnabled: false });
      db.close();
      db = new CloudlessDatabase(paths.dbPath);
      expect(db.getSettings()).toEqual({ ...defaults, theme: "light", webAccessEnabled: false, autoCleanupEnabled: false });
      db.close();
    }
    db = new CloudlessDatabase(paths.dbPath);
  });
});

const IMAGE_FIXTURES = {
  png: "iVBORw0KGgoAAAANSUhEUgAAAAMAAAACAQMAAACnuvRZAAAAIGNIUk0AAHomAACAhAAA+gAAAIDoAAB1MAAA6mAAADqYAAAXcJy6UTwAAAADUExURf8AABniCTcAAAAHdElNRQfqCx4TNyV5fuqjAAAAJXRFWHRkYXRlOmNyZWF0ZQAyMDI2LTExLTMwVDE5OjU1OjM3KzAwOjAwWb5pHQAAACV0RVh0ZGF0ZTptb2RpZnkAMjAyNi0xMS0zMFQxOTo1NTozNyswMDowMCjj0aEAAAAodEVYdGRhdGU6dGltZXN0YW1wADIwMjYtMTEtMzBUMTk6NTU6MzcrMDA6MDB/9vB+AAAADElEQVQI12NgYGAAAAAEAAEnNCcKAAAAAElFTkSuQmCC",
  baselineJpeg: "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcUFhYaHSUfGhsjHBYWICwgIyYnKSopGR8tMC0oMCUoKSj/2wBDAQcHBwoIChMKChMoGhYaKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCj/wAARCAACAAMDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAf/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAABgj/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCdABykX//Z",
  progressiveJpeg: "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD/2wBDAQMDAwQDBAgEBAgQCwkLEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBD/wgARCAACAAMDAREAAhEBAxEB/8QAFAABAAAAAAAAAAAAAAAAAAAAB//EABUBAQEAAAAAAAAAAAAAAAAAAAYI/9oADAMBAAIQAxAAAAE5C1T/AP/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAQUCf//EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQMBAT8Bf//EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQIBAT8Bf//EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEABj8Cf//EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAT8hf//aAAwDAQACAAMAAAAQ/wD/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oACAEDAQE/EH//xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oACAECAQE/EH//xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oACAEBAAE/EH//2Q==",
  lossyWebp: "UklGRjwAAABXRUJQVlA4IDAAAADQAQCdASoDAAIAAgA0JaACdLoB+AADsAD+8MQL/yC5YXXI1/8gP+QH/ID/+PIAAAA=",
  losslessWebp: "UklGRhwAAABXRUJQVlA4TA8AAAAvAkAAAAcQ/Y/+ByKi/wEA",
  extendedWebp: "UklGRl4AAABXRUJQVlA4WAoAAAAQAAAAAgAAAQAAQUxQSAcAAAAAgICAgICAAFZQOCAwAAAA0AEAnQEqAwACAAIANCWgAnS6AfgAA7AA/vDEC/8guWF1yNf/ID/kB/yA//jyAAAA",
};

async function startApi(engine = fakeEngine(dataDir), extras: Pick<Parameters<typeof createApiServer>[0], "imageRuntime" | "storageManager" | "apiToken"> = {}) {
  const api = createApiServer({ db, paths, hardware, ...engine, ...extras });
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
    method, headers: {
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...(requestToken ? { "X-Cloudless-Token": requestToken } : {}),
    },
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

async function collectServerEvents(response: Response, events: ServerEvent[], signal: AbortSignal) {
  try {
    let buffer = "";
    for await (const chunk of response.body!.pipeThrough(new TextDecoderStream())) {
      buffer += chunk;
      const frames = buffer.split("\n\n");
      buffer = frames.pop()!;
      for (const frame of frames) events.push(JSON.parse(frame.slice(5)) as ServerEvent);
    }
  } catch (error) {
    if (!signal.aborted) throw error;
  }
}

describe("local HTTP API", () => {
  it("returns a retryable conflict when a model download overlaps deletion", async () => {
    const engine = await startApi();
    vi.spyOn(engine.modelManager, "startDownload").mockRejectedValue(new ModelBusyError("The model is being removed. Try again when it finishes."));
    const response = await request(`/api/models/${modelId}/download`, "POST", {});
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "The model is being removed. Try again when it finishes." });
  });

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
    expect(stream.mock.calls[0]?.[0].messages.at(-1)?.content).toMatch(/^What is two plus two\?\n\n\[Note from Cloudless\] /);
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
      return { ...engineCompletion, reasoning: null, content: "Partial", aborted: true };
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

  it("offers stateless Responses text and ordered events only while the local API is enabled", async () => {
    const { runtime } = await startApi();
    const url = "/v1/responses";
    const body = { model: modelId, instructions: "Be brief", input: [{ role: "user", content: [{ type: "input_text", text: text.prompt }] }], max_output_tokens: 48 };
    expect((await request(url, "POST", body)).status).toBe(403);
    await json("/api/settings", "PATCH", { localApiEnabled: true });
    const result = await json(url, "POST", body);
    expect(result).toMatchObject({ object: "response", model: modelId, status: "completed", store: false,
      output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: text.answer }] }] });
    expect(runtime.streamChatCompletion).toHaveBeenCalledWith(expect.objectContaining({ maxTokens: 48,
      messages: [{ role: "system", content: "Be brief" }, { role: "user", content: text.prompt }] }), expect.any(Function));
    const streamed = await request(url, "POST", { model: modelId, input: text.prompt, stream: true });
    expect(runtime.streamChatCompletion).toHaveBeenLastCalledWith(expect.objectContaining({ maxTokens: 4096 }), expect.any(Function));
    const events = (await streamed.text()).trim().split("\n\n").map(frame => JSON.parse(frame.split("data: ")[1]!));
    expect(events[0].type).toBe("response.created");
    expect(events.at(-1).type).toBe("response.completed");
    expect(events.map(e => e.sequence_number)).toEqual(events.map((_, i) => i));
    expect(events.filter(e => e.type === "response.output_text.delta").map(e => e.delta).join("")).toBe(text.answer);
    for (const bad of [{ store: true }, { previous_response_id: "prior" }, { input: [] }, { tools: [{ type: "web_search" }] }]) {
      expect((await request(url, "POST", { ...body, ...bad })).status).toBe(400);
    }
  });

  it("serves ordered local embeddings in float and base64 format with bounded input", async () => {
    await startApi();
    const url = "/v1/embeddings";
    const body = { model: "potion-8m", input: ["paid vacation", "lighthouse"] };
    expect((await request(url, "POST", body)).status).toBe(403);
    await json("/api/settings", "PATCH", { localApiEnabled: true });
    const result = await json(url, "POST", body);
    expect(result.data.map((item: {index: number}) => item.index)).toEqual([0, 1]);
    const first = result.data[0].embedding;
    expect(first).toHaveLength(256);
    expect(Math.hypot(...first)).toBeCloseTo(1);
    expect(result.data[1].embedding).not.toEqual(first);
    const encoded = await json(url, "POST", { ...body, input: body.input[0], encoding_format: "base64" });
    expect(Buffer.from(encoded.data[0].embedding, "base64").readFloatLE()).toBe(first[0]);
    for (const bad of [{ input: [] }, { input: [1] }, { input: "a".repeat(32769) }, { model: modelId }, { dimensions: 10 }]) {
      expect((await request(url, "POST", { ...body, ...bad })).status).toBe(400);
    }
  });

  it("checks JSON before forwarding model output to either API", async () => {
    const { runtime } = await startApi();
    await json("/api/settings", "PATCH", { localApiEnabled: true });
    const format = { type: "json_schema", name: "number", strict: true, schema: { type: "object", additionalProperties: false,
      properties: { count: { type: "integer" } }, required: ["count"] } };
    const prompt = { model: modelId, input: "Return four", text: { format } };
    expect((await request("/v1/responses", "POST", prompt)).status).toBe(502);
    const stream = await request("/v1/responses", "POST", { ...prompt, stream: true });
    const frames = await stream.text();
    expect(frames).toContain("response.failed");
    expect(frames).not.toContain("response.output_text.delta");
    vi.mocked(runtime.streamChatCompletion).mockResolvedValueOnce({ ...engineCompletion, content: '{"count":4}' });
    const result = await json("/v1/responses", "POST", prompt);
    expect(result.output[0].content[0].text).toBe('{"count":4}');
    vi.mocked(runtime.streamChatCompletion).mockResolvedValueOnce({ ...engineCompletion, content: '{"count":true}' });
    const completion = { model: modelId, messages: [{ role: "user", content: "Return four" }],
      response_format: { type: "json_schema", json_schema: format } };
    expect((await request("/v1/chat/completions", "POST", completion)).status).toBe(502);
    const unsupported = { ...format, schema: { ...format.schema, properties: { count: { type: "array" } } } };
    expect((await request("/v1/responses", "POST", { ...prompt, text: { format: unsupported } })).status).toBe(400);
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

  it("round trips a client tool and output limits over JSON and SSE without executing it", async () => {
    const { stream } = await startApi();
    db.updateSettings({ localApiEnabled: true });
    const tools = [{ type: "function", function: { name: "read_file", description: "Read", parameters: { type: "object" } } }];
    const call = { id: "first", name: "read_file", arguments: '{"path":"doc.md"}' };
    const wire = { id: call.id, type: "function", function: { name: call.name, arguments: call.arguments } };
    const prompt = { model: modelId, tools, messages: [{ role: "user", content: "Read doc.md" }] };
    const reply = { ...engineCompletion, content: "", reasoning: null, toolCalls: [call], finishReason: "stop" };
    const url = "/v1/chat/completions";
    stream.mockResolvedValueOnce(reply).mockResolvedValueOnce(reply);
    const result = await json(url, "POST", { ...prompt, tool_choice: "required", max_completion_tokens: 123 });
    expect(result.choices[0]).toEqual({ index: 0, finish_reason: "tool_calls",
      message: { role: "assistant", content: null, tool_calls: [wire] } });
    expect(stream.mock.calls[0]?.[0]).toMatchObject({ maxTokens: 123, tools, toolChoice: "required" });
    const response = await request(url, "POST", { ...prompt, stream: true, max_tokens: 120, parallel_tool_calls: false });
    const frames = (await response.text()).trim().split("\n\n").map(line => line.slice(6));
    expect(frames.pop()).toBe("[DONE]");
    expect(frames.map(line => JSON.parse(line).choices[0])).toMatchObject([
      { delta: { role: "assistant" } }, { delta: { tool_calls: [{ index: 0, ...wire }] } }, { finish_reason: "tool_calls" },
    ]);
    expect(stream.mock.calls[1]?.[0]).toMatchObject({ maxTokens: 120, parallelToolCalls: false });
    const messages = [...prompt.messages, result.choices[0].message, { role: "tool", tool_call_id: call.id, content: "hello" }];
    await json(url, "POST", { ...prompt, messages, tool_choice: "none" });
    expect(stream.mock.calls[2]?.[0]).toMatchObject({ messages, toolChoice: "none" });
  });

  it("never sends truncated or unrequested function calls to the client", async () => {
    const { stream } = await startApi();
    db.updateSettings({ localApiEnabled: true });
    const url = "/v1/chat/completions";
    const tool = { type: "function", function: { name: "read_file" } };
    const input = { messages: [{ role: "user", content: "Read doc.md" }], tools: [tool], tool_choice: tool };
    const call = { id: "a", name: "read_file", arguments: '{"path":"' };
    stream.mockResolvedValueOnce({ ...engineCompletion, finishReason: "length", toolCalls: [call] });
    const result = await json(url, "POST", input);
    expect(result.choices[0].finish_reason).toBe("length");
    expect(result.choices[0].message.tool_calls).toBeUndefined();
    for (const bad of [call, { ...call, name: "run_command", arguments: "{}" }]) {
      stream.mockResolvedValueOnce({ ...engineCompletion, finishReason: "tool_calls", toolCalls: [bad] });
      const response = await request(url, "POST", input);
      expect(response.status).toBe(502);
    }
    stream.mockResolvedValueOnce({ ...engineCompletion, finishReason: "tool_calls", toolCalls: [{ ...call, arguments: "{}" }] });
    const none = await json(url, "POST", { ...input, tool_choice: "none" });
    expect(none.choices[0].message.tool_calls).toBeUndefined();
    expect(none.choices[0].finish_reason).toBe("stop");
  });

  it("allows only validated local image parts with an installed projector", async () => {
    const { stream, runtime, modelManager } = await startApi();
    db.updateSettings({ localApiEnabled: true });
    const url = "/v1/chat/completions";
    const image = (url: string) => ({ type: "image_url", image_url: { url } });
    const prompt = (url: string) => ({ messages: [{ role: "user", content: [{ type: "text", text: "Read" }, image(url)] }] });
    const valid = prompt("data:image/png;base64," + IMAGE_FIXTURES.png);
    expect((await request(url, "POST", prompt("https://example.org/picture.png"))).status).toBe(400);
    expect((await request(url, "POST", prompt("data:image/png;base64,YQ=="))).status).toBe(400);
    expect((await request(url, "POST", valid)).status).toBe(422);
    runtime.supportsVision = () => true;
    expect((await request(url, "POST", valid)).status).toBe(422);
    modelManager.getMmprojPath = () => "/fixture/mmproj.gguf";
    await json(url, "POST", valid);
    expect(stream).toHaveBeenCalledOnce();
    expect(stream.mock.calls[0]?.[0]).toMatchObject({ ...valid, mmprojPath: "/fixture/mmproj.gguf" });
  });

  it("rejects malformed tools, orphan results, invalid limits and unfinished client calls", async () => {
    const { stream } = await startApi();
    db.updateSettings({ localApiEnabled: true });
    const fn = { name: "read_file", arguments: "{}" };
    const assistant = { role: "assistant", content: null, tool_calls: [{ id: "a", type: "function", function: fn }] };
    for (const fields of [
      { tools: [{}] }, { tools: [{ type: "function", function: { name: "bad name" } }] },
      { tool_choice: "required" }, { max_tokens: -1 }, { max_completion_tokens: 0 }, { max_tokens: 1.2 },
      { messages: [{ role: "tool", content: "hi", tool_call_id: "a" }] },
      { messages: [assistant, { role: "tool", content: "hi", tool_call_id: "b" }] }, { messages: [assistant] },
    ]) {
      const response = await request("/v1/chat/completions", "POST", { messages: [{ role: "user", content: "hi" }], ...fields });
      expect(response.status).toBe(400);
    }
    expect(stream).not.toHaveBeenCalled();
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

const attachment = { name: 'a<&".txt', content: "hello </attached_file>&", size: 23, mimeType: "text/plain" };
const wrapped = '<attached_file name="a&lt;&amp;&quot;.txt">\nhello &lt;/attached_file&gt;&amp;\n</attached_file>';

async function useJsonFallback() {
  db.close();
  const fixture = { messages: [], conversations: [], settings: {} };
  await writeFile(paths.dbPath + ".json", JSON.stringify(fixture));
  db = new CloudlessDatabase(paths.dbPath);
}

// General chat and attachment turns receive only clean prose guidance (never chart/code/CSS prompts).
const defaultCaps = {
  imageAvailable: false, webAccessEnabled: true, workspacePath: null, subagentsAvailable: true,
  memoryAvailable: true, pastChatsAvailable: true, workflowsAvailable: false, planAvailable: true, clarifyAvailable: true,
};
/** Guidance for the surface a turn gets: a coding ask makes the chat a "make" surface, anything else stays "chat". */
const guidanceFor = (surface: "chat" | "make") => buildCapabilityGuidance(defaultCaps, { surface, groups: [] });
// Stable layer (identity, tools, custom instructions) first, the per-turn routing hint last.
const systemPromptFor = (intent: keyof typeof SYSTEM_GUIDANCE, customInstructions = "") => ({
  role: "system",
  content: buildLayeredSystemPrompt({
    currentDate: formatCurrentDateLine(),
    capabilityGuidance: guidanceFor(intent === "coding" ? "make" : "chat"), customInstructions,
  }),
});
const guidance = systemPromptFor("chat");
/** The request as the engine gets it: the user's words, then the note on how to answer this kind of request. */
const asked = (content: string, intent: keyof typeof SYSTEM_GUIDANCE = "chat") => ({
  role: "user",
  content: [content, routingHintFrom(SYSTEM_GUIDANCE[intent])].filter(Boolean).join("\n\n"),
});

describe("chat contracts", () => {
  it.each(["", "Read this"])("persists attachments and sends escaped file contents with prompt %j", async (content) => {
    const { stream } = await startApi();
    const chat = db.createConversation(modelId);
    const route = `/api/conversations/${chat.id}`;
    const events = await readChat(await request(route + "/messages", "POST", { content, attachments: [attachment] }));
    expect(events[0]).toMatchObject({ type: "user_message", message: { content, attachments: [attachment] } });
    const prompt = [content, wrapped].filter(Boolean).join("\n\n");
    expect(stream.mock.calls[0]?.[0].messages).toEqual([guidance, asked(prompt)]);
    if (!content) expect(db.getConversation(chat.id)?.title).toBe(attachment.name);
    await readChat(await request(route + "/messages", "POST", { regenerate: true }));
    expect(stream.mock.calls[1]?.[0].messages).toEqual([guidance, asked(prompt)]);
    db.close();
    db = new CloudlessDatabase(paths.dbPath);
    expect(db.listMessages(chat.id)).toMatchObject([{ content, attachments: [attachment] }, { role: "assistant" }]);
  });

  it.each([
    ["six attachments", Array(6).fill(attachment)],
    ["oversize ASCII", [{ ...attachment, content: "a".repeat(250_001) }]],
    ["oversize UTF-8", [{ ...attachment, content: "é".repeat(125_001) }]],
    ["oversize declared file", [{ ...attachment, size: 250_001 }]],
    ["empty message", []],
  ])("rejects %s before writing or starting inference", async (_label, attachments) => {
    const { stream } = await startApi();
    const chat = db.createConversation(modelId);
    const res = await request(`/api/conversations/${chat.id}/messages`, "POST", { content: "", attachments });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/five files|250 KB|message is required/);
    expect(db.listMessages(chat.id)).toEqual([]);
    expect(stream).not.toHaveBeenCalled();
  });

  it("accepts exactly five files and 250,000 UTF-8 bytes, persisting them intact while bounding the model prompt to context", async () => {
    const { stream } = await startApi();
    const chat = db.createConversation(modelId, "Boundary");
    const content = "é".repeat(125_000);
    const attachments = [{ name: "limit.txt", content, size: 250_000 }, ...Array(4).fill(attachment)];
    await readChat(await request(`/api/conversations/${chat.id}/messages`, "POST", { content: "", attachments }));
    expect(db.listMessages(chat.id)[0]?.attachments).toEqual(attachments);
    const sent = stream.mock.calls[0]?.[0].messages.at(-1)?.content ?? "";
    expect(sent).toContain('<attached_file name="limit.txt">');
    expect(sent).toContain("[Truncated to fit the local model context window]");
    expect(sent.length).toBeLessThan(content.length);
  });

  it.each(["sqlite", "json"])("edits a files-only turn atomically with %s storage", async (backend) => {
    if (backend === "json") await useJsonFallback();
    const { stream } = await startApi();
    const chat = db.createConversation(modelId, "Editing");
    const route = `/api/conversations/${chat.id}/messages`;
    const other = db.createConversation(modelId);
    const otherUser = db.addMessage(message(other.id, "other", "private", 1));
    const prefix = db.addMessage(message(chat.id, "before", "Keep", 1));
    const anchor = db.addMessage(message(chat.id, "anchor", "Old", 2));
    const tail = db.addMessage({ ...message(chat.id, "reply", "Drop", 2), role: "assistant" });
    db.addMessage(message(chat.id, "later", "Also drop", 3));
    const original = db.listMessages(chat.id);
    for (const [body, status] of [
      [{ editMessageId: tail.id }, 404], [{ editMessageId: otherUser.id }, 404],
      [{ editMessageId: anchor.id, regenerate: true }, 400],
      [{ editMessageId: anchor.id, attachments: [{ ...attachment, size: 250_001 }] }, 400],
    ] as const) {
      const response = await request(route, "POST", { content: "revision", ...body });
      expect(response.status).toBe(status);
      expect(db.listMessages(chat.id)).toEqual(original);
    }
    expect(stream).not.toHaveBeenCalled();
    const events = await readChat(await request(route, "POST", {
      content: "", editMessageId: anchor.id, attachments: [attachment],
    }));
    const edited = { ...anchor, content: "", attachments: [attachment] };
    expect(events[0]).toEqual({ type: "user_message", message: edited });
    expect(stream.mock.calls[0]?.[0].messages).toEqual([
      guidance, { role: "user", content: "Keep" }, asked(wrapped),
    ]);
    db.close();
    db = new CloudlessDatabase(paths.dbPath);
    expect(db.listMessages(chat.id)).toEqual([prefix, edited, expect.objectContaining({ role: "assistant", content: text.answer })]);
    expect(db.listMessages(other.id)).toEqual([otherUser]);
  });

  it.each(["sqlite", "json"])("rolls back an edit after a %s write failure", async (backend) => {
    if (backend === "json") await useJsonFallback();
    const chat = db.createConversation(modelId);
    const anchor = db.addMessage(message(chat.id, "first", "original", 1));
    db.addMessage(message(chat.id, "second", "later", 1));
    const original = db.listMessages(chat.id);
    const file = paths.dbPath + ".json";
    if (backend === "sqlite") {
      const handle = new DatabaseSync(paths.dbPath);
      try {
        handle.exec("CREATE TRIGGER fail_delete BEFORE DELETE ON messages BEGIN SELECT RAISE(ABORT, 'fixture failure'); END");
      } finally {
        handle.close();
      }
    } else {
      await rename(file, file + ".bak");
      await mkdir(file);
    }
    expect(() => db.replaceMessageAndTruncateAfter(chat.id, anchor.id, "new", [attachment])).toThrow();
    expect(db.listMessages(chat.id)).toEqual(original);
    if (backend === "json") {
      await rm(file, { recursive: true });
      await rename(file + ".bak", file);
    }
    db.close();
    db = new CloudlessDatabase(paths.dbPath);
    expect(db.listMessages(chat.id)).toEqual(original);
  });

  it.each([
    ["Hi", undefined, false],
    ["What is 17*23?", undefined, true],
    ["Hi", true, true],
    ["What is 17*23?", false, false],
  ] as const)("routes thinking for %j with override %s", async (content, enableThinking, expected) => {
    const engine = fakeEngine(dataDir);
    await startApi(engine);
    const chat = db.createConversation(modelId);
    await readChat(await request(`/api/conversations/${chat.id}/messages`, "POST", { content, enableThinking }));
    expect(engine.stream.mock.calls[0]?.[0].enableThinking).toBe(expected);
  });

  it("keeps thinking steady in a long chat when the template prints it before the messages", async () => {
    const engine = fakeEngine(dataDir);
    const model = engine.modelManager.getModel(modelId)!;
    model.definition = { ...definition, contextLength: 65_536 };
    const head = `{%- set effort = reasoning_effort if enable_thinking is not false else 'off' -%}
      {{- '<|im_start|>system\\nReasoning effort is set to ' + effort + '.' -}}
      {%- for message in messages -%}{{ message.content }}{%- endfor -%}`;
    await mkdir(join(dataDir, "models"), { recursive: true });
    await writeFile(model.localPath!, ggufHeader({ "tokenizer.chat_template": { t: "str", v: head } }));
    await startApi(engine);
    expect((await request(`/api/models/${modelId}/controls`, "PATCH", { contextWindowTokens: 65_536 })).status).toBe(200);
    const send = async (chatId: string, enableThinking?: boolean) => {
      await readChat(await request(`/api/conversations/${chatId}/messages`, "POST", { content: "Hi", enableThinking }));
      return engine.stream.mock.calls.at(-1)![0];
    };
    // Short chat: the router still turns thinking off for a greeting.
    expect((await send(db.createConversation(modelId).id)).enableThinking).toBe(false);
    // Long chat: flipping it would rewrite the prompt's first line and re-read everything.
    const long = db.createConversation(modelId);
    const filler = "The quarterly report lists revenue, costs and staffing by region in detail. ".repeat(1200);
    db.addMessage(message(long.id, "history-1", filler, 1));
    db.addMessage({ ...message(long.id, "history-2", "Noted.", 2), role: "assistant" });
    const steady = await send(long.id);
    expect(steady.enableThinking).toBeUndefined();
    // The person's own choice still wins.
    expect((await send(long.id, false)).enableThinking).toBe(false);
  });

  it("saves controls for the model that answers and rejects unsupported choices before chat", async () => {
    const engine = fakeEngine(dataDir);
    const first = engine.modelManager.getModel(modelId)!;
    const other = { ...first, definition: { ...definition, id: "other" }, localPath: join(dataDir, "other.gguf") };
    const installed = [first, other];
    engine.modelManager.getModel = id => installed.find(model => model.definition.id === id);
    engine.modelManager.getInstalledModels = engine.modelManager.getModels = () => installed;
    const template = "{% if enable_thinking and reasoning_effort not in ('low', 'high', 'xhigh', 'off') %}{{ raise_exception('unsupported') }}{% endif %}";
    await writeFile(first.localPath!, ggufHeader({ "tokenizer.chat_template": { t: "str", v: template } }));
    await startApi(engine);
    const path = `/api/models/${modelId}/controls`;
    expect((await json(path)).thinking.map((item: { value: string }) => item.value)).toEqual(["off", "low", "high", "xhigh"]);
    const send = async (id: string, enableThinking?: boolean) => {
      const chat = db.createConversation(id);
      await readChat(await request(`/api/conversations/${chat.id}/messages`, "POST", { content: "Hi", enableThinking }));
      return engine.stream.mock.calls.at(-1)![0];
    };
    await Promise.all([json(path, "PATCH", { contextWindowTokens: 8192 }), json(path, "PATCH", { thinking: "high", temperature: 0 })]);
    for (const patch of [{ thinking: "medium" }, { contextWindowTokens: 16384 }, { temperature: 3 }]) {
      expect((await request(path, "PATCH", patch)).status).toBe(400);
    }
    expect(await send(modelId)).toMatchObject({ contextLength: 8192, enableThinking: true, thinkingChoice: "high", temperature: 0 });
    expect(await send("auto")).toMatchObject({ modelId, contextLength: 8192, thinkingChoice: "high", temperature: 0 });
    db.updateSettings({ localApiEnabled: true });
    const payload = { model: modelId, messages: [{ role: "user", content: "Hi" }] };
    await json("/v1/chat/completions", "POST", payload);
    expect(engine.stream.mock.calls.at(-1)![0]).toMatchObject({ contextLength: 8192, thinkingChoice: "high", temperature: 0 });
    await json("/v1/chat/completions", "POST", { ...payload, temperature: 1.2 });
    expect(engine.stream.mock.calls.at(-1)![0].temperature).toBe(1.2);
    const explicit = await send(modelId, false);
    expect(explicit.enableThinking).toBe(false);
    expect(explicit.thinkingChoice).toBeUndefined();
    const second = await send("other");
    expect(second).toMatchObject({ modelId: "other", contextLength: 4096, enableThinking: false, temperature: 0.7 });
    expect(second.thinkingChoice).toBeUndefined();
    expect((await json("/api/models/other/controls")).thinking).toEqual([]);
    expect((await request("/api/models/other/controls", "PATCH", { thinking: "low" })).status).toBe(400);
    await json(path, "PATCH", { contextWindowTokens: null, temperature: null, thinking: null });
    expect((await json(path)).chosen).toEqual({});
    expect(await send(modelId)).toMatchObject({ contextLength: 4096, enableThinking: false, temperature: 0.7 });
  });

  it("recovers a pinned v2.7.14 preference without sending stale effort to its model", async () => {
    db.updateSettings({ defaultModelId: modelId, advancedModelControls: true, thinkingLevel: "medium",
      contextWindowTokens: 8192, temperature: 0.3 } as Parameters<typeof db.updateSettings>[0]);
    expect(db.getSettings()).toMatchObject({ temperature: 0.7, modelControls: {
      [modelId]: { thinking: "medium", contextWindowTokens: 8192, temperature: 0.3 } } });
    const engine = await startApi();
    const opts = await json(`/api/models/${modelId}/controls`);
    expect(opts.chosen).toEqual({ contextWindowTokens: 8192, temperature: 0.3 });
    const chat = db.createConversation(modelId);
    await readChat(await request(`/api/conversations/${chat.id}/messages`, "POST", { content: "Hi" }));
    expect(engine.stream.mock.calls[0]![0].thinkingChoice).toBeUndefined();
  });

  it("injects intent-specific guidance for prose, chart, and coding requests", async () => {
    const engine = fakeEngine(dataDir);
    await startApi(engine);
    const chat = db.createConversation(modelId);
    const note = "Write a thank-you note to Alex for making the chart.";
    await readChat(await request(`/api/conversations/${chat.id}/messages`, "POST", { content: note }));
    expect(engine.stream.mock.calls[0]?.[0].messages[0]).toEqual(systemPromptFor("writing"));
    expect(engine.stream.mock.calls[0]?.[0].messages.at(-1)).toEqual(asked(note, "writing"));
    const chart = "Make a bar chart of solar growth from 2010 to 2024";
    await readChat(await request(`/api/conversations/${chat.id}/messages`, "POST", { content: chart }));
    // The system prompt stays the same across intents, so the engine reuses its cache; the note changes.
    expect(engine.stream.mock.calls[1]?.[0].messages[0]).toEqual(systemPromptFor("chart"));
    expect(engine.stream.mock.calls[1]?.[0].messages[0]).toEqual(engine.stream.mock.calls[0]?.[0].messages[0]);
    expect(engine.stream.mock.calls[1]?.[0].messages.at(-1)).toEqual(asked(chart, "chart"));
    // Earlier requests go back with the notes they were sent with, so the engine's cache of them still matches.
    expect(engine.stream.mock.calls[1]?.[0].messages[1]).toEqual(engine.stream.mock.calls[0]?.[0].messages.at(-1));
    expect(engine.stream.mock.calls[1]?.[0].messages.slice(0, 2)).toEqual(engine.stream.mock.calls[0]?.[0].messages);
    const react = "Build a landing page in React";
    await readChat(await request(`/api/conversations/${chat.id}/messages`, "POST", { content: react }));
    expect(engine.stream.mock.calls[2]?.[0].messages[0]).toEqual(systemPromptFor("coding"));
    expect(engine.stream.mock.calls[2]?.[0].messages.at(-1)).toEqual(asked(react, "coding"));
  });

  it("keeps the system prompt and recent complete turns within the running model's context", async () => {
    const engine = fakeEngine(dataDir);
    const model = engine.modelManager.getModel(modelId)!;
    model.definition = { ...definition, contextLength: 32768 };
    await startApi(engine);
    const baseline = db.createConversation(modelId);
    await readChat(await request(`/api/conversations/${baseline.id}/messages`, "POST", { content: "Hello" }));
    const builtIn = engine.stream.mock.calls[0]![0].messages[0]!;
    expect(builtIn).toEqual(guidance);
    await json("/api/settings", "PATCH", { systemPrompt: "remember system" });
    const chat = db.createConversation(modelId);
    for (let i = 0; i < 6; i++) {
      db.addMessage({ conversationId: chat.id, role: "user", content: i + "question".repeat(400) });
      db.addMessage({ conversationId: chat.id, role: "assistant", content: i + "answer".repeat(400) });
    }
    await readChat(await request(`/api/conversations/${chat.id}/messages`, "POST", { content: "latest" }));
    // History passed 75% of the window, so older turns are summarized first, then the turn runs.
    const summary = engine.stream.mock.calls[1]![0];
    expect(summary.messages[0]?.content).toContain("You compress chat history");
    expect(summary.tools).toBeUndefined();
    const input = engine.stream.mock.calls[2]![0];
    expect(input.contextLength).toBe(4096);
    expect(input.messages[0]).toEqual({
      role: "system",
      content: systemPromptFor("chat", "remember system").content + "\n\n[Earlier conversation summary]\nIt is four.",
    });
    expect(input.messages[1]?.role).toBe("user");
    expect(input.messages.at(-1)).toEqual(asked("latest"));
    expect(db.listMessages(chat.id)).toHaveLength(14);
  });

  it.each([["Café / plans!", "Cafe-plans.md"], ["空", "cloudless-chat.md"], ["CON", "_CON.md"]])(
    "exports %s with safe headers and fenced files", async (title, filename) => {
      await startApi();
      const chat = db.createConversation(modelId, title);
      db.addMessage({ conversationId: chat.id, role: "user", content: "", attachments: [
        { name: "sample.md", size: 3, content: "```" },
      ] });
      db.addMessage({ conversationId: chat.id, role: "assistant", content: "Answer", reasoning: "private reasoning" });
      const response = await request(`/api/conversations/${chat.id}/export`);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
      expect(response.headers.get("content-disposition")).toBe(`attachment; filename="${filename}"`);
      expect(await response.text()).toBe([
        `# ${title}`, "", "**You**", "", "", "**Attachment: sample.md**", "",
        "````", "```", "````", "", "**Cloudless (Fixture Fast)**", "", "Answer", "",
      ].join("\n"));
    },
  );
});

it("pauses background downloads over HTTP, broadcasts durable bytes, resumes by Range, and cancels cleanly", async () => {
  const engine = fakeEngine(dataDir);
  const manager = new ModelManager(paths, hardware);
  await manager.initialize();
  const [first, second, third] = manager.getRecommendedModels().map((m) => m.definition);
  for (const model of [first!, third!]) {
    const file = join(paths.modelsDir, model.hfFile);
    await writeFile(file, "GGUF");
    await truncate(file, model.sizeBytes);
  }
  await manager.initialize();
  const next = second!;
  const part = join(paths.modelsDir, next.hfFile + ".part");
  const chunk = Buffer.from("GGUFpartial");
  const ranges: (string | null)[] = [];
  const fetchLocal = globalThis.fetch;
  const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation((url, init) => {
    if (String(url).startsWith("http://127.0.0.1:")) return fetchLocal(url, init);
    if (url !== next.downloadUrl) throw new Error("Unexpected download");
    const range = new Headers(init?.headers).get("range");
    ranges.push(range);
    const headers = new Headers();
    if (range) headers.set("content-range", `bytes ${chunk.length}-${next.sizeBytes - 1}/${next.sizeBytes}`);
    // Hold the connection open after one chunk so the real pipeline must abort and close its file.
    const body = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(chunk); } });
    return Promise.resolve(new Response(body, { status: range ? 206 : 200, headers }));
  });
  const setup = new SetupOrchestrator(hardware, manager, engine.runtime);
  const started = vi.spyOn(manager, "startDownload");
  const stop = new AbortController();
  let readEvents: Promise<void> | undefined;
  try {
    await startApi({ ...engine, setup, modelManager: manager });
    const response = await fetch(base + "/api/events", { signal: stop.signal });
    const events: ServerEvent[] = [];
    readEvents = collectServerEvents(response, events, stop.signal);
    await json("/api/setup/resume", "POST");
    await json("/api/setup/start", "POST", {});
    await vi.waitFor(async () => expect(await readFile(part)).toEqual(chunk));
    // A download setup starts in the background never removes a model to make room.
    expect(started.mock.calls).toEqual([[next.id, { makeRoom: false }]]);
    const paused = await json("/api/setup/pause", "POST");
    expect(paused).toMatchObject({ backgroundDownloadsPaused: true, backgroundDownloadsActive: false });
    await vi.waitFor(() => {
      expect(events).toContainEqual({ type: "setup_update", status: expect.objectContaining({ backgroundDownloadsPaused: true }) });
      expect(events).toContainEqual({ type: "model_update", model: expect.objectContaining({
        definition: next, status: "not_installed", downloadedBytes: chunk.length,
      }) });
    });
    expect(await readFile(part)).toEqual(chunk);
    const resumeStart = events.length;
    expect((await json("/api/setup/resume", "POST")).backgroundDownloadsPaused).toBe(false);
    await vi.waitFor(async () => expect((await stat(part)).size).toBe(2 * chunk.length));
    expect(ranges).toEqual([null, `bytes=${chunk.length}-`]);
    await json(`/api/models/${next.id}/cancel`, "POST");
    expect(manager.getModel(next.id)).toMatchObject({ status: "not_installed", downloadedBytes: 0 });
    await expect(stat(part)).rejects.toMatchObject({ code: "ENOENT" });
    expect(events.slice(resumeStart).some(e => e.type === "setup_update" && !e.status.backgroundDownloadsPaused &&
      e.status.backgroundDownloadsActive)).toBe(true);
  } finally {
    stop.abort();
    await readEvents;
    setup.pauseBackgroundDownloads();
    await manager.deleteModel(next.id);
    fetchMock.mockRestore();
  }
});

it("cancels a partial download left by a previous session before acknowledging the request", async () => {
  const engine = fakeEngine(dataDir);
  const manager = new ModelManager(paths, hardware);
  const model = manager.getCatalog()[0]!;
  const part = join(paths.modelsDir, model.hfFile + ".part");
  await writeFile(part, "GGUFprevious");
  await manager.initialize();
  expect(manager.getModel(model.id)?.downloadedBytes).toBe(12);
  await startApi({ ...engine, modelManager: manager });
  await json(`/api/models/${model.id}/cancel`, "POST");
  await expect(stat(part)).rejects.toMatchObject({ code: "ENOENT" });
  expect(manager.getModel(model.id)).toMatchObject({ status: "not_installed", downloadedBytes: 0 });
});

describe("v3 HTTP contracts", () => {
  it("runs a daily folder workflow once without tools and skips detached or replaced folders", async () => {
    requestToken = "workspace-token";
    const engine = await startApi(fakeEngine(dataDir), { apiToken: requestToken });
    const folder = join(dataDir, "notes");
    await mkdir(folder);
    const chat = db.createConversation(modelId);
    const workflow = db.createWorkflow({ name: "Brief", instructions: "Summarize the desk dimensions." });
    const route = `/api/conversations/${chat.id}/workspace`;
    await json(route, "POST", { path: folder });
    const { revision } = await json(route + "/context");
    await json(route + "/context", "POST", { revision, instructions: "Use metric.", memory: "Cedar desk." });
    const task = route + "/task";
    const before = await json(task);
    expect(before.task).toBeNull();
    const save = { action: "save", revision: before.revision, workflowId: workflow.id, time: "09:15" };
    expect((await request(task, "POST", { ...save, time: "25:72" })).status).toBe(400);
    const state = await json(task, "POST", save);
    expect((await request(task, "POST", save)).status).toBe(409);
    const due = state.task.nextRun;
    expect(new Date(due).getHours()).toBe(9);
    expect(new Date(due).getMinutes()).toBe(15);
    await server!.runFolderTasks(due - 1);
    expect(engine.stream).not.toHaveBeenCalled();
    await Promise.all([server!.runFolderTasks(due), server!.runFolderTasks(due)]);
    expect(engine.stream).toHaveBeenCalledTimes(1);
    const input = engine.stream.mock.calls[0]![0];
    expect(input.tools).toBeUndefined();
    expect(input.messages[0]!.content).toContain("Cedar desk.");
    expect(input.messages.at(-1)!.content).toContain(workflow.instructions);
    const after = await json(task);
    expect(after.task.report).toBe(engineCompletion.content);
    expect(after.task.nextRun).toBeGreaterThan(due);
    await server!.runFolderTasks(due);
    expect(engine.stream).toHaveBeenCalledTimes(1);
    await json(route, "POST", { path: null });
    await server!.runFolderTasks(after.task.nextRun);
    expect(engine.stream).toHaveBeenCalledTimes(1);
    await json(route, "POST", { path: folder });
    await json(task, "POST", { action: "run", revision: after.revision });
    expect(engine.stream).toHaveBeenCalledTimes(2);
    await rename(folder, folder + "-old");
    await mkdir(folder);
    await server!.runFolderTasks(after.task.nextRun);
    expect(engine.stream).toHaveBeenCalledTimes(2);
    await json(route, "POST", { path: folder });
    expect((await json(task)).task).toBeNull();
    db.deleteWorkflow(workflow.id);
    expect(db.dueFolderTasks(after.task.nextRun)).toHaveLength(0);
  });

  it("lets a live chat interrupt a daily report and retries without publishing partial output", async () => {
    requestToken = "workspace-token";
    const engine = await startApi(fakeEngine(dataDir), { apiToken: requestToken });
    const chat = db.createConversation(modelId);
    const route = `/api/conversations/${chat.id}`;
    await json(route + "/workspace", "POST", { path: dataDir });
    const task = route + "/workspace/task";
    const workflow = db.createWorkflow({ name: "Daily", instructions: "Summarize the current notes." });
    const { revision } = await json(task);
    const { task: { nextRun } } = await json(task, "POST", { action: "save", revision, workflowId: workflow.id, time: "08:00" });
    engine.stream.mockImplementationOnce(async ({ signal }) => {
      await new Promise(resolve => signal!.addEventListener("abort", resolve, { once: true }));
      return { ...engineCompletion, aborted: true, content: "unfinished" };
    });
    const running = server!.runFolderTasks(nextRun);
    await vi.waitFor(() => expect(engine.stream).toHaveBeenCalledTimes(1));
    await readChat(await request(route + "/messages", "POST", { content: "Hello" }));
    await running;
    expect((await json(task)).task).toMatchObject({ nextRun, report: null, error: null });
    await server!.runFolderTasks(nextRun);
    const complete = await json(task);
    expect(complete.task.report).toBe(engineCompletion.content);
    await json(task, "POST", { action: "remove", revision: complete.revision });
    expect((await json(task)).task).toBeNull();
    expect(db.getWorkflow(workflow.id)).toBeDefined();
  });

  it("keeps editable folder context across chats and restarts without following a changed link", async () => {
    requestToken = "workspace-token";
    const engine = await startApi(fakeEngine(dataDir), { apiToken: requestToken });
    const folder = join(dataDir, "plans");
    const other = join(dataDir, "invoices");
    await mkdir(folder);
    await mkdir(other);
    const first = db.createConversation(modelId);
    const next = db.createConversation(modelId);
    const base = (chat: typeof first) => `/api/conversations/${chat.id}/workspace`;
    const notes = (chat: typeof first) => base(chat) + "/context";
    const ask = async () => {
      await readChat(await request(`/api/conversations/${next.id}/messages`, "POST", { content: "Which units should we use?" }));
      return engine.stream.mock.calls.at(-1)![0].messages[0]!.content;
    };
    for (const chat of [first, next]) await json(base(chat), "POST", { path: folder });
    db.addMessage(message(first.id, "units", "Which units?", 1));
    const initial = await json(notes(first));
    const save = { revision: initial.revision, instructions: "Use centimetres.", memory: "The desk is cedar." };
    await json(notes(first), "POST", save);
    expect((await request(notes(first), "POST", save)).status).toBe(409);
    await server!.closeAll();
    db.close();
    db = new CloudlessDatabase(paths.dbPath);
    await startApi(engine, { apiToken: requestToken });
    const saved = await json(notes(next));
    expect(saved).toMatchObject({ instructions: save.instructions, memory: save.memory, chats: [{ conversationId: first.id }] });
    expect(await ask()).toContain(save.instructions);
    expect(await ask()).toContain(save.memory);
    await json(base(next), "POST", { path: other });
    expect(await json(notes(next))).toMatchObject({ instructions: "", memory: "", chats: [] });
    expect((await request(notes(next), "POST", save)).status).toBe(409);
    expect(await ask()).not.toContain(save.memory);
    expect((await request(notes(first), "POST", { ...save, revision: saved.revision, memory: "x".repeat(1501) })).status).toBe(400);
    await json(notes(first), "POST", { revision: saved.revision, instructions: "", memory: "" });
    await json(base(next), "POST", { path: folder });
    expect(await ask()).not.toContain(save.instructions);
    await rename(folder, folder + "-old");
    await mkdir(folder);
    expect((await request(notes(next))).status).toBe(409);
    await json(base(next), "POST", { path: folder });
    expect((await json(notes(next))).chats).toEqual([]);
  });

  it("refreshes only linked documents and never follows a replacement workspace", async () => {
    requestToken = "workspace-token";
    await startApi(undefined, { apiToken: requestToken });
    const folder = join(dataDir, "terms");
    const other = join(dataDir, "other");
    await mkdir(folder);
    await mkdir(other);
    const name = "Contract.md";
    await writeFile(join(folder, name), "Refund period is seven days.");
    await writeFile(join(other, name), "Refund period is ninety days.");
    const chat = db.createConversation(modelId);
    const route = `/api/conversations/${chat.id}/workspace`;
    await json(route, "POST", { path: folder });
    const link = { action: "link", collection: "Terms", name, conversationId: chat.id, root: await realpath(folder) };
    const search = { action: "search", collection: "Terms", query: "refund period" };
    const { files } = await json("/api/library", "POST", link);
    expect(files[0].linked).toBe(true);
    expect((await json("/api/library", "POST", search)).hits[0].text).toContain("seven");
    await writeFile(join(folder, name), "Refund period is fourteen days.");
    expect((await json("/api/library", "POST", search)).hits[0].text).toContain("fourteen");
    await json(route, "POST", { path: other });
    expect((await request("/api/library", "POST", search)).status).toBe(409);
    await json("/api/library", "POST", { action: "remove", id: files[0].id });
    expect((await json("/api/library", "POST", search)).hits).toEqual([]);
    expect((await request("/api/library", "POST", { ...link, root: await realpath(other), name: "../terms/Contract.md" })).ok).toBe(false);
  });

  it("links a workspace, inspects its files and git changes, then unlinks it", async () => {
    requestToken = "workspace-token";
    await startApi(undefined, { apiToken: requestToken });
    const repo = join(dataDir, "project");
    await mkdir(join(repo, "node_modules"), { recursive: true });
    await writeFile(join(repo, "node_modules", "ignored.txt"), "dependency");
    const emptyHooks = join(dataDir, "no-hooks");
    await mkdir(emptyHooks, { recursive: true });
    const file = join(repo, "hello.txt");
    const git = (...args: string[]) => execFileSync("git", ["-c", "core.hooksPath=" + emptyHooks,
      "-c", "commit.gpgSign=false", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", ...args],
      { cwd: repo, env: { ...process.env, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_SYSTEM: devNull } });
    git("init", "-q", "-b", "main");
    await writeFile(file, "before\n");
    git("add", "hello.txt");
    git("commit", "-qm", "Initial");
    const chat = db.createConversation(modelId);
    const route = `/api/conversations/${chat.id}/workspace`;
    const root = await realpath(repo);
    expect(await json(route, "POST", { path: repo })).toMatchObject({
      workspace: { path: root, isGitRepo: true, branch: "main" }, conversation: { workspacePath: root },
    });
    expect((await json(route + "/tree")).entries).toEqual([{ path: "hello.txt", name: "hello.txt", kind: "file", size: 7 }]);
    expect(await json(route + "/file?path=hello.txt")).toEqual({ path: "hello.txt", size: 7, content: "before\n" });
    const invalid = await request(route + "/file?path=" + encodeURIComponent("../etc/passwd"));
    expect(invalid.status).toBe(400);
    expect((await invalid.json()).error).toMatch(/relative file path/);

    const apply = () => json(route + "/apply", "POST", { path: "hello.txt", content: "after\n" });
    const edit = await apply();
    expect(edit).toEqual({ path: "hello.txt", created: false, undoToken: expect.any(String),
      diff: "--- a/hello.txt\n+++ b/hello.txt\n@@ -1 +1 @@\n-before\n+after\n" });
    expect(await readFile(file, "utf8")).toBe("after\n");
    expect(await json(route + "/git")).toMatchObject({ isGitRepo: true, branch: "main",
      changedFiles: expect.arrayContaining([{ path: "hello.txt", status: "M" }]), diff: expect.stringContaining(edit.diff) });
    const undo = (undoToken: string) => json(route + "/undo", "POST", { undoToken });
    expect(await undo(edit.undoToken)).toEqual({ path: "hello.txt", restored: true });
    expect(await readFile(file, "utf8")).toBe("before\n");
    const second = await apply();
    await writeFile(file, "outside edit\n");
    expect(await undo(second.undoToken)).toEqual({ path: "hello.txt", restored: false });
    expect(await readFile(file, "utf8")).toBe("outside edit\n");

    expect(await json(route, "POST", { path: null })).toMatchObject({ conversation: { workspacePath: null }, workspace: null });
    expect(db.getConversation(chat.id)?.workspacePath).toBeNull();
    expect((await request(route + "/tree")).status).toBe(409);

    // S2: a folder swapped in at the same path after linking is refused, not followed.
    await json(route, "POST", { path: repo });
    await rename(repo, join(dataDir, "project-old"));
    await mkdir(repo);
    await writeFile(join(repo, "hello.txt"), "impostor\n");
    const swapped = await request(route + "/file?path=hello.txt");
    expect(swapped.status).toBe(409);
    expect((await swapped.json()).error).toMatch(/replaced|Link it again/);
    expect((await request(route + "/apply", "POST", { path: "hello.txt", content: "x" })).status).toBe(409);
    expect(await readFile(join(repo, "hello.txt"), "utf8")).toBe("impostor\n");
    // Linking again pins the new folder.
    await json(route, "POST", { path: repo });
    expect(await json(route + "/file?path=hello.txt")).toMatchObject({ content: "impostor\n" });
  });

  it("lists a chat's own changes for a folder without Git, each from before the chat first touched it", async () => {
    requestToken = "workspace-token";
    await startApi(undefined, { apiToken: requestToken });
    const folder = join(dataDir, "plain");
    await mkdir(folder);
    await writeFile(join(folder, "list.txt"), "milk\n");
    const chat = db.createConversation(modelId);
    const route = `/api/conversations/${chat.id}/workspace`;
    await json(route, "POST", { path: folder });
    expect(await json(route + "/git")).toMatchObject({ isGitRepo: false, changedFiles: [], diff: "" });

    // Two replies change the same two files. A reply's changes reach its run record with their undo handles.
    const reply = async (id: string, createdAt: number, files: Record<string, string>) => {
      const user = db.addMessage(message(chat.id, id, "Change the files", createdAt));
      const run = db.createRun({ conversationId: chat.id, userMessageId: user.id, surface: "project" });
      const changed: { path: string; action: "created" | "edited"; undoToken: string }[] = [];
      for (const [path, content] of Object.entries(files)) {
        const edit = await json(route + "/apply", "POST", { path, content });
        changed.push({ path, action: edit.created ? "created" : "edited", undoToken: edit.undoToken });
      }
      db.updateRun(run.id, { files: changed, status: "done" });
    };
    await reply("first", 1, { "list.txt": "milk\neggs\n", "notes.txt": "one\n" });
    await reply("second", 2, { "list.txt": "milk\neggs\nbutter\n", "notes.txt": "one\ntwo\n" });

    // The second reply's edits do not hide the first's: the list starts from the file as the chat found it.
    const status = await json(route + "/git");
    expect(status).toMatchObject({ isGitRepo: false,
      changedFiles: [{ path: "list.txt", status: "M" }, { path: "notes.txt", status: "A" }] });
    expect(status.diff).toContain("--- a/list.txt\n+++ b/list.txt\n");
    expect(status.diff).toContain(" milk\n+eggs\n+butter\n");
    expect(status.diff).toContain("--- /dev/null\n+++ b/notes.txt\n");
    expect(status.diff).toContain("+one\n+two\n");
  });

  it("S8: refuses privileged host routes without a configured session token, but keeps the basics open", async () => {
    await startApi();
    const chat = db.createConversation(modelId);
    for (const [path, method, body] of [
      ["/api/devices", "GET", undefined],
      ["/api/devices/boot", "POST", { deviceId: "x" }],
      ["/api/preview/open", "POST", { url: "http://127.0.0.1:1" }],
      ["/api/preview/snapshot", "POST", {}],
      [`/api/conversations/${chat.id}/approvals/appr_1`, "POST", { decision: "allow" }],
      [`/api/conversations/${chat.id}/workspace`, "POST", { path: dataDir }],
      [`/api/conversations/${chat.id}/workspace/task`, "GET", undefined],
      [`/api/conversations/${chat.id}/workspace/task`, "POST", {}],
      [`/api/conversations/${chat.id}/workspace/context`, "GET", undefined],
      [`/api/conversations/${chat.id}/workspace/context`, "POST", {}],
      [`/api/conversations/${chat.id}/workspace/tree`, "GET", undefined],
      [`/api/conversations/${chat.id}/workspace/apply`, "POST", { path: "a", content: "b" }],
    ] as const) {
      const response = await request(path, method, body);
      expect(response.status, `${method} ${path}`).toBe(403);
      expect((await response.json()).error).toBe(
        "Privileged host actions require an authenticated Cloudless desktop session or CLOUDLESS_API_TOKEN.");
    }
    expect(db.getConversation(chat.id)?.workspacePath ?? null).toBeNull();
    for (const path of ["/api/health", "/api/system", "/api/setup/status", "/api/models", "/api/conversations", "/api/settings",
      `/api/conversations/${chat.id}`]) {
      expect((await request(path)).status, path).toBe(200);
    }
    // Tokenless chat turns never offer host tools to the model.
    const engine = fakeEngine(dataDir);
    await server?.closeAll();
    await startApi(engine);
    db.updateConversation(chat.id, { workspacePath: await realpath(dataDir) });
    await readChat(await request(`/api/conversations/${chat.id}/messages`, "POST", { content: "List my files" }));
    const tools = (engine.stream.mock.calls[0]?.[0].tools ?? []).map((tool) => tool.function.name);
    expect(tools.some((name) => name.startsWith("workspace_") || name.startsWith("browser_") || name.startsWith("device_"))).toBe(false);

    // With the token, the same routes are reachable.
    await server?.closeAll();
    requestToken = "privileged-token";
    await startApi(undefined, { apiToken: requestToken });
    expect((await request(`/api/conversations/${chat.id}/approvals/appr_1`, "POST", { decision: "allow" })).status).toBe(404);
  });

  it("S14: reads real dimensions from PNG, JPEG (baseline and progressive) and WebP (VP8, VP8L, VP8X)", () => {
    const fixtures: Array<[string, string, string]> = [
      ["image/png", "png", IMAGE_FIXTURES.png],
      ["image/jpeg", "baseline", IMAGE_FIXTURES.baselineJpeg],
      ["image/jpeg", "progressive", IMAGE_FIXTURES.progressiveJpeg],
      ["image/webp", "VP8", IMAGE_FIXTURES.lossyWebp],
      ["image/webp", "VP8L", IMAGE_FIXTURES.losslessWebp],
      ["image/webp", "VP8X", IMAGE_FIXTURES.extendedWebp],
    ];
    for (const [mime, label, base64] of fixtures) {
      expect(parseImageHeader(Buffer.from(base64, "base64")), label).toEqual({ mime, width: 3, height: 2 });
    }
    expect(parseImageHeader(Buffer.from("not an image"))).toBeNull();
    expect(parseImageHeader(Buffer.from(IMAGE_FIXTURES.png, "base64").subarray(0, 20))).toBeNull();
    expect(parseImageHeader(Buffer.from(IMAGE_FIXTURES.baselineJpeg, "base64").subarray(0, 40))).toBeNull();
  });

  it("S14/S22: rejects images with lying labels or huge dimensions, and refuses images when vision is unavailable", async () => {
    const png = Buffer.from(IMAGE_FIXTURES.png, "base64");
    const sized = (width: number, height: number) => {
      const copy = Buffer.from(png);
      copy.writeUInt32BE(width, 16);
      copy.writeUInt32BE(height, 20);
      return copy;
    };
    const engine = fakeEngine(dataDir);
    const visionRuntime = Object.assign(engine.runtime, { supportsVision: () => true });
    await startApi({ ...engine, runtime: visionRuntime });
    expect((await json("/api/system")).visionAvailable).toBe(true);
    const chat = db.createConversation(modelId);
    const send = (dataUrl: string) => request(`/api/conversations/${chat.id}/messages`, "POST", {
      content: "What is this?", attachments: [{ name: "a.png", kind: "image", dataUrl }],
    });
    const asPng = (bytes: Buffer) => `data:image/png;base64,${bytes.toString("base64")}`;
    const lying = await send(`data:image/png;base64,${IMAGE_FIXTURES.baselineJpeg}`);
    expect(lying.status).toBe(400);
    expect((await lying.json()).error).toMatch(/damaged|claims/);
    expect((await send(asPng(Buffer.from("garbage")))).status).toBe(400);
    expect((await send(asPng(sized(MAX_IMAGE_SIDE + 1, 1)))).status).toBe(400);
    expect((await send(asPng(sized(4096, 4000)))).status).toBe(400);
    expect(4096 * 4000).toBeGreaterThan(MAX_IMAGE_PIXELS);
    expect(db.listMessages(chat.id)).toEqual([]);

    await server?.closeAll();
    await startApi(fakeEngine(dataDir));
    expect((await json("/api/system")).visionAvailable).toBe(false);
    const refused = await send(asPng(png));
    expect(refused.status).toBe(422);
    expect((await refused.json()).error).toBe(
      "The active local model does not support image vision yet. Attach text, code, PDF, Word, or Excel files instead.");
    expect(db.listMessages(chat.id)).toEqual([]);
  });

  it("S9: keeps the visual frame cache under its total byte budget by evicting the oldest frames", async () => {
    requestToken = "frame-budget-token";
    await startApi(undefined, { apiToken: requestToken });
    const html = `<p>${"x".repeat(2 * 1024 * 1024 - 64)}</p>`;
    const urls: string[] = [];
    for (let i = 0; i < 9; i++) {
      const response = await request("/api/visual-frame", "POST", { html });
      expect(response.status).toBe(201);
      urls.push((await response.json()).url);
    }
    // Nine ~2 MiB frames exceed 16 MiB, so the first is gone and the latest remains.
    expect((await fetch(base + urls[0]!)).status).toBe(404);
    expect((await fetch(base + urls[8]!)).status).toBe(200);
  });

  it("S15: storage hygiene never treats stored image attachments as orphans", async () => {
    const engine = fakeEngine(dataDir);
    const storage = new StorageManager(paths, hardware, { modelManager: engine.modelManager });
    const dir = join(paths.imagesDir, "attachments");
    await mkdir(dir, { recursive: true });
    const file = join(dir, `attach_${"a".repeat(32)}.png`);
    await writeFile(file, Buffer.from(IMAGE_FIXTURES.png, "base64"));
    const old = new Date(Date.now() - 30 * 24 * 3600_000);
    await utimes(file, old, old);
    for (const aggressive of [false, true]) {
      await storage.runHygiene({ aggressive, referencedImageIds: new Set(), budgetGB: 0, autoCleanupEnabled: true });
    }
    expect((await stat(file)).isFile()).toBe(true);
  });

  it("S16: the shared runtime scheduler runs jobs one at a time, in order, and survives failures", async () => {
    const schedule = createRuntimeScheduler();
    const order: string[] = [];
    let release!: () => void;
    const first = schedule(async () => { order.push("a:start"); await new Promise<void>((r) => { release = r; }); order.push("a:end"); });
    const failing = schedule(async () => { order.push("b"); throw new Error("boom"); });
    const third = schedule(async () => { order.push("c"); return 3; });
    await new Promise((r) => setTimeout(r, 10));
    expect(order).toEqual(["a:start"]);
    release();
    await first;
    await expect(failing).rejects.toThrow("boom");
    expect(await third).toBe(3);
    expect(order).toEqual(["a:start", "a:end", "b", "c"]);
  });

  it.each(["sqlite", "json"])("streams, serves and cleans up generated images with %s persistence", async (backend) => {
    if (backend === "json") await useJsonFallback();
    const runtime = new ImageRuntime(paths, hardware);
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/b2QAAAAASUVORK5CYII=", "base64");
    // Only replace inference. File resolution, streaming, persistence and deletion use production code.
    const generate = vi.spyOn(runtime, "generateImage").mockImplementation(async ({ prompt, onStatus }) => {
      const id = randomUUID();
      onStatus?.({ stage: "generating", modelName: "Swift Studio", progress: 0.5, detail: "Painting" });
      await writeFile(join(paths.imagesDir, id + ".png"), png);
      return { id, prompt, modelId: "sd-turbo", modelName: "Swift Studio", width: 1, height: 1,
        url: "/api/images/" + id, createdAt: Date.now(), durationMs: 15 };
    });
    const { stream } = await startApi(fakeEngine(dataDir), { imageRuntime: runtime });
    const chat = db.createConversation(modelId, "Pictures");
    const route = `/api/conversations/${chat.id}`;
    const retained = db.createConversation(modelId);
    const results = [];
    for (const [body, prompt] of [
      [{ content: "draw a sunset over mountains" }, "drawing of a sunset over mountains"],
      [{ content: "blue horizon", mode: "image" }, "blue horizon"],
    ] as const) {
      const events = await readChat(await request(route + "/messages", "POST", body));
      expect(events.map(event => event.type)).toEqual(["user_message", "run_started", "image_status", "image_generated", "run_finished", "done"]);
      const image = events.find(event => event.type === "image_generated")!.image;
      const done = events.find(event => event.type === "done")!.message;
      expect(image).toMatchObject({ prompt, url: "/api/images/" + image.id });
      expect(done).toMatchObject({ role: "assistant", images: [image] });
      expect(events[2]).toMatchObject({ stage: "generating", modelName: image.modelName, progress: 0.5 });
      const response = await request(image.url);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("image/png");
      expect(Buffer.from(await response.arrayBuffer())).toEqual(png);
      results.push(done);
    }
    const exported = await (await request(route + "/export")).text();
    for (const result of results) {
      const image = result.images![0]!;
      expect(exported).toContain(`[Generated image: ${image.prompt}](${base}${image.url})`);
    }
    expect(generate).toHaveBeenCalledTimes(2);
    expect(stream).not.toHaveBeenCalled();
    const reopened = new CloudlessDatabase(paths.dbPath);
    try {
      expect(reopened.listMessages(chat.id).filter(m => m.role === "assistant")).toEqual(results);
    } finally { reopened.close(); }
    const [first, second] = results.map(m => m.images![0]!);
    db.addMessage({ conversationId: retained.id, role: "assistant", content: "", images: [second!] });
    await json(route, "DELETE");
    expect((await request(first!.url)).status).toBe(404);
    await expect(stat(join(paths.imagesDir, first!.id + ".png"))).rejects.toMatchObject({ code: "ENOENT" });
    expect((await request(second!.url, "HEAD")).status).toBe(200);
    await json("/api/conversations/" + retained.id, "DELETE");
    expect((await request(second!.url)).status).toBe(404);
  });

  it("lists image models and removes a downloaded model through the API", async () => {
    const runtime = new ImageRuntime(paths, hardware);
    const model = runtime.getModels()[0]!.definition;
    const file = join(paths.imageModelsDir, model.files[0]!.localName);
    const header = Buffer.from('{"__metadata__":{}}');
    const size = Buffer.alloc(8);
    size.writeBigUInt64LE(BigInt(header.length));
    await writeFile(file, Buffer.concat([size, header]));
    await truncate(file, model.sizeBytes);
    await runtime.initialize();
    await startApi(fakeEngine(dataDir), { imageRuntime: runtime });
    const models = () => json("/api/image-models");
    expect((await models()).slice(0, 2)).toMatchObject([{ definition: { id: model.id }, status: "installed" },
      { definition: { id: "sdxl-turbo" } }]);
    expect(await json("/api/image-models/" + model.id, "DELETE")).toEqual({ ok: true });
    expect((await models())[0]).toMatchObject({ definition: { id: model.id }, status: "not_installed" });
    await expect(stat(file)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await request("/api/image-models/missing", "DELETE")).status).toBe(404);
  });

  it("saves a chosen picture model only when it fits this computer", async () => {
    const runtime = new ImageRuntime(paths, { ...hardware, totalMemoryBytes: 16 * 1024 ** 3, totalMemoryGB: 16 });
    await startApi(fakeEngine(dataDir), { imageRuntime: runtime });
    expect(await json("/api/settings")).toMatchObject({ imageModelId: null });
    expect(runtime.getActiveModel().id).toBe("z-image-turbo");
    expect(await json("/api/settings", "PATCH", { imageModelId: "sdxl-turbo" })).toMatchObject({ imageModelId: "sdxl-turbo" });
    expect(runtime.getActiveModel().id).toBe("sdxl-turbo");
    const fits = (await json("/api/image-models")) as { definition: { id: string }; fitsThisComputer: boolean }[];
    expect(fits.find((model) => model.definition.id === "sdxl-turbo")?.fitsThisComputer).toBe(true);
    expect(fits.find((model) => model.definition.id === "qwen-image-plus")?.fitsThisComputer).toBe(false);
    for (const imageModelId of ["qwen-image-plus", "no-such-model", 7, ""]) {
      expect((await request("/api/settings", "PATCH", { imageModelId })).status).toBe(400);
    }
    expect(runtime.getActiveModel().id).toBe("sdxl-turbo");
    expect(await json("/api/settings", "PATCH", { imageModelId: "auto" })).toMatchObject({ imageModelId: null });
    expect(runtime.getActiveModel().id).toBe("z-image-turbo");
  });

  it("validates storage settings atomically and reports actual cleanup", async () => {
    const engine = fakeEngine(dataDir);
    const storage = new StorageManager(paths, hardware, { modelManager: engine.modelManager });
    // A new limit means a new pick of recommended models, and setup is told about it.
    const repick = vi.fn();
    Object.assign(engine.modelManager, { refreshRecommendation: repick });
    const setupRefresh = vi.spyOn(engine.setup, "refresh");
    await startApi(engine, { storageManager: storage });
    for (const storageBudgetGB of [0, 12.5, 2000]) {
      expect(await json("/api/settings", "PATCH", { storageBudgetGB, autoCleanupEnabled: false }))
        .toMatchObject({ storageBudgetGB, autoCleanupEnabled: false });
      const summary = await json("/api/storage");
      expect(summary.autoCleanupEnabled).toBe(false);
      if (storageBudgetGB) expect(summary.budgetGB).toBe(storageBudgetGB);
      else expect(summary.budgetGB).toBeGreaterThan(0);
    }
    expect(repick).toHaveBeenCalledTimes(3);
    expect(setupRefresh).toHaveBeenCalledTimes(3);
    for (const patch of [{ storageBudgetGB: -1 }, { storageBudgetGB: 2001 }, { storageBudgetGB: "12" },
      { storageBudgetGB: 1, autoCleanupEnabled: "false" }]) {
      expect((await request("/api/settings", "PATCH", patch)).status).toBe(400);
    }
    expect(await json("/api/settings")).toMatchObject({ storageBudgetGB: 2000, autoCleanupEnabled: false });
    await json("/api/settings", "PATCH", { autoCleanupEnabled: true });
    // A refused limit, or a change that is not the limit, leaves the pick alone.
    expect(repick).toHaveBeenCalledTimes(3);
    const log = join(paths.logsDir, "engine.log.1");
    await writeFile(log, "old log");
    const before = await json("/api/storage");
    expect(before.reclaimableBytes).toBe(7);
    expect(await json("/api/storage/cleanup", "POST", { aggressive: false })).toMatchObject({
      freedBytes: 7, removedFiles: 1, evictedModelIds: [], summary: { reclaimableBytes: 0, autoCleanupEnabled: true },
    });
    await expect(stat(log)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await json("/api/storage/cleanup", "POST", {})).toMatchObject({ freedBytes: 0, removedFiles: 0 });
  });

  it("still cleans up when one message's saved pictures are damaged, and removes no picture", async () => {
    const engine = fakeEngine(dataDir);
    const storage = new StorageManager(paths, hardware, { modelManager: engine.modelManager });
    await startApi(engine, { storageManager: storage });
    const picture = (id: string) => ({
      id, prompt: "p", url: `/api/images/${id}`, width: 1, height: 1, modelId: "m", modelName: "M", durationMs: 1, createdAt: 1,
    });
    const kept = db.createConversation(modelId, "Damaged");
    db.addMessage({ ...message(kept.id, "damaged", "Keep this text", 1), images: [picture("damaged-pic")] });
    const pngPath = (id: string) => join(paths.imagesDir, `${id}.png`);
    const old = new Date(Date.now() - 60 * 60 * 1000);
    for (const id of ["damaged-pic", "true-orphan"]) {
      await writeFile(pngPath(id), "png");
      await utimes(pngPath(id), old, old);
    }
    const handle = new DatabaseSync(paths.dbPath);
    try {
      handle.prepare("UPDATE messages SET images = ? WHERE id = ?").run('[{"id":"damaged-p', "damaged");
    } finally {
      handle.close();
    }
    const exists = (file: string) => stat(file).then(() => true, () => false);

    // Cleanup runs, but with one list unreadable no picture counts as unused.
    expect(await json("/api/storage/cleanup", "POST", { aggressive: true })).toMatchObject({ removedFiles: 0 });
    expect(await exists(pngPath("damaged-pic"))).toBe(true);
    expect(await exists(pngPath("true-orphan"))).toBe(true);
    // Once the list reads again, unused pictures go and used ones stay, as before.
    const repaired = new DatabaseSync(paths.dbPath);
    try {
      repaired.prepare("UPDATE messages SET images = ? WHERE id = ?").run(JSON.stringify([picture("damaged-pic")]), "damaged");
    } finally {
      repaired.close();
    }
    expect(await json("/api/storage/cleanup", "POST", { aggressive: true })).toMatchObject({ removedFiles: 1 });
    expect(await exists(pngPath("damaged-pic"))).toBe(true);
    expect(await exists(pngPath("true-orphan"))).toBe(false);
  });

  it("still deletes a chat with pictures when another message's saved pictures are damaged, and keeps its files", async () => {
    const deleteImageFile = vi.fn(async () => undefined);
    await startApi(fakeEngine(dataDir), { imageRuntime: { getModels: () => [], deleteImageFile } as never });
    const picture = (id: string) => ({
      id, prompt: "p", url: `/api/images/${id}`, width: 1, height: 1, modelId: "m", modelName: "M", durationMs: 1, createdAt: 1,
    });
    const kept = db.createConversation(modelId, "Damaged");
    db.addMessage({ ...message(kept.id, "damaged", "Keep this text", 1), images: [picture("damaged-pic")] });
    const doomed = db.createConversation(modelId, "Doomed");
    db.addMessage({ ...message(doomed.id, "doomed-msg", "Bye", 2), images: [picture("doomed-pic")] });
    const handle = new DatabaseSync(paths.dbPath);
    try {
      handle.prepare("UPDATE messages SET images = ? WHERE id = ?").run('[{"id":"damaged-p', "damaged");
    } finally {
      handle.close();
    }
    // The delete succeeds; its picture files wait for a cleanup that can read every message.
    expect(await json(`/api/conversations/${doomed.id}`, "DELETE")).toEqual({ ok: true });
    expect(db.getConversation(doomed.id)).toBeUndefined();
    expect(deleteImageFile).not.toHaveBeenCalled();
  });

  it("keeps an old storage scan from overwriting a newer settings event", async () => {
    const engine = fakeEngine(dataDir);
    const storage = new StorageManager(paths, hardware, { modelManager: engine.modelManager });
    const snapshot = await storage.getSummary({ budgetGB: 10 });
    const barrier = new EventEmitter();
    const release = once(barrier, "release");
    const delayed = vi.spyOn(storage, "getSummary").mockImplementationOnce(async () => {
      await release;
      return snapshot;
    });
    await startApi(engine, { storageManager: storage });
    const stop = new AbortController();
    const events: ServerEvent[] = [];
    const response = await fetch(base + "/api/events", { signal: stop.signal });
    const reading = collectServerEvents(response, events, stop.signal);
    try {
      expect(delayed).toHaveBeenCalledOnce();
      await json("/api/settings", "PATCH", { storageBudgetGB: 20 });
      await vi.waitFor(() => expect(events.some(e => e.type === "storage_update" && e.summary.budgetGB === 20)).toBe(true));
      barrier.emit("release");
      await delayed.mock.results[0]!.value;
      // The later model event marks the point through which this client has read its stream.
      engine.modelManager.emit("model_update", engine.modelManager.getModel(modelId));
      await vi.waitFor(() => expect(events.some(e => e.type === "model_update")).toBe(true));
      expect(events.flatMap(e => e.type === "storage_update" ? [e.summary.budgetGB] : [])).toEqual([20]);
    } finally {
      barrier.emit("release");
      stop.abort();
      await reading;
    }
  });

  it("counts the JSON fallback as chat history in the storage report", async () => {
    await useJsonFallback();
    db.createConversation(modelId, "JSON history");
    const engine = fakeEngine(dataDir);
    const storage = new StorageManager(paths, hardware, { modelManager: engine.modelManager });
    await startApi(engine, { storageManager: storage });
    const { items } = await json("/api/storage");
    const files = [paths.dbPath, paths.dbPath + ".json", paths.dbPath + "-wal", paths.dbPath + "-shm"];
    const sizes = await Promise.all(files.map(file => stat(file).then(s => s.size, () => 0)));
    expect(sizes[1]).toBeGreaterThan(0);
    expect(items).toContainEqual(expect.objectContaining({ kind: "database", bytes: sizes.reduce((a, b) => a + b, 0) }));
  });

  it("reports unavailable engine selection on a fixed runtime", async () => {
    await startApi();
    const response = await request("/api/system/engine", "POST", { preference: "mlx" });
    expect(response.status).toBe(503);
    expect((await response.json()).error).toMatch(/unavailable/);
  });

  it("reports adaptive acceleration and switches the preference only for valid requests", async () => {
    const engine = fakeEngine(dataDir);
    const runtime = new AdaptiveInferenceRouter(paths, hardware, { llama: engine.runtime });
    await startApi({ ...engine, runtime });
    expect((await json("/api/system")).acceleration).toMatchObject({ preference: "auto", backend: "metal" });
    for (const preference of ["llama", "mlx", "auto"]) {
      const result = await json("/api/system/engine", "POST", { preference });
      expect(result).toMatchObject({ ok: true, acceleration: { preference } });
      expect((await json("/api/system")).acceleration).toEqual(result.acceleration);
    }
    expect((await request("/api/system/engine", "POST", { preference: "cuda" })).status).toBe(400);
    expect((await json("/api/system")).acceleration.preference).toBe("auto");
  });

  it("requires X-Cloudless-Token on /api/* when apiToken is configured", async () => {
    await startApi(undefined, { apiToken: "secret-launch-token" });
    expect((await request("/api/health")).status).toBe(401);
    expect((await fetch(base + "/api/health", { headers: { "X-Cloudless-Token": "wrong" } })).status).toBe(401);
    const ok = await fetch(base + "/api/health", { headers: { "X-Cloudless-Token": "secret-launch-token" } });
    expect(ok.status).toBe(200);
  });

  it("slices prior history before editMessageId, rejects invalid explicit modelId, and skips empty aborted replies", async () => {
    const engine = fakeEngine(dataDir);
    await startApi(engine);
    const chat = db.createConversation("auto");
    const firstUser = db.addMessage({ conversationId: chat.id, role: "user", content: "Hello" });
    db.addMessage({ conversationId: chat.id, role: "assistant", content: "Hi there!" });
    db.addMessage({ conversationId: chat.id, role: "user", content: "Chart solar" });
    db.addMessage({
      conversationId: chat.id,
      role: "assistant",
      content: '```cloudless-chart\n{"type":"line","labels":["2020"],"series":[{"name":"Solar","values":[10]}]}\n```',
    });

    // Reject explicit unknown modelId instead of falling back silently.
    const badModel = await request(`/api/conversations/${chat.id}/messages`, "POST", {
      content: "Hello",
      modelId: "nonexistent-model",
    });
    expect(badModel.status).toBe(404);

    // Editing the first message must NOT inherit previousAssistantHadChart from the discarded later chart reply.
    await readChat(await request(`/api/conversations/${chat.id}/messages`, "POST", {
      content: "Add 2025",
      editMessageId: firstUser.id,
    }));
    expect(engine.stream.mock.calls[0]?.[0].messages[0]).toEqual(systemPromptFor("chat"));

    // An empty aborted reply (stopped before first token) must not persist a blank assistant row.
    engine.stream.mockImplementationOnce(async () => ({
      engine: "llama", loadMs: null, promptTokensPerSecond: null,
      content: "",
      reasoning: null,
      reasoningDurationMs: null,
      tokensPerSecond: null,
      aborted: true,
    }));
    const countBefore = db.listMessages(chat.id).length;
    const stopRes = await request(`/api/conversations/${chat.id}/messages`, "POST", { content: "Stop me early" });
    expect(stopRes.status).toBe(200);
    await stopRes.text();
    const afterMessages = db.listMessages(chat.id);
    expect(afterMessages).toHaveLength(countBefore + 1);
    expect(afterMessages.at(-1)?.role).toBe("user");
  });

  it("registers isolated visual frames behind X-Cloudless-Token and serves them with FRAME_CSP", async () => {
    await startApi(undefined, { apiToken: "frame-token" });
    const html = "<!doctype html><html><body><script>window.__ok = true;</script></body></html>";
    expect((await request("/api/visual-frame", "POST", { html })).status).toBe(401);
    const created = await fetch(base + "/api/visual-frame", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Cloudless-Token": "frame-token" },
      body: JSON.stringify({ html }),
    });
    expect(created.status).toBe(201);
    const { url } = await created.json();
    expect(url).toMatch(/^\/visual-frame\/[a-f0-9]{32}$/);
    // The sandboxed iframe loads GET /visual-frame/:id without the session token and receives its own CSP.
    const frameRes = await fetch(base + url);
    expect(frameRes.status).toBe(200);
    const frameCsp = frameRes.headers.get("content-security-policy") ?? "";
    expect(frameCsp).toContain("default-src 'none'");
    expect(frameCsp).toContain("script-src 'unsafe-inline'");
    expect(frameCsp).toContain("frame-ancestors 'self'");
    expect(frameCsp).toContain("sandbox allow-scripts");
    expect(await frameRes.text()).toBe(html);
  });

  it("preserves upstream finish_reason such as length on /v1/chat/completions", async () => {
    const engine = fakeEngine(dataDir);
    await startApi(engine);
    db.updateSettings({ localApiEnabled: true });

    engine.stream.mockImplementationOnce(async () => ({
      engine: "llama", loadMs: null, promptTokensPerSecond: null,
      content: "Cut off at max tokens",
      reasoning: null,
      reasoningDurationMs: null,
      tokensPerSecond: 12,
      aborted: false,
      finishReason: "length",
    }));
    const nonStream = await request("/v1/chat/completions", "POST", {
      model: modelId,
      messages: [{ role: "user", content: "hi" }],
    });
    expect(nonStream.status).toBe(200);
    expect((await nonStream.json()).choices[0].finish_reason).toBe("length");

    engine.stream.mockImplementationOnce(async (_req, emit) => {
      emit({ type: "content", delta: "Cut off" });
      return {
        engine: "llama", loadMs: null, promptTokensPerSecond: null,
        content: "Cut off",
        reasoning: null,
        reasoningDurationMs: null,
        tokensPerSecond: 12,
        aborted: false,
        finishReason: "length",
      };
    });
    const streamed = await request("/v1/chat/completions", "POST", {
      model: modelId,
      stream: true,
      messages: [{ role: "user", content: "hi" }],
    });
    const body = await streamed.text();
    expect(body).toContain('"finish_reason":"length"');
    expect(body).toContain("[DONE]");
  });

  it("reports upstream truncation as an error on /v1/chat/completions instead of finish_reason stop", async () => {
    const engine = fakeEngine(dataDir);
    await startApi(engine);
    db.updateSettings({ localApiEnabled: true });
    engine.stream.mockImplementationOnce(async () => ({
      engine: "llama", loadMs: null, promptTokensPerSecond: null,
      content: "halfway",
      reasoning: null,
      reasoningDurationMs: null,
      tokensPerSecond: null,
      aborted: true,
    }));
    const nonStream = await request("/v1/chat/completions", "POST", {
      model: modelId,
      messages: [{ role: "user", content: "hi" }],
    });
    expect(nonStream.status).toBe(502);
    expect((await nonStream.json()).error.message).toMatch(/ended unexpectedly/i);

    engine.stream.mockImplementationOnce(async () => ({
      engine: "llama", loadMs: null, promptTokensPerSecond: null,
      content: "halfway",
      reasoning: null,
      reasoningDurationMs: null,
      tokensPerSecond: null,
      aborted: true,
    }));
    const streamed = await request("/v1/chat/completions", "POST", {
      model: modelId,
      stream: true,
      messages: [{ role: "user", content: "hi" }],
    });
    const text = await streamed.text();
    expect(text).toContain("server_error");
    expect(text).not.toContain('"finish_reason":"stop"');
    expect(text).not.toContain("[DONE]");
  });

  it("exports file:// image links when apiToken is enabled and clamps oversized attachments to the context budget", async () => {
    const engine = fakeEngine(dataDir);
    const fakeImagePath = join(paths.imagesDir, "img-export-1.png");
    await writeFile(fakeImagePath, Buffer.from("png"));
    const imageRuntime = {
      getModels: () => [],
      getImagePath: (id: string) => (id === "img-export-1" ? fakeImagePath : null),
      deleteImageFile: vi.fn(async () => undefined),
    } as never;
    await startApi(engine, { apiToken: "export-token", imageRuntime });
    const chat = db.createConversation(modelId, "Export check");
    db.addMessage({
      conversationId: chat.id,
      role: "assistant",
      content: "Here is your picture.",
      images: [{ id: "img-export-1", prompt: "lighthouse", url: "/api/images/img-export-1", width: 512, height: 512, modelId: "sd-turbo", modelName: "SD Turbo", durationMs: 1200, createdAt: Date.now() }],
    });
    const exported = await (await fetch(base + `/api/conversations/${chat.id}/export`, {
      headers: { "X-Cloudless-Token": "export-token" },
    })).text();
    expect(exported).toContain("file://");
    expect(exported).not.toContain("/api/images/img-export-1");

    const hugeAttachment = "x".repeat(200_000);
    const chatRes = await fetch(base + `/api/conversations/${chat.id}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Cloudless-Token": "export-token" },
      body: JSON.stringify({
        content: "Summarize this file",
        attachments: [{ name: "huge.txt", content: hugeAttachment, size: hugeAttachment.length }],
      }),
    });
    await chatRes.text();
    const sentPrompt = engine.stream.mock.calls.at(-1)?.[0].messages.at(-1)?.content ?? "";
    expect(sentPrompt.length).toBeLessThan(40_000);
    expect(sentPrompt).toContain("[Truncated to fit the local model context window]");
  });
});

describe("Round 2 hardening", () => {
  const visionEngine = () => {
    const engine = fakeEngine(dataDir);
    return { ...engine, runtime: Object.assign(engine.runtime, { supportsVision: () => true }) };
  };
  const pngDataUrl = `data:image/png;base64,${IMAGE_FIXTURES.png}`;
  const attachmentFiles = async () => {
    try { return (await import("node:fs/promises")).readdir(join(paths.imagesDir, "attachments")); }
    catch { return []; }
  };
  const fileFor = (imageUrl: string) => join(paths.imagesDir, "attachments", `${imageUrl.slice("/api/images/".length)}.png`);
  const exists = (file: string) => stat(file).then(() => true, () => false);

  it("S29: claims the conversation before writing attachments, and releases it when validation fails", async () => {
    const engine = visionEngine();
    // A slow reply keeps the first run active while the second request arrives.
    engine.stream.mockImplementation(async (options, emit) => {
      options.onModelReady?.();
      await new Promise((resolve) => setTimeout(resolve, 150));
      emit({ type: "content", delta: "ok" });
      return { ...engineCompletion, content: "ok" };
    });
    await startApi(engine);
    const chat = db.createConversation(modelId);
    const route = `/api/conversations/${chat.id}/messages`;
    // A request that fails validation never leaves the conversation claimed.
    expect((await request(route, "POST", { content: "hi", mode: "bogus" })).status).toBe(400);
    expect((await request(route, "POST", { content: "hi", clientMessageId: "bad id!" })).status).toBe(400);

    const send = () => request(route, "POST", { content: "look", attachments: [{ name: "a.png", kind: "image", dataUrl: pngDataUrl }] });
    const responses = await Promise.all([send(), send()]);
    const statuses = responses.map((response) => response.status).sort();
    expect(statuses).toEqual([200, 409]);
    await Promise.all(responses.map((response) => response.text()));
    // Only the winning request wrote a file and saved a message.
    expect(db.listMessages(chat.id).filter((message) => message.role === "user")).toHaveLength(1);
    expect(await attachmentFiles()).toHaveLength(1);
    // The claim is released afterwards.
    await readChat(await request(route, "POST", { content: "again" }));
  });

  it("S25: a retried send with the same clientMessageId returns the saved outcome without duplicating or rerunning", async () => {
    const engine = await startApi();
    const chat = db.createConversation(modelId);
    const route = `/api/conversations/${chat.id}/messages`;
    await readChat(await request(route, "POST", { content: "hello", clientMessageId: "client-1" }));
    const retried = await readChat(await request(route, "POST", { content: "hello", clientMessageId: "client-1" }));
    expect(retried.find(event => event.type === "done")).toMatchObject({
      message: { content: text.answer, reasoning: text.reasoning },
    });
    const users = db.listMessages(chat.id).filter((message) => message.role === "user");
    expect(users).toHaveLength(1);
    expect(retried.find((event) => event.type === "user_message")).toMatchObject({ message: { id: users[0]!.id } });
    // The completed reply is returned idempotently without re-running the engine or truncating history.
    expect(engine.stream).toHaveBeenCalledTimes(1);
    expect(db.listMessages(chat.id).map((message) => message.role)).toEqual(["user", "assistant"]);
    // The id is never returned to clients.
    expect(JSON.stringify(await json(`/api/conversations/${chat.id}`))).not.toContain("client-1");
    // A new id creates a new message; retrying an older id still resolves idempotently without duplicating.
    await readChat(await request(route, "POST", { content: "next", clientMessageId: "client-2" }));
    expect(engine.stream).toHaveBeenCalledTimes(2);
    const staleRetry = await readChat(await request(route, "POST", { content: "hello", clientMessageId: "client-1" }));
    expect(staleRetry.find((event) => event.type === "user_message")).toMatchObject({ message: { id: users[0]!.id } });
    expect(engine.stream).toHaveBeenCalledTimes(2);
    expect(db.listMessages(chat.id).filter((message) => message.role === "user").map((message) => message.content))
      .toEqual(["hello", "next"]);
  });

  it("S30: re-sends a stored image only for the message being edited, and deletes files no message references", async () => {
    await startApi(visionEngine());
    const a = db.createConversation(modelId);
    await readChat(await request(`/api/conversations/${a.id}/messages`, "POST", {
      content: "see", attachments: [{ name: "a.png", kind: "image", dataUrl: pngDataUrl }],
    }));
    const original = db.listMessages(a.id)[0]!;
    const imageUrl = original.attachments![0]!.imageUrl!;
    expect(await exists(fileFor(imageUrl))).toBe(true);
    const reuse = { name: "a.png", kind: "image", imageUrl };

    // Not from another conversation, and not as a new message in the same one.
    const b = db.createConversation(modelId);
    const stolen = await request(`/api/conversations/${b.id}/messages`, "POST", { content: "mine", attachments: [reuse] });
    expect(stolen.status).toBe(400);
    expect((await request(`/api/conversations/${a.id}/messages`, "POST", { content: "again", attachments: [reuse] })).status).toBe(400);
    expect(db.listMessages(b.id)).toEqual([]);

    // Editing the message it belongs to keeps the image and its file.
    await readChat(await request(`/api/conversations/${a.id}/messages`, "POST", {
      content: "see this", editMessageId: original.id, attachments: [reuse],
    }));
    expect(db.listMessages(a.id)[0]!.attachments![0]!.imageUrl).toBe(imageUrl);
    expect(await exists(fileFor(imageUrl))).toBe(true);

    // Another saved message references the same file: deleting one conversation keeps it.
    const c = db.createConversation(modelId);
    db.addMessage({ conversationId: c.id, role: "user", content: "copy", attachments: [{ name: "a.png", content: "", size: 1, kind: "image", imageUrl }] });
    await json(`/api/conversations/${a.id}`, "DELETE");
    expect(await exists(fileFor(imageUrl))).toBe(true);
    await json(`/api/conversations/${c.id}`, "DELETE");
    expect(await exists(fileFor(imageUrl))).toBe(false);
  });

  it.each(["sqlite", "json"] as const)("S15: moves legacy inline images to attachment files when a conversation opens (%s)", async (backend) => {
    if (backend === "json") await useJsonFallback();
    await startApi();
    const chat = db.createConversation(modelId);
    const legacy = db.addMessage({
      conversationId: chat.id, role: "user", content: "old",
      attachments: [
        { name: "a.png", content: "", size: 10, kind: "image", mimeType: "image/png", dataUrl: pngDataUrl },
        { name: "bad.png", content: "", size: 10, kind: "image", mimeType: "image/png", dataUrl: "data:image/png;base64,bm90IGFuIGltYWdl" },
        { name: "notes.txt", content: "text", size: 4 },
      ],
    });
    const opened = await json(`/api/conversations/${chat.id}`) as { messages: ChatMessage[] };
    const [image, damaged, notes] = opened.messages[0]!.attachments!;
    expect(image).toMatchObject({ name: "a.png", kind: "image", mimeType: "image/png", imageUrl: expect.stringMatching(/^\/api\/images\/attach_[a-f0-9]{32}$/) });
    expect(image!.dataUrl).toBeUndefined();
    expect(damaged).toMatchObject({ name: "bad.png" });
    expect(damaged!.dataUrl).toBeUndefined();
    expect(damaged!.imageUrl).toBeUndefined();
    expect(notes).toEqual({ name: "notes.txt", content: "text", size: 4 });
    // The row itself was rewritten: the readable image's base64 is gone from storage. Data that
    // cannot be migrated is kept as it was rather than destroyed.
    const stored = db.getMessage(chat.id, legacy.id)!;
    expect(stored.attachments![0]!.dataUrl).toBeUndefined();
    expect(stored.attachments![0]!.imageUrl).toBe(image!.imageUrl);
    expect(JSON.stringify(stored)).not.toContain(IMAGE_FIXTURES.png.slice(0, 40));
    expect(stored.attachments![1]!.dataUrl).toBe("data:image/png;base64,bm90IGFuIGltYWdl");
    expect(await readFile(fileFor(image!.imageUrl!))).toEqual(Buffer.from(IMAGE_FIXTURES.png, "base64"));
    // Opening again does not write another copy.
    await json(`/api/conversations/${chat.id}`);
    expect(await attachmentFiles()).toHaveLength(1);
    // The swap only applies to the attachments it read, so a concurrent edit is never overwritten.
    expect(db.updateMessageAttachments(chat.id, legacy.id, null, legacy.attachments ?? null)).toBe(false);
    expect(db.getMessage(chat.id, legacy.id)!.attachments).toHaveLength(3);
  });

  it.each(["sqlite", "json"] as const)("S2: persists the linked folder's identity and refuses a folder replaced while closed (%s)", async (backend) => {
    if (backend === "json") await useJsonFallback();
    requestToken = "identity-token";
    await startApi(undefined, { apiToken: requestToken });
    const repo = join(dataDir, `project-${backend}`);
    await mkdir(repo);
    await writeFile(join(repo, "a.txt"), "real\n");
    const chat = db.createConversation(modelId);
    const route = `/api/conversations/${chat.id}/workspace`;
    const linked = await json(route, "POST", { path: repo });
    expect(JSON.stringify(linked)).not.toContain("\\u0000");
    const identity = db.getWorkspaceIdentity(chat.id);
    expect(identity).toContain(await realpath(repo));
    expect(JSON.stringify(db.getConversation(chat.id))).not.toContain("workspaceIdentity");

    // Restart: a fresh server and a reopened database still know the linked folder.
    await server?.closeAll();
    db.close();
    db = new CloudlessDatabase(paths.dbPath);
    expect(db.getWorkspaceIdentity(chat.id)).toBe(identity);
    await startApi(undefined, { apiToken: requestToken });
    expect((await json(`${route}/file?path=a.txt`)).content).toBe("real\n");

    // The folder is swapped while Cloudless is closed.
    await server?.closeAll();
    await rename(repo, `${repo}-old`);
    await mkdir(repo);
    await writeFile(join(repo, "a.txt"), "impostor\n");
    await startApi(undefined, { apiToken: requestToken });
    const refused = await request(`${route}/file?path=a.txt`);
    expect(refused.status).toBe(409);
    expect((await refused.json()).error).toMatch(/replaced while Cloudless was closed/);
    // An explicit relink accepts the new folder.
    await json(route, "POST", { path: repo });
    expect((await json(`${route}/file?path=a.txt`)).content).toBe("impostor\n");
    // Unlinking clears the identity.
    await json(route, "POST", { path: null });
    expect(db.getWorkspaceIdentity(chat.id)).toBeNull();
  });

  it("S2: requires an explicit relink for legacy workspaces without a stored identity", async () => {
    requestToken = "legacy-link-token";
    const repo = join(dataDir, "legacy");
    await mkdir(repo);
    await writeFile(join(repo, "a.txt"), "x");
    const chat = db.createConversation(modelId);
    const real = await realpath(repo);
    db.updateConversation(chat.id, { workspacePath: real });
    expect(db.getWorkspaceIdentity(chat.id)).toBeNull();
    await startApi(undefined, { apiToken: requestToken });
    const rejected = await request(`/api/conversations/${chat.id}/workspace/file?path=a.txt`);
    expect(rejected.status).toBe(409);
    expect(db.getWorkspaceIdentity(chat.id)).toBeNull();
    // Explicitly relinking records the identity and allows access.
    await json(`/api/conversations/${chat.id}/workspace`, "POST", { path: real });
    expect(db.getWorkspaceIdentity(chat.id)).toContain(real);
    await json(`/api/conversations/${chat.id}/workspace/file?path=a.txt`);
  });
});
