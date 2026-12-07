import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { HardwareProfile, ModelDefinition } from "@cloudless/shared";
import { applyCatalogOverlay, getMmprojLocalFileName, getModelDefinition, resetCatalogOverlay } from "../models/catalog.js";
import { ModelManager } from "../models/manager.js";
import { ensureCloudlessDirs, resolveCloudlessPaths } from "../paths.js";

// A download that has every byte on disk, but was stopped while its SHA-256 was being checked (the
// app quit, or Pause), must install from disk. It used to ask the server for the bytes after the
// end of the file first, so with no internet it retried and then failed with "Couldn't reach the
// download server" although nothing was left to fetch.

vi.mock("../hardware/profiler.js", async (original) => ({
  ...(await original<typeof import("../hardware/profiler.js")>()),
  getFreeDiskBytes: async () => 500 * 1024 ** 3,
}));

const hardware = { tier: "standard", totalMemoryGB: 16, freeDiskBytes: 500 * 1024 ** 3, freeDiskGB: 500 } as HardwareProfile;
const MODEL_ID = "qwen3.5-0.8b";
const dirs: string[] = [];

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  resetCatalogOverlay();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function ggufBytes(size: number, seed: number): Buffer {
  const bytes = Buffer.alloc(size, seed);
  bytes.write("GGUF", 0, "ascii");
  return bytes;
}

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

async function exists(file: string): Promise<boolean> {
  return stat(file).then(() => true, () => false);
}

/** A copy of the bundled model, shrunk to small files the test writes itself. Same repo, so the overlay keeps it. */
async function setup(weights: Buffer, projector: Buffer) {
  const dir = await mkdtemp(join(tmpdir(), "cloudless-complete-part-"));
  dirs.push(dir);
  vi.stubEnv("CLOUDLESS_DATA_DIR", dir);
  const paths = resolveCloudlessPaths();
  await ensureCloudlessDirs(paths);
  const bundled = getModelDefinition(MODEL_ID)!;
  expect(bundled.mmproj).toBeDefined();
  const definition: ModelDefinition = {
    ...bundled,
    sizeBytes: weights.length,
    sha256: sha256(weights),
    mmproj: { ...bundled.mmproj!, sizeBytes: projector.length, sha256: sha256(projector) },
  };
  applyCatalogOverlay([definition]);
  const fetchMock = vi.fn(async () => {
    throw new TypeError("fetch failed");
  });
  vi.stubGlobal("fetch", fetchMock);
  return { paths, definition, fetchMock };
}

it("installs a complete chat model .part without the network", async () => {
  const weights = ggufBytes(64 * 1024, 7);
  const { paths, definition, fetchMock } = await setup(weights, ggufBytes(4096, 3));
  const partPath = join(paths.modelsDir, `${definition.hfFile}.part`);
  await writeFile(partPath, weights);
  await writeFile(
    `${partPath}.json`,
    JSON.stringify({ downloadUrl: definition.downloadUrl, sha256: definition.sha256, sizeBytes: definition.sizeBytes }),
  );

  const manager = new ModelManager(paths, hardware);
  manager.maxRetryBackoffMs = 1;
  manager.retryWindowMs = 50;
  await manager.initialize();
  expect(manager.getModel(MODEL_ID)?.status).toBe("not_installed");

  await manager.startDownload(MODEL_ID);
  await vi.waitFor(() => expect(["installed", "error"]).toContain(manager.getModel(MODEL_ID)?.status), { timeout: 10_000 });

  const model = manager.getModel(MODEL_ID)!;
  expect(model.error).toBeNull();
  expect(model.status).toBe("installed");
  expect(fetchMock).not.toHaveBeenCalled();
  const finalPath = join(paths.modelsDir, definition.hfFile);
  expect(model.localPath).toBe(finalPath);
  expect(sha256(await readFile(finalPath))).toBe(definition.sha256);
  expect(await exists(partPath)).toBe(false);
  expect(await exists(`${partPath}.json`)).toBe(false);
});

it("still rejects a complete .part whose bytes fail the SHA-256 check", async () => {
  const weights = ggufBytes(64 * 1024, 7);
  const { paths, definition, fetchMock } = await setup(weights, ggufBytes(4096, 3));
  const partPath = join(paths.modelsDir, `${definition.hfFile}.part`);
  await writeFile(partPath, ggufBytes(weights.length, 9));
  await writeFile(
    `${partPath}.json`,
    JSON.stringify({ downloadUrl: definition.downloadUrl, sha256: definition.sha256, sizeBytes: definition.sizeBytes }),
  );

  const manager = new ModelManager(paths, hardware);
  manager.maxRetryBackoffMs = 1;
  manager.retryWindowMs = 50;
  await manager.initialize();
  await manager.startDownload(MODEL_ID);
  await vi.waitFor(() => expect(manager.getModel(MODEL_ID)?.status).toBe("error"), { timeout: 10_000 });

  expect(manager.getModel(MODEL_ID)?.error).toMatch(/SHA-256/);
  expect(fetchMock).not.toHaveBeenCalled();
  expect(await exists(partPath)).toBe(false);
  expect(await exists(join(paths.modelsDir, definition.hfFile))).toBe(false);
});

it("installs a complete vision projector .part without the network", async () => {
  const weights = ggufBytes(64 * 1024, 7);
  const projector = ggufBytes(4096, 3);
  const { paths, definition, fetchMock } = await setup(weights, projector);
  // The weights are installed; only the projector's last check was interrupted.
  await writeFile(join(paths.modelsDir, definition.hfFile), weights);
  const projectorName = getMmprojLocalFileName(definition)!;
  const partPath = join(paths.modelsDir, `${projectorName}.part`);
  await writeFile(partPath, projector);
  await writeFile(
    `${partPath}.json`,
    JSON.stringify({
      downloadUrl: definition.mmproj!.downloadUrl,
      sha256: definition.mmproj!.sha256,
      sizeBytes: definition.mmproj!.sizeBytes,
    }),
  );

  const manager = new ModelManager(paths, hardware);
  manager.maxRetryBackoffMs = 1;
  manager.retryWindowMs = 50;
  await manager.initialize();
  expect(manager.getModel(MODEL_ID)?.status).toBe("installed");

  const finalPath = await manager.ensureMmproj(MODEL_ID);

  expect(finalPath).toBe(join(paths.modelsDir, projectorName));
  expect(fetchMock).not.toHaveBeenCalled();
  expect(manager.getModel(MODEL_ID)?.visionReady).toBe(true);
  expect(sha256(await readFile(finalPath!))).toBe(definition.mmproj!.sha256);
  expect(await exists(partPath)).toBe(false);
  expect(await exists(`${partPath}.json`)).toBe(false);
});
