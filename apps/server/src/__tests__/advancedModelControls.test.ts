import { afterEach, describe, expect, it } from "vitest";
import {
  applyContextWindowSetting,
  chosenContextWindowTokens,
  contextWindowFor,
  effectiveContextLength,
} from "../hardware/profiler.js";
import { planMemory } from "../models/userModels.js";
import { chatTemplateKwargs, chosenThinking } from "../runtime/agentOrchestrator.js";

const GiB = 1024 ** 3;
const env = {} as NodeJS.ProcessEnv;
const bigMac = { tier: "workstation" as const, totalMemoryGB: 128 };
const smallMac = { tier: "compact" as const, totalMemoryGB: 8 };

afterEach(() => applyContextWindowSetting({}));

describe("context window", () => {
  it("gives a 128 GB Mac a 64K window by itself", () => {
    expect(effectiveContextLength(1_048_576, bigMac.tier, env, bigMac.totalMemoryGB)).toBe(65_536);
  });

  it("sizes an added model to 64K on a 128 GB Mac, not 32K", () => {
    // A small hybrid model whose file says it supports 1M tokens.
    const meta = { contextLength: 1_048_576, blockCount: 24, headCount: 16, headCountKv: 2, keyLength: 128, valueLength: 128, embeddingLength: 2048 };
    const maxContext = effectiveContextLength(meta.contextLength, bigMac.tier, env, bigMac.totalMemoryGB);
    expect(planMemory(meta, 0.25 * GiB, bigMac, maxContext).contextLength).toBe(65_536);
    // Memory still decides on a small computer.
    expect(planMemory(meta, 4 * GiB, { totalMemoryGB: 8 }, 131_072).contextLength).toBeLessThan(131_072);
  });

  it("uses the chosen window in place of the tier cap while the controls are on", () => {
    applyContextWindowSetting({ advancedModelControls: true, contextWindowTokens: 262_144 });
    expect(chosenContextWindowTokens()).toBe(262_144);
    expect(effectiveContextLength(1_048_576, bigMac.tier, env, bigMac.totalMemoryGB)).toBe(262_144);
    // Never past the model's own limit, and a short choice works on a big computer too.
    expect(effectiveContextLength(40_960, bigMac.tier, env, bigMac.totalMemoryGB)).toBe(40_960);
    applyContextWindowSetting({ advancedModelControls: true, contextWindowTokens: 8_192 });
    expect(effectiveContextLength(1_048_576, bigMac.tier, env, bigMac.totalMemoryGB)).toBe(8_192);
    expect(effectiveContextLength(32_768, smallMac.tier, env, smallMac.totalMemoryGB)).toBe(8_192);
  });

  it("ignores a saved window while the controls are off, and values it can't use", () => {
    applyContextWindowSetting({ advancedModelControls: false, contextWindowTokens: 262_144 });
    expect(chosenContextWindowTokens()).toBeNull();
    expect(effectiveContextLength(1_048_576, bigMac.tier, env, bigMac.totalMemoryGB)).toBe(65_536);
    applyContextWindowSetting({ advancedModelControls: true, contextWindowTokens: 100 });
    expect(chosenContextWindowTokens()).toBeNull();
  });

  it("still respects the development cap", () => {
    applyContextWindowSetting({ advancedModelControls: true, contextWindowTokens: 262_144 });
    expect(effectiveContextLength(1_048_576, bigMac.tier, { CLOUDLESS_DEV_CONTEXT_CAP: "4096" } as NodeJS.ProcessEnv, 128)).toBe(4_096);
  });

  it("lets an added model go past the window Cloudless sized it to only when one is chosen", () => {
    const added = { contextLength: 32_768, nativeContextLength: 1_048_576 };
    expect(contextWindowFor(added, bigMac, env)).toBe(32_768);
    applyContextWindowSetting({ advancedModelControls: true, contextWindowTokens: 131_072 });
    expect(contextWindowFor(added, bigMac, env)).toBe(131_072);
    // Catalog models have no separate native length.
    expect(contextWindowFor({ contextLength: 40_960 }, bigMac, env)).toBe(40_960);
  });
});

describe("thinking", () => {
  it("lets Cloudless decide while the controls are off or on Automatic", () => {
    expect(chosenThinking({ advancedModelControls: false, thinkingLevel: "high" })).toEqual({});
    expect(chosenThinking({ advancedModelControls: true, thinkingLevel: "auto" })).toEqual({});
    expect(chosenThinking({ advancedModelControls: true })).toEqual({});
  });

  it("turns thinking off or on at a level", () => {
    expect(chosenThinking({ advancedModelControls: true, thinkingLevel: "off" })).toEqual({ enableThinking: false });
    expect(chosenThinking({ advancedModelControls: true, thinkingLevel: "low" })).toEqual({ enableThinking: true, reasoningEffort: "low" });
    expect(chosenThinking({ advancedModelControls: true, thinkingLevel: "high" })).toEqual({ enableThinking: true, reasoningEffort: "high" });
  });

  it("lets a choice in the request win over the saved one", () => {
    expect(chosenThinking({ advancedModelControls: true, thinkingLevel: "high" }, false)).toEqual({ enableThinking: false });
    expect(chosenThinking({ advancedModelControls: false }, true)).toEqual({ enableThinking: true });
  });

  it("sends the level to the chat template only with thinking on", () => {
    expect(chatTemplateKwargs({})).toEqual({});
    expect(chatTemplateKwargs({ enableThinking: false, reasoningEffort: "high" })).toEqual({ chat_template_kwargs: { enable_thinking: false } });
    expect(chatTemplateKwargs({ enableThinking: true })).toEqual({ chat_template_kwargs: { enable_thinking: true } });
    expect(chatTemplateKwargs({ enableThinking: true, reasoningEffort: "medium" })).toEqual({
      chat_template_kwargs: { enable_thinking: true, reasoning_effort: "medium" },
    });
  });
});
