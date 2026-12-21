import { EventEmitter } from "node:events";
import type { HardwareProfile, ModelState } from "@cloudless/shared";
import { describe, expect, it } from "vitest";

import type { ILlamaRuntime, IModelManager } from "../engineTypes.js";
import { SetupOrchestrator } from "../runtime/setupOrchestrator.js";

const HARDWARE: HardwareProfile = {
  platform: "darwin",
  arch: "arm64",
  cpuModel: "Apple M3",
  cpuCores: 8,
  totalMemoryGB: 16,
  totalMemoryBytes: 16 * 1024 ** 3,
  availableMemoryGB: 12,
  freeDiskGB: 100,
  freeDiskBytes: 100e9,
  gpuAcceleration: "metal",
  gpuName: "Apple M3",
  isAppleSilicon: true,
  tier: "standard",
  tierLabel: "Good for everyday chats",
  summary: "Apple M3, 16 GB",
};

function makeModel(id: string, status: ModelState["status"]): ModelState {
  return {
    definition: {
      id,
      role: "fast",
      roleLabel: "Fast",
      displayName: "Starter Model",
      shortName: "Starter",
      tagline: "Quick answers",
      sizeBytes: 1_000_000,
      contextLength: 4096,
      minRamGB: 4,
      recommendedRamGB: 8,
      hfRepo: "org/repo",
      hfRevision: "0".repeat(40),
      hfFile: "model.gguf",
      downloadUrl: "https://example.test/model.gguf",
      sha256: "a".repeat(64),
      supportsReasoning: false,
    },
    recommended: true,
    recommendedRole: "fast",
    status,
    progress: status === "installed" ? 1 : 0,
    downloadedBytes: status === "installed" ? 1_000_000 : 0,
    totalBytes: 1_000_000,
    speedBytesPerSec: 0,
    etaSeconds: null,
    isActive: false,
    isLoading: false,
    localPath: status === "installed" ? "/tmp/model.gguf" : null,
    error: null,
    visionReady: false,
  } as unknown as ModelState;
}

function makeFakeDeps(runtimeReady: boolean) {
  const models: ModelState[] = [makeModel("starter", "not_installed")];
  const modelManager = Object.assign(new EventEmitter(), {
    getModels: () => models,
    getRecommendedModels: () => models,
    getInstalledModels: () => models.filter((m) => m.status === "installed"),
    getModel: (id: string) => models.find((m) => m.definition.id === id),
    markActive: () => undefined,
    startDownload: async () => models[0]!,
  }) as unknown as IModelManager & EventEmitter;

  const runtime = Object.assign(new EventEmitter(), {
    getRuntimeInfo: () => ({
      ready: runtimeReady,
      source: runtimeReady ? "bundled" : "missing",
      path: runtimeReady ? "/bin/llama-server" : null,
      progress: runtimeReady ? 1 : 0,
    }),
    detectRuntime: async () => ({
      ready: runtimeReady,
      source: runtimeReady ? "bundled" : "missing",
      path: runtimeReady ? "/bin/llama-server" : null,
      progress: runtimeReady ? 1 : 0,
    }),
    ensureRuntime: async () => "/bin/llama-server",
    getActiveModelId: () => null,
    getLoadingModelId: () => null,
    ensureModelLoaded: async () => undefined,
  }) as unknown as ILlamaRuntime & EventEmitter;

  return { modelManager, runtime, models };
}

describe("SetupOrchestrator manual model activation recovery", () => {
  it.each(["model_update", "models_update"])(
    "opens chat when a manual model arrives via %s while the starter download is stalled",
    async (event) => {
      const { modelManager, runtime, models } = makeFakeDeps(true);
      const setup = new SetupOrchestrator(hardwareClone(), modelManager, runtime);
      const starter = models[0]!;
      const loaded: string[] = [];
      runtime.ensureModelLoaded = async (id) => { loaded.push(id); };
      let started!: () => void;
      const queued = new Promise<void>(resolve => { started = resolve; });
      modelManager.startDownload = async () => {
        starter.status = "downloading";
        started();
        return starter;
      };
      const running = setup.startAutoSetup();
      await queued;
      expect(setup.getStatus().phase).toBe("downloading_first");
      const local = makeModel("manual", "installed");
      models.push(local);
      modelManager.emit(event, event === "model_update" ? local : [...models]);
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(setup.getStatus()).toMatchObject({ phase: "ready", readyForChat: true, error: null });
      expect(loaded).toEqual(["manual"]);
      // A later failure on the original transfer must not send the user back to setup.
      starter.status = "error";
      modelManager.emit("model_update", starter);
      await running;
      expect(setup.getStatus()).toMatchObject({ phase: "ready", readyForChat: true, error: null });
      expect(modelManager.listenerCount("models_update")).toBe(1);
      expect(modelManager.listenerCount("model_update")).toBe(1);
    },
  );

  it("downloads just the first model unless the user requests the other recommendations", async () => {
    for (const optIn of [false, true]) {
      const { modelManager, runtime, models } = makeFakeDeps(true);
      models.push(makeModel("second", "not_installed"));
      const downloads: string[] = [];
      modelManager.startDownload = async (id) => {
        downloads.push(id);
        const model = modelManager.getModel(id)!;
        Object.assign(model, makeModel(id, "installed"));
        return model;
      };
      let complete = false;
      const setup = new SetupOrchestrator(hardwareClone(), modelManager, runtime, () => { complete = true; });
      if (optIn) setup.resumeBackgroundDownloads();
      await setup.startAutoSetup();
      expect(downloads).toEqual(optIn ? ["starter", "second"] : ["starter"]);
      expect(complete).toBe(true);
      expect(setup.getStatus().readyForChat).toBe(true);
    }
  });

  it("marks readyForChat when a model finishes installing via model_update after all recommended models were dismissed", async () => {
    const { modelManager, runtime, models } = makeFakeDeps(true);
    const setup = new SetupOrchestrator(hardwareClone(), modelManager, runtime, undefined, () => new Set(["starter"]));

    await setup.startAutoSetup();
    expect(setup.getStatus().phase).toBe("idle");
    expect(setup.getStatus().readyForChat).toBe(false);
    expect(setup.getStatus().headline).toBe("Download a model to start");

    const installed = makeModel("custom-gguf", "installed");
    models.push(installed);
    modelManager.emit("model_update", installed);

    expect(setup.getStatus().phase).toBe("ready");
    expect(setup.getStatus().readyForChat).toBe(true);
  });

  it("marks readyForChat when a local model is added via models_update while waiting for a model", async () => {
    const { modelManager, runtime, models } = makeFakeDeps(true);
    const setup = new SetupOrchestrator(hardwareClone(), modelManager, runtime, undefined, () => new Set(["starter"]));

    await setup.startAutoSetup();
    expect(setup.getStatus().readyForChat).toBe(false);

    const imported = makeModel("user-file-model", "installed");
    models.push(imported);
    modelManager.emit("models_update", [...models]);

    expect(setup.getStatus().phase).toBe("ready");
    expect(setup.getStatus().readyForChat).toBe(true);
  });

  it("does not skip runtime installation if runtimeReady is false", () => {
    const { modelManager, runtime } = makeFakeDeps(false);
    const setup = new SetupOrchestrator(hardwareClone(), modelManager, runtime);
    modelManager.emit("model_update", makeModel("custom-gguf", "installed"));
    expect(setup.getStatus().readyForChat).toBe(false);
  });
});

function hardwareClone(): HardwareProfile {
  return { ...HARDWARE };
}
