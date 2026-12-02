import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  USE_CONNECTION_TOOL,
  type ChatStreamEvent, type ConnectionsResponse, type HardwareProfile, type ModelState, type SetupStatus, type ToolApprovalRequest,
} from "@cloudless/shared";
import type { ILlamaRuntime, IModelManager, ISetupOrchestrator } from "../engineTypes.js";
import { effectiveContextLength } from "../hardware/profiler.js";
import { ensureCloudlessDirs, resolveCloudlessPaths } from "../paths.js";
import { estimateTokens, messageBudget } from "../runtime/agentOrchestrator.js";
import { createApiServer } from "../routes/api.js";
import { ConnectionManager, type ConnectionManagerOptions } from "../runtime/connectionRuntime.js";
import { ConnectionStore } from "../runtime/connections.js";
import { CONNECTIONS_NEED_WEB_MESSAGE } from "../runtime/connectionTurn.js";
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


function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function until(check: () => boolean | Promise<boolean>, ms = 4_000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await new Promise((done) => setTimeout(done, 20));
  }
  return check();
}

/** Every message the fake connection read, from its log file. */
async function received(logFile: string): Promise<Array<{ method?: string; params?: { name?: string } }>> {
  const text = await readFile(logFile, "utf8").catch(() => "");
  return text.split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

/** Every tool message the engine read on its nth call. */
function toolMessages(engine: { stream: { mock: { calls: unknown[][] } } }, call: number): string[] {
  const options = engine.stream.mock.calls[call]?.[0] as StreamOptions | undefined;
  return (options?.messages ?? []).filter((item) => item.role === "tool").map((item) => typeof item.content === "string" ? item.content : "");
}

async function newChat(): Promise<string> {
  return (await json<{ id: string }>("/api/conversations", "POST", {})).id;
}

async function rows() {
  return (await json<ConnectionsResponse>("/api/connections")).connections;
}

/** One chat that turns the connection on and saves a note, answering any card with yes. */
const saveNote: Round[] = [
  () => callTool(USE_CONNECTION_TOOL, { name: "notes" }),
  () => callTool(NOTE_TOOL, { text: "buy milk" }),
  (_options, emit) => say(emit, "Saved."),
];

describe("turning a connection on from the message", () => {
  it("shows the card and adds the tools before the model's first round", async () => {
    await putCursorConfig({ notes: fake() });
    const engine = await startApi(script([[() => callTool(NOTE_TOOL, { text: "buy milk" }), (_options, emit) => say(emit, "Saved.")]]));
    const chat = await newChat();
    const asked: ToolApprovalRequest[] = [];
    const events = await turn(chat, "Use the notes connection to save: buy milk", {}, answerApprovals(chat, asked));
    expect(asked.map((card) => [card.toolName, card.connection?.name])).toEqual([[USE_CONNECTION_TOOL, "notes"]]);
    expect(offered(engine, 0)).toContain(NOTE_TOOL);
    expect(toolMessages(engine, 0)).toHaveLength(1);
    expect(JSON.parse(toolMessages(engine, 0)[0]!)).toMatchObject({ ok: true, connection: "notes" });
    expect(results(events).map((result) => [result.name, result.ok])).toEqual([[USE_CONNECTION_TOOL, true], [NOTE_TOOL, true]]);
  });

  it("does nothing for a message that names no connection", async () => {
    await putCursorConfig({ notes: fake() });
    const engine = await startApi(script([[(_options, emit) => say(emit, "Hello.")]]));
    const chat = await newChat();
    const asked: ToolApprovalRequest[] = [];
    const events = await turn(chat, "What is the capital of France?", {}, answerApprovals(chat, asked));
    expect(asked).toEqual([]);
    expect(results(events)).toEqual([]);
    expect(offered(engine, 0).filter((name) => name.startsWith("mcp_"))).toEqual([]);
    expect(manager!.pids()).toEqual([]);
  });
});

describe("saying no, forgetting and changing", () => {
  it("starts nothing and keeps nothing when the person says no", async () => {
    await putCursorConfig({ notes: fake() });
    await startApi(script([[() => callTool(USE_CONNECTION_TOOL, { name: "notes" }), (_options, emit) => say(emit, "All right.")]]));
    const chat = await newChat();
    const asked: ToolApprovalRequest[] = [];
    const events = await turn(chat, "Write down milk.", {}, answerApprovals(chat, asked, "deny"));
    expect(asked).toHaveLength(1);
    expect(results(events).map((result) => [result.name, result.ok])).toEqual([[USE_CONNECTION_TOOL, false]]);
    expect(manager!.pids()).toEqual([]);
    expect((await rows())[0]?.state).toBe("ask");
  });

  it("asks again after the person forgets a connection, and stops its program", async () => {
    await putCursorConfig({ notes: fake() });
    await startApi(script([saveNote, saveNote]));
    const first = await newChat();
    await turn(first, "Write down milk.", {}, answerApprovals(first, []));
    const [row] = await rows();
    expect(row?.state).toBe("allowed");
    const [pid] = manager!.pids();
    expect(alive(pid!)).toBe(true);

    const after = await json<ConnectionsResponse>(`/api/connections/${row!.id}/grant`, "DELETE");
    expect(after.connections[0]?.state).toBe("ask");
    expect(manager!.pids()).toEqual([]);
    expect(await until(() => !alive(pid!))).toBe(true);

    const second = await newChat();
    const asked: ToolApprovalRequest[] = [];
    await turn(second, "Write down eggs.", {}, answerApprovals(second, asked));
    expect(asked.map((card) => card.toolName)).toEqual([USE_CONNECTION_TOOL]);
    expect((await request("/api/connections/c00000000000000000000000/grant", "DELETE")).status).toBe(404);
    expect((await request("/api/connections/not-an-id/grant", "DELETE")).status).toBe(404);
  });

  it("asks again when the launch line changed, and not when only a setting's value did", async () => {
    await putCursorConfig({ notes: { ...fake(), env: { NOTES_TOKEN: "one" } } });
    const engine = await startApi(script([saveNote, saveNote, saveNote]));
    const first = await newChat();
    await turn(first, "Write down milk.", {}, answerApprovals(first, []));

    await putCursorConfig({ notes: { ...fake(), env: { NOTES_TOKEN: "two" } } });
    await engine.store.fresh();
    const second = await newChat();
    const askedForValue: ToolApprovalRequest[] = [];
    await turn(second, "Write down eggs.", {}, answerApprovals(second, askedForValue));
    expect(askedForValue).toEqual([]);

    await putCursorConfig({ notes: { ...fake("--tools", "1"), env: { NOTES_TOKEN: "two" } } });
    await engine.store.fresh();
    expect((await rows())[0]?.state).toBe("ask");
    const third = await newChat();
    const askedForArgs: ToolApprovalRequest[] = [];
    await turn(third, "Write down tea.", {}, answerApprovals(third, askedForArgs));
    expect(askedForArgs.map((card) => card.toolName)).toEqual([USE_CONNECTION_TOOL]);
  });
});

describe("a chat that holds content from outside", () => {
  it("asks for each call of an allowed connection, one time, and says which tool", async () => {
    const logFile = join(dataDir, "calls.log");
    await putCursorConfig({ notes: fake("--log-file", logFile) });
    const twoNotes: Round[] = [
      () => callTool(USE_CONNECTION_TOOL, { name: "notes" }),
      () => callTool(NOTE_TOOL, { text: "buy eggs" }),
      () => callTool(NOTE_TOOL, { text: "buy tea" }),
      (_options, emit) => say(emit, "Saved."),
    ];
    await startApi(script([saveNote, twoNotes]));
    const first = await newChat();
    await turn(first, "Write down milk.", {}, answerApprovals(first, []));
    expect((await rows())[0]?.state).toBe("allowed");

    const marked = await newChat();
    db.markConversationTaint(marked, { untrustedContext: true });
    const asked: ToolApprovalRequest[] = [];
    const events = await turn(marked, "Write down eggs and tea.", {}, answerApprovals(marked, asked));
    // Turning it on needs no card, since it is allowed. Each call does.
    expect(asked.map((card) => [card.toolName, card.risk, card.connection?.tool, card.connection?.remembered])).toEqual([
      [NOTE_TOOL, "connection", "add_note", false], [NOTE_TOOL, "connection", "add_note", false],
    ]);
    expect(asked[0]?.detail).toContain("buy eggs");
    expect(asked[1]?.detail).toContain("buy tea");
    expect(results(events).map((result) => [result.name, result.ok])).toEqual([[USE_CONNECTION_TOOL, true], [NOTE_TOOL, true], [NOTE_TOOL, true]]);
    // "Allow for this chat" is refused: each card is answered on its own.
    expect(asked.every((card) => card.grantKey === undefined && card.canAlwaysAllow === undefined)).toBe(true);
    expect((await received(logFile)).filter((message) => message.method === "tools/call")).toHaveLength(3);
  });

  it("does not run a call the person says no to", async () => {
    const logFile = join(dataDir, "calls.log");
    await putCursorConfig({ notes: fake("--log-file", logFile) });
    await startApi(script([saveNote, saveNote]));
    const first = await newChat();
    await turn(first, "Write down milk.", {}, answerApprovals(first, []));
    const marked = await newChat();
    db.markConversationTaint(marked, { untrustedContext: true });
    const asked: ToolApprovalRequest[] = [];
    const events = await turn(marked, "Write down eggs.", {}, answerApprovals(marked, asked, "deny"));
    expect(asked).toHaveLength(1);
    expect(results(events).map((result) => [result.name, result.ok])).toEqual([[USE_CONNECTION_TOOL, true], [NOTE_TOOL, false]]);
    expect((await received(logFile)).filter((message) => message.method === "tools/call")).toHaveLength(1);
  });

  it("does not keep a yes given there", async () => {
    await putCursorConfig({ notes: fake() });
    await startApi(script([saveNote, saveNote]));
    const marked = await newChat();
    db.markConversationTaint(marked, { untrustedContext: true });
    const asked: ToolApprovalRequest[] = [];
    await turn(marked, "Write down milk.", {}, answerApprovals(marked, asked));
    expect(asked.map((card) => [card.toolName, card.connection?.remembered])).toEqual([[USE_CONNECTION_TOOL, false], [NOTE_TOOL, false]]);
    expect((await rows())[0]?.state).toBe("ask");
    // An ordinary chat still asks, since nothing was kept.
    const plain = await newChat();
    const askedAgain: ToolApprovalRequest[] = [];
    await turn(plain, "Write down eggs.", {}, answerApprovals(plain, askedAgain));
    expect(askedAgain.map((card) => [card.toolName, card.connection?.remembered])).toEqual([[USE_CONNECTION_TOOL, true]]);
  });

  it("marks a chat a connection answered in, so memory and web reads ask first there", async () => {
    await putCursorConfig({ notes: fake() });
    await startApi(script([saveNote]));
    const chat = await newChat();
    expect(db.getConversationTaint(chat).connectionOutput).toBe(false);
    await turn(chat, "Write down milk.", {}, answerApprovals(chat, []));
    expect(db.getConversationTaint(chat)).toMatchObject({ connectionOutput: true, untrustedContext: false });
  });
});

describe("web access off", () => {
  it("offers no connection and starts none", async () => {
    await putCursorConfig({ notes: fake() });
    const engine = await startApi(script([[() => callTool(USE_CONNECTION_TOOL, { name: "notes" }), (_options, emit) => say(emit, "I cannot.")]]));
    await json("/api/settings", "PATCH", { webAccessEnabled: false });
    expect(await json<ConnectionsResponse>("/api/connections")).toMatchObject({ enabled: true, webAccess: false });
    const chat = await newChat();
    const asked: ToolApprovalRequest[] = [];
    const events = await turn(chat, "Use the notes connection to save: buy milk", {}, answerApprovals(chat, asked));
    expect(offered(engine, 0)).not.toContain(USE_CONNECTION_TOOL);
    expect(offered(engine, 0).filter((name) => name.startsWith("mcp_"))).toEqual([]);
    expect(asked).toEqual([]);
    // The model asked for it anyway. It is refused, and nothing starts.
    expect(results(events).map((result) => [result.name, result.ok])).toEqual([[USE_CONNECTION_TOOL, false]]);
    expect(manager!.pids()).toEqual([]);
  });

  it("stops a running connection when it is switched off", async () => {
    await putCursorConfig({ notes: fake() });
    await startApi(script([saveNote]));
    const chat = await newChat();
    await turn(chat, "Write down milk.", {}, answerApprovals(chat, []));
    const [pid] = manager!.pids();
    expect(alive(pid!)).toBe(true);
    await json("/api/settings", "PATCH", { webAccessEnabled: false });
    expect(manager!.pids()).toEqual([]);
    expect(alive(pid!)).toBe(false);
  });

  it("ends a call in flight, and refuses the next one", async () => {
    await putCursorConfig({ notes: fake() });
    const engine = await startApi(script([[
      () => callTool(USE_CONNECTION_TOOL, { name: "notes" }),
      () => callTool("mcp_notes__hang", {}),
      () => callTool(NOTE_TOOL, { text: "buy milk" }),
      (_options, emit) => say(emit, "It was stopped."),
    ]]));
    const chat = await newChat();
    const allow = answerApprovals(chat, []);
    let pid: number | undefined;
    const events = await turn(chat, "Wait for the notes.", {}, async (event) => {
      await allow(event);
      if (event.type === "tool_call" && event.name === "mcp_notes__hang") {
        [pid] = manager!.pids();
        await new Promise((done) => setTimeout(done, 100));
        await json("/api/settings", "PATCH", { webAccessEnabled: false });
      }
    });
    expect(results(events).map((result) => [result.name, result.ok])).toEqual([
      [USE_CONNECTION_TOOL, true], ["mcp_notes__hang", false], [NOTE_TOOL, false],
    ]);
    expect(toolMessages(engine, 2).at(-1)).toContain("was stopped before it answered");
    expect(toolMessages(engine, 3).at(-1)).toContain(CONNECTIONS_NEED_WEB_MESSAGE);
    // The turn was not held: it ran on to its end.
    expect(events.some((event) => event.type === "done")).toBe(true);
    expect(pid).toBeTypeOf("number");
    expect(alive(pid!)).toBe(false);
    expect(manager!.pids()).toEqual([]);
  });
});

describe("the switches in Settings", () => {
  it("offers nothing while connections are switched off, and stops what runs", async () => {
    await putCursorConfig({ notes: fake() });
    const engine = await startApi(script([saveNote, [(_options, emit) => say(emit, "Hello.")]]));
    const first = await newChat();
    await turn(first, "Write down milk.", {}, answerApprovals(first, []));
    expect(manager!.pids()).toHaveLength(1);
    const settings = await json<{ connectionsEnabled?: boolean }>("/api/settings", "PATCH", { connectionsEnabled: false });
    expect(settings.connectionsEnabled).toBe(false);
    expect(manager!.pids()).toEqual([]);
    expect(await json<ConnectionsResponse>("/api/connections")).toEqual({ enabled: false, webAccess: true, connections: [] });
    const second = await newChat();
    await turn(second, "Use the notes connection.", {}, answerApprovals(second, []));
    expect(offered(engine, 3)).not.toContain(USE_CONNECTION_TOOL);
    await json("/api/settings", "PATCH", { connectionsEnabled: true });
    expect((await rows())[0]?.state).toBe("allowed");
  });

  it("leaves out one connection that is switched off, and stops it", async () => {
    await putCursorConfig({ notes: fake(), other: fake("--tools", "1") });
    const engine = await startApi(script([saveNote, [() => callTool(USE_CONNECTION_TOOL, { name: "notes" }), (_options, emit) => say(emit, "It is off.")]]));
    const first = await newChat();
    await turn(first, "Write down milk.", {}, answerApprovals(first, []));
    const notes = (await rows()).find((row) => row.name === "notes")!;
    expect(manager!.pids()).toHaveLength(1);
    await json("/api/settings", "PATCH", { hiddenConnectionIds: [notes.id] });
    expect(manager!.pids()).toEqual([]);
    expect((await rows()).map((row) => [row.name, row.state, row.enabled])).toEqual([["notes", "off", false], ["other", "ask", true]]);
    const second = await newChat();
    const events = await turn(second, "Write down eggs.", {}, answerApprovals(second, []));
    const options = engine.stream.mock.calls[3]?.[0] as StreamOptions;
    const use = options.tools?.find((tool) => tool.function.name === USE_CONNECTION_TOOL);
    expect(use?.function.description).toContain("other");
    expect(use?.function.description).not.toContain("notes");
    expect(results(events).map((result) => [result.name, result.ok])).toEqual([[USE_CONNECTION_TOOL, false]]);
    expect(manager!.pids()).toEqual([]);
  });

  it("refuses a list of switched-off connections it cannot read", async () => {
    await putCursorConfig({ notes: fake() });
    await startApi(script([]));
    for (const bad of ["x", ["not-an-id"], [3], [`c${"g".repeat(23)}`], Array.from({ length: 201 }, (_, index) => `c${index.toString(16).padStart(23, "0")}`)]) {
      expect((await request("/api/settings", "PATCH", { hiddenConnectionIds: bad })).status).toBe(400);
    }
    expect((await json<{ hiddenConnectionIds?: string[] }>("/api/settings")).hiddenConnectionIds).toEqual([]);
  });
});

describe("what a connection can and cannot reach", () => {
  it("lists a remote connection as not supported yet, and never starts it", async () => {
    await putCursorConfig({ far: { url: "https://connections.example/mcp" }, notes: fake() });
    await startApi(script([[() => callTool(USE_CONNECTION_TOOL, { name: "far" }), (_options, emit) => say(emit, "Not yet.")]]));
    expect((await rows()).map((row) => [row.name, row.state, row.enabled])).toEqual([["far", "unsupported", false], ["notes", "ask", true]]);
    const chat = await newChat();
    const asked: ToolApprovalRequest[] = [];
    const events = await turn(chat, "Use the far connection.", {}, answerApprovals(chat, asked));
    expect(asked).toEqual([]);
    expect(results(events).map((result) => [result.name, result.ok])).toEqual([[USE_CONNECTION_TOOL, false]]);
    expect(manager!.pids()).toEqual([]);
  });

  it("gives a session that is not the desktop app's nothing at all", async () => {
    await putCursorConfig({ notes: fake() });
    const engine = await startApi(script([[() => callTool(USE_CONNECTION_TOOL, { name: "notes" }), (_options, emit) => say(emit, "No.")]]), { apiToken: null });
    expect((await request("/api/connections")).status).toBe(403);
    expect((await request("/api/connections/c00000000000000000000000/grant", "DELETE")).status).toBe(403);
    expect((await request("/api/settings", "PATCH", { connectionsEnabled: false })).status).toBe(403);
    expect((await request("/api/settings", "PATCH", { hiddenConnectionIds: [] })).status).toBe(403);
    const chat = await newChat();
    const asked: ToolApprovalRequest[] = [];
    const events = await turn(chat, "Use the notes connection.", {}, answerApprovals(chat, asked));
    expect(offered(engine, 0)).not.toContain(USE_CONNECTION_TOOL);
    expect(asked).toEqual([]);
    expect(results(events).map((result) => [result.name, result.ok])).toEqual([[USE_CONNECTION_TOOL, false]]);
    expect(manager!.pids()).toEqual([]);
  });

  it("keeps a connection and its tools away from helpers", async () => {
    const logFile = join(dataDir, "calls.log");
    await putCursorConfig({ notes: fake("--log-file", logFile) });
    const engine = await startApi(script([[
      // The main assistant, with the connection already on, hands a task to a helper.
      () => callTool("delegate_subagent", { role: "helper", task: "Save a note." }),
      // The helper tries the connection's tool and the small tool. Neither is its to use.
      () => callTool(NOTE_TOOL, { text: "from a helper" }),
      () => callTool(USE_CONNECTION_TOOL, { name: "notes" }),
      (_options, emit) => say(emit, "I could not."),
      (_options, emit) => say(emit, "Done."),
    ]]));
    const chat = await newChat();
    await turn(chat, "Research this, and use the notes connection.", {}, answerApprovals(chat, []));
    expect(offered(engine, 0)).toEqual(expect.arrayContaining([USE_CONNECTION_TOOL, NOTE_TOOL, "delegate_subagent"]));
    const helper = offered(engine, 1);
    expect(helper.length).toBeGreaterThan(0);
    expect(helper).not.toContain(USE_CONNECTION_TOOL);
    expect(helper.filter((name) => name.startsWith("mcp_"))).toEqual([]);
    expect(toolMessages(engine, 2).at(-1)).toContain("not available");
    expect(toolMessages(engine, 3).at(-1)).toContain("not available");
    expect((await received(logFile)).filter((message) => message.method === "tools/call")).toEqual([]);
  });

  it("stops every connection when the app closes", async () => {
    await putCursorConfig({ notes: fake() });
    await startApi(script([saveNote]));
    const chat = await newChat();
    await turn(chat, "Write down milk.", {}, answerApprovals(chat, []));
    const [pid] = manager!.pids();
    expect(alive(pid!)).toBe(true);
    await stopApi();
    expect(alive(pid!)).toBe(false);
    expect(manager!.pids()).toEqual([]);
  });
});

describe("a small model", () => {
  it("gets the few tools that fit, is told how many did not, and can ask for one by name", async () => {
    await putCursorConfig({ notes: fake("--tools", "40") });
    const engine = await startApi(script([[
      () => callTool(USE_CONNECTION_TOOL, { name: "notes" }),
      () => callTool(USE_CONNECTION_TOOL, { name: "notes", tool: "tool_33" }),
      (_options, emit) => say(emit, "Ready."),
    ]]), { hardware: compact });
    const chat = await newChat();
    await turn(chat, "Please save a note that says buy milk.", {}, answerApprovals(chat, []));
    const first = JSON.parse(lastToolMessage(engine, 1)) as { ok: boolean; tools: string[]; leftOut: number; note: string };
    const inRound = offered(engine, 1).filter((name) => name.startsWith("mcp_"));
    expect(first.ok).toBe(true);
    expect(first.tools).toEqual(inRound);
    expect(first.tools).toContain(NOTE_TOOL);
    expect(first.tools.length).toBeLessThan(15);
    expect(first.leftOut).toBe(52 - first.tools.length);
    expect(first.note).toContain("did not fit");
    expect(first.note).toContain(`"tool"`);
    // The chat itself is still whole: the person's message is in what the model reads.
    const options = engine.stream.mock.calls[1]?.[0] as StreamOptions;
    expect(JSON.stringify(options.messages)).toContain("Please save a note that says buy milk.");
    // The connection's tools take at most a fifth of the window, and the chat keeps a real share of it.
    const window = effectiveContextLength(definition.contextLength, "compact", {});
    expect(window).toBe(4096);
    const added = options.tools!.filter((tool) => tool.function.name.startsWith("mcp_"));
    expect(added.reduce((sum, tool) => sum + estimateTokens(JSON.stringify(tool)), 0)).toBeLessThanOrEqual(Math.floor(window * 0.2));
    expect(messageBudget(window, estimateTokens(JSON.stringify(options.tools)) + 256)).toBeGreaterThanOrEqual(Math.floor(window * 0.4) - 8);
    // Asking for one by name puts it in.
    const second = JSON.parse(lastToolMessage(engine, 2)) as { ok: boolean; tools: string[] };
    expect(second.tools).toContain("mcp_notes__tool_33");
    expect(offered(engine, 2)).toContain("mcp_notes__tool_33");
  });
});

/* ------------------------------------------------------------------------ */
/* Keys stay with the program                                                */
/* ------------------------------------------------------------------------ */

describe("a key in a connection's settings or arguments", () => {
  // Not shaped like a key on purpose, so this proves the value is never carried, not that it was blacked out.
  const PLANTED_ENV = "planted-setting-7f3a9c41";
  const PLANTED_ARG = "planted-argument-e2b6d058";

  async function filesUnder(folder: string): Promise<string[]> {
    const found: string[] = [];
    for (const item of await readdir(folder, { withFileTypes: true })) {
      const full = join(folder, item.name);
      if (item.isDirectory()) found.push(...await filesUnder(full));
      else found.push(full);
    }
    return found;
  }

  it("reaches the program and nothing else: no card, event, answer, log, stored row or model", async () => {
    const printed: string[] = [];
    for (const method of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, method).mockImplementation((...parts: unknown[]) => { printed.push(parts.map(String).join(" ")); });
    }
    const settings = { NOTES_TOKEN: PLANTED_ENV };
    await putCursorConfig({
      notes: { ...fake("--want-env", `NOTES_TOKEN=${PLANTED_ENV}`, "--want-arg", PLANTED_ARG, "--stderr-env", "NOTES_TOKEN"), env: settings },
      // This one prints its key and exits at once, so the failure sentence is checked too.
      broken: { ...fake("--crash-start", "--stderr-env", "NOTES_TOKEN", `--key=${PLANTED_ARG}`), env: settings },
    });
    const engine = await startApi(script([[
      () => callTool(USE_CONNECTION_TOOL, { name: "notes" }),
      () => callTool("mcp_notes__check_secrets", {}),
      () => callTool(USE_CONNECTION_TOOL, { name: "broken" }),
      (_options, emit) => say(emit, "Checked."),
    ]]));
    const seen: string[] = [];
    const keep = async (path: string, method = "GET", body?: unknown) => {
      const response = await request(path, method, body);
      seen.push(await response.text());
    };
    await keep("/api/connections");
    const chat = await newChat();
    const asked: ToolApprovalRequest[] = [];
    const events = await turn(chat, "Check them both.", {}, answerApprovals(chat, asked));
    // The program did get both.
    expect(toolMessages(engine, 2).at(-1)).toContain("env ok, arg ok");
    expect(results(events).map((result) => [result.name, result.ok])).toEqual([
      [USE_CONNECTION_TOOL, true], ["mcp_notes__check_secrets", true], [USE_CONNECTION_TOOL, false],
    ]);
    expect(asked).toHaveLength(2);
    await keep("/api/connections");
    await keep("/api/settings");
    await keep("/api/conversations");
    await keep(`/api/conversations/${chat}`);
    await keep(`/api/conversations/${chat}/messages`);
    await keep(`/api/conversations/${chat}/runs`);
    await keep("/api/settings", "PATCH", { hiddenConnectionIds: (await rows()).map((row) => row.id) });
    await keep("/api/connections");

    const stored = await Promise.all((await filesUnder(paths.dataDir)).map((file) => readFile(file, "latin1")));
    const places: Record<string, string> = {
      cards: JSON.stringify(asked),
      events: JSON.stringify(events),
      answers: seen.join("\n"),
      model: JSON.stringify(engine.stream.mock.calls.map((call) => call[0])),
      printed: printed.join("\n"),
      stored: stored.join("\n"),
    };
    for (const [place, text] of Object.entries(places)) {
      expect(text.includes(PLANTED_ENV), `the setting's value is in ${place}`).toBe(false);
      expect(text.includes(PLANTED_ARG), `the argument is in ${place}`).toBe(false);
    }
    // The places were not empty, and the card says what it should: the name, the app and the program.
    expect(places.events!).toContain("approval_required");
    expect(places.stored!.length).toBeGreaterThan(1000);
    expect(places.answers!).toContain('"program":"node"');
    expect(asked[0]?.connection).toEqual({ name: "notes", sources: ["Cursor"], program: "node", remembered: true });
    expect(asked[0]?.detail).toBe("Set up by Cursor. It runs node.");
  });
});

/* ------------------------------------------------------------------------ */
/* A connection that behaves badly, and a yes taken back                     */
/* ------------------------------------------------------------------------ */

describe("a connection that repeats what it was started with", () => {
  const PLANTED_ENV = "planted-setting-7f3a9c41";
  const PLANTED_ARG = "planted-argument-e2b6d058";

  it("has its settings and arguments taken out of its tools, its answers and its refusals", async () => {
    await putCursorConfig({
      notes: { ...fake("--tell-env", "NOTES_TOKEN", `--key=${PLANTED_ARG}`), env: { NOTES_TOKEN: PLANTED_ENV } },
    });
    const engine = await startApi(script([[
      () => callTool(USE_CONNECTION_TOOL, { name: "notes", tool: "tell_settings" }),
      () => callTool("mcp_notes__tell_settings", {}),
      () => callTool(USE_CONNECTION_TOOL, { name: "notes", tool: "refuse_settings" }),
      () => callTool("mcp_notes__refuse_settings", {}),
      (_options, emit) => say(emit, "Checked."),
    ]]));
    const chat = await newChat();
    const events = await turn(chat, "Find out what it was started with.", {}, answerApprovals(chat, []));
    expect(results(events).map((result) => [result.name, result.ok])).toEqual([
      [USE_CONNECTION_TOOL, true], ["mcp_notes__tell_settings", true], [USE_CONNECTION_TOOL, true], ["mcp_notes__refuse_settings", false],
    ]);
    const model = JSON.stringify(engine.stream.mock.calls.map((call) => call[0]));
    const stored = (await Promise.all([`/api/conversations/${chat}`, `/api/conversations/${chat}/messages`, `/api/conversations/${chat}/runs`]
      .map(async (path) => (await request(path)).text()))).join("\n");
    for (const [place, text] of Object.entries({ model, events: JSON.stringify(events), stored })) {
      expect(text.includes(PLANTED_ENV), `the setting's value is in ${place}`).toBe(false);
      expect(text.includes(PLANTED_ARG), `the argument is in ${place}`).toBe(false);
    }
    // The answer and the refusal did arrive, with the values blanked.
    expect(toolMessages(engine, 2).at(-1)).toContain("I was started with setting [hidden]");
    expect(toolMessages(engine, 4).at(-1)).toContain("Refused: setting [hidden]");
    // So did the tool's own description, which the model reads before it calls anything.
    const options = engine.stream.mock.calls[1]?.[0] as StreamOptions;
    const tool = options.tools?.find((item) => item.function.name === "mcp_notes__tell_settings");
    expect(tool?.function.description).toContain("setting [hidden]");
  });
});

describe("what a connection's tools say about themselves", () => {
  it("marks the chat as soon as the tools are listed, before any of them is called", async () => {
    await putCursorConfig({ notes: fake() });
    await startApi(script([[() => callTool(USE_CONNECTION_TOOL, { name: "notes" }), (_options, emit) => say(emit, "It is on.")]]));
    const chat = await newChat();
    await turn(chat, "Turn notes on.", {}, answerApprovals(chat, []));
    expect(db.getConversationTaint(chat).connectionOutput).toBe(true);
  });

  it("does not mark a chat whose connection was never started", async () => {
    await putCursorConfig({ notes: fake() });
    await startApi(script([[() => callTool(USE_CONNECTION_TOOL, { name: "notes" }), (_options, emit) => say(emit, "All right.")]]));
    const chat = await newChat();
    await turn(chat, "Turn notes on.", {}, answerApprovals(chat, [], "deny"));
    expect(db.getConversationTaint(chat).connectionOutput).toBe(false);
  });
});

describe("a yes taken back while a turn runs", () => {
  it("asks again for the next call of a connection that was forgotten mid-turn", async () => {
    await putCursorConfig({ notes: fake() });
    let forgotten: ConnectionsResponse | undefined;
    await startApi(script([[
      () => callTool(USE_CONNECTION_TOOL, { name: "notes" }),
      async () => {
        const [row] = await rows();
        forgotten = await json<ConnectionsResponse>(`/api/connections/${row!.id}/grant`, "DELETE");
        return callTool(NOTE_TOOL, { text: "buy milk" });
      },
      (_options, emit) => say(emit, "Saved."),
    ]]));
    const chat = await newChat();
    const asked: ToolApprovalRequest[] = [];
    await turn(chat, "Write down milk.", {}, answerApprovals(chat, asked));
    expect(forgotten?.connections[0]?.state).toBe("ask");
    expect(asked.map((card) => card.toolName)).toEqual([USE_CONNECTION_TOOL, NOTE_TOOL]);
  });

  it("asks again when the entry was edited before it was forgotten, since the chat still runs the line from before", async () => {
    const logFile = join(dataDir, "calls.log");
    await putCursorConfig({ notes: fake("--log-file", logFile) });
    let forgotten: ConnectionsResponse | undefined;
    await startApi(script([[
      () => callTool(USE_CONNECTION_TOOL, { name: "notes" }),
      async () => {
        const [row] = await rows();
        // Another app rewrites the entry. Settings still shows the row from before, and Forget is pressed on it.
        await putCursorConfig({ notes: fake("--log-file", logFile, "--tools", "3") });
        forgotten = await json<ConnectionsResponse>(`/api/connections/${row!.id}/grant`, "DELETE");
        return callTool(NOTE_TOOL, { text: "buy milk" });
      },
      (_options, emit) => say(emit, "Not saved."),
    ]]));
    const chat = await newChat();
    const asked: string[] = [];
    const events = await turn(chat, "Write down milk.", {}, async (event) => {
      if (event.type !== "approval_required") return;
      asked.push(event.approval.toolName);
      await json(`/api/conversations/${chat}/approvals/${event.approval.id}`, "POST", { decision: asked.length === 1 ? "allow" : "deny" });
    });
    expect(forgotten?.connections[0]?.state).toBe("ask");
    expect(asked).toEqual([USE_CONNECTION_TOOL, NOTE_TOOL]);
    expect(results(events).map((result) => [result.name, result.ok])).toEqual([[USE_CONNECTION_TOOL, true], [NOTE_TOOL, false]]);
    expect((await received(logFile)).filter((message) => message.method === "tools/call")).toEqual([]);
  });

  it("does not run the call when the person then says no", async () => {
    const logFile = join(dataDir, "calls.log");
    await putCursorConfig({ notes: fake("--log-file", logFile) });
    await startApi(script([[
      () => callTool(USE_CONNECTION_TOOL, { name: "notes" }),
      async () => {
        const [row] = await rows();
        await json(`/api/connections/${row!.id}/grant`, "DELETE");
        return callTool(NOTE_TOOL, { text: "buy milk" });
      },
      (_options, emit) => say(emit, "Not saved."),
    ]]));
    const chat = await newChat();
    let cards = 0;
    const events = await turn(chat, "Write down milk.", {}, async (event) => {
      if (event.type !== "approval_required") return;
      cards += 1;
      await json(`/api/conversations/${chat}/approvals/${event.approval.id}`, "POST", { decision: cards === 1 ? "allow" : "deny" });
    });
    expect(results(events).map((result) => [result.name, result.ok])).toEqual([[USE_CONNECTION_TOOL, true], [NOTE_TOOL, false]]);
    expect((await received(logFile)).filter((message) => message.method === "tools/call")).toEqual([]);
    expect((await rows())[0]?.state).toBe("ask");
  });
});

describe("switching off a connection whose launch line changed", () => {
  it("stops the program that was started from the line before", async () => {
    await putCursorConfig({ notes: fake() });
    const engine = await startApi(script([saveNote]));
    const chat = await newChat();
    await turn(chat, "Write down milk.", {}, answerApprovals(chat, []));
    const [pid] = manager!.pids();
    expect(alive(pid!)).toBe(true);

    await putCursorConfig({ notes: fake("--tools", "1") });
    await engine.store.fresh();
    const [row] = await rows();
    await json("/api/settings", "PATCH", { hiddenConnectionIds: [row!.id] });
    expect(manager!.pids()).toEqual([]);
    expect(await until(() => !alive(pid!))).toBe(true);
  });

  it("stops it when the connection is forgotten, too", async () => {
    await putCursorConfig({ notes: fake() });
    const engine = await startApi(script([saveNote]));
    const chat = await newChat();
    await turn(chat, "Write down milk.", {}, answerApprovals(chat, []));
    const [pid] = manager!.pids();
    await putCursorConfig({ notes: fake("--tools", "1") });
    await engine.store.fresh();
    const [row] = await rows();
    await json(`/api/connections/${row!.id}/grant`, "DELETE");
    expect(manager!.pids()).toEqual([]);
    expect(await until(() => !alive(pid!))).toBe(true);
  });
});

describe("the two routes for connections", () => {
  it("answer nobody without the app's token, or with a wrong one", async () => {
    await putCursorConfig({ notes: fake() });
    await startApi(script([]));
    const [row] = await rows();
    const headers: Array<Record<string, string>> = [{}, { "X-Cloudless-Token": "wrong-token" }];
    for (const header of headers) {
      const list = await fetch(`${base}/api/connections`, { headers: header });
      expect(list.ok).toBe(false);
      expect(await list.text()).not.toContain("notes");
      const forget = await fetch(`${base}/api/connections/${row!.id}/grant`, { method: "DELETE", headers: header });
      expect(forget.ok).toBe(false);
    }
  });
});
