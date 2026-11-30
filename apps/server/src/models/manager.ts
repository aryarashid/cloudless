import { EventEmitter } from "node:events";
import { createWriteStream } from "node:fs";
import { mkdir, readdir, rename, rm, stat, truncate } from "node:fs/promises";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import type { HardwareProfile, ModelDefinition, ModelRole, ModelState } from "@cloudless/shared";
import { formatBytes } from "@cloudless/shared";
import type { CloudlessPaths, IModelManager } from "../engineTypes.js";
import { getFreeDiskBytes } from "../hardware/profiler.js";
import { MODEL_CATALOG, recommendModelsForHardware } from "./catalog.js";

const GB = 1024 ** 3;
const PROGRESS_THROTTLE_MS = 150;
const INSTALLED_MIN_RATIO = 0.9;
const DISK_SAFETY_BYTES = 512 * 1024 ** 2;
const MAX_NETWORK_RETRIES = 4;
const USER_AGENT = "Cloudless/1.0 (local model downloader)";

interface ActiveDownload {
  controller: AbortController;
  cancelled: boolean;
  promise: Promise<void>;
}

class DownloadCancelled extends Error {
  constructor() {
    super("Download cancelled");
  }
}

class FatalDownloadError extends Error {}

async function fileSize(filePath: string): Promise<number> {
  try {
    const info = await stat(filePath);
    return info.isFile() ? info.size : 0;
  } catch {
    return 0;
  }
}

function parseTotalFromContentRange(header: string | null): number | null {
  const match = header ? /\/(\d+)\s*$/.exec(header) : null;
  return match ? Number(match[1]) : null;
}

function isAbortError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === "AbortError" || (error as { code?: string }).code === "ABORT_ERR")
  );
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(new DownloadCancelled());
      },
      { once: true },
    );
  });
}

export class ModelManager extends EventEmitter implements IModelManager {
  private readonly states = new Map<string, ModelState>();
  private readonly downloads = new Map<string, ActiveDownload>();
  private readonly lastEmit = new Map<string, number>();
  private initialized = false;

  constructor(
    private readonly paths: CloudlessPaths,
    private readonly hardware: HardwareProfile,
  ) {
    super();
    for (const definition of MODEL_CATALOG) {
      this.states.set(definition.id, {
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
      });
    }
  }

  private finalPath(definition: ModelDefinition): string {
    return path.join(this.paths.modelsDir, definition.hfFile);
  }

  private partPath(definition: ModelDefinition): string {
    return `${this.finalPath(definition)}.part`;
  }

  async initialize(): Promise<void> {
    await mkdir(this.paths.modelsDir, { recursive: true });
    let entries: string[] = [];
    try {
      entries = await readdir(this.paths.modelsDir);
    } catch {
      entries = [];
    }
    const present = new Set(entries);
    let bytesOnDisk = 0;

    for (const state of this.states.values()) {
      if (this.downloads.has(state.definition.id)) continue;
      const { definition } = state;
      const finalPath = this.finalPath(definition);
      const partPath = this.partPath(definition);
      const finalBytes = present.has(definition.hfFile) ? await fileSize(finalPath) : 0;
      const partBytes = present.has(`${definition.hfFile}.part`) ? await fileSize(partPath) : 0;

      if (finalBytes >= definition.sizeBytes * INSTALLED_MIN_RATIO) {
        bytesOnDisk += finalBytes;
        Object.assign(state, {
          status: "installed",
          downloadedBytes: finalBytes,
          totalBytes: finalBytes,
          progress: 1,
          localPath: finalPath,
          error: null,
        } satisfies Partial<ModelState>);
        continue;
      }
      if (finalBytes > 0) {
        // A truncated file with the final name is not trustworthy. Remove it.
        await rm(finalPath, { force: true });
      }
      bytesOnDisk += partBytes;
      Object.assign(state, {
        status: "not_installed",
        downloadedBytes: partBytes,
        totalBytes: definition.sizeBytes,
        progress: Math.min(partBytes / definition.sizeBytes, 0.999),
        localPath: null,
      } satisfies Partial<ModelState>);
    }

    // Count bytes we already hold as available, so the recommendation does not
    // shrink once the trio has been downloaded.
    const effectiveFreeBytes = this.hardware.freeDiskBytes + bytesOnDisk;
    const picks = recommendModelsForHardware({
      ...this.hardware,
      freeDiskBytes: effectiveFreeBytes,
      freeDiskGB: Math.round((effectiveFreeBytes / GB) * 10) / 10,
    });
    const roleById = new Map<string, ModelRole>(picks.map((p) => [p.model.id, p.role]));
    for (const state of this.states.values()) {
      const role = roleById.get(state.definition.id) ?? null;
      state.recommended = role !== null;
      state.recommendedRole = role;
    }

    this.initialized = true;
    this.emitAll();
  }

  getHardware(): HardwareProfile {
    return this.hardware;
  }

  getCatalog(): ModelDefinition[] {
    return [...MODEL_CATALOG];
  }

  getModels(): ModelState[] {
    return [...this.states.values()].map((state) => ({ ...state }));
  }

  getModel(modelId: string): ModelState | undefined {
    const state = this.states.get(modelId);
    return state ? { ...state } : undefined;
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
   * Starts (or resumes) a download and resolves as soon as it is under way.
   * Listen for `model_update` to follow it to `installed` or `error`.
   */
  async startDownload(modelId: string): Promise<ModelState> {
    const state = this.states.get(modelId);
    if (!state) throw new Error(`Unknown model: ${modelId}`);
    if (!this.initialized) await this.initialize();
    if (state.status === "installed" || this.downloads.has(modelId)) return { ...state };

    const controller = new AbortController();
    const download: ActiveDownload = {
      controller,
      cancelled: false,
      promise: Promise.resolve(),
    };
    this.downloads.set(modelId, download);
    this.update(state, {
      status: "queued",
      error: null,
      speedBytesPerSec: 0,
      etaSeconds: null,
    });
    download.promise = this.runDownload(state, download).finally(() => {
      if (this.downloads.get(modelId) === download) this.downloads.delete(modelId);
    });
    return { ...state };
  }

  cancelDownload(modelId: string): void {
    const download = this.downloads.get(modelId);
    if (!download) return;
    download.cancelled = true;
    download.controller.abort();
  }

  async deleteModel(modelId: string): Promise<void> {
    const state = this.states.get(modelId);
    if (!state) throw new Error(`Unknown model: ${modelId}`);
    const download = this.downloads.get(modelId);
    if (download) {
      this.cancelDownload(modelId);
      await download.promise.catch(() => undefined);
    }
    const finalPath = this.finalPath(state.definition);
    const partPath = this.partPath(state.definition);
    // Only ever touch our own files inside the models folder.
    const modelsDir = path.resolve(this.paths.modelsDir) + path.sep;
    for (const target of [finalPath, partPath]) {
      if (path.resolve(target).startsWith(modelsDir)) await rm(target, { force: true });
    }
    this.update(state, {
      status: "not_installed",
      downloadedBytes: 0,
      totalBytes: state.definition.sizeBytes,
      progress: 0,
      speedBytesPerSec: 0,
      etaSeconds: null,
      error: null,
      localPath: null,
      isActive: false,
      isLoading: false,
    });
  }

  private async runDownload(state: ModelState, download: ActiveDownload): Promise<void> {
    const { definition } = state;
    const { signal } = download.controller;
    let attempt = 0;
    let lastPartBytes = await fileSize(this.partPath(definition));
    for (;;) {
      try {
        await this.downloadOnce(state, signal);
        return;
      } catch (error) {
        if (download.cancelled || error instanceof DownloadCancelled || signal.aborted) {
          await rm(this.partPath(definition), { force: true });
          this.update(state, {
            status: "not_installed",
            downloadedBytes: 0,
            progress: 0,
            speedBytesPerSec: 0,
            etaSeconds: null,
            error: null,
          });
          return;
        }
        // A drop after real progress starts a fresh retry budget, so a long
        // download on a flaky connection keeps going.
        const partBytes = await fileSize(this.partPath(definition));
        if (partBytes > lastPartBytes) attempt = 0;
        lastPartBytes = partBytes;
        attempt += 1;
        const message = error instanceof Error ? error.message : String(error);
        if (error instanceof FatalDownloadError || attempt > MAX_NETWORK_RETRIES) {
          this.update(state, {
            status: "error",
            speedBytesPerSec: 0,
            etaSeconds: null,
            error: friendlyError(message),
          });
          return;
        }
        // Transient failure: wait and resume from the partial file.
        this.update(state, { speedBytesPerSec: 0, etaSeconds: null });
        try {
          await sleep(Math.min(1000 * 2 ** (attempt - 1), 15000), signal);
        } catch {
          continue; // the abort is handled at the top of the loop
        }
      }
    }
  }

  private async downloadOnce(state: ModelState, signal: AbortSignal): Promise<void> {
    const { definition } = state;
    const partPath = this.partPath(definition);
    const finalPath = this.finalPath(definition);
    await mkdir(this.paths.modelsDir, { recursive: true });

    let offset = await fileSize(partPath);
    const headers: Record<string, string> = { "User-Agent": USER_AGENT };
    if (offset > 0) headers.Range = `bytes=${offset}-`;

    const response = await fetch(definition.downloadUrl, { headers, redirect: "follow", signal });

    if (response.status === 416) {
      await response.body?.cancel();
      // The partial file already covers the whole range.
      if (offset >= definition.sizeBytes * 0.99) {
        await this.finalize(state, partPath, finalPath, offset);
        return;
      }
      await rm(partPath, { force: true });
      throw new Error("Download restarted after a mismatch");
    }
    if (response.status !== 200 && response.status !== 206) {
      await response.body?.cancel();
      const fatal = response.status === 404 || response.status === 401 || response.status === 403;
      const err = `Download server replied ${response.status}`;
      throw fatal ? new FatalDownloadError(err) : new Error(err);
    }
    if (!response.body) throw new Error("Download returned no data");

    let totalBytes: number;
    if (response.status === 206) {
      totalBytes =
        parseTotalFromContentRange(response.headers.get("content-range")) ??
        offset + Number(response.headers.get("content-length") ?? 0);
    } else {
      // The server ignored our range request; start over.
      if (offset > 0) await truncate(partPath, 0).catch(() => undefined);
      offset = 0;
      totalBytes = Number(response.headers.get("content-length") ?? 0);
    }
    if (!totalBytes || totalBytes < offset) totalBytes = definition.sizeBytes;

    const remaining = totalBytes - offset;
    const freeBytes = await getFreeDiskBytes(this.paths.modelsDir);
    if (freeBytes > 0 && freeBytes < remaining + DISK_SAFETY_BYTES) {
      await response.body.cancel();
      throw new FatalDownloadError(
        `Not enough disk space. ${definition.displayName} needs ${formatBytes(
          remaining + DISK_SAFETY_BYTES,
        )} free, but only ${formatBytes(freeBytes)} is available.`,
      );
    }

    let downloaded = offset;
    const startedAt = Date.now();
    let windowStart = startedAt;
    let windowBytes = 0;
    let speed = 0;
    this.update(state, {
      status: "downloading",
      downloadedBytes: downloaded,
      totalBytes,
      progress: totalBytes > 0 ? downloaded / totalBytes : 0,
      error: null,
    });

    const counter = new Transform({
      transform: (chunk: Buffer, _encoding, callback) => {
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
        const left = totalBytes - downloaded;
        this.update(
          state,
          {
            downloadedBytes: downloaded,
            progress: Math.min(downloaded / totalBytes, 0.999),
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
      { signal },
    ).catch((error: unknown) => {
      if (isAbortError(error)) throw new DownloadCancelled();
      throw error;
    });

    const written = await fileSize(partPath);
    if (written < totalBytes) {
      throw new Error(`Connection dropped at ${formatBytes(written)} of ${formatBytes(totalBytes)}`);
    }
    if (written > totalBytes) {
      await rm(partPath, { force: true });
      throw new Error("Downloaded file was larger than expected; restarting");
    }
    await this.finalize(state, partPath, finalPath, written);
  }

  private async finalize(
    state: ModelState,
    partPath: string,
    finalPath: string,
    size: number,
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
      await rm(partPath, { force: true });
      throw new FatalDownloadError("The downloaded file looks incomplete. Please try again.");
    }
    await rename(partPath, finalPath);
    this.update(state, { status: "installed", localPath: finalPath, error: null });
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
    this.emit("model_update", { ...state });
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
  return message;
}

