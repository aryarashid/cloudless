import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HardwareProfile } from "@cloudless/shared";
import type { CloudlessPaths } from "../engineTypes.js";
import { ImageRuntime } from "../runtime/imageRuntime.js";

type DownloadInternals = {
  downloadEngine(url: string, destination: string, onProgress: (fraction: number) => void, expectedSha256: string): Promise<void>;
  engineDownload: { stallMs: number; retryDelaysMs: number[] };
};

type Handler = (request: IncomingMessage, response: ServerResponse, index: number) => void;

const VERIFY_ERROR = "The image engine download couldn't be verified.";
const archive = randomBytes(256 * 1024);
const digest = createHash("sha256").update(archive).digest("hex");

/** Serves `archive` with Range support, the way GitHub's release CDN does. Drops the socket after `end` bytes. */
function sendArchive(request: IncomingMessage, response: ServerResponse, end = archive.length): void {
  const range = /^bytes=(\d+)-$/.exec(request.headers.range ?? "");
  const start = range ? Number(range[1]) : 0;
  const headers: Record<string, string | number> = { "Content-Type": "application/zip", "Content-Length": archive.length - start };
  if (range) headers["Content-Range"] = `bytes ${start}-${archive.length - 1}/${archive.length}`;
  response.writeHead(range ? 206 : 200, headers);
  if (end >= archive.length) {
    response.end(archive.subarray(start));
    return;
  }
  response.write(archive.subarray(start, end), () => setTimeout(() => request.socket.destroy(), 20));
}

describe("Image engine download", () => {
  let dir: string;
  let server: Server;
  let url: string;
  let handler: Handler;
  let requests: Array<{ range: string | undefined }>;

  const runtime = () => {
    const paths: CloudlessPaths = {
      dataDir: dir, runtimeDir: path.join(dir, "runtime"), modelsDir: path.join(dir, "models"),
      imageModelsDir: path.join(dir, "image-models"), imagesDir: path.join(dir, "images"),
      sdRuntimeDir: path.join(dir, "runtime", "sd"), logsDir: path.join(dir, "logs"), dbPath: path.join(dir, "db"),
    };
    const instance = new ImageRuntime(paths, { gpuAcceleration: "cpu" } as HardwareProfile) as unknown as DownloadInternals;
    // Short retry delays keep the test quick. The stall limit stays long enough that a busy CI
    // worker never trips it by accident; only the stall test shortens it.
    if (instance.engineDownload) {
      instance.engineDownload.stallMs = 10_000;
      instance.engineDownload.retryDelaysMs = [10, 10, 10, 10];
    }
    return instance;
  };
  const destination = () => path.join(dir, "engine.zip");
  const leftovers = async () => (await readdir(dir)).filter((name) => name.endsWith(".zip"));

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "cloudless-image-engine-download-"));
    requests = [];
    server = createServer((request, response) => {
      requests.push({ range: request.headers.range });
      handler(request, response, requests.length - 1);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/sd.zip`;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });

  it("resumes from the bytes it has after the connection drops mid-file", async () => {
    handler = (request, response, index) => sendArchive(request, response, index === 0 ? 100_000 : archive.length);
    const progress: number[] = [];
    await runtime().downloadEngine(url, destination(), (fraction) => progress.push(fraction), digest);
    expect(Buffer.compare(await readFile(destination()), archive)).toBe(0);
    expect(requests).toHaveLength(2);
    expect(requests[0]!.range).toBeUndefined();
    expect(Number(/^bytes=(\d+)-$/.exec(requests[1]!.range ?? "")?.[1])).toBeGreaterThan(0);
    expect(progress.at(-1)).toBe(1);
  });

  it("drops a connection that goes silent and picks the file up again", async () => {
    handler = (request, response, index) => {
      if (index > 0) return sendArchive(request, response);
      response.writeHead(200, { "Content-Length": archive.length });
      response.write(archive.subarray(0, 50_000)); // then nothing more, without closing
    };
    const instance = runtime();
    instance.engineDownload.stallMs = 500;
    await instance.downloadEngine(url, destination(), () => undefined, digest);
    expect(Buffer.compare(await readFile(destination()), archive)).toBe(0);
    expect(requests).toHaveLength(2);
    expect(Number(/^bytes=(\d+)-$/.exec(requests[1]!.range ?? "")?.[1])).toBeGreaterThan(0);
  }, 15_000);

  it("retries a temporary server error", async () => {
    handler = (request, response, index) => {
      if (index === 0) return void response.writeHead(503).end("busy");
      sendArchive(request, response);
    };
    await runtime().downloadEngine(url, destination(), () => undefined, digest);
    expect(Buffer.compare(await readFile(destination()), archive)).toBe(0);
    expect(requests).toHaveLength(2);
  });

  it("starts over when the server ignores the resume request", async () => {
    handler = (request, response, index) => {
      if (index === 0) return sendArchive(request, response, 80_000);
      response.writeHead(200, { "Content-Length": archive.length });
      response.end(archive);
    };
    await runtime().downloadEngine(url, destination(), () => undefined, digest);
    expect(Buffer.compare(await readFile(destination()), archive)).toBe(0);
    expect(requests).toHaveLength(2);
  });

  it("does not retry a missing file, and leaves nothing behind", async () => {
    handler = (_request, response) => void response.writeHead(404).end("not found");
    await expect(runtime().downloadEngine(url, destination(), () => undefined, digest)).rejects.toThrow("Engine download failed (404)");
    expect(requests).toHaveLength(1);
    expect(await leftovers()).toEqual([]);
  });

  it("does not retry a rate limit, and leaves nothing behind", async () => {
    handler = (_request, response) => void response.writeHead(429).end("slow down");
    await expect(runtime().downloadEngine(url, destination(), () => undefined, digest)).rejects.toThrow("rate-limited");
    expect(requests).toHaveLength(1);
    expect(await leftovers()).toEqual([]);
  });

  it("refuses a complete file with the wrong hash on the first try", async () => {
    handler = (request, response) => sendArchive(request, response);
    await expect(runtime().downloadEngine(url, destination(), () => undefined, "0".repeat(64))).rejects.toThrow(VERIFY_ERROR);
    expect(requests).toHaveLength(1);
    expect(await leftovers()).toEqual([]);
  });

  it("checks the hash of bytes joined across a resume and deletes them on a mismatch", async () => {
    handler = (request, response, index) => sendArchive(request, response, index === 0 ? 100_000 : archive.length);
    await expect(runtime().downloadEngine(url, destination(), () => undefined, "0".repeat(64))).rejects.toThrow(VERIFY_ERROR);
    expect(requests).toHaveLength(2);
    expect(await leftovers()).toEqual([]);
  });

  it("gives up quickly when the server cannot be reached at all", async () => {
    const instance = runtime();
    const port = (server.address() as AddressInfo).port;
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    server = createServer();
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    await expect(instance.downloadEngine(`http://127.0.0.1:${port}/sd.zip`, destination(), () => undefined, digest)).rejects.toThrow();
    // Offline tries twice at most, instead of walking the full retry ladder for every build.
    expect(fetchSpy.mock.calls.length).toBeGreaterThanOrEqual(1);
    expect(fetchSpy.mock.calls.length).toBeLessThanOrEqual(2);
    expect(await leftovers()).toEqual([]);
  });

  it("gives up after repeated drops that make no progress", async () => {
    handler = (request, response) => {
      // Ignores Range and always drops at the same point, so the file never grows past it.
      response.writeHead(200, { "Content-Length": archive.length });
      response.write(archive.subarray(0, 40_000), () => setTimeout(() => request.socket.destroy(), 20));
    };
    await expect(runtime().downloadEngine(url, destination(), () => undefined, digest)).rejects.toThrow();
    expect(requests.length).toBeGreaterThan(1);
    expect(requests.length).toBeLessThanOrEqual(6);
    expect(await leftovers()).toEqual([]);
  });
});
