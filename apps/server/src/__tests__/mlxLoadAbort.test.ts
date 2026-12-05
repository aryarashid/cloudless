import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { HardwareProfile } from "@cloudless/shared";
import type { CloudlessPaths } from "../engineTypes.js";
import { MlxRuntime } from "../runtime/mlxRuntime.js";

function hardware(): HardwareProfile {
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
  };
}

/** A model server that takes a moment to exit after SIGTERM, like Python unloading MLX weights. */
class SlowExitChild extends EventEmitter {
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  kill(signal: NodeJS.Signals = "SIGTERM"): boolean {
    setTimeout(() => {
      if (this.exitCode !== null || this.signalCode !== null) return;
      this.signalCode = signal;
      this.emit("exit", null, signal);
    }, 200);
    return true;
  }
}

interface MlxInternals {
  detection: { available: boolean; command: { cmd: string; args: string[] } | null };
  server: { child: SlowExitChild; port: number; modelId: string; repo: string; exited: boolean } | null;
  activeModelId: string | null;
}

describe("MLX model switch stopped by the user", () => {
  let dir: string | null = null;
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
    dir = null;
  });

  it("clears the loading model when Stop lands while the old server is still exiting", async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "cloudless-mlx-abort-"));
    const paths: CloudlessPaths = {
      dataDir: dir,
      modelsDir: path.join(dir, "models"),
      imageModelsDir: path.join(dir, "image-models"),
      imagesDir: path.join(dir, "images"),
      runtimeDir: path.join(dir, "runtime"),
      sdRuntimeDir: path.join(dir, "runtime", "sd"),
      dbPath: path.join(dir, "cloudless.db"),
      logsDir: path.join(dir, "logs"),
    };
    const mlx = new MlxRuntime(paths, hardware(), { platform: "darwin", arch: "arm64" });
    const internals = mlx as unknown as MlxInternals;
    // MLX is installed and model A is serving.
    internals.detection = { ...internals.detection, available: true, command: { cmd: process.execPath, args: [] } };
    internals.server = { child: new SlowExitChild(), port: 1, modelId: "model-a", repo: "mlx-community/a", exited: false };
    internals.activeModelId = "model-a";

    const states: Array<{ activeModelId: string | null; loadingModelId: string | null }> = [];
    mlx.on("active_model_changed", (state) => states.push(state));

    // The user sends a message on model B, then presses Stop while A is still shutting down.
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    const result = await mlx.streamChatCompletion(
      {
        modelId: "qwen3.5-0.8b",
        modelPath: "/models/unused.gguf",
        contextLength: 4096,
        messages: [{ role: "user", content: "hi" }],
        signal: controller.signal,
      },
      () => undefined,
    );

    expect(result.aborted).toBe(true);
    // Nothing is loading any more, so the app must not keep showing "Loading" for model B.
    expect(mlx.getLoadingModelId()).toBeNull();
    expect(mlx.getActiveModelId()).toBeNull();
    expect(states.at(-1)).toEqual({ activeModelId: null, loadingModelId: null });
  });
});
