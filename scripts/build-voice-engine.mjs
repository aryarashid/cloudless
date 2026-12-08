#!/usr/bin/env node
// Builds the voice dictation engine (whisper.cpp's whisper-cli) for the desktop app from a pinned
// commit, so dictation works without the person installing anything. whisper.cpp publishes no
// macOS or Linux programs, so it is built here, the same way the Android picture engine is.
//
//   node scripts/build-voice-engine.mjs [--arch arm64,x64] [--verify] [--old-processor] [--optional] [--force]
//   node scripts/build-voice-engine.mjs --check-packaged
//
// Output: apps/desktop/resources/voice/<arch>/whisper-cli[.exe], one self-contained file that
// needs nothing beyond the operating system. Windows and Linux x64 also get whisper-cli-compat for
// processors without AVX2; the app falls back to it when the fast one cannot run.
//
// --verify transcribes a pinned sample with each program this computer can run.
// --old-processor (Linux x64, needs qemu-user) runs both programs as a 2008 processor: the slower one
//   must transcribe the sample and the fast one must die on an illegal instruction.
// --optional exits quietly when CMake or git is missing, for local builds. Release builds omit it.
// --check-packaged runs the engine from inside the apps electron-builder just packaged.
//
// Needs git, CMake 3.14+ and a C++ compiler (Xcode tools, Visual Studio or GCC).
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { availableParallelism, homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

const WHISPER_REPO = "https://github.com/ggml-org/whisper.cpp.git";
const WHISPER_TAG = "v1.9.6";
const WHISPER_COMMIT = "96ec4d9823e9d0211944172da35f9f29134af990";
/** Raise this when the build flags below change, so existing builds are made again. */
const RECIPE = 1;

/** The speech sample in whisper.cpp's own repository, used by --verify. */
const SAMPLE = {
  name: "jfk.wav",
  url: `https://raw.githubusercontent.com/ggml-org/whisper.cpp/${WHISPER_COMMIT}/samples/jfk.wav`,
  sha256: "59dfb9a4acb36fe2a2affc14bacbee2920ff435cb13cc314a08c13f66ba7860e",
  expect: /ask not what your country can do for you/i,
};
/** The same base model the app downloads on first dictation (apps/server/src/runtime/speechRuntime.ts). */
const MODEL = {
  name: "ggml-base-q5_1.bin",
  url: "https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-base-q5_1.bin",
  sha256: "422f1ae452ade6f30a004d7e5c6a43195e4433bc370bf23fac9cc591f01a8898",
};

const desktop = fileURLToPath(new URL("../apps/desktop/", import.meta.url));
const voiceDir = join(desktop, "resources", "voice");
const cache = join(homedir(), ".cloudless", "build-cache");
const exe = process.platform === "win32" ? ".exe" : "";

const COMMON_FLAGS = [
  "-DCMAKE_BUILD_TYPE=Release",
  // One file with no libraries beside it.
  "-DBUILD_SHARED_LIBS=OFF",
  "-DWHISPER_BUILD_EXAMPLES=ON",
  "-DWHISPER_BUILD_TESTS=OFF",
  "-DWHISPER_BUILD_SERVER=OFF",
  "-DWHISPER_SDL2=OFF",
  "-DWHISPER_CURL=OFF",
  // Never tune for the build machine's processor: the program must run on every customer's.
  "-DGGML_NATIVE=OFF",
  // OpenMP would add a library (libgomp, vcomp140.dll) the computer may not have.
  "-DGGML_OPENMP=OFF",
  "-DGGML_CCACHE=OFF",
];
/** Haswell (2013) and later: what nearly every x64 computer has. */
const X64_FAST = ["SSE42", "AVX", "AVX2", "BMI2", "FMA", "F16C"];
const x64Flags = (enabled) =>
  X64_FAST.map((name) => `-DGGML_${name}=${enabled.includes(name) ? "ON" : "OFF"}`);

/** The programs to build for one processor type: a file name and its extra CMake flags. */
function variantsFor(platform, arch) {
  if (platform === "darwin") {
    const mac = [`-DCMAKE_OSX_ARCHITECTURES=${arch === "arm64" ? "arm64" : "x86_64"}`, "-DCMAKE_OSX_DEPLOYMENT_TARGET=13.3"];
    if (arch === "arm64") {
      // The Metal shaders travel inside the program, so there is no second file to lose.
      return [{ file: "whisper-cli", flags: [...mac, "-DGGML_METAL=ON", "-DGGML_METAL_EMBED_LIBRARY=ON"] }];
    }
    // Every Intel Mac that runs macOS 13.3 has AVX2. Metal on Intel graphics is not dependable.
    if (arch === "x64") return [{ file: "whisper-cli", flags: [...mac, "-DGGML_METAL=OFF", ...x64Flags(X64_FAST)] }];
  }
  const platformFlags = platform === "win32"
    // The static C runtime, so no Visual C++ Redistributable is needed.
    ? ["-A", "x64", "-DCMAKE_POLICY_DEFAULT_CMP0091=NEW", "-DCMAKE_MSVC_RUNTIME_LIBRARY=MultiThreaded"]
    // Fully static, so the program runs on any distribution whatever its C library version.
    : ["-DCMAKE_EXE_LINKER_FLAGS=-static -s"];
  if (arch === "x64" && (platform === "win32" || platform === "linux")) {
    return [
      { file: `whisper-cli${exe}`, flags: [...platformFlags, ...x64Flags(X64_FAST)] },
      { file: `whisper-cli-compat${exe}`, flags: [...platformFlags, ...x64Flags(["SSE42"])] },
    ];
  }
  if (arch === "arm64" && platform === "linux") return [{ file: "whisper-cli", flags: platformFlags }];
  throw new Error(`No voice engine build for ${platform} ${arch}.`);
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { stdio: "inherit", windowsHide: true, ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} ${args[0] ?? ""} failed (${result.signal ?? result.status}).`);
}

function hasTool(command) {
  return spawnSync(command, ["--version"], { stdio: "ignore", windowsHide: true }).status === 0;
}

async function sha256(file) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

/** A pinned download kept in the build cache. The checksum is checked every time it is used. */
async function cached(item) {
  await mkdir(cache, { recursive: true });
  const file = join(cache, item.name);
  if (existsSync(file) && (await sha256(file)) === item.sha256) return file;
  console.log(`[voice-engine] Downloading ${item.name}.`);
  const partial = `${file}.${process.pid}.part`;
  try {
    const response = await fetch(item.url, { redirect: "follow", signal: AbortSignal.timeout(300_000) });
    if (!response.ok || !response.body) throw new Error(`${item.name} download returned HTTP ${response.status}.`);
    await pipeline(response.body, createWriteStream(partial));
    const actual = await sha256(partial);
    if (actual !== item.sha256) throw new Error(`${item.name} did not match its pinned SHA-256 (got ${actual}).`);
    await rename(partial, file);
  } finally {
    await rm(partial, { force: true });
  }
  return file;
}

async function fetchSource(dir) {
  run("git", ["init", "-q", dir]);
  run("git", ["-C", dir, "remote", "add", "origin", WHISPER_REPO]);
  run("git", ["-C", dir, "fetch", "-q", "--depth", "1", "origin", WHISPER_COMMIT]);
  run("git", ["-C", dir, "-c", "advice.detachedHead=false", "checkout", "-q", "FETCH_HEAD"]);
  const actual = execFileSync("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  if (actual !== WHISPER_COMMIT) throw new Error(`whisper.cpp checked out ${actual}, expected ${WHISPER_COMMIT}.`);
}

async function findBuilt(buildDir, name) {
  for (const candidate of [join(buildDir, "bin", name), join(buildDir, "bin", "Release", name)]) {
    if (await stat(candidate).then((info) => info.isFile(), () => false)) return candidate;
  }
  throw new Error(`The build did not produce ${name}.`);
}

const stampPath = (arch, file) => join(voiceDir, `.stamp-${arch}-${file}`);
const stampFor = (flags) => JSON.stringify({ commit: WHISPER_COMMIT, recipe: RECIPE, flags });

async function isCurrent(arch, variant) {
  if (!existsSync(join(voiceDir, arch, variant.file))) return false;
  return (await readFile(stampPath(arch, variant.file), "utf8").catch(() => "")) === stampFor(variant.flags);
}

/** True when this computer can start a program built for `arch`. */
function canRun(arch) {
  if (arch === process.arch) return true;
  // An Apple silicon Mac runs Intel programs when Rosetta is installed.
  return process.platform === "darwin" && process.arch === "arm64" && arch === "x64" &&
    spawnSync("arch", ["-x86_64", "/usr/bin/true"], { stdio: "ignore" }).status === 0;
}

/**
 * Transcribes the pinned sample with one program. `mayLackAvx2` is the fast x64 program where a
 * slower one sits beside it: a build machine without AVX2 cannot run it, and that is not a failure.
 */
async function verify(program, label, mayLackAvx2 = false) {
  const [model, sample] = [await cached(MODEL), await cached(SAMPLE)];
  const result = spawnSync(program, ["-m", model, "-l", "en", "-t", "4", "-nt", "-np", "-f", sample], {
    encoding: "utf8", timeout: 300_000, windowsHide: true,
  });
  const failure = result.error?.message ?? (result.status !== 0 ? `exit ${result.signal ?? result.status}` : "");
  if (failure && mayLackAvx2 && /SIGILL|3221225501/.test(failure)) {
    console.log(`[voice-engine] ${label}: this processor lacks AVX2, so it was not run.`);
    return;
  }
  if (failure) throw new Error(`${label} could not transcribe the sample (${failure}).\n${result.stderr ?? ""}`);
  if (!SAMPLE.expect.test(result.stdout)) {
    throw new Error(`${label} transcribed the sample wrongly: ${JSON.stringify(result.stdout.trim())}`);
  }
  console.log(`[voice-engine] ${label} transcribed the sample correctly.`);
}

/**
 * Runs both Linux x64 programs under QEMU as a 2008 processor (Nehalem: SSE4.2, no AVX). The build
 * flags alone do not settle what a program needs: a build machine whose compiler and C library
 * assume a newer processor, as Ubuntu 26.04's do, turns out a "slower" program that still needs
 * AVX2. So this runs them. The fast one must die on an illegal instruction, because that is what
 * the app switches on.
 */
async function verifyOldProcessor() {
  if (process.platform !== "linux" || process.arch !== "x64") throw new Error("--old-processor works on Linux x64 only.");
  if (!hasTool("qemu-x86_64")) throw new Error("--old-processor needs qemu-x86_64 (apt-get install qemu-user).");
  const [model, sample] = [await cached(MODEL), await cached(SAMPLE)];
  const emulate = (file) => spawnSync(
    "qemu-x86_64",
    ["-cpu", "Nehalem", join(voiceDir, "x64", file), "-m", model, "-l", "en", "-t", "4", "-nt", "-np", "-f", sample],
    { encoding: "utf8", timeout: 900_000 },
  );
  const compat = emulate("whisper-cli-compat");
  if (compat.status !== 0 || !SAMPLE.expect.test(compat.stdout)) {
    throw new Error(
      `whisper-cli-compat does not work on a processor without AVX2 (${compat.signal ?? `exit ${compat.status}`}). ` +
        "Build it where the compiler and C library target plain x86-64, such as Ubuntu 24.04.",
    );
  }
  console.log("[voice-engine] x64/whisper-cli-compat transcribed the sample as a processor without AVX2.");
  const fast = emulate("whisper-cli");
  if (fast.signal !== "SIGILL") {
    throw new Error(
      `whisper-cli should die on an illegal instruction without AVX2, but ended with ${fast.signal ?? `exit ${fast.status}`}. ` +
        "The app only switches to the slower program on that signal.",
    );
  }
  console.log("[voice-engine] x64/whisper-cli died on an illegal instruction without AVX2, as the app expects.");
}

/**
 * Runs the engine from inside each app electron-builder just packaged, so a lost file or a lost
 * execute permission fails the build instead of quietly shipping an app with no mic button.
 */
async function checkPackaged() {
  const release = join(desktop, "release");
  const packaged = {
    "mac-arm64": { arch: "arm64", dir: "Cloudless.app/Contents/Resources/voice/arm64", files: ["whisper-cli"] },
    mac: { arch: "x64", dir: "Cloudless.app/Contents/Resources/voice/x64", files: ["whisper-cli"] },
    "win-unpacked": { arch: "x64", dir: "resources/voice/x64", files: ["whisper-cli.exe", "whisper-cli-compat.exe"] },
    "linux-unpacked": { arch: "x64", dir: "resources/voice/x64", files: ["whisper-cli", "whisper-cli-compat"] },
  };
  const present = (await readdir(release).catch(() => [])).filter((name) => Object.hasOwn(packaged, name));
  if (!present.length) throw new Error(`No unpacked app found in ${release}. Run electron-builder first.`);
  for (const name of present) {
    const { arch, dir, files } = packaged[name];
    for (const file of files) {
      const program = join(release, name, dir, file);
      const info = await stat(program).catch(() => null);
      if (!info?.isFile()) throw new Error(`The packaged app is missing ${name}/${dir}/${file}.`);
      if (process.platform !== "win32" && !(info.mode & 0o111)) {
        throw new Error(`${name}/${dir}/${file} lost its execute permission in packaging.`);
      }
      if (canRun(arch)) await verify(program, `packaged ${name}/${file}`, files.length > 1 && file === files[0]);
      else console.log(`[voice-engine] packaged ${name}/${file}: present; this computer cannot run ${arch} programs.`);
    }
  }
}

async function main() {
  const args = process.argv.slice(2);
  const flag = (name) => args.includes(name);
  const known = new Set(["--arch", "--verify", "--old-processor", "--optional", "--force", "--check-packaged"]);
  const archIndex = args.indexOf("--arch");
  const unknown = args.filter((arg, i) => !known.has(arg) && i !== archIndex + 1);
  if (unknown.length || (archIndex >= 0 && !args[archIndex + 1])) {
    throw new Error("Usage: node scripts/build-voice-engine.mjs [--arch arm64,x64] [--verify] [--old-processor] [--optional] [--force] | --check-packaged");
  }
  if (flag("--check-packaged")) return checkPackaged();

  const arches = archIndex >= 0 ? args[archIndex + 1].split(",").filter(Boolean) : [process.arch];
  const jobs = arches.flatMap((arch) => variantsFor(process.platform, arch).map((variant) => ({ arch, variant })));

  const pending = [];
  for (const job of jobs) {
    if (!flag("--force") && (await isCurrent(job.arch, job.variant))) {
      console.log(`[voice-engine] ${job.arch}/${job.variant.file} is already built (whisper.cpp ${WHISPER_TAG}).`);
    } else {
      pending.push(job);
    }
  }

  if (pending.length) {
    const missing = ["git", "cmake"].filter((tool) => !hasTool(tool));
    if (missing.length) {
      const message = `The voice engine needs ${missing.join(" and ")} to build.`;
      if (!flag("--optional")) throw new Error(message);
      console.log(`[voice-engine] ${message} Skipping: dictation will look for whisper-cli on this computer instead.`);
      return;
    }
    const work = await mkdtemp(join(tmpdir(), "cloudless-voice-"));
    try {
      const source = join(work, "whisper.cpp");
      console.log(`[voice-engine] Fetching whisper.cpp ${WHISPER_TAG} (${WHISPER_COMMIT.slice(0, 12)}).`);
      await fetchSource(source);
      for (const { arch, variant } of pending) {
        const buildDir = join(work, `build-${arch}-${variant.file}`);
        console.log(`[voice-engine] Building ${arch}/${variant.file}.`);
        run("cmake", ["-S", source, "-B", buildDir, ...COMMON_FLAGS, ...variant.flags]);
        run("cmake", [
          "--build", buildDir, "--config", "Release", "--target", "whisper-cli",
          "--parallel", String(Math.max(2, availableParallelism())),
        ]);
        const dest = join(voiceDir, arch);
        await mkdir(dest, { recursive: true });
        await rm(stampPath(arch, variant.file), { force: true });
        await copyFile(await findBuilt(buildDir, `whisper-cli${exe}`), join(dest, variant.file));
        if (process.platform !== "win32") await chmod(join(dest, variant.file), 0o755);
        // The MIT licence asks that its notice travel with every copy.
        await copyFile(join(source, "LICENSE"), join(dest, "whisper.cpp-LICENSE.txt"));
        await writeFile(stampPath(arch, variant.file), stampFor(variant.flags));
      }
    } finally {
      await rm(work, { recursive: true, force: true, maxRetries: 3 });
    }
  }

  if (flag("--verify")) {
    for (const { arch, variant } of jobs) {
      const label = `${arch}/${variant.file}`;
      const hasCompat = variantsFor(process.platform, arch).length > 1;
      if (canRun(arch)) await verify(join(voiceDir, arch, variant.file), label, hasCompat && !variant.file.includes("compat"));
      else console.log(`[voice-engine] ${label}: this computer cannot run ${arch} programs, so it was not run.`);
    }
  }
  if (flag("--old-processor")) await verifyOldProcessor();
}

main().catch((error) => {
  console.error(`[voice-engine] ${error.message}`);
  process.exit(1);
});
