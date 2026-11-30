import type { HardwareProfile, HardwareTier, ModelDefinition, ModelRole } from "@cloudless/shared";

const ROLE_LABELS: Record<ModelRole, string> = {
  fast: "Fast",
  balanced: "Balanced",
  smart: "Smart",
};

type CatalogSeed = Omit<ModelDefinition, "downloadUrl" | "roleLabel" | "quantization"> & {
  /** Immutable Hugging Face commit SHA. */
  hfRevision: string;
  /** Expected lowercase SHA-256 hex digest of the GGUF file. */
  sha256: string;
  /** Defaults to Q4_K_M. */
  quantization?: string;
};

function define(seed: CatalogSeed): ModelDefinition {
  return {
    ...seed,
    roleLabel: ROLE_LABELS[seed.role],
    quantization: seed.quantization ?? "Q4_K_M",
    downloadUrl: `https://huggingface.co/${seed.hfRepo}/resolve/${seed.hfRevision}/${seed.hfFile}`,
  };
}

/**
 * Curated multi-family open-weight catalog (Qwen, Gemma 4, OpenAI gpt-oss,
 * Thinking Machines Inkling 2, Mistral Devstral, and DeepSeek R1). Every
 * commit SHA, byte size, and LFS SHA-256 digest was verified live on Hugging
 * Face (2026-11-29). `contextLength` is the model's native window;
 * llamaRuntime caps it per hardware tier.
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
    hfRevision: "6ab461498e2023f6e3c1baea90a8f0fe38ab64d0",
    sha256: "bd258782e35f7f458f8aced1adc053e6e92e89bc735ba3be89d38a06121dc517",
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
    hfRevision: "f6d5376be1edb4d416d56da11e5397a961aca8ae",
    sha256: "aaf42c8b7c3cab2bf3d69c355048d4a0ee9973d48f16c731c0520ee914699223",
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
    hfRevision: "0314792d7f1f7e229411f620751375812bb9faf2",
    sha256: "740185b21d22ceb83a11c3aa62ad5842ef32c70f6096d756bbee85a1e4ec34b8",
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
    hfRevision: "e87f176479d0855a907a41277aca2f8ee7a09523",
    sha256: "00fe7986ff5f6b463e62455821146049db6f9313603938a70800d1fb69ef11a4",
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
    hfRevision: "bfc15c382204943c3a8fff0c750b94ae2364d7a3",
    sha256: "85a896a047553e842f25297ee5b031d64ff30147d9c4af17b1e4b394cd1fab87",
  }),
  define({
    id: "deepseek-r1-8b",
    displayName: "DeepSeek R1 8B",
    shortName: "DeepSeek R1",
    family: "DeepSeek",
    role: "smart",
    specialty: "reasoning",
    tagline: "Dedicated step-by-step math and logic on 12–16 GB laptops.",
    description:
      "DeepSeek's R1-0528 reasoning model distilled into a compact 8B footprint. Optional specialist: once installed on 12–16 GB machines, Auto routes math, proofs, and multi-step logic here.",
    supportsReasoning: true,
    contextLength: 131072,
    parameterLabel: "8B",
    minRamGB: 12,
    recommendedRamGB: 16,
    sizeBytes: 5027785216,
    hfRepo: "unsloth/DeepSeek-R1-0528-Qwen3-8B-GGUF",
    hfFile: "DeepSeek-R1-0528-Qwen3-8B-Q4_K_M.gguf",
    hfRevision: "eb48357c179d34dbf515983f798dfb8752a0f261",
    sha256: "a86349a4180c4e6bb43f874c29c404fa2be3f90b15509bd6d86f697dba724ec1",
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
    hfRevision: "3885219b6810b007914f3a7950a8d1b469d598a5",
    sha256: "03b74727a860a56338e042c4420bb3f04b2fec5734175f4cb9fa853daf52b7e8",
  }),
  define({
    id: "gemma4-12b",
    displayName: "Gemma 4 12B",
    shortName: "Gemma 12B",
    family: "Gemma",
    role: "balanced",
    tagline: "High-craft writing and analysis for 16 GB machines.",
    description:
      "Google's 12B Gemma 4 sits right in the 16 GB laptop sweet spot. Stronger nuance, long-document synthesis, and clean structured outputs.",
    supportsReasoning: true,
    contextLength: 262144,
    parameterLabel: "12B",
    minRamGB: 16,
    recommendedRamGB: 24,
    sizeBytes: 7121861440,
    hfRepo: "unsloth/gemma-4-12b-it-GGUF",
    hfFile: "gemma-4-12b-it-Q4_K_M.gguf",
    hfRevision: "fc034cfff751157913579611efad8462ac1be606",
    sha256: "0a270ec9fe6b34f4a0d33992b6135117b484ebc4766ab76b51d4ae8c457e4c42",
  }),
  define({
    id: "gpt-oss-20b",
    displayName: "OpenAI gpt-oss 20B",
    shortName: "gpt-oss 20B",
    family: "OpenAI",
    role: "balanced",
    tagline: "Fast open-weight reasoning with only 3.6B active parameters.",
    description:
      "OpenAI's Apache 2.0 mixture-of-experts model. Activates just 3.6B parameters per token so it streams rapidly on 24 GB laptops while reasoning sharply through code and analysis.",
    supportsReasoning: true,
    contextLength: 131072,
    parameterLabel: "21B (3.6B active)",
    minRamGB: 20,
    recommendedRamGB: 24,
    sizeBytes: 11624759488,
    hfRepo: "unsloth/gpt-oss-20b-GGUF",
    hfFile: "gpt-oss-20b-Q4_K_M.gguf",
    hfRevision: "d449b42d93e1c2c7bda5312f5c25c8fb91dfa9b4",
    sha256: "c27536640e410032865dc68781d80a08b98f8db5e93575919af8ccc0568aeb4f",
  }),
  define({
    id: "devstral-small-2507",
    displayName: "Mistral Devstral Small",
    shortName: "Devstral",
    family: "Mistral",
    role: "smart",
    specialty: "coding",
    tagline: "Dedicated software engineering and repository coding specialist.",
    description:
      "Mistral's 24B model tuned specifically for codebase editing, refactoring, and debugging. Optional specialist: once installed, Auto routes coding tasks here.",
    supportsReasoning: false,
    contextLength: 131072,
    parameterLabel: "24B",
    minRamGB: 24,
    recommendedRamGB: 32,
    sizeBytes: 14333918432,
    hfRepo: "unsloth/Devstral-Small-2507-GGUF",
    hfFile: "Devstral-Small-2507-Q4_K_M.gguf",
    hfRevision: "8d0c7eb7bf0142cc3b94c88450eddcc7720e4488",
    sha256: "5578b1cd0733b496cdb2d309d9a275de2ea31681793c8f05f70f3adfa65a26c4",
  }),
  define({
    id: "inkling-2-mini",
    displayName: "Inkling 2 Mini",
    shortName: "Inkling 2",
    family: "Inkling",
    role: "smart",
    tagline: "Looped-layer frontier reasoning and coding at laptop speed.",
    description:
      "Thinking Machines Lab's Apache 2.0 looped-layer MoE (~4B active, 1M native context). Delivers top-tier software engineering and agentic reasoning on 32–48 GB+ machines.",
    supportsReasoning: true,
    contextLength: 1048576,
    parameterLabel: "26B (~4B active)",
    minRamGB: 28,
    recommendedRamGB: 36,
    sizeBytes: 16610544608,
    hfRepo: "unsloth/Inkling-2-Mini-GGUF",
    hfFile: "Inkling-2-Mini-UD-Q4_K_M.gguf",
    hfRevision: "8078d149286eec7193795413b9e0643da6d11fa1",
    sha256: "78fcedcf93c5d1bfe83e225513b71392bb52259be0eaa5f8899c856a2e5834ae",
    quantization: "UD-Q4_K_M",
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
    hfRevision: "c099eb48e663fd284577b04978a94ffccb261841",
    sha256: "f2c28b3dc4776931ac6f879e11f203dec637ea0f14267a86ec8f6165f63f293f",
    quantization: "UD-Q4_K_M",
  }),
  define({
    id: "qwen3.8-27b",
    displayName: "Qwen 3.8 Pro",
    shortName: "Qwen 3.8",
    family: "Qwen",
    role: "smart",
    tagline: "Deep dense reasoning for hard code and research.",
    description:
      "Qwen's latest 27B hybrid-thinking dense flagship. Careful, thorough reasoning across software engineering, technical writing, and long-context analysis.",
    supportsReasoning: true,
    contextLength: 262144,
    parameterLabel: "27B",
    minRamGB: 32,
    recommendedRamGB: 48,
    sizeBytes: 16564259744,
    hfRepo: "unsloth/Qwen3.8-27B-GGUF",
    hfFile: "Qwen3.8-27B-UD-Q4_K_M.gguf",
    hfRevision: "4af51b3542f775b0a8e4b310bfb3f17e01c306c9",
    sha256: "1bce504dfecd84153666928a41d8a66706f0158d3a317bc5196b72819d7dc529",
    quantization: "UD-Q4_K_M",
  }),
  define({
    id: "gemma4-31b",
    displayName: "Gemma 4 Max",
    shortName: "Gemma Max",
    family: "Gemma",
    role: "smart",
    tagline: "Google's most capable dense open model.",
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
    hfRevision: "c1ac76e99d5513b141e8adde7288b85c3f9c32ec",
    sha256: "38bd64c852c4b460434cc7162fa9bdcf242faf86502581a754cb72956bb17f84",
  }),
  define({
    id: "qwen3.5-35b-a3b",
    displayName: "Qwen 3.5 Max",
    shortName: "Qwen Max",
    family: "Qwen",
    role: "smart",
    tagline: "Large sparse MoE for broad knowledge and long context.",
    description:
      "A 35B mixture-of-experts model that activates only 3B parameters per token, staying quick while drawing on deep multilingual and analytical capacity.",
    supportsReasoning: true,
    contextLength: 262144,
    parameterLabel: "35B (3B active)",
    minRamGB: 32,
    recommendedRamGB: 48,
    sizeBytes: 22016023168,
    hfRepo: "unsloth/Qwen3.5-35B-A3B-GGUF",
    hfFile: "Qwen3.5-35B-A3B-Q4_K_M.gguf",
    hfRevision: "bc014a17be43adabd7066b7a86075ff935c6a4e2",
    sha256: "3b46d1066bc91cc2d613e3bc22ce691dd77e6f0d33c9060690d24ce6de494375",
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
  performance: ["qwen3.5-2b", "gpt-oss-20b", "gemma4-26b-a4b"],
  workstation: ["qwen3.5-2b", "gpt-oss-20b", "inkling-2-mini"],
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
 * Every repo and 40-char commit revision was checked live on Hugging Face (2026-11-29).
 * Same weights family and 4-bit size class as the GGUF, so a model keeps its character across engines.
 */
export const MLX_MODEL_MAP: Readonly<Record<string, string>> = Object.freeze({
  "qwen3.5-0.8b": "mlx-community/Qwen3.5-0.8B-4bit",
  "qwen3.5-2b": "mlx-community/Qwen3.5-2B-4bit",
  "gemma4-e2b": "mlx-community/gemma-4-e2b-it-4bit",
  "qwen3.5-4b": "mlx-community/Qwen3.5-4B-4bit",
  "gemma4-e4b": "mlx-community/gemma-4-e4b-it-4bit",
  "deepseek-r1-8b": "mlx-community/DeepSeek-R1-0528-Qwen3-8B-4bit",
  "qwen3.5-9b": "mlx-community/Qwen3.5-9B-4bit",
  "gemma4-12b": "mlx-community/gemma-4-12B-it-4bit",
  "gpt-oss-20b": "mlx-community/gpt-oss-20b-MXFP4-Q4",
  "devstral-small-2507": "mlx-community/Devstral-Small-2507-4bit",
  "inkling-2-mini": "mlx-community/Inkling-2-Mini-4bit",
  "gemma4-26b-a4b": "mlx-community/gemma-4-26b-a4b-it-4bit",
  "qwen3.8-27b": "mlx-community/Qwen3.8-27B-4bit",
  "gemma4-31b": "mlx-community/gemma-4-31b-it-4bit",
  "qwen3.5-35b-a3b": "mlx-community/Qwen3.5-35B-A3B-4bit",
});

/** Immutable 40-char Hugging Face commit revisions for every MLX repo above (verified 2026-11-29). */
export const MLX_MODEL_REVISIONS: Readonly<Record<string, string>> = Object.freeze({
  "qwen3.5-0.8b": "da28692b5f139cb0ec58a356b437486b7dac7462",
  "qwen3.5-2b": "674aaa7240b91e8012fcad5d791b7dfe5ba90207",
  "gemma4-e2b": "238767527555cb75a05732a84dff5d6ba0dd6809",
  "qwen3.5-4b": "0e7ffd5c629ef7719d4cbc04069232580bfa9d9c",
  "gemma4-e4b": "475b9088d29754a3379866cf5aeb6b41acd313c2",
  "deepseek-r1-8b": "b9b5af4fa18feb8cdbccdadf3aad2c83d0abbe51",
  "qwen3.5-9b": "8b2b98c00a6b4d291155e4890773ca8f769aee53",
  "gemma4-12b": "73bcf09092aa277861d5a191b989b666f7f32e8f",
  "gpt-oss-20b": "f356f2747216d7e98fee755df25987459fc19089",
  "devstral-small-2507": "6682fbe637d71e568137b06512e5dc0fbbbd73b9",
  "inkling-2-mini": "9c0e2960609ba7cb40daf92c6f7bf8ed56e1dd62",
  "gemma4-26b-a4b": "0d77464eeb233a2da68ebf9d7dc4edaac7db956d",
  "qwen3.8-27b": "b935172e4bb5dcd0543774a34748fb92422e3027",
  "gemma4-31b": "696d436c404745a59f30e4939a658162b0a9e57f",
  "qwen3.5-35b-a3b": "1e20fd8d42056f870933bf98ca6211024744f7ec",
});

/** Total repository bytes at each pinned MLX revision above (verified live via Hugging Face tree API, 2026-11-29). */
export const MLX_MODEL_BYTES: Readonly<Record<string, number>> = Object.freeze({
  "qwen3.5-0.8b": 652029391,
  "qwen3.5-2b": 1749081927,
  "gemma4-e2b": 3583088661,
  "qwen3.5-4b": 3061130647,
  "gemma4-e4b": 5179241512,
  "deepseek-r1-8b": 4619338530,
  "qwen3.5-9b": 5977073303,
  "gemma4-12b": 6773372848,
  "gpt-oss-20b": 11206563096,
  "devstral-small-2507": 13277567077,
  "inkling-2-mini": 17334682159,
  "gemma4-26b-a4b": 15373588575,
  "qwen3.8-27b": 16074310928,
  "gemma4-31b": 18444421751,
  "qwen3.5-35b-a3b": 20418624545,
});

/** Required non-empty files at each pinned MLX revision above (verified live via Hugging Face tree API, 2026-11-29). */
export const MLX_MODEL_FILES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  "qwen3.5-0.8b": ["config.json", "model.safetensors", "model.safetensors.index.json", "preprocessor_config.json", "processor_config.json", "tokenizer.json", "tokenizer_config.json", "video_preprocessor_config.json", "vocab.json"],
  "qwen3.5-2b": ["config.json", "model.safetensors", "model.safetensors.index.json", "preprocessor_config.json", "processor_config.json", "tokenizer.json", "tokenizer_config.json", "video_preprocessor_config.json", "vocab.json"],
  "gemma4-e2b": ["config.json", "generation_config.json", "model.safetensors", "model.safetensors.index.json", "processor_config.json", "tokenizer.json", "tokenizer_config.json"],
  "qwen3.5-4b": ["config.json", "model.safetensors", "model.safetensors.index.json", "preprocessor_config.json", "processor_config.json", "tokenizer.json", "tokenizer_config.json", "video_preprocessor_config.json", "vocab.json"],
  "gemma4-e4b": ["config.json", "generation_config.json", "model.safetensors", "model.safetensors.index.json", "processor_config.json", "tokenizer.json", "tokenizer_config.json"],
  "deepseek-r1-8b": ["config.json", "model.safetensors", "model.safetensors.index.json", "special_tokens_map.json", "tokenizer.json", "tokenizer_config.json"],
  "qwen3.5-9b": ["config.json", "model-00001-of-00002.safetensors", "model-00002-of-00002.safetensors", "model.safetensors.index.json", "preprocessor_config.json", "processor_config.json", "tokenizer.json", "tokenizer_config.json", "video_preprocessor_config.json", "vocab.json"],
  "gemma4-12b": ["config.json", "generation_config.json", "model-00001-of-00002.safetensors", "model-00002-of-00002.safetensors", "model.safetensors.index.json", "processor_config.json", "tokenizer.json", "tokenizer_config.json"],
  "gpt-oss-20b": ["config.json", "generation_config.json", "model-00001-of-00003.safetensors", "model-00002-of-00003.safetensors", "model-00003-of-00003.safetensors", "model.safetensors.index.json", "special_tokens_map.json", "tokenizer.json", "tokenizer_config.json"],
  "devstral-small-2507": ["config.json", "generation_config.json", "model-00001-of-00003.safetensors", "model-00002-of-00003.safetensors", "model-00003-of-00003.safetensors", "model.safetensors.index.json", "special_tokens_map.json", "tokenizer.json", "tokenizer_config.json"],
  "inkling-2-mini": ["config.json", "generation_config.json", "model-00001-of-00004.safetensors", "model-00002-of-00004.safetensors", "model-00003-of-00004.safetensors", "model-00004-of-00004.safetensors", "model.safetensors.index.json", "tokenizer.json", "tokenizer_config.json"],
  "gemma4-26b-a4b": ["config.json", "generation_config.json", "model-00001-of-00003.safetensors", "model-00002-of-00003.safetensors", "model-00003-of-00003.safetensors", "model.safetensors.index.json", "processor_config.json", "tokenizer.json", "tokenizer_config.json"],
  "qwen3.8-27b": ["config.json", "generation_config.json", "model-00001-of-00003.safetensors", "model-00002-of-00003.safetensors", "model-00003-of-00003.safetensors", "model.safetensors.index.json", "preprocessor_config.json", "processor_config.json", "tokenizer.json", "tokenizer_config.json", "video_preprocessor_config.json", "vocab.json"],
  "gemma4-31b": ["config.json", "generation_config.json", "model-00001-of-00004.safetensors", "model-00002-of-00004.safetensors", "model-00003-of-00004.safetensors", "model-00004-of-00004.safetensors", "model.safetensors.index.json", "processor_config.json", "tokenizer.json", "tokenizer_config.json"],
  "qwen3.5-35b-a3b": ["config.json", "generation_config.json", "model-00001-of-00004.safetensors", "model-00002-of-00004.safetensors", "model-00003-of-00004.safetensors", "model-00004-of-00004.safetensors", "model.safetensors.index.json", "preprocessor_config.json", "processor_config.json", "tokenizer.json", "tokenizer_config.json", "video_preprocessor_config.json", "vocab.json"],
});

export function getMlxRepoForModel(modelId: string): string | null {
  return Object.prototype.hasOwnProperty.call(MLX_MODEL_MAP, modelId) ? MLX_MODEL_MAP[modelId]! : null;
}

export function getMlxRevisionForModel(modelId: string): string | null {
  return Object.prototype.hasOwnProperty.call(MLX_MODEL_REVISIONS, modelId) ? MLX_MODEL_REVISIONS[modelId]! : null;
}

export function getMlxSizeBytesForModel(modelId: string): number | null {
  return Object.prototype.hasOwnProperty.call(MLX_MODEL_BYTES, modelId) ? MLX_MODEL_BYTES[modelId]! : null;
}

export function getMlxFilesForModel(modelId: string): readonly string[] | null {
  return Object.prototype.hasOwnProperty.call(MLX_MODEL_FILES, modelId) ? MLX_MODEL_FILES[modelId]! : null;
}
