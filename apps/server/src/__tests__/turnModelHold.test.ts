import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, open, rm, utimes } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HardwareProfile, SetupStatus } from "@cloudless/shared";
import type { ILlamaRuntime, ISetupOrchestrator, StreamCompletionResult } from "../engineTypes.js";
import { MODEL_CATALOG } from "../models/catalog.js";
import { ModelManager } from "../models/manager.js";
import { ensureCloudlessDirs, resolveCloudlessPaths } from "../paths.js";
import { createApiServer, type RuntimeScheduler } from "../routes/api.js";
import { CloudlessDatabase } from "../storage/database.js";
import { StorageManager } from "../storage/storageManager.js";

// Plenty of disk: only the 16 GB storage limit decides.
vi.mock("../hardware/profiler.js", async (original) => ({
  ...(await original<typeof import("../hardware/profiler.js")>()),
  getFreeDiskBytes: async () => 200 * 1024 ** 3,
}));

const GiB = 1024 ** 3;
const DAY = 24 * 60 * 60 * 1000;
const LIMIT_GB = 16;
const hardware = {
  platform: "darwin", arch: "arm64", cpuModel: "Apple M4", cpuCores: 10, totalMemoryBytes: 16 * GiB, totalMemoryGB: 16,
  availableMemoryGB: 10, freeDiskBytes: 200 * GiB, freeDiskGB: 200, gpuAcceleration: "metal", gpuName: "Apple M4",
  isAppleSilicon: true, tier: "standard", tierLabel: "Standard", summary: "Apple M4, 16 GB",
} as HardwareProfile;

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

/** A file of the stated size and age. Sparse, so it takes no real disk space. */
async function sparse(file: string, bytes: number, ageDays: number, header = "") {
  await mkdir(dirname(file), { recursive: true });
  const handle = await open(file, "w");
  try {
    if (header) await handle.write(Buffer.from(header, "ascii"));
    await handle.truncate(bytes);
  } finally {
    await handle.close();
  }
  const when = new Date(Date.now() - ageDays * DAY);
  await utimes(file, when, when);
}

function okResult(content: string): StreamCompletionResult {
  return {
    engine: "llama", loadMs: null, promptTokensPerSecond: null, content, reasoning: null,
    reasoningDurationMs: null, tokensPerSecond: 40, aborted: false,
  };
}

describe("a chat waiting for the AI engine", () => {
  it("keeps its model when a download makes room in the meantime", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cloudless-turnhold-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    vi.stubEnv("CLOUDLESS_DATA_DIR", dir);
    const paths = resolveCloudlessPaths();
    await ensureCloudlessDirs(paths);
    // Fast is loaded, the person's Gemma 4 E2B answered just now, and Balanced (Gemma 4 E4B) is the
    // model unused longest: the one a download would remove first.
    for (const [id, ageDays] of Object.entries({ "qwen3.5-2b": 11, "gemma4-e4b": 10, "gemma4-e2b": 5 })) {
      const definition = MODEL_CATALOG.find((model) => model.id === id)!;
      await sparse(join(paths.modelsDir, definition.hfFile), definition.sizeBytes, ageDays, "GGUF");
    }
    await sparse(
      join(paths.dataDir, "mlx-cache", "hub", "models--mlx-community--Qwen3.5-2B-4bit", "snapshots", "r", "model.safetensors"),
      3 * GiB, 10,
    );
    const manager = new ModelManager(paths, hardware, () => LIMIT_GB);
    const storage = new StorageManager(paths, hardware, {
      modelManager: manager,
      getSettings: () => ({ budgetGB: LIMIT_GB, autoCleanupEnabled: true }),
    });
    await Promise.all([manager.initialize(), storage.initialize()]);
    manager.setUsageSource(storage);
    manager.setStorageManager(storage);
    storage.recordModelUsed("gemma4-e2b");
    manager.markActive("qwen3.5-2b");

    // Another chat holds the AI engine, so the next turn waits in line for it.
    let releaseEngine!: () => void;
    const engineBusy = new Promise<void>((resolve) => { releaseEngine = resolve; });
    let queued!: () => void;
    const turnQueued = new Promise<void>((resolve) => { queued = resolve; });
    let tail: Promise<unknown> = engineBusy;
    const runtimeScheduler: RuntimeScheduler = <T>(run: () => Promise<T>) => {
      queued();
      const job = tail.then(run);
      tail = job.catch(() => undefined);
      return job;
    };

    const runtimeInfo = { ready: true, source: "bundled" as const, path: "/tmp/llama-server", progress: 1 };
    const loadedPaths: string[] = [];
    const runtime: ILlamaRuntime = Object.assign(new EventEmitter(), {
      detectRuntime: async () => runtimeInfo,
      ensureRuntime: async () => "/tmp/llama-server",
      getRuntimeInfo: () => runtimeInfo,
      getActiveModelId: () => "qwen3.5-2b",
      getLoadingModelId: () => null,
      ensureModelLoaded: async () => {},
      streamChatCompletion: vi.fn(async (options: { modelPath: string }, onChunk: (chunk: { type: "content"; delta: string }) => void) => {
        loadedPaths.push(options.modelPath);
        onChunk({ type: "content", delta: "Hello." });
        return okResult("Hello.");
      }),
      generateQuickTitle: async () => null,
      stop: async () => {},
    }) as unknown as ILlamaRuntime;
    const setupStatus = {
      phase: "ready", runtimeReady: true, runtimeSource: "bundled", runtimePath: "/tmp/llama-server", runtimeProgress: 1,
      hardware, recommendedModelIds: ["qwen3.5-2b"], readyForChat: true, backgroundDownloadsActive: false,
      activeModelId: "qwen3.5-2b", loadingModelId: null, headline: "Ready", detail: "", error: null,
    } as SetupStatus;
    const setup: ISetupOrchestrator = Object.assign(new EventEmitter(), {
      getStatus: () => setupStatus,
      startAutoSetup: async () => {},
      refresh: async () => setupStatus,
    });

    const db = new CloudlessDatabase(paths.dbPath);
    const server = createApiServer({
      db, hardware, modelManager: manager, runtime, setup, paths, apiToken: "test-token", runtimeScheduler,
    });
    cleanups.push(async () => {
      await server.closeAll();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
      db.close();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    // The model download has no network: once the space check lets it in, the server answers 404.
    const realFetch = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.startsWith(base)) return realFetch(input, init);
      return new Response("gone", { status: 404 });
    }));

    const chat = db.createConversation("gemma4-e4b");
    const reply = fetch(`${base}/api/conversations/${chat.id}/messages`, {
      method: "POST",
      headers: { "X-Cloudless-Token": "test-token", "Content-Type": "application/json" },
      body: JSON.stringify({ content: "Hello there", model: "gemma4-e4b", mode: "chat" }),
      signal: AbortSignal.timeout(15_000),
    }).then((response) => response.text());
    await turnQueued;

    // The person starts a download that does not fit, so auto-clean makes room for it.
    await manager.startDownload("qwen3.5-9b");
    await vi.waitFor(() => expect(manager.getModel("qwen3.5-9b")?.status).toBe("error"), { timeout: 15_000 });

    expect(manager.getModel("gemma4-e4b")?.status).toBe("installed");
    // Auto-clean leaves the held model alone, but the person can still remove it from Storage.
    const held = (await storage.getSummary()).items.find((item) => item.id === "gemma4-e4b");
    expect(held?.deletable).toBe(true);
    releaseEngine();
    const body = await reply;
    expect(body).toContain("\"type\":\"done\"");
    expect(loadedPaths).toEqual([join(paths.modelsDir, MODEL_CATALOG.find((m) => m.id === "gemma4-e4b")!.hfFile)]);
  }, 30_000);
});
