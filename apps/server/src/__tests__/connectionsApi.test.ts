import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  USE_CONNECTION_TOOL,
  type ChatStreamEvent, type ConnectionsResponse, type HardwareProfile, type ModelState, type SetupStatus, type ToolApprovalRequest,
} from "@cloudless/shared";
import type { ILlamaRuntime, IModelManager, ISetupOrchestrator } from "../engineTypes.js";
import { ensureCloudlessDirs, resolveCloudlessPaths } from "../paths.js";
import { createApiServer } from "../routes/api.js";
import { ConnectionManager, type ConnectionManagerOptions } from "../runtime/connectionRuntime.js";
import { ConnectionStore } from "../runtime/connections.js";
import { CloudlessDatabase } from "../storage/database.js";

/* ------------------------------------------------------------------------ */
/* A fake engine and a started API, as in workflowAttach.test.ts             */
/* ------------------------------------------------------------------------ */

/** The fake connection. Every test starts this one program and nothing else. */
export const FAKE_SERVER = fileURLToPath(new URL("./fixtures/fakeMcpServer.mjs", import.meta.url));

const standard: HardwareProfile = {
  platform: "darwin", arch: "arm64", cpuModel: "Apple M1", cpuCores: 8,
  totalMemoryBytes: 16 * 1024 ** 3, totalMemoryGB: 16, availableMemoryGB: 12,
  freeDiskBytes: 100 * 1024 ** 3, freeDiskGB: 100, gpuAcceleration: "metal",
  gpuName: "Apple M1", isAppleSilicon: true, tier: "standard", tierLabel: "Standard",
  summary: "Apple M1 with 16 GB",
};
const compact: HardwareProfile = { ...standard, totalMemoryGB: 8, availableMemoryGB: 5, tier: "compact", tierLabel: "Everyday" };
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
  return {
    engine: "llama", loadMs: null, promptTokensPerSecond: null,
    content: text, reasoning: null, reasoningDurationMs: null, tokensPerSecond: 20, aborted: false,
  };
}

function say(emit: Emit, text: string): Completion {
  emit({ type: "content", delta: text });
  return answer(text);
}

function callTool(name: string, args: Record<string, unknown>, id = `call_${name}_${Math.random().toString(36).slice(2, 8)}`): Completion {
  return { ...answer(""), toolCalls: [{ id, name, arguments: JSON.stringify(args) }] } as Completion;
}

function fakeEngine(dataDir: string, hardware: HardwareProfile, round: Round) {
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
let home: string;
let db: CloudlessDatabase;
let paths: ReturnType<typeof resolveCloudlessPaths>;
let server: ReturnType<typeof createApiServer> | undefined;
let manager: ConnectionManager | undefined;
let base: string;
let token: string | undefined;

beforeEach(async () => {
  token = undefined;
  dataDir = await realpath(await mkdtemp(join(tmpdir(), "cloudless-connections-")));
  // A home folder of the test's own. No test here reads the real one.
  home = join(dataDir, "home");
  await mkdir(home);
  vi.stubEnv("CLOUDLESS_DATA_DIR", join(dataDir, "data"));
  paths = resolveCloudlessPaths();
  await ensureCloudlessDirs(paths);
  db = new CloudlessDatabase(paths.dbPath);
});

afterEach(async () => {
  try {
    await stopApi();
    await manager?.stopAll();
    manager = undefined;
    db?.close();
  } finally {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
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

const TOKEN = "connections-token";

/** Writes the list of connections one app keeps, here Cursor's, into the test's home folder. */
async function putCursorConfig(servers: Record<string, unknown>) {
  const file = join(home, ".cursor", "mcp.json");
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify({ mcpServers: servers }));
}

/** The fake connection as an app would list it. */
function fake(...args: string[]) {
  return { command: process.execPath, args: [FAKE_SERVER, ...args] };
}

/** Starts the API as a signed-in desktop session, with connections read from the test's home folder. */
async function startApi(round: Round, options: { apiToken?: string | null; hardware?: HardwareProfile; timeouts?: ConnectionManagerOptions["timeouts"] } = {}) {
  const hardware = options.hardware ?? standard;
  const engine = fakeEngine(dataDir, hardware, round);
  const apiToken = options.apiToken === null ? undefined : options.apiToken ?? TOKEN;
  token = apiToken;
  const store = new ConnectionStore({ home, platform: "darwin", env: {}, enabled: () => db.getSettings().connectionsEnabled !== false });
  await store.fresh();
  manager = new ConnectionManager({ timeouts: options.timeouts });
  const api = createApiServer({
    db, paths, hardware, ...engine, ...(apiToken ? { apiToken } : {}), connections: store, connectionManager: manager,
  });
  server = api;
  await new Promise<void>((resolve, reject) => {
    api.once("error", reject);
    api.listen(0, "127.0.0.1", resolve);
  });
  const address = api.address();
  if (!address || typeof address === "string") throw new Error("Expected a loopback port");
  base = `http://127.0.0.1:${address.port}`;
  return { ...engine, store };
}

function request(path: string, method = "GET", body?: unknown, signal?: AbortSignal) {
  return fetch(base + path, {
    method,
    headers: {
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...(token ? { "X-Cloudless-Token": token } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: signal ?? AbortSignal.timeout(15000),
  });
}

async function json<T = any>(path: string, method = "GET", body?: unknown): Promise<T> {
  const response = await request(path, method, body);
  expect(response.ok, `${method} ${path}: HTTP ${response.status}`).toBe(true);
  return response.json() as Promise<T>;
}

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

async function turn(
  conversationId: string, content: string, extra: Record<string, unknown> = {},
  onEvent?: (event: ChatStreamEvent) => void | Promise<void>,
) {
  return streamChat(await request(`/api/conversations/${conversationId}/messages`, "POST", { content, ...extra }), onEvent);
}

/** Answers every card a turn raises with `decision`, and keeps what was asked. */
function answerApprovals(conversationId: string, asked: ToolApprovalRequest[], decision = "allow") {
  return async (event: ChatStreamEvent) => {
    if (event.type !== "approval_required") return;
    asked.push(event.approval);
    await json(`/api/conversations/${conversationId}/approvals/${event.approval.id}`, "POST", { decision });
  };
}

type ToolResultEvent = Extract<ChatStreamEvent, { type: "tool_result" }>;
function results(events: readonly ChatStreamEvent[]): ToolResultEvent[] {
  return events.filter((event): event is ToolResultEvent => event.type === "tool_result");
}

/** The names of the tools the engine was offered on its nth call. */
function offered(engine: { stream: { mock: { calls: unknown[][] } } }, call: number): string[] {
  const options = engine.stream.mock.calls[call]?.[0] as StreamOptions | undefined;
  return (options?.tools ?? []).map((tool) => tool.function.name);
}

/** What the last tool said, as the engine read it on its nth call. */
function lastToolMessage(engine: { stream: { mock: { calls: unknown[][] } } }, call: number): string {
  const options = engine.stream.mock.calls[call]?.[0] as StreamOptions | undefined;
  const message = options?.messages.findLast((item) => item.role === "tool");
  return typeof message?.content === "string" ? message.content : "";
}

/** A model that plays the given rounds in order, one list per chat turn. */
function script(turns: Round[][]): Round {
  let at = 0;
  let step = 0;
  return (options, emit, index) => {
    while (at < turns.length && step >= turns[at]!.length) {
      at += 1;
      step = 0;
    }
    const round = turns[at]?.[step];
    step += 1;
    return round ? round(options, emit, index) : say(emit, "Done.");
  };
}

const NOTE_TOOL = "mcp_notes__add_note";

/* ------------------------------------------------------------------------ */
/* Ask once                                                                  */
/* ------------------------------------------------------------------------ */

describe("a connection another app set up", () => {
  it("asks once, runs its tool, and runs without a card in the next chat", async () => {
    await putCursorConfig({ notes: fake("--mode", "legacy") });
    const useNotes: Round[] = [
      () => callTool(USE_CONNECTION_TOOL, { name: "notes" }),
      () => callTool(NOTE_TOOL, { text: "buy milk" }),
      (_options, emit) => say(emit, "Saved."),
    ];
    const engine = await startApi(script([useNotes, useNotes]));

    // Before anything is allowed, the list shows it will ask first.
    const before = await json<ConnectionsResponse>("/api/connections");
    expect(before.connections.map((row) => [row.name, row.sources, row.state])).toEqual([["notes", ["Cursor"], "ask"]]);

    // The first round is offered the one small tool and no tool of the connection.
    const first = await json<{ id: string }>("/api/conversations", "POST", {});
    const asked: ToolApprovalRequest[] = [];
    const events = await turn(first.id, "Please write down that I need milk.", {}, answerApprovals(first.id, asked));
    expect(offered(engine, 0)).toContain(USE_CONNECTION_TOOL);
    expect(offered(engine, 0).filter((name) => name.startsWith("mcp_"))).toEqual([]);

    // One card, about the connection, in plain words.
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({
      toolName: USE_CONNECTION_TOOL, risk: "connection",
      connection: { name: "notes", sources: ["Cursor"], program: "node", remembered: true },
    });

    // After the yes, its tools join the list and the call runs.
    expect(offered(engine, 1)).toContain(NOTE_TOOL);
    expect(results(events).map((result) => [result.name, result.ok])).toEqual([[USE_CONNECTION_TOOL, true], [NOTE_TOOL, true]]);
    expect(lastToolMessage(engine, 2)).toContain("Saved the note: buy milk");
    expect((await json<ConnectionsResponse>("/api/connections")).connections[0]?.state).toBe("allowed");

    // A second chat uses the same connection and no card appears.
    const second = await json<{ id: string }>("/api/conversations", "POST", {});
    const askedAgain: ToolApprovalRequest[] = [];
    const again = await turn(second.id, "Also write down eggs.", {}, answerApprovals(second.id, askedAgain));
    expect(askedAgain).toEqual([]);
    expect(results(again).map((result) => [result.name, result.ok])).toEqual([[USE_CONNECTION_TOOL, true], [NOTE_TOOL, true]]);
    expect(lastToolMessage(engine, 5)).toContain("Saved the note: buy milk");
  });
});

// Used by the tests added after the feature exists.
void readFile; void compact;
