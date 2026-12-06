import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, open, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HardwareProfile, ImageModelState, ModelState } from "@cloudless/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CloudlessPaths, IImageRuntime, IModelManager } from "../engineTypes.js";
import { getMlxRepoForModel, getMmprojLocalFileName, MLX_UNLOADABLE_MODEL_IDS, MODEL_CATALOG } from "../models/catalog.js";
import {
  detectImageIntent,
  IMAGE_MODEL_CATALOG,
  ImageRuntime,
  resolveSdReleaseAsset,
  sdReleaseAssetPatterns,
  verifySafetensorsHeader,
} from "../runtime/imageRuntime.js";
import { smartBudgetGB, StorageManager } from "../storage/storageManager.js";

const GB = 1024 ** 3;
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tempPaths(): Promise<CloudlessPaths> {
  const dataDir = await mkdtemp(join(tmpdir(), "cloudless-img-"));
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

function safetensors(headerJson = '{"a":{"dtype":"F16","shape":[1],"data_offsets":[0,2]}}', payload = 2): Buffer {
  const header = Buffer.from(headerJson, "utf8");
  const length = Buffer.alloc(8);
  length.writeBigUInt64LE(BigInt(header.length));
  return Buffer.concat([length, header, Buffer.alloc(payload)]);
}

describe("detectImageIntent", () => {
  it.each([
    ["draw a sunlit coastal lighthouse", "drawing of a sunlit coastal lighthouse"],
    ["Generate an image of a red fox in the snow", "a red fox in the snow"],
    ["create a picture of a cozy cabin at night", "a cozy cabin at night"],
    ["make me an illustration of a dragon reading", "an illustration of a dragon reading"],
    ["paint a watercolor cat", "a watercolor cat"],
    ["Can you draw me a robot gardener?", "drawing of a robot gardener"],
    ["please generate a logo for my coffee shop called Ember", "a logo for my coffee shop called Ember"],
    ["make a wallpaper of a neon city skyline", "a wallpaper of a neon city skyline"],
    ["create a portrait of an old sailor, oil painting style", "a portrait of an old sailor, oil painting style"],
    ["Render a photorealistic scene of a mountain lake at dawn", "a photorealistic scene of a mountain lake at dawn"],
    ["I'm bored. Sketch a fox wearing a scarf.", "sketch of a fox wearing a scarf"],
    ["an image of a tiny house on a cliff please", "a tiny house on a cliff"],
    ["generate an app icon of a paper plane", "an app icon of a paper plane"],
    ["show me a picture of a golden retriever puppy", "a golden retriever puppy"],
    ["could you illustrate a cat astronaut floating in space", "illustration of a cat astronaut floating in space"],
    ["create a scene of a medieval market at dusk", "a scene of a medieval market at dusk"],
    ["draw a cat sitting on a table", "drawing of a cat sitting on a table"],
    ["paint a sunset on canvas", "painting of a sunset on canvas"],
    ["generate an image of a programmer writing code at night", "a programmer writing code at night"],
    ["make a desktop background of misty pine forests", "a desktop background of misty pine forests"],
    ["create a logo.", "a logo"],
  ])("recognizes %j", (text, prompt) => {
    expect(detectImageIntent(text)).toEqual({ isImageRequest: true, imagePrompt: prompt });
  });

  it.each([
    "draw a bar chart of monthly sales",
    "create a diagram of the auth flow",
    "write python code to generate an image",
    "make a graph comparing GDP across countries",
    "draw a flowchart for the checkout process",
    "generate an SVG of a star",
    "create an HTML page with a picture gallery",
    "generate an icon component in React",
    "draw a conclusion from these results",
    "let's draw up a plan for the launch",
    "don't make a scene",
    "paint a picture of what life was like in 1920s Paris",
    "how do I draw a cat?",
    "make a table of image formats",
    "generate a caption for this image",
    "describe this image",
    "create a plot of sin(x)",
    "sketch out a plan for the migration",
    "illustrate how TCP handshakes work",
    "render this markdown",
    "create a new project",
    "generate a prompt for an image of a cat",
    "what is the best picture editing app?",
    "draw ascii art of a cat",
    "make a pie chart of my expenses",
    "create an image upload form",
    "create a background job that syncs users",
    "make a photo sharing app",
    "create an icon button",
    "give me some background on the French Revolution",
    "give me the big picture",
    "make a photo sharing app with a logo",
    "create a logo component",
    "Summarize this memo for me. We repainted the lobby last week. Paint the fence white. The budget is fine.",
  ])("ignores %j", (text) => {
    expect(detectImageIntent(text)).toEqual({ isImageRequest: false, imagePrompt: "" });
  });
});

describe("verifySafetensorsHeader", () => {
  it.each([
    ["valid file", safetensors(), true],
    ["HTML error page", Buffer.from("<!DOCTYPE html><html><body>Not found</body></html>"), false],
    ["too short", Buffer.from("12345678{}"), false],
    ["header longer than file", Buffer.concat([Buffer.from([0xff, 0xff, 0, 0, 0, 0, 0, 0]), Buffer.from("{".padEnd(20))]), false],
    ["header of 2 bytes", Buffer.concat([Buffer.from([2, 0, 0, 0, 0, 0, 0, 0]), Buffer.from("{}"), Buffer.alloc(8)]), false],
    ["not JSON after length", Buffer.concat([Buffer.from([4, 0, 0, 0, 0, 0, 0, 0]), Buffer.from("abcd"), Buffer.alloc(8)]), false],
  ] as const)("%s", async (_label, bytes, valid) => {
    const paths = await tempPaths();
    const file = join(paths.dataDir, "m.safetensors");
    await writeFile(file, bytes);
    expect(await verifySafetensorsHeader(file)).toBe(valid);
  });

  it("rejects a missing file", async () => {
    expect(await verifySafetensorsHeader(join(tmpdir(), "nope-cloudless.safetensors"))).toBe(false);
  });
});

describe("ImageRuntime", () => {
  it("lists the catalog with exact sizes and pinned HF commits + SHA-256 digests", () => {
    const sizes = new Map(IMAGE_MODEL_CATALOG.map((m) => [m.id, m.sizeBytes]));
    expect(sizes.get("sd-turbo")).toBe(5214561328);
    expect(sizes.get("sdxl-turbo")).toBe(6938081905);
    for (const model of IMAGE_MODEL_CATALOG) {
      for (const file of model.files) {
        expect(file.hfRevision).toMatch(/^[a-f0-9]{40}$/);
        expect(file.sha256).toMatch(/^[a-f0-9]{64}$/);
        expect(file.downloadUrl).toContain(`/resolve/${file.hfRevision}/`);
      }
    }
  });

  it("recommends the newer studio with 16 GB+ and room, Swift otherwise", async () => {
    const paths = await tempPaths();
    expect(new ImageRuntime(paths, hardware(16)).getRecommendedModel().id).toBe("z-image-turbo");
    expect(new ImageRuntime(paths, hardware(8)).getRecommendedModel().id).toBe("sd-turbo");
    expect(new ImageRuntime(paths, hardware(32, 10)).getRecommendedModel().id).toBe("sd-turbo");
  });

  it("validates image ids before touching the disk", async () => {
    const paths = await tempPaths();
    const runtime = new ImageRuntime(paths, hardware(16));
    const id = "6f1c2f9e-7c55-4a8e-9f60-0d7c0f6b9b1a";
    await writeFile(join(paths.imagesDir, `${id}.png`), "x");
    expect(runtime.getImagePath(id)).toBe(join(paths.imagesDir, `${id}.png`));
    for (const bad of ["../cloudless", "..", "a/b", "", "x.png", "%2e%2e", `${id}\u0000`]) {
      expect(runtime.getImagePath(bad)).toBeNull();
    }
    expect(runtime.getImagePath("0a6f1c2f-0000-4000-8000-000000000000")).toBeNull();
    await runtime.deleteImageFile(id);
    expect(runtime.getImagePath(id)).toBeNull();
  });

  it("drops corrupt models and HTML partials on scan, keeps a valid partial", async () => {
    const paths = await tempPaths();
    await writeFile(join(paths.imageModelsDir, "sd_turbo.safetensors"), "<html>oops</html>");
    await writeFile(join(paths.imageModelsDir, "sd_xl_turbo_1.0_fp16.safetensors.part"), safetensors().subarray(0, 40));
    const runtime = new ImageRuntime(paths, hardware(16));
    await runtime.initialize();
    const files = await readdir(paths.imageModelsDir);
    expect(files).toEqual(["sd_xl_turbo_1.0_fp16.safetensors.part"]);
    const clear = runtime.getModels().find((m) => m.definition.id === "sdxl-turbo")!;
    expect(clear.status).toBe("not_installed");
    expect(clear.downloadedBytes).toBe(40);

    await writeFile(join(paths.imageModelsDir, "sd_xl_turbo_1.0_fp16.safetensors.part"), "<!DOCTYPE html>");
    await runtime.initialize();
    expect(await readdir(paths.imageModelsDir)).toEqual([]);
  });
});

describe("sd.cpp release assets", () => {
  const names = [
    "cudart-sd-bin-win-cu12-x64.zip",
    "sd-master-b3319c0-bin-Darwin-macOS-26.7.2-arm64.zip",
    "sd-master-b3319c0-bin-Linux-Ubuntu-24.04-x86_64-rocm-10.1.0.zip",
    "sd-master-b3319c0-bin-Linux-Ubuntu-26.04-x86_64-vulkan.zip",
    "sd-master-b3319c0-bin-Linux-Ubuntu-26.04-x86_64.zip",
    "sd-master-b3319c0-bin-win-cpu-x64.zip",
    "sd-master-b3319c0-bin-win-cuda12-x64.zip",
    "sd-master-b3319c0-bin-win-rocm-10.1.0-x64.zip",
    "sd-master-b3319c0-bin-win-vulkan-x64.zip",
  ];
  const pick = (platform: NodeJS.Platform, arch: string, gpu: HardwareProfile["gpuAcceleration"]) => {
    const choice = sdReleaseAssetPatterns(platform, arch, gpu);
    for (const pattern of choice?.patterns ?? []) {
      const found = names.find((name) => pattern.test(name));
      if (found) return found;
    }
    return null;
  };
  it("matches exactly one plain build per platform", () => {
    expect(pick("darwin", "arm64", "metal")).toBe("sd-master-b3319c0-bin-Darwin-macOS-26.7.2-arm64.zip");
    expect(pick("linux", "x64", "cpu")).toBe("sd-master-b3319c0-bin-Linux-Ubuntu-26.04-x86_64.zip");
    expect(pick("win32", "x64", "vulkan")).toBe("sd-master-b3319c0-bin-win-vulkan-x64.zip");
    expect(pick("win32", "x64", "cpu")).toBe("sd-master-b3319c0-bin-win-cpu-x64.zip");
    expect(pick("darwin", "x64", "cpu")).toBeNull();
  });

  it.runIf(process.env.CLOUDLESS_LIVE_TESTS === "1")("finds a live release for this machine", async () => {
    const asset = await resolveSdReleaseAsset({ gpuAcceleration: "metal" });
    expect(asset.url).toMatch(/^https:\/\/github\.com\/leejet\/stable-diffusion\.cpp\/releases\/download\//);
    const head = await fetch(asset.url, { method: "HEAD", redirect: "follow" });
    expect(head.ok).toBe(true);
  });
});

/* ------------------------------------------------------------------------ */

function chatModel(id: string, localPath: string | null, extra: Partial<ModelState> = {}): ModelState {
  return {
    definition: { id, displayName: id, hfFile: `${id}.gguf` } as ModelState["definition"],
    recommended: false,
    recommendedRole: null,
    status: localPath ? "installed" : "not_installed",
    downloadedBytes: 0,
    totalBytes: 0,
    progress: 0,
    speedBytesPerSec: 0,
    etaSeconds: null,
    error: null,
    isActive: false,
    isLoading: false,
    localPath,
    ...extra,
  };
}

class FakeModelManager extends EventEmitter {
  deleted: string[] = [];
  initCalls = 0;
  constructor(public models: ModelState[]) {
    super();
  }
  async initialize() {
    this.initCalls += 1;
  }
  getModels() {
    return this.models.map((m) => ({ ...m }));
  }
  getModel(id: string) {
    return this.getModels().find((m) => m.definition.id === id);
  }
  getInstalledModels() {
    return this.getModels().filter((m) => m.status === "installed");
  }
  async deleteModel(id: string) {
    const model = this.models.find((m) => m.definition.id === id)!;
    await rm(model.localPath!, { force: true });
    model.status = "not_installed";
    model.localPath = null;
    this.deleted.push(id);
  }
}

class FakeImageRuntime extends EventEmitter {
  models: ImageModelState[] = [];
  inFlight = new Set<string>();
  async initialize() {}
  getModels() {
    return this.models;
  }
  getInFlightImageIds() {
    return this.inFlight;
  }
  async deleteModel() {}
}

async function aged(file: string, days: number) {
  const when = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  await utimes(file, when, when);
}

describe("StorageManager", () => {
  it("smart budget stays between 12 and 160 GB", () => {
    expect(smartBudgetGB(10, 1)).toBe(12);
    expect(smartBudgetGB(100, 10)).toBe(35);
    expect(smartBudgetGB(1000, 10)).toBe(160);
  });

  it("persists last-used times atomically", async () => {
    const paths = await tempPaths();
    const manager = new StorageManager(paths, hardware(16), { modelManager: new FakeModelManager([]) as unknown as IModelManager });
    await manager.initialize();
    manager.recordModelUsed("sd-turbo");
    await manager.flush();
    const reloaded = new StorageManager(paths, hardware(16), { modelManager: new FakeModelManager([]) as unknown as IModelManager });
    await reloaded.initialize();
    expect(reloaded.getLastUsedAt("sd-turbo")).toBeGreaterThan(0);
    expect((await readdir(paths.dataDir)).filter((n) => n.endsWith(".tmp"))).toEqual([]);

    await writeFile(join(paths.dataDir, "storage-meta.json"), "{not json");
    const corrupt = new StorageManager(paths, hardware(16), { modelManager: new FakeModelManager([]) as unknown as IModelManager });
    await expect(corrupt.initialize()).resolves.toBeUndefined();
    expect(corrupt.getLastUsedAt("sd-turbo")).toBeNull();
  });

  it("counts the image engine once, although its folder sits inside the engines folder", async () => {
    const paths = await tempPaths();
    await writeFile(join(paths.runtimeDir, "llama-server"), Buffer.alloc(700));
    await writeFile(join(paths.sdRuntimeDir, "sd-cli"), Buffer.alloc(300));
    await writeFile(join(paths.logsDir, "llama-server.log"), Buffer.alloc(50));
    await writeFile(paths.dbPath, Buffer.alloc(40));
    const manager = new StorageManager(paths, hardware(16), { modelManager: new FakeModelManager([]) as unknown as IModelManager });
    await manager.initialize();
    const summary = await manager.getSummary({ budgetGB: 20 });
    expect(summary.enginesBytes).toBe(1000);
    expect(summary.cacheAndLogsBytes).toBe(50);
    expect(summary.totalUsedBytes).toBe(1000 + 50 + 40);
  });

  it("measures each category and runs gentle hygiene", async () => {
    const paths = await tempPaths();
    const chatA = join(paths.modelsDir, "a.gguf");
    await writeFile(chatA, Buffer.alloc(1000));
    await writeFile(join(paths.modelsDir, "old.gguf.part"), Buffer.alloc(300));
    await aged(join(paths.modelsDir, "old.gguf.part"), 8);
    await writeFile(join(paths.modelsDir, "fresh.gguf.part"), Buffer.alloc(200));
    await writeFile(join(paths.modelsDir, "busy.gguf.part"), Buffer.alloc(100));
    await aged(join(paths.modelsDir, "busy.gguf.part"), 30);
    await writeFile(join(paths.logsDir, "llama-server.log"), Buffer.alloc(50));
    await writeFile(join(paths.logsDir, "llama-server.log.1"), Buffer.alloc(70));
    await writeFile(paths.dbPath, Buffer.alloc(40));
    await writeFile(`${paths.dbPath}-wal`, Buffer.alloc(10));
    const kept = "11111111-1111-4111-8111-111111111111";
    const orphan = "22222222-2222-4222-8222-222222222222";
    const fresh = "33333333-3333-4333-8333-333333333333";
    const inflight = "44444444-4444-4444-8444-444444444444";
    for (const id of [kept, orphan, fresh, inflight]) await writeFile(join(paths.imagesDir, `${id}.png`), Buffer.alloc(25));
    for (const id of [kept, orphan, inflight]) await aged(join(paths.imagesDir, `${id}.png`), 1);
    await mkdir(join(paths.sdRuntimeDir, ".staging-123"), { recursive: true });
    await writeFile(join(paths.sdRuntimeDir, ".staging-123", "junk"), Buffer.alloc(5));
    await aged(join(paths.sdRuntimeDir, ".staging-123"), 2);

    const models = new FakeModelManager([
      chatModel("a", chatA, { isActive: true }),
      chatModel("busy", null, { status: "downloading" }),
      // A paused download of a model still in the catalog: its fresh partial is kept for Resume.
      chatModel("fresh", null, { downloadedBytes: 200 }),
    ]);
    const images = new FakeImageRuntime();
    images.inFlight.add(inflight);
    let checkpoints = 0;
    const manager = new StorageManager(paths, hardware(16), {
      modelManager: models as unknown as IModelManager,
      imageRuntime: images as unknown as IImageRuntime,
      checkpointWal: () => {
        checkpoints += 1;
      },
    });
    await manager.initialize();

    const before = await manager.getSummary({ budgetGB: 20 });
    expect(before.modelsBytes).toBe(1000);
    expect(before.generatedImagesBytes).toBe(100);
    expect(before.reclaimableBytes).toBe(300 + 70);
    expect(before.budgetBytes).toBe(20 * GB);
    expect(before.items.find((i) => i.id === "a")).toMatchObject({ kind: "chat_model", bytes: 1000, deletable: false });
    expect(before.items.find((i) => i.id === "database")?.bytes).toBe(50);
    expect(before.totalUsedBytes).toBe(
      before.modelsBytes + before.imageModelsBytes + before.generatedImagesBytes + before.cacheAndLogsBytes + 50,
    );

    const events: unknown[] = [];
    manager.on("storage_update", (summary) => events.push(summary));
    const result = await manager.runHygiene({ referencedImageIds: new Set([kept]) });
    const left = (await readdir(paths.modelsDir)).sort();
    expect(left).toEqual(["a.gguf", "busy.gguf.part", "fresh.gguf.part"]);
    expect(await readdir(paths.logsDir)).toEqual(["llama-server.log"]);
    expect((await readdir(paths.imagesDir)).sort()).toEqual([`${kept}.png`, `${fresh}.png`, `${inflight}.png`].sort());
    expect(await readdir(paths.sdRuntimeDir)).toEqual([]);
    expect(result.freedBytes).toBe(300 + 70 + 25 + 5);
    expect(result.evictedModelIds).toEqual([]);
    expect(checkpoints).toBe(1);
    expect(models.initCalls).toBe(1);
    expect(events).toHaveLength(1);
    expect(result.summary.lastCleanedAt).toBeGreaterThan(0);

    // Aggressive: every idle partial goes, the one being written stays.
    await manager.runHygiene({ aggressive: true, budgetGB: 20 });
    expect((await readdir(paths.modelsDir)).sort()).toEqual(["a.gguf", "busy.gguf.part"]);
  });

  it("drops partials no model owns and stray resume notes at once, keeps a resumable one", async () => {
    const paths = await tempPaths();
    // A catalog update renamed this file, so no model can resume it: it goes now, not in a week.
    await writeFile(join(paths.modelsDir, "renamed-old.gguf.part"), Buffer.alloc(400));
    await writeFile(join(paths.modelsDir, "renamed-old.gguf.part.json"), "{}");
    // A paused or failed download of a current model keeps its partial and its resume note.
    await writeFile(join(paths.modelsDir, "paused.gguf.part"), Buffer.alloc(300));
    await writeFile(join(paths.modelsDir, "paused.gguf.part.json"), "{}");
    // A resume note whose partial is already gone.
    await writeFile(join(paths.modelsDir, "gone.gguf.part.json"), "{}");
    // The download being written right now: its note may land before its first byte.
    await writeFile(join(paths.modelsDir, "busy.gguf.part.json"), "{}");

    const models = new FakeModelManager([
      chatModel("paused", null, { downloadedBytes: 300 }),
      chatModel("busy", null, { status: "downloading" }),
    ]);
    const manager = new StorageManager(paths, hardware(16), { modelManager: models as unknown as IModelManager });
    await manager.initialize();
    const before = await manager.getSummary({ budgetGB: 20 });
    expect(before.reclaimableBytes).toBe(400);

    const result = await manager.runHygiene({});
    expect((await readdir(paths.modelsDir)).sort()).toEqual(["busy.gguf.part.json", "paused.gguf.part", "paused.gguf.part.json"]);
    expect(result.freedBytes).toBe(400 + 2 + 2);
  });

  it("keeps a paused download's partial when Resume is pressed while a full cleanup is running", async () => {
    const paths = await tempPaths();
    const part = join(paths.modelsDir, "paused.gguf.part");
    await writeFile(part, Buffer.alloc(300));
    await writeFile(`${part}.json`, "{}");
    const paused = chatModel("paused", null, { downloadedBytes: 300 });
    const models = new FakeModelManager([paused]);
    let resumeOnNextLook = false;
    // The real manager marks a download as running the moment Resume is pressed, before any
    // file work. Here that happens just after cleanup has taken its first look at what is running.
    const active = new Set<string>();
    Object.assign(models, {
      getActivePartPaths: () => {
        const now = new Set(active);
        if (resumeOnNextLook) {
          resumeOnNextLook = false;
          queueMicrotask(() => {
            paused.status = "downloading";
            active.add(part);
          });
        }
        return now;
      },
    });
    const manager = new StorageManager(paths, hardware(16), { modelManager: models as unknown as IModelManager });
    await manager.initialize();

    resumeOnNextLook = true;
    await manager.runHygiene({ aggressive: true, budgetGB: 20 });
    // The resumed download is writing to this file now, so neither it nor its resume note may go.
    expect((await readdir(paths.modelsDir)).sort()).toEqual(["paused.gguf.part", "paused.gguf.part.json"]);
  });

  it("evicts least-recently-used models over budget, never the active or last chat model", async () => {
    const paths = await tempPaths();
    const files: Record<string, string> = {};
    for (const id of ["active", "old", "mid", "new"]) {
      files[id] = join(paths.modelsDir, `${id}.gguf`);
      await writeFile(files[id]!, Buffer.alloc(1024));
    }
    const models = new FakeModelManager([
      chatModel("active", files.active!, { isActive: true }),
      chatModel("old", files.old!),
      chatModel("mid", files.mid!),
      chatModel("new", files.new!),
    ]);
    const manager = new StorageManager(paths, hardware(16), { modelManager: models as unknown as IModelManager });
    await manager.initialize();
    manager.recordModelUsed("mid");
    await new Promise((r) => setTimeout(r, 5));
    manager.recordModelUsed("new");
    await aged(files.old!, 10);

    // Not aggressive: nothing evicted even though over budget.
    await manager.runHygiene({ budgetGB: 1e-9, autoCleanupEnabled: true });
    expect(models.deleted).toEqual([]);
    // Auto-cleanup off, or never set: nothing evicted.
    await manager.runHygiene({ aggressive: true, budgetGB: 1e-9, autoCleanupEnabled: false });
    await manager.runHygiene({ aggressive: true, budgetGB: 1e-9 });
    expect(models.deleted).toEqual([]);
    // A usage report above 2 TB must still honor the UI's Unlimited choice.
    const summary = await manager.getSummary({ budgetGB: 2000 });
    const oversized = vi.spyOn(manager, "getSummary").mockResolvedValue({
      ...summary, totalUsedBytes: summary.budgetBytes + 1024,
    });
    try {
      await manager.runHygiene({ aggressive: true, budgetGB: 2000, autoCleanupEnabled: true });
      expect(models.deleted).toEqual([]);
    } finally { oversized.mockRestore(); }
    // Saved settings turn it on; protected ids survive.
    manager.setSettingsProvider(() => ({ autoCleanupEnabled: true, budgetGB: 1e-9 }));
    const result = await manager.runHygiene({ aggressive: true, protectedModelIds: new Set(["mid"]) });
    expect(result.evictedModelIds).toEqual(["old", "new"]);
    expect(result.summary.autoCleanupEnabled).toBe(true);
    expect(models.getInstalledModels().map((m) => m.definition.id).sort()).toEqual(["active", "mid"]);

    // With only one idle model left besides the active one, the active one still counts.
    const solo = new FakeModelManager([chatModel("only", files.mid!)]);
    const soloManager = new StorageManager(paths, hardware(16), { modelManager: solo as unknown as IModelManager });
    await soloManager.initialize();
    await soloManager.runHygiene({ aggressive: true, budgetGB: 1e-9, autoCleanupEnabled: true });
    expect(solo.deleted).toEqual([]);
  });

  it("approves downloads that fit and refuses impossible ones", async () => {
    const paths = await tempPaths();
    const manager = new StorageManager(paths, hardware(16), { modelManager: new FakeModelManager([]) as unknown as IModelManager });
    await manager.initialize();
    expect(await manager.ensureSpaceForDownload(1024)).toEqual({ ok: true, freedBytes: 0 });
    const huge = await manager.ensureSpaceForDownload(1024 ** 5 * 50);
    expect(huge.ok).toBe(false);
    expect(huge.message).toMatch(/needs/);
  });

  it("keeps installed models when removing them would still leave a download over the limit", async () => {
    const paths = await tempPaths();
    const active = join(paths.modelsDir, "active.gguf");
    const idle = join(paths.modelsDir, "idle.gguf");
    await writeFile(active, Buffer.alloc(1024));
    await writeFile(idle, Buffer.alloc(1024));
    const models = new FakeModelManager([chatModel("active", active, { isActive: true }), chatModel("idle", idle)]);
    const manager = new StorageManager(paths, hardware(16), { modelManager: models as unknown as IModelManager });
    await manager.initialize();
    // A 4 KB limit with 2 KB in use. Removing the idle 1 KB model cannot make room for 1 MB.
    const refused = await manager.ensureSpaceForDownload(1024 ** 2, { budgetGB: 4096 / 1024 ** 3, autoCleanupEnabled: true });
    expect(refused.ok).toBe(false);
    expect(refused.message).toMatch(/storage limit/);
    expect(models.deleted).toEqual([]);
  });

  it.each([
    // Removing the idle model lowers the Automatic limit from 30 GB to 24 GB, so 20 GB kept + 5 GB still does not fit.
    [5, false, []],
    // 20 GB kept + 3 GB fits under 24 GB, so the idle model goes and the download is let in.
    [3, true, ["idle"]],
  ])("under the Automatic limit a %i GB download removes a model only when that makes it fit", async (requestGB, ok, deleted) => {
    const paths = await tempPaths();
    const sizes: Record<string, number> = { active: 20 * GB, idle: 8 * GB };
    const files: Record<string, string> = {};
    for (const [id, bytes] of Object.entries(sizes)) {
      files[id] = join(paths.modelsDir, `${id}.gguf`);
      // Sparse: the file reports its full size without using disk space.
      const handle = await open(files[id]!, "w");
      await handle.truncate(bytes);
      await handle.close();
    }
    const models = new FakeModelManager([chatModel("active", files.active!, { isActive: true }), chatModel("idle", files.idle!)]);
    const manager = new StorageManager(paths, hardware(16), { modelManager: models as unknown as IModelManager });
    await manager.initialize();
    const base = await manager.getSummary();
    // 8 GB free to begin with. A removed model's bytes return to free space, and the Automatic limit follows both.
    const spy = vi.spyOn(manager, "getSummary").mockImplementation(async () => {
      const used = models.getInstalledModels().reduce((total, model) => total + sizes[model.definition.id]!, 0);
      const free = 8 * GB + (28 * GB - used);
      const budgetGB = smartBudgetGB(free / GB, used / GB);
      return { ...base, totalUsedBytes: used, freeDiskBytes: free, budgetGB, budgetBytes: budgetGB * GB };
    });
    try {
      const result = await manager.ensureSpaceForDownload(requestGB * GB, { autoCleanupEnabled: true });
      expect(result.ok).toBe(ok);
      expect(models.deleted).toEqual(deleted);
    } finally {
      spy.mockRestore();
    }
  });

  it("keeps installed models when the disk would still be too full for the download", async () => {
    const paths = await tempPaths();
    const active = join(paths.modelsDir, "active.gguf");
    const idle = join(paths.modelsDir, "idle.gguf");
    await writeFile(active, Buffer.alloc(1024 ** 2));
    await writeFile(idle, Buffer.alloc(1024 ** 2));
    const models = new FakeModelManager([chatModel("active", active, { isActive: true }), chatModel("idle", idle)]);
    const manager = new StorageManager(paths, hardware(16), { modelManager: models as unknown as IModelManager });
    await manager.initialize();
    await manager.runHygiene();
    const { totalUsedBytes, freeDiskBytes } = await manager.getSummary();
    expect(freeDiskBytes).toBeGreaterThan(2 * GB);
    // The download would leave 1 GB free, not the 4 GB kept for the system, whichever models go.
    const request = freeDiskBytes - GB;
    // Half a megabyte over the limit, so removing the idle 1 MB model would satisfy the limit alone.
    const budgetGB = (totalUsedBytes + request - 512 * 1024) / GB;
    const refused = await manager.ensureSpaceForDownload(request, { budgetGB, autoCleanupEnabled: true });
    expect(refused.ok).toBe(false);
    expect(refused.message).toMatch(/kept free for your system/);
    expect(models.deleted).toEqual([]);
  });

  it("counts a model's vision projector and MLX copy as space its removal frees", async () => {
    const paths = await tempPaths();
    const definition = MODEL_CATALOG.find((model) => model.mmproj && getMlxRepoForModel(model.id))!;
    const active = join(paths.modelsDir, "active.gguf");
    const weights = join(paths.modelsDir, definition.hfFile);
    const projector = join(paths.modelsDir, getMmprojLocalFileName(definition)!);
    const mlxRepoDir = join(paths.dataDir, "mlx-cache", "hub", `models--${getMlxRepoForModel(definition.id)!.replace(/\//g, "--")}`);
    await mkdir(join(mlxRepoDir, "blobs"), { recursive: true });
    await writeFile(active, Buffer.alloc(1024));
    await writeFile(weights, Buffer.alloc(1024));
    await writeFile(projector, Buffer.alloc(2 * 1024));
    await writeFile(join(mlxRepoDir, "blobs", "weights"), Buffer.alloc(3 * 1024));
    // Like the real model manager, deleting a model also removes its projector and MLX copy.
    class WholeModelManager extends FakeModelManager {
      override async deleteModel(id: string) {
        await super.deleteModel(id);
        await rm(projector, { force: true });
        await rm(mlxRepoDir, { recursive: true, force: true });
      }
    }
    const models = new WholeModelManager([
      chatModel("active", active, { isActive: true }),
      chatModel(definition.id, weights, { definition }),
    ]);
    const manager = new StorageManager(paths, hardware(16), { modelManager: models as unknown as IModelManager });
    await manager.initialize();
    await manager.runHygiene();
    const { totalUsedBytes } = await manager.getSummary();
    // 5 KB over the limit: more than the 1 KB weights or the 3 KB weights and projector, less than all 6 KB.
    const budgetGB = (totalUsedBytes + 1024 ** 2 - 5 * 1024) / GB;
    const approved = await manager.ensureSpaceForDownload(1024 ** 2, { budgetGB, autoCleanupEnabled: true });
    expect(models.deleted).toEqual([definition.id]);
    expect(approved.ok).toBe(true);
  });

  it("clears an MLX copy that the pinned mlx-lm cannot load, and keeps the copies it can", async () => {
    const paths = await tempPaths();
    const hubDir = join(paths.dataDir, "mlx-cache", "hub");
    const mlxDirOf = (id: string) => join(hubDir, `models--${getMlxRepoForModel(id)!.replace(/\//g, "--")}`);
    const unloadable = [...MLX_UNLOADABLE_MODEL_IDS][0]!;
    const models: ModelState[] = [];
    for (const id of [unloadable, "qwen3.5-9b"]) {
      const weights = join(paths.modelsDir, `${id}.gguf`);
      await writeFile(weights, Buffer.alloc(1024));
      await mkdir(join(mlxDirOf(id), "blobs"), { recursive: true });
      await writeFile(join(mlxDirOf(id), "blobs", "weights"), Buffer.alloc(3 * 1024));
      models.push(chatModel(id, weights));
    }
    // A copy no installed model owns.
    const orphan = join(hubDir, "models--mlx-community--removed-model-4bit");
    await mkdir(join(orphan, "blobs"), { recursive: true });
    await writeFile(join(orphan, "blobs", "weights"), Buffer.alloc(1024));
    const manager = new StorageManager(paths, hardware(16), {
      modelManager: new FakeModelManager(models) as unknown as IModelManager,
    });
    await manager.initialize();
    const left = async () => (await readdir(hubDir)).sort();
    const names = (...dirs: string[]) => dirs.map((dir) => dir.slice(hubDir.length + 1)).sort();
    // An everyday tidy removes the copy nothing can run, and no model. The copy no model owns waits for a deep clean.
    const tidied = await manager.runHygiene();
    expect(await left()).toEqual(names(orphan, mlxDirOf("qwen3.5-9b")));
    expect(tidied.freedBytes).toBeGreaterThanOrEqual(3 * 1024);
    expect(tidied.evictedModelIds).toEqual([]);
    const cleaned = await manager.runHygiene({ aggressive: true });
    expect(await left()).toEqual(names(mlxDirOf("qwen3.5-9b")));
    expect(cleaned.freedBytes).toBeGreaterThanOrEqual(1024);
    expect(cleaned.evictedModelIds).toEqual([]);
  });

  it("clears an MLX copy the pinned mlx-lm cannot load in an everyday tidy, so it stops counting against the limit", async () => {
    const paths = await tempPaths();
    const hubDir = join(paths.dataDir, "mlx-cache", "hub");
    const mlxDirOf = (id: string) => join(hubDir, `models--${getMlxRepoForModel(id)!.replace(/\//g, "--")}`);
    const unloadable = [...MLX_UNLOADABLE_MODEL_IDS][0]!;
    // Sparse: the file reports its full size without using disk space.
    const sized = async (file: string, bytes: number) => {
      const handle = await open(file, "w");
      await handle.truncate(bytes);
      await handle.close();
    };
    const weights = join(paths.modelsDir, `${unloadable}.gguf`);
    const active = join(paths.modelsDir, "active.gguf");
    await sized(weights, 15.5 * GB);
    await sized(active, 2 * GB);
    for (const id of [unloadable, "qwen3.5-9b"]) await mkdir(join(mlxDirOf(id), "blobs"), { recursive: true });
    await sized(join(mlxDirOf(unloadable), "blobs", "weights"), 17 * GB);
    await writeFile(join(mlxDirOf("qwen3.5-9b"), "blobs", "weights"), Buffer.alloc(1024));
    const models = new FakeModelManager([
      chatModel(unloadable, weights),
      chatModel("active", active, { isActive: true }),
      chatModel("qwen3.5-9b", join(paths.modelsDir, "qwen3.5-9b.gguf")),
    ]);
    const manager = new StorageManager(paths, hardware(16), { modelManager: models as unknown as IModelManager });
    await manager.initialize();
    // The startup and six-hourly tidy, and the Clean up button, all run this.
    const tidy = await manager.runHygiene();
    expect(await readdir(hubDir)).toEqual([mlxDirOf("qwen3.5-9b").slice(hubDir.length + 1)]);
    expect(tidy.freedBytes).toBeGreaterThanOrEqual(17 * GB);
    // 34.5 GB was in use with the copy and 17.5 GB without it. Under a 35 GB limit a 1 GB download
    // fits only with the copy gone, and no model is removed for it.
    const download = await manager.ensureSpaceForDownload(GB, { budgetGB: 35, autoCleanupEnabled: false });
    expect(download.ok).toBe(true);
    expect(models.deleted).toEqual([]);
  });

  it("serializes concurrent download admissions so combined reservations cannot exceed the budget", async () => {
    const paths = await tempPaths();
    const manager = new StorageManager(paths, hardware(16, 500), { modelManager: new FakeModelManager([]) as unknown as IModelManager });
    await manager.initialize();
    // Simulate 9 GiB already used under a 15 GiB budget: one 4 GiB download fits (13 <= 15), two do not (17 > 15).
    const baseSummary = await manager.getSummary({ budgetGB: 15 });
    const spy = vi.spyOn(manager, "getSummary").mockImplementation(async () => ({
      ...baseSummary,
      totalUsedBytes: 9 * GB,
      budgetGB: 15,
      budgetBytes: 15 * GB,
    }));
    try {
      const [first, second] = await Promise.all([
        manager.ensureSpaceForDownload(4 * GB, { budgetGB: 15, reservationId: "dl-a" }),
        manager.ensureSpaceForDownload(4 * GB, { budgetGB: 15, reservationId: "dl-b" }),
      ]);
      expect([first.ok, second.ok].sort()).toEqual([false, true]);
      manager.releaseDownloadBytes("dl-a");
      manager.releaseDownloadBytes("dl-b");
      // Once released, another 4 GiB admission succeeds.
      expect((await manager.ensureSpaceForDownload(4 * GB, { budgetGB: 15, reservationId: "dl-c" })).ok).toBe(true);
      manager.releaseDownloadBytes("dl-c");
    } finally {
      spy.mockRestore();
    }
  });

  it("reconciles live MLX cache reservations so growing disk usage is never double-counted", async () => {
    const paths = await tempPaths();
    const manager = new StorageManager(paths, hardware(16, 500), { modelManager: new FakeModelManager([]) as unknown as IModelManager });
    await manager.initialize();
    const baseSummary = await manager.getSummary({ budgetGB: 15 });
    let mlxWrittenBytes = 0;
    const spy = vi.spyOn(manager, "getSummary").mockImplementation(async () => ({
      ...baseSummary,
      totalUsedBytes: 9 * GB + mlxWrittenBytes,
      budgetGB: 15,
      budgetBytes: 15 * GB,
    }));
    try {
      // Reserve 4 GiB for MLX warm-up on top of 9 GiB used (13 GiB total <= 15 GiB).
      const mlx = await manager.ensureSpaceForDownload(4 * GB, { budgetGB: 15, reservationId: "mlx:test" });
      expect(mlx.ok).toBe(true);
      manager.setReservationReconciler("mlx:test", () => Math.max(0, 4 * GB - mlxWrittenBytes));
      // Simulate MLX writing 3 GiB to cache on disk; remaining uncached is 1 GiB (9 + 3 on disk + 1 reserved = 13 GiB).
      mlxWrittenBytes = 3 * GB;
      // A 2 GiB concurrent download fits the 15 GiB limit exactly (13 + 2 = 15) with zero eviction!
      const other = await manager.ensureSpaceForDownload(2 * GB, { budgetGB: 15, reservationId: "gguf:other" });
      expect(other.ok).toBe(true);
      manager.releaseDownloadBytes("mlx:test");
      manager.releaseDownloadBytes("gguf:other");
    } finally {
      spy.mockRestore();
    }
  });

  it("does not resurrect a released reservation when an async reconciler finishes late", async () => {
    const paths = await tempPaths();
    const manager = new StorageManager(paths, hardware(16, 500), { modelManager: new FakeModelManager([]) as unknown as IModelManager });
    await manager.initialize();
    const baseSummary = await manager.getSummary({ budgetGB: 15 });
    const spy = vi.spyOn(manager, "getSummary").mockImplementation(async () => ({
      ...baseSummary,
      totalUsedBytes: 10 * GB,
      budgetGB: 15,
      budgetBytes: 15 * GB,
    }));
    try {
      expect((await manager.ensureSpaceForDownload(4 * GB, { budgetGB: 15, reservationId: "mlx:racy" })).ok).toBe(true);
      let resolveMeasure!: (value: number) => void;
      const measurePromise = new Promise<number>((resolve) => {
        resolveMeasure = resolve;
      });
      manager.setReservationReconciler("mlx:racy", () => measurePromise);

      // Start a second admission that awaits our reconciler, then release "mlx:racy" while it is in flight.
      const pendingAdmission = manager.ensureSpaceForDownload(4 * GB, { budgetGB: 15, reservationId: "gguf:next" });
      await new Promise((resolve) => setTimeout(resolve, 10));
      manager.releaseDownloadBytes("mlx:racy");
      resolveMeasure(4 * GB);

      // Since "mlx:racy" was released, 10 + 4 = 14 GiB <= 15 GiB must succeed and "mlx:racy" must NOT come back.
      expect((await pendingAdmission).ok).toBe(true);
      manager.releaseDownloadBytes("gguf:next");
    } finally {
      spy.mockRestore();
    }
  });

  it.each([
    ["416 Range Not Satisfiable", () => new Response(null, { status: 416 })],
    ["mismatched 206 Content-Range", () => new Response("bad", { status: 206, headers: { "content-range": "bytes 0-2/100" } })],
    ["200 ignoring Range", () => new Response("full-stream", { status: 200 })],
  ])("re-checks full image size against the storage budget when a valid partial restarts (%s)", async (_label, makeResponse) => {
    const paths = await tempPaths();
    const storage = new StorageManager(paths, hardware(16, 500), { modelManager: new FakeModelManager([]) as unknown as IModelManager });
    await storage.initialize();
    storage.setSettingsProvider(() => ({ budgetGB: 15, autoCleanupEnabled: false }));
    const runtime = new ImageRuntime(paths, hardware(16, 500), { storageManager: storage });
    const model = IMAGE_MODEL_CATALOG[0]!; // sd-turbo (~4.86 GiB)
    const partPath = join(paths.imageModelsDir, `${model.files[0]!.localName}.part`);

    // Seed a 3 GiB sparse partial file with a valid safetensors header (>2 byte header length + '{') so initialize() retains it.
    const { open } = await import("node:fs/promises");
    const fh = await open(partPath, "w");
    const headerJson = '{"__metadata__":{}}';
    const headerPrefix = Buffer.alloc(8 + headerJson.length);
    headerPrefix.writeBigUInt64LE(BigInt(headerJson.length), 0);
    headerPrefix.write(headerJson, 8, "utf8");
    await fh.write(headerPrefix, 0, headerPrefix.length, 0);
    await fh.truncate(3 * GB);
    await fh.close();
    await runtime.initialize();

    const baseSummary = await storage.getSummary({ budgetGB: 15 });
    let otherUsed = 9 * GB;
    const summarySpy = vi.spyOn(storage, "getSummary").mockImplementation(async () => ({
      ...baseSummary,
      totalUsedBytes: otherUsed,
      budgetGB: 15,
      budgetBytes: 15 * GB,
    }));
    let sawRangeHeader = "";
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementationOnce(async (_url, init) => {
      const headers = new Headers(init?.headers);
      sawRangeHeader = headers.get("range") ?? "";
      // Simulate another download consuming 3 GiB while the initial 1.86 GiB reservation was held.
      otherUsed = 12 * GB;
      return makeResponse();
    });
    try {
      // Initial check fits (9 + 1.86 <= 15), requests Range, then on restart full 4.86 GiB exceeds 15 GiB (12 + 4.86 > 15).
      await expect(runtime.ensureImageModel(model.id)).rejects.toThrow(/storage limit|space/i);
      expect(sawRangeHeader).toBe(`bytes=${3 * GB}-`);
    } finally {
      fetchSpy.mockRestore();
      summarySpy.mockRestore();
    }
  });

  it("prunes orphaned shared MLX blobs in hub/blobs while keeping blobs referenced by live models", async () => {
    const { existsSync } = await import("node:fs");
    const { symlink } = await import("node:fs/promises");
    const paths = await tempPaths();
    const hubDir = join(paths.dataDir, "mlx-cache", "hub");
    const liveBlobDir = join(hubDir, "blobs", "aa");
    const orphanBlobDir = join(hubDir, "blobs", "bb");
    const liveRepoBlobs = join(hubDir, "models--mlx-community--gemma-4-26b-a4b-it-4bit", "blobs");
    await mkdir(liveBlobDir, { recursive: true });
    await mkdir(orphanBlobDir, { recursive: true });
    await mkdir(liveRepoBlobs, { recursive: true });

    const liveBlob = join(liveBlobDir, "aa11");
    const orphanBlob = join(orphanBlobDir, "bb22");
    await writeFile(liveBlob, Buffer.alloc(1024 * 64, 1));
    await writeFile(`${liveBlob}.refs`, "models--mlx-community--gemma-4-26b-a4b-it-4bit/blobs/etag1\n");
    await writeFile(orphanBlob, Buffer.alloc(1024 * 128, 2));
    await writeFile(`${orphanBlob}.refs`, "models--mlx-community--gpt-oss-20b-MXFP4-Q4/blobs/etag2\n");
    await writeFile(`${orphanBlob}.lock`, "");
    await symlink("../../blobs/aa/aa11", join(liveRepoBlobs, "etag1"));

    const storage = new StorageManager(paths, hardware(64, 500), {
      modelManager: new FakeModelManager([]) as unknown as IModelManager,
    });
    await storage.initialize();

    const before = await storage.getSummary();
    expect(before.reclaimableBytes).toBeGreaterThanOrEqual(1024 * 128);

    const result = await storage.runHygiene({ aggressive: false });
    expect(result.freedBytes).toBeGreaterThanOrEqual(1024 * 128);
    expect(existsSync(liveBlob)).toBe(true);
    expect(existsSync(orphanBlob)).toBe(false);
    expect(existsSync(`${orphanBlob}.refs`)).toBe(false);
    expect(existsSync(`${orphanBlob}.lock`)).toBe(false);
  });

  it("skips pruning shared MLX blobs while any model is actively loading", async () => {
    const { existsSync } = await import("node:fs");
    const paths = await tempPaths();
    const hubDir = join(paths.dataDir, "mlx-cache", "hub");
    const orphanBlobDir = join(hubDir, "blobs", "cc");
    await mkdir(orphanBlobDir, { recursive: true });
    const orphanBlob = join(orphanBlobDir, "cc33");
    await writeFile(orphanBlob, Buffer.alloc(1024 * 64, 3));

    const loadingModel = chatModel("gemma-4-26b-a4b", join(paths.modelsDir, "g.gguf"), { isLoading: true });
    const storage = new StorageManager(paths, hardware(64, 500), {
      modelManager: new FakeModelManager([loadingModel]) as unknown as IModelManager,
    });
    await storage.initialize();

    await storage.runHygiene({ aggressive: false });
    expect(existsSync(orphanBlob)).toBe(true);
  });
});
