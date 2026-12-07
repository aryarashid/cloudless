import { mkdir, mkdtemp, open, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HardwareProfile, ModelDefinition, ModelState } from "@cloudless/shared";
import type { CloudlessPaths, ILlamaRuntime, ISetupOrchestrator } from "../engineTypes.js";
import { classifyHardwareTier, parseNvidiaSmiOutput } from "../hardware/profiler.js";
import {
  applyCatalogOverlay,
  BUNDLED_CATALOG_UPDATED_AT,
  getActiveCatalog,
  getMlxRepoForModel,
  getModelDefinition,
  isMlxUnloadable,
  MLX_UNLOADABLE_MODEL_IDS,
  MODEL_CATALOG,
  resetCatalogOverlay,
} from "../models/catalog.js";
import {
  buildBundledCatalogManifest,
  CatalogSyncService,
  parseCatalogManifest,
} from "../models/catalogSync.js";
import { ModelManager } from "../models/manager.js";
import {
  isModelCompatibleWithEngine,
  rankCatalogForHardware,
  rankModelForHardware,
  selectRecommendedModels,
} from "../models/ranker.js";
import { createApiServer } from "../routes/api.js";
import { PINNED_LLAMA_BUILD, PINNED_LLAMA_TAG } from "../runtime/llamaRuntime.js";
import { routePrompt } from "../runtime/promptRouter.js";
import { CloudlessDatabase } from "../storage/database.js";
import { StorageManager } from "../storage/storageManager.js";
import { EventEmitter } from "node:events";

const GiB = 1024 ** 3;
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");

function makeHardware(overrides: Partial<HardwareProfile> & { totalMemoryGB: number }): HardwareProfile {
  const isAppleSilicon = overrides.isAppleSilicon ?? true;
  const gpuAcceleration = overrides.gpuAcceleration ?? (isAppleSilicon ? "metal" : "cpu");
  const freeDiskGB = overrides.freeDiskGB ?? 250;
  return {
    platform: isAppleSilicon ? "darwin" : "linux",
    arch: isAppleSilicon ? "arm64" : "x64",
    cpuModel: isAppleSilicon ? "Apple M4 Max" : "AMD Ryzen 9",
    cpuCores: 12,
    totalMemoryBytes: overrides.totalMemoryGB * GiB,
    availableMemoryGB: Math.round(overrides.totalMemoryGB * 0.75),
    freeDiskBytes: freeDiskGB * GiB,
    freeDiskGB,
    gpuAcceleration,
    gpuName: isAppleSilicon ? "Apple M4 Max" : "Integrated",
    gpuMemoryGB: isAppleSilicon ? Math.max(2, Math.round(overrides.totalMemoryGB * 0.75)) : undefined,
    isAppleSilicon,
    ...classifyHardwareTier(overrides.totalMemoryGB, gpuAcceleration),
    summary: "Test machine",
    ...overrides,
  };
}

function makeFakeModel(id: string, overrides: Partial<ModelDefinition> = {}): ModelDefinition {
  const hfRepo = `unsloth/${id}-GGUF`;
  const hfRevision = "0123456789abcdef0123456789abcdef01234567";
  const hfFile = `${id}-Q4_K_M.gguf`;
  return {
    id,
    displayName: `Test ${id}`,
    shortName: `Test ${id}`,
    family: "Qwen",
    parameterLabel: "14B",
    quantization: "Q4_K_M",
    role: "smart",
    roleLabel: "Smart",
    tagline: "Fast local helper for everyday questions",
    description: "Test model description.",
    sizeBytes: 8_000_000_000,
    minRamGB: 14,
    recommendedRamGB: 16,
    contextLength: 32_768,
    supportsReasoning: true,
    hfRepo,
    hfRevision,
    hfFile,
    downloadUrl: `https://huggingface.co/${hfRepo}/resolve/${hfRevision}/${hfFile}`,
    sha256: "a".repeat(64),
    license: { name: "Apache 2.0", url: "https://huggingface.co/Qwen/Qwen4-35B-A3B" },
    ranking: { quality: 99, coding: 99, reasoning: 99, activeParamsB: 3, releasedAt: "2026-12-10", defaultEligible: true },
    ...overrides,
  };
}

const tempDirs: string[] = [];
afterEach(async () => {
  resetCatalogOverlay();
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function installedOverlayFixture(options: { vision: boolean; renamed?: boolean }) {
  const dataDir = await makeTempDir("cloudless-overlay-artifact-");
  const paths = {
    dataDir,
    modelsDir: path.join(dataDir, "models"),
    imageModelsDir: path.join(dataDir, "image-models"),
    imagesDir: path.join(dataDir, "images"),
    logsDir: path.join(dataDir, "logs"),
    runtimeDir: path.join(dataDir, "runtime"),
    sdRuntimeDir: path.join(dataDir, "sd-runtime"),
    dbPath: path.join(dataDir, "cloudless.db"),
  } satisfies CloudlessPaths;
  const hw = makeHardware({ totalMemoryGB: 16, freeDiskGB: 200 });
  const base = makeFakeModel("artifact-identity", { sizeBytes: 1024 });
  const projector = (revision: string, name: string): NonNullable<ModelDefinition["mmproj"]> => ({
    hfFile: name,
    downloadUrl: `https://huggingface.co/${base.hfRepo}/resolve/${revision}/${name}`,
    sizeBytes: 512,
    sha256: "b".repeat(64),
  });
  const installed = {
    ...base,
    mmproj: options.vision ? projector(base.hfRevision!, "mmproj-original.gguf") : undefined,
  };
  const revision = "2".repeat(40);
  const hfFile = options.renamed ? "new-weights.gguf" : base.hfFile;
  const overlay = {
    ...base,
    hfRevision: revision,
    hfFile,
    downloadUrl: `https://huggingface.co/${base.hfRepo}/resolve/${revision}/${hfFile}`,
    sha256: "c".repeat(64),
    mmproj: projector(revision, "mmproj-updated.gguf"),
    tagline: "Updated catalog metadata",
  };
  const installedPath = path.join(paths.modelsDir, installed.hfFile);
  const artifactsPath = path.join(dataDir, "installed-artifacts.json");
  await mkdir(paths.modelsDir);
  await writeFile(installedPath, Buffer.concat([Buffer.from("GGUF"), Buffer.alloc(installed.sizeBytes - 4)]));
  applyCatalogOverlay([installed]);
  const manager = new ModelManager(paths, hw);
  await manager.initialize();
  expect(manager.getModel(installed.id)?.status).toBe("installed");
  return { paths, hw, installed, overlay, installedPath, artifactsPath, manager };
}

describe("Qwen 4 and expanded catalog", () => {
  it("pins llama.cpp at or above b12969 for Qwen 4 support", () => {
    expect(PINNED_LLAMA_BUILD).toBeGreaterThanOrEqual(12969);
    expect(PINNED_LLAMA_TAG).toBe(`b${PINNED_LLAMA_BUILD}`);
  });

  it("includes Qwen 4 with verified GGUF, vision projector, and pinned MLX entry gated until mlx-lm updates", () => {
    const qwen4 = getModelDefinition("qwen4-35b-a3b");
    expect(qwen4).toBeDefined();
    expect(qwen4!.family).toBe("Qwen");
    expect(qwen4!.hfRepo).toBe("lmstudio-community/Qwen4-35B-A3B-GGUF");
    expect(qwen4!.hfRevision).toMatch(/^[a-f0-9]{40}$/);
    expect(qwen4!.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(qwen4!.mmproj).toBeDefined();
    expect(qwen4!.mmproj!.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(qwen4!.ranking?.minLlamaBuild).toBe(12969);
    expect(getMlxRepoForModel("qwen4-35b-a3b")).toBe("mlx-community/Qwen4-35B-A3B-4bit");
    expect(MLX_UNLOADABLE_MODEL_IDS.has("qwen4-35b-a3b")).toBe(true);
    expect(isMlxUnloadable("qwen4-35b-a3b")).toBe(true);
  });

  it("keeps apps/site/catalog.json strictly in sync with the bundled catalog manifest", async () => {
    const raw = await readFile(path.join(REPO_ROOT, "apps/site/catalog.json"), "utf8");
    const parsedJson = JSON.parse(raw);
    expect(parsedJson).toEqual(buildBundledCatalogManifest());
    const validated = parseCatalogManifest(parsedJson, PINNED_LLAMA_BUILD);
    expect(validated).not.toBeNull();
    expect(validated!.models).toHaveLength(MODEL_CATALOG.length);
  });
});

describe("GPU VRAM detection and machine-aware ranking", () => {
  it("parses nvidia-smi output and selects the largest GPU VRAM", () => {
    expect(parseNvidiaSmiOutput("NVIDIA GeForce RTX 4060, 8188\nNVIDIA RTX 4090, 24564\n")).toEqual({
      name: "NVIDIA RTX 4090",
      memoryGB: 24,
    });
    expect(parseNvidiaSmiOutput("NVIDIA RTX 3060, [N/A]\n")).toEqual({
      name: "NVIDIA RTX 3060",
    });
    expect(parseNvidiaSmiOutput("")).toBeNull();
  });

  it("ranks Qwen 4 as top Smart pick on 64 GB and 128 GB Macs, and steps down cleanly on smaller machines", () => {
    const mac64 = makeHardware({ totalMemoryGB: 64, freeDiskGB: 300 });
    const mac128 = makeHardware({ totalMemoryGB: 128, freeDiskGB: 500 });
    const mac48 = makeHardware({ totalMemoryGB: 48, freeDiskGB: 300 });
    const mac24 = makeHardware({ totalMemoryGB: 24, freeDiskGB: 200 });
    const mac16 = makeHardware({ totalMemoryGB: 16, freeDiskGB: 200 });

    expect(selectRecommendedModels(MODEL_CATALOG, mac64).map((p) => p.model.id)).toEqual([
      "qwen3.5-2b",
      "gemma4-26b-a4b",
      "qwen4-35b-a3b",
    ]);
    expect(selectRecommendedModels(MODEL_CATALOG, mac128).map((p) => p.model.id)).toEqual([
      "qwen3.5-2b",
      "gemma4-26b-a4b",
      "qwen4-35b-a3b",
    ]);
    expect(selectRecommendedModels(MODEL_CATALOG, mac48).map((p) => p.model.id)).toEqual([
      "qwen3.5-2b",
      "gemma4-26b-a4b",
      "inkling-2-mini",
    ]);
    expect(selectRecommendedModels(MODEL_CATALOG, mac24).map((p) => p.model.id)).toEqual([
      "qwen3.5-2b",
      "gemma4-e4b",
      "gpt-oss-20b",
    ]);
    expect(selectRecommendedModels(MODEL_CATALOG, mac16).map((p) => p.model.id)).toEqual([
      "qwen3.5-2b",
      "gemma4-e4b",
      "qwen3.5-9b",
    ]);
    // High-memory machine with a tight 12 GB user storage limit still receives the full fitting fallback trio.
    const mac128TightBudget = makeHardware({ totalMemoryGB: 128, freeDiskGB: 200 });
    expect(selectRecommendedModels(MODEL_CATALOG, mac128TightBudget, new Set(), 12).map((p) => p.model.id)).toEqual([
      "qwen3.5-2b",
      "gemma4-e4b",
      "qwen3.5-9b",
    ]);
  });

  it("accounts for discrete GPU VRAM so an 8 GB VRAM PC prefers models that stay in VRAM", () => {
    const pc8gb = makeHardware({
      totalMemoryGB: 32,
      isAppleSilicon: false,
      gpuAcceleration: "cuda",
      gpuName: "NVIDIA GeForce RTX 4060",
      gpuMemoryGB: 8,
    });
    const ranks = rankCatalogForHardware(MODEL_CATALOG, pc8gb);
    const qwen9b = ranks.find((r) => r.model.id === "qwen3.5-9b")!.rank;
    const gemma31b = ranks.find((r) => r.model.id === "gemma4-31b")!.rank;
    expect(qwen9b.fit).not.toBe("too_large");
    expect(qwen9b.score).toBeGreaterThan(gemma31b.score);
  });

  it("excludes models requiring a newer llama.cpp build than the installed engine", () => {
    const qwen4 = getModelDefinition("qwen4-35b-a3b")!;
    expect(isModelCompatibleWithEngine(qwen4, 12852)).toBe(false);
    expect(isModelCompatibleWithEngine(qwen4, 12969)).toBe(true);
    expect(isModelCompatibleWithEngine(qwen4, PINNED_LLAMA_BUILD)).toBe(true);

    const mac64 = makeHardware({ totalMemoryGB: 64, freeDiskGB: 300 });
    const oldEnginePicks = selectRecommendedModels(MODEL_CATALOG, mac64, undefined, 0, {
      currentLlamaBuild: 12852,
    });
    expect(oldEnginePicks.map((p) => p.model.id)).not.toContain("qwen4-35b-a3b");
    expect(rankModelForHardware(qwen4, mac64, { currentLlamaBuild: 12852 }).fit).toBe("too_large");
  });

  it("prefers higher-capability models in Auto prompt routing when multiple Smart models are installed", () => {
    const asInstalled = (id: string): ModelState => {
      const definition = getModelDefinition(id)!;
      return {
        definition,
        recommended: false,
        recommendedRole: null,
        status: "installed",
        downloadedBytes: definition.sizeBytes,
        totalBytes: definition.sizeBytes,
        progress: 1,
        speedBytesPerSec: 0,
        etaSeconds: null,
        error: null,
        isActive: false,
        isLoading: false,
        localPath: `/models/${definition.hfFile}`,
      };
    };
    const routed = routePrompt({
      content: "Prove that there are infinitely many prime numbers and analyze the tradeoffs of sieve methods",
      hasAttachments: false,
      hasWorkspace: false,
      selectedModelId: "auto",
      installedModels: [asInstalled("qwen3.5-35b-a3b"), asInstalled("qwen4-35b-a3b")],
    });
    expect(routed.resolvedModelId).toBe("qwen4-35b-a3b");
  });
});

describe("dynamic catalog validation and sync", () => {
  it("rejects untrusted URLs, unpinned revisions, bad hashes, repack license links, and path traversal", () => {
    const good = makeFakeModel("verified-test-14b");
    const baseManifest = {
      schemaVersion: 1,
      updatedAt: "2026-12-10",
      models: [good],
      mlx: {},
    };
    expect(parseCatalogManifest(baseManifest, PINNED_LLAMA_BUILD)?.models).toHaveLength(1);

    const badCases: Partial<ModelDefinition>[] = [
      { downloadUrl: "https://evil.example.com/model.gguf" },
      { hfRevision: "main" },
      { sha256: "not-a-sha256" },
      { hfFile: "../escape.gguf" },
      { license: { name: "Apache 2.0", url: "https://huggingface.co/unsloth/foo" } },
      { ranking: { quality: 95, activeParamsB: 3, minLlamaBuild: PINNED_LLAMA_BUILD + 500 } },
    ];
    for (const patch of badCases) {
      const result = parseCatalogManifest(
        { ...baseManifest, models: [{ ...good, ...patch }] },
        PINNED_LLAMA_BUILD,
      );
      expect(result, JSON.stringify(patch)).toBeNull();
    }
  });

  it("syncs new verified models remotely, respects ETag 304, reloads from cache offline, and updates ModelManager", async () => {
    const dir = await makeTempDir("cloudless-cat-sync-");
    const remoteModel = makeFakeModel("future-qwen5-14b");
    const remoteManifest = {
      schemaVersion: 1,
      updatedAt: "2026-12-15",
      models: [remoteModel],
      mlx: {},
    };

    let fetchCount = 0;
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      fetchCount += 1;
      const headers = new Headers(init?.headers);
      if (headers.get("if-none-match") === '"v2"') {
        return new Response(null, { status: 304 });
      }
      return new Response(JSON.stringify(remoteManifest), {
        status: 200,
        headers: { "Content-Type": "application/json", ETag: '"v2"' },
      });
    }) as unknown as typeof fetch;

    const service = new CatalogSyncService({
      dataDir: dir,
      manifestUrl: "https://becloudless.app/catalog.json",
      fetchImpl: fetchMock,
      isNetworkAllowed: () => true,
    });

    const first = await service.refresh();
    expect(first.changed).toBe(true);
    expect(first.addedIds).toEqual(["future-qwen5-14b"]);
    expect(first.status.source).toBe("remote");
    expect(first.status.addedCount).toBe(1);
    expect(getActiveCatalog().some((m) => m.id === "future-qwen5-14b")).toBe(true);

    // Second refresh sends If-None-Match and handles 304 without rewriting
    const second = await service.refresh();
    expect(second.changed).toBe(false);
    expect(fetchCount).toBe(2);

    // Refreshing with HTTP 200 and identical manifest (no ETag) is idempotent
    const same200Service = new CatalogSyncService({
      dataDir: dir,
      manifestUrl: "https://becloudless.app/catalog.json",
      fetchImpl: vi.fn(async () =>
        new Response(JSON.stringify(remoteManifest), { status: 200, headers: { "Content-Type": "application/json" } }),
      ) as unknown as typeof fetch,
      isNetworkAllowed: () => true,
    });
    const third = await same200Service.refresh();
    expect(third.changed).toBe(false);
    expect(third.addedIds).toEqual([]);

    // Wire ModelManager and confirm syncCatalog exposes & ranks the dynamic model
    const paths = {
      dataDir: dir,
      modelsDir: path.join(dir, "models"),
      imageModelsDir: path.join(dir, "image-models"),
      imagesDir: path.join(dir, "images"),
      logsDir: path.join(dir, "logs"),
      runtimeDir: path.join(dir, "runtime"),
      sdRuntimeDir: path.join(dir, "sd-runtime"),
      dbPath: path.join(dir, "cloudless.db"),
    } as CloudlessPaths;
    const hw = makeHardware({ totalMemoryGB: 16, freeDiskGB: 200 });
    const manager = new ModelManager(paths, hw);
    await manager.initialize();
    await manager.syncCatalog();
    const state = manager.getModel("future-qwen5-14b");
    expect(state).toBeDefined();
    expect(state!.rank).toBeDefined();
    expect(state!.rank!.score).toBeGreaterThan(70);

    // Simulate process restart in strict offline mode: cache loads cleanly with zero fetches
    resetCatalogOverlay();
    expect(getActiveCatalog().some((m) => m.id === "future-qwen5-14b")).toBe(false);
    const offlineFetch = vi.fn() as unknown as typeof fetch;
    const offlineService = new CatalogSyncService({
      dataDir: dir,
      manifestUrl: "https://becloudless.app/catalog.json",
      fetchImpl: offlineFetch,
      isNetworkAllowed: () => false,
    });
    const booted = await offlineService.initialize();
    expect(booted.source).toBe("cached");
    expect(booted.addedCount).toBe(1);
    expect(getActiveCatalog().some((m) => m.id === "future-qwen5-14b")).toBe(true);

    // Explicit refresh while offline makes zero network calls
    const offlineRefresh = await offlineService.refresh();
    expect(offlineRefresh.changed).toBe(false);
    expect(offlineFetch).not.toHaveBeenCalled();
  });

  it("serves GET /api/models/catalog/status and POST /api/models/catalog/refresh and respects offline mode", async () => {
    const dir = await makeTempDir("cloudless-cat-api-");
    const paths = {
      dataDir: dir,
      modelsDir: path.join(dir, "models"),
      imageModelsDir: path.join(dir, "image-models"),
      imagesDir: path.join(dir, "images"),
      logsDir: path.join(dir, "logs"),
      runtimeDir: path.join(dir, "runtime"),
      sdRuntimeDir: path.join(dir, "sd-runtime"),
      dbPath: path.join(dir, "cloudless.db"),
    } as CloudlessPaths;
    const hw = makeHardware({ totalMemoryGB: 32, freeDiskGB: 200 });
    const db = new CloudlessDatabase(paths.dbPath);
    const modelManager = new ModelManager(paths, hw);
    await modelManager.initialize();

    const remoteModel = makeFakeModel("api-synced-model");
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          schemaVersion: 1,
          updatedAt: "2026-12-20",
          models: [remoteModel],
          mlx: {},
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    ) as unknown as typeof fetch;

    const catalogSync = new CatalogSyncService({
      dataDir: dir,
      manifestUrl: "https://becloudless.app/catalog.json",
      fetchImpl: fetchMock,
      isNetworkAllowed: () => db.getSettings().webAccessEnabled !== false,
    });
    const fakeRuntime = Object.assign(new EventEmitter(), {
      detectRuntime: async () => ({ path: null, source: "none" as const }),
      ensureRuntime: async () => "",
      getRuntimeInfo: () => ({ ready: true, source: "bundled" as const, path: "/bin/llama", progress: 1 }),
      getActiveModelId: () => null,
      getLoadingModelId: () => null,
      ensureModelLoaded: async () => undefined,
      streamChatCompletion: async () => { throw new Error("unused"); },
      generateQuickTitle: async () => null,
      stop: async () => undefined,
    }) as unknown as ILlamaRuntime;
    const fakeSetup = Object.assign(new EventEmitter(), {
      getStatus: () => ({
        phase: "ready" as const,
        readyForChat: true,
        runtimeReady: true,
        runtimeSource: "bundled" as const,
        runtimeProgress: 1,
        headline: "Ready",
        detail: "",
        hardware: hw,
        recommendedModelIds: modelManager.getRecommendedModels().map((m) => m.definition.id),
        activeModelId: null,
        loadingModelId: null,
        error: null,
      }),
      startAutoSetup: async () => undefined,
      refresh: async () => fakeSetup.getStatus(),
    }) as unknown as ISetupOrchestrator;

    const server = createApiServer({
      db,
      hardware: hw,
      modelManager,
      runtime: fakeRuntime,
      setup: fakeSetup,
      paths,
      catalogSync,
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as { port: number };
    const base = `http://127.0.0.1:${addr.port}`;

    try {
      const statusBefore = await (await fetch(`${base}/api/models/catalog/status`)).json();
      expect(statusBefore.source).toBe("bundled");
      expect(statusBefore.updatedAt).toBe(BUNDLED_CATALOG_UPDATED_AT);

      // Turn web access off -> refresh refuses without touching network
      db.updateSettings({ webAccessEnabled: false });
      const offlineRes = await (
        await fetch(`${base}/api/models/catalog/refresh`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}",
        })
      ).json();
      expect(offlineRes.changed).toBe(false);
      expect(offlineRes.status.error).toMatch(/Web access is turned off/i);
      expect(fetchMock).not.toHaveBeenCalled();

      // Turn web access back on -> refresh fetches, merges, and returns updated models with rank
      db.updateSettings({ webAccessEnabled: true });
      const onlineRes = await (
        await fetch(`${base}/api/models/catalog/refresh`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}",
        })
      ).json();
      expect(onlineRes.changed).toBe(true);
      expect(onlineRes.addedIds).toEqual(["api-synced-model"]);
      const added = onlineRes.models.find((m: ModelState) => m.definition.id === "api-synced-model");
      expect(added).toBeDefined();
      expect(added.rank).toBeDefined();
    } finally {
      await server.closeAll();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      db.close();
    }
  });

  it("rejects stale manifests older than the accepted catalog and propagates remote model removals", async () => {
    const dir = await makeTempDir("cloudless-cat-stale-");
    const paths = {
      dataDir: dir,
      modelsDir: path.join(dir, "models"),
      imageModelsDir: path.join(dir, "image-models"),
      imagesDir: path.join(dir, "images"),
      logsDir: path.join(dir, "logs"),
      runtimeDir: path.join(dir, "runtime"),
      sdRuntimeDir: path.join(dir, "sd-runtime"),
      dbPath: path.join(dir, "cloudless.db"),
    } as CloudlessPaths;
    const hw = makeHardware({ totalMemoryGB: 32, freeDiskGB: 200 });
    const modelA = makeFakeModel("remote-alpha");
    const modelB = makeFakeModel("remote-beta");
    let currentManifest: unknown = {
      schemaVersion: 1,
      updatedAt: "2026-12-20",
      models: [modelA],
      mlx: {},
    };
    const onChanged = vi.fn();
    const service = new CatalogSyncService({
      dataDir: dir,
      manifestUrl: "https://becloudless.app/catalog.json",
      fetchImpl: vi.fn(async () =>
        new Response(JSON.stringify(currentManifest), { status: 200, headers: { "Content-Type": "application/json" } }),
      ) as unknown as typeof fetch,
      isNetworkAllowed: () => true,
      onCatalogChanged: onChanged,
    });

    const manager = new ModelManager(paths, hw);
    await manager.initialize();

    const first = await service.refresh();
    expect(first.changed).toBe(true);
    expect(first.addedIds).toEqual(["remote-alpha"]);
    await manager.syncCatalog();
    expect(manager.getModel("remote-alpha")).toBeDefined();

    // A stale Dec 10 manifest (newer than bundled Dec 3, older than accepted Dec 20) is ignored.
    currentManifest = { schemaVersion: 1, updatedAt: "2026-12-10", models: [modelB], mlx: {} };
    const stale = await service.refresh();
    expect(stale.changed).toBe(false);
    expect(stale.status.updatedAt).toBe("2026-12-20");
    expect(getActiveCatalog().some((m) => m.id === "remote-alpha")).toBe(true);
    expect(getActiveCatalog().some((m) => m.id === "remote-beta")).toBe(false);

    // A newer Dec 25 manifest that removes remote-alpha (leaving only bundled models) notifies consumers.
    onChanged.mockClear();
    currentManifest = {
      schemaVersion: 1,
      updatedAt: "2026-12-25",
      models: [MODEL_CATALOG[0]!],
      mlx: {},
    };
    const removal = await service.refresh();
    expect(removal.changed).toBe(true);
    expect(removal.removedIds).toEqual(["remote-alpha"]);
    expect(onChanged).toHaveBeenCalledWith(expect.objectContaining({ removedIds: ["remote-alpha"] }));
    await manager.syncCatalog();
    expect(manager.getModel("remote-alpha")).toBeUndefined();
  });

  it("preserves installed artifact filename on catalog update so storage and delete stay consistent", async () => {
    const dir = await makeTempDir("cloudless-cat-artifact-");
    const paths = {
      dataDir: dir,
      modelsDir: path.join(dir, "models"),
      imageModelsDir: path.join(dir, "image-models"),
      imagesDir: path.join(dir, "images"),
      logsDir: path.join(dir, "logs"),
      runtimeDir: path.join(dir, "runtime"),
      sdRuntimeDir: path.join(dir, "sd-runtime"),
      dbPath: path.join(dir, "cloudless.db"),
    } as CloudlessPaths;
    await mkdir(paths.modelsDir, { recursive: true });
    const hw = makeHardware({ totalMemoryGB: 16, freeDiskGB: 200 });
    const base = MODEL_CATALOG.find((m) => m.id === "qwen3.5-0.8b")!;
    const installedFile = path.join(paths.modelsDir, base.hfFile);
    const handle = await open(installedFile, "w");
    try {
      await handle.write(Buffer.from("GGUF", "ascii"));
      await handle.truncate(base.sizeBytes);
    } finally {
      await handle.close();
    }

    const manager = new ModelManager(paths, hw);
    await manager.initialize();
    expect(manager.getModel(base.id)?.status).toBe("installed");

    // Simulate a remote catalog refresh changing hfFile for the installed model.
    const renamedFile = "Qwen3.5-0.8B-Q4_K_M-v2.gguf";
    applyCatalogOverlay([
      {
        ...base,
        hfFile: renamedFile,
        downloadUrl: `https://huggingface.co/${base.hfRepo}/resolve/${base.hfRevision}/${renamedFile}`,
        tagline: "Updated plain tagline",
      },
    ]);
    await manager.syncCatalog();

    // Non-artifact metadata refreshed, but installed artifact filename stays aligned with disk.
    const updated = manager.getModel(base.id)!;
    expect(updated.definition.tagline).toBe("Updated plain tagline");
    expect(updated.definition.hfFile).toBe(base.hfFile);
    expect(updated.localPath).toBe(installedFile);

    // Storage must not misclassify the installed file as a deletable legacy file.
    const storage = new StorageManager(paths, hw, { modelManager: manager });
    const summary = await storage.getSummary();
    expect(summary.items.some((item) => item.id === `legacy:${base.hfFile}`)).toBe(false);
    expect(await storage.deleteLegacyModelFile(`legacy:${base.hfFile}`)).toBe(false);

    // Deleting the model removes the real on-disk file.
    await manager.deleteModel(base.id);
    await expect(stat(installedFile)).rejects.toThrow();
  });

  it("keeps the original lazy projector pairing, including no projector, on catalog refresh", async () => {
    for (const vision of [true, false]) {
      const { installed, overlay, manager } = await installedOverlayFixture({ vision });
      expect(manager.getModel(installed.id)?.visionReady).toBe(false);

      applyCatalogOverlay([overlay]);
      await manager.syncCatalog();

      const refreshed = manager.getModel(installed.id)?.definition;
      expect(refreshed).toMatchObject({ tagline: overlay.tagline, sha256: installed.sha256 });
      expect(refreshed?.mmproj).toEqual(installed.mmproj);
    }
  });

  it("restores persisted identity when refreshed weights have the same name and size", async () => {
    const { paths, hw, installed, overlay, installedPath, artifactsPath } = await installedOverlayFixture({ vision: true });
    const persisted = await readFile(artifactsPath, "utf8");

    applyCatalogOverlay([overlay]);
    const manager = new ModelManager(paths, hw);
    await manager.initialize();

    expect(manager.getModel(installed.id)).toMatchObject({
      status: "installed",
      localPath: installedPath,
      definition: {
        tagline: overlay.tagline,
        hfRevision: installed.hfRevision,
        sha256: installed.sha256,
        mmproj: installed.mmproj,
      },
    });
    expect(await readFile(artifactsPath, "utf8")).toBe(persisted);
  });

  it("restores text-only weights without adopting the overlay projector", async () => {
    const { paths, hw, installed, overlay, installedPath, artifactsPath } = await installedOverlayFixture({
      vision: false,
      renamed: true,
    });
    const persisted = await readFile(artifactsPath, "utf8");

    applyCatalogOverlay([overlay]);
    const manager = new ModelManager(paths, hw);
    await manager.initialize();

    const restored = manager.getModel(installed.id);
    expect(restored).toMatchObject({ status: "installed", localPath: installedPath, visionReady: false });
    expect(restored?.definition.mmproj).toBeUndefined();
    expect(await readFile(artifactsPath, "utf8")).toBe(persisted);
  });

  it("reports updatedIds when a later manifest omits a previously overridden bundled model", () => {
    const base = MODEL_CATALOG[0]!;
    const first = applyCatalogOverlay([{ ...base, tagline: "Temporarily overridden tagline" }]);
    expect(first.updatedIds).toEqual([base.id]);
    expect(getModelDefinition(base.id)?.tagline).toBe("Temporarily overridden tagline");

    // Next manifest omits base, restoring its bundled default -> must report updatedIds!
    const fallback = applyCatalogOverlay([makeFakeModel("remote-only-keep")]);
    expect(fallback.updatedIds).toEqual([base.id]);
    expect(getModelDefinition(base.id)?.tagline).toBe(base.tagline);
  });

  it("allows verified remote manifests to heal bundled artifact revisions while preserving already-installed bundled files across restart", async () => {
    const dir = await makeTempDir("cloudless-cat-heal-");
    const paths = {
      dataDir: dir,
      modelsDir: path.join(dir, "models"),
      imageModelsDir: path.join(dir, "image-models"),
      imagesDir: path.join(dir, "images"),
      logsDir: path.join(dir, "logs"),
      runtimeDir: path.join(dir, "runtime"),
      sdRuntimeDir: path.join(dir, "sd-runtime"),
      dbPath: path.join(dir, "cloudless.db"),
    } as CloudlessPaths;
    await mkdir(paths.modelsDir, { recursive: true });
    const hw = makeHardware({ totalMemoryGB: 16, freeDiskGB: 200 });
    const base = MODEL_CATALOG.find((m) => m.id === "qwen3.5-0.8b")!;

    // Remote manifest updates hfRepo, hfRevision, and hfFile for a bundled model.
    const newRepo = "lmstudio-community/Qwen3.5-0.8B-GGUF";
    const newRev = "1111111111111111111111111111111111111111";
    const newFile = "Qwen3.5-0.8B-Q4_K_M-healed.gguf";
    const healed: ModelDefinition = {
      ...base,
      hfRepo: newRepo,
      hfRevision: newRev,
      hfFile: newFile,
      downloadUrl: `https://huggingface.co/${newRepo}/resolve/${newRev}/${newFile}`,
      sha256: "b".repeat(64),
      sizeBytes: base.sizeBytes + 4096,
      mmproj: undefined,
    };
    const applied = applyCatalogOverlay([healed]);
    expect(applied.updatedIds).toEqual([base.id]);
    expect(getModelDefinition(base.id)?.hfRepo).toBe(newRepo);
    expect(getModelDefinition(base.id)?.hfRevision).toBe(newRev);
    expect(getModelDefinition(base.id)?.downloadUrl).toBe(healed.downloadUrl);

    // Uninstalled machine picks up the healed download URL.
    const freshManager = new ModelManager(paths, hw);
    await freshManager.initialize();
    expect(freshManager.getModel(base.id)?.status).toBe("not_installed");
    expect(freshManager.getModel(base.id)?.definition.downloadUrl).toBe(healed.downloadUrl);

    // Machine that ALREADY installed the bundled file before the refresh still detects it on restart.
    const bundledFile = path.join(paths.modelsDir, base.hfFile);
    const handle = await open(bundledFile, "w");
    try {
      await handle.write(Buffer.from("GGUF", "ascii"));
      await handle.truncate(base.sizeBytes);
    } finally {
      await handle.close();
    }
    const restartedManager = new ModelManager(paths, hw);
    await restartedManager.initialize();
    const restored = restartedManager.getModel(base.id)!;
    expect(restored.status).toBe("installed");
    expect(restored.localPath).toBe(bundledFile);
    expect(restored.definition.hfFile).toBe(base.hfFile);
  });

  it("auto-refreshes the catalog once when a model download hits HTTP 404 and recovers with the new URL", async () => {
    const dir = await makeTempDir("cloudless-cat-404-heal-");
    const paths = {
      dataDir: dir,
      modelsDir: path.join(dir, "models"),
      imageModelsDir: path.join(dir, "image-models"),
      imagesDir: path.join(dir, "images"),
      logsDir: path.join(dir, "logs"),
      runtimeDir: path.join(dir, "runtime"),
      sdRuntimeDir: path.join(dir, "sd-runtime"),
      dbPath: path.join(dir, "cloudless.db"),
    } as CloudlessPaths;
    await mkdir(paths.modelsDir, { recursive: true });
    const hw = makeHardware({ totalMemoryGB: 16, freeDiskGB: 200 });

    const payload = Buffer.concat([Buffer.from("GGUF", "ascii"), Buffer.alloc(1020, 0x42)]);
    const { createHash } = await import("node:crypto");
    const payloadSha = createHash("sha256").update(payload).digest("hex");

    const oldRev = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const newRev = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const brokenModel = makeFakeModel("heal-me", {
      hfRepo: "ggml-org/HealMe-GGUF",
      hfRevision: oldRev,
      hfFile: "HealMe-Q4_K_M.gguf",
      downloadUrl: `https://huggingface.co/ggml-org/HealMe-GGUF/resolve/${oldRev}/HealMe-Q4_K_M.gguf`,
      sizeBytes: payload.length,
      sha256: payloadSha,
    });
    const fixedModel: ModelDefinition = {
      ...brokenModel,
      hfRepo: "lmstudio-community/HealMe-GGUF",
      hfRevision: newRev,
      downloadUrl: `https://huggingface.co/lmstudio-community/HealMe-GGUF/resolve/${newRev}/HealMe-Q4_K_M.gguf`,
    };
    applyCatalogOverlay([brokenModel]);

    const manager = new ModelManager(paths, hw);
    await manager.initialize();
    const refresher = vi.fn(async () => {
      applyCatalogOverlay([fixedModel]);
    });
    manager.setCatalogRefresher(refresher);

    const seenUrls: string[] = [];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      seenUrls.push(url);
      if (url === brokenModel.downloadUrl) {
        return new Response("Not Found", { status: 404 });
      }
      if (url === fixedModel.downloadUrl) {
        return new Response(new Uint8Array(payload), {
          status: 200,
          headers: { "Content-Length": String(payload.length), "Content-Type": "application/octet-stream" },
        });
      }
      return new Response("Unexpected", { status: 500 });
    });

    try {
      const done = new Promise<ModelState>((resolve) => {
        manager.on("model_update", (state: ModelState) => {
          if (state.definition.id === brokenModel.id && (state.status === "installed" || state.status === "error")) {
            resolve(state);
          }
        });
      });
      await manager.startDownload(brokenModel.id);
      const terminal = await done;
      expect(refresher).toHaveBeenCalledTimes(1);
      expect(seenUrls).toEqual([brokenModel.downloadUrl, fixedModel.downloadUrl]);
      expect(terminal.status).toBe("installed");
      expect(terminal.error).toBeNull();
      expect(terminal.definition.hfRepo).toBe("lmstudio-community/HealMe-GGUF");
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("discards stale .part files on mismatch or legacy Qwen 4 pre-sidecar partials", async () => {
    const dir = await makeTempDir("cloudless-part-sidecar-");
    const paths = {
      dataDir: dir,
      modelsDir: path.join(dir, "models"),
      imageModelsDir: path.join(dir, "image-models"),
      imagesDir: path.join(dir, "images"),
      logsDir: path.join(dir, "logs"),
      runtimeDir: path.join(dir, "runtime"),
      sdRuntimeDir: path.join(dir, "sd-runtime"),
      dbPath: path.join(dir, "cloudless.db"),
    } as CloudlessPaths;
    await mkdir(paths.modelsDir, { recursive: true });
    const hw = makeHardware({ totalMemoryGB: 64, freeDiskGB: 500 });

    const qwen4 = MODEL_CATALOG.find((m) => m.id === "qwen4-35b-a3b")!;
    const qwen4Part = path.join(paths.modelsDir, `${qwen4.hfFile}.part`);
    await writeFile(qwen4Part, Buffer.from("GGUFstale-bytes-from-v260"));

    const swift = MODEL_CATALOG.find((m) => m.id === "qwen3.5-2b")!;
    const swiftPart = path.join(paths.modelsDir, `${swift.hfFile}.part`);
    await writeFile(swiftPart, Buffer.from("GGUFpartial-bytes"));
    await writeFile(
      `${swiftPart}.json`,
      JSON.stringify({ downloadUrl: "https://huggingface.co/old/repo/resolve/abc/old.gguf", sha256: "0".repeat(64), sizeBytes: 123 }),
    );

    const manager = new ModelManager(paths, hw);
    await manager.initialize();

    await expect(stat(qwen4Part)).rejects.toThrow();
    await expect(stat(swiftPart)).rejects.toThrow();
    await expect(stat(`${swiftPart}.json`)).rejects.toThrow();
    expect(manager.getModel(qwen4.id)?.downloadedBytes).toBe(0);
    expect(manager.getModel(swift.id)?.downloadedBytes).toBe(0);
  });

  it("self-heals a 404 vision projector download by refreshing the catalog once", async () => {
    const dir = await makeTempDir("cloudless-mmproj-heal-");
    const paths = {
      dataDir: dir,
      modelsDir: path.join(dir, "models"),
      imageModelsDir: path.join(dir, "image-models"),
      imagesDir: path.join(dir, "images"),
      logsDir: path.join(dir, "logs"),
      runtimeDir: path.join(dir, "runtime"),
      sdRuntimeDir: path.join(dir, "sd-runtime"),
      dbPath: path.join(dir, "cloudless.db"),
    } as CloudlessPaths;
    await mkdir(paths.modelsDir, { recursive: true });
    const hw = makeHardware({ totalMemoryGB: 16, freeDiskGB: 200 });

    const mmprojBytes = Buffer.concat([Buffer.from("GGUF", "ascii"), Buffer.alloc(512, 0x33)]);
    const { createHash } = await import("node:crypto");
    const mmprojSha = createHash("sha256").update(mmprojBytes).digest("hex");

    const oldRev = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const newRev = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const base = makeFakeModel("vision-heal", {
      hfRepo: "ggml-org/VisionHeal-GGUF",
      hfRevision: oldRev,
      hfFile: "VisionHeal-Q4_K_M.gguf",
      downloadUrl: `https://huggingface.co/ggml-org/VisionHeal-GGUF/resolve/${oldRev}/VisionHeal-Q4_K_M.gguf`,
      sizeBytes: 1024,
      mmproj: {
        hfFile: "mmproj-VisionHeal.gguf",
        downloadUrl: `https://huggingface.co/ggml-org/VisionHeal-GGUF/resolve/${oldRev}/mmproj-VisionHeal.gguf`,
        sizeBytes: mmprojBytes.length,
        sha256: mmprojSha,
      },
    });
    const fixed: ModelDefinition = {
      ...base,
      hfRepo: "lmstudio-community/VisionHeal-GGUF",
      hfRevision: newRev,
      mmproj: {
        hfFile: "mmproj-VisionHeal.gguf",
        downloadUrl: `https://huggingface.co/lmstudio-community/VisionHeal-GGUF/resolve/${newRev}/mmproj-VisionHeal.gguf`,
        sizeBytes: mmprojBytes.length,
        sha256: mmprojSha,
      },
    };
    await writeFile(path.join(paths.modelsDir, base.hfFile), Buffer.concat([Buffer.from("GGUF", "ascii"), Buffer.alloc(1020)]));
    applyCatalogOverlay([base]);

    const manager = new ModelManager(paths, hw);
    await manager.initialize();
    const refresher = vi.fn(async () => {
      applyCatalogOverlay([fixed]);
    });
    manager.setCatalogRefresher(refresher);

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === base.mmproj!.downloadUrl) return new Response("Not Found", { status: 404 });
      if (url === fixed.mmproj!.downloadUrl) {
        return new Response(new Uint8Array(mmprojBytes), {
          status: 200,
          headers: { "Content-Length": String(mmprojBytes.length) },
        });
      }
      return new Response("Unexpected", { status: 500 });
    });

    try {
      const localPath = await manager.ensureMmproj(base.id);
      expect(refresher).toHaveBeenCalledTimes(1);
      expect(localPath).toBe(manager.getMmprojPath(base.id));
      expect(localPath).toContain(fixed.mmproj!.hfFile);
      expect(manager.getModel(base.id)?.visionReady).toBe(true);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("resumes a vision projector download that ends early instead of throwing its bytes away", async () => {
    const dir = await makeTempDir("cloudless-mmproj-resume-");
    const paths = {
      dataDir: dir,
      modelsDir: path.join(dir, "models"),
      imageModelsDir: path.join(dir, "image-models"),
      imagesDir: path.join(dir, "images"),
      logsDir: path.join(dir, "logs"),
      runtimeDir: path.join(dir, "runtime"),
      sdRuntimeDir: path.join(dir, "sd-runtime"),
      dbPath: path.join(dir, "cloudless.db"),
    } as CloudlessPaths;
    await mkdir(paths.modelsDir, { recursive: true });
    const hw = makeHardware({ totalMemoryGB: 16, freeDiskGB: 200 });

    const mmprojBytes = Buffer.concat([Buffer.from("GGUF", "ascii"), Buffer.alloc(4092, 0x44)]);
    const { createHash } = await import("node:crypto");
    const mmprojSha = createHash("sha256").update(mmprojBytes).digest("hex");
    const rev = "cccccccccccccccccccccccccccccccccccccccc";
    const model = makeFakeModel("vision-resume", {
      hfRepo: "ggml-org/VisionResume-GGUF",
      hfRevision: rev,
      hfFile: "VisionResume-Q4_K_M.gguf",
      downloadUrl: `https://huggingface.co/ggml-org/VisionResume-GGUF/resolve/${rev}/VisionResume-Q4_K_M.gguf`,
      sizeBytes: 1024,
      mmproj: {
        hfFile: "mmproj-VisionResume.gguf",
        downloadUrl: `https://huggingface.co/ggml-org/VisionResume-GGUF/resolve/${rev}/mmproj-VisionResume.gguf`,
        sizeBytes: mmprojBytes.length,
        sha256: mmprojSha,
      },
    });
    await writeFile(path.join(paths.modelsDir, model.hfFile), Buffer.concat([Buffer.from("GGUF", "ascii"), Buffer.alloc(1020)]));
    applyCatalogOverlay([model]);

    const manager = new ModelManager(paths, hw);
    manager.maxRetryBackoffMs = 0;
    await manager.initialize();

    // Like a connection that drops, or a server that caps each reply: the first answer
    // ends cleanly after the first chunk, and the rest arrives on a ranged request.
    const chunk = 1000;
    const ranges: Array<string | null> = [];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      const range = new Headers(init?.headers).get("range");
      ranges.push(range);
      const start = range ? Number(/bytes=(\d+)-/.exec(range)![1]) : 0;
      const end = Math.min(start + chunk, mmprojBytes.length);
      return new Response(new Uint8Array(mmprojBytes.subarray(start, end)), {
        status: range ? 206 : 200,
        headers: {
          "Content-Length": String(end - start),
          ...(range ? { "Content-Range": `bytes ${start}-${end - 1}/${mmprojBytes.length}` } : {}),
        },
      });
    });

    try {
      const localPath = await manager.ensureMmproj(model.id);
      expect(localPath).toBe(manager.getMmprojPath(model.id));
      expect(await readFile(localPath!)).toEqual(mmprojBytes);
      expect(manager.getModel(model.id)?.visionReady).toBe(true);
      // Every retry picked up from the last byte on disk; nothing was fetched twice.
      expect(ranges).toEqual([null, "bytes=1000-", "bytes=2000-", "bytes=3000-", "bytes=4000-"]);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("preserves installed bundled artifacts when a trusted overlay increases sizeBytes under the same filename", async () => {
    const dir = await makeTempDir("cloudless-same-name-resize-");
    const paths = {
      dataDir: dir,
      modelsDir: path.join(dir, "models"),
      imageModelsDir: path.join(dir, "image-models"),
      imagesDir: path.join(dir, "images"),
      logsDir: path.join(dir, "logs"),
      runtimeDir: path.join(dir, "runtime"),
      sdRuntimeDir: path.join(dir, "sd-runtime"),
      dbPath: path.join(dir, "cloudless.db"),
    } as CloudlessPaths;
    await mkdir(paths.modelsDir, { recursive: true });
    const hw = makeHardware({ totalMemoryGB: 16, freeDiskGB: 200 });
    const base = MODEL_CATALOG.find((m) => m.id === "qwen3.5-0.8b")!;
    const installedFile = path.join(paths.modelsDir, base.hfFile);
    const fh = await open(installedFile, "w");
    try {
      await fh.write(Buffer.from("GGUF", "ascii"));
      await fh.truncate(base.sizeBytes);
    } finally {
      await fh.close();
    }

    // Trusted overlay keeps the exact same hfFile but replaces it with a much larger artifact and new projector.
    const largerOverlay: ModelDefinition = {
      ...base,
      hfRevision: "2222222222222222222222222222222222222222",
      downloadUrl: `https://huggingface.co/${base.hfRepo}/resolve/2222222222222222222222222222222222222222/${base.hfFile}`,
      sizeBytes: base.sizeBytes * 2,
      sha256: "2".repeat(64),
      ...(base.mmproj
        ? {
            mmproj: {
              ...base.mmproj,
              downloadUrl: `https://huggingface.co/${base.hfRepo}/resolve/2222222222222222222222222222222222222222/${base.mmproj.hfFile}`,
              sizeBytes: base.mmproj.sizeBytes * 2,
              sha256: "3".repeat(64),
            },
          }
        : {}),
    };
    applyCatalogOverlay([largerOverlay]);

    const manager = new ModelManager(paths, hw);
    await manager.initialize();

    const state = manager.getModel(base.id);
    expect(state?.status).toBe("installed");
    expect(state?.localPath).toBe(installedFile);
    expect(state?.definition.sizeBytes).toBe(base.sizeBytes);
    // Paired bundled projector metadata is also restored even before its file is downloaded.
    expect(state?.definition.mmproj).toEqual(base.mmproj);
    await expect(stat(installedFile)).resolves.toBeDefined();
  });

  it("persists healed overlay artifact identities across restarts even when a later overlay resizes the same replacement filename", async () => {
    const dir = await makeTempDir("cloudless-overlay-restart-");
    const paths = {
      dataDir: dir,
      modelsDir: path.join(dir, "models"),
      imageModelsDir: path.join(dir, "image-models"),
      imagesDir: path.join(dir, "images"),
      logsDir: path.join(dir, "logs"),
      runtimeDir: path.join(dir, "runtime"),
      sdRuntimeDir: path.join(dir, "sd-runtime"),
      dbPath: path.join(dir, "cloudless.db"),
    } as CloudlessPaths;
    await mkdir(paths.modelsDir, { recursive: true });
    const hw = makeHardware({ totalMemoryGB: 16, freeDiskGB: 200 });
    const base = MODEL_CATALOG.find((m) => m.id === "qwen3.5-0.8b")!;

    const { createHash } = await import("node:crypto");
    const v1Weights = Buffer.concat([Buffer.from("GGUF", "ascii"), Buffer.alloc(1020, 0x51)]);
    const v1Sha = createHash("sha256").update(v1Weights).digest("hex");
    const v1Mmproj = Buffer.concat([Buffer.from("GGUF", "ascii"), Buffer.alloc(508, 0x52)]);
    const v1MmprojSha = createHash("sha256").update(v1Mmproj).digest("hex");

    const rev1 = "1111111111111111111111111111111111111111";
    const rev2 = "2222222222222222222222222222222222222222";
    const healedFile = "Qwen3.5-0.8B-Q4_K_M-healed.gguf";
    const healedMmprojFile = "mmproj-Qwen3.5-0.8B-healed.gguf";

    // Overlay v1 replaces the bundled artifact with a new filename and tiny synthetic size.
    const overlayV1: ModelDefinition = {
      ...base,
      hfRepo: "lmstudio-community/Qwen3.5-0.8B-GGUF",
      hfRevision: rev1,
      hfFile: healedFile,
      downloadUrl: `https://huggingface.co/lmstudio-community/Qwen3.5-0.8B-GGUF/resolve/${rev1}/${healedFile}`,
      sizeBytes: v1Weights.length,
      sha256: v1Sha,
      mmproj: {
        hfFile: healedMmprojFile,
        downloadUrl: `https://huggingface.co/lmstudio-community/Qwen3.5-0.8B-GGUF/resolve/${rev1}/${healedMmprojFile}`,
        sizeBytes: v1Mmproj.length,
        sha256: v1MmprojSha,
      },
    };
    // Overlay v2 doubles sizeBytes under the exact same replacement filename (weights + projector).
    const overlayV2: ModelDefinition = {
      ...overlayV1,
      hfRevision: rev2,
      downloadUrl: `https://huggingface.co/lmstudio-community/Qwen3.5-0.8B-GGUF/resolve/${rev2}/${healedFile}`,
      sizeBytes: v1Weights.length * 2,
      sha256: "3".repeat(64),
      mmproj: {
        hfFile: healedMmprojFile,
        downloadUrl: `https://huggingface.co/lmstudio-community/Qwen3.5-0.8B-GGUF/resolve/${rev2}/${healedMmprojFile}`,
        sizeBytes: v1Mmproj.length * 2,
        sha256: "4".repeat(64),
      },
    };

    applyCatalogOverlay([overlayV1]);
    const manager1 = new ModelManager(paths, hw);
    await manager1.initialize();

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === overlayV1.downloadUrl) {
        return new Response(new Uint8Array(v1Weights), {
          status: 200,
          headers: { "Content-Length": String(v1Weights.length) },
        });
      }
      if (url === overlayV1.mmproj!.downloadUrl) {
        return new Response(new Uint8Array(v1Mmproj), {
          status: 200,
          headers: { "Content-Length": String(v1Mmproj.length) },
        });
      }
      return new Response("Unexpected", { status: 500 });
    });

    try {
      const done = new Promise<ModelState>((resolve) => {
        manager1.on("model_update", (s: ModelState) => {
          if (s.definition.id === base.id && (s.status === "installed" || s.status === "error")) resolve(s);
        });
      });
      await manager1.startDownload(base.id);
      const installed = await done;
      expect(installed.status).toBe("installed");
      await manager1.ensureMmproj(base.id);
      expect(manager1.getModel(base.id)?.visionReady).toBe(true);
    } finally {
      fetchSpy.mockRestore();
    }

    // Apply overlay v2 (2x larger under the same replacement filename), sync live, then restart.
    applyCatalogOverlay([overlayV2]);
    await manager1.syncCatalog();
    expect(manager1.getModel(base.id)?.status).toBe("installed");

    const manager2 = new ModelManager(paths, hw);
    await manager2.initialize();

    const afterRestart = manager2.getModel(base.id);
    const installedPath = path.join(paths.modelsDir, healedFile);
    expect(afterRestart?.status).toBe("installed");
    expect(afterRestart?.localPath).toBe(installedPath);
    expect(afterRestart?.definition.sizeBytes).toBe(v1Weights.length);
    expect(afterRestart?.definition.sha256).toBe(v1Sha);
    expect(afterRestart?.visionReady).toBe(true);
    expect(afterRestart?.definition.mmproj?.sizeBytes).toBe(v1Mmproj.length);
    await expect(stat(installedPath)).resolves.toBeDefined();
    expect(manager2.getMmprojPath(base.id)).toBeTruthy();

    // Storage must not misclassify the preserved overlay weights or projector as legacy leftovers.
    const storage = new StorageManager(paths, hw, { modelManager: manager2 });
    const summary = await storage.getSummary();
    expect(summary.items.some((item) => item.id === `legacy:${healedFile}`)).toBe(false);

    // Deleting the model clears the persisted identity and resets the definition to overlay v2.
    await manager2.deleteModel(base.id);
    await expect(stat(installedPath)).rejects.toThrow();
    expect(manager2.getModel(base.id)?.status).toBe("not_installed");
    expect(manager2.getModel(base.id)?.definition.sizeBytes).toBe(overlayV2.sizeBytes);
  });
});
