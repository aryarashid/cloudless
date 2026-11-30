import type { HardwareProfile, HardwareTier, ModelDefinition, ModelRole } from "@cloudless/shared";

const ROLE_LABELS: Record<ModelRole, string> = {
  fast: "Fast",
  balanced: "Balanced",
  smart: "Smart",
};

type CatalogSeed = Omit<ModelDefinition, "downloadUrl" | "roleLabel" | "quantization">;

function define(seed: CatalogSeed): ModelDefinition {
  return {
    ...seed,
    roleLabel: ROLE_LABELS[seed.role],
    quantization: "Q4_K_M",
    downloadUrl: `https://huggingface.co/${seed.hfRepo}/resolve/main/${seed.hfFile}`,
  };
}

export const MODEL_CATALOG: readonly ModelDefinition[] = Object.freeze([
  define({
    id: "qwen3-0.6b",
    displayName: "Qwen3 Mini",
    shortName: "Qwen Mini",
    family: "Qwen",
    role: "fast",
    tagline: "Tiny and instant. Great for quick questions.",
    description:
      "The smallest model. It answers almost instantly and runs on nearly any computer. Best for short questions, quick rewrites and simple lists.",
    supportsReasoning: true,
    contextLength: 32768,
    parameterLabel: "0.6B",
    minRamGB: 4,
    recommendedRamGB: 6,
    sizeBytes: 396705472,
    hfRepo: "unsloth/Qwen3-0.6B-GGUF",
    hfFile: "Qwen3-0.6B-Q4_K_M.gguf",
  }),
  define({
    id: "qwen3-1.7b",
    displayName: "Qwen3 Swift",
    shortName: "Qwen Swift",
    family: "Qwen",
    role: "fast",
    tagline: "Quick replies for everyday questions.",
    description:
      "A small, snappy model that replies in a blink. Good for everyday questions, short emails and brainstorming. It can think a problem through before answering.",
    supportsReasoning: true,
    contextLength: 32768,
    parameterLabel: "1.7B",
    minRamGB: 6,
    recommendedRamGB: 8,
    sizeBytes: 1107409472,
    hfRepo: "unsloth/Qwen3-1.7B-GGUF",
    hfFile: "Qwen3-1.7B-Q4_K_M.gguf",
  }),
  define({
    id: "llama3.2-3b",
    displayName: "Llama 3.2 Compact",
    shortName: "Llama Compact",
    family: "Llama",
    role: "balanced",
    tagline: "Friendly, clear writing on modest hardware.",
    description:
      "A well-rounded helper from Meta. Clear, friendly writing and solid summaries, while staying light enough for smaller laptops.",
    supportsReasoning: false,
    contextLength: 131072,
    parameterLabel: "3B",
    minRamGB: 8,
    recommendedRamGB: 8,
    sizeBytes: 2019377696,
    hfRepo: "bartowski/Llama-3.2-3B-Instruct-GGUF",
    hfFile: "Llama-3.2-3B-Instruct-Q4_K_M.gguf",
  }),
  define({
    id: "gemma3-4b",
    displayName: "Gemma 3 Everyday",
    shortName: "Gemma Everyday",
    family: "Gemma",
    role: "balanced",
    tagline: "Natural writing and helpful answers.",
    description:
      "Google's everyday model. Writes naturally, explains things well and handles many languages. A good default for most conversations.",
    supportsReasoning: false,
    contextLength: 131072,
    parameterLabel: "4B",
    minRamGB: 8,
    recommendedRamGB: 12,
    sizeBytes: 2489894016,
    hfRepo: "unsloth/gemma-3-4b-it-GGUF",
    hfFile: "gemma-3-4b-it-Q4_K_M.gguf",
  }),
  define({
    id: "qwen3-4b",
    displayName: "Qwen3 Thinker",
    shortName: "Qwen Thinker",
    family: "Qwen",
    role: "balanced",
    tagline: "Thinks things through, still light.",
    description:
      "A compact model that reasons step by step before answering. Good at math, planning and tricky questions without needing a powerful computer.",
    supportsReasoning: true,
    contextLength: 32768,
    parameterLabel: "4B",
    minRamGB: 8,
    recommendedRamGB: 12,
    sizeBytes: 2497281312,
    hfRepo: "unsloth/Qwen3-4B-GGUF",
    hfFile: "Qwen3-4B-Q4_K_M.gguf",
  }),
  define({
    id: "qwen3-8b",
    displayName: "Qwen3 Plus",
    shortName: "Qwen Plus",
    family: "Qwen",
    role: "balanced",
    tagline: "Thoughtful answers for real work.",
    description:
      "A capable all-rounder that thinks before it answers. Strong at writing, coding help, analysis and multi-step questions.",
    supportsReasoning: true,
    contextLength: 32768,
    parameterLabel: "8B",
    minRamGB: 14,
    recommendedRamGB: 16,
    sizeBytes: 5027784512,
    hfRepo: "unsloth/Qwen3-8B-GGUF",
    hfFile: "Qwen3-8B-Q4_K_M.gguf",
  }),
  define({
    id: "gemma3-12b",
    displayName: "Gemma 3 Plus",
    shortName: "Gemma Plus",
    family: "Gemma",
    role: "balanced",
    tagline: "Polished writing with depth.",
    description:
      "Google's mid-size model. Rich, polished writing, careful explanations and strong knowledge across many topics and languages.",
    supportsReasoning: false,
    contextLength: 131072,
    parameterLabel: "12B",
    minRamGB: 20,
    recommendedRamGB: 24,
    sizeBytes: 7300778336,
    hfRepo: "unsloth/gemma-3-12b-it-GGUF",
    hfFile: "gemma-3-12b-it-Q4_K_M.gguf",
  }),
  define({
    id: "qwen3-14b",
    displayName: "Qwen3 Pro",
    shortName: "Qwen Pro",
    family: "Qwen",
    role: "smart",
    tagline: "Deep thinking for hard problems.",
    description:
      "A large model that reasons carefully through difficult questions. Great for coding, research, detailed analysis and long documents.",
    supportsReasoning: true,
    contextLength: 32768,
    parameterLabel: "14B",
    minRamGB: 24,
    recommendedRamGB: 32,
    sizeBytes: 9001753984,
    hfRepo: "unsloth/Qwen3-14B-GGUF",
    hfFile: "Qwen3-14B-Q4_K_M.gguf",
  }),
  define({
    id: "gemma3-27b",
    displayName: "Gemma 3 Max",
    shortName: "Gemma Max",
    family: "Gemma",
    role: "smart",
    tagline: "Google's most capable open model.",
    description:
      "The largest Gemma. Excellent writing, broad knowledge and nuanced answers. Needs a powerful computer with plenty of memory.",
    supportsReasoning: false,
    contextLength: 131072,
    parameterLabel: "27B",
    minRamGB: 40,
    recommendedRamGB: 48,
    sizeBytes: 16546688736,
    hfRepo: "unsloth/gemma-3-27b-it-GGUF",
    hfFile: "gemma-3-27b-it-Q4_K_M.gguf",
  }),
  define({
    id: "qwen3-32b",
    displayName: "Qwen3 Max",
    shortName: "Qwen Max",
    family: "Qwen",
    role: "smart",
    tagline: "The most powerful model here.",
    description:
      "The biggest, smartest model in Cloudless. Thinks deeply through complex problems, code and research. Best on workstations with lots of memory.",
    supportsReasoning: true,
    contextLength: 32768,
    parameterLabel: "32B",
    minRamGB: 48,
    recommendedRamGB: 64,
    sizeBytes: 19762150048,
    hfRepo: "unsloth/Qwen3-32B-GGUF",
    hfFile: "Qwen3-32B-Q4_K_M.gguf",
  }),
]);

const CATALOG_BY_ID = new Map(MODEL_CATALOG.map((model) => [model.id, model]));

export function getModelDefinition(id: string): ModelDefinition | undefined {
  return CATALOG_BY_ID.get(id);
}

const ROLE_ORDER: readonly ModelRole[] = ["fast", "balanced", "smart"];

/** Default trio per tier, in [fast, balanced, smart] order. */
const TIER_TRIOS: Record<HardwareTier, readonly [string, string, string]> = {
  compact: ["qwen3-0.6b", "qwen3-1.7b", "llama3.2-3b"],
  standard: ["qwen3-1.7b", "gemma3-4b", "qwen3-8b"],
  performance: ["qwen3-1.7b", "qwen3-8b", "qwen3-14b"],
  workstation: ["qwen3-1.7b", "gemma3-12b", "qwen3-32b"],
};

const TIER_ORDER: readonly HardwareTier[] = ["compact", "standard", "performance", "workstation"];

/** Disk space left free after all recommended downloads. */
export const DISK_HEADROOM_BYTES = 4 * 1024 ** 3;

/**
 * Picks a [fast, balanced, smart] trio for this machine. If the disk is too
 * tight, it falls back to smaller tiers, then to two models, then to one, so
 * setup always has something it can download.
 *
 * Callers that already have models on disk should add those bytes back into
 * `freeDiskGB`, otherwise the pick would shrink after the first downloads.
 */
export function recommendModelsForHardware(
  profile: HardwareProfile,
): Array<{ model: ModelDefinition; role: ModelRole }> {
  // Prefer exact bytes; the rounded GB figure can be off by up to 50 MB.
  const freeBytes =
    Number.isFinite(profile.freeDiskBytes) && profile.freeDiskBytes > 0
      ? profile.freeDiskBytes
      : Math.max(0, profile.freeDiskGB || 0) * 1024 ** 3;
  const budgetBytes = freeBytes - DISK_HEADROOM_BYTES;
  const tierIndex = Math.max(0, TIER_ORDER.indexOf(profile.tier));
  const tiersDown = TIER_ORDER.slice(0, tierIndex + 1).reverse();
  const ramGB = profile.totalMemoryGB;

  type Slot = { id: string; role: ModelRole };
  // Keep each model's role from its trio position, and drop any model this
  // machine doesn't have the memory to run (a 4 GB laptop is still "compact").
  const slotsFor = (tier: HardwareTier): Slot[] =>
    TIER_TRIOS[tier]
      .map((id, index) => ({ id, role: ROLE_ORDER[index]! }))
      .filter(({ id }) => CATALOG_BY_ID.get(id)!.minRamGB <= ramGB);
  const toPicks = (slots: readonly Slot[]) =>
    slots.map(({ id, role }) => ({ model: CATALOG_BY_ID.get(id)!, role }));
  const fits = (slots: readonly Slot[]) =>
    slots.reduce((sum, { id }) => sum + CATALOG_BY_ID.get(id)!.sizeBytes, 0) <= budgetBytes;

  for (const count of [3, 2, 1]) {
    for (const tier of tiersDown) {
      const slots = slotsFor(tier).slice(0, count);
      if (slots.length === count && fits(slots)) return toPicks(slots);
    }
  }
  // Not even the smallest model fits with headroom. Still recommend it; the
  // download's own disk check reports a clear "free up space" error.
  return toPicks(slotsFor("compact").slice(0, 1));
}

/**
 * Apple MLX builds of each catalog model, for the MLX engine on Apple silicon.
 * Every repo was checked live on Hugging Face (2026-11-29). Same weights family
 * and 4-bit size class as the GGUF, so a model keeps its character across engines.
 */
export const MLX_MODEL_MAP: Readonly<Record<string, string>> = Object.freeze({
  "qwen3-0.6b": "mlx-community/Qwen3-0.6B-4bit",
  "qwen3-1.7b": "mlx-community/Qwen3-1.7B-4bit",
  "llama3.2-3b": "mlx-community/Llama-3.2-3B-Instruct-4bit",
  "gemma3-4b": "mlx-community/gemma-3-4b-it-4bit",
  "qwen3-4b": "mlx-community/Qwen3-4B-4bit",
  "qwen3-8b": "mlx-community/Qwen3-8B-4bit",
  "gemma3-12b": "mlx-community/gemma-3-12b-it-4bit",
  "qwen3-14b": "mlx-community/Qwen3-14B-4bit",
  "gemma3-27b": "mlx-community/gemma-3-27b-it-4bit",
  "qwen3-32b": "mlx-community/Qwen3-32B-4bit",
});

export function getMlxRepoForModel(modelId: string): string | null {
  return Object.prototype.hasOwnProperty.call(MLX_MODEL_MAP, modelId) ? MLX_MODEL_MAP[modelId]! : null;
}
