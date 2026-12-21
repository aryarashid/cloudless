import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HardwareProfile, ImageModelDefinition } from "@cloudless/shared";
import { afterEach, expect, it, vi } from "vitest";
import type { CloudlessPaths } from "../engineTypes.js";
import { ImageRuntime } from "../runtime/imageRuntime.js";

const GB = 1024 ** 3;
const dirs: string[] = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tempPaths(): Promise<CloudlessPaths> {
  const dataDir = await mkdtemp(join(tmpdir(), "cloudless-pic-retry-"));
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
  return paths;
}

const hardware = {
  platform: "darwin",
  arch: "arm64",
  cpuModel: "Test",
  cpuCores: 8,
  totalMemoryBytes: 16 * GB,
  totalMemoryGB: 16,
  availableMemoryGB: 8,
  freeDiskBytes: 500 * GB,
  freeDiskGB: 500,
  gpuAcceleration: "metal",
  gpuName: "Apple GPU",
  isAppleSilicon: true,
  tier: "standard",
  tierLabel: "Standard",
  summary: "test",
} as HardwareProfile;

const BYTES = (() => {
  const bytes = Buffer.alloc(4096, 1);
  bytes.write("GGUF", 0, "ascii");
  bytes.writeUInt32LE(3, 4);
  return bytes;
})();

const PIC: ImageModelDefinition = {
  id: "pic",
  displayName: "Test Studio",
  shortName: "Test",
  tagline: "Pictures for tests",
  minRamGB: 8,
  sizeBytes: BYTES.length,
  files: [
    {
      role: "checkpoint",
      hfRepo: "example/pic",
      hfRevision: "0".repeat(40),
      hfFile: "pic.gguf",
      localName: "pic.gguf",
      sizeBytes: BYTES.length,
      sha256: createHash("sha256").update(BYTES).digest("hex"),
      downloadUrl: "https://example.test/pic.gguf",
    },
  ],
  steps: 8,
  cfgScale: 1,
  sampler: "euler",
  defaultWidth: 1024,
  defaultHeight: 1024,
};

type Pacing = { modelDownload: { retryWindowMs: number; maxRetryBackoffMs: number } };

function runtimeWithFetch(paths: CloudlessPaths, fetchImpl: (init?: RequestInit) => Promise<Response>) {
  const fetcher = vi.fn((_input: string | URL, init?: RequestInit) => fetchImpl(init));
  vi.stubGlobal("fetch", fetcher);
  const runtime = new ImageRuntime(paths, hardware, { catalog: [PIC] });
  (runtime as unknown as Pacing).modelDownload.maxRetryBackoffMs = 1;
  return { runtime, fetcher };
}

const DROP_AT = 1000;

/** The first reply sends part of the file and then the connection drops. */
function firstBytesThenDrop(): Response {
  return new Response(new Uint8Array(BYTES.subarray(0, DROP_AT)), {
    status: 200,
    headers: { "content-length": String(BYTES.length), "content-type": "application/octet-stream" },
  });
}

/** Serves the rest of the file from the Range the download asks for. */
function rest(init?: RequestInit): Response {
  const range = new Headers(init?.headers).get("range");
  const start = range ? Number(/bytes=(\d+)-/.exec(range)![1]) : 0;
  return new Response(new Uint8Array(BYTES.subarray(start)), {
    status: range ? 206 : 200,
    headers: {
      "content-length": String(BYTES.length - start),
      "content-type": "application/octet-stream",
      ...(range ? { "content-range": `bytes ${start}-${BYTES.length - 1}/${BYTES.length}` } : {}),
    },
  });
}

it.each([new TypeError("fetch failed"), new DOMException("Stream interrupted", "AbortError")])(
  "keeps a started picture model download going through a network outage (%s)", async (error) => {
    // Bytes arrive, then Wi-Fi is down for 8 tries, as after the computer sleeps. The old rule gave
    // up after 5 tries spread over about 15 seconds and left the download in an error.
    const paths = await tempPaths();
    let calls = 0;
    const { runtime, fetcher } = runtimeWithFetch(paths, async (init) => {
      calls += 1;
      if (calls === 1) return firstBytesThenDrop();
      if (calls <= 9) throw error;
      return rest(init);
    });
    await expect(runtime.ensureImageModel("pic")).resolves.toBe(join(paths.imageModelsDir, "pic.gguf"));
    expect(fetcher).toHaveBeenCalledTimes(10);
    expect(new Headers(fetcher.mock.calls.at(-1)![1]?.headers).get("range")).toBe(`bytes=${DROP_AT}-`);
    expect(runtime.getModel("pic")?.status).toBe("installed");
  },
);

it("resumes a capped picture model range when Content-Length describes only the next chunk", async () => {
  const paths = await tempPaths();
  let calls = 0;
  const { runtime, fetcher } = runtimeWithFetch(paths, async (init) => {
    calls++;
    if (calls === 1) return firstBytesThenDrop();
    if (calls === 2) return new Response(new Uint8Array(BYTES.subarray(DROP_AT, 2000)), {
      status: 206, headers: { "content-range": "bytes 1000-1999/*", "content-length": "1000" },
    });
    return rest(init);
  });
  await expect(runtime.ensureImageModel("pic")).resolves.toBe(join(paths.imageModelsDir, "pic.gguf"));
  expect(fetcher.mock.calls.map(([, init]) => new Headers(init?.headers).get("range"))).toEqual([
    null, "bytes=1000-", "bytes=2000-",
  ]);
});

it("gives up on a started picture model download once nothing has arrived for the whole retry window", async () => {
  const paths = await tempPaths();
  let calls = 0;
  const { runtime, fetcher } = runtimeWithFetch(paths, async () => {
    calls += 1;
    if (calls === 1) return firstBytesThenDrop();
    throw new TypeError("fetch failed");
  });
  (runtime as unknown as Pacing).modelDownload.retryWindowMs = 300;
  const started = Date.now();
  await expect(runtime.ensureImageModel("pic")).rejects.toThrow(/internet connection/i);
  expect(Date.now() - started).toBeGreaterThanOrEqual(300);
  expect(fetcher.mock.calls.length).toBeGreaterThan(6);
  // The bytes already fetched stay on disk for the next try.
  expect(runtime.getModel("pic")).toMatchObject({ status: "error", downloadedBytes: DROP_AT });
});

it("still fails a picture model download quickly when it is offline from the start", async () => {
  // A chat turn waits on this download and falls back to an installed model when it fails,
  // so being offline must not mean a ten-minute wait.
  const paths = await tempPaths();
  const { runtime, fetcher } = runtimeWithFetch(paths, async () => {
    throw new TypeError("fetch failed");
  });
  await expect(runtime.ensureImageModel("pic")).rejects.toThrow(/internet connection/i);
  expect(fetcher).toHaveBeenCalledTimes(5);
  expect(runtime.getModel("pic")?.status).toBe("error");
});
