import { createHash, randomBytes } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HardwareProfile } from "@cloudless/shared";
import { ensureCloudlessDirs, resolveCloudlessPaths } from "../paths.js";
import { SpeechRuntime, type WhisperModelDefinition } from "../runtime/speechRuntime.js";

const GB = 1024 ** 3;
const MAC = {
  platform: "darwin",
  arch: "arm64",
  totalMemoryGB: 16,
  freeDiskBytes: 200 * GB,
  isAppleSilicon: true,
  gpuAcceleration: "metal",
} as HardwareProfile;

const FLOOR_BYTES = randomBytes(256 * 1024);
const BIG_BYTES = randomBytes(256 * 1024);

function wav(dataBytes = 3_200): Buffer {
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(16_000, 24);
  buf.writeUInt32LE(32_000, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataBytes, 40);
  return buf;
}

type Handler = (request: IncomingMessage, response: ServerResponse, index: number) => void;

/**
 * Serves `bytes` with Range support, the way Hugging Face does. With `end`, drops the socket after
 * that many bytes of the file; with `ignoreRange`, always answers 200 with the whole file.
 */
function send(
  request: IncomingMessage,
  response: ServerResponse,
  bytes: Buffer,
  { end = bytes.length, ignoreRange = false }: { end?: number; ignoreRange?: boolean } = {},
): void {
  const range = ignoreRange ? null : /^bytes=(\d+)-$/.exec(request.headers.range ?? "");
  const start = range ? Number(range[1]) : 0;
  const headers: Record<string, string | number> = { "Content-Length": bytes.length - start };
  if (range) headers["Content-Range"] = `bytes ${start}-${bytes.length - 1}/${bytes.length}`;
  response.writeHead(range ? 206 : 200, headers);
  if (end >= bytes.length) {
    response.end(bytes.subarray(start));
    return;
  }
  response.write(bytes.subarray(start, end), () => setTimeout(() => request.socket.destroy(), 20));
}

describe("Voice model download", () => {
  let dataDir: string;
  let server: Server;
  let base: string;
  let handler: Handler;
  let requests: Array<{ url: string; range: string | undefined }>;

  const model = (id: string, bytes: Buffer, minMemoryGB: number): WhisperModelDefinition => ({
    id,
    displayName: id,
    fileName: `ggml-${id}.bin`,
    sizeBytes: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    revision: "test",
    downloadUrl: `${base}/${id}.bin`,
    minMemoryGB,
    appleSiliconOnly: false,
    cpuSecondsPerAudioSecond: 1,
    license: { name: "MIT", url: "https://example.com/licence" },
  });

  async function runtime(
    catalog: WhisperModelDefinition[],
    download: { stallMs?: number; retryDelaysMs?: number[] } = {},
  ) {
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
    // Short retry delays keep the tests quick. The stall limit stays long enough that a busy CI
    // worker never trips it by accident; only the stall test shortens it.
    const speech = new SpeechRuntime(paths, MAC, {
      whisperBin,
      uvBin: null,
      catalog,
      download: { stallMs: 10_000, retryDelaysMs: [10, 10, 10, 10], ...download },
    });
    return { speech, modelDir };
  }

  const onDisk = async (dir: string) => (await readdir(dir).catch(() => [] as string[])).sort();

  async function until(check: () => Promise<boolean> | boolean, ms = 5_000): Promise<void> {
    const end = Date.now() + ms;
    while (!(await check())) {
      if (Date.now() > end) throw new Error("timed out waiting");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  beforeEach(async () => {
    dataDir = await mkdtemp(path.join(os.tmpdir(), "cloudless-speech-download-"));
    requests = [];
    server = createServer((request, response) => {
      requests.push({ url: request.url ?? "", range: request.headers.range });
      handler(request, response, requests.length - 1);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await rm(dataDir, { recursive: true, force: true });
  });

  it("resumes from the bytes it has after the connection drops mid-file, and dictation works", async () => {
    const floor = model("floor", FLOOR_BYTES, 0);
    const { speech, modelDir } = await runtime([floor]);
    const cut = 100_000;
    handler = (request, response, index) => send(request, response, FLOOR_BYTES, index === 0 ? { end: cut } : {});

    const result = await speech.transcribeWav(wav());

    expect(result).toMatchObject({ text: `heard with ${floor.fileName}`, model: "floor" });
    expect(requests.map((request) => request.range)).toEqual([undefined, `bytes=${cut}-`]);
    expect((await readFile(path.join(modelDir, floor.fileName))).equals(FLOOR_BYTES)).toBe(true);
    expect(await onDisk(modelDir)).toEqual([floor.fileName]);
  });

  it("gets the whole file from a server that ignores Range", async () => {
    const floor = model("floor", FLOOR_BYTES, 0);
    const { speech, modelDir } = await runtime([floor]);
    handler = (request, response, index) =>
      send(request, response, FLOOR_BYTES, index === 0 ? { end: 50_000, ignoreRange: true } : { ignoreRange: true });

    expect((await speech.transcribeWav(wav())).model).toBe("floor");
    expect(requests).toHaveLength(2);
    expect((await readFile(path.join(modelDir, floor.fileName))).equals(FLOOR_BYTES)).toBe(true);
  });

  it("drops a connection that goes quiet and picks up where it stopped", async () => {
    const floor = model("floor", FLOOR_BYTES, 0);
    const { speech, modelDir } = await runtime([floor], { stallMs: 300 });
    const cut = 64_000;
    handler = (request, response, index) => {
      if (index > 0) return send(request, response, FLOOR_BYTES);
      response.writeHead(200, { "Content-Length": FLOOR_BYTES.length });
      response.write(FLOOR_BYTES.subarray(0, cut)); // then nothing more
    };

    expect((await speech.transcribeWav(wav())).model).toBe("floor");
    expect(requests.map((request) => request.range)).toEqual([undefined, `bytes=${cut}-`]);
    expect((await readFile(path.join(modelDir, floor.fileName))).equals(FLOOR_BYTES)).toBe(true);
  });

  it("resumes a reply that ends early without saying its length", async () => {
    const floor = model("floor", FLOOR_BYTES, 0);
    const { speech, modelDir } = await runtime([floor]);
    const cut = 70_000;
    handler = (request, response, index) => {
      if (index > 0) {
        // A 206 that gives no total size.
        const start = Number(/^bytes=(\d+)-$/.exec(request.headers.range ?? "")?.[1] ?? 0);
        response.writeHead(206, { "Content-Range": `bytes ${start}-${FLOOR_BYTES.length - 1}/*` });
        response.end(FLOOR_BYTES.subarray(start));
        return;
      }
      // No Content-Length, so the reply ends cleanly when the server closes it.
      response.writeHead(200, { Connection: "close" });
      response.end(FLOOR_BYTES.subarray(0, cut));
    };

    expect((await speech.transcribeWav(wav())).model).toBe("floor");
    expect(requests.map((request) => request.range)).toEqual([undefined, `bytes=${cut}-`]);
    expect((await readFile(path.join(modelDir, floor.fileName))).equals(FLOOR_BYTES)).toBe(true);
  });

  it("does not retry a file that fails its SHA-256 check, and keeps nothing", async () => {
    const floor = model("floor", FLOOR_BYTES, 0);
    const { speech, modelDir } = await runtime([floor]);
    const tampered = Buffer.from(FLOOR_BYTES);
    tampered[1_000] = tampered[1_000]! ^ 0xff;
    handler = (request, response) => send(request, response, tampered);

    await expect(speech.transcribeWav(wav())).rejects.toThrow(/SHA-256/);
    expect(requests).toHaveLength(1);
    expect(await onDisk(modelDir)).toEqual([]);
  });

  it("does not retry a 404", async () => {
    const floor = model("floor", FLOOR_BYTES, 0);
    const { speech, modelDir } = await runtime([floor]);
    handler = (_request, response) => {
      response.writeHead(404);
      response.end();
    };

    await expect(speech.transcribeWav(wav())).rejects.toThrow(/404/);
    expect(requests).toHaveLength(1);
    expect(await onDisk(modelDir)).toEqual([]);
  });

  it("fails fast when no byte ever arrives, as when offline", async () => {
    const floor = model("floor", FLOOR_BYTES, 0);
    const { speech, modelDir } = await runtime([floor]);
    handler = (request) => request.socket.destroy();

    await expect(speech.transcribeWav(wav())).rejects.toThrow();
    // The first try and one quick retry, not the whole budget.
    expect(requests).toHaveLength(2);
    expect(await onDisk(modelDir)).toEqual([]);
  });

  it("gives up once drops stop adding bytes", async () => {
    const floor = model("floor", FLOOR_BYTES, 0);
    const { speech, modelDir } = await runtime([floor]);
    // Every reply drops at the same place, so nothing new ever arrives after the first.
    handler = (request, response) => send(request, response, FLOOR_BYTES, { end: 10_000, ignoreRange: true });

    await expect(speech.transcribeWav(wav())).rejects.toThrow();
    // One attempt that made progress, four retries the budget allows, and the one that runs out of it.
    expect(requests).toHaveLength(6);
    expect(await onDisk(modelDir)).toEqual([]);
  });

  it("treats a pause during the wait between attempts as a pause, not a failure", async () => {
    const floor = model("floor", FLOOR_BYTES, 0);
    const big = model("big", BIG_BYTES, 8);
    // A long wait between attempts, so the pause lands inside it.
    const { speech, modelDir } = await runtime([floor, big], { retryDelaysMs: [60_000, 60_000, 60_000, 60_000] });
    await mkdir(modelDir, { recursive: true });
    await writeFile(path.join(modelDir, floor.fileName), FLOOR_BYTES);
    let paused = false;
    speech.setDownloadsPaused(() => paused);
    let dropBig = true;
    handler = (request, response) =>
      send(request, response, BIG_BYTES, dropBig ? { end: 20_000 } : {});
    const bigRequests = () => requests.filter((request) => request.url === "/big.bin").length;

    expect((await speech.transcribeWav(wav())).model).toBe("floor");
    await until(() => bigRequests() === 1);
    // Give the drop time to land, so the download is waiting to try again.
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(await speech.getStatus()).toMatchObject({ upgrading: true });

    paused = true;
    await until(async () => (await speech.getStatus()).upgrading === false);
    expect(bigRequests()).toBe(1);

    // A pause is not a failure, so a resume starts the download at once instead of waiting 30 minutes.
    paused = false;
    dropBig = false;
    expect((await speech.transcribeWav(wav())).model).toBe("floor");
    await until(async () => (await onDisk(modelDir)).includes(big.fileName));
    expect(bigRequests()).toBe(2);
    expect((await readFile(path.join(modelDir, big.fileName))).equals(BIG_BYTES)).toBe(true);
    expect((await speech.transcribeWav(wav())).model).toBe("big");
  });
});
