import { EventEmitter, once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HardwareProfile, ModelRole, ModelState, SetupStatus } from "@cloudless/shared";
import type { ILlamaRuntime, IModelManager, ISetupOrchestrator, ISpeechRuntime } from "../engineTypes.js";
import { getModelDefinition } from "../models/catalog.js";
import { ensureCloudlessDirs, resolveCloudlessPaths } from "../paths.js";
import { createApiServer } from "../routes/api.js";
import { AdaptiveInferenceRouter, type MlxEngine } from "../runtime/backendRouter.js";
import { detectImageIntent } from "../runtime/imageRuntime.js";
import { routePrompt } from "../runtime/promptRouter.js";
import { cleanTranscript, normalizeSpeechLanguage, validateWavBuffer } from "../runtime/speechRuntime.js";
import { CloudlessDatabase } from "../storage/database.js";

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

function makeInstalled(id: string, recommendedRole: ModelRole | null = null): ModelState {
  const definition = getModelDefinition(id)!;
  return {
    definition,
    recommended: recommendedRole !== null,
    recommendedRole,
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
    visionReady: Boolean(definition.mmproj),
  };
}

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

describe("v2.2 smarter prompt & 3D routing", () => {
  const workstationTrio = [
    makeInstalled("qwen3.5-2b", "fast"),
    makeInstalled("gpt-oss-20b", "balanced"),
    makeInstalled("inkling-2-mini", "smart"),
  ];

  it("never hijacks 3D / Three.js / 3js scene prompts to static image generation", () => {
    for (const prompt of [
      "make the scene in 3d in 3js",
      "create a cyberpunk city scene in threejs",
      "build a 3D scene with interactive camera orbit",
      "render this in webgl canvas",
    ]) {
      expect(detectImageIntent(prompt).isImageRequest, prompt).toBe(false);
      const routed = routePrompt({
        content: prompt,
        hasAttachments: false,
        hasWorkspace: false,
        installedModels: workstationTrio,
        selectedModelId: "auto",
      });
      expect(routed.intent, prompt).toBe("coding");
      expect(routed.resolvedModelId, prompt).toBe("inkling-2-mini");
    }
  });

  it("routes open-ended creative showcase prompts to Smart coding instead of the tiny 2B fast model", () => {
    for (const prompt of ["make something awesome", "surprise me", "show me what you can do", "build something cool"]) {
      const routed = routePrompt({
        content: prompt,
        hasAttachments: false,
        hasWorkspace: false,
        installedModels: workstationTrio,
        selectedModelId: "auto",
      });
      expect(routed.intent, prompt).toBe("coding");
      expect(routed.resolvedModelId, prompt).toBe("inkling-2-mini");
    }
  });

  it("prefers vision-capable installed models in Auto mode when images are attached", () => {
    const routed = routePrompt({
      content: "What is in this screenshot?",
      hasAttachments: true,
      hasImages: true,
      hasWorkspace: false,
      installedModels: workstationTrio, // only qwen3.5-2b has mmproj; gpt-oss-20b and inkling-2-mini are text-only
      selectedModelId: "auto",
    });
    expect(routed.resolvedModelId).toBe("qwen3.5-2b");

    // When a larger vision model is also installed, Auto prefers the larger vision model over 2B.
    const withGemmaVision = [...workstationTrio, makeInstalled("gemma4-26b-a4b")];
    const routedLarge = routePrompt({
      content: "Describe this architectural diagram",
      hasAttachments: true,
      hasImages: true,
      hasWorkspace: false,
      installedModels: withGemmaVision,
      selectedModelId: "auto",
    });
    expect(routedLarge.resolvedModelId).toBe("gemma4-26b-a4b");
  });
});

describe("v2.2 vision routing & automatic MLX optimization", () => {
  function createStubs() {
    const llamaStream = vi.fn<ILlamaRuntime["streamChatCompletion"]>(async () => ({
      engine: "llama", loadMs: null, promptTokensPerSecond: null,
      content: "I see a red square.",
      reasoning: null,
      reasoningDurationMs: null,
      tokensPerSecond: 42,
      aborted: false,
    }));
    const mlxStream = vi.fn<MlxEngine["streamChatCompletion"]>(async () => ({
      engine: "mlx", loadMs: null, promptTokensPerSecond: null,
      content: "MLX text reply.",
      reasoning: null,
      reasoningDurationMs: null,
      tokensPerSecond: 95,
      aborted: false,
    }));
    const llama: ILlamaRuntime = Object.assign(new EventEmitter(), {
      detectRuntime: async () => ({ path: "/bin/llama-server", source: "bundled" as const }),
      ensureRuntime: async () => "/bin/llama-server",
      getRuntimeInfo: () => ({ ready: true, source: "bundled" as const, path: "/bin/llama-server", progress: 1 }),
      getActiveModelId: () => null,
      getLoadingModelId: () => null,
      supportsVision: () => true,
      ensureModelLoaded: vi.fn(async () => {}),
      streamChatCompletion: llamaStream,
      generateQuickTitle: async () => null,
      stop: vi.fn(async () => {}),
    });

    let mlxAvailable = false;
    let canInstall = true;
    let installing = false;
    const installMlx = vi.fn(async () => {
      installing = true;
      mlx.emit("mlx_update", { installing: true, installProgress: 0.5, installDetail: "Installing MLX" });
      mlxAvailable = true;
      canInstall = false;
      installing = false;
      mlx.emit("mlx_update", { installing: false, installProgress: 1, installDetail: "Apple MLX ready" });
      return {
        supported: true,
        available: true,
        source: "managed" as const,
        command: { cmd: "/mlx/python", args: ["-m", "mlx_lm.server"] },
        version: "0.32.2",
        canInstallMlx: false,
        uvPath: "/opt/homebrew/bin/uv",
      };
    });
    const mlx: MlxEngine = Object.assign(new EventEmitter(), {
      isAvailable: () => mlxAvailable,
      canInstallMlx: () => canInstall,
      getInstallState: () => ({
        installing,
        progress: installing ? 0.5 : 0,
        detail: installing ? "Installing MLX" : "",
      }),
      detectMlx: vi.fn(async () => ({
        supported: true,
        available: mlxAvailable,
        source: mlxAvailable ? ("managed" as const) : null,
        command: mlxAvailable ? { cmd: "/mlx/python", args: ["-m", "mlx_lm.server"] } : null,
        version: mlxAvailable ? "0.32.2" : null,
        canInstallMlx: canInstall,
        uvPath: "/opt/homebrew/bin/uv",
      })),
      installMlx,
      isServing: () => false,
      getActiveModelId: () => null,
      getLoadingModelId: () => null,
      ensureModelLoaded: vi.fn(async () => {}),
      streamChatCompletion: mlxStream,
      generateQuickTitle: async () => null,
      stop: vi.fn(async () => {}),
    });
    return { llama, mlx, llamaStream, mlxStream, installMlx };
  }

  it("routes vision turns to llama.cpp with --mmproj even while MLX is active for text", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "cloudless-v22-router-"));
    try {
      vi.stubEnv("CLOUDLESS_DATA_DIR", tmp);
      const paths = resolveCloudlessPaths();
      const { llama, mlx, llamaStream, mlxStream, installMlx } = createStubs();
      const router = new AdaptiveInferenceRouter(paths, APPLE_SILICON, {
        llama,
        mlx,
        hasVisionModel: () => true,
      });

      expect(router.supportsVision()).toBe(true);
      expect(await router.autoOptimizeMlx()).toBe(true);
      expect(installMlx).toHaveBeenCalledTimes(1);

      // Plain text turn uses Apple MLX.
      await router.streamChatCompletion(
        {
          modelId: "qwen3.5-2b",
          modelPath: "/models/Qwen3.5-2B-Q4_K_M.gguf",
          contextLength: 8192,
          messages: [{ role: "user", content: "Hello" }],
        },
        () => {},
      );
      expect(mlxStream).toHaveBeenCalledTimes(1);
      expect(llamaStream).toHaveBeenCalledTimes(0);

      // Vision turn with image_url + mmprojPath routes directly to llama.cpp.
      await router.streamChatCompletion(
        {
          modelId: "qwen3.5-2b",
          modelPath: "/models/Qwen3.5-2B-Q4_K_M.gguf",
          mmprojPath: "/models/qwen3.5-2b--mmproj-F16.gguf",
          contextLength: 8192,
          messages: [
            {
              role: "user",
              content: [
                { type: "text", text: "What is this?" },
                { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=" } },
              ],
            },
          ],
        },
        () => {},
      );
      expect(llamaStream).toHaveBeenCalledTimes(1);
      expect(llamaStream.mock.calls[0]?.[0]?.mmprojPath).toBe("/models/qwen3.5-2b--mmproj-F16.gguf");
    } finally {
      vi.unstubAllEnvs();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("respects llama preference and skips autoOptimizeMlx when locked to llama.cpp", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "cloudless-v22-llama-only-"));
    try {
      vi.stubEnv("CLOUDLESS_DATA_DIR", tmp);
      const paths = resolveCloudlessPaths();
      const { llama, mlx, installMlx } = createStubs();
      const router = new AdaptiveInferenceRouter(paths, APPLE_SILICON, {
        llama,
        mlx,
        preference: "llama",
        hasVisionModel: () => false,
      });
      expect(router.supportsVision()).toBe(false);
      expect(await router.autoOptimizeMlx()).toBe(false);
      expect(installMlx).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("preserves a llama preference chosen while background autoOptimizeMlx is in flight", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "cloudless-v22-race-"));
    try {
      vi.stubEnv("CLOUDLESS_DATA_DIR", tmp);
      const paths = resolveCloudlessPaths();
      const { llama, mlx } = createStubs();
      let finishInstall!: () => void;
      const installReady = new Promise<void>((resolve) => {
        finishInstall = resolve;
      });
      mlx.installMlx = vi.fn(async () => {
        await installReady;
        return {
          supported: true,
          available: true,
          source: "managed" as const,
          command: { cmd: "/mlx/python", args: ["-m", "mlx_lm.server"] },
          version: "0.32.2",
          canInstallMlx: false,
          uvPath: "/opt/homebrew/bin/uv",
        };
      });
      const router = new AdaptiveInferenceRouter(paths, APPLE_SILICON, { llama, mlx });
      const bg = router.autoOptimizeMlx();
      await new Promise((r) => setTimeout(r, 10));
      await router.setPreference("llama");
      finishInstall();
      await bg;
      expect(router.getPreference()).toBe("llama");
      expect(router.getAccelerationInfo().activeEngine).toBe("llama.cpp");
    } finally {
      vi.unstubAllEnvs();
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

describe("v2.2 local speech utilities and HTTP routes", () => {
  let tmpDir = "";
  let db: CloudlessDatabase | undefined;
  let server: ReturnType<typeof createApiServer> | undefined;

  afterEach(async () => {
    vi.unstubAllEnvs();
    await server?.closeAll();
    server = undefined;
    db?.close();
    db = undefined;
    if (tmpDir) await rm(tmpDir, { recursive: true, force: true });
    tmpDir = "";
  });

  it("validates WAV headers, normalizes language codes, and cleans whisper artifacts", () => {
    expect(validateWavBuffer(Buffer.from("not-a-wav")).ok).toBe(false);
    expect(validateWavBuffer(makeFakeWav(1600)).ok).toBe(true);
    expect(normalizeSpeechLanguage("en-US")).toBe("en");
    expect(normalizeSpeechLanguage("ja_JP")).toBe("ja");
    expect(normalizeSpeechLanguage("invalid-12345")).toBe("auto");
    expect(cleanTranscript("  [BLANK_AUDIO] Hello   world (music)  ")).toBe("Hello world");
  });

  async function startV22Api(prepareRuntime?: (runtime: AdaptiveInferenceRouter) => void) {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), "cloudless-v22-api-"));
    vi.stubEnv("CLOUDLESS_DATA_DIR", tmpDir);
    const paths = resolveCloudlessPaths();
    await ensureCloudlessDirs(paths);
    db = new CloudlessDatabase(paths.dbPath);

    const model = makeInstalled("qwen3.5-2b", "fast");
    const modelManager: IModelManager = Object.assign(new EventEmitter(), {
      initialize: async () => {},
      getHardware: () => APPLE_SILICON,
      getModels: () => [model],
      getModel: (id: string) => (id === model.definition.id ? model : undefined),
      getRecommendedModels: () => [model],
      getInstalledModels: () => [model],
      startDownload: async () => model,
      cancelDownload: () => {},
      deleteModel: async () => {},
      markActive: () => {},
      getCatalog: () => [model.definition],
    });
    const runtime = new AdaptiveInferenceRouter(paths, APPLE_SILICON, {
      hasVisionModel: () => true,
    });
    prepareRuntime?.(runtime);
    const status: SetupStatus = {
      phase: "ready",
      runtimeReady: true,
      runtimeSource: "bundled",
      runtimePath: "/bin/llama-server",
      runtimeProgress: 1,
      hardware: APPLE_SILICON,
      recommendedModelIds: [model.definition.id],
      readyForChat: true,
      backgroundDownloadsActive: false,
      activeModelId: model.definition.id,
      loadingModelId: null,
      headline: "Ready",
      detail: "",
      error: null,
    };
    const setup: ISetupOrchestrator = Object.assign(new EventEmitter(), {
      getStatus: () => status,
      startAutoSetup: async () => {},
      refresh: async () => status,
    });
    const speechRuntime: ISpeechRuntime = {
      getStatus: async () => ({
        available: true,
        canInstall: false,
        engine: "whisper-cli",
        modelReady: true,
        installing: false,
        detail: "On-device Whisper voice dictation ready.",
      }),
      transcribeWav: async (wav, opts) => {
        const check = validateWavBuffer(wav);
        if (!check.ok) throw new Error(check.error);
        return { text: `Heard (${normalizeSpeechLanguage(opts?.language)})`, engine: "whisper-cli", durationMs: 12 };
      },
    };

    server = createApiServer({ db, hardware: APPLE_SILICON, modelManager, runtime, setup, paths, speechRuntime });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("No server address");
    const base = `http://127.0.0.1:${addr.port}`;
    return { base, db, runtime };
  }

  it("exposes /api/speech/status, /api/speech/transcribe, and persists /api/system/engine", async () => {
    const { base, db } = await startV22Api();

    // Vision available & engine persisted via /api/system/engine
    const sysRes = await fetch(`${base}/api/system`);
    expect((await sysRes.json()).visionAvailable).toBe(true);

    const engRes = await fetch(`${base}/api/system/engine`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ preference: "llama" }),
    });
    expect(engRes.status).toBe(200);
    expect(db.getSettings().inferenceEngine).toBe("llama");

    // Speech status
    const speechStatus = await (await fetch(`${base}/api/speech/status`)).json();
    expect(speechStatus).toMatchObject({ available: true, engine: "whisper-cli", modelReady: true });

    // Speech transcribe rejects invalid WAV with 400
    const badRes = await fetch(`${base}/api/speech/transcribe`, {
      method: "POST",
      headers: { "Content-Type": "audio/wav" },
      body: new Uint8Array(Buffer.from("not-wav")),
    });
    expect(badRes.status).toBe(400);

    // Speech transcribe accepts valid WAV and returns text
    const okRes = await fetch(`${base}/api/speech/transcribe?language=en-US`, {
      method: "POST",
      headers: { "Content-Type": "audio/wav" },
      body: new Uint8Array(makeFakeWav(1600)),
    });
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({ text: "Heard (en)", engine: "whisper-cli", durationMs: 12 });
  });

  it("keeps the saved engine equal to the live engine when engine requests overlap", async () => {
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { base, db, runtime } = await startV22Api((router) => {
      const realSetPreference = router.setPreference.bind(router);
      vi.spyOn(router, "setPreference").mockImplementation(async (preference) => {
        // The first switch waits, as if a reply were still holding the runtime.
        if (calls++ === 0) await gate;
        return realSetPreference(preference);
      });
    });
    const send = (route: string, method: string, body: unknown) =>
      fetch(`${base}${route}`, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

    const first = send("/api/system/engine", "POST", { preference: "llama" });
    await vi.waitFor(() => expect(calls).toBe(1));
    const second = send("/api/settings", "PATCH", { inferenceEngine: "mlx" });
    await new Promise((resolve) => setTimeout(resolve, 50));
    release();
    expect((await first).status).toBe(200);
    expect((await second).status).toBe(200);
    expect(runtime.getPreference()).toBe("mlx");
    expect(db.getSettings().inferenceEngine).toBe("mlx");
  });
});
