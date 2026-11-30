import { describe, expect, it } from "vitest";
import type { HardwareProfile } from "@cloudless/shared";
import { classifyHardwareTier } from "../hardware/profiler.js";
import { MODEL_CATALOG, recommendModelsForHardware } from "../models/catalog.js";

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
    ["Apple M1", 8, "compact", ["qwen3-0.6b", "qwen3-1.7b", "llama3.2-3b"]],
    ["Intel Core i5", 16, "standard", ["qwen3-1.7b", "gemma3-4b", "qwen3-8b"]],
    ["Apple M2 Pro", 32, "performance", ["qwen3-1.7b", "qwen3-8b", "qwen3-14b"]],
    ["Apple M5 Max", 128, "workstation", ["qwen3-1.7b", "gemma3-12b", "qwen3-32b"]],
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
});

describe("model catalog", () => {
  it("includes a downloadable GGUF and a friendly name and tagline for every model", () => {
    expect(MODEL_CATALOG.length).toBeGreaterThan(0);
    for (const model of MODEL_CATALOG) {
      const url = new URL(model.downloadUrl);
      expect(url.origin, model.id).toBe("https://huggingface.co");
      expect(decodeURIComponent(url.pathname)).toBe(`/${model.hfRepo}/resolve/main/${model.hfFile}`);
      expect(model.hfFile).toMatch(/\.gguf$/i);
      expect(Number.isSafeInteger(model.sizeBytes)).toBe(true);
      expect(model.sizeBytes).toBeGreaterThan(0);
      expect(model.displayName.trim()).not.toBe("");
      expect(model.tagline.trim()).not.toBe("");
    }
  });
});
