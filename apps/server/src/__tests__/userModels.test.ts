import { copyFile, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HardwareProfile, ModelDefinition, ModelState } from "@cloudless/shared";
import { applyCatalogOverlay, getActiveCatalog, getModelDefinition, MODEL_CATALOG, resetCatalogOverlay, setUserModels } from "../models/catalog.js";
import { GgufError, httpByteSource, readGgufMetadata } from "../models/gguf.js";
import { ModelManager } from "../models/manager.js";
import { isHelperModelFile, loadUserModels, parseHuggingFaceLink, planMemory, UserModelService } from "../models/userModels.js";
import { ensureCloudlessDirs, resolveCloudlessPaths } from "../paths.js";
import { routePrompt } from "../runtime/promptRouter.js";
import { StorageManager } from "../storage/storageManager.js";

vi.mock("../hardware/profiler.js", async (original) => ({
  ...(await original<typeof import("../hardware/profiler.js")>()),
  getFreeDiskBytes: async () => 500 * 1024 ** 3,
}));

const GiB = 1024 ** 3;
const dirs: string[] = [];
afterEach(async () => {
  resetCatalogOverlay();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function hardware(totalMemoryGB: number): HardwareProfile {
  return {
    tier: totalMemoryGB >= 48 ? "workstation" : totalMemoryGB >= 24 ? "performance" : "standard",
    totalMemoryGB,
    gpuAcceleration: "metal",
    isAppleSilicon: true,
    freeDiskBytes: 500 * GiB,
    freeDiskGB: 500,
  } as HardwareProfile;
}

// --- A small GGUF writer, enough to build test headers. -----------------------------------------

type Value =
  | { t: "u32"; v: number }
  | { t: "str"; v: string }
  | { t: "strs"; v: string[] }
  | { t: "i32s"; v: number[] };

function ggufHeader(entries: Record<string, Value>, magic = "GGUF"): Buffer {
  const parts: Buffer[] = [];
  const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); parts.push(b); };
  const u64 = (n: number) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); parts.push(b); };
  const str = (s: string) => { const b = Buffer.from(s, "utf8"); u64(b.length); parts.push(b); };
  parts.push(Buffer.from(magic, "ascii"));
  u32(3);
  u64(0);
  u64(Object.keys(entries).length);
  for (const [key, value] of Object.entries(entries)) {
    str(key);
    if (value.t === "u32") { u32(4); u32(value.v); }
    if (value.t === "str") { u32(8); str(value.v); }
    if (value.t === "strs") { u32(9); u32(8); u64(value.v.length); value.v.forEach(str); }
    if (value.t === "i32s") { u32(9); u32(5); u64(value.v.length); for (const n of value.v) { const b = Buffer.alloc(4); b.writeInt32LE(n); parts.push(b); } }
  }
  return Buffer.concat(parts);
}

function chatModelHeader(extra: Record<string, Value> = {}): Buffer {
  return ggufHeader({
    "general.architecture": { t: "str", v: "llama" },
    "general.type": { t: "str", v: "model" },
    "general.name": { t: "str", v: "Tiny Test 1B" },
    "general.size_label": { t: "str", v: "1B" },
    "general.file_type": { t: "u32", v: 15 },
    "llama.context_length": { t: "u32", v: 131072 },
    "llama.block_count": { t: "u32", v: 16 },
    "llama.embedding_length": { t: "u32", v: 2048 },
    "llama.attention.head_count": { t: "u32", v: 32 },
    "llama.attention.head_count_kv": { t: "u32", v: 8 },
    "tokenizer.ggml.tokens": { t: "strs", v: Array.from({ length: 5000 }, (_, i) => `tok${i}`) },
    "tokenizer.chat_template": { t: "str", v: "{% if enable_thinking %}<think>{% endif %}{{ messages }}" },
    ...extra,
  });
}

const bufferSource = (buffer: Buffer) => async (offset: number, length: number) => buffer.subarray(offset, offset + length);

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

/** A file that starts with `header` and is padded out to `bytes`, standing in for model weights. */
async function modelFile(dir: string, name: string, header: Buffer, bytes = 3 * 1024 * 1024): Promise<string> {
  const file = join(dir, name);
  await writeFile(file, Buffer.concat([header, Buffer.alloc(Math.max(0, bytes - header.length))]));
  return file;
}

// --- Header reader --------------------------------------------------------------------------------

describe("readGgufMetadata", () => {
  it("reads the model's shape and skips the tokenizer without keeping it", async () => {
    const meta = await readGgufMetadata(bufferSource(chatModelHeader()));
    expect(meta).toMatchObject({
      architecture: "llama",
      name: "Tiny Test 1B",
      sizeLabel: "1B",
      fileType: "model",
      contextLength: 131072,
      blockCount: 16,
      headCount: 32,
      headCountKv: 8,
      hasChatTemplate: true,
      templateMentionsThinking: true,
      quantizationType: 15,
      splitCount: null,
    });
  });

  it("averages a per-layer KV head count", async () => {
    const meta = await readGgufMetadata(bufferSource(chatModelHeader({ "llama.attention.head_count_kv": { t: "i32s", v: [8, 8, 2, 2] } })));
    expect(meta.headCountKv).toBe(5);
  });

  it("won't download a whole model when the server ignores the byte range", async () => {
    const fetchImpl = (async () =>
      new Response(new Uint8Array(16), { status: 200, headers: { "content-length": String(20 * GiB) } })) as unknown as typeof fetch;
    await expect(readGgufMetadata(httpByteSource("https://huggingface.co/a/b/resolve/c/d.gguf", {}, fetchImpl))).rejects.toThrow(/part of a file/);
  });

  it("refuses files that are not GGUF or stop part way", async () => {
    await expect(readGgufMetadata(bufferSource(ggufHeader({}, "<htm")))).rejects.toBeInstanceOf(GgufError);
    const whole = chatModelHeader();
    await expect(readGgufMetadata(bufferSource(whole.subarray(0, 200)))).rejects.toThrow(/ended/);
  });
});

// --- Planning -------------------------------------------------------------------------------------

describe("planMemory", () => {
  const meta = { contextLength: 131072, blockCount: 32, headCount: 32, headCountKv: 8, keyLength: 128, valueLength: 128, embeddingLength: 4096 };

  it("picks the longest context that fits, within the computer's cap", () => {
    // 8B at Q4 is about 4.6 GB; 128 KB of KV cache per token.
    const plan16 = planMemory(meta, 4.6 * GiB, { totalMemoryGB: 16 }, 8192);
    expect(plan16.contextLength).toBe(8192);
    const plan8 = planMemory(meta, 4.6 * GiB, { totalMemoryGB: 8 }, 32768);
    expect(plan8.contextLength).toBe(4096);
    expect(plan8.minRamGB).toBeLessThanOrEqual(8);
  });

  it("says nothing fits when the weights alone are too big", () => {
    const plan = planMemory(meta, 30 * GiB, { totalMemoryGB: 16 }, 32768);
    expect(plan.contextLength).toBeNull();
    expect(plan.minRamGB).toBeGreaterThan(16);
  });
});

// --- Links ----------------------------------------------------------------------------------------

describe("parseHuggingFaceLink", () => {
  it("reads repo, folder and file links", () => {
    expect(parseHuggingFaceLink("unsloth/Qwen3-4B-GGUF")).toEqual({ repo: "unsloth/Qwen3-4B-GGUF", revision: null, file: null });
    expect(parseHuggingFaceLink("huggingface.co/unsloth/Qwen3-4B-GGUF")).toMatchObject({ repo: "unsloth/Qwen3-4B-GGUF" });
    expect(parseHuggingFaceLink("https://huggingface.co/unsloth/Qwen3-4B-GGUF/blob/main/Qwen3-4B-Q4_K_M.gguf")).toEqual({
      repo: "unsloth/Qwen3-4B-GGUF",
      revision: "main",
      file: "Qwen3-4B-Q4_K_M.gguf",
    });
    expect(parseHuggingFaceLink("https://hf.co/a/b/tree/main/7B/checkpoint.gguf")).toEqual({
      repo: "a/b", revision: "main", file: null, folder: "7B/checkpoint.gguf",
    });
    expect(parseHuggingFaceLink("https://hf.co/a/b/resolve/abc123/sub/x.gguf?download=true")).toEqual({ repo: "a/b", revision: "abc123", file: "sub/x.gguf" });
  });

  it("refuses other sites and odd paths", () => {
    expect(parseHuggingFaceLink("https://example.com/a/b")).toBeNull();
    expect(parseHuggingFaceLink("https://huggingface.co.evil.com/a/b")).toBeNull();
    expect(parseHuggingFaceLink("https://huggingface.co/a")).toBeNull();
    expect(parseHuggingFaceLink("https://huggingface.co/a/b/blob/main/..%2F..%2Fetc.gguf")).toBeNull();
  });
});

// --- Adding a model ---------------------------------------------------------------------------------

async function setup(totalMemoryGB = 16) {
  const dir = await tempDir("cloudless-user-models-");
  vi.stubEnv("CLOUDLESS_DATA_DIR", dir);
  const paths = resolveCloudlessPaths();
  await ensureCloudlessDirs(paths);
  const hw = hardware(totalMemoryGB);
  const manager = new ModelManager(paths, hw);
  await manager.initialize();
  const service = new UserModelService({ dataDir: paths.dataDir, modelsDir: paths.modelsDir, hardware: hw, manager });
  return { dir, paths, manager, service };
}

describe("Local import storage admission", () => {
  async function fixture(budgetMiB: number, copyFileImpl: typeof copyFile) {
    const { paths, manager } = await setup();
    const sourceDir = await tempDir("cloudless-import-source-");
    const storageManager = new StorageManager(paths, hardware(16), {
      modelManager: manager,
      getSettings: () => ({ budgetGB: budgetMiB / 1024, autoCleanupEnabled: false }),
    });
    const service = new UserModelService({
      ...paths, hardware: hardware(16), manager, storageManager, copyFileImpl,
    });
    const first = await modelFile(sourceDir, "first.gguf", chatModelHeader());
    const second = await modelFile(sourceDir, "second.gguf", chatModelHeader(), 4 * 1024 ** 2);
    return { service, first, second };
  }

  it("rejects an over-budget import before copying", async () => {
    const copy = vi.fn(copyFile);
    const { service, first } = await fixture(2, copy);
    await expect(service.add({ path: first })).rejects.toMatchObject({ status: 507, message: expect.stringContaining("storage limit") });
    expect(copy).not.toHaveBeenCalled();
  });

  it("counts a concurrent import reservation before the copy writes any bytes", async () => {
    let markStarted!: () => void;
    let resume!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    const paused = new Promise<void>((resolve) => { resume = resolve; });
    const { service, first, second } = await fixture(6, async (from, to) => {
      markStarted();
      await paused;
      await copyFile(from, to);
    });
    const pending = service.add({ path: first });
    try {
      await Promise.race([started, pending]);
      await expect(service.add({ path: second })).rejects.toMatchObject({ status: 507 });
    } finally {
      resume();
      await pending;
    }
  });

  it("admits another import when partial copy bytes are already in storage usage", async () => {
    let markStarted!: () => void;
    let resume!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    const paused = new Promise<void>((resolve) => { resume = resolve; });
    const { service, first, second } = await fixture(7.5, async (from, to) => {
      if (from === first) {
        await writeFile(to, (await readFile(from)).subarray(0, 2 * 1024 ** 2));
        markStarted();
        await paused;
      }
      await copyFile(from, to);
    });
    const pending = service.add({ path: first });
    try {
      await Promise.race([started, pending]);
      await expect(service.add({ path: second })).resolves.toMatchObject({ modelId: expect.any(String) });
    } finally {
      resume();
      await pending;
    }
  });

  it("releases the reservation after a copy failure", async () => {
    let fail = true;
    const { service, first, second } = await fixture(6, async (from, to) => {
      if (fail) throw new Error("copy failed");
      await copyFile(from, to);
    });
    await expect(service.add({ path: first })).rejects.toThrow(/couldn't copy/);
    fail = false;
    await expect(service.add({ path: second })).resolves.toMatchObject({ modelId: expect.any(String) });
  });
});

describe("UserModelService with a file", () => {
  it("copies the file in, installs it with a fitted context, and remembers it", async () => {
    const { dir, paths, manager, service } = await setup(16);
    const source = await modelFile(dir, "tiny-test.gguf", chatModelHeader());

    const inspection = await service.inspect({ path: source });
    expect(inspection).toMatchObject({ ok: true, source: "user-file", name: "tiny-test", quantization: "Q4_K_M", supportsReasoning: true });
    expect(inspection.contextLength).toBe(8192);

    const { modelId } = await service.add({ path: source });
    expect(modelId).toMatch(/^user-tiny-test-[a-f0-9]{10}$/);
    const state = manager.getModel(modelId)!;
    expect(state.status).toBe("installed");
    expect(state.localPath).toBe(join(paths.modelsDir, `${modelId}.gguf`));
    expect(state.definition).toMatchObject({ family: "Custom", source: "user-file", downloadUrl: "", ranking: { defaultEligible: false } });
    // The original stays where it was.
    expect((await stat(source)).isFile()).toBe(true);

    const saved = await loadUserModels(paths.dataDir);
    expect(saved.map((model) => model.id)).toEqual([modelId]);

    // Adding the same file again is a no-op that returns the same model.
    expect((await service.inspect({ path: source })).existingModelId).toBe(modelId);
    expect((await service.add({ path: source })).modelId).toBe(modelId);
  });

  it("keeps both concurrent adds and both concurrent removals in the saved registry and catalog", async () => {
    const { dir, paths, manager, service } = await setup();
    const files = await Promise.all(
      ["old-one", "old-two", "new-one", "new-two"].map((name) => modelFile(dir, `${name}.gguf`, chatModelHeader())),
    );
    const oldOne = await service.add({ path: files[0] });
    const oldTwo = await service.add({ path: files[1] });
    await manager.deleteModel(oldOne.modelId);
    await manager.deleteModel(oldTwo.modelId);
    const [, , newOne, newTwo] = await Promise.all([
      service.forget(oldOne.modelId),
      service.forget(oldTwo.modelId),
      service.add({ path: files[2] }),
      service.add({ path: files[3] }),
    ]);
    expect((await loadUserModels(paths.dataDir)).map((model) => model.id).sort()).toEqual(
      [newOne.modelId, newTwo.modelId].sort(),
    );
    for (const { modelId } of [oldOne, oldTwo]) {
      expect(getModelDefinition(modelId)).toBeUndefined();
      expect(manager.getModel(modelId)).toBeUndefined();
    }
    for (const { modelId } of [newOne, newTwo]) {
      expect(manager.getModel(modelId)?.status).toBe("installed");
    }
  });

  it("cleans abandoned imports but leaves an active import alone during aggressive cleanup", async () => {
    const { dir, paths, manager } = await setup();
    const source = await modelFile(dir, "tiny.gguf", chatModelHeader());
    const abandoned = join(paths.modelsDir, "abandoned.gguf.importing");
    await writeFile(abandoned, "partial");
    const storage = new StorageManager(paths, hardware(16), { modelManager: manager });
    const service = new UserModelService({
      dataDir: paths.dataDir,
      modelsDir: paths.modelsDir,
      hardware: hardware(16),
      manager,
      copyFileImpl: async (from, to, mode) => {
        if (mode) throw new Error("clone unavailable");
        await writeFile(to, "partial");
        await storage.runHygiene({ aggressive: true });
        await expect(stat(abandoned)).rejects.toMatchObject({ code: "ENOENT" });
        expect(await readFile(to, "utf8")).toBe("partial");
        await copyFile(from, to);
      },
    });
    const { modelId } = await service.add({ path: source });
    expect(manager.getModel(modelId)?.status).toBe("installed");
  });

  it("distinguishes same-name, same-size files with identical headers but different weights", async () => {
    const { dir, manager, service } = await setup();
    const header = chatModelHeader();
    const first = await modelFile(dir, "checkpoint.gguf", header);
    const second = join(await tempDir("cloudless-other-checkpoint-"), "checkpoint.gguf");
    const other = await readFile(first);
    other[other.length - 1] = 1;
    await writeFile(second, other);

    const a = await service.add({ path: first });
    expect((await service.inspect({ path: first })).existingModelId).toBe(a.modelId);
    expect((await service.inspect({ path: second })).existingModelId).toBeNull();
    const b = await service.add({ path: second });
    expect(b.modelId).not.toBe(a.modelId);
    expect(manager.getModel(b.modelId)?.status).toBe("installed");
  });

  it("is still installed after a restart", async () => {
    const { dir, paths, service } = await setup(16);
    const { modelId } = await service.add({ path: await modelFile(dir, "tiny.gguf", chatModelHeader()) });
    resetCatalogOverlay();
    expect(getModelDefinition(modelId)).toBeUndefined();
    expect(await UserModelService.loadIntoCatalog(paths.dataDir)).toBe(1);
    const restarted = new ModelManager(paths, hardware(16));
    await restarted.initialize();
    expect(restarted.getModel(modelId)).toMatchObject({ status: "installed", localPath: join(paths.modelsDir, `${modelId}.gguf`) });
  });

  it("keeps added models when the saved list is damaged, and a later add doesn't wipe them", async () => {
    const { dir, paths, service } = await setup(16);
    const first = await service.add({ path: await modelFile(dir, "first.gguf", chatModelHeader()) });
    const second = await service.add({ path: await modelFile(dir, "second.gguf", chatModelHeader(), 4 * 1024 ** 2) });
    // A crash part way through a save can leave the file cut short.
    const registry = join(paths.dataDir, "user-models.json");
    const saved = await readFile(registry, "utf8");
    await writeFile(registry, saved.slice(0, Math.floor(saved.length / 2)));

    resetCatalogOverlay();
    expect(await UserModelService.loadIntoCatalog(paths.dataDir)).toBe(2);
    const restarted = new ModelManager(paths, hardware(16));
    await restarted.initialize();
    for (const { modelId } of [first, second]) expect(restarted.getModel(modelId)?.status).toBe("installed");

    const after = new UserModelService({ dataDir: paths.dataDir, modelsDir: paths.modelsDir, hardware: hardware(16), manager: restarted });
    const third = await after.add({ path: await modelFile(dir, "third.gguf", chatModelHeader(), 5 * 1024 ** 2) });
    expect((await loadUserModels(paths.dataDir)).map((model) => model.id).sort()).toEqual(
      [first.modelId, second.modelId, third.modelId].sort(),
    );
  });

  it("falls back to a full copy where the disk can't clone, and leaves nothing behind when the copy fails", async () => {
    const { dir, paths, manager } = await setup(16);
    const source = await modelFile(dir, "tiny.gguf", chatModelHeader());
    const { copyFile } = await import("node:fs/promises");
    const modes: Array<number | undefined> = [];
    const service = new UserModelService({
      dataDir: paths.dataDir,
      modelsDir: paths.modelsDir,
      hardware: hardware(16),
      manager,
      copyFileImpl: async (from, to, mode) => {
        modes.push(mode);
        if (mode) throw Object.assign(new Error("clone not supported"), { code: "ENOTSUP" });
        await copyFile(from, to);
      },
    });
    const { modelId } = await service.add({ path: source });
    expect(modes).toEqual([expect.any(Number), undefined]);
    expect(manager.getModel(modelId)?.status).toBe("installed");

    const failing = new UserModelService({
      dataDir: paths.dataDir,
      modelsDir: paths.modelsDir,
      hardware: hardware(16),
      manager,
      copyFileImpl: async (_from, to) => {
        await writeFile(to, "half");
        throw new Error("disk went away");
      },
    });
    const other = await modelFile(dir, "other.gguf", chatModelHeader(), 4 * 1024 * 1024);
    await expect(failing.add({ path: other })).rejects.toThrow(/couldn't copy/);
    const { readdir } = await import("node:fs/promises");
    expect((await readdir(paths.modelsDir)).filter((name) => name.endsWith(".importing"))).toEqual([]);
    expect((await loadUserModels(paths.dataDir)).map((model) => model.id)).toEqual([modelId]);
  });

  it("refuses projector files, split pieces and models too big for the computer", async () => {
    const { dir, service } = await setup(16);
    const projector = await modelFile(dir, "mmproj.gguf", chatModelHeader({ "general.type": { t: "str", v: "mmproj" } }));
    expect((await service.inspect({ path: projector })).reasons[0]).toMatch(/vision add-on/);
    const split = await modelFile(dir, "split.gguf", chatModelHeader({ "split.count": { t: "u32", v: 3 } }));
    expect((await service.inspect({ path: split })).reasons.join(" ")).toMatch(/split into 3 files/);
    await expect(service.add({ path: split })).rejects.toThrow(/split into 3 files/);
    const notGguf = await modelFile(dir, "page.gguf", Buffer.from("<html>not a model</html>"));
    await expect(service.inspect({ path: notGguf })).rejects.toThrow(/not a GGUF/);
    await expect(service.inspect({ path: join(dir, "missing.gguf") })).rejects.toThrow(/can't find/);
    await expect(service.inspect({ path: "relative/model.gguf" })).rejects.toThrow(/Choose a model file/);
  });

  it("forgets the model after it is deleted, and the catalog drops it", async () => {
    const { dir, paths, manager, service } = await setup(16);
    const { modelId } = await service.add({ path: await modelFile(dir, "tiny.gguf", chatModelHeader()) });
    await manager.deleteModel(modelId);
    await service.forget(modelId);
    expect(getModelDefinition(modelId)).toBeUndefined();
    expect(manager.getModel(modelId)).toBeUndefined();
    expect(await loadUserModels(paths.dataDir)).toEqual([]);
  });

  it("restores a missing file model by re-adding the original", async () => {
    const { dir, paths, service } = await setup(16);
    const request = { path: await modelFile(dir, "tiny.gguf", chatModelHeader()) };
    const { modelId } = await service.add(request);
    const managedPath = join(paths.modelsDir, `${modelId}.gguf`);
    await rm(managedPath);

    const fresh = new ModelManager(paths, hardware(16));
    await fresh.initialize();
    const recovery = new UserModelService({
      dataDir: paths.dataDir,
      modelsDir: paths.modelsDir,
      hardware: hardware(16),
      manager: fresh,
    });

    expect(fresh.getModel(modelId)?.status).toBe("not_installed");
    await expect(fresh.startDownload(modelId)).rejects.toThrow(/Add it again/);
    expect(await recovery.inspect(request)).toMatchObject({ ok: true, existingModelId: null });
    expect((await recovery.add(request)).modelId).toBe(modelId);
    expect(fresh.getModel(modelId)).toMatchObject({ status: "installed", localPath: managedPath });
    expect((await recovery.inspect(request)).existingModelId).toBe(modelId);
    expect((await loadUserModels(paths.dataDir)).map((model) => model.id)).toEqual([modelId]);
  });
});

describe("UserModelService with a Hugging Face link", () => {
  it("pins the commit, picks Q4_K_M with its projector, reads the header by range, and starts the download", async () => {
    const { paths, manager } = await setup(16);
    const header = chatModelHeader();
    const sha = "a".repeat(40);
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === "https://huggingface.co/api/models/someone/Tiny-GGUF") {
        return Response.json({ sha, gated: false, tags: ["gguf", "license:apache-2.0"] });
      }
      if (url.startsWith(`https://huggingface.co/api/models/someone/Tiny-GGUF/tree/${sha}`)) {
        return Response.json([
          { type: "file", path: "README.md", size: 10 },
          { type: "file", path: "Tiny-Q8_0.gguf", size: 2 * GiB, lfs: { oid: "1".repeat(64), size: 2 * GiB } },
          { type: "file", path: "Tiny-Q4_K_M.gguf", size: 1 * GiB, lfs: { oid: "2".repeat(64), size: 1 * GiB } },
          { type: "file", path: "Tiny-Q2_K-00001-of-00002.gguf", size: GiB / 2, lfs: { oid: "3".repeat(64), size: GiB / 2 } },
          { type: "file", path: "mmproj-F16.gguf", size: 300_000_000, lfs: { oid: "4".repeat(64), size: 300_000_000 } },
        ]);
      }
      if (url === `https://huggingface.co/someone/Tiny-GGUF/resolve/${sha}/Tiny-Q4_K_M.gguf`) {
        const range = /bytes=(\d+)-(\d+)/.exec(String((init?.headers as Record<string, string>)?.Range))!;
        return new Response(new Uint8Array(header.subarray(Number(range[1]), Number(range[2]) + 1)), { status: 206 });
      }
      return new Response("not found", { status: 404 });
    });
    const startDownload = vi.spyOn(manager, "startDownload").mockImplementation(async (id) => manager.getModel(id)!);
    const service = new UserModelService({
      dataDir: paths.dataDir,
      modelsDir: paths.modelsDir,
      hardware: hardware(16),
      manager,
      fetchImpl: fetchMock as typeof fetch,
    });

    const inspection = await service.inspect({ url: "https://huggingface.co/someone/Tiny-GGUF" });
    expect(inspection).toMatchObject({ ok: true, name: "Tiny", fileName: "Tiny-Q4_K_M.gguf", revision: sha, vision: true, quantization: "Q4_K_M" });
    expect(inspection.alternatives?.map((file) => file.fileName)).toEqual(["Tiny-Q4_K_M.gguf", "Tiny-Q8_0.gguf"]);

    const { modelId } = await service.add({ url: "someone/Tiny-GGUF" });
    expect(startDownload).toHaveBeenCalledWith(modelId);
    expect(getModelDefinition(modelId)).toMatchObject({
      source: "user-link",
      hfRepo: "someone/Tiny-GGUF",
      hfRevision: sha,
      sha256: "2".repeat(64),
      sizeBytes: GiB,
      downloadUrl: `https://huggingface.co/someone/Tiny-GGUF/resolve/${sha}/Tiny-Q4_K_M.gguf`,
      license: { name: "apache-2.0" },
      mmproj: { hfFile: "mmproj-F16.gguf", sha256: "4".repeat(64) },
    });
  });

  it.each([
    { name: "uses the selected file's directory", siblings: [], projector: "B/mmproj-BF16.gguf" },
    { name: "refuses a generic projector shared by different models", siblings: ["B/Other-Q4_K_M.gguf"], projector: null },
    { name: "refuses multiple generic projectors", siblings: ["B/mmproj-F16.gguf"], projector: null },
    {
      name: "matches a named projector when models share a directory",
      siblings: ["B/Other-Q4_K_M.gguf", "B/Other-mmproj-F16.gguf", "B/mmproj-Tiny-BF16.gguf"],
      projector: "B/mmproj-Tiny-BF16.gguf",
    },
  ])("$name", async ({ siblings, projector }) => {
    const { paths, manager } = await setup();
    vi.spyOn(manager, "startDownload").mockImplementation(async (id) => manager.getModel(id)!);
    const sha = "a".repeat(40);
    const header = chatModelHeader();
    const chosen = "B/Tiny-Q4_K_M.gguf";
    const base = "https://huggingface.co";
    const resolved = `${base}/a/b/resolve/${sha}`;
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      if (url === `${base}/api/models/a/b/revision/main`) return Response.json({ sha });
      if (url === `${base}/api/models/a/b/tree/${sha}?recursive=true`) {
        const names = [chosen, "A/Other-Q4_K_M.gguf", "A/mmproj-F16.gguf", "B/mmproj-BF16.gguf", ...siblings];
        return Response.json(names.map((path) => ({ type: "file", path, lfs: { oid: "a".repeat(64), size: GiB } })));
      }
      if (url === `${resolved}/${chosen}`) {
        const range = /bytes=(\d+)-(\d+)/.exec(String((init?.headers as Record<string, string>)?.Range))!;
        return new Response(new Uint8Array(header.subarray(Number(range[1]), Number(range[2]) + 1)), { status: 206 });
      }
      return new Response(null, { status: 404 });
    });
    const service = new UserModelService({ ...paths, hardware: hardware(16), manager, fetchImpl });
    const { modelId, inspection } = await service.add({ url: `${base}/a/b/blob/main/${chosen}` });
    expect(inspection.vision).toBe(Boolean(projector));
    expect(getModelDefinition(modelId)?.mmproj?.downloadUrl).toBe(projector ? `${resolved}/${projector}` : undefined);
  });

  it("limits tree links to the requested subtree, including alternatives", async () => {
    const { paths, manager } = await setup();
    const header = chatModelHeader();
    const sha = "a".repeat(40);
    const selected = "7B/nested/Tiny-Q8_0.gguf";
    const downloadUrl = `https://huggingface.co/a/b/resolve/${sha}/${selected}`;
    const treeUrl = `https://huggingface.co/api/models/a/b/tree/${sha}`;
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/revision/main")) return Response.json({ sha });
      if (url === `${treeUrl}/7B?recursive=true` || url === `${treeUrl}/empty?recursive=true`) {
        const names = ["7B-other/Tiny-Q4_K_M.gguf", "Tiny-Q4_K_M.gguf", selected];
        return Response.json(names.map((path) => ({ type: "file", path, lfs: { oid: "a".repeat(64), size: GiB } })));
      }
      if (url === downloadUrl) {
        const range = /bytes=(\d+)-(\d+)/.exec(String((init?.headers as Record<string, string>)?.Range))!;
        return new Response(new Uint8Array(header.subarray(Number(range[1]), Number(range[2]) + 1)), { status: 206 });
      }
      return new Response(null, { status: 404 });
    });
    const service = new UserModelService({ ...paths, hardware: hardware(16), manager, fetchImpl });
    const inspection = await service.inspect({ url: "https://huggingface.co/a/b/tree/main/7B" });
    expect(inspection).toMatchObject({ ok: true, fileName: "Tiny-Q8_0.gguf" });
    expect(inspection.alternatives?.map((file) => file.fileName)).toEqual([selected]);
    await expect(service.inspect({ url: "https://huggingface.co/a/b/tree/main/empty" })).rejects.toThrow(/folder has no GGUF/);
    await expect(service.inspect({ url: "https://huggingface.co/a/b/tree/main/missing" })).rejects.toThrow(/folder isn't available/);
  });

  describe("helper files", () => {
    const sha = "a".repeat(40);
    const base = "https://huggingface.co";
    /** A fake hub for `repo` with these files; serves `header` for any file under resolve/. */
    const hub = (repo: string, files: Array<[string, number]>, header = chatModelHeader()) =>
      vi.fn<typeof fetch>(async (input, init) => {
        const url = String(input);
        if (url === `${base}/api/models/${repo}`) return Response.json({ sha });
        if (url === `${base}/api/models/${repo}/tree/${sha}?recursive=true`) {
          return Response.json(files.map(([path, size]) => ({ type: "file", path, lfs: { oid: "a".repeat(64), size } })));
        }
        if (url.startsWith(`${base}/${repo}/resolve/${sha}/`)) {
          const range = /bytes=(\d+)-(\d+)/.exec(String((init?.headers as Record<string, string>)?.Range))!;
          return new Response(new Uint8Array(header.subarray(Number(range[1]), Number(range[2]) + 1)), { status: 206 });
        }
        return new Response(null, { status: 404 });
      });

    it("knows draft and prediction-head files by folder or name", () => {
      for (const file of ["MTP/dflash-Qwen4-35B-A3B-Q4_K_M.gguf", "MTP/mtp-Qwen4-35B-A3B-Q4_K.gguf", "dflash-Tiny-Q4_K_M.gguf", "Tiny-1B-draft-Q8_0.gguf", "eagle3/Tiny.gguf"]) {
        expect(isHelperModelFile(file), file).toBe(true);
      }
      for (const file of ["Qwen4-35B-A3B-Q4_K_M.gguf", "UD-Q4_K_M/Qwen4-35B-A3B-UD-Q4_K_M-00001-of-00002.gguf", "Mistral-Small-3.2-24B-Q4_K_M.gguf"]) {
        expect(isHelperModelFile(file), file).toBe(false);
      }
    });

    it("picks the main model over a helper with a preferred quantization, and leaves helpers out of the list", async () => {
      const { paths, manager } = await setup(16);
      const fetchImpl = hub("someone/Tiny-GGUF", [["MTP/dflash-Tiny-Q4_K_M.gguf", 0.2 * GiB], ["Tiny-Q8_0.gguf", 1.2 * GiB]]);
      const service = new UserModelService({ ...paths, hardware: hardware(16), manager, fetchImpl });
      const inspection = await service.inspect({ url: "someone/Tiny-GGUF" });
      expect(inspection).toMatchObject({ ok: true, fileName: "Tiny-Q8_0.gguf" });
      expect(inspection.alternatives?.map((file) => file.fileName)).toEqual(["Tiny-Q8_0.gguf"]);
    });

    it("says every version is split, and names the copy Cloudless lists, when only helpers are single files", async () => {
      const { paths, manager } = await setup(128);
      // The shape of unsloth/Qwen4-35B-A3B-GGUF: real versions are split, only the helpers are single files.
      const fetchImpl = hub("unsloth/Qwen4-35B-A3B-GGUF", [
        ["MTP/dflash-Qwen4-35B-A3B-Q4_K_M.gguf", 0.22 * GiB],
        ["MTP/mtp-Qwen4-35B-A3B-Q4_K.gguf", 1.47 * GiB],
        ["UD-Q4_K_M/Qwen4-35B-A3B-UD-Q4_K_M-00001-of-00002.gguf", 22 * GiB],
        ["UD-Q4_K_M/Qwen4-35B-A3B-UD-Q4_K_M-00002-of-00002.gguf", 10.7 * GiB],
      ]);
      const service = new UserModelService({ ...paths, hardware: hardware(128), manager, fetchImpl });
      const listed = getActiveCatalog().find((model) => model.id === "qwen4-35b-a3b")!;
      await expect(service.inspect({ url: "https://huggingface.co/unsloth/Qwen4-35B-A3B-GGUF" })).rejects.toThrow(
        `Every version in that repo is split into several files. Cloudless needs a single-file version. Cloudless already lists ${listed.displayName}: download it under More models.`,
      );
    });

    it("refuses a repo of only helpers, and a helper linked directly", async () => {
      const { paths, manager } = await setup(16);
      const only = hub("someone/Tiny-Draft-GGUF", [["dflash-Tiny-Q4_K_M.gguf", 0.2 * GiB]]);
      await expect(new UserModelService({ ...paths, hardware: hardware(16), manager, fetchImpl: only }).inspect({ url: "someone/Tiny-Draft-GGUF" }))
        .rejects.toThrow(/only has helper files/);
      const linked = hub("someone/Tiny-GGUF", [["Tiny-Q8_0.gguf", GiB], ["MTP/dflash-Tiny-Q4_K_M.gguf", 0.2 * GiB]]);
      linked.mockImplementationOnce(async () => Response.json({ sha }));
      const service = new UserModelService({ ...paths, hardware: hardware(16), manager, fetchImpl: linked });
      const inspection = await service.inspect({ url: `${base}/someone/Tiny-GGUF/blob/main/MTP/dflash-Tiny-Q4_K_M.gguf` });
      expect(inspection.ok).toBe(false);
      expect(inspection.reasons.join(" ")).toMatch(/helper file/);
    });
  });

  it("explains gated and missing repos", async () => {
    const { paths, manager } = await setup(16);
    const make = (reply: () => Response) =>
      new UserModelService({ dataDir: paths.dataDir, modelsDir: paths.modelsDir, hardware: hardware(16), manager, fetchImpl: (async () => reply()) as typeof fetch });
    await expect(make(() => Response.json({ sha: "b".repeat(40), gated: "manual" })).inspect({ url: "a/b" })).rejects.toThrow(/accept its terms/);
    await expect(make(() => new Response("", { status: 401 })).inspect({ url: "a/b" })).rejects.toThrow(/private, gated, or misspelled/);
  });
});

// --- Catalog and routing ------------------------------------------------------------------------------

function userDefinition(id = "user-mine-0123456789"): ModelDefinition {
  const { mmproj: _mmproj, sha256: _sha, hfRevision: _rev, license: _license, ...base } = MODEL_CATALOG.find((model) => !model.mmproj)!;
  return {
    ...base,
    id,
    family: "Custom",
    source: "user-file",
    hfRepo: "local",
    hfFile: `${id}.gguf`,
    downloadUrl: "",
    ranking: { quality: 50, activeParamsB: 1, defaultEligible: false },
  };
}

describe("catalog", () => {
  it("keeps added models through a remote overlay, which can never add a user- id", () => {
    setUserModels([userDefinition()]);
    applyCatalogOverlay([{ ...MODEL_CATALOG[0]!, id: "user-sneaky-0000000000" }]);
    const ids = getActiveCatalog().map((model) => model.id);
    expect(ids).toContain("user-mine-0123456789");
    expect(ids).not.toContain("user-sneaky-0000000000");
  });

  it("ignores saved entries that point outside Cloudless's own file names", async () => {
    const dir = await tempDir("cloudless-registry-");
    const bad = { ...userDefinition(), hfFile: "../../etc/passwd.gguf" };
    const link = { ...userDefinition("user-link-0123456789"), source: "user-link", downloadUrl: "https://evil.example/x.gguf", sha256: "a".repeat(64) };
    await writeFile(join(dir, "user-models.json"), JSON.stringify({ version: 1, models: [bad, link, userDefinition("user-ok-0123456789")] }));
    expect((await loadUserModels(dir)).map((model) => model.id)).toEqual(["user-ok-0123456789"]);
    expect(JSON.parse(await readFile(join(dir, "user-models.json"), "utf8")).models).toHaveLength(3);
  });

  it("skips a link entry whose projector details are damaged, and still starts", async () => {
    const dir = await tempDir("cloudless-registry-");
    const link = (id: string, mmproj: unknown) => ({
      ...userDefinition(id), source: "user-link", hfFile: `${id}.gguf`,
      downloadUrl: "https://huggingface.co/org/repo/resolve/abc/model.gguf", sha256: "a".repeat(64), mmproj,
    });
    await writeFile(join(dir, "user-models.json"), JSON.stringify({ version: 1, models: [
      link("user-empty-0123456789", {}),
      link("user-text-0123456789", "mmproj.gguf"),
      link("user-badsha-0123456789", { downloadUrl: "https://huggingface.co/org/repo/resolve/abc/mmproj.gguf", sha256: 7 }),
      userDefinition("user-ok-0123456789"),
    ] }));
    await expect(UserModelService.loadIntoCatalog(dir)).resolves.toBe(1);
    expect((await loadUserModels(dir)).map((model) => model.id)).toEqual(["user-ok-0123456789"]);
  });
});

describe("Auto", () => {
  const installed = (definition: ModelDefinition): ModelState =>
    ({ definition, status: "installed", localPath: "/x", isActive: false, isLoading: false }) as ModelState;

  it("sticks to catalog models, and uses an added one only when picked or alone", () => {
    const mine = installed({ ...userDefinition(), role: "smart", sizeBytes: 50 * GiB });
    const catalog = installed(MODEL_CATALOG.find((model) => model.role === "balanced")!);
    const route = (installedModels: ModelState[], selectedModelId: string | null = null) =>
      routePrompt({ content: "hello there", hasAttachments: false, hasWorkspace: false, installedModels, selectedModelId }).resolvedModelId;
    expect(route([mine, catalog])).toBe(catalog.definition.id);
    expect(route([mine, catalog], mine.definition.id)).toBe(mine.definition.id);
    expect(route([mine])).toBe(mine.definition.id);
  });
});
