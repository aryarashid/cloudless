import { createHash } from "node:crypto";
import { chmod, mkdtemp, readFile, readdir, rm, truncate, writeFile } from "node:fs/promises";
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

  it("says how far a projector download has got, and nothing once it is over", async () => {
    const { manager, definition } = await managerWithInstalledModel(null);
    expect(manager.getMmprojDownload(VISION_MODEL)).toBeNull();
    const first = new Uint8Array(4096);
    first.set([0x47, 0x47, 0x55, 0x46]);
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      // The first part arrives, then the connection stays open until it is cancelled.
      const body = new ReadableStream<Uint8Array>({
        start(stream) {
          stream.enqueue(first);
          init?.signal?.addEventListener("abort", () => stream.error(init.signal?.reason ?? new Error("aborted")), { once: true });
        },
      });
      return new Response(body, { status: 200, headers: { "content-type": "application/octet-stream" } });
    });
    const controller = new AbortController();
    const pending = manager.ensureMmproj(VISION_MODEL, controller.signal);
    await vi.waitFor(() =>
      expect(manager.getMmprojDownload(VISION_MODEL)).toEqual({ receivedBytes: first.length, totalBytes: definition.mmproj!.sizeBytes }),
    );
    controller.abort();
    await expect(pending).rejects.toBeTruthy();
    await vi.waitFor(() => expect(manager.getMmprojDownload(VISION_MODEL)).toBeNull());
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

  it("cancels the projector transfer, releases storage reservation, and resumes from the partial when the last caller stops", async () => {
    const { manager, definition } = await managerWithInstalledModel(null);
    const payload = Buffer.from("GGUF" + "vision-projector-payload-1234567890");
    const sha256 = createHash("sha256").update(payload).digest("hex");
    const internalState = (manager as unknown as {
      states: Map<string, { definition: typeof definition }>;
    }).states.get(VISION_MODEL)!;
    internalState.definition = {
      ...internalState.definition,
      mmproj: {
        ...internalState.definition.mmproj!,
        sizeBytes: payload.length,
        sha256,
      },
    };

    const reserveDownloadBytes = vi.fn();
    const releaseDownloadBytes = vi.fn();
    manager.setStorageManager({
      ensureSpaceForDownload: async () => ({ ok: true, freedBytes: 0 }),
      reserveDownloadBytes,
      releaseDownloadBytes,
    });

    let firstFetchSignal: AbortSignal | undefined;
    let chunkWritten!: () => void;
    const chunkWrittenPromise = new Promise<void>((resolve) => {
      chunkWritten = resolve;
    });
    const rangesSeen: Array<string | undefined> = [];
    let callCount = 0;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      callCount += 1;
      const headers = (init?.headers ?? {}) as Record<string, string>;
      rangesSeen.push(headers.Range);
      if (callCount === 1) {
        firstFetchSignal = init?.signal ?? undefined;
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(payload.subarray(0, 12));
            chunkWritten();
            init?.signal?.addEventListener(
              "abort",
              () => controller.error(new DOMException("aborted", "AbortError")),
              { once: true },
            );
          },
        });
        return new Response(body, { status: 200 });
      }
      const start = headers.Range ? Number(/^bytes=(\d+)-$/.exec(headers.Range)?.[1] ?? 0) : 0;
      const rest = payload.subarray(start);
      return new Response(rest, {
        status: start > 0 ? 206 : 200,
        headers: start > 0
          ? { "content-range": `bytes ${start}-${payload.length - 1}/${payload.length}` }
          : undefined,
      });
    });

    const controller = new AbortController();
    const firstAttempt = manager.ensureMmproj(VISION_MODEL, controller.signal);
    await chunkWrittenPromise;
    await vi.waitFor(async () => {
      const partPaths = [...manager.getActivePartPaths()];
      expect(partPaths.length).toBe(1);
      expect((await readFile(partPaths[0]!)).length).toBe(12);
    });

    controller.abort();
    await expect(firstAttempt).rejects.toThrow(/cancelled/i);

    await vi.waitFor(() => {
      expect(firstFetchSignal?.aborted).toBe(true);
      expect(manager.getBusyModelIds().has(VISION_MODEL)).toBe(false);
      expect(manager.getActivePartPaths().size).toBe(0);
      expect(releaseDownloadBytes).toHaveBeenCalledWith(`mmproj:${VISION_MODEL}`);
    });

    const completedPath = await manager.ensureMmproj(VISION_MODEL);
    expect(completedPath).toBeTruthy();
    expect(await readFile(completedPath!)).toEqual(payload);
    expect(rangesSeen).toEqual([undefined, "bytes=12-"]);
    expect(manager.getModel(VISION_MODEL)?.visionReady).toBe(true);
  });

  it("keeps a shared projector download alive and preserves active keep lists when one of two callers stops", async () => {
    const { manager, definition } = await managerWithInstalledModel(null);
    const payload = Buffer.from("GGUF" + "shared-projector-payload");
    const sha256 = createHash("sha256").update(payload).digest("hex");
    const internalState = (manager as unknown as {
      states: Map<string, { definition: typeof definition }>;
    }).states.get(VISION_MODEL)!;
    internalState.definition = {
      ...internalState.definition,
      mmproj: {
        ...internalState.definition.mmproj!,
        sizeBytes: payload.length,
        sha256,
      },
    };

    let fetchSignal: AbortSignal | undefined;
    let releaseResponse!: () => void;
    const responseGate = new Promise<void>((resolve) => {
      releaseResponse = resolve;
    });
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      fetchSignal = init?.signal ?? undefined;
      await responseGate;
      if (init?.signal?.aborted) throw new DOMException("aborted", "AbortError");
      return new Response(payload, { status: 200 });
    });

    const internal = manager as unknown as {
      mmprojDownloads: Map<string, { waiters?: number }>;
    };
    const first = new AbortController();
    const second = new AbortController();
    const p1 = manager.ensureMmproj(VISION_MODEL, first.signal, ["model-a"]);
    const p2 = manager.ensureMmproj(VISION_MODEL, second.signal, ["model-b"]);
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(internal.mmprojDownloads.get(VISION_MODEL)?.waiters).toBe(2);
    });
    expect(manager.getBusyModelIds().has("model-a")).toBe(true);
    expect(manager.getBusyModelIds().has("model-b")).toBe(true);

    first.abort();
    await expect(p1).rejects.toThrow(/cancelled/i);
    expect(fetchSignal?.aborted).toBe(false);
    expect(manager.getBusyModelIds().has("model-a")).toBe(false);
    expect(manager.getBusyModelIds().has("model-b")).toBe(true);

    releaseResponse();
    const completedPath = await p2;
    expect(completedPath).toBeTruthy();
    expect(await readFile(completedPath!)).toEqual(payload);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(manager.getBusyModelIds().has("model-b")).toBe(false);
  });

  it("waits out an aborting projector transfer and starts a fresh download for a new caller", async () => {
    const { manager, definition } = await managerWithInstalledModel(null);
    const payload = Buffer.from("GGUF" + "fresh-projector-after-abort");
    const sha256 = createHash("sha256").update(payload).digest("hex");
    const internalState = (manager as unknown as {
      states: Map<string, { definition: typeof definition }>;
    }).states.get(VISION_MODEL)!;
    internalState.definition = {
      ...internalState.definition,
      mmproj: {
        ...internalState.definition.mmproj!,
        sizeBytes: payload.length,
        sha256,
      },
    };

    let releaseTeardown!: () => void;
    const teardownGate = new Promise<void>((resolve) => {
      releaseTeardown = resolve;
    });
    let firstAborted!: () => void;
    const firstAbortedPromise = new Promise<void>((resolve) => {
      firstAborted = resolve;
    });
    let calls = 0;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      calls += 1;
      if (calls === 1) {
        await new Promise<void>((resolve) => {
          init?.signal?.addEventListener("abort", () => {
            firstAborted();
            resolve();
          }, { once: true });
        });
        await teardownGate;
        throw new DOMException("aborted", "AbortError");
      }
      return new Response(payload, { status: 200 });
    });

    const first = new AbortController();
    const p1 = manager.ensureMmproj(VISION_MODEL, first.signal);
    await vi.waitFor(() => expect(calls).toBe(1));

    first.abort();
    await expect(p1).rejects.toThrow(/cancelled/i);
    await firstAbortedPromise;

    // Observe the aborted in-flight promise so we know caller 2 actually attached to wait it out.
    const internal = manager as unknown as {
      mmprojDownloads: Map<string, { controller: AbortController; promise: Promise<string | null> }>;
    };
    const abortingEntry = internal.mmprojDownloads.get(VISION_MODEL)!;
    expect(abortingEntry.controller.signal.aborted).toBe(true);
    let waiterAttached!: () => void;
    const waiterAttachedPromise = new Promise<void>((resolve) => {
      waiterAttached = resolve;
    });
    const origCatch = abortingEntry.promise.catch.bind(abortingEntry.promise);
    abortingEntry.promise.catch = ((onrejected?: Parameters<Promise<string | null>["catch"]>[0]) => {
      waiterAttached();
      return origCatch(onrejected);
    }) as typeof abortingEntry.promise.catch;

    // A second caller arrives while the aborted first transfer has not finished winding down.
    const p2 = manager.ensureMmproj(VISION_MODEL);
    await waiterAttachedPromise;
    expect(calls).toBe(1);
    releaseTeardown();

    const completedPath = await p2;
    expect(completedPath).toBeTruthy();
    expect(await readFile(completedPath!)).toEqual(payload);
    expect(calls).toBe(2);
  });

  it("does not start fetching and releases storage reservation if stopped during space check", async () => {
    const { manager } = await managerWithInstalledModel(null);
    let spaceStarted!: () => void;
    const spaceStartedPromise = new Promise<void>((resolve) => {
      spaceStarted = resolve;
    });
    let finishSpace!: () => void;
    const spaceGate = new Promise<void>((resolve) => {
      finishSpace = resolve;
    });
    const reserveDownloadBytes = vi.fn();
    const releaseDownloadBytes = vi.fn();
    manager.setStorageManager({
      ensureSpaceForDownload: async () => {
        spaceStarted();
        await spaceGate;
        return { ok: true, freedBytes: 0 };
      },
      reserveDownloadBytes,
      releaseDownloadBytes,
    });
    const fetchMock = stubProjectorFetch();

    const controller = new AbortController();
    const pending = manager.ensureMmproj(VISION_MODEL, controller.signal);
    await spaceStartedPromise;
    controller.abort();
    await expect(pending).rejects.toThrow(/cancelled/i);
    finishSpace();

    await vi.waitFor(() => {
      expect(manager.getBusyModelIds().has(VISION_MODEL)).toBe(false);
      expect(releaseDownloadBytes).toHaveBeenCalledWith(`mmproj:${VISION_MODEL}`);
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
