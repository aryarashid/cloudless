import { chmod, mkdtemp, readdir, rm, truncate, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HardwareProfile } from "@cloudless/shared";
import { getMmprojLocalFileName, getModelDefinition } from "../models/catalog.js";
import { ModelManager } from "../models/manager.js";
import { ensureCloudlessDirs, resolveCloudlessPaths } from "../paths.js";
import { SpeechRuntime } from "../runtime/speechRuntime.js";

const APPLE_SILICON: HardwareProfile = {
  platform: "darwin",
  arch: "arm64",
  cpuModel: "Apple M5 Max",
  cpuCores: 16,
  totalMemoryBytes: 128 * 1024 ** 3,
  totalMemoryGB: 128,
  availableMemoryGB: 96,
  freeDiskBytes: 500 * 1024 ** 3,
  freeDiskGB: 500,
  gpuAcceleration: "metal",
  gpuName: "Apple M5 Max",
  isAppleSilicon: true,
  tier: "workstation",
  tierLabel: "Workstation",
  summary: "Apple M5 Max with 128 GB",
};

function makeFakeWav(durationSamples = 1600): Buffer {
  const dataBytes = durationSamples * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(16000, 24);
  buf.writeUInt32LE(32000, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataBytes, 40);
  return buf;
}

const tempDirs: string[] = [];
async function testPaths(prefix: string) {
  const dataDir = await tempDir(prefix);
  vi.stubEnv("CLOUDLESS_DATA_DIR", dataDir);
  const paths = resolveCloudlessPaths();
  await ensureCloudlessDirs(paths);
  return { dataDir, paths };
}

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function speechTempFiles(): Promise<string[]> {
  return (await readdir(os.tmpdir())).filter((name) => name.startsWith(`cloudless-speech-${process.pid}-`));
}

describe("speech runtime cancellation", () => {
  it("never starts the Whisper model download for a request cancelled during the file check", async () => {
    const { dataDir, paths } = await testPaths("cloudless-speech-abort-");
    const whisperBin = path.join(dataDir, "whisper-cli");
    await writeFile(whisperBin, "#!/bin/sh\necho hello\n");
    await chmod(whisperBin, 0o755);

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    const fetchMock = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      throw new Error("network down");
    });
    vi.stubGlobal("fetch", fetchMock);

    try {
      const runtime = new SpeechRuntime(paths, APPLE_SILICON, { whisperBin, uvBin: null });
      const controller = new AbortController();
      // The person cancels while Cloudless is still checking for the model file.
      vi.spyOn(runtime as unknown as { hasWhisperModel(): Promise<boolean> }, "hasWhisperModel").mockImplementation(
        async () => {
          controller.abort();
          return false;
        },
      );

      await expect(runtime.transcribeWav(makeFakeWav(), { signal: controller.signal })).rejects.toMatchObject({
        name: "AbortError",
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(fetchMock).not.toHaveBeenCalled();
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("lets a cancelled request leave a slow Faster-Whisper install and frees the queue and temp audio", async () => {
    const { dataDir, paths } = await testPaths("cloudless-speech-uv-");
    const uvBin = path.join(dataDir, "uv");
    // A uv that takes far longer than the test to "install".
    await writeFile(uvBin, "#!/bin/sh\nsleep 3\n");
    await chmod(uvBin, 0o755);

    const runtime = new SpeechRuntime(paths, APPLE_SILICON, { whisperBin: null, uvBin });
    const before = await speechTempFiles();
    const controller = new AbortController();
    const started = Date.now();
    const pending = runtime.transcribeWav(makeFakeWav(), { signal: controller.signal });
    setTimeout(() => controller.abort(), 150);

    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(await speechTempFiles()).toEqual(before);

    // The queue is free again: the next request gets its own answer instead of waiting behind the install.
    const second = new AbortController();
    const next = runtime.transcribeWav(makeFakeWav(), { signal: second.signal });
    setTimeout(() => second.abort(), 150);
    await expect(next).rejects.toMatchObject({ name: "AbortError" });
    expect(Date.now() - started).toBeLessThan(2_500);
  }, 20_000);
});

describe("vision projector setup", () => {
  const VISION_MODEL = "qwen3.5-0.8b";

  async function managerWithInstalledModel(projectorBytes: number | null) {
    const { paths } = await testPaths("cloudless-mmproj-");
    const definition = getModelDefinition(VISION_MODEL)!;
    const weights = path.join(paths.modelsDir, definition.hfFile);
    await writeFile(weights, "GGUF");
    await truncate(weights, definition.sizeBytes);
    if (projectorBytes !== null) {
      const projector = path.join(paths.modelsDir, getMmprojLocalFileName(definition)!);
      await writeFile(projector, "GGUF");
      await truncate(projector, projectorBytes);
    }
    const manager = new ModelManager(paths, APPLE_SILICON);
    await manager.initialize();
    return { manager, definition };
  }

  function stubProjectorFetch() {
    return vi.spyOn(globalThis, "fetch").mockImplementation((_url, init) =>
      new Promise((_resolve, reject) => {
        // Hold the download open until it is cancelled, like a slow connection.
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new Error("aborted")), { once: true });
      }),
    );
  }

  it("refuses a truncated projector at startup and downloads a fresh copy instead of reusing it", async () => {
    const definition = getModelDefinition(VISION_MODEL)!;
    const { manager } = await managerWithInstalledModel(Math.floor(definition.mmproj!.sizeBytes * 0.95));
    expect(manager.getModel(VISION_MODEL)?.status).toBe("installed");
    expect(manager.getModel(VISION_MODEL)?.visionReady).toBe(false);

    const fetchMock = stubProjectorFetch();
    const controller = new AbortController();
    const pending = manager.ensureMmproj(VISION_MODEL, controller.signal);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledWith(definition.mmproj!.downloadUrl, expect.anything()));
    controller.abort();
    await expect(pending).rejects.toBeTruthy();
    await manager.deleteModel(VISION_MODEL);
  });

  it("honours Stop that arrives while the projector file is being checked", async () => {
    const { manager } = await managerWithInstalledModel(null);
    const fetchMock = stubProjectorFetch();
    const controller = new AbortController();
    const pending = manager.ensureMmproj(VISION_MODEL, controller.signal);
    controller.abort();
    const outcome = await Promise.race([
      pending.then(() => "resolved", () => "cancelled"),
      new Promise((resolve) => setTimeout(() => resolve("still waiting"), 1_000)),
    ]);
    expect(outcome).toBe("cancelled");
    expect(fetchMock).not.toHaveBeenCalled();
    await manager.deleteModel(VISION_MODEL);
  });

  it("keeps a model it is asked to keep when it makes room for a projector", async () => {
    const { manager } = await managerWithInstalledModel(null);
    const fetchMock = stubProjectorFetch();
    const kept: string[][] = [];
    manager.setStorageManager({
      ensureSpaceForDownload: async (_bytes, options) => {
        kept.push([...(options?.protectedModelIds ?? [])].sort());
        return { ok: false, freedBytes: 0, message: "Over the storage limit." };
      },
      reserveDownloadBytes: vi.fn(), releaseDownloadBytes: vi.fn(),
    });
    await expect(manager.ensureMmproj(VISION_MODEL, undefined, ["gpt-oss-20b"])).rejects.toThrow("Over the storage limit.");
    await expect(manager.ensureMmproj(VISION_MODEL)).rejects.toThrow("Over the storage limit.");
    expect(kept).toEqual([["gpt-oss-20b", VISION_MODEL], [VISION_MODEL]]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("never starts a projector download for a model that is being deleted", async () => {
    const { manager } = await managerWithInstalledModel(null);
    const fetchMock = stubProjectorFetch();
    const deleting = manager.deleteModel(VISION_MODEL);
    const ensuring = manager.ensureMmproj(VISION_MODEL);
    await expect(ensuring).rejects.toThrow(/was removed/);
    await deleting;
    expect(fetchMock).not.toHaveBeenCalled();
    expect(manager.getModel(VISION_MODEL)).toMatchObject({ status: "not_installed", visionReady: false });
  });
});
