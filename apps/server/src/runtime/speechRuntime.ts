import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { constants as fsConstants, createReadStream, createWriteStream } from "node:fs";
import { access, mkdir, rename, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { promisify } from "node:util";
import type { HardwareProfile, ModelLicense, SpeechModelInfo, SpeechStatus } from "@cloudless/shared";
import type { CloudlessPaths, ISpeechRuntime } from "../engineTypes.js";
import { getFreeDiskBytes } from "../hardware/profiler.js";

const execFileAsync = promisify(execFile);

/** Max audio upload size: 10 MiB (~5.4 minutes of 16 kHz mono 16-bit PCM WAV). */
export const MAX_SPEECH_WAV_BYTES = 10 * 1024 * 1024;

/**
 * OpenAI states that "Whisper's code and model weights are released under the MIT License" (the
 * README in its repository at this commit, checked 2026-12-02). The ggml files Cloudless downloads
 * are whisper.cpp conversions of those weights and carry the same licence.
 */
const WHISPER_LICENSE = Object.freeze({
  name: "MIT",
  url: "https://github.com/openai/whisper/blob/86098128c0b4f24f0e2aa2994de830614b474227/README.md",
});

/** One whisper.cpp ggml model Cloudless can download for voice dictation. */
export interface WhisperModelDefinition {
  id: string;
  displayName: string;
  fileName: string;
  sizeBytes: number;
  sha256: string;
  revision: string;
  downloadUrl: string;
  /** Total memory (rounded GB, as the hardware profile reports it) this model is picked from. */
  minMemoryGB: number;
  /** Picked only where the graphics chip shares memory and whisper.cpp uses it (Apple silicon). */
  appleSiliconOnly: boolean;
  /**
   * Worst case seconds of work per second of audio with no graphics acceleration. The transcription
   * timeout grows with it, so a long clip on a slow processor finishes instead of being cut off.
   */
  cpuSecondsPerAudioSecond: number;
  license: ModelLicense;
}

const WHISPER_REPO = "ggerganov/whisper.cpp";
const WHISPER_REVISION = "5359861c739e955e79d9a303bcbc70fb988958b1";

function whisperModel(
  definition: Omit<WhisperModelDefinition, "revision" | "downloadUrl" | "license">,
): WhisperModelDefinition {
  return Object.freeze({
    ...definition,
    revision: WHISPER_REVISION,
    downloadUrl: `https://huggingface.co/${WHISPER_REPO}/resolve/${WHISPER_REVISION}/${definition.fileName}`,
    license: WHISPER_LICENSE,
  });
}

/**
 * Multilingual Whisper models by memory, smallest first. Sizes and SHA-256 values come from the
 * Hugging Face LFS pointers at the pinned revision. The first entry is the floor: every computer
 * gets it, and it answers while a bigger one downloads.
 *
 * Large v3 Turbo is picked on Apple silicon only. There whisper.cpp runs it on the graphics chip.
 * Elsewhere the build Cloudless finds may run on the processor alone, where Turbo is slow enough
 * to make dictation feel stuck, so those computers top out at Small.
 */
export const WHISPER_MODEL_CATALOG: readonly WhisperModelDefinition[] = Object.freeze([
  whisperModel({
    id: "whisper-base",
    displayName: "Whisper Base",
    fileName: "ggml-base-q5_1.bin",
    sizeBytes: 59_707_625,
    sha256: "422f1ae452ade6f30a004d7e5c6a43195e4433bc370bf23fac9cc591f01a8898",
    minMemoryGB: 0,
    appleSiliconOnly: false,
    cpuSecondsPerAudioSecond: 0.5,
  }),
  whisperModel({
    id: "whisper-small",
    displayName: "Whisper Small",
    fileName: "ggml-small-q5_1.bin",
    sizeBytes: 190_085_487,
    sha256: "ae85e4a935d7a567bd102fe55afc16bb595bdb618e11b2fc7591bc08120411bb",
    minMemoryGB: 8,
    appleSiliconOnly: false,
    cpuSecondsPerAudioSecond: 1.5,
  }),
  whisperModel({
    id: "whisper-large-v3-turbo",
    displayName: "Whisper Large v3 Turbo",
    fileName: "ggml-large-v3-turbo-q5_0.bin",
    sizeBytes: 574_041_195,
    sha256: "394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2",
    minMemoryGB: 16,
    appleSiliconOnly: true,
    cpuSecondsPerAudioSecond: 4,
  }),
]);

/** The base model every computer gets. Kept as its own export for callers that only need the floor. */
export const WHISPER_MODEL = WHISPER_MODEL_CATALOG[0]!;

/** Room left on the disk after a voice model download. */
const PICK_DISK_HEADROOM_BYTES = 2 * 1024 ** 3;

/**
 * The most accurate Whisper model this computer has the memory and disk room for. A model already
 * on disk counts as fitting the disk, so the pick does not flip once its download lands. Exported
 * for tests.
 */
export function recommendWhisperModel(
  catalog: readonly WhisperModelDefinition[],
  hardware: Pick<HardwareProfile, "totalMemoryGB" | "freeDiskBytes" | "isAppleSilicon">,
  installedIds: ReadonlySet<string> = new Set(),
): WhisperModelDefinition {
  for (let i = catalog.length - 1; i > 0; i -= 1) {
    const model = catalog[i]!;
    if (hardware.totalMemoryGB < model.minMemoryGB) continue;
    if (model.appleSiliconOnly && !hardware.isAppleSilicon) continue;
    if (installedIds.has(model.id) || hardware.freeDiskBytes >= model.sizeBytes + PICK_DISK_HEADROOM_BYTES) {
      return model;
    }
  }
  return catalog[0]!;
}

/** The shortest a transcription may run before it is stopped, as before tiers existed. */
export const MIN_TRANSCRIBE_TIMEOUT_MS = 90_000;
/** Time to load the model and start, on top of the work the audio itself takes. */
const TRANSCRIBE_STARTUP_MS = 60_000;

/** The byte rate in a WAV's "fmt " chunk, which may come after other chunks such as JUNK. 0 when none. */
function wavByteRate(buffer: Buffer): number {
  let offset = 12;
  for (let i = 0; i < 16 && offset + 8 <= buffer.byteLength; i += 1) {
    const id = buffer.toString("ascii", offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    if (id === "fmt ") return offset + 20 <= buffer.byteLength ? buffer.readUInt32LE(offset + 16) : 0;
    offset += 8 + size + (size % 2);
  }
  return 0;
}

/**
 * Seconds of audio in a WAV buffer, from its header's byte rate. The header is not otherwise
 * checked, so a byte rate outside what a recording can have falls back to 16 kHz mono 16-bit.
 */
export function wavDurationSeconds(buffer: Buffer): number {
  const dataBytes = Math.max(0, buffer.byteLength - 44);
  const declared = wavByteRate(buffer);
  const byteRate = declared >= 8_000 && declared <= 768_000 ? declared : 32_000;
  return dataBytes / byteRate;
}

/**
 * How long one transcription may run: model load time plus the audio length times the model's
 * worst case processor speed, never under the old 90 seconds. The upload limit bounds the audio
 * length, so this needs no cap of its own. Exported for tests.
 */
export function transcribeTimeoutMs(
  model: Pick<WhisperModelDefinition, "cpuSecondsPerAudioSecond">,
  audioSeconds: number,
): number {
  const seconds = Number.isFinite(audioSeconds) && audioSeconds > 0 ? audioSeconds : 0;
  const scaled = TRANSCRIBE_STARTUP_MS + Math.ceil(seconds * model.cpuSecondsPerAudioSecond * 1000);
  return Math.max(MIN_TRANSCRIBE_TIMEOUT_MS, scaled);
}

/** A download stops when no bytes arrive for this long. */
const DOWNLOAD_STALL_MS = 60_000;
/** A background download that failed is not tried again for this long. */
const UPGRADE_RETRY_MS = 30 * 60 * 1000;
/** How often a background download checks whether the user paused background downloads. */
const PAUSE_CHECK_MS = 1_000;

/**
 * The engine built into the desktop app comes in two programs on Windows and Linux x64: one that
 * needs AVX2 and a slower one beside it for processors without it. The slow one gets this many
 * times longer before a transcription is stopped.
 */
const COMPAT_SLOWDOWN = 4;

/** True when a program died because the processor lacks an instruction it was built with. */
export function isIllegalInstruction(error: unknown): boolean {
  const failure = error as { signal?: unknown; code?: unknown } | null;
  // Windows reports STATUS_ILLEGAL_INSTRUCTION as the exit code; everywhere else it is a signal.
  return failure?.signal === "SIGILL" || failure?.code === 0xc000001d;
}

/** Waits between download attempts. A drop or stall with no new bytes uses the next entry. */
const DOWNLOAD_RETRY_DELAYS_MS: readonly number[] = [1_000, 3_000, 10_000, 30_000];

/** A download failure another attempt can fix: a drop, a stall or a busy server. */
class DownloadRetryable extends Error {}

/** Filesystem failures that retrying the network cannot fix. */
const FATAL_FILE_ERRORS = new Set(["ENOSPC", "EDQUOT", "EACCES", "EPERM", "EROFS", "EISDIR", "ENOTDIR"]);

function isRetryableDownloadError(error: unknown): boolean {
  if (error instanceof DownloadRetryable) return true;
  if (!(error instanceof Error)) return false;
  if (FATAL_FILE_ERRORS.has((error as { code?: string }).code ?? "")) return false;
  // Plain Errors are our own fatal ones (HTTP 4xx, a wrong size). Network failures come from fetch
  // and the body stream as TypeError("fetch failed") or "terminated".
  return error instanceof TypeError || /terminated|ECONNRESET|ETIMEDOUT|EPIPE|socket|other side closed/i.test(
    `${error.message} ${String((error as { cause?: unknown }).cause ?? "")}`,
  );
}

async function sizeOnDisk(file: string): Promise<number> {
  return stat(file).then((info) => info.size, () => 0);
}

/** Waits `ms`, or rejects at once when `signal` aborts. */
function sleepUnlessAborted(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** A background download stopped because the user paused background downloads. */
class DownloadPaused extends Error {
  constructor() {
    super("Background downloads are paused.");
  }
}

const PINNED_FASTER_WHISPER_SPEC = "faster-whisper==1.1.1";
const USER_AGENT = "Cloudless/2.2 (local speech runtime)";

/**
 * The Faster-Whisper fallback stays on base. It loads its model by name inside the timed
 * transcription call, so a bigger model would download there: from an unpinned repository, with no
 * SHA-256 check, and counted against the transcription timeout. Tiers apply to whisper-cli only.
 */
const FASTER_WHISPER_SCRIPT = [
  "import sys",
  "from faster_whisper import WhisperModel",
  "wav_path, lang = sys.argv[1], sys.argv[2]",
  "model = WhisperModel('base', device='cpu', compute_type='int8')",
  "segments, _ = model.transcribe(wav_path, language=None if lang == 'auto' else lang, vad_filter=True)",
  "print(' '.join(s.text.strip() for s in segments).strip())",
].join("\n");

async function isExecutable(filePath: string): Promise<boolean> {
  try {
    const info = await stat(filePath);
    if (!info.isFile()) return false;
    if (process.platform === "win32") return true;
    await access(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function findExecutable(names: readonly string[], extraPaths: readonly string[] = []): Promise<string | null> {
  for (const candidate of extraPaths) {
    if (candidate && (await isExecutable(candidate))) return candidate;
  }
  const pathDirs = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (await isExecutable(candidate)) return candidate;
    }
  }
  return null;
}

/** Validates a RIFF/WAVE header and enforces the maximum WAV payload limit. */
export function validateWavBuffer(buffer: Buffer): { ok: true } | { ok: false; error: string } {
  if (!Buffer.isBuffer(buffer) || buffer.byteLength < 44) {
    return { ok: false, error: "Audio recording is too short or empty." };
  }
  if (buffer.byteLength > MAX_SPEECH_WAV_BYTES) {
    return { ok: false, error: "Audio recording exceeds the 10 MB local transcription limit." };
  }
  if (buffer.subarray(0, 4).toString("ascii") !== "RIFF" || buffer.subarray(8, 12).toString("ascii") !== "WAVE") {
    return { ok: false, error: "Audio must be a valid WAV recording." };
  }
  return { ok: true };
}

/** Normalizes a BCP-47 locale like "en-US" to a safe Whisper language code or "auto". */
export function normalizeSpeechLanguage(input?: string): string {
  const cleaned = (input ?? "").trim().toLowerCase();
  if (!cleaned || cleaned === "auto") return "auto";
  const primary = cleaned.split(/[-_]/)[0] ?? "";
  return /^[a-z]{2,3}$/.test(primary) ? primary : "auto";
}

/** Strips common Whisper non-speech markers and normalizes spacing. */
export function cleanTranscript(raw: string): string {
  return raw
    .replace(/\[(?:BLANK_AUDIO|MUSIC|APPLAUSE|LAUGHTER|SILENCE|INAUDIBLE|NOISE|SOUND)\]/gi, " ")
    .replace(/\((?:music|applause|laughter|silence|inaudible|blank audio)\)/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function speechAbortError(message: string): Error {
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}

/**
 * Waits for shared setup work, but lets one caller leave as soon as its own request is cancelled.
 * The shared work itself keeps running for whoever needs it next.
 */
export function waitUnlessAborted<T>(work: Promise<T>, signal: AbortSignal | undefined, message: string): Promise<T> {
  if (!signal) return work;
  if (signal.aborted) return Promise.reject(speechAbortError(message));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(speechAbortError(message));
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(
      (result) => {
        signal.removeEventListener("abort", onAbort);
        resolve(result);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function speechModelInfo(model: WhisperModelDefinition): SpeechModelInfo {
  return { id: model.id, displayName: model.displayName, license: model.license };
}

export class SpeechRuntime implements ISpeechRuntime {
  /** True while dictation waits on setup: the first model download or the Faster-Whisper install. */
  private installing = false;
  /** Model downloads in flight, one per model, shared by every request that needs it. */
  private readonly modelDownloads = new Map<string, Promise<string>>();
  /** When a background download of a bigger model last failed, so it is not retried on every request. */
  private readonly upgradeFailedAt = new Map<string, number>();
  private venvInstallPromise: Promise<string> | null = null;
  private transcribeChain: Promise<unknown> = Promise.resolve();
  /**
   * Whether this processor runs the built-in engine's fast program. Unknown until the first
   * transcription, and only asked where a slower program sits beside it.
   */
  private builtInSpeed: "fast" | "compat" | "unknown" = "unknown";
  private readonly catalog: readonly WhisperModelDefinition[];
  /** True while the user has paused background downloads in Cloudless. */
  private downloadsPaused: () => boolean = () => false;
  /**
   * A connection with no new bytes for `stallMs` is dropped and resumed. Attempts that receive
   * nothing new wait out `retryDelaysMs` in turn; before the first byte only the first entry applies.
   */
  private readonly downloadPacing: { stallMs: number; retryDelaysMs: readonly number[] };

  constructor(
    private readonly paths: CloudlessPaths,
    private readonly hardware: HardwareProfile,
    private readonly options: {
      whisperBin?: string | null;
      /** The engine built into the desktop app. Defaults to CLOUDLESS_BUNDLED_WHISPER_CLI. */
      bundledWhisperBin?: string | null;
      uvBin?: string | null;
      allowAutoDownload?: boolean;
      /** Smallest first, as in WHISPER_MODEL_CATALOG. Tests pass their own. */
      catalog?: readonly WhisperModelDefinition[];
      /** Free bytes on the disk that holds `dir`, read at each pick. Tests pass their own. */
      freeDiskBytes?: (dir: string) => Promise<number>;
      /** Model download pacing. Tests shorten it. */
      download?: { stallMs?: number; retryDelaysMs?: readonly number[] };
    } = {},
  ) {
    this.catalog = options.catalog && options.catalog.length > 0 ? options.catalog : WHISPER_MODEL_CATALOG;
    this.downloadPacing = {
      stallMs: options.download?.stallMs ?? DOWNLOAD_STALL_MS,
      retryDelaysMs: options.download?.retryDelaysMs ?? DOWNLOAD_RETRY_DELAYS_MS,
    };
  }

  /** Lets the app's pause of background downloads hold back a bigger speech model too. */
  setDownloadsPaused(paused: () => boolean): void {
    this.downloadsPaused = paused;
  }

  private get floorModel(): WhisperModelDefinition {
    return this.catalog[0]!;
  }

  private get whisperModelDir(): string {
    return path.join(this.paths.modelsDir, "whisper");
  }

  private whisperModelPath(model: WhisperModelDefinition): string {
    return path.join(this.whisperModelDir, model.fileName);
  }

  private get speechVenvDir(): string {
    return path.join(this.paths.runtimeDir, "speech");
  }

  private get speechVenvPython(): string {
    return process.platform === "win32"
      ? path.join(this.speechVenvDir, "Scripts", "python.exe")
      : path.join(this.speechVenvDir, "bin", "python");
  }

  private async findWhisperCli(): Promise<string | null> {
    if (this.options.whisperBin !== undefined) {
      return this.options.whisperBin && (await isExecutable(this.options.whisperBin))
        ? this.options.whisperBin
        : null;
    }
    if (process.env.CLOUDLESS_MAC_APP_STORE === "1") {
      const bundled = this.builtInWhisper()?.fast;
      return bundled && await isExecutable(bundled) ? bundled : null;
    }
    const envBin = process.env.CLOUDLESS_WHISPER_BIN?.trim();
    const binName = process.platform === "win32" ? "whisper-cli.exe" : "whisper-cli";
    const builtIn = this.builtInWhisper();
    const extras = [
      // A program the person chose wins. Then the one built into the app, so dictation needs no
      // install and behaves the same on every computer. Then whatever is already on this one.
      envBin || "",
      (this.builtInSpeed === "compat" ? builtIn?.compat : builtIn?.fast) ?? "",
      path.join(this.paths.runtimeDir, binName),
      ...(process.platform === "darwin" ? ["/opt/homebrew/bin/whisper-cli", "/usr/local/bin/whisper-cli"] : []),
    ];
    return findExecutable([binName, "whisper-cpp"], extras);
  }

  /** The engine built into the desktop app, and the slower program beside it for older processors. */
  private builtInWhisper(): { fast: string; compat: string } | null {
    const fast = this.options.bundledWhisperBin !== undefined
      ? this.options.bundledWhisperBin
      : process.env.CLOUDLESS_BUNDLED_WHISPER_CLI?.trim();
    if (!fast) return null;
    return { fast, compat: path.join(path.dirname(fast), `whisper-cli-compat${path.extname(fast)}`) };
  }

  /** True when `program` is the built-in fast program and its slower stand-in is there to fall back to. */
  private async hasCompatFallback(program: string): Promise<boolean> {
    const builtIn = this.builtInWhisper();
    return !!builtIn && program === builtIn.fast && (await isExecutable(builtIn.compat));
  }

  private async findUv(): Promise<string | null> {
    if (process.env.CLOUDLESS_MAC_APP_STORE === "1") return null;
    if (this.options.uvBin !== undefined) {
      return this.options.uvBin && (await isExecutable(this.options.uvBin)) ? this.options.uvBin : null;
    }
    const binName = process.platform === "win32" ? "uv.exe" : "uv";
    const extras = [
      ...(process.platform === "darwin"
        ? ["/opt/homebrew/bin/uv", "/usr/local/bin/uv", path.join(os.homedir(), ".local", "bin", "uv")]
        : [path.join(os.homedir(), ".local", "bin", "uv")]),
    ];
    return findExecutable([binName], extras);
  }

  /** A model file only gets its final name after its SHA-256 check, so the right size means verified. */
  private async hasWhisperModel(model: WhisperModelDefinition = this.floorModel): Promise<boolean> {
    try {
      const info = await stat(this.whisperModelPath(model));
      return info.isFile() && info.size === model.sizeBytes;
    } catch {
      return false;
    }
  }

  /** The model this computer should end up using. */
  private async targetWhisperModel(): Promise<WhisperModelDefinition> {
    // A processor that needs the slower program would make a bigger model feel stuck.
    if (this.builtInSpeed === "compat") return this.floorModel;
    const installed = new Set<string>();
    for (const model of this.catalog) {
      // A model already downloading counts as having its room, so a partly written file does not
      // make the pick step down and start a second, smaller download beside it.
      if (this.modelDownloads.has(model.id) || (await this.hasWhisperModel(model))) installed.add(model.id);
    }
    // The disk can fill after startup, so read free space now, not from the startup profile.
    const freeDiskBytes = await (this.options.freeDiskBytes ?? getFreeDiskBytes)(this.whisperModelDir);
    return recommendWhisperModel(this.catalog, { ...this.hardware, freeDiskBytes }, installed);
  }

  /** The best model on disk at or below the target, or null when none is there yet. */
  private async readyWhisperModel(target: WhisperModelDefinition): Promise<WhisperModelDefinition | null> {
    const top = this.catalog.findIndex((model) => model.id === target.id);
    for (let i = top; i >= 0; i -= 1) {
      const model = this.catalog[i]!;
      if (await this.hasWhisperModel(model)) return model;
    }
    return null;
  }

  private async hasFasterWhisper(): Promise<boolean> {
    if (!(await isExecutable(this.speechVenvPython))) return false;
    try {
      await execFileAsync(this.speechVenvPython, ["-c", "import faster_whisper"], {
        timeout: 10_000,
        windowsHide: true,
      });
      return true;
    } catch {
      return false;
    }
  }

  async getStatus(): Promise<SpeechStatus> {
    const whisperCli = await this.findWhisperCli();
    if (whisperCli) {
      const target = await this.targetWhisperModel();
      const ready = await this.readyWhisperModel(target);
      const upgrading = !!ready && ready.id !== target.id && this.modelDownloads.has(target.id);
      const firstSize = Math.round(this.floorModel.sizeBytes / 1024 ** 2);
      return {
        available: true,
        canInstall: false,
        engine: "whisper-cli",
        modelReady: !!ready,
        installing: this.installing,
        detail: !ready
          ? `On-device Whisper voice dictation (downloads a ${firstSize} MB model on first use).`
          : upgrading
            ? "On-device Whisper voice dictation ready. A more accurate model is downloading in the background."
            : "On-device Whisper voice dictation ready.",
        model: speechModelInfo(ready ?? this.floorModel),
        upgrading,
      };
    }

    if (await this.hasFasterWhisper()) {
      return {
        available: true,
        canInstall: false,
        engine: "faster-whisper",
        modelReady: true,
        installing: this.installing,
        detail: "On-device Faster-Whisper voice dictation ready.",
      };
    }

    const uv = await this.findUv();
    if (uv) {
      return {
        available: false,
        canInstall: true,
        engine: null,
        modelReady: false,
        installing: this.installing,
        detail: "On-device Whisper can be installed automatically on first use.",
      };
    }

    return {
      available: false,
      canInstall: false,
      engine: null,
      modelReady: false,
      installing: this.installing,
      detail: "Install whisper-cpp or uv to enable on-device voice dictation.",
    };
  }

  /**
   * The model to transcribe with now. When the target model is not on disk yet, this answers with
   * the best smaller one and starts the target's download in the background. Only when no model is
   * on disk does the request wait, for the base model, as before tiers existed.
   */
  private async ensureWhisperModel(
    signal?: AbortSignal,
    options: { holdUpgrade?: boolean } = {},
  ): Promise<{ model: WhisperModelDefinition; modelPath: string }> {
    const target = await this.targetWhisperModel();
    const ready = await this.readyWhisperModel(target);
    // `holdUpgrade`: the bigger model waits until the first transcription shows this processor is
    // fast enough for it. The next dictation starts it.
    const upgrade = () => {
      if (!options.holdUpgrade) this.startBackgroundDownload(target);
    };
    if (ready) {
      if (ready.id !== target.id && !signal?.aborted) upgrade();
      return { model: ready, modelPath: this.whisperModelPath(ready) };
    }
    if (this.options.allowAutoDownload === false) {
      throw new Error("Local speech model is not installed.");
    }
    // A request cancelled while the file check ran must not start a download nobody waits for.
    if (signal?.aborted) throw speechAbortError("Voice setup was cancelled.");
    const floor = this.floorModel;
    const modelPath = await waitUnlessAborted(this.downloadOnce(floor, false), signal, "Voice setup was cancelled.");
    if (target.id !== floor.id) upgrade();
    return { model: floor, modelPath };
  }

  /** Starts a bigger model's download without waiting on it. A failure waits a while before the next try. */
  private startBackgroundDownload(model: WhisperModelDefinition): void {
    if (this.options.allowAutoDownload === false || this.modelDownloads.has(model.id)) return;
    // Paused downloads hold the upgrade back. The next dictation after a resume starts it.
    if (this.downloadsPaused()) return;
    const failedAt = this.upgradeFailedAt.get(model.id);
    if (failedAt !== undefined && Date.now() - failedAt < UPGRADE_RETRY_MS) return;
    this.downloadOnce(model, true).then(
      () => this.upgradeFailedAt.delete(model.id),
      (error: unknown) => {
        // A pause is not a failure: the next dictation after a resume starts the download again.
        if (error instanceof DownloadPaused) return;
        this.upgradeFailedAt.set(model.id, Date.now());
        console.warn(
          `Cloudless could not download ${model.displayName} for voice dictation:`,
          error instanceof Error ? error.message : String(error),
        );
      },
    );
  }

  /** One download per model at a time, shared by everyone who needs it. */
  private downloadOnce(model: WhisperModelDefinition, background: boolean): Promise<string> {
    const existing = this.modelDownloads.get(model.id);
    if (existing) return existing;
    const download = this.downloadWhisperModel(model, background).finally(() => {
      if (this.modelDownloads.get(model.id) === download) this.modelDownloads.delete(model.id);
    });
    // Every waiter may leave early, so the shared download must never reject unobserved.
    download.catch(() => undefined);
    this.modelDownloads.set(model.id, download);
    return download;
  }

  private async downloadWhisperModel(model: WhisperModelDefinition, background: boolean): Promise<string> {
    // A background download leaves dictation working, so it does not count as setup.
    if (!background) this.installing = true;
    const finalPath = this.whisperModelPath(model);
    const partPath = `${finalPath}.${process.pid}.part`;
    // A background download also stops when the user pauses background downloads.
    const paused = new AbortController();
    const pauseTimer = background
      ? setInterval(() => {
          if (this.downloadsPaused()) paused.abort(new DownloadPaused());
        }, PAUSE_CHECK_MS)
      : undefined;
    const { retryDelaysMs } = this.downloadPacing;
    try {
      await mkdir(this.whisperModelDir, { recursive: true });
      // A drop or stall picks up from the bytes already on disk instead of starting over. Only a new
      // high-water mark resets the retry budget, so a server that ignores Range and drops at varying
      // points cannot keep the loop going forever.
      let failuresWithoutProgress = 0;
      let mostBytes = 0;
      for (;;) {
        try {
          await this.downloadWhisperAttempt(model, partPath, paused.signal);
          break;
        } catch (error) {
          if (paused.signal.aborted) throw error;
          const after = await sizeOnDisk(partPath);
          failuresWithoutProgress = after > mostBytes ? 0 : failuresWithoutProgress + 1;
          mostBytes = Math.max(mostBytes, after);
          // Before the first byte, allow one quick retry only, so being offline is not a long wait.
          const budget = mostBytes > 0 ? retryDelaysMs.length : Math.min(1, retryDelaysMs.length);
          if (!isRetryableDownloadError(error) || failuresWithoutProgress > budget) throw error;
          await sleepUnlessAborted(retryDelaysMs[Math.max(0, failuresWithoutProgress - 1)] ?? 0, paused.signal);
        }
      }
      // One stream no longer covers every byte, so the check reads the finished file.
      const hash = createHash("sha256");
      for await (const chunk of createReadStream(partPath)) hash.update(chunk as Buffer);
      if (hash.digest("hex") !== model.sha256) {
        throw new Error("The downloaded voice model failed its SHA-256 integrity check.");
      }
      await rename(partPath, finalPath);
      return finalPath;
    } catch (error) {
      if (paused.signal.aborted) throw new DownloadPaused();
      throw error;
    } finally {
      clearInterval(pauseTimer);
      if (!background) this.installing = false;
      await rm(partPath, { force: true }).catch(() => undefined);
    }
  }

  /** One request, resuming from the bytes in `partPath`. Resolves once the file has all its bytes. */
  private async downloadWhisperAttempt(model: WhisperModelDefinition, partPath: string, paused: AbortSignal): Promise<void> {
    let offset = await sizeOnDisk(partPath);
    if (offset > model.sizeBytes) {
      await rm(partPath, { force: true });
      offset = 0;
    }
    // Stop only when the connection goes quiet, so a big file on a slow but steady link still lands.
    const stalled = new AbortController();
    const stallTimer = setTimeout(() => stalled.abort(), this.downloadPacing.stallMs);
    try {
      const headers: Record<string, string> = { "User-Agent": USER_AGENT };
      if (offset > 0) headers.Range = `bytes=${offset}-`;
      const response = await fetch(model.downloadUrl, {
        headers,
        redirect: "follow",
        signal: AbortSignal.any([stalled.signal, paused]),
      });
      if (response.status === 416) {
        // The bytes on disk do not fit the file the server has. Start over.
        await response.body?.cancel().catch(() => undefined);
        await rm(partPath, { force: true });
        throw new DownloadRetryable("The voice model download restarted after a size mismatch.");
      }
      if (!response.ok || !response.body) {
        await response.body?.cancel().catch(() => undefined);
        const message = `Could not download the local voice model (${response.status}).`;
        if (response.status >= 500 || response.status === 408) throw new DownloadRetryable(message);
        throw new Error(message);
      }
      if (response.status === 206) {
        const range = /^bytes (\d+)-\d+\/(\d+|\*)$/i.exec(response.headers.get("content-range")?.trim() ?? "");
        if (!range || Number(range[1]) !== offset) {
          await response.body.cancel().catch(() => undefined);
          await rm(partPath, { force: true });
          throw new DownloadRetryable("The voice model download restarted after a range mismatch.");
        }
      } else {
        // A full reply: the server ignored the Range header, or there was nothing to resume.
        offset = 0;
      }
      let received = offset;
      const body = Readable.fromWeb(response.body as unknown as WebReadableStream<Uint8Array>);
      body.on("data", (chunk: Buffer) => {
        received += chunk.length;
        stallTimer.refresh();
        // The pinned size bounds the file, so a wrong or endless reply cannot fill the disk.
        if (received > model.sizeBytes) {
          body.destroy(new Error("The downloaded voice model is larger than expected."));
        }
      });
      await pipeline(body, createWriteStream(partPath, { flags: offset > 0 ? "a" : "w" }), { signal: paused });
      // The pinned size says when the file is whole, so a reply that ends early without saying its
      // length still resumes instead of failing the checksum.
      if (received < model.sizeBytes) {
        throw new DownloadRetryable(`The voice model download ended early at ${received} bytes.`);
      }
    } catch (error) {
      if (stalled.signal.aborted && !paused.aborted) {
        throw new DownloadRetryable("The voice model download stalled.");
      }
      throw error;
    } finally {
      clearTimeout(stallTimer);
    }
  }

  private async ensureFasterWhisper(uvPath: string, signal?: AbortSignal): Promise<string> {
    if (await this.hasFasterWhisper()) return this.speechVenvPython;
    if (signal?.aborted) throw speechAbortError("Voice setup was cancelled.");
    if (!this.venvInstallPromise) {
      const install = (async () => {
        this.installing = true;
        try {
          await mkdir(this.paths.runtimeDir, { recursive: true });
          await execFileAsync(uvPath, ["venv", "--clear", this.speechVenvDir], {
            timeout: 120_000,
            windowsHide: true,
          });
          await execFileAsync(
            uvPath,
            ["pip", "install", "--python", this.speechVenvPython, PINNED_FASTER_WHISPER_SPEC],
            { timeout: 5 * 60 * 1000, windowsHide: true },
          );
          return this.speechVenvPython;
        } finally {
          this.installing = false;
        }
      })().finally(() => {
        if (this.venvInstallPromise === install) this.venvInstallPromise = null;
      });
      // The install keeps going for the next request even when this one is cancelled.
      install.catch(() => undefined);
      this.venvInstallPromise = install;
    }
    return waitUnlessAborted(this.venvInstallPromise, signal, "Voice setup was cancelled.");
  }

  transcribeWav(
    wavBuffer: Buffer,
    options: { language?: string; signal?: AbortSignal } = {},
  ): Promise<{ text: string; engine: string; durationMs: number; model?: string }> {
    const check = validateWavBuffer(wavBuffer);
    if (!check.ok) return Promise.reject(new Error(check.error));
    if (options.signal?.aborted) {
      const err = new Error("Transcription was cancelled.");
      err.name = "AbortError";
      return Promise.reject(err);
    }

    let started = false;
    const run = this.transcribeChain.then(() => {
      started = true;
      return this.runTranscription(wavBuffer, options);
    });
    this.transcribeChain = run.catch(() => undefined);
    const signal = options.signal;
    if (!signal) return run;
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        if (started) return;
        const err = new Error("Transcription was cancelled.");
        err.name = "AbortError";
        reject(err);
      };
      signal.addEventListener("abort", onAbort, { once: true });
      run.then(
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

  private async runTranscription(
    wavBuffer: Buffer,
    options: { language?: string; signal?: AbortSignal } = {},
  ): Promise<{ text: string; engine: string; durationMs: number; model?: string }> {
    if (options.signal?.aborted) {
      const err = new Error("Transcription was cancelled.");
      err.name = "AbortError";
      throw err;
    }

    const started = Date.now();
    const language = normalizeSpeechLanguage(options.language);
    const audioSeconds = wavDurationSeconds(wavBuffer);
    const tempWav = path.join(os.tmpdir(), `cloudless-speech-${process.pid}-${randomBytes(8).toString("hex")}.wav`);
    try {
      // Inside the try, so a write that fails partway (a full disk) still removes the recording.
      await writeFile(tempWav, wavBuffer, { mode: 0o600 });
      const whisperCli = await this.findWhisperCli();
      if (whisperCli) {
        const untried = this.builtInSpeed === "unknown" && (await this.hasCompatFallback(whisperCli));
        const { model, modelPath } = await this.ensureWhisperModel(options.signal, { holdUpgrade: untried });
        const threads = String(Math.max(1, Math.min(this.hardware.cpuCores || 4, 8)));
        const run = (program: string, slowdown: number) =>
          execFileAsync(program, ["-m", modelPath, "-l", language, "-t", threads, "-nt", "-np", "-f", tempWav], {
            timeout: transcribeTimeoutMs(
              { cpuSecondsPerAudioSecond: model.cpuSecondsPerAudioSecond * slowdown },
              audioSeconds,
            ),
            maxBuffer: 2 * 1024 * 1024,
            signal: options.signal,
            windowsHide: true,
          });
        let stdout: string;
        try {
          ({ stdout } = await run(whisperCli, this.builtInSpeed === "compat" ? COMPAT_SLOWDOWN : 1));
          if (untried) this.builtInSpeed = "fast";
        } catch (error) {
          // The fast program needs AVX2. On a processor without it, the slower one takes over from
          // here on, with the base model.
          if (!untried || !isIllegalInstruction(error)) throw error;
          this.builtInSpeed = "compat";
          ({ stdout } = await run(this.builtInWhisper()!.compat, COMPAT_SLOWDOWN));
        }
        return {
          text: cleanTranscript(stdout),
          engine: "whisper-cli",
          durationMs: Date.now() - started,
          model: model.id,
        };
      }

      const uvPath = await this.findUv();
      if ((await this.hasFasterWhisper()) || uvPath) {
        const pythonBin = (await this.hasFasterWhisper())
          ? this.speechVenvPython
          : await this.ensureFasterWhisper(uvPath!, options.signal);
        const { stdout } = await execFileAsync(
          pythonBin,
          ["-c", FASTER_WHISPER_SCRIPT, tempWav, language],
          {
            // Faster-Whisper always runs base (see FASTER_WHISPER_SCRIPT).
            timeout: transcribeTimeoutMs(WHISPER_MODEL, audioSeconds),
            maxBuffer: 2 * 1024 * 1024,
            signal: options.signal,
            windowsHide: true,
            env: {
              ...process.env,
              HF_HOME: path.join(this.paths.dataDir, "whisper-cache"),
            },
          },
        );
        return {
          text: cleanTranscript(stdout),
          engine: "faster-whisper",
          durationMs: Date.now() - started,
        };
      }

      throw new Error("On-device voice dictation isn't available on this computer yet.");
    } finally {
      await rm(tempWav, { force: true }).catch(() => undefined);
    }
  }
}
