/**
 * Long-context settings for catalog models that can read 100K tokens or more on a large Mac.
 *
 * Measured on an M5 Max with 128 GB (December 2026, docs/evals/2026-12-qwen4-mlx-serve). The memory
 * limits come from mlx-serve's own planner at each Mac's GPU limit (its RAM less 16 GB), with real
 * runs at the windows used here. Below 64 GB no setting reaches 100K tokens, so those Macs keep the
 * ordinary context caps.
 *
 * Pure data and pure functions: the hardware profiler, the ranker and both engines read this.
 */

/** One Apple MLX weights pack served by mlx-serve. Every pin was checked live on Hugging Face. */
export interface MlxServePack {
  repo: string;
  /** Full 40-character commit. */
  revision: string;
  bytes: number;
  /** Files mlx-serve needs; the snapshot check requires each one. */
  files: readonly string[];
  /** LFS sha256 or git blob ids of the pinned files, for resumable-cache accounting. */
  blobEtags: readonly string[];
}

export interface LongContextTier {
  /** Smallest unified memory, in GB as the profiler reports it, this tier applies to. */
  minMemoryGB: number;
  /** The window Cloudless picks by itself on this Mac. */
  automaticTokens: number;
  /** The largest window the model controls offer on this Mac. */
  maxTokens: number;
  /** The mlx-serve weights for this tier. */
  pack: MlxServePack;
  /** mlx-serve quantizes the KV cache to 8 bits for windows above this many tokens. */
  kvQuantAboveTokens: number;
  /**
   * llama.cpp (the fallback: Mac App Store build, macOS before 26.2, picture turns, weights still
   * downloading) runs the same windows, with an 8-bit KV cache above this many tokens.
   */
  llamaKvQuantAboveTokens: number;
  /** What this Mac gets on mlx-serve, in plain words, for the model list. Measured numbers only. */
  note: string;
  /** The same for a Mac that runs it on llama.cpp (Mac App Store build, macOS before 26.2). */
  llamaNote: string;
}

export interface LongContextProfile {
  modelId: string;
  /** Largest first. */
  tiers: readonly LongContextTier[];
  /** Window cap on Macs below every tier, where the model still runs on llama.cpp. */
  smallMacMaxTokens: number;
  /** The model-list note on those Macs. */
  smallMacNote: string;
  /** Sampling the model's own generation_config.json asks for (temperature stays the person's). */
  sampling: { topP: number; topK: number };
  /**
   * Thinking choices, copied from the GGUF chat template with Cloudless's own parser
   * (`readThinkingControls`), because the MLX pack ships no template for MLX to read. mlx-serve
   * accepts every one, so a chosen level keeps the turn on mlx-serve rather than sending it to
   * llama.cpp. Its pinned Qwen 4 template (v26.12.4) is the GGUF's: both start the prompt with
   * "Reasoning effort is set to <level>.", so each level reaches the model on either engine, and a
   * change of level makes the engine read the whole conversation again (`promptHead`).
   */
  thinking: { toggle: boolean; efforts: readonly string[]; offEffort?: string; promptHead?: boolean };
}

const QWEN4_OQ4E: MlxServePack = Object.freeze({
  repo: "mlx-community/Qwen4-35B-A3B-oQ4e-mtp",
  revision: "b2ba2a33a33b9885ec2795ad418bcf54735499d1",
  bytes: 35221029692,
  files: Object.freeze([
    "config.json",
    "generation_config.json",
    "model-00001-of-00007.safetensors",
    "model-00002-of-00007.safetensors",
    "model-00003-of-00007.safetensors",
    "model-00004-of-00007.safetensors",
    "model-00005-of-00007.safetensors",
    "model-00006-of-00007.safetensors",
    "model-00007-of-00007.safetensors",
    "model.safetensors.index.json",
    "tiktoken.model",
    "tokenizer_config.json",
  ]),
  blobEtags: Object.freeze([
    "0962a705e31bbe4a227efd28017240ad97378a5aeb16ea0fa0b818048dda7315",
    "0fda9faa3bcf485eb7c676294b5b88cf83dd4e8a2385f293c377e870e6d0d001",
    "19d817396734e30033ec18022359490cedc1b7bb",
    "29afb6d6f9b8b9bef04a12fd10824026c6adbbc14014b224c8fe2f6365de112d",
    "2b41c8b4e2d42db09607c728785cb5e2bb47b60a",
    "398b835c63e2382fc350f63aa31cfd74da78064909a8f0e9187ea293cffae585",
    "44dc49fe55b3d802aa2d12f9a8b104d17f2347a5",
    "5193406987c561d139035b002868f738fa857545",
    "6463c22d60f71386efdaefb2d4619db59d13aba891c55fa20a0ea5863f9c86e2",
    "8fd7f7dbbded6006f8dd45e83fca0bafe48f4a04",
    "99c30fc9460d75518770fbbb0f3804d77f671896",
    "9c2b2d23c48f885b2bb222a4fffdb5ccd239e52582b7fd2ec815a3d6c2d545ec",
    "a18e8c3a9c24493e53a6780e736f7fad62dc999c",
    "ab094b2bfaa3c499007664ae8722eeaac3740ed6",
    "b2dbd06411f0e0de33f78b4f2e3bd649dc60f638",
    "cb1198bca2c9e9448fcef45f9d5b4efd3fc17fad81783276f65d007679830ed2",
    "d749c002f404a445dbd02fcdd0de66b3511291c625665106d76769b2c1ed881a",
    "d8513248d12ac2913c5acd0a9f47e6dd1de9b3fe",
    "dc4d03544015ebe91c93fe9c47d093045e9e6fa5",
    "def53dd242bc35e7e5efbc196777b6922e4dce43",
  ]),
});

const QWEN4_OQ6E: MlxServePack = Object.freeze({
  repo: "mlx-community/Qwen4-35B-A3B-oQ6e-mtp",
  revision: "d60cd0314fde847dc6e2eae7ed757006fefbb7ed",
  bytes: 48722674862,
  files: Object.freeze([
    "config.json",
    "generation_config.json",
    "model-00001-of-00010.safetensors",
    "model-00002-of-00010.safetensors",
    "model-00003-of-00010.safetensors",
    "model-00004-of-00010.safetensors",
    "model-00005-of-00010.safetensors",
    "model-00006-of-00010.safetensors",
    "model-00007-of-00010.safetensors",
    "model-00008-of-00010.safetensors",
    "model-00009-of-00010.safetensors",
    "model-00010-of-00010.safetensors",
    "model.safetensors.index.json",
    "tiktoken.model",
    "tokenizer_config.json",
  ]),
  blobEtags: Object.freeze([
    "0962a705e31bbe4a227efd28017240ad97378a5aeb16ea0fa0b818048dda7315",
    "19d817396734e30033ec18022359490cedc1b7bb",
    "1b6ecf1cb343ac499933275a219661245f494b16",
    "1dd5d110aa2b07fd0068490264981028b8d427e367755ceec92f4a24197ee449",
    "2b41c8b4e2d42db09607c728785cb5e2bb47b60a",
    "3193ca228df63ed34cf9f1ab50ab9cc62e844e362027a73fef897f0b9ad93218",
    "36228708cc209b45c27c59275f007e5889a4eccc656520ba75439e1942b8e266",
    "41c4829bcdd372933395ea71b0fd5a923e482e036906da9d21c04b4daf66ca8e",
    "5193406987c561d139035b002868f738fa857545",
    "5626e9c22c2d9ca5970c0213b0916f879175c607",
    "829770fcc471e77c83832a9792a4353f3314d8afca58f7365071e3f46dc87c85",
    "8fd7f7dbbded6006f8dd45e83fca0bafe48f4a04",
    "99c30fc9460d75518770fbbb0f3804d77f671896",
    "ab094b2bfaa3c499007664ae8722eeaac3740ed6",
    "adf1447289e5b76fc7b8961be2b96dec518d3f2cf358d68eeff9d1ea60ac1345",
    "b2ca71a5cf8a52dca3fed8dd07b5123296284082fa068fd8046155ab2832edc7",
    "b2dbd06411f0e0de33f78b4f2e3bd649dc60f638",
    "bd9e17bcc4644ba655c21109bcdc5149aa3ebbe546794bdf39d6af1ed8205ea4",
    "c2d88ea4ed2077c3e39c6cd3f44d53333f27016deab5e6e7513489804420983c",
    "d8513248d12ac2913c5acd0a9f47e6dd1de9b3fe",
    "da62c2dd80c1c544fb16390fec5daa995da1508ac2323332f69c6a768c1a9622",
    "dc4d03544015ebe91c93fe9c47d093045e9e6fa5",
    "de698f7bc1287c2e5514fdce147a68335ac534bb",
  ]),
});

export const LONG_CONTEXT_PROFILES: Readonly<Record<string, LongContextProfile>> = Object.freeze({
  "qwen4-35b-a3b": Object.freeze({
    modelId: "qwen4-35b-a3b",
    tiers: Object.freeze([
      // 128 GB: 1M with the 6-bit pack and an unquantized KV cache peaked at 74 GB on an M5 Max.
      { minMemoryGB: 120, automaticTokens: 1_048_576, maxTokens: 1_048_576, pack: QWEN4_OQ6E, kvQuantAboveTokens: 1_048_576, llamaKvQuantAboveTokens: 1_048_576, note: "Reads up to 1M tokens. On an M5 Max a cold 1M-token read took 5 to 8 minutes and a 128K read under a minute. Other chips may be slower.", llamaNote: "Reads up to 1M tokens. On this Mac it runs on llama.cpp, where a cold 1M-token read took about 21 minutes on an M5 Max and 128K about 1.5 minutes. The direct download on macOS 26.2 or later reads about 4 times faster." },
      // 96 GB (80 GiB GPU ceiling): 512K unquantized peaked at 64 GB, 1M with 8-bit KV at 68-70 GB.
      // llama.cpp keeps 8-bit KV above 512K: its 1M f16 cache needs about 63 GB, too close to the limit.
      { minMemoryGB: 90, automaticTokens: 524_288, maxTokens: 1_048_576, pack: QWEN4_OQ6E, kvQuantAboveTokens: 786_432, llamaKvQuantAboveTokens: 524_288, note: "512K tokens by default, up to 1M. On an M5 Max a cold 512K-token read took 2 to 3 minutes and 1M up to 9 minutes. Other chips may be slower.", llamaNote: "512K tokens by default, up to 1M. On this Mac it runs on llama.cpp, where a cold 512K-token read took about 8 minutes on an M5 Max and 1M over 20 minutes. The direct download on macOS 26.2 or later reads about 4 times faster." },
      // 64 GB (48 GiB GPU ceiling): 256K unquantized peaked at 43 GB, 512K with 8-bit KV at 46 GB.
      { minMemoryGB: 60, automaticTokens: 262_144, maxTokens: 524_288, pack: QWEN4_OQ4E, kvQuantAboveTokens: 262_144, llamaKvQuantAboveTokens: 262_144, note: "256K tokens by default, up to 512K. On an M5 Max a cold 256K-token read took 1 to 1.5 minutes and 512K 2 to 2.5 minutes. Other chips may be slower.", llamaNote: "256K tokens by default, up to 512K. On this Mac it runs on llama.cpp, where a cold 256K-token read took 3.5 to 4 minutes on an M5 Max and 512K 8 to 10 minutes. The direct download on macOS 26.2 or later reads about 3 times faster." },
    ]),
    smallMacMaxTokens: 65_536,
    smallMacNote: "Up to 64K tokens on this Mac. Reading 100K tokens or more needs 64 GB of memory.",
    sampling: { topP: 0.95, topK: 20 },
    thinking: Object.freeze({ toggle: true, efforts: Object.freeze(["low", "high", "xhigh"]), offEffort: "off", promptHead: true }),
  }),
});

export function longContextProfileFor(modelId: string): LongContextProfile | null {
  return Object.hasOwn(LONG_CONTEXT_PROFILES, modelId) ? LONG_CONTEXT_PROFILES[modelId]! : null;
}

/** The tier this Mac falls in for a model, or null when the model has none or the Mac is too small. */
export function longContextTierFor(modelId: string, totalMemoryGB: number | undefined): LongContextTier | null {
  const profile = longContextProfileFor(modelId);
  if (!profile || typeof totalMemoryGB !== "number" || !Number.isFinite(totalMemoryGB)) return null;
  return profile.tiers.find((tier) => totalMemoryGB >= tier.minMemoryGB) ?? null;
}

/** The largest window the person may choose for a model on this computer, or null for no model-specific limit. */
export function longContextMaxTokens(modelId: string, totalMemoryGB: number | undefined): number | null {
  const profile = longContextProfileFor(modelId);
  if (!profile) return null;
  return longContextTierFor(modelId, totalMemoryGB)?.maxTokens ?? profile.smallMacMaxTokens;
}

/** Every mlx-serve weights repo a model may use, on any tier, so storage can keep or remove them with the model. */
export function longContextPackRepos(modelId: string): string[] {
  const profile = longContextProfileFor(modelId);
  if (!profile) return [];
  return [...new Set(profile.tiers.map((tier) => tier.pack.repo))];
}

/** llama.cpp's window and KV cache type for a long-context model. Other models pass through unchanged. */
export function llamaLongContextSettings(
  modelId: string,
  totalMemoryGB: number | undefined,
  windowTokens: number,
): { contextTokens: number; kvCacheType?: "q8_0" } {
  const tier = longContextTierFor(modelId, totalMemoryGB);
  if (!tier) return { contextTokens: windowTokens };
  const contextTokens = Math.min(windowTokens, tier.maxTokens);
  return contextTokens > tier.llamaKvQuantAboveTokens ? { contextTokens, kvCacheType: "q8_0" } : { contextTokens };
}

/**
 * The model-list note about long context on a Mac with this much memory, or null for other models.
 * `runsMlxServe` picks the read times of the engine this Mac will use.
 */
export function longContextNote(modelId: string, totalMemoryGB: number | undefined, runsMlxServe: boolean): string | null {
  const profile = longContextProfileFor(modelId);
  if (!profile) return null;
  const tier = longContextTierFor(modelId, totalMemoryGB);
  if (!tier) return profile.smallMacNote;
  return runsMlxServe ? tier.note : tier.llamaNote;
}

/** The mlx-serve `--kv-quant` value for a window on this tier. */
export function kvQuantFor(tier: LongContextTier, contextTokens: number): "off" | "8" {
  return contextTokens > tier.kvQuantAboveTokens ? "8" : "off";
}
