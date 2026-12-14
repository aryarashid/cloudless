import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CONTEXT_WINDOW_CHOICES } from "@cloudless/shared";
import {
  automaticContextWindowFor,
  effectiveContextLength,
  applyContextWindowSetting,
} from "../hardware/profiler.js";
import { getModelDefinition } from "../models/catalog.js";
import {
  kvQuantFor,
  LONG_CONTEXT_PROFILES,
  llamaLongContextSettings,
  longContextMaxTokens,
  longContextNote,
  longContextPackRepos,
  longContextTierFor,
} from "../models/longContext.js";
import { rankModelForHardware } from "../models/ranker.js";
import { buildServerArgs, parseRuntimeFeatures } from "../runtime/llamaRuntime.js";
import { thinkingFields } from "../runtime/mlxRuntime.js";
import { chatTemplateKwargs } from "../runtime/modelControls.js";
import {
  buildMlxServeArgs,
  ensureMlxServe,
  macOSRunsMlxServe,
  MLX_SERVE_KEY_ENV,
  mlxServeAllowed,
  parseMacOSVersion,
  PINNED_MLX_SERVE,
} from "../runtime/mlxServe.js";

const QWEN4 = "qwen4-35b-a3b";

describe("long-context tiers", () => {
  it("picks a tier by memory and keeps Macs under 64 GB on the ordinary caps", () => {
    expect(longContextTierFor(QWEN4, 128)?.maxTokens).toBe(1_048_576);
    expect(longContextTierFor(QWEN4, 96)?.maxTokens).toBe(1_048_576);
    expect(longContextTierFor(QWEN4, 64)?.maxTokens).toBe(524_288);
    expect(longContextTierFor(QWEN4, 48)).toBeNull();
    expect(longContextTierFor(QWEN4, undefined)).toBeNull();
    expect(longContextTierFor("some-other-model", 128)).toBeNull();
  });

  it("offers 1M only on 96 GB and larger Macs", () => {
    expect(longContextMaxTokens(QWEN4, 128)).toBe(1_048_576);
    expect(longContextMaxTokens(QWEN4, 96)).toBe(1_048_576);
    expect(longContextMaxTokens(QWEN4, 64)).toBe(524_288);
    expect(longContextMaxTokens(QWEN4, 48)).toBe(65_536);
    expect(longContextMaxTokens("some-other-model", 128)).toBeNull();
  });

  it("uses only windows the context menu offers, ordered largest Mac first", () => {
    for (const profile of Object.values(LONG_CONTEXT_PROFILES)) {
      let previous = Infinity;
      for (const tier of profile.tiers) {
        expect(tier.minMemoryGB).toBeLessThan(previous);
        previous = tier.minMemoryGB;
        expect(CONTEXT_WINDOW_CHOICES).toContain(tier.automaticTokens);
        expect(CONTEXT_WINDOW_CHOICES).toContain(tier.maxTokens);
        expect(tier.automaticTokens).toBeLessThanOrEqual(tier.maxTokens);
        expect(tier.note).not.toMatch(/TBD|—/);
        expect(tier.llamaNote).not.toMatch(/TBD|—/);
        expect(tier.pack.revision).toMatch(/^[0-9a-f]{40}$/);
        expect(tier.pack.files).toContain("config.json");
        expect(tier.pack.files).toContain("model.safetensors.index.json");
      }
      expect(CONTEXT_WINDOW_CHOICES).toContain(profile.smallMacMaxTokens);
      expect(profile.smallMacNote).not.toMatch(/—/);
    }
  });

  it("lists each weights repo once", () => {
    expect(longContextPackRepos(QWEN4)).toEqual([
      "mlx-community/Qwen4-35B-A3B-oQ6e-mtp",
      "mlx-community/Qwen4-35B-A3B-oQ4e-mtp",
    ]);
    expect(longContextPackRepos("some-other-model")).toEqual([]);
  });

  it("quantizes the KV cache only above each tier's threshold", () => {
    const tier64 = longContextTierFor(QWEN4, 64)!;
    expect(kvQuantFor(tier64, tier64.automaticTokens)).toBe("off");
    expect(kvQuantFor(tier64, tier64.maxTokens)).toBe("8");
    const tier128 = longContextTierFor(QWEN4, 128)!;
    expect(kvQuantFor(tier128, 1_048_576)).toBe("off");
  });

  it("gives llama.cpp the same window, with 8-bit KV where the tier needs it", () => {
    expect(llamaLongContextSettings("some-other-model", 64, 32_768)).toEqual({ contextTokens: 32_768 });
    expect(llamaLongContextSettings(QWEN4, 64, 262_144)).toEqual({ contextTokens: 262_144 });
    expect(llamaLongContextSettings(QWEN4, 64, 524_288)).toEqual({ contextTokens: 524_288, kvCacheType: "q8_0" });
    expect(llamaLongContextSettings(QWEN4, 48, 65_536)).toEqual({ contextTokens: 65_536 });
  });

  it("adds 8-bit KV flags to llama-server only with Flash Attention on Metal or CUDA", () => {
    const features = parseRuntimeFeatures("--flash-attn [on|off|auto]\n--parallel N\n");
    const base = {
      modelPath: "/m.gguf", mmprojPath: null, port: 1, contextSize: 524_288, tier: "workstation" as const,
      gpuOffload: true, backend: "metal" as const, backendConfirmed: true, features,
    };
    const args = buildServerArgs({ ...base, kvCacheType: "q8_0" });
    expect(args.join(" ")).toContain("--cache-type-k q8_0 --cache-type-v q8_0");
    expect(buildServerArgs(base)).not.toContain("--cache-type-k");
    expect(buildServerArgs({ ...base, backend: "vulkan", kvCacheType: "q8_0" })).not.toContain("--cache-type-k");
  });
});

describe("long-context windows in the profiler", () => {
  afterEach(() => applyContextWindowSetting({}));
  const qwen4 = getModelDefinition(QWEN4)!;

  it("gives Qwen 4 its tier's automatic window", () => {
    expect(automaticContextWindowFor(qwen4, { tier: "workstation", totalMemoryGB: 128 }, {})).toBe(1_048_576);
    expect(automaticContextWindowFor(qwen4, { tier: "workstation", totalMemoryGB: 96 }, {})).toBe(524_288);
    expect(automaticContextWindowFor(qwen4, { tier: "workstation", totalMemoryGB: 64 }, {})).toBe(262_144);
    expect(effectiveContextLength(qwen4.contextLength, "workstation", {}, 64, QWEN4)).toBe(262_144);
  });

  it("keeps Macs under 64 GB on the tier cap", () => {
    expect(automaticContextWindowFor(qwen4, { tier: "workstation", totalMemoryGB: 48 }, {})).toBe(
      effectiveContextLength(qwen4.contextLength, "workstation", {}, 48),
    );
  });

  it("caps a chosen window at what the Mac holds", () => {
    applyContextWindowSetting({ modelControls: { [QWEN4]: { contextWindowTokens: 1_048_576 } } });
    expect(effectiveContextLength(qwen4.contextLength, "workstation", {}, 64, QWEN4)).toBe(524_288);
    expect(effectiveContextLength(qwen4.contextLength, "workstation", {}, 48, QWEN4)).toBe(65_536);
    expect(effectiveContextLength(qwen4.contextLength, "workstation", {}, 128, QWEN4)).toBe(1_048_576);
  });

  it("still honors the development cap", () => {
    expect(automaticContextWindowFor(qwen4, { tier: "workstation", totalMemoryGB: 128 }, { CLOUDLESS_DEV_CONTEXT_CAP: "8192" })).toBe(8192);
  });

  it("describes long context in the model list on Apple silicon only, with the engine's read times", () => {
    const mac = { tier: "workstation", totalMemoryGB: 128, isAppleSilicon: true, cpuModel: "Apple M5 Max", gpuAcceleration: "metal" };
    const fastNote = longContextNote(QWEN4, 128, true);
    const llamaNote = longContextNote(QWEN4, 128, false);
    expect(fastNote).not.toBe(llamaNote);
    expect(llamaNote).toMatch(/llama\.cpp/);
    const previous = process.env.CLOUDLESS_MAC_APP_STORE;
    const previousPath = process.env.CLOUDLESS_MLX_SERVE_PATH;
    try {
      delete process.env.CLOUDLESS_MAC_APP_STORE;
      delete process.env.CLOUDLESS_MLX_SERVE_PATH;
      expect(rankModelForHardware(qwen4, { ...mac, macOSVersion: "26.2" } as never).contextNote).toBe(fastNote);
      expect(rankModelForHardware(qwen4, { ...mac, macOSVersion: "26.1" } as never).contextNote).toBe(llamaNote);
      expect(rankModelForHardware(qwen4, mac as never).contextNote).toBe(llamaNote);
      process.env.CLOUDLESS_MAC_APP_STORE = "1";
      expect(rankModelForHardware(qwen4, { ...mac, macOSVersion: "26.2" } as never).contextNote).toBe(llamaNote);
      process.env.CLOUDLESS_MLX_SERVE_PATH = "/Helpers/mlxserve-arm64.app/Contents/MacOS/mlx-serve";
      expect(rankModelForHardware(qwen4, { ...mac, macOSVersion: "26.2" } as never).contextNote).toBe(fastNote);
    } finally {
      if (previous === undefined) delete process.env.CLOUDLESS_MAC_APP_STORE;
      else process.env.CLOUDLESS_MAC_APP_STORE = previous;
      if (previousPath === undefined) delete process.env.CLOUDLESS_MLX_SERVE_PATH;
      else process.env.CLOUDLESS_MLX_SERVE_PATH = previousPath;
    }
    expect(longContextNote(QWEN4, 48, true)).toBe(longContextNote(QWEN4, 48, false));
    const pc = { tier: "workstation", totalMemoryGB: 128, isAppleSilicon: false, cpuModel: "x", gpuAcceleration: "cuda" } as never;
    expect(rankModelForHardware(qwen4, pc).contextNote).toBeUndefined();
  });
});

describe("mlx-serve", () => {
  it("reads macOS versions and needs 26.2", () => {
    expect(parseMacOSVersion("26.2\n")).toEqual([26, 2]);
    expect(parseMacOSVersion("27")).toEqual([27, 0]);
    expect(parseMacOSVersion("")).toBeNull();
    expect(macOSRunsMlxServe([26, 2])).toBe(true);
    expect(macOSRunsMlxServe([27, 0])).toBe(true);
    expect(macOSRunsMlxServe([26, 1])).toBe(false);
    expect(macOSRunsMlxServe([15, 7])).toBe(false);
    expect(macOSRunsMlxServe(null)).toBe(false);
  });

  it("binds loopback, requires the key from localhost and keeps plugins and vision off", () => {
    const args = buildMlxServeArgs({
      modelDir: "/snap", port: 4321, contextSize: 262_144, kvQuant: "off", logFile: "/logs/mlx-serve.log", stallSeconds: 3600,
    });
    const flag = (name: string) => args[args.indexOf(name) + 1];
    expect(flag("--host")).toBe("127.0.0.1");
    expect(flag("--port")).toBe("4321");
    expect(flag("--ctx-size")).toBe("262144");
    expect(flag("--kv-quant")).toBe("off");
    expect(flag("--max-concurrent")).toBe("1");
    expect(flag("--api-key-env")).toBe(MLX_SERVE_KEY_ENV);
    expect(flag("--timeout")).toBe("3600");
    expect(args).toContain("--api-key-strict");
    expect(args).toContain("--no-plugins");
    expect(args).toContain("--no-vision");
    expect(args).toContain("--metrics");
    // The key itself never goes on the command line.
    expect(args).not.toContain("--api-key");
  });

  it("sends thinking as top-level fields and never an effort with thinking off", () => {
    const controls = { toggle: true, efforts: ["low", "high", "xhigh"], offEffort: "off" };
    const serve = { flavor: "mlx-serve" as const, thinkingControls: controls };
    expect(thinkingFields(serve, { thinkingChoice: "off" })).toEqual({ enable_thinking: false });
    expect(thinkingFields(serve, { enableThinking: false })).toEqual({ enable_thinking: false });
    expect(thinkingFields(serve, { thinkingChoice: "low" })).toEqual({ enable_thinking: true, reasoning_effort: "low" });
    expect(thinkingFields(serve, {})).toEqual({});
    // With no choice made (a long chat keeping its prompt head), llama.cpp also gets nothing to vary.
    expect(chatTemplateKwargs({}, controls)).toEqual({});
    const lm = { flavor: "mlx-lm" as const, thinkingControls: controls };
    expect(thinkingFields(lm, { thinkingChoice: "off" })).toEqual({
      chat_template_kwargs: { enable_thinking: false, reasoning_effort: "off" },
    });
  });

  describe("install", () => {
    let dir: string;
    afterEach(async () => {
      if (dir) await rm(dir, { recursive: true, force: true });
    });

    it("refuses a download whose checksum does not match", async () => {
      dir = await mkdtemp(path.join(tmpdir(), "mlx-serve-test-"));
      const body = new Blob([new Uint8Array([1, 2, 3])]).stream();
      const fetchImpl = (async () => new Response(body, { status: 200 })) as typeof fetch;
      await expect(ensureMlxServe({ runtimeDir: dir, fetchImpl, env: {} })).rejects.toThrow(/integrity check/);
      await expect(stat(path.join(dir, "mlx-serve", PINNED_MLX_SERVE.tag))).rejects.toThrow();
    });

    it("uses CLOUDLESS_MLX_SERVE_PATH when it points at a program", async () => {
      dir = await mkdtemp(path.join(tmpdir(), "mlx-serve-test-"));
      const fake = path.join(dir, "mlx-serve");
      await writeFile(fake, "#!/bin/sh\n", { mode: 0o755 });
      expect(await ensureMlxServe({ runtimeDir: dir, env: { CLOUDLESS_MLX_SERVE_PATH: fake } })).toBe(fake);
      await expect(
        ensureMlxServe({ runtimeDir: dir, env: { CLOUDLESS_MLX_SERVE_PATH: path.join(dir, "missing") } }),
      ).rejects.toThrow(/CLOUDLESS_MLX_SERVE_PATH/);
    });

    it("never downloads the engine in the Mac App Store build", async () => {
      dir = await mkdtemp(path.join(tmpdir(), "mlx-serve-test-"));
      let fetched = false;
      const fetchImpl = (async () => {
        fetched = true;
        return new Response(null, { status: 500 });
      }) as unknown as typeof fetch;
      await expect(ensureMlxServe({ runtimeDir: dir, fetchImpl, env: { CLOUDLESS_MAC_APP_STORE: "1" } })).rejects.toThrow(/bundled/);
      expect(fetched).toBe(false);
    });

    it("runs in the Mac App Store build only from the helper the app carries", () => {
      const tahoe = [26, 2] as const;
      expect(mlxServeAllowed({}, tahoe)).toBe(true);
      expect(mlxServeAllowed({ CLOUDLESS_MAC_APP_STORE: "1" }, tahoe)).toBe(false);
      expect(mlxServeAllowed({ CLOUDLESS_MAC_APP_STORE: "1", CLOUDLESS_MLX_SERVE_PATH: "/Helpers/mlx-serve" }, tahoe)).toBe(true);
      expect(mlxServeAllowed({ CLOUDLESS_MAC_APP_STORE: "1", CLOUDLESS_MLX_SERVE_PATH: "/Helpers/mlx-serve" }, [26, 1])).toBe(false);
      expect(mlxServeAllowed({ CLOUDLESS_DISABLE_MLX_SERVE: "1" }, tahoe)).toBe(false);
    });

    it("pins a real sha256", () => {
      expect(PINNED_MLX_SERVE.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(PINNED_MLX_SERVE.url.startsWith("https://github.com/ddalcu/mlx-serve/releases/download/")).toBe(true);
    });
  });
});
