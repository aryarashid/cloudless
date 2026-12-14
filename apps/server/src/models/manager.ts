import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { createReadStream, createWriteStream, rmSync } from "node:fs";
import { mkdir, open, readdir, readFile, rename, rm, stat, truncate, writeFile, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import type { HardwareProfile, ModelDefinition, ModelMachineRank, ModelRole, ModelState } from "@cloudless/shared";
import { formatBytes } from "@cloudless/shared";
import type { CloudlessPaths, IModelManager, IStorageManager } from "../engineTypes.js";
import { getFreeDiskBytes } from "../hardware/profiler.js";
import {
  getActiveCatalog,
  getBundledModelDefinition,
  getMlxRepoForModel,
  getMmprojLocalFileName,
  getModelDefinition,
  rankActiveCatalogForHardware,
  recommendModelsForHardware,
} from "./catalog.js";
import { longContextPackRepos } from "./longContext.js";
import { pruneOrphanedMlxSharedBlobs } from "../storage/mlxCache.js";

const GB = 1024 ** 3;
const PROGRESS_THROTTLE_MS = 150;
const INSTALLED_MIN_RATIO = 0.9;
const DISK_SAFETY_BYTES = 512 * 1024 ** 2;
/** Always try at least this many times before giving up on a dropped connection. */
const MAX_NETWORK_RETRIES = 4;
/**
 * How long a download keeps retrying without receiving a single new byte. Long enough to ride out
 * a Wi-Fi reconnect after the computer wakes, a router restart, or a short outage, so a multi-hour
 * download does not end in an error because a few quick retries all landed while the network was down.
 */
const NETWORK_RETRY_WINDOW_MS = 10 * 60_000;
const MAX_RETRY_BACKOFF_MS = 30_000;
/** No bytes for this long (headers included) counts as a dropped connection. */
const STALL_TIMEOUT_MS = 45_000;
const USER_AGENT = "Cloudless/1.0 (local model downloader)";
/**
 * Bundled models whose upstream artifact SHA changed while keeping the same `hfFile`.
 * A legacy `.part` file without a `.part.json` sidecar from an earlier version must be
 * discarded instead of spliced with the new artifact.
 */
const LEGACY_PART_SHA_CHANGED = new Set<string>(["qwen4-35b-a3b"]);
const INSTALLED_ARTIFACTS_FILE = "installed-artifacts.json";

interface InstalledArtifactIdentity {
  hfRepo: string;
  hfRevision?: string;
  hfFile: string;
  downloadUrl: string;
  sha256?: string;
  sizeBytes: number;
  mmproj?: NonNullable<ModelDefinition["mmproj"]>;
}

function isSafeArtifactFileName(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 255 &&
    path.basename(value) === value &&
    !value.includes("/") &&
    !value.includes("\\") &&
    value !== "." &&
    value !== ".." &&
    !/[\x00-\x1f\x7f]/.test(value)
  );
}

function parseInstalledArtifactIdentity(raw: unknown): InstalledArtifactIdentity | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  if (
    typeof rec.hfRepo !== "string" || !rec.hfRepo ||
    (rec.hfRevision !== undefined && typeof rec.hfRevision !== "string") ||
    !isSafeArtifactFileName(rec.hfFile) ||
    typeof rec.downloadUrl !== "string" || !rec.downloadUrl ||
    typeof rec.sizeBytes !== "number" || !Number.isFinite(rec.sizeBytes) || rec.sizeBytes <= 0
  ) {
    return null;
  }
  let mmproj: NonNullable<ModelDefinition["mmproj"]> | undefined;
  if (rec.mmproj && typeof rec.mmproj === "object" && !Array.isArray(rec.mmproj)) {
    const m = rec.mmproj as Record<string, unknown>;
    if (
      isSafeArtifactFileName(m.hfFile) &&
      typeof m.downloadUrl === "string" && m.downloadUrl &&
      typeof m.sha256 === "string" && m.sha256 &&
      typeof m.sizeBytes === "number" && Number.isFinite(m.sizeBytes) && m.sizeBytes > 0
    ) {
      mmproj = {
        hfFile: m.hfFile,
        downloadUrl: m.downloadUrl,
        sha256: m.sha256,
        sizeBytes: m.sizeBytes,
      };
    }
  }
  return {
    hfRepo: rec.hfRepo,
    ...(typeof rec.hfRevision === "string" && rec.hfRevision ? { hfRevision: rec.hfRevision } : {}),
    hfFile: rec.hfFile,
    downloadUrl: rec.downloadUrl,
    ...(typeof rec.sha256 === "string" && rec.sha256 ? { sha256: rec.sha256 } : {}),
    sizeBytes: rec.sizeBytes,
    ...(mmproj ? { mmproj } : {}),
  };
}

async function readInstalledArtifacts(filePath: string): Promise<Record<string, InstalledArtifactIdentity>> {
  try {
    const parsed = JSON.parse(await readFile(filePath, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, InstalledArtifactIdentity> = {};
    for (const [id, entry] of Object.entries(parsed as Record<string, unknown>)) {
      if (!id || id === "__proto__" || id === "constructor" || id === "prototype") continue;
      const valid = parseInstalledArtifactIdentity(entry);
      if (valid) out[id] = valid;
    }
    return out;
  } catch {
    return {};
  }
}

async function writeInstalledArtifacts(
  filePath: string,
  records: Readonly<Record<string, InstalledArtifactIdentity>>,
): Promise<void> {
  const dir = path.dirname(filePath);
  await mkdir(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmpPath, JSON.stringify(records, null, 2), "utf8");
    await rename(tmpPath, filePath);
  } catch {
    await rm(tmpPath, { force: true }).catch(() => undefined);
  }
}

function artifactIdentityFromDefinition(definition: ModelDefinition): InstalledArtifactIdentity {
  return {
    hfRepo: definition.hfRepo,
    ...(definition.hfRevision ? { hfRevision: definition.hfRevision } : {}),
    hfFile: definition.hfFile,
    downloadUrl: definition.downloadUrl,
    ...(definition.sha256 ? { sha256: definition.sha256 } : {}),
    sizeBytes: definition.sizeBytes,
    ...(definition.mmproj ? { mmproj: { ...definition.mmproj } } : {}),
  };
}

function sameArtifactIdentity(
  a: InstalledArtifactIdentity | undefined,
  b: InstalledArtifactIdentity,
): boolean {
  if (!a) return false;
  if (
    a.hfRepo !== b.hfRepo ||
    (a.hfRevision ?? "") !== (b.hfRevision ?? "") ||
    a.hfFile !== b.hfFile ||
    a.downloadUrl !== b.downloadUrl ||
    (a.sha256 ?? "") !== (b.sha256 ?? "") ||
    a.sizeBytes !== b.sizeBytes
  ) {
    return false;
  }
  const am = a.mmproj;
  const bm = b.mmproj;
  if (!am && !bm) return true;
  if (!am || !bm) return false;
  return (
    am.hfFile === bm.hfFile &&
    am.downloadUrl === bm.downloadUrl &&
    am.sha256 === bm.sha256 &&
    am.sizeBytes === bm.sizeBytes
  );
}

interface PartSidecarMeta {
  downloadUrl: string;
  sha256?: string;
  sizeBytes: number;
}

function partMetaPath(partPath: string): string {
  return `${partPath}.json`;
}

async function readPartMeta(partPath: string): Promise<PartSidecarMeta | null> {
  try {
    const raw = JSON.parse(await readFile(partMetaPath(partPath), "utf8")) as Partial<PartSidecarMeta>;
    if (typeof raw?.downloadUrl === "string" && typeof raw.sizeBytes === "number" && Number.isFinite(raw.sizeBytes)) {
      return {
        downloadUrl: raw.downloadUrl,
        ...(typeof raw.sha256 === "string" ? { sha256: raw.sha256.toLowerCase() } : {}),
        sizeBytes: raw.sizeBytes,
      };
    }
    return null;
  } catch {
    return null;
  }
}

async function writePartMeta(partPath: string, meta: PartSidecarMeta): Promise<void> {
  const payload: PartSidecarMeta = {
    downloadUrl: meta.downloadUrl,
    ...(meta.sha256 ? { sha256: meta.sha256.toLowerCase() } : {}),
    sizeBytes: meta.sizeBytes,
  };
  await writeFile(partMetaPath(partPath), JSON.stringify(payload), "utf8").catch(() => undefined);
}

function matchesPartMeta(
  meta: PartSidecarMeta | null,
  expected: PartSidecarMeta,
  modelId: string,
): boolean {
  if (!meta) {
    // Keep pre-sidecar paused downloads unless this model's artifact hash changed under the same filename.
    return !LEGACY_PART_SHA_CHANGED.has(modelId);
  }
  if (meta.downloadUrl !== expected.downloadUrl) return false;
  if (meta.sizeBytes !== expected.sizeBytes) return false;
  if (expected.sha256 && meta.sha256 && meta.sha256 !== expected.sha256.toLowerCase()) return false;
  return true;
}

async function removePartWithMeta(partPath: string): Promise<void> {
  await rm(partPath, { force: true }).catch(() => undefined);
  await rm(partMetaPath(partPath), { force: true }).catch(() => undefined);
}

type StopMode = "pause" | "cancel";

interface ActiveDownload {
  controller: AbortController;
  /** Why the download was aborted: pause keeps the `.part`, cancel deletes it. */
  stopMode: StopMode | null;
  /** Set when Download/Resume is pressed while a pause is still winding down. */
  restartAfter: boolean;
  /** False for setup's background downloads: they never remove a model to fit. */
  makeRoom: boolean;
  promise: Promise<void>;
}

class DownloadCancelled extends Error {
  constructor() {
    super("Download cancelled");
  }
}

class FatalDownloadError extends Error {}

class MissingArtifactError extends FatalDownloadError {
  constructor(readonly status: number) {
    super(`Download server replied ${status}`);
  }
}

class RetryAfterError extends Error {
  constructor(
    message: string,
    readonly retryAfterMs: number,
  ) {
    super(message);
  }
}

function parseRetryAfterMs(header: string | null): number | null {
  if (!header) return null;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (Number.isFinite(seconds) && seconds > 0) {
      return Math.min(30_000, Math.max(1_000, seconds * 1_000));
    }
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    const delta = dateMs - Date.now();
    if (delta > 0) return Math.min(30_000, Math.max(1_000, delta));
  }
  return null;
}

export class ModelBusyError extends Error {}

const GGUF_MAGIC = Buffer.from("GGUF", "ascii"); // 0x47 0x47 0x55 0x46

/**
 * True when the file is readable, at least 4 bytes long and starts with the
 * GGUF magic. Catches HTML error pages, captive-portal pages and empty or
 * foreign files saved under a model's name.
 */
export async function verifyGgufHeader(filePath: string): Promise<boolean> {
  let handle: FileHandle | undefined;
  try {
    handle = await open(filePath, "r");
    const header = Buffer.alloc(GGUF_MAGIC.length);
    const { bytesRead } = await handle.read(header, 0, header.length, 0);
    return bytesRead === GGUF_MAGIC.length && header.equals(GGUF_MAGIC);
  } catch {
    return false;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function fileSize(filePath: string): Promise<number> {
  try {
    const info = await stat(filePath);
    return info.isFile() ? info.size : 0;
  } catch {
    return 0;
  }
}

/** Download progress on one scale: 0..0.999 while partial, 1 only once complete. */
function partialProgress(bytes: number, total: number): number {
  if (!(total > 0) || !(bytes > 0)) return 0;
  return Math.min(bytes / total, 0.999);
}

function parseContentRange(header: string | null): { start: number | null; total: number | null } {
  const match = header ? /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(header.trim()) : null;
  if (!match) return { start: null, total: null };
  const start = Number(match[1]);
  const end = Number(match[2]);
  const total = match[3] === "*" ? null : Number(match[3]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start ||
    (total !== null && (!Number.isSafeInteger(total) || total <= end))) {
    return { start: null, total: null };
  }
  return { start, total };
}

function isAbortError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === "AbortError" || (error as { code?: string }).code === "ABORT_ERR")
  );
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new DownloadCancelled());
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DownloadCancelled());
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function waitUnlessAborted<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return work;
  if (signal.aborted) return Promise.reject(new DownloadCancelled());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new DownloadCancelled());
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(
      (result) => {
        signal.removeEventListener("abort", onAbort);
        resolve(result);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

interface ActiveMmprojDownload {
  controller: AbortController;
  promise: Promise<string | null>;
  waiters?: number;
  waiterKeeps?: Set<readonly string[]>;
}

export class ModelManager extends EventEmitter implements IModelManager {
  private readonly states = new Map<string, ModelState>();
  private ranks = new Map<string, ModelMachineRank>();
  private readonly downloads = new Map<string, ActiveDownload>();
  private readonly mmprojDownloads = new Map<string, ActiveMmprojDownload>();
  /** Bytes on disk so far for each projector download that is running. */
  private readonly mmprojReceived = new Map<string, number>();
  /** How many chat turns are about to use each model. Auto-clean leaves these alone. */
  private readonly turnHolds = new Map<string, number>();
  /** Models being deleted right now; nothing may start a projector download for them. */
  private readonly deleting = new Set<string>();
  private readonly lastEmit = new Map<string, number>();
  private initialized = false;
  private initPromise: Promise<void> | null = null;
  /** Free space plus our own model files, measured at the first scan. */
  private roomForModelsBytes: number | null = null;
  /** Where `lastUsedAt` comes from (the StorageManager), wired after construction. */
  private usageSource: { getLastUsedAt(modelId: string): number | null } | null = null;
  private storageManager: Pick<
    IStorageManager,
    "ensureSpaceForDownload" | "reserveDownloadBytes" | "releaseDownloadBytes"
  > | null = null;
  /** Optional hook to force-refresh the live catalog when a pinned HF URL returns 404/410. */
  private catalogRefresher: (() => Promise<unknown>) | null = null;
  /** Persisted on-disk artifact identities for installed catalog models so restarts preserve overlay versions. */
  private installedArtifacts: Record<string, InstalledArtifactIdentity> = {};
  private artifactPersistQueue: Promise<void> = Promise.resolve();

  private installedArtifactsPath(): string {
    return path.join(this.paths.dataDir, INSTALLED_ARTIFACTS_FILE);
  }

  private persistInstalledArtifacts(): Promise<void> {
    const snapshot = { ...this.installedArtifacts };
    const filePath = this.installedArtifactsPath();
    this.artifactPersistQueue = this.artifactPersistQueue
      .catch(() => undefined)
      .then(() => writeInstalledArtifacts(filePath, snapshot));
    return this.artifactPersistQueue;
  }

  private async recordInstalledArtifact(definition: ModelDefinition): Promise<void> {
    if (definition.source) return;
    const next = artifactIdentityFromDefinition(definition);
    const current = Object.hasOwn(this.installedArtifacts, definition.id)
      ? this.installedArtifacts[definition.id]
      : undefined;
    if (sameArtifactIdentity(current, next)) return;
    this.installedArtifacts[definition.id] = next;
    await this.persistInstalledArtifacts();
  }

  private async removeInstalledArtifact(modelId: string): Promise<void> {
    if (!Object.hasOwn(this.installedArtifacts, modelId)) return;
    delete this.installedArtifacts[modelId];
    await this.persistInstalledArtifacts();
  }

  setStorageManager(
    manager: Pick<IStorageManager, "ensureSpaceForDownload" | "reserveDownloadBytes" | "releaseDownloadBytes">,
  ): void {
    this.storageManager = manager;
  }

  setCatalogRefresher(refresher: (() => Promise<unknown>) | null): void {
    this.catalogRefresher = refresher;
  }

  /** Retry timing for dropped connections. Fields so tests can shorten them. */
  retryWindowMs = NETWORK_RETRY_WINDOW_MS;
  maxRetryBackoffMs = MAX_RETRY_BACKOFF_MS;

  constructor(
    private readonly paths: CloudlessPaths,
    private readonly hardware: HardwareProfile,
    /** The storage limit saved in Settings, in GB (0 is Automatic). Read when the recommendation is worked out. */
    private readonly getStorageBudgetGB: () => number = () => 0,
  ) {
    super();
    for (const definition of getActiveCatalog()) {
      this.states.set(definition.id, this.createInitialState(definition));
    }
    this.recomputeRanks();
  }

  private createInitialState(definition: ModelDefinition): ModelState {
    return {
      definition,
      recommended: false,
      recommendedRole: null,
      status: "not_installed",
      downloadedBytes: 0,
      totalBytes: definition.sizeBytes,
      progress: 0,
      speedBytesPerSec: 0,
      etaSeconds: null,
      error: null,
      isActive: false,
      isLoading: false,
      localPath: null,
      visionReady: false,
    };
  }

  private recomputeRanks(): void {
    const ranked = rankActiveCatalogForHardware(this.hardware);
    const next = new Map<string, ModelMachineRank>();
    for (const [id, baseRank] of ranked) {
      const state = this.states.get(id);
      const isRecommended = state?.recommended === true;
      const rank: ModelMachineRank =
        isRecommended && baseRank.fit === "great"
          ? { ...baseRank, fit: "best", fitLabel: "Top fit for this computer" }
          : baseRank;
      next.set(id, rank);
      if (state) state.rank = rank;
    }
    this.ranks = next;
  }

  private finalPath(definition: ModelDefinition): string {
    return path.join(this.paths.modelsDir, definition.hfFile);
  }

  private partPath(definition: ModelDefinition): string {
    return `${this.finalPath(definition)}.part`;
  }

  private mmprojFinalPath(definition: ModelDefinition): string | null {
    const fileName = getMmprojLocalFileName(definition);
    return fileName ? path.join(this.paths.modelsDir, fileName) : null;
  }

  private mmprojPartPath(definition: ModelDefinition): string | null {
    const finalPath = this.mmprojFinalPath(definition);
    return finalPath ? `${finalPath}.part` : null;
  }

  initialize(): Promise<void> {
    // Concurrent callers (boot plus a first startDownload) share one scan.
    this.initPromise ??= this.scanModelsDir().finally(() => {
      this.initPromise = null;
    });
    return this.initPromise;
  }

  private async scanModelsDir(): Promise<void> {
    await mkdir(this.paths.modelsDir, { recursive: true });
    this.installedArtifacts = await readInstalledArtifacts(this.installedArtifactsPath());
    let entries: string[] = [];
    try {
      entries = await readdir(this.paths.modelsDir);
    } catch {
      entries = [];
    }
    const present = new Set(entries);
    let bytesOnDisk = 0;
    let artifactsDirty = false;

    for (const state of this.states.values()) {
      let definition = state.definition;
      let finalPath = this.finalPath(definition);
      let partPath = this.partPath(definition);
      let finalBytes = present.has(definition.hfFile) ? await fileSize(finalPath) : 0;
      let partBytes = present.has(`${definition.hfFile}.part`) ? await fileSize(partPath) : 0;
      const persisted = Object.hasOwn(this.installedArtifacts, definition.id)
        ? this.installedArtifacts[definition.id]
        : undefined;
      const bundled = getBundledModelDefinition(definition.id);
      let restoredIdentity = false;

      // If a remote catalog refresh renamed or resized an installed model's artifact (either a
      // previously downloaded overlay version or a bundled version), preserve the valid file on
      // disk so restarts never orphan or delete working weights.
      if (!this.downloads.has(definition.id)) {
        const activeMatchesDisk =
          finalBytes >= definition.sizeBytes * INSTALLED_MIN_RATIO &&
          (await verifyGgufHeader(finalPath));
        // When the filename and size tie, the record describes the installed file.
        const persistedMatchesDisk =
          activeMatchesDisk &&
          persisted &&
          persisted.hfFile === definition.hfFile &&
          finalBytes >= persisted.sizeBytes * INSTALLED_MIN_RATIO &&
          (persisted.sizeBytes === definition.sizeBytes ||
            Math.abs(finalBytes - persisted.sizeBytes) < Math.abs(finalBytes - definition.sizeBytes));

        if (persistedMatchesDisk) {
          definition = {
            ...definition,
            hfRepo: persisted.hfRepo,
            hfRevision: persisted.hfRevision,
            hfFile: persisted.hfFile,
            downloadUrl: persisted.downloadUrl,
            sha256: persisted.sha256,
            sizeBytes: persisted.sizeBytes,
            mmproj: persisted.mmproj ? { ...persisted.mmproj } : undefined,
          };
          state.definition = definition;
          restoredIdentity = true;
        } else if (!activeMatchesDisk) {
          const candidates: InstalledArtifactIdentity[] = [];
          if (persisted) candidates.push(persisted);
          if (bundled) {
            candidates.push({
              hfRepo: bundled.hfRepo,
              hfRevision: bundled.hfRevision,
              hfFile: bundled.hfFile,
              downloadUrl: bundled.downloadUrl,
              sha256: bundled.sha256,
              sizeBytes: bundled.sizeBytes,
              ...(bundled.mmproj ? { mmproj: bundled.mmproj } : {}),
            });
          }
          for (const candidate of candidates) {
            if (candidate.hfFile === definition.hfFile && candidate.sizeBytes >= definition.sizeBytes) {
              continue;
            }
            if (!present.has(candidate.hfFile)) continue;
            const candidatePath = path.join(this.paths.modelsDir, candidate.hfFile);
            const candidateBytes = await fileSize(candidatePath);
            if (
              candidateBytes >= candidate.sizeBytes * INSTALLED_MIN_RATIO &&
              (await verifyGgufHeader(candidatePath))
            ) {
              definition = {
                ...definition,
                hfRepo: candidate.hfRepo,
                hfRevision: candidate.hfRevision,
                hfFile: candidate.hfFile,
                downloadUrl: candidate.downloadUrl,
                sha256: candidate.sha256,
                sizeBytes: candidate.sizeBytes,
                mmproj: candidate.mmproj ? { ...candidate.mmproj } : undefined,
              };
              state.definition = definition;
              restoredIdentity = true;
              finalPath = candidatePath;
              partPath = this.partPath(definition);
              finalBytes = candidateBytes;
              partBytes = 0;
              break;
            }
          }
        }
      }

      const mmprojName = getMmprojLocalFileName(definition);
      const mmprojPath = this.mmprojFinalPath(definition);
      let visionReady = false;
      if (!this.mmprojDownloads.has(definition.id)) {
        const mmprojBytes = mmprojName && mmprojPath && present.has(mmprojName) ? await fileSize(mmprojPath) : 0;
        // Projector sizes are pinned exactly, so anything else is a truncated or foreign file
        // unless it matches a previously installed overlay/bundled projector.
        if (
          definition.mmproj &&
          mmprojPath &&
          mmprojBytes === definition.mmproj.sizeBytes &&
          (await verifyGgufHeader(mmprojPath))
        ) {
          bytesOnDisk += mmprojBytes;
          visionReady = true;
        } else {
          const fallbackProjectors: NonNullable<ModelDefinition["mmproj"]>[] = [];
          // Restored weights already have their exact pairing, even if they have no projector.
          if (!restoredIdentity && persisted?.mmproj) fallbackProjectors.push(persisted.mmproj);
          if (!restoredIdentity && bundled?.mmproj) fallbackProjectors.push(bundled.mmproj);
          for (const fallback of fallbackProjectors) {
            const fallbackName = getMmprojLocalFileName({ id: definition.id, mmproj: fallback });
            if (!fallbackName || !present.has(fallbackName)) continue;
            const fallbackPath = path.join(this.paths.modelsDir, fallbackName);
            const fallbackBytes = await fileSize(fallbackPath);
            if (fallbackBytes === fallback.sizeBytes && (await verifyGgufHeader(fallbackPath))) {
              definition = { ...definition, mmproj: { ...fallback } };
              state.definition = definition;
              bytesOnDisk += fallbackBytes;
              visionReady = true;
              break;
            }
          }
          if (!visionReady && mmprojPath && mmprojBytes > 0) {
            await rm(mmprojPath, { force: true });
          }
        }
      }
      if (this.downloads.has(definition.id)) {
        bytesOnDisk += Math.max(finalBytes, partBytes);
        continue;
      }

      if (
        finalBytes >= definition.sizeBytes * INSTALLED_MIN_RATIO &&
        (await verifyGgufHeader(finalPath))
      ) {
        bytesOnDisk += finalBytes;
        Object.assign(state, {
          status: "installed",
          downloadedBytes: finalBytes,
          totalBytes: finalBytes,
          progress: 1,
          speedBytesPerSec: 0,
          etaSeconds: null,
          localPath: finalPath,
          visionReady,
          error: null,
        } satisfies Partial<ModelState>);
        if (!definition.source) {
          const nextIdentity = artifactIdentityFromDefinition(definition);
          if (!sameArtifactIdentity(this.installedArtifacts[definition.id], nextIdentity)) {
            this.installedArtifacts[definition.id] = nextIdentity;
            artifactsDirty = true;
          }
        }
        continue;
      }
      if (Object.hasOwn(this.installedArtifacts, definition.id)) {
        delete this.installedArtifacts[definition.id];
        artifactsDirty = true;
      }
      if (finalBytes > 0) {
        // Truncated, or not a GGUF at all (an HTML error page, say). Never load it.
        await rm(finalPath, { force: true });
      }
      if (partBytes > 0) {
        const meta = await readPartMeta(partPath);
        const compatible = matchesPartMeta(
          meta,
          { downloadUrl: definition.downloadUrl, sha256: definition.sha256, sizeBytes: definition.sizeBytes },
          definition.id,
        );
        if (!compatible || !(await verifyGgufHeader(partPath))) {
          // Resuming across a changed artifact or corrupted header would splice/append garbage. Start over.
          await removePartWithMeta(partPath);
          partBytes = 0;
        }
      }
      bytesOnDisk += partBytes;
      Object.assign(state, {
        status: "not_installed",
        downloadedBytes: partBytes,
        totalBytes: definition.sizeBytes,
        progress: partialProgress(partBytes, definition.sizeBytes),
        speedBytesPerSec: 0,
        etaSeconds: null,
        error: null,
        localPath: null,
        visionReady,
      } satisfies Partial<ModelState>);
    }

    if (artifactsDirty) {
      await this.persistInstalledArtifacts();
    }

    // Count bytes we already hold as available, so the recommendation does not
    // shrink once the trio has been downloaded. Measured once: our own downloads move
    // bytes from free space to ours, so the sum holds for the session. Adding today's
    // bytes to the free space read at start would count this session's downloads twice.
    this.roomForModelsBytes ??= this.hardware.freeDiskBytes + bytesOnDisk;
    this.applyRecommendation();

    this.initialized = true;
    this.emitAll();
  }

  /** Marks the recommended models. Returns whether any mark changed. */
  private applyRecommendation(): boolean {
    const roomBytes = this.roomForModelsBytes ?? this.hardware.freeDiskBytes;
    // Only recommend what the storage limit will let setup download. What is installed already stays recommended.
    const installedIds = new Set<string>();
    for (const state of this.states.values()) {
      if (state.status === "installed") installedIds.add(state.definition.id);
    }
    let budgetGB = 0;
    try {
      const saved = this.getStorageBudgetGB();
      if (Number.isFinite(saved) && saved > 0) budgetGB = saved;
    } catch {
      // Settings could not be read: use the Automatic limit.
    }
    const picks = recommendModelsForHardware(
      {
        ...this.hardware,
        freeDiskBytes: roomBytes,
        freeDiskGB: Math.round((roomBytes / GB) * 10) / 10,
      },
      installedIds,
      budgetGB,
    );
    const roleById = new Map<string, ModelRole>(picks.map((p) => [p.model.id, p.role]));
    let changed = false;
    for (const state of this.states.values()) {
      const role = roleById.get(state.definition.id) ?? null;
      if (state.recommendedRole !== role) changed = true;
      state.recommended = role !== null;
      state.recommendedRole = role;
    }
    this.recomputeRanks();
    return changed;
  }

  /**
   * Picks the recommended models again, for when the storage limit changes in Settings.
   * Setup reads the pick before each download, so it stops heading for models the new limit refuses.
   */
  refreshRecommendation(): void {
    if (!this.initialized) return;
    if (this.applyRecommendation()) this.emitAll();
  }

  /**
   * Reconciles `this.states` with the live active catalog after a catalog sync.
   * Never interrupts active downloads or loses installed state.
   */
  async syncCatalog(): Promise<void> {
    const catalog = getActiveCatalog();
    const activeIds = new Set(catalog.map((d) => d.id));
    const toScan: ModelState[] = [];
    let changed = false;
    for (const [id, state] of this.states) {
      if (!activeIds.has(id) && state.status === "not_installed" && !this.downloads.has(id) && !state.downloadedBytes) {
        this.states.delete(id);
        changed = true;
      }
    }
    for (const definition of catalog) {
      const existing = this.states.get(definition.id);
      if (!existing) {
        const fresh = this.createInitialState(definition);
        this.states.set(definition.id, fresh);
        toScan.push(fresh);
        changed = true;
      } else if (existing.definition !== definition && !this.downloads.has(definition.id)) {
        const hasLocalArtifact = existing.status === "installed" || existing.downloadedBytes > 0;
        if (hasLocalArtifact) {
          // Preserve on-disk artifact identity (filename, hash, size, projector) while allowing
          // non-artifact metadata such as ranking, tagline, and license to refresh cleanly.
          existing.definition = {
            ...definition,
            hfRepo: existing.definition.hfRepo,
            hfRevision: existing.definition.hfRevision,
            hfFile: existing.definition.hfFile,
            downloadUrl: existing.definition.downloadUrl,
            sha256: existing.definition.sha256,
            sizeBytes: existing.definition.sizeBytes,
            mmproj: existing.definition.mmproj,
          };
        } else {
          existing.definition = definition;
          existing.totalBytes = definition.sizeBytes;
          // Re-import can restore the file for an already registered model.
          if (definition.source === "user-file" && existing.status === "not_installed") {
            toScan.push(existing);
          }
        }
        changed = true;
      }
    }

    if (toScan.length > 0 && this.initialized) {
      let entries: string[] = [];
      try {
        entries = await readdir(this.paths.modelsDir);
      } catch {
        entries = [];
      }
      const present = new Set(entries);
      for (const state of toScan) {
        const { definition } = state;
        const finalPath = this.finalPath(definition);
        const finalBytes = present.has(definition.hfFile) ? await fileSize(finalPath) : 0;
        const mmprojName = getMmprojLocalFileName(definition);
        const mmprojPath = this.mmprojFinalPath(definition);
        let visionReady = false;
        if (definition.mmproj && mmprojName && mmprojPath && present.has(mmprojName)) {
          const mmprojBytes = await fileSize(mmprojPath);
          if (mmprojBytes === definition.mmproj.sizeBytes && (await verifyGgufHeader(mmprojPath))) {
            visionReady = true;
          }
        }
        if (
          finalBytes >= definition.sizeBytes * INSTALLED_MIN_RATIO &&
          (await verifyGgufHeader(finalPath))
        ) {
          Object.assign(state, {
            status: "installed",
            downloadedBytes: finalBytes,
            totalBytes: finalBytes,
            progress: 1,
            localPath: finalPath,
            visionReady,
            error: null,
          } satisfies Partial<ModelState>);
          await this.recordInstalledArtifact(definition);
        } else {
          state.visionReady = visionReady;
        }
      }
    }

    if (this.applyRecommendation()) changed = true;
    if (changed) this.emitAll();
  }

  /**
   * Models auto-clean must keep while `state` downloads: the model itself and whatever is in use.
   * Every other model can go, longest unused first, recommended or not.
   */
  private modelsKeptFor(state: ModelState): Set<string> {
    const kept = new Set<string>([state.definition.id]);
    for (const m of this.states.values()) {
      // A model added from a file can't be downloaded again, so auto-clean never removes it.
      if (m.isActive || m.isLoading || m.definition.source === "user-file") kept.add(m.definition.id);
    }
    return kept;
  }

  getHardware(): HardwareProfile {
    return this.hardware;
  }

  getCatalog(): ModelDefinition[] {
    return [...getActiveCatalog()];
  }

  setUsageSource(source: { getLastUsedAt(modelId: string): number | null } | null): void {
    this.usageSource = source;
  }

  private snapshot(state: ModelState): ModelState {
    const rank = this.ranks.get(state.definition.id) ?? state.rank;
    return {
      ...state,
      ...(rank ? { rank } : {}),
      lastUsedAt: this.usageSource?.getLastUsedAt(state.definition.id) ?? null,
    };
  }

  getModels(): ModelState[] {
    return [...this.states.values()].map((state) => this.snapshot(state));
  }

  getModel(modelId: string): ModelState | undefined {
    const state = this.states.get(modelId);
    return state ? this.snapshot(state) : undefined;
  }

  /** Recommended models in [fast, balanced, smart] order. */
  getRecommendedModels(): ModelState[] {
    const order: Record<ModelRole, number> = { fast: 0, balanced: 1, smart: 2 };
    return this.getModels()
      .filter((state) => state.recommended)
      .sort((a, b) => order[a.recommendedRole!] - order[b.recommendedRole!]);
  }

  getInstalledModels(): ModelState[] {
    return this.getModels().filter((state) => state.status === "installed");
  }

  /** Returns the verified local `--mmproj` path if already downloaded on disk, else null. */
  getMmprojPath(modelId: string): string | null {
    const state = this.states.get(modelId);
    if (!state?.definition.mmproj || !state.visionReady) return null;
    return this.mmprojFinalPath(state.definition);
  }

  /** Resolved `.part` file paths currently being written (weights + vision projectors). */
  getActivePartPaths(): ReadonlySet<string> {
    const active = new Set<string>();
    for (const modelId of this.downloads.keys()) {
      const state = this.states.get(modelId);
      if (state) active.add(path.resolve(this.partPath(state.definition)));
    }
    for (const modelId of this.mmprojDownloads.keys()) {
      const state = this.states.get(modelId);
      const part = state ? this.mmprojPartPath(state.definition) : null;
      if (part) active.add(path.resolve(part));
    }
    return active;
  }

  /**
   * Keeps `modelId` from auto-clean while a chat turn waits for and uses it. A turn can wait in line
   * for the engine before the model is loading, so `isLoading` does not cover it yet. Call the
   * returned function once when the turn ends.
   */
  holdForTurn(modelId: string): () => void {
    this.turnHolds.set(modelId, (this.turnHolds.get(modelId) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = (this.turnHolds.get(modelId) ?? 1) - 1;
      if (left > 0) this.turnHolds.set(modelId, left);
      else this.turnHolds.delete(modelId);
    };
  }

  /** Models a chat turn holds. Auto-clean leaves them alone; the person can still remove one. */
  getTurnHeldModelIds(): ReadonlySet<string> {
    return new Set(this.turnHolds.keys());
  }

  /** Model IDs with an active weight or vision-projector download that must not be evicted. */
  getBusyModelIds(): ReadonlySet<string> {
    const busy = new Set<string>([...this.downloads.keys(), ...this.mmprojDownloads.keys()]);
    for (const active of this.mmprojDownloads.values()) {
      if (!active.waiterKeeps) continue;
      for (const keepList of active.waiterKeeps) {
        for (const id of keepList) busy.add(id);
      }
    }
    return busy;
  }

  private mmprojKeptIds(active: ActiveMmprojDownload): string[] {
    if (!active.waiterKeeps) return [];
    const kept = new Set<string>();
    for (const keepList of active.waiterKeeps) {
      for (const id of keepList) kept.add(id);
    }
    return [...kept];
  }

  /** How far the projector download for a model has got. Null when none is running. */
  getMmprojDownload(modelId: string): { receivedBytes: number; totalBytes: number } | null {
    const totalBytes = this.states.get(modelId)?.definition.mmproj?.sizeBytes;
    if (!totalBytes || !this.mmprojDownloads.has(modelId)) return null;
    return { receivedBytes: Math.min(totalBytes, this.mmprojReceived.get(modelId) ?? 0), totalBytes };
  }

  /**
   * Ensures a multimodal model's verified `--mmproj` vision projector is downloaded
   * on disk. Safe to call concurrently (single-flight per model) and aborts cleanly.
   * Making room for it never removes a model named in `keep`.
   */
  async ensureMmproj(modelId: string, signal?: AbortSignal, keep: readonly string[] = []): Promise<string | null> {
    const state = this.states.get(modelId);
    if (!state?.definition.mmproj) return null;
    if (signal?.aborted) throw new DownloadCancelled();
    const mmproj = state.definition.mmproj;
    const finalPath = this.mmprojFinalPath(state.definition)!;

    const existingBytes = await fileSize(finalPath);
    const existingValid = existingBytes === mmproj.sizeBytes && (await verifyGgufHeader(finalPath));
    // Stop may have arrived while the file checks ran.
    if (signal?.aborted) throw new DownloadCancelled();
    if (this.deleting.has(modelId) || state.status !== "installed") {
      throw new Error(`${state.definition.displayName} was removed, so its vision support can't be set up.`);
    }
    if (existingValid) {
      if (!state.visionReady) this.update(state, { visionReady: true });
      return finalPath;
    }

    let inFlight = this.mmprojDownloads.get(modelId);
    if (inFlight?.controller.signal.aborted) {
      // The previous transfer was stopped and is still winding down. Wait it out so this caller
      // does not inherit a cancellation error it never asked for.
      await waitUnlessAborted(inFlight.promise.catch(() => undefined), signal);
      if (signal?.aborted) throw new DownloadCancelled();
      return this.ensureMmproj(modelId, signal, keep);
    }
    const waiterKeep = [...keep];
    if (!inFlight) {
      const controller = new AbortController();
      const created: ActiveMmprojDownload = {
        controller,
        promise: Promise.resolve(null),
        waiters: 0,
        waiterKeeps: new Set([waiterKeep]),
      };
      created.promise = this.runMmprojDownload(state, controller.signal, () => this.mmprojKeptIds(created)).finally(
        () => {
          if (this.mmprojDownloads.get(modelId) === created) {
            this.mmprojDownloads.delete(modelId);
            this.mmprojReceived.delete(modelId);
          }
        },
      );
      // Keep an unobserved failure from becoming an unhandled rejection; callers observe it below.
      created.promise.catch(() => undefined);
      this.mmprojDownloads.set(modelId, created);
      inFlight = created;
    }

    const active = inFlight;
    const keeps = (active.waiterKeeps ??= new Set());
    keeps.add(waiterKeep);
    active.waiters = (active.waiters ?? 0) + 1;
    try {
      return await waitUnlessAborted(active.promise, signal);
    } finally {
      keeps.delete(waiterKeep);
      active.waiters = Math.max(0, (active.waiters ?? 1) - 1);
      if (active.waiters <= 0 && signal?.aborted && this.mmprojDownloads.get(modelId) === active) {
        active.controller.abort();
      }
    }
  }

  /** Runs vision projector download with 404/410 catalog self-healing and transient retry backoff. */
  private async runMmprojDownload(
    state: ModelState,
    signal: AbortSignal,
    getKeep: () => readonly string[] = () => [],
  ): Promise<string | null> {
    let attempt = 0;
    let retriedAfterCatalogRefresh = false;
    let lastPartBytes = -1;
    let lastProgressAt = Date.now();
    for (;;) {
      if (signal.aborted) throw new DownloadCancelled();
      const finalPath = this.mmprojFinalPath(state.definition);
      const partPath = this.mmprojPartPath(state.definition);
      if (!finalPath || !partPath || !state.definition.mmproj) return null;
      try {
        return await this.downloadMmproj(state, finalPath, partPath, signal, getKeep);
      } catch (error) {
        if (signal.aborted || error instanceof DownloadCancelled) throw new DownloadCancelled();
        if (error instanceof MissingArtifactError && !retriedAfterCatalogRefresh && this.catalogRefresher) {
          retriedAfterCatalogRefresh = true;
          const prevUrl = state.definition.mmproj.downloadUrl;
          const prevPart = partPath;
          try {
            await this.catalogRefresher();
          } catch {
            // Fall through to error if offline or refresh fails.
          }
          if (signal.aborted) throw new DownloadCancelled();
          const refreshed = getModelDefinition(state.definition.id)?.mmproj;
          if (refreshed && refreshed.downloadUrl !== prevUrl) {
            await removePartWithMeta(prevPart);
            state.definition = { ...state.definition, mmproj: refreshed };
            attempt = 0;
            continue;
          }
        }
        const partBytes = await fileSize(partPath);
        if (partBytes > lastPartBytes) {
          if (lastPartBytes >= 0) attempt = 0;
          lastProgressAt = Date.now();
        }
        lastPartBytes = partBytes;
        attempt += 1;
        const diskFull = (error as { code?: string } | null)?.code === "ENOSPC";
        if (error instanceof FatalDownloadError || diskFull || this.retriesExhausted(attempt, lastProgressAt)) {
          throw error;
        }
        await sleep(this.retryBackoffMs(error, attempt), signal);
      }
    }
  }

  private async downloadMmproj(
    state: ModelState,
    finalPath: string,
    partPath: string,
    signal: AbortSignal,
    getKeep: () => readonly string[] = () => [],
  ): Promise<string | null> {
    const { definition } = state;
    const mmproj = definition.mmproj;
    if (!mmproj) return null;
    if (signal.aborted) throw new DownloadCancelled();
    const existingFinal = await fileSize(finalPath);
    if (existingFinal === mmproj.sizeBytes && (await verifyGgufHeader(finalPath))) {
      if (signal.aborted) throw new DownloadCancelled();
      if (!state.visionReady) this.update(state, { visionReady: true });
      return finalPath;
    }
    if (existingFinal > 0) {
      // Remove truncated/corrupt projectors inside single-flight so concurrent callers cannot race.
      await rm(finalPath, { force: true });
      if (state.visionReady) this.update(state, { visionReady: false });
      if (signal.aborted) throw new DownloadCancelled();
    }
    await mkdir(this.paths.modelsDir, { recursive: true });

    const reservationId = `mmproj:${definition.id}`;
    const existingPart = await fileSize(partPath);
    if (existingPart > 0) {
      const meta = await readPartMeta(partPath);
      const compatible = matchesPartMeta(
        meta,
        { downloadUrl: mmproj.downloadUrl, sha256: mmproj.sha256, sizeBytes: mmproj.sizeBytes },
        definition.id,
      );
      if (!compatible || existingPart > mmproj.sizeBytes || !(await verifyGgufHeader(partPath))) {
        await removePartWithMeta(partPath);
      }
    }
    const offset = await fileSize(partPath);
    const needed = Math.max(0, mmproj.sizeBytes - offset);
    this.mmprojReceived.set(definition.id, offset);

    const attempt = new AbortController();
    const attemptSignal = AbortSignal.any([signal, attempt.signal]);
    let stallTimer: NodeJS.Timeout | undefined;
    const armStall = () => {
      clearTimeout(stallTimer);
      stallTimer = setTimeout(() => attempt.abort(), STALL_TIMEOUT_MS);
    };

    try {
      if (signal.aborted) throw new DownloadCancelled();
      // A `.part` that already holds every byte (the app quit while checking it) needs no server:
      // check it and install it below, so this works offline too.
      if (offset !== mmproj.sizeBytes) {
        if (this.storageManager) {
          const space = await this.storageManager.ensureSpaceForDownload(needed, {
            // `keep` is the model that answers once this one has looked. It is not loaded yet.
            protectedModelIds: new Set([...this.modelsKeptFor(state), ...getKeep()]),
            reservationId,
            signal,
          });
          if (signal.aborted) throw new DownloadCancelled();
          if (!space.ok) {
            throw new FatalDownloadError(
              space.message ?? `Not enough space to download the vision projector for ${definition.displayName}.`,
            );
          }
          this.storageManager.reserveDownloadBytes?.(reservationId, needed);
        }
        if (signal.aborted) throw new DownloadCancelled();
        armStall();
        const headers: Record<string, string> = { "User-Agent": USER_AGENT };
        if (offset > 0) headers.Range = `bytes=${offset}-`;
        const response = await fetch(mmproj.downloadUrl, {
          headers,
          redirect: "follow",
          signal: attemptSignal,
        });
        if (signal.aborted) {
          await response.body?.cancel().catch(() => undefined);
          throw new DownloadCancelled();
        }
        if (response.status === 416) {
          await response.body?.cancel().catch(() => undefined);
          // The bytes on disk do not fit the file the server has (a complete `.part` never asks). Start over.
          await removePartWithMeta(partPath);
          throw new Error("Vision projector partial file mismatch; please retry.");
        } else {
          if (response.status !== 200 && response.status !== 206) {
            await response.body?.cancel().catch(() => undefined);
            if (response.status === 404 || response.status === 410) {
              throw new MissingArtifactError(response.status);
            }
            const err = `Vision projector download failed (${response.status})`;
            if (response.status === 429) {
              const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"));
              if (retryAfterMs !== null) throw new RetryAfterError(err, retryAfterMs);
            }
            const fatal = response.status === 401 || response.status === 403;
            throw fatal ? new FatalDownloadError(err) : new Error(err);
          }
          if (!response.body) throw new Error("Vision projector download returned no data");
          if (/text\/html/i.test(response.headers.get("content-type") ?? "")) {
            await response.body.cancel().catch(() => undefined);
            throw new Error("The download server sent a web page instead of the vision projector file");
          }

          let resumeOffset = offset;
          if (response.status === 206) {
            const range = parseContentRange(response.headers.get("content-range"));
            if (range.start !== offset) {
              await response.body.cancel().catch(() => undefined);
              await removePartWithMeta(partPath);
              throw new Error("Vision projector download range mismatch");
            }
          } else {
            if (resumeOffset > 0) await truncate(partPath, 0).catch(() => undefined);
            resumeOffset = 0;
          }
          await writePartMeta(partPath, {
            downloadUrl: mmproj.downloadUrl,
            sha256: mmproj.sha256,
            sizeBytes: mmproj.sizeBytes,
          });

          let downloaded = resumeOffset;
          this.mmprojReceived.set(definition.id, downloaded);
          let lastReserveAt = Date.now();
          const watchdog = new Transform({
            transform: (chunk: Buffer, _encoding, callback) => {
              armStall();
              downloaded += chunk.length;
              this.mmprojReceived.set(definition.id, downloaded);
              const now = Date.now();
              if (now - lastReserveAt >= 500) {
                lastReserveAt = now;
                this.storageManager?.reserveDownloadBytes?.(reservationId, Math.max(0, mmproj.sizeBytes - downloaded));
              }
              callback(null, chunk);
            },
          });
          await pipeline(
            Readable.fromWeb(response.body as unknown as WebReadableStream<Uint8Array>),
            watchdog,
            createWriteStream(partPath, { flags: resumeOffset > 0 ? "a" : "w" }),
            { signal: attemptSignal },
          );
        }
      }

      clearTimeout(stallTimer);
      const written = await fileSize(partPath);
      // A transfer that ends early (a dropped connection or a server that caps each reply) keeps
      // its `.part` and is retried from that byte, as the model download does.
      if (written < mmproj.sizeBytes) {
        throw new Error(`Vision projector connection dropped at ${formatBytes(written)} of ${formatBytes(mmproj.sizeBytes)}`);
      }
      if (written > mmproj.sizeBytes) {
        await removePartWithMeta(partPath);
        throw new Error("Downloaded vision projector was larger than expected; restarting");
      }
      if (!(await verifyGgufHeader(partPath))) {
        await removePartWithMeta(partPath);
        throw new FatalDownloadError("The downloaded vision projector is incomplete or invalid.");
      }
      const actualSha = await sha256File(partPath, signal);
      if (actualSha !== mmproj.sha256.toLowerCase()) {
        await removePartWithMeta(partPath);
        throw new FatalDownloadError("The downloaded vision projector failed its SHA-256 integrity check.");
      }
      if (signal.aborted) throw new DownloadCancelled();
      await rename(partPath, finalPath);
      await rm(partMetaPath(partPath), { force: true }).catch(() => undefined);
      await this.recordInstalledArtifact(state.definition);
      this.update(state, { visionReady: true });
      return finalPath;
    } finally {
      clearTimeout(stallTimer);
      this.storageManager?.releaseDownloadBytes?.(reservationId);
    }
  }

  markActive(modelId: string | null, loadingModelId: string | null = null): void {
    for (const state of this.states.values()) {
      const isActive = state.definition.id === modelId;
      const isLoading = state.definition.id === loadingModelId;
      if (state.isActive !== isActive || state.isLoading !== isLoading) {
        state.isActive = isActive;
        state.isLoading = isLoading;
        this.emitModel(state, true);
      }
    }
    this.emitAll();
  }

  /**
   * Starts (or resumes from the `.part` file) a download and resolves as soon
   * as it is under way. Listen for `model_update` to follow it to `installed`
   * or `error`. Calling it again while a download runs is a no-op.
   *
   * `makeRoom: false` is for setup's background downloads. They never remove a model to fit,
   * or setup would delete one recommended model for the next and fetch it again without end.
   */
  async startDownload(modelId: string, options: { makeRoom?: boolean } = {}): Promise<ModelState> {
    const state = this.states.get(modelId);
    if (!state) throw new Error(`Unknown model: ${modelId}`);
    if (!this.initialized) await this.initialize();
    if (this.deleting.has(modelId)) throw new ModelBusyError(`${state.definition.displayName} is being removed. Try again when it finishes.`);
    if (state.status === "installed") return { ...state };
    if (state.definition.source === "user-file" || !state.definition.downloadUrl) {
      throw new Error(`${state.definition.displayName} came from a file on this computer and its copy is gone. Add it again in Settings > Models.`);
    }
    const existing = this.downloads.get(modelId);
    if (existing) {
      // A pause or cancel is still winding down. Start again once it has, so
      // a quick Pause -> Resume click is never lost.
      if (existing.stopMode !== null) existing.restartAfter = true;
      return { ...state };
    }

    const download: ActiveDownload = {
      controller: new AbortController(),
      stopMode: null,
      restartAfter: false,
      makeRoom: options.makeRoom !== false,
      promise: Promise.resolve(),
    };
    this.downloads.set(modelId, download);
    this.update(state, {
      status: "queued",
      error: null,
      speedBytesPerSec: 0,
      etaSeconds: null,
    });
    download.promise = this.runDownload(state, download)
      .catch(
        (error: unknown): Partial<ModelState> => ({
          status: "error",
          speedBytesPerSec: 0,
          etaSeconds: null,
          error: friendlyError(error instanceof Error ? error.message : String(error)),
        }),
      )
      .then((terminal) => {
        // Leave the map before announcing the outcome, so a listener that
        // starts this model again on that event is not swallowed.
        if (this.downloads.get(modelId) === download) this.downloads.delete(modelId);
        this.update(state, terminal);
        if (download.restartAfter && state.status !== "installed") {
          void this.startDownload(modelId, { makeRoom: download.makeRoom }).catch(() => undefined);
        }
      });
    return { ...state };
  }

  /** Stops the transfer but keeps the `.part` file, so Resume continues from the same byte. */
  pauseDownload(modelId: string): void {
    const download = this.downloads.get(modelId);
    if (!download) return;
    if (download.stopMode !== "cancel") download.stopMode = "pause";
    download.restartAfter = false;
    download.controller.abort();
  }

  /** Stops the transfer and deletes the `.part` file. Also discards a paused download's bytes. */
  async cancelDownload(modelId: string): Promise<void> {
    const download = this.downloads.get(modelId);
    if (download) {
      download.stopMode = "cancel";
      download.restartAfter = false;
      download.controller.abort();
      await download.promise;
      return;
    }
    const state = this.states.get(modelId);
    if (!state || state.status === "installed" || !state.downloadedBytes) return;
    // Remove the paused file before another request can start resuming it.
    const pausedPart = this.partPath(state.definition);
    rmSync(pausedPart, { force: true });
    rmSync(partMetaPath(pausedPart), { force: true });
    const latestDefinition = getModelDefinition(modelId);
    if (latestDefinition) state.definition = latestDefinition;
    this.update(state, {
      status: "not_installed",
      downloadedBytes: 0,
      totalBytes: state.definition.sizeBytes,
      progress: 0,
      speedBytesPerSec: 0,
      etaSeconds: null,
      error: null,
    });
  }

  async deleteModel(modelId: string): Promise<void> {
    const state = this.states.get(modelId);
    if (!state) throw new Error(`Unknown model: ${modelId}`);
    this.deleting.add(modelId);
    try {
      await this.deleteModelFiles(state);
    } finally {
      this.deleting.delete(modelId);
    }
  }

  private async deleteModelFiles(state: ModelState): Promise<void> {
    const modelId = state.definition.id;
    // Loop: a Download click during the cancel can start a fresh download,
    // which must not keep writing into files we are about to remove.
    for (let download = this.downloads.get(modelId); download; download = this.downloads.get(modelId)) {
      await this.cancelDownload(modelId);
    }
    const inFlightMmproj = this.mmprojDownloads.get(modelId);
    if (inFlightMmproj) {
      inFlightMmproj.controller.abort();
      await inFlightMmproj.promise.catch(() => undefined);
    }
    const finalPath = this.finalPath(state.definition);
    const partPath = this.partPath(state.definition);
    const mmprojFinal = this.mmprojFinalPath(state.definition);
    const mmprojPart = this.mmprojPartPath(state.definition);
    // Only ever touch our own files inside the models folder.
    const modelsDir = path.resolve(this.paths.modelsDir) + path.sep;
    for (const target of [
      state.localPath,
      finalPath,
      partPath,
      partMetaPath(partPath),
      mmprojFinal,
      mmprojPart,
      mmprojPart ? partMetaPath(mmprojPart) : null,
    ]) {
      if (target && path.resolve(target).startsWith(modelsDir)) await rm(target, { force: true });
    }
    // The MLX copy and any mlx-serve long-context weights go with the model.
    for (const mlxRepo of new Set([getMlxRepoForModel(modelId), ...longContextPackRepos(modelId)])) {
      if (!mlxRepo) continue;
      const mlxHubDir = path.resolve(this.paths.dataDir, "mlx-cache", "hub");
      const repoDirName = `models--${mlxRepo.replace(/\//g, "--")}`;
      const mlxRepoDir = path.resolve(mlxHubDir, repoDirName);
      if (mlxRepoDir.startsWith(mlxHubDir + path.sep)) {
        await rm(mlxRepoDir, { recursive: true, force: true }).catch(() => undefined);
        const anyModelLoading = [...this.states.values()].some((s) => s.isLoading);
        if (!anyModelLoading) {
          await pruneOrphanedMlxSharedBlobs(mlxHubDir, {
            deletedRepoDirNames: new Set([repoDirName]),
          }).catch(() => undefined);
        }
      }
    }
    await this.removeInstalledArtifact(modelId);
    const latestDefinition = getModelDefinition(modelId);
    if (latestDefinition) state.definition = latestDefinition;
    this.update(state, {
      status: "not_installed",
      downloadedBytes: 0,
      totalBytes: state.definition.sizeBytes,
      progress: 0,
      speedBytesPerSec: 0,
      etaSeconds: null,
      error: null,
      localPath: null,
      visionReady: false,
      isActive: false,
      isLoading: false,
    });
  }

  /** Runs the download with retries and returns the terminal state patch. */
  private async runDownload(
    state: ModelState,
    download: ActiveDownload,
  ): Promise<Partial<ModelState>> {
    const { signal } = download.controller;
    let attempt = 0;
    let retriedAfterCatalogRefresh = false;
    let lastPartBytes = await fileSize(this.partPath(state.definition));
    let lastProgressAt = Date.now();
    for (;;) {
      if (signal.aborted) return this.stoppedPatch(state, download);
      const partPath = this.partPath(state.definition);
      try {
        const finalPath = await this.downloadOnce(state, signal, download.makeRoom);
        return {
          status: "installed",
          localPath: finalPath,
          progress: 1,
          speedBytesPerSec: 0,
          etaSeconds: null,
          error: null,
        };
      } catch (error) {
        if (signal.aborted || error instanceof DownloadCancelled) {
          return this.stoppedPatch(state, download);
        }
        // If an upstream Hugging Face commit moved or disappeared (404/410), try one
        // live catalog refresh so a newly published verified manifest can heal the download.
        if (error instanceof MissingArtifactError && !retriedAfterCatalogRefresh && this.catalogRefresher) {
          retriedAfterCatalogRefresh = true;
          const prevUrl = state.definition.downloadUrl;
          const prevPartPath = partPath;
          try {
            await this.catalogRefresher();
          } catch {
            // Fall through to normal error reporting when offline or refresh fails.
          }
          if (signal.aborted) return this.stoppedPatch(state, download);
          const refreshed = getModelDefinition(state.definition.id);
          if (refreshed && refreshed.downloadUrl !== prevUrl) {
            await removePartWithMeta(prevPartPath);
            state.definition = refreshed;
            this.update(state, {
              downloadedBytes: 0,
              totalBytes: refreshed.sizeBytes,
              progress: 0,
              speedBytesPerSec: 0,
              etaSeconds: null,
              error: null,
            });
            attempt = 0;
            lastPartBytes = 0;
            lastProgressAt = Date.now();
            continue;
          }
        }
        // A drop after real progress starts a fresh retry budget, so a long
        // download on a flaky connection keeps going.
        const partBytes = await fileSize(partPath);
        if (partBytes > lastPartBytes) {
          attempt = 0;
          lastProgressAt = Date.now();
        }
        lastPartBytes = partBytes;
        attempt += 1;
        const message = error instanceof Error ? error.message : String(error);
        const diskFull = (error as { code?: string } | null)?.code === "ENOSPC";
        if (error instanceof FatalDownloadError || diskFull || this.retriesExhausted(attempt, lastProgressAt)) {
          return {
            status: "error",
            downloadedBytes: partBytes,
            progress: partialProgress(partBytes, state.totalBytes || state.definition.sizeBytes),
            speedBytesPerSec: 0,
            etaSeconds: null,
            error: friendlyError(diskFull ? "ENOSPC" : message),
          };
        }
        // Transient failure: wait and resume from the partial file.
        this.update(state, { speedBytesPerSec: 0, etaSeconds: null });
        try {
          await sleep(this.retryBackoffMs(error, attempt), signal);
        } catch {
          // aborted while waiting; handled at the top of the loop
        }
      }
    }
  }

  /**
   * Gives up on a dropped connection only after a few tries and a stretch with no new bytes.
   * Any progress resets both, so a slow or flaky connection keeps going.
   */
  private retriesExhausted(attempt: number, lastProgressAt: number): boolean {
    return attempt > MAX_NETWORK_RETRIES && Date.now() - lastProgressAt >= this.retryWindowMs;
  }

  private retryBackoffMs(error: unknown, attempt: number): number {
    if (error instanceof RetryAfterError) return error.retryAfterMs;
    return Math.min(1000 * 2 ** Math.min(attempt - 1, 10), this.maxRetryBackoffMs);
  }

  /** State after a pause (keep the `.part`) or a cancel (delete it). */
  private async stoppedPatch(
    state: ModelState,
    download: ActiveDownload,
  ): Promise<Partial<ModelState>> {
    const { definition } = state;
    const partPath = this.partPath(definition);
    const idle = { status: "not_installed", speedBytesPerSec: 0, etaSeconds: null, error: null } as const;
    if (download.stopMode === "pause") {
      // Read the bytes from disk, not the in-memory counter: that is where Resume starts.
      const bytes = await fileSize(partPath);
      const total = state.totalBytes > 0 ? state.totalBytes : definition.sizeBytes;
      if (download.stopMode === "pause") {
        return { ...idle, downloadedBytes: bytes, totalBytes: total, progress: partialProgress(bytes, total) };
      }
    }
    await removePartWithMeta(partPath);
    return { ...idle, downloadedBytes: 0, totalBytes: definition.sizeBytes, progress: 0 };
  }

  /** One HTTP attempt. Resolves with the installed file path. */
  private async downloadOnce(state: ModelState, signal: AbortSignal, makeRoom = true): Promise<string> {
    const { definition } = state;
    const partPath = this.partPath(definition);
    const finalPath = this.finalPath(definition);
    await mkdir(this.paths.modelsDir, { recursive: true });

    // Per-attempt watchdog: a connection that goes silent is dropped and
    // retried from the `.part`, instead of hanging forever.
    const attempt = new AbortController();
    const attemptSignal = AbortSignal.any([signal, attempt.signal]);
    let stallTimer: NodeJS.Timeout | undefined;
    const armStall = () => {
      clearTimeout(stallTimer);
      stallTimer = setTimeout(() => attempt.abort(), STALL_TIMEOUT_MS);
    };

    let written: number;
    let totalBytes: number;
    const reservationId = `chat:${definition.id}`;
    const checkSpace = async (neededBytes: number): Promise<void> => {
      const needed = Math.max(0, neededBytes);
      if (this.storageManager) {
        const space = await this.storageManager.ensureSpaceForDownload(needed, {
          protectedModelIds: this.modelsKeptFor(state),
          reservationId,
          signal,
          // Left unset, the person's auto-clean setting decides.
          ...(makeRoom ? {} : { autoCleanupEnabled: false }),
        });
        if (!space.ok) {
          throw new FatalDownloadError(
            space.message ??
              `Not enough space for ${definition.displayName}. Raise your storage limit or remove an older model.`,
          );
        }
        this.storageManager.reserveDownloadBytes?.(reservationId, needed);
      } else {
        const freeBytes = await getFreeDiskBytes(this.paths.modelsDir);
        if (freeBytes > 0 && freeBytes < needed + DISK_SAFETY_BYTES) {
          throw new FatalDownloadError(
            `Not enough disk space. ${definition.displayName} needs ${formatBytes(
              needed + DISK_SAFETY_BYTES,
            )} free, but only ${formatBytes(freeBytes)} is available.`,
          );
        }
      }
    };
    try {
      let offset = await fileSize(partPath);
      if (offset > 0) {
        const meta = await readPartMeta(partPath);
        const compatible = matchesPartMeta(
          meta,
          { downloadUrl: definition.downloadUrl, sha256: definition.sha256, sizeBytes: definition.sizeBytes },
          definition.id,
        );
        if (!compatible || offset > definition.sizeBytes || !(await verifyGgufHeader(partPath))) {
          await removePartWithMeta(partPath);
          offset = 0;
        }
      }
      if (offset > 0 && offset === definition.sizeBytes) {
        // Every byte is already here: the app quit, or Pause was pressed, while the file was being
        // checked. Check it and install it without asking the server again, so this works offline.
        await this.finalize(state, partPath, finalPath, offset, signal);
        return finalPath;
      }
      const estimatedRemaining = Math.max(0, definition.sizeBytes - offset);
      // Enforce storage budget and disk headroom before opening any remote download connection.
      await checkSpace(estimatedRemaining);
      armStall();

      const headers: Record<string, string> = { "User-Agent": USER_AGENT };
      if (offset > 0) headers.Range = `bytes=${offset}-`;

      const response = await fetch(definition.downloadUrl, {
        headers,
        redirect: "follow",
        signal: attemptSignal,
      });

      if (response.status === 416) {
        await response.body?.cancel().catch(() => undefined);
        // The partial file already covers the whole range.
        if (offset >= definition.sizeBytes * 0.99) {
          clearTimeout(stallTimer);
          await this.finalize(state, partPath, finalPath, offset, signal);
          return finalPath;
        }
        await rm(partPath, { force: true });
        throw new Error("Download restarted after a mismatch");
      }
      if (response.status !== 200 && response.status !== 206) {
        await response.body?.cancel().catch(() => undefined);
        if (response.status === 404 || response.status === 410) {
          throw new MissingArtifactError(response.status);
        }
        const err = `Download server replied ${response.status}`;
        if (response.status === 429) {
          const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"));
          if (retryAfterMs !== null) throw new RetryAfterError(err, retryAfterMs);
        }
        const fatal = response.status === 401 || response.status === 403;
        throw fatal ? new FatalDownloadError(err) : new Error(err);
      }
      if (!response.body) throw new Error("Download returned no data");
      if (/text\/html/i.test(response.headers.get("content-type") ?? "")) {
        // Captive portals and error pages answer 200 with HTML. Don't save it as a model.
        await response.body.cancel().catch(() => undefined);
        throw new Error("The download server sent a web page instead of the model file");
      }

      if (response.status === 206) {
        const range = parseContentRange(response.headers.get("content-range"));
        if (range.start !== offset) {
          await response.body.cancel().catch(() => undefined);
          await removePartWithMeta(partPath);
          throw new Error("Download restarted after a range mismatch");
        }
        totalBytes = range.total ?? offset + Number(response.headers.get("content-length") ?? 0);
      } else {
        // The server ignored our range request; start over.
        if (offset > 0) await truncate(partPath, 0).catch(() => undefined);
        offset = 0;
        totalBytes = Number(response.headers.get("content-length") ?? 0);
      }
      await writePartMeta(partPath, {
        downloadUrl: definition.downloadUrl,
        sha256: definition.sha256,
        sizeBytes: definition.sizeBytes,
      });
      if (!totalBytes || totalBytes < offset) totalBytes = definition.sizeBytes;

      const remaining = Math.max(0, totalBytes - offset);
      if (remaining > estimatedRemaining) {
        clearTimeout(stallTimer);
        try {
          await checkSpace(remaining);
        } catch (error) {
          await response.body.cancel().catch(() => undefined);
          throw error;
        }
        armStall();
      } else {
        this.storageManager?.reserveDownloadBytes?.(reservationId, remaining);
      }

      let downloaded = offset;
      let windowStart = Date.now();
      let windowBytes = 0;
      let speed = 0;
      const total = totalBytes;
      this.update(state, {
        status: "downloading",
        downloadedBytes: downloaded,
        totalBytes: total,
        progress: partialProgress(downloaded, total),
        error: null,
      });

      const counter = new Transform({
        transform: (chunk: Buffer, _encoding, callback) => {
          armStall();
          downloaded += chunk.length;
          windowBytes += chunk.length;
          const now = Date.now();
          const elapsed = now - windowStart;
          if (elapsed >= 500) {
            const instant = (windowBytes * 1000) / elapsed;
            speed = speed === 0 ? instant : speed * 0.7 + instant * 0.3;
            windowStart = now;
            windowBytes = 0;
          }
          const left = Math.max(0, total - downloaded);
          if (elapsed >= 500) {
            this.storageManager?.reserveDownloadBytes?.(reservationId, left);
          }
          this.update(
            state,
            {
              downloadedBytes: downloaded,
              progress: partialProgress(downloaded, total),
              speedBytesPerSec: Math.round(speed),
              etaSeconds: speed > 0 ? Math.max(0, Math.round(left / speed)) : null,
            },
            true,
          );
          callback(null, chunk);
        },
      });

      await pipeline(
        Readable.fromWeb(response.body as unknown as WebReadableStream<Uint8Array>),
        counter,
        createWriteStream(partPath, { flags: offset > 0 ? "a" : "w" }),
        { signal: attemptSignal },
      );
      written = await fileSize(partPath);
    } catch (error) {
      if (signal.aborted) throw new DownloadCancelled();
      if (attempt.signal.aborted) throw new Error("The connection stalled");
      if (isAbortError(error)) throw new DownloadCancelled();
      throw error;
    } finally {
      clearTimeout(stallTimer);
      this.storageManager?.releaseDownloadBytes?.(reservationId);
    }

    if (written < totalBytes) {
      throw new Error(`Connection dropped at ${formatBytes(written)} of ${formatBytes(totalBytes)}`);
    }
    if (written > totalBytes) {
      await rm(partPath, { force: true });
      throw new Error("Downloaded file was larger than expected; restarting");
    }
    await this.finalize(state, partPath, finalPath, written, signal);
    return finalPath;
  }

  /** Checks the finished `.part` and moves it into place. The caller announces `installed`. */
  private async finalize(
    state: ModelState,
    partPath: string,
    finalPath: string,
    size: number,
    signal: AbortSignal,
  ): Promise<void> {
    this.update(state, {
      status: "verifying",
      downloadedBytes: size,
      totalBytes: size,
      progress: 1,
      speedBytesPerSec: 0,
      etaSeconds: null,
    });
    if (size < state.definition.sizeBytes * INSTALLED_MIN_RATIO) {
      await removePartWithMeta(partPath);
      throw new FatalDownloadError("The downloaded file looks incomplete. Please try again.");
    }
    if (!(await verifyGgufHeader(partPath))) {
      await removePartWithMeta(partPath);
      throw new FatalDownloadError(
        "The downloaded file isn't a valid model. Please try the download again.",
      );
    }
    if (state.definition.sha256) {
      const actual = await sha256File(partPath, signal);
      if (actual !== state.definition.sha256.toLowerCase()) {
        await removePartWithMeta(partPath);
        throw new FatalDownloadError(
          "The downloaded model failed its integrity check (SHA-256 mismatch). Please try again.",
        );
      }
    }
    if (signal.aborted) throw new DownloadCancelled();
    await rename(partPath, finalPath);
    await rm(partMetaPath(partPath), { force: true }).catch(() => undefined);
    await this.recordInstalledArtifact(state.definition);
  }

  private update(state: ModelState, patch: Partial<ModelState>, throttle = false): void {
    const statusChanged = patch.status !== undefined && patch.status !== state.status;
    Object.assign(state, patch);
    this.emitModel(state, !throttle || statusChanged);
    if (statusChanged) this.emitAll();
  }

  private emitModel(state: ModelState, force: boolean): void {
    const now = Date.now();
    const id = state.definition.id;
    if (!force && now - (this.lastEmit.get(id) ?? 0) < PROGRESS_THROTTLE_MS) return;
    this.lastEmit.set(id, now);
    this.emit("model_update", this.snapshot(state));
  }

  private emitAll(): void {
    this.emit("models_update", this.getModels());
  }
}

function friendlyError(message: string): string {
  if (/ENOSPC/i.test(message)) return "Your disk is full. Free up some space and try again.";
  if (/ENOTFOUND|EAI_AGAIN|ECONNREFUSED|fetch failed|network/i.test(message)) {
    return "Couldn't reach the download server. Check your internet connection and try again.";
  }
  if (/replied (404|410)\b/i.test(message)) {
    return "This model file moved or is temporarily unavailable. Check for updates and try again.";
  }
  if (/replied 429\b/i.test(message)) {
    return "The download server is busy right now. Wait a moment and try again.";
  }
  if (/replied 5\d\d\b/i.test(message)) {
    return "The download server ran into a temporary problem. Please try again.";
  }
  return message;
}

async function sha256File(filePath: string, signal?: AbortSignal): Promise<string> {
  const hash = createHash("sha256");
  const stream = createReadStream(filePath);
  const onAbort = () => stream.destroy(new DownloadCancelled());
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    for await (const chunk of stream) {
      if (signal?.aborted) throw new DownloadCancelled();
      hash.update(chunk as Buffer);
    }
    return hash.digest("hex");
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}

