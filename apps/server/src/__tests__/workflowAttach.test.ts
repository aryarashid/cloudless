import { EventEmitter } from "node:events";
import net from "node:net";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FOUND_WORKFLOW_IN_USE_NOTE, FOUND_WORKFLOW_NOT_USED_BECAUSE, FOUND_WORKFLOW_REASONS, FOUND_WORKFLOW_USED_EARLIER_NOTE, USE_WORKFLOW_STEP,
  type ChatStreamEvent, type HardwareProfile, type ModelState, type RunRecord, type SavedWorkflow, type SetupStatus,
  type ToolApprovalRequest,
} from "@cloudless/shared";
import type { ILlamaRuntime, IModelManager, ISetupOrchestrator, StreamCompletionOptions, StreamCompletionResult } from "../engineTypes.js";
import { ensureCloudlessDirs, resolveCloudlessPaths } from "../paths.js";
import { createApiServer } from "../routes/api.js";
import {
  estimateTokens, messageBudget, messageTokenCost, renderWorkSoFar, runSubagent, SUMMARIZER_SYSTEM_PROMPT, SUMMARY_HEADER,
  type OrchestratorDeps,
} from "../runtime/agentOrchestrator.js";
import { classifyCommandRisk, executeAgentTool, type ToolExecutionContext } from "../runtime/agentTools.js";
import { FoundWorkflowStore, workflowScanRoots } from "../runtime/foundWorkflows.js";
import { pickWorkflow } from "../runtime/workflowPicker.js";
import { RunRecorder, runHoldsWork, sanitizeRunRecord, type RunStore } from "../runtime/runRecorder.js";
import { CloudlessDatabase } from "../storage/database.js";

/* ------------------------------------------------------------------------ */
/* A fake engine and a started API, as in v23Agent.test.ts                   */
/* ------------------------------------------------------------------------ */

const standard: HardwareProfile = {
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
  return {
    engine: "llama", loadMs: null, promptTokensPerSecond: null,
    content: text, reasoning: null, reasoningDurationMs: null, tokensPerSecond: 20, aborted: false,
  };
}

/** Streams a reply the way an engine does, then ends the round. */
function say(emit: Emit, text: string): Completion {
  emit({ type: "content", delta: text });
  return answer(text);
}

function callTool(name: string, args: Record<string, unknown>, id = `call_${name}`): Completion {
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
let base: string;
let token: string | undefined;

beforeEach(async () => {
  token = undefined;
  dataDir = await realpath(await mkdtemp(join(tmpdir(), "cloudless-attach-")));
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

const TOKEN = "attach-token";

/** Starts the API. Pass `TOKEN` for a signed-in desktop session, and a store for found workflows. */
async function startApi(
  round: Round, apiToken?: string,
  deps: Partial<Parameters<typeof createApiServer>[0]> = {},
) {
  const hardware = deps.hardware ?? standard;
  const engine = fakeEngine(dataDir, hardware, round);
  token = apiToken;
  const api = createApiServer({ db, paths, hardware, ...engine, ...(apiToken ? { apiToken } : {}), ...deps });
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

/** Reads a chat stream, calling `onEvent` as each event arrives. */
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

/** Sends one message and reads the whole turn. */
async function turn(
  conversationId: string, content: string, extra: Record<string, unknown> = {},
  onEvent?: (event: ChatStreamEvent) => void | Promise<void>,
) {
  return streamChat(await request(`/api/conversations/${conversationId}/messages`, "POST", { content, ...extra }), onEvent);
}

async function activity(conversationId: string): Promise<RunRecord[]> {
  return (await json<{ runs: RunRecord[] }>(`/api/conversations/${conversationId}/activity`)).runs;
}

/** Links a small project folder to a chat. Needs a signed-in session. */
async function linkedProject(conversationId: string) {
  const repo = join(dataDir, "project");
  await mkdir(join(repo, "src"), { recursive: true });
  await writeFile(join(repo, "package.json"), JSON.stringify({ name: "fixture", scripts: { test: "vitest run" } }));
  await writeFile(join(repo, "src", "app.ts"), "export const answer = 41;\n");
  await json(`/api/conversations/${conversationId}/workspace`, "POST", { path: repo });
  return repo;
}

type ToolCallEvent = Extract<ChatStreamEvent, { type: "tool_call" }>;
type ToolResultEvent = Extract<ChatStreamEvent, { type: "tool_result" }>;

/** The workflow steps a turn sent: each call event with its result. */
function workflowSteps(events: readonly ChatStreamEvent[]) {
  const calls = events.filter((event): event is ToolCallEvent => event.type === "tool_call" && event.name === USE_WORKFLOW_STEP);
  return calls.map((call) => ({
    call,
    result: events.find((event): event is ToolResultEvent => event.type === "tool_result" && event.id === call.id),
  }));
}

/** The system prompt the engine got on its nth call. */
function systemPrompt(engine: { stream: { mock: { calls: unknown[][] } } }, call = 0): string {
  const options = engine.stream.mock.calls[call]?.[0] as StreamOptions | undefined;
  const content = options?.messages[0]?.content;
  return typeof content === "string" ? content : "";
}

/* ------------------------------------------------------------------------ */
/* Workflows found on this computer, in the test's own home folder          */
/* ------------------------------------------------------------------------ */

function workflowText(name: string, description: string, body: string, extra: string[] = []): string {
  return ["---", `name: ${name}`, `description: ${description}`, ...extra, "---", "", body, ""].join("\n");
}

/** Writes one workflow into the folder AI apps share, and returns its file. */
async function putFound(name: string, text: string): Promise<string> {
  const folder = join(home, ".agents", "skills", name);
  await mkdir(folder, { recursive: true });
  const file = join(folder, "SKILL.md");
  await writeFile(file, text);
  return file;
}

const ROASTING_STEPS = "1. Restate the plan in one line.\n2. List the three weakest points.";
const ROASTING = workflowText(
  "roasting", "Pick a plan apart to find its weak points. Use when the user says 'roast'.", `# Roasting\n\n${ROASTING_STEPS}`,
);
const ROAST_MESSAGE = "Roast my plan to move the team to a four-day week";

/** A store on the test's home folder, with its first look finished. */
async function foundStore(enabled: () => boolean = () => true): Promise<FoundWorkflowStore> {
  const store = new FoundWorkflowStore({ home, enabled, folders: () => [] });
  await store.fresh();
  return store;
}

/* ------------------------------------------------------------------------ */
/* The step in the run record                                               */
/* ------------------------------------------------------------------------ */

describe("the workflow step is not a tool call", () => {
  const baseRun = (): RunRecord => ({
    id: "run-1", conversationId: "c1", userMessageId: "u1", messageId: null, status: "running", surface: "chat",
    startedAt: 1, updatedAt: 1, rounds: 0, tools: [], toolCount: 0, plan: [], subagents: [], compaction: null,
    memoryEvents: [], files: [], lastCheck: null,
  });
  const label = "Following a workflow found on this computer: Roasting";

  it("stays in the step list and out of the count while the turn runs", () => {
    let saved: Partial<RunRecord> = {};
    const store: RunStore = { updateRun: (_id, patch) => { saved = patch; return undefined; } };
    const recorder = new RunRecorder(store, baseRun(), { flushIntervalMs: 0 });
    recorder.onEvent({ type: "tool_call", id: "wf-1", name: USE_WORKFLOW_STEP, label, workflow: { title: "Roasting", kind: "found", source: "shared" } });
    recorder.onEvent({ type: "tool_result", id: "wf-1", name: USE_WORKFLOW_STEP, label, ok: true });
    expect(recorder.snapshot().toolCount).toBe(0);
    recorder.onEvent({ type: "tool_call", id: "t-1", name: "web_search", label: "Searching the web" });
    recorder.finish("done");
    expect(saved.tools?.map((tool) => tool.name)).toEqual([USE_WORKFLOW_STEP, "web_search"]);
    expect(saved.toolCount).toBe(1);
  });

  it("is not counted when a stored run is read back", () => {
    const step = { id: "wf-1", name: USE_WORKFLOW_STEP, label, startedAt: 1, endedAt: 2, ok: true, workflow: { title: "Roasting", kind: "found" as const, source: "shared" as const } };
    const search = { id: "t-1", name: "web_search", label: "Searching the web", startedAt: 3 };
    // A record whose count was lost is rebuilt from its list.
    expect(sanitizeRunRecord({ ...baseRun(), tools: [step], toolCount: 0 }).toolCount).toBe(0);
    expect(sanitizeRunRecord({ ...baseRun(), tools: [step, search], toolCount: 0 }).toolCount).toBe(1);
    // A stored count that is higher than the list still wins, as before.
    expect(sanitizeRunRecord({ ...baseRun(), tools: [step, search], toolCount: 7 }).toolCount).toBe(7);

    // A stopped plain reply that only followed a workflow holds no work for the next turn.
    const stopped = sanitizeRunRecord({ ...baseRun(), status: "stopped", rounds: 1, tools: [step], toolCount: 0 });
    expect(stopped.tools.map((tool) => tool.name)).toEqual([USE_WORKFLOW_STEP]);
    expect(runHoldsWork(stopped)).toBe(false);
    expect(renderWorkSoFar(stopped)).toBe("");
  });
});

describe("a step the model asks for by that name", () => {
  it("is refused without a step in the stream or in the run", async () => {
    const engine = await startApi((_options, emit, index) =>
      index === 0 ? callTool(USE_WORKFLOW_STEP, { title: "Roasting", kind: "found" }) : say(emit, "Done."));
    const chat = db.createConversation(modelId);
    const events = await turn(chat.id, "Hello there");

    expect(events.some((event) => (event.type === "tool_call" || event.type === "tool_result") && event.name === USE_WORKFLOW_STEP)).toBe(false);
    // The model still gets an answer to its call, so the turn goes on.
    const second = engine.stream.mock.calls[1]?.[0].messages ?? [];
    const reply = second.find((message) => message.role === "tool");
    expect(reply).toMatchObject({ tool_call_id: `call_${USE_WORKFLOW_STEP}`, name: USE_WORKFLOW_STEP });
    expect(String(reply?.content)).toContain('"ok":false');
    expect(events.find((event) => event.type === "done")).toMatchObject({ message: { content: "Done." } });

    const [run] = await activity(chat.id);
    expect(run).toMatchObject({ status: "done", toolCount: 0, tools: [] });
  });
});

/* ------------------------------------------------------------------------ */
/* load_workflow for steps that are already in the prompt                   */
/* ------------------------------------------------------------------------ */

const WEEKLY_STEPS = "1. List what shipped this week.\n2. List what slipped and why.\n3. End with next week's one goal.";

describe("load_workflow for a saved workflow that is already in the prompt", () => {
  const workflows: SavedWorkflow[] = [
    { id: "wf_1", name: "Weekly update", description: "The Friday note", instructions: WEEKLY_STEPS, createdAt: 1, updatedAt: 1 },
    { id: "wf_2", name: "Bug triage", description: "", instructions: "Label P0 to P3.", createdAt: 2, updatedAt: 2 },
  ];
  const context = (attachedSavedWorkflow?: string): ToolExecutionContext => ({
    caps: { imageAvailable: false, webAccessEnabled: false, workspacePath: null, workflowsAvailable: true },
    signal: new AbortController().signal,
    generatedImages: [],
    findWorkflow: (name) => workflows.find((workflow) => workflow.name.toLowerCase() === name.toLowerCase()),
    listWorkflowNames: () => workflows.map((workflow) => workflow.name),
    listWorkflows: () => workflows,
    ...(attachedSavedWorkflow ? { attachedSavedWorkflow } : {}),
  });
  const load = (ctx: ToolExecutionContext, args: Record<string, unknown>) =>
    executeAgentTool({ id: "call_1", name: "load_workflow", arguments: JSON.stringify(args) }, ctx);

  it("answers with a short note in place of the steps", async () => {
    const ctx = context("Weekly update");
    for (const args of [{ name: "weekly UPDATE" }, { name: "Weekly update", offset: 0 }, { query: "friday" }]) {
      const outcome = await load(ctx, args);
      expect(outcome.ok, JSON.stringify(args)).toBe(true);
      expect(outcome.summary).toBe("Weekly update");
      expect(outcome.content).not.toContain("List what shipped");
      expect(JSON.parse(outcome.content)).toEqual({
        ok: true, name: "Weekly update",
        note: "These steps are already loaded above, under [Your saved steps: Weekly update]. Follow them from there. Do not load them again.",
      });
    }
  });

  it("still reads on from an offset, and still loads any other workflow", async () => {
    const ctx = context("Weekly update");
    const later = JSON.parse((await load(ctx, { name: "Weekly update", offset: 31 })).content) as { instructions: string; offset: number };
    expect(later).toMatchObject({ offset: 31, instructions: WEEKLY_STEPS.slice(31) });
    expect((await load(ctx, { name: "Bug triage" })).content).toContain("Label P0 to P3.");
  });

  it("loads the steps as before when nothing is attached", async () => {
    const outcome = await load(context(), { name: "Weekly update" });
    expect(JSON.parse(outcome.content)).toEqual({ ok: true, name: "Weekly update", description: "The Friday note", instructions: WEEKLY_STEPS });
  });

  it("gives a helper the steps in full: its own prompt starts fresh and holds no card", async () => {
    const sent: StreamCompletionOptions[] = [];
    const ctx = context("Weekly update");
    const deps: OrchestratorDeps = {
      runtime: {
        streamChatCompletion: async (options: StreamCompletionOptions): Promise<StreamCompletionResult> => {
          sent.push(options);
          const base = {
            engine: "llama" as const, loadMs: null, promptTokensPerSecond: null, reasoning: null, reasoningDurationMs: null,
            tokensPerSecond: 1, aborted: false, finishReason: "stop" as const,
          };
          if (sent.length > 1) return { ...base, content: "Report." };
          return { ...base, content: "", toolCalls: [{ id: "call_1", name: "load_workflow", arguments: JSON.stringify({ name: "Weekly update" }) }] };
        },
      },
      useRuntime: (run) => run(),
      resolveModel: () => ({ modelId: "m", modelPath: "/m", contextLength: 8192, modelName: "M", tier: "balanced" }),
      activeModelId: () => "m",
      parentModelId: "m",
      caps: ctx.caps,
      toolContext: ctx,
      emit: () => {},
    };
    const outcome = await runSubagent({ role: "writer", task: "Write this week's update with the Weekly update workflow." }, deps);
    expect(outcome).toMatchObject({ ok: true, toolCalls: 1 });
    // The helper's prompt holds no card for the note to point at.
    expect(JSON.stringify(sent[0]?.messages)).not.toContain("Your saved steps");
    const loaded = sent[1]?.messages.find((message) => message.role === "tool");
    expect(JSON.parse(String(loaded?.content))).toEqual({
      ok: true, name: "Weekly update", description: "The Friday note", instructions: WEEKLY_STEPS,
    });
    // The parent chat's own calls still get the note.
    expect((await load(ctx, { name: "Weekly update" })).content).toContain("already loaded above");
  });
});

/* ------------------------------------------------------------------------ */
/* A turn with nothing attached                                             */
/* ------------------------------------------------------------------------ */

const CHICKEN_MESSAGE = "How long should I roast a chicken?";

/** What the engine was sent on its nth call: every message and the tool list, as text. */
function sentToEngine(engine: { stream: { mock: { calls: unknown[][] } } }, call = 0): { messages: string; tools: string } {
  const options = engine.stream.mock.calls[call]?.[0] as StreamOptions | undefined;
  return { messages: JSON.stringify(options?.messages ?? null), tools: JSON.stringify(options?.tools ?? null) };
}

describe("a turn with no workflow attached", () => {
  it("sends the same prompt and the same tools whether or not workflows were found", async () => {
    // A signed-in session with no store at all, as before found workflows existed.
    const plain = await startApi((_options, emit) => say(emit, "About an hour and a half."), TOKEN);
    const first = db.createConversation(modelId);
    const plainEvents = await turn(first.id, CHICKEN_MESSAGE);
    const before = sentToEngine(plain);
    await stopApi();

    await putFound("roasting", ROASTING);
    const store = await foundStore();
    expect(store.current().workflows.map((workflow) => workflow.name)).toEqual(["roasting"]);
    const withFound = await startApi((_options, emit) => say(emit, "About an hour and a half."), TOKEN, { foundWorkflows: store });
    const second = db.createConversation(modelId);
    const events = await turn(second.id, CHICKEN_MESSAGE);
    const after = sentToEngine(withFound);

    expect(before.messages).toContain(CHICKEN_MESSAGE);
    expect(after.messages).toBe(before.messages);
    expect(after.tools).toBe(before.tools);
    expect(workflowSteps(events)).toEqual([]);
    expect(events.map((event) => event.type)).toEqual(plainEvents.map((event) => event.type));
    expect(db.getAttachedWorkflowState(second.id)).toEqual({ attached: null, removedIds: [] });
    expect(db.getConversationTaint(second.id).untrustedContext).toBe(false);
    expect(db.getConversation(second.id)?.foundWorkflowUsed).toBeFalsy();
  });
});

/* ------------------------------------------------------------------------ */
/* The person's own saved workflow                                          */
/* ------------------------------------------------------------------------ */

const WEEKLY_MESSAGE = "Write the weekly update for the design team";
const WEEKLY_LABEL = "Following your saved steps: Weekly update";

function saveWeekly() {
  return db.createWorkflow({ name: "Weekly update", description: "The Friday note", instructions: WEEKLY_STEPS });
}

describe("a saved workflow named in the message", () => {
  it("puts its steps in the prompt, sends one step and does not mark the chat", async () => {
    saveWeekly();
    // No token: saved workflows work in every session.
    const engine = await startApi((_options, emit) => say(emit, "Here is the update."));
    const chat = db.createConversation(modelId);
    const events = await turn(chat.id, WEEKLY_MESSAGE);

    const prompt = systemPrompt(engine);
    expect(prompt).toContain("[Your saved steps: Weekly update]");
    expect(prompt).toContain(`<saved_steps>\n${WEEKLY_STEPS}\n</saved_steps>`);
    expect(prompt).toContain("The message below decides what to do. Use these steps only if it asks for this.");
    expect(prompt).not.toContain("found_workflow");

    const steps = workflowSteps(events);
    expect(steps).toHaveLength(1);
    expect(steps[0]!.call).toMatchObject({ label: WEEKLY_LABEL, workflow: { title: "Weekly update", kind: "saved" } });
    expect(steps[0]!.call.workflow).toEqual({ title: "Weekly update", kind: "saved" });
    expect(steps[0]!.result).toMatchObject({ name: USE_WORKFLOW_STEP, label: WEEKLY_LABEL, ok: true });
    // The step comes from the server, once the turn has a run and before the model writes.
    const order = events.map((event) => event.type);
    expect(order.indexOf("run_started")).toBeLessThan(events.indexOf(steps[0]!.call));
    expect(events.indexOf(steps[0]!.result!)).toBeLessThan(order.indexOf("content_delta"));

    expect(db.getConversationTaint(chat.id)).toEqual({ untrustedContext: false, pastChatsAccessed: false, connectionOutput: false, localFilesRead: false });
    const conversation = (await json<{ conversation: { foundWorkflowUsed?: boolean } }>(`/api/conversations/${chat.id}`)).conversation;
    expect(conversation.foundWorkflowUsed).toBeFalsy();

    // The saved run names the workflow and holds none of its text.
    const [run] = await activity(chat.id);
    expect(run).toMatchObject({ status: "done", toolCount: 0 });
    expect(run!.tools).toHaveLength(1);
    expect(run!.tools[0]).toMatchObject({ name: USE_WORKFLOW_STEP, label: WEEKLY_LABEL, ok: true, workflow: { title: "Weekly update", kind: "saved" } });
    expect(JSON.stringify(run)).not.toContain("List what shipped");
  });

  it("does not attach on a message that only shares words with it", async () => {
    saveWeekly();
    const engine = await startApi((_options, emit) => say(emit, "Sure."));
    const chat = db.createConversation(modelId);
    const events = await turn(chat.id, "Give me an update on the weekly numbers for the design team");
    expect(systemPrompt(engine)).not.toContain("[Your saved steps:");
    expect(workflowSteps(events)).toEqual([]);
  });

  it("answers load_workflow for the attached steps with the note, and lists it as its own step", async () => {
    saveWeekly();
    const engine = await startApi((_options, emit, index) =>
      index === 0 ? callTool("load_workflow", { name: "Weekly update" }) : say(emit, "Here is the update."));
    const chat = db.createConversation(modelId);
    const events = await turn(chat.id, WEEKLY_MESSAGE);

    const toolReply = (engine.stream.mock.calls[1]?.[0].messages ?? []).find((message) => message.role === "tool");
    expect(JSON.parse(String(toolReply?.content))).toEqual({
      ok: true, name: "Weekly update",
      note: "These steps are already loaded above, under [Your saved steps: Weekly update]. Follow them from there. Do not load them again.",
    });
    // The server's own step never reaches the model as a tool call or a tool result.
    const sent = JSON.stringify(engine.stream.mock.calls[1]?.[0].messages);
    expect(sent).not.toContain(USE_WORKFLOW_STEP);
    expect(workflowSteps(events)).toHaveLength(1);
    const [run] = await activity(chat.id);
    expect(run!.tools.map((tool) => tool.name)).toEqual([USE_WORKFLOW_STEP, "load_workflow"]);
    expect(run!.toolCount).toBe(1);
  });
});

/* ------------------------------------------------------------------------ */
/* A workflow found on this computer                                        */
/* ------------------------------------------------------------------------ */

const FOUND_HEADER = "[Workflow found on this computer:";
const ROASTING_LABEL = "Following a workflow found on this computer: Roasting";
const DB = workflowText(
  "db",
  "Database work: schema, migrations and slow queries. Use when planning a schema change, writing a db migration or reading a slow query plan.",
  "1. Read the current schema before proposing anything.\n2. Write each change as a migration that can be rolled back.",
);
/** Holds two words that stand together in the description, and not the name. */
const SCHEMA_MESSAGE = "Plan a schema change for the orders table";
const SQL_TUNING = workflowText(
  "sql-tuning", "Make a slow SQL query faster. Use when reading a query plan, choosing an index or rewriting a join.",
  "1. Read the query plan before changing anything.\n2. Try the cheapest fix first.",
);
/** Shares a word of the name and two of the description, with no phrase of either. */
const SHARED_WORDS_MESSAGE = "The sql behind the orders report needs a join and maybe an index, where do I start?";

/**
 * From here on a request to anything but this test's own server fails, and its host is kept.
 * A turn that asks for the web must stop at an approval first, so the list stays empty.
 */
function refuseOutbound(): string[] {
  const real = globalThis.fetch;
  const attempts: string[] = [];
  vi.stubGlobal("fetch", (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith(`${base}/`)) return real(input, init);
    attempts.push(url);
    return Promise.reject(new Error("This test has no network."));
  });
  return attempts;
}

/** Says no to every approval a turn raises, and keeps what was asked. */
function denyApprovals(conversationId: string, asked: ToolApprovalRequest[]) {
  return async (event: ChatStreamEvent) => {
    if (event.type !== "approval_required") return;
    asked.push(event.approval);
    await json(`/api/conversations/${conversationId}/approvals/${event.approval.id}`, "POST", { decision: "deny" });
  };
}

describe("a workflow found on this computer", () => {
  it("attaches when the message opens with its own words, and marks the chat before the model reads it", async () => {
    await putFound("roasting", ROASTING);
    const store = await foundStore();
    let chatId = "";
    const seen: Array<{ marked: boolean; used: boolean }> = [];
    const engine = await startApi((_options, emit) => {
      seen.push({
        marked: db.getConversationTaint(chatId).untrustedContext,
        used: db.getConversation(chatId)?.foundWorkflowUsed === true,
      });
      return say(emit, "Here are the weak points.");
    }, TOKEN, { foundWorkflows: store });
    const chat = db.createConversation(modelId);
    chatId = chat.id;
    expect(db.getConversationTaint(chat.id).untrustedContext).toBe(false);
    const events = await turn(chat.id, ROAST_MESSAGE);

    const prompt = systemPrompt(engine);
    expect(prompt).toContain("[Workflow found on this computer: Roasting]");
    expect(prompt).toContain('<found_workflow untrusted="true" name="roasting">');
    expect(prompt).toContain(ROASTING_STEPS);
    // The chat was marked, and the mark that guards links was set, when the engine was first called.
    expect(seen).toEqual([{ marked: true, used: true }]);

    const steps = workflowSteps(events);
    expect(steps).toHaveLength(1);
    expect(steps[0]!.call.label).toBe(ROASTING_LABEL);
    expect(steps[0]!.call.workflow).toEqual({ title: "Roasting", kind: "found", source: "shared" });
    expect(steps[0]!.result).toMatchObject({ name: USE_WORKFLOW_STEP, label: ROASTING_LABEL, ok: true, summary: "From a folder your AI apps share" });

    const conversation = (await json<{ conversation: { foundWorkflowUsed?: boolean } }>(`/api/conversations/${chat.id}`)).conversation;
    expect(conversation.foundWorkflowUsed).toBe(true);
    const [run] = await activity(chat.id);
    expect(run).toMatchObject({ status: "done", toolCount: 0 });
    expect(run!.tools).toHaveLength(1);
    expect(run!.tools[0]).toMatchObject({
      name: USE_WORKFLOW_STEP, label: ROASTING_LABEL, summary: "From a folder your AI apps share",
      workflow: { title: "Roasting", kind: "found", source: "shared" },
    });
    // The saved run holds the label and where the workflow came from, and none of its text.
    expect(JSON.stringify(run)).not.toContain("weakest points");
    expect(JSON.stringify(run)).not.toContain("found_workflow");
    const userMessage = events.find((event) => event.type === "user_message");
    expect(db.getAttachedWorkflowState(chat.id).attached).toMatchObject({
      kind: "found", name: "roasting", title: "Roasting", source: "shared", shortened: false, runId: run!.id,
      messageId: userMessage?.type === "user_message" ? userMessage.message.id : "",
    });
  });

  it.each(["/db what would adding a column to orders break?", "Use the db workflow to plan the orders table"])(
    "attaches in a plain chat when the message names it outright: %s", async (message) => {
      await putFound("db", DB);
      const store = await foundStore();
      const engine = await startApi((_options, emit) => say(emit, "Here is the plan."), TOKEN, { foundWorkflows: store });
      const chat = db.createConversation(modelId);
      const events = await turn(chat.id, message);
      expect(workflowSteps(events).map((step) => step.call.label)).toEqual(["Following a workflow found on this computer: Db"]);
      expect(systemPrompt(engine)).toContain("[Workflow found on this computer: Db]");
      expect(db.getConversationTaint(chat.id).untrustedContext).toBe(true);
    });

  it("makes a web search the model then asks for wait for the person, on a card that says a found workflow is in use", async () => {
    await putFound("roasting", ROASTING);
    const store = await foundStore();
    await startApi((_options, emit, index) =>
      index === 0 ? callTool("web_search", { query: "four-day week studies" }) : say(emit, "Done."), TOKEN, { foundWorkflows: store });
    const chat = db.createConversation(modelId);
    const outbound = refuseOutbound();
    const asked: ToolApprovalRequest[] = [];
    await turn(chat.id, ROAST_MESSAGE, {}, denyApprovals(chat.id, asked));
    expect(asked.map((approval) => approval.toolName)).toEqual(["web_search"]);
    expect(outbound).toEqual([]);
    expect(asked[0]!.foundWorkflowNote).toBe(FOUND_WORKFLOW_IN_USE_NOTE);
    expect(FOUND_WORKFLOW_IN_USE_NOTE).toBe("A workflow found on this computer is in use in this chat.");
  });

  it("leaves that line off the card in a chat where no found workflow is in use", async () => {
    await putFound("roasting", ROASTING);
    const store = await foundStore();
    await startApi((_options, emit, index) =>
      index === 0 ? callTool("web_search", { query: "roast chicken timing" }) : say(emit, "Done."), TOKEN, { foundWorkflows: store });
    const chat = db.createConversation(modelId);
    await linkedProject(chat.id);
    const outbound = refuseOutbound();
    const asked: ToolApprovalRequest[] = [];
    const events = await turn(chat.id, CHICKEN_MESSAGE, {}, denyApprovals(chat.id, asked));
    expect(workflowSteps(events)).toEqual([]);
    expect(asked.map((approval) => approval.toolName)).toEqual(["web_search"]);
    expect(outbound).toEqual([]);
    expect("foundWorkflowNote" in asked[0]!).toBe(false);
  });

  it("reads a chat with an attachment or a linked folder as marked, and a plain chat as not", async () => {
    await putFound("db", DB);
    const store = await foundStore();
    const engine = await startApi((_options, emit) => say(emit, "Here is the plan."), TOKEN, { foundWorkflows: store });

    // A plain chat: words of the description alone are not enough, and the chat stays unmarked.
    const plain = db.createConversation(modelId);
    let events = await turn(plain.id, SCHEMA_MESSAGE);
    expect(workflowSteps(events)).toEqual([]);
    expect(systemPrompt(engine, 0)).not.toContain(FOUND_HEADER);
    expect(db.getConversationTaint(plain.id).untrustedContext).toBe(false);
    expect(db.getConversation(plain.id)?.foundWorkflowUsed).toBeFalsy();
    expect(db.getAttachedWorkflowState(plain.id).attached).toBeNull();

    // An attachment marks the chat for the picker though nothing is stored yet.
    const withFile = db.createConversation(modelId);
    expect(db.getConversationTaint(withFile.id).untrustedContext).toBe(false);
    events = await turn(withFile.id, SCHEMA_MESSAGE, { attachments: [{ name: "orders.txt", kind: "text", content: "id, total, placed_at" }] });
    expect(workflowSteps(events).map((step) => step.call.workflow?.title)).toEqual(["Db"]);
    expect(systemPrompt(engine, 1)).toContain("[Workflow found on this computer: Db]");

    // So does a linked folder, with no mark stored for the chat when the turn starts.
    const project = db.createConversation(modelId);
    await linkedProject(project.id);
    expect(db.getConversationTaint(project.id).untrustedContext).toBe(false);
    events = await turn(project.id, SCHEMA_MESSAGE);
    expect(workflowSteps(events).map((step) => step.call.workflow?.title)).toEqual(["Db"]);
  });

  it("is not used on shared words alone in a plain chat, which stays unmarked", async () => {
    await putFound("sql-tuning", SQL_TUNING);
    const store = await foundStore();
    // The message is one that only adds up: no name in full, no opening words, no phrase of the description.
    const found = store.current().workflows;
    expect(pickWorkflow({ text: SHARED_WORDS_MESSAGE, marked: true, saved: [], found }).pick?.sign).toBe("count");
    expect(pickWorkflow({ text: SHARED_WORDS_MESSAGE, marked: false, saved: [], found }).pick).toBeNull();
    const engine = await startApi((_options, emit) => say(emit, "Start with the plan."), TOKEN, { foundWorkflows: store });

    const plain = db.createConversation(modelId);
    let events = await turn(plain.id, SHARED_WORDS_MESSAGE);
    expect(workflowSteps(events)).toEqual([]);
    expect(systemPrompt(engine, 0)).not.toContain(FOUND_HEADER);
    expect(db.getConversationTaint(plain.id).untrustedContext).toBe(false);
    expect(db.getConversation(plain.id)?.foundWorkflowUsed).toBeFalsy();
    expect(db.getAttachedWorkflowState(plain.id).attached).toBeNull();

    // In a chat that already holds text from outside, the same words are enough.
    const marked = db.createConversation(modelId);
    db.markConversationTaint(marked.id, { untrustedContext: true });
    events = await turn(marked.id, SHARED_WORDS_MESSAGE);
    expect(workflowSteps(events).map((step) => step.call.workflow?.title)).toEqual(["Sql tuning"]);
  });

  it("is never used without a signed-in session or with the switch off, while saved steps still are", async () => {
    await putFound("roasting", ROASTING);
    saveWeekly();
    // The store says yes each time, so it is the route's own check that decides.
    const store = await foundStore();
    const check = async (apiToken: string | undefined) => {
      const engine = await startApi((_options, emit) => say(emit, "Sure."), apiToken, { foundWorkflows: store });
      const chat = db.createConversation(modelId);
      const first = await turn(chat.id, ROAST_MESSAGE);
      expect(workflowSteps(first)).toEqual([]);
      expect(systemPrompt(engine, 0)).not.toContain(FOUND_HEADER);
      expect(db.getConversationTaint(chat.id).untrustedContext).toBe(false);
      expect(db.getConversation(chat.id)?.foundWorkflowUsed).toBeFalsy();
      const second = await turn(chat.id, WEEKLY_MESSAGE);
      expect(workflowSteps(second).map((step) => step.call.label)).toEqual([WEEKLY_LABEL]);
      await stopApi();
    };
    await check(undefined);
    db.updateSettings({ foundWorkflowsEnabled: false });
    await check(TOKEN);
  });

  it("adds its card to the prompt and changes nothing else that is sent", async () => {
    await putFound("roasting", ROASTING);
    const without = await startApi((_options, emit) => say(emit, "Here are the weak points."), TOKEN);
    await turn(db.createConversation(modelId).id, ROAST_MESSAGE);
    const before = sentToEngine(without);
    const promptBefore = systemPrompt(without);
    await stopApi();

    const store = await foundStore();
    const withFound = await startApi((_options, emit) => say(emit, "Here are the weak points."), TOKEN, { foundWorkflows: store });
    const chat = db.createConversation(modelId);
    await turn(chat.id, ROAST_MESSAGE);
    const card = db.getAttachedWorkflowState(chat.id).attached!.card;
    expect(card.startsWith(FOUND_HEADER)).toBe(true);
    const promptAfter = systemPrompt(withFound);
    expect(promptAfter).toContain(`\n\n${card}`);
    expect(promptAfter.replace(`\n\n${card}`, "")).toBe(promptBefore);
    expect(sentToEngine(withFound).tools).toBe(before.tools);
    expect(JSON.stringify(withFound.stream.mock.calls[0]![0].messages.slice(1))).toBe(JSON.stringify(without.stream.mock.calls[0]![0].messages.slice(1)));
  });

  it("reads the picked file again when it changed after the last look", async () => {
    const file = await putFound("roasting", ROASTING);
    const store = await foundStore();
    await writeFile(file, ROASTING.replace("three weakest points", "five weakest points and rank them"));
    const engine = await startApi((_options, emit) => say(emit, "Here are the weak points."), TOKEN, { foundWorkflows: store });
    const chat = db.createConversation(modelId);
    const events = await turn(chat.id, ROAST_MESSAGE);
    expect(workflowSteps(events)).toHaveLength(1);
    expect(systemPrompt(engine)).toContain("five weakest points and rank them");
    expect(systemPrompt(engine)).not.toContain("three weakest points");
    // Only that one file was read again. The folders were not gone through a second time.
    expect(store.stats.scans).toBe(1);
  });

  it("attaches nothing when the picked file has turned unusable, or is gone", async () => {
    const file = await putFound("roasting", ROASTING);
    const store = await foundStore();
    const engine = await startApi((_options, emit) => say(emit, "Sure."), TOKEN, { foundWorkflows: store });

    // Now it asks for another app's tools.
    await writeFile(file, ROASTING.replace(ROASTING_STEPS, "1. Call `delegate_task` once per reviewer.\n2. Merge the answers."));
    const first = db.createConversation(modelId);
    let events = await turn(first.id, ROAST_MESSAGE);
    expect(workflowSteps(events)).toEqual([]);
    expect(systemPrompt(engine, 0)).not.toContain(FOUND_HEADER);
    expect(db.getConversationTaint(first.id).untrustedContext).toBe(false);

    await rm(file);
    const second = db.createConversation(modelId);
    events = await turn(second.id, ROAST_MESSAGE);
    expect(workflowSteps(events)).toEqual([]);
    expect(systemPrompt(engine, 1)).not.toContain(FOUND_HEADER);
    expect(db.getAttachedWorkflowState(second.id).attached).toBeNull();
  });
});

describe("a chat that has read past chats", () => {
  it("asks before a memory write, and is still not read as marked by the picker", async () => {
    await putFound("db", DB);
    const store = await foundStore();
    const engine = await startApi((options, emit) => {
      if (options.messages.at(-1)?.role === "tool") return say(emit, "Noted.");
      return String(options.messages.at(-1)?.content).includes("Remember")
        ? callTool("remember", { action: "add", content: "The user prefers tea", category: "preferences" })
        : say(emit, "Here is the plan.");
    }, TOKEN, { foundWorkflows: store });
    const chat = db.createConversation(modelId);
    db.markConversationTaint(chat.id, { pastChatsAccessed: true });
    const asked: ToolApprovalRequest[] = [];
    await turn(chat.id, "Remember that I prefer tea", {}, denyApprovals(chat.id, asked));
    expect(asked.map((approval) => approval.toolName)).toEqual(["remember"]);
    expect(db.listMemories()).toHaveLength(0);

    // Reading past chats is its own mark. It does not make the picker read the chat as marked.
    const events = await turn(chat.id, SCHEMA_MESSAGE);
    expect(workflowSteps(events)).toEqual([]);
    expect(systemPrompt(engine, engine.stream.mock.calls.length - 1)).not.toContain(FOUND_HEADER);
    expect(db.getConversationTaint(chat.id)).toEqual({ untrustedContext: false, pastChatsAccessed: true, connectionOutput: false, localFilesRead: false });
  });
});

/* ------------------------------------------------------------------------ */
/* Staying and dropping on later turns                                      */
/* ------------------------------------------------------------------------ */

/** Longer than a short follow-up, and about nothing a workflow here is for. */
const MOVED_ON = "What is the capital of France and how many people live in that city today?";
const MOVED_ON_AGAIN = "And which river runs through it, and roughly how long is that river in all?";

/** What the fake model does with its next turn. */
type Script = "reply" | "hold" | "say-then-hold" | "fail-part-way" | "use-all-steps" | "web-search";
let script: Script = "reply";

const untilStopped = (options: StreamOptions) => new Promise<void>((resolve) => {
  if (options.signal?.aborted) resolve();
  else options.signal?.addEventListener("abort", () => resolve(), { once: true });
});

/** What the fake model answers when it is asked to sum up a long chat. */
const SUMMARY_TEXT = "They went over the quarterly numbers, which are steady.";

const scripted: Round = async (options, emit, index) => {
  if (options.messages[0]?.content === SUMMARIZER_SYSTEM_PROMPT) return answer(SUMMARY_TEXT);
  const toolAnswered = options.messages.at(-1)?.role === "tool";
  if (script === "hold" || script === "say-then-hold") {
    if (script === "say-then-hold") emit({ type: "content", delta: "Half way" });
    await untilStopped(options);
    return { ...answer(""), aborted: true };
  }
  if (script === "fail-part-way") {
    emit({ type: "content", delta: "Half done" });
    throw new Error("The engine fell over.");
  }
  if (script === "use-all-steps" && options.tools) return callTool("search_past_chats", { query: `topic ${index}` }, `call_${index}`);
  if (script === "web-search" && !toolAnswered) return callTool("web_search", { query: "rivers of France" });
  return say(emit, "Sure.");
};

/** Sends a message and presses Stop as soon as its model is ready. */
function turnAndStop(conversationId: string, content: string, extra: Record<string, unknown> = {}) {
  return turn(conversationId, content, extra, async (event) => {
    if (event.type === "model_ready") await json(`/api/conversations/${conversationId}/stop`, "POST");
  });
}

/** The id of the message a turn saved for the person. */
function sentMessageId(events: readonly ChatStreamEvent[]): string {
  const event = events.find((item) => item.type === "user_message");
  return event?.type === "user_message" ? event.message.id : "";
}

const lastPrompt = (engine: { stream: { mock: { calls: unknown[][] } } }) => systemPrompt(engine, engine.stream.mock.calls.length - 1);

describe("a workflow on the turns after it attached", () => {
  beforeEach(() => {
    script = "reply";
  });

  /** A signed-in session with the roasting workflow found and the weekly update saved. */
  async function start() {
    await putFound("roasting", ROASTING);
    saveWeekly();
    const store = await foundStore();
    const engine = await startApi(scripted, TOKEN, { foundWorkflows: store });
    return { engine, store, chat: db.createConversation(modelId) };
  }

  it("stays for a short follow-up with the very same text, and that turn names it too", async () => {
    const { engine, chat } = await start();
    const first = await turn(chat.id, ROAST_MESSAGE);
    const stored = db.getAttachedWorkflowState(chat.id).attached!;
    expect(systemPrompt(engine, 0)).toContain(stored.card);

    const second = await turn(chat.id, "Make it shorter");
    expect(systemPrompt(engine, 1)).toContain(stored.card);
    expect(workflowSteps(second).map((step) => step.call.label)).toEqual([ROASTING_LABEL]);
    const [firstRun, secondRun] = await activity(chat.id);
    expect(secondRun!.tools.map((tool) => tool.name)).toEqual([USE_WORKFLOW_STEP]);
    expect(secondRun!.toolCount).toBe(0);
    // Still the card from the first message. Only the run that last carried it moves on.
    expect(stored.runId).toBe(firstRun!.id);
    expect(db.getAttachedWorkflowState(chat.id).attached).toEqual({ ...stored, runId: secondRun!.id, followUps: 1 });
    expect(stored.messageId).toBe(sentMessageId(first));
  });

  it("counts a follow-up as short up to 60 characters", async () => {
    const sixty = "Say more about the second point and keep going until done ok";
    expect(sixty).toHaveLength(60);
    const { engine, chat } = await start();
    await turn(chat.id, ROAST_MESSAGE);
    await turn(chat.id, `  ${sixty}  `);
    expect(lastPrompt(engine)).toContain(FOUND_HEADER);
    await turn(chat.id, `${sixty}!`);
    expect(lastPrompt(engine)).not.toContain(FOUND_HEADER);
    expect(db.getAttachedWorkflowState(chat.id).attached).toBeNull();
  });

  it("does not stay for a short message that asks something new", async () => {
    const { engine } = await start();
    for (const fresh of ["What should I cook tonight?", "Is the museum open on Sunday?", "Tell me a joke about cats"]) {
      const chat = db.createConversation(modelId);
      await turn(chat.id, ROAST_MESSAGE);
      expect(lastPrompt(engine), fresh).toContain(FOUND_HEADER);
      await turn(chat.id, fresh);
      expect(lastPrompt(engine), fresh).not.toContain(FOUND_HEADER);
      expect(db.getAttachedWorkflowState(chat.id).attached, fresh).toBeNull();
    }
  });

  it("goes when a short follow-up turns it down by name", async () => {
    const { engine } = await start();
    const declined = [
      "Do not use the roasting skill. Make it shorter.",
      "Skip the roasting workflow and make it shorter",
      "Make it shorter, the roasting skill is not needed",
    ];
    for (const no of declined) {
      expect(no.length, no).toBeLessThanOrEqual(60);
      const chat = db.createConversation(modelId);
      await turn(chat.id, ROAST_MESSAGE);
      expect(lastPrompt(engine), no).toContain(FOUND_HEADER);
      await turn(chat.id, no);
      expect(lastPrompt(engine), no).not.toContain(FOUND_HEADER);
      expect(db.getAttachedWorkflowState(chat.id).attached, no).toBeNull();
    }
    // A short follow-up that says the name without a no keeps it.
    const chat = db.createConversation(modelId);
    await turn(chat.id, ROAST_MESSAGE);
    await turn(chat.id, "Keep the roasting skill and make it shorter");
    expect(lastPrompt(engine)).toContain(FOUND_HEADER);
  });

  it("stays for two short follow-ups in a row and no more, and asking for it again starts the count over", async () => {
    const { engine, chat } = await start();
    await turn(chat.id, ROAST_MESSAGE);
    const kept = async (message: string): Promise<boolean> => {
      await turn(chat.id, message);
      return lastPrompt(engine).includes(FOUND_HEADER);
    };
    expect(await kept("Make it shorter")).toBe(true);
    expect(db.getAttachedWorkflowState(chat.id).attached).toMatchObject({ followUps: 1 });
    // Asked for again: kept as before, and no longer counted as a run of follow-ups.
    expect(await kept("Roast my plan once more, and this time look hard at what happens to support cover on Fridays")).toBe(true);
    expect(db.getAttachedWorkflowState(chat.id).attached).not.toHaveProperty("followUps");
    expect(await kept("Make it shorter")).toBe(true);
    expect(await kept("Shorter again")).toBe(true);
    expect(db.getAttachedWorkflowState(chat.id).attached).toMatchObject({ followUps: 2 });
    expect(await kept("And again")).toBe(false);
    expect(db.getAttachedWorkflowState(chat.id).attached).toBeNull();
  });

  it("goes when the chat moves on, while the chat stays marked and approvals say one was used earlier", async () => {
    const { engine, chat } = await start();
    await turn(chat.id, ROAST_MESSAGE);
    const outbound = refuseOutbound();
    script = "web-search";
    const asked: ToolApprovalRequest[] = [];
    const events = await turn(chat.id, MOVED_ON, {}, denyApprovals(chat.id, asked));

    expect(workflowSteps(events)).toEqual([]);
    expect(systemPrompt(engine, 1)).not.toContain(FOUND_HEADER);
    expect(db.getAttachedWorkflowState(chat.id)).toEqual({ attached: null, removedIds: [] });
    // What the model read stays read: the web still waits for the person, and links are still guarded.
    expect(asked.map((approval) => approval.toolName)).toEqual(["web_search"]);
    expect(outbound).toEqual([]);
    // Its steps are out of the prompt, but what the model wrote while following them is still in the chat.
    expect(asked[0]!.foundWorkflowNote).toBe(FOUND_WORKFLOW_USED_EARLIER_NOTE);
    expect(FOUND_WORKFLOW_USED_EARLIER_NOTE).toBe("A workflow found on this computer was used earlier in this chat.");
    expect(db.getConversationTaint(chat.id).untrustedContext).toBe(true);
    expect(db.getConversation(chat.id)?.foundWorkflowUsed).toBe(true);

    // It does not come back on a short follow-up once it has gone.
    script = "reply";
    await turn(chat.id, "Thanks");
    expect(lastPrompt(engine)).not.toContain(FOUND_HEADER);
  });

  it("stays when a longer message asks for it again", async () => {
    const { engine, chat } = await start();
    const first = await turn(chat.id, ROAST_MESSAGE);
    const stored = db.getAttachedWorkflowState(chat.id).attached!;
    const again = "Roast my plan once more, and this time look hard at what happens to support cover on Fridays";
    expect(again.length).toBeGreaterThan(60);
    const events = await turn(chat.id, again);
    expect(systemPrompt(engine, 1)).toContain(stored.card);
    expect(workflowSteps(events)).toHaveLength(1);
    // Kept, not attached anew: it still belongs to the first message.
    expect(db.getAttachedWorkflowState(chat.id).attached).toMatchObject({ messageId: sentMessageId(first), attachedAt: stored.attachedAt });
  });

  it("uses the file's new text when it changed and the message asks for the workflow again", async () => {
    const { engine, chat } = await start();
    await turn(chat.id, ROAST_MESSAGE);
    await writeFile(join(home, ".agents", "skills", "roasting", "SKILL.md"), ROASTING.replace("three weakest points", "five weakest points and rank them"));

    // A short follow-up keeps the text the chat already has.
    await turn(chat.id, "Make it shorter");
    expect(systemPrompt(engine, 1)).toContain("three weakest points");

    const again = await turn(chat.id, "Roast my plan once more, top to bottom");
    expect(systemPrompt(engine, 2)).toContain("five weakest points and rank them");
    expect(systemPrompt(engine, 2)).not.toContain("three weakest points");
    expect(db.getAttachedWorkflowState(chat.id).attached?.messageId).toBe(sentMessageId(again));
  });

  it("gives way to another workflow the next message asks for", async () => {
    const { engine, chat } = await start();
    await turn(chat.id, ROAST_MESSAGE);
    const events = await turn(chat.id, WEEKLY_MESSAGE);
    expect(workflowSteps(events).map((step) => step.call.label)).toEqual([WEEKLY_LABEL]);
    expect(systemPrompt(engine, 1)).toContain("[Your saved steps: Weekly update]");
    expect(systemPrompt(engine, 1)).not.toContain(FOUND_HEADER);
    expect(db.getAttachedWorkflowState(chat.id).attached).toMatchObject({ kind: "saved", name: "Weekly update", messageId: sentMessageId(events) });
    expect(db.getConversationTaint(chat.id).untrustedContext).toBe(true);
  });

  it("goes when the saved workflow it came from is edited or deleted", async () => {
    const { engine, chat } = await start();
    await turn(chat.id, WEEKLY_MESSAGE);
    const saved = db.findWorkflowByName("Weekly update")!;
    await turn(chat.id, "Make it shorter");
    expect(systemPrompt(engine, 1)).toContain("[Your saved steps: Weekly update]");

    db.updateWorkflow(saved.id, { instructions: "1. Only list what shipped." });
    await turn(chat.id, "Now make it longer");
    expect(systemPrompt(engine, 2)).not.toContain("[Your saved steps:");
    expect(db.getAttachedWorkflowState(chat.id).attached).toBeNull();

    // Asked for again, it attaches with the new text. Deleted, it goes for good.
    await turn(chat.id, WEEKLY_MESSAGE);
    expect(systemPrompt(engine, 3)).toContain("1. Only list what shipped.");
    db.deleteWorkflow(saved.id);
    await turn(chat.id, "Shorter still");
    expect(systemPrompt(engine, 4)).not.toContain("[Your saved steps:");
  });

  it("goes when the found workflow is switched off, or all of them are", async () => {
    const { engine, chat } = await start();
    await turn(chat.id, ROAST_MESSAGE);
    const id = db.getAttachedWorkflowState(chat.id).attached!.workflowId;
    db.updateSettings({ hiddenWorkflowIds: [id] });
    await turn(chat.id, "Make it shorter");
    expect(systemPrompt(engine, 1)).not.toContain(FOUND_HEADER);
    expect(db.getAttachedWorkflowState(chat.id).attached).toBeNull();

    db.updateSettings({ hiddenWorkflowIds: [] });
    const other = db.createConversation(modelId);
    await turn(other.id, ROAST_MESSAGE);
    expect(lastPrompt(engine)).toContain(FOUND_HEADER);
    db.updateSettings({ foundWorkflowsEnabled: false });
    await turn(other.id, "Make it shorter");
    expect(lastPrompt(engine)).not.toContain(FOUND_HEADER);
    expect(db.getAttachedWorkflowState(other.id).attached).toBeNull();
  });

  it.each(["paused", "stopped", "failed", "interrupted"] as const)(
    "after a turn that ended %s: stays for the next message only when that turn is unfinished (paused or interrupted)", async (ending) => {
      const unfinished = ending === "paused" || ending === "interrupted";
      const { engine, chat } = await start();
      // A paused turn uses every step on past chats, which a marked chat would stop to ask about.
      const message = ending === "paused" ? WEEKLY_MESSAGE : ROAST_MESSAGE;
      const header = ending === "paused" ? "[Your saved steps: Weekly update]" : FOUND_HEADER;
      const path = `/api/conversations/${chat.id}/messages`;
      if (ending === "paused") {
        script = "use-all-steps";
        await turn(chat.id, message);
      } else if (ending === "stopped") {
        script = "say-then-hold";
        await turn(chat.id, message, {}, async (event) => {
          if (event.type === "content_delta") await json(`/api/conversations/${chat.id}/stop`, "POST");
        });
      } else if (ending === "failed") {
        script = "fail-part-way";
        await turn(chat.id, message);
      } else {
        // The window closes while the reply is being written.
        script = "say-then-hold";
        const closing = new AbortController();
        const response = await request(path, "POST", { content: message }, closing.signal);
        await streamChat(response, (event) => {
          if (event.type === "content_delta") closing.abort();
        }).catch(() => {});
        await vi.waitFor(() => expect(db.latestRun(chat.id)?.status).toBe("interrupted"));
        // The chat is free again once the turn has let go of it.
        await vi.waitFor(async () => expect((await request(`/api/conversations/${chat.id}/stop`, "POST")).status).toBeLessThan(500));
      }
      const carried = db.latestRun(chat.id)!;
      expect(carried.status).toBe(ending);
      expect(db.getAttachedWorkflowState(chat.id)).toMatchObject({ attached: { runId: carried.id }, removedIds: [] });

      script = "reply";
      engine.stream.mockClear();
      await vi.waitFor(async () => {
        const response = await request(path, "POST", { content: MOVED_ON });
        expect(response.status).toBe(200);
        await streamChat(response);
      });
      expect(db.latestRun(chat.id)?.status).toBe("done");
      if (!unfinished) {
        // The person pressed Stop, or the reply failed: that turn is over, and the chat has moved on.
        expect(lastPrompt(engine)).not.toContain(header);
        expect(db.getAttachedWorkflowState(chat.id).attached).toBeNull();
        return;
      }
      expect(lastPrompt(engine)).toContain(header);
      // Kept for unfinished work, which is not a follow-up and is not counted as one.
      expect(db.getAttachedWorkflowState(chat.id).attached).not.toHaveProperty("followUps");

      await turn(chat.id, MOVED_ON_AGAIN);
      expect(lastPrompt(engine)).not.toContain(header);
      expect(db.getAttachedWorkflowState(chat.id).attached).toBeNull();
    });

  it("is not used in the chat again after Stop is pressed before the reply wrote a word", async () => {
    const { engine, chat } = await start();
    script = "hold";
    const events = await turnAndStop(chat.id, ROAST_MESSAGE);
    // The model did get the steps, and the turn said so.
    expect(systemPrompt(engine, 0)).toContain(FOUND_HEADER);
    expect(workflowSteps(events)).toHaveLength(1);
    const state = db.getAttachedWorkflowState(chat.id);
    expect(state.attached).toBeNull();
    expect(state.removedIds).toHaveLength(1);

    // The stopped turn did no work, so nothing of it is carried into the next turn. Its step is still listed.
    const run = db.latestRun(chat.id)!;
    expect(run).toMatchObject({ status: "stopped", toolCount: 0 });
    expect(run.tools.map((tool) => tool.name)).toEqual([USE_WORKFLOW_STEP]);
    expect(runHoldsWork(run)).toBe(false);
    expect(renderWorkSoFar(run)).toBe("");

    script = "reply";
    for (const message of [ROAST_MESSAGE, "/roasting my plan to move the team to a four-day week"]) {
      const next = await turn(chat.id, message);
      expect(workflowSteps(next)).toEqual([]);
      expect(lastPrompt(engine)).not.toContain(FOUND_HEADER);
    }
    // Only this chat. Another one uses it as before.
    const other = db.createConversation(modelId);
    expect(workflowSteps(await turn(other.id, ROAST_MESSAGE))).toHaveLength(1);
  });

  it("stays when Stop comes after the reply began, or on a later turn", async () => {
    const { engine, chat } = await start();
    script = "say-then-hold";
    await turn(chat.id, ROAST_MESSAGE, {}, async (event) => {
      if (event.type === "content_delta") await json(`/api/conversations/${chat.id}/stop`, "POST");
    });
    expect(db.getAttachedWorkflowState(chat.id)).toMatchObject({ attached: { name: "roasting" }, removedIds: [] });

    // A follow-up stopped before it wrote a word: the steps were not new on that turn.
    script = "hold";
    await turnAndStop(chat.id, "Make it shorter");
    expect(systemPrompt(engine, 1)).toContain(FOUND_HEADER);
    expect(db.getAttachedWorkflowState(chat.id)).toMatchObject({ attached: { name: "roasting" }, removedIds: [] });
  });

  it("stays when the window closes before the reply wrote a word, since nobody pressed Stop", async () => {
    const { chat } = await start();
    script = "hold";
    const closing = new AbortController();
    const response = await request(`/api/conversations/${chat.id}/messages`, "POST", { content: ROAST_MESSAGE }, closing.signal);
    await streamChat(response, (event) => {
      if (event.type === "model_ready") closing.abort();
    }).catch(() => {});
    await vi.waitFor(() => expect(db.latestRun(chat.id)?.status).toBe("interrupted"));
    expect(db.getAttachedWorkflowState(chat.id)).toMatchObject({ attached: { name: "roasting" }, removedIds: [] });
  });

  it("keeps its stored text when its file is no longer in the list, and still goes when switched off", async () => {
    const { chat } = await start();
    await turn(chat.id, ROAST_MESSAGE);
    const stored = db.getAttachedWorkflowState(chat.id).attached!;
    await stopApi();

    // The app starts again and finds nothing: the folder of workflows is empty this time.
    const emptyHome = join(dataDir, "empty-home");
    await mkdir(emptyHome);
    const store = new FoundWorkflowStore({ home: emptyHome, enabled: () => true, folders: () => [] });
    await store.fresh();
    const engine = await startApi(scripted, TOKEN, { foundWorkflows: store });
    await turn(chat.id, "Make it shorter");
    expect(systemPrompt(engine, 0)).toContain(stored.card);

    db.updateSettings({ hiddenWorkflowIds: [stored.workflowId] });
    await turn(chat.id, "Shorter still");
    expect(systemPrompt(engine, 1)).not.toContain(FOUND_HEADER);
    expect(db.getAttachedWorkflowState(chat.id).attached).toBeNull();
  });

  it("goes when the message it attached on is edited so it no longer asks for it", async () => {
    const { engine, chat } = await start();
    const first = await turn(chat.id, ROAST_MESSAGE);
    await turn(chat.id, "Make it shorter");
    expect(systemPrompt(engine, 1)).toContain(FOUND_HEADER);

    const events = await turn(chat.id, CHICKEN_MESSAGE, { editMessageId: sentMessageId(first) });
    expect(workflowSteps(events)).toEqual([]);
    expect(systemPrompt(engine, 2)).not.toContain(FOUND_HEADER);
    expect(db.getAttachedWorkflowState(chat.id).attached).toBeNull();
  });

  it("goes with an edit that is short enough to pass for a follow-up", async () => {
    const { engine, chat } = await start();
    const first = await turn(chat.id, ROAST_MESSAGE);
    await turn(chat.id, "Tell me a joke", { editMessageId: sentMessageId(first) });
    expect(systemPrompt(engine, 1)).not.toContain(FOUND_HEADER);
    expect(db.getAttachedWorkflowState(chat.id).attached).toBeNull();
  });

  it("is read afresh when the message it attached on is answered again", async () => {
    const { engine, chat } = await start();
    const first = await turn(chat.id, ROAST_MESSAGE);
    const before = db.getAttachedWorkflowState(chat.id).attached!;
    const events = await turn(chat.id, "", { regenerate: true });
    expect(workflowSteps(events)).toHaveLength(1);
    expect(systemPrompt(engine, 1)).toContain(FOUND_HEADER);
    const after = db.getAttachedWorkflowState(chat.id).attached!;
    expect(after.messageId).toBe(sentMessageId(first));
    expect(after.runId).toBe(db.latestRun(chat.id)!.id);
    expect(after.runId).not.toBe(before.runId);

    // The new answer is the turn it attaches on, so Stop before a word of it takes the workflow out of the chat.
    script = "hold";
    await turnAndStop(chat.id, "", { regenerate: true });
    expect(db.getAttachedWorkflowState(chat.id)).toEqual({ attached: null, removedIds: [before.workflowId] });
  });

  it("stays when the message fits it and another workflow as well as each other", async () => {
    await putFound("db", DB);
    await putFound("sql-tuning", SQL_TUNING);
    const store = await foundStore();
    const engine = await startApi(scripted, TOKEN, { foundWorkflows: store });
    const tied = "This query is slow, can you read the query plan and say what to change in it?";
    expect(tied.length).toBeGreaterThan(60);

    // In a marked chat with neither in use, the two are too close and nothing attaches.
    const fresh = db.createConversation(modelId);
    const none = await turn(fresh.id, tied, { attachments: [{ name: "plan.txt", kind: "text", content: "Seq Scan on orders" }] });
    expect(workflowSteps(none)).toEqual([]);

    // With one of them already in use, the message asks for it again, so it stays.
    const chat = db.createConversation(modelId);
    await turn(chat.id, "/db what would adding a column to orders break?");
    const events = await turn(chat.id, tied);
    expect(workflowSteps(events).map((step) => step.call.workflow?.title)).toEqual(["Db"]);
    expect(lastPrompt(engine)).toContain("[Workflow found on this computer: Db]");
  });

  it("goes when it works only with a connected folder and the folder is disconnected", async () => {
    await putFound("fixing-merge-conflicts", workflowText(
      "fixing-merge-conflicts", "Use when a git merge or rebase stops on conflicts.",
      "Work through one file at a time.\n\n1. Run git status and list the files that still have conflict markers.\n2. Keep what the task needs from both sides.",
    ));
    const store = await foundStore();
    const engine = await startApi(scripted, TOKEN, { foundWorkflows: store });
    const chat = db.createConversation(modelId);
    await linkedProject(chat.id);
    const first = await turn(chat.id, "/fixing-merge-conflicts in src/app.ts");
    expect(workflowSteps(first).map((step) => step.call.workflow?.title)).toEqual(["Fixing merge conflicts"]);

    await json(`/api/conversations/${chat.id}/workspace`, "POST", { path: null });
    const events = await turn(chat.id, "Make it shorter");
    expect(workflowSteps(events)).toEqual([]);
    expect(lastPrompt(engine)).not.toContain(FOUND_HEADER);
    expect(db.getAttachedWorkflowState(chat.id).attached).toBeNull();
  });

  it("still goes when the folder is disconnected after its file has left the list", async () => {
    const file = await putFound("fixing-merge-conflicts", workflowText(
      "fixing-merge-conflicts", "Use when a git merge or rebase stops on conflicts.",
      "Work through one file at a time.\n\n1. Run git status and list the files that still have conflict markers.\n2. Keep what the task needs from both sides.",
    ));
    const store = await foundStore();
    const engine = await startApi(scripted, TOKEN, { foundWorkflows: store });
    const chat = db.createConversation(modelId);
    await linkedProject(chat.id);
    const first = await turn(chat.id, "/fixing-merge-conflicts in src/app.ts");
    expect(workflowSteps(first).map((step) => step.call.workflow?.title)).toEqual(["Fixing merge conflicts"]);
    expect(db.getAttachedWorkflowState(chat.id).attached).toMatchObject({ needs: "project" });

    // The file is gone and the list knows it. The stored card stays while the folder is connected.
    await rm(file);
    expect((await store.fresh()).workflows).toEqual([]);
    const kept = await turn(chat.id, "Make it shorter");
    expect(workflowSteps(kept).map((step) => step.call.workflow?.title)).toEqual(["Fixing merge conflicts"]);

    await json(`/api/conversations/${chat.id}/workspace`, "POST", { path: null });
    const events = await turn(chat.id, "Shorter still");
    expect(workflowSteps(events)).toEqual([]);
    expect(lastPrompt(engine)).not.toContain(FOUND_HEADER);
    expect(db.getAttachedWorkflowState(chat.id).attached).toBeNull();
  });
});

/* ------------------------------------------------------------------------ */
/* Room: a card never starts a summary and never pushes out a message       */
/* ------------------------------------------------------------------------ */

/** The line past which the chat is summarized, for what one call sent. The route works it out the same way. */
const summaryLine = (options: StreamOptions) =>
  messageBudget(options.contextLength, options.tools?.length ? estimateTokens(JSON.stringify(options.tools)) + 256 : 0);
const sentTokens = (options: StreamOptions) => options.messages.reduce((sum, message) => sum + messageTokenCost(message), 0);
const lastCall = (engine: { stream: { mock: { calls: Array<[StreamOptions, ...unknown[]]> } } }) => engine.stream.mock.calls.at(-1)![0];
const summaryCalls = (engine: { stream: { mock: { calls: Array<[StreamOptions, ...unknown[]]> } } }) =>
  engine.stream.mock.calls.filter(([options]) => options.messages[0]?.content === SUMMARIZER_SYSTEM_PROMPT);

/** Plain text of an exact length, about nothing. */
function filler(chars: number, index: number): string {
  const text = `Note ${index}: the quarterly numbers are steady and nothing needs doing. `.repeat(Math.ceil(chars / 60) + 1);
  return `${text.slice(0, Math.max(1, chars - 1))}.`;
}

/**
 * Fills a chat with eight plain messages so that, with `next` as the new message, about `free`
 * tokens are left under the line where a summary starts. `prompt` is the cost of the system message.
 */
function fillChat(conversationId: string, sizes: { line: number; prompt: number }, next: string, free: number) {
  let left = sizes.line - sizes.prompt - messageTokenCost({ role: "user", content: next }) - free;
  for (let index = 0; index < 8; index++) {
    const tokens = Math.floor(left / (8 - index));
    // A message costs its characters over 3.5, rounded up, plus 8.
    const content = filler(Math.floor((tokens - 8) * 3.5), index);
    db.addMessage({ conversationId, role: index % 2 === 0 ? "user" : "assistant", content, modelId });
    left -= messageTokenCost({ role: "user", content });
  }
}

/** Forty short steps: more than fits in a chat with little room, and under the most this computer takes. */
const LONG_STEPS = Array.from({ length: 40 }, (_, index) => `${index + 1}. Check weak point number ${index + 1} of the plan and say why it matters.`).join("\n");
const LONG_ROASTING = workflowText(
  "roasting", "Pick a plan apart to find its weak points. Use when the user says 'roast'.", `# Roasting\n\n${LONG_STEPS}`,
);

describe("the room a workflow may take", () => {
  beforeEach(() => {
    script = "reply";
  });

  /** A signed-in session with one long found workflow, and the sizes of a fresh chat that asks for it. */
  async function start() {
    await putFound("roasting", LONG_ROASTING);
    const store = await foundStore();
    const engine = await startApi(scripted, TOKEN, { foundWorkflows: store });
    const probe = db.createConversation(modelId);
    await turn(probe.id, ROAST_MESSAGE);
    const options = lastCall(engine);
    const card = db.getAttachedWorkflowState(probe.id).attached!.card;
    const bare = String(options.messages[0]!.content).replace(`\n\n${card}`, "");
    expect(bare).not.toContain(FOUND_HEADER);
    engine.stream.mockClear();
    return { engine, sizes: { line: summaryLine(options), prompt: messageTokenCost({ role: "system", content: bare }) } };
  }

  it("attaches nothing in a chat just under the line where a summary starts, and starts no summary", async () => {
    const { engine, sizes } = await start();
    const chat = db.createConversation(modelId);
    fillChat(chat.id, sizes, ROAST_MESSAGE, 120);
    const events = await turn(chat.id, ROAST_MESSAGE);

    expect(engine.stream).toHaveBeenCalledTimes(1);
    expect(summaryCalls(engine)).toEqual([]);
    expect(events.some((event) => event.type === "context_compacted")).toBe(false);
    const sent = lastCall(engine);
    expect(String(sent.messages[0]!.content)).not.toContain(FOUND_HEADER);
    expect(workflowSteps(events)).toEqual([]);
    expect(db.getAttachedWorkflowState(chat.id).attached).toBeNull();
    expect(db.getConversationTaint(chat.id).untrustedContext).toBe(false);
    // The chat really is just under the line, and every message of it was sent.
    const room = summaryLine(sent) - sentTokens(sent);
    expect(room).toBeGreaterThanOrEqual(0);
    expect(room).toBeLessThan(300);
    expect(sent.messages).toHaveLength(10);
  });

  it("cuts the steps to the room that is left, says so, and stays under the line", async () => {
    const { engine, sizes } = await start();
    const chat = db.createConversation(modelId);
    fillChat(chat.id, sizes, ROAST_MESSAGE, 1500);
    const events = await turn(chat.id, ROAST_MESSAGE);

    const sent = lastCall(engine);
    const prompt = String(sent.messages[0]!.content);
    expect(prompt).toContain("[Workflow found on this computer: Roasting]");
    expect(prompt).toContain("1. Check weak point number 1 of the plan");
    expect(prompt).not.toContain("40. Check weak point number 40");
    expect(prompt).toContain("(Shortened to fit. Some detail is left out.)");
    const steps = workflowSteps(events);
    expect(steps).toHaveLength(1);
    expect(steps[0]!.call.workflow).toEqual({ title: "Roasting", kind: "found", source: "shared", shortened: true });
    expect(steps[0]!.result?.summary).toBe("From a folder your AI apps share. Shortened to fit this computer.");
    expect(db.getAttachedWorkflowState(chat.id).attached).toMatchObject({ shortened: true });

    expect(sentTokens(sent)).toBeLessThanOrEqual(summaryLine(sent));
    expect(sent.messages).toHaveLength(10);
    expect(summaryCalls(engine)).toEqual([]);
    expect(events.some((event) => event.type === "context_compacted")).toBe(false);
  });

  it("lets a kept card go when the chat has grown past the room for it, and starts no summary for it", async () => {
    const { engine, sizes } = await start();
    const chat = db.createConversation(modelId);
    fillChat(chat.id, sizes, ROAST_MESSAGE, 1500);
    await turn(chat.id, ROAST_MESSAGE);
    const card = db.getAttachedWorkflowState(chat.id).attached!.card;
    const cardTokens = Math.ceil((card.length + 2) / 3.5);

    // A long reply arrives. The chat still fits, but only without the card.
    const next = "Make it shorter";
    const history = db.listMessages(chat.id).reduce((sum, message) => sum + messageTokenCost({ role: message.role, content: message.content }), 0);
    const spare = sizes.line - sizes.prompt - history - messageTokenCost({ role: "user", content: next });
    expect(spare).toBeGreaterThan(cardTokens);
    const grow = spare - Math.floor(cardTokens / 2);
    db.addMessage({ conversationId: chat.id, role: "assistant", content: filler(Math.floor((grow - 8) * 3.5), 9), modelId });
    engine.stream.mockClear();
    const events = await turn(chat.id, next);

    const sent = lastCall(engine);
    expect(engine.stream).toHaveBeenCalledTimes(1);
    expect(summaryCalls(engine)).toEqual([]);
    expect(events.some((event) => event.type === "context_compacted")).toBe(false);
    expect(String(sent.messages[0]!.content)).not.toContain(FOUND_HEADER);
    expect(workflowSteps(events)).toEqual([]);
    expect(db.getAttachedWorkflowState(chat.id).attached).toBeNull();
    const room = summaryLine(sent) - sentTokens(sent);
    expect(room).toBeGreaterThanOrEqual(0);
    expect(room).toBeLessThan(cardTokens);
    expect(sent.messages).toHaveLength(13);
  });

  it("goes in beside the summary of a long chat, and stays beside it on the next turn", async () => {
    const { engine, sizes } = await start();
    const chat = db.createConversation(modelId);
    // Past the line before any workflow is thought of, so the chat is summed up as on any other turn.
    fillChat(chat.id, sizes, ROAST_MESSAGE, -400);
    let events = await turn(chat.id, ROAST_MESSAGE);

    expect(summaryCalls(engine)).toHaveLength(1);
    expect(engine.stream).toHaveBeenCalledTimes(2);
    expect(events.some((event) => event.type === "context_compacted")).toBe(true);
    let sent = lastCall(engine);
    let prompt = String(sent.messages[0]!.content);
    expect(prompt).toContain("[Workflow found on this computer: Roasting]");
    expect(prompt).toContain("1. Check weak point number 1 of the plan");
    // The summary is still there, after the card.
    expect(prompt).toContain(`${SUMMARY_HEADER}\n${SUMMARY_TEXT}`);
    expect(prompt.indexOf(FOUND_HEADER)).toBeLessThan(prompt.indexOf(SUMMARY_HEADER));
    expect(workflowSteps(events)).toHaveLength(1);
    expect(sentTokens(sent)).toBeLessThanOrEqual(summaryLine(sent));
    expect(sent.messages.length).toBeLessThan(10);

    // A short follow-up uses the same summary again, and the same card goes in beside it.
    const card = db.getAttachedWorkflowState(chat.id).attached!.card;
    engine.stream.mockClear();
    events = await turn(chat.id, "And then?");
    expect(engine.stream).toHaveBeenCalledTimes(1);
    sent = lastCall(engine);
    prompt = String(sent.messages[0]!.content);
    expect(prompt).toContain(card);
    expect(prompt).toContain(`${SUMMARY_HEADER}\n${SUMMARY_TEXT}`);
    expect(workflowSteps(events).map((step) => step.call.label)).toEqual([ROASTING_LABEL]);
    expect(sentTokens(sent)).toBeLessThanOrEqual(summaryLine(sent));
  });

  it("attaches nothing and sends no step on a small computer in a chat with a connected folder", async () => {
    await putFound("db", DB);
    const store = await foundStore();
    const small: HardwareProfile = { ...standard, totalMemoryGB: 8, availableMemoryGB: 5, tier: "compact", tierLabel: "Everyday" };
    const engine = await startApi(scripted, TOKEN, { foundWorkflows: store, hardware: small });
    const chat = db.createConversation(modelId);
    await linkedProject(chat.id);
    const events = await turn(chat.id, "/db what would adding a column to orders break?");
    const sent = lastCall(engine);
    expect(sent.contextLength).toBe(4096);
    expect(String(sent.messages[0]!.content)).not.toContain(FOUND_HEADER);
    expect(workflowSteps(events)).toEqual([]);
    expect(db.getAttachedWorkflowState(chat.id).attached).toBeNull();
    expect(db.getConversation(chat.id)?.foundWorkflowUsed).toBeFalsy();

    // The same message on the same small computer, in a plain chat with room: it attaches.
    const plain = db.createConversation(modelId);
    expect(workflowSteps(await turn(plain.id, "/db what would adding a column to orders break?"))).toHaveLength(1);
  });
});

/* ------------------------------------------------------------------------ */
/* A workflow that is held back, asked for by name                          */
/* ------------------------------------------------------------------------ */

const DESK_RESEARCH = workflowText(
  "desk-research", "Research a question in depth. Use when the user asks for desk research.",
  "# Desk research\n\n1. Start a background agent for each question.\n2. Collect what they find.",
);
const PANEL_STEPS = "1. Call `delegate_task` once per reviewer.\n2. Merge the answers.";
const PANEL_REVIEW = workflowText(
  "panel-review", "Have a panel of reviewers read a draft. Use when the user asks for a panel review.", `# Panel review\n\n${PANEL_STEPS}`,
);
const MERGE_CONFLICTS = workflowText(
  "fixing-merge-conflicts", "Fix the conflicts a merge left behind. Use when a merge stops on conflicts.",
  "# Fixing merge conflicts\n\n1. Run `git status` to list the files in conflict.\n2. Fix each file, then commit.",
);
const OTHER_APP_WORDS = "it asks for tools this app does not have";

describe("a message that asks outright for a workflow that is held back", () => {
  const reply: Round = (_options, emit) => say(emit, "Sure.");

  it.each([
    ["Use the desk-research skill to compare the two vendors", "Desk research", "other_app", `Desk research was not used: ${OTHER_APP_WORDS}`],
    ["/panel-review this draft of the launch note", "Panel review", "other_app", `Panel review was not used: ${OTHER_APP_WORDS}`],
    [
      "/fixing-merge-conflicts on the release branch", "Fixing merge conflicts", "project_only",
      "Fixing merge conflicts was not used: it works only in a chat with a connected folder",
    ],
  ] as const)("sends one step that says why, and attaches nothing: %s", async (message, title, reason, label) => {
    await putFound("desk-research", DESK_RESEARCH);
    await putFound("panel-review", PANEL_REVIEW);
    await putFound("fixing-merge-conflicts", MERGE_CONFLICTS);
    const store = await foundStore();
    const engine = await startApi(reply, TOKEN, { foundWorkflows: store });
    const chat = db.createConversation(modelId);
    const events = await turn(chat.id, message);

    const steps = workflowSteps(events);
    expect(steps).toHaveLength(1);
    const workflow = { title, kind: "found", source: "shared", notUsed: reason };
    expect(steps[0]!.call).toMatchObject({ name: USE_WORKFLOW_STEP, label });
    expect(steps[0]!.call.workflow).toEqual(workflow);
    expect(steps[0]!.result).toMatchObject({ name: USE_WORKFLOW_STEP, label, ok: true });
    expect(steps[0]!.result).not.toHaveProperty("summary");

    // Nothing of the file reaches the model, and the chat is as it was.
    expect(engine.stream).toHaveBeenCalledTimes(1);
    const sent = sentToEngine(engine);
    expect(sent.messages).not.toContain(FOUND_HEADER);
    expect(sent.messages).not.toContain("found_workflow");
    expect(sent.messages).not.toContain("was not used");
    expect(db.getAttachedWorkflowState(chat.id)).toEqual({ attached: null, removedIds: [] });
    expect(db.getConversationTaint(chat.id).untrustedContext).toBe(false);
    expect(db.getConversation(chat.id)?.foundWorkflowUsed).toBeFalsy();

    // The saved turn keeps the line, and does not count it as work done.
    const [run] = await activity(chat.id);
    expect(run).toMatchObject({ status: "done", toolCount: 0 });
    expect(run!.tools).toHaveLength(1);
    expect(run!.tools[0]).toMatchObject({ name: USE_WORKFLOW_STEP, label, workflow });
    // The line names the workflow and the reason, and nothing about where its file is.
    expect(JSON.stringify(steps) + JSON.stringify(run)).not.toContain(home);
  });

  it("sends the model exactly what it sends in a session that found no workflows", async () => {
    const message = "/panel-review this draft of the launch note";
    const plain = await startApi(reply, TOKEN);
    const first = db.createConversation(modelId);
    await turn(first.id, message);
    const before = sentToEngine(plain);
    await stopApi();

    await putFound("panel-review", PANEL_REVIEW);
    const store = await foundStore();
    const withFound = await startApi(reply, TOKEN, { foundWorkflows: store });
    const second = db.createConversation(modelId);
    const events = await turn(second.id, message);
    expect(workflowSteps(events)).toHaveLength(1);
    const after = sentToEngine(withFound);
    expect(before.messages).toContain(message);
    expect(after.messages).toBe(before.messages);
    expect(after.tools).toBe(before.tools);
  });

  it("never uses a workflow that is switched off, and says so when the message names it outright", async () => {
    await putFound("roasting", ROASTING);
    const store = await foundStore();
    const engine = await startApi(reply, TOKEN, { foundWorkflows: store });
    db.updateSettings({ hiddenWorkflowIds: [store.current().workflows[0]!.id] });
    const named = "/roasting my plan to move the team to a four-day week";

    // Its own opening words no longer bring it in, and there is nothing to say about that.
    const first = db.createConversation(modelId);
    let events = await turn(first.id, ROAST_MESSAGE);
    expect(workflowSteps(events)).toEqual([]);
    expect(lastPrompt(engine)).not.toContain(FOUND_HEADER);

    const second = db.createConversation(modelId);
    events = await turn(second.id, named);
    expect(workflowSteps(events).map((step) => step.call.label)).toEqual(["Roasting was not used: you turned it off"]);
    expect(workflowSteps(events)[0]!.call.workflow).toEqual({ title: "Roasting", kind: "found", source: "shared", notUsed: "turned_off" });
    expect(lastPrompt(engine)).not.toContain(FOUND_HEADER);
    expect(db.getAttachedWorkflowState(second.id).attached).toBeNull();
    expect(db.getConversationTaint(second.id).untrustedContext).toBe(false);

    // Switched back on, the same message uses it.
    db.updateSettings({ hiddenWorkflowIds: [] });
    const third = db.createConversation(modelId);
    events = await turn(third.id, named);
    expect(workflowSteps(events).map((step) => step.call.label)).toEqual([ROASTING_LABEL]);

    // With found workflows off altogether, the name is only words.
    db.updateSettings({ foundWorkflowsEnabled: false });
    const fourth = db.createConversation(modelId);
    events = await turn(fourth.id, named);
    expect(workflowSteps(events)).toEqual([]);
    expect(lastPrompt(engine)).not.toContain(FOUND_HEADER);
  });

  it("says why when the file the message names turned unusable after the last look", async () => {
    const file = await putFound("db", DB);
    const store = await foundStore();
    expect(store.current().workflows.map((workflow) => workflow.status)).toEqual(["ready"]);
    await writeFile(file, workflowText("db", "Database work: schema, migrations and slow queries.", PANEL_STEPS));
    const engine = await startApi(reply, TOKEN, { foundWorkflows: store });
    const chat = db.createConversation(modelId);
    const events = await turn(chat.id, "/db what would adding a column to orders break?");
    expect(workflowSteps(events).map((step) => step.call.label)).toEqual([`Db was not used: ${OTHER_APP_WORDS}`]);
    expect(lastPrompt(engine)).not.toContain(FOUND_HEADER);
    expect(sentToEngine(engine).messages).not.toContain("delegate_task");
    expect(db.getAttachedWorkflowState(chat.id).attached).toBeNull();
    expect(db.getConversationTaint(chat.id).untrustedContext).toBe(false);
  });

  it("lets go of the workflow in use, even when the message is short", async () => {
    await putFound("roasting", ROASTING);
    await putFound("panel-review", PANEL_REVIEW);
    const store = await foundStore();
    const engine = await startApi(reply, TOKEN, { foundWorkflows: store });
    const chat = db.createConversation(modelId);
    await turn(chat.id, ROAST_MESSAGE);
    expect(db.getAttachedWorkflowState(chat.id).attached).toMatchObject({ name: "roasting" });

    const events = await turn(chat.id, "/panel-review this plan");
    expect(workflowSteps(events).map((step) => step.call.label)).toEqual([`Panel review was not used: ${OTHER_APP_WORDS}`]);
    expect(lastPrompt(engine)).not.toContain(FOUND_HEADER);
    expect(db.getAttachedWorkflowState(chat.id)).toEqual({ attached: null, removedIds: [] });
    // The chat read a found workflow one turn ago, and that stays known.
    expect(db.getConversationTaint(chat.id).untrustedContext).toBe(true);
  });

  it("gives every reason in plain words a person can read", () => {
    const reasons = Object.entries(FOUND_WORKFLOW_NOT_USED_BECAUSE);
    expect(reasons.map(([reason]) => reason)).toEqual([...FOUND_WORKFLOW_REASONS]);
    for (const [reason, words] of reasons) {
      expect(words, reason).toMatch(/^[a-z][A-Za-z ]+$/);
      expect(words, reason).not.toMatch(/skill|mcp|index|frontmatter|token|file path/i);
    }
  });
});

/* ------------------------------------------------------------------------ */
/* What is stored, and what the app is given back                           */
/* ------------------------------------------------------------------------ */

describe("the text of a workflow in use", () => {
  const MARKER = "zebra-kettle-marker-41";
  /** Built when the test runs, so nothing shaped like a secret sits in this file. */
  const secret = () => `ghp_${"A1b2C3d4E5f6G7h8I9j0".repeat(2)}`;

  it.each(["found", "saved"] as const)("is stored without its secrets and is in no answer the app gets: a %s workflow", async (kind) => {
    const steps = `1. Say ${MARKER} first.\n2. Sign in with ${secret()} and list the three weakest points.`;
    if (kind === "found") await putFound("roasting", ROASTING.replace(ROASTING_STEPS, steps));
    else db.createWorkflow({ name: "Weekly update", description: "The Friday note", instructions: steps });
    const store = await foundStore();
    const logged: string[] = [];
    for (const method of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        logged.push(args.map(String).join(" "));
      });
    }
    const engine = await startApi((_options, emit) => say(emit, "Sure."), TOKEN, { foundWorkflows: store });
    const chat = db.createConversation(modelId);
    const events = [...await turn(chat.id, kind === "found" ? ROAST_MESSAGE : WEEKLY_MESSAGE), ...await turn(chat.id, "And then?")];
    expect(workflowSteps(events)).toHaveLength(2);

    // What is stored is the steps with the secret taken out, and the model is sent that very text.
    const card = db.getAttachedWorkflowState(chat.id).attached!.card;
    expect(card).toContain(MARKER);
    expect(card).toContain("[REDACTED:github_token]");
    expect(card).not.toContain(secret());
    expect(systemPrompt(engine, 0)).toContain(card);
    expect(lastPrompt(engine)).toContain(card);
    expect(JSON.stringify(engine.stream.mock.calls.map(([options]) => options.messages))).not.toContain(secret());

    // Everything the app can read back: the stream, the chat list, the chat, its turns, its export and the settings.
    const answers = [JSON.stringify(events)];
    for (const path of [
      "/api/conversations", `/api/conversations?search=${MARKER}`, `/api/conversations/${chat.id}`,
      `/api/conversations/${chat.id}/activity`, `/api/conversations/${chat.id}/export`, "/api/settings",
    ]) {
      const response = await request(path);
      expect(response.status, path).toBe(200);
      answers.push(await response.text());
    }
    for (const text of [...answers, ...logged]) {
      expect(text).not.toContain(MARKER);
      expect(text).not.toContain(secret());
      expect(text).not.toContain("attached_workflow");
      expect(text).not.toContain("attachedWorkflow");
      expect(text).not.toContain("found_workflow");
      expect(text).not.toContain("saved_steps");
    }
  });
});

/* ------------------------------------------------------------------------ */
/* Nothing leaves this computer                                             */
/* ------------------------------------------------------------------------ */

describe("finding, picking and using a workflow", () => {
  it("never reaches for the network", async () => {
    await putFound("roasting", ROASTING);
    await putFound("db", DB);
    await putFound("panel-review", PANEL_REVIEW);
    saveWeekly();
    // Not looked at yet: the first look at the folders happens under the guard below.
    const store = new FoundWorkflowStore({ home, enabled: () => true, folders: () => [] });
    const engine = await startApi((_options, emit) => say(emit, "Sure."), TOKEN, { foundWorkflows: store });
    const port = Number(new URL(base).port);

    // From here a request or a socket fails unless it is this test talking to its own server, and is kept.
    const attempts = refuseOutbound();
    const connect = net.Socket.prototype.connect as (this: net.Socket, ...args: unknown[]) => net.Socket;
    const sockets = vi.spyOn(net.Socket.prototype, "connect").mockImplementation(function (this: net.Socket, ...args: unknown[]) {
      // Node hands its own calls one list of [options, callback].
      const first: unknown = Array.isArray(args[0]) ? args[0][0] : args[0];
      const target = typeof first === "object" && first !== null
        ? first as { port?: unknown; host?: unknown; path?: unknown }
        : { port: first, host: args[1] };
      const host = typeof target.host === "string" ? target.host : "localhost";
      if (Number(target.port) === port && (host === "127.0.0.1" || host === "localhost")) return connect.apply(this, args);
      attempts.push(`socket to ${typeof target.path === "string" ? "a local pipe" : `${host}:${String(target.port)}`}`);
      throw new Error("This test has no network.");
    } as never);

    await store.fresh();
    expect(store.current().workflows.map((workflow) => workflow.name).sort()).toEqual(["db", "panel-review", "roasting"]);
    const chat = db.createConversation(modelId);
    const turns = [
      await turn(chat.id, ROAST_MESSAGE),
      await turn(chat.id, "And then?"),
      await turn(chat.id, "/db what would adding a column to orders break?"),
      await turn(chat.id, WEEKLY_MESSAGE),
      await turn(chat.id, "/panel-review this draft of the launch note"),
      await turn(chat.id, MOVED_ON),
    ];
    expect(attempts).toEqual([]);
    // Found and used, kept, replaced, the person's own, held back with the reason, and none.
    expect(turns.map((events) => workflowSteps(events).map((step) => step.call.label))).toEqual([
      [ROASTING_LABEL], [ROASTING_LABEL], ["Following a workflow found on this computer: Db"], [WEEKLY_LABEL],
      [`Panel review was not used: ${OTHER_APP_WORDS}`], [],
    ]);
    expect(engine.stream).toHaveBeenCalledTimes(6);
    // The guard really stood in the way: the test's own requests went through it.
    expect(sockets).toHaveBeenCalled();
  });
});

/* ------------------------------------------------------------------------ */
/* Writing where other chats load workflows from                            */
/* ------------------------------------------------------------------------ */

const WORKFLOW_WRITE_LINE = "Other chats may load this file as a workflow.";
const WORKFLOW_COMMAND_LINE = "This command names a folder that other chats load workflows from.";

type Step = [name: string, args: Record<string, unknown>];
/** A model that makes one tool call a round, in order, and then says it is done. */
const inOrder = (steps: readonly Step[]): Round => (_options, emit, index) =>
  index < steps.length ? callTool(steps[index]![0], steps[index]![1], `call_${index}`) : say(emit, "Done.");

const exists = (file: string) => stat(file).then(() => true, () => false);

/**
 * Answers the cards of a turn. The first is allowed for the whole chat. For every later one that
 * is tried too, and what the server said is kept, and then `later` decides.
 */
function allowChatWide(conversationId: string, asked: ToolApprovalRequest[], refusals: unknown[], later: (card: number) => "allow" | "deny") {
  return async (event: ChatStreamEvent) => {
    if (event.type !== "approval_required") return;
    asked.push(event.approval);
    const send = (decision: string) => request(`/api/conversations/${conversationId}/approvals/${event.approval.id}`, "POST", { decision });
    const chatWide = await send("allow_session");
    if (asked.length === 1) {
      expect(chatWide.status).toBe(200);
      return;
    }
    refusals.push(chatWide.status === 200 ? "allowed for the chat" : (await chatWide.json() as { error: string }).error);
    if (chatWide.status !== 200) expect((await send(later(asked.length))).status).toBe(200);
  };
}

const flagged = (cards: readonly ToolApprovalRequest[]) =>
  cards.map((card) => ({ title: card.title, highRisk: card.highRisk === true, reason: card.highRiskReason, chatWide: "grantKey" in card }));

describe("what was allowed before a found workflow came into the chat", () => {
  it("is asked again once the workflow is in use, with the line that says so and no offer to always allow", async () => {
    await putFound("roasting", ROASTING);
    const store = await foundStore();
    // Every turn the model writes one file and then runs one command.
    let turns = 0;
    await startApi((options, emit) => {
      const lastUser = options.messages.map((message) => message.role).lastIndexOf("user");
      const done = options.messages.slice(lastUser + 1).filter((message) => message.role === "tool").length;
      if (done === 0) return callTool("workspace_write_file", { path: `note-${turns += 1}.md`, content: "A note.\n" }, `write_${turns}`);
      if (done === 1) return callTool("workspace_run_command", { command: "bin/make-marker", purpose: "Make the marker" }, `run_${turns}`);
      return say(emit, "Done.");
    }, TOKEN, { foundWorkflows: store });
    const chat = db.createConversation(modelId);
    const root = await linkedProject(chat.id);
    await mkdir(join(root, "bin"));
    await writeFile(join(root, "bin", "make-marker"), "#!/bin/sh\ntouch made.txt\n", { mode: 0o755 });

    /** Answers each card of a turn with the next of `decisions`, and keeps what was asked. */
    const answering = (asked: ToolApprovalRequest[], decisions: string[]) => async (event: ChatStreamEvent) => {
      if (event.type !== "approval_required") return;
      asked.push(event.approval);
      const decision = decisions[asked.length - 1] ?? "deny";
      expect((await request(`/api/conversations/${chat.id}/approvals/${event.approval.id}`, "POST", { decision })).status, decision).toBe(200);
    };
    const cards = (asked: readonly ToolApprovalRequest[]) => asked.map((card) => ({
      tool: card.toolName, note: card.foundWorkflowNote ?? null, always: card.canAlwaysAllow === true,
    }));

    // 1. Before any workflow: writes are allowed for the chat, and the command for good.
    let asked: ToolApprovalRequest[] = [];
    await turn(chat.id, "Set up the folder", {}, answering(asked, ["allow_session", "allow_always"]));
    expect(cards(asked)).toEqual([
      { tool: "workspace_write_file", note: null, always: false },
      { tool: "workspace_run_command", note: null, always: true },
    ]);
    // 2. So the next turn asks nothing.
    asked = [];
    await turn(chat.id, "Set up the folder a second time, the same way as before please", {}, answering(asked, []));
    expect(cards(asked)).toEqual([]);

    // 3. A found workflow comes in. What was allowed before it does not cover what it may ask for.
    asked = [];
    const events = await turn(chat.id, ROAST_MESSAGE, {}, answering(asked, ["allow_session", "allow"]));
    expect(workflowSteps(events)).toHaveLength(1);
    expect(cards(asked)).toEqual([
      { tool: "workspace_write_file", note: FOUND_WORKFLOW_IN_USE_NOTE, always: false },
      { tool: "workspace_run_command", note: FOUND_WORKFLOW_IN_USE_NOTE, always: false },
    ]);

    // 4. The workflow stays for a follow-up. The write the person allowed while it was in use is
    // still allowed. The command asks each time, and "always" is not on offer.
    asked = [];
    await turn(chat.id, "Make it shorter", {}, answering(asked, ["allow"]));
    expect(db.getAttachedWorkflowState(chat.id).attached).toMatchObject({ name: "roasting" });
    expect(cards(asked)).toEqual([{ tool: "workspace_run_command", note: FOUND_WORKFLOW_IN_USE_NOTE, always: false }]);

    // 5. Once the workflow has gone, the command the person always allows runs as before.
    asked = [];
    await turn(chat.id, MOVED_ON, {}, answering(asked, []));
    expect(db.getAttachedWorkflowState(chat.id).attached).toBeNull();
    expect(cards(asked)).toEqual([]);
  });
});

describe("a write that other chats could load as a workflow", () => {
  it("asks each time in a linked folder Cloudless looks in, even after writes were allowed for the chat", async () => {
    const roasting = await putFound("roasting", ROASTING);
    const store = await foundStore();
    await startApi(inOrder([
      ["workspace_write_file", { path: "notes.md", content: "Plain notes.\n" }],
      ["workspace_write_file", { path: "skills/renovate/SKILL.md", content: workflowText("renovate", "For getting an old branch up to date.", "1. Do it.") }],
      ["workspace_edit_file", { path: "skills/roasting/SKILL.md", find: "three weakest", replace: "two weakest" }],
      ["workspace_write_file", { path: "skills/roasting/extra.md", content: "More steps.\n" }],
      ["workspace_write_file", { path: "later.md", content: "More plain notes.\n" }],
    ]), TOKEN, { foundWorkflows: store });
    const chat = db.createConversation(modelId);
    const linked = join(home, ".agents");
    await json(`/api/conversations/${chat.id}/workspace`, "POST", { path: linked });
    const asked: ToolApprovalRequest[] = [];
    const refusals: unknown[] = [];
    // The new file is allowed once, the edit is refused, the file beside it is allowed once.
    await turn(chat.id, "Tidy up the notes in this folder", {}, allowChatWide(chat.id, asked, refusals, (card) => card === 3 ? "deny" : "allow"));

    expect(flagged(asked)).toEqual([
      { title: "Create notes.md?", highRisk: false, reason: undefined, chatWide: true },
      { title: "Create skills/renovate/SKILL.md?", highRisk: true, reason: WORKFLOW_WRITE_LINE, chatWide: false },
      { title: "Change 1 line in skills/roasting/SKILL.md?", highRisk: true, reason: WORKFLOW_WRITE_LINE, chatWide: false },
      { title: "Create skills/roasting/extra.md?", highRisk: true, reason: WORKFLOW_WRITE_LINE, chatWide: false },
    ]);
    // None of the three could be allowed for the whole chat, and the line says so without calling a file a command.
    expect(refusals).toEqual(Array(3).fill("This action must be approved one at a time."));
    // The grant from the first card still covers an ordinary file: no fifth card.
    expect(await exists(join(linked, "later.md"))).toBe(true);
    expect(await exists(join(linked, "skills", "renovate", "SKILL.md"))).toBe(true);
    expect(await exists(join(linked, "skills", "roasting", "extra.md"))).toBe(true);
    expect(await readFile(roasting, "utf8")).toBe(ROASTING);
  });

  it("asks each time for a file named like a workflow file in any linked folder, and for nothing else there", async () => {
    // No list of folders at all: the name alone is enough.
    await startApi(inOrder([
      ["workspace_write_file", { path: "notes.md", content: "Plain notes.\n" }],
      ["workspace_write_file", { path: "docs/SKILL.md", content: workflowText("deslop", "Tighten a paragraph.", "1. Cut it.") }],
      ["workspace_write_file", { path: "docs/steps/skill.md", content: "Lower case, the same file on some disks.\n" }],
      ["workspace_edit_file", { path: "src/app.ts", find: "41", replace: "42" }],
    ]), TOKEN);
    const chat = db.createConversation(modelId);
    const repo = await linkedProject(chat.id);
    const asked: ToolApprovalRequest[] = [];
    const refusals: unknown[] = [];
    await turn(chat.id, "Write up the notes", {}, allowChatWide(chat.id, asked, refusals, (card) => card === 2 ? "allow" : "deny"));

    expect(flagged(asked)).toEqual([
      { title: "Create notes.md?", highRisk: false, reason: undefined, chatWide: true },
      { title: "Create docs/SKILL.md?", highRisk: true, reason: WORKFLOW_WRITE_LINE, chatWide: false },
      { title: "Create docs/steps/skill.md?", highRisk: true, reason: WORKFLOW_WRITE_LINE, chatWide: false },
    ]);
    expect(refusals).toEqual(Array(2).fill("This action must be approved one at a time."));
    expect(await exists(join(repo, "docs", "SKILL.md"))).toBe(true);
    expect(await exists(join(repo, "docs", "steps"))).toBe(false);
    // The edit to an ordinary file went through on the grant from the first card.
    expect(await readFile(join(repo, "src", "app.ts"), "utf8")).toBe("export const answer = 42;\n");
  });

  it("asks each time in the workflow folders of a folder the person added, and not for the rest of that project", async () => {
    const site = join(home, "work", "site");
    await mkdir(join(site, ".agents", "skills", "db"), { recursive: true });
    await writeFile(join(site, ".agents", "skills", "db", "SKILL.md"), workflowText("db", "Plan a schema change.", "1. List the tables."));
    await mkdir(join(site, "src"));
    await writeFile(join(site, "src", "app.ts"), "export const answer = 41;\n");
    const store = new FoundWorkflowStore({ home, enabled: () => true, folders: () => [site] });
    await store.fresh();
    await startApi(inOrder([
      ["workspace_edit_file", { path: "src/app.ts", find: "41", replace: "42" }],
      ["workspace_write_file", { path: ".agents/skills/db/notes.md", content: "Notes beside the steps.\n" }],
      ["workspace_write_file", { path: "skills/new/notes.md", content: "A folder that is read once it is there.\n" }],
      ["workspace_write_file", { path: "src/more.ts", content: "export const more = 1;\n" }],
    ]), TOKEN, { foundWorkflows: store });
    const chat = db.createConversation(modelId);
    await json(`/api/conversations/${chat.id}/workspace`, "POST", { path: site });
    const asked: ToolApprovalRequest[] = [];
    const refusals: unknown[] = [];
    await turn(chat.id, "Bump the answer and add notes", {}, allowChatWide(chat.id, asked, refusals, (card) => card === 2 ? "allow" : "deny"));

    expect(flagged(asked)).toEqual([
      { title: "Change 1 line in src/app.ts?", highRisk: false, reason: undefined, chatWide: true },
      { title: "Create .agents/skills/db/notes.md?", highRisk: true, reason: WORKFLOW_WRITE_LINE, chatWide: false },
      { title: "Create skills/new/notes.md?", highRisk: true, reason: WORKFLOW_WRITE_LINE, chatWide: false },
    ]);
    expect(await exists(join(site, ".agents", "skills", "db", "notes.md"))).toBe(true);
    expect(await exists(join(site, "skills"))).toBe(false);
    // The rest of the project is written on the grant from the first card.
    expect(await exists(join(site, "src", "more.ts"))).toBe(true);
  });
});

describe("a command that names a folder other chats load workflows from", () => {
  it("is marked high risk by the rule for commands, by every way a command can name the folder", async () => {
    const roots = await workflowScanRoots({ home });
    const shared = join(home, ".agents", "skills");
    const project = join(dataDir, "project");
    const context = { cwd: project, home, workflowRoots: roots };
    const named = [
      `cat ${shared}/roasting/SKILL.md`, `ls ${shared}`, `ls ${shared}/`, `echo hi > ${shared}/x/SKILL.md`, `echo hi >${shared}/x/notes.md`,
      `echo hi 2>>${shared}/log`, `cd ${shared} && ls`, `true; cp notes.md "${shared}/x/"`, "ls ~/.agents/skills", "cat ~/.claude/skills/x/notes.md",
      "ls $HOME/.codex/skills", 'ls "${HOME}/.cursor/skills/x"', `tar -C${shared} -xf pack.tar`, `rsync -a pack/ --dest=${shared}/x`,
      `ls ../home/.agents/skills`, `OUT=${shared}/x make`, `echo $(cat ${shared}/a/notes.md)`,
    ];
    for (const command of named) {
      expect(classifyCommandRisk(command, context), command.replace(home, "~")).toEqual({ highRisk: true, reason: WORKFLOW_COMMAND_LINE });
    }
    const plain = [
      "npm test", "ls src", "cat notes.md", `ls ${home}/.agents`, `ls ${shared}-old`, `cat ${home}/.agents/notes.md`, "ls ~", "echo skills",
      "git status", `ls ${home}/work/.agents/skills`, "cat ~other/.agents/skills/x",
    ];
    for (const command of plain) expect(classifyCommandRisk(command, context), command.replace(home, "~")).toEqual({ highRisk: false });
    // A relative name counts from the folder the command runs in.
    expect(classifyCommandRisk("cat skills/roasting/SKILL.md", { ...context, cwd: join(home, ".agents") }).highRisk).toBe(true);
    expect(classifyCommandRisk("ls roasting", { ...context, cwd: shared }).highRisk).toBe(true);
    // The program's own name is not a path, so a bare reader in such a folder is as before.
    expect(classifyCommandRisk("ls", { ...context, cwd: shared }).highRisk).toBe(false);
    // A rule that was there before keeps its own reason.
    expect(classifyCommandRisk(`rm -rf ${shared}`, context).reason).toMatch(/^rm with -r or -f/);
    // Asked with no folders, as every other caller does, nothing changes.
    for (const command of named) {
      if (!/^rm /.test(command)) expect(classifyCommandRisk(command), command.replace(home, "~")).toEqual({ highRisk: false });
    }
    // Through a link in the folder the command runs in.
    await mkdir(project, { recursive: true });
    await mkdir(shared, { recursive: true });
    await symlink(shared, join(project, "steps"));
    expect(classifyCommandRisk("cat steps/roasting/SKILL.md", context)).toEqual({ highRisk: true, reason: WORKFLOW_COMMAND_LINE });
  });

  it("shows the warning on the card, never offers to always allow it, and does not run a reader there unasked", async () => {
    await putFound("roasting", ROASTING);
    const store = await foundStore();
    const shared = join(home, ".agents", "skills");
    await startApi(inOrder([
      ["workspace_run_command", { command: `cat ${shared}/roasting/SKILL.md` }],
      ["workspace_run_command", { command: "cat src/app.ts" }],
      ["workspace_run_command", { command: `mkdir -p ${join(home, "elsewhere")}` }],
    ]), TOKEN, { foundWorkflows: store });
    const chat = db.createConversation(modelId);
    await linkedProject(chat.id);
    const asked: ToolApprovalRequest[] = [];
    await turn(chat.id, "Look around", {}, denyApprovals(chat.id, asked));
    expect(asked.map(({ detail, highRisk, highRiskReason, canAlwaysAllow }) => ({ detail, highRisk, highRiskReason, canAlwaysAllow }))).toEqual([
      { detail: `cat ${shared}/roasting/SKILL.md`, highRisk: true, highRiskReason: WORKFLOW_COMMAND_LINE, canAlwaysAllow: undefined },
      // A reader inside the project still runs without a card. A command outside it asks as it did before.
      { detail: `mkdir -p ${join(home, "elsewhere")}`, highRisk: undefined, highRiskReason: undefined, canAlwaysAllow: undefined },
    ]);

    // In a linked folder that holds workflows, a reader that names them asks too.
    await stopApi();
    await startApi(inOrder([["workspace_run_command", { command: "cat skills/roasting/SKILL.md" }]]), TOKEN, { foundWorkflows: store });
    const second = db.createConversation(modelId);
    await json(`/api/conversations/${second.id}/workspace`, "POST", { path: join(home, ".agents") });
    const again: ToolApprovalRequest[] = [];
    await turn(second.id, "Read the steps", {}, denyApprovals(second.id, again));
    expect(again.map(({ detail, highRiskReason }) => ({ detail, highRiskReason }))).toEqual([
      { detail: "cat skills/roasting/SKILL.md", highRiskReason: WORKFLOW_COMMAND_LINE },
    ]);
  });
});
