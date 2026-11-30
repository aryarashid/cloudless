import type { HardwareProfile, HardwareTier, ModelDefinition, ModelRole } from "@cloudless/shared";

const ROLE_LABELS: Record<ModelRole, string> = {
  fast: "Fast",
  balanced: "Balanced",
  smart: "Smart",
};

type CatalogSeed = Omit<ModelDefinition, "downloadUrl" | "roleLabel" | "quantization"> & {
  /** Defaults to Q4_K_M. */
  quantization?: string;
};

function define(seed: CatalogSeed): ModelDefinition {
  return {
    ...seed,
    roleLabel: ROLE_LABELS[seed.role],
    quantization: seed.quantization ?? "Q4_K_M",
    downloadUrl: `https://huggingface.co/${seed.hfRepo}/resolve/main/${seed.hfFile}`,
  };
}

/**
 * Qwen 3.5 and Gemma 4, Q4_K_M GGUF builds from unsloth. Every URL and byte
 * size was checked live on Hugging Face (2026-11-29). Qwen 3.5 was also run on
 * the bundled llama-server (build 12849): it loads, streams, and honors
 * `chat_template_kwargs.enable_thinking`. `contextLength` is the model's native
 * window; llamaRuntime caps it per hardware tier.
 */
export const MODEL_CATALOG: readonly ModelDefinition[] = Object.freeze([
  define({
    id: "qwen3.5-0.8b",
    displayName: "Qwen 3.5 Mini",
    shortName: "Mini",
    family: "Qwen",
    role: "fast",
    tagline: "Tiny and instant. Great for quick questions.",
    description:
      "The smallest model. It answers almost instantly and runs on nearly any computer. Best for short questions, quick rewrites and simple lists.",
    supportsReasoning: true,
    contextLength: 262144,
    parameterLabel: "0.8B",
    minRamGB: 4,
    recommendedRamGB: 6,
    sizeBytes: 532517120,
    hfRepo: "unsloth/Qwen3.5-0.8B-GGUF",
    hfFile: "Qwen3.5-0.8B-Q4_K_M.gguf",
  }),
  define({
    id: "qwen3.5-2b",
    displayName: "Qwen 3.5 Swift",
    shortName: "Swift",
    family: "Qwen",
    role: "fast",
    tagline: "Quick replies for everyday questions.",
    description:
      "A small, snappy model that replies in a blink. Good for everyday questions, short emails and brainstorming. It can think a problem through when it needs to.",
    supportsReasoning: true,
    contextLength: 262144,
    parameterLabel: "2B",
    minRamGB: 6,
    recommendedRamGB: 8,
    sizeBytes: 1280835840,
    hfRepo: "unsloth/Qwen3.5-2B-GGUF",
    hfFile: "Qwen3.5-2B-Q4_K_M.gguf",
  }),
  define({
    id: "gemma4-e2b",
    displayName: "Gemma 4 Light",
    shortName: "Gemma Light",
    family: "Gemma",
    role: "balanced",
    tagline: "Natural writing on lighter computers.",
    description:
      "Google's lightest Gemma 4. Writes naturally, explains things clearly and handles many languages, while staying easy on memory.",
    supportsReasoning: true,
    contextLength: 131072,
    parameterLabel: "E2B",
    minRamGB: 6,
    recommendedRamGB: 8,
    sizeBytes: 3106738272,
    hfRepo: "unsloth/gemma-4-E2B-it-GGUF",
    hfFile: "gemma-4-E2B-it-Q4_K_M.gguf",
  }),
  define({
    id: "qwen3.5-4b",
    displayName: "Qwen 3.5 Everyday",
    shortName: "Everyday",
    family: "Qwen",
    role: "balanced",
    tagline: "Thinks things through, still light.",
    description:
      "A compact all-rounder that can reason step by step before answering. Good at writing, math, planning and tricky questions without needing a powerful computer.",
    supportsReasoning: true,
    contextLength: 262144,
    parameterLabel: "4B",
    minRamGB: 8,
    recommendedRamGB: 12,
    sizeBytes: 2740937888,
    hfRepo: "unsloth/Qwen3.5-4B-GGUF",
    hfFile: "Qwen3.5-4B-Q4_K_M.gguf",
  }),
  define({
    id: "gemma4-e4b",
    displayName: "Gemma 4 Everyday",
    shortName: "Gemma 4",
    family: "Gemma",
    role: "balanced",
    tagline: "Natural writing and helpful answers.",
    description:
      "Google's everyday Gemma 4. Writes naturally, explains things well and handles many languages. A good default for most conversations.",
    supportsReasoning: true,
    contextLength: 131072,
    parameterLabel: "E4B",
    minRamGB: 10,
    recommendedRamGB: 12,
    sizeBytes: 4977171584,
    hfRepo: "unsloth/gemma-4-E4B-it-GGUF",
    hfFile: "gemma-4-E4B-it-Q4_K_M.gguf",
  }),
  define({
    id: "qwen3.5-9b",
    displayName: "Qwen 3.5 Plus",
    shortName: "Plus",
    family: "Qwen",
    role: "balanced",
    tagline: "Thoughtful answers for real work.",
    description:
      "A capable all-rounder that thinks before it answers when it helps. Strong at writing, coding help, analysis and multi-step questions.",
    supportsReasoning: true,
    contextLength: 262144,
    parameterLabel: "9B",
    minRamGB: 14,
    recommendedRamGB: 16,
    sizeBytes: 5680522464,
    hfRepo: "unsloth/Qwen3.5-9B-GGUF",
    hfFile: "Qwen3.5-9B-Q4_K_M.gguf",
  }),
  define({
    id: "gemma4-26b-a4b",
    displayName: "Gemma 4 Fast Pro",
    shortName: "Gemma Pro",
    family: "Gemma",
    role: "balanced",
    tagline: "Big-model answers at small-model speed.",
    description:
      "A large Gemma 4 that only wakes a small part of itself for each word, so it answers quickly while drawing on deep knowledge. Great for writing, analysis and coding.",
    supportsReasoning: true,
    contextLength: 262144,
    parameterLabel: "26B (4B active)",
    minRamGB: 24,
    recommendedRamGB: 32,
    sizeBytes: 16947541728,
    hfRepo: "unsloth/gemma-4-26B-A4B-it-GGUF",
    hfFile: "gemma-4-26B-A4B-it-UD-Q4_K_M.gguf",
    quantization: "UD-Q4_K_M",
  }),
  define({
    id: "qwen3.5-27b",
    displayName: "Qwen 3.5 Pro",
    shortName: "Pro",
    family: "Qwen",
    role: "smart",
    tagline: "Deep thinking for hard problems.",
    description:
      "A large model that reasons carefully through difficult questions. Great for coding, research, detailed analysis and long documents.",
    supportsReasoning: true,
    contextLength: 262144,
    parameterLabel: "27B",
    minRamGB: 32,
    recommendedRamGB: 48,
    sizeBytes: 16740812704,
    hfRepo: "unsloth/Qwen3.5-27B-GGUF",
    hfFile: "Qwen3.5-27B-Q4_K_M.gguf",
  }),
  define({
    id: "gemma4-31b",
    displayName: "Gemma 4 Max",
    shortName: "Gemma Max",
    family: "Gemma",
    role: "smart",
    tagline: "Google's most capable open model.",
    description:
      "The largest Gemma 4. Excellent writing, broad knowledge and nuanced, carefully reasoned answers. Needs a powerful computer with plenty of memory.",
    supportsReasoning: true,
    contextLength: 262144,
    parameterLabel: "31B",
    minRamGB: 36,
    recommendedRamGB: 48,
    sizeBytes: 18323733440,
    hfRepo: "unsloth/gemma-4-31B-it-GGUF",
    hfFile: "gemma-4-31B-it-Q4_K_M.gguf",
  }),
  define({
    id: "qwen3.5-35b-a3b",
    displayName: "Qwen 3.5 Max",
    shortName: "Max",
    family: "Qwen",
    role: "smart",
    tagline: "The most powerful model here.",
    description:
      "The biggest, smartest model in Cloudless. It only wakes a small part of itself for each word, so it stays quick while thinking deeply through complex problems, code and research.",
    supportsReasoning: true,
    contextLength: 262144,
    parameterLabel: "35B (3B active)",
    minRamGB: 32,
    recommendedRamGB: 48,
    sizeBytes: 22016023168,
    hfRepo: "unsloth/Qwen3.5-35B-A3B-GGUF",
    hfFile: "Qwen3.5-35B-A3B-Q4_K_M.gguf",
  }),
]);

const CATALOG_BY_ID = new Map(MODEL_CATALOG.map((model) => [model.id, model]));

export function getModelDefinition(id: string): ModelDefinition | undefined {
  return CATALOG_BY_ID.get(id);
}

const ROLE_ORDER: readonly ModelRole[] = ["fast", "balanced", "smart"];

/** Default trio per tier, in [fast, balanced, smart] order. */
const TIER_TRIOS: Record<HardwareTier, readonly [string, string, string]> = {
  compact: ["qwen3.5-0.8b", "qwen3.5-2b", "qwen3.5-4b"],
  standard: ["qwen3.5-2b", "gemma4-e4b", "qwen3.5-9b"],
  performance: ["qwen3.5-2b", "qwen3.5-9b", "gemma4-26b-a4b"],
  workstation: ["qwen3.5-2b", "gemma4-26b-a4b", "qwen3.5-35b-a3b"],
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
  "qwen3.5-0.8b": "mlx-community/Qwen3.5-0.8B-4bit",
  "qwen3.5-2b": "mlx-community/Qwen3.5-2B-4bit",
  "gemma4-e2b": "mlx-community/gemma-4-e2b-it-4bit",
  "qwen3.5-4b": "mlx-community/Qwen3.5-4B-4bit",
  "gemma4-e4b": "mlx-community/gemma-4-e4b-it-4bit",
  "qwen3.5-9b": "mlx-community/Qwen3.5-9B-4bit",
  "gemma4-26b-a4b": "mlx-community/gemma-4-26b-a4b-it-4bit",
  "qwen3.5-27b": "mlx-community/Qwen3.5-27B-4bit",
  "gemma4-31b": "mlx-community/gemma-4-31b-it-4bit",
  "qwen3.5-35b-a3b": "mlx-community/Qwen3.5-35B-A3B-4bit",
});

export function getMlxRepoForModel(modelId: string): string | null {
  return Object.prototype.hasOwnProperty.call(MLX_MODEL_MAP, modelId) ? MLX_MODEL_MAP[modelId]! : null;
}
