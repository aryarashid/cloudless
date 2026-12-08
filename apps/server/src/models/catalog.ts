import type {
  HardwareProfile,
  ModelDefinition,
  ModelLicense,
  ModelMachineRank,
  ModelMmprojDefinition,
  ModelRole,
} from "@cloudless/shared";
import { PINNED_LLAMA_BUILD } from "../runtime/llamaRuntime.js";
import {
  DISK_HEADROOM_BYTES,
  ENGINE_MARGIN_BYTES,
  rankCatalogForHardware,
  rankModelForHardware,
  selectRecommendedModels,
  type RankedModel,
  type RankingOptions,
} from "./ranker.js";

export { DISK_HEADROOM_BYTES, ENGINE_MARGIN_BYTES, rankCatalogForHardware, rankModelForHardware };
export type { RankedModel, RankingOptions };

/** ISO date of the bundled catalog snapshot, used to compare against cached/remote manifests. */
export const BUNDLED_CATALOG_UPDATED_AT = "2026-12-07";

const ROLE_LABELS: Record<ModelRole, string> = {
  fast: "Fast",
  balanced: "Balanced",
  smart: "Smart",
};

/**
 * Licences as each publisher states them on its own Hugging Face repository (checked 2026-12-07).
 * The link goes to the publisher's statement, not to a re-pack. This is a reading of those pages,
 * not legal advice. `THIRD_PARTY_NOTICES.md` carries the same list, and a test keeps the two in step.
 */
const apache = (publisherRepo: string): ModelLicense =>
  Object.freeze({ name: "Apache 2.0", url: `https://huggingface.co/${publisherRepo}` });
const mit = (publisherRepo: string): ModelLicense =>
  Object.freeze({ name: "MIT", url: `https://huggingface.co/${publisherRepo}` });
/** Google publishes Gemma 4 under Apache 2.0 and keeps its own page for it. */
const GEMMA_4_LICENSE: ModelLicense = Object.freeze({
  name: "Apache 2.0",
  url: "https://ai.google.dev/gemma/docs/gemma_4_license",
  notice: "Gemma is a model family from Google.",
});
/** The Linux Foundation's Open Model, Data and Weights license. It asks for a copy of its text to travel with the model. */
const OPENMDW_1_1: ModelLicense = Object.freeze({ name: "OpenMDW 1.1", url: "https://openmdw.ai/license/1-1/" });

type MmprojSeed = Omit<ModelMmprojDefinition, "downloadUrl">;

type CatalogSeed = Omit<ModelDefinition, "downloadUrl" | "roleLabel" | "quantization" | "mmproj"> & {
  /** Immutable Hugging Face commit SHA. */
  hfRevision: string;
  /** Expected lowercase SHA-256 hex digest of the GGUF file. */
  sha256: string;
  /** Defaults to Q4_K_M. */
  quantization?: string;
  /** Optional verified `--mmproj` vision projector at the same pinned revision. */
  mmproj?: MmprojSeed;
};

function define(seed: CatalogSeed): ModelDefinition {
  const { mmproj, ...rest } = seed;
  return {
    ...rest,
    roleLabel: ROLE_LABELS[seed.role],
    quantization: seed.quantization ?? "Q4_K_M",
    downloadUrl: `https://huggingface.co/${seed.hfRepo}/resolve/${seed.hfRevision}/${seed.hfFile}`,
    ...(mmproj
      ? {
          mmproj: {
            ...mmproj,
            downloadUrl: `https://huggingface.co/${seed.hfRepo}/resolve/${seed.hfRevision}/${mmproj.hfFile}`,
          },
        }
      : {}),
  };
}

/**
 * Local filename for a model's `--mmproj` vision projector inside `modelsDir`.
 * Prefixed with the model id because most Hugging Face repos reuse `mmproj-F16.gguf`.
 */
export function getMmprojLocalFileName(model: Pick<ModelDefinition, "id" | "mmproj">): string | null {
  if (!model.mmproj) return null;
  return `${model.id}--${model.mmproj.hfFile}`;
}

/**
 * Curated multi-family open-weight catalog (Qwen, Gemma 4, OpenAI gpt-oss,
 * Thinking Machines Inkling 2, Mistral, DeepSeek R1, Phi-4, Hermes 4, GLM 4.7,
 * and NVIDIA Nemotron 3.5). Every commit SHA, byte size, LFS SHA-256 digest,
 * and `--mmproj` vision projector was verified live on Hugging Face.
 * `contextLength` is the model's native window; llamaRuntime caps it per hardware tier.
 */
export const MODEL_CATALOG: readonly ModelDefinition[] = Object.freeze([
  define({
    id: "qwen3.5-0.8b",
    license: apache("Qwen/Qwen3.5-0.8B"),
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
    mmproj: {
      hfFile: "mmproj-F16.gguf",
      sizeBytes: 204987232,
      sha256: "56e4c6cfe73b0c82e3e82bc518d7591997e61d81f723fc41a586f4fa69ea2453",
    },
    ranking: { quality: 52, coding: 48, reasoning: 50, activeParamsB: 0.8, releasedAt: "2026-03-01", defaultEligible: true },
  }),
  define({
    id: "qwen3.5-2b",
    license: apache("Qwen/Qwen3.5-2B"),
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
    mmproj: {
      hfFile: "mmproj-F16.gguf",
      sizeBytes: 668227264,
      sha256: "7035e9cb8d7c6a9681d07eef9a364783e86ea4cd73faab2eabb4f43a101830c7",
    },
    ranking: { quality: 64, coding: 60, reasoning: 62, activeParamsB: 2, releasedAt: "2026-03-01", defaultEligible: true },
  }),
  define({
    id: "gemma4-e2b",
    license: GEMMA_4_LICENSE,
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
    mmproj: {
      hfFile: "mmproj-F16.gguf",
      sizeBytes: 985654080,
      sha256: "140be8d7849741f88c50757d529b84373ee8e27052cc2236855b537f4a8215fa",
    },
    ranking: { quality: 66, coding: 62, reasoning: 64, activeParamsB: 2.3, releasedAt: "2026-04-02", defaultEligible: true },
  }),
  define({
    id: "qwen3.5-4b",
    license: apache("Qwen/Qwen3.5-4B"),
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
    mmproj: {
      hfFile: "mmproj-F16.gguf",
      sizeBytes: 672423616,
      sha256: "cd88edcf8d031894960bb0c9c5b9b7e1fea6ebee02b9f7ce925a00d12891f864",
    },
    ranking: { quality: 71, coding: 68, reasoning: 70, activeParamsB: 4, releasedAt: "2026-03-01", defaultEligible: true },
  }),
  define({
    id: "gemma4-e4b",
    license: GEMMA_4_LICENSE,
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
    mmproj: {
      hfFile: "mmproj-F16.gguf",
      sizeBytes: 990372672,
      sha256: "ddf46c21d7078e95338cfc22306b19b276a29a5ad089023449dd54d4b6170a51",
    },
    ranking: { quality: 75, coding: 70, reasoning: 72, activeParamsB: 4.5, releasedAt: "2026-04-02", defaultEligible: true },
  }),
  define({
    id: "deepseek-r1-8b",
    license: mit("deepseek-ai/DeepSeek-R1-0528-Qwen3-8B"),
    displayName: "DeepSeek R1 8B",
    shortName: "DeepSeek R1",
    family: "DeepSeek",
    role: "smart",
    specialty: "reasoning",
    tagline: "Works through math and logic step by step.",
    description:
      "DeepSeek's R1-0528 reasoning model distilled to 8B parameters. Optional specialist: once installed on 12 to 16 GB machines, Auto routes math, proofs, and multi-step logic here.",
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
    ranking: { quality: 76, coding: 74, reasoning: 83, activeParamsB: 8, releasedAt: "2025-05-28", defaultEligible: false },
  }),
  define({
    id: "qwen3.5-9b",
    license: apache("Qwen/Qwen3.5-9B"),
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
    mmproj: {
      hfFile: "mmproj-F16.gguf",
      sizeBytes: 918166080,
      sha256: "f70dc3509053962b0d0d3ee8a7eacebf5d60aa560cad78254ae8698516ae029f",
    },
    ranking: { quality: 79, coding: 78, reasoning: 79, activeParamsB: 9, releasedAt: "2026-03-01", defaultEligible: true },
  }),
  define({
    id: "gemma4-12b",
    license: GEMMA_4_LICENSE,
    displayName: "Gemma 4 12B",
    shortName: "Gemma 12B",
    family: "Gemma",
    role: "balanced",
    tagline: "Careful writing and analysis.",
    description:
      "Google's 12B Gemma 4 for 16 GB laptops. Handles long-document synthesis, nuanced writing, and structured outputs.",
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
    mmproj: {
      hfFile: "mmproj-F16.gguf",
      sizeBytes: 175115840,
      sha256: "91f086971e56d7a7d8d39e271873fccdb49541bd259d6e02c401a4f1cb7a219e",
    },
    ranking: { quality: 81, coding: 78, reasoning: 80, activeParamsB: 12, releasedAt: "2026-04-02", defaultEligible: true },
  }),
  define({
    id: "hermes-4-14b",
    license: apache("NousResearch/Hermes-4-14B"),
    displayName: "Nous Hermes 4 14B",
    shortName: "Hermes 4",
    family: "Hermes",
    role: "balanced",
    tagline: "Follows detailed instructions through long, multi-step jobs.",
    description:
      "Nous Research's 14B Hermes 4 for structured tool calling, detailed instruction following, and multi-step tasks on 16 to 24 GB machines.",
    supportsReasoning: true,
    contextLength: 131072,
    parameterLabel: "14B",
    minRamGB: 16,
    recommendedRamGB: 24,
    sizeBytes: 9001753536,
    hfRepo: "bartowski/NousResearch_Hermes-4-14B-GGUF",
    hfFile: "NousResearch_Hermes-4-14B-Q4_K_M.gguf",
    hfRevision: "0693c8f45031215d6734406947e6b43d1b3ee0de",
    sha256: "7ad9be1e446e3da0c149fdf55284c90be666d3e13c6e2581587853f4f9538073",
    ranking: { quality: 80, coding: 79, reasoning: 80, activeParamsB: 14, releasedAt: "2026-02-15", defaultEligible: true },
  }),
  define({
    id: "phi-4-reasoning-plus",
    license: mit("microsoft/Phi-4-reasoning-plus"),
    displayName: "Microsoft Phi-4 Reasoning+",
    shortName: "Phi-4 Plus",
    family: "Phi",
    role: "smart",
    specialty: "reasoning",
    tagline: "Strong at science, math and structured problems.",
    description:
      "Microsoft's reinforcement-learned 14B Phi-4 reasoning model for math proofs, algorithms, and scientific analysis.",
    supportsReasoning: true,
    contextLength: 32768,
    parameterLabel: "14B",
    minRamGB: 16,
    recommendedRamGB: 24,
    sizeBytes: 9053117120,
    hfRepo: "unsloth/Phi-4-reasoning-plus-GGUF",
    hfFile: "Phi-4-reasoning-plus-Q4_K_M.gguf",
    hfRevision: "80fff8542dc7b88dba725b660beefd80e91e80c9",
    sha256: "faf720745e20df40f52ee218be14c72b33070f7aacc508b3fbc61d47f32b4ffe",
    ranking: { quality: 81, coding: 79, reasoning: 87, activeParamsB: 14, releasedAt: "2025-05-01", defaultEligible: false },
  }),
  define({
    id: "gpt-oss-20b",
    license: apache("openai/gpt-oss-20b"),
    displayName: "OpenAI gpt-oss 20B",
    shortName: "gpt-oss 20B",
    family: "OpenAI",
    role: "balanced",
    tagline: "Quick, capable reasoning from OpenAI's open model.",
    description:
      "OpenAI's Apache 2.0 mixture-of-experts model activating 3.6B parameters per token. Streams fast on 24 GB laptops for coding and technical analysis.",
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
    ranking: { quality: 85, coding: 83, reasoning: 85, activeParamsB: 3.6, releasedAt: "2025-08-05", defaultEligible: true },
  }),
  define({
    id: "devstral-small-2507",
    license: apache("mistralai/Devstral-Small-2507"),
    displayName: "Mistral Devstral Small",
    shortName: "Devstral",
    family: "Mistral",
    role: "smart",
    specialty: "coding",
    tagline: "Built for programming and work across a whole project.",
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
    ranking: { quality: 83, coding: 88, reasoning: 78, activeParamsB: 24, releasedAt: "2025-07-10", defaultEligible: false },
  }),
  define({
    id: "mistral-small-3.2-24b",
    license: apache("mistralai/Mistral-Small-3.2-24B-Instruct-2506"),
    displayName: "Mistral Small 3.2 24B",
    shortName: "Mistral 3.2",
    family: "Mistral",
    role: "smart",
    tagline: "Clear general writing, and it reads pictures.",
    description:
      "Mistral's upgraded 24B workhorse with stronger instruction following, clean prose, reliable tool use, and built-in local image understanding.",
    supportsReasoning: false,
    contextLength: 131072,
    parameterLabel: "24B",
    minRamGB: 24,
    recommendedRamGB: 32,
    sizeBytes: 14333922848,
    hfRepo: "unsloth/Mistral-Small-3.2-24B-Instruct-2506-GGUF",
    hfFile: "Mistral-Small-3.2-24B-Instruct-2506-Q4_K_M.gguf",
    hfRevision: "b750ec2299225e492f1bd27cab88a0a595fa848f",
    sha256: "a3cc56310807ed0d145eaf9f018ccda9ae7ad8edb41ec870aa2454b0d4700b3c",
    mmproj: {
      hfFile: "mmproj-BF16.gguf",
      sizeBytes: 879257792,
      sha256: "fd1cc76c8bdfc97ffa0af7429505173aed97edfa8ad5cbd605a72812b6eb2a29",
    },
    ranking: { quality: 82, coding: 80, reasoning: 76, activeParamsB: 24, releasedAt: "2025-06-20", defaultEligible: true },
  }),
  define({
    id: "inkling-2-mini",
    license: apache("thinkingmachines/Inkling-2-Mini"),
    displayName: "Inkling 2 Mini",
    shortName: "Inkling 2",
    family: "Inkling",
    role: "smart",
    tagline: "Strong reasoning and coding at laptop speed.",
    description:
      "Thinking Machines Lab's Apache 2.0 looped-layer MoE (~4B active parameters, 1M native context) for software engineering and multi-step reasoning on 32 to 48 GB+ machines.",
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
    ranking: { quality: 90, coding: 91, reasoning: 91, activeParamsB: 4, releasedAt: "2026-11-20", defaultEligible: true },
  }),
  define({
    id: "gemma4-26b-a4b",
    license: GEMMA_4_LICENSE,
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
    mmproj: {
      hfFile: "mmproj-F16.gguf",
      sizeBytes: 1193058784,
      sha256: "418a6d8723067cd712235facbbc5cba6c8fbbd413fc1292d2aace5a027d5a42f",
    },
    ranking: { quality: 88, coding: 85, reasoning: 87, activeParamsB: 4, releasedAt: "2026-04-02", defaultEligible: true },
  }),
  define({
    id: "qwen3.8-27b",
    license: apache("Qwen/Qwen3.8-27B"),
    displayName: "Qwen 3.8 Pro",
    shortName: "Qwen 3.8",
    family: "Qwen",
    role: "smart",
    tagline: "Deep reasoning for hard code and research.",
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
    mmproj: {
      hfFile: "mmproj-F16.gguf",
      sizeBytes: 927607488,
      sha256: "cbb841a9ee0636b2ec172f5bb8df2ea8dfeb01e90fe7c6126581d662a0b4e43e",
    },
    ranking: { quality: 91, coding: 90, reasoning: 91, activeParamsB: 27, releasedAt: "2026-11-07", defaultEligible: true },
  }),
  define({
    id: "glm-4.7-flash",
    license: mit("zai-org/GLM-4.7-Flash"),
    displayName: "GLM 4.7 Flash",
    shortName: "GLM 4.7",
    family: "GLM",
    role: "balanced",
    tagline: "Very fast for coding and everyday chat.",
    description:
      "Zhipu's 30B-A3B sparse mixture-of-experts model. Activates only 3B parameters per token for rapid responses across coding, tool calling, and daily work.",
    supportsReasoning: true,
    contextLength: 202752,
    parameterLabel: "30B (3B active)",
    minRamGB: 28,
    recommendedRamGB: 36,
    sizeBytes: 18312339808,
    hfRepo: "unsloth/GLM-4.7-Flash-GGUF",
    hfFile: "GLM-4.7-Flash-Q4_K_M.gguf",
    hfRevision: "0d32489ecb9db6d2a4fc93bd27ef01519f95474d",
    sha256: "29837ed2c0fc5f51981adf8ac8083fcf80743c598381f13e9f06cbad0498b174",
    ranking: { quality: 85, coding: 86, reasoning: 84, activeParamsB: 3, releasedAt: "2026-01-19", defaultEligible: true },
  }),
  define({
    id: "qwen3-coder-30b-a3b",
    license: apache("Qwen/Qwen3-Coder-30B-A3B-Instruct"),
    displayName: "Qwen 3 Coder 30B",
    shortName: "Qwen Coder",
    family: "Qwen",
    role: "smart",
    specialty: "coding",
    tagline: "Fast coding help across large projects.",
    description:
      "Qwen's dedicated 30B-A3B coding specialist with 256K native context. Optional specialist: once installed, Auto routes multi-file software engineering here at MoE speed.",
    supportsReasoning: false,
    contextLength: 262144,
    parameterLabel: "30B (3.3B active)",
    minRamGB: 28,
    recommendedRamGB: 36,
    sizeBytes: 18556689568,
    hfRepo: "unsloth/Qwen3-Coder-30B-A3B-Instruct-GGUF",
    hfFile: "Qwen3-Coder-30B-A3B-Instruct-Q4_K_M.gguf",
    hfRevision: "b17cb02dd882d5b6ab62fc777ad2995f19668350",
    sha256: "fadc3e5f8d42bf7e894a785b05082e47daee4df26680389817e2093056f088ad",
    ranking: { quality: 86, coding: 91, reasoning: 80, activeParamsB: 3.3, releasedAt: "2025-07-31", defaultEligible: false },
  }),
  define({
    id: "gemma4-31b",
    license: GEMMA_4_LICENSE,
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
    hfRevision: "c1ac76e99d5513b141e8adde7288b85c3f9c32ec",
    sha256: "38bd64c852c4b460434cc7162fa9bdcf242faf86502581a754cb72956bb17f84",
    mmproj: {
      hfFile: "mmproj-F16.gguf",
      sizeBytes: 1198957024,
      sha256: "6edcca228213c28d3567a35d22f849eea52d8360875093851959adf5d2f270eb",
    },
    ranking: { quality: 90, coding: 87, reasoning: 89, activeParamsB: 31, releasedAt: "2026-04-02", defaultEligible: true },
  }),
  define({
    id: "qwen3.5-35b-a3b",
    license: apache("Qwen/Qwen3.5-35B-A3B"),
    displayName: "Qwen 3.5 Max",
    shortName: "Qwen Max",
    family: "Qwen",
    role: "smart",
    tagline: "Broad knowledge and long conversations.",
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
    mmproj: {
      hfFile: "mmproj-F16.gguf",
      sizeBytes: 899283648,
      sha256: "a516ab92e8240da4734d68352bdfba84c16e830ee40010b8fac80d69c77272ff",
    },
    ranking: { quality: 87, coding: 86, reasoning: 87, activeParamsB: 3, releasedAt: "2026-03-01", defaultEligible: true },
  }),
  define({
    id: "nemotron-3.5-lightning-30b",
    license: OPENMDW_1_1,
    displayName: "NVIDIA Nemotron 3.5 Lightning",
    shortName: "Nemotron 3.5",
    family: "NVIDIA",
    role: "smart",
    tagline: "Fast reasoning over very long conversations.",
    description:
      "NVIDIA's 30B-A3B hybrid Mamba-Transformer architecture. High throughput over long conversations, complex tool chains, and deep technical tasks.",
    supportsReasoning: true,
    contextLength: 262144,
    parameterLabel: "30B (3B active)",
    minRamGB: 32,
    recommendedRamGB: 48,
    sizeBytes: 25266255936,
    hfRepo: "unsloth/NVIDIA-Nemotron-3.5-Lightning-30B-A3B-GGUF",
    hfFile: "NVIDIA-Nemotron-3.5-Lightning-30B-A3B-UD-Q4_K_M.gguf",
    hfRevision: "f2d3fe3694501008786e81e5f20360cbf715496a",
    sha256: "edcb5d4650796ed2fb412498de6f83b585862312c747ddb74f0ea04b22206181",
    quantization: "UD-Q4_K_M",
    ranking: { quality: 88, coding: 88, reasoning: 89, activeParamsB: 3, releasedAt: "2026-11-18", defaultEligible: true },
  }),

  // Optional models. Installing one does not change the default tier trios.
  define({
    id: "laguna-xs-2.1",
    displayName: "Laguna XS 2.1",
    shortName: "Laguna",
    family: "Poolside",
    role: "smart",
    specialty: "coding",
    tagline: "Helps write, review and repair code.",
    description: "Poolside's optional coding model for working through changes to a codebase.",
    supportsReasoning: true,
    contextLength: 262144,
    parameterLabel: "33B",
    minRamGB: 36,
    recommendedRamGB: 48,
    license: {
      name: "OpenMDW 1.1",
      url: "https://huggingface.co/poolside/Laguna-XS-2.1/blob/main/LICENSE.md",
    },
    sizeBytes: 20274300032,
    hfRepo: "poolside/Laguna-XS-2.1-GGUF",
    hfFile: "Laguna-XS-2.1-Q4_K_M.gguf",
    hfRevision: "1a37c0a5fb8c7a18e6106decb6be6327d1b63fa6",
    sha256: "1ac7079101fca5a6df8c5a7523a3c30ea7d1c0e4b1258090e7d6d4039287f6cb",
    ranking: { quality: 89, coding: 93, reasoning: 88, activeParamsB: 33, releasedAt: "2026-11-10", defaultEligible: false },
  }),
  define({
    id: "qwen3.6-35b-a3b",
    displayName: "Qwen 3.6 35B A3B",
    shortName: "Qwen 3.6",
    family: "Qwen",
    role: "smart",
    specialty: "coding",
    tagline: "Works through code changes and picture questions.",
    description: "An optional Qwen model for coding, longer questions and understanding pictures.",
    supportsReasoning: true,
    contextLength: 262144,
    parameterLabel: "35B A3B",
    minRamGB: 36,
    recommendedRamGB: 48,
    quantization: "UD-Q4_K_M",
    license: apache("Qwen/Qwen3.6-35B-A3B"),
    sizeBytes: 22134528992,
    hfRepo: "unsloth/Qwen3.6-35B-A3B-GGUF",
    hfFile: "Qwen3.6-35B-A3B-UD-Q4_K_M.gguf",
    hfRevision: "a483e9e6cbd595906af30beda3187c2663a1118c",
    sha256: "ac0e2c1189e055faa36eff361580e79c5bd6f8e76bffb4ce547f167d53e31a61",
    mmproj: {
      hfFile: "mmproj-F16.gguf",
      sizeBytes: 899283680,
      sha256: "8971ee4f331ff0a4c609374f32984b3d4e6dc086c0aa35f1d637fad1829e887f",
    },
    ranking: { quality: 90, coding: 91, reasoning: 90, activeParamsB: 3, releasedAt: "2026-11-07", defaultEligible: false },
  }),
  define({
    id: "minicpm5-2b",
    displayName: "MiniCPM5 2B",
    shortName: "MiniCPM",
    family: "MiniCPM",
    role: "balanced",
    specialty: "coding",
    tagline: "A small helper for code and everyday problems.",
    description: "An optional compact model for coding and reasoning on computers with less memory.",
    supportsReasoning: true,
    contextLength: 131072,
    parameterLabel: "2B",
    minRamGB: 8,
    recommendedRamGB: 12,
    license: apache("openbmb/MiniCPM5-2B"),
    sizeBytes: 1561318368,
    hfRepo: "openbmb/MiniCPM5-2B-GGUF",
    hfFile: "MiniCPM5-2B-Q4_K_M.gguf",
    hfRevision: "8ad02b786ab81e33d465e1c80562640c55ab2877",
    sha256: "ec2d5801640099e97d8d7e8003ad4d81f336e757811f03a26173dddf386602fd",
    ranking: { quality: 66, coding: 70, reasoning: 66, activeParamsB: 2, releasedAt: "2026-11-15", defaultEligible: false },
  }),
  define({
    id: "ternary-bonsai-2.5-27b",
    displayName: "Ternary Bonsai 2.5 27B",
    shortName: "Bonsai",
    family: "Bonsai",
    role: "smart",
    specialty: "reasoning",
    tagline: "Thinks through problems and explains pictures.",
    description: "An optional model for reasoning, coding and questions about pictures.",
    supportsReasoning: true,
    contextLength: 262144,
    parameterLabel: "27B",
    minRamGB: 16,
    recommendedRamGB: 24,
    quantization: "Q2_0",
    license: apache("prism-ml/Ternary-Bonsai-2.5-27B-GGUF"),
    sizeBytes: 7673194848,
    hfRepo: "prism-ml/Ternary-Bonsai-2.5-27B-GGUF",
    hfFile: "Ternary-Bonsai-2.5-27B-Q2_0.gguf",
    hfRevision: "28a7093cc25bc151cc2b284c5570f12ce343fdcf",
    sha256: "84496171ca79d4d33fb45612a2afd8303ec494baf916281023b7dc9cb3b3b9fa",
    mmproj: {
      hfFile: "Ternary-Bonsai-2.5-27B-mmproj-Q8_0.gguf",
      sizeBytes: 629246976,
      sha256: "6807ede61d570bb86ba34b756a0fa109edc33668604de867c6ea6d8f1d631903",
    },
    ranking: { quality: 83, coding: 81, reasoning: 85, activeParamsB: 27, releasedAt: "2026-11-20", defaultEligible: false },
  }),
  define({
    id: "mellum2.1-12b",
    displayName: "Mellum 2.1 Thinking",
    shortName: "Mellum",
    family: "Mellum",
    role: "smart",
    specialty: "coding",
    tagline: "Thinks through code changes before answering.",
    description: "JetBrains' optional coding model for reviewing, explaining and changing code.",
    supportsReasoning: true,
    contextLength: 131072,
    parameterLabel: "12B A2.5B",
    minRamGB: 16,
    recommendedRamGB: 24,
    license: apache("JetBrains/Mellum2.1-12B-A2.5B-Thinking"),
    sizeBytes: 8071295264,
    hfRepo: "JetBrains/Mellum2.1-12B-A2.5B-Thinking-GGUF",
    hfFile: "Mellum2.1-12B-A2.5B-Thinking-Q4_K_M.gguf",
    hfRevision: "42f68c5f53975b7b88bd6dca61161ae88dc3c149",
    sha256: "ecc4d5b8107fc219e23c494b2d107552137637b6c6002ee713e0ba8af7fa2755",
    ranking: { quality: 80, coding: 86, reasoning: 81, activeParamsB: 2.5, releasedAt: "2026-11-12", defaultEligible: false },
  }),
  define({
    id: "nemotron-3.5-bolt-e4b",
    displayName: "Nemotron 3.5 Bolt",
    shortName: "Bolt",
    family: "NVIDIA",
    role: "balanced",
    tagline: "Clear replies for everyday conversations.",
    description: "NVIDIA's optional text model for local assistants and everyday conversations.",
    supportsReasoning: true,
    contextLength: 65536,
    parameterLabel: "E4B",
    minRamGB: 16,
    recommendedRamGB: 24,
    license: {
      name: "OpenMDW 1.1",
      url: "https://huggingface.co/nvidia/NVIDIA-Nemotron-3.5-Bolt-E4B-4GB",
    },
    sizeBytes: 6180446624,
    hfRepo: "nvidia/NVIDIA-Nemotron-3.5-Bolt-E4B-4GB",
    hfFile: "Nemotron-3.5-Bolt-E4B-Q4_K_M.gguf",
    hfRevision: "f42033d1f1cbbb6c01610ee05d33644e7a611f49",
    sha256: "813360d24b7a366bd376f6ad479d4064d33c00568a9ca69eee514832f31f6514",
    ranking: { quality: 76, coding: 75, reasoning: 76, activeParamsB: 4, releasedAt: "2026-11-18", defaultEligible: false },
  }),

  // Expanded range additions (6 GB compact up to 128 GB workstation, including Qwen 4).
  define({
    id: "phi-4-mini",
    license: mit("microsoft/Phi-4-mini-instruct"),
    displayName: "Microsoft Phi-4 Mini",
    shortName: "Phi-4 Mini",
    family: "Phi",
    role: "fast",
    tagline: "Crisp writing and clear instructions on lighter machines.",
    description:
      "Microsoft's compact 3.8B general model with a 128K context window. A light, clean alternative for smaller laptops.",
    supportsReasoning: false,
    contextLength: 131072,
    parameterLabel: "3.8B",
    minRamGB: 6,
    recommendedRamGB: 8,
    sizeBytes: 2491874688,
    hfRepo: "bartowski/microsoft_Phi-4-mini-instruct-GGUF",
    hfFile: "microsoft_Phi-4-mini-instruct-Q4_K_M.gguf",
    hfRevision: "7ff82c2aaa4dde30121698a973765f39be5288c0",
    sha256: "01999f17c39cc3074afae5e9c539bc82d45f2dd7faa3917c66cbef76fce8c0c2",
    ranking: { quality: 62, coding: 60, reasoning: 58, activeParamsB: 3.8, releasedAt: "2025-02-26", defaultEligible: true },
  }),
  define({
    id: "mimo-v2.6-distill-9b",
    license: mit("XiaomiMiMo/MiMo-V2.6-Distill-Qwen-9B"),
    displayName: "Xiaomi MiMo 2.6 9B",
    shortName: "MiMo 2.6",
    family: "MiMo",
    role: "smart",
    specialty: "coding",
    tagline: "Sharp coding, tools and picture help on everyday laptops.",
    description:
      "Xiaomi MiMo's compact 9B model tuned for coding, tool use, and visual problem solving on 12 to 16 GB computers.",
    supportsReasoning: true,
    contextLength: 262144,
    parameterLabel: "9B",
    minRamGB: 12,
    recommendedRamGB: 16,
    sizeBytes: 5841049120,
    hfRepo: "bartowski/MiMo-V2.6-Distill-Qwen-9B-GGUF",
    hfFile: "MiMo-V2.6-Distill-Qwen-9B-Q4_K_M.gguf",
    hfRevision: "4371da10c84fb26da3592d4cf312d24aa82b7b65",
    sha256: "4bca6f18c73f72270c7a20c2ea2bea581de8246e318714277120369d34048c81",
    mmproj: {
      hfFile: "mmproj-MiMo-V2.6-Distill-Qwen-9B-f16.gguf",
      sizeBytes: 918166048,
      sha256: "ff348f3180a63188aa7285db85f550fe38acb61dd013c599eb8bad08d2cc2576",
    },
    ranking: { quality: 82, coding: 87, reasoning: 83, activeParamsB: 9, releasedAt: "2026-11-25", defaultEligible: false },
  }),
  define({
    id: "ornith-1.0-9b",
    license: mit("deepreinforce-ai/Ornith-1.0-9B"),
    displayName: "Ornith 1.0 9B",
    shortName: "Ornith 9B",
    family: "Ornith",
    role: "smart",
    specialty: "coding",
    tagline: "Works through terminal, repo and debugging tasks cleanly.",
    description:
      "Deep Reinforce's 9B coding model trained for multi-step repository work, debugging, and picture understanding on 12 to 16 GB computers.",
    supportsReasoning: true,
    contextLength: 262144,
    parameterLabel: "9B",
    minRamGB: 12,
    recommendedRamGB: 16,
    sizeBytes: 5701067872,
    hfRepo: "unsloth/Ornith-1.0-9B-GGUF",
    hfFile: "Ornith-1.0-9B-Q4_K_M.gguf",
    hfRevision: "a674c5a128bb74049b1bb3619f1355073db5b48c",
    sha256: "641675b356a4463677a02a0d703f7b571b39f0b747fbd270b379c848edc29e84",
    mmproj: {
      hfFile: "mmproj-F16.gguf",
      sizeBytes: 918166144,
      sha256: "013638437d619467b92412e6efa281f706132f05ba6d0f4733e50f812c7e32fa",
    },
    ranking: { quality: 82, coding: 88, reasoning: 82, activeParamsB: 9, releasedAt: "2026-11-15", defaultEligible: false },
  }),
  define({
    id: "flint-1.1-40b",
    license: apache("RecursiveSI/flint-v1.1"),
    displayName: "Recursive Flint 1.1",
    shortName: "Flint 1.1",
    family: "Flint",
    role: "smart",
    specialty: "coding",
    tagline: "Fast, focused coding help for bugs, features and tests.",
    description:
      "Recursive's 40B coding specialist that activates only 2.5B parameters per token, moving briskly through multi-file debugging, features and tests.",
    supportsReasoning: true,
    contextLength: 262144,
    parameterLabel: "40B (2.5B active)",
    minRamGB: 36,
    recommendedRamGB: 48,
    quantization: "UD-Q4_K_XL",
    sizeBytes: 25105479424,
    hfRepo: "unsloth/flint-v1.1-GGUF",
    hfFile: "flint-v1.1-UD-Q4_K_XL.gguf",
    hfRevision: "3a53d35c54c9cc25c24d535df4d262e10ab04b33",
    sha256: "22053cd4ac82aeb5b2cef4254e0d729635e0e9741796633788fbb9a06e577d59",
    ranking: { quality: 91, coding: 95, reasoning: 91, activeParamsB: 2.5, releasedAt: "2026-12-02", minLlamaBuild: 12900, defaultEligible: false },
  }),
  define({
    id: "qwen4-35b-a3b",
    license: apache("Qwen/Qwen4-35B-A3B"),
    displayName: "Qwen 4 35B A3B",
    shortName: "Qwen 4",
    family: "Qwen",
    role: "smart",
    tagline: "Deep reasoning, coding and vision over very long chats.",
    description:
      "Alibaba's Qwen 4 flagship with a 1M native context window, step-by-step reasoning, and built-in picture understanding at fast 3B-active speed.",
    supportsReasoning: true,
    contextLength: 1048576,
    parameterLabel: "35B (3B active)",
    minRamGB: 48,
    recommendedRamGB: 64,
    sizeBytes: 36078191840,
    hfRepo: "lmstudio-community/Qwen4-35B-A3B-GGUF",
    hfFile: "Qwen4-35B-A3B-Q4_K_M.gguf",
    hfRevision: "bfb8d610311d828f233e15a756c7e99210ec1bf2",
    sha256: "f471cd0986419792f35f7f8459f710490375c91eec7960a3a72bbde8fd50b88b",
    mmproj: {
      hfFile: "mmproj-Qwen4-35B-A3B-BF16.gguf",
      sizeBytes: 902821984,
      sha256: "af28c20c2a8a0f2f1779f0bef109178724cac9c6c257e17d2e178c217c55e26a",
    },
    ranking: { quality: 95, coding: 94, reasoning: 95, activeParamsB: 3, releasedAt: "2026-12-03", minLlamaBuild: 12969, defaultEligible: true },
  }),
  define({
    id: "qwen3-coder-next-80b",
    license: apache("Qwen/Qwen3-Coder-Next"),
    displayName: "Qwen 3 Coder Next 80B",
    shortName: "Coder Next",
    family: "Qwen",
    role: "smart",
    specialty: "coding",
    tagline: "Heavyweight coding at quick speed on big machines.",
    description:
      "Qwen's 80B workstation coding specialist with 3B active parameters per token. Built for deep multi-file software engineering on 64 GB+ machines.",
    supportsReasoning: true,
    contextLength: 262144,
    parameterLabel: "80B (3B active)",
    minRamGB: 64,
    recommendedRamGB: 96,
    sizeBytes: 48528320544,
    hfRepo: "unsloth/Qwen3-Coder-Next-GGUF",
    hfFile: "Qwen3-Coder-Next-Q4_K_M.gguf",
    hfRevision: "ce09c67b53bc8739eef83fe67b2f5d293c270632",
    sha256: "9e6032d2f3b50a60f17ce8bf5a1d85c71af9b53b89c7978020ae7c660f29b090",
    ranking: { quality: 93, coding: 97, reasoning: 92, activeParamsB: 3, releasedAt: "2026-10-15", defaultEligible: false },
  }),
  define({
    id: "gpt-oss-120b",
    license: apache("openai/gpt-oss-120b"),
    displayName: "OpenAI gpt-oss 120B",
    shortName: "gpt-oss 120B",
    family: "OpenAI",
    role: "smart",
    tagline: "OpenAI's largest open model for high-memory workstations.",
    description:
      "OpenAI's 117B Apache 2.0 workstation model activating 5.1B parameters per token. Deep reasoning and analysis for 96 to 128 GB computers.",
    supportsReasoning: true,
    contextLength: 131072,
    parameterLabel: "117B (5.1B active)",
    minRamGB: 80,
    recommendedRamGB: 96,
    quantization: "MXFP4",
    sizeBytes: 63387346208,
    hfRepo: "ggml-org/gpt-oss-120b-GGUF",
    hfFile: "gpt-oss-120b-MXFP4.gguf",
    hfRevision: "f59990363fbbb67f01bce03e5e7bf0929e3e320b",
    sha256: "582bd40f6886200101f4c4ed9f25f3fe80cc14c86e9e2b37746cd8904a0c622d",
    ranking: { quality: 94, coding: 93, reasoning: 95, activeParamsB: 5.1, releasedAt: "2025-08-05", defaultEligible: true },
  }),

  // Late-2026 open-weight additions (optional, preserving existing default trios).
  define({
    id: "spark-x2.6-4b",
    license: apache("XHToken/Spark-X2.6-4B"),
    displayName: "Spark X2.6 4B",
    shortName: "Spark 2.6",
    family: "Spark",
    role: "balanced",
    specialty: "coding",
    tagline: "Strong coding and step-by-step help on lighter laptops.",
    description:
      "SparkLLM's compact 4B model with a 1M native context window. Optional coding and reasoning model for 8 to 12 GB laptops.",
    supportsReasoning: true,
    contextLength: 1048576,
    parameterLabel: "4B",
    minRamGB: 8,
    recommendedRamGB: 12,
    sizeBytes: 3543441312,
    hfRepo: "XHToken/Spark-X2.6-4B-GGUF",
    hfFile: "Spark-X2.6-4B-Q4_K_M.gguf",
    hfRevision: "4e8f7f617057b51b3565d083fc3cfd9284ea2b0b",
    sha256: "91cb2811aebb47ac916aa619d27d4cdd7f4143106b7917accb8ead4cd7f5cbd9",
    ranking: { quality: 77, coding: 82, reasoning: 81, activeParamsB: 4.4, releasedAt: "2026-10-19", defaultEligible: false },
  }),
  define({
    id: "minicpm5-15b-a2.5b",
    license: apache("openbmb/MiniCPM5-15B-A2.5B"),
    displayName: "MiniCPM5 15B A2.5B",
    shortName: "MiniCPM 15B",
    family: "MiniCPM",
    role: "smart",
    specialty: "reasoning",
    tagline: "Fast math, reasoning and tool use for everyday laptops.",
    description:
      "OpenBMB's 15B model activating 2.5B parameters per token with a 512K context window. Fast math, coding and multi-step reasoning on 16 to 24 GB machines.",
    supportsReasoning: true,
    contextLength: 524288,
    parameterLabel: "15B (2.5B active)",
    minRamGB: 16,
    recommendedRamGB: 24,
    sizeBytes: 9115883936,
    hfRepo: "openbmb/MiniCPM5-15B-A2.5B-GGUF",
    hfFile: "MiniCPM5-15B-A2.5B-Q4_K_M.gguf",
    hfRevision: "9f0e57b2c67d789c4d746ea10090653fa37886c9",
    sha256: "658e7b698a9ad0a7bd061b9a676a48c5c6acc0cf8bb98e327d6b3c8b306cf523",
    ranking: { quality: 85, coding: 84, reasoning: 90, activeParamsB: 2.5, releasedAt: "2026-11-18", minLlamaBuild: 12847, defaultEligible: false },
  }),
  define({
    id: "muse-glimmer-30b",
    license: apache("meta-models/Muse-Glimmer-30B"),
    displayName: "Meta Muse Glimmer 30B",
    shortName: "Muse Glimmer",
    family: "Muse",
    role: "smart",
    tagline: "Multimodal reasoning, coding and tool use from Meta.",
    description:
      "Meta's 30B Apache 2.0 model with built-in vision, multi-step reasoning and reliable tool use on 32 to 48 GB machines.",
    supportsReasoning: true,
    contextLength: 131072,
    parameterLabel: "30B",
    minRamGB: 32,
    recommendedRamGB: 48,
    sizeBytes: 16756683904,
    hfRepo: "meta-models/Muse-Glimmer-30B-GGUF",
    hfFile: "Muse-Glimmer-30B-KQuant-17GB-Q4_K_M.gguf",
    hfRevision: "b44f1072cf75e918a1b82a3a17b45c4389b076e7",
    sha256: "4cc57c0f51040a226e5a72cc47b7613f7772950e460a665f7083de89f183f60e",
    mmproj: {
      hfFile: "mmproj-Muse-Glimmer-30B-Q4_K_M.gguf",
      sizeBytes: 1400328928,
      sha256: "f48b452316f9b213758e8659444029b961a24a07f99a1abb2a9f88b06f7c00c6",
    },
    ranking: { quality: 90, coding: 90, reasoning: 90, activeParamsB: 28, releasedAt: "2026-08-09", defaultEligible: false },
  }),
  define({
    id: "nemotron-3.5-super-vl-120b",
    license: {
      name: "OpenMDW 1.1",
      url: "https://huggingface.co/nvidia/NVIDIA-Nemotron-3.5-Super-VL-120B-A12B-BF16",
    },
    displayName: "NVIDIA Nemotron 3.5 Super VL",
    shortName: "Nemotron 120B",
    family: "NVIDIA",
    role: "smart",
    tagline: "Workstation reasoning, coding and picture understanding.",
    description:
      "NVIDIA's 120B workstation model activating 12B parameters per token with a 1M context window, reasoning and picture understanding on 96 to 128 GB computers.",
    supportsReasoning: true,
    contextLength: 1048576,
    parameterLabel: "120B (12B active)",
    minRamGB: 96,
    recommendedRamGB: 128,
    quantization: "Q4_0",
    sizeBytes: 72101548000,
    hfRepo: "ggml-org/NVIDIA-Nemotron-3.5-Super-VL-120B-A12B-GGUF",
    hfFile: "NVIDIA-Nemotron-3.5-Super-VL-120B-A12B-Q4_0.gguf",
    hfRevision: "03fd362d2386de0887ed9755f9ea61c8e2b41e81",
    sha256: "fe82c76e29a4af50ea8ebe577c6736fddeac9ec403eed303b688bccc4e372c4b",
    mmproj: {
      hfFile: "mmproj-NVIDIA-Nemotron-3.5-Super-VL-120B-A12B-BF16.gguf",
      sizeBytes: 1733696768,
      sha256: "1ce431097d6579f17097ec92282ef8007838ec24dfda60c27a5bd34bb5642c43",
    },
    ranking: { quality: 94, coding: 93, reasoning: 95, activeParamsB: 12, releasedAt: "2026-10-12", minLlamaBuild: 11668, defaultEligible: false },
  }),
]);

/** Pinned MLX build specification for a single model. */
export interface MlxModelSpec {
  repo: string;
  revision: string;
  bytes: number;
  files: readonly string[];
  blobEtags: readonly string[];
  /** True when the pinned mlx-lm build cannot load this model yet. */
  unloadable?: boolean;
}

const BUNDLED_CATALOG_BY_ID = new Map(MODEL_CATALOG.map((model) => [model.id, model]));

/**
 * Runtime catalog overlay merged from a validated cached/remote manifest.
 * Bundled models always remain available; newly verified entries extend or refresh them.
 */
let activeCatalogList: readonly ModelDefinition[] = MODEL_CATALOG;
let activeCatalogById: ReadonlyMap<string, ModelDefinition> = BUNDLED_CATALOG_BY_ID;
/** The curated catalog after any remote overlay, before the person's own models are added. */
let curatedCatalogById: ReadonlyMap<string, ModelDefinition> = BUNDLED_CATALOG_BY_ID;
/** Models the person added themselves. Never part of MODEL_CATALOG or the remote manifest. */
let userModelList: readonly ModelDefinition[] = [];

/** Ids of models a person adds start with this. The remote catalog may never use it. */
export const USER_MODEL_ID_PREFIX = "user-";

export function isUserModelId(id: string): boolean {
  return id.startsWith(USER_MODEL_ID_PREFIX);
}

function rebuildActiveCatalog(): void {
  if (userModelList.length === 0) {
    activeCatalogById = curatedCatalogById;
    activeCatalogList = curatedCatalogById === BUNDLED_CATALOG_BY_ID ? MODEL_CATALOG : Object.freeze([...curatedCatalogById.values()]);
    return;
  }
  const merged = new Map(curatedCatalogById);
  for (const model of userModelList) if (!merged.has(model.id)) merged.set(model.id, model);
  activeCatalogById = merged;
  activeCatalogList = Object.freeze([...merged.values()]);
}

/** Replaces the person's own models in the active catalog. Ids must start with `user-`. */
export function setUserModels(models: readonly ModelDefinition[]): void {
  userModelList = Object.freeze(models.filter((model) => isUserModelId(model.id)));
  rebuildActiveCatalog();
}

export function getUserModels(): readonly ModelDefinition[] {
  return userModelList;
}
const dynamicMlxSpecs = new Map<string, MlxModelSpec>();
const dynamicMlxUnloadable = new Set<string>();

export function getActiveCatalog(): readonly ModelDefinition[] {
  return activeCatalogList;
}

export function getModelDefinition(id: string): ModelDefinition | undefined {
  return activeCatalogById.get(id);
}

/** Returns the immutable bundled definition for a model id, if it shipped in MODEL_CATALOG. */
export function getBundledModelDefinition(id: string): ModelDefinition | undefined {
  return BUNDLED_CATALOG_BY_ID.get(id);
}

/** Repo owners trusted to supply healed/updated artifact pins for bundled model ids. */
const TRUSTED_BUNDLED_ARTIFACT_OWNERS = new Set([
  "ggml-org",
  "lmstudio-community",
  "unsloth",
  "bartowski",
  "qwen",
  "google",
  "openai",
  "mistralai",
  "deepseek-ai",
  "nvidia",
  "microsoft",
  "nousresearch",
  "poolside",
  "openbmb",
  "prism-ml",
  "jetbrains",
  "recursivesi",
  "xiaomimimo",
  "deepreinforce-ai",
  "zai-org",
  "thinkingmachines",
  "xhtoken",
  "meta-models",
]);

function repoOwner(hfRepo: string): string {
  return (hfRepo.split("/")[0] ?? "").trim().toLowerCase();
}

/**
 * Applies a validated overlay of models and optional MLX specs on top of the
 * bundled catalog. Never drops a bundled model; preserves catalog ordering with
 * newly added remote models appended cleanly.
 *
 * Verified remote manifests from trusted repo owners may update pinned artifact
 * revisions/URLs/hashes on bundled models so broken upstream Hugging Face commits
 * can be healed without shipping a new app binary. `ModelManager` preserves
 * already-installed on-disk artifact identities across live refreshes and restarts.
 */
export function applyCatalogOverlay(
  models: readonly ModelDefinition[],
  mlxSpecs: Readonly<Record<string, MlxModelSpec>> = {},
): { addedIds: string[]; updatedIds: string[]; removedIds: string[] } {
  const previous = activeCatalogById;
  const merged = new Map<string, ModelDefinition>();
  for (const model of MODEL_CATALOG) merged.set(model.id, model);
  for (const incoming of models) {
    // The manifest can never add, replace or shadow a model the person added.
    if (isUserModelId(incoming.id)) continue;
    const bundled = BUNDLED_CATALOG_BY_ID.get(incoming.id);
    if (bundled) {
      const owner = repoOwner(incoming.hfRepo);
      const bundledOwner = repoOwner(bundled.hfRepo);
      const trustedArtifactOwner = owner === bundledOwner || TRUSTED_BUNDLED_ARTIFACT_OWNERS.has(owner);
      const effective: ModelDefinition = trustedArtifactOwner
        ? incoming
        : {
            ...incoming,
            hfRepo: bundled.hfRepo,
            hfRevision: bundled.hfRevision,
            hfFile: bundled.hfFile,
            downloadUrl: bundled.downloadUrl,
            sha256: bundled.sha256,
            sizeBytes: bundled.sizeBytes,
            ...(bundled.mmproj ? { mmproj: bundled.mmproj } : {}),
          };
      merged.set(incoming.id, effective);
    } else {
      merged.set(incoming.id, incoming);
    }
  }
  curatedCatalogById = merged;
  rebuildActiveCatalog();
  const addedIds: string[] = [];
  const updatedIds: string[] = [];
  const removedIds: string[] = [];
  for (const [id, next] of activeCatalogById) {
    const prev = previous.get(id);
    if (!prev) {
      addedIds.push(id);
    } else if (JSON.stringify(prev) !== JSON.stringify(next)) {
      updatedIds.push(id);
    }
  }
  for (const prevId of previous.keys()) {
    if (!activeCatalogById.has(prevId)) removedIds.push(prevId);
  }

  dynamicMlxSpecs.clear();
  dynamicMlxUnloadable.clear();
  for (const [id, spec] of Object.entries(mlxSpecs)) {
    if (!merged.has(id)) continue;
    dynamicMlxSpecs.set(id, spec);
    if (spec.unloadable) dynamicMlxUnloadable.add(id);
  }
  return { addedIds, updatedIds, removedIds };
}

/** Restores the active catalog to the bundled snapshot. Used in tests. */
export function resetCatalogOverlay(): void {
  curatedCatalogById = BUNDLED_CATALOG_BY_ID;
  userModelList = [];
  activeCatalogList = MODEL_CATALOG;
  activeCatalogById = BUNDLED_CATALOG_BY_ID;
  dynamicMlxSpecs.clear();
  dynamicMlxUnloadable.clear();
}

/** Set of model ids that currently have a loadable Apple MLX build. */
export function getMlxLoadableModelIds(): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const id of Object.keys(MLX_MODEL_MAP)) {
    if (!MLX_UNLOADABLE_MODEL_IDS.has(id) && !dynamicMlxUnloadable.has(id)) ids.add(id);
  }
  for (const [id, spec] of dynamicMlxSpecs) {
    if (!spec.unloadable && !MLX_UNLOADABLE_MODEL_IDS.has(id)) ids.add(id);
    else if (spec.unloadable) ids.delete(id);
  }
  return ids;
}

/** True when a model's MLX build cannot be loaded by the pinned mlx-lm runtime. */
export function isMlxUnloadable(modelId: string): boolean {
  return MLX_UNLOADABLE_MODEL_IDS.has(modelId) || dynamicMlxUnloadable.has(modelId);
}

/** Computes machine-aware rankings for every model in the active catalog. */
export function rankActiveCatalogForHardware(
  profile: HardwareProfile,
  catalog: readonly ModelDefinition[] = activeCatalogList,
): Map<string, ModelMachineRank> {
  const options: RankingOptions = {
    currentLlamaBuild: PINNED_LLAMA_BUILD,
    mlxLoadableIds: getMlxLoadableModelIds(),
  };
  const ranked = new Map<string, ModelMachineRank>();
  for (const model of catalog) {
    ranked.set(model.id, rankModelForHardware(model, profile, options));
  }
  return ranked;
}

/**
 * Picks a [fast, balanced, smart] trio for this machine using the machine-aware
 * ranker. If the disk or storage limit is tight, it smoothly steps down to the
 * highest-scoring fitting trio, then to two models, then to one, so setup always
 * has something it can download.
 *
 * Callers that already have models on disk should add those bytes back into
 * `freeDiskGB`, otherwise the pick would shrink after the first downloads.
 *
 * With `installedIds` (every installed model, not only recommended ones), the
 * pick must also pass the storage limit as its models download one after
 * another. A model that is already installed counts as downloaded, so an
 * installed pick stays the pick. `budgetGB` is the limit saved in Settings:
 * 0 for Automatic, UNLIMITED_STORAGE_BUDGET_GB for none. Without
 * `installedIds`, only the disk is checked.
 */
export function recommendModelsForHardware(
  profile: HardwareProfile,
  installedIds?: ReadonlySet<string>,
  budgetGB = 0,
  catalog: readonly ModelDefinition[] = activeCatalogList,
): Array<{ model: ModelDefinition; role: ModelRole }> {
  return selectRecommendedModels(catalog, profile, installedIds, budgetGB, {
    currentLlamaBuild: PINNED_LLAMA_BUILD,
    mlxLoadableIds: getMlxLoadableModelIds(),
  });
}

/**
 * Apple MLX builds of each catalog model, for the MLX engine on Apple silicon.
 * Every repo and 40-char commit revision was checked live on Hugging Face (2026-12-03).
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
  "hermes-4-14b": "mlx-community/Hermes-4-14B-4bit",
  "phi-4-reasoning-plus": "mlx-community/Phi-4-reasoning-plus-4bit",
  "gpt-oss-20b": "mlx-community/gpt-oss-20b-MXFP4-Q4",
  "devstral-small-2507": "mlx-community/Devstral-Small-2507-4bit",
  "mistral-small-3.2-24b": "mlx-community/Mistral-Small-3.2-24B-Instruct-2506-4bit",
  "inkling-2-mini": "mlx-community/Inkling-2-Mini-4bit",
  "gemma4-26b-a4b": "mlx-community/gemma-4-26b-a4b-it-4bit",
  "qwen3.8-27b": "mlx-community/Qwen3.8-27B-4bit",
  "glm-4.7-flash": "mlx-community/GLM-4.7-Flash-4bit",
  "qwen3-coder-30b-a3b": "mlx-community/Qwen3-Coder-30B-A3B-Instruct-4bit",
  "gemma4-31b": "mlx-community/gemma-4-31b-it-4bit",
  "qwen3.5-35b-a3b": "mlx-community/Qwen3.5-35B-A3B-4bit",
  "nemotron-3.5-lightning-30b": "mlx-community/NVIDIA-Nemotron-3.5-Lightning-30B-A3B-4bit",
  "laguna-xs-2.1": "mlx-community/Laguna-XS-2.1-4bit",
  "qwen3.6-35b-a3b": "mlx-community/Qwen3.6-35B-A3B-4bit",
  "phi-4-mini": "mlx-community/Phi-4-mini-instruct-4bit",
  "ornith-1.0-9b": "mlx-community/Ornith-1.0-9B-4bit",
  "qwen4-35b-a3b": "mlx-community/Qwen4-35B-A3B-4bit",
  "qwen3-coder-next-80b": "mlx-community/Qwen3-Coder-Next-4bit",
  "gpt-oss-120b": "mlx-community/gpt-oss-120b-MXFP4-Q4",
});

/** Immutable 40-char Hugging Face commit revisions for every MLX repo above (verified live). */
export const MLX_MODEL_REVISIONS: Readonly<Record<string, string>> = Object.freeze({
  "qwen3.5-0.8b": "da28692b5f139cb0ec58a356b437486b7dac7462",
  "qwen3.5-2b": "674aaa7240b91e8012fcad5d791b7dfe5ba90207",
  "gemma4-e2b": "238767527555cb75a05732a84dff5d6ba0dd6809",
  "qwen3.5-4b": "0e7ffd5c629ef7719d4cbc04069232580bfa9d9c",
  "gemma4-e4b": "475b9088d29754a3379866cf5aeb6b41acd313c2",
  "deepseek-r1-8b": "b9b5af4fa18feb8cdbccdadf3aad2c83d0abbe51",
  "qwen3.5-9b": "8b2b98c00a6b4d291155e4890773ca8f769aee53",
  "gemma4-12b": "73bcf09092aa277861d5a191b989b666f7f32e8f",
  "hermes-4-14b": "9aeab89dd26169a6e813bf9073700301de4b669a",
  "phi-4-reasoning-plus": "14133013df9eae287ecb2e7037b93b4233dd713b",
  "gpt-oss-20b": "f356f2747216d7e98fee755df25987459fc19089",
  "devstral-small-2507": "6682fbe637d71e568137b06512e5dc0fbbbd73b9",
  "mistral-small-3.2-24b": "2a1d5eabfc504747bdc24178394821a1efc0edde",
  "inkling-2-mini": "9c0e2960609ba7cb40daf92c6f7bf8ed56e1dd62",
  "gemma4-26b-a4b": "0d77464eeb233a2da68ebf9d7dc4edaac7db956d",
  "qwen3.8-27b": "b935172e4bb5dcd0543774a34748fb92422e3027",
  "glm-4.7-flash": "1454cffb1a21737e162f508e5bc70be9def89276",
  "qwen3-coder-30b-a3b": "6e302ea604ad9ab206367e2c501d1571023e7b6d",
  "gemma4-31b": "696d436c404745a59f30e4939a658162b0a9e57f",
  "qwen3.5-35b-a3b": "1e20fd8d42056f870933bf98ca6211024744f7ec",
  "nemotron-3.5-lightning-30b": "55ac8c89261109b36c04371cd3f479a4594208c8",
  "laguna-xs-2.1": "c42e0a8f8d504ceacde015a535dcb286d65c8799",
  "qwen3.6-35b-a3b": "38740b847e4cb78f352aba30aa41c76e08e6eb46",
  "phi-4-mini": "ac1c269cb4222a4e136a3d09edad301056c1f36a",
  "ornith-1.0-9b": "1e980b9742a9e554a4d57e90b4c597811fb2fc4e",
  "qwen4-35b-a3b": "8f55c0174eea7d6ee46ccaefdc1b59b219800209",
  "qwen3-coder-next-80b": "7b9321eabb85ce79625cac3f61ea691e4ea984b5",
  "gpt-oss-120b": "bce781bef0f2fc85ed4e575af74054f5aad73ddd",
});

/** Total repository bytes at each pinned MLX revision above (verified live via Hugging Face tree API). */
export const MLX_MODEL_BYTES: Readonly<Record<string, number>> = Object.freeze({
  "qwen3.5-0.8b": 652029391,
  "qwen3.5-2b": 1749081927,
  "gemma4-e2b": 3583088661,
  "qwen3.5-4b": 3061130647,
  "gemma4-e4b": 5179241512,
  "deepseek-r1-8b": 4619338530,
  "qwen3.5-9b": 5977073303,
  "gemma4-12b": 6773372848,
  "hermes-4-14b": 8323871884,
  "phi-4-reasoning-plus": 9172582751,
  "gpt-oss-20b": 11206563096,
  "devstral-small-2507": 13277567077,
  "mistral-small-3.2-24b": 13277587940,
  "inkling-2-mini": 17334682159,
  "gemma4-26b-a4b": 15373588575,
  "qwen3.8-27b": 16074310928,
  "glm-4.7-flash": 16872850407,
  "qwen3-coder-30b-a3b": 17197118924,
  "gemma4-31b": 18444421751,
  "qwen3.5-35b-a3b": 20418624545,
  "nemotron-3.5-lightning-30b": 17792584702,
  "laguna-xs-2.1": 18829722378,
  "qwen3.6-35b-a3b": 20429166969,
  "phi-4-mini": 2180064510,
  "ornith-1.0-9b": 5977069777,
  "qwen4-35b-a3b": 32179112232,
  "qwen3-coder-next-80b": 44855963315,
  "gpt-oss-120b": 62358097894,
});

/** Required non-empty files at each pinned MLX revision above (verified live via Hugging Face tree API). */
export const MLX_MODEL_FILES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  "qwen3.5-0.8b": ["chat_template.jinja", "config.json", "model.safetensors", "model.safetensors.index.json", "preprocessor_config.json", "processor_config.json", "tokenizer.json", "tokenizer_config.json", "video_preprocessor_config.json", "vocab.json"],
  "qwen3.5-2b": ["chat_template.jinja", "config.json", "model.safetensors", "model.safetensors.index.json", "preprocessor_config.json", "processor_config.json", "tokenizer.json", "tokenizer_config.json", "video_preprocessor_config.json", "vocab.json"],
  "gemma4-e2b": ["chat_template.jinja", "config.json", "generation_config.json", "model.safetensors", "model.safetensors.index.json", "processor_config.json", "tokenizer.json", "tokenizer_config.json"],
  "qwen3.5-4b": ["chat_template.jinja", "config.json", "model.safetensors", "model.safetensors.index.json", "preprocessor_config.json", "processor_config.json", "tokenizer.json", "tokenizer_config.json", "video_preprocessor_config.json", "vocab.json"],
  "gemma4-e4b": ["chat_template.jinja", "config.json", "generation_config.json", "model.safetensors", "model.safetensors.index.json", "processor_config.json", "tokenizer.json", "tokenizer_config.json"],
  "deepseek-r1-8b": ["chat_template.jinja", "config.json", "model.safetensors", "model.safetensors.index.json", "special_tokens_map.json", "tokenizer.json", "tokenizer_config.json"],
  "qwen3.5-9b": ["chat_template.jinja", "config.json", "model-00001-of-00002.safetensors", "model-00002-of-00002.safetensors", "model.safetensors.index.json", "preprocessor_config.json", "processor_config.json", "tokenizer.json", "tokenizer_config.json", "video_preprocessor_config.json", "vocab.json"],
  "gemma4-12b": ["chat_template.jinja", "config.json", "generation_config.json", "model-00001-of-00002.safetensors", "model-00002-of-00002.safetensors", "model.safetensors.index.json", "processor_config.json", "tokenizer.json", "tokenizer_config.json"],
  "hermes-4-14b": ["added_tokens.json", "chat_template.jinja", "config.json", "generation_config.json", "merges.txt", "model-00001-of-00002.safetensors", "model-00002-of-00002.safetensors", "model.safetensors.index.json", "special_tokens_map.json", "tokenizer.json", "tokenizer_config.json", "vocab.json"],
  "phi-4-reasoning-plus": ["config.json", "merges.txt", "model-00001-of-00002.safetensors", "model-00002-of-00002.safetensors", "model.safetensors.index.json", "special_tokens_map.json", "tokenizer.json", "tokenizer_config.json", "vocab.json"],
  "gpt-oss-20b": ["config.json", "generation_config.json", "model-00001-of-00003.safetensors", "model-00002-of-00003.safetensors", "model-00003-of-00003.safetensors", "model.safetensors.index.json", "special_tokens_map.json", "tokenizer.json", "tokenizer_config.json"],
  "devstral-small-2507": ["chat_template.jinja", "config.json", "generation_config.json", "model-00001-of-00003.safetensors", "model-00002-of-00003.safetensors", "model-00003-of-00003.safetensors", "model.safetensors.index.json", "special_tokens_map.json", "tokenizer.json", "tokenizer_config.json"],
  "mistral-small-3.2-24b": ["chat_template.jinja", "config.json", "generation_config.json", "model-00001-of-00003.safetensors", "model-00002-of-00003.safetensors", "model-00003-of-00003.safetensors", "model.safetensors.index.json", "special_tokens_map.json", "tokenizer.json", "tokenizer_config.json"],
  "inkling-2-mini": ["chat_template.jinja", "config.json", "generation_config.json", "model-00001-of-00004.safetensors", "model-00002-of-00004.safetensors", "model-00003-of-00004.safetensors", "model-00004-of-00004.safetensors", "model.safetensors.index.json", "tokenizer.json", "tokenizer_config.json"],
  "gemma4-26b-a4b": ["chat_template.jinja", "config.json", "generation_config.json", "model-00001-of-00003.safetensors", "model-00002-of-00003.safetensors", "model-00003-of-00003.safetensors", "model.safetensors.index.json", "processor_config.json", "tokenizer.json", "tokenizer_config.json"],
  "qwen3.8-27b": ["chat_template.jinja", "config.json", "generation_config.json", "model-00001-of-00003.safetensors", "model-00002-of-00003.safetensors", "model-00003-of-00003.safetensors", "model.safetensors.index.json", "preprocessor_config.json", "processor_config.json", "tokenizer.json", "tokenizer_config.json", "video_preprocessor_config.json", "vocab.json"],
  "glm-4.7-flash": ["chat_template.jinja", "config.json", "generation_config.json", "model-00001-of-00004.safetensors", "model-00002-of-00004.safetensors", "model-00003-of-00004.safetensors", "model-00004-of-00004.safetensors", "model.safetensors.index.json", "tokenizer.json", "tokenizer_config.json"],
  "qwen3-coder-30b-a3b": ["added_tokens.json", "chat_template.jinja", "config.json", "generation_config.json", "merges.txt", "model-00001-of-00004.safetensors", "model-00002-of-00004.safetensors", "model-00003-of-00004.safetensors", "model-00004-of-00004.safetensors", "model.safetensors.index.json", "qwen3coder_tool_parser.py", "special_tokens_map.json", "tokenizer.json", "tokenizer_config.json", "vocab.json"],
  "gemma4-31b": ["chat_template.jinja", "config.json", "generation_config.json", "model-00001-of-00004.safetensors", "model-00002-of-00004.safetensors", "model-00003-of-00004.safetensors", "model-00004-of-00004.safetensors", "model.safetensors.index.json", "processor_config.json", "tokenizer.json", "tokenizer_config.json"],
  "qwen3.5-35b-a3b": ["chat_template.jinja", "config.json", "generation_config.json", "model-00001-of-00004.safetensors", "model-00002-of-00004.safetensors", "model-00003-of-00004.safetensors", "model-00004-of-00004.safetensors", "model.safetensors.index.json", "preprocessor_config.json", "processor_config.json", "tokenizer.json", "tokenizer_config.json", "video_preprocessor_config.json", "vocab.json"],
  "nemotron-3.5-lightning-30b": ["chat_template.jinja", "config.json", "generation_config.json", "model-00001-of-00004.safetensors", "model-00002-of-00004.safetensors", "model-00003-of-00004.safetensors", "model-00004-of-00004.safetensors", "model.safetensors.index.json", "tokenizer.json", "tokenizer_config.json"],
  "laguna-xs-2.1": ["chat_template.jinja", "config.json", "generation_config.json", "model-00001-of-00004.safetensors", "model-00002-of-00004.safetensors", "model-00003-of-00004.safetensors", "model-00004-of-00004.safetensors", "model.safetensors.index.json", "special_tokens_map.json", "tokenizer.json", "tokenizer_config.json"],
  "qwen3.6-35b-a3b": ["chat_template.jinja", "config.json", "configuration.json", "generation_config.json", "model-00001-of-00004.safetensors", "model-00002-of-00004.safetensors", "model-00003-of-00004.safetensors", "model-00004-of-00004.safetensors", "model.safetensors.index.json", "preprocessor_config.json", "processor_config.json", "tokenizer.json", "tokenizer_config.json", "video_preprocessor_config.json", "vocab.json"],
  "phi-4-mini": ["added_tokens.json", "config.json", "configuration_phi3.py", "merges.txt", "model.safetensors", "model.safetensors.index.json", "modeling_phi3.py", "sample_finetune.py", "special_tokens_map.json", "tokenizer.json", "tokenizer_config.json", "vocab.json"],
  "ornith-1.0-9b": ["chat_template.jinja", "config.json", "generation_config.json", "model-00001-of-00002.safetensors", "model-00002-of-00002.safetensors", "model.safetensors.index.json", "preprocessor_config.json", "processor_config.json", "tokenizer.json", "tokenizer_config.json", "video_preprocessor_config.json", "vocab.json"],
  "qwen4-35b-a3b": ["chat_template.jinja", "config.json", "generation_config.json", "merges.txt", "model-00001-of-00007.safetensors", "model-00002-of-00007.safetensors", "model-00003-of-00007.safetensors", "model-00004-of-00007.safetensors", "model-00005-of-00007.safetensors", "model-00006-of-00007.safetensors", "model-00007-of-00007.safetensors", "model.safetensors.index.json", "preprocessor_config.json", "tokenizer.json", "tokenizer_config.json", "video_preprocessor_config.json", "vocab.json"],
  "qwen3-coder-next-80b": ["chat_template.jinja", "config.json", "generation_config.json", "model-00001-of-00009.safetensors", "model-00002-of-00009.safetensors", "model-00003-of-00009.safetensors", "model-00004-of-00009.safetensors", "model-00005-of-00009.safetensors", "model-00006-of-00009.safetensors", "model-00007-of-00009.safetensors", "model-00008-of-00009.safetensors", "model-00009-of-00009.safetensors", "model.safetensors.index.json", "qwen3_coder_detector_sgl.py", "qwen3coder_tool_parser_vllm.py", "tokenizer.json", "tokenizer_config.json"],
  "gpt-oss-120b": ["chat_template.jinja", "config.json", "generation_config.json", "model-00001-of-00013.safetensors", "model-00002-of-00013.safetensors", "model-00003-of-00013.safetensors", "model-00004-of-00013.safetensors", "model-00005-of-00013.safetensors", "model-00006-of-00013.safetensors", "model-00007-of-00013.safetensors", "model-00008-of-00013.safetensors", "model-00009-of-00013.safetensors", "model-00010-of-00013.safetensors", "model-00011-of-00013.safetensors", "model-00012-of-00013.safetensors", "model-00013-of-00013.safetensors", "model.safetensors.index.json", "special_tokens_map.json", "tokenizer.json", "tokenizer_config.json"],
});

/** Exact Hugging Face Hub blob ETags (LFS SHA-256 / git blob SHA) for every pinned MLX revision above (verified live). */
export const MLX_MODEL_BLOB_ETAGS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  "qwen3.5-0.8b": ["0aa0ce0658d60ac4a5d609f4eadb0e8e43514176", "0ef09f214eaa6d9bca297988afc1454b5827b2c7", "2ea84a437d448ff71b08df68fdd949d5cc4ebb64", "3ba673a5ad7d4d13f54155ecd38b2a94a6dac8fe", "7ad6acdf4203f22b7b990e36ccc3a1fe38563d5e", "87a7830d63fcf43bf241c3c5242e96e62dd3fdc29224ca26fed8ea333db72de4", "a068e2468cff426a9b105006e74e044030a6faf4", "e9a7b6207ef38295c02bbdb5e5e98a27161a4a51", "f2a232ff3224989be3b1a4db407475dbef3247f6", "f5a0d9dd3efa73510542a8023d610ff26be2b4b020d181cfc4bedaa1fcc5dd9e"],
  "qwen3.5-2b": ["0aa0ce0658d60ac4a5d609f4eadb0e8e43514176", "0ef09f214eaa6d9bca297988afc1454b5827b2c7", "2d9ef9d4c10685ab801a5d2011821d700b688d5f", "2ea84a437d448ff71b08df68fdd949d5cc4ebb64", "3ba673a5ad7d4d13f54155ecd38b2a94a6dac8fe", "6d901903a287e72c3677c1f8242a9f30c39dd117", "713fe7e5d3c3965f7106b0d0ee17615f7869c23c8d327996df8c1196fbcf07d5", "7ad6acdf4203f22b7b990e36ccc3a1fe38563d5e", "87a7830d63fcf43bf241c3c5242e96e62dd3fdc29224ca26fed8ea333db72de4", "a068e2468cff426a9b105006e74e044030a6faf4"],
  "gemma4-e2b": ["038e39a37a7667373d2c3991375446b10c96ae1d717a68674870343db376b76e", "1f8a26de63cd505f2fb5c98ad3f08f3e7f47a9de", "a086fb7e04b477c291a120b0a004abb78b11c6d2", "b145d4f0cf82ffc8c1f9bef70da4b4083646382d", "c19999a347da729cf62806a8ddb7eb8e315223b5", "cc8d3a0ce36466ccc1278bf987df5f71db1719b9ca6b4118264f45cb627bfe0f", "cf6235aee46a24bf71f251c0a4e7a0379948f7d2", "e605bb4523b1462ea9d9a3810b9e3ecf7ab7b1f6"],
  "qwen3.5-4b": ["0aa0ce0658d60ac4a5d609f4eadb0e8e43514176", "2ea84a437d448ff71b08df68fdd949d5cc4ebb64", "3ba673a5ad7d4d13f54155ecd38b2a94a6dac8fe", "40196ba58595ef9b3fad25a8a6daf3288b953c19", "5fb9acd0246866381cf8c5c354c6db1019f6498eec4ccb4f5edcc71ffeacb2db", "7ad6acdf4203f22b7b990e36ccc3a1fe38563d5e", "87a7830d63fcf43bf241c3c5242e96e62dd3fdc29224ca26fed8ea333db72de4", "a068e2468cff426a9b105006e74e044030a6faf4", "a585dec894e63da457d9440ec6aa7caa16d20860", "cb3e1a878a5c4a0505e0c9967da45820b2ca6bd3"],
  "gemma4-e4b": ["4ee08502c4f98810dd43800ec849bd69f94adc98", "932b8271fc3fe65adcc78b96c10c6268bbfb13e8f67d1358727c0d6ee97e1eff", "a086fb7e04b477c291a120b0a004abb78b11c6d2", "c03ce5f7086b735345038501f731634de064493b", "c19999a347da729cf62806a8ddb7eb8e315223b5", "cc8d3a0ce36466ccc1278bf987df5f71db1719b9ca6b4118264f45cb627bfe0f", "cf6235aee46a24bf71f251c0a4e7a0379948f7d2", "e605bb4523b1462ea9d9a3810b9e3ecf7ab7b1f6"],
  "deepseek-r1-8b": ["11e7ee9704ab095930a89a2143d307c101307a70", "1d385d62cf08bca35254547902b792c243656ec1", "4af62897c345f277e7b17aab48230d7ba119d87e", "7641578becb325296855fbde0f59778cae094eee", "93d5fd6d2f8cf1172ac86cf982e2b88fa6732366b44dc1a32349379a54a6a044", "c8557fe1e1c258ad2e6030e7fa802e59ed93c1e8", "d1810144c1beafe5c73ef740a787e26d94efdd846da4a5b60cd9e69a82083474"],
  "qwen3.5-9b": ["0435ae3f4b3c8b907f7359a2f8f7150d316f3435", "0aa0ce0658d60ac4a5d609f4eadb0e8e43514176", "2ea84a437d448ff71b08df68fdd949d5cc4ebb64", "3ba673a5ad7d4d13f54155ecd38b2a94a6dac8fe", "7ad6acdf4203f22b7b990e36ccc3a1fe38563d5e", "87a7830d63fcf43bf241c3c5242e96e62dd3fdc29224ca26fed8ea333db72de4", "a068e2468cff426a9b105006e74e044030a6faf4", "a585dec894e63da457d9440ec6aa7caa16d20860", "a68b87558c6ef43f74c2bd63ce7e9092ceddc3101f3def0030774bae5f42aadd", "b0a770bf8469c7f3f18756a0e0283f1c1174344a83e059a4e483f6af4907352d", "d366fa524ccd8f4ed93a67c7857597dc56172b92"],
  "gemma4-12b": ["0d58feed0c98a69c07317b4481aeae5ab2785f12a496ea96ab24c4842808de78", "5b00a1bcb596ce6e827b4cdea6ecf2a0f35bb01306eb87c1ea4b3bcde36c7755", "5c5c5b11eeb9f94ce14c6a7b058745662ae9f68a", "62a14d5cc4040dc144f6454faa603fc45036a1e0", "c50946ccb1c9cbd9c5410164b0e8b7251062ac78", "cc8d3a0ce36466ccc1278bf987df5f71db1719b9ca6b4118264f45cb627bfe0f", "d09dccf1b9aee197ef72a6e88a1ceff74b842ff3", "d70dc3961e79b7bc4f4aef8eb875d67ebd144527", "e61bbfe9a31db79ea1e4e557b046f895ad7899d0"],
  "hermes-4-14b": ["0ca4bf9961a8645e5ebd6761df057ad75c191059", "31349551d90c7606f325fe0f11bbb8bd5fa0d7c7", "4783fe10ac3adce15ac8f358ef5462739852c569", "a6baa3d967d942e8cbcf994df6a37e09b0560d0e451c7cb6f5ef6ca87ac2a100", "ac23c0aaa2434523c494330aeb79c58395378103", "aeb13307a71acd8fe81861d94ad54ab689df773318809eed3cbe794b4492dae4", "b54f9135e44c1e81047e8d05cb027af8bc039eed", "b76787ecb732168a49a6e2bebeb5369c406685a7", "c011e14386bd3f8f57ff389e73670bff3477b7df81f70e56932901c6e16e6551", "ddaf69808214a44fdd26d3785b66c1367c78277a", "df52a769baddf86d0f0a47e5b8cf182178a6bcc5", "e43b9ab0cfbbf44c026356313caa3146ebcb1b42"],
  "phi-4-reasoning-plus": ["2af72104b5a61c9b7521f8b815c2871b476cdc32", "354558edcdbd64ca7abd407b8be3d5d09d39d781", "4f1c41b003d2ef8654b273a2f7689c337b4b4326", "5211a9a1945e82565fe560105e223210b883a0eb", "a27e52038cc7eecfe2b369562c5d8f7a8e592f17fe7ebc6262ab53b32ecc211d", "a3bc034f6adc81ad7c7b63b3d89867275a705be2", "aea9322e13074a918007acad4dd685fd05bf9d404727eb124184d731d5287553", "bbe9714bd3afe8363e778e4bcf2795bf44e0956a", "fe376cff4cf3248b7835a744a410610bfbc0a541"],
  "gpt-oss-20b": ["0614fe83cadab421296e664e1f48f4261fa8fef6e03e63bb75c20f38e37d07d3", "1caf392601ec80c3c6426e08af94315708f92f36", "3fb80743340b3dbeb649e50b5fd1b5f063e98c143759025284344988d8fa0a95", "6274cc1bd159aa75de771315558e5cac7dd8bea0", "74efb3345828262be2efb759d5e454eda49fd736", "86f91466555bd40e3de0b1edee3d5d82f4ccdbfe", "9a32623d891d6f64694fdaaaeecf145d8796d17c238b9b99af953077d0f63837", "b77ce0aa2ad60df5a9167bae1164ff664ccdce86", "ec8571f6f8adba2d7d92a1f6029a69aecd18ab4e82404a306ceb063d9ae1362d"],
  "devstral-small-2507": ["137e46fe67f113545d5cb42ee32539827cfbbe77", "23ad081f384b2bdb3c97f6e5461dfce52c1174c7328854a55006988f0fef9da7", "4d7e0e9904c600b1b6f3856ebdcf734b244b8294f7ec788b477035b3e818f3ea", "6c65bd19fd158f2c348b558d8abf707679cfd632", "8330c26f5562fc315c450a5ee5a918f2392f960f", "85ee48c59283474406aaff78fa9e75b2c474a216", "b64c9875bb34b690020ec27cbb5ae9df5c7839e6", "d5b1e7fcbffcf798254b190ffb8906f1ef3805ae1e609400d822fbda4a5fed78", "eafc967405bdefd616e7dd9dd96cef09256549ce", "edca830202036c7f9281e1a5465167ac66c8978cdc465c262783a03cf6dae2be"],
  "mistral-small-3.2-24b": ["47c5e06dae93b600598f4f5f0ba91532d62e6ad1", "642b1b50c2ed17cd03114ad8af688a4854da558a", "6d126655845aa5e9959c8674827afa0e480fdd53", "75883491d8c4ae5b9bfc4b76d3c0c882247b090c", "ab36643fe08532bdf7d22c0a08e24bb502035125", "b14ef6edd1fab31b052054c71f7c3f41f387a43e02f1c3eb99a627f162f6bbb2", "b76085f9923309d873994d444989f7eb6ec074b06f25b58f1e8d7b7741070949", "bcd9e02075f684e04ab29ad82f14d3a255fbd386", "e61504f270c677da853c0b09e7a2d9745f8e964cc3bb12956732535d972db7b7", "f01eb88b488cf2e2291b8e3ab116039ab13d35546c36c58196420fe9ed59c2be"],
  "inkling-2-mini": ["1b5d49d129001d2be58c2f254bfae3221eab6d96", "2e51f82d978af1ee86e899f6a20ab1e13ea16256d2f7c435cc200680d688d8ec", "3383a5c419a5aa71956ba62b63e0f86ef75c9bb9", "34055bc7f80403eae61911ea47ede7fb3ccf5bce098472f940606bf9945a73a3", "760cbed0fa51b69be20427da7cb1953043b664da717cc4413836468c8dbe3685", "7f332727f9a3f093dd452a39cc978e6757627e5dad1b0673aa4e75174f236dd6", "99fff9b3a485daee7dbf309caf77b2805cab6d7e529efee2b9f090ec439c8eb7", "cae99e08917fe3d9ff21551a7c9a835981c69032", "d444a3243c7e36157eabf01afb064cb8d2e64810", "ed16c4a6bcbdf4b41b4651db31744363a8003afc"],
  "gemma4-26b-a4b": ["683f420ee09550b8027bf0335c4202e196b37eb520b60a4bcbe8690b9e388c07", "9e6233a7e7174ab214c49dca84f2828a8fb504ef", "a086fb7e04b477c291a120b0a004abb78b11c6d2", "bc607486deb1de5bc7e459932fda5c776a4f816b368feaa661bab8cfbb47e567", "cc8d3a0ce36466ccc1278bf987df5f71db1719b9ca6b4118264f45cb627bfe0f", "cf6235aee46a24bf71f251c0a4e7a0379948f7d2", "e605bb4523b1462ea9d9a3810b9e3ecf7ab7b1f6", "e61bbfe9a31db79ea1e4e557b046f895ad7899d0", "f6f9e61c33077cc7e2ef701eff7056927a4a65e6", "feab2873c2976fb7ed666f8462549564a29409364388e0c8f6b015729d165e15"],
  "qwen3.8-27b": ["023756cfadf88e5bf69eefeee3e172f38c448d64", "05a3a3a17368d54d2887783e96b3a8191e9655f0", "0997f410c57a1f4e53b09e4be8f4a172d90edd9564368fb0847030937229b9f3", "0aa0ce0658d60ac4a5d609f4eadb0e8e43514176", "1d134cd298be1e3be25db393d93a1cefe80e3214", "2ea84a437d448ff71b08df68fdd949d5cc4ebb64", "31b8c91ef899f79efaaa69e3d2c096f6e2ebeb2ff20e29222abbd9ebc79e560a", "3ba673a5ad7d4d13f54155ecd38b2a94a6dac8fe", "3fb03e916f494e6745aa23df751da26f79e06470", "4bbac788e2cf449e619d7fee64f206c793a4695e", "6cc1508e96fb5d0865dfd5753a79f4ec60651bf3e2a82844a7e8ae9c60528c0d", "83f2a20ca8058f486a3634a27faf99587f4cd3c156a83dee34fb99e6ac178670", "c0c686f9c38d70d179fb7b5f5aa7530bc913dda3"],
  "glm-4.7-flash": ["1dfa4cbf88115f19b4c6fcb086cc5669d2ce5e57", "28749aa10a019ffa2a68e12a94c3883e5102942b310937667bb359221a4d4a8d", "2ab98ef068d62829d17c5ade1827b9f013fa2bbf", "48361cae86bb6d78ac246a1a23ec92e863eef276e9bc285ec6a7cbb5f8bc0f07", "540741ab088c32f7338636c82c601399c0db6c11c965ac2c2865e9400d32dd8b", "5c6896cb4c209344aac52eb9784d34145bf752aa99653d480d211f8261d5449b", "973a899ea1971d85f41a08f99acddf4c50559ce1", "a58a01fddd9816a6ebad5e4589f18461fa00ff30", "ad47af68eb0dfcc868258957578831a793a15858b88e2f8325d644fc77f4fb1c", "f62dfb56c72c1c1c00b5daf41d86d441360ecf59"],
  "qwen3-coder-30b-a3b": ["0574f0fc0029433f5b6be5bb3cabac20c036398f", "0ea3484a221d674b60c604ea20cb5e5418a2cfd9e61df72c0d7fb5b1622ff5b4", "25c6d0a62e02224605774ce2e9dc9a8c95910cde33557b938e55a368da1b5212", "31349551d90c7606f325fe0f11bbb8bd5fa0d7c7", "4783fe10ac3adce15ac8f358ef5462739852c569", "7007ce495b063155207c3e8b4038771d0d751655274cb6b76c42b8d9c0624412", "774f4bbf588d764cd190b4b0ca339b7eefb0daa2", "a017a30325eed7523eeeb6ec0380b9bdc79083c0", "a14f5bfdd0cd72ee6e71e7f0bc72f6fcde4d78a2da7ee0665f8cf071ac7d2675", "ac23c0aaa2434523c494330aeb79c58395378103", "ae751718aa10529e1d9b20462884ace56189e304", "aeb13307a71acd8fe81861d94ad54ab689df773318809eed3cbe794b4492dae4", "b54f9135e44c1e81047e8d05cb027af8bc039eed", "b93d7f977ca0601b7cb4f0ceb1acfc27b071a2d1", "ba3e8d9206508daab666e1aaa9dcc9c435bfa541"],
  "gemma4-31b": ["035c187fcfa63f5b387d6a5bbd2601503669532e", "566583018d845727b30689c807f759507942a8f7", "988e2b1fd41d93b62b8c432f52f632c43b8cb7f86df4b957db36a3cc0dab40ca", "a086fb7e04b477c291a120b0a004abb78b11c6d2", "a496a96fbd39cd11a9871f91d026013d91069dcac15f89ca861b93976f3857cf", "afa555ff0e1bc458c5b08aeef1f4499dce63e2bfb5d3a2aac716e47c0a5672c1", "b55567ae065357d047daca926e45619ec0edef994f165356111c95d4d1021587", "cc8d3a0ce36466ccc1278bf987df5f71db1719b9ca6b4118264f45cb627bfe0f", "cf6235aee46a24bf71f251c0a4e7a0379948f7d2", "e605bb4523b1462ea9d9a3810b9e3ecf7ab7b1f6", "e61bbfe9a31db79ea1e4e557b046f895ad7899d0"],
  "qwen3.5-35b-a3b": ["0952c2fd5ec5f6163a045003eb0e60465290ac0ebedbe2cecde35dd95abed345", "0aa0ce0658d60ac4a5d609f4eadb0e8e43514176", "2ea84a437d448ff71b08df68fdd949d5cc4ebb64", "3ba673a5ad7d4d13f54155ecd38b2a94a6dac8fe", "5e7d8deca9240eec828c9a451fbd8a95389a7cc18494f400c330d0717c41f6e1", "5ff346d6f85d566dd3e77105e91ce8dcfef766f0", "7ad6acdf4203f22b7b990e36ccc3a1fe38563d5e", "81a5583c70e7e1e9e0e4741a83bc875b6cfd0ba2", "87a7830d63fcf43bf241c3c5242e96e62dd3fdc29224ca26fed8ea333db72de4", "a068e2468cff426a9b105006e74e044030a6faf4", "a585dec894e63da457d9440ec6aa7caa16d20860", "b540bac1ef081d7011e32428e0c2da77f00699db2f4f1508da73ee3b8de40551", "cc501b9825be599fdf3b2fb22ab536ab515bb81a", "ddf163fcbaa7fc1ff2e93ee2e3306b1c31c4fe3c7dd46990cd2737d0cc30197f"],
  "nemotron-3.5-lightning-30b": ["12e2ba8a7f0990b7e34ddb25cf4043fe39b105215fe61a0b7dc1447be6b247b3", "21843de40b11f8b1d45760afc0ff0a36ff27aac2", "3231c597ea1b4b28e5a533222996ddc2dc27f53a", "623c34567aebb18582765289fbe23d901c62704d6518d71866e0e58db892b5b7", "9c541daef892060fffb831afb9e20251ff18c492df7bacd0bfee4d8e43124d89", "a095b11193a9d58e2c67c83bc2aff0eedde8f76b77ff8ee4781fe08f6c3f5363", "a41201df53f9d0769947989353b5d02e70491c56", "c55808e0cf33a6b957d34ab57caf4185c4aed49c6ef15c7c69683e7af7e892cc", "d85b0c772f8fe585063847c5f6bf5ec48eb210be", "f3b94f4d971ab6f331c616a456bcb362c320ac94"],
  "laguna-xs-2.1": ["1402abbee7f06e91436d68aa80b54177a676049a96afc1b46e189fec036a909c", "42b29b851b8d0503ec9e105e7a57e4c8d483714a", "52b5e7de48a1c12034abe4caeed6a05ec4c45225", "60bc5592a5aa7f65befc3b621650446679284266", "8616704b15b3c3e7938ec87ae09c1094b667a91f8ef1d59dd93762cd1fa792d3", "a3c968f2acd7038f47ff26078c1e020caf11ef42", "b0c5c8ebd27ecb09b0800c347f80693908b3500fddfbb104f51776dd2d8022d5", "bf444a903df55abf3cfe390bab1ff838da52eeba", "d45f23f7038aceb3a401547f38a610a4fee47be2", "e0bcc2fe3a78efcfbf21b4828f1235d85fb24278b9681a5ad1b1f3c0b521939f", "f2943da2c27ab4aef2c4ef2e44e34e3d62ee984a"],
  "qwen3.6-35b-a3b": ["023756cfadf88e5bf69eefeee3e172f38c448d64", "09f3e6ecb0b7af6e6a38bc8169a134c821b0924c2679b2bb8f4426ad38d032b8", "0aa0ce0658d60ac4a5d609f4eadb0e8e43514176", "2ea84a437d448ff71b08df68fdd949d5cc4ebb64", "31dcdb1c49eebdb1505bd14e3cb33f9cf900bd2546b638f2464694ae763a033f", "3ba673a5ad7d4d13f54155ecd38b2a94a6dac8fe", "3e66de06a1f03dade16a612a368cfce4a4c9caa4efd7d28185454384082cec03", "87a7830d63fcf43bf241c3c5242e96e62dd3fdc29224ca26fed8ea333db72de4", "a068e2468cff426a9b105006e74e044030a6faf4", "a3be3e79470d0a5befe0ba5247dfad8717d84529", "a5d0cf03519c26f8b506df6b0ba60526e5c08c8cea22d0c21ce92950e58a5422", "a8755d827c0a7b614c246c4060dfd58ab352a8ff", "d24dba949ee1fe70cc810e4c4709a0bddf4e06ba", "e3a2334ebf2df216742ef3ed4b784417bfffe6fc", "f714d295484e01790bad8b40c2ce49323d7d2598"],
  "phi-4-mini": ["01446e12bf573a1e96c8aa9c7af73a05e2096dec", "156262f7d61a27706bdcad9d117c579e88e2fa27", "15ddb38cd9b619529337787b733b87f25fff5e0a", "1e0aadd16eda66d4708b065d367a7aa82e402114", "382cc235b56c725945e149cc25f191da667c836655efd0857b004320e90e91ea", "71597d1417913e232b80dcafc0eb5e290dcff43e", "9dcfcdc0a579494283f2d2317ad686123782ce461d1111690ede7c904ff3f87b", "af52cde61cc39aca58f7b7f04116b317116e75dd", "b7373646574622f9ca15968639bc760b0f8c4d0f", "dcecc4524288b351bbd0da8028e74e9b5bcdb9b5", "ea953a43348cdb3776cb7fd9ea02e3784febde34", "fbb705795860f7522887c5da15c7584638c9854f"],
  "ornith-1.0-9b": ["06b9509352d2af50381ab2247e083b80d32d5c0aba91c272ca9ff729b6a0e523", "0aa0ce0658d60ac4a5d609f4eadb0e8e43514176", "11be7e25c6981ef97f6a3960186c7242b7d88c1f", "1f1ab970fed81cb788c2945bed33833d247b9091", "2ea84a437d448ff71b08df68fdd949d5cc4ebb64", "3ba673a5ad7d4d13f54155ecd38b2a94a6dac8fe", "5344df8c8031f929defb2717c227e879120c6b6d", "60e62b00a2ff10d793aed5fe7efc40137e46c9d4028b14c84f1d170eef964beb", "736da49643bb8c64fa081f2415ce624f40e983be1fc590ad30e65af75cdd5a5a", "8f29fe38a79a9d8367009ebebd25c35b1f3c4e40", "b1846cf03478ee8111d3a7cd5dd2bd685237cce3", "e7ff0cc71f9269240495e3ab442f3b1296996bd7"],
  "qwen4-35b-a3b": ["082fa0b34cdf962184f3a67d538477c5dc2ee7d8", "27fecdee1a97dc43e943c2541e0989b3e23c1c977df691f3a7332986e0ce62bc", "2ce82d6978e082662316ee581408b9d5ef6b5077", "3d4cff7c4b6ccdd4b1eecebdd23568b6508997ca", "3fa9225863807683f66050c9e1a39406bc524837", "5db7f48126571555a513fc3a2b60a577ca0d0027", "5e92b2bce2d6d16b1109e88368a5a9719742e28a30ff00ebe3d8fa8715ffaa46", "6394247eb54b945dd0d29cd29fc77a26573575d419c73c8b8075d63b89e89cbd", "677267e5808516df50aacf7ea9b388156901aac6b70c77a781708c6fe4c421bd", "8fd7f7dbbded6006f8dd45e83fca0bafe48f4a04", "acfb8b5f1aefe5b6705cb33f4bd82e0525efcd6c26658f26a15397696983262e", "b197b4ac286fe3d94b5958305738eb4467f7fd0c", "c36b3f76fb349636411f482a284d25df1bf7fdd1", "cab1e494c925968c31be7502034576f4046c26e71fc23ee6f59a40063317c229", "cce33105d02b5ce64e8d4d45ddda0e90c760be25c1c683255510d903691ba8c2", "dc74cdf43a2e5f072801154001fe05b290117a73d8d6def012bfe8b3ade488a3", "dd2ec73d9ed74b0d90b5db1a4bb0114e8a3ce600"],
  "qwen3-coder-next-80b": ["022ede02b13f6204bb4994da82c1d9d627abe288", "0b8e009bd09fb5994d4d188a61e28a90aead48a50d7e0983d3bd7fc3644553d3", "1ac848e36c5e24a7f31f64b5631eb8890ffe916f", "37f9b2ff202e8d58239f1df6acc568cb08e10a324b57c19f21b38ce93608b8c0", "3841f088f9ceed8f4024e0c6496677af6b6a32047f762337b6d42232261cb3dc", "4ab1dfa6652469a9951b275dad93ac7e58cce504", "6b34fd01a609db8bd4e445dcc0cc1ef5991550523b4df7e89f59c7d50343e321", "78e4b432212f783db393bc643b9875918fc050c3d3c41a071bf9260449db356a", "933efe2e2f28f97b9b851839c43fca0d6742b26c9ff9df1fd0e427712246553c", "9914977e5d80ba4d94b78c248b5f5005d4916d74", "9dd77903d429ba0e6a32cd6df5f916b793cacec6", "a6b2a95a4bb7463f74951a5565e2504e7f28fe78877bb966378003b0def69038", "b1ec3422072fdfdd6794d9b6877b3d0df244d0a2", "be75606093db2094d7cd20f3c2f385c212750648bd6ea4fb2bf507a6a4c55506", "d80da1d432a20bf5d18fc89b08119fc8c577132e", "f19b843ee11c5b4c8d56b2a5940033e81ec29013de75d944447754238344621b", "fb30a2722004cb427d9dc3b3583a9dc4f94badf68420393324e6ebee4432c96f"],
  "gpt-oss-120b": ["0614fe83cadab421296e664e1f48f4261fa8fef6e03e63bb75c20f38e37d07d3", "18b24dfe6cf9c59b4bac9075d71012449bb6f281", "3a985b1bb4073449483edcd1058390d46d6c2be2db74f77681ecd86114190367", "40c8cf3a1797dce2b90a7e1db5858e337c173fc0e9055efe9362c56b8e0f06f1", "455f0edf416082de29bbcd906869bfcb2b8fddab58c3d6e57e348c72ccda0056", "491729509a6b125c68f6756bb14fc27be8dc264fae3090ed6422468a07c16080", "58a266ddeb125b5bb2f62329c1db6af5907917bce7e3228b6cd4c836d2b6ff1d", "6274cc1bd159aa75de771315558e5cac7dd8bea0", "6a25c6255571f094de71bfbbbe0788edf40a1f42732caa67d5e34cafabe2b483", "75e5e879cf3eb84d8d520dd084f60aa9fa804a8ed9fe5bbfa3646c0abc196fcd", "851ffd789b3fb575c93441b99a41326a1901ca931bebd1547fce68df91f6f9ae", "86f91466555bd40e3de0b1edee3d5d82f4ccdbfe", "8aecec934b86a1bc587bf252bdcb72e6143eae13", "8d45b4bd9a13913f1422d8056ab5e5455d961ee342810a483c65bc50e13e9825", "93e1477c64c3bd08f4f4202aee1e7305187e86dc82666659435620317f89bd83", "9660b5a6a42ec1ecf59dd2d437ebb8f1e145d27d3d1a3b6551e4ad5f1231251c", "baf2929ba19f5237b2eee1d70c62d366b7fe7efd2a36c301b276eb05117f92f4", "c021cddb0a9dd35b1bf83a9f145be2d9b3757891", "dc7bb11927d29f653ba2740f2db2c688fd77592f", "f253063b8f2856e1e4bc0b3c3dcae743308574786c3de8e2b34e6108439a92a1"],
});

/**
 * Catalog models whose MLX build the pinned mlx-lm (0.32.2, see `PINNED_MLX_LM_SPEC`) cannot load.
 * They run on llama.cpp, so the MLX copy is never downloaded only to fail, and a copy already on disk is cleared.
 * The map entries stay, so removing the model still removes that copy and when mlx-lm moves past 0.32.2
 * they can be enabled cleanly.
 * - Inkling 2 Mini uses model type `inkling2_loop`, which 0.32.2 has no loader for.
 * - Qwen 4 35B A3B uses model type `qwen4_moe` (ml-explore/mlx-lm#2141), which lands after 0.32.2.
 */
export const MLX_UNLOADABLE_MODEL_IDS: ReadonlySet<string> = new Set(["inkling-2-mini", "qwen4-35b-a3b"]);

export function getMlxRepoForModel(modelId: string): string | null {
  const dynamic = dynamicMlxSpecs.get(modelId);
  if (dynamic) return dynamic.repo;
  return Object.prototype.hasOwnProperty.call(MLX_MODEL_MAP, modelId) ? MLX_MODEL_MAP[modelId]! : null;
}

export function getMlxRevisionForModel(modelId: string): string | null {
  const dynamic = dynamicMlxSpecs.get(modelId);
  if (dynamic) return dynamic.revision;
  return Object.prototype.hasOwnProperty.call(MLX_MODEL_REVISIONS, modelId) ? MLX_MODEL_REVISIONS[modelId]! : null;
}

export function getMlxSizeBytesForModel(modelId: string): number | null {
  const dynamic = dynamicMlxSpecs.get(modelId);
  if (dynamic) return dynamic.bytes;
  return Object.prototype.hasOwnProperty.call(MLX_MODEL_BYTES, modelId) ? MLX_MODEL_BYTES[modelId]! : null;
}

export function getMlxFilesForModel(modelId: string): readonly string[] | null {
  const dynamic = dynamicMlxSpecs.get(modelId);
  if (dynamic) return dynamic.files;
  return Object.prototype.hasOwnProperty.call(MLX_MODEL_FILES, modelId) ? MLX_MODEL_FILES[modelId]! : null;
}

export function getMlxBlobEtagsForModel(modelId: string): readonly string[] | null {
  const dynamic = dynamicMlxSpecs.get(modelId);
  if (dynamic) return dynamic.blobEtags;
  return Object.prototype.hasOwnProperty.call(MLX_MODEL_BLOB_ETAGS, modelId) ? MLX_MODEL_BLOB_ETAGS[modelId]! : null;
}
