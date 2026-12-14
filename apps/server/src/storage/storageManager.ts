import { EventEmitter } from "node:events";
import { lstat, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type {
  HardwareProfile,
  ImageModelState,
  ModelState,
  StorageCleanupResult,
  StorageSummary,
  StorageUsageItem,
} from "@cloudless/shared";
import { formatBytes, UNLIMITED_STORAGE_BUDGET_GB } from "@cloudless/shared";
import type { CloudlessPaths, IImageRuntime, IModelManager, IStorageManager } from "../engineTypes.js";
import { activeModelImports } from "../models/activeModelImports.js";
import { getFreeDiskBytes } from "../hardware/profiler.js";
import {
  getActiveCatalog,
  getMlxRepoForModel,
  getMmprojLocalFileName,
  isMlxUnloadable,
  MLX_UNLOADABLE_MODEL_IDS,
} from "../models/catalog.js";
import { longContextPackRepos } from "../models/longContext.js";
import {
  measureOrphanedMlxSharedBlobs,
  mlxRepoEffectiveBytes,
  pruneOrphanedMlxSharedBlobs,
} from "./mlxCache.js";
import { smartBudgetGB } from "./storageBudget.js";

export { smartBudgetGB };

const GB = 1024 ** 3;
const DAY_MS = 24 * 60 * 60 * 1000;
/** Free space Cloudless always leaves for the system. */
export const SYSTEM_HEADROOM_BYTES = 4 * GB;
const STALE_PART_MS = 7 * DAY_MS;
/** Runtime archives and staging folders left behind by an interrupted engine install. */
const STALE_RUNTIME_SCRATCH_MS = DAY_MS;
/** A fresh PNG may not be saved in a message yet; never treat it as an orphan. */
const ORPHAN_GRACE_MS = 10 * 60 * 1000;
const META_FILE = "storage-meta.json";
const SAVE_DEBOUNCE_MS = 500;
const ACTIVE_DOWNLOAD = new Set(["queued", "downloading", "verifying"]);
const ROTATED_LOG = /\.log\.\d+$|\.log\.old$|\.old\.log$/i;
const IMAGE_FILE = /^([A-Za-z0-9][A-Za-z0-9_-]{0,127})\.png$/;
/** Storage item ids for model files no catalog entry owns, e.g. `legacy:Qwen3-1.7B-Q4_K_M.gguf`. */
export const LEGACY_MODEL_PREFIX = "legacy:";
const GGUF_FILE = /\.gguf$/i;

/** GGUF file names owned by the active catalog or currently tracked models (weights + vision projectors). */
function catalogFileNames(trackedModels: readonly ModelState[] = []): Set<string> {
  const owned = new Set<string>();
  for (const model of getActiveCatalog()) {
    owned.add(model.hfFile);
    const mmproj = getMmprojLocalFileName(model);
    if (mmproj) owned.add(mmproj);
  }
  for (const state of trackedModels) {
    owned.add(state.definition.hfFile);
    if (state.localPath) owned.add(path.basename(state.localPath));
    const mmproj = getMmprojLocalFileName(state.definition);
    if (mmproj) owned.add(mmproj);
  }
  return owned;
}

/** Legacy display name: "Qwen3-1.7B-Q4_K_M.gguf" becomes "Qwen3 1.7B Q4_K_M (older model)". */
function legacyLabel(fileName: string): string {
  return `${fileName.replace(GGUF_FILE, "").replace(/-/g, " ")} (older model)`;
}

interface StorageMeta {
  version: 1;
  lastUsedAt: Record<string, number>;
  lastCleanedAt: number | null;
}

interface FileEntry {
  path: string;
  name: string;
  bytes: number;
  mtimeMs: number;
}

type HygieneOptions = NonNullable<Parameters<IStorageManager["runHygiene"]>[0]> & {
  reserveBytes?: number;
  budgetOnly?: boolean;
  /** Stops removing models once the download they make room for is stopped. */
  signal?: AbortSignal;
};
type SummaryOptions = NonNullable<Parameters<IStorageManager["getSummary"]>[0]>;

/** Image runtime extras the storage manager uses when present. */
interface ImageRuntimeExtras {
  getInFlightImageIds?(): ReadonlySet<string>;
  getBusyModelIds?(): ReadonlySet<string>;
}

/** The user's saved storage settings (AppSettings.storageBudgetGB / autoCleanupEnabled). */
export interface StorageSettings {
  budgetGB?: number;
  autoCleanupEnabled?: boolean;
}

/** Every regular file under `dir`, without following symlinks. Missing dirs count as empty. */
async function listFiles(dir: string, depth = 6): Promise<FileEntry[]> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: FileEntry[] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (depth > 0) out.push(...(await listFiles(full, depth - 1)));
      continue;
    }
    if (!entry.isFile()) continue;
    try {
      const info = await lstat(full);
      out.push({ path: full, name: entry.name, bytes: info.size, mtimeMs: info.mtimeMs });
    } catch {
      // vanished between readdir and lstat
    }
  }
  return out;
}

async function sizeOf(filePath: string): Promise<number> {
  try {
    const info = await lstat(filePath);
    return info.isFile() ? info.size : 0;
  } catch {
    return 0;
  }
}

const sum = (files: readonly FileEntry[]) => files.reduce((total, file) => total + file.bytes, 0);

function isInside(dir: string, target: string): boolean {
  const root = path.resolve(dir) + path.sep;
  return path.resolve(target).startsWith(root);
}

/**
 * Measures what Cloudless keeps on disk and cleans up after itself: stale
 * partial downloads, rotated logs, orphaned images and, when allowed, the
 * least recently used models once the storage budget is exceeded.
 *
 * Events: `storage_update` `StorageSummary`.
 */
export class StorageManager extends EventEmitter implements IStorageManager {
  private meta: StorageMeta = { version: 1, lastUsedAt: {}, lastCleanedAt: null };
  private saveTimer: NodeJS.Timeout | null = null;
  private savePromise: Promise<void> = Promise.resolve();
  private hygieneChain: Promise<unknown> = Promise.resolve();
  private admissionChain: Promise<unknown> = Promise.resolve();
  /** Stop disk-only retries evicting more after enough removal on paper, until the disk reports more space. */
  private diskEvictionStalledAt: number | null = null;
  private initialized = false;
  private readonly reservedDownloads = new Map<string, number>();
  private readonly reservationReconcilers = new Map<string, () => Promise<number> | number>();
  private readonly modelManager: IModelManager;
  private imageRuntime: (IImageRuntime & ImageRuntimeExtras) | null;
  private readonly checkpointWal: (() => void) | null;
  private getSettings: (() => StorageSettings) | null;

  constructor(
    private readonly paths: CloudlessPaths,
    private readonly hardware: HardwareProfile,
    deps: {
      modelManager: IModelManager;
      imageRuntime?: IImageRuntime;
      checkpointWal?: () => void;
      /** Saved settings, used whenever a caller doesn't pass budgetGB / autoCleanupEnabled. */
      getSettings?: () => StorageSettings;
    },
  ) {
    super();
    this.modelManager = deps.modelManager;
    this.imageRuntime = deps.imageRuntime ?? null;
    this.checkpointWal = deps.checkpointWal ?? null;
    this.getSettings = deps.getSettings ?? null;
  }

  setSettingsProvider(getSettings: (() => StorageSettings) | null): void {
    this.getSettings = getSettings;
  }

  /** Tracks in-flight download bytes so concurrent downloads do not double-spend budget or disk headroom. */
  reserveDownloadBytes(id: string, bytes: number): void {
    if (!id) return;
    const clamped = Math.max(0, Math.round(bytes));
    if (clamped <= 0) {
      this.reservedDownloads.delete(id);
      this.reservationReconcilers.delete(id);
    } else {
      this.reservedDownloads.set(id, clamped);
    }
  }

  /**
   * Registers a live callback (for example MLX cache growth measurement) that
   * reconciles a reservation against bytes already on disk right before any
   * concurrent admission or eviction check.
   */
  setReservationReconciler(id: string, getRemainingBytes: () => Promise<number> | number): void {
    if (!id) return;
    this.reservationReconcilers.set(id, getRemainingBytes);
  }

  releaseDownloadBytes(id: string): void {
    if (!id) return;
    this.reservedDownloads.delete(id);
    this.reservationReconcilers.delete(id);
  }

  private async reconcileReservations(excludeId?: string): Promise<void> {
    const entries = [...this.reservationReconcilers.entries()].filter(([id]) => id !== excludeId);
    await Promise.all(
      entries.map(async ([id, measure]) => {
        try {
          const remaining = Math.max(0, Math.round(await measure()));
          // Do not resurrect a reservation that was released or replaced while measurement was in flight.
          if (this.reservationReconcilers.get(id) !== measure) return;
          if (remaining <= 0) this.reservedDownloads.delete(id);
          else this.reservedDownloads.set(id, remaining);
        } catch {
          // Keep the last conservative reservation if measurement fails.
        }
      }),
    );
  }

  private totalReservedBytes(excludeId?: string): number {
    let total = 0;
    for (const [id, bytes] of this.reservedDownloads) {
      if (id !== excludeId) total += bytes;
    }
    return total;
  }

  /**
   * Explicit options win, then saved settings. Eviction and deleting unused
   * partials to make room stay off unless auto-cleanup is turned on.
   */
  private resolve<T extends StorageSettings>(options: T): T & { autoCleanupEnabled: boolean } {
    let saved: StorageSettings = {};
    try {
      saved = this.getSettings?.() ?? {};
    } catch {
      saved = {};
    }
    return {
      ...options,
      budgetGB: options.budgetGB ?? saved.budgetGB,
      autoCleanupEnabled: options.autoCleanupEnabled ?? saved.autoCleanupEnabled ?? false,
    };
  }

  /** For wiring when the image runtime is created after this manager. */
  setImageRuntime(imageRuntime: IImageRuntime | null): void {
    this.imageRuntime = imageRuntime;
  }

  private get metaPath(): string {
    return path.join(this.paths.dataDir, META_FILE);
  }

  async initialize(): Promise<void> {
    await mkdir(this.paths.dataDir, { recursive: true });
    try {
      const parsed = JSON.parse(await readFile(this.metaPath, "utf8")) as Partial<StorageMeta>;
      const lastUsedAt: Record<string, number> = {};
      if (parsed.lastUsedAt && typeof parsed.lastUsedAt === "object") {
        for (const [id, value] of Object.entries(parsed.lastUsedAt)) {
          if (typeof value === "number" && Number.isFinite(value) && value > 0) lastUsedAt[id] = value;
        }
      }
      // Keep timestamps already recorded in memory before initialize() ran.
      this.meta = {
        version: 1,
        lastUsedAt: { ...lastUsedAt, ...this.meta.lastUsedAt },
        lastCleanedAt:
          typeof parsed.lastCleanedAt === "number" && Number.isFinite(parsed.lastCleanedAt)
            ? parsed.lastCleanedAt
            : this.meta.lastCleanedAt,
      };
    } catch {
      // Missing or corrupt: start fresh. The next save rewrites it.
    }
    this.initialized = true;
  }

  recordModelUsed(modelId: string): void {
    if (!modelId) return;
    this.meta.lastUsedAt[modelId] = Date.now();
    this.scheduleSave();
  }

  getLastUsedAt(modelId: string): number | null {
    return this.meta.lastUsedAt[modelId] ?? null;
  }

  getLastCleanedAt(): number | null {
    return this.meta.lastCleanedAt;
  }

  private scheduleSave(): void {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      void this.flush();
    }, SAVE_DEBOUNCE_MS);
    this.saveTimer.unref?.();
  }

  /** Writes metadata now (temp file + rename, so a crash never leaves half a file). */
  flush(): Promise<void> {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    const snapshot = JSON.stringify(this.meta, null, 2);
    this.savePromise = this.savePromise
      .catch(() => undefined)
      .then(async () => {
        await mkdir(this.paths.dataDir, { recursive: true });
        const temp = `${this.metaPath}.${process.pid}.tmp`;
        await writeFile(temp, snapshot, "utf8");
        await rename(temp, this.metaPath);
      })
      .catch(() => undefined);
    return this.savePromise;
  }

  /* -------------------------------- summary ------------------------------ */

  async getSummary(input: SummaryOptions = {}): Promise<StorageSummary> {
    const options = this.resolve(input);
    const now = Date.now();
    const mlxCacheDir = path.join(this.paths.dataDir, "mlx-cache");
    const [modelFiles, mlxCacheFiles, imageModelFiles, imageFiles, logFiles, runtimeFiles, sdRuntimeFiles, allFiles, freeDiskBytes] = await Promise.all([
      listFiles(this.paths.modelsDir),
      listFiles(mlxCacheDir, 8),
      listFiles(this.paths.imageModelsDir),
      listFiles(this.paths.imagesDir),
      listFiles(this.paths.logsDir),
      listFiles(this.paths.runtimeDir, 6),
      listFiles(this.paths.sdRuntimeDir, 6),
      listFiles(this.paths.dataDir, 8),
      getFreeDiskBytes(this.paths.dataDir),
    ]);
    const dbFiles = [this.paths.dbPath, `${this.paths.dbPath}.json`, `${this.paths.dbPath}-wal`, `${this.paths.dbPath}-shm`];
    const dbBytes = (await Promise.all(dbFiles.map(sizeOf))).reduce((a, b) => a + b, 0);

    const isPart = (file: FileEntry) => file.name.endsWith(".part");
    const isRuntimeScratch = (file: FileEntry) =>
      file.path.split(path.sep).some((segment) => /^\.(download|staging|mlx-install)-/.test(segment));
    const partFiles = [...modelFiles, ...imageModelFiles].filter(isPart);
    const activeParts = this.activePartPaths();
    const modelsBytes = sum(modelFiles.filter((file) => !isPart(file))) + sum(mlxCacheFiles);
    const imageModelsBytes = sum(imageModelFiles.filter((file) => !isPart(file)));
    const generatedImagesBytes = sum(imageFiles);
    // The image engine normally lives inside the engines folder (runtime/sd), where the recursive
    // listing above already found it. Add it separately only when it is somewhere else.
    const engineFiles = isInside(this.paths.runtimeDir, this.paths.sdRuntimeDir) ? runtimeFiles : [...runtimeFiles, ...sdRuntimeFiles];
    const enginesBytes = sum(engineFiles.filter((file) => !isRuntimeScratch(file)));
    const logsBytes = sum(logFiles);
    const partialBytes = sum(partFiles);
    const totalUsedBytes = sum(allFiles);
    // Cleanable cache, partials, scratch folders, and logs — excluding installed inference engines.
    const cacheAndLogsBytes = Math.max(
      0,
      totalUsedBytes - modelsBytes - imageModelsBytes - generatedImagesBytes - enginesBytes - dbBytes,
    );
    const orphanedMlxBytes = await measureOrphanedMlxSharedBlobs(path.join(mlxCacheDir, "hub"));
    const isStale = this.stalePartTest(now, activeParts);
    const reclaimableBytes =
      sum(partFiles.filter(isStale)) +
      sum(logFiles.filter((file) => ROTATED_LOG.test(file.name))) +
      orphanedMlxBytes;

    const budgetGB =
      options.budgetGB && options.budgetGB > 0
        ? options.budgetGB
        : smartBudgetGB(freeDiskBytes / GB, totalUsedBytes / GB);
    const items: StorageUsageItem[] = [];
    const sizeByPath = new Map(allFiles.map((file) => [path.resolve(file.path), file.bytes]));
    const busyChatModels = this.modelManager.getBusyModelIds?.() ?? new Set<string>();
    for (const model of this.modelManager.getModels()) {
      if (model.status !== "installed" || !model.localPath) continue;
      const modelPath = path.resolve(model.localPath);
      const mmprojFile = getMmprojLocalFileName(model.definition);
      const mmprojPath = mmprojFile ? path.resolve(this.paths.modelsDir, mmprojFile) : null;
      const mmprojBytes = mmprojPath ? (sizeByPath.get(mmprojPath) ?? (await sizeOf(mmprojPath))) : 0;
      items.push({
        id: model.definition.id,
        label: model.definition.displayName,
        kind: "chat_model",
        bytes: (sizeByPath.get(modelPath) ?? (await sizeOf(modelPath))) + mmprojBytes,
        lastUsedAt: this.getLastUsedAt(model.definition.id) ?? model.lastUsedAt ?? null,
        deletable: !model.isActive && !model.isLoading && !busyChatModels.has(model.definition.id),
      });
    }
    for (const file of this.legacyModelFiles(modelFiles)) {
      items.push({
        id: `${LEGACY_MODEL_PREFIX}${file.name}`,
        label: legacyLabel(file.name),
        kind: "chat_model",
        bytes: file.bytes,
        lastUsedAt: file.mtimeMs || null,
        deletable: true,
      });
    }
    for (const model of this.imageRuntime?.getModels() ?? []) {
      const installed = model.status === "installed" && model.localPath;
      // Installed means every part is on disk at its pinned size. A model that stopped part way
      // keeps its finished parts, which still take room and can be removed.
      const bytes = installed ? model.definition.sizeBytes : await this.finishedImageBytes(model);
      if (!bytes) continue;
      items.push({
        id: model.definition.id,
        label: installed ? model.definition.displayName : `${model.definition.displayName} (partly downloaded)`,
        kind: "image_model",
        bytes,
        lastUsedAt: this.getLastUsedAt(model.definition.id) ?? model.lastUsedAt ?? null,
        deletable: true,
      });
    }
    items.push(
      {
        id: "generated-images",
        label: "Generated images",
        kind: "images",
        bytes: generatedImagesBytes,
        lastUsedAt: imageFiles.reduce<number | null>((latest, file) => Math.max(latest ?? 0, file.mtimeMs), null),
        deletable: false,
      },
      { id: "database", label: "Chat history", kind: "database", bytes: dbBytes, lastUsedAt: null, deletable: false },
      { id: "logs", label: "Logs", kind: "logs", bytes: logsBytes, lastUsedAt: null, deletable: false },
    );
    if (partialBytes > 0) {
      items.push({
        id: "partial-downloads",
        label: "Unfinished downloads",
        kind: "partial",
        bytes: partialBytes,
        lastUsedAt: partFiles.reduce<number | null>((latest, file) => Math.max(latest ?? 0, file.mtimeMs), null),
        deletable: partFiles.some((file) => !activeParts.has(path.resolve(file.path))),
      });
    }

    return {
      totalUsedBytes,
      freeDiskBytes,
      budgetBytes: Math.round(budgetGB * GB),
      budgetGB,
      autoCleanupEnabled: options.autoCleanupEnabled,
      modelsBytes,
      imageModelsBytes,
      generatedImagesBytes,
      enginesBytes,
      cacheAndLogsBytes,
      reclaimableBytes,
      items,
      lastCleanedAt: this.meta.lastCleanedAt,
    };
  }

  /**
   * Finished `.gguf` files directly in modelsDir that no catalog model owns,
   * left over from earlier Cloudless versions. Never auto-evicted; the user
   * removes them from Storage.
   */
  private legacyModelFiles(modelFiles: readonly FileEntry[]): FileEntry[] {
    const owned = catalogFileNames(this.modelManager.getModels());
    const root = path.resolve(this.paths.modelsDir);
    return modelFiles.filter(
      (file) => path.dirname(path.resolve(file.path)) === root && GGUF_FILE.test(file.name) && !owned.has(file.name),
    );
  }

  /**
   * Deletes one leftover model file by its storage item id (`legacy:<file>`).
   * The id comes from a URL, so only a plain `.gguf` file name directly inside
   * modelsDir that no catalog model owns is accepted. Returns false otherwise.
   */
  async deleteLegacyModelFile(id: string): Promise<boolean> {
    if (typeof id !== "string" || !id.startsWith(LEGACY_MODEL_PREFIX)) return false;
    const fileName = id.slice(LEGACY_MODEL_PREFIX.length);
    if (
      !fileName ||
      fileName !== path.basename(fileName) ||
      fileName.includes("/") ||
      fileName.includes("\\") ||
      fileName.startsWith(".") ||
      !GGUF_FILE.test(fileName) ||
      catalogFileNames(this.modelManager.getModels()).has(fileName)
    ) {
      return false;
    }
    const target = path.join(this.paths.modelsDir, fileName);
    if (!isInside(this.paths.modelsDir, target)) return false;
    try {
      const info = await lstat(target);
      if (!info.isFile()) return false;
      await rm(target, { force: true });
    } catch {
      return false;
    }
    return true;
  }

  /**
   * Which idle `.part` files cleanup may delete: ones untouched for a week, and, right away, chat
   * partials that no catalog model owns any more (a catalog update renamed the file, say). Those can
   * never be resumed, so keeping them for a week only holds disk space. A paused or failed download of
   * a current model keeps its `.part` so Download picks up where it stopped.
   */
  private stalePartTest(now: number, activeParts: ReadonlySet<string>): (file: FileEntry) => boolean {
    const owned = catalogFileNames(this.modelManager.getModels());
    const modelsRoot = path.resolve(this.paths.modelsDir);
    return (file) => {
      if (!file.name.endsWith(".part") || activeParts.has(path.resolve(file.path))) return false;
      if (now - file.mtimeMs > STALE_PART_MS) return true;
      return path.dirname(path.resolve(file.path)) === modelsRoot && !owned.has(file.name.slice(0, -".part".length));
    };
  }

  /** `.part` files a download is writing to right now (weights and vision projectors). */
  private activePartPaths(): Set<string> {
    const active = new Set<string>();
    for (const model of this.modelManager.getModels()) {
      if (ACTIVE_DOWNLOAD.has(model.status)) {
        active.add(path.resolve(this.paths.modelsDir, `${model.definition.hfFile}.part`));
      }
    }
    for (const part of this.modelManager.getActivePartPaths?.() ?? []) {
      active.add(path.resolve(part));
    }
    for (const model of this.imageRuntime?.getModels() ?? []) {
      if (ACTIVE_DOWNLOAD.has(model.status)) {
        for (const file of model.definition.files) {
          active.add(path.resolve(this.paths.imageModelsDir, `${file.localName}.part`));
        }
      }
    }
    return active;
  }

  /* -------------------------------- hygiene ------------------------------ */

  /** Runs one cleanup at a time; overlapping calls queue. */
  runHygiene(options: HygieneOptions = {}): Promise<StorageCleanupResult> {
    const run = this.hygieneChain.then(() => this.doHygiene(options));
    this.hygieneChain = run.catch(() => undefined);
    return run;
  }

  private async doHygiene(input: HygieneOptions): Promise<StorageCleanupResult> {
    if (!this.initialized) await this.initialize();
    const options = this.resolve(input);
    // The download this cleanup made room for was stopped while it waited in line: remove nothing.
    if (options.signal?.aborted) {
      return { freedBytes: 0, removedFiles: 0, evictedModelIds: [], summary: await this.getSummary(options) };
    }
    const now = Date.now();
    const aggressive = options.aggressive === true;
    let freedBytes = 0;
    let removedFiles = 0;
    let chatPartsRemoved = false;
    let imagePartsRemoved = false;

    const remove = async (file: FileEntry, root: string): Promise<boolean> => {
      if (!isInside(root, file.path)) return false;
      try {
        await rm(file.path, { force: true });
        freedBytes += file.bytes;
        removedFiles += 1;
        return true;
      } catch {
        return false;
      }
    };

    // 1. Partial downloads nobody is writing to, and their resume notes (`.part.json`).
    const activeParts = this.activePartPaths();
    const isStale = this.stalePartTest(now, activeParts);
    // A download can start (Resume, say) while this cleanup waits on the disk, so what is running is
    // asked again right before each delete. A download marks itself running before it touches a file.
    const writing = (part: string) => this.activePartPaths().has(path.resolve(part));
    for (const [dir, kind] of [
      [this.paths.modelsDir, "chat"],
      [this.paths.imageModelsDir, "image"],
    ] as const) {
      const files = await listFiles(dir, 0);
      const removedParts = new Set<string>();
      for (const file of files) {
        if (!file.name.endsWith(".part") || activeParts.has(path.resolve(file.path))) continue;
        if (!aggressive && !isStale(file)) continue;
        if (writing(file.path)) continue;
        if (await remove(file, dir)) {
          removedParts.add(file.name);
          if (kind === "chat") chatPartsRemoved = true;
          else imagePartsRemoved = true;
        }
      }
      // Remove abandoned imports, but never remove a copy this process is still writing.
      for (const file of files) {
        if (!file.name.endsWith(".importing") || activeModelImports.has(path.resolve(file.path))) continue;
        if (aggressive || now - file.mtimeMs > 60 * 60_000) await remove(file, dir);
      }
      // A resume note is only useful next to its `.part`. Drop it with the `.part`, or when the `.part` is gone.
      const names = new Set(files.map((file) => file.name));
      for (const file of files) {
        if (!file.name.endsWith(".part.json")) continue;
        const partName = file.name.slice(0, -".json".length);
        if (activeParts.has(path.resolve(dir, partName))) continue;
        if (!removedParts.has(partName) && names.has(partName)) continue;
        if (!writing(path.join(dir, partName))) await remove(file, dir);
      }
    }

    // 2. Engine archives and staging folders from an interrupted install.
    for (const dir of [this.paths.runtimeDir, this.paths.sdRuntimeDir]) {
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (!/^\.(download|staging|mlx-install)-/.test(entry.name)) continue;
        const full = path.join(dir, entry.name);
        try {
          const info = await lstat(full);
          if (now - info.mtimeMs <= STALE_RUNTIME_SCRATCH_MS) continue;
          const bytes = entry.isDirectory() ? sum(await listFiles(full)) : info.size;
          await rm(full, { recursive: true, force: true });
          freedBytes += bytes;
          removedFiles += 1;
        } catch {
          // in use or already gone
        }
      }
    }

    // 3. Rotated logs.
    for (const file of await listFiles(this.paths.logsDir, 2)) {
      if (ROTATED_LOG.test(file.name)) await remove(file, this.paths.logsDir);
    }

    // 4. Generated images no message points at any more.
    if (options.referencedImageIds) {
      const inFlight = this.imageRuntime?.getInFlightImageIds?.() ?? new Set<string>();
      for (const file of await listFiles(this.paths.imagesDir, 0)) {
        const match = IMAGE_FILE.exec(file.name);
        if (!match) continue;
        const id = match[1]!;
        if (options.referencedImageIds.has(id) || inFlight.has(id)) continue;
        if (now - file.mtimeMs < ORPHAN_GRACE_MS) continue;
        await remove(file, this.paths.imagesDir);
      }
    }

    // 5. Fold the SQLite WAL back into the database.
    try {
      this.checkpointWal?.();
    } catch {
      // a busy database just skips this round
    }

    // 5b. Clear cached MLX weight repos that MLX cannot load. Nothing runs from them, so every tidy does it.
    // A deep clean also clears the ones no installed or active chat model owns.
    {
      const mlxHubDir = path.join(this.paths.dataDir, "mlx-cache", "hub");
      const unloadableMlxDirs = new Set<string>();
      const unloadableIds = new Set<string>(MLX_UNLOADABLE_MODEL_IDS);
      for (const model of getActiveCatalog()) {
        if (isMlxUnloadable(model.id)) unloadableIds.add(model.id);
      }
      for (const id of unloadableIds) {
        const repo = getMlxRepoForModel(id);
        if (repo) unloadableMlxDirs.add(`models--${repo.replace(/\//g, "--")}`);
      }
      const keepMlxDirs = new Set<string>();
      for (const model of this.modelManager.getModels()) {
        if (model.status === "installed" || model.isActive || model.isLoading) {
          // mlx-serve's long-context weights belong to the installed model, whichever MLX build it has.
          for (const repo of longContextPackRepos(model.definition.id)) keepMlxDirs.add(`models--${repo.replace(/\//g, "--")}`);
        }
        if (isMlxUnloadable(model.definition.id)) continue;
        if (model.status === "installed" || model.isActive || model.isLoading) {
          const repo = getMlxRepoForModel(model.definition.id);
          if (repo) keepMlxDirs.add(`models--${repo.replace(/\//g, "--")}`);
        }
      }
      const deletedMlxRepoDirs = new Set<string>();
      try {
        const entries = await readdir(mlxHubDir, { withFileTypes: true });
        for (const entry of entries) {
          if (!entry.isDirectory() || !entry.name.startsWith("models--") || keepMlxDirs.has(entry.name)) continue;
          if (!aggressive && !unloadableMlxDirs.has(entry.name)) continue;
          const full = path.join(mlxHubDir, entry.name);
          if (!isInside(mlxHubDir, full)) continue;
          try {
            const bytes = sum(await listFiles(full, 8));
            await rm(full, { recursive: true, force: true });
            deletedMlxRepoDirs.add(entry.name);
            freedBytes += bytes;
            removedFiles += 1;
          } catch {
            // in use or already gone
          }
        }
      } catch {
        // no mlx-cache/hub yet
      }
      // Newer huggingface_hub stores MLX safetensors in shared `hub/blobs/<2hex>/<hash>`
      // files symlinked from `models--<repo>/blobs/*`. Prune any blobs whose repos are gone,
      // skipping while any model is actively loading so we never race an in-flight snapshot download.
      const anyModelLoading = this.modelManager.getModels().some((model) => model.isLoading);
      if (!anyModelLoading) {
        const prunedBlobs = await pruneOrphanedMlxSharedBlobs(mlxHubDir, {
          deletedRepoDirNames: deletedMlxRepoDirs,
        });
        freedBytes += prunedBlobs.freedBytes;
        removedFiles += prunedBlobs.removedFiles;
      }
    }

    // Removed `.part` files: rescan so paused downloads don't show stale progress.
    if (chatPartsRemoved) await this.modelManager.initialize().catch(() => undefined);
    if (imagePartsRemoved) await this.imageRuntime?.initialize().catch(() => undefined);

    // 6. Over budget or short on disk for a download: evict the least recently used models.
    const evictedModelIds: string[] = [];
    const budgetEnforced = options.budgetGB !== UNLIMITED_STORAGE_BUDGET_GB;
    const budgetOnly = options.budgetOnly;
    let reserveBytes = Math.max(0, options.reserveBytes ?? 0);
    if (aggressive && options.autoCleanupEnabled && (budgetEnforced || (!budgetOnly && reserveBytes > 0))) {
      const before = await this.getSummary(options);
      const budgetOverBy = (summary: StorageSummary) =>
        budgetEnforced ? summary.totalUsedBytes + reserveBytes - summary.budgetBytes : 0;
      // A download must also leave room for the system. Unknown free space cannot drive eviction.
      const diskShortBy = (freeBytes: number) =>
        !budgetOnly && reserveBytes > 0 && freeBytes > 0 ? reserveBytes + SYSTEM_HEADROOM_BYTES - freeBytes : 0;
      let overBy = budgetOverBy(before);
      if (this.diskEvictionStalledAt !== null && before.freeDiskBytes > this.diskEvictionStalledAt) {
        this.diskEvictionStalledAt = null;
      }
      if (overBy > 0 || (diskShortBy(before.freeDiskBytes) > 0 && this.diskEvictionStalledAt === null)) {
        const busy = new Set([
          ...(this.imageRuntime?.getBusyModelIds?.() ?? []),
          ...(this.modelManager.getBusyModelIds?.() ?? []),
          ...(this.modelManager.getTurnHeldModelIds?.() ?? []),
        ]);
        const protectedIds = new Set([...(options.protectedModelIds ?? []), ...busy]);
        const candidates = await this.evictionCandidates(protectedIds);
        if (reserveBytes > 0 && !(await this.evictionMakesRoom(candidates, before, reserveBytes, options.budgetGB, budgetOnly))) {
          // The download cannot fit even with every candidate gone, so no model is removed for it.
          // Usage that is over the limit on its own is still brought back under it.
          reserveBytes = 0;
          overBy = budgetOverBy(before);
        }
        let diskShort = diskShortBy(before.freeDiskBytes);
        // Free space as it should stand: what was free plus what the removed models held. The measured
        // figure can stay put after a delete (a local snapshot still holds the blocks). Following it alone
        // would remove every idle model for a download that is then refused anyway.
        let freeOnPaper = before.freeDiskBytes;
        for (const candidate of candidates) {
          if (overBy <= 0 && diskShort <= 0) break;
          if (options.signal?.aborted) break;
          try {
            if (candidate.kind === "chat_model") {
              // Re-check right before deleting: never the active, loading, projector-busy, or last chat model.
              const live = this.modelManager.getModel(candidate.id);
              if (
                !live ||
                live.isActive ||
                live.isLoading ||
                live.status !== "installed" ||
                this.modelManager.getBusyModelIds?.().has(candidate.id) ||
                this.modelManager.getTurnHeldModelIds?.().has(candidate.id)
              ) {
                continue;
              }
              if (this.modelManager.getInstalledModels().length <= 1) continue;
              await this.modelManager.deleteModel(candidate.id);
            } else {
              if (this.imageRuntime?.getBusyModelIds?.().has(candidate.id)) continue;
              await this.imageRuntime?.deleteModel(candidate.id);
            }
            evictedModelIds.push(candidate.id);
            removedFiles += 1;
            // Re-measure actual disk usage because deleting a chat model may also clear its MLX cache.
            const afterDelete = await this.getSummary(options);
            const actualDelta = Math.max(candidate.bytes, before.totalUsedBytes - afterDelete.totalUsedBytes);
            freedBytes += actualDelta;
            // Unknown free space (0) stays unknown, so it never drives a removal.
            if (freeOnPaper > 0) freeOnPaper += actualDelta;
            before.totalUsedBytes = afterDelete.totalUsedBytes;
            overBy = budgetOverBy(afterDelete);
            const measuredDiskShort = diskShortBy(afterDelete.freeDiskBytes);
            diskShort = Math.min(measuredDiskShort, diskShortBy(freeOnPaper));
            if (overBy <= 0 && diskShort <= 0 && measuredDiskShort > 0) {
              this.diskEvictionStalledAt = afterDelete.freeDiskBytes;
            }
          } catch {
            // keep going with the next candidate
          }
        }
      }
    }

    this.meta.lastCleanedAt = now;
    await this.flush();
    const summary = await this.getSummary(options);
    this.emit("storage_update", summary);
    return { freedBytes, removedFiles, evictedModelIds, summary };
  }

  /**
   * Whether removing every candidate would let a download of `reserveBytes` in:
   * under the storage limit as it will stand afterwards, with the system's free
   * space kept. The Automatic limit follows free space and usage, so it drops
   * when models are removed.
   */
  private async evictionMakesRoom(
    candidates: ReadonlyArray<{ id: string; kind: "chat_model" | "image_model"; bytes: number }>,
    before: StorageSummary,
    reserveBytes: number,
    budgetGB: number | undefined,
    budgetOnly = false,
  ): Promise<boolean> {
    let evictable = 0;
    for (const candidate of candidates) {
      evictable += candidate.bytes;
      if (candidate.kind !== "chat_model") continue;
      // Deleting a chat model also removes its vision projector and its cached MLX copy.
      const definition = this.modelManager.getModel(candidate.id)?.definition;
      const mmprojFile = definition ? getMmprojLocalFileName(definition) : null;
      if (mmprojFile) evictable += await sizeOf(path.join(this.paths.modelsDir, mmprojFile));
      const mlxRepos = [getMlxRepoForModel(candidate.id), ...longContextPackRepos(candidate.id)];
      for (const mlxRepo of new Set(mlxRepos)) {
        if (!mlxRepo) continue;
        const mlxHubDir = path.join(this.paths.dataDir, "mlx-cache", "hub");
        evictable += await mlxRepoEffectiveBytes(mlxHubDir, `models--${mlxRepo.replace(/\//g, "--")}`);
      }
    }
    const usedAfter = Math.max(0, before.totalUsedBytes - evictable);
    const freeAfter = before.freeDiskBytes + evictable;
    const limitAfter =
      budgetGB && budgetGB > 0 ? before.budgetBytes : Math.round(smartBudgetGB(freeAfter / GB, usedAfter / GB) * GB);
    const diskFits = budgetOnly || before.freeDiskBytes <= 0 || freeAfter >= reserveBytes + SYSTEM_HEADROOM_BYTES;
    return diskFits && (budgetGB === UNLIMITED_STORAGE_BUDGET_GB || usedAfter + reserveBytes <= limitAfter);
  }

  /** Installed models that may be evicted, least recently used first. */
  private async evictionCandidates(
    protectedIds: ReadonlySet<string> | undefined,
  ): Promise<Array<{ id: string; kind: "chat_model" | "image_model"; bytes: number; lastUsed: number }>> {
    const isProtected = (id: string) => protectedIds?.has(id) === true;
    const lastUsed = async (id: string, localPath: string) =>
      this.getLastUsedAt(id) ?? (await lstat(localPath).then((info) => info.mtimeMs, () => 0));

    const chat = this.modelManager
      .getModels()
      .filter((model: ModelState) => model.status === "installed" && model.localPath);
    // A model added from a file can't be fetched again, so only the person removes it.
    const keepableChat = chat.filter(
      (model) => !model.isActive && !model.isLoading && !isProtected(model.definition.id) && model.definition.source !== "user-file",
    );
    const chatCandidates = await Promise.all(
      keepableChat.map(async (model) => ({
        id: model.definition.id,
        kind: "chat_model" as const,
        bytes: await sizeOf(model.localPath!),
        lastUsed: await lastUsed(model.definition.id, model.localPath!),
      })),
    );
    chatCandidates.sort((a, b) => a.lastUsed - b.lastUsed);
    // Always keep at least one chat model installed: if every installed model is
    // a candidate, the most recently used one stays.
    if (chatCandidates.length >= chat.length) chatCandidates.pop();

    const image = (this.imageRuntime?.getModels() ?? []).filter(
      (model: ImageModelState) => !ACTIVE_DOWNLOAD.has(model.status) && !isProtected(model.definition.id),
    );
    const imageCandidates = (
      await Promise.all(
        image.map(async (model) =>
          model.status === "installed" && model.localPath
            ? {
                id: model.definition.id,
                kind: "image_model" as const,
                bytes: model.definition.sizeBytes,
                lastUsed: await lastUsed(model.definition.id, model.localPath),
              }
            : // Finished parts of a model that stopped part way go first: nothing can use them yet.
              { id: model.definition.id, kind: "image_model" as const, bytes: await this.finishedImageBytes(model), lastUsed: 0 },
        ),
      )
    ).filter((candidate) => candidate.bytes > 0);
    return [...chatCandidates, ...imageCandidates].sort((a, b) => a.lastUsed - b.lastUsed);
  }

  /** Bytes of a picture model's parts that finished downloading, for a model that is not installed. */
  private async finishedImageBytes(model: ImageModelState): Promise<number> {
    let bytes = 0;
    for (const file of model.definition.files ?? []) {
      const size = await sizeOf(path.join(this.paths.imageModelsDir, file.localName));
      if (size === file.sizeBytes) bytes += size;
    }
    return bytes;
  }

  /* ------------------------------ downloads ------------------------------ */

  /**
   * Makes sure `requiredBytes` fit while leaving the system 4 GB. Calls are
   * serialized and atomically record `reservationId` on approval so concurrent
   * downloads cannot double-spend the storage budget or disk headroom.
   */
  ensureSpaceForDownload(
    requiredBytes: number,
    input: Parameters<IStorageManager["ensureSpaceForDownload"]>[1] = {},
  ): Promise<{ ok: boolean; freedBytes: number; message?: string }> {
    const run = this.admissionChain.then(() => this.doEnsureSpaceForDownload(requiredBytes, input));
    this.admissionChain = run.catch(() => undefined);
    return run;
  }

  private async doEnsureSpaceForDownload(
    requiredBytes: number,
    input: Parameters<IStorageManager["ensureSpaceForDownload"]>[1] = {},
  ): Promise<{ ok: boolean; freedBytes: number; message?: string }> {
    const options = this.resolve(input);
    const requested = Math.max(0, requiredBytes);
    await this.reconcileReservations(input.reservationId);
    const budgetEnforced = options.budgetGB !== UNLIMITED_STORAGE_BUDGET_GB;

    const currentEffectiveRequired = async () => {
      await this.reconcileReservations(input.reservationId);
      const pendingOtherBytes = this.totalReservedBytes(input.reservationId);
      return { pendingOtherBytes, effectiveRequired: requested + pendingOtherBytes };
    };

    const fitsBudget = async (): Promise<{ ok: boolean; usedBytes: number; budgetBytes: number; effectiveRequired: number }> => {
      const { pendingOtherBytes, effectiveRequired } = await currentEffectiveRequired();
      if (!budgetEnforced) return { ok: true, usedBytes: 0, budgetBytes: Number.POSITIVE_INFINITY, effectiveRequired };
      const summary = await this.getSummary(options);
      return {
        ok: summary.budgetBytes <= 0 || summary.totalUsedBytes + effectiveRequired <= summary.budgetBytes,
        usedBytes: summary.totalUsedBytes + pendingOtherBytes,
        budgetBytes: summary.budgetBytes,
        effectiveRequired,
      };
    };

    const approve = (freedBytes: number) => {
      if (input.reservationId) this.reserveDownloadBytes(input.reservationId, requested);
      return { ok: true, freedBytes };
    };
    // A download stopped while it waited in line needs no room, and no model is removed for it.
    const stopped = (freedBytes: number) => ({ ok: false, freedBytes, message: "The download was stopped." });
    if (input.signal?.aborted) return stopped(0);

    let free = await getFreeDiskBytes(this.paths.dataDir);
    let budget = await fitsBudget();
    let neededDisk = budget.effectiveRequired + SYSTEM_HEADROOM_BYTES;
    const diskOk = input.budgetOnly || free <= 0 || free >= neededDisk;
    if (diskOk && budget.ok) return approve(0);

    let freedBytes = 0;
    const gentle = await this.runHygiene({ ...options, aggressive: false });
    freedBytes += gentle.freedBytes;
    free = await getFreeDiskBytes(this.paths.dataDir);
    budget = await fitsBudget();
    neededDisk = budget.effectiveRequired + SYSTEM_HEADROOM_BYTES;

    if ((!input.budgetOnly && free > 0 && free < neededDisk) || !budget.ok) {
      if (options.autoCleanupEnabled) {
        if (input.signal?.aborted) return stopped(freedBytes);
        const deep = await this.runHygiene({
          ...options,
          aggressive: true,
          reserveBytes: budget.effectiveRequired,
          budgetOnly: input.budgetOnly,
        });
        freedBytes += deep.freedBytes;
        if (input.signal?.aborted) return stopped(freedBytes);
        free = await getFreeDiskBytes(this.paths.dataDir);
        budget = await fitsBudget();
        neededDisk = budget.effectiveRequired + SYSTEM_HEADROOM_BYTES;
      }
    }

    if (!input.budgetOnly && free > 0 && free < neededDisk) {
      return {
        ok: false,
        freedBytes,
        message: `This download needs ${formatBytes(requiredBytes)} plus ${formatBytes(
          SYSTEM_HEADROOM_BYTES,
        )} kept free for your system, but only ${formatBytes(free)} is available. Remove a model in Storage or free up some disk space.`,
      };
    }
    if (!budget.ok) {
      const remaining = Math.max(0, budget.budgetBytes - budget.usedBytes);
      return {
        ok: false,
        freedBytes,
        message: `This download needs ${formatBytes(requiredBytes)}, which exceeds your ${formatBytes(
          budget.budgetBytes,
        )} storage limit (${formatBytes(remaining)} left). Raise the limit or remove a model in Settings > Storage.`,
      };
    }
    return approve(freedBytes);
  }

  /** Flushes pending metadata. */
  async stop(): Promise<void> {
    await this.flush();
  }

  /** Hardware the manager was created with (for callers that want context in UI copy). */
  getHardware(): HardwareProfile {
    return this.hardware;
  }
}
