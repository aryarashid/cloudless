import { afterEach, describe, expect, it } from "vitest";
import {
  applyContextWindowSetting,
  automaticContextWindowFor,
  contextWindowFor,
  effectiveContextLength,
} from "../hardware/profiler.js";
import { planMemory } from "../models/userModels.js";
import { chatTemplateKwargs, thinkingOptions } from "../runtime/modelControls.js";
import { thinkingControlsFromTemplate } from "../models/gguf.js";

const GiB = 1024 ** 3;
const env = {} as NodeJS.ProcessEnv;
const bigMac = { tier: "workstation" as const, totalMemoryGB: 128 };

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

  it("overrides only the selected model, up to its native and development limits", () => {
    const model = { id: "added", contextLength: 32_768, nativeContextLength: 180_000 };
    applyContextWindowSetting({ modelControls: { added: { contextWindowTokens: 262_144 } } });
    expect(contextWindowFor(model, bigMac, env)).toBe(180_000);
    expect(automaticContextWindowFor(model, bigMac, env)).toBe(32_768);
    expect(contextWindowFor({ ...model, id: "other" }, bigMac, env)).toBe(32_768);
    expect(contextWindowFor(model, bigMac, { CLOUDLESS_DEV_CONTEXT_CAP: "4096" })).toBe(4096);
    expect(contextWindowFor({ id: "short", contextLength: 1024 }, bigMac, env)).toBe(1024);
    applyContextWindowSetting({});
    expect(contextWindowFor(model, bigMac, env)).toBe(32_768);
  });
});

describe("thinking controls", () => {
  const qwen = thinkingControlsFromTemplate(`{% set enable_thinking = enable_thinking | default(none) %}
    {% if reasoning_effort is not none and reasoning_effort not in ('xhigh', 'high', 'low', 'off') -%}
    {{- raise_exception('Unexpected reasoning effort') -}}{% endif %}`);
  it("offers Qwen 4 its three efforts and its own Off setting", () => {
    expect(thinkingOptions(qwen).map(option => option.value)).toEqual(["off", "low", "high", "xhigh"]);
    expect(chatTemplateKwargs({ thinkingChoice: "off" }, qwen).chat_template_kwargs)
      .toEqual({ enable_thinking: false, reasoning_effort: "off" });
    expect(chatTemplateKwargs({ thinkingChoice: "xhigh" }, qwen).chat_template_kwargs)
      .toEqual({ enable_thinking: true, reasoning_effort: "xhigh" });
    expect(chatTemplateKwargs({ thinkingChoice: "medium" }, qwen).chat_template_kwargs?.reasoning_effort).toBeUndefined();
  });
  it("sends only a supported argument, including the exact literal for Off", () => {
    const toggle = thinkingControlsFromTemplate("{% if enable_thinking %}...{% endif %}");
    expect(thinkingOptions(toggle).map(option => option.value)).toEqual(["off", "on"]);
    expect(chatTemplateKwargs({ enableThinking: false }, toggle)).toEqual({ chat_template_kwargs: { enable_thinking: false } });
    const effort = thinkingControlsFromTemplate("{% if reasoning_effort not in ['high','none'] %}{{ raise_exception('unsupported') }}{% endif %}");
    expect(chatTemplateKwargs({ thinkingChoice: "off" }, effort)).toEqual({ chat_template_kwargs: { reasoning_effort: "none" } });
    expect(chatTemplateKwargs({ thinkingChoice: "high" }, effort)).toEqual({ chat_template_kwargs: { reasoning_effort: "high" } });
    expect(chatTemplateKwargs({ enableThinking: true }, thinkingControlsFromTemplate("{# enable_thinking #}"))).toEqual({});
  });
  it("marks templates that print the thinking setting before the conversation", () => {
    const qwen4Head = `{%- set reasoning_effort = reasoning_effort | default(none) -%}
      {%- if reasoning_effort is not none and reasoning_effort not in ('xhigh', 'high', 'low', 'off') -%}{{- raise_exception('x') -}}{%- endif -%}
      {%- set effort = reasoning_effort if reasoning_effort is not none else 'high' -%}
      {{- '<|im_start|>system\n' + 'Reasoning effort is set to ' + effort + '.' -}}
      {%- for message in messages -%}{{ message.content }}{%- endfor -%}`;
    expect(thinkingControlsFromTemplate(qwen4Head).promptHead).toBe(true);
    // Qwen 3 style: the switch only closes the think block after the conversation.
    const qwen3Tail = `{%- for message in messages -%}{{ message.content }}{%- endfor -%}
      {%- if enable_thinking is defined and enable_thinking is false -%}{{- '<think>\n\n</think>\n\n' -}}{%- endif -%}`;
    expect(thinkingControlsFromTemplate(qwen3Tail).promptHead).toBeUndefined();
    // A check that only raises on a bad value does not change the prompt.
    const checkOnly = `{%- if enable_thinking is not boolean -%}{{- raise_exception('Bad enable_thinking') -}}{%- endif -%}
      {%- for message in messages -%}{{ message.content }}{%- endfor -%}`;
    expect(thinkingControlsFromTemplate(checkOnly).promptHead).toBeUndefined();
    const harmony = `{%- macro sys() -%}{{- "Reasoning: " + reasoning_effort + "\n\n" }}{%- endmacro -%}<|start|>system{{ sys() }}<|channel|>
      {%- for message in messages -%}{{ message.content }}{%- endfor -%}`;
    expect(thinkingControlsFromTemplate(harmony).promptHead).toBe(true);
  });
  it("offers the Harmony levels, and leaves unknown effort conventions automatic", () => {
    expect(thinkingOptions(thinkingControlsFromTemplate("<|start|>system Reasoning: {{ reasoning_effort }} <|channel|>"))
      .map(option => option.value)).toEqual(["low", "medium", "high"]);
    expect(thinkingOptions(thinkingControlsFromTemplate("{{ reasoning_effort }}"))).toEqual([]);
  });
});
