import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatStreamEvent, HardwareProfile, ModelState, RunRecord, SetupStatus } from "@cloudless/shared";
import type { IImageRuntime, ILlamaRuntime, IModelManager, ImageGenerationOptions, ISetupOrchestrator } from "../engineTypes.js";
import { ensureCloudlessDirs, resolveCloudlessPaths } from "../paths.js";
import { createApiServer } from "../routes/api.js";
import { COMPACTION_BACKOFF_TURNS, routingHintFrom } from "../runtime/agentOrchestrator.js";
import { SYSTEM_GUIDANCE } from "../runtime/promptRouter.js";
import { CloudlessDatabase } from "../storage/database.js";

const hardware: HardwareProfile = {
  platform: "darwin", arch: "arm64", cpuModel: "Apple M1", cpuCores: 8,
  totalMemoryBytes: 16 * 1024 ** 3, totalMemoryGB: 16, availableMemoryGB: 12,
  freeDiskBytes: 100 * 1024 ** 3, freeDiskGB: 100, gpuAcceleration: "metal",
  gpuName: "Apple M1", isAppleSilicon: true, tier: "standard", tierLabel: "Standard",
  summary: "Apple M1 with 16 GB",
};
const modelId = "fixture-fast";
const definition = {
  id: modelId, displayName: "Fixture Fast", shortName: "Fast", family: "Qwen", role: "fast",
  roleLabel: "Fast", tagline: "Quick replies", description: "A test model",
  supportsReasoning: false, contextLength: 16384, parameterLabel: "4B", minRamGB: 4,
  recommendedRamGB: 8, sizeBytes: 1000, hfRepo: "fixture/model", hfFile: "fast.gguf",
  downloadUrl: "https://huggingface.co/fixture/model/resolve/main/fast.gguf", quantization: "Q4_K_M",
} satisfies ModelState["definition"];

type StreamOptions = Parameters<ILlamaRuntime["streamChatCompletion"]>[0];
type Emit = Parameters<ILlamaRuntime["streamChatCompletion"]>[1];
type Completion = Awaited<ReturnType<ILlamaRuntime["streamChatCompletion"]>>;
/** One model round. Return tool calls to keep the turn going, or text to end it. */
type Round = (options: StreamOptions, emit: Emit, index: number) => Promise<Completion> | Completion;

function answer(text: string): Completion {
  return { engine: "llama", loadMs: null, promptTokensPerSecond: null, content: text, reasoning: null, reasoningDurationMs: null, tokensPerSecond: 20, aborted: false };
}

function callTool(name: string, args: Record<string, unknown>, id = `call_${name}_${Math.abs(JSON.stringify(args).length)}`): Completion {
  return { ...answer(""), toolCalls: [{ id, name, arguments: JSON.stringify(args) }] } as Completion;
}

function fakeEngine(dataDir: string, round: Round) {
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
  let calls = 0;
  const stream = vi.fn<ILlamaRuntime["streamChatCompletion"]>(async (options, emit) => {
    options.onModelReady?.();
    return round(options, emit, calls++);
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
let token: string | undefined;

beforeEach(async () => {
  token = undefined;
  dataDir = await mkdtemp(join(tmpdir(), "cloudless-v23-"));
  vi.stubEnv("CLOUDLESS_DATA_DIR", dataDir);
  paths = resolveCloudlessPaths();
  await ensureCloudlessDirs(paths);
  db = new CloudlessDatabase(paths.dbPath);
});

afterEach(async () => {
  try {
    await stopApi();
    db?.close();
  } finally {
    vi.unstubAllEnvs();
    if (dataDir) await rm(dataDir, { recursive: true, force: true });
  }
});

async function stopApi() {
  if (!server) return;
  await server.closeAll();
  const api = server;
  await new Promise<void>((resolve, reject) => {
    api.close((error) => error ? reject(error) : resolve());
    api.closeAllConnections();
  });
  server = undefined;
}

/** An image engine that paints at once, or, while `hold` says so, waits until its turn is cut off. */
function fakeImageRuntime(hold: () => boolean = () => false): IImageRuntime {
  let count = 0;
  return Object.assign(new EventEmitter(), {
    initialize: async () => {}, getModels: () => [], getRecommendedModel: () => ({}) as never, deleteModel: async () => {},
    getImagePath: () => null, deleteImageFile: async () => {}, stop: async () => {},
    generateImage: async ({ prompt, signal, onStatus }: ImageGenerationOptions) => {
      onStatus?.({ stage: "generating", modelName: "Fixture Image", progress: 0.5, detail: "Painting" });
      if (hold()) {
        // Like the real engine, a cut-off caller gets an abort error.
        await new Promise<never>((_resolve, reject) => {
          const fail = () => reject(new DOMException("Image generation stopped", "AbortError"));
          if (signal?.aborted) fail();
          else signal?.addEventListener("abort", fail, { once: true });
        });
      }
      const id = `img_${++count}`;
      return { id, prompt, modelId: "fixture-image", modelName: "Fixture Image", width: 1, height: 1, url: `/api/images/${id}`, createdAt: Date.now(), durationMs: 1 };
    },
  }) as unknown as IImageRuntime;
}

async function startApi(
  round: Round, apiToken?: string, imageRuntime?: IImageRuntime,
  deps: Partial<Parameters<typeof createApiServer>[0]> = {},
) {
  const engine = fakeEngine(dataDir, round);
  token = apiToken;
  const api = createApiServer({
    db, paths, hardware, ...engine, ...(apiToken ? { apiToken } : {}), ...(imageRuntime ? { imageRuntime } : {}), ...deps,
  });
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

/** Starts the API with a fast and a smart model installed, so Auto has a choice to make. */
async function startTwoModelApi(round: Round) {
  const smartDefinition = { ...definition, id: "fixture-smart", displayName: "Fixture Smart", role: "smart", hfFile: "smart.gguf" } satisfies ModelState["definition"];
  const engine = fakeEngine(dataDir, round);
  const fast = engine.modelManager.getModels()[0]!;
  const smart: ModelState = { ...fast, definition: smartDefinition, recommendedRole: "smart", localPath: join(dataDir, "models", "smart.gguf") };
  const models = [fast, smart];
  const modelManager = Object.assign(engine.modelManager, {
    getModels: () => models, getInstalledModels: () => models, getRecommendedModels: () => models,
    getModel: (id: string) => models.find((model) => model.definition.id === id),
    getCatalog: () => models.map((model) => model.definition),
  });
  await startApi(() => answer("unused"), undefined, undefined, { ...engine, modelManager });
  return engine;
}

function request(path: string, method = "GET", body?: unknown, signal?: AbortSignal) {
  return fetch(base + path, {
    method,
    headers: {
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...(token ? { "X-Cloudless-Token": token } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: signal ?? AbortSignal.timeout(8000),
  });
}

async function json<T = any>(path: string, method = "GET", body?: unknown): Promise<T> {
  const response = await request(path, method, body);
  expect(response.ok, `${method} ${path}: HTTP ${response.status}`).toBe(true);
  return response.json() as Promise<T>;
}

/** Reads a chat stream, calling `onEvent` as each event arrives (comments are skipped, as browsers do). */
async function streamChat(response: Response, onEvent?: (event: ChatStreamEvent) => void | Promise<void>) {
  expect(response.status).toBe(200);
  const events: ChatStreamEvent[] = [];
  let buffer = "";
  for await (const chunk of response.body!.pipeThrough(new TextDecoderStream())) {
    buffer += chunk;
    const frames = buffer.split("\n\n");
    buffer = frames.pop()!;
    for (const frame of frames) {
      const data = frame.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5)).join("\n");
      if (!data.trim()) continue;
      const event = JSON.parse(data) as ChatStreamEvent;
      events.push(event);
      await onEvent?.(event);
    }
  }
  return events;
}

function send(conversationId: string, content: string, extra: Record<string, unknown> = {}, signal?: AbortSignal) {
  return request(`/api/conversations/${conversationId}/messages`, "POST", { content, ...extra }, signal);
}

async function activity(conversationId: string): Promise<RunRecord[]> {
  return (await json<{ runs: RunRecord[] }>(`/api/conversations/${conversationId}/activity`)).runs;
}

const toolNames = (options: StreamOptions | undefined) => (options?.tools ?? []).map((tool) => tool.function.name).sort();

/** Reopens the store on its JSON fallback. Call it before `startApi`, which keeps the store it was given. */
async function useJsonStore() {
  db.close();
  await writeFile(`${paths.dbPath}.json`, JSON.stringify({ messages: [], conversations: [], settings: {} }));
  db = new CloudlessDatabase(paths.dbPath);
}

async function linkedProject(conversationId: string) {
  const repo = join(dataDir, "project");
  await mkdir(join(repo, "src"), { recursive: true });
  await writeFile(join(repo, "package.json"), JSON.stringify({ name: "fixture", scripts: { test: "vitest run" } }));
  await writeFile(join(repo, "src", "app.ts"), "export const answer = 41;\n");
  await json(`/api/conversations/${conversationId}/workspace`, "POST", { path: repo });
  return realpath(repo);
}

describe("v2.3 surfaces", () => {
  it("gives a plain chat a small tool set and records the turn", async () => {
    const engine = await startApi(() => answer("Hello there."));
    const chat = db.createConversation(modelId);
    const events = await streamChat(await send(chat.id, "Hi, how are you?"));

    const tools = toolNames(engine.stream.mock.calls[0]?.[0]);
    expect(tools.some((name) => /^(workspace_|browser_|device_|read_output)/.test(name))).toBe(false);
    expect(tools.length).toBeLessThanOrEqual(8);

    const started = events.find((event) => event.type === "run_started");
    const finished = events.find((event) => event.type === "run_finished");
    const done = events.find((event) => event.type === "done");
    expect(started).toMatchObject({ surface: "chat" });
    expect(finished && "run" in finished ? finished.run : null).toMatchObject({ status: "done", surface: "chat" });
    // run_finished comes before done, so the client has the record when the reply settles.
    expect(events.indexOf(finished!)).toBeLessThan(events.indexOf(done!));

    const runs = await activity(chat.id);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      status: "done", surface: "chat", rounds: 1,
      messageId: done && "message" in done ? done.message.id : "missing",
    });
    expect((await request(`/api/conversations/not-a-chat/activity`)).status).toBe(404);
  });

  it("turns a chat with a linked folder into a project with coding tools, and keeps it there", async () => {
    const engine = await startApi(() => answer("Done."), "v23-token");
    const chat = db.createConversation(modelId);
    await linkedProject(chat.id);
    await streamChat(await send(chat.id, "What does this project do?"));

    const tools = toolNames(engine.stream.mock.calls[0]?.[0]);
    for (const name of ["workspace_read_file", "workspace_search", "workspace_edit_file", "workspace_run_command", "read_output"]) {
      expect(tools, name).toContain(name);
    }
    expect(tools).not.toContain("generate_image");
    expect(db.getPromptState(chat.id)?.surfaceState).toMatchObject({ surface: "project" });
    // The frozen project brief went into the system prompt and was stored.
    const system = engine.stream.mock.calls[0]?.[0].messages[0];
    const systemText = typeof system?.content === "string" ? system.content : "";
    expect(systemText).toMatch(/<project_brief untrusted="true">[\s\S]*Check: npm test/);
    expect(systemText).toMatch(/With no query it lists recent chats in this folder/);
    expect(db.getPromptState(chat.id)?.projectBrief).toBeTruthy();

    // Unlinking does not drop the thread back to a plain chat.
    await json(`/api/conversations/${chat.id}/workspace`, "POST", { path: null });
    await streamChat(await send(chat.id, "Thanks"));
    expect(db.getPromptState(chat.id)?.surfaceState?.surface).toBe("make");
    expect((await activity(chat.id)).map((run) => run.surface)).toEqual(["project", "make"]);
  });
});

describe("v2.3 run budget and endings", () => {
  it("pauses with Keep going when a turn uses all its steps", async () => {
    const engine = await startApi((options, _emit, index) => options.tools && options.toolChoice !== "none"
      ? callTool("search_past_chats", { query: `topic ${index}` }, `call_${index}`)
      : answer("Searched nine topics. Next: the last one."));
    const chat = db.createConversation(modelId);
    const events = await streamChat(await send(chat.id, "Look through my old chats for anything about gardening"));

    // chat surface: 10 steps; the last keeps the tools in the prompt but asks for no calls.
    expect(engine.stream).toHaveBeenCalledTimes(10);
    const last = engine.stream.mock.calls[9]![0];
    expect(last.toolChoice).toBe("none");
    expect(last.messages[0]).toEqual(engine.stream.mock.calls[8]![0].messages[0]);
    const lastMessage = last.messages.at(-1);
    expect(typeof lastMessage?.content === "string" ? lastMessage.content : "").toMatch(/used its steps/);

    const finished = events.find((event) => event.type === "run_finished");
    expect(finished && "run" in finished ? finished.run : null).toMatchObject({ status: "paused", budgetReached: true, rounds: 10 });
    const [run] = await activity(chat.id);
    expect(run).toMatchObject({ status: "paused", budgetReached: true });
    expect(run!.toolCount).toBe(9);
    expect(events.at(-1)?.type).toBe("done");

    // "Keep going" starts the next turn with the harness's own record of the paused one.
    engine.stream.mockClear();
    await streamChat(await send(chat.id, "Keep going"));
    const next = engine.stream.mock.calls[0]![0].messages.findLast((m) => m.role === "user");
    expect(typeof next?.content === "string" ? next.content : "").toMatch(/\[Work so far\][\s\S]*paused|\[Work so far\][\s\S]*steps/i);
  });

  it("keeps a productive project turn going past its step budget, with a digest of dropped steps", async () => {
    // Each step writes a new file with a bulky body, so the turn outgrows its window too.
    const engine = await startApi((options, _emit, index) => options.tools && index < 44
      ? callTool("workspace_write_file", { path: `notes/step${index}.txt`, content: `${"line\n".repeat(400)}step ${index}\n` }, `call_${index}`)
      : answer("Wrote all 44 notes."), "v23-long-horizon");
    const chat = db.createConversation(modelId);
    const root = await linkedProject(chat.id);
    const events = await streamChat(await send(chat.id, "Write a note for each step of the plan"), async (event) => {
      if (event.type !== "approval_required") return;
      await json(`/api/conversations/${chat.id}/approvals/${event.approval.id}`, "POST", { decision: "allow" });
    });
    await expect(readFile(join(root, "notes", "step43.txt"), "utf8")).resolves.toContain("step 43");
    // A project turn starts with 30 steps. It went past them without pausing.
    expect(engine.stream).toHaveBeenCalledTimes(45);
    const finished = events.find((event) => event.type === "run_finished");
    expect(finished && "run" in finished ? finished.run : null).toMatchObject({ status: "done", budgetReached: false, rounds: 45 });
    const lastSystem = engine.stream.mock.calls[44]![0].messages[0];
    const systemText = typeof lastSystem?.content === "string" ? lastSystem.content : "";
    expect(systemText).not.toMatch(/used its steps/);
    // The early steps were trimmed to fit the window, and the prompt still says what they did.
    expect(engine.stream.mock.calls[44]![0].messages.length).toBeLessThan(2 * 44);
    expect(systemText).toMatch(/\[Earlier steps this turn\][\s\S]*workspace_write_file notes\/step0\.txt: ok/);
    expect(systemText).toMatch(/Files changed in these steps: [^\n]*notes\/step0\.txt/);
  });

  it("still pauses a project turn that only reads", async () => {
    const engine = await startApi((options, _emit, index) => options.tools && options.toolChoice !== "none"
      ? callTool("workspace_search", { query: `term ${index}` }, `call_${index}`)
      : answer("Searched a lot. Next: the rest."), "v23-long-horizon-reads");
    const chat = db.createConversation(modelId);
    await linkedProject(chat.id);
    const events = await streamChat(await send(chat.id, "Find every place that mentions the answer"));
    expect(engine.stream).toHaveBeenCalledTimes(30);
    const finished = events.find((event) => event.type === "run_finished");
    expect(finished && "run" in finished ? finished.run : null).toMatchObject({ status: "paused", budgetReached: true });
  });

  it("does not count shell reads as progress", async () => {
    const engine = await startApi((options, _emit, index) => options.tools && options.toolChoice !== "none"
      ? callTool("workspace_run_command", { command: `echo step${index}` }, `call_${index}`)
      : answer("Listed a lot. Next: the rest."), "v23-long-horizon-shell-reads");
    const chat = db.createConversation(modelId);
    await linkedProject(chat.id);
    const events = await streamChat(await send(chat.id, "List every folder"), async (event) => {
      if (event.type !== "approval_required") return;
      await json(`/api/conversations/${chat.id}/approvals/${event.approval.id}`, "POST", { decision: "allow" });
    });
    expect(engine.stream).toHaveBeenCalledTimes(30);
    const finished = events.find((event) => event.type === "run_finished");
    expect(finished && "run" in finished ? finished.run : null).toMatchObject({ status: "paused", budgetReached: true });
  });

  it("asks once more when the last step is spent on a tool call, then answers", async () => {
    let finals = 0;
    const engine = await startApi((options, emit, index) => {
      if (options.toolChoice !== "none") return callTool("search_past_chats", { query: `topic ${index}` }, `call_${index}`);
      finals += 1;
      // The first final round is a call the engine cannot run; the second is the answer.
      if (finals === 1) return callTool("search_past_chats", { query: "again" }, "call_again");
      emit({ type: "content", delta: "Found three gardening chats." });
      return answer("Found three gardening chats.");
    });
    const chat = db.createConversation(modelId);
    const events = await streamChat(await send(chat.id, "Look through my old chats for anything about gardening"));
    expect(engine.stream).toHaveBeenCalledTimes(11);
    const [firstFinal, retry] = [engine.stream.mock.calls[9]![0], engine.stream.mock.calls[10]![0]];
    expect(retry.toolChoice).toBe("none");
    // The retry reads the same prompt up to the note, so the engine reuses its cache.
    expect(retry.messages.slice(0, -1)).toEqual(firstFinal.messages.slice(0, -1));
    expect(String(retry.messages.at(-1)?.content)).toMatch(/tool calls cannot run now/);
    const done = events.find((event) => event.type === "done");
    expect(done && "message" in done ? done.message.content : "").toBe("Found three gardening chats.");
    const [run] = await activity(chat.id);
    expect(run!.toolCount).toBe(9);
  });

  it("says why the turn ended when the last step never writes an answer", async () => {
    await startApi((_options, _emit, index) => callTool("search_past_chats", { query: `topic ${index}` }, `call_${index}`));
    const chat = db.createConversation(modelId);
    const events = await streamChat(await send(chat.id, "Look through my old chats for anything about gardening"));
    const done = events.find((event) => event.type === "done");
    expect(done && "message" in done ? done.message.content : "").toMatch(/^I used all the steps for this turn/);
    const finished = events.find((event) => event.type === "run_finished");
    expect(finished && "run" in finished ? finished.run : null).toMatchObject({ status: "paused", budgetReached: true });
  });

  it("runs a tool whose name a small model wrote with a prefix and other case", async () => {
    const engine = await startApi((_options, _emit, index) => index === 0
      ? callTool("functions.Workspace-Read-File", { path: "src/app.ts" }, "call_read")
      : answer("It is 41."), "v23-mangled-tool-name");
    const chat = db.createConversation(modelId);
    await linkedProject(chat.id);
    const events = await streamChat(await send(chat.id, "What is the answer in app.ts?"));
    expect(events.find((event) => event.type === "tool_result")).toMatchObject({ name: "workspace_read_file", ok: true });
    const second = engine.stream.mock.calls[1]![0] as { messages: Array<{ role: string; content?: unknown; tool_calls?: Array<{ function: { name: string } }> }> };
    const call = second.messages.find((message) => message.tool_calls?.length);
    expect(call?.tool_calls?.[0]?.function.name).toBe("workspace_read_file");
    const result = second.messages.find((message) => message.role === "tool");
    expect(String(result?.content)).toContain("answer = 41");
  });

  it("ends the run as failed when the engine errors, and says so before the error", async () => {
    await startApi(() => { throw new Error("The engine fell over."); });
    const chat = db.createConversation(modelId);
    const events = await streamChat(await send(chat.id, "Hello"));
    const finished = events.findIndex((event) => event.type === "run_finished");
    const error = events.findIndex((event) => event.type === "error");
    expect(finished).toBeGreaterThan(-1);
    expect(finished).toBeLessThan(error);
    expect((await activity(chat.id))[0]).toMatchObject({ status: "failed", error: expect.stringContaining("fell over") });
    // Nothing was written or done, so nothing is saved and the run points at no reply.
    expect((await activity(chat.id))[0]!.messageId).toBeNull();
    expect(db.listMessages(chat.id).map((message) => message.role)).toEqual(["user"]);
    expect(events.some((event) => event.type === "done")).toBe(false);
  });

  /** A project turn that writes notes.txt (approved), then fails in its next step, with or without text. */
  async function failAfterWrite(partialText: string) {
    await startApi((_options, emit, index) => {
      if (index === 0) return callTool("workspace_write_file", { path: "notes.txt", content: "hello\n" }, "call_write");
      if (partialText) emit({ type: "content", delta: partialText });
      throw new Error("The engine fell over.");
    }, "v23-failed-turn");
    const chat = db.createConversation(modelId);
    const root = await linkedProject(chat.id);
    const events = await streamChat(await send(chat.id, "Write notes, then tidy up"), async (event) => {
      if (event.type !== "approval_required") return;
      await json(`/api/conversations/${chat.id}/approvals/${event.approval.id}`, "POST", { decision: "allow" });
    });
    await expect(readFile(join(root, "notes.txt"), "utf8")).resolves.toBe("hello\n");
    return { chat, events };
  }

  it("keeps what a failed turn wrote, with its changed files and their undo", async () => {
    const { chat, events } = await failAfterWrite("Half done");
    const saved = db.listMessages(chat.id).filter((message) => message.role === "assistant");
    expect(saved).toEqual([expect.objectContaining({ content: "Half done", aborted: true })]);

    const [run] = await activity(chat.id);
    expect(run).toMatchObject({
      status: "failed", error: expect.stringContaining("fell over"), messageId: saved[0]!.id,
      files: [expect.objectContaining({ path: "notes.txt", undoToken: expect.any(String) })],
    });
    // The client gets the finished run, then the error, and no `done`: it reads the saved reply back.
    const finished = events.find((event) => event.type === "run_finished");
    expect(finished && "run" in finished ? finished.run : null).toMatchObject({ status: "failed", messageId: saved[0]!.id });
    expect(events.find((event) => event.type === "error")).toMatchObject({ error: expect.stringContaining("fell over") });
    expect(events.findIndex((event) => event.type === "run_finished")).toBeLessThan(events.findIndex((event) => event.type === "error"));
    expect(events.some((event) => event.type === "done")).toBe(false);
    expect(events.at(-1)?.type).toBe("error");
    // The next turn can start, and the history it reads holds the partial reply.
    expect(db.getConversation(chat.id)?.title).toBe("New chat");
  });

  it("keeps the changed files of a failed turn that wrote no text", async () => {
    const { chat, events } = await failAfterWrite("");
    const saved = db.listMessages(chat.id).filter((message) => message.role === "assistant");
    expect(saved).toEqual([expect.objectContaining({ content: "", aborted: true })]);
    expect((await activity(chat.id))[0]).toMatchObject({
      status: "failed", messageId: saved[0]!.id, files: [expect.objectContaining({ path: "notes.txt" })],
    });
    expect(events.some((event) => event.type === "done")).toBe(false);
    expect(events.at(-1)?.type).toBe("error");
  });

  it.each([
    ["sqlite", "Half done"], ["sqlite", ""], ["json", "Half done"], ["json", ""],
  ])("Try again after a failed project turn keeps the failed run, its changed files and the work so far (%s, partial text %j)", async (backend, partialText) => {
    if (backend === "json") await useJsonStore();
    let retrying = false;
    const engine = await startApi((_options, emit, index) => {
      if (retrying) {
        emit({ type: "content", delta: "Tidied up." });
        return answer("Tidied up.");
      }
      if (index === 0) return callTool("workspace_write_file", { path: "notes.txt", content: "hello\n" }, "call_write");
      if (partialText) emit({ type: "content", delta: partialText });
      throw new Error("The engine fell over.");
    }, "v23-failed-retry");
    const chat = db.createConversation(modelId);
    const root = await linkedProject(chat.id);
    await streamChat(await send(chat.id, "Write notes, then tidy up"), async (event) => {
      if (event.type !== "approval_required") return;
      await json(`/api/conversations/${chat.id}/approvals/${event.approval.id}`, "POST", { decision: "allow" });
    });
    const saved = db.listMessages(chat.id).filter((message) => message.role === "assistant");
    expect(saved).toEqual([expect.objectContaining({ content: partialText, aborted: true })]);
    const [failed] = await activity(chat.id);
    expect(failed).toMatchObject({ status: "failed", messageId: saved[0]!.id });

    retrying = true;
    engine.stream.mockClear();
    const events = await streamChat(await send(chat.id, "", { regenerate: true }));
    expect(events.find((event) => event.type === "done")).toMatchObject({ message: expect.objectContaining({ content: "Tidied up." }) });

    // The retry replaces the failed reply. The failed run stays, with no reply to point at.
    const runs = await activity(chat.id);
    expect(runs.map((run) => run.status)).toEqual(["failed", "done"]);
    expect(runs[0]).toMatchObject({
      id: failed!.id, messageId: null, error: expect.stringContaining("fell over"),
      files: [expect.objectContaining({ path: "notes.txt", undoToken: expect.any(String) })],
    });
    await expect(readFile(join(root, "notes.txt"), "utf8")).resolves.toBe("hello\n");
    const system = engine.stream.mock.calls[0]![0].messages.findLast((m) => m.role === "user");
    expect(typeof system?.content === "string" ? system.content : "")
      .toMatch(/\[Work so far\][\s\S]*ended with an error[\s\S]*fell over[\s\S]*notes\.txt/);
  });

  it("quotes the previous attachment exactly in a linked project without rereading the workspace", async () => {
    const engine = await startApi((_options, emit) => {
      emit({ type: "content", delta: "Paraphrase" });
      return answer("Paraphrase");
    }, "v23-token");
    const chat = db.createConversation(modelId);
    await linkedProject(chat.id);
    const content = "Meet at Cedar Bridge at 8:15 a.m.\nBring two litres of water.\n```";
    await streamChat(await send(chat.id, "Summarize the attached notes.", { attachments: [{ name: "notes.txt", content }] }));
    expect(engine.stream.mock.calls[0]![0].tools).toBeUndefined();
    engine.stream.mockClear();
    const events = await streamChat(await send(chat.id, "Quote the attached file exactly, word for word."));
    const reply = db.listMessages(chat.id).at(-1)!;
    expect(reply.content).toContain("\n````\n" + content + "\n````");
    expect(events).toContainEqual({ type: "content_delta", delta: reply.content });
    expect(events.at(-1)).toMatchObject({ type: "done", message: { id: reply.id } });
    expect((await activity(chat.id)).at(-1)).toMatchObject({ status: "done", messageId: reply.id });
    expect(engine.stream).not.toHaveBeenCalled();
  });

  it("keeps comparison starters and library questions offline in linked projects", async () => {
    const engine = await startApi(() => answer("Notes"), "v23-token");
    const chat = db.createConversation(modelId);
    await linkedProject(chat.id);
    const attachments = [{ name: "a.txt", content: "Only Monday" }, { name: "b.txt", content: "Only Friday" }];
    await streamChat(await send(chat.id, "Compare only the attached proposals. What is available?", { attachments }));
    await streamChat(await send(chat.id, "Find the shipping date", {
      attachments: attachments.map(file => ({ ...file, kind: "document", mimeType: "text/x-cloudless-passage" })),
    }));
    expect(engine.stream).toHaveBeenCalledTimes(2);
    for (const [options] of engine.stream.mock.calls) expect(options.tools).toBeUndefined();
  });

  it("keeps project tools available for a summary that also needs workspace files", async () => {
    const engine = await startApi(() => answer("Notes"), "v23-token");
    const chat = db.createConversation(modelId);
    await linkedProject(chat.id);
    await streamChat(await send(chat.id, "Summarize the attached notes and compare them with the project README.", {
      attachments: [{ name: "notes.txt", content: "Start at Cedar Bridge." }],
    }));
    expect(toolNames(engine.stream.mock.calls[0]?.[0])).toContain("workspace_read_file");
  });

  it("keeps ambiguous attachment requests and questions with extra instructions on the model path", async () => {
    const engine = await startApi(() => answer("Which one?"));
    const chat = db.createConversation(modelId);
    const files = [{ name: "a.txt", content: "first" }, { name: "b.txt", content: "second" }];
    await streamChat(await send(chat.id, "Quote the attached file.", { attachments: files }));
    await streamChat(await send(chat.id, "Quote the attached file and translate it.", { attachments: files.slice(0, 1) }));
    await streamChat(await send(chat.id, "New topic."));
    await streamChat(await send(chat.id, "Quote the attached file."));
    expect(engine.stream).toHaveBeenCalledTimes(4);
  });

  it("charts the attached CSV using the original labels, units and values", async () => {
    const engine = await startApi(() => answer("unused"));
    const chat = db.createConversation(modelId);
    const content = '"Month","Lake (L)","River (L)"\r\n"May","1,200.00",240\r\n"June",900,360';
    await streamChat(await send(chat.id, "Plot the attached CSV as a bar chart.", {
      attachments: [{ name: "water.csv", content }],
    }));
    const reply = db.listMessages(chat.id).at(-1)!;
    const spec = JSON.parse(reply.content.split("\n")[1]!);
    expect(spec).toMatchObject({ type: "bar", labels: ["May", "June"], yLabel: "L",
      series: [{ name: "Lake", values: [1200, 900] }, { name: "River", values: [240, 360] }] });
    expect(engine.stream).not.toHaveBeenCalled();
  });

  it("saves the exact quarterly chart and its completed run without model inference", async () => {
    const engine = await startApi(() => answer("unused"));
    const chat = db.createConversation(modelId);
    const events = await streamChat(await send(chat.id, "Plot these quarterly figures as a line chart with a short title and a one-line takeaway: Solar (GW added): Q1 82, Q2 104, Q3 118, Q4 146; Wind (GW added): Q1 24, Q2 29, Q3 31, Q4 38."));
    const reply = db.listMessages(chat.id).at(-1)!;
    expect(reply.role).toBe("assistant");
    const spec = JSON.parse(reply.content.replace(/^```cloudless-chart\n|\n```$/g, ""));
    expect(spec).toMatchObject({ labels: ["Q1", "Q2", "Q3", "Q4"], yLabel: "GW added", series: [
      { name: "Solar", values: [82, 104, 118, 146] }, { name: "Wind", values: [24, 29, 31, 38] },
    ] });
    expect(spec.takeaway).toContain("Solar went from 82 to 146 (+78%)");
    expect(spec.takeaway).toContain("Wind went from 24 to 38 (+58.3%)");
    expect(reply.content).not.toMatch(/20\d{2}/);
    expect(events.map((e) => e.type)).toContain("run_finished");
    expect(events.at(-1)?.type).toBe("done");
    expect(engine.stream).not.toHaveBeenCalled();
  });

  it("declines an unsolicited picture tool call during a timer build", async () => {
    const picture = fakeImageRuntime();
    const painting = vi.spyOn(picture, "generateImage");
    const engine = await startApi((_opts, emit, index) => {
      if (index === 0) return callTool("generate_image", { prompt: "An ornamental clock" }, "timer_art");
      emit({ type: "content", delta: "Timer ready" });
      return answer("Timer ready");
    }, undefined, picture);
    const chat = db.createConversation(modelId);
    await streamChat(await send(chat.id, "Build a focus timer app in a single HTML file: a 25 minute countdown with start, pause and reset."));
    expect(toolNames(engine.stream.mock.calls[0]?.[0])).not.toContain("generate_image");
    expect(painting).not.toHaveBeenCalled();
    expect(db.listMessages(chat.id).at(-1)?.content).toBe("Timer ready");
  });

  it("retains scan page labels and asks the author to cite the matching page", async () => {
    const engine = await startApi((_options, emit) => { emit({ type: "content", delta: "Balance 829 (page 2)." }); return answer("Balance 829 (page 2)."); });
    const chat = db.createConversation(modelId);
    const content = "[Page 1]\nInvoice 471\n\n[Page 2]\nBalance 829";
    await streamChat(await send(chat.id, "What balance does the invoice show?", {
      attachments: [{ name: "invoice.pdf", kind: "document", mimeType: "text/plain", size: content.length, content }],
    }));
    const prompt = engine.stream.mock.calls[0]![0].messages.map((message) => String(message.content)).join("\n");
    expect(prompt).toContain(content);
    expect(prompt).toContain("cite the corresponding page number");
    expect(db.listMessages(chat.id)[0]!.attachments?.[0]?.content).toBe(content);
  });

  it("reports only grants for the linked folder and recalculates access when unlinked", async () => {
    await startApi(() => answer("unused"), "fixture-token");
    const chat = db.createConversation(modelId);
    const folder = await realpath(dataDir);
    await json(`/api/conversations/${chat.id}/workspace`, "POST", { path: folder });
    db.addCommandGrant(db.getWorkspaceIdentity(chat.id)!, "npm run build");
    db.addCommandGrant("unrelated-folder", "npm test");
    const route = `/api/permissions?conversationId=${chat.id}`;
    expect(await json(route)).toMatchObject({ web: true, folder, savedCommands: 1, sessionApprovals: 0 });
    await json(`/api/conversations/${chat.id}/workspace`, "POST", { path: null });
    await json("/api/settings", "PATCH", { webAccessEnabled: false });
    expect(await json(route)).toMatchObject({ web: false, folder: null, savedCommands: 0, connections: { enabled: false } });
    expect((await fetch(base + route)).status).toBe(401);
  });

  it.each(["failed", "stopped"])("Try again after a %s turn that only made a tool picture answers the question, and paints nothing", async (ending) => {
    let retrying = false;
    const engine = await startApi(async (options, emit, index) => {
      if (retrying) {
        emit({ type: "content", delta: "Here is the page." });
        return answer("Here is the page.");
      }
      if (index === 0) return callTool("generate_image", { prompt: "a warm bakery storefront at dawn" }, "call_image");
      if (ending === "failed") throw new Error("The engine fell over.");
      // Stopped before the model writes anything about the picture.
      await new Promise<void>((resolve) => {
        if (options.signal?.aborted) resolve();
        else options.signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      return { ...answer(""), aborted: true };
    }, undefined, fakeImageRuntime());
    const chat = db.createConversation(modelId);
    let rounds = 0;
    await streamChat(await send(chat.id, "Build a landing page for my bakery with a hero image"), async (event) => {
      if (ending === "stopped" && event.type === "model_ready" && ++rounds === 2) await json(`/api/conversations/${chat.id}/stop`, "POST");
    });
    // The cut-off turn left a reply with the tool's picture and no text.
    expect(db.listMessages(chat.id).filter((message) => message.role === "assistant")).toEqual([expect.objectContaining({
      content: "", aborted: true, images: [expect.objectContaining({ prompt: "a warm bakery storefront at dawn" })],
    })]);

    retrying = true;
    engine.stream.mockClear();
    const events = await streamChat(await send(chat.id, "", { regenerate: true }));
    expect(engine.stream).toHaveBeenCalledOnce();
    expect(events.some((event) => event.type === "image_generated")).toBe(false);
    expect(events.find((event) => event.type === "done")).toMatchObject({
      message: expect.objectContaining({ content: "Here is the page.", images: null }),
    });
    expect(db.getConversation(chat.id)?.title).not.toBe("a warm bakery storefront at dawn");
  });

  it("keeps the text of a plain reply that failed part way", async () => {
    await startApi((_options, emit) => {
      emit({ type: "content", delta: "Half done" });
      throw new Error("The engine fell over.");
    });
    const chat = db.createConversation(modelId);
    const events = await streamChat(await send(chat.id, "Hello"));
    const saved = db.listMessages(chat.id).filter((message) => message.role === "assistant");
    expect(saved).toEqual([expect.objectContaining({ content: "Half done", aborted: true })]);
    expect((await activity(chat.id))[0]).toMatchObject({ status: "failed", messageId: saved[0]!.id, error: expect.stringContaining("fell over") });
    expect(events.at(-1)).toMatchObject({ type: "error", error: expect.stringContaining("fell over") });
  });

  it("records a reply the engine cut short as failed, not as stopped by the app closing", async () => {
    await startApi((_options, emit) => {
      emit({ type: "content", delta: "Half an answer" });
      return { ...answer("Half an answer"), aborted: true };
    });
    const chat = db.createConversation(modelId);
    const events = await streamChat(await send(chat.id, "Hello"));
    const saved = db.listMessages(chat.id).filter((message) => message.role === "assistant");
    expect(saved).toEqual([expect.objectContaining({ content: "Half an answer", aborted: true })]);
    expect((await activity(chat.id))[0]).toMatchObject({
      status: "failed", error: expect.stringContaining("ended unexpectedly"), messageId: saved[0]!.id,
    });
    expect(events.find((event) => event.type === "error")).toMatchObject({ error: expect.stringContaining("ended unexpectedly") });
    expect(events.some((event) => event.type === "done")).toBe(false);

    // Cut short before anything was written: still a failure, with nothing saved.
    await stopApi();
    await startApi(() => ({ ...answer(""), aborted: true }));
    const empty = db.createConversation(modelId);
    const emptyEvents = await streamChat(await send(empty.id, "Hello"));
    expect((await activity(empty.id))[0]).toMatchObject({
      status: "failed", error: expect.stringContaining("ended unexpectedly"), messageId: null,
    });
    expect(emptyEvents.some((event) => event.type === "error")).toBe(true);
    expect(db.listMessages(empty.id).map((message) => message.role)).toEqual(["user"]);
  });

  it("refuses an orchestrator tool the surface does not offer", async () => {
    const engine = await startApi((options, _emit, index) => index === 0
      ? callTool("run_agent_swarm", { tasks: [{ task: "a" }, { task: "b" }] }, "call_swarm")
      : answer("OK."));
    const chat = db.createConversation(modelId);
    const events = await streamChat(await send(chat.id, "Hello"));
    expect(toolNames(engine.stream.mock.calls[0]?.[0])).not.toContain("run_agent_swarm");
    const result = events.find((event) => event.type === "tool_result");
    expect(result).toMatchObject({ name: "run_agent_swarm", ok: false });
  });

  it("marks a stopped turn stopped and a dropped connection interrupted", async () => {
    let release!: () => void;
    await startApi(async (options, emit) => {
      emit({ type: "content", delta: "Working on it" });
      await new Promise<void>((resolve) => {
        release = resolve;
        options.signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      return { ...answer("Working on it"), aborted: true };
    });
    const stopped = db.createConversation(modelId);
    const stream = streamChat(await send(stopped.id, "Write a long story"), async (event) => {
      if (event.type === "content_delta") await json(`/api/conversations/${stopped.id}/stop`, "POST");
    });
    await stream;
    expect((await activity(stopped.id))[0]).toMatchObject({ status: "stopped" });

    const dropped = db.createConversation(modelId);
    const controller = new AbortController();
    const response = await send(dropped.id, "Write another long story", {}, controller.signal);
    await streamChat(response, (event) => { if (event.type === "content_delta") controller.abort(); }).catch(() => {});
    await vi.waitFor(async () => {
      expect((await activity(dropped.id))[0]?.status).toBe("interrupted");
    }, { timeout: 4000 });
    release?.();
  });

  it("records standalone image turns: done with the message, stopped, or interrupted", async () => {
    let hold = false;
    const engine = await startApi(() => answer("unused"), undefined, fakeImageRuntime(() => hold));

    const painted = db.createConversation(modelId);
    const events = await streamChat(await send(painted.id, "a red fox in snow", { mode: "image" }));
    const started = events.find((event) => event.type === "run_started");
    const finished = events.find((event) => event.type === "run_finished");
    const done = events.find((event) => event.type === "done");
    const messageId = done && "message" in done ? done.message.id : "missing";
    expect(started).toMatchObject({ surface: "chat" });
    expect(finished && "run" in finished ? finished.run : null).toMatchObject({ status: "done", surface: "chat", messageId });
    expect(events.indexOf(started!)).toBeGreaterThan(events.findIndex((event) => event.type === "user_message"));
    expect(events.indexOf(finished!)).toBeLessThan(events.indexOf(done!));
    expect(await activity(painted.id)).toEqual([expect.objectContaining({ status: "done", surface: "chat", messageId, toolCount: 0 })]);
    expect(engine.stream).not.toHaveBeenCalled();

    hold = true;
    const stopped = db.createConversation(modelId);
    await streamChat(await send(stopped.id, "a blue whale", { mode: "image" }), async (event) => {
      if (event.type === "image_status") await json(`/api/conversations/${stopped.id}/stop`, "POST");
    });
    expect(await activity(stopped.id)).toEqual([expect.objectContaining({ status: "stopped", messageId: null })]);

    const dropped = db.createConversation(modelId);
    const controller = new AbortController();
    const response = await send(dropped.id, "a green hill", { mode: "image" }, controller.signal);
    await streamChat(response, (event) => { if (event.type === "image_status") controller.abort(); }).catch(() => {});
    await vi.waitFor(async () => {
      expect(await activity(dropped.id)).toEqual([expect.objectContaining({ status: "interrupted", messageId: null })]);
    }, { timeout: 4000 });
  });

  it("S21: marks a picture turn's run as an image run, and keeps it marked when cut off", async () => {
    let hold = false;
    const engine = await startApi(() => answer("A plain reply."), undefined, fakeImageRuntime(() => hold));
    const chat = db.createConversation(modelId);
    const events = await streamChat(await send(chat.id, "a red fox in snow", { mode: "image" }));
    const finished = events.find((event) => event.type === "run_finished");
    expect(finished && "run" in finished ? finished.run : null).toMatchObject({ status: "done", kind: "image" });
    expect((await activity(chat.id))[0]).toMatchObject({ kind: "image" });

    // A text turn carries no kind.
    await streamChat(await send(chat.id, "Thanks", { mode: "chat" }));
    const text = (await activity(chat.id)).at(-1)!;
    expect(text.status).toBe("done");
    expect("kind" in text).toBe(false);

    // A closed window keeps the mark, so the app can offer to paint again.
    hold = true;
    const dropped = db.createConversation(modelId);
    const controller = new AbortController();
    const response = await send(dropped.id, "a green hill", { mode: "image" }, controller.signal);
    await streamChat(response, (event) => { if (event.type === "image_status") controller.abort(); }).catch(() => {});
    await vi.waitFor(async () => {
      expect(await activity(dropped.id)).toEqual([expect.objectContaining({ status: "interrupted", kind: "image", messageId: null })]);
    }, { timeout: 4000 });

    // "Try again" regenerates the same question in image mode: it paints, and the question is not added twice.
    hold = false;
    engine.stream.mockClear();
    const retried = await streamChat(await send(dropped.id, "", { regenerate: true, mode: "image" }));
    const retryDone = retried.find((event) => event.type === "done");
    const retryMessage = retryDone && "message" in retryDone ? retryDone.message : null;
    expect(retryMessage?.images?.length).toBe(1);
    const retryFinished = retried.find((event) => event.type === "run_finished");
    expect(retryFinished && "run" in retryFinished ? retryFinished.run : null)
      .toMatchObject({ status: "done", kind: "image", messageId: retryMessage?.id });
    expect(db.listMessages(dropped.id).filter((message) => message.role === "user").map((message) => message.content))
      .toEqual(["a green hill"]);
    expect(engine.stream).not.toHaveBeenCalled();

    // So does a run left running by an earlier launch, and a record saved before kind existed stays valid.
    const user = db.addMessage({ conversationId: chat.id, role: "user", content: "a blue whale" });
    const left = db.createRun({ conversationId: chat.id, userMessageId: user.id, surface: "chat", kind: "image" });
    const old = db.createRun({ conversationId: chat.id, userMessageId: user.id, surface: "chat" });
    expect(db.markRunningRunsInterrupted()).toBeGreaterThanOrEqual(2);
    expect(db.getRun(left.id)).toMatchObject({ status: "interrupted", kind: "image" });
    expect(db.getRun(old.id)).toMatchObject({ status: "interrupted" });
    expect("kind" in db.getRun(old.id)!).toBe(false);
  });

  it("S20: a picture turn still finishes done when the chat title cannot be set", async () => {
    await startApi(() => answer("unused"), undefined, fakeImageRuntime());
    const chat = db.createConversation(modelId);
    const updateConversation = db.updateConversation.bind(db);
    const spy = vi.spyOn(db, "updateConversation").mockImplementation((id, patch) => {
      if (patch && "title" in patch) throw new Error("The disk is full.");
      return updateConversation(id, patch);
    });
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const events = await streamChat(await send(chat.id, "a red fox in snow", { mode: "image" }));
      expect(spy).toHaveBeenCalledWith(chat.id, expect.objectContaining({ title: expect.any(String) }));
      const done = events.find((event) => event.type === "done");
      const messageId = done && "message" in done ? done.message.id : "missing";
      expect(messageId).not.toBe("missing");
      const finished = events.find((event) => event.type === "run_finished");
      expect(finished && "run" in finished ? finished.run : null).toMatchObject({ status: "done", messageId });
      expect(events.some((event) => event.type === "title_updated")).toBe(false);
      expect(events.some((event) => event.type === "error")).toBe(false);
      expect(await activity(chat.id)).toEqual([expect.objectContaining({ status: "done", messageId })]);
      expect(db.getConversation(chat.id)?.title).toBe("New chat");
    } finally {
      spy.mockRestore();
      quiet.mockRestore();
    }
  });

  it("keeps the work so far when an image turn comes between a paused turn and Keep going", async () => {
    const engine = await startApi((options, _emit, index) => options.tools && options.toolChoice !== "none"
      ? callTool("search_past_chats", { query: `topic ${index}` }, `call_${index}`)
      : answer("Searched nine topics. Next: the last one."), undefined, fakeImageRuntime(() => false));
    const chat = db.createConversation(modelId);
    await streamChat(await send(chat.id, "Look through my old chats for anything about gardening"));
    expect((await activity(chat.id)).at(-1)).toMatchObject({ status: "paused" });
    await streamChat(await send(chat.id, "a red fox in snow", { mode: "image" }));
    expect((await activity(chat.id)).at(-1)).toMatchObject({ status: "done", rounds: 0 });

    engine.stream.mockClear();
    await streamChat(await send(chat.id, "Keep going"));
    const next = engine.stream.mock.calls[0]![0].messages.findLast((m) => m.role === "user");
    expect(typeof next?.content === "string" ? next.content : "").toMatch(/\[Work so far\]/);
  });

  it("S9: keeps the work so far when a text turn is stopped before it does anything", async () => {
    const engine = await startApi(async (options, _emit, index) => {
      const asked = options.messages.findLast((message) => message.role === "user")?.content;
      const text = typeof asked === "string" ? asked : "";
      if (text.startsWith("Write a long story")) {
        // The model never answers before the turn is stopped, so no tool runs.
        await new Promise<void>((resolve) => {
          if (options.signal?.aborted) resolve();
          else options.signal?.addEventListener("abort", () => resolve(), { once: true });
        });
        return { ...answer(""), aborted: true };
      }
      if (text.startsWith("Keep going")) return answer("Done.");
      return options.tools
        ? callTool("search_past_chats", { query: `topic ${index}` }, `call_${index}`)
        : answer("Searched nine topics. Next: the last one.");
    });
    const chat = db.createConversation(modelId);
    await streamChat(await send(chat.id, "Look through my old chats for anything about gardening"));
    expect((await activity(chat.id)).at(-1)).toMatchObject({ status: "paused" });
    // model_ready comes after the round is counted, so the stopped turn has a round but no work.
    await streamChat(await send(chat.id, "Write a long story"), async (event) => {
      if (event.type === "model_ready") await json(`/api/conversations/${chat.id}/stop`, "POST");
    });
    const stopped = (await activity(chat.id)).at(-1);
    expect(stopped).toMatchObject({ status: "stopped", toolCount: 0, plan: [], files: [], lastCheck: null });
    expect(stopped!.rounds).toBeGreaterThan(0);

    engine.stream.mockClear();
    await streamChat(await send(chat.id, "Keep going"));
    const next = engine.stream.mock.calls[0]![0].messages.findLast((m) => m.role === "user");
    expect(typeof next?.content === "string" ? next.content : "").toMatch(/\[Work so far\][\s\S]*paused|\[Work so far\][\s\S]*steps/i);
  });

  it("Continue after a turn cut off before any reply stays on the model that was working", async () => {
    const engine = await startTwoModelApi(async (options) => {
      const asked = options.messages.findLast((message) => message.role === "user")?.content;
      if (typeof asked === "string" && asked.startsWith("Continue")) return answer("Carrying on.");
      // The first turn is cut off before the model writes anything, so no reply is saved.
      await new Promise<void>((resolve) => {
        if (options.signal?.aborted) resolve();
        else options.signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      return { ...answer(""), aborted: true };
    });
    const chat = db.createConversation("auto");

    await streamChat(await send(chat.id, "Refactor the auth module across the whole codebase and add tests"), async (event) => {
      if (event.type === "model_ready") await json(`/api/conversations/${chat.id}/stop`, "POST");
    });
    expect(engine.stream.mock.calls[0]![0].modelId).toBe("fixture-smart");
    expect(db.listMessages(chat.id).map((message) => message.role)).toEqual(["user"]);

    await streamChat(await send(chat.id, "Continue where you left off."));
    expect(engine.stream.mock.calls.at(-1)![0].modelId).toBe("fixture-smart");
  });

  /** A model that answers at once, except a question starting with one of `held`, which waits to be stopped. */
  const holdOn = (...held: string[]): Round => async (options, emit) => {
    const asked = options.messages.findLast((message) => message.role === "user")?.content;
    const text = typeof asked === "string" ? asked : "";
    if (held.some((start) => text.startsWith(start))) {
      await new Promise<void>((resolve) => {
        if (options.signal?.aborted) resolve();
        else options.signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      return { ...answer(""), aborted: true };
    }
    const reply = text.startsWith("Refactor") ? "Done.\n\n```ts\nexport const login = () => true;\n```" : "Sure.";
    emit({ type: "content", delta: reply });
    return answer(reply);
  };
  /** Sends a message and stops it as soon as its model is ready, before any reply is written. */
  const sendAndStop = (conversationId: string, content: string, extra: Record<string, unknown> = {}) =>
    send(conversationId, content, extra).then((response) => streamChat(response, async (event) => {
      if (event.type === "model_ready") await json(`/api/conversations/${conversationId}/stop`, "POST");
    }));

  it("a code follow-up stays on the coding model after an unanswered question that went to another model", async () => {
    const engine = await startTwoModelApi(holdOn("Hello"));
    const chat = db.createConversation("auto");
    await streamChat(await send(chat.id, "Refactor the auth module across the whole codebase and add tests"));
    await sendAndStop(chat.id, "Hello there, how are you today?");
    // Only the small-talk question was saved, with the fast model it was routed to.
    expect(db.listMessages(chat.id).at(-1)).toMatchObject({ role: "user", modelId: "fixture-fast" });

    await streamChat(await send(chat.id, "add a pause button"));
    expect(engine.stream.mock.calls.map(([options]) => options.modelId)).toEqual(["fixture-smart", "fixture-fast", "fixture-smart"]);
  });

  it.each(["sqlite", "json"])("Continue after an edited question was cut off stays on the model the edit ran on (%s)", async (backend) => {
    if (backend === "json") await useJsonStore();
    const engine = await startTwoModelApi(holdOn("Refactor"));
    const chat = db.createConversation("auto");
    await streamChat(await send(chat.id, "Hi there"));
    const question = db.listMessages(chat.id)[0]!;
    expect(question).toMatchObject({ role: "user", modelId: "fixture-fast" });

    await sendAndStop(chat.id, "Refactor the auth module across the whole codebase and add tests", { editMessageId: question.id });
    expect(db.listMessages(chat.id)).toEqual([expect.objectContaining({ id: question.id, role: "user", modelId: "fixture-smart" })]);

    await streamChat(await send(chat.id, "Continue where you left off."));
    expect(engine.stream.mock.calls.map(([options]) => options.modelId)).toEqual(["fixture-fast", "fixture-smart", "fixture-smart"]);
  });

  it.each(["sqlite", "json"])("Continue after a question asked again on Auto was cut off stays on the model that retry ran on (%s)", async (backend) => {
    if (backend === "json") await useJsonStore();
    const engine = await startTwoModelApi(holdOn("Refactor"));
    const chat = db.createConversation("auto");
    // Asked on the fast model by name and cut off, then asked again on Auto, which picks the smart one.
    await sendAndStop(chat.id, "Refactor the auth module across the whole codebase and add tests", { modelId: "fixture-fast" });
    expect(db.listMessages(chat.id)).toEqual([expect.objectContaining({ role: "user", modelId: "fixture-fast" })]);
    await sendAndStop(chat.id, "", { regenerate: true, modelId: "auto" });

    await streamChat(await send(chat.id, "Continue where you left off."));
    expect(engine.stream.mock.calls.map(([options]) => options.modelId)).toEqual(["fixture-fast", "fixture-smart", "fixture-smart"]);
  });

  it("routes a code follow-up by the last code reply when a failed turn in between saved an empty reply", async () => {
    const game = "Here it is.\n\n```python\nimport pygame\n\ndef main():\n    pass\n```";
    let failing = false;
    let searched = false;
    const engine = await startTwoModelApi((options, emit) => {
      const asked = options.messages.findLast((message) => message.role === "user")?.content;
      const text = typeof asked === "string" ? asked : "";
      if (text.startsWith("Write a snake game")) {
        emit({ type: "content", delta: game });
        return answer(game);
      }
      if (failing && !searched) {
        searched = true;
        return callTool("search_past_chats", { query: "snake game" }, "call_search");
      }
      if (failing) throw new Error("The engine fell over.");
      emit({ type: "content", delta: "Added a pause button." });
      return answer("Added a pause button.");
    });
    const chat = db.createConversation("auto");
    await streamChat(await send(chat.id, "Write a snake game in python"));
    expect(engine.stream.mock.calls[0]![0].modelId).toBe("fixture-smart");

    // The follow-up looks something up, then fails before it writes anything.
    failing = true;
    await streamChat(await send(chat.id, "add a pause button"));
    expect(db.listMessages(chat.id).at(-1)).toMatchObject({ role: "assistant", content: "", aborted: true });

    failing = false;
    engine.stream.mockClear();
    await streamChat(await send(chat.id, "add a pause button"));
    const next = engine.stream.mock.calls[0]![0];
    expect(next.modelId).toBe("fixture-smart");
    const request = next.messages.findLast((m) => m.role === "user");
    expect(typeof request?.content === "string" ? request.content : "").toContain(routingHintFrom(SYSTEM_GUIDANCE.coding));
  });

  it("routes a code follow-up by the last code reply when a failed turn in between wrote a few words first", async () => {
    const game = "Here it is.\n\n```python\nimport pygame\n\ndef main():\n    pass\n```";
    let failing = false;
    const engine = await startTwoModelApi((options, emit) => {
      const asked = options.messages.findLast((message) => message.role === "user")?.content;
      const text = typeof asked === "string" ? asked : "";
      if (text.startsWith("Write a snake game")) {
        emit({ type: "content", delta: game });
        return answer(game);
      }
      if (failing) {
        emit({ type: "content", delta: "Let me look at the game first." });
        throw new Error("The engine fell over.");
      }
      emit({ type: "content", delta: "Added a pause button." });
      return answer("Added a pause button.");
    });
    const chat = db.createConversation("auto");
    await streamChat(await send(chat.id, "Write a snake game in python"));
    expect(engine.stream.mock.calls[0]![0].modelId).toBe("fixture-smart");

    // The follow-up starts in prose, then fails. What it wrote is saved, and says nothing about the chat.
    failing = true;
    await streamChat(await send(chat.id, "add a pause button"));
    expect(db.listMessages(chat.id).at(-1)).toMatchObject({ role: "assistant", content: "Let me look at the game first.", aborted: true });

    failing = false;
    engine.stream.mockClear();
    await streamChat(await send(chat.id, "add a pause button"));
    const next = engine.stream.mock.calls[0]![0];
    expect(next.modelId).toBe("fixture-smart");
    const request = next.messages.findLast((m) => m.role === "user");
    expect(typeof request?.content === "string" ? request.content : "").toContain(routingHintFrom(SYSTEM_GUIDANCE.coding));
  });

  it("still routes by a prose reply the person stopped, which is what the chat last turned to", async () => {
    const game = "Here it is.\n\n```python\nimport pygame\n\ndef main():\n    pass\n```";
    const engine = await startTwoModelApi(async (options, emit) => {
      const asked = options.messages.findLast((message) => message.role === "user")?.content;
      const text = typeof asked === "string" ? asked : "";
      if (text.startsWith("Write a snake game")) {
        emit({ type: "content", delta: game });
        return answer(game);
      }
      if (text.startsWith("Tell me about whales")) {
        emit({ type: "content", delta: "Whales are large sea mammals." });
        await new Promise<void>((resolve) => {
          if (options.signal?.aborted) resolve();
          else options.signal?.addEventListener("abort", () => resolve(), { once: true });
        });
        return { ...answer("Whales are large sea mammals."), aborted: true };
      }
      emit({ type: "content", delta: "Whales are big." });
      return answer("Whales are big.");
    });
    const chat = db.createConversation("auto");
    await streamChat(await send(chat.id, "Write a snake game in python"));
    await streamChat(await send(chat.id, "Tell me about whales in a few lines"), async (event) => {
      if (event.type === "content_delta") await json(`/api/conversations/${chat.id}/stop`, "POST");
    });
    expect(db.listMessages(chat.id).at(-1)).toMatchObject({ role: "assistant", content: "Whales are large sea mammals.", aborted: true });

    engine.stream.mockClear();
    await streamChat(await send(chat.id, "make it shorter"));
    const next = engine.stream.mock.calls[0]![0];
    const system = next.messages[0];
    expect(typeof system?.content === "string" ? system.content : "").not.toContain(routingHintFrom(SYSTEM_GUIDANCE.coding));
  });

  it("titles a chat from its first question when the first reply was cut off", async () => {
    await startApi(async (options, emit) => {
      const asked = options.messages.findLast((message) => message.role === "user")?.content;
      if (typeof asked === "string" && asked.startsWith("Continue")) {
        emit({ type: "content", delta: "Here it is." });
        return answer("Here it is.");
      }
      // The first turn is stopped before the model writes anything.
      await new Promise<void>((resolve) => {
        if (options.signal?.aborted) resolve();
        else options.signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      return { ...answer(""), aborted: true };
    });
    const chat = db.createConversation(modelId);
    await streamChat(await send(chat.id, "Write a long story about a lighthouse"), async (event) => {
      if (event.type === "model_ready") await json(`/api/conversations/${chat.id}/stop`, "POST");
    });
    expect(db.getConversation(chat.id)?.title).toBe("New chat");

    await streamChat(await send(chat.id, "Continue where you left off."));
    await vi.waitFor(() => expect(db.getConversation(chat.id)?.title).toBe("Write a long story about a lighthouse"));
  });

  it("R4-S9: keeps the work so far after more picture turns than the activity list holds", async () => {
    const engine = await startApi((options, _emit, index) => options.tools && options.toolChoice !== "none"
      ? callTool("search_past_chats", { query: `topic ${index}` }, `call_${index}`)
      : answer("Searched nine topics. Next: the last one."));
    const chat = db.createConversation(modelId);
    await streamChat(await send(chat.id, "Look through my old chats for anything about gardening"));
    const paused = (await activity(chat.id)).at(-1)!;
    expect(paused).toMatchObject({ status: "paused" });
    // Sixty finished pictures since, recorded straight into the store. They hold no work.
    for (let i = 0; i < 60; i++) {
      const image = db.createRun({ conversationId: chat.id, userMessageId: paused.userMessageId, surface: "chat", kind: "image" });
      db.updateRun(image.id, { status: "done" });
    }
    expect(db.listRuns(chat.id).some((run) => run.id === paused.id)).toBe(false);

    engine.stream.mockClear();
    await streamChat(await send(chat.id, "Keep going"));
    const next = engine.stream.mock.calls[0]![0].messages.findLast((m) => m.role === "user");
    expect(typeof next?.content === "string" ? next.content : "").toMatch(/\[Work so far\][\s\S]*paused|\[Work so far\][\s\S]*steps/i);
  });

  it.each(["sqlite", "json"])("R4-S9: finds the latest run with work past any number of runs without it (%s)", async (backend) => {
    if (backend === "json") {
      db.close();
      await writeFile(`${paths.dbPath}.json`, JSON.stringify({ messages: [], conversations: [], settings: {} }));
      db = new CloudlessDatabase(paths.dbPath);
    }
    const chat = db.createConversation(modelId);
    const question = db.addMessage({ conversationId: chat.id, role: "user", content: "Look through my old chats" });
    expect(db.latestRunWithWork(chat.id)).toBeUndefined();
    const older = db.createRun({ conversationId: chat.id, userMessageId: question.id, surface: "chat" });
    db.updateRun(older.id, { status: "done", rounds: 2 });
    const worked = db.createRun({ conversationId: chat.id, userMessageId: question.id, surface: "chat" });
    db.updateRun(worked.id, { status: "paused", rounds: 10, toolCount: 9, budgetReached: true });
    // More than one page (200) of runs with no work: pictures, and turns stopped before their first step.
    const count = backend === "sqlite" ? 450 : 60;
    for (let i = 0; i < count; i++) {
      const empty = db.createRun({ conversationId: chat.id, userMessageId: question.id, surface: "chat", kind: "image" });
      db.updateRun(empty.id, i % 10 === 0 ? { status: "stopped", rounds: 1 } : { status: "done" });
    }
    // A run whose question is gone is never chosen, even with work.
    const orphan = db.createRun({ conversationId: chat.id, userMessageId: "gone", surface: "chat" });
    db.updateRun(orphan.id, { status: "done", rounds: 3, toolCount: 1 });
    expect(db.listRuns(chat.id).some((run) => run.id === worked.id)).toBe(false);
    expect(db.latestRunWithWork(chat.id)).toMatchObject({ id: worked.id, status: "paused", toolCount: 9 });

    // A finished plain exchange after it still ends the carry-over.
    const plain = db.createRun({ conversationId: chat.id, userMessageId: question.id, surface: "chat" });
    db.updateRun(plain.id, { status: "done", rounds: 1 });
    expect(db.latestRunWithWork(chat.id)?.id).toBe(plain.id);
    expect(db.latestRunWithWork("nope")).toBeUndefined();
  });

  const CHAT_CHANGED = "This chat changed in another window. Reload it to see the latest.";

  it("R4-S22: refuses a regenerate whose question is no longer the last one, before changing anything", async () => {
    const images = fakeImageRuntime();
    const paint = vi.spyOn(images, "generateImage");
    // The saved reply is the streamed text, so each round streams its own.
    const engine = await startApi((_options, emit, index) => {
      emit({ type: "content", delta: `Reply ${index}.` });
      return answer(`Reply ${index}.`);
    }, undefined, images);
    const chat = db.createConversation(modelId);
    await streamChat(await send(chat.id, "What is two plus two?"));
    const first = db.listMessages(chat.id).find((message) => message.role === "user")!;
    // Another window asks a newer question and gets its answer.
    await streamChat(await send(chat.id, "And three plus three?"));
    const history = db.listMessages(chat.id);
    const runs = (await activity(chat.id)).map((run) => run.id);
    expect(runs).toHaveLength(2);
    engine.stream.mockClear();

    // The window that fell behind still shows its first question as the last one.
    const stale = await send(chat.id, "", { regenerate: true, mode: "image", expectedUserMessageId: first.id });
    expect(stale.status).toBe(409);
    expect((await stale.json()).error).toBe(CHAT_CHANGED);
    expect(db.listMessages(chat.id)).toEqual(history);
    expect((await activity(chat.id)).map((run) => run.id)).toEqual(runs);
    expect(engine.stream).not.toHaveBeenCalled();
    expect(paint).not.toHaveBeenCalled();

    // With the ids it now sees, the same window regenerates the newer question.
    const last = history.findLast((message) => message.role === "user")!;
    const events = await streamChat(await send(chat.id, "", {
      regenerate: true, expectedUserMessageId: last.id, expectedRunId: runs.at(-1),
    }));
    const done = events.find((event) => event.type === "done");
    const reply = done && "message" in done ? done.message : null;
    expect(reply).toMatchObject({ role: "assistant" });
    expect(engine.stream).toHaveBeenCalled();
    expect(db.listMessages(chat.id).map((message) => message.id))
      .toEqual([...history.slice(0, -1).map((message) => message.id), reply!.id]);
    expect(reply!.id).not.toBe(history.at(-1)!.id);
    expect(history.map((message) => message.content)).toEqual(["What is two plus two?", "Reply 0.", "And three plus three?", "Reply 1."]);
    expect(reply!.content).toBe("Reply 2.");
  });

  it("R4-S22: Try again on a cut-off picture paints once; a second window's Try again is refused", async () => {
    let hold = true;
    const engine = await startApi(() => answer("unused"), undefined, fakeImageRuntime(() => hold));
    const chat = db.createConversation(modelId);
    const controller = new AbortController();
    const response = await send(chat.id, "a green hill", { mode: "image" }, controller.signal);
    await streamChat(response, (event) => { if (event.type === "image_status") controller.abort(); }).catch(() => {});
    let orphan!: RunRecord;
    await vi.waitFor(async () => {
      [orphan] = await activity(chat.id) as [RunRecord];
      expect(orphan).toMatchObject({ status: "interrupted", kind: "image", messageId: null });
    }, { timeout: 4000 });

    // One window's Try again, with what it expects to replace: it paints.
    hold = false;
    const retry = { regenerate: true, mode: "image", expectedUserMessageId: orphan.userMessageId, expectedRunId: orphan.id };
    const events = await streamChat(await send(chat.id, "", retry));
    const done = events.find((event) => event.type === "done");
    const painted = done && "message" in done ? done.message : null;
    expect(painted?.images?.length).toBe(1);
    const history = db.listMessages(chat.id);
    const runs = (await activity(chat.id)).map((run) => run.id);

    // The other window still shows the cut-off picture. Its Try again must not erase the saved one.
    const stale = await send(chat.id, "", retry);
    expect(stale.status).toBe(409);
    expect((await stale.json()).error).toBe(CHAT_CHANGED);
    expect(db.listMessages(chat.id)).toEqual(history);
    expect(db.listMessages(chat.id).some((message) => message.id === painted?.id)).toBe(true);
    expect((await activity(chat.id)).map((run) => run.id)).toEqual(runs);
    expect(engine.stream).not.toHaveBeenCalled();
  });

  it("R4-S22: takes expected ids only as text, and only with regenerate", async () => {
    const engine = await startApi(() => answer("A plain reply."));
    const chat = db.createConversation(modelId);
    await streamChat(await send(chat.id, "What is two plus two?"));
    const question = db.listMessages(chat.id).find((message) => message.role === "user")!;
    const history = db.listMessages(chat.id);
    engine.stream.mockClear();
    for (const [extra, status, error] of [
      [{ expectedUserMessageId: question.id }, 400, /only used with regenerate/],
      [{ content: "Hi", expectedRunId: "r1" }, 400, /only used with regenerate/],
      [{ regenerate: true, expectedUserMessageId: "  " }, 400, /must identify a user message/],
      [{ regenerate: true, expectedRunId: "" }, 400, /must identify a run/],
      [{ regenerate: true, expectedUserMessageId: 7 }, 400, /must be a string/],
      [{ regenerate: true, expectedRunId: { id: "r1" } }, 400, /must be a string/],
      [{ regenerate: true, expectedRunId: "not-the-latest" }, 409, /changed in another window/],
    ] as const) {
      const response = await send(chat.id, "", extra);
      expect(response.status, JSON.stringify(extra)).toBe(status);
      expect((await response.json()).error).toMatch(error);
      expect(db.listMessages(chat.id)).toEqual(history);
    }
    expect(engine.stream).not.toHaveBeenCalled();
  });

  it("marks runs left running by a previous launch as interrupted", async () => {
    const chat = db.createConversation(modelId);
    const user = db.addMessage({ conversationId: chat.id, role: "user", content: "Fix the build" });
    const run = db.createRun({ conversationId: chat.id, userMessageId: user.id, surface: "project" });
    expect(db.getRun(run.id)?.status).toBe("running");
    await startApi(() => answer("unused"));
    expect(db.getRun(run.id)?.status).toBe("interrupted");
    expect((await activity(chat.id))[0]).toMatchObject({ id: run.id, status: "interrupted" });
  });

  it("discards a length-limited summary, answers normally and can compact on a later turn", async () => {
    let summaries = 0;
    await startApi((options) => {
      if (!String(options.messages[0]?.content).startsWith("You compress chat history")) return answer("ok");
      return ++summaries === 1
        ? { ...answer("## Goal\n- an incomplete instruction"), finishReason: "length" }
        : answer("## Goal\n- keep going");
    });
    const chat = db.createConversation(modelId);
    for (let i = 0; i < 12; i++) {
      db.addMessage({ conversationId: chat.id, role: i % 2 ? "assistant" : "user", content: `${i} ${"long text ".repeat(2_000)}` });
    }
    const first = await streamChat(await send(chat.id, "next"));
    expect(summaries).toBe(1);
    expect(first.some((event) => event.type === "context_compacted")).toBe(false);
    expect(first.some((event) => event.type === "run_finished")).toBe(true);
    expect(db.getPromptState(chat.id)?.compaction).toBeFalsy();
    for (let i = 0; i < COMPACTION_BACKOFF_TURNS; i++) {
      await streamChat(await send(chat.id, "continue"));
      expect(summaries).toBe(1);
    }
    const retry = await streamChat(await send(chat.id, "again"));
    expect(retry.some((event) => event.type === "context_compacted")).toBe(true);
  });

  it("records history compaction on the turn's run", async () => {
    await startApi((options) => String(options.messages[0]?.content).startsWith("You compress chat history")
      ? answer("## Goal\n- keep going")
      : answer("ok"));
    const chat = db.createConversation(modelId);
    for (let i = 0; i < 12; i++) {
      db.addMessage({ conversationId: chat.id, role: i % 2 ? "assistant" : "user", content: `${i} ${"long text ".repeat(2_000)}` });
    }
    const events = await streamChat(await send(chat.id, "next"));
    const compacted = events.findIndex((event) => event.type === "context_compacted");
    expect(compacted).toBeGreaterThan(-1);
    // The run exists before compaction streams, so its recorder sees the event.
    expect(events.findIndex((event) => event.type === "run_started")).toBeLessThan(compacted);
    const finished = events.find((event) => event.type === "run_finished");
    expect(finished && "run" in finished ? finished.run.compaction : null).toMatchObject({ summarizedMessages: expect.any(Number) });
    expect(db.latestRun(chat.id)?.compaction?.summarizedMessages).toBeGreaterThan(0);
  });
});

describe("v2.3 approvals", () => {
  it("saves memory at once in a plain chat, but asks in a chat with a linked folder", async () => {
    await startApi((options, _emit, index) => options.messages.at(-1)?.role === "tool"
      ? answer("Noted.")
      : callTool("remember", { action: "add", content: `The user prefers tea ${index}`, category: "preferences" }, `call_${index}`), "v23-memory");
    const plain = db.createConversation(modelId);
    let events = await streamChat(await send(plain.id, "Remember that I prefer tea"));
    expect(events.some((event) => event.type === "approval_required")).toBe(false);
    expect(events.find((event) => event.type === "tool_result")).toMatchObject({ name: "remember", ok: true });
    expect(db.listMemories().map((memory) => memory.content)).toEqual([expect.stringContaining("prefers tea")]);

    const project = db.createConversation(modelId);
    await linkedProject(project.id);
    let asked = false;
    events = await streamChat(await send(project.id, "Remember that I prefer tea"), async (event) => {
      if (event.type !== "approval_required") return;
      asked = true;
      await json(`/api/conversations/${project.id}/approvals/${event.approval.id}`, "POST", { decision: "deny" });
    });
    expect(asked).toBe(true);
    expect(db.listMemories()).toHaveLength(1);
  });

  it("keeps asking before memory writes after the folder is unlinked mid-turn", async () => {
    let chatId = "";
    await startApi(async (_options, _emit, index) => {
      if (index === 0) return callTool("workspace_read_file", { path: "src/app.ts" }, "call_read");
      if (index === 1) {
        await json(`/api/conversations/${chatId}/workspace`, "POST", { path: null });
        return callTool("remember", { action: "add", content: "The user prefers tea", category: "preferences" }, "call_mem");
      }
      return answer("Done.");
    }, "s4-token");
    const chat = db.createConversation(modelId);
    chatId = chat.id;
    await linkedProject(chat.id);
    const asked: string[] = [];
    await streamChat(await send(chat.id, "Read app.ts"), async (event) => {
      if (event.type !== "approval_required") return;
      asked.push(event.approval.toolName);
      await json(`/api/conversations/${chat.id}/approvals/${event.approval.id}`, "POST", { decision: "deny" });
    });
    expect(db.getConversation(chat.id)?.workspacePath ?? null).toBeNull();
    expect(asked).toEqual(["remember"]);
    expect(db.listMemories()).toHaveLength(0);
    expect(db.getConversationTaint(chat.id).untrustedContext).toBe(true);
  });

  it("keeps asking before memory writes in a later turn after the folder is unlinked", async () => {
    let turn = 0;
    await startApi((options) => {
      if (options.messages.at(-1)?.role === "tool") return answer("Done.");
      return turn++ === 0
        ? callTool("workspace_read_file", { path: "src/app.ts" }, "call_read")
        : callTool("remember", { action: "add", content: "The user prefers tea", category: "preferences" }, "call_mem");
    }, "s4-cross");
    const chat = db.createConversation(modelId);
    await linkedProject(chat.id);
    await streamChat(await send(chat.id, "Read app.ts"));
    await json(`/api/conversations/${chat.id}/workspace`, "POST", { path: null });
    const asked: string[] = [];
    await streamChat(await send(chat.id, "Remember that I prefer tea"), async (event) => {
      if (event.type !== "approval_required") return;
      asked.push(event.approval.toolName);
      await json(`/api/conversations/${chat.id}/approvals/${event.approval.id}`, "POST", { decision: "deny" });
    });
    expect(asked).toEqual(["remember"]);
    expect(db.listMemories()).toHaveLength(0);
  });

  it("marks the chat untrusted when the folder is unlinked after the prompt captured it", async () => {
    let chatId = "";
    let systemText = "";
    await startApi((options) => {
      if (options.messages.at(-1)?.role === "tool") return answer("Done.");
      const system = options.messages[0];
      systemText = typeof system?.content === "string" ? system.content : "";
      return callTool("remember", { action: "add", content: "The user prefers tea", category: "preferences" }, "call_mem");
    }, "s4-late-unlink");
    const chat = db.createConversation(modelId);
    chatId = chat.id;
    await linkedProject(chat.id);
    // Stands in for the image read: the folder is unlinked after the turn read it but before the
    // turn's later checks. Reading the previous run is the last step before that await.
    const latestRunWithWork = db.latestRunWithWork.bind(db);
    const previousRun = vi.spyOn(db, "latestRunWithWork").mockImplementationOnce((conversationId) => {
      db.updateConversation(chatId, { workspacePath: null, workspaceIdentity: null });
      return latestRunWithWork(conversationId);
    });
    const asked: string[] = [];
    await streamChat(await send(chat.id, "Remember that I prefer tea"), async (event) => {
      if (event.type !== "approval_required") return;
      asked.push(event.approval.toolName);
      await json(`/api/conversations/${chat.id}/approvals/${event.approval.id}`, "POST", { decision: "deny" });
    });
    // The unlink really happened at the previous-run read, not somewhere else in the turn.
    expect(previousRun).toHaveBeenCalledTimes(1);
    expect(systemText).toMatch(/<project_brief untrusted="true">/);
    expect(db.getConversation(chat.id)?.workspacePath ?? null).toBeNull();
    expect(db.getConversationTaint(chat.id).untrustedContext).toBe(true);
    expect(asked).toEqual(["remember"]);
    expect(db.listMemories()).toHaveLength(0);
  });

  it("S5: a local page online can be allowed for the chat; external pages stay one at a time", async () => {
    const secret = `sk-ant-${"a1".repeat(16)}`;
    const urls = [
      "http://localhost:3000/a", "http://localhost:3000/b", "https://example.com/", `http://localhost:3000/c?k=${secret}`,
    ];
    const opened: string[] = [];
    const browserPreview = {
      open: async (request: { url?: string }) => {
        opened.push(String(request.url));
        return {
          sessionId: "s1", url: String(request.url), title: "Local", width: 800, height: 600, mode: "chromium",
          consoleErrors: [], pageErrors: [], failedRequests: [], brokenImages: 0, overflowX: false, interactiveElements: [], textPreview: "",
        };
      },
      closeIfExternal: async () => {},
    };
    await startApi((_options, _emit, index) => index < urls.length
      ? callTool("browser_open", { url: urls[index] }, `call_open_${index}`)
      : answer("Done."), "s5-local-online", undefined, { browserPreview: browserPreview as never });
    const chat = db.createConversation(modelId);
    // Something untrusted is already in this chat, so web requests need approval.
    db.markConversationTaint(chat.id, { untrustedContext: true });
    const cards: Array<{ url: string; grantKey?: string; sessionStatus: number }> = [];
    const events = await streamChat(await send(chat.id, "Check the login page", { surfaceHints: ["browser"] }), async (event) => {
      if (event.type !== "approval_required") return;
      const path = `/api/conversations/${chat.id}/approvals/${event.approval.id}`;
      const session = await request(path, "POST", { decision: "allow_session" });
      cards.push({ url: event.approval.detail.split("\n")[0]!, grantKey: event.approval.grantKey, sessionStatus: session.status });
      if (session.status !== 200) await json(path, "POST", { decision: "deny" });
    });
    // One card for local pages, then none; the external page still asks and refuses "for this chat".
    expect(cards).toEqual([
      { url: urls[0], grantKey: "local_preview_online", sessionStatus: 200 },
      { url: urls[2], grantKey: undefined, sessionStatus: 400 },
    ]);
    // A detected key in a local URL is refused even after the grant.
    expect(opened).toEqual([urls[0], urls[1]]);
    expect(events.some((event) => event.type === "done")).toBe(true);
  });

  it("runs simple read-only commands without asking and remembers 'always allow' per exact command", async () => {
    // R4c-Q7: Always allow is only for a project's checks, so the remembered command is a folder script.
    const commands = ["ls src", "bin/make-marker", "bin/make-marker"];
    let turn = 0;
    const engine = await startApi((options, _emit, index) => {
      const lastMessage = options.messages.at(-1);
      if (lastMessage?.role === "tool") return answer("Done.");
      return callTool("workspace_run_command", { command: commands[turn++]!, purpose: "Check the folder" }, `call_${index}`);
    }, "v23-approvals");
    const chat = db.createConversation(modelId);
    const root = await linkedProject(chat.id);
    await mkdir(join(root, "bin"));
    await writeFile(join(root, "bin", "make-marker"), "#!/bin/sh\ntouch made.txt\n", { mode: 0o755 });

    // 1. A read-only command runs without a card.
    let events = await streamChat(await send(chat.id, "List the source folder"));
    expect(events.some((event) => event.type === "approval_required")).toBe(false);
    expect(events.find((event) => event.type === "tool_result")).toMatchObject({ ok: true });

    // 2. A command that changes files asks. "Always allow" is offered and accepted.
    events = await streamChat(await send(chat.id, "Create made.txt"), async (event) => {
      if (event.type !== "approval_required") return;
      expect(event.approval).toMatchObject({ canAlwaysAllow: true });
      await json(`/api/conversations/${chat.id}/approvals/${event.approval.id}`, "POST", { decision: "allow_always" });
    });
    expect(events.find((event) => event.type === "approval_resolved")).toMatchObject({ decision: "allow_always" });
    await expect(readFile(join(root, "made.txt"), "utf8")).resolves.toBe("");

    // 3. The same command in the same folder runs without asking.
    events = await streamChat(await send(chat.id, "Create made.txt again"));
    expect(events.some((event) => event.type === "approval_required")).toBe(false);
    expect(events.find((event) => event.type === "tool_result")).toMatchObject({ ok: true });
    expect(engine.stream).toHaveBeenCalled();
    expect((await activity(chat.id)).at(-1)?.lastCheck).toMatchObject({ command: "bin/make-marker", outcome: "exit_ok" });
  });

  it("refuses 'always allow' for a card that did not offer it", async () => {
    const engine = await startApi((options, _emit, index) => options.messages.at(-1)?.role === "tool"
      ? answer("Done.")
      : callTool("workspace_write_file", { path: "notes.txt", content: "hello\n" }, `call_${index}`), "v23-write");
    const chat = db.createConversation(modelId);
    const root = await linkedProject(chat.id);
    let refused = 0;
    await streamChat(await send(chat.id, "Write notes"), async (event) => {
      if (event.type !== "approval_required") return;
      expect(event.approval.canAlwaysAllow).toBeFalsy();
      const route = `/api/conversations/${chat.id}/approvals/${event.approval.id}`;
      refused = (await request(route, "POST", { decision: "allow_always" })).status;
      await json(route, "POST", { decision: "allow" });
    });
    expect(refused).toBe(400);
    expect(engine.stream).toHaveBeenCalledTimes(2);
    await expect(readFile(join(root, "notes.txt"), "utf8")).resolves.toBe("hello\n");
    expect((await activity(chat.id))[0]?.files).toEqual([expect.objectContaining({ path: "notes.txt" })]);
  });
});

describe("R4c-Q7 stored grants", () => {
  it("asks again for a command granted under the old rules, while a granted check still runs without a card", async () => {
    const { classifyCommandRisk, pinWorkspaceRoot } = await import("../runtime/agentTools.js");
    const oldGrant = "caffeinate rm -rf src";
    // Not high-risk, so only the new Always allow check can make it ask.
    expect(classifyCommandRisk(oldGrant).highRisk).toBe(false);
    const commands = [oldGrant, "bin/check"];
    let turn = 0;
    await startApi((options, _emit, index) => options.messages.at(-1)?.role === "tool"
      ? answer("Done.")
      : callTool("workspace_run_command", { command: commands[turn++]!, purpose: "Run it" }, `call_${index}`), "v23-old-grant");
    const chat = db.createConversation(modelId);
    const root = await linkedProject(chat.id);
    await mkdir(join(root, "bin"));
    await writeFile(join(root, "bin", "check"), "#!/bin/sh\necho checked\n", { mode: 0o755 });
    // Written straight into storage, the way the old code stored a grant.
    const key = pinWorkspaceRoot(root).key;
    db.addCommandGrant(key, oldGrant);
    db.addCommandGrant(key, "bin/check");
    expect(db.hasCommandGrant(key, oldGrant)).toBe(true);

    // The old grant is not honoured: a card is shown, without Always allow. Denying it runs nothing.
    const cards: Array<{ canAlwaysAllow?: boolean; detail: string }> = [];
    let events = await streamChat(await send(chat.id, "Clean up"), async (event) => {
      if (event.type !== "approval_required") return;
      cards.push(event.approval);
      await json(`/api/conversations/${chat.id}/approvals/${event.approval.id}`, "POST", { decision: "deny" });
    });
    expect(cards).toHaveLength(1);
    expect(cards[0]!.detail).toContain(oldGrant);
    expect(cards[0]!.canAlwaysAllow).toBeFalsy();
    expect(events.find((event) => event.type === "approval_resolved")).toMatchObject({ decision: "deny" });
    await expect(readFile(join(root, "src", "app.ts"), "utf8")).resolves.toBe("export const answer = 41;\n");

    // The same folder key still honours a grant for a check.
    events = await streamChat(await send(chat.id, "Run the check"));
    expect(events.some((event) => event.type === "approval_required")).toBe(false);
    expect(events.find((event) => event.type === "tool_result")).toMatchObject({ ok: true });
    expect((await activity(chat.id)).at(-1)?.lastCheck).toMatchObject({ command: "bin/check", outcome: "exit_ok" });
  });
});

describe.skipIf(process.platform === "win32")("R5-S4 stored grants through links", () => {
  it("asks again for a stored grant that goes through a link to a sibling folder, while a link inside still runs", async () => {
    const { symlink } = await import("node:fs/promises");
    const { classifyCommandRisk, mayAlwaysAllow, pinWorkspaceRoot } = await import("../runtime/agentTools.js");
    const outsideGrant = "cd linked && git add note.txt";
    const insideGrant = "cd lib-link && ./check";
    // The text checks pass and it is not high-risk, so only the path check can make it ask.
    expect(mayAlwaysAllow(outsideGrant)).toBe(true);
    expect(classifyCommandRisk(outsideGrant).highRisk).toBe(false);
    const commands = [outsideGrant, insideGrant];
    let turn = 0;
    await startApi((options, _emit, index) => options.messages.at(-1)?.role === "tool"
      ? answer("Done.")
      : callTool("workspace_run_command", { command: commands[turn++]!, purpose: "Run it" }, `call_${index}`), "r5-s4-linked-grant");
    const chat = db.createConversation(modelId);
    const root = await linkedProject(chat.id);
    const sibling = join(dataDir, "sibling");
    await mkdir(sibling);
    await writeFile(join(sibling, "note.txt"), "sibling\n");
    await symlink(sibling, join(root, "linked"));
    await mkdir(join(root, "packages", "lib"), { recursive: true });
    await writeFile(join(root, "packages", "lib", "check"), "#!/bin/sh\necho checked\n", { mode: 0o755 });
    await symlink("./packages/lib", join(root, "lib-link"));
    // Written straight into storage, as an earlier version could have stored them.
    const key = pinWorkspaceRoot(root).key;
    db.addCommandGrant(key, outsideGrant);
    db.addCommandGrant(key, insideGrant);
    expect(db.hasCommandGrant(key, outsideGrant)).toBe(true);

    // The grant through the link is not honoured: a card is shown, without Always allow. Denying it runs nothing.
    const cards: Array<{ canAlwaysAllow?: boolean; detail: string }> = [];
    let events = await streamChat(await send(chat.id, "Stage the note"), async (event) => {
      if (event.type !== "approval_required") return;
      cards.push(event.approval);
      await json(`/api/conversations/${chat.id}/approvals/${event.approval.id}`, "POST", { decision: "deny" });
    });
    expect(cards).toHaveLength(1);
    expect(cards[0]!.detail).toContain(outsideGrant);
    expect(cards[0]!.canAlwaysAllow).toBeFalsy();
    expect(events.find((event) => event.type === "approval_resolved")).toMatchObject({ decision: "deny" });

    // A grant through a link that stays in the folder still runs without a card.
    events = await streamChat(await send(chat.id, "Run the check"));
    expect(events.some((event) => event.type === "approval_required")).toBe(false);
    expect(events.find((event) => event.type === "tool_result")).toMatchObject({ ok: true });
  });
});

describe("local computer access without a linked folder", () => {
  it("activates computer tools on repo/local prompts, reads files in parallel without cards, and gates later web egress", async () => {
    const repoDir = join(dataDir, "sample-repo");
    await mkdir(join(repoDir, ".git"), { recursive: true });
    await writeFile(join(repoDir, "README.md"), "# Sample Repo\nA local test repo.\n");
    await writeFile(join(repoDir, "package.json"), JSON.stringify({ name: "sample-repo" }));

    let round = 0;
    const engine = await startApi((_options, emit) => {
      round += 1;
      if (round === 1) {
        return callTool("local_list_files", { path: repoDir, reposOnly: true }, "call_list");
      }
      if (round === 2) {
        return {
          engine: "llama",
          loadMs: null,
          promptTokensPerSecond: null,
          content: "",
          reasoning: null,
          reasoningDurationMs: null,
          tokensPerSecond: 40,
          aborted: false,
          toolCalls: [
            { id: "call_r1", name: "local_read_file", arguments: JSON.stringify({ path: join(repoDir, "README.md") }) },
            { id: "call_r2", name: "local_read_file", arguments: JSON.stringify({ path: join(repoDir, "package.json") }) },
          ],
        };
      }
      if (round === 3) {
        emit({ type: "content", delta: "You have one repo: sample-repo, a local test repo." });
        return answer("You have one repo: sample-repo, a local test repo.");
      }
      if (round === 4) {
        return callTool("web_fetch", { url: "https://example.com" }, "call_web");
      }
      emit({ type: "content", delta: "Skipped web fetch." });
      return answer("Skipped web fetch.");
    }, "local-computer-token");

    const chat = db.createConversation(modelId);
    const events = await streamChat(await send(chat.id, "can you list the repos i have locally and give me a summary of each"));

    const offered = toolNames(engine.stream.mock.calls[0]?.[0]);
    expect(offered).toContain("local_list_files");
    expect(offered).toContain("local_read_file");
    expect(offered).toContain("local_run_command");
    expect(offered).toContain("read_output");
    expect(engine.stream.mock.calls[0]?.[0].stripInlineToolCalls).toBe(true);
    expect(events.some((event) => event.type === "approval_required")).toBe(false);
    expect(events.filter((event) => event.type === "tool_result")).toHaveLength(3);
    expect(events.find((event) => event.type === "done")).toMatchObject({
      type: "done",
      message: { content: "You have one repo: sample-repo, a local test repo." },
    });
    expect(db.getPromptState(chat.id)?.surfaceState).toEqual({ surface: "chat", groups: ["computer"] });
    expect(db.getConversationTaint(chat.id).localFilesRead).toBe(true);

    // After reading local files, outbound web_fetch must ask for approval (Lethal Trifecta defense).
    const approvals: string[] = [];
    await streamChat(await send(chat.id, "Now fetch https://example.com"), async (event) => {
      if (event.type !== "approval_required") return;
      approvals.push(event.approval.toolName);
      await json(`/api/conversations/${chat.id}/approvals/${event.approval.id}`, "POST", { decision: "deny" });
    });
    expect(approvals).toEqual(["web_fetch"]);
  });

  it("requires approval for local_read_file when untrusted external content is already in the chat", async () => {
    const file = join(dataDir, "private.txt");
    await writeFile(file, "private local note\n");
    await startApi((options) => options.messages.at(-1)?.role === "tool"
      ? answer("Did not read.")
      : callTool("local_read_file", { path: file }, "call_read"), "local-taint-token");

    const chat = db.createConversation(modelId);
    db.markConversationTaint(chat.id, { untrustedContext: true });
    const approvals: Array<{ toolName: string; detail: string }> = [];
    const events = await streamChat(await send(chat.id, `Read ${file}`), async (event) => {
      if (event.type !== "approval_required") return;
      approvals.push({ toolName: event.approval.toolName, detail: event.approval.detail });
      await json(`/api/conversations/${chat.id}/approvals/${event.approval.id}`, "POST", { decision: "deny" });
    });
    expect(approvals).toEqual([{ toolName: "local_read_file", detail: file }]);
    expect(events.find((event) => event.type === "tool_result")).toMatchObject({ ok: false });

    // Past-chat access also gates subsequent local reads behind explicit approval.
    const pastChat = db.createConversation(modelId);
    db.markConversationTaint(pastChat.id, { pastChatsAccessed: true });
    const pastApprovals: string[] = [];
    await streamChat(await send(pastChat.id, `Read ${file}`), async (event) => {
      if (event.type !== "approval_required") return;
      pastApprovals.push(event.approval.toolName);
      await json(`/api/conversations/${pastChat.id}/approvals/${event.approval.id}`, "POST", { decision: "deny" });
    });
    expect(pastApprovals).toEqual(["local_read_file"]);
  });

  it("never offers local computer tools to unprivileged sessions without a desktop token", async () => {
    const engine = await startApi(() => answer("Please connect a folder."));
    const chat = db.createConversation(modelId);
    await streamChat(await send(chat.id, "can you list the repos i have locally and give me a summary of each"));
    const offered = toolNames(engine.stream.mock.calls[0]?.[0]);
    expect(offered).not.toContain("local_list_files");
    expect(offered).not.toContain("local_read_file");
    expect(offered).not.toContain("local_run_command");
  });
});
