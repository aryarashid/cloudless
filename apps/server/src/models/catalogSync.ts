import { EventEmitter } from "node:events";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type {
  CatalogStatus,
  ModelDefinition,
  ModelLicense,
  ModelMmprojDefinition,
  ModelRankingProfile,
  ModelRole,
} from "@cloudless/shared";
import { PINNED_LLAMA_BUILD } from "../runtime/llamaRuntime.js";
import {
  applyCatalogOverlay,
  BUNDLED_CATALOG_UPDATED_AT,
  getActiveCatalog,
  MLX_MODEL_BLOB_ETAGS,
  MLX_MODEL_BYTES,
  MLX_MODEL_FILES,
  MLX_MODEL_MAP,
  MLX_MODEL_REVISIONS,
  MLX_UNLOADABLE_MODEL_IDS,
  MODEL_CATALOG,
  type MlxModelSpec,
} from "./catalog.js";

/** Default remote catalog manifest, served from the website whenever main updates.
 * Releases before v2.7.4 fetch https://aryarashid.github.io/cloudless/catalog.json, which GitHub Pages keeps serving. */
export const DEFAULT_CATALOG_URL = "https://becloudless.app/catalog.json";
const CATALOG_CACHE_FILE = "catalog-cache.json";
const FETCH_TIMEOUT_MS = 15_000;
const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;
const USER_AGENT = "Cloudless/1.0 (catalog sync)";

const MODEL_ID_RE = /^[a-z0-9][a-z0-9._-]{1,63}$/;
const HF_REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SAFE_GGUF_FILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,180}\.gguf$/i;
const SAFE_RELATIVE_FILE_RE = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;
const SHA1_HEX_RE = /^[a-f0-9]{40}$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const BLOB_ETAG_RE = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;
const HTTPS_URL_RE = /^https:\/\/[^\s<>"']+$/;
const REPACK_LICENSE_RE = /huggingface\.co\/(unsloth|bartowski|mlx-community|lmstudio-community|leejet|Comfy-Org|ggerganov|ggml-org)\//i;
const VALID_ROLES = new Set<ModelRole>(["fast", "balanced", "smart"]);
const VALID_FAMILIES = new Set<ModelDefinition["family"]>([
  "Qwen",
  "Gemma",
  "OpenAI",
  "Inkling",
  "Mistral",
  "DeepSeek",
  "Llama",
  "GLM",
  "NVIDIA",
  "Phi",
  "Hermes",
  "Poolside",
  "MiniCPM",
  "Bonsai",
  "Mellum",
  "MiMo",
  "Ornith",
  "Flint",
  "Spark",
  "Muse",
]);
const ROLE_LABELS: Record<ModelRole, string> = {
  fast: "Fast",
  balanced: "Balanced",
  smart: "Smart",
};

export interface CatalogManifestV1 {
  schemaVersion: 1;
  updatedAt: string;
  models: ModelDefinition[];
  mlx: Record<string, MlxModelSpec>;
}

interface CatalogCacheFile {
  etag: string | null;
  lastCheckedAt: number | null;
  manifest: CatalogManifestV1;
}

export interface ParsedCatalogManifest {
  updatedAt: string;
  models: ModelDefinition[];
  mlx: Record<string, MlxModelSpec>;
  skippedCount: number;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function nonEmptyString(value: unknown, maxLen: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= maxLen ? trimmed : null;
}

function positiveNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

function positiveSafeInt(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

function parseLicense(value: unknown): ModelLicense | null {
  const rec = asRecord(value);
  if (!rec) return null;
  const name = nonEmptyString(rec.name, 80);
  const url = nonEmptyString(rec.url, 300);
  if (!name || !url || !HTTPS_URL_RE.test(url) || REPACK_LICENSE_RE.test(url)) return null;
  const notice = rec.notice === undefined ? undefined : nonEmptyString(rec.notice, 200);
  if (rec.notice !== undefined && !notice) return null;
  return notice ? { name, url, notice } : { name, url };
}

function parseMmproj(value: unknown, hfRepo: string, hfRevision: string): ModelMmprojDefinition | null {
  const rec = asRecord(value);
  if (!rec) return null;
  const hfFile = nonEmptyString(rec.hfFile, 200);
  const sizeBytes = positiveSafeInt(rec.sizeBytes);
  const sha256 = typeof rec.sha256 === "string" ? rec.sha256.toLowerCase() : "";
  if (!hfFile || !SAFE_GGUF_FILE_RE.test(hfFile) || !sizeBytes || !SHA256_HEX_RE.test(sha256)) return null;
  const expectedUrl = `https://huggingface.co/${hfRepo}/resolve/${hfRevision}/${hfFile}`;
  if (rec.downloadUrl !== undefined && rec.downloadUrl !== expectedUrl) return null;
  return { hfFile, sizeBytes, sha256, downloadUrl: expectedUrl };
}

function parseRanking(value: unknown): ModelRankingProfile | undefined | null {
  if (value === undefined) return undefined;
  const rec = asRecord(value);
  if (!rec) return null;
  const quality = positiveNumber(rec.quality);
  const activeParamsB = positiveNumber(rec.activeParamsB);
  if (!quality || quality > 100 || !activeParamsB || activeParamsB > 2000) return null;
  const coding = rec.coding === undefined ? undefined : positiveNumber(rec.coding);
  if (rec.coding !== undefined && (!coding || coding > 100)) return null;
  const reasoning = rec.reasoning === undefined ? undefined : positiveNumber(rec.reasoning);
  if (rec.reasoning !== undefined && (!reasoning || reasoning > 100)) return null;
  const releasedAt = rec.releasedAt === undefined ? undefined : nonEmptyString(rec.releasedAt, 32);
  if (rec.releasedAt !== undefined && (!releasedAt || !/^\d{4}-\d{2}-\d{2}/.test(releasedAt))) return null;
  const minLlamaBuild = rec.minLlamaBuild === undefined ? undefined : positiveSafeInt(rec.minLlamaBuild);
  if (rec.minLlamaBuild !== undefined && !minLlamaBuild) return null;
  const defaultEligible = rec.defaultEligible === undefined ? undefined : typeof rec.defaultEligible === "boolean" ? rec.defaultEligible : null;
  if (defaultEligible === null) return null;
  return {
    quality,
    activeParamsB,
    ...(coding != null ? { coding } : {}),
    ...(reasoning != null ? { reasoning } : {}),
    ...(releasedAt != null ? { releasedAt } : {}),
    ...(minLlamaBuild != null ? { minLlamaBuild } : {}),
    ...(defaultEligible !== undefined ? { defaultEligible } : {}),
  };
}

function parseModelEntry(raw: unknown, currentLlamaBuild: number): ModelDefinition | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const id = typeof rec.id === "string" ? rec.id : "";
  // "user-" ids belong to models the person added; the manifest may never use them.
  if (!MODEL_ID_RE.test(id) || id.startsWith("user-")) return null;
  const displayName = nonEmptyString(rec.displayName, 80);
  const shortName = nonEmptyString(rec.shortName, 40);
  const family = rec.family as ModelDefinition["family"];
  const role = rec.role as ModelRole;
  const tagline = nonEmptyString(rec.tagline, 64);
  const description = nonEmptyString(rec.description, 400);
  const parameterLabel = nonEmptyString(rec.parameterLabel, 40);
  const quantization = nonEmptyString(rec.quantization ?? "Q4_K_M", 32);
  const hfRepo = typeof rec.hfRepo === "string" ? rec.hfRepo : "";
  const hfFile = typeof rec.hfFile === "string" ? rec.hfFile : "";
  const hfRevision = typeof rec.hfRevision === "string" ? rec.hfRevision.toLowerCase() : "";
  const sha256 = typeof rec.sha256 === "string" ? rec.sha256.toLowerCase() : "";
  const sizeBytes = positiveSafeInt(rec.sizeBytes);
  const minRamGB = positiveNumber(rec.minRamGB);
  const recommendedRamGB = positiveNumber(rec.recommendedRamGB);
  const contextLength = positiveSafeInt(rec.contextLength);
  const supportsReasoning = typeof rec.supportsReasoning === "boolean" ? rec.supportsReasoning : null;
  if (
    !displayName ||
    !shortName ||
    !VALID_FAMILIES.has(family) ||
    !VALID_ROLES.has(role) ||
    !tagline ||
    !description ||
    !parameterLabel ||
    !quantization ||
    !HF_REPO_RE.test(hfRepo) ||
    !SAFE_GGUF_FILE_RE.test(hfFile) ||
    !SHA1_HEX_RE.test(hfRevision) ||
    !SHA256_HEX_RE.test(sha256) ||
    !sizeBytes ||
    !minRamGB ||
    !recommendedRamGB ||
    recommendedRamGB < minRamGB ||
    !contextLength ||
    contextLength < 2048 ||
    supportsReasoning === null
  ) {
    return null;
  }
  const expectedUrl = `https://huggingface.co/${hfRepo}/resolve/${hfRevision}/${hfFile}`;
  if (rec.downloadUrl !== undefined && rec.downloadUrl !== expectedUrl) return null;
  const license = parseLicense(rec.license);
  if (!license) return null;
  const specialty =
    rec.specialty === undefined
      ? undefined
      : rec.specialty === "coding" || rec.specialty === "reasoning"
        ? rec.specialty
        : null;
  if (specialty === null) return null;
  const mmproj = rec.mmproj === undefined ? undefined : parseMmproj(rec.mmproj, hfRepo, hfRevision);
  if (rec.mmproj !== undefined && !mmproj) return null;
  const ranking = parseRanking(rec.ranking);
  if (ranking === null) return null;
  // Skip models requiring a newer llama.cpp build than this version of Cloudless ships.
  if (ranking?.minLlamaBuild && ranking.minLlamaBuild > currentLlamaBuild) return null;

  return {
    id,
    displayName,
    shortName,
    family,
    role,
    roleLabel: ROLE_LABELS[role],
    ...(specialty ? { specialty } : {}),
    tagline,
    description,
    supportsReasoning,
    contextLength,
    parameterLabel,
    minRamGB,
    recommendedRamGB,
    sizeBytes,
    hfRepo,
    hfFile,
    hfRevision,
    sha256,
    downloadUrl: expectedUrl,
    quantization,
    ...(mmproj ? { mmproj } : {}),
    license,
    ...(ranking ? { ranking } : {}),
  };
}

function parseMlxEntry(raw: unknown): MlxModelSpec | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const repo = typeof rec.repo === "string" ? rec.repo : "";
  const revision = typeof rec.revision === "string" ? rec.revision.toLowerCase() : "";
  const bytes = positiveSafeInt(rec.bytes);
  if (!/^mlx-community\/[A-Za-z0-9_.-]+$/.test(repo) || !SHA1_HEX_RE.test(revision) || !bytes) return null;
  if (!Array.isArray(rec.files) || rec.files.length < 2 || rec.files.length > 256) return null;
  const files: string[] = [];
  for (const item of rec.files) {
    if (typeof item !== "string" || !SAFE_RELATIVE_FILE_RE.test(item) || item.includes("..")) return null;
    files.push(item);
  }
  if (!Array.isArray(rec.blobEtags) || rec.blobEtags.length !== files.length) return null;
  const blobEtags: string[] = [];
  for (const item of rec.blobEtags) {
    if (typeof item !== "string" || !BLOB_ETAG_RE.test(item.toLowerCase())) return null;
    blobEtags.push(item.toLowerCase());
  }
  const unloadable = rec.unloadable === true ? true : undefined;
  return { repo, revision, bytes, files, blobEtags, ...(unloadable ? { unloadable } : {}) };
}

/**
 * Strictly validates a remote or cached catalog manifest.
 * Rejects unpinned URLs, missing SHA-256 digests, missing publisher licenses,
 * and models requiring a newer llama.cpp build than `currentLlamaBuild`.
 */
export function parseCatalogManifest(
  raw: unknown,
  currentLlamaBuild: number = PINNED_LLAMA_BUILD,
): ParsedCatalogManifest | null {
  const rec = asRecord(raw);
  if (!rec || rec.schemaVersion !== 1) return null;
  const updatedAt = nonEmptyString(rec.updatedAt, 40);
  if (!updatedAt || !/^\d{4}-\d{2}-\d{2}/.test(updatedAt) || !Number.isFinite(Date.parse(updatedAt))) return null;
  if (!Array.isArray(rec.models) || rec.models.length === 0 || rec.models.length > 250) return null;

  const models: ModelDefinition[] = [];
  const seen = new Set<string>();
  let skippedCount = 0;
  for (const entry of rec.models) {
    const parsed = parseModelEntry(entry, currentLlamaBuild);
    if (!parsed || seen.has(parsed.id)) {
      skippedCount += 1;
      continue;
    }
    seen.add(parsed.id);
    models.push(parsed);
  }
  if (models.length === 0) return null;

  const mlx: Record<string, MlxModelSpec> = {};
  const rawMlx = asRecord(rec.mlx);
  if (rawMlx) {
    for (const [id, entry] of Object.entries(rawMlx)) {
      if (!seen.has(id)) continue;
      const parsed = parseMlxEntry(entry);
      if (parsed) mlx[id] = parsed;
    }
  }
  return { updatedAt, models, mlx, skippedCount };
}

/** Builds the canonical schema v1 manifest from the bundled catalog. */
export function buildBundledCatalogManifest(): CatalogManifestV1 {
  const mlx: Record<string, MlxModelSpec> = {};
  for (const id of Object.keys(MLX_MODEL_MAP)) {
    const repo = MLX_MODEL_MAP[id]!;
    const revision = MLX_MODEL_REVISIONS[id];
    const bytes = MLX_MODEL_BYTES[id];
    const files = MLX_MODEL_FILES[id];
    const blobEtags = MLX_MODEL_BLOB_ETAGS[id];
    if (!revision || !bytes || !files || !blobEtags) continue;
    mlx[id] = {
      repo,
      revision,
      bytes,
      files: [...files],
      blobEtags: [...blobEtags],
      ...(MLX_UNLOADABLE_MODEL_IDS.has(id) ? { unloadable: true } : {}),
    };
  }
  return {
    schemaVersion: 1,
    updatedAt: BUNDLED_CATALOG_UPDATED_AT,
    models: MODEL_CATALOG.map((m) => ({ ...m })),
    mlx,
  };
}

/** Compares ISO date/timestamp strings; true when `candidate` is strictly newer than or equal to `baseline`. */
function isAtLeastAsNew(candidate: string, baseline: string): boolean {
  const a = Date.parse(candidate);
  const b = Date.parse(baseline);
  return Number.isFinite(a) && Number.isFinite(b) && a >= b;
}

export interface CatalogSyncOptions {
  dataDir: string;
  /** False in strict offline mode: no remote HTTP request is ever made. */
  isNetworkAllowed?: () => boolean;
  /** Override manifest URL (defaults to CLOUDLESS_CATALOG_URL or the website manifest). */
  manifestUrl?: string | null;
  /** Override pinned llama.cpp build number for compatibility checks (tests). */
  currentLlamaBuild?: number;
  /** Optional custom fetch implementation (tests). */
  fetchImpl?: typeof fetch;
  /** Called whenever models are added, updated, or removed in the active catalog. */
  onCatalogChanged?: (info: { addedIds: string[]; updatedIds: string[]; removedIds: string[]; status: CatalogStatus }) => void;
}

export interface CatalogSyncRefreshOutcome {
  status: CatalogStatus;
  changed: boolean;
  addedIds: string[];
  updatedIds: string[];
  removedIds: string[];
}

/**
 * Keeps the local model catalog up to date safely:
 * - Loads any verified local cache on boot (offline-first).
 * - Optionally checks the pinned HTTPS catalog manifest in the background
 *   or on user request (strictly respecting `webAccessEnabled`).
 * - Validates every SHA-256 digest, Hugging Face commit SHA, publisher license,
 *   and llama.cpp compatibility before accepting any entry.
 */
export class CatalogSyncService extends EventEmitter {
  private readonly cachePath: string;
  private readonly isNetworkAllowed: () => boolean;
  private readonly manifestUrl: string | null;
  private readonly currentLlamaBuild: number;
  private readonly fetchImpl: typeof fetch;
  private readonly onCatalogChanged?: CatalogSyncOptions["onCatalogChanged"];
  private etag: string | null = null;
  private status: CatalogStatus;
  private inFlight: Promise<CatalogSyncRefreshOutcome> | null = null;
  private initialTimer: NodeJS.Timeout | null = null;
  private timer: NodeJS.Timeout | null = null;

  constructor(options: CatalogSyncOptions) {
    super();
    this.cachePath = path.join(options.dataDir, CATALOG_CACHE_FILE);
    this.isNetworkAllowed = options.isNetworkAllowed ?? (() => true);
    const envUrl = process.env.CLOUDLESS_CATALOG_URL?.trim();
    if (options.manifestUrl !== undefined) {
      this.manifestUrl = options.manifestUrl;
    } else if (envUrl === "off" || envUrl === "false" || envUrl === "0") {
      this.manifestUrl = null;
    } else if (
      envUrl &&
      (/^https:\/\//i.test(envUrl) || /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i.test(envUrl))
    ) {
      this.manifestUrl = envUrl;
    } else {
      this.manifestUrl = DEFAULT_CATALOG_URL;
    }
    this.currentLlamaBuild = options.currentLlamaBuild ?? PINNED_LLAMA_BUILD;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.onCatalogChanged = options.onCatalogChanged;
    this.status = {
      source: "bundled",
      updatedAt: BUNDLED_CATALOG_UPDATED_AT,
      lastCheckedAt: null,
      modelCount: getActiveCatalog().length,
      addedCount: Math.max(0, getActiveCatalog().length - MODEL_CATALOG.length),
      checking: false,
      error: null,
    };
  }

  getStatus(): CatalogStatus {
    return { ...this.status, modelCount: getActiveCatalog().length };
  }

  /** Loads any valid cached manifest from disk (no network). */
  async initialize(): Promise<CatalogStatus> {
    try {
      const raw = await readFile(this.cachePath, "utf8");
      if (raw.length > MAX_MANIFEST_BYTES * 2) return this.getStatus();
      const parsedFile = JSON.parse(raw) as Partial<CatalogCacheFile>;
      const parsed = parseCatalogManifest(parsedFile.manifest, this.currentLlamaBuild);
      if (parsed && isAtLeastAsNew(parsed.updatedAt, this.status.updatedAt ?? BUNDLED_CATALOG_UPDATED_AT)) {
        const { addedIds, updatedIds, removedIds } = applyCatalogOverlay(parsed.models, parsed.mlx);
        this.etag = typeof parsedFile.etag === "string" ? parsedFile.etag : null;
        this.updateStatus({
          source: "cached",
          updatedAt: parsed.updatedAt,
          lastCheckedAt: typeof parsedFile.lastCheckedAt === "number" ? parsedFile.lastCheckedAt : null,
          modelCount: getActiveCatalog().length,
          addedCount: Math.max(0, getActiveCatalog().length - MODEL_CATALOG.length),
          error: null,
        });
        if (addedIds.length > 0 || updatedIds.length > 0 || removedIds.length > 0) {
          this.onCatalogChanged?.({ addedIds, updatedIds, removedIds, status: this.getStatus() });
        }
      }
    } catch {
      // Missing or invalid cache: stay cleanly on the bundled catalog.
    }
    return this.getStatus();
  }

  /** Starts periodic background checks (never blocks boot, skips when offline). */
  startBackgroundSync(intervalMs = 12 * 60 * 60 * 1000): void {
    if (this.timer || !this.manifestUrl) return;
    // Run one quiet check after startup settles, then on interval.
    this.initialTimer = setTimeout(() => {
      this.initialTimer = null;
      if (this.isNetworkAllowed()) void this.refresh().catch(() => undefined);
    }, 8_000);
    this.initialTimer.unref();
    this.timer = setInterval(() => {
      if (this.isNetworkAllowed()) void this.refresh().catch(() => undefined);
    }, intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.initialTimer) {
      clearTimeout(this.initialTimer);
      this.initialTimer = null;
    }
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** Checks the remote catalog manifest once, validating and merging any verified additions. */
  refresh(): Promise<CatalogSyncRefreshOutcome> {
    if (this.inFlight) return this.inFlight;
    this.inFlight = this.runRefresh().finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  private async runRefresh(): Promise<CatalogSyncRefreshOutcome> {
    if (!this.manifestUrl) {
      return { status: this.getStatus(), changed: false, addedIds: [], updatedIds: [], removedIds: [] };
    }
    if (!this.isNetworkAllowed()) {
      return {
        status: this.getStatus(),
        changed: false,
        addedIds: [],
        updatedIds: [],
        removedIds: [],
      };
    }

    this.updateStatus({ checking: true, error: null });
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      const headers: Record<string, string> = {
        Accept: "application/json",
        "User-Agent": USER_AGENT,
      };
      if (this.etag) headers["If-None-Match"] = this.etag;
      const response = await this.fetchImpl(this.manifestUrl, {
        headers,
        redirect: "follow",
        signal: controller.signal,
      });
      const now = Date.now();
      if (response.status === 304) {
        this.updateStatus({ checking: false, lastCheckedAt: now, error: null });
        return { status: this.getStatus(), changed: false, addedIds: [], updatedIds: [], removedIds: [] };
      }
      if (!response.ok) {
        throw new Error(`Catalog check returned HTTP ${response.status}`);
      }
      const text = await response.text();
      if (Buffer.byteLength(text, "utf8") > MAX_MANIFEST_BYTES) {
        throw new Error("Catalog manifest exceeded the maximum allowed size");
      }
      let json: unknown;
      try {
        json = JSON.parse(text);
      } catch {
        throw new Error("Catalog manifest was not valid JSON");
      }
      const parsed = parseCatalogManifest(json, this.currentLlamaBuild);
      if (!parsed) {
        throw new Error("Catalog manifest did not pass verification");
      }
      if (!isAtLeastAsNew(parsed.updatedAt, this.status.updatedAt ?? BUNDLED_CATALOG_UPDATED_AT)) {
        this.updateStatus({ checking: false, lastCheckedAt: now, error: null });
        return { status: this.getStatus(), changed: false, addedIds: [], updatedIds: [], removedIds: [] };
      }

      const { addedIds, updatedIds, removedIds } = applyCatalogOverlay(parsed.models, parsed.mlx);
      const nextEtag = response.headers.get("etag")?.trim() || null;
      this.etag = nextEtag;
      await this.saveCache({
        etag: nextEtag,
        lastCheckedAt: now,
        manifest: {
          schemaVersion: 1,
          updatedAt: parsed.updatedAt,
          models: parsed.models,
          mlx: parsed.mlx,
        },
      });
      this.updateStatus({
        source: "remote",
        updatedAt: parsed.updatedAt,
        lastCheckedAt: now,
        modelCount: getActiveCatalog().length,
        addedCount: Math.max(0, getActiveCatalog().length - MODEL_CATALOG.length),
        checking: false,
        error: null,
      });
      const changed = addedIds.length > 0 || updatedIds.length > 0 || removedIds.length > 0;
      if (changed) {
        this.onCatalogChanged?.({ addedIds, updatedIds, removedIds, status: this.getStatus() });
      }
      return { status: this.getStatus(), changed, addedIds, updatedIds, removedIds };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.updateStatus({ checking: false, error: message });
      return { status: this.getStatus(), changed: false, addedIds: [], updatedIds: [], removedIds: [] };
    } finally {
      clearTimeout(timeout);
    }
  }

  private async saveCache(cache: CatalogCacheFile): Promise<void> {
    const tmp = `${this.cachePath}.tmp-${process.pid}-${Date.now()}`;
    try {
      await mkdir(path.dirname(this.cachePath), { recursive: true });
      await writeFile(tmp, JSON.stringify(cache, null, 2), "utf8");
      await rename(tmp, this.cachePath);
    } catch {
      await rm(tmp, { force: true }).catch(() => undefined);
    }
  }

  private updateStatus(patch: Partial<CatalogStatus>): void {
    this.status = { ...this.status, ...patch };
    this.emit("catalog_update", this.getStatus());
  }
}
