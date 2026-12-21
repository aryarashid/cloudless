import { execFile } from "node:child_process";
import { chmod, mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import type { HardwareProfile } from "@cloudless/shared";
import type {
  CloudlessPaths,
  IStorageManager,
  StreamChunk,
  StreamCompletionOptions,
  StreamCompletionResult,
} from "../engineTypes.js";
import { classifyGpuVendor, gpuBackendOf, type GpuBackend } from "../hardware/profiler.js";
import {
  getMlxRepoForModel,
  getMlxSizeBytesForModel,
  MLX_MODEL_MAP,
  MLX_UNLOADABLE_MODEL_IDS,
  MODEL_CATALOG,
} from "../models/catalog.js";
import { AdaptiveInferenceRouter, type MlxEngine } from "../runtime/backendRouter.js";
import { planSdReleaseAssets, sdReleaseAssetCandidates } from "../runtime/imageRuntime.js";
import { judgeDeviceListing, LlamaRuntime, planReleaseAssets, releaseAssetCandidates } from "../runtime/llamaRuntime.js";
import {
  cachedMlxRevisionBytes,
  MlxOfflineError,
  MlxRuntime,
  PINNED_SNAPSHOT_BOOTSTRAP,
  resolvePythonForExecutable,
  type MlxDetection,
} from "../runtime/mlxRuntime.js";

const execFileAsync = promisify(execFile);

/* ------------------------------------------------------------------------ */
/* llama.cpp release ladder                                                 */
/* ------------------------------------------------------------------------ */

/** Asset names from the live b12849 release (2026-11-29). */
const LLAMA_ASSETS = [
  "cudart-llama-b12849-bin-ubuntu-cuda-12.8-x64.tar.gz",
  "cudart-llama-b12849-bin-ubuntu-cuda-13.5-x64.tar.gz",
  "cudart-llama-bin-win-cuda-12.4-x64.zip",
  "cudart-llama-bin-win-cuda-13.5-x64.zip",
  "llama-b12849-bin-macos-arm64.tar.gz",
  "llama-b12849-bin-macos-x64.tar.gz",
  "llama-b12849-bin-ubuntu-arm64.tar.gz",
  "llama-b12849-bin-ubuntu-cuda-12.8-x64.tar.gz",
  "llama-b12849-bin-ubuntu-cuda-13.5-x64.tar.gz",
  "llama-b12849-bin-ubuntu-rocm-10.0-x64.tar.gz",
  "llama-b12849-bin-ubuntu-vulkan-arm64.tar.gz",
  "llama-b12849-bin-ubuntu-vulkan-x64.tar.gz",
  "llama-b12849-bin-ubuntu-x64.tar.gz",
  "llama-b12849-bin-win-cpu-arm64.zip",
  "llama-b12849-bin-win-cpu-x64.zip",
  "llama-b12849-bin-win-cuda-12.4-x64.zip",
  "llama-b12849-bin-win-cuda-13.5-x64.zip",
  "llama-b12849-bin-win-rocm-10.0-x64.zip",
  "llama-b12849-bin-win-vulkan-x64.zip",
];
const llamaRelease = {
  tag_name: "b12849",
  assets: LLAMA_ASSETS.map((name) => ({ name, browser_download_url: `https://example.test/${name}` })),
};

describe("releaseAssetCandidates", () => {
  it.each<[NodeJS.Platform, string, GpuBackend, string[]]>([
    ["darwin", "arm64", "metal", ["macos-arm64.tar.gz"]],
    ["darwin", "x64", "cpu", ["macos-x64.tar.gz"]],
    ["win32", "x64", "cuda", ["win-cuda-12.4-x64.zip", "win-vulkan-x64.zip", "win-cpu-x64.zip"]],
    ["win32", "x64", "vulkan", ["win-vulkan-x64.zip", "win-cpu-x64.zip"]],
    ["win32", "x64", "cpu", ["win-cpu-x64.zip"]],
    ["win32", "arm64", "vulkan", ["win-cpu-arm64.zip"]],
    ["linux", "x64", "cuda", ["ubuntu-cuda-12.8-x64.tar.gz", "ubuntu-vulkan-x64.tar.gz", "ubuntu-x64.tar.gz"]],
    ["linux", "x64", "rocm", ["ubuntu-rocm-*-x64.tar.gz", "ubuntu-vulkan-x64.tar.gz", "ubuntu-x64.tar.gz"]],
    ["linux", "x64", "vulkan", ["ubuntu-vulkan-x64.tar.gz", "ubuntu-x64.tar.gz"]],
    ["linux", "x64", "cpu", ["ubuntu-x64.tar.gz"]],
    ["linux", "arm64", "vulkan", ["ubuntu-vulkan-arm64.tar.gz", "ubuntu-arm64.tar.gz"]],
    ["linux", "arm64", "cpu", ["ubuntu-arm64.tar.gz"]],
    ["freebsd", "x64", "cpu", []],
  ])("%s %s %s", (platform, arch, gpu, expected) => {
    expect(releaseAssetCandidates(platform, arch, gpu)).toEqual(expected);
  });
});

describe("planReleaseAssets", () => {
  it("pairs Windows CUDA with its cudart zip and keeps the fallbacks in order", () => {
    const plans = planReleaseAssets(releaseAssetCandidates("win32", "x64", "cuda"), [llamaRelease]);
    expect(plans.map((p) => [p.main.name, p.cudart?.name ?? null, p.backend])).toEqual([
      ["llama-b12849-bin-win-cuda-12.4-x64.zip", "cudart-llama-bin-win-cuda-12.4-x64.zip", "cuda"],
      ["llama-b12849-bin-win-vulkan-x64.zip", null, "vulkan"],
      ["llama-b12849-bin-win-cpu-x64.zip", null, "cpu"],
    ]);
  });

  it("pairs Linux CUDA with the tagged cudart tarball", () => {
    const [cuda] = planReleaseAssets(releaseAssetCandidates("linux", "x64", "cuda"), [llamaRelease]);
    expect(cuda?.main.name).toBe("llama-b12849-bin-ubuntu-cuda-12.8-x64.tar.gz");
    expect(cuda?.cudart?.name).toBe("cudart-llama-b12849-bin-ubuntu-cuda-12.8-x64.tar.gz");
  });

  it("matches the ROCm build whatever its toolkit version", () => {
    const plans = planReleaseAssets(releaseAssetCandidates("linux", "x64", "rocm"), [llamaRelease]);
    expect(plans.map((p) => p.main.name)).toEqual([
      "llama-b12849-bin-ubuntu-rocm-10.0-x64.tar.gz",
      "llama-b12849-bin-ubuntu-vulkan-x64.tar.gz",
      "llama-b12849-bin-ubuntu-x64.tar.gz",
    ]);
  });

  it("skips a CUDA build whose release lacks the runtime", () => {
    const noCudart = { ...llamaRelease, assets: llamaRelease.assets.filter((a) => !a.name.startsWith("cudart")) };
    const plans = planReleaseAssets(releaseAssetCandidates("win32", "x64", "cuda"), [noCudart]);
    expect(plans[0]?.backend).toBe("vulkan");
  });

  it("builds pinned URLs when GitHub is unreachable", () => {
    const plans = planReleaseAssets(releaseAssetCandidates("win32", "x64", "cuda"), null, "b12847");
    expect(plans[0]?.main.url).toBe(
      "https://github.com/ggml-org/llama.cpp/releases/download/b12847/llama-b12847-bin-win-cuda-12.4-x64.zip",
    );
    expect(plans[0]?.cudart?.name).toBe("cudart-llama-bin-win-cuda-12.4-x64.zip");
    const linux = planReleaseAssets(releaseAssetCandidates("linux", "x64", "rocm"), null, "b12847");
    // A version wildcard can't be pinned, so ROCm starts at Vulkan offline.
    expect(linux.map((p) => p.main.name)).toEqual(["llama-b12847-bin-ubuntu-vulkan-x64.tar.gz", "llama-b12847-bin-ubuntu-x64.tar.gz"]);
  });
});

describe("judgeDeviceListing", () => {
  const listing = (line: string) => `Available devices:\n  ${line}\n`;
  it("accepts a GPU build that sees its GPU", () => {
    expect(judgeDeviceListing("cuda", listing("CUDA0: NVIDIA GeForce RTX 4090 (24564 MiB, 23000 MiB free)"))).toBe(true);
    expect(judgeDeviceListing("vulkan", listing("Vulkan0: AMD Radeon RX 7900 XTX (24560 MiB, 24000 MiB free)"))).toBe(true);
    expect(judgeDeviceListing("rocm", listing("ROCm0: AMD Radeon RX 7900 XTX (24560 MiB, 24000 MiB free)"))).toBe(true);
  });
  it("rejects a GPU build that only found the CPU", () => {
    expect(judgeDeviceListing("cuda", "Available devices:\n")).toBe(false);
    expect(judgeDeviceListing("vulkan", listing("BLAS: OpenBLAS (0 MiB, 0 MiB free)"))).toBe(false);
  });
  it("passes output it doesn't recognise, and CPU builds", () => {
    expect(judgeDeviceListing("cuda", "error: unknown argument: --list-devices")).toBe(true);
    expect(judgeDeviceListing("cpu", "Available devices:\n")).toBe(true);
  });
});

/* ------------------------------------------------------------------------ */
/* sd.cpp release ladder                                                    */
/* ------------------------------------------------------------------------ */

const SD_ASSETS = [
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
const sdRelease = {
  tag_name: "master-1158-b3319c0",
  assets: SD_ASSETS.map((name) => ({ name, browser_download_url: `https://example.test/${name}` })),
};

describe("sdReleaseAssetCandidates", () => {
  const pick = (platform: NodeJS.Platform, arch: string, gpu: GpuBackend) =>
    planSdReleaseAssets(sdReleaseAssetCandidates(platform, arch, gpu), [sdRelease]).map((p) => [
      p.name,
      p.cudart?.name ?? null,
    ]);

  it("macOS arm64 uses the Metal build; macOS x64 has none", () => {
    expect(pick("darwin", "arm64", "metal")).toEqual([["sd-master-b3319c0-bin-Darwin-macOS-26.7.2-arm64.zip", null]]);
    expect(sdReleaseAssetCandidates("darwin", "x64", "cpu")).toEqual([]);
  });

  it("Windows CUDA brings cudart, then falls back to Vulkan and CPU", () => {
    expect(pick("win32", "x64", "cuda")).toEqual([
      ["sd-master-b3319c0-bin-win-cuda12-x64.zip", "cudart-sd-bin-win-cu12-x64.zip"],
      ["sd-master-b3319c0-bin-win-vulkan-x64.zip", null],
      ["sd-master-b3319c0-bin-win-cpu-x64.zip", null],
    ]);
  });

  it("Windows Vulkan and CPU", () => {
    expect(pick("win32", "x64", "vulkan").map(([name]) => name)).toEqual([
      "sd-master-b3319c0-bin-win-vulkan-x64.zip",
      "sd-master-b3319c0-bin-win-cpu-x64.zip",
    ]);
    expect(pick("win32", "x64", "cpu").map(([name]) => name)).toEqual(["sd-master-b3319c0-bin-win-cpu-x64.zip"]);
  });

  it("Linux Vulkan (also used for CUDA, which sd.cpp doesn't ship), ROCm and CPU", () => {
    const vulkanLadder = ["sd-master-b3319c0-bin-Linux-Ubuntu-26.04-x86_64-vulkan.zip", "sd-master-b3319c0-bin-Linux-Ubuntu-26.04-x86_64.zip"];
    expect(pick("linux", "x64", "vulkan").map(([name]) => name)).toEqual(vulkanLadder);
    expect(pick("linux", "x64", "cuda").map(([name]) => name)).toEqual(vulkanLadder);
    expect(pick("linux", "x64", "rocm").map(([name]) => name)).toEqual([
      "sd-master-b3319c0-bin-Linux-Ubuntu-24.04-x86_64-rocm-10.1.0.zip",
      ...vulkanLadder,
    ]);
    expect(pick("linux", "x64", "cpu").map(([name]) => name)).toEqual(["sd-master-b3319c0-bin-Linux-Ubuntu-26.04-x86_64.zip"]);
  });

  it("uses the pinned build, cudart included, when GitHub is unreachable", () => {
    const plans = planSdReleaseAssets(sdReleaseAssetCandidates("win32", "x64", "cuda"), null);
    expect(plans[0]?.fromApi).toBe(false);
    expect(plans[0]?.cudart?.url).toMatch(/\/master-1158-b3319c0\/cudart-sd-bin-win-cu12-x64\.zip$/);
  });
});

/* ------------------------------------------------------------------------ */
/* Catalog and profiler                                                     */
/* ------------------------------------------------------------------------ */

describe("MLX_MODEL_MAP", () => {
  it("maps only catalog models with a supported MLX build", () => {
    for (const [id, repo] of Object.entries(MLX_MODEL_MAP)) {
      expect(MODEL_CATALOG.some((model) => model.id === id), id).toBe(true);
      expect(repo).toMatch(/^mlx-community\/.+-(?:4bit|MXFP4-Q4)$/);
      expect(getMlxRepoForModel(id)).toBe(repo);
    }
    expect(getMlxRepoForModel("not-a-model")).toBeNull();
    expect(getMlxRepoForModel("toString")).toBeNull();
  });
});

describe("GPU classification", () => {
  it("classifies vendors by name", () => {
    expect(classifyGpuVendor("NVIDIA GeForce RTX 4070")).toBe("nvidia");
    expect(classifyGpuVendor("AMD Radeon RX 7800 XT")).toBe("amd");
    expect(classifyGpuVendor("Intel(R) Arc(TM) A770 Graphics")).toBe("intel");
    expect(classifyGpuVendor("Intel(R) Iris(R) Xe Graphics")).toBe("intel");
    expect(classifyGpuVendor("Parcel Search Device")).toBe("other");
    expect(classifyGpuVendor(null)).toBe("none");
  });
  it("prefers the server-side backend over the shared value", () => {
    expect(gpuBackendOf({ gpuAcceleration: "vulkan", gpuBackend: "rocm" })).toBe("rocm");
    expect(gpuBackendOf({ gpuAcceleration: "cuda" })).toBe("cuda");
  });
});

/* ------------------------------------------------------------------------ */
/* AdaptiveInferenceRouter                                                  */
/* ------------------------------------------------------------------------ */

const paths: CloudlessPaths = {
  dataDir: "/tmp/cloudless-test",
  modelsDir: "/tmp/cloudless-test/models",
  imageModelsDir: "/tmp/cloudless-test/image-models",
  imagesDir: "/tmp/cloudless-test/images",
  runtimeDir: "/tmp/cloudless-test/runtime",
  sdRuntimeDir: "/tmp/cloudless-test/runtime/sd",
  dbPath: "/tmp/cloudless-test/cloudless.db",
  logsDir: "/tmp/cloudless-test/logs",
};

function hardware(overrides: Partial<HardwareProfile> = {}): HardwareProfile {
  return {
    platform: "darwin",
    arch: "arm64",
    cpuModel: "Apple M4",
    cpuCores: 10,
    totalMemoryBytes: 32 * 1024 ** 3,
    totalMemoryGB: 32,
    availableMemoryGB: 20,
    freeDiskBytes: 200 * 1024 ** 3,
    freeDiskGB: 200,
    gpuAcceleration: "metal",
    gpuName: "Apple M4 GPU",
    isAppleSilicon: true,
    tier: "performance",
    tierLabel: "Powerful",
    summary: "Apple M4",
    ...overrides,
  };
}

const okResult = (content: string, engine: "llama" | "mlx" = "llama"): StreamCompletionResult => ({
  engine, loadMs: null, promptTokensPerSecond: null,
  content,
  reasoning: null,
  reasoningDurationMs: null,
  tokensPerSecond: 42,
  aborted: false,
});

type StreamImpl = (options: StreamCompletionOptions, onChunk: (chunk: StreamChunk) => void) => Promise<StreamCompletionResult>;

class FakeEngine extends EventEmitter {
  engine: "llama" | "mlx" = "llama";
  active: string | null = null;
  loading: string | null = null;
  streamImpl: StreamImpl = async (options, onChunk) => {
    if (this.active !== options.modelId) {
      options.onModelLoading?.();
      this.active = options.modelId;
      options.onModelReady?.();
    }
    onChunk({ type: "content", delta: "hi" });
    return okResult("hi", this.engine);
  };
  readonly stream = vi.fn((options: StreamCompletionOptions, onChunk: (chunk: StreamChunk) => void) =>
    this.streamImpl(options, onChunk),
  );
  readonly stop = vi.fn(async () => {
    this.active = null;
    this.loading = null;
    this.emit("active_model_changed", { activeModelId: null, loadingModelId: null });
  });
  getActiveModelId() {
    return this.active;
  }
  getLoadingModelId() {
    return this.loading;
  }
}

class FakeLlama extends FakeEngine {
  detectRuntime = vi.fn(async () => ({ path: "/bin/llama-server", source: "managed" as const }));
  ensureRuntime = vi.fn(async () => "/bin/llama-server");
  getRuntimeInfo = () => ({ ready: true, source: "managed" as const, path: "/bin/llama-server", progress: 1 });
  ensureModelLoaded = vi.fn(async (modelId: string) => {
    this.active = modelId;
  });
  streamChatCompletion = this.stream;
  generateQuickTitle = vi.fn(async () => "Llama title");
  backend: GpuBackend = "metal";
  getInstalledBackend = () => this.backend;
}

class FakeMlx extends FakeEngine implements MlxEngine {
  override engine = "mlx" as const;
  supportsThinkingChoice = vi.fn(async (_id: string, _choice: string) => true);
  available = true;
  installable = false;
  detectMlx = vi.fn(async (): Promise<MlxDetection> => ({
    supported: true,
    available: this.available,
    source: this.available ? "managed" : null,
    command: null,
    version: null,
    canInstallMlx: this.installable,
    uvPath: null,
  }));
  installMlx = vi.fn(async () => {
    this.available = true;
    return this.detectMlx();
  });
  isAvailable() {
    return this.available;
  }
  canInstallMlx() {
    return this.installable && !this.available;
  }
  isServing(modelId: string) {
    return this.active === modelId;
  }
  ensureModelLoaded = vi.fn(async (modelId: string) => {
    this.active = modelId;
  });
  streamChatCompletion = this.stream;
  generateQuickTitle = vi.fn(async () => "MLX title");
}

function setup(hw = hardware(), preference?: "auto" | "mlx" | "llama") {
  const llama = new FakeLlama();
  const mlx = new FakeMlx();
  const router = new AdaptiveInferenceRouter(paths, hw, { llama, mlx, preference });
  return { llama, mlx, router };
}

function chatOptions(overrides: Partial<StreamCompletionOptions> = {}): StreamCompletionOptions {
  return {
    modelId: "qwen3.5-9b",
    modelPath: "/models/qwen3.5-9b.gguf",
    contextLength: 32768,
    messages: [{ role: "user", content: "Hello" }],
    ...overrides,
  };
}

describe("AdaptiveInferenceRouter", () => {
  it("routes to Apple MLX on Apple silicon when MLX is installed", async () => {
    const { llama, mlx, router } = setup();
    const chunks: StreamChunk[] = [];
    const result = await router.streamChatCompletion(chatOptions(), (chunk) => chunks.push(chunk));
    expect(result.content).toBe("hi");
    expect(mlx.stream).toHaveBeenCalledTimes(1);
    expect(llama.stream).not.toHaveBeenCalled();
    expect(chunks).toEqual([{ type: "content", delta: "hi" }]);
    expect(router.getActiveModelId()).toBe("qwen3.5-9b");
    expect(router.getAccelerationInfo()).toMatchObject({
      activeEngine: "mlx",
      backend: "mlx",
      label: "Apple MLX",
      mlxAvailable: true,
      preference: "auto",
    });
  });

  it("honors a saved effort through the engine whose installed template accepts it", async () => {
    const { llama, mlx, router } = setup();
    mlx.supportsThinkingChoice.mockResolvedValueOnce(false);
    const input = chatOptions({ thinkingChoice: "high", enableThinking: true });
    await router.streamChatCompletion(input, () => {});
    expect(mlx.stream).not.toHaveBeenCalled();
    expect(llama.stream).toHaveBeenCalledTimes(1);
    await router.streamChatCompletion(input, () => {});
    expect(mlx.supportsThinkingChoice).toHaveBeenCalledWith(input.modelId, "high");
    expect(mlx.stream).toHaveBeenCalledTimes(1);
  });

  it.each(["auto", "mlx"] as const)("keeps a llama-only optional model on llama.cpp with %s selected", async (preference) => {
    const { llama, mlx, router } = setup(hardware(), preference);
    const modelId = "minicpm5-2b";
    const model = MODEL_CATALOG.find((entry) => entry.id === modelId)!;
    expect(getMlxRepoForModel(modelId)).toBeNull();
    await router.streamChatCompletion(chatOptions({
      modelId, modelPath: `/models/${model.hfFile}`, contextLength: model.contextLength,
    }), () => undefined);
    expect(llama.stream).toHaveBeenCalledTimes(1);
    expect(mlx.ensureModelLoaded).not.toHaveBeenCalled();
    expect(mlx.stream).not.toHaveBeenCalled();
  });

  it("uses Metal llama-server when MLX is not installed", async () => {
    const { llama, mlx, router } = setup();
    mlx.available = false;
    mlx.installable = true;
    await router.streamChatCompletion(chatOptions(), () => undefined);
    expect(llama.stream).toHaveBeenCalledTimes(1);
    expect(mlx.stream).not.toHaveBeenCalled();
    expect(router.getAccelerationInfo()).toMatchObject({
      activeEngine: "llama.cpp",
      backend: "metal",
      label: "Apple Metal",
      mlxAvailable: false,
      canInstallMlx: true,
    });
  });

  it("falls back to Metal when MLX fails to load, and stays there for that model", async () => {
    const { llama, mlx, router } = setup();
    mlx.streamImpl = async (options) => {
      options.onModelLoading?.();
      throw new Error("Apple MLX stopped while loading (code 1).");
    };
    const onModelLoading = vi.fn();
    const onModelReady = vi.fn();
    const updates: unknown[] = [];
    router.on("acceleration_update", (info) => updates.push(info));

    const result = await router.streamChatCompletion(chatOptions({ onModelLoading, onModelReady }), () => undefined);
    expect(result.content).toBe("hi");
    expect(mlx.stream).toHaveBeenCalledTimes(1);
    expect(mlx.stop).toHaveBeenCalled();
    expect(llama.stream).toHaveBeenCalledTimes(1);
    expect(onModelLoading).toHaveBeenCalledTimes(1);
    expect(onModelReady).toHaveBeenCalledTimes(1);
    const info = router.getAccelerationInfo();
    expect(info).toMatchObject({ activeEngine: "llama.cpp", backend: "metal" });
    expect(info.detail).toMatch(/Apple MLX couldn't load this model/);
    expect(updates.length).toBeGreaterThan(0);

    await router.streamChatCompletion(chatOptions(), () => undefined);
    expect(mlx.stream).toHaveBeenCalledTimes(1);
    expect(llama.stream).toHaveBeenCalledTimes(2);
  });

  it("does not replay a reply that failed mid-stream", async () => {
    const { llama, mlx, router } = setup();
    mlx.streamImpl = async (_options, onChunk) => {
      onChunk({ type: "content", delta: "partial" });
      throw new Error("connection reset");
    };
    await expect(router.streamChatCompletion(chatOptions(), () => undefined)).rejects.toThrow("connection reset");
    expect(llama.stream).not.toHaveBeenCalled();
  });

  it("does not start llama.cpp after the user stops a failing MLX load", async () => {
    const { llama, mlx, router } = setup();
    const controller = new AbortController();
    mlx.streamImpl = async () => {
      controller.abort();
      throw new Error("aborted during load");
    };
    const result = await router.streamChatCompletion(chatOptions({ signal: controller.signal }), () => undefined);
    expect(result.aborted).toBe(true);
    expect(llama.stream).not.toHaveBeenCalled();
  });

  it.each(["llama", "vision"] as const)("does not queue %s warm-up and first reply behind optional MLX detection", async (mode) => {
    const { llama, mlx, router } = setup(hardware(), mode === "llama" ? "llama" : "auto");
    const input = chatOptions(mode === "vision" ? { mmprojPath: "/models/vision.gguf" } : {});
    await router.ensureModelLoaded(input.modelId, input.modelPath, input.contextLength, undefined, input.mmprojPath);
    await router.streamChatCompletion(input, vi.fn());
    expect(mlx.detectMlx).not.toHaveBeenCalled();
    expect(llama.ensureModelLoaded).toHaveBeenCalledOnce();
    expect(llama.stream).toHaveBeenCalledOnce();
  });

  it("uses llama.cpp for structured output and returns to MLX on the next text request", async () => {
    const { llama, mlx, router } = setup(hardware(), "mlx");
    await router.streamChatCompletion(chatOptions(), vi.fn());
    await router.streamChatCompletion(chatOptions({ responseFormat: { type: "json_object" } }), vi.fn());
    expect(mlx.stop).toHaveBeenCalled();
    expect(llama.stream).toHaveBeenCalledOnce();
    expect(router.getAccelerationInfo()).toMatchObject({ activeEngine: "llama.cpp", preference: "mlx" });
    await router.streamChatCompletion(chatOptions(), vi.fn());
    expect(mlx.stream).toHaveBeenCalledTimes(2);
  });

  it("honors preference 'llama' even when MLX is available", async () => {
    const { llama, mlx, router } = setup(hardware(), "llama");
    await router.streamChatCompletion(chatOptions(), () => undefined);
    expect(llama.stream).toHaveBeenCalledTimes(1);
    expect(mlx.stream).not.toHaveBeenCalled();
    expect(router.getAccelerationInfo()).toMatchObject({ activeEngine: "llama.cpp", preference: "llama" });
  });

  it("switching to 'llama' frees the MLX model; switching back uses MLX again", async () => {
    const { llama, mlx, router } = setup();
    await router.streamChatCompletion(chatOptions(), () => undefined);
    expect(mlx.active).toBe("qwen3.5-9b");
    await router.setPreference("llama");
    expect(mlx.stop).toHaveBeenCalled();
    expect(router.getAccelerationInfo()).toMatchObject({ preference: "llama", activeEngine: "llama.cpp" });
    await router.streamChatCompletion(chatOptions(), () => undefined);
    expect(llama.stream).toHaveBeenCalledTimes(1);
    await router.setPreference("auto");
    await router.streamChatCompletion(chatOptions(), () => undefined);
    // llama.cpp gives up the model before MLX loads it.
    expect(llama.stop).toHaveBeenCalled();
    expect(mlx.stream).toHaveBeenCalledTimes(2);
  });

  it("uses llama.cpp for models without an MLX build", async () => {
    const { llama, mlx, router } = setup();
    await router.streamChatCompletion(chatOptions({ modelId: "custom-model" }), () => undefined);
    expect(llama.stream).toHaveBeenCalledTimes(1);
    expect(mlx.stream).not.toHaveBeenCalled();
  });

  it("keeps a model on llama.cpp when the pinned mlx-lm cannot load its MLX build", async () => {
    // Inkling 2 Mini's MLX build needs a loader mlx-lm 0.32.2 does not have. Trying it would download 17 GB and then fail.
    const { llama, mlx, router } = setup();
    await router.ensureModelLoaded("inkling-2-mini", "/models/inkling.gguf", 8192);
    expect(mlx.ensureModelLoaded).not.toHaveBeenCalled();
    expect(llama.ensureModelLoaded).toHaveBeenCalledWith("inkling-2-mini", "/models/inkling.gguf", 8192);
    await router.streamChatCompletion(chatOptions({ modelId: "inkling-2-mini" }), () => undefined);
    expect(mlx.stream).not.toHaveBeenCalled();
    expect(llama.stream).toHaveBeenCalledTimes(1);
    // Asking for MLX in Settings does not change what the pinned release can load.
    await router.setPreference("mlx");
    await router.streamChatCompletion(chatOptions({ modelId: "inkling-2-mini" }), () => undefined);
    expect(mlx.stream).not.toHaveBeenCalled();
    expect(router.getAccelerationInfo()).toMatchObject({ activeEngine: "llama.cpp" });
    // Each exclusion names a catalog model that has an MLX build, so a stale entry is noticed.
    for (const id of MLX_UNLOADABLE_MODEL_IDS) expect(getMlxRepoForModel(id)).not.toBeNull();
  });

  it("never uses MLX off Apple silicon and reports the CUDA backend", async () => {
    const { llama, mlx, router } = setup(
      hardware({ platform: "win32", arch: "x64", isAppleSilicon: false, gpuAcceleration: "cuda" }),
    );
    llama.backend = "cuda";
    await router.streamChatCompletion(chatOptions(), () => undefined);
    expect(llama.stream).toHaveBeenCalledTimes(1);
    expect(mlx.stream).not.toHaveBeenCalled();
    expect(mlx.detectMlx).not.toHaveBeenCalled();
    expect(router.getAccelerationInfo()).toMatchObject({
      activeEngine: "llama.cpp",
      backend: "cuda",
      label: "NVIDIA CUDA",
      mlxAvailable: false,
      canInstallMlx: false,
    });
  });

  it("reports ROCm in the label while keeping the shared backend union", () => {
    const { llama, router } = setup(
      hardware({ platform: "linux", arch: "x64", isAppleSilicon: false, gpuAcceleration: "vulkan" }),
    );
    llama.backend = "rocm";
    expect(router.getAccelerationInfo()).toMatchObject({ backend: "vulkan", label: "AMD ROCm" });
  });

  it("falls back on ensureModelLoaded too", async () => {
    const { llama, mlx, router } = setup();
    mlx.ensureModelLoaded.mockRejectedValueOnce(new Error("unsupported model type"));
    await router.ensureModelLoaded("gemma4-e4b", "/models/gemma.gguf", 8192);
    expect(llama.ensureModelLoaded).toHaveBeenCalledWith("gemma4-e4b", "/models/gemma.gguf", 8192);
    expect(router.getActiveModelId()).toBe("gemma4-e4b");
  });

  it("enableMlx installs MLX and starts routing to it", async () => {
    const { llama, mlx, router } = setup();
    mlx.available = false;
    mlx.installable = true;
    await router.streamChatCompletion(chatOptions(), () => undefined);
    expect(llama.stream).toHaveBeenCalledTimes(1);
    const info = await router.enableMlx();
    expect(mlx.installMlx).toHaveBeenCalled();
    expect(info.mlxAvailable).toBe(true);
    await router.streamChatCompletion(chatOptions(), () => undefined);
    expect(mlx.stream).toHaveBeenCalledTimes(1);
  });

  it("routes titles to the serving engine and stops both engines", async () => {
    const { llama, mlx, router } = setup();
    await router.streamChatCompletion(chatOptions(), () => undefined);
    await expect(router.generateQuickTitle("qwen3.5-9b", "/m", 4096, "q", "a")).resolves.toBe("MLX title");
    await router.stop();
    expect(mlx.stop).toHaveBeenCalled();
    expect(llama.stop).toHaveBeenCalled();
    await expect(router.generateQuickTitle("qwen3.5-9b", "/m", 4096, "q", "a")).resolves.toBe("Llama title");
  });

  it("keeps a llama.cpp choice made while Enable Apple MLX is still installing", async () => {
    const { mlx, router } = setup(hardware(), "llama");
    mlx.available = false;
    mlx.installable = true;
    let finishInstall!: () => void;
    mlx.installMlx = vi.fn(async () => {
      await new Promise<void>((resolve) => {
        finishInstall = resolve;
      });
      mlx.available = true;
      return mlx.detectMlx();
    });
    const enabling = router.enableMlx();
    await router.setPreference("llama");
    finishInstall();
    const info = await enabling;
    expect(info.preference).toBe("llama");
    expect(router.getPreference()).toBe("llama");

    // Without a newer choice, asking for MLX still lifts the llama.cpp lock.
    const fresh = setup(hardware(), "llama");
    fresh.mlx.available = false;
    fresh.mlx.installable = true;
    expect((await fresh.router.enableMlx()).preference).toBe("auto");
  });

  it("reports llama.cpp while an image turn runs, not only after the reply ends", async () => {
    const { llama, router } = setup();
    await router.streamChatCompletion(chatOptions(), () => undefined);
    expect(router.getAccelerationInfo().activeEngine).toBe("mlx");

    const seen: string[] = [];
    router.on("acceleration_update", (info: { activeEngine: string }) => seen.push(info.activeEngine));
    let engineShownWhileLoading: string | undefined;
    llama.streamImpl = async (options, onChunk) => {
      llama.loading = options.modelId;
      llama.emit("active_model_changed", { activeModelId: null, loadingModelId: options.modelId });
      engineShownWhileLoading = seen.at(-1);
      llama.loading = null;
      llama.active = options.modelId;
      onChunk({ type: "content", delta: "a cat" });
      return okResult("a cat");
    };
    await router.streamChatCompletion(chatOptions({ mmprojPath: "/models/mmproj.gguf" }), () => undefined);
    expect(engineShownWhileLoading).toBe("llama.cpp");
  });

  it("answers offline with the installed GGUF when MLX weights aren't cached, and retries MLX once back online", async () => {
    let online = false;
    const llama = new FakeLlama();
    const mlx = new FakeMlx();
    const router = new AdaptiveInferenceRouter(paths, hardware(), { llama, mlx, isNetworkAllowed: () => online });
    const normalMlx = mlx.streamImpl;
    mlx.streamImpl = async () => {
      throw new MlxOfflineError();
    };

    const first = await router.streamChatCompletion(chatOptions(), () => undefined);
    expect(first.content).toBe("hi");
    expect(llama.stream).toHaveBeenCalledTimes(1);
    expect(router.getAccelerationInfo().detail).not.toMatch(/couldn't load/);

    // Still offline: no second slow cache check, straight to llama.cpp.
    await router.streamChatCompletion(chatOptions(), () => undefined);
    expect(mlx.stream).toHaveBeenCalledTimes(1);
    expect(llama.stream).toHaveBeenCalledTimes(2);

    // Back online, MLX is not considered broken.
    online = true;
    mlx.streamImpl = normalMlx;
    await router.streamChatCompletion(chatOptions(), () => undefined);
    expect(mlx.stream).toHaveBeenCalledTimes(2);
    expect(router.getAccelerationInfo().activeEngine).toBe("mlx");
  });

  it("re-emits llama runtime events and a combined model state", () => {
    const { llama, mlx, router } = setup();
    const runtimeUpdates: unknown[] = [];
    const modelStates: unknown[] = [];
    router.on("runtime_update", (info) => runtimeUpdates.push(info));
    router.on("active_model_changed", (state) => modelStates.push(state));
    llama.emit("runtime_update", { ready: true });
    mlx.loading = "qwen3.5-9b";
    mlx.emit("active_model_changed", { activeModelId: null, loadingModelId: "qwen3.5-9b" });
    expect(runtimeUpdates).toEqual([{ ready: true }]);
    expect(modelStates).toEqual([{ activeModelId: null, loadingModelId: "qwen3.5-9b" }]);
    expect(router.getRuntimeInfo().ready).toBe(true);
  });

  it("stops engine probes still running at final shutdown and waits until they are gone", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "cloudless-probe-stop-"));
    const prevLlama = process.env.CLOUDLESS_LLAMA_SERVER_PATH;
    const prevPython = process.env.CLOUDLESS_MLX_PYTHON;
    const pids: number[] = [];
    try {
      // Both stand-ins record their pid and then hang, like a slow `--help` or Python import check.
      const stub = async (name: string) => {
        const file = path.join(dir, name);
        await writeFile(file, `#!/bin/sh\necho $$ > "${file}.pid"\nexec sleep 30\n`);
        await chmod(file, 0o755);
        return file;
      };
      process.env.CLOUDLESS_LLAMA_SERVER_PATH = await stub("llama-server");
      process.env.CLOUDLESS_MLX_PYTHON = await stub("python");
      const testPaths: CloudlessPaths = {
        ...paths,
        dataDir: dir,
        runtimeDir: path.join(dir, "runtime"),
        logsDir: path.join(dir, "logs"),
      };
      const hw = hardware();
      const llama = new LlamaRuntime(testPaths, hw);
      const mlx = new MlxRuntime(testPaths, hw, { platform: "darwin", arch: "arm64" });
      const router = new AdaptiveInferenceRouter(testPaths, hw, { llama, mlx });

      // Startup: finds the engine and starts both probes without waiting for them.
      await router.detectRuntime();
      for (const name of ["llama-server", "python"]) {
        let pid = Number.NaN;
        for (let i = 0; i < 100 && !Number.isInteger(pid); i++) {
          pid = Number((await readFile(path.join(dir, `${name}.pid`), "utf8").catch(() => "")).trim() || Number.NaN);
          if (!Number.isInteger(pid)) await new Promise((r) => setTimeout(r, 20));
        }
        expect(Number.isInteger(pid), `${name} probe started`).toBe(true);
        expect(() => process.kill(pid, 0)).not.toThrow();
        pids.push(pid);
      }

      // An ordinary stop also runs on model switches, so it leaves the probes alone.
      await router.stop();
      for (const pid of pids) expect(() => process.kill(pid, 0)).not.toThrow();

      await router.stopProbes();
      for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow();

      // Nothing new starts afterwards, even though detection moves on to its next candidate.
      for (const name of ["llama-server", "python"]) await rm(path.join(dir, `${name}.pid`), { force: true });
      await router.detectRuntime();
      await mlx.detectMlx();
      await new Promise((r) => setTimeout(r, 150));
      for (const name of ["llama-server", "python"]) {
        await expect(readFile(path.join(dir, `${name}.pid`), "utf8")).rejects.toThrow();
      }
    } finally {
      for (const pid of pids) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // already gone
        }
      }
      if (prevLlama === undefined) delete process.env.CLOUDLESS_LLAMA_SERVER_PATH;
      else process.env.CLOUDLESS_LLAMA_SERVER_PATH = prevLlama;
      if (prevPython === undefined) delete process.env.CLOUDLESS_MLX_PYTHON;
      else process.env.CLOUDLESS_MLX_PYTHON = prevPython;
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("MLX pinned snapshot helpers", () => {
  it("resolves the backing Python interpreter from a PATH mlx_lm.server shebang or sibling bin", async () => {
    const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), "cloudless-mlx-py-")));
    try {
      const fakePython = path.join(dir, "python3");
      await writeFile(fakePython, "#!/bin/sh\nexit 0\n");
      await chmod(fakePython, 0o755);

      const shebangServer = path.join(dir, "mlx_lm.server");
      await writeFile(shebangServer, `#!${fakePython}\nfrom mlx_lm.server import main\n`);
      await chmod(shebangServer, 0o755);
      expect(await resolvePythonForExecutable(shebangServer)).toEqual({ cmd: fakePython, args: [] });

      // A shell wrapper must not be mistaken for Python; it falls back to sibling python3.
      const shellWrapper = path.join(dir, "mlx_lm.server.sh");
      await writeFile(shellWrapper, "#!/bin/sh\nexec python3 -m mlx_lm.server \"$@\"\n");
      await chmod(shellWrapper, 0o755);
      expect(await resolvePythonForExecutable(shellWrapper)).toEqual({ cmd: fakePython, args: [] });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("counts only bytes belonging to the target pinned MLX revision, never an older cached revision", async () => {
    const repoDir = await mkdtemp(path.join(os.tmpdir(), "cloudless-mlx-rev-"));
    try {
      const blobsDir = path.join(repoDir, "blobs");
      const oldRev = "1111111111111111111111111111111111111111";
      const newRev = "2222222222222222222222222222222222222222";
      const oldSnap = path.join(repoDir, "snapshots", oldRev);
      const newSnap = path.join(repoDir, "snapshots", newRev);
      await mkdir(blobsDir, { recursive: true });
      await mkdir(oldSnap, { recursive: true });
      await mkdir(newSnap, { recursive: true });

      const oldBlob = path.join(blobsDir, "old-blob");
      const newBlob = path.join(blobsDir, "new-blob");
      await writeFile(oldBlob, Buffer.alloc(4096));
      await writeFile(newBlob, Buffer.alloc(1024));
      await symlink(oldBlob, path.join(oldSnap, "model.safetensors"));

      // Before newRev has any snapshot links, oldRev's 4096 bytes must NOT credit newRev.
      expect(await cachedMlxRevisionBytes(repoDir, newRev)).toBe(0);
      expect(await cachedMlxRevisionBytes(repoDir, oldRev)).toBe(4096);

      // Once newRev links newBlob (even via two symlinks), it counts 1024 once.
      await symlink(newBlob, path.join(newSnap, "model.safetensors"));
      await symlink(newBlob, path.join(newSnap, "model-alias.safetensors"));
      expect(await cachedMlxRevisionBytes(repoDir, newRev)).toBe(1024);
    } finally {
      await rm(repoDir, { recursive: true, force: true });
    }
  });

  it("reserves the pinned MLX repo's actual byte size rather than the smaller GGUF size", async () => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), "cloudless-mlx-budget-"));
    try {
      const testPaths: CloudlessPaths = {
        ...paths,
        dataDir,
        runtimeDir: path.join(dataDir, "runtime"),
        logsDir: path.join(dataDir, "logs"),
      };
      const runtime = new MlxRuntime(testPaths, hardware(), { platform: "darwin", arch: "arm64" });
      const mlxSize = getMlxSizeBytesForModel("qwen3.5-0.8b")!;
      expect(mlxSize).toBe(652029391); // > 550 MB budget boundary even though GGUF is 532 MB
      const budgetRemaining = 550 * 1024 * 1024;
      let requestedBytes = 0;
      const storage = {
        ensureSpaceForDownload: vi.fn(async (bytes: number) => {
          requestedBytes = bytes;
          if (bytes > budgetRemaining) return { ok: false, freedBytes: 0, message: "Exceeds storage limit" };
          return { ok: true, freedBytes: 0 };
        }),
        releaseDownloadBytes: vi.fn(),
        setReservationReconciler: vi.fn(),
      } as unknown as IStorageManager;
      runtime.setStorageManager(storage);

      await expect(runtime.ensureModelLoaded("qwen3.5-0.8b", 4096)).rejects.toThrow(/Exceeds storage limit/);
      expect(requestedBytes).toBe(mlxSize);
      // An optional MLX copy must never evict installed models to make room for itself.
      expect(storage.ensureSpaceForDownload).toHaveBeenCalledWith(
        mlxSize,
        expect.objectContaining({ autoCleanupEnabled: false }),
      );
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("rejects incomplete offline and online MLX snapshots (missing shard, missing tokenizer vocab, config-only) and accepts complete caches offline", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "cloudless-mlx-snap-"));
    try {
      const stubPkg = path.join(dir, "stub");
      const snapDir = path.join(dir, "snap");
      const completeDir = path.join(dir, "complete");
      await mkdir(stubPkg, { recursive: true });
      await mkdir(snapDir, { recursive: true });
      await mkdir(completeDir, { recursive: true });

      const requiredFiles = [
        "config.json",
        "tokenizer.json",
        "tokenizer_config.json",
        "model.safetensors.index.json",
        "model-00001-of-00002.safetensors",
        "model-00002-of-00002.safetensors",
      ];
      for (const rel of requiredFiles) {
        await writeFile(
          path.join(completeDir, rel),
          rel === "model.safetensors.index.json"
            ? JSON.stringify({ weight_map: { a: "model-00001-of-00002.safetensors", b: "model-00002-of-00002.safetensors" } })
            : "{}",
        );
      }

      // Stub huggingface_hub: offline returns TEST_LOCAL_DIR, online records marker and returns TEST_ONLINE_DIR.
      await writeFile(
        path.join(stubPkg, "huggingface_hub.py"),
        [
          "import os",
          "def snapshot_download(repo_id, revision=None, local_files_only=False):",
          "    if local_files_only:",
          "        return os.environ['TEST_LOCAL_DIR']",
          "    open(os.environ['TEST_ONLINE_MARKER'], 'w').write('online')",
          "    return os.environ['TEST_ONLINE_DIR']",
        ].join("\n"),
      );

      const runBootstrap = (localDir: string, onlineDir: string, marker: string, reqJson: string) =>
        execFileAsync("python3", ["-c", PINNED_SNAPSHOT_BOOTSTRAP, "mlx-community/test", "a".repeat(40), reqJson], {
          env: {
            ...process.env,
            PYTHONPATH: stubPkg,
            TEST_LOCAL_DIR: localDir,
            TEST_ONLINE_DIR: onlineDir,
            TEST_ONLINE_MARKER: marker,
          },
        });

      // 1. Interrupted cache with only model-00001-of-00002.safetensors (missing index + shard 2) -> falls through to online!
      const partialShardDir = path.join(dir, "partial-shard");
      await mkdir(partialShardDir, { recursive: true });
      await writeFile(path.join(partialShardDir, "config.json"), "{}");
      await writeFile(path.join(partialShardDir, "tokenizer.json"), "{}");
      await writeFile(path.join(partialShardDir, "model-00001-of-00002.safetensors"), Buffer.alloc(32));
      const markerShard = path.join(dir, "online-shard");
      await runBootstrap(partialShardDir, completeDir, markerShard, JSON.stringify(requiredFiles));
      await expect(realpath(markerShard)).resolves.toBeTruthy();

      // 1b. Same partial-shard cache even without explicit requiredFiles list -> structural fallback also rejects numbered shard without index!
      const markerShardFallback = path.join(dir, "online-shard-fb");
      await runBootstrap(partialShardDir, completeDir, markerShardFallback, "[]");
      await expect(realpath(markerShardFallback)).resolves.toBeTruthy();

      // 2. Partial cache with tokenizer_config.json + weights but NO tokenizer.json/vocab -> falls through to online!
      const partialTokDir = path.join(dir, "partial-tok");
      await mkdir(partialTokDir, { recursive: true });
      await writeFile(path.join(partialTokDir, "config.json"), "{}");
      await writeFile(path.join(partialTokDir, "tokenizer_config.json"), "{}");
      await writeFile(path.join(partialTokDir, "model.safetensors"), Buffer.alloc(64));
      const markerTok = path.join(dir, "online-tok");
      await runBootstrap(partialTokDir, completeDir, markerTok, "[]");
      await expect(realpath(markerTok)).resolves.toBeTruthy();

      // 3. Even after online fallback, an incomplete snapshot MUST fail rather than returning a broken directory.
      const markerBrokenOnline = path.join(dir, "online-broken");
      await expect(
        runBootstrap(partialTokDir, partialTokDir, markerBrokenOnline, JSON.stringify(requiredFiles)),
      ).rejects.toThrow(/Incomplete MLX snapshot/);

      // 4. Complete cache with all pinned required files -> succeeds offline without touching online download!
      const markerComplete = path.join(dir, "online-complete");
      const { stdout } = await runBootstrap(completeDir, completeDir, markerComplete, JSON.stringify(requiredFiles));
      expect(stdout.trim()).toBe(completeDir);
      await expect(realpath(markerComplete)).rejects.toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("never downloads MLX weights in strict offline mode and reports the cache miss as MlxOfflineError", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "cloudless-mlx-offline-"));
    try {
      const stubPkg = path.join(dir, "stub");
      const incomplete = path.join(dir, "incomplete");
      const complete = path.join(dir, "complete");
      await mkdir(stubPkg, { recursive: true });
      await mkdir(incomplete, { recursive: true });
      await mkdir(complete, { recursive: true });
      const required = ["config.json", "tokenizer.json", "model.safetensors"];
      for (const rel of required) await writeFile(path.join(complete, rel), "{}");
      await writeFile(path.join(incomplete, "config.json"), "{}");
      await writeFile(
        path.join(stubPkg, "huggingface_hub.py"),
        [
          "import os",
          "def snapshot_download(repo_id, revision=None, local_files_only=False):",
          "    if local_files_only:",
          "        return os.environ['TEST_LOCAL_DIR']",
          "    open(os.environ['TEST_ONLINE_MARKER'], 'w').write('online')",
          "    return os.environ['TEST_LOCAL_DIR']",
        ].join("\n"),
      );
      const marker = path.join(dir, "went-online");
      const env = (localDir: string) => ({ ...process.env, PYTHONPATH: stubPkg, TEST_LOCAL_DIR: localDir, TEST_ONLINE_MARKER: marker });
      const runtime = new MlxRuntime(paths, hardware(), { isNetworkAllowed: () => false });
      const resolve = (localDir: string) =>
        (runtime as unknown as {
          resolvePinnedSnapshot(
            python: { cmd: string; args: string[] },
            repo: string,
            revision: string,
            requiredFiles: readonly string[],
            env: NodeJS.ProcessEnv,
            signal: AbortSignal | undefined,
            offline: boolean,
          ): Promise<string>;
        }).resolvePinnedSnapshot({ cmd: "python3", args: [] }, "mlx-community/test", "a".repeat(40), required, env(localDir), undefined, true);

      await expect(resolve(incomplete)).rejects.toBeInstanceOf(MlxOfflineError);
      await expect(realpath(marker)).rejects.toThrow();
      await expect(resolve(complete)).resolves.toBe(complete);
      await expect(realpath(marker)).rejects.toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("cancels an active manual MLX snapshot subprocess in router.stop() without falling back to llama.cpp", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "cloudless-mlx-stop-"));
    const prevEnv = process.env.CLOUDLESS_MLX_PYTHON;
    try {
      const startedMarker = path.join(dir, "started");
      const finishedMarker = path.join(dir, "finished");
      const fakePython = path.join(dir, "fake-python");
      // When probed for mlx_lm version, return 0.32.2; when running snapshot bootstrap, sleep 3s then touch finishedMarker.
      await writeFile(
        fakePython,
        [
          "#!/bin/sh",
          'if echo "$2" | grep -q "find_spec"; then echo "0.32.2"; exit 0; fi',
          `touch "${startedMarker}"`,
          "sleep 3",
          `touch "${finishedMarker}"`,
          "exit 0",
        ].join("\n"),
      );
      await chmod(fakePython, 0o755);
      process.env.CLOUDLESS_MLX_PYTHON = fakePython;

      const testPaths: CloudlessPaths = {
        ...paths,
        dataDir: dir,
        runtimeDir: path.join(dir, "runtime"),
        logsDir: path.join(dir, "logs"),
      };
      const hw = hardware();
      const llama = new FakeLlama();
      const mlx = new MlxRuntime(testPaths, hw, { platform: "darwin", arch: "arm64" });
      const router = new AdaptiveInferenceRouter(testPaths, hw, { llama, mlx });

      const loadPromise = router.ensureModelLoaded("qwen3.5-0.8b", "/models/qwen.gguf", 4096);
      loadPromise.catch(() => undefined);

      // Wait until the snapshot subprocess is definitely running.
      for (let i = 0; i < 40; i++) {
        const exists = await realpath(startedMarker).then(() => true, () => false);
        if (exists) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      await expect(realpath(startedMarker)).resolves.toBeTruthy();

      const t0 = Date.now();
      await router.stop();
      expect(Date.now() - t0).toBeLessThan(2500);
      await expect(loadPromise).rejects.toThrow(/stopped/i);
      // Stopping the router must NEVER fall back to llama.cpp or mark MLX as failed.
      expect(llama.ensureModelLoaded).not.toHaveBeenCalled();

      // Give a moment to confirm the terminated subprocess never writes finishedMarker.
      await new Promise((r) => setTimeout(r, 250));
      await expect(realpath(finishedMarker)).rejects.toThrow();
    } finally {
      if (prevEnv === undefined) delete process.env.CLOUDLESS_MLX_PYTHON;
      else process.env.CLOUDLESS_MLX_PYTHON = prevEnv;
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("credits resumable .incomplete MLX blobs matching the pinned revision ETags even when an older snapshot exists", async () => {
    const repoDir = await mkdtemp(path.join(os.tmpdir(), "cloudless-mlx-inc-"));
    try {
      const blobsDir = path.join(repoDir, "blobs");
      const targetRev = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
      const oldRev = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
      const matchingEtag = "f5a0d9dd3efa73510542a8023d610ff26be2b4b020d181cfc4bedaa1fcc5dd9e";
      const staleEtag = "0000000000000000000000000000000000000000000000000000000000000000";
      await mkdir(blobsDir, { recursive: true });
      await mkdir(path.join(repoDir, "snapshots", oldRev), { recursive: true });
      await writeFile(path.join(blobsDir, `${matchingEtag}.incomplete`), Buffer.alloc(2048));
      await writeFile(path.join(blobsDir, `${matchingEtag}.extra.incomplete`), Buffer.alloc(8192));
      await writeFile(path.join(blobsDir, `${staleEtag}.incomplete`), Buffer.alloc(4096));

      // With an older snapshot present, ONLY the exact canonical `<etag>.incomplete` (2048) is credited,
      // ignoring non-canonical suffixes (8192) and unrelated ETags (4096).
      expect(await cachedMlxRevisionBytes(repoDir, targetRev, new Set([matchingEtag]))).toBe(2048);

      // Without an ETag set, an older sibling snapshot conservatively prevents crediting ambiguous partials.
      expect(await cachedMlxRevisionBytes(repoDir, targetRev)).toBe(0);
    } finally {
      await rm(repoDir, { recursive: true, force: true });
    }
  });
});
