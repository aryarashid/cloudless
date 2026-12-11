import { mkdtemp, mkdir, rm, stat, writeFile } from "node:fs/promises";
import { EventEmitter } from "node:events";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { UNLIMITED_STORAGE_BUDGET_GB, type HardwareProfile } from "@cloudless/shared";
import type { CloudlessPaths, IModelManager } from "../engineTypes.js";
import { classifyHardwareTier, effectiveContextLength } from "../hardware/profiler.js";
import {
  ENGINE_MARGIN_BYTES,
  getMlxFilesForModel,
  getMlxRepoForModel,
  getMlxRevisionForModel,
  getMlxSizeBytesForModel,
  getMmprojLocalFileName,
  MLX_MODEL_BYTES,
  MLX_MODEL_FILES,
  MLX_MODEL_MAP,
  MLX_MODEL_REVISIONS,
  MODEL_CATALOG,
  recommendModelsForHardware,
} from "../models/catalog.js";
import { smartBudgetGB, StorageManager } from "../storage/storageManager.js";

const GiB = 1024 ** 3;

function machine(cpuModel: string, ram: number, disk = 200): HardwareProfile {
  const isMac = cpuModel.startsWith("Apple");
  const gpuAcceleration = isMac ? "metal" : "cpu";
  return {
    platform: isMac ? "darwin" : "win32", arch: isMac ? "arm64" : "x64",
    cpuModel, cpuCores: ram === 128 ? 18 : 8,
    totalMemoryBytes: ram * GiB, totalMemoryGB: ram, availableMemoryGB: ram * 0.75,
    freeDiskBytes: disk * GiB, freeDiskGB: disk, gpuAcceleration,
    gpuName: isMac ? cpuModel : "Integrated graphics", isAppleSilicon: isMac,
    ...classifyHardwareTier(ram, gpuAcceleration), summary: cpuModel,
  };
}

describe("hardware recommendations", () => {
  it.each([
    ["Apple M1", 8, "compact", ["qwen3.5-0.8b", "gemma4-e2b", "qwen3.5-4b"]],
    ["Intel Core i5", 16, "standard", ["qwen3.5-2b", "gemma4-e4b", "qwen3.5-9b"]],
    ["Apple M2 Pro", 32, "performance", ["qwen3.5-2b", "gpt-oss-20b", "gemma4-26b-a4b"]],
    ["Apple M5 Max", 128, "workstation", ["qwen3.5-2b", "gemma4-26b-a4b", "qwen4-35b-a3b"]],
  ] as const)("recommends a fitting trio for %s with %i GB", (cpu, ram, tier, ids) => {
    const profile = machine(cpu, ram);
    expect(profile.tier).toBe(tier);
    expect(profile.tierLabel.trim()).not.toBe("");
    const picks = recommendModelsForHardware(profile);
    expect(picks.map(({ role }) => role)).toEqual(["fast", "balanced", "smart"]);
    expect(picks.map(({ model }) => model.id)).toEqual(ids);
    for (const { model } of picks) expect(model.minRamGB).toBeLessThanOrEqual(ram);
  });

  it.each([4, 5.9, 8, 12, 16, 23, 23.9, 32, 128])("only picks models that fit %i GB of RAM", (ram) => {
    const picks = recommendModelsForHardware(machine("Apple Silicon", ram));
    expect(picks[0]?.role).toBe("fast");
    expect(picks.every(({ model }) => model.minRamGB <= ram)).toBe(true);
  });

  it("returns no recommendations below the smallest model’s minimum RAM", () => {
    expect(recommendModelsForHardware(machine("Intel", 3))).toEqual([]);
  });

  it("still offers a usable model with 5 GB free and reserves 4 GB for the machine", () => {
    const profile = machine("Apple M5 Max", 128, 5);
    const picks = recommendModelsForHardware(profile);
    expect(picks[0]?.role).toBe("fast");
    const bytes = picks.reduce((sum, { model }) => sum + model.sizeBytes, 0);
    expect(bytes).toBeLessThanOrEqual(profile.freeDiskBytes - 4 * GiB);
  });

  it("falls back to the full standard trio on a 23 GB machine too small for the 26B model", () => {
    const picks = recommendModelsForHardware(machine("Apple M4 Pro", 23));
    expect(picks.map(({ model }) => model.id)).toEqual(["qwen3.5-2b", "gemma4-e4b", "qwen3.5-9b"]);
  });

  it.each([8, 16, 32, 64, 128])("never recommends more than fits the disk minus 4 GiB (%i GB RAM, 30 GB free)", (ram) => {
    const profile = machine("Apple Silicon", ram, 30);
    const bytes = recommendModelsForHardware(profile).reduce((sum, { model }) => sum + model.sizeBytes, 0);
    expect(bytes).toBeGreaterThan(0);
    expect(bytes).toBeLessThanOrEqual(profile.freeDiskBytes - 4 * GiB);
  });

  it.each([[32, 40], [32, 60], [64, 60]])(
    "only recommends models the Automatic storage limit lets in, in download order (%i GB RAM, %i GB free)",
    (ram, disk) => {
      let free = disk * GiB;
      let used = 0;
      for (const { model } of recommendModelsForHardware(machine("Apple Silicon", ram, disk), new Set())) {
        expect(used + model.sizeBytes, model.id).toBeLessThanOrEqual(smartBudgetGB(free / GiB, used / GiB) * GiB);
        free -= model.sizeBytes;
        used += model.sizeBytes;
      }
    },
  );

  /** The first pick the Automatic limit would refuse, downloading in order with `engines` bytes already in use. */
  function firstRefused(picks: ReturnType<typeof recommendModelsForHardware>, freeBytes: number, engines: number): string | null {
    let used = engines;
    let free = freeBytes - engines;
    for (const { model } of picks) {
      if (used + model.sizeBytes > smartBudgetGB(free / GiB, used / GiB) * GiB) return model.id;
      free -= model.sizeBytes;
      used += model.sizeBytes;
    }
    return null;
  }

  it.each([8, 16, 32, 64, 128])("stays inside the Automatic limit at every disk size, whatever the engines take (%i GB RAM)", (ram) => {
    const refused: string[] = [];
    // Steps of 0.05 GB: the limit is rounded down to a whole GB, so a pick can fit at one size and not at the next.
    for (let step = 100; step <= 4000; step += 1) {
      const disk = step / 20;
      const picks = recommendModelsForHardware(machine("Apple Silicon", ram, disk), new Set());
      expect(picks.length, `${disk} GB free`).toBeGreaterThan(0);
      for (const part of [0, 0.25, 0.5, 0.75, 1]) {
        const id = firstRefused(picks, disk * GiB, part * ENGINE_MARGIN_BYTES);
        if (id) refused.push(`${disk} GB free, ${part} of the engine margin: ${id}`);
      }
    }
    expect(refused).toEqual([]);
  }, 20_000); // 19,505 disk and engine combinations per RAM size.

  it.each([16, 32, 64])("keeps the same pick while its models download, one after another (%i GB RAM)", (ram) => {
    for (let disk = 16; disk <= 120; disk += 1) {
      // The model manager adds what is on disk back into free space, so the profile stays the same.
      const profile = machine("Apple Silicon", ram, disk);
      const ids = recommendModelsForHardware(profile, new Set()).map(({ model }) => model.id);
      for (let done = 1; done <= ids.length; done += 1) {
        const picks = recommendModelsForHardware(profile, new Set(ids.slice(0, done)));
        expect(picks.map(({ model }) => model.id), `${disk} GB free, ${done} installed`).toEqual(ids);
      }
    }
  });

  it("keeps recommending an installed trio that the Automatic limit would not let in again", () => {
    const trio = ["qwen3.5-2b", "gpt-oss-20b", "gemma4-26b-a4b"];
    // 27.8 GB of models on disk and 12 GB free: the model manager reports the two together.
    const profile = machine("Apple M2 Pro", 32, 40);
    expect(recommendModelsForHardware(profile, new Set(trio)).map(({ model }) => model.id)).toEqual(trio);
    // The same machine with nothing installed gets a smaller trio that fits the Automatic limit in download order.
    const fresh = recommendModelsForHardware(profile, new Set());
    expect(fresh.map(({ model }) => model.id)).not.toEqual(trio);
    expect(firstRefused(fresh, profile.freeDiskBytes, ENGINE_MARGIN_BYTES)).toBeNull();
  });

  it("counts every installed model against the limit, not only the ones in the pick", () => {
    const ids = (installed: string[], budgetGB?: number) =>
      recommendModelsForHardware(machine("Apple M2 Pro", 32, 100), new Set(installed), budgetGB).map(({ model }) => model.id);
    expect(ids([])).toEqual(["qwen3.5-2b", "gpt-oss-20b", "gemma4-26b-a4b"]);
    // 32.7 GB of other models on disk: the limit would refuse the 26B Smart model, so the pick steps down to what fits.
    const constrained = ids(["qwen3.8-27b", "gemma4-31b"]);
    expect(constrained).not.toContain("gemma4-26b-a4b");
    expect(constrained.length).toBeGreaterThan(0);
  });

  it("follows a storage limit the user set instead of the Automatic one", () => {
    const ids = (ram: number, disk: number, budgetGB: number, installed: string[] = []) =>
      recommendModelsForHardware(machine("Apple M2 Pro", ram, disk), new Set(installed), budgetGB).map(({ model }) => model.id);
    // A 12 GB limit on a roomy disk lets the standard trio in and refuses the larger Smart models.
    expect(ids(32, 100, 12)).toEqual(["qwen3.5-2b", "gemma4-e4b", "qwen3.5-9b"]);
    expect(ids(32, 100, 40)).toEqual(["qwen3.5-2b", "gpt-oss-20b", "gemma4-26b-a4b"]);
    // Raised after the Automatic limit refused the 26B Smart model: the larger trio stays the pick.
    expect(ids(32, 60, 0, ["qwen3.5-2b", "gpt-oss-20b"])).not.toContain("gemma4-26b-a4b");
    expect(ids(32, 60, 40, ["qwen3.5-2b", "gpt-oss-20b"])).toEqual(["qwen3.5-2b", "gpt-oss-20b", "gemma4-26b-a4b"]);
    // Unlimited leaves only the disk rule.
    expect(ids(32, 40, UNLIMITED_STORAGE_BUDGET_GB)).toEqual(["qwen3.5-2b", "gpt-oss-20b", "gemma4-26b-a4b"]);
  });

  it("leaves the pick alone for a caller that does not say what is installed", () => {
    const picks = recommendModelsForHardware(machine("Apple M2 Pro", 32, 40));
    expect(picks.map(({ model }) => model.id)).toEqual(["qwen3.5-2b", "gpt-oss-20b", "gemma4-26b-a4b"]);
  });

  it("lowers the context window to CLOUDLESS_DEV_CONTEXT_CAP in development, and never in a packaged app", () => {
    const cap = (value: string, more: NodeJS.ProcessEnv = {}) => ({ CLOUDLESS_DEV_CONTEXT_CAP: value, ...more });
    expect(effectiveContextLength(32_768, "workstation", {})).toBe(32_768);
    // A large computer standing in for a small one.
    expect(effectiveContextLength(32_768, "workstation", cap("8192"))).toBe(8192);
    expect(effectiveContextLength(32_768, "workstation", cap(" 4096 "))).toBe(4096);
    // An upper bound only: it never raises the tier's cap or a model's own length.
    expect(effectiveContextLength(32_768, "standard", cap("16384"))).toBe(8192);
    expect(effectiveContextLength(4096, "workstation", cap("8192"))).toBe(4096);
    // The floor every model gets still holds.
    expect(effectiveContextLength(32_768, "workstation", cap("1000"))).toBe(2048);
    for (const junk of ["", " ", "0", "-8192", "8k", "8192.5", "1e4", "0x2000", "Infinity"]) {
      expect(effectiveContextLength(32_768, "workstation", cap(junk)), JSON.stringify(junk)).toBe(32_768);
    }
    expect(effectiveContextLength(32_768, "workstation", cap("8192", { CLOUDLESS_PACKAGED: "1" }))).toBe(32_768);
    // With no env given it reads the server's own.
    const before = process.env.CLOUDLESS_DEV_CONTEXT_CAP;
    const packaged = process.env.CLOUDLESS_PACKAGED;
    try {
      delete process.env.CLOUDLESS_PACKAGED;
      process.env.CLOUDLESS_DEV_CONTEXT_CAP = "8192";
      expect(effectiveContextLength(32_768, "workstation")).toBe(8192);
      process.env.CLOUDLESS_PACKAGED = "1";
      expect(effectiveContextLength(32_768, "workstation")).toBe(32_768);
    } finally {
      if (before === undefined) delete process.env.CLOUDLESS_DEV_CONTEXT_CAP;
      else process.env.CLOUDLESS_DEV_CONTEXT_CAP = before;
      if (packaged === undefined) delete process.env.CLOUDLESS_PACKAGED;
      else process.env.CLOUDLESS_PACKAGED = packaged;
    }
  });
});

/** Live-checked on Hugging Face: [id, family, repo, file, bytes, minRamGB, role, mlx repo]. */
const EXPECTED = [
  ["qwen3.5-0.8b", "Qwen", "unsloth/Qwen3.5-0.8B-GGUF", "Qwen3.5-0.8B-Q4_K_M.gguf", 532517120, 4, "fast", "mlx-community/Qwen3.5-0.8B-4bit"],
  ["qwen3.5-2b", "Qwen", "unsloth/Qwen3.5-2B-GGUF", "Qwen3.5-2B-Q4_K_M.gguf", 1280835840, 6, "fast", "mlx-community/Qwen3.5-2B-4bit"],
  ["gemma4-e2b", "Gemma", "unsloth/gemma-4-E2B-it-GGUF", "gemma-4-E2B-it-Q4_K_M.gguf", 3106738272, 6, "balanced", "mlx-community/gemma-4-e2b-it-4bit"],
  ["qwen3.5-4b", "Qwen", "unsloth/Qwen3.5-4B-GGUF", "Qwen3.5-4B-Q4_K_M.gguf", 2740937888, 8, "balanced", "mlx-community/Qwen3.5-4B-4bit"],
  ["gemma4-e4b", "Gemma", "unsloth/gemma-4-E4B-it-GGUF", "gemma-4-E4B-it-Q4_K_M.gguf", 4977171584, 10, "balanced", "mlx-community/gemma-4-e4b-it-4bit"],
  ["deepseek-r1-8b", "DeepSeek", "unsloth/DeepSeek-R1-0528-Qwen3-8B-GGUF", "DeepSeek-R1-0528-Qwen3-8B-Q4_K_M.gguf", 5027785216, 12, "smart", "mlx-community/DeepSeek-R1-0528-Qwen3-8B-4bit"],
  ["qwen3.5-9b", "Qwen", "unsloth/Qwen3.5-9B-GGUF", "Qwen3.5-9B-Q4_K_M.gguf", 5680522464, 14, "balanced", "mlx-community/Qwen3.5-9B-4bit"],
  ["gemma4-12b", "Gemma", "unsloth/gemma-4-12b-it-GGUF", "gemma-4-12b-it-Q4_K_M.gguf", 7121861440, 16, "balanced", "mlx-community/gemma-4-12B-it-4bit"],
  ["hermes-4-14b", "Hermes", "bartowski/NousResearch_Hermes-4-14B-GGUF", "NousResearch_Hermes-4-14B-Q4_K_M.gguf", 9001753536, 16, "balanced", "mlx-community/Hermes-4-14B-4bit"],
  ["phi-4-reasoning-plus", "Phi", "unsloth/Phi-4-reasoning-plus-GGUF", "Phi-4-reasoning-plus-Q4_K_M.gguf", 9053117120, 16, "smart", "mlx-community/Phi-4-reasoning-plus-4bit"],
  ["gpt-oss-20b", "OpenAI", "unsloth/gpt-oss-20b-GGUF", "gpt-oss-20b-Q4_K_M.gguf", 11624759488, 20, "balanced", "mlx-community/gpt-oss-20b-MXFP4-Q4"],
  ["devstral-small-2507", "Mistral", "unsloth/Devstral-Small-2507-GGUF", "Devstral-Small-2507-Q4_K_M.gguf", 14333918432, 24, "smart", "mlx-community/Devstral-Small-2507-4bit"],
  ["mistral-small-3.2-24b", "Mistral", "unsloth/Mistral-Small-3.2-24B-Instruct-2506-GGUF", "Mistral-Small-3.2-24B-Instruct-2506-Q4_K_M.gguf", 14333922848, 24, "smart", "mlx-community/Mistral-Small-3.2-24B-Instruct-2506-4bit"],
  ["inkling-2-mini", "Inkling", "unsloth/Inkling-2-Mini-GGUF", "Inkling-2-Mini-UD-Q4_K_M.gguf", 16610544608, 28, "smart", "mlx-community/Inkling-2-Mini-4bit"],
  ["gemma4-26b-a4b", "Gemma", "unsloth/gemma-4-26B-A4B-it-GGUF", "gemma-4-26B-A4B-it-UD-Q4_K_M.gguf", 16947541728, 24, "balanced", "mlx-community/gemma-4-26b-a4b-it-4bit"],
  ["qwen3.8-27b", "Qwen", "unsloth/Qwen3.8-27B-GGUF", "Qwen3.8-27B-UD-Q4_K_M.gguf", 16564259744, 32, "smart", "mlx-community/Qwen3.8-27B-4bit"],
  ["glm-4.7-flash", "GLM", "unsloth/GLM-4.7-Flash-GGUF", "GLM-4.7-Flash-Q4_K_M.gguf", 18312339808, 28, "balanced", "mlx-community/GLM-4.7-Flash-4bit"],
  ["qwen3-coder-30b-a3b", "Qwen", "unsloth/Qwen3-Coder-30B-A3B-Instruct-GGUF", "Qwen3-Coder-30B-A3B-Instruct-Q4_K_M.gguf", 18556689568, 28, "smart", "mlx-community/Qwen3-Coder-30B-A3B-Instruct-4bit"],
  ["gemma4-31b", "Gemma", "unsloth/gemma-4-31B-it-GGUF", "gemma-4-31B-it-Q4_K_M.gguf", 18323733440, 36, "smart", "mlx-community/gemma-4-31b-it-4bit"],
  ["qwen3.5-35b-a3b", "Qwen", "unsloth/Qwen3.5-35B-A3B-GGUF", "Qwen3.5-35B-A3B-Q4_K_M.gguf", 22016023168, 32, "smart", "mlx-community/Qwen3.5-35B-A3B-4bit"],
  ["nemotron-3.5-lightning-30b", "NVIDIA", "unsloth/NVIDIA-Nemotron-3.5-Lightning-30B-A3B-GGUF", "NVIDIA-Nemotron-3.5-Lightning-30B-A3B-UD-Q4_K_M.gguf", 25266255936, 32, "smart", "mlx-community/NVIDIA-Nemotron-3.5-Lightning-30B-A3B-4bit"],
  ["laguna-xs-2.1", "Poolside", "poolside/Laguna-XS-2.1-GGUF", "Laguna-XS-2.1-Q4_K_M.gguf", 20274300032, 36, "smart", "mlx-community/Laguna-XS-2.1-4bit"],
  ["qwen3.6-35b-a3b", "Qwen", "unsloth/Qwen3.6-35B-A3B-GGUF", "Qwen3.6-35B-A3B-UD-Q4_K_M.gguf", 22134528992, 36, "smart", "mlx-community/Qwen3.6-35B-A3B-4bit"],
  ["minicpm5-2b", "MiniCPM", "openbmb/MiniCPM5-2B-GGUF", "MiniCPM5-2B-Q4_K_M.gguf", 1561318368, 8, "balanced", null],
  ["ternary-bonsai-2.5-27b", "Bonsai", "prism-ml/Ternary-Bonsai-2.5-27B-GGUF", "Ternary-Bonsai-2.5-27B-Q2_0.gguf", 7673194848, 16, "smart", null],
  ["mellum2.1-12b", "Mellum", "JetBrains/Mellum2.1-12B-A2.5B-Thinking-GGUF", "Mellum2.1-12B-A2.5B-Thinking-Q4_K_M.gguf", 8071295264, 16, "smart", null],
  ["nemotron-3.5-bolt-e4b", "NVIDIA", "nvidia/NVIDIA-Nemotron-3.5-Bolt-E4B-4GB", "Nemotron-3.5-Bolt-E4B-Q4_K_M.gguf", 6180446624, 16, "balanced", null],
  ["phi-4-mini", "Phi", "bartowski/microsoft_Phi-4-mini-instruct-GGUF", "microsoft_Phi-4-mini-instruct-Q4_K_M.gguf", 2491874688, 6, "fast", "mlx-community/Phi-4-mini-instruct-4bit"],
  ["mimo-v2.6-distill-9b", "MiMo", "bartowski/MiMo-V2.6-Distill-Qwen-9B-GGUF", "MiMo-V2.6-Distill-Qwen-9B-Q4_K_M.gguf", 5841049120, 12, "smart", null],
  ["ornith-1.0-9b", "Ornith", "unsloth/Ornith-1.0-9B-GGUF", "Ornith-1.0-9B-Q4_K_M.gguf", 5701067872, 12, "smart", "mlx-community/Ornith-1.0-9B-4bit"],
  ["flint-1.1-40b", "Flint", "unsloth/flint-v1.1-GGUF", "flint-v1.1-UD-Q4_K_XL.gguf", 25105479424, 36, "smart", null],
  ["qwen4-35b-a3b", "Qwen", "lmstudio-community/Qwen4-35B-A3B-GGUF", "Qwen4-35B-A3B-Q4_K_M.gguf", 36078191840, 48, "smart", "mlx-community/Qwen4-35B-A3B-4bit"],
  ["qwen3-coder-next-80b", "Qwen", "unsloth/Qwen3-Coder-Next-GGUF", "Qwen3-Coder-Next-Q4_K_M.gguf", 48528320544, 64, "smart", "mlx-community/Qwen3-Coder-Next-4bit"],
  ["gpt-oss-120b", "OpenAI", "ggml-org/gpt-oss-120b-GGUF", "gpt-oss-120b-MXFP4.gguf", 63387346208, 80, "smart", "mlx-community/gpt-oss-120b-MXFP4-Q4"],
  ["spark-x2.6-4b", "Spark", "XHToken/Spark-X2.6-4B-GGUF", "Spark-X2.6-4B-Q4_K_M.gguf", 3543441312, 8, "balanced", null],
  ["minicpm5-15b-a2.5b", "MiniCPM", "openbmb/MiniCPM5-15B-A2.5B-GGUF", "MiniCPM5-15B-A2.5B-Q4_K_M.gguf", 9115883936, 16, "smart", null],
  ["muse-glimmer-30b", "Muse", "meta-models/Muse-Glimmer-30B-GGUF", "Muse-Glimmer-30B-KQuant-17GB-Q4_K_M.gguf", 16756683904, 32, "smart", null],
  ["nemotron-3.5-super-vl-120b", "NVIDIA", "ggml-org/NVIDIA-Nemotron-3.5-Super-VL-120B-A12B-GGUF", "NVIDIA-Nemotron-3.5-Super-VL-120B-A12B-Q4_0.gguf", 72101548000, 96, "smart", null],
] as const;

describe("model catalog", () => {
  it("is the curated multi-family lineup with live-checked files, sizes, and pinned MLX revisions", () => {
    expect(MODEL_CATALOG.map((m) => m.id)).toEqual(EXPECTED.map(([id]) => id));
    for (const [id, family, repo, file, bytes, minRamGB, role, mlx] of EXPECTED) {
      const model = MODEL_CATALOG.find((m) => m.id === id)!;
      expect(model, id).toMatchObject({ family, hfRepo: repo, hfFile: file, sizeBytes: bytes, minRamGB, role });
      if (mlx === null) {
        expect(MLX_MODEL_MAP[id]).toBeUndefined();
        expect(getMlxRepoForModel(id)).toBeNull();
        expect(getMlxRevisionForModel(id)).toBeNull();
        expect(getMlxSizeBytesForModel(id)).toBeNull();
        expect(getMlxFilesForModel(id)).toBeNull();
        continue;
      }
      expect(MLX_MODEL_MAP[id]).toBe(mlx);
      expect(getMlxRepoForModel(id)).toBe(mlx);
      expect(MLX_MODEL_REVISIONS[id], id).toMatch(/^[a-f0-9]{40}$/);
      expect(getMlxRevisionForModel(id), id).toBe(MLX_MODEL_REVISIONS[id]);
      expect(Number.isSafeInteger(MLX_MODEL_BYTES[id]), id).toBe(true);
      expect(MLX_MODEL_BYTES[id], id).toBeGreaterThan(0);
      expect(getMlxSizeBytesForModel(id), id).toBe(MLX_MODEL_BYTES[id]);
      expect(MLX_MODEL_FILES[id]!.length, id).toBeGreaterThanOrEqual(4);
      expect(getMlxFilesForModel(id), id).toBe(MLX_MODEL_FILES[id]);
    }
    expect(Object.keys(MLX_MODEL_MAP).sort()).toEqual(EXPECTED.filter((entry) => entry[7] !== null).map(([id]) => id).sort());
    expect(Object.keys(MLX_MODEL_REVISIONS).sort()).toEqual(EXPECTED.filter((entry) => entry[7] !== null).map(([id]) => id).sort());
    expect(Object.keys(MLX_MODEL_BYTES).sort()).toEqual(EXPECTED.filter((entry) => entry[7] !== null).map(([id]) => id).sort());
    expect(Object.keys(MLX_MODEL_FILES).sort()).toEqual(EXPECTED.filter((entry) => entry[7] !== null).map(([id]) => id).sort());
    expect(MODEL_CATALOG.find((m) => m.id === "gemma4-26b-a4b")!.quantization).toBe("UD-Q4_K_M");
    expect(MODEL_CATALOG.find((m) => m.id === "inkling-2-mini")!.quantization).toBe("UD-Q4_K_M");
    expect(new Set(MODEL_CATALOG.map((m) => m.shortName)).size).toBe(MODEL_CATALOG.length);
  });

  it("includes a downloadable GGUF and a friendly name and tagline for every model", () => {
    expect(MODEL_CATALOG.length).toBeGreaterThan(0);
    for (const model of MODEL_CATALOG) {
      const url = new URL(model.downloadUrl);
      expect(url.origin, model.id).toBe("https://huggingface.co");
      expect(model.hfRevision, model.id).toMatch(/^[a-f0-9]{40}$/);
      expect(model.sha256, model.id).toMatch(/^[a-f0-9]{64}$/);
      expect(decodeURIComponent(url.pathname)).toBe(`/${model.hfRepo}/resolve/${model.hfRevision}/${model.hfFile}`);
      expect(model.hfFile).toMatch(/\.gguf$/i);
      expect(Number.isSafeInteger(model.sizeBytes)).toBe(true);
      expect(model.sizeBytes).toBeGreaterThan(0);
      expect(model.displayName.trim()).not.toBe("");
      expect(model.tagline.trim()).not.toBe("");
      if (model.mmproj) {
        const mmUrl = new URL(model.mmproj.downloadUrl);
        expect(mmUrl.origin, `${model.id} mmproj`).toBe("https://huggingface.co");
        expect(model.mmproj.sha256, `${model.id} mmproj`).toMatch(/^[a-f0-9]{64}$/);
        expect(decodeURIComponent(mmUrl.pathname)).toBe(`/${model.hfRepo}/resolve/${model.hfRevision}/${model.mmproj.hfFile}`);
        expect(model.mmproj.hfFile).toMatch(/\.gguf$/i);
        expect(Number.isSafeInteger(model.mmproj.sizeBytes)).toBe(true);
        expect(model.mmproj.sizeBytes).toBeGreaterThan(0);
      }
    }
    const mmprojLocalNames = MODEL_CATALOG.map((m) => getMmprojLocalFileName(m)).filter((n): n is string => n !== null);
    expect(mmprojLocalNames.length).toBeGreaterThanOrEqual(12);
    expect(new Set(mmprojLocalNames).size).toBe(mmprojLocalNames.length);
  });
});

/* --------------------------- legacy model files --------------------------- */

class EmptyModelManager extends EventEmitter {
  getModels() { return []; }
  getModel() { return undefined; }
  getInstalledModels() { return []; }
  getRecommendedModels() { return []; }
  async initialize() {}
}

describe("legacy model files in storage", () => {
  let root = "";
  afterEach(async () => {
    if (root) await rm(root, { recursive: true, force: true });
    root = "";
  });

  async function setup() {
    root = await mkdtemp(path.join(os.tmpdir(), "cloudless-legacy-"));
    const dir = (name: string) => path.join(root, name);
    const paths = {
      dataDir: root, modelsDir: dir("models"), imageModelsDir: dir("image-models"), imagesDir: dir("images"),
      logsDir: dir("logs"), runtimeDir: dir("runtime"), sdRuntimeDir: dir("sd-runtime"), dbPath: dir("cloudless.db"),
    } as unknown as CloudlessPaths;
    await mkdir(paths.modelsDir, { recursive: true });
    const write = (name: string, bytes: number) => writeFile(path.join(paths.modelsDir, name), Buffer.alloc(bytes));
    await write("Qwen3-1.7B-Q4_K_M.gguf", 300);
    await write("gemma-3-12b-it-Q4_K_M.gguf", 200);
    await write("Qwen3.5-2B-Q4_K_M.gguf", 100); // current catalog file
    await write("qwen3.5-2b--mmproj-F16.gguf", 120); // current catalog vision projector
    await write("Qwen3.5-9B-Q4_K_M.gguf.part", 50); // unfinished download
    await writeFile(path.join(root, "outside.gguf"), "x");
    const manager = new StorageManager(paths, machine("Apple M4", 16), {
      modelManager: new EmptyModelManager() as unknown as IModelManager,
    });
    return { paths, manager };
  }

  it("lists leftover GGUFs from older versions as deletable chat models, and nothing else", async () => {
    const { manager } = await setup();
    const legacy = (await manager.getSummary()).items.filter((item) => item.id.startsWith("legacy:"));
    expect(legacy.map((item) => item.id).sort()).toEqual(["legacy:Qwen3-1.7B-Q4_K_M.gguf", "legacy:gemma-3-12b-it-Q4_K_M.gguf"]);
    for (const item of legacy) {
      expect(item).toMatchObject({ kind: "chat_model", deletable: true });
      expect(item.label).toMatch(/older model/);
    }
    expect(legacy.find((item) => item.id === "legacy:Qwen3-1.7B-Q4_K_M.gguf")!.bytes).toBe(300);
  });

  it("deletes only a real leftover GGUF directly inside the models folder", async () => {
    const { paths, manager } = await setup();
    for (const bad of [
      "legacy:Qwen3.5-2B-Q4_K_M.gguf", // catalog-owned
      "legacy:../outside.gguf",
      "legacy:Qwen3.5-9B-Q4_K_M.gguf.part",
      "legacy:missing.gguf",
      "legacy:",
      "Qwen3-1.7B-Q4_K_M.gguf",
    ]) {
      expect(await manager.deleteLegacyModelFile(bad), bad).toBe(false);
    }
    await expect(stat(path.join(paths.modelsDir, "Qwen3.5-2B-Q4_K_M.gguf"))).resolves.toBeTruthy();
    await expect(stat(path.join(root, "outside.gguf"))).resolves.toBeTruthy();

    expect(await manager.deleteLegacyModelFile("legacy:Qwen3-1.7B-Q4_K_M.gguf")).toBe(true);
    await expect(stat(path.join(paths.modelsDir, "Qwen3-1.7B-Q4_K_M.gguf"))).rejects.toThrow();
    const ids = (await manager.getSummary()).items.map((item) => item.id);
    expect(ids).not.toContain("legacy:Qwen3-1.7B-Q4_K_M.gguf");
    expect(ids).toContain("legacy:gemma-3-12b-it-Q4_K_M.gguf");
  });
});
