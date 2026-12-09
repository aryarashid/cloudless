import { EventEmitter } from "node:events";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatStreamEvent, HardwareProfile, ModelState } from "@cloudless/shared";
import type { ILlamaRuntime, IModelManager, ISetupOrchestrator, StreamCompletionResult } from "../engineTypes.js";
import { ensureCloudlessDirs, resolveCloudlessPaths } from "../paths.js";
import { createApiServer } from "../routes/api.js";
import { CloudlessDatabase } from "../storage/database.js";

const hardware: HardwareProfile = {
  platform: "darwin", arch: "arm64", cpuModel: "Fixture CPU", cpuCores: 8,
  totalMemoryBytes: 24 * 1024 ** 3, totalMemoryGB: 24, availableMemoryGB: 20,
  freeDiskBytes: 100 * 1024 ** 3, freeDiskGB: 100, gpuAcceleration: "metal",
  gpuName: "Fixture GPU", isAppleSilicon: true, tier: "standard", tierLabel: "Standard", summary: "Fixture",
};
const definition: ModelState["definition"] = {
  id: "author", displayName: "Author", shortName: "Author", family: "Qwen", role: "fast",
  roleLabel: "Fast", tagline: "Fixture", description: "Fixture", supportsReasoning: false,
  contextLength: 16384, parameterLabel: "4B", minRamGB: 4, recommendedRamGB: 8, sizeBytes: 1000,
  hfRepo: "fixture/author", hfFile: "author.gguf", downloadUrl: "https://example.invalid/author", quantization: "Q4_K_M",
};
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";
const picture = { name: "square.png", kind: "image" as const, content: "", size: 68, mimeType: "image/png", dataUrl: `data:image/png;base64,${png}` };
type Round = (options: Parameters<ILlamaRuntime["streamChatCompletion"]>[0], emit: Parameters<ILlamaRuntime["streamChatCompletion"]>[1]) => Promise<StreamCompletionResult> | StreamCompletionResult;
const answer = (content: string): StreamCompletionResult => ({ engine: "llama", loadMs: 13,
  promptTokensPerSecond: 80, tokensPerSecond: 20, content, reasoning: null, reasoningDurationMs: null, aborted: false });
let dir: string;
let db: CloudlessDatabase;
let paths: ReturnType<typeof resolveCloudlessPaths>;
let server: ReturnType<typeof createApiServer> | undefined;
let base: string;
const httpFetch = globalThis.fetch;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "cloudless-picture-follow-up-"));
  vi.stubEnv("CLOUDLESS_DATA_DIR", dir);
  paths = resolveCloudlessPaths();
  await ensureCloudlessDirs(paths);
  db = new CloudlessDatabase(paths.dbPath);
  db.updateSettings({ webAccessEnabled: true });
});
afterEach(async () => {
  vi.useRealTimers();
  if (server) {
    await server.closeAll();
    await new Promise<void>((resolve) => { server!.close(() => resolve()); server!.closeAllConnections(); });
    server = undefined;
  }
  db.close();
  vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});
async function start(round?: Round, withEyes = true, disk = true) {
  const state = (def: ModelState["definition"]): ModelState => ({ definition: def, recommended: true, recommendedRole: def.role,
    status: "installed", downloadedBytes: 1000, totalBytes: 1000, progress: 1, speedBytesPerSec: 0,
    etaSeconds: null, error: null, isActive: false, isLoading: false, localPath: join(dir, def.hfFile) });
  const author = state(definition);
  const eyes = state({ ...definition, id: "eyes", displayName: "Eyes", role: "balanced", hfFile: "eyes.gguf",
    mmproj: { hfFile: "eyes.bin", downloadUrl: "https://example.invalid/eyes.bin", sizeBytes: 10, sha256: "a".repeat(64) } });
  const models = withEyes ? [author, eyes] : [author];
  const projectors = new Set(disk ? ["eyes"] : []);
  const ensure = vi.fn(async (id: string) => { projectors.add(id); return join(dir, `${id}.bin`); });
  const manager: IModelManager = Object.assign(new EventEmitter(), {
    initialize: async () => {}, getHardware: () => hardware, getModels: () => models,
    getModel: (id: string) => models.find((m) => m.definition.id === id), getRecommendedModels: () => models,
    getInstalledModels: () => models, startDownload: async () => author, cancelDownload: () => {},
    deleteModel: async () => {}, markActive: () => {}, getCatalog: () => models.map((m) => m.definition),
    getMmprojPath: (id: string) => projectors.has(id) ? join(dir, `${id}.bin`) : null, ensureMmproj: ensure,
  });
  const stream = vi.fn<ILlamaRuntime["streamChatCompletion"]>(async (opts, emit) => {
    if (round) return round(opts, emit);
    const text = opts.modelId === "eyes" ? "A red square." : "The square is red.";
    emit({ type: "content", delta: text });
    return { ...answer(text), engine: opts.modelId === "author" ? "mlx" : "llama" };
  });
  const runtime: ILlamaRuntime = Object.assign(new EventEmitter(), {
    detectRuntime: async () => ({ path: null, source: "bundled" as const }), ensureRuntime: async () => "fixture",
    getRuntimeInfo: () => ({ ready: true, source: "bundled" as const, path: null, progress: 1 }),
    getActiveModelId: () => null, getLoadingModelId: () => null, supportsVision: () => withEyes,
    ensureModelLoaded: async () => {}, streamChatCompletion: stream, generateQuickTitle: async () => null, stop: async () => {},
  });
  const setup = Object.assign(new EventEmitter(), { getStatus: () => ({}), refresh: async () => ({}), startAutoSetup: async () => {} }) as ISetupOrchestrator;
  server = createApiServer({ db, paths, hardware, modelManager: manager, runtime, setup });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected port");
  base = `http://127.0.0.1:${address.port}`;
  return { stream, ensure, models, projectors };
}
function request(path: string, method = "GET", body?: unknown) {
  return httpFetch(base + path, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
}
async function turn(id: string, body: Record<string, unknown> = {}, event?: (e: ChatStreamEvent) => Promise<void>) {
  const response = await request(`/api/conversations/${id}/messages`, "POST", { content: "What color is it?", modelId: "author", ...body });
  expect(response.status).toBe(200);
  const events: ChatStreamEvent[] = [];
  let buffer = "";
  for await (const chunk of response.body!.pipeThrough(new TextDecoderStream())) {
    buffer += chunk;
    const frames = buffer.split("\n\n"); buffer = frames.pop()!;
    for (const frame of frames) {
      const data = frame.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5)).join("\n");
      if (!data.trim()) continue;
      const e = JSON.parse(data) as ChatStreamEvent; events.push(e); await event?.(e);
    }
  }
  return events;
}
function chat() { return db.createConversation("author", "Fixture"); }

function chatOnAuto() { return db.createConversation("auto", "Fixture"); }
type Sent = Parameters<ILlamaRuntime["streamChatCompletion"]>[0];
/** The picture parts in the last user message of one request to the engine. */
function picturesShown(sent: Sent): number {
  const last = sent.messages.findLast((message) => message.role === "user");
  return Array.isArray(last?.content) ? last.content.filter((part) => part.type === "image_url").length : 0;
}

describe("a follow-up about a picture already in the chat", () => {
  it("goes to the model that saw the picture, and shows it the picture again", async () => {
    const { stream, ensure } = await start();
    const c = chatOnAuto();
    await turn(c.id, { content: "What is in this picture?", modelId: "auto", attachments: [picture] });
    await turn(c.id, { content: "What colour is the circle in the picture I sent?", modelId: "auto" });

    const [first, followUp] = stream.mock.calls.map(([sent]) => sent);
    expect(first!.modelId).toBe("eyes");
    expect(picturesShown(first!)).toBe(1);
    // Before this fix the follow-up went to "author", which cannot see, with no picture at all.
    expect(followUp!.modelId).toBe("eyes");
    expect(picturesShown(followUp!)).toBe(1);
    expect(followUp!.mmprojPath).toBe(join(dir, "eyes.bin"));
    // Nothing is downloaded for it: the model that saw the picture already has what it needs.
    expect(ensure).not.toHaveBeenCalled();
    expect(db.listMessages(c.id).at(-1)).toMatchObject({ role: "assistant", modelId: "eyes" });
  });

  it("keeps showing that picture on later turns, until a new picture takes its place", async () => {
    const { stream } = await start();
    const c = chatOnAuto();
    await turn(c.id, { content: "What is in this picture?", modelId: "auto", attachments: [picture] });
    await turn(c.id, { content: "And what shape is it?", modelId: "auto" });
    await turn(c.id, { content: "Is it bigger than a coin?", modelId: "auto" });
    await turn(c.id, { content: "Now this one.", modelId: "auto", attachments: [{ ...picture, name: "second.png" }] });
    await turn(c.id, { content: "What colour is it?", modelId: "auto" });

    const sent = stream.mock.calls.map(([options]) => options);
    expect(sent.map((options) => options.modelId)).toEqual(["eyes", "eyes", "eyes", "eyes", "eyes"]);
    // One picture each time: the newest one, never both.
    expect(sent.map(picturesShown)).toEqual([1, 1, 1, 1, 1]);
    const lastText = JSON.stringify(sent[4]!.messages.findLast((message) => message.role === "user"));
    expect(lastText).toContain("second.png");
    expect(lastText).not.toContain("square.png");
  });

  it("leaves a chat the person set to a model that cannot see as it was", async () => {
    const { stream } = await start();
    const c = chatOnAuto();
    await turn(c.id, { content: "What is in this picture?", modelId: "auto", attachments: [picture] });
    const events = await turn(c.id, { content: "What colour is the circle?", modelId: "author" });

    expect(events.some((event) => event.type === "error")).toBe(false);
    expect(stream.mock.calls.map(([sent]) => sent.modelId)).toEqual(["eyes", "author"]);
    expect(JSON.stringify(stream.mock.calls[1]![0].messages)).not.toContain("image_url");
  });

  it("answers as before when the picture is no longer on disk", async () => {
    const { stream } = await start();
    const c = chatOnAuto();
    await turn(c.id, { content: "What is in this picture?", modelId: "auto", attachments: [picture] });
    const stored = paths.imagesDir;
    for (const name of await readdir(stored, { recursive: true })) await rm(join(stored, name), { recursive: true, force: true });
    const events = await turn(c.id, { content: "What colour is the circle in the picture I sent?", modelId: "auto" });

    expect(events.some((event) => event.type === "error")).toBe(false);
    expect(stream.mock.calls.map(([sent]) => sent.modelId)).toEqual(["eyes", "author"]);
    expect(picturesShown(stream.mock.calls[1]![0])).toBe(0);
  });

  it("does not start a download to show the picture again", async () => {
    // The projector for "eyes" is not on disk here: the first turn fetches it, as it always did.
    const { stream, ensure, projectors } = await start(undefined, true, false);
    const c = chatOnAuto();
    await turn(c.id, { content: "What is in this picture?", modelId: "auto", attachments: [picture] });
    expect(ensure).toHaveBeenCalledTimes(1);
    projectors.clear();
    await turn(c.id, { content: "What colour is the circle in the picture I sent?", modelId: "auto" });

    expect(ensure).toHaveBeenCalledTimes(1);
    expect(picturesShown(stream.mock.calls[1]![0])).toBe(0);
  });
});

describe("the first picture, when what the model needs to see is not on this computer", () => {
  it("says the wait is a download and how big it is", async () => {
    const { ensure } = await start(undefined, true, false);
    const c = chat();
    const events = await turn(c.id, { content: "What is in this picture?", modelId: "eyes", attachments: [picture] });
    expect(ensure).toHaveBeenCalledOnce();
    // Not "Eyes (vision)" with nothing to say it is a download: the name, and the size to fetch.
    expect(events).toContainEqual(expect.objectContaining({
      type: "model_loading", modelId: "eyes", modelName: "Eyes", download: { receivedBytes: 0, totalBytes: 10 },
    }));
  });
});
