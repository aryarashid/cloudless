import { mkdtemp, open, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { UNLIMITED_STORAGE_BUDGET_GB, type HardwareProfile, type ModelState } from "@cloudless/shared";
import { MODEL_CATALOG } from "../models/catalog.js";
import { ModelManager } from "../models/manager.js";
import { ensureCloudlessDirs, resolveCloudlessPaths } from "../paths.js";
import { LlamaRuntime } from "../runtime/llamaRuntime.js";
import { CloudlessDatabase } from "../storage/database.js";

const hardware = { tier: "standard", freeDiskBytes: 100 * 1024 ** 3, totalMemoryGB: 16 } as HardwareProfile;
const directories: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function fixturePaths() {
  const dir = await mkdtemp(join(tmpdir(), "cloudless-v223-"));
  directories.push(dir);
  vi.stubEnv("CLOUDLESS_DATA_DIR", dir);
  const paths = resolveCloudlessPaths();
  await ensureCloudlessDirs(paths);
  return paths;
}

async function downloadFixture() {
  const paths = await fixturePaths();
  const manager = new ModelManager(paths, hardware);
  await manager.initialize();
  const state = [...(manager as unknown as { states: Map<string, ModelState> }).states.values()][0]!;
  state.definition = { ...state.definition, sizeBytes: 16, sha256: undefined };
  manager.setStorageManager({
    ensureSpaceForDownload: async () => ({ ok: true, freedBytes: 0 }),
    reserveDownloadBytes: vi.fn(), releaseDownloadBytes: vi.fn(),
  });
  return { manager, state, paths, part: join(paths.modelsDir, state.definition.hfFile + ".part") };
}

describe("model download correctness", () => {
  it("refuses a new download while that model's files are being deleted", async () => {
    const { manager, state } = await downloadFixture();
    let release!: () => void;
    const gate = new Promise<null>((resolve) => { release = () => resolve(null); });
    const internal = manager as unknown as {
      mmprojDownloads: Map<string, { controller: AbortController; promise: Promise<string | null> }>;
      runDownload(): Promise<Partial<ModelState>>;
    };
    // Hold a real deletion while it waits for an aborted projector transfer to close.
    const controller = new AbortController();
    internal.mmprojDownloads.set(state.definition.id, {
      controller, promise: gate.finally(() => { internal.mmprojDownloads.delete(state.definition.id); }),
    });
    const download = vi.spyOn(internal, "runDownload").mockResolvedValue({ status: "not_installed" });
    const deleting = manager.deleteModel(state.definition.id);
    try {
      expect(controller.signal.aborted).toBe(true);
      await expect(manager.startDownload(state.definition.id)).rejects.toThrow(/being removed/i);
      expect(download).not.toHaveBeenCalled();
    } finally {
      release();
      await deleting;
    }
    await manager.startDownload(state.definition.id);
    expect(download).toHaveBeenCalledTimes(1);
  });

  it.each([undefined, "bytes 8-3/16", "bytes 8-15/8"])(
    "rejects an unverifiable resume range (%s) before appending bytes",
    async (range) => {
      const { manager, state, part } = await downloadFixture();
      const prefix = Buffer.from("GGUF1234");
      await writeFile(part, prefix);
      const cancel = vi.fn();
      const body = new ReadableStream<Uint8Array>({
        start(controller) { controller.enqueue(Buffer.from("567890ab")); }, cancel,
      });
      const headers: Record<string, string> = { "content-length": "8" };
      if (range) headers["content-range"] = range;
      vi.stubGlobal("fetch", vi.fn(async () => new Response(body, { status: 206, headers })));
      const once = (manager as unknown as {
        downloadOnce(state: ModelState, signal: AbortSignal): Promise<string>;
      }).downloadOnce.bind(manager);
      await expect(once(state, new AbortController().signal)).rejects.toThrow(/range mismatch/i);
      expect(cancel).toHaveBeenCalledOnce();
      // The ambiguous partial must never be installed as a complete model.
      await expect(readFile(part.replace(/\.part$/, ""))).rejects.toMatchObject({ code: "ENOENT" });
    },
  );

  it("resumes a model from a valid range without losing the saved prefix", async () => {
    const { manager, state, part } = await downloadFixture();
    await writeFile(part, "GGUF1234");
    vi.stubGlobal("fetch", vi.fn(async () => new Response("567890ab", {
      status: 206, headers: { "content-range": "bytes 8-15/16", "content-length": "8" },
    })));
    const installed = await (manager as unknown as {
      downloadOnce(state: ModelState, signal: AbortSignal): Promise<string>;
    }).downloadOnce(state, new AbortController().signal);
    expect(await readFile(installed, "utf8")).toBe("GGUF1234567890ab");
  });

  it.each([
    { interruption: "a capped 206 with Content-Length", length: "4", resumeAt: 12 },
    { interruption: "a capped chunked 206", resumeAt: 12 },
    { interruption: "a transport abort", abort: true, resumeAt: 8 },
  ])(
    "keeps the saved chat model bytes after $interruption and resumes to completion",
    async ({ abort, length, resumeAt }) => {
      const { manager, state, part } = await downloadFixture();
      manager.maxRetryBackoffMs = 1;
      manager.retryWindowMs = 0;
      await writeFile(part, "GGUF1234");
      const ranges: (string | null)[] = [];
      vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
        const range = new Headers(init.headers).get("range");
        ranges.push(range);
        if (ranges.length === 1) {
          if (abort) throw new DOMException("Stream interrupted", "AbortError");
          const headers = new Headers({ "content-range": "bytes 8-11/*" });
          if (length) headers.set("content-length", length);
          return new Response("5678", { status: 206, headers });
        }
        return range === "bytes=12-"
          ? new Response("90ab", { status: 206, headers: { "content-range": "bytes 12-15/16" } })
          : new Response("567890ab", { status: 206, headers: { "content-range": "bytes 8-15/16" } });
      });
      await manager.startDownload(state.definition.id);
      await vi.waitFor(() => expect(["installed", "not_installed", "error"]).toContain(state.status));
      expect(state.status).toBe("installed");
      expect(ranges).toEqual(["bytes=8-", `bytes=${resumeAt}-`]);
      expect(await readFile(state.localPath!, "utf8")).toBe("GGUF1234567890ab");
    },
  );
});

describe("Unicode chat search", () => {
  it("finds non-ASCII case-insensitive substrings in titles and messages", () => {
    const db = new CloudlessDatabase(":memory:");
    try {
      const title = db.createConversation("model", "МОСКВА");
      const body = db.createConversation("model", "Travel");
      const message = db.addMessage({ conversationId: body.id, role: "user", content: "МОСКВА" });
      // This is a mid-word query, so FTS prefix matching cannot hide a broken fallback.
      expect(db.listConversations("оскв").map((item) => item.id).sort()).toEqual([title.id, body.id].sort());
      expect(db.searchMessages("оскв").map((item) => item.messageId)).toEqual([message.id]);
    } finally {
      db.close();
    }
  });
});

describe("recommended models and the storage limit", () => {
  const GiB = 1024 ** 3;
  const LARGER_TRIO = ["qwen3.5-2b", "gpt-oss-20b", "gemma4-26b-a4b"];
  const MEDIUM_TRIO = ["qwen3.5-2b", "qwen3.5-9b", "gpt-oss-20b"];
  const STANDARD_TRIO = ["qwen3.5-2b", "gemma4-e4b", "qwen3.5-9b"];
  const machine = (freeGiB: number) =>
    ({ tier: "performance", totalMemoryGB: 32, freeDiskBytes: freeGiB * GiB, freeDiskGB: freeGiB }) as HardwareProfile;
  const recommendedIds = (manager: ModelManager) => manager.getRecommendedModels().map((model) => model.definition.id);

  /** A model file of the right size with a GGUF header. Sparse, so it takes no real disk space. */
  async function installModelFile(modelsDir: string, id: string) {
    const definition = MODEL_CATALOG.find((model) => model.id === id)!;
    const handle = await open(join(modelsDir, definition.hfFile), "w");
    try {
      await handle.write(Buffer.from("GGUF", "ascii"));
      await handle.truncate(definition.sizeBytes);
    } finally {
      await handle.close();
    }
  }

  it("recommends only models the Automatic limit will let setup download", async () => {
    // 32 GB of memory and 60 GB free: Automatic limit is 21 GB, which fits 17.3 GiB but refuses the 27.8 GiB trio.
    const manager = new ModelManager(await fixturePaths(), machine(60));
    await manager.initialize();
    expect(recommendedIds(manager)).toEqual(MEDIUM_TRIO);
  });

  it("keeps recommending a larger trio that is already installed", async () => {
    const paths = await fixturePaths();
    for (const id of LARGER_TRIO) await installModelFile(paths.modelsDir, id);
    // The same disk after the downloads: 27.8 GB of models and 32.2 GB left.
    const manager = new ModelManager(paths, machine(32.2));
    await manager.initialize();
    expect(manager.getInstalledModels().map((model) => model.definition.id).sort()).toEqual([...LARGER_TRIO].sort());
    expect(recommendedIds(manager)).toEqual(LARGER_TRIO);
  });

  it("uses the storage limit saved in Settings", async () => {
    const unlimited = new ModelManager(await fixturePaths(), machine(60), () => UNLIMITED_STORAGE_BUDGET_GB);
    await unlimited.initialize();
    expect(recommendedIds(unlimited)).toEqual(LARGER_TRIO);
    // A limit that cannot be read falls back to Automatic.
    const broken = new ModelManager(await fixturePaths(), machine(60), () => { throw new Error("database closed"); });
    await broken.initialize();
    expect(recommendedIds(broken)).toEqual(MEDIUM_TRIO);
  });

  it("removes no model for a download setup starts in the background, and keeps only the download itself otherwise", async () => {
    const paths = await fixturePaths();
    for (const id of ["qwen3.5-2b", "gemma4-e4b"]) await installModelFile(paths.modelsDir, id);
    const manager = new ModelManager(paths, machine(28));
    await manager.initialize();
    expect(recommendedIds(manager)).toEqual(STANDARD_TRIO);
    // The limit refuses every download here. What matters is what each space check was asked to do.
    const asked: Array<{ kept: string[]; autoCleanupEnabled: boolean | undefined }> = [];
    manager.setStorageManager({
      ensureSpaceForDownload: async (_bytes, options) => {
        asked.push({ kept: [...(options?.protectedModelIds ?? [])].sort(), autoCleanupEnabled: options?.autoCleanupEnabled });
        return { ok: false, freedBytes: 0, message: "Over the storage limit." };
      },
      reserveDownloadBytes: vi.fn(), releaseDownloadBytes: vi.fn(),
    });
    const refused = async (id: string, options?: { makeRoom?: boolean }) => {
      asked.length = 0;
      await manager.startDownload(id, options);
      await vi.waitFor(() => expect(manager.getModel(id)?.status).toBe("error"));
      return asked;
    };
    // Setup's background download turns auto-clean off for its space check, so it cannot delete the first
    // two recommended models and then fetch them again without end.
    expect(await refused("qwen3.5-9b", { makeRoom: false })).toEqual([{ kept: ["qwen3.5-9b"], autoCleanupEnabled: false }]);
    // The same recommended model started by the person follows the saved setting, and only it is kept.
    expect(await refused("qwen3.5-9b")).toEqual([{ kept: ["qwen3.5-9b"], autoCleanupEnabled: undefined }]);
    // So does a model that is not recommended.
    expect(await refused("gpt-oss-20b")).toEqual([{ kept: ["gpt-oss-20b"], autoCleanupEnabled: undefined }]);
  });

  it("picks again when the storage limit is changed in Settings", async () => {
    let limitGB = 0;
    const manager = new ModelManager(await fixturePaths(), machine(200), () => limitGB);
    await manager.initialize();
    expect(recommendedIds(manager)).toEqual(LARGER_TRIO);
    const updates = vi.fn();
    manager.on("models_update", updates);
    // A 12 GB limit cannot hold the larger trio, so setup must stop heading for it.
    limitGB = 12;
    manager.refreshRecommendation();
    expect(recommendedIds(manager)).toEqual(STANDARD_TRIO);
    expect(manager.getModel("gpt-oss-20b")?.recommendedRole).toBeNull();
    expect(updates).toHaveBeenCalled();
    limitGB = UNLIMITED_STORAGE_BUDGET_GB;
    manager.refreshRecommendation();
    expect(recommendedIds(manager)).toEqual(LARGER_TRIO);
    // Nothing changed: nothing is announced.
    updates.mockClear();
    manager.refreshRecommendation();
    expect(updates).not.toHaveBeenCalled();
  });

  it("gives the pick a restart would after models were downloaded in this session", async () => {
    // 79.5 GB free at start: pick stays identical before and after downloading the chosen trio.
    const paths = await fixturePaths();
    const manager = new ModelManager(paths, machine(79.5));
    await manager.initialize();
    const initial = recommendedIds(manager);
    expect(initial).toHaveLength(3);
    expect(initial).not.toEqual(LARGER_TRIO);
    // Setup downloads the trio. Free space fell by its size, so a second look must not count those bytes as free again.
    for (const id of initial) await installModelFile(paths.modelsDir, id);
    await manager.initialize();
    expect(manager.getInstalledModels()).toHaveLength(3);
    expect(recommendedIds(manager)).toEqual(initial);
  });
});

describe("vision inference errors", () => {
  it("surfaces a loaded vision model's error instead of answering without the image", async () => {
    const runtime = new LlamaRuntime(await fixturePaths(), hardware);
    vi.spyOn(runtime, "ensureModelLoaded").mockResolvedValue();
    Object.assign(runtime, { server: { port: 9999, apiKey: null } });
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response('{"error":{"message":"Image decoding failed"}}', { status: 500 }))
      .mockResolvedValueOnce(new Response('data: {"choices":[{"delta":{"content":"I see a cat"}}]}\n\ndata: [DONE]\n\n'));
    vi.stubGlobal("fetch", fetchMock);
    await expect(runtime.streamChatCompletion({
      modelId: "vision-model", modelPath: "/model.gguf", mmprojPath: "/mmproj.gguf", contextLength: 4096,
      messages: [{ role: "user", content: [
        { type: "text", text: "What is in this image?" },
        { type: "image_url", image_url: { url: "data:image/png;base64,test" } },
      ] }],
    }, vi.fn())).rejects.toThrow(/Image decoding failed/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
