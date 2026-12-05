import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, stat, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HardwareProfile, ImageModelDefinition, ImageModelFile } from "@cloudless/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CloudlessPaths, IModelManager, IStorageManager } from "../engineTypes.js";
import { StorageManager } from "../storage/storageManager.js";
import {
  buildSdArgs,
  IMAGE_MODEL_CATALOG,
  ImageRuntime,
  recommendImageModel,
  verifyGgufHeader,
} from "../runtime/imageRuntime.js";

const GB = 1024 ** 3;
const dirs: string[] = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tempPaths(): Promise<CloudlessPaths> {
  const dataDir = await mkdtemp(join(tmpdir(), "cloudless-pic-"));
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

const hardware = (totalMemoryGB: number, freeDiskGB = 500): HardwareProfile => ({
  platform: "darwin",
  arch: "arm64",
  cpuModel: "Test",
  cpuCores: 8,
  totalMemoryBytes: totalMemoryGB * GB,
  totalMemoryGB,
  availableMemoryGB: totalMemoryGB / 2,
  freeDiskBytes: freeDiskGB * GB,
  freeDiskGB,
  gpuAcceleration: "metal",
  gpuName: "Apple GPU",
  isAppleSilicon: true,
  tier: "standard",
  tierLabel: "Standard",
  summary: "test",
});

/** A small GGUF file: magic, version 3, then filler. */
function gguf(size: number, fill = 1): Buffer {
  const bytes = Buffer.alloc(size, fill);
  bytes.write("GGUF", 0, "ascii");
  bytes.writeUInt32LE(3, 4);
  return bytes;
}

function safetensors(size: number): Buffer {
  const header = Buffer.from('{"__metadata__":{}}', "utf8");
  const bytes = Buffer.alloc(size, 2);
  bytes.writeBigUInt64LE(BigInt(header.length), 0);
  header.copy(bytes, 8);
  return bytes;
}

const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

/** The bytes each fake file should hold, keyed by local name. */
const CONTENT: Record<string, Buffer> = {
  "pic-diffusion.gguf": gguf(4096, 1),
  "pic-text.gguf": gguf(2048, 3),
  "pic-vae.safetensors": safetensors(1024),
};

function fakeFile(role: ImageModelFile["role"], localName: string): ImageModelFile {
  const bytes = CONTENT[localName]!;
  return {
    role,
    hfRepo: "example/pic",
    hfRevision: "0".repeat(40),
    hfFile: `files/${localName}`,
    localName,
    sizeBytes: bytes.length,
    sha256: sha(bytes),
    downloadUrl: `https://example.test/${localName}`,
  };
}

const PIC: ImageModelDefinition = {
  id: "pic",
  displayName: "Test Studio",
  shortName: "Test",
  tagline: "Pictures for tests",
  minRamGB: 8,
  sizeBytes: 4096 + 2048 + 1024,
  files: [
    fakeFile("diffusion", "pic-diffusion.gguf"),
    fakeFile("text_encoder", "pic-text.gguf"),
    fakeFile("vae", "pic-vae.safetensors"),
  ],
  steps: 8,
  cfgScale: 1,
  sampler: "euler",
  defaultWidth: 1024,
  defaultHeight: 1024,
};

/** Serves each file by URL, with Range support. `override` swaps in other bytes for one file. */
/** `chunked` leaves out Content-Length and the Content-Range total, as a chunked reply from a proxy or mirror does. */
function serveFiles(override: Record<string, Buffer> = {}, { chunked = false } = {}) {
  const requests: Array<{ url: string; range: string | null }> = [];
  const fetcher = vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const name = url.slice(url.lastIndexOf("/") + 1);
    const headers = new Headers(init?.headers);
    const range = headers.get("range");
    requests.push({ url, range });
    const bytes = override[name] ?? CONTENT[name];
    if (!bytes) return new Response("missing", { status: 404 });
    const start = range ? Number(/bytes=(\d+)-/.exec(range)![1]) : 0;
    const body = bytes.subarray(start);
    return new Response(new Uint8Array(body), {
      status: range ? 206 : 200,
      headers: {
        ...(chunked ? {} : { "content-length": String(body.length) }),
        "content-type": "application/octet-stream",
        ...(range ? { "content-range": `bytes ${start}-${bytes.length - 1}/${chunked ? "*" : bytes.length}` } : {}),
      },
    });
  });
  vi.stubGlobal("fetch", fetcher);
  return { fetcher, requests };
}

async function writeAll(paths: CloudlessPaths, names = Object.keys(CONTENT)) {
  for (const name of names) await writeFile(join(paths.imageModelsDir, name), CONTENT[name]!);
}

describe("multi-file picture models: install state", () => {
  it("is installed only when every file is present with the right size and format", async () => {
    const paths = await tempPaths();
    await writeAll(paths);
    const runtime = new ImageRuntime(paths, hardware(16), { catalog: [PIC] });
    await runtime.initialize();
    expect(runtime.getModel("pic")).toMatchObject({ status: "installed", downloadedBytes: PIC.sizeBytes, progress: 1 });

    await rm(join(paths.imageModelsDir, "pic-text.gguf"));
    await runtime.initialize();
    expect(runtime.getModel("pic")).toMatchObject({ status: "not_installed", downloadedBytes: 4096 + 1024, localPath: null });
  });

  it("drops a model file whose GGUF magic is wrong, and keeps a partial that starts right", async () => {
    const paths = await tempPaths();
    await writeAll(paths, ["pic-vae.safetensors", "pic-text.gguf"]);
    const wrong = Buffer.alloc(4096, 1);
    wrong.write("<htm", 0, "ascii");
    await writeFile(join(paths.imageModelsDir, "pic-diffusion.gguf"), wrong);
    await writeFile(join(paths.imageModelsDir, "pic-text.gguf.part"), CONTENT["pic-text.gguf"]!.subarray(0, 100));
    const runtime = new ImageRuntime(paths, hardware(16), { catalog: [PIC] });
    await runtime.initialize();
    const files = (await readdir(paths.imageModelsDir)).sort();
    expect(files).toEqual(["pic-text.gguf", "pic-text.gguf.part", "pic-vae.safetensors"]);
    expect(runtime.getModel("pic")?.status).toBe("not_installed");
  });

  it("checks the GGUF magic and version", async () => {
    const paths = await tempPaths();
    const good = join(paths.imageModelsDir, "good.gguf");
    const html = join(paths.imageModelsDir, "page.gguf");
    await writeFile(good, gguf(64));
    await writeFile(html, Buffer.from("<!DOCTYPE html><html>not a model</html>"));
    expect(await verifyGgufHeader(good)).toBe(true);
    expect(await verifyGgufHeader(html)).toBe(false);
    expect(await verifyGgufHeader(join(paths.imageModelsDir, "missing.gguf"))).toBe(false);
  });
});

describe("multi-file picture models: download", () => {
  it("downloads every file, checks each hash and reports one total", async () => {
    const paths = await tempPaths();
    const { requests } = serveFiles();
    const runtime = new ImageRuntime(paths, hardware(16), { catalog: [PIC] });
    const progress: number[] = [];
    await runtime.ensureImageModel("pic", (fraction) => progress.push(fraction));
    expect(runtime.getModel("pic")).toMatchObject({ status: "installed", downloadedBytes: PIC.sizeBytes, totalBytes: PIC.sizeBytes });
    expect((await readdir(paths.imageModelsDir)).sort()).toEqual(Object.keys(CONTENT).sort());
    expect(requests.map((request) => request.url)).toEqual(PIC.files.map((file) => file.downloadUrl));
    expect(progress.at(-1)).toBe(1);
  });

  it("resumes a partial file with a Range request and skips files already in place", async () => {
    const paths = await tempPaths();
    await writeAll(paths, ["pic-diffusion.gguf"]);
    await writeFile(join(paths.imageModelsDir, "pic-text.gguf.part"), CONTENT["pic-text.gguf"]!.subarray(0, 1000));
    const { requests } = serveFiles();
    const runtime = new ImageRuntime(paths, hardware(16), { catalog: [PIC] });
    await runtime.ensureImageModel("pic");
    expect(requests).toEqual([
      { url: "https://example.test/pic-text.gguf", range: "bytes=1000-" },
      { url: "https://example.test/pic-vae.safetensors", range: null },
    ]);
    expect(runtime.getModel("pic")?.status).toBe("installed");
  });

  it("fails on one file's hash, removes only that file and keeps the good ones", async () => {
    const paths = await tempPaths();
    const bad = gguf(2048, 9); // right size and magic, wrong bytes
    serveFiles({ "pic-text.gguf": bad });
    const runtime = new ImageRuntime(paths, hardware(16), { catalog: [PIC] });
    await expect(runtime.ensureImageModel("pic")).rejects.toThrow(/integrity check/);
    expect((await readdir(paths.imageModelsDir)).sort()).toEqual(["pic-diffusion.gguf"]);
    expect(runtime.getModel("pic")).toMatchObject({ status: "error", downloadedBytes: 4096 });
  });

  it("asks for disk space for the sum of the files still to fetch", async () => {
    const paths = await tempPaths();
    await writeAll(paths, ["pic-vae.safetensors"]);
    serveFiles();
    const asked: number[] = [];
    const storage = {
      ensureSpaceForDownload: vi.fn(async (bytes: number) => {
        asked.push(bytes);
        return { ok: true, freedBytes: 0 };
      }),
      releaseDownloadBytes: vi.fn(),
      reserveDownloadBytes: vi.fn(),
      recordModelUsed: vi.fn(),
      getLastUsedAt: () => null,
    } as unknown as IStorageManager;
    const runtime = new ImageRuntime(paths, hardware(16), { catalog: [PIC], storageManager: storage });
    await runtime.ensureImageModel("pic");
    expect(asked[0]).toBe(4096 + 2048);
  });

  it("tells the space check when the person stops the download, so nothing is removed for it", async () => {
    const paths = await tempPaths();
    serveFiles();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let admissionSignal: AbortSignal | undefined;
    let reachedAdmission!: () => void;
    const waiting = new Promise<void>((resolve) => { reachedAdmission = resolve; });
    const storage = {
      ensureSpaceForDownload: vi.fn(async (_bytes: number, options?: { signal?: AbortSignal }) => {
        admissionSignal = options?.signal;
        reachedAdmission();
        await gate;
        // As the real check does: a stopped download is refused and removes nothing.
        return options?.signal?.aborted ? { ok: false, freedBytes: 0, message: "The download was stopped." } : { ok: true, freedBytes: 0 };
      }),
      releaseDownloadBytes: vi.fn(),
      reserveDownloadBytes: vi.fn(),
      recordModelUsed: vi.fn(),
      getLastUsedAt: () => null,
    } as unknown as IStorageManager;
    const runtime = new ImageRuntime(paths, hardware(16), { catalog: [PIC], storageManager: storage });
    const stop = new AbortController();
    const download = runtime.ensureImageModel("pic", undefined, stop.signal);
    await waiting;
    stop.abort();
    await expect(download).rejects.toThrow(/stopped/i);
    release();
    await vi.waitFor(() => expect(runtime.getModels().find((m) => m.definition.id === "pic")?.status).toBe("not_installed"));
    expect(admissionSignal?.aborted).toBe(true);
    expect(runtime.getModels().find((m) => m.definition.id === "pic")?.error ?? null).toBeNull();
  });

  it("downloads files sent without a Content-Length", async () => {
    const paths = await tempPaths();
    const { requests } = serveFiles({}, { chunked: true });
    const runtime = new ImageRuntime(paths, hardware(16), { catalog: [PIC] });
    await runtime.ensureImageModel("pic");
    expect(runtime.getModel("pic")).toMatchObject({ status: "installed", downloadedBytes: PIC.sizeBytes, error: null });
    expect((await readdir(paths.imageModelsDir)).sort()).toEqual(Object.keys(CONTENT).sort());
    expect(requests).toHaveLength(PIC.files.length);
  });

  it("resumes a partial file when the reply has no Content-Length or total", async () => {
    const paths = await tempPaths();
    await writeAll(paths, ["pic-diffusion.gguf"]);
    await writeFile(join(paths.imageModelsDir, "pic-text.gguf.part"), CONTENT["pic-text.gguf"]!.subarray(0, 1000));
    const { requests } = serveFiles({}, { chunked: true });
    const runtime = new ImageRuntime(paths, hardware(16), { catalog: [PIC] });
    await runtime.ensureImageModel("pic");
    expect(requests[0]).toEqual({ url: "https://example.test/pic-text.gguf", range: "bytes=1000-" });
    expect(runtime.getModel("pic")?.status).toBe("installed");
  });

  it("stops a reply without a Content-Length that runs past the file's size, and writes no more than the file holds", async () => {
    const paths = await tempPaths();
    const text = CONTENT["pic-text.gguf"]!;
    const { requests } = serveFiles({ "pic-text.gguf": Buffer.concat([text, Buffer.alloc(64 * 1024, 7)]) }, { chunked: true });
    const runtime = new ImageRuntime(paths, hardware(16), { catalog: [PIC] });
    await expect(runtime.ensureImageModel("pic")).rejects.toThrow(/more data than/);
    // Refused at once, not retried.
    expect(requests.filter((request) => request.url.endsWith("/pic-text.gguf"))).toHaveLength(1);
    const part = await stat(join(paths.imageModelsDir, "pic-text.gguf.part")).then((info) => info.size, () => 0);
    expect(part).toBeLessThanOrEqual(text.length);
    expect(runtime.getModel("pic")?.status).toBe("error");
  });

  it("refuses a file the server offers at the wrong size", async () => {
    const paths = await tempPaths();
    serveFiles({ "pic-vae.safetensors": safetensors(999) });
    const runtime = new ImageRuntime(paths, hardware(16), { catalog: [PIC] });
    await expect(runtime.ensureImageModel("pic")).rejects.toThrow(/unexpected size/);
    expect((await readdir(paths.imageModelsDir)).sort()).toEqual(["pic-diffusion.gguf", "pic-text.gguf"]);
  });
});

describe("multi-file picture models: removal", () => {
  it("removes every file and partial of the model, and nothing else", async () => {
    const paths = await tempPaths();
    await writeAll(paths, ["pic-diffusion.gguf", "pic-vae.safetensors"]);
    await writeFile(join(paths.imageModelsDir, "pic-text.gguf.part"), CONTENT["pic-text.gguf"]!.subarray(0, 10));
    await writeFile(join(paths.imageModelsDir, "sd_turbo.safetensors.part"), safetensors(64));
    const runtime = new ImageRuntime(paths, hardware(16), { catalog: [PIC] });
    await runtime.initialize();
    await runtime.deleteModel("pic");
    expect(await readdir(paths.imageModelsDir)).toEqual(["sd_turbo.safetensors.part"]);
    expect(runtime.getModel("pic")).toMatchObject({ status: "not_installed", downloadedBytes: 0 });
  });
});

describe("sd-cli arguments", () => {
  const features = { samplingMethod: true, eulerA: true, seed: true, stepsFlag: "--steps", diffusionModel: true, llm: true };

  it("passes the three parts of a newer model with its own sampler", () => {
    const z = IMAGE_MODEL_CATALOG.find((model) => model.id === "z-image-turbo")!;
    const args = buildSdArgs(z, "/m", features, { prompt: "a fox", outputPath: "/o.png", width: 1024, height: 768 });
    const value = (flag: string) => args[args.indexOf(flag) + 1];
    expect(args).not.toContain("-m");
    expect(value("--diffusion-model")).toBe(join("/m", z.files.find((file) => file.role === "diffusion")!.localName));
    expect(value("--llm")).toBe(join("/m", z.files.find((file) => file.role === "text_encoder")!.localName));
    expect(value("--vae")).toBe(join("/m", z.files.find((file) => file.role === "vae")!.localName));
    expect(value("--sampling-method")).toBe("euler");
    expect(value("--steps")).toBe(String(z.steps));
    expect(value("--cfg-scale")).toBe(String(z.cfgScale));
    expect(value("-W")).toBe("1024");
    expect(value("-H")).toBe("768");
    expect(value("-p")).toBe("a fox");
    expect(value("-s")).toBe("-1");
  });

  it("keeps the single-file form for the older models", () => {
    const swift = IMAGE_MODEL_CATALOG.find((model) => model.id === "sd-turbo")!;
    const args = buildSdArgs(swift, "/m", features, { prompt: "a fox", outputPath: "/o.png", width: 512, height: 512 });
    expect(args.slice(0, 2)).toEqual(["-m", join("/m", "sd_turbo.safetensors")]);
    expect(args).not.toContain("--diffusion-model");
    expect(args[args.indexOf("--sampling-method") + 1]).toBe("euler_a");
  });

  it("refuses a newer model on an engine without the flags it needs", () => {
    const z = IMAGE_MODEL_CATALOG.find((model) => model.id === "z-image-turbo")!;
    expect(() =>
      buildSdArgs(z, "/m", { ...features, diffusionModel: false }, { prompt: "a fox", outputPath: "/o.png", width: 512, height: 512 }),
    ).toThrow(/image engine/);
  });
});

describe("picture model pick by memory", () => {
  const pick = (memoryGB: number, freeDiskGB = 500) => recommendImageModel(IMAGE_MODEL_CATALOG, hardware(memoryGB, freeDiskGB)).id;

  it("follows the computer's memory", () => {
    expect(pick(8)).toBe("sd-turbo");
    expect(pick(12)).toBe("sd-turbo");
    expect(pick(16)).toBe("z-image-turbo");
    expect(pick(24)).toBe("z-image-turbo-plus");
    expect(pick(64)).toBe("z-image-turbo-plus");
  });

  it("keeps the single-file model where a separate graphics card holds the picture", () => {
    // That card's memory is not the computer's, and the pick only knows the computer's.
    for (const memoryGB of [16, 24, 64]) {
      expect(recommendImageModel(IMAGE_MODEL_CATALOG, { ...hardware(memoryGB), isAppleSilicon: false }).id).toBe("sd-turbo");
    }
  });

  it("steps down when the disk is too full for the better model", () => {
    const plus = IMAGE_MODEL_CATALOG.find((model) => model.id === "z-image-turbo-plus")!;
    const z = IMAGE_MODEL_CATALOG.find((model) => model.id === "z-image-turbo")!;
    const justUnder = (plus.sizeBytes + 8 * GB) / GB - 0.5;
    expect(pick(24, justUnder)).toBe("z-image-turbo");
    expect(pick(24, (z.sizeBytes + 8 * GB) / GB - 0.5)).toBe("sd-turbo");
  });

  it("counts only a model's own downloaded bytes as room for it", () => {
    const z = IMAGE_MODEL_CATALOG.find((model) => model.id === "z-image-turbo")!;
    const swift = IMAGE_MODEL_CATALOG.find((model) => model.id === "sd-turbo")!;
    const tight = hardware(16, 10);
    // Swift Studio's files are not room for Z-Image Studio.
    expect(recommendImageModel(IMAGE_MODEL_CATALOG, tight, new Map([["sd-turbo", swift.sizeBytes]]), new Set(["sd-turbo"])).id).toBe(
      "sd-turbo",
    );
    // Its own finished download is, so the pick holds once the download is done.
    expect(recommendImageModel(IMAGE_MODEL_CATALOG, tight, new Map([["z-image-turbo", z.sizeBytes - GB]])).id).toBe("z-image-turbo");
  });

  it("gives every catalog model one file per role and a total that matches", () => {
    for (const model of IMAGE_MODEL_CATALOG) {
      expect(model.sizeBytes, model.id).toBe(model.files.reduce((sum, file) => sum + file.sizeBytes, 0));
      const roles = model.files.map((file) => file.role).sort();
      expect(roles, model.id).toEqual(model.files.length === 1 ? ["checkpoint"] : ["diffusion", "text_encoder", "vae"]);
      for (const file of model.files) {
        expect(file.hfRevision, model.id).toMatch(/^[a-f0-9]{40}$/);
        expect(file.sha256, model.id).toMatch(/^[a-f0-9]{64}$/);
        expect(file.downloadUrl, model.id).toBe(`https://huggingface.co/${file.hfRepo}/resolve/${file.hfRevision}/${file.hfFile}`);
      }
    }
    const names = IMAGE_MODEL_CATALOG.flatMap((model) => model.files.map((file) => file.localName));
    expect(new Set(names).size).toBe(names.length);
  });
});

describe("chosen picture model", () => {
  it("uses the chosen model when it fits this computer, and the automatic pick otherwise", async () => {
    const paths = await tempPaths();
    const runtime = new ImageRuntime(paths, hardware(16));
    expect(runtime.getActiveModel().id).toBe("z-image-turbo");
    expect(runtime.setChosenModel("sdxl-turbo")).toBe(true);
    expect(runtime.getActiveModel().id).toBe("sdxl-turbo");
    // Too big for 16 GB: refused, and the automatic pick stays.
    expect(runtime.setChosenModel("qwen-image")).toBe(false);
    expect(runtime.getActiveModel().id).toBe("sdxl-turbo");
    expect(runtime.setChosenModel(null)).toBe(true);
    expect(runtime.getActiveModel().id).toBe("z-image-turbo");
    expect(runtime.setChosenModel("no-such-model")).toBe(false);
  });

  it("does not let an older installed model hold back the automatic pick", async () => {
    const paths = await tempPaths();
    const swift = IMAGE_MODEL_CATALOG.find((model) => model.id === "sd-turbo")!;
    const file = join(paths.imageModelsDir, swift.files[0]!.localName);
    await writeFile(file, safetensors(64));
    await truncate(file, swift.sizeBytes);
    const runtime = new ImageRuntime(paths, hardware(16));
    await runtime.initialize();
    expect(runtime.getModel("sd-turbo")?.status).toBe("installed");
    expect(runtime.getActiveModel().id).toBe("z-image-turbo");
    expect((await stat(file)).size).toBe(swift.sizeBytes);
  });
});

describe("multi-file picture models: storage", () => {
  const noChatModels = {
    async initialize() {},
    getModels: () => [],
    getModel: () => undefined,
    getInstalledModels: () => [],
    getBusyModelIds: () => new Set<string>(),
    getActivePartPaths: () => [],
    async deleteModel() {},
  } as unknown as IModelManager;

  it("lists the finished parts of a stopped download and removes them when space runs short", async () => {
    const paths = await tempPaths();
    await writeAll(paths, ["pic-diffusion.gguf"]);
    const runtime = new ImageRuntime(paths, hardware(16), { catalog: [PIC] });
    await runtime.initialize();
    const storage = new StorageManager(paths, hardware(16), { modelManager: noChatModels, imageRuntime: runtime });
    await storage.initialize();

    const summary = await storage.getSummary();
    expect(summary.items).toContainEqual(
      expect.objectContaining({ id: "pic", kind: "image_model", bytes: 4096, label: expect.stringContaining("(partly downloaded)") }),
    );

    const result = await storage.runHygiene({ aggressive: true, autoCleanupEnabled: true, budgetGB: 1e-9 });
    expect(result.evictedModelIds).toEqual(["pic"]);
    expect(await readdir(paths.imageModelsDir)).toEqual([]);
    expect((await storage.getSummary()).items.some((item) => item.id === "pic")).toBe(false);
  });
});
