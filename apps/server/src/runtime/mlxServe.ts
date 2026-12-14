import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { access, constants as fsConstants, mkdir, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/**
 * mlx-serve (github.com/ddalcu/mlx-serve, MIT), the long-context MLX engine. It runs Qwen 4's
 * sparse attention and MTP head natively, which mlx-lm 0.32.2 cannot load. Pinned to one release
 * asset by sha256, like the llama.cpp tarball. v26.12.4 carries the shared-prefix (#1692) and
 * memory (#1752) work the December 2026 eval measured.
 */
export const PINNED_MLX_SERVE = Object.freeze({
  tag: "v26.12.4",
  url: "https://github.com/ddalcu/mlx-serve/releases/download/v26.12.4/mlx-serve-bin-macos-arm64.tar.gz",
  sha256: "6af05dfbe960ebcc3a172fa1fcd4662fc9b3471bb8bd031da125eaaa748ca2fa",
  bytes: 98_356_049,
  /** Folder inside the tarball. */
  folder: "mlx-serve-macos-arm64",
  /** The binary's LC_BUILD_VERSION minos. */
  minMacOS: Object.freeze([26, 2] as const),
});

/** Environment variable that carries the per-launch API key, so it never shows in `ps`. */
export const MLX_SERVE_KEY_ENV = "CLOUDLESS_MLX_SERVE_KEY";

const DOWNLOAD_STALL_MS = 60_000;
const USER_AGENT = "Cloudless";

/** "26.2.1" gives [26, 2]. Anything else gives null. */
export function parseMacOSVersion(text: string | null | undefined): [number, number] | null {
  const match = /^\s*(\d+)(?:\.(\d+))?/.exec(text ?? "");
  if (!match) return null;
  return [Number(match[1]), Number(match[2] ?? 0)];
}

export function macOSRunsMlxServe(version: readonly [number, number] | null): boolean {
  if (!version) return false;
  const [major, minor] = version;
  const [needMajor, needMinor] = PINNED_MLX_SERVE.minMacOS;
  return major > needMajor || (major === needMajor && minor >= needMinor);
}

/**
 * Whether this copy of Cloudless may run mlx-serve on this macOS. It needs macOS 26.2. The direct
 * download fetches the pinned release; the Mac App Store build may not download code, so there it runs
 * only from the sandboxed helper the app carries (CLOUDLESS_MLX_SERVE_PATH).
 */
export function mlxServeAllowed(env: NodeJS.ProcessEnv, version: readonly [number, number] | null): boolean {
  if (env.CLOUDLESS_DISABLE_MLX_SERVE === "1") return false;
  if (env.CLOUDLESS_MAC_APP_STORE === "1" && !env.CLOUDLESS_MLX_SERVE_PATH?.trim()) return false;
  return macOSRunsMlxServe(version);
}

/** The macOS product version from `sw_vers`, or null off macOS or when it cannot be read. */
export async function detectMacOSVersion(platform: NodeJS.Platform = process.platform): Promise<[number, number] | null> {
  if (platform !== "darwin") return null;
  try {
    const { stdout } = await execFileAsync("/usr/bin/sw_vers", ["-productVersion"], { timeout: 5000, encoding: "utf8" });
    return parseMacOSVersion(stdout);
  } catch {
    return null;
  }
}

export interface MlxServeArgsInput {
  modelDir: string;
  port: number;
  contextSize: number;
  kvQuant: "off" | "8";
  logFile: string;
  /** Seconds a request may go without a token before mlx-serve drops it. Its default (300) is shorter than a cold 1M prefill. */
  stallSeconds: number;
}

/**
 * The mlx-serve argument list for one model. An argv array, never a shell string.
 * - Loopback only. mlx-serve binds 0.0.0.0 by default.
 * - The API key comes from the environment and is required from localhost too, as with llama-server.
 * - No plugins, no vision encoder (picture turns go to llama.cpp with the projector), and the Mac
 *   may sleep as it does with the other engines.
 * - One chat at a time. MTP drafting, prompt lookup and the in-memory prefix cache stay at their
 *   defaults, which are on.
 * - `--metrics` serves /metrics.json (behind the key), which reports how far a long prefill has read,
 *   so Cloudless can tell a slow prompt from a hung engine.
 */
export function buildMlxServeArgs(input: MlxServeArgsInput): string[] {
  return [
    "--model",
    input.modelDir,
    "--host",
    "127.0.0.1",
    "--port",
    String(input.port),
    "--ctx-size",
    String(input.contextSize),
    "--max-concurrent",
    "1",
    "--kv-quant",
    input.kvQuant,
    "--api-key-env",
    MLX_SERVE_KEY_ENV,
    "--api-key-strict",
    "--no-plugins",
    "--no-vision",
    "--no-prevent-sleep",
    "--metrics",
    "--timeout",
    String(input.stallSeconds),
    "--log-file",
    input.logFile,
  ];
}

async function isExecutable(file: string): Promise<boolean> {
  try {
    const info = await stat(file);
    if (!info.isFile()) return false;
    await access(file, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function abortError(): Error {
  const error = new Error("The request was stopped.");
  error.name = "AbortError";
  return error;
}

export interface MlxServeInstallOptions {
  /** Where versioned engine folders live (Cloudless's runtime folder). */
  runtimeDir: string;
  signal?: AbortSignal;
  onProgress?: (fraction: number) => void;
  /** Tests swap the download. */
  fetchImpl?: typeof fetch;
  env?: NodeJS.ProcessEnv;
}

/** Path of the pinned binary once installed. */
export function mlxServeBinaryPath(runtimeDir: string): string {
  return path.join(runtimeDir, "mlx-serve", PINNED_MLX_SERVE.tag, PINNED_MLX_SERVE.folder, "mlx-serve");
}

/**
 * Returns the mlx-serve binary, downloading the pinned release first when it is missing.
 * CLOUDLESS_MLX_SERVE_PATH points at a build of your own instead (development).
 * The tarball is checked against its sha256 before anything in it is unpacked.
 */
export async function ensureMlxServe(options: MlxServeInstallOptions): Promise<string> {
  const env = options.env ?? process.env;
  const override = env.CLOUDLESS_MLX_SERVE_PATH?.trim();
  if (override) {
    if (await isExecutable(override)) return override;
    throw new Error("CLOUDLESS_MLX_SERVE_PATH does not point at a runnable mlx-serve.");
  }
  if (env.CLOUDLESS_MAC_APP_STORE === "1") throw new Error("The bundled long-context engine is missing. Reinstall Cloudless from the Mac App Store.");
  const binary = mlxServeBinaryPath(options.runtimeDir);
  if (await isExecutable(binary)) return binary;

  const root = path.join(options.runtimeDir, "mlx-serve");
  const finalDir = path.join(root, PINNED_MLX_SERVE.tag);
  const staging = path.join(root, `.install-${Date.now()}-${process.pid}`);
  const archive = path.join(staging, "mlx-serve.tar.gz");
  await mkdir(staging, { recursive: true });
  try {
    await downloadVerified(archive, options);
    if (options.signal?.aborted) throw abortError();
    const unpacked = path.join(staging, "unpacked");
    await mkdir(unpacked);
    await execFileAsync("tar", ["-xzf", archive, "-C", unpacked], { timeout: 120_000 });
    const stagedBinary = path.join(unpacked, PINNED_MLX_SERVE.folder, "mlx-serve");
    if (!(await isExecutable(stagedBinary))) throw new Error("The mlx-serve download did not hold the engine.");
    await rm(finalDir, { recursive: true, force: true });
    await rename(unpacked, finalDir);
    return binary;
  } finally {
    await rm(staging, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function downloadVerified(destination: string, options: MlxServeInstallOptions): Promise<void> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const stall = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const arm = () => {
    clearTimeout(timer);
    timer = setTimeout(() => stall.abort(), DOWNLOAD_STALL_MS);
  };
  const signal = options.signal ? AbortSignal.any([options.signal, stall.signal]) : stall.signal;
  arm();
  try {
    const response = await fetchImpl(PINNED_MLX_SERVE.url, { headers: { "User-Agent": USER_AGENT }, redirect: "follow", signal });
    if (!response.ok || !response.body) throw new Error(`Couldn't download the long-context engine (HTTP ${response.status}).`);
    const hash = createHash("sha256");
    let received = 0;
    const counted = Readable.fromWeb(response.body as import("node:stream/web").ReadableStream<Uint8Array>).on("data", (chunk: Buffer) => {
      arm();
      hash.update(chunk);
      received += chunk.length;
      options.onProgress?.(Math.min(0.99, received / PINNED_MLX_SERVE.bytes));
    });
    await pipeline(counted, createWriteStream(destination), { signal });
    if (hash.digest("hex") !== PINNED_MLX_SERVE.sha256) {
      throw new Error("The long-context engine download failed its integrity check (SHA-256 mismatch).");
    }
    options.onProgress?.(1);
  } catch (error) {
    if (options.signal?.aborted) throw abortError();
    if (stall.signal.aborted) throw new Error("The long-context engine download stalled. Check your connection and try again.");
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
