import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import type { AppSettings, ModelControls } from "@cloudless/shared";
import { isChosenContextWindow } from "../hardware/profiler.js";
import { fileByteSource, readGgufMetadata, thinkingControlsFromTemplate, type ThinkingControls } from "../models/gguf.js";

const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const THINKING_VALUE_RE = /^[a-z][a-z_-]{0,19}$/;

export function isTemperature(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 2;
}

export function cleanModelControls(value: unknown): Record<string, ModelControls> {
  const out: Record<string, ModelControls> = Object.create(null);
  if (!value || typeof value !== "object" || Array.isArray(value)) return out;
  for (const [modelId, raw] of Object.entries(value as Record<string, unknown>)) {
    if (!MODEL_ID_RE.test(modelId) || !raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const { contextWindowTokens, thinking, temperature } = raw as Record<string, unknown>;
    const controls: ModelControls = {
      ...(isChosenContextWindow(contextWindowTokens) ? { contextWindowTokens } : {}),
      ...(isTemperature(temperature) ? { temperature } : {}),
      ...(typeof thinking === "string" && THINKING_VALUE_RE.test(thinking) ? { thinking } : {}),
    };
    if (Object.keys(controls).length > 0) out[modelId] = controls;
  }
  return out;
}

/** The thinking choices a model's chat template accepts, besides Automatic. Empty when it has none. */
export function thinkingOptions(controls: ThinkingControls): { value: string; label: string }[] {
  const options: { value: string; label: string }[] = [];
  if (controls.toggle || controls.offEffort) options.push({ value: "off", label: "Off" });
  if (controls.efforts.length === 0) {
    if (controls.toggle) options.push({ value: "on", label: "On" });
    return options;
  }
  for (const effort of controls.efforts) {
    options.push({ value: effort, label: effort === "xhigh" ? "Extra high" : effort.charAt(0).toUpperCase() + effort.slice(1) });
  }
  return options;
}

/** Serialize only arguments the serving template reads, using its own literal for Off. */
export function chatTemplateKwargs(
  options: { thinkingChoice?: string; enableThinking?: boolean },
  controls?: ThinkingControls,
): { chat_template_kwargs?: { enable_thinking?: boolean; reasoning_effort?: string } } {
  if (!controls) return {};
  const choice = options.thinkingChoice;
  const enabled = options.enableThinking ?? (choice ? choice !== "off" : undefined);
  const kwargs: { enable_thinking?: boolean; reasoning_effort?: string } = {};
  if (controls.toggle && enabled !== undefined) kwargs.enable_thinking = enabled;
  if (enabled === false && controls.offEffort) kwargs.reasoning_effort = controls.offEffort;
  if (enabled && choice && controls.efforts.includes(choice)) kwargs.reasoning_effort = choice;
  return Object.keys(kwargs).length ? { chat_template_kwargs: kwargs } : {};
}

/** The saved controls for one model. */
export function controlsFor(settings: Pick<AppSettings, "modelControls">, modelId: string): ModelControls {
  return settings.modelControls && Object.hasOwn(settings.modelControls, modelId) ? settings.modelControls[modelId]! : {};
}

const cache = new Map<string, { key: string; controls: ThinkingControls }>();

/** What a downloaded model's chat template accepts for thinking. Read once per file version. */
export async function readThinkingControls(localPath: string | null | undefined): Promise<ThinkingControls> {
  const none = thinkingControlsFromTemplate(null);
  if (!localPath) return none;
  try {
    const info = await stat(localPath);
    const key = `${info.size}:${info.mtimeMs}`;
    const hit = cache.get(localPath);
    if (hit?.key === key) return hit.controls;
    const file = await fileByteSource(localPath);
    try {
      const controls = (await readGgufMetadata(file.source)).thinkingControls;
      cache.set(localPath, { key, controls });
      return controls;
    } finally {
      await file.close();
    }
  } catch {
    return none;
  }
}

/** Ignore a saved effort when a replacement model file no longer accepts it. */
export async function supportedThinkingChoice(localPath: string, choice?: string): Promise<string | undefined> {
  if (!choice) return undefined;
  const options = thinkingOptions(await readThinkingControls(localPath));
  return options.some(option => option.value === choice) ? choice : undefined;
}

/** Read the Hugging Face tokenizer template from the same pinned snapshot MLX loads. */
export async function mlxThinkingControls(snapshot: string): Promise<ThinkingControls> {
  try {
    return thinkingControlsFromTemplate(await readFile(join(snapshot, "chat_template.jinja"), "utf8"));
  } catch {
    try {
      const config = JSON.parse(await readFile(join(snapshot, "tokenizer_config.json"), "utf8"));
      return thinkingControlsFromTemplate(typeof config.chat_template === "string" ? config.chat_template : null);
    } catch {
      return thinkingControlsFromTemplate(null);
    }
  }
}
