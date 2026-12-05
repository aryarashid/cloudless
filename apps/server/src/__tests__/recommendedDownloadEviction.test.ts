import { mkdir, mkdtemp, open, rm, stat, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HardwareProfile } from "@cloudless/shared";
import { MODEL_CATALOG } from "../models/catalog.js";
import { ModelManager } from "../models/manager.js";
import { ensureCloudlessDirs, resolveCloudlessPaths } from "../paths.js";
import { StorageManager } from "../storage/storageManager.js";

// Plenty of disk: only the 16 GB storage limit decides.
vi.mock("../hardware/profiler.js", async (original) => ({
  ...(await original<typeof import("../hardware/profiler.js")>()),
  getFreeDiskBytes: async () => 200 * 1024 ** 3,
}));

const GiB = 1024 ** 3;
const DAY = 24 * 60 * 60 * 1000;
const LIMIT_GB = 16;
const hardware = { tier: "standard", totalMemoryGB: 16, freeDiskBytes: 100 * GiB, freeDiskGB: 100 } as HardwareProfile;
const dirs: string[] = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/** A file of the stated size and age. Sparse, so it takes no real disk space. */
async function sparse(file: string, bytes: number, ageDays: number, header = "") {
  await mkdir(dirname(file), { recursive: true });
  const handle = await open(file, "w");
  try {
    if (header) await handle.write(Buffer.from(header, "ascii"));
    await handle.truncate(bytes);
  } finally {
    await handle.close();
  }
  const when = new Date(Date.now() - ageDays * DAY);
  await utimes(file, when, when);
}

/** Downloads the recommended Qwen 3.5 9B with the real model and storage managers, auto-clean on. */
async function download9b(scenario: {
  /** Installed model ids and the age of their files in days. */
  installed: Record<string, number>;
  mlxCopyOf2bGiB?: number;
  picturesGiB?: number;
  used?: string[];
  active?: string;
  /** False for a download setup starts in its background pass. */
  makeRoom?: boolean;
}) {
  const dir = await mkdtemp(join(tmpdir(), "cloudless-recevict-"));
  dirs.push(dir);
  vi.stubEnv("CLOUDLESS_DATA_DIR", dir);
  const paths = resolveCloudlessPaths();
  await ensureCloudlessDirs(paths);
  for (const [id, ageDays] of Object.entries(scenario.installed)) {
    const definition = MODEL_CATALOG.find((model) => model.id === id)!;
    await sparse(join(paths.modelsDir, definition.hfFile), definition.sizeBytes, ageDays, "GGUF");
  }
  if (scenario.mlxCopyOf2bGiB) {
    await sparse(
      join(paths.dataDir, "mlx-cache", "hub", "models--mlx-community--Qwen3.5-2B-4bit", "snapshots", "r", "model.safetensors"),
      scenario.mlxCopyOf2bGiB * GiB, 10,
    );
  }
  if (scenario.picturesGiB) await sparse(join(paths.imagesDir, "pictures.bin"), scenario.picturesGiB * GiB, 10);

  const manager = new ModelManager(paths, hardware, () => LIMIT_GB);
  const storage = new StorageManager(paths, hardware, {
    modelManager: manager,
    getSettings: () => ({ budgetGB: LIMIT_GB, autoCleanupEnabled: true }),
  });
  await Promise.all([manager.initialize(), storage.initialize()]);
  manager.setUsageSource(storage);
  for (const id of scenario.used ?? []) storage.recordModelUsed(id);
  if (scenario.active) manager.markActive(scenario.active);
  let admitted: boolean | undefined;
  manager.setStorageManager({
    ensureSpaceForDownload: async (bytes, options) => {
      const result = await storage.ensureSpaceForDownload(bytes, options);
      admitted ??= result.ok;
      return result;
    },
    reserveDownloadBytes: (id, bytes) => storage.reserveDownloadBytes(id, bytes),
    releaseDownloadBytes: (id) => storage.releaseDownloadBytes(id),
  });
  // No network: once the space check lets the download in, the server answers 404 and the download ends.
  vi.stubGlobal("fetch", vi.fn(async () => new Response("gone", { status: 404 })));

  const before = await storage.getSummary();
  const installedBefore = manager.getInstalledModels().map((m) => m.definition.id).sort();
  const target = manager.getModel("qwen3.5-9b")!;
  // The state under test: 9B is recommended and does not fit under the limit as things stand.
  expect(manager.getRecommendedModels().map((m) => m.definition.id)).toEqual(["qwen3.5-2b", "gemma4-e4b", "qwen3.5-9b"]);
  expect(before.totalUsedBytes + target.definition.sizeBytes).toBeGreaterThan(LIMIT_GB * GiB);
  if (scenario.makeRoom === false) await manager.startDownload("qwen3.5-9b", { makeRoom: false });
  else await manager.startDownload("qwen3.5-9b");
  await vi.waitFor(() => expect(manager.getModel("qwen3.5-9b")?.status).toBe("error"), { timeout: 15_000 });
  const installedAfter = manager.getInstalledModels().map((m) => m.definition.id).sort();
  return {
    admitted,
    installedAfter,
    removed: installedBefore.filter((id) => !installedAfter.includes(id)),
    error: manager.getModel("qwen3.5-9b")?.error ?? null,
  };
}

// Fast is loaded, Balanced was never used, and the person's own Gemma 4 E2B answered a chat just now.
const OWN_MODEL_USED_LAST = {
  installed: { "qwen3.5-2b": 11, "gemma4-e4b": 10, "gemma4-e2b": 5 },
  mlxCopyOf2bGiB: 3, used: ["gemma4-e2b"], active: "qwen3.5-2b",
};

describe("a recommended download the person starts", () => {
  it("removes the model unused longest, never the one used last", async () => {
    const out = await download9b(OWN_MODEL_USED_LAST);
    expect(out.admitted).toBe(true);
    expect(out.removed).toEqual(["gemma4-e4b"]);
    expect(out.installedAfter).toContain("gemma4-e2b");
  });

  it("is let in by removing an idle recommended model when only those are installed", async () => {
    const out = await download9b({ installed: { "qwen3.5-2b": 11, "gemma4-e4b": 10 }, picturesGiB: 5 });
    expect(out.admitted).toBe(true);
    expect(out.removed).toEqual(["qwen3.5-2b"]);
  });
});

describe("a recommended download setup starts in the background", () => {
  it("removes no model and ends in an error when it does not fit", async () => {
    // Auto-clean is on in Settings. Setup's own downloads still never take a model away.
    const out = await download9b({ ...OWN_MODEL_USED_LAST, makeRoom: false });
    expect(out.admitted).toBe(false);
    expect(out.removed).toEqual([]);
    expect(out.error).toMatch(/exceeds your 16\.0 GB storage limit/);
  });
});

describe("a download the person cancels while it waits for room", () => {
  it("removes no model for it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cloudless-recevict-"));
    dirs.push(dir);
    vi.stubEnv("CLOUDLESS_DATA_DIR", dir);
    const paths = resolveCloudlessPaths();
    await ensureCloudlessDirs(paths);
    for (const [id, ageDays] of Object.entries(OWN_MODEL_USED_LAST.installed)) {
      const definition = MODEL_CATALOG.find((model) => model.id === id)!;
      await sparse(join(paths.modelsDir, definition.hfFile), definition.sizeBytes, ageDays, "GGUF");
    }
    await sparse(
      join(paths.dataDir, "mlx-cache", "hub", "models--mlx-community--Qwen3.5-2B-4bit", "snapshots", "r", "model.safetensors"),
      3 * GiB, 10,
    );
    const manager = new ModelManager(paths, hardware, () => LIMIT_GB);
    const storage = new StorageManager(paths, hardware, {
      modelManager: manager,
      getSettings: () => ({ budgetGB: LIMIT_GB, autoCleanupEnabled: true }),
    });
    await Promise.all([manager.initialize(), storage.initialize()]);
    manager.setUsageSource(storage);
    storage.recordModelUsed("gemma4-e2b");
    manager.markActive("qwen3.5-2b");
    // Another download's admission is still running, so this one waits in line.
    let releaseQueue!: () => void;
    const queue = new Promise<void>((resolve) => { releaseQueue = resolve; });
    let reachedAdmission!: () => void;
    const waiting = new Promise<void>((resolve) => { reachedAdmission = resolve; });
    manager.setStorageManager({
      ensureSpaceForDownload: async (bytes, options) => {
        reachedAdmission();
        await queue;
        return storage.ensureSpaceForDownload(bytes, options);
      },
      reserveDownloadBytes: (id, bytes) => storage.reserveDownloadBytes(id, bytes),
      releaseDownloadBytes: (id) => storage.releaseDownloadBytes(id),
    });
    vi.stubGlobal("fetch", vi.fn(async () => new Response("gone", { status: 404 })));
    const installedBefore = manager.getInstalledModels().map((m) => m.definition.id).sort();

    await manager.startDownload("qwen3.5-9b");
    await waiting;
    const cancelled = manager.cancelDownload("qwen3.5-9b");
    releaseQueue();
    await cancelled;

    expect(manager.getInstalledModels().map((m) => m.definition.id).sort()).toEqual(installedBefore);
    expect(manager.getModel("qwen3.5-9b")?.status).toBe("not_installed");
  });
});

describe("a deep cleanup for a download that was stopped while it waited in line", () => {
  it("removes nothing, not even another download's paused part file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cloudless-recevict-"));
    dirs.push(dir);
    vi.stubEnv("CLOUDLESS_DATA_DIR", dir);
    const paths = resolveCloudlessPaths();
    await ensureCloudlessDirs(paths);
    const paused = join(paths.modelsDir, "paused-model.gguf.part");
    await sparse(paused, 1024 ** 2, 30, "GGUF");
    const manager = new ModelManager(paths, hardware, () => LIMIT_GB);
    const storage = new StorageManager(paths, hardware, {
      modelManager: manager,
      getSettings: () => ({ budgetGB: LIMIT_GB, autoCleanupEnabled: true }),
    });
    await Promise.all([manager.initialize(), storage.initialize()]);
    const stopped = new AbortController();
    stopped.abort();
    const result = await storage.runHygiene({ aggressive: true, reserveBytes: 64 * GiB, signal: stopped.signal });
    expect(result.removedFiles).toBe(0);
    await expect(stat(paused)).resolves.toBeTruthy();
  });
});
