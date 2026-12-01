import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { constants as fsConstants, createWriteStream } from "node:fs";
import { access, mkdir, rename, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { promisify } from "node:util";
import type { HardwareProfile, SpeechStatus } from "@cloudless/shared";
import type { CloudlessPaths, ISpeechRuntime } from "../engineTypes.js";

const execFileAsync = promisify(execFile);

/** Max audio upload size: 10 MiB (~5.4 minutes of 16 kHz mono 16-bit PCM WAV). */
export const MAX_SPEECH_WAV_BYTES = 10 * 1024 * 1024;

/** Pinned multilingual Whisper base Q5_1 model (~57 MB), verified live on Hugging Face. */
export const WHISPER_MODEL = Object.freeze({
  fileName: "ggml-base-q5_1.bin",
  sizeBytes: 59_707_625,
  sha256: "422f1ae452ade6f30a004d7e5c6a43195e4433bc370bf23fac9cc591f01a8898",
  revision: "5359861c739e955e79d9a303bcbc70fb988958b1",
  downloadUrl:
    "https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-base-q5_1.bin",
});

const PINNED_FASTER_WHISPER_SPEC = "faster-whisper==1.1.1";
const USER_AGENT = "Cloudless/2.2 (local speech runtime)";
const TRANSCRIBE_TIMEOUT_MS = 90_000;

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

export class SpeechRuntime implements ISpeechRuntime {
  private installing = false;
  private modelDownloadPromise: Promise<string> | null = null;
  private venvInstallPromise: Promise<string> | null = null;
  private transcribeChain: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly paths: CloudlessPaths,
    private readonly hardware: HardwareProfile,
    private readonly options: {
      whisperBin?: string | null;
      uvBin?: string | null;
      allowAutoDownload?: boolean;
    } = {},
  ) {}

  private get whisperModelDir(): string {
    return path.join(this.paths.modelsDir, "whisper");
  }

  private get whisperModelPath(): string {
    return path.join(this.whisperModelDir, WHISPER_MODEL.fileName);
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
    const envBin = process.env.CLOUDLESS_WHISPER_BIN?.trim();
    const binName = process.platform === "win32" ? "whisper-cli.exe" : "whisper-cli";
    const extras = [
      envBin || "",
      path.join(this.paths.runtimeDir, binName),
      ...(process.platform === "darwin" ? ["/opt/homebrew/bin/whisper-cli", "/usr/local/bin/whisper-cli"] : []),
    ];
    return findExecutable([binName, "whisper-cpp"], extras);
  }

  private async findUv(): Promise<string | null> {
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

  private async hasWhisperModel(): Promise<boolean> {
    try {
      const info = await stat(this.whisperModelPath);
      return info.isFile() && info.size >= WHISPER_MODEL.sizeBytes * 0.9;
    } catch {
      return false;
    }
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
      const modelReady = await this.hasWhisperModel();
      return {
        available: true,
        canInstall: false,
        engine: "whisper-cli",
        modelReady,
        installing: this.installing,
        detail: modelReady
          ? "On-device Whisper voice dictation ready."
          : "On-device Whisper voice dictation (downloads a 57 MB model on first use).",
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

  private async ensureWhisperModel(signal?: AbortSignal): Promise<string> {
    if (await this.hasWhisperModel()) return this.whisperModelPath;
    if (this.options.allowAutoDownload === false) {
      throw new Error("Local speech model is not installed.");
    }
    // A request cancelled while the file check ran must not start a download nobody waits for.
    if (signal?.aborted) throw speechAbortError("Voice setup was cancelled.");
    if (!this.modelDownloadPromise) {
      const download = this.downloadWhisperModel().finally(() => {
        if (this.modelDownloadPromise === download) this.modelDownloadPromise = null;
      });
      // Every waiter may leave early, so the shared download must never reject unobserved.
      download.catch(() => undefined);
      this.modelDownloadPromise = download;
    }
    return waitUnlessAborted(this.modelDownloadPromise, signal, "Voice setup was cancelled.");
  }

  private async downloadWhisperModel(): Promise<string> {
    this.installing = true;
    const partPath = `${this.whisperModelPath}.${process.pid}.part`;
    try {
      await mkdir(this.whisperModelDir, { recursive: true });
      const response = await fetch(WHISPER_MODEL.downloadUrl, {
        headers: { "User-Agent": USER_AGENT },
        redirect: "follow",
        signal: AbortSignal.timeout(5 * 60 * 1000),
      });
      if (!response.ok || !response.body) {
        throw new Error(`Could not download the local voice model (${response.status}).`);
      }
      const hash = createHash("sha256");
      const body = Readable.fromWeb(response.body as unknown as WebReadableStream<Uint8Array>);
      body.on("data", (chunk: Buffer) => hash.update(chunk));
      await pipeline(body, createWriteStream(partPath));
      const actualSha = hash.digest("hex");
      if (actualSha !== WHISPER_MODEL.sha256) {
        await rm(partPath, { force: true }).catch(() => undefined);
        throw new Error("The downloaded voice model failed its SHA-256 integrity check.");
      }
      await rename(partPath, this.whisperModelPath);
      return this.whisperModelPath;
    } finally {
      this.installing = false;
      await rm(partPath, { force: true }).catch(() => undefined);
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
  ): Promise<{ text: string; engine: string; durationMs: number }> {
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
  ): Promise<{ text: string; engine: string; durationMs: number }> {
    if (options.signal?.aborted) {
      const err = new Error("Transcription was cancelled.");
      err.name = "AbortError";
      throw err;
    }

    const started = Date.now();
    const language = normalizeSpeechLanguage(options.language);
    const tempWav = path.join(os.tmpdir(), `cloudless-speech-${process.pid}-${randomBytes(8).toString("hex")}.wav`);
    try {
      // Inside the try, so a write that fails partway (a full disk) still removes the recording.
      await writeFile(tempWav, wavBuffer, { mode: 0o600 });
      const whisperCli = await this.findWhisperCli();
      if (whisperCli) {
        const modelPath = await this.ensureWhisperModel(options.signal);
        const threads = String(Math.max(1, Math.min(this.hardware.cpuCores || 4, 8)));
        const { stdout } = await execFileAsync(
          whisperCli,
          ["-m", modelPath, "-l", language, "-t", threads, "-nt", "-np", "-f", tempWav],
          {
            timeout: TRANSCRIBE_TIMEOUT_MS,
            maxBuffer: 2 * 1024 * 1024,
            signal: options.signal,
            windowsHide: true,
          },
        );
        return {
          text: cleanTranscript(stdout),
          engine: "whisper-cli",
          durationMs: Date.now() - started,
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
            timeout: TRANSCRIBE_TIMEOUT_MS,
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
