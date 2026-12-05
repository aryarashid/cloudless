import { EventEmitter } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AppSettings, AttachedWorkflow, ChatStreamEvent, Conversation, FoundWorkflowsResponse, HardwareProfile, ModelState, RunRecord, SetupStatus,
  UseWorkflowStep,
} from "@cloudless/shared";
import type { ILlamaRuntime, IModelManager, ISetupOrchestrator } from "../engineTypes.js";
import { ensureCloudlessDirs, resolveCloudlessPaths } from "../paths.js";
import { createApiServer } from "../routes/api.js";
import { FoundWorkflowStore, WORKFLOW_FOLDER_REFUSALS } from "../runtime/foundWorkflows.js";
import { RunRecorder, sanitizeRunRecord, type RunStore } from "../runtime/runRecorder.js";
import { CloudlessDatabase, StoreValidationError } from "../storage/database.js";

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

/** An engine that is ready and never asked to reply: these tests only use settings and storage routes. */
function fakeEngine(dataDir: string) {
  const model: ModelState = {
    definition, recommended: true, recommendedRole: "fast", status: "installed",
    downloadedBytes: definition.sizeBytes, totalBytes: definition.sizeBytes, progress: 1,
    speedBytesPerSec: 0, etaSeconds: null, error: null, isActive: true, isLoading: false,
    localPath: path.join(dataDir, "models", definition.hfFile),
  };
  const modelManager: IModelManager = Object.assign(new EventEmitter(), {
    initialize: async () => {}, getHardware: () => hardware, getModels: () => [model],
    getModel: (id: string) => id === modelId ? model : undefined,
    getRecommendedModels: () => [model], getInstalledModels: () => [model],
    startDownload: async () => model, cancelDownload: async () => {}, deleteModel: async () => {},
    markActive: () => {}, getCatalog: () => [definition],
  });
  const runtimePath = path.join(dataDir, "runtime", "llama-server");
  const runtimeInfo = { ready: true, source: "bundled" as const, path: runtimePath, progress: 1 };
  const runtime: ILlamaRuntime = Object.assign(new EventEmitter(), {
    detectRuntime: async () => runtimeInfo, ensureRuntime: async () => runtimePath,
    getRuntimeInfo: () => runtimeInfo, getActiveModelId: () => modelId, getLoadingModelId: () => null,
    ensureModelLoaded: async () => {},
    streamChatCompletion: async () => ({
      engine: "llama" as const, loadMs: null, promptTokensPerSecond: null,
      content: "", reasoning: null, reasoningDurationMs: null, tokensPerSecond: 0, aborted: false,
    }),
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
  return { modelManager, runtime, setup };
}

type Kind = "sqlite" | "json";
const KINDS: Kind[] = ["sqlite", "json"];

const tmpDirs: string[] = [];
/** A fresh folder under the system temp folder. The real path, because the temp folder is a link on macOS. */
function makeTmpDir(prefix = "cloudless-found-"): string {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

let db: CloudlessDatabase | undefined;
let server: ReturnType<typeof createApiServer> | undefined;
let base = "";
let token: string | undefined;

async function stopApi() {
  // A look at the folders that is still running must finish before its home folder is removed.
  await store?.idle();
  store = undefined;
  if (!server) return;
  await server.closeAll();
  const api = server;
  await new Promise<void>((resolve, reject) => {
    api.close((error) => error ? reject(error) : resolve());
    api.closeAllConnections();
  });
  server = undefined;
}

afterEach(async () => {
  try {
    await stopApi();
    db?.close();
    db = undefined;
  } finally {
    vi.unstubAllEnvs();
    while (tmpDirs.length) rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

function openDb(kind: Kind, dir = makeTmpDir()): { db: CloudlessDatabase; file: string } {
  const file = path.join(dir, "cloudless.db");
  if (kind === "json") writeFileSync(`${file}.json`, JSON.stringify({ conversations: [], messages: [], settings: {} }));
  db = new CloudlessDatabase(file);
  return { db, file };
}

/** A home folder of the test's own, with nothing in it. No test here reads the real one. */
function makeHome(): string {
  const home = path.join(makeTmpDir("cloudless-home-"), "home");
  mkdirSync(home);
  return home;
}

/** The text of a workflow file. `marker` is a string that must never leave the server. */
function workflowText(name: string, description: string, steps = "1. Restate the plan in one line.\n2. List the three weakest points."): string {
  return ["---", `name: ${name}`, `description: ${description}`, "---", "", steps, ""].join("\n");
}

const DESCRIPTIONS: Record<string, string> = {
  roasting: "Pick a plan apart to find its weak points. Use when the user says 'roast'.",
  renovate: "For getting an old branch up to date. Use when asked to 'renovate'.",
  deslop: "Tighten a paragraph that reads as if a machine wrote it.",
  db: "Plan a schema change and write it as small steps.",
  "context-recap": "Sum up where the work stands. Use when the user says 'catch me up'.",
};

/** Writes `<root>/<name>/SKILL.md`. Each name gets its own text, so no two are taken for one workflow. */
function putWorkflow(root: string, name: string, text?: string): string {
  const folder = path.join(root, name);
  mkdirSync(folder, { recursive: true });
  const file = path.join(folder, "SKILL.md");
  writeFileSync(file, text ?? workflowText(name, DESCRIPTIONS[name] ?? `Steps for ${name}.`, `1. Do the first part of ${name}.\n2. Check it.`));
  return file;
}

/** The folder apps share, inside a test's home folder. */
const sharedRoot = (home: string) => path.join(home, ".agents", "skills");

let store: FoundWorkflowStore | undefined;

/**
 * Starts the API on a fresh data folder, or on `dataDir` to stand in for a restart. No token means
 * not privileged. With `home`, the server looks for workflows in that folder, as the real server
 * does in the real one.
 */
async function startApi(options: { apiToken?: string; kind?: Kind; dataDir?: string; home?: string } = {}) {
  const dataDir = options.dataDir ?? makeTmpDir();
  vi.stubEnv("CLOUDLESS_DATA_DIR", dataDir);
  vi.stubEnv("CLOUDLESS_API_TOKEN", "");
  const paths = resolveCloudlessPaths();
  await ensureCloudlessDirs(paths);
  if (options.kind === "json" && !options.dataDir) {
    writeFileSync(`${paths.dbPath}.json`, JSON.stringify({ conversations: [], messages: [], settings: {} }));
  }
  const opened = new CloudlessDatabase(paths.dbPath);
  db = opened;
  token = options.apiToken;
  store = options.home === undefined ? undefined : new FoundWorkflowStore({
    home: options.home,
    enabled: () => Boolean(options.apiToken) && opened.getSettings().foundWorkflowsEnabled !== false,
    folders: () => opened.getSettings().workflowFolders ?? [],
  });
  const api = createApiServer({
    db, paths, hardware, ...fakeEngine(dataDir), ...(token ? { apiToken: token } : {}), ...(store ? { foundWorkflows: store } : {}),
  });
  server = api;
  await new Promise<void>((resolve, reject) => {
    api.once("error", reject);
    api.listen(0, "127.0.0.1", resolve);
  });
  const address = api.address();
  if (!address || typeof address === "string") throw new Error("Expected a loopback port");
  base = `http://127.0.0.1:${address.port}`;
  return { dataDir, db, dbPath: paths.dbPath, store };
}

function request(route: string, method = "GET", body?: unknown) {
  return fetch(base + route, {
    method,
    headers: {
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...(token ? { "X-Cloudless-Token": token } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(8000),
  });
}

async function json<T = any>(route: string, method = "GET", body?: unknown): Promise<T> {
  const response = await request(route, method, body);
  expect(response.ok, `${method} ${route}: HTTP ${response.status}`).toBe(true);
  return response.json() as Promise<T>;
}

// Assembled at runtime so no literal credential sits in the source.
const SECRET = `ghp_${"A1b2C3d4E5f6G7h8I9j0".repeat(2)}`;
/** A string that appears only inside a stored card, so any response that holds it leaked the card. */
const MARKER = "zebra-kettle-marker-41";

const foundCard = (body: string) =>
  `[Workflow found on this computer: Roasting]\n<found_workflow untrusted='true' name='roasting'>\n${body}\n</found_workflow>`;

function foundWorkflow(over: Partial<AttachedWorkflow> = {}): AttachedWorkflow {
  return {
    workflowId: "f0a1b2c3d4e5f607", kind: "found", name: "roasting", title: "Roasting", source: "shared",
    card: foundCard(`Pick the plan apart. ${MARKER}`), contentHash: "a".repeat(64), shortened: false,
    messageId: "message-1", runId: "run-1", attachedAt: 1_700_000_000_000, ...over,
  };
}

function savedWorkflow(over: Partial<AttachedWorkflow> = {}): AttachedWorkflow {
  return {
    workflowId: "3d6f0a52-7c1b-4e88-9a41-5b2c8d7e9f10", kind: "saved", name: "Weekly update", title: "Weekly update",
    card: `[Your saved steps: Weekly update]\n<saved_steps>\n1. List what shipped. ${MARKER}\n</saved_steps>`,
    contentHash: "b".repeat(64), shortened: true, messageId: "message-2", runId: null, attachedAt: 1_700_000_000_500, ...over,
  };
}

/** The stored conversation row as the store holds it, read without going through `CloudlessDatabase`. */
function rawConversations(kind: Kind, file: string): Array<Record<string, unknown>> {
  if (kind === "json") return (JSON.parse(readFileSync(`${file}.json`, "utf8")) as { conversations: Array<Record<string, unknown>> }).conversations;
  const raw = new DatabaseSync(file);
  try {
    return raw.prepare("SELECT * FROM conversations").all() as Array<Record<string, unknown>>;
  } finally {
    raw.close();
  }
}

/* ------------------------------------------------------------------------ */
/* Settings                                                                 */
/* ------------------------------------------------------------------------ */

describe("found workflow settings", () => {
  it("has found workflows on by default and saves the switch when it is turned off", async () => {
    const { dbPath } = await startApi();
    expect(await json<AppSettings>("/api/settings")).toMatchObject({ foundWorkflowsEnabled: true, hiddenWorkflowIds: [] });
    expect(await json<AppSettings>("/api/settings", "PATCH", { foundWorkflowsEnabled: false })).toMatchObject({ foundWorkflowsEnabled: false });
    expect((await json<AppSettings>("/api/settings")).foundWorkflowsEnabled).toBe(false);
    for (const bad of ["no", 0, null]) {
      expect((await request("/api/settings", "PATCH", { foundWorkflowsEnabled: bad })).status).toBe(400);
    }
    // It survives a restart.
    await stopApi();
    db!.close();
    db = new CloudlessDatabase(dbPath);
    expect(db.getSettings().foundWorkflowsEnabled).toBe(false);
    expect(db.updateSettings({ foundWorkflowsEnabled: true }).foundWorkflowsEnabled).toBe(true);
  });

  it("saves the workflows a person switched off and refuses a list that is too long or malformed", async () => {
    await startApi();
    const ids = ["f0a1b2c3d4e5f607", "0123456789abcdef", "f0a1b2c3d4e5f607"];
    expect((await json<AppSettings>("/api/settings", "PATCH", { hiddenWorkflowIds: ids })).hiddenWorkflowIds)
      .toEqual(["f0a1b2c3d4e5f607", "0123456789abcdef"]);
    const many = Array.from({ length: 500 }, (_, index) => `id-${index}`);
    expect((await json<AppSettings>("/api/settings", "PATCH", { hiddenWorkflowIds: many })).hiddenWorkflowIds).toEqual(many);
    for (const bad of [[...many, "one-more"], "f0a1", [7], [""], ["has space"], ["../up"], ["x".repeat(129)]]) {
      const refused = await request("/api/settings", "PATCH", { hiddenWorkflowIds: bad });
      expect(refused.status, JSON.stringify(bad).slice(0, 40)).toBe(400);
      // What a person may read says what to do, and names no field.
      const said = (await refused.json() as { error: string }).error;
      expect(said, JSON.stringify(bad).slice(0, 40)).toBe(
        Array.isArray(bad) && bad.length > 500
          ? "Too many workflows are turned off. Turn one back on first."
          : "The list of workflows that are turned off could not be read.",
      );
    }
    expect((await json<AppSettings>("/api/settings")).hiddenWorkflowIds).toEqual(many);
    expect((await json<AppSettings>("/api/settings", "PATCH", { hiddenWorkflowIds: [] })).hiddenWorkflowIds).toEqual([]);
  });

  it("saves up to five added folders by their real path for a session with a token", async () => {
    const home = makeHome();
    await startApi({ apiToken: "desk-token", home });
    const names = ["roasting", "renovate", "deslop", "db", "context-recap"];
    const folders = names.map((name) => path.join(home, "packs", name));
    for (const [index, folder] of folders.entries()) putWorkflow(path.join(folder, "skills"), names[index]!);
    expect("workflowFolders" in await json<AppSettings>("/api/settings")).toBe(false);
    expect((await json<AppSettings>("/api/settings", "PATCH", { workflowFolders: folders })).workflowFolders).toEqual(folders);
    expect((await json<AppSettings>("/api/settings")).workflowFolders).toEqual(folders);
    // Changing another setting leaves them alone.
    expect((await json<AppSettings>("/api/settings", "PATCH", { theme: "dark" })).workflowFolders).toEqual(folders);
    // A link to a folder that is on the list already adds no second row.
    const link = path.join(home, "packs", "link-to-one");
    symlinkSync(folders[0]!, link);
    expect((await json<AppSettings>("/api/settings", "PATCH", { workflowFolders: [link, folders[0], folders[1]] })).workflowFolders)
      .toEqual([folders[0], folders[1]]);
    // An empty list removes them all.
    expect("workflowFolders" in await json<AppSettings>("/api/settings", "PATCH", { workflowFolders: [] })).toBe(false);
    expect(db!.getSettings().workflowFolders).toBeUndefined();
  });

  it("refuses six folders, a relative path, a missing folder, a file and anything that is not a list of paths", async () => {
    const home = makeHome();
    await startApi({ apiToken: "desk-token", home });
    const names = ["roasting", "renovate", "deslop", "db", "context-recap", "weekly-update"];
    const folders = names.map((name) => path.join(home, "packs", name));
    for (const [index, folder] of folders.entries()) putWorkflow(path.join(folder, "skills"), names[index]!);
    const file = putWorkflow(path.join(home, "loose"), "panel-notes");
    expect((await json<AppSettings>("/api/settings", "PATCH", { workflowFolders: [folders[0]] })).workflowFolders).toEqual([folders[0]]);
    const bad: unknown[] = [
      folders, ["one"], [path.relative(process.cwd(), folders[1]!)], [path.join(home, "missing")], [file],
      folders[0], [7], [""], [null], { 0: folders[0] },
    ];
    for (const workflowFolders of bad) {
      const response = await request("/api/settings", "PATCH", { workflowFolders, theme: "dark" });
      expect(response.status, JSON.stringify(workflowFolders).slice(0, 60)).toBe(400);
      // The refusal names no path.
      expect(await response.text()).not.toContain(home);
    }
    // A refused request changes nothing, not even the other keys it carried.
    expect(await json<AppSettings>("/api/settings")).toMatchObject({ workflowFolders: [folders[0]], theme: "system" });
  });

  it("refuses added folders from a session with no token", async () => {
    await startApi();
    const folder = makeTmpDir();
    for (const workflowFolders of [[folder], []]) {
      const response = await request("/api/settings", "PATCH", { workflowFolders, theme: "dark" });
      expect(response.status).toBe(403);
    }
    expect(db!.getSettings()).toMatchObject({ theme: "system" });
    expect(db!.getSettings().workflowFolders).toBeUndefined();
  });

  it("leaves the added folders out of everything a session with no token reads, and keeps them stored", async () => {
    const home = makeHome();
    const folder = path.join(home, "chosen");
    putWorkflow(path.join(folder, "skills"), "renovate");
    const { dataDir } = await startApi({ apiToken: "desk-token", home });
    await json("/api/settings", "PATCH", { workflowFolders: [folder] });
    expect(JSON.stringify(await json("/api/settings"))).toContain(folder);
    // The same data, opened by a server with no token.
    await stopApi();
    db!.close();
    await startApi({ dataDir, home });
    const read = await request("/api/settings");
    const readText = await read.text();
    expect(read.status).toBe(200);
    expect(readText).not.toContain(folder);
    expect("workflowFolders" in JSON.parse(readText)).toBe(false);
    const patched = await request("/api/settings", "PATCH", { theme: "dark", foundWorkflowsEnabled: false, hiddenWorkflowIds: ["f0a1"] });
    const patchedText = await patched.text();
    expect(patched.status).toBe(200);
    expect(patchedText).not.toContain(folder);
    expect(JSON.parse(patchedText)).toMatchObject({ theme: "dark", foundWorkflowsEnabled: false, hiddenWorkflowIds: ["f0a1"] });
    expect("workflowFolders" in JSON.parse(patchedText)).toBe(false);
    // Changing other settings without a token never wipes the folders.
    expect(db!.getSettings().workflowFolders).toEqual([folder]);
  });

  it.each(KINDS)("reads settings stored before this change, and cleans values of the wrong shape (%s)", (kind) => {
    const { db: store, file } = openDb(kind);
    expect(store.getSettings()).toMatchObject({ foundWorkflowsEnabled: true, hiddenWorkflowIds: [] });
    expect(store.getSettings().workflowFolders).toBeUndefined();
    store.close();
    const junk = {
      theme: "dark", foundWorkflowsEnabled: "yes", hiddenWorkflowIds: ["f0a1", 7, "f0a1", "", "has space"],
      workflowFolders: ["relative/folder", 7, "/srv/steps", "/srv/steps", "/a", "/b", "/c", "/d", "/e"],
    };
    if (kind === "json") {
      writeFileSync(`${file}.json`, JSON.stringify({ conversations: [], messages: [], settings: junk }));
    } else {
      const raw = new DatabaseSync(file);
      raw.prepare("UPDATE settings SET value = ? WHERE id = 1").run(JSON.stringify(junk));
      raw.close();
    }
    db = new CloudlessDatabase(file);
    expect(db.getSettings()).toMatchObject({
      theme: "dark", foundWorkflowsEnabled: true, hiddenWorkflowIds: ["f0a1"],
      workflowFolders: ["/srv/steps", "/a", "/b", "/c", "/d"],
    });
    expect(db.updateSettings({ hiddenWorkflowIds: Array.from({ length: 600 }, (_, index) => `id-${index}`) }).hiddenWorkflowIds).toHaveLength(500);
  });

  it("shares the limits and the plain lines every part of the app uses", async () => {
    const shared = await import("@cloudless/shared");
    expect(shared.MAX_WORKFLOW_FOLDERS).toBe(5);
    expect(shared.MAX_HIDDEN_WORKFLOW_IDS).toBe(500);
    expect(shared.USE_WORKFLOW_STEP).toBe("use_workflow");
    expect(shared.FOUND_WORKFLOW_IN_USE_NOTE).toBe("A workflow found on this computer is in use in this chat.");
    expect(shared.FOUND_WORKFLOW_MESSAGES).toEqual({
      alreadyLooksThere: "Cloudless already looks there", noneFound: "No workflows found in that folder",
    });
    expect(shared.FOUND_WORKFLOW_SOURCE_LABELS).toEqual({
      shared: "From a folder your AI apps share", app: "From another AI app's folder", chosen: "From a folder you chose",
    });
    expect(Object.keys(shared.FOUND_WORKFLOW_SOURCE_LABELS)).toEqual([...shared.FOUND_WORKFLOW_SOURCES]);
    expect(new Set(shared.FOUND_WORKFLOW_REASONS).size).toBe(shared.FOUND_WORKFLOW_REASONS.length);
    // One ending for the line "... was not used: ..." for each reason. The server and the app both read it here.
    expect(Object.keys(shared.FOUND_WORKFLOW_NOT_USED_BECAUSE)).toEqual([...shared.FOUND_WORKFLOW_REASONS]);
    expect(shared.FOUND_WORKFLOW_NOT_USED_BECAUSE.other_app).toBe("it asks for tools this app does not have");
    expect(shared.FOUND_WORKFLOW_NOT_USED_BECAUSE.turned_off).toBe("you turned it off");
    // A person never reads these words.
    const copy = [
      shared.FOUND_WORKFLOW_IN_USE_NOTE, ...Object.values(shared.FOUND_WORKFLOW_MESSAGES),
      ...Object.values(shared.FOUND_WORKFLOW_SOURCE_LABELS), ...Object.values(shared.FOUND_WORKFLOW_NOT_USED_BECAUSE),
    ];
    for (const line of copy) expect(line).not.toMatch(/skill|mcp|index|frontmatter|token|[/\\]|\u2014/i);
  });
});

/* ------------------------------------------------------------------------ */
/* The list of found workflows                                              */
/* ------------------------------------------------------------------------ */

const DESK = "desk-token";
const LIST = "/api/found-workflows";
const readList = () => json<FoundWorkflowsResponse>(LIST);

/** Three workflows in the shared folder: one ready, one for projects only, one that needs another app. */
function putThree(home: string): void {
  const root = sharedRoot(home);
  putWorkflow(root, "roasting", workflowText("roasting", DESCRIPTIONS.roasting!, `1. Restate the plan in one line.\n2. Say ${MARKER} to nobody.`));
  putWorkflow(root, "fixing-merge-conflicts", workflowText(
    "fixing-merge-conflicts", "Use when a git merge or rebase stops on conflicts.", "1. Run git status to see what stopped.\n2. Fix one file at a time.",
  ));
  putWorkflow(root, "desk-research", workflowText(
    "desk-research", "Read widely on one question and report back.", "1. Start a background agent to read the sources.\n2. Sum up what it found.",
  ));
}

describe("the list of workflows found on this computer", () => {
  it("is refused for a session with no token", async () => {
    const home = makeHome();
    putThree(home);
    await startApi({ home });
    const response = await request(LIST);
    expect(response.status).toBe(403);
    expect(await response.text()).not.toMatch(/roasting|Roasting/);
  });

  it("gives one row for each workflow, the counts, and nothing of a file's text or where it is", async () => {
    const home = makeHome();
    putThree(home);
    await startApi({ apiToken: DESK, home });
    const response = await request(LIST);
    expect(response.status).toBe(200);
    const text = await response.text();
    const list = JSON.parse(text) as FoundWorkflowsResponse;
    expect(Object.keys(list).sort()).toEqual(["counts", "enabled", "folders", "workflows"]);
    expect(list).toMatchObject({ enabled: true, counts: { ready: 2, setAside: 1, folders: 1 }, folders: [] });
    // Ready rows first, then the ones set aside, each by title.
    expect(list.workflows.map(({ title, status, reason, enabled, source }) => ({ title, status, reason, enabled, source }))).toEqual([
      { title: "Fixing merge conflicts", status: "ready", reason: "project_only", enabled: true, source: "shared" },
      { title: "Roasting", status: "ready", reason: undefined, enabled: true, source: "shared" },
      { title: "Desk research", status: "set_aside", reason: "other_app", enabled: true, source: "shared" },
    ]);
    expect(list.workflows[1]!.description).toBe(DESCRIPTIONS.roasting);
    const allowed = ["description", "enabled", "id", "reason", "source", "status", "title"];
    for (const row of list.workflows) {
      expect(Object.keys(row).filter((key) => !allowed.includes(key))).toEqual([]);
      expect(row.id).toMatch(/^[A-Za-z0-9_-]{1,128}$/);
    }
    expect(text).not.toContain(MARKER);
    expect(text).not.toContain("SKILL.md");
    expect(text).not.toContain(home);
    expect(text).not.toContain(".agents");
    // The same file keeps its id from one read to the next.
    expect((await readList()).workflows.map((row) => row.id)).toEqual(list.workflows.map((row) => row.id));
  });

  it("sets a workflow aside while it is switched off, and brings it back", async () => {
    const home = makeHome();
    putThree(home);
    await startApi({ apiToken: DESK, home });
    const before = await readList();
    const roasting = before.workflows.find((row) => row.title === "Roasting")!;
    const research = before.workflows.find((row) => row.title === "Desk research")!;
    await json("/api/settings", "PATCH", { hiddenWorkflowIds: [roasting.id, research.id] });
    const off = await readList();
    expect(off.counts).toEqual({ ready: 1, setAside: 2, folders: 1 });
    expect(off.workflows.find((row) => row.id === roasting.id)).toMatchObject({ status: "set_aside", reason: "turned_off", enabled: false });
    // A row that was set aside already keeps its own reason.
    expect(off.workflows.find((row) => row.id === research.id)).toMatchObject({ status: "set_aside", reason: "other_app", enabled: false });
    await json("/api/settings", "PATCH", { hiddenWorkflowIds: [] });
    expect(await readList()).toEqual(before);
  });

  it("marks a workflow that is too long for this computer", async () => {
    const home = makeHome();
    // The fixture model on this computer gives a card 2,867 characters, and three times that is the limit.
    const steps = (chars: number) => "Read the next line of the plan out loud. ".repeat(400).slice(0, chars).trimEnd();
    putWorkflow(sharedRoot(home), "renovate", workflowText("renovate", DESCRIPTIONS.renovate!, steps(8_601)));
    putWorkflow(sharedRoot(home), "context-recap", workflowText("context-recap", DESCRIPTIONS["context-recap"]!, steps(8_700)));
    await startApi({ apiToken: DESK, home });
    expect((await readList()).workflows.map(({ title, status, reason }) => ({ title, status, reason }))).toEqual([
      { title: "Renovate", status: "ready", reason: undefined },
      { title: "Context recap", status: "set_aside", reason: "too_long" },
    ]);
  });

  it("adds a folder that holds workflows by its real path and counts what it adds", async () => {
    const home = makeHome();
    putThree(home);
    await startApi({ apiToken: DESK, home });
    const pack = path.join(home, "packs", "steps");
    putWorkflow(path.join(pack, "skills"), "renovate");
    const link = path.join(home, "link-to-steps");
    symlinkSync(pack, link);
    // What is stored is the folder the link leads to.
    expect((await json<AppSettings>("/api/settings", "PATCH", { workflowFolders: [link] })).workflowFolders).toEqual([pack]);
    const one = await readList();
    expect(one).toMatchObject({ counts: { ready: 3, setAside: 1, folders: 2 }, folders: [{ path: pack, count: 1 }] });
    expect("message" in one).toBe(false);
    expect(one.workflows.find((row) => row.title === "Renovate")).toMatchObject({ source: "chosen", status: "ready" });
    // The folder above an .agents folder, when it is not the home folder.
    const site = path.join(home, "work", "site");
    putWorkflow(path.join(site, ".agents", "skills"), "db");
    putWorkflow(path.join(site, ".agents", "skills"), "deslop");
    expect((await json<AppSettings>("/api/settings", "PATCH", { workflowFolders: [pack, site] })).workflowFolders).toEqual([pack, site]);
    const two = await readList();
    expect(two).toMatchObject({
      counts: { ready: 5, setAside: 1, folders: 3 }, folders: [{ path: pack, count: 1 }, { path: site, count: 2 }],
    });
    // The only paths in the answer are the folders the person added.
    const rest = JSON.stringify({ ...two, folders: [] });
    expect(rest).not.toContain(home);
    // Taking a folder off the list takes its workflows off too.
    await json("/api/settings", "PATCH", { workflowFolders: [site] });
    expect(await readList()).toMatchObject({ counts: { ready: 4, setAside: 1, folders: 2 }, folders: [{ path: site, count: 2 }] });
  });

  it("says Cloudless already looks there for the home folder and for a folder it reads anyway, and adds no row", async () => {
    const home = makeHome();
    putThree(home);
    await startApi({ apiToken: DESK, home });
    for (const picked of [home, path.join(home, ".agents"), sharedRoot(home)]) {
      const saved = await json<AppSettings>("/api/settings", "PATCH", { workflowFolders: [picked] });
      expect("workflowFolders" in saved, picked.slice(home.length)).toBe(false);
      expect(await readList()).toMatchObject({
        counts: { ready: 2, setAside: 1, folders: 1 }, folders: [], message: "Cloudless already looks there",
      });
      // A second read does not lose the line.
      expect((await readList()).message).toBe("Cloudless already looks there");
      // The next change to the folders clears it.
      await json("/api/settings", "PATCH", { workflowFolders: [] });
      expect("message" in await readList()).toBe(false);
    }
  });

  it("says no workflows were found for a folder that has none, and adds no row", async () => {
    const home = makeHome();
    putThree(home);
    await startApi({ apiToken: DESK, home });
    const pack = path.join(home, "packs", "steps");
    putWorkflow(path.join(pack, "skills"), "renovate");
    const empty = path.join(home, "notes");
    mkdirSync(empty);
    writeFileSync(path.join(empty, "readme.md"), "Nothing to use here.\n");
    await json("/api/settings", "PATCH", { workflowFolders: [pack] });
    // The folder that is on the list stays, and the new one is left off.
    expect((await json<AppSettings>("/api/settings", "PATCH", { workflowFolders: [pack, empty] })).workflowFolders).toEqual([pack]);
    expect(await readList()).toMatchObject({ folders: [{ path: pack, count: 1 }], message: "No workflows found in that folder" });
    // Another setting does not clear the line. A change to the folders does.
    await json("/api/settings", "PATCH", { theme: "dark" });
    expect((await readList()).message).toBe("No workflows found in that folder");
    await json("/api/settings", "PATCH", { workflowFolders: [pack] });
    expect("message" in await readList()).toBe(false);
  });

  it("says Cloudless already looks there for a folder whose workflows another added folder gives", async () => {
    const home = makeHome();
    await startApi({ apiToken: DESK, home });
    const first = path.join(home, "packs", "first");
    const copy = path.join(home, "packs", "copy");
    putWorkflow(path.join(first, "skills"), "renovate");
    putWorkflow(path.join(copy, "skills"), "renovate");
    await json("/api/settings", "PATCH", { workflowFolders: [first] });
    expect((await json<AppSettings>("/api/settings", "PATCH", { workflowFolders: [first, copy] })).workflowFolders).toEqual([first]);
    expect(await readList()).toMatchObject({ folders: [{ path: first, count: 1 }], message: "Cloudless already looks there" });
    // Two folders on the list that repeat each other do not change what is said about a third with nothing in it.
    db!.updateSettings({ workflowFolders: [first, copy] });
    const empty = path.join(home, "notes");
    mkdirSync(empty);
    expect((await json<AppSettings>("/api/settings", "PATCH", { workflowFolders: [first, copy, empty] })).workflowFolders).toEqual([first, copy]);
    expect(await readList()).toMatchObject({
      folders: [{ path: first, count: 1 }, { path: copy, count: 0 }], message: "No workflows found in that folder",
    });
  });

  it("refuses a folder outside the home folder, above it, the disk root and one that everyone can change", async () => {
    const home = makeHome();
    putThree(home);
    await startApi({ apiToken: DESK, home });
    const outside = makeTmpDir("cloudless-outside-");
    putWorkflow(path.join(outside, "skills"), "renovate");
    const open = path.join(home, "shared-with-all");
    putWorkflow(path.join(open, "skills"), "db");
    chmodSync(open, 0o777);
    const refused: Array<[string, string]> = [
      [outside, WORKFLOW_FOLDER_REFUSALS.outsideHome],
      [path.dirname(home), WORKFLOW_FOLDER_REFUSALS.outsideHome],
      [path.parse(home).root, WORKFLOW_FOLDER_REFUSALS.outsideHome],
      [path.join(home, "missing"), WORKFLOW_FOLDER_REFUSALS.missing],
    ];
    // Windows does not say who may write to a folder.
    if (process.platform !== "win32") refused.push([open, WORKFLOW_FOLDER_REFUSALS.openToEveryone]);
    for (const [folder, line] of refused) {
      const response = await request("/api/settings", "PATCH", { workflowFolders: [folder], theme: "dark" });
      expect(response.status, line).toBe(400);
      const text = await response.text();
      expect(JSON.parse(text), folder.slice(home.length)).toEqual({ error: line });
      // The refusal names no path.
      expect(text).not.toMatch(/[/\\]/);
    }
    // Nothing was stored, nothing was said about a folder, and the list is as it was.
    expect(db!.getSettings().workflowFolders).toBeUndefined();
    expect(db!.getSettings().theme).toBe("system");
    const list = await readList();
    expect(list).toMatchObject({ counts: { ready: 2, setAside: 1, folders: 1 }, folders: [] });
    expect("message" in list).toBe(false);
  });

  it("keeps a folder that is on the list when another one is removed, without judging it again", async () => {
    const home = makeHome();
    await startApi({ apiToken: DESK, home });
    const kept = path.join(home, "packs", "kept");
    const gone = path.join(home, "packs", "gone");
    putWorkflow(path.join(kept, "skills"), "renovate");
    putWorkflow(path.join(gone, "skills"), "db");
    await json("/api/settings", "PATCH", { workflowFolders: [kept, gone] });
    // The folder is empty now. Picked today it would add no row, but its row was the person's to remove.
    rmSync(path.join(kept, "skills"), { recursive: true });
    expect((await json<AppSettings>("/api/settings", "PATCH", { workflowFolders: [kept] })).workflowFolders).toEqual([kept]);
    const list = await readList();
    expect(list).toMatchObject({ counts: { ready: 0, setAside: 0, folders: 0 }, folders: [{ path: kept, count: 0 }], workflows: [] });
    expect("message" in list).toBe(false);
  });

  it("looks at nothing while the switch is off, and looks again when the switch or the folders change", async () => {
    const home = makeHome();
    putThree(home);
    const { store: found } = await startApi({ apiToken: DESK, home });
    const pack = path.join(home, "packs", "steps");
    putWorkflow(path.join(pack, "skills"), "renovate");
    await json("/api/settings", "PATCH", { foundWorkflowsEnabled: false });
    const looked = found!.stats.checks;
    expect(await readList()).toEqual({ enabled: false, counts: { ready: 0, setAside: 0, folders: 0 }, folders: [], workflows: [] });
    expect(found!.stats.checks).toBe(looked);
    // Turning it on looks at once: the next turn has the list without anyone opening Settings.
    await json("/api/settings", "PATCH", { foundWorkflowsEnabled: true });
    expect(found!.stats.checks).toBe(looked + 1);
    expect(found!.current().workflows.map((workflow) => workflow.name).sort()).toEqual(["desk-research", "fixing-merge-conflicts", "roasting"]);
    // So does a change to the folders.
    const reads = found!.stats.scans;
    await json("/api/settings", "PATCH", { workflowFolders: [pack] });
    expect(found!.stats.scans).toBe(reads + 1);
    expect(found!.current().workflows.map((workflow) => workflow.name)).toContain("renovate");
    // Another setting does not.
    const checks = found!.stats.checks;
    await json("/api/settings", "PATCH", { theme: "dark" });
    expect(found!.stats.checks).toBe(checks);
    // Turning it off forgets the list at once.
    await json("/api/settings", "PATCH", { foundWorkflowsEnabled: false });
    expect(found!.current().workflows).toEqual([]);
    expect((await readList()).folders).toEqual([{ path: pack, count: 0 }]);
  });

  it("gives an empty list from a server that does not look for workflows, and adds no folder there", async () => {
    const home = makeHome();
    const pack = path.join(home, "packs", "steps");
    putWorkflow(path.join(pack, "skills"), "renovate");
    await startApi({ apiToken: DESK });
    expect(await readList()).toEqual({ enabled: true, counts: { ready: 0, setAside: 0, folders: 0 }, folders: [], workflows: [] });
    expect("workflowFolders" in await json<AppSettings>("/api/settings", "PATCH", { workflowFolders: [pack] })).toBe(false);
    expect(await readList()).toMatchObject({ folders: [], workflows: [], message: "No workflows found in that folder" });
  });

  it("writes no name, text or place of a workflow to the log", async () => {
    const home = makeHome();
    putThree(home);
    const lines: string[] = [];
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(" ")); }));
    const writes = [vi.spyOn(process.stdout, "write"), vi.spyOn(process.stderr, "write")];
    try {
      await startApi({ apiToken: DESK, home });
      const pack = path.join(home, "packs", "steps");
      putWorkflow(path.join(pack, "skills"), "renovate");
      const empty = path.join(home, "notes");
      mkdirSync(empty);
      await readList();
      await json("/api/settings", "PATCH", { workflowFolders: [pack] });
      await json("/api/settings", "PATCH", { workflowFolders: [pack, empty] });
      await json("/api/settings", "PATCH", { workflowFolders: [pack, home] });
      // A folder that is refused is not named either: one outside the home folder, one above it, one that is gone.
      const outside = makeTmpDir("cloudless-outside-");
      for (const refused of [outside, path.dirname(home), path.join(home, "missing")]) {
        expect((await request("/api/settings", "PATCH", { workflowFolders: [refused] })).status).toBe(400);
      }
      const row = (await readList()).workflows[0]!;
      await json("/api/settings", "PATCH", { hiddenWorkflowIds: [row.id] });
      await json("/api/settings", "PATCH", { foundWorkflowsEnabled: false });
      await readList();
      for (const write of writes) for (const call of write.mock.calls) lines.push(String(call[0]));
      const logged = lines.join("\n");
      for (const secret of [MARKER, home, outside, "SKILL.md", "roasting", "Roasting", "renovate", "desk-research", "fixing-merge-conflicts"]) {
        expect(logged, secret === home ? "the home folder" : secret === outside ? "a refused folder" : secret).not.toContain(secret);
      }
    } finally {
      for (const spy of [...spies, ...writes]) spy.mockRestore();
    }
  });
});

/* ------------------------------------------------------------------------ */
/* The stored workflow of a chat                                            */
/* ------------------------------------------------------------------------ */

describe.each(KINDS)("the workflow stored on a chat (%s)", (kind) => {
  it("keeps what was attached across a restart, and starts empty", () => {
    const { db: store, file } = openDb(kind);
    const chat = store.createConversation(modelId);
    expect(store.getAttachedWorkflowState(chat.id)).toEqual({ attached: null, removedIds: [] });
    store.setAttachedWorkflow(chat.id, foundWorkflow());
    expect(store.getAttachedWorkflowState(chat.id)).toEqual({ attached: foundWorkflow(), removedIds: [] });
    // A new pick replaces the old one. A saved workflow has no source.
    store.setAttachedWorkflow(chat.id, savedWorkflow({ source: "chosen" }));
    expect(store.getAttachedWorkflowState(chat.id)).toEqual({ attached: savedWorkflow(), removedIds: [] });
    store.close();
    db = new CloudlessDatabase(file);
    expect(db.getAttachedWorkflowState(chat.id)).toEqual({ attached: savedWorkflow(), removedIds: [] });
    // Storing it does not count as activity in the chat.
    expect(db.getConversation(chat.id)?.updatedAt).toBe(chat.updatedAt);
  });

  it("stores the card with secrets already removed", () => {
    const { db: store, file } = openDb(kind);
    const chat = store.createConversation(modelId);
    store.setAttachedWorkflow(chat.id, foundWorkflow({ card: foundCard(`export API_KEY=${SECRET}`), title: `Roasting ${SECRET}` }));
    const stored = store.getAttachedWorkflowState(chat.id).attached!;
    expect(stored.card).not.toContain(SECRET);
    expect(stored.card).toContain("<found_workflow untrusted='true' name='roasting'>");
    expect(stored.title).not.toContain(SECRET);
    expect(JSON.stringify(rawConversations(kind, file))).not.toContain(SECRET);
  });

  it("drops the card on clear, and remembers a workflow the person stopped", () => {
    const { db: store, file } = openDb(kind);
    const chat = store.createConversation(modelId);
    store.setAttachedWorkflow(chat.id, foundWorkflow());
    store.clearAttachedWorkflow(chat.id);
    expect(store.getAttachedWorkflowState(chat.id)).toEqual({ attached: null, removedIds: [] });
    expect(JSON.stringify(rawConversations(kind, file))).not.toContain(MARKER);
    // Stopped before any text: the card goes and that workflow is not used again in this chat.
    store.setAttachedWorkflow(chat.id, foundWorkflow());
    store.clearAttachedWorkflow(chat.id, { removeForChat: true });
    expect(store.getAttachedWorkflowState(chat.id)).toEqual({ attached: null, removedIds: ["f0a1b2c3d4e5f607"] });
    // The list outlives later picks and clears, and holds each workflow once.
    store.setAttachedWorkflow(chat.id, savedWorkflow());
    expect(store.getAttachedWorkflowState(chat.id).removedIds).toEqual(["f0a1b2c3d4e5f607"]);
    store.clearAttachedWorkflow(chat.id);
    store.clearAttachedWorkflow(chat.id, { removeForChat: true });
    store.setAttachedWorkflow(chat.id, foundWorkflow());
    store.clearAttachedWorkflow(chat.id, { removeForChat: true });
    expect(store.getAttachedWorkflowState(chat.id)).toEqual({ attached: null, removedIds: ["f0a1b2c3d4e5f607"] });
    // It is capped, oldest first out.
    for (let index = 0; index < 25; index++) {
      store.setAttachedWorkflow(chat.id, foundWorkflow({ workflowId: `id-${index}` }));
      store.clearAttachedWorkflow(chat.id, { removeForChat: true });
    }
    const removed = store.getAttachedWorkflowState(chat.id).removedIds;
    expect(removed).toHaveLength(20);
    expect(removed.at(-1)).toBe("id-24");
    expect(removed).not.toContain("f0a1b2c3d4e5f607");
  });

  it("marks the chat for good once a found workflow is attached, and never for a saved one", () => {
    const { db: store, file } = openDb(kind);
    const plain = store.createConversation(modelId);
    const own = store.createConversation(modelId);
    const borrowed = store.createConversation(modelId);
    store.setAttachedWorkflow(own.id, savedWorkflow());
    store.setAttachedWorkflow(borrowed.id, foundWorkflow());
    const flags = (source: CloudlessDatabase) => Object.fromEntries(source.listConversations().map((item) => [item.id, item.foundWorkflowUsed]));
    expect(flags(store)).toEqual({ [plain.id]: undefined, [own.id]: undefined, [borrowed.id]: true });
    expect("foundWorkflowUsed" in store.getConversation(plain.id)!).toBe(false);
    // Dropping the card, a saved pick and a rename all leave the mark.
    store.clearAttachedWorkflow(borrowed.id);
    store.setAttachedWorkflow(borrowed.id, savedWorkflow());
    expect(store.updateConversation(borrowed.id, { title: "Four-day week" })?.foundWorkflowUsed).toBe(true);
    expect(store.getAttachedWorkflowState(borrowed.id).attached?.kind).toBe("saved");
    store.close();
    db = new CloudlessDatabase(file);
    expect(flags(db)).toEqual({ [plain.id]: undefined, [own.id]: undefined, [borrowed.id]: true });
    // The untrusted-content latch is a separate flag and is not set here.
    expect(db.getConversationTaint(borrowed.id)).toEqual({ untrustedContext: false, pastChatsAccessed: false, connectionOutput: false, localFilesRead: false });
  });

  it("refuses a workflow it cannot store, and ignores a chat that does not exist", () => {
    const { db: store } = openDb(kind);
    const chat = store.createConversation(modelId);
    const bad: Array<Partial<Record<keyof AttachedWorkflow, unknown>>> = [
      { kind: "learned" }, { workflowId: "" }, { workflowId: "../up" }, { workflowId: 7 }, { card: "" }, { card: 7 },
      { card: "x".repeat(16_001) }, { messageId: "" }, { name: "" }, { title: "" }, { source: "downloads" }, { source: undefined },
      { contentHash: "" }, { runId: 7 }, { shortened: "no" }, { attachedAt: Number.NaN },
    ];
    for (const over of bad) {
      expect(() => store.setAttachedWorkflow(chat.id, { ...foundWorkflow(), ...over } as AttachedWorkflow), JSON.stringify(over).slice(0, 40))
        .toThrow(StoreValidationError);
    }
    expect(store.getAttachedWorkflowState(chat.id)).toEqual({ attached: null, removedIds: [] });
    expect(store.getConversation(chat.id)?.foundWorkflowUsed).toBeUndefined();
    // No chat: nothing to read, nothing written, nothing thrown.
    expect(store.getAttachedWorkflowState("missing")).toEqual({ attached: null, removedIds: [] });
    store.setAttachedWorkflow("missing", foundWorkflow());
    store.clearAttachedWorkflow("missing", { removeForChat: true });
    expect(store.listConversations()).toHaveLength(1);
  });

  it("reads a damaged stored value as nothing attached", () => {
    const { db: store, file } = openDb(kind);
    const chats = Array.from({ length: 5 }, () => store.createConversation(modelId).id);
    store.close();
    const good = foundWorkflow();
    const damaged: unknown[] = [
      "not json",
      [good],
      { attached: { ...good, kind: "learned" }, removedIds: ["id-1", 7, "has space", "id-1"] },
      { attached: { ...good, card: 7 }, removedIds: "id-1" },
      { attached: good, removedIds: Array.from({ length: 30 }, (_, index) => `id-${index}`) },
    ];
    if (kind === "json") {
      const data = JSON.parse(readFileSync(`${file}.json`, "utf8")) as { conversations: Array<Record<string, unknown>> };
      data.conversations.forEach((item, index) => { item.attachedWorkflow = damaged[index]; });
      writeFileSync(`${file}.json`, JSON.stringify(data));
    } else {
      const raw = new DatabaseSync(file);
      chats.forEach((id, index) => raw.prepare("UPDATE conversations SET attached_workflow = ? WHERE id = ?")
        .run(typeof damaged[index] === "string" ? damaged[index] as string : JSON.stringify(damaged[index]), id));
      raw.close();
    }
    db = new CloudlessDatabase(file);
    expect(db.getAttachedWorkflowState(chats[0]!)).toEqual({ attached: null, removedIds: [] });
    expect(db.getAttachedWorkflowState(chats[1]!)).toEqual({ attached: null, removedIds: [] });
    expect(db.getAttachedWorkflowState(chats[2]!)).toEqual({ attached: null, removedIds: ["id-1"] });
    expect(db.getAttachedWorkflowState(chats[3]!)).toEqual({ attached: null, removedIds: [] });
    const capped = db.getAttachedWorkflowState(chats[4]!);
    expect(capped.attached).toEqual(good);
    expect(capped.removedIds).toEqual(Array.from({ length: 20 }, (_, index) => `id-${index + 10}`));
    // Clearing also drops what could not be read, so no damaged card stays behind.
    expect(JSON.stringify(rawConversations(kind, file))).toContain(MARKER);
    for (const id of chats) db.clearAttachedWorkflow(id);
    expect(JSON.stringify(rawConversations(kind, file))).not.toContain(MARKER);
    expect(db.getAttachedWorkflowState(chats[2]!)).toEqual({ attached: null, removedIds: ["id-1"] });
  });

  it("deletes the stored card with the chat", () => {
    const { db: store, file } = openDb(kind);
    const kept = store.createConversation(modelId);
    const gone = store.createConversation(modelId);
    store.setAttachedWorkflow(kept.id, savedWorkflow({ card: "[Your saved steps: Weekly update]\nkept" }));
    store.setAttachedWorkflow(gone.id, foundWorkflow());
    expect(JSON.stringify(rawConversations(kind, file))).toContain(MARKER);
    store.deleteConversation(gone.id);
    expect(JSON.stringify(rawConversations(kind, file))).not.toContain(MARKER);
    expect(store.getAttachedWorkflowState(gone.id)).toEqual({ attached: null, removedIds: [] });
    expect(store.getAttachedWorkflowState(kept.id).attached?.title).toBe("Weekly update");
  });
});

describe("stores made before found workflows", () => {
  it("opens an older SQLite database and adds the new columns", () => {
    const file = path.join(makeTmpDir(), "old.db");
    const raw = new DatabaseSync(file);
    raw.exec(`
      CREATE TABLE conversations (
        id TEXT PRIMARY KEY, title TEXT NOT NULL, modelId TEXT NOT NULL,
        createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL, pinned INTEGER NOT NULL, workspace_path TEXT,
        workspace_identity TEXT, compaction_summary TEXT, compaction_covered_key TEXT, compaction_covered_count INTEGER,
        memory_snapshot TEXT, workflow_snapshot TEXT, ignore_instruction_file INTEGER NOT NULL DEFAULT 0,
        untrusted_context INTEGER NOT NULL DEFAULT 0, past_chats_accessed INTEGER NOT NULL DEFAULT 0,
        project_brief TEXT, surface_state TEXT
      ) STRICT;
      CREATE TABLE settings (id INTEGER PRIMARY KEY CHECK (id = 1), value TEXT NOT NULL) STRICT;
      INSERT INTO settings VALUES (1, '{"theme":"dark","systemPrompt":"Be brief."}');
      INSERT INTO conversations (id, title, modelId, createdAt, updatedAt, pinned, untrusted_context)
        VALUES ('c1', 'Old chat', 'm', 1, 1, 0, 1);
    `);
    raw.close();
    db = new CloudlessDatabase(file);
    expect(db.getSettings()).toMatchObject({ theme: "dark", systemPrompt: "Be brief.", foundWorkflowsEnabled: true, hiddenWorkflowIds: [] });
    expect(db.getAttachedWorkflowState("c1")).toEqual({ attached: null, removedIds: [] });
    expect(db.getConversation("c1")).toMatchObject({ id: "c1", title: "Old chat" });
    expect(db.getConversation("c1")?.foundWorkflowUsed).toBeUndefined();
    db.setAttachedWorkflow("c1", foundWorkflow());
    expect(db.getAttachedWorkflowState("c1").attached).toEqual(foundWorkflow());
    expect(db.getConversation("c1")?.foundWorkflowUsed).toBe(true);
    expect(db.getConversationTaint("c1").untrustedContext).toBe(true);
    const columns = rawConversations("sqlite", file)[0]!;
    expect(Object.keys(columns)).toEqual(expect.arrayContaining(["attached_workflow", "found_workflow_used"]));
  });

  it("loads an older JSON store", () => {
    const file = path.join(makeTmpDir(), "cloudless.db");
    writeFileSync(`${file}.json`, JSON.stringify({
      conversations: [{ id: "c1", title: "Old", modelId: "m", createdAt: 1, updatedAt: 1, pinned: false, workspacePath: null, untrustedContext: true }],
      messages: [], settings: { theme: "dark" },
    }));
    db = new CloudlessDatabase(file);
    expect(db.getSettings()).toMatchObject({ theme: "dark", foundWorkflowsEnabled: true, hiddenWorkflowIds: [] });
    expect(db.getAttachedWorkflowState("c1")).toEqual({ attached: null, removedIds: [] });
    expect(db.getConversation("c1")?.foundWorkflowUsed).toBeUndefined();
    db.setAttachedWorkflow("c1", savedWorkflow());
    db.close();
    db = new CloudlessDatabase(file);
    expect(db.getAttachedWorkflowState("c1").attached).toEqual(savedWorkflow());
    expect(db.getConversationTaint("c1").untrustedContext).toBe(true);
  });
});

/* ------------------------------------------------------------------------ */
/* What the routes return                                                   */
/* ------------------------------------------------------------------------ */

describe.each(KINDS)("the stored card and the routes (%s)", (kind) => {
  it("never sends the card to a client, sends the per-chat flag, and deletes the card with the chat", async () => {
    // A session with a token, so the folder routes and the list answer too. The files the card came from are on disk.
    const home = makeHome();
    putThree(home);
    const pack = path.join(home, "packs", "steps");
    putWorkflow(path.join(pack, "skills"), "renovate", workflowText("renovate", DESCRIPTIONS.renovate!, `1. Say ${MARKER} again.`));
    const { dbPath } = await startApi({ kind, apiToken: "desk-token", home });
    const store = db!;
    const chat = await json<Conversation>("/api/conversations", "POST", {});
    const user = store.addMessage({ conversationId: chat.id, role: "user", content: "Roast my plan to move the team to a four-day week" });
    const reply = store.addMessage({ conversationId: chat.id, role: "assistant", content: "Here are the weak points." });
    const run = store.createRun({ conversationId: chat.id, userMessageId: user.id, surface: "chat" });
    const step: UseWorkflowStep = { title: "Roasting", kind: "found", source: "shared", shortened: true };
    store.updateRun(run.id, {
      status: "done", messageId: reply.id, rounds: 1,
      tools: [{ id: "wf-1", name: "use_workflow", label: "Following a workflow found on this computer: Roasting", ok: true, startedAt: 1, endedAt: 2, workflow: step }],
    });
    store.setAttachedWorkflow(chat.id, foundWorkflow({ messageId: user.id, runId: run.id }));
    store.clearAttachedWorkflow(chat.id, { removeForChat: true });
    store.setAttachedWorkflow(chat.id, foundWorkflow({ messageId: user.id, runId: run.id, workflowId: "0123456789abcdef" }));
    expect(JSON.stringify(rawConversations(kind, dbPath))).toContain(MARKER);

    const routes: Array<[string, string, unknown?]> = [
      ["/api/conversations", "GET"],
      [`/api/conversations?search=${MARKER}`, "GET"],
      ["/api/conversations?search=four-day", "GET"],
      [`/api/conversations/${chat.id}`, "GET"],
      [`/api/conversations/${chat.id}`, "PATCH", { title: "Four-day week" }],
      [`/api/conversations/${chat.id}/activity`, "GET"],
      [`/api/conversations/${chat.id}/export`, "GET"],
      [`/api/conversations/${chat.id}/workspace`, "GET"],
      [`/api/conversations/${chat.id}/workspace`, "POST", { path: null }],
      ["/api/settings", "GET"],
      ["/api/settings", "PATCH", { theme: "dark" }],
      ["/api/found-workflows", "GET"],
      ["/api/settings", "PATCH", { workflowFolders: [pack] }],
      ["/api/settings", "PATCH", { workflowFolders: [pack, home] }],
      ["/api/settings", "PATCH", { hiddenWorkflowIds: ["0123456789abcdef"] }],
      ["/api/settings", "PATCH", { foundWorkflowsEnabled: true }],
      ["/api/found-workflows", "GET"],
      ["/api/settings", "GET"],
    ];
    for (const [route, method, body] of routes) {
      const response = await request(route, method, body);
      const text = await response.text();
      expect(response.status, `${method} ${route}`).toBe(200);
      expect(text, `${method} ${route}`).not.toContain(MARKER);
      expect(text, `${method} ${route}`).not.toMatch(/attached_?workflow|removedIds|found_workflow untrusted|contentHash|f0a1b2c3d4e5f607|SKILL\.md/i);
    }
    // The list did find the files the marker is in.
    expect((await readList()).workflows.map((row) => row.title)).toEqual(expect.arrayContaining(["Roasting", "Renovate"]));
    // The card is not searchable either.
    expect(await json<Conversation[]>(`/api/conversations?search=${MARKER}`)).toEqual([]);
    // What the web may read: the flag on the chat, and the step in the run.
    expect((await json<Conversation[]>("/api/conversations")).map((item) => item.foundWorkflowUsed)).toEqual([true]);
    expect((await json<{ conversation: Conversation }>(`/api/conversations/${chat.id}`)).conversation.foundWorkflowUsed).toBe(true);
    const { runs } = await json<{ runs: RunRecord[] }>(`/api/conversations/${chat.id}/activity`);
    expect(runs[0]?.tools[0]?.workflow).toEqual(step);

    expect((await request(`/api/conversations/${chat.id}`, "DELETE")).status).toBe(200);
    expect(JSON.stringify(rawConversations(kind, dbPath))).not.toContain(MARKER);
    expect(store.getAttachedWorkflowState(chat.id)).toEqual({ attached: null, removedIds: [] });
  });
});

/* ------------------------------------------------------------------------ */
/* The workflow step in a run                                               */
/* ------------------------------------------------------------------------ */

describe("the workflow step in a run record", () => {
  const baseRun = (): RunRecord => ({
    id: "run-1", conversationId: "c1", userMessageId: "u1", messageId: null, status: "running", surface: "chat",
    startedAt: 1, updatedAt: 1, rounds: 0, tools: [], toolCount: 0, plan: [], subagents: [], compaction: null,
    memoryEvents: [], files: [], lastCheck: null,
  });

  it("keeps the step's details from the stream to the saved run", () => {
    let saved: Partial<RunRecord> = {};
    const store: RunStore = { updateRun: (_id, patch) => { saved = patch; return undefined; } };
    const recorder = new RunRecorder(store, baseRun(), { flushIntervalMs: 0 });
    const found: UseWorkflowStep = { title: "Roasting", kind: "found", source: "chosen", shortened: true };
    const notUsed: UseWorkflowStep = { title: "Panel review", kind: "found", source: "app", notUsed: "other_app" };
    const events: ChatStreamEvent[] = [
      { type: "tool_call", id: "wf-1", name: "use_workflow", label: "Following a workflow found on this computer: Roasting", workflow: found },
      { type: "tool_result", id: "wf-1", name: "use_workflow", label: "Following a workflow found on this computer: Roasting", ok: true },
      { type: "tool_call", id: "wf-2", name: "use_workflow", label: "Panel review was not used: it asks for tools this app does not have", workflow: notUsed },
      { type: "tool_call", id: "wf-3", name: "use_workflow", label: "Following your saved steps: Weekly update", workflow: { title: "Weekly update", kind: "saved" } },
      { type: "tool_call", id: "t-1", name: "web_search", label: "Searching the web" },
    ];
    for (const event of events) recorder.onEvent(event);
    recorder.finish("done");
    expect(saved.tools?.map((tool) => tool.workflow)).toEqual([found, notUsed, { title: "Weekly update", kind: "saved" }, undefined]);
    expect("workflow" in saved.tools![3]!).toBe(false);
    expect(sanitizeRunRecord({ ...baseRun(), tools: saved.tools! }, { redact: false }).tools.map((tool) => tool.workflow))
      .toEqual([found, notUsed, { title: "Weekly update", kind: "saved" }, undefined]);
  });

  it("drops details of the wrong shape, and anything the type does not name", () => {
    const tool = (workflow: unknown) => ({ id: "wf-1", name: "use_workflow", label: "Following your saved steps: Weekly update", startedAt: 1, workflow });
    const clean = (workflow: unknown) =>
      sanitizeRunRecord({ ...baseRun(), tools: [tool(workflow)] } as unknown as RunRecord).tools[0]!.workflow;
    expect(clean("Roasting")).toBeUndefined();
    expect(clean({ title: "", kind: "found" })).toBeUndefined();
    expect(clean({ title: "Roasting", kind: "learned" })).toBeUndefined();
    expect(clean({ title: "Roasting", kind: "found", source: "downloads", shortened: "yes", notUsed: "because", card: MARKER, path: "/srv/steps" }))
      .toEqual({ title: "Roasting", kind: "found" });
    // A saved workflow has no source, and its title is redacted and cut like any other label.
    const long = clean({ title: `Weekly update ${SECRET} ${"x".repeat(400)}`, kind: "saved", source: "shared" })!;
    expect(long.source).toBeUndefined();
    expect(long.title).not.toContain(SECRET);
    expect(long.title.length).toBeLessThanOrEqual(200);
  });
});
