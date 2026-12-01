import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, open, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HardwareProfile, ModelState } from "@cloudless/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CloudlessPaths, IModelManager } from "../engineTypes.js";
import { smartBudgetGB, StorageManager } from "../storage/storageManager.js";

// The disk is faked, so each case states exactly how much is free and gets it back when a model is removed.
// With `heldBySnapshot` a removed model gives nothing back, as when a local snapshot still holds its blocks.
const disk = vi.hoisted(() => ({ freeBytes: 0, heldBySnapshot: false }));
vi.mock("../hardware/profiler.js", async (original) => ({
  ...(await original<typeof import("../hardware/profiler.js")>()),
  getFreeDiskBytes: async () => disk.freeBytes,
}));

const GB = 1024 ** 3;
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

class FakeModelManager extends EventEmitter {
  deleted: string[] = [];
  constructor(public models: ModelState[], private readonly sizes: Record<string, number>) {
    super();
  }
  async initialize() {}
  getModels() {
    return this.models.map((model) => ({ ...model }));
  }
  getModel(id: string) {
    return this.getModels().find((model) => model.definition.id === id);
  }
  getInstalledModels() {
    return this.getModels().filter((model) => model.status === "installed");
  }
  async deleteModel(id: string) {
    const model = this.models.find((entry) => entry.definition.id === id)!;
    await rm(model.localPath!, { force: true });
    model.status = "not_installed";
    model.localPath = null;
    this.deleted.push(id);
    if (!disk.heldBySnapshot) disk.freeBytes += this.sizes[id]!;
  }
}

/** Installed chat models as sparse files: full size on paper, no real disk used. Listed oldest first. */
async function fixture(sizesGB: Record<string, number>, activeId: string, freeGB: number) {
  const dataDir = await mkdtemp(join(tmpdir(), "cloudless-evict-"));
  dirs.push(dataDir);
  const paths: CloudlessPaths = {
    dataDir,
    modelsDir: join(dataDir, "models"),
    imageModelsDir: join(dataDir, "image-models"),
    imagesDir: join(dataDir, "images"),
    runtimeDir: join(dataDir, "runtime"),
    sdRuntimeDir: join(dataDir, "runtime", "sd"),
    dbPath: join(dataDir, "cloudless.db"),
    logsDir: join(dataDir, "logs"),
  };
  for (const dir of [paths.modelsDir, paths.imageModelsDir, paths.imagesDir, paths.sdRuntimeDir, paths.logsDir]) {
    await mkdir(dir, { recursive: true });
  }
  const sizes: Record<string, number> = {};
  const states: ModelState[] = [];
  let age = Object.keys(sizesGB).length + 1;
  for (const [id, sizeGB] of Object.entries(sizesGB)) {
    const localPath = join(paths.modelsDir, `${id}.gguf`);
    const handle = await open(localPath, "w");
    await handle.truncate(Math.round(sizeGB * GB));
    await handle.close();
    const when = new Date(Date.now() - age * 24 * 60 * 60 * 1000);
    await utimes(localPath, when, when);
    age -= 1;
    sizes[id] = Math.round(sizeGB * GB);
    states.push({
      definition: { id, displayName: id, hfFile: `${id}.gguf` } as ModelState["definition"],
      recommended: false, recommendedRole: null, status: "installed", downloadedBytes: 0, totalBytes: 0, progress: 0,
      speedBytesPerSec: 0, etaSeconds: null, error: null, isActive: id === activeId, isLoading: false, localPath,
    });
  }
  disk.freeBytes = freeGB * GB;
  disk.heldBySnapshot = false;
  const models = new FakeModelManager(states, sizes);
  const manager = new StorageManager(paths, { totalMemoryGB: 16 } as HardwareProfile, { modelManager: models as unknown as IModelManager });
  await manager.initialize();
  return { manager, models };
}

describe("making room for a download", () => {
  it("keeps removing idle models until the disk has room too, not only the storage limit", async () => {
    // 10 GB in use under a 12.5 GB limit, 6 GB free. A 3 GB download needs 7 GB free (4 GB stays for the system).
    const { manager, models } = await fixture({ older: 0.75, newer: 1.25, active: 8 }, "active", 6);
    const result = await manager.ensureSpaceForDownload(3 * GB, { budgetGB: 12.5, autoCleanupEnabled: true });
    // Removing "older" alone meets the limit but leaves 6.75 GB free. Stopping there would lose a model and still refuse.
    expect(result.ok).toBe(true);
    expect(models.deleted).toEqual(["older", "newer"]);
  });

  it("removes nothing when the disk stays too full whichever models go", async () => {
    const { manager, models } = await fixture({ older: 0.75, newer: 1.25, active: 8 }, "active", 4.5);
    const result = await manager.ensureSpaceForDownload(3 * GB, { budgetGB: 12.5, autoCleanupEnabled: true });
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/kept free for your system/);
    expect(models.deleted).toEqual([]);
  });

  it("removes only the models needed on paper when a delete does not raise the measured free space", async () => {
    // 10 GB in use under a 12.5 GB limit, 6 GB free, 3 GB download. A local snapshot still holds the deleted blocks.
    const { manager, models } = await fixture({ idle1: 2, idle2: 2, idle3: 2, active: 4 }, "active", 6);
    disk.heldBySnapshot = true;
    const result = await manager.ensureSpaceForDownload(3 * GB, { budgetGB: 12.5, autoCleanupEnabled: true });
    // Removing idle1 should leave 8 GB free. The disk still reports 6 GB, so the download is refused,
    // but following that figure would take idle2 and idle3 too and refuse it all the same.
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/only 6\.0 GB is available/);
    expect(models.deleted).toEqual(["idle1"]);
  });

  it("removes only the models needed on paper under the Automatic limit when a delete does not raise the measured free space", async () => {
    // 30 GB in use and 30 GB free: the Automatic limit is 37 GB, and a 7.75 GB download is 0.75 GB over it.
    const { manager, models } = await fixture({ idle1: 5, idle2: 5, idle3: 5, active: 15 }, "active", 30);
    disk.heldBySnapshot = true;
    // The limit follows the measured free space, so it falls as fast as usage and no removal brings the download under it.
    for (let attempt = 0; attempt < 3; attempt++) {
      const result = await manager.ensureSpaceForDownload(7.75 * GB, { autoCleanupEnabled: true });
      expect(result.ok).toBe(false);
    }
    expect(models.deleted).toEqual(["idle1"]);
  });

  it("counts freed space for a download again once a removed model's space shows up on the disk", async () => {
    // As above: idle1 goes, its 5 GB does not show up, and downloads stop counting freed space.
    const { manager, models } = await fixture({ idle1: 5, idle2: 5, idle3: 5, active: 15 }, "active", 30);
    disk.heldBySnapshot = true;
    const refused = await manager.ensureSpaceForDownload(7.75 * GB, { autoCleanupEnabled: true });
    expect(refused.ok).toBe(false);
    expect(models.deleted).toEqual(["idle1"]);
    // The disk gives space back again. A deep clean under a 22 GB limit removes idle2, and its 5 GB shows up.
    disk.heldBySnapshot = false;
    const cleaned = await manager.runHygiene({ aggressive: true, budgetGB: 22, autoCleanupEnabled: true });
    expect(cleaned.evictedModelIds).toEqual(["idle2"]);
    // 20 GB in use and 35 GB free: the Automatic limit is 28 GB, 1 GB short for a 9 GB download.
    // Without idle3 the limit is 25 GB with its 5 GB counted as free and 23 GB without, and 24 GB is needed.
    const result = await manager.ensureSpaceForDownload(9 * GB, { autoCleanupEnabled: true });
    expect(result.ok).toBe(true);
    expect(models.deleted).toEqual(["idle1", "idle2", "idle3"]);
  });

  it("removes nothing under the limit when no removal can make disk room", async () => {
    const { manager, models } = await fixture({ older: 0.75, newer: 1.25, active: 8 }, "active", 4.5);
    const result = await manager.ensureSpaceForDownload(3 * GB, { budgetGB: 14, autoCleanupEnabled: true });
    expect(result.ok).toBe(false);
    expect(models.deleted).toEqual([]);
  });

  it("removes nothing under the limit for a download that may not make room, as setup's background downloads may not", async () => {
    const { manager, models } = await fixture({ older: 0.75, newer: 1.25, active: 8 }, "active", 6);
    const result = await manager.ensureSpaceForDownload(3 * GB, { budgetGB: 14, autoCleanupEnabled: false });
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/only 6\.0 GB is available/);
    expect(models.deleted).toEqual([]);
  });

  it("removes no more idle models for disk room once a removal did not raise the measured free space", async () => {
    // 10 GB in use under a 14 GB limit, 6 GB free, 3 GB download, tried three times. The disk never gives the space back.
    const { manager, models } = await fixture({ idle1: 2, idle2: 2, idle3: 2, active: 4 }, "active", 6);
    disk.heldBySnapshot = true;
    for (let attempt = 0; attempt < 3; attempt++) {
      const result = await manager.ensureSpaceForDownload(3 * GB, { budgetGB: 14, autoCleanupEnabled: true });
      expect(result.ok).toBe(false);
    }
    expect(models.deleted).toEqual([]);
  });

  it("does not remove models for disk room when nothing is being downloaded", async () => {
    // A deep clean with 1 GB free and usage under the limit leaves installed models alone.
    const { manager, models } = await fixture({ older: 0.75, newer: 1.25, active: 8 }, "active", 1);
    const result = await manager.runHygiene({ aggressive: true, budgetGB: 12.5, autoCleanupEnabled: true });
    expect(result.evictedModelIds).toEqual([]);
    expect(models.deleted).toEqual([]);
  });
});

describe("the Automatic limit on a nearly full disk", () => {
  it("never falls below what is already in use", () => {
    // floor(3 * 0.25 + 28.09) is 28, which would call 28.09 GB of installed models over the limit.
    expect(smartBudgetGB(3, 28.09)).toBe(29);
    expect(smartBudgetGB(3, 28.49)).toBe(29);
    expect(smartBudgetGB(0, 13)).toBe(13);
    // Unchanged where it already held: the 12 GB floor, the middle, and the 80 GB cap.
    expect(smartBudgetGB(10, 1)).toBe(12);
    expect(smartBudgetGB(100, 10)).toBe(35);
    expect(smartBudgetGB(1000, 10)).toBe(80);
    expect(smartBudgetGB(2, 100)).toBe(80);
  });

  it("removes no model for a download that cannot fit, or for a deep clean", async () => {
    const { manager, models } = await fixture({ balanced: 10.8, active: 17.29 }, "active", 3);
    const refused = await manager.ensureSpaceForDownload(20.5 * GB, { autoCleanupEnabled: true });
    expect(refused.ok).toBe(false);
    expect(models.deleted).toEqual([]);
    const cleaned = await manager.runHygiene({ aggressive: true, autoCleanupEnabled: true });
    expect(cleaned.evictedModelIds).toEqual([]);
    expect(models.deleted).toEqual([]);
  });
});
