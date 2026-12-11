import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { copyFile, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type {
  CustomModelInspection,
  CustomModelRequest,
  CustomModelSource,
  HardwareProfile,
  ModelDefinition,
  ModelLicense,
  ModelRole,
} from "@cloudless/shared";
import type { IStorageManager } from "../engineTypes.js";
import { effectiveContextLength, getFreeDiskBytes } from "../hardware/profiler.js";
import { getActiveCatalog, getUserModels, isUserModelId, setUserModels, USER_MODEL_ID_PREFIX } from "./catalog.js";
import { fileByteSource, GgufError, httpByteSource, quantizationLabel, readGgufMetadata, type GgufMetadata } from "./gguf.js";
import { activeModelImports } from "./activeModelImports.js";
import { inferActiveParamsB, rankModelForHardware } from "./ranker.js";

/**
 * Models a person adds themselves: a .gguf file already on their computer, or a Hugging Face link.
 * Cloudless reads the model's header to learn its shape, works out how much
 * memory it needs and the longest context that fits this computer, and only then copies or
 * downloads it. Added models live in `user-models.json` and join the active catalog with a
 * `user-` id, so the remote manifest can never replace them.
 */

const GiB = 1024 ** 3;
/** Share of total memory a model and its context may use. The rest is the OS and other apps. */
const USABLE_MEMORY_SHARE = 0.75;
/** Fixed runtime overhead (compute buffers, llama.cpp itself), in GB. */
const RUNTIME_OVERHEAD_GB = 0.8;
/** Context windows Cloudless tries, longest first. llamaRuntime still caps these per hardware tier. */
const CONTEXT_LADDER = [1_048_576, 524_288, 262_144, 131_072, 65_536, 32_768, 16_384, 8_192, 4_096, 2_048] as const;
const BASELINE_CONTEXT = 4_096;
const SMALLEST_CONTEXT = 2_048;
const COMFORT_CONTEXT = 16_384;
/** Leave this much disk free after a copy or download. */
const DISK_HEADROOM_BYTES = 2 * GiB;
const REGISTRY_FILE = "user-models.json";
const BACKUP_SUFFIX = ".backup";
const MAX_USER_MODELS = 200;
const HF_ORIGIN = "https://huggingface.co";
const HF_REPO_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}\/[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/;
const HF_REVISION_RE = /^[A-Za-z0-9][A-Za-z0-9_.\/-]{0,127}$/;
const SHA1_RE = /^[a-f0-9]{40}$/;
const SHA256_RE = /^[a-f0-9]{64}$/;
const SAFE_REPO_PATH_RE = /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*\.gguf$/i;
const USER_FILE_RE = /^user-[a-z0-9-]{1,80}\.gguf$/;
const SPLIT_FILE_RE = /-\d{5}-of-(\d{5})\.gguf$/i;
const PROJECTOR_FILE_RE = /(?:^|\/)[^/]*mmproj[^/]*\.gguf$/i;
/**
 * Words that mark a helper file: a draft or multi-token-prediction head that makes another model reply
 * faster (DFlash, MTP, EAGLE, Medusa). These are not models you can chat with on their own.
 */
const HELPER_WORD_RE = /^(?:mtp|dflash|draft|drafter|eagle\d*|medusa)$/i;
/** Architectures of helper files, for a file whose name doesn't say so. */
const HELPER_ARCHITECTURES = new Set(["dflash", "eagle", "eagle3", "medusa"]);
const HELPER_FILE_REASON = "This is a helper file that makes another model reply faster, not a model you can chat with. Pick the main model file instead.";
/** Architectures that turn text into vectors and cannot chat. */
const EMBEDDING_ARCHITECTURES = new Set(["bert", "nomic-bert", "nomic-bert-moe", "jina-bert-v2", "t5encoder", "neo-bert", "modern-bert"]);
/** Quantizations in the order Cloudless prefers them: good quality per GB first. */
const QUANT_PREFERENCE = ["Q4_K_M", "UD-Q4_K_XL", "Q4_K_XL", "UD-Q4_K_M", "Q4_K_S", "IQ4_XS", "IQ4_NL", "Q4_0", "Q5_K_M", "Q5_K_S", "MXFP4", "Q6_K", "Q8_0", "Q3_K_L", "Q3_K_M", "IQ3_M", "Q3_K_S", "IQ3_XS", "Q2_K", "IQ2_M"];

export interface MemoryPlan {
  /** The context window to run with, or null when not even the smallest fits. */
  contextLength: number | null;
  /** Estimated memory at the chosen context (or at the baseline when nothing fits), in GB. */
  needGB: number;
  minRamGB: number;
  recommendedRamGB: number;
}

/** Bytes of KV cache per token of context, from the model's attention shape. f16 cache, as llamaRuntime runs it. */
export function kvBytesPerToken(meta: Pick<GgufMetadata, "blockCount" | "headCount" | "headCountKv" | "keyLength" | "valueLength" | "embeddingLength">): number {
  const layers = meta.blockCount && meta.blockCount > 0 ? meta.blockCount : 32;
  const heads = meta.headCount && meta.headCount > 0 ? meta.headCount : 32;
  const kvHeads = meta.headCountKv && meta.headCountKv > 0 ? meta.headCountKv : heads;
  const headDim = meta.embeddingLength && meta.embeddingLength > 0 ? meta.embeddingLength / heads : 128;
  const keyDim = meta.keyLength && meta.keyLength > 0 ? meta.keyLength : headDim;
  const valueDim = meta.valueLength && meta.valueLength > 0 ? meta.valueLength : headDim;
  return layers * kvHeads * (keyDim + valueDim) * 2;
}

/**
 * Works out the longest context that fits this computer and the memory the model needs.
 * Estimates err high: hybrid and sliding-window models use less KV cache than this assumes.
 */
export function planMemory(
  meta: Parameters<typeof kvBytesPerToken>[0] & Pick<GgufMetadata, "contextLength">,
  weightsBytes: number,
  hardware: Pick<HardwareProfile, "totalMemoryGB">,
  /** The most context this computer runs any model with (llamaRuntime's tier cap). */
  maxContext: number = 32_768,
): MemoryPlan {
  const native = meta.contextLength && meta.contextLength >= 512 ? meta.contextLength : 8_192;
  const perToken = kvBytesPerToken(meta);
  const needAt = (ctx: number) => weightsBytes / GiB + (perToken * Math.min(ctx, native)) / GiB + RUNTIME_OVERHEAD_GB;
  const usableGB = Math.max(0, hardware.totalMemoryGB || 0) * USABLE_MEMORY_SHARE;
  const contextLength =
    CONTEXT_LADDER.map((ctx) => Math.min(ctx, native, Math.max(2_048, maxContext))).find((ctx) => needAt(ctx) <= usableGB) ?? null;
  const round = (value: number) => Math.round(value * 10) / 10;
  return {
    contextLength,
    needGB: round(needAt(contextLength ?? BASELINE_CONTEXT)),
    // The smallest context Cloudless would run with, so "fits" here and the ranker's memory check agree.
    minRamGB: Math.max(2, Math.ceil(needAt(Math.min(SMALLEST_CONTEXT, native)) / USABLE_MEMORY_SHARE)),
    recommendedRamGB: Math.max(4, Math.ceil(needAt(Math.min(COMFORT_CONTEXT, native)) / 0.6)),
  };
}

function roleFor(activeParamsB: number): ModelRole {
  if (activeParamsB <= 4.5) return "fast";
  if (activeParamsB <= 16) return "balanced";
  return "smart";
}

const ROLE_LABELS: Record<ModelRole, string> = { fast: "Fast", balanced: "Balanced", smart: "Smart" };

function slug(value: string): string {
  return value.toLowerCase().replace(/\.gguf$/i, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "model";
}

function shortHash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 10);
}

/**
 * The name people see. File names are usually the clearest ("Qwen3-4B-Q4_K_M.gguf" gives "Qwen3-4B");
 * the header's `general.name` is often a training-run label, so it is only a fallback.
 */
function plainName(meta: GgufMetadata, fileName: string): string {
  const quant = quantizationLabel(meta, fileName);
  let base = fileName.replace(/\.gguf$/i, "");
  if (quant !== "GGUF") base = base.replace(new RegExp(`[-_.]${quant.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i"), "");
  if (!base.trim()) base = meta.name?.trim() ?? "";
  return base.replace(/[\u0000-\u001f]/g, "").trim().slice(0, 80) || "Custom model";
}

function sizeLabelFromBytes(bytes: number): string {
  // About 0.6 GiB per billion parameters at 4-bit; a guess for files whose header gives no label.
  return `~${Math.max(0.5, Math.round((bytes / GiB / 0.6) * 10) / 10)}B`;
}

/** True for a draft or prediction-head file (in a folder or with a name like `MTP/`, `dflash-`, `-draft`). */
export function isHelperModelFile(filePath: string): boolean {
  const parts = filePath.split("/");
  const name = (parts.pop() ?? "").replace(/\.gguf$/i, "");
  return parts.some((part) => HELPER_WORD_RE.test(part)) || name.split(/[-_.]+/).some((word) => HELPER_WORD_RE.test(word));
}

/** Plain reasons a file can never run as a chat model in Cloudless. Empty when it can. */
function refusalReasons(meta: GgufMetadata): string[] {
  const reasons: string[] = [];
  const type = meta.fileType?.toLowerCase() ?? "";
  if (type === "mmproj" || meta.architecture === "clip") {
    reasons.push("This is a vision add-on (a projector file), not a chat model. Pick the main model file instead.");
  } else if (type === "adapter") {
    reasons.push("This is a LoRA adapter, not a full model. Cloudless needs the full model file.");
  } else if (meta.architecture && HELPER_ARCHITECTURES.has(meta.architecture)) {
    reasons.push(HELPER_FILE_REASON);
  } else if (meta.architecture && EMBEDDING_ARCHITECTURES.has(meta.architecture)) {
    reasons.push("This is an embedding model. It turns text into numbers for search and can't chat.");
  }
  if (meta.splitCount && meta.splitCount > 1) {
    reasons.push(`This model is split into ${meta.splitCount} files. Cloudless needs a single-file version.`);
  }
  if (!meta.architecture) reasons.push("The file doesn't say which model architecture it uses, so Cloudless can't run it.");
  return reasons;
}

interface Prepared {
  inspection: CustomModelInspection;
  definition: ModelDefinition | null;
}

function buildPrepared(input: {
  source: CustomModelSource;
  id: string;
  meta: GgufMetadata;
  fileName: string;
  localFile: string;
  sizeBytes: number;
  hardware: HardwareProfile;
  repo?: { name: string; revision: string; downloadUrl: string; sha256: string; license?: ModelLicense };
  mmproj?: { hfFile: string; sizeBytes: number; sha256: string; downloadUrl: string };
  alternatives?: CustomModelInspection["alternatives"];
  extraReasons?: string[];
  existing: readonly ModelDefinition[];
}): Prepared {
  const { meta, hardware } = input;
  const reasons = [...refusalReasons(meta), ...(input.extraReasons ?? [])];
  if (isHelperModelFile(input.fileName) && !reasons.includes(HELPER_FILE_REASON)) reasons.push(HELPER_FILE_REASON);
  const notes: string[] = [];
  const weightsBytes = input.sizeBytes + (input.mmproj?.sizeBytes ?? 0);
  const plan = planMemory(meta, weightsBytes, hardware, effectiveContextLength(meta.contextLength ?? 8_192, hardware.tier, process.env, hardware.totalMemoryGB));
  const name = plainName(meta, input.fileName);
  const parameterLabel = meta.sizeLabel && meta.sizeLabel.length <= 24 ? meta.sizeLabel : sizeLabelFromBytes(input.sizeBytes);
  const quantization = quantizationLabel(meta, input.fileName);
  const supportsReasoning = meta.templateMentionsThinking;
  if (!meta.hasChatTemplate) notes.push("The file has no chat template, so replies may be formatted oddly.");
  if (meta.expertCount && meta.expertUsedCount) notes.push(`Mixture of experts: ${meta.expertUsedCount} of ${meta.expertCount} experts run per word, so it's quicker than its size suggests.`);
  if (plan.contextLength !== null && meta.contextLength && plan.contextLength < meta.contextLength) {
    notes.push(`Cloudless will give it ${plan.contextLength.toLocaleString("en-US")} tokens of context on this computer (the model supports ${meta.contextLength.toLocaleString("en-US")}). You can choose a longer one under Advanced model controls.`);
  }

  const activeParamsB = inferActiveParamsB({ parameterLabel, sizeBytes: input.sizeBytes });
  const role = roleFor(activeParamsB);
  const definition: ModelDefinition = {
    id: input.id,
    displayName: name,
    shortName: name.length <= 32 ? name : `${name.slice(0, 31)}…`,
    family: "Custom",
    source: input.source,
    role,
    roleLabel: ROLE_LABELS[role],
    tagline: input.source === "user-file" ? "Added from a file on this computer" : `Added from ${input.repo?.name ?? "Hugging Face"}`,
    description: `${name} (${parameterLabel}, ${quantization}). Added by you, so Cloudless hasn't tested it.`,
    supportsReasoning,
    contextLength: plan.contextLength ?? BASELINE_CONTEXT,
    ...(meta.contextLength && meta.contextLength >= 512 ? { nativeContextLength: meta.contextLength } : {}),
    parameterLabel,
    minRamGB: plan.minRamGB,
    recommendedRamGB: plan.recommendedRamGB,
    sizeBytes: input.sizeBytes,
    hfRepo: input.repo?.name ?? "local",
    hfFile: input.localFile,
    ...(input.repo ? { hfRevision: input.repo.revision, sha256: input.repo.sha256 } : {}),
    downloadUrl: input.repo?.downloadUrl ?? "",
    quantization,
    ...(input.mmproj ? { mmproj: input.mmproj } : {}),
    ...(input.repo?.license ? { license: input.repo.license } : {}),
    // Never picked by Auto or setup on its own: the person chooses it.
    ranking: { quality: 50, activeParamsB, defaultEligible: false },
  };
  const rank = rankModelForHardware(definition, hardware);
  if (plan.contextLength === null || rank.fit === "too_large") {
    const total = Math.round(hardware.totalMemoryGB);
    reasons.push(
      `It needs about ${plan.needGB} GB of memory. This computer has ${total} GB, and Cloudless keeps about a quarter of that free for the system and your other apps, which leaves ${Math.floor(total * USABLE_MEMORY_SHARE)} GB for a model. Try a smaller version (fewer parameters, or a lower quantization such as Q4_K_M).`,
    );
  }
  const existing = input.existing.find((model) => model.id === input.id) ?? null;
  const inspection: CustomModelInspection = {
    source: input.source,
    ok: reasons.length === 0,
    reasons,
    notes,
    name,
    fileName: input.fileName,
    ...(input.repo ? { repo: input.repo.name, revision: input.repo.revision } : {}),
    sizeBytes: input.sizeBytes,
    quantization,
    parameterLabel,
    architecture: meta.architecture,
    contextLength: definition.contextLength,
    nativeContextLength: meta.contextLength,
    estimatedMemoryGB: plan.needGB,
    fit: reasons.length === 0 ? rank.fit : null,
    fitLabel: reasons.length === 0 ? rank.fitLabel : null,
    speedEstimate: reasons.length === 0 ? rank.speedEstimate : null,
    supportsReasoning,
    vision: Boolean(input.mmproj),
    ...(input.alternatives ? { alternatives: input.alternatives } : {}),
    existingModelId: existing?.id ?? null,
  };
  return { inspection, definition: reasons.length === 0 ? definition : null };
}

// ---------------------------------------------------------------------------------------------
// Local files

export class CustomModelError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

async function inspectLocalFile(filePath: string, hardware: HardwareProfile, existing: readonly ModelDefinition[]): Promise<Prepared & { sourcePath: string }> {
  if (typeof filePath !== "string" || !path.isAbsolute(filePath) || filePath.includes("\0")) {
    throw new CustomModelError("Choose a model file on this computer.");
  }
  const sourcePath = path.resolve(filePath);
  if (!/\.gguf$/i.test(sourcePath)) throw new CustomModelError("Cloudless runs GGUF models. Choose a file that ends in .gguf.");
  let info;
  try {
    info = await stat(sourcePath);
  } catch {
    throw new CustomModelError("Cloudless can't find that file. It may have been moved or deleted.");
  }
  if (!info.isFile()) throw new CustomModelError("That isn't a file. Choose a .gguf model file.");
  if (info.size < 1024 * 1024) throw new CustomModelError("That file is too small to be a model.");
  const { source, close } = await fileByteSource(sourcePath);
  let meta: GgufMetadata;
  const fingerprint = createHash("sha256");
  try {
    meta = await readGgufMetadata(source);
    // Bound local inspection I/O to three small samples, including the weight data.
    const length = 64 * 1024;
    for (const offset of [0, Math.floor((info.size - length) / 2), info.size - length]) {
      const bytes = await source(offset, length);
      if (bytes.length !== length) throw new CustomModelError("The file changed while Cloudless was reading it. Try again.");
      fingerprint.update(bytes);
    }
  } catch (error) {
    throw new CustomModelError(error instanceof GgufError || error instanceof CustomModelError ? error.message : "Cloudless couldn't read that file.");
  } finally {
    await close().catch(() => undefined);
  }
  const fileName = path.basename(sourcePath);
  const key = `file:${fileName}:${info.size}:${fingerprint.digest("hex")}`;
  const id = `${USER_MODEL_ID_PREFIX}${slug(plainName(meta, fileName)).slice(0, 40)}-${shortHash(key)}`;
  const prepared = buildPrepared({
    source: "user-file",
    id,
    meta,
    fileName,
    localFile: `${id}.gguf`,
    sizeBytes: info.size,
    hardware,
    existing,
  });
  return { ...prepared, sourcePath };
}

// ---------------------------------------------------------------------------------------------
// Hugging Face links

export interface HuggingFaceLink {
  repo: string;
  revision: string | null;
  file: string | null;
  folder?: string;
}

/** Reads `owner/repo`, or a huggingface.co link to a repo, a folder, or one file. Null when it isn't one. */
export function parseHuggingFaceLink(input: string): HuggingFaceLink | null {
  const text = input.trim();
  if (!text || text.length > 600) return null;
  if (HF_REPO_RE.test(text)) return { repo: text, revision: null, file: null };
  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase();
  if (host !== "huggingface.co" && host !== "www.huggingface.co" && host !== "hf.co") return null;
  const parts = url.pathname.split("/").filter(Boolean).map((part) => decodeURIComponent(part));
  if (parts[0] === "models") parts.shift();
  if (parts.length < 2) return null;
  const repo = `${parts[0]}/${parts[1]}`;
  if (!HF_REPO_RE.test(repo)) return null;
  const kind = parts[2];
  if (!kind) return { repo, revision: null, file: null };
  if (kind !== "blob" && kind !== "resolve" && kind !== "tree") return { repo, revision: null, file: null };
  const revision = parts[3] ?? null;
  if (revision !== null && !HF_REVISION_RE.test(revision)) return null;
  if (parts.some((part) => part === "." || part === ".." || part.includes("/") || part.includes("\\"))) return null;
  const rest = parts.slice(4).join("/");
  if (kind === "tree") return { repo, revision, file: null, ...(rest ? { folder: rest } : {}) };
  const file = rest && /\.gguf$/i.test(rest) ? rest : null;
  if (file && !SAFE_REPO_PATH_RE.test(file)) return null;
  return { repo, revision, file };
}

interface RepoFile {
  path: string;
  size: number;
  sha256: string;
}

async function hfJson(url: string, fetchImpl: typeof fetch, signal?: AbortSignal): Promise<{ body: unknown; next: string | null }> {
  let response: Response;
  try {
    response = await fetchImpl(url, { headers: { Accept: "application/json" }, ...(signal ? { signal } : {}) });
  } catch {
    throw new CustomModelError("Cloudless couldn't reach Hugging Face. Check your internet connection.", 502);
  }
  if (response.status === 401 || response.status === 403 || response.status === 404) {
    await response.body?.cancel().catch(() => undefined);
    throw new CustomModelError("Hugging Face doesn't have a public model at that link. It may be private, gated, or misspelled.", 404);
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new CustomModelError(`Hugging Face replied ${response.status}. Try again in a moment.`, 502);
  }
  const link = response.headers.get("link") ?? "";
  const next = /<([^>]+)>;\s*rel="next"/.exec(link)?.[1] ?? null;
  return { body: await response.json(), next: next && next.startsWith(`${HF_ORIGIN}/api/`) ? next : null };
}

async function listRepoFiles({ repo, folder }: HuggingFaceLink, revision: string, fetchImpl: typeof fetch, signal?: AbortSignal): Promise<RepoFile[]> {
  const files: RepoFile[] = [];
  const prefix = folder ? `${folder}/` : "";
  const subtree = folder ? `/${encodeRepoPath(folder)}` : "";
  let url: string | null = `${HF_ORIGIN}/api/models/${repo}/tree/${revision}${subtree}?recursive=true`;
  for (let page = 0; url && page < 10; page += 1) {
    const { body, next }: Awaited<ReturnType<typeof hfJson>> = await hfJson(url, fetchImpl, signal).catch((error: unknown) => {
      if (folder && error instanceof CustomModelError && error.status === 404) {
        throw new CustomModelError("That folder isn't available at that version on Hugging Face.", 404);
      }
      throw error;
    });
    if (!Array.isArray(body)) throw new CustomModelError("Hugging Face sent a file list Cloudless didn't understand.", 502);
    for (const entry of body as Array<Record<string, unknown>>) {
      const filePath = typeof entry.path === "string" ? entry.path : "";
      const lfs = entry.lfs as Record<string, unknown> | undefined;
      const sha256 = typeof lfs?.oid === "string" ? lfs.oid.toLowerCase() : "";
      const size = typeof lfs?.size === "number" ? lfs.size : typeof entry.size === "number" ? entry.size : 0;
      if (entry.type !== "file" || !filePath.startsWith(prefix) || !SAFE_REPO_PATH_RE.test(filePath) || !SHA256_RE.test(sha256) || !(size > 0)) continue;
      files.push({ path: filePath, size, sha256 });
    }
    url = next;
  }
  return files;
}

function encodeRepoPath(filePath: string): string {
  return filePath.split("/").map(encodeURIComponent).join("/");
}

function preferenceIndex(label: string): number {
  const index = QUANT_PREFERENCE.indexOf(label.toUpperCase());
  return index === -1 ? QUANT_PREFERENCE.length : index;
}

/** A conservative filename identity, ignoring separators, shard numbers, and weight precision. */
function projectorMatchKey(filePath: string, projector = false): string {
  let stem = path.posix.basename(filePath).replace(/\.gguf$/i, "").toLowerCase();
  if (projector) stem = stem.replace(/(^|[-_.])mmproj(?=$|[-_.])/, "$1").replace(/[-_.]+$/, "");
  else stem = stem.replace(/-\d{5}-of-\d{5}$/, "");
  const quant = quantizationLabel({ quantizationType: null }, stem).toLowerCase();
  if (quant !== "gguf") {
    if (stem === quant) stem = "";
    else if (["-", "_", "."].some((sep) => stem.endsWith(sep + quant))) stem = stem.slice(0, -quant.length - 1);
  }
  return stem.split(/[-_.]+/).filter(Boolean).join("-");
}

/** The model a repo holds, without its owner or a -GGUF ending: "unsloth/Qwen4-35B-A3B-GGUF" gives "qwen4-35b-a3b". */
function repoModelName(repo: string): string {
  return (repo.split("/")[1] ?? "").toLowerCase().replace(/[-_.]gguf$/, "");
}

/** A model Cloudless already lists from another copy of the same repo, if any. */
function catalogModelForRepo(repo: string): ModelDefinition | undefined {
  const name = repoModelName(repo);
  return name ? getActiveCatalog().find((model) => repoModelName(model.hfRepo) === name) : undefined;
}

function pickProjector(chosen: RepoFile, files: readonly RepoFile[]): RepoFile | null {
  const siblings = files.filter((file) => path.posix.dirname(file.path) === path.posix.dirname(chosen.path));
  const projectors = siblings.filter((file) => PROJECTOR_FILE_RE.test(file.path));
  const modelKey = projectorMatchKey(chosen.path);
  if (!modelKey) return null;

  const namedMatches = projectors.filter((file) => projectorMatchKey(file.path, true) === modelKey);
  if (namedMatches.length > 0) return namedMatches.length === 1 ? namedMatches[0]! : null;

  // A generic mmproj has no identity to match. Only use it when the folder has
  // one model identity (possibly several quantizations) and one generic candidate.
  if (siblings.some((file) => !PROJECTOR_FILE_RE.test(file.path) && projectorMatchKey(file.path) !== modelKey)) return null;
  const generic = projectors.filter((file) => projectorMatchKey(file.path, true) === "");
  return generic.length === 1 ? generic[0]! : null;
}

function licenseFromTags(repo: string, tags: unknown): ModelLicense | undefined {
  if (!Array.isArray(tags)) return undefined;
  const tag = tags.find((value): value is string => typeof value === "string" && value.startsWith("license:"));
  if (!tag) return undefined;
  const name = tag.slice("license:".length).slice(0, 40);
  return name ? { name, url: `${HF_ORIGIN}/${repo}` } : undefined;
}

async function inspectHuggingFaceLink(
  input: string,
  hardware: HardwareProfile,
  existing: readonly ModelDefinition[],
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<Prepared> {
  const link = parseHuggingFaceLink(input);
  if (!link) throw new CustomModelError("Paste a Hugging Face link, like huggingface.co/owner/model-GGUF, or owner/model-GGUF.");
  const infoUrl = link.revision
    ? `${HF_ORIGIN}/api/models/${link.repo}/revision/${encodeURIComponent(link.revision)}`
    : `${HF_ORIGIN}/api/models/${link.repo}`;
  const { body: infoBody } = await hfJson(infoUrl, fetchImpl, signal);
  const info = (infoBody ?? {}) as Record<string, unknown>;
  const revision = typeof info.sha === "string" ? info.sha.toLowerCase() : "";
  if (!SHA1_RE.test(revision)) throw new CustomModelError("Hugging Face didn't say which version of the model to use.", 502);
  if (info.gated && info.gated !== false) {
    throw new CustomModelError("This model asks you to accept its terms on Hugging Face first, which Cloudless can't do for you. Try a GGUF copy from another publisher.");
  }
  const files = await listRepoFiles(link, revision, fetchImpl, signal);
  const ggufFiles = files.filter((file) => !PROJECTOR_FILE_RE.test(file.path));
  if (ggufFiles.length === 0) {
    throw new CustomModelError(link.folder
      ? "That folder has no GGUF model files. Choose a folder containing a .gguf model or paste a direct file link."
      : "That repo has no GGUF model files. Look for a version of the model whose name ends in -GGUF.");
  }
  const singleFiles = ggufFiles.filter((file) => !SPLIT_FILE_RE.test(file.path) && !isHelperModelFile(file.path));
  const usableGB = hardware.totalMemoryGB * USABLE_MEMORY_SHARE;
  const roughlyFits = (file: RepoFile) => file.size / GiB + RUNTIME_OVERHEAD_GB + 0.5 <= usableGB;

  let chosen: RepoFile | undefined;
  const extraReasons: string[] = [];
  if (link.file) {
    chosen = files.find((file) => file.path === link.file);
    if (!chosen) throw new CustomModelError("That file isn't in the repo at that version.");
  } else {
    const ordered = [...singleFiles].sort(
      (a, b) =>
        preferenceIndex(quantizationLabel({ quantizationType: null }, path.basename(a.path))) -
          preferenceIndex(quantizationLabel({ quantizationType: null }, path.basename(b.path))) || b.size - a.size,
    );
    chosen = ordered.find(roughlyFits) ?? [...singleFiles].sort((a, b) => a.size - b.size)[0];
    if (!chosen) {
      const where = link.folder ? "folder" : "repo";
      if (ggufFiles.every((file) => isHelperModelFile(file.path))) {
        throw new CustomModelError(`That ${where} only has helper files that make another model reply faster, not a model you can chat with. Link the main model's GGUF repo instead.`);
      }
      const listed = catalogModelForRepo(link.repo);
      throw new CustomModelError(
        `Every version in that ${where} is split into several files. Cloudless needs a single-file version.` +
          (listed ? ` Cloudless already lists ${listed.displayName}: download it under More models.` : ""),
      );
    }
  }
  if (SPLIT_FILE_RE.test(chosen.path)) {
    extraReasons.push("This file is one piece of a model split into several files. Cloudless needs a single-file version.");
  }

  const downloadUrl = `${HF_ORIGIN}/${link.repo}/resolve/${revision}/${encodeRepoPath(chosen.path)}`;
  let meta: GgufMetadata;
  try {
    meta = await readGgufMetadata(httpByteSource(downloadUrl, signal ? { signal } : {}, fetchImpl));
  } catch (error) {
    if (error instanceof GgufError) throw new CustomModelError(error.message);
    throw new CustomModelError("Cloudless couldn't read the model's details from Hugging Face. Check your internet connection.", 502);
  }
  const projector = pickProjector(chosen, files);
  const fileName = path.basename(chosen.path);
  const id = `${USER_MODEL_ID_PREFIX}${slug(plainName(meta, fileName)).slice(0, 40)}-${shortHash(`hf:${link.repo}:${chosen.path}:${chosen.sha256}`)}`;
  return buildPrepared({
    source: "user-link",
    id,
    meta,
    fileName,
    localFile: `${id}.gguf`,
    sizeBytes: chosen.size,
    hardware,
    repo: {
      name: link.repo,
      revision,
      downloadUrl,
      sha256: chosen.sha256,
      ...(licenseFromTags(link.repo, info.tags) ? { license: licenseFromTags(link.repo, info.tags)! } : {}),
    },
    ...(projector
      ? {
          mmproj: {
            hfFile: path.basename(projector.path),
            sizeBytes: projector.size,
            sha256: projector.sha256,
            downloadUrl: `${HF_ORIGIN}/${link.repo}/resolve/${revision}/${encodeRepoPath(projector.path)}`,
          },
        }
      : {}),
    alternatives: [...singleFiles]
      .sort((a, b) => a.size - b.size)
      .slice(0, 24)
      .map((file) => ({
        fileName: file.path,
        sizeBytes: file.size,
        quantization: quantizationLabel({ quantizationType: null }, path.basename(file.path)),
        fits: roughlyFits(file),
      })),
    extraReasons,
    existing,
  });
}

// ---------------------------------------------------------------------------------------------
// Registry

/** Checks a saved definition before trusting it: ids, file names and URLs must be ones Cloudless makes. */
export function isValidUserDefinition(value: unknown): value is ModelDefinition {
  const model = value as Partial<ModelDefinition> | null;
  if (!model || typeof model !== "object") return false;
  if (typeof model.id !== "string" || !isUserModelId(model.id) || !/^user-[a-z0-9-]{1,80}$/.test(model.id)) return false;
  if (model.source !== "user-file" && model.source !== "user-link") return false;
  if (typeof model.hfFile !== "string" || !USER_FILE_RE.test(model.hfFile) || model.hfFile !== `${model.id}.gguf`) return false;
  if (typeof model.displayName !== "string" || typeof model.shortName !== "string") return false;
  if (!(typeof model.sizeBytes === "number" && model.sizeBytes > 0)) return false;
  if (!(typeof model.contextLength === "number" && model.contextLength >= 512)) return false;
  if (typeof model.minRamGB !== "number" || typeof model.recommendedRamGB !== "number") return false;
  if (model.source === "user-file" && model.downloadUrl !== "") return false;
  if (model.source === "user-link") {
    if (typeof model.downloadUrl !== "string" || !model.downloadUrl.startsWith(`${HF_ORIGIN}/`)) return false;
    if (typeof model.sha256 !== "string" || !SHA256_RE.test(model.sha256)) return false;
    const projector = model.mmproj as Partial<NonNullable<ModelDefinition["mmproj"]>> | null | undefined;
    if (projector !== undefined && projector !== null) {
      if (typeof projector !== "object") return false;
      if (typeof projector.downloadUrl !== "string" || !projector.downloadUrl.startsWith(`${HF_ORIGIN}/`)) return false;
      if (typeof projector.sha256 !== "string" || !SHA256_RE.test(projector.sha256)) return false;
    }
  } else if (model.mmproj) {
    return false;
  }
  return true;
}

/** The saved list's entries, or null when the file is missing, unreadable or damaged. */
async function readRegistry(file: string): Promise<{ entries: unknown[] } | { missing: true } | null> {
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? { missing: true } : null;
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || !Array.isArray((parsed as { models?: unknown }).models)) return null;
    return { entries: (parsed as { models: unknown[] }).models };
  } catch {
    return null;
  }
}

/**
 * Reads the list of added models. Each save also writes a backup copy, so a list cut short by a
 * crash or otherwise damaged is read from the backup instead of coming back empty, which would let
 * the next add or remove overwrite it and forget every model the person added.
 */
export async function loadUserModels(dataDir: string): Promise<ModelDefinition[]> {
  const target = path.join(dataDir, REGISTRY_FILE);
  let saved = await readRegistry(target);
  if (saved && "missing" in saved) return [];
  if (!saved) {
    const backup = await readRegistry(`${target}${BACKUP_SUFFIX}`);
    if (backup && "entries" in backup) {
      console.error("Cloudless couldn't read its list of added models, so it used the backup copy.");
      saved = backup;
    } else {
      console.error("Cloudless couldn't read its list of added models.");
      return [];
    }
  }
  // One odd entry is skipped, never allowed to stop the server from starting.
  const models: ModelDefinition[] = [];
  for (const entry of saved.entries) {
    if (models.length >= MAX_USER_MODELS) break;
    try {
      if (!isValidUserDefinition(entry)) continue;
      // Always back to Custom with no ranking that lets Auto or setup pick it.
      models.push({ ...entry, family: "Custom" as const, ranking: { ...entry.ranking, quality: 50, activeParamsB: entry.ranking?.activeParamsB ?? 1, defaultEligible: false } });
    } catch {
      continue;
    }
  }
  return models;
}

/** Writes `content` to `target` in one step, flushed to disk before it replaces the old file. */
async function replaceFile(target: string, content: string): Promise<void> {
  const temp = `${target}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, content, { encoding: "utf8", flush: true });
    await rename(temp, target);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function saveUserModels(dataDir: string, models: readonly ModelDefinition[]): Promise<void> {
  const target = path.join(dataDir, REGISTRY_FILE);
  const content = `${JSON.stringify({ version: 1, models }, null, 2)}\n`;
  // Backup first: if a crash damages either file part way, the other still holds a whole list.
  await replaceFile(`${target}${BACKUP_SUFFIX}`, content);
  await replaceFile(target, content);
}

// ---------------------------------------------------------------------------------------------
// Service

export interface UserModelManagerHooks {
  syncCatalog(): Promise<void>;
  startDownload(modelId: string): Promise<unknown>;
  getModel(modelId: string): { status: string } | undefined;
}

// The active catalog is process-wide, so all service instances share the mutation queue.
let registryWrites = Promise.resolve();

export class UserModelService {
  private readonly busy = new Set<string>();

  constructor(
    private readonly options: {
      dataDir: string;
      modelsDir: string;
      hardware: HardwareProfile;
      manager: UserModelManagerHooks;
      storageManager?: Pick<IStorageManager, "ensureSpaceForDownload"> & Required<Pick<IStorageManager, "setReservationReconciler" | "releaseDownloadBytes">>;
      fetchImpl?: typeof fetch;
      /** For tests: stands in for fs.copyFile. */
      copyFileImpl?: (source: string, target: string, mode?: number) => Promise<void>;
      isNetworkAllowed?: () => boolean;
    },
  ) {}

  /** Loads saved models into the active catalog. Call before the model manager starts. */
  static async loadIntoCatalog(dataDir: string): Promise<number> {
    const models = await loadUserModels(dataDir);
    setUserModels(models);
    return models.length;
  }

  private async prepare(request: CustomModelRequest, signal?: AbortSignal): Promise<Prepared & { sourcePath?: string }> {
    const existing = getUserModels();
    if (typeof request.path === "string" && request.path) {
      return inspectLocalFile(request.path, this.options.hardware, existing);
    }
    if (typeof request.url === "string" && request.url) {
      if (this.options.isNetworkAllowed && !this.options.isNetworkAllowed()) {
        throw new CustomModelError("Web access is turned off in Settings, so Cloudless can't look at a link.");
      }
      return inspectHuggingFaceLink(request.url, this.options.hardware, existing, this.options.fetchImpl ?? fetch, signal);
    }
    throw new CustomModelError("Choose a model file or paste a Hugging Face link.");
  }

  async inspect(request: CustomModelRequest, signal?: AbortSignal): Promise<CustomModelInspection> {
    const prepared = await this.prepare(request, signal);
    const inspection = { ...prepared.inspection };
    if (inspection.source === "user-file" && inspection.existingModelId &&
      this.options.manager.getModel(inspection.existingModelId)?.status !== "installed") {
      // Keep registry identity in prepare/add, but let the import form offer recovery.
      inspection.existingModelId = null;
    }
    if (inspection.ok) {
      const freeBytes = await getFreeDiskBytes(this.options.modelsDir).catch(() => Number.POSITIVE_INFINITY);
      const needed = inspection.sizeBytes + (prepared.definition?.mmproj?.sizeBytes ?? 0);
      // A file copy on the same APFS volume is a clone and takes no space, so only links are refused here.
      if (inspection.source === "user-link" && freeBytes < needed + DISK_HEADROOM_BYTES) {
        inspection.notes = [...inspection.notes, `This needs about ${(needed / GiB).toFixed(1)} GB of free disk space. Cloudless will clear older models it can make room with, or stop and say so.`];
      }
    }
    return inspection;
  }

  /** Adds the model: copies the file into Cloudless's models folder, or registers the link and starts the download. */
  async add(request: CustomModelRequest, signal?: AbortSignal): Promise<{ modelId: string; inspection: CustomModelInspection }> {
    const prepared = await this.prepare(request, signal);
    const { inspection, definition } = prepared;
    if (!definition) throw new CustomModelError(inspection.reasons[0] ?? "This model can't run on this computer.");
    if (inspection.existingModelId) {
      const state = this.options.manager.getModel(inspection.existingModelId);
      if (state?.status === "installed") return { modelId: inspection.existingModelId, inspection };
    }
    if (this.busy.has(definition.id)) throw new CustomModelError("Cloudless is already adding this model.", 409);
    if (getUserModels().length >= MAX_USER_MODELS && !inspection.existingModelId) {
      throw new CustomModelError("You've added as many models as Cloudless keeps. Remove one first.");
    }
    this.busy.add(definition.id);
    try {
      if (definition.source === "user-file") {
        const sourcePath = prepared.sourcePath!;
        const storage = this.options.storageManager;
        const reservationId = `import:${randomUUID()}`;
        try {
          // A file already at its final path is already counted in storage usage.
          if (storage && path.resolve(sourcePath) !== path.resolve(this.options.modelsDir, definition.hfFile)) {
            const space = await storage.ensureSpaceForDownload(definition.sizeBytes, { reservationId, budgetOnly: true });
            if (!space.ok) {
              throw new CustomModelError(
                space.message?.replace(/^This download/, "This import") ?? "Not enough space to import this model. Raise your storage limit or remove a model in Settings > Storage.",
                507,
              );
            }
          }
          await this.copyIntoModels(sourcePath, definition, reservationId);
          await this.register(definition);
        } finally {
          storage?.releaseDownloadBytes(reservationId);
        }
      } else {
        await this.register(definition);
        await this.options.manager.startDownload(definition.id);
      }
      return { modelId: definition.id, inspection };
    } finally {
      this.busy.delete(definition.id);
    }
  }

  /** Forgets an added model after its files are deleted. Does nothing for catalog models. */
  async forget(modelId: string): Promise<void> {
    if (!isUserModelId(modelId)) return;
    await this.updateRegistry((models) => {
      const remaining = models.filter((model) => model.id !== modelId);
      return remaining.length === models.length ? models : remaining;
    });
  }

  private register(definition: ModelDefinition): Promise<void> {
    return this.updateRegistry((models) => [...models.filter((model) => model.id !== definition.id), definition]);
  }

  private updateRegistry(update: (models: readonly ModelDefinition[]) => readonly ModelDefinition[]): Promise<void> {
    const run = registryWrites.then(async () => {
      const current = getUserModels();
      const next = update(current);
      if (next === current) return;
      await mkdir(this.options.dataDir, { recursive: true });
      await saveUserModels(this.options.dataDir, next);
      setUserModels(next);
      await this.options.manager.syncCatalog();
    });
    registryWrites = run.catch(() => undefined);
    return run;
  }

  /**
   * Copies a picked file into the models folder under a Cloudless-made name. On APFS the copy is a
   * clone: instant, and no extra disk space until one side changes. Elsewhere it is a full copy,
   * so free space is checked first. Never points Cloudless at a file outside its own folder.
   */
  private async copyIntoModels(sourcePath: string, definition: ModelDefinition, reservationId: string): Promise<void> {
    const modelsDir = path.resolve(this.options.modelsDir);
    const target = path.resolve(modelsDir, definition.hfFile);
    if (path.dirname(target) !== modelsDir) throw new CustomModelError("Cloudless couldn't make a safe file name for this model.");
    if (path.resolve(sourcePath) === target) return;
    await mkdir(modelsDir, { recursive: true });
    const temp = `${target}.${randomUUID()}.importing`;
    const copy = this.options.copyFileImpl ?? copyFile;
    let published = false;
    this.options.storageManager?.setReservationReconciler(reservationId, async () => {
      if (published) return 0;
      const bytes = await stat(temp).then((info) => info.size, (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return 0;
        throw error;
      });
      // A concurrent rename can make the temp path disappear during stat.
      return published ? 0 : Math.max(0, definition.sizeBytes - bytes);
    });
    activeModelImports.add(temp);
    try {
      try {
        await copy(sourcePath, temp, fsConstants.COPYFILE_FICLONE_FORCE);
      } catch {
        const freeBytes = await getFreeDiskBytes(modelsDir).catch(() => 0);
        if (freeBytes < definition.sizeBytes + DISK_HEADROOM_BYTES) {
          throw new CustomModelError(
            `There isn't enough free disk space to copy this model (${(definition.sizeBytes / GiB).toFixed(1)} GB). Free some space and try again.`,
            507,
          );
        }
        await copy(sourcePath, temp);
      }
      const copied = await stat(temp);
      if (copied.size !== definition.sizeBytes) throw new CustomModelError("The file changed while Cloudless was copying it. Try again.");
      await rename(temp, target);
      published = true;
    } catch (error) {
      await rm(temp, { force: true }).catch(() => undefined);
      if (error instanceof CustomModelError) throw error;
      throw new CustomModelError("Cloudless couldn't copy that file into its models folder.", 500);
    } finally {
      activeModelImports.delete(temp);
    }
  }
}
