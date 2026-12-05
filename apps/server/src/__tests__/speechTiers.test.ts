import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HardwareProfile } from "@cloudless/shared";
import { ensureCloudlessDirs, resolveCloudlessPaths } from "../paths.js";
import {
  MAX_SPEECH_WAV_BYTES,
  MIN_TRANSCRIBE_TIMEOUT_MS,
  SpeechRuntime,
  WHISPER_MODEL,
  WHISPER_MODEL_CATALOG,
  recommendWhisperModel,
  transcribeTimeoutMs,
  wavDurationSeconds,
  type WhisperModelDefinition,
} from "../runtime/speechRuntime.js";

const GB = 1024 ** 3;

const MAC: HardwareProfile = {
  platform: "darwin",
  arch: "arm64",
  cpuModel: "Apple M-series",
  cpuCores: 10,
  totalMemoryBytes: 16 * GB,
  totalMemoryGB: 16,
  availableMemoryGB: 8,
  freeDiskBytes: 200 * GB,
  freeDiskGB: 200,
  gpuAcceleration: "metal",
  gpuName: "Apple GPU",
  isAppleSilicon: true,
  tier: "performance",
  tierLabel: "Performance",
  summary: "Test Mac",
};

function wav(dataBytes: number, byteRate = 32_000): Buffer {
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(16_000, 24);
  buf.writeUInt32LE(byteRate, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataBytes, 40);
  return buf;
}

const ids = (models: readonly WhisperModelDefinition[]) => models.map((model) => model.id);

describe("Whisper model tiers", () => {
  const pick = (hardware: Partial<HardwareProfile>, installed: string[] = []) =>
    recommendWhisperModel(WHISPER_MODEL_CATALOG, { ...MAC, ...hardware }, new Set(installed)).id;

  it("keeps base as the floor every computer gets, smallest first", () => {
    expect(WHISPER_MODEL.id).toBe("whisper-base");
    expect(ids(WHISPER_MODEL_CATALOG)).toEqual(["whisper-base", "whisper-small", "whisper-large-v3-turbo"]);
    for (const model of WHISPER_MODEL_CATALOG) {
      expect(model.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(model.downloadUrl).toBe(
        `https://huggingface.co/ggerganov/whisper.cpp/resolve/${model.revision}/${model.fileName}`,
      );
    }
  });

  it("picks by memory, and keeps Turbo to Apple silicon", () => {
    expect(pick({ totalMemoryGB: 4 })).toBe("whisper-base");
    expect(pick({ totalMemoryGB: 8 })).toBe("whisper-small");
    expect(pick({ totalMemoryGB: 16 })).toBe("whisper-large-v3-turbo");
    expect(pick({ totalMemoryGB: 64 })).toBe("whisper-large-v3-turbo");
    expect(pick({ totalMemoryGB: 32, isAppleSilicon: false, gpuAcceleration: "cuda" })).toBe("whisper-small");
  });

  it("steps down when the disk has no room, unless the bigger model is already there", () => {
    expect(pick({ freeDiskBytes: 1 * GB })).toBe("whisper-base");
    expect(pick({ freeDiskBytes: 1 * GB }, ["whisper-large-v3-turbo"])).toBe("whisper-large-v3-turbo");
  });
});

describe("transcription timeout", () => {
  it("reads the audio length from the WAV header, with a fallback for a byte rate no recording has", () => {
    expect(wavDurationSeconds(wav(32_000 * 10))).toBeCloseTo(10);
    expect(wavDurationSeconds(wav(32_000 * 10, 64_000))).toBeCloseTo(5);
    expect(wavDurationSeconds(wav(32_000 * 10, 1))).toBeCloseTo(10);
    // macOS `say` and some recorders put a JUNK chunk before "fmt ".
    const plain = wav(64_000 * 10, 64_000);
    const junk = Buffer.alloc(8 + 28);
    junk.write("JUNK", 0, "ascii");
    junk.writeUInt32LE(28, 4);
    const withJunk = Buffer.concat([plain.subarray(0, 12), junk, plain.subarray(12)]);
    expect(wavDurationSeconds(withJunk)).toBeCloseTo(10, 1);
  });

  it("keeps 90 seconds for short clips and grows with the model and the audio length", () => {
    const [base, small, turbo] = WHISPER_MODEL_CATALOG;
    expect(transcribeTimeoutMs(base!, 5)).toBe(MIN_TRANSCRIBE_TIMEOUT_MS);
    expect(transcribeTimeoutMs(turbo!, 5)).toBe(MIN_TRANSCRIBE_TIMEOUT_MS);

    const longest = wavDurationSeconds(wav(MAX_SPEECH_WAV_BYTES - 44));
    expect(longest).toBeGreaterThan(300);
    const forBase = transcribeTimeoutMs(base!, longest);
    const forSmall = transcribeTimeoutMs(small!, longest);
    const forTurbo = transcribeTimeoutMs(turbo!, longest);
    expect(forBase).toBeGreaterThan(MIN_TRANSCRIBE_TIMEOUT_MS);
    expect(forSmall).toBeGreaterThan(forBase);
    expect(forTurbo).toBeGreaterThan(forSmall);
    // The largest tier gets its worst case processor time for the longest clip the server accepts.
    expect(forTurbo).toBeGreaterThanOrEqual(longest * turbo!.cpuSecondsPerAudioSecond * 1000);
    // A header claiming the lowest byte rate makes the longest clip, and still gets the full scaled time.
    const slowest = wavDurationSeconds(wav(MAX_SPEECH_WAV_BYTES - 44, 8_000));
    expect(transcribeTimeoutMs(turbo!, slowest)).toBeGreaterThanOrEqual(slowest * turbo!.cpuSecondsPerAudioSecond * 1000);
  });
});

/* A two-model catalog whose files the test serves itself, so the SHA-256 values are real. */
const FLOOR_BYTES = Buffer.from("floor model bytes");
const BIG_BYTES = Buffer.from("bigger model bytes, more accurate");
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const fakeModel = (id: string, bytes: Buffer, minMemoryGB: number): WhisperModelDefinition => ({
  id,
  displayName: id,
  fileName: `ggml-${id}.bin`,
  sizeBytes: bytes.byteLength,
  sha256: sha(bytes),
  revision: "test",
  downloadUrl: `https://models.test/${id}.bin`,
  minMemoryGB,
  appleSiliconOnly: false,
  cpuSecondsPerAudioSecond: 1,
  license: { name: "MIT", url: "https://example.com/licence" },
});
const FLOOR = fakeModel("floor", FLOOR_BYTES, 0);
const BIG = fakeModel("big", BIG_BYTES, 8);

const tempDirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function setup() {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "cloudless-speech-tiers-"));
  tempDirs.push(dataDir);
  vi.stubEnv("CLOUDLESS_DATA_DIR", dataDir);
  const paths = resolveCloudlessPaths();
  await ensureCloudlessDirs(paths);
  // A whisper-cli that answers with the name of the model file it was given.
  const whisperBin = path.join(dataDir, "whisper-cli");
  await writeFile(
    whisperBin,
    '#!/bin/sh\nwhile [ $# -gt 0 ]; do if [ "$1" = "-m" ]; then echo "heard with $(basename "$2")"; fi; shift; done\n',
  );
  await chmod(whisperBin, 0o755);
  const modelDir = path.join(paths.modelsDir, "whisper");
  await mkdir(modelDir, { recursive: true });
  return { paths, whisperBin, modelDir };
}

/** Serves the fake models. The big one waits until `release` is called. */
function serveModels(bigBody: Buffer = BIG_BYTES) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const fetchMock = vi.fn(async (url: string | URL) => {
    const target = String(url);
    const bytes = target === BIG.downloadUrl ? bigBody : FLOOR_BYTES;
    const waitFor = target === BIG.downloadUrl ? gate : Promise.resolve();
    return new Response(
      new ReadableStream<Uint8Array>({
        async start(controller) {
          await waitFor;
          controller.enqueue(new Uint8Array(bytes));
          controller.close();
        },
      }),
    );
  });
  vi.stubGlobal("fetch", fetchMock);
  const calls = (model: WhisperModelDefinition) =>
    fetchMock.mock.calls.filter(([url]) => String(url) === model.downloadUrl).length;
  return { release, calls };
}

async function until(check: () => Promise<boolean>, ms = 2_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const onDisk = async (dir: string) => (await readdir(dir)).sort();

describe("bigger model behind a download", () => {
  it("answers with the floor model while the bigger one downloads once, then switches to it", async () => {
    const { paths, whisperBin, modelDir } = await setup();
    await writeFile(path.join(modelDir, FLOOR.fileName), FLOOR_BYTES);
    const { release, calls } = serveModels();
    const runtime = new SpeechRuntime(paths, MAC, { whisperBin, uvBin: null, catalog: [FLOOR, BIG] });

    const first = await runtime.transcribeWav(wav(3_200));
    expect(first).toMatchObject({ text: `heard with ${FLOOR.fileName}`, model: "floor" });
    const second = await runtime.transcribeWav(wav(3_200));
    expect(second.model).toBe("floor");
    await until(async () => calls(BIG) === 1);
    expect(calls(FLOOR)).toBe(0);
    expect(await runtime.getStatus()).toMatchObject({
      modelReady: true,
      installing: false,
      upgrading: true,
      model: { id: "floor" },
    });

    release();
    await until(async () => (await onDisk(modelDir)).includes(BIG.fileName));
    const third = await runtime.transcribeWav(wav(3_200));
    expect(third).toMatchObject({ text: `heard with ${BIG.fileName}`, model: "big" });
    expect(await runtime.getStatus()).toMatchObject({ upgrading: false, model: { id: "big" } });
    expect(calls(BIG)).toBe(1);
  });

  it("reads free disk at each pick, so a disk that filled after startup gets no bigger download", async () => {
    const { paths, whisperBin, modelDir } = await setup();
    await writeFile(path.join(modelDir, FLOOR.fileName), FLOOR_BYTES);
    const { calls } = serveModels();
    // The startup profile says 200 GB free. The disk has since filled.
    const runtime = new SpeechRuntime(paths, MAC, {
      whisperBin,
      uvBin: null,
      catalog: [FLOOR, BIG],
      freeDiskBytes: async () => 0,
    });

    expect((await runtime.transcribeWav(wav(3_200))).model).toBe("floor");
    expect(await runtime.getStatus()).toMatchObject({ upgrading: false, model: { id: "floor" } });
    expect(calls(BIG)).toBe(0);
  });

  it("starts no bigger download while background downloads are paused, and starts it after a resume", async () => {
    const { paths, whisperBin, modelDir } = await setup();
    await writeFile(path.join(modelDir, FLOOR.fileName), FLOOR_BYTES);
    const { release, calls } = serveModels();
    const runtime = new SpeechRuntime(paths, MAC, { whisperBin, uvBin: null, catalog: [FLOOR, BIG] });
    let paused = true;
    runtime.setDownloadsPaused(() => paused);

    expect((await runtime.transcribeWav(wav(3_200))).model).toBe("floor");
    expect(await runtime.getStatus()).toMatchObject({ upgrading: false, model: { id: "floor" } });
    expect(calls(BIG)).toBe(0);

    paused = false;
    expect((await runtime.transcribeWav(wav(3_200))).model).toBe("floor");
    await until(async () => calls(BIG) === 1);
    release();
    await until(async () => (await onDisk(modelDir)).includes(BIG.fileName));
    expect((await runtime.transcribeWav(wav(3_200))).model).toBe("big");
  });

  it("stops a running bigger download when downloads are paused, and starts it again after a resume", async () => {
    const { paths, whisperBin, modelDir } = await setup();
    await writeFile(path.join(modelDir, FLOOR.fileName), FLOOR_BYTES);
    const { release, calls } = serveModels();
    const runtime = new SpeechRuntime(paths, MAC, { whisperBin, uvBin: null, catalog: [FLOOR, BIG] });
    let paused = false;
    runtime.setDownloadsPaused(() => paused);

    expect((await runtime.transcribeWav(wav(3_200))).model).toBe("floor");
    await until(async () => calls(BIG) === 1);
    expect(await runtime.getStatus()).toMatchObject({ upgrading: true });

    paused = true;
    await until(async () => (await runtime.getStatus()).upgrading === false, 4_000);
    expect(await onDisk(modelDir)).toEqual([FLOOR.fileName]);

    // A pause is not a failure, so a resume does not wait out the retry delay.
    paused = false;
    release();
    expect((await runtime.transcribeWav(wav(3_200))).model).toBe("floor");
    await until(async () => (await onDisk(modelDir)).includes(BIG.fileName));
    expect(calls(BIG)).toBe(2);
    expect((await runtime.transcribeWav(wav(3_200))).model).toBe("big");
  });

  it("keeps the same target while its download fills the disk, so no second download starts", async () => {
    const { paths, whisperBin, modelDir } = await setup();
    await writeFile(path.join(modelDir, FLOOR.fileName), FLOOR_BYTES);
    const { release, calls } = serveModels();
    const MID = fakeModel("mid", Buffer.from("mid"), 4);
    let free = 100 * GB;
    const runtime = new SpeechRuntime(paths, MAC, {
      whisperBin,
      uvBin: null,
      catalog: [FLOOR, MID, BIG],
      freeDiskBytes: async () => free,
    });

    expect((await runtime.transcribeWav(wav(3_200))).model).toBe("floor");
    await until(async () => calls(BIG) === 1);
    // The download in flight has used part of the room it was picked with: the middle model would still fit.
    free = 2 * GB + MID.sizeBytes;
    expect((await runtime.transcribeWav(wav(3_200))).model).toBe("floor");
    expect(calls(MID)).toBe(0);
    expect(await runtime.getStatus()).toMatchObject({ upgrading: true });
    release();
    await until(async () => (await onDisk(modelDir)).includes(BIG.fileName));
    expect(calls(MID)).toBe(0);
  });

  it("downloads the floor model first when nothing is on disk, then starts the bigger one", async () => {
    const { paths, whisperBin, modelDir } = await setup();
    const { release, calls } = serveModels();
    const runtime = new SpeechRuntime(paths, MAC, { whisperBin, uvBin: null, catalog: [FLOOR, BIG] });

    const first = await runtime.transcribeWav(wav(3_200));
    expect(first.model).toBe("floor");
    expect(calls(FLOOR)).toBe(1);
    await until(async () => calls(BIG) === 1);
    release();
    await until(async () => (await onDisk(modelDir)).includes(BIG.fileName));
    expect((await runtime.transcribeWav(wav(3_200))).model).toBe("big");
  });

  it("keeps the floor model when the bigger download fails its check, and does not retry at once", async () => {
    const { paths, whisperBin, modelDir } = await setup();
    await writeFile(path.join(modelDir, FLOOR.fileName), FLOOR_BYTES);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    // As long as the real file, so it reads as whole and fails only its checksum.
    const { release, calls } = serveModels(Buffer.from(BIG_BYTES).fill(0x41));
    const runtime = new SpeechRuntime(paths, MAC, { whisperBin, uvBin: null, catalog: [FLOOR, BIG] });

    expect((await runtime.transcribeWav(wav(3_200))).model).toBe("floor");
    release();
    await until(async () => warn.mock.calls.length > 0);
    expect(String(warn.mock.calls[0]?.[1])).toMatch(/SHA-256/);
    expect(await onDisk(modelDir)).toEqual([FLOOR.fileName]);

    expect((await runtime.transcribeWav(wav(3_200))).model).toBe("floor");
    expect(calls(BIG)).toBe(1);
  });

  it("starts no download when automatic downloads are off", async () => {
    const { paths, whisperBin, modelDir } = await setup();
    await writeFile(path.join(modelDir, FLOOR.fileName), FLOOR_BYTES);
    const { calls } = serveModels();
    const runtime = new SpeechRuntime(paths, MAC, {
      whisperBin,
      uvBin: null,
      allowAutoDownload: false,
      catalog: [FLOOR, BIG],
    });
    expect((await runtime.transcribeWav(wav(3_200))).model).toBe("floor");
    expect(calls(BIG)).toBe(0);
  });
});
