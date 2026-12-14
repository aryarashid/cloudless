import { UNLIMITED_STORAGE_BUDGET_GB } from "@cloudless/shared";
import type {
  HardwareProfile,
  ModelDefinition,
  ModelFit,
  ModelMachineRank,
  ModelRankingProfile,
  ModelRole,
} from "@cloudless/shared";
import { smartBudgetGB } from "../storage/storageBudget.js";
import { mlxServeAllowed, parseMacOSVersion } from "../runtime/mlxServe.js";
import { longContextNote } from "./longContext.js";

const GiB = 1024 ** 3;

/** Disk space left free after all recommended downloads. */
export const DISK_HEADROOM_BYTES = 4 * GiB;

/**
 * Room for what sits beside the models and counts towards the storage limit
 * too: the engines, chat history and logs. About 0.55 GiB on an Apple silicon
 * Mac. Kept under 0.88 GiB so the standard trio (11.12 GiB) still fits the
 * 12 GB minimum limit.
 */
export const ENGINE_MARGIN_BYTES = 0.75 * GiB;

export interface RankingOptions {
  /** Current pinned llama.cpp build number. Models needing a newer build are held back. */
  currentLlamaBuild?: number;
  /** Model ids that have a verified, loadable MLX build on Apple Silicon. */
  mlxLoadableIds?: ReadonlySet<string>;
}

const FIT_LABELS: Record<ModelFit, string> = {
  best: "Top fit for this computer",
  great: "Great fit",
  good: "Runs well here",
  tight: "May run slowly here",
  too_large: "Needs more memory",
};

/** Parses active parameters in billions from labels like "35B (3B active)", "12B A2.5B", "E4B", "0.8B". */
export function inferActiveParamsB(model: Pick<ModelDefinition, "parameterLabel" | "sizeBytes" | "ranking">): number {
  if (model.ranking && Number.isFinite(model.ranking.activeParamsB) && model.ranking.activeParamsB > 0) {
    return model.ranking.activeParamsB;
  }
  const label = model.parameterLabel ?? "";
  const activeParen = /~?(\d+(?:\.\d+)?)\s*B\s*active/i.exec(label);
  if (activeParen) return Number(activeParen[1]);
  const activeA = /\bA(\d+(?:\.\d+)?)B\b/i.exec(label);
  if (activeA) return Number(activeA[1]);
  const effective = /\bE(\d+(?:\.\d+)?)B\b/i.exec(label);
  if (effective) return Number(effective[1]);
  const total = /(\d+(?:\.\d+)?)\s*B\b/i.exec(label);
  if (total) return Number(total[1]);
  // Fallback from 4-bit GGUF weight size (~0.6 GiB per billion parameters).
  return Math.max(0.5, Math.round((model.sizeBytes / GiB / 0.6) * 10) / 10);
}

/** Derives a complete ranking profile even for minimal or legacy definitions. */
export function effectiveRankingProfile(model: ModelDefinition): Required<Pick<ModelRankingProfile, "quality" | "coding" | "reasoning" | "activeParamsB" | "defaultEligible">> & {
  releasedAt?: string;
  minLlamaBuild?: number;
} {
  const activeParamsB = inferActiveParamsB(model);
  const sizeGB = model.sizeBytes / GiB;
  const fallbackQuality = Math.min(
    92,
    Math.max(
      42,
      Math.round(48 + Math.log2(Math.max(0.5, sizeGB) + 1) * 9.5 + (model.supportsReasoning ? 3 : 0)),
    ),
  );
  const quality = model.ranking?.quality ?? fallbackQuality;
  const coding = model.ranking?.coding ?? (model.specialty === "coding" ? Math.min(99, quality + 6) : quality);
  const reasoning =
    model.ranking?.reasoning ??
    (model.specialty === "reasoning"
      ? Math.min(99, quality + 6)
      : model.supportsReasoning
        ? quality
        : Math.max(30, quality - 8));
  const defaultEligible = model.ranking?.defaultEligible ?? !model.specialty;
  return {
    quality,
    coding,
    reasoning,
    activeParamsB,
    defaultEligible,
    ...(model.ranking?.releasedAt ? { releasedAt: model.ranking.releasedAt } : {}),
    ...(model.ranking?.minLlamaBuild ? { minLlamaBuild: model.ranking.minLlamaBuild } : {}),
  };
}

/** True when the installed/pinned llama.cpp build can load this model. */
export function isModelCompatibleWithEngine(model: ModelDefinition, currentLlamaBuild?: number): boolean {
  const required = model.ranking?.minLlamaBuild;
  if (!required || !currentLlamaBuild) return true;
  return currentLlamaBuild >= required;
}

/** Estimated runtime memory footprint in GB (weights plus KV cache and runtime overhead). */
export function estimateModelMemoryGB(model: Pick<ModelDefinition, "sizeBytes" | "minRamGB">): number {
  const weightsGB = model.sizeBytes / GiB;
  const raw = Math.max(weightsGB * 1.18 + 0.8, model.minRamGB * 0.72);
  return Math.round(raw * 10) / 10;
}

/** Freshness tie-breaker (0..4 points) favoring newer 2026 releases when capability is otherwise tied. */
function freshnessBonus(releasedAt?: string): number {
  if (!releasedAt) return 0;
  const ts = Date.parse(releasedAt);
  if (!Number.isFinite(ts)) return 0;
  // Scale between 2025-01-01 (0 pts) and 2027-01-01 (4 pts).
  const start = Date.UTC(2025, 0, 1);
  const span = Date.UTC(2027, 0, 1) - start;
  const ratio = Math.max(0, Math.min(1, (ts - start) / span));
  return ratio * 4;
}

function estimateSpeed(
  activeParamsB: number,
  weightsGB: number,
  hardware: HardwareProfile,
  hasMlx: boolean,
): "fast" | "steady" | "slow" {
  if (hardware.gpuAcceleration === "cpu") {
    if (activeParamsB <= 2.5) return "fast";
    if (activeParamsB <= 6) return "steady";
    return "slow";
  }
  const vram = hardware.gpuMemoryGB;
  const spillsDiscreteVram = !hardware.isAppleSilicon && typeof vram === "number" && vram > 0 && weightsGB + 1.2 > vram;
  if (spillsDiscreteVram) {
    // MoE models stay steady when experts spill to system RAM; large dense models slow down sharply.
    if (activeParamsB <= 4.5) return "steady";
    return "slow";
  }
  if (activeParamsB <= 4.5 || (hasMlx && activeParamsB <= 5.5)) return "fast";
  if (activeParamsB <= 16) return "steady";
  return "slow";
}

function clampScore(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value)));
}

/**
 * Computes machine-specific fit, speed estimate, and role scores for a single model.
 * Works identically for bundled models and newly discovered remote catalog models.
 */
export function rankModelForHardware(
  model: ModelDefinition,
  hardware: HardwareProfile,
  options: RankingOptions = {},
): ModelMachineRank {
  const ramGB = Math.max(0, hardware.totalMemoryGB || 0);
  const weightsGB = model.sizeBytes / GiB;
  const estimatedMemoryGB = estimateModelMemoryGB(model);
  const profile = effectiveRankingProfile(model);
  const hasMlx = Boolean(hardware.isAppleSilicon && options.mlxLoadableIds?.has(model.id));
  const compatible = isModelCompatibleWithEngine(model, options.currentLlamaBuild);
  const speedEstimate = estimateSpeed(profile.activeParamsB, weightsGB, hardware, hasMlx);

  if (!compatible || model.minRamGB > ramGB) {
    return {
      score: 0,
      fit: "too_large",
      fitLabel: FIT_LABELS.too_large,
      estimatedMemoryGB,
      speedEstimate: "slow",
      roleScores: { fast: 0, balanced: 0, smart: 0 },
    };
  }

  const isCpuOnly = hardware.gpuAcceleration === "cpu";
  const vram = hardware.gpuMemoryGB;
  const discreteVramKnown = !hardware.isAppleSilicon && typeof vram === "number" && vram > 0;
  const fitsDiscreteVram = discreteVramKnown && weightsGB + 1.2 <= vram;
  const spillsDiscreteVram = discreteVramKnown && !fitsDiscreteVram;

  // Headroom relative to recommended RAM.
  const comfortable = ramGB >= model.recommendedRamGB;
  const veryTight = !comfortable && ramGB < model.minRamGB * 1.15;

  let fit: ModelFit;
  if (comfortable) {
    fit = speedEstimate === "slow" && (isCpuOnly || spillsDiscreteVram) ? "tight" : "great";
  } else if (veryTight || (isCpuOnly && profile.activeParamsB >= 12) || (spillsDiscreteVram && profile.activeParamsB >= 12)) {
    fit = "tight";
  } else {
    fit = "good";
  }

  const visionBonus = model.mmproj ? 3.5 : 0;
  const reasoningBonus = model.supportsReasoning ? 3 : 0;
  const contextBonus =
    model.contextLength >= 1_000_000 ? 4 : model.contextLength >= 262_144 ? 2 : model.contextLength >= 131_072 ? 1 : 0;
  const mlxBonus = hasMlx ? 1.5 : 0;
  const fresh = freshnessBonus(profile.releasedAt);
  const vramAdjustment = fitsDiscreteVram ? 3 : spillsDiscreteVram ? (profile.activeParamsB <= 4.5 ? -3 : -14) : 0;
  const cpuPenalty = isCpuOnly ? Math.max(0, (profile.activeParamsB - 4) * 2.2) : 0;
  const headroomAdjustment = comfortable ? 4 : veryTight ? -8 : -2;

  // 1. Fast role score: instant replies, small download (<= 3.5 GiB), low active params.
  let fastScore = 0;
  if (weightsGB <= 3.6 && profile.activeParamsB <= 4.2) {
    const sizePenalty =
      ramGB <= 10
        ? Math.max(0, (weightsGB - 0.6) * 14) // <=10 GB machines want the sub-1GB instant starter
        : Math.max(0, (weightsGB - 1.5) * 9); // 12+ GB machines comfortably run a ~1.3 GB 2B fast model
    const activePenalty = Math.max(0, (profile.activeParamsB - 2.2) * 6);
    fastScore =
      profile.quality * 0.68 +
      visionBonus * 1.6 +
      reasoningBonus * 1.4 +
      contextBonus +
      mlxBonus +
      fresh * 0.5 +
      headroomAdjustment -
      sizePenalty -
      activePenalty -
      (model.role === "fast" ? 0 : 8);
  }

  // 2. Balanced role score: everyday quality + brisk response pace + comfortable RAM fit.
  let balancedScore = 0;
  if (profile.activeParamsB <= 15 && weightsGB <= Math.max(18, ramGB * 0.55)) {
    const speedScore =
      profile.activeParamsB <= 4.8 ? 10 : profile.activeParamsB <= 9.5 ? 4 : -5;
    // Reward models sized right for this computer's RAM class (responsive everyday footprint without starving the OS).
    const sweetSpotRatio = model.recommendedRamGB / Math.max(6, ramGB);
    const weightShare = weightsGB / Math.max(4, ramGB);
    const utilizationBonus =
      sweetSpotRatio >= 0.45 && sweetSpotRatio <= 0.85
        ? 9
        : sweetSpotRatio > 0.85 && sweetSpotRatio <= 1.0
          ? 5
          : sweetSpotRatio >= 0.25 && sweetSpotRatio < 0.45
            ? 4
            : sweetSpotRatio > 1.0
              ? -12
              : -4;
    // Everyday Balanced models should stay nimble in RAM (<= ~37% of total RAM).
    const footprintPenalty = weightShare > 0.37 ? (weightShare - 0.37) * 40 : 0;
    // On <= 20 GB machines, vision in Balanced guarantees photo reading out of the box.
    const balancedVision = ramGB <= 20 && model.mmproj ? 6 : visionBonus;
    balancedScore =
      profile.quality * 0.65 +
      speedScore * 0.9 +
      utilizationBonus * 0.9 +
      balancedVision +
      reasoningBonus * 0.8 +
      contextBonus * 0.6 +
      mlxBonus +
      vramAdjustment +
      fresh * 0.5 -
      footprintPenalty -
      cpuPenalty * 0.5 -
      (model.role === "balanced" ? 0 : model.role === "fast" ? 3 : 4);
  }

  // 3. Smart role score: peak capability, reasoning, coding, long context, respecting machine memory.
  // Scaled so even 98+ frontier models stay below 100 without saturating the ceiling.
  const capability = profile.quality * 0.52 + profile.reasoning * 0.26 + profile.coding * 0.22;
  const moeSpeedBonus = profile.activeParamsB <= 5.5 && weightsGB >= 10 ? 4.5 : 0;
  // On 16 GB+ machines, strongly prefer Smart models with full RAM headroom; on <= 10 GB machines,
  // minRamGB === ramGB (e.g. a 4B model on 8 GB) is expected for the Smart slot.
  const smartHeadroom = comfortable ? 6 : ramGB <= 10 ? 2 : ramGB >= model.minRamGB * 1.15 ? -2 : -7;
  const smartScore =
    capability * 0.72 +
    moeSpeedBonus +
    visionBonus * 0.7 +
    reasoningBonus * 0.8 +
    contextBonus * 1.1 +
    mlxBonus * 0.5 +
    vramAdjustment * 0.8 +
    smartHeadroom +
    fresh -
    cpuPenalty * 0.35;

  // Overall "how good is this model on this computer" score for ordering More Models.
  const bestRole = Math.max(fastScore, balancedScore, smartScore);
  const overallScore = clampScore(
    bestRole * 0.82 +
      (comfortable ? 10 : veryTight ? -6 : 3) +
      (speedEstimate === "fast" ? 6 : speedEstimate === "steady" ? 2 : -5) +
      (model.specialty ? 2 : 0),
  );

  const contextNote = hardware.isAppleSilicon
    ? longContextNote(model.id, ramGB, mlxServeAllowed(process.env, parseMacOSVersion(hardware.macOSVersion)))
    : null;
  return {
    score: overallScore,
    fit,
    fitLabel: FIT_LABELS[fit],
    estimatedMemoryGB,
    speedEstimate,
    roleScores: {
      fast: clampScore(fastScore),
      balanced: clampScore(balancedScore),
      smart: clampScore(smartScore),
    },
    ...(contextNote ? { contextNote } : {}),
  };
}

export interface RankedModel {
  model: ModelDefinition;
  rank: ModelMachineRank;
}

/** Ranks every model in `catalog` for `hardware`, best fit first. */
export function rankCatalogForHardware(
  catalog: readonly ModelDefinition[],
  hardware: HardwareProfile,
  options: RankingOptions = {},
): RankedModel[] {
  return catalog
    .map((model) => ({ model, rank: rankModelForHardware(model, hardware, options) }))
    .sort(
      (a, b) =>
        b.rank.score - a.rank.score ||
        (a.rank.fit === "too_large" ? 1 : 0) - (b.rank.fit === "too_large" ? 1 : 0) ||
        a.model.minRamGB - b.model.minRamGB ||
        a.model.id.localeCompare(b.model.id),
    );
}

/**
 * Picks the best `[fast, balanced, smart]` trio for this computer using the
 * machine-aware ranker. When disk space or the storage limit is tight, it
 * smoothly steps down to the highest-scoring fitting trio, then pair, then
 * single model.
 *
 * Candidate order is strictly independent of `installedIds`, which guarantees
 * that downloading the chosen trio one model at a time never shifts the pick
 * mid-setup, and an already-installed trio stays recommended.
 */
export function selectRecommendedModels(
  catalog: readonly ModelDefinition[],
  profile: HardwareProfile,
  installedIds?: ReadonlySet<string>,
  budgetGB = 0,
  options: RankingOptions = {},
): Array<{ model: ModelDefinition; role: ModelRole }> {
  const freeBytes =
    Number.isFinite(profile.freeDiskBytes) && profile.freeDiskBytes > 0
      ? profile.freeDiskBytes
      : Math.max(0, profile.freeDiskGB || 0) * GiB;
  const budgetBytes = freeBytes - DISK_HEADROOM_BYTES;
  const ramGB = profile.totalMemoryGB;

  const byId = new Map(catalog.map((m) => [m.id, m]));
  const eligible = catalog.filter(
    (model) =>
      model.minRamGB <= ramGB &&
      isModelCompatibleWithEngine(model, options.currentLlamaBuild) &&
      effectiveRankingProfile(model).defaultEligible,
  );
  if (eligible.length === 0) return [];

  const ranked = new Map<string, ModelMachineRank>();
  const profiles = new Map<string, ReturnType<typeof effectiveRankingProfile>>();
  for (const model of eligible) {
    ranked.set(model.id, rankModelForHardware(model, profile, options));
    profiles.set(model.id, effectiveRankingProfile(model));
  }

  const sizeOf = (id: string) => byId.get(id)!.sizeBytes;
  const limitEnforced = budgetGB !== UNLIMITED_STORAGE_BUDGET_GB;
  const limitBytes = (free: number, used: number) =>
    (budgetGB > 0 ? budgetGB : smartBudgetGB(free / GiB, used / GiB)) * GiB;

  type Slot = { id: string; role: ModelRole };

  const admittedSequence = (slots: readonly Slot[], baseUsed: number, skip: ReadonlySet<string>): boolean => {
    let used = baseUsed;
    let free = freeBytes - used;
    for (const { id } of slots) {
      if (skip.has(id)) continue;
      if (used + ENGINE_MARGIN_BYTES + sizeOf(id) > limitBytes(free, used)) return false;
      used += sizeOf(id);
      free -= sizeOf(id);
    }
    return true;
  };

  const admitted = (slots: readonly Slot[]): boolean => {
    // An already-installed pick stays the pick even if the Automatic limit would not admit it again.
    if (slots.every(({ id }) => installedIds!.has(id))) return true;
    // Must fit from the current installed state AND from a clean disk of `freeBytes`.
    // Checking the clean-disk sequence guarantees downloading one model can never push
    // `smartBudgetGB` over a rounding boundary to admit a previously rejected higher-ranked pick.
    if (!admittedSequence(slots, 0, new Set())) return false;
    let currentUsed = 0;
    for (const id of installedIds!) currentUsed += byId.get(id)?.sizeBytes ?? 0;
    return admittedSequence(slots, currentUsed, installedIds!);
  };

  const fits = (slots: readonly Slot[]): boolean =>
    slots.reduce((sum, { id }) => sum + sizeOf(id), 0) <= budgetBytes &&
    (!installedIds || !limitEnforced || admitted(slots));

  const toPicks = (slots: readonly Slot[]) => slots.map(({ id, role }) => ({ model: byId.get(id)!, role }));

  const sortForRole = (role: ModelRole): ModelDefinition[] =>
    eligible
      .filter((m) => ranked.get(m.id)!.roleScores[role] > 0 && m.sizeBytes <= budgetBytes)
      .sort(
        (a, b) =>
          ranked.get(b.id)!.roleScores[role] - ranked.get(a.id)!.roleScores[role] ||
          a.sizeBytes - b.sizeBytes ||
          a.id.localeCompare(b.id),
      );

  const fastPool = sortForRole("fast");
  const balancedPool = sortForRole("balanced");
  const smartPool = sortForRole("smart");

  // Build candidate trios in deterministic descending total score order.
  interface ScoredCandidate {
    slots: Slot[];
    score: number;
    key: string;
  }

  const trios: ScoredCandidate[] = [];
  for (const f of fastPool) {
    const fProf = profiles.get(f.id)!;
    const fScore = ranked.get(f.id)!.roleScores.fast;
    for (const b of balancedPool) {
      if (b.id === f.id) continue;
      if (f.sizeBytes + b.sizeBytes > budgetBytes) continue;
      const bProf = profiles.get(b.id)!;
      if (bProf.quality < fProf.quality) continue;
      if (b.sizeBytes < f.sizeBytes) continue;
      const bScore = ranked.get(b.id)!.roleScores.balanced;
      for (const s of smartPool) {
        if (s.id === f.id || s.id === b.id) continue;
        if (f.sizeBytes + b.sizeBytes + s.sizeBytes > budgetBytes) continue;
        const sProf = profiles.get(s.id)!;
        if (sProf.quality < bProf.quality) continue;
        if (s.sizeBytes < f.sizeBytes) continue;
        // Avoid picking a Smart model that is substantially smaller & weaker than Balanced.
        if (sProf.quality === bProf.quality && s.sizeBytes < b.sizeBytes) continue;
        const sScore = ranked.get(s.id)!.roleScores.smart;
        const hasVision = Boolean(f.mmproj || b.mmproj || s.mmproj);
        const multiFamily = new Set([f.family, b.family, s.family]).size >= 2;
        const synergy = (hasVision ? 3 : 0) + (multiFamily ? 1 : 0);
        const total = fScore + bScore * 1.05 + sScore * 1.2 + synergy;
        trios.push({
          slots: [
            { id: f.id, role: "fast" },
            { id: b.id, role: "balanced" },
            { id: s.id, role: "smart" },
          ],
          score: total,
          key: `${f.id}|${b.id}|${s.id}`,
        });
      }
    }
  }
  trios.sort((a, b) => b.score - a.score || a.key.localeCompare(b.key));
  for (const candidate of trios) {
    if (fits(candidate.slots)) return toPicks(candidate.slots);
  }

  // Fallback to 2 models: [fast, balanced] or [fast, smart].
  const pairs: ScoredCandidate[] = [];
  const pairSecondPool = [...new Map([...balancedPool, ...smartPool].map((m) => [m.id, m])).values()];
  for (const f of fastPool) {
    const fProf = profiles.get(f.id)!;
    const fScore = ranked.get(f.id)!.roleScores.fast;
    for (const b of pairSecondPool) {
      if (b.id === f.id) continue;
      const bProf = profiles.get(b.id)!;
      if (bProf.quality < fProf.quality) continue;
      const bScore = Math.max(ranked.get(b.id)!.roleScores.balanced, ranked.get(b.id)!.roleScores.smart);
      pairs.push({
        slots: [
          { id: f.id, role: "fast" },
          { id: b.id, role: "balanced" },
        ],
        score: fScore + bScore,
        key: `${f.id}|${b.id}`,
      });
    }
  }
  pairs.sort((a, b) => b.score - a.score || a.key.localeCompare(b.key));
  for (const candidate of pairs) {
    if (fits(candidate.slots)) return toPicks(candidate.slots);
  }

  // Fallback to 1 fast model.
  const singles = (fastPool.length > 0 ? fastPool : eligible).map((f) => ({
    slots: [{ id: f.id, role: "fast" as ModelRole }],
    score: ranked.get(f.id)!.roleScores.fast || ranked.get(f.id)!.score,
    key: f.id,
  }));
  singles.sort((a, b) => b.score - a.score || a.key.localeCompare(b.key));
  for (const candidate of singles) {
    if (fits(candidate.slots)) return toPicks(candidate.slots);
  }

  // Not even the smallest fitting model fits with 4 GiB headroom. Still recommend
  // the smallest fitting one so the download's own disk check reports a clear error.
  const smallest = [...eligible].sort((a, b) => a.sizeBytes - b.sizeBytes || a.id.localeCompare(b.id))[0]!;
  return toPicks([{ id: smallest.id, role: "fast" }]);
}
