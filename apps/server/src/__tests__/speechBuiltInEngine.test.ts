import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HardwareProfile } from "@cloudless/shared";
import { ensureCloudlessDirs, resolveCloudlessPaths } from "../paths.js";
import { SpeechRuntime, isIllegalInstruction, type WhisperModelDefinition } from "../runtime/speechRuntime.js";

const GB = 1024 ** 3;

const PC: HardwareProfile = {
  platform: "linux",
  arch: "x64",
  cpuModel: "Test processor",
  cpuCores: 4,
  totalMemoryBytes: 16 * GB,
  totalMemoryGB: 16,
  availableMemoryGB: 8,
  freeDiskBytes: 200 * GB,
  freeDiskGB: 200,
  gpuAcceleration: "cpu",
  gpuName: "None",
  isAppleSilicon: false,
  tier: "performance",
  tierLabel: "Performance",
  summary: "Test PC",
};

const FLOOR_BYTES = Buffer.from("floor model bytes");
const BIG_BYTES = Buffer.from("bigger model bytes, more accurate");
const fakeModel = (id: string, bytes: Buffer, minMemoryGB: number): WhisperModelDefinition => ({
  id,
  displayName: id,
  fileName: `ggml-${id}.bin`,
  sizeBytes: bytes.byteLength,
  sha256: createHash("sha256").update(bytes).digest("hex"),
  revision: "test",
  downloadUrl: `https://models.test/${id}.bin`,
  minMemoryGB,
  appleSiliconOnly: false,
  cpuSecondsPerAudioSecond: 1,
  license: { name: "MIT", url: "https://example.com/licence" },
});
const FLOOR = fakeModel("floor", FLOOR_BYTES, 0);
const BIG = fakeModel("big", BIG_BYTES, 8);

function wav(): Buffer {
  const buf = Buffer.alloc(44 + 3200);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + 3200, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(16_000, 24);
  buf.writeUInt32LE(32_000, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(3200, 40);
  return buf;
}

const tempDirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/** A program that answers with its own name and the model file it was given. */
const answers = (name: string) =>
  `#!/bin/sh\nwhile [ $# -gt 0 ]; do if [ "$1" = "-m" ]; then echo "${name} heard with $(basename "$2")"; fi; shift; done\n`;

async function setup() {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "cloudless-speech-builtin-"));
  tempDirs.push(dataDir);
  vi.stubEnv("CLOUDLESS_DATA_DIR", dataDir);
  vi.stubEnv("CLOUDLESS_WHISPER_BIN", "");
  vi.stubEnv("CLOUDLESS_BUNDLED_WHISPER_CLI", "");
  const paths = resolveCloudlessPaths();
  await ensureCloudlessDirs(paths);
  const modelDir = path.join(paths.modelsDir, "whisper");
  await mkdir(modelDir, { recursive: true });
  await writeFile(path.join(modelDir, FLOOR.fileName), FLOOR_BYTES);
  const program = async (relative: string, script: string) => {
    const file = path.join(dataDir, relative);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, script);
    await chmod(file, 0o755);
    return file;
  };
  // The bigger model's download never finishes; the tests only count whether it was asked for.
  const fetchMock = vi.fn(async (_url: unknown) => new Response(new ReadableStream<Uint8Array>({ start() {} })));
  vi.stubGlobal("fetch", fetchMock);
  const biggerModelRequests = () => fetchMock.mock.calls.filter(([url]) => String(url) === BIG.downloadUrl).length;
  return { paths, dataDir, program, biggerModelRequests };
}

describe("the voice engine built into the app", () => {
  it("is used before a whisper-cli found on the computer, and a program the person chose wins over both", async () => {
    const { paths, dataDir, program } = await setup();
    const builtIn = await program("app/voice/whisper-cli", answers("built-in"));
    await program("onpath/whisper-cli", answers("on-path"));
    const chosen = await program("chosen/whisper-cli", answers("chosen"));
    vi.stubEnv("PATH", `${path.join(dataDir, "onpath")}${path.delimiter}${process.env.PATH ?? ""}`);

    const runtime = new SpeechRuntime(paths, PC, { bundledWhisperBin: builtIn, catalog: [FLOOR] });
    expect((await runtime.getStatus()).engine).toBe("whisper-cli");
    expect((await runtime.transcribeWav(wav())).text).toBe("built-in heard with ggml-floor.bin");

    vi.stubEnv("CLOUDLESS_WHISPER_BIN", chosen);
    expect((await runtime.transcribeWav(wav())).text).toBe("chosen heard with ggml-floor.bin");
  });

  it("is found through CLOUDLESS_BUNDLED_WHISPER_CLI, which the desktop app sets", async () => {
    const { paths, program } = await setup();
    vi.stubEnv("CLOUDLESS_BUNDLED_WHISPER_CLI", await program("app/voice/whisper-cli", answers("built-in")));
    const runtime = new SpeechRuntime(paths, PC, { catalog: [FLOOR] });
    const status = await runtime.getStatus();
    expect(status).toMatchObject({ available: true, engine: "whisper-cli", modelReady: true });
    expect((await runtime.transcribeWav(wav())).text).toBe("built-in heard with ggml-floor.bin");
  });

  it("switches to the slower program when the fast one hits an illegal instruction, and stays on it", async () => {
    const { paths, dataDir, program, biggerModelRequests } = await setup();
    const runs = path.join(dataDir, "fast-runs");
    // What a processor without AVX2 does to the fast program.
    const fast = await program("app/voice/whisper-cli", `#!/bin/sh\necho run >> "${runs}"\nkill -ILL $$\n`);
    await program("app/voice/whisper-cli-compat", answers("compat"));
    const runtime = new SpeechRuntime(paths, PC, { bundledWhisperBin: fast, catalog: [FLOOR, BIG] });

    expect((await runtime.transcribeWav(wav())).text).toBe("compat heard with ggml-floor.bin");
    expect((await runtime.transcribeWav(wav())).text).toBe("compat heard with ggml-floor.bin");
    // The fast program was tried once, not on every dictation.
    expect((await readFile(runs, "utf8")).trim().split("\n")).toHaveLength(1);
    // A slow processor keeps the base model: the bigger one is never downloaded.
    expect(biggerModelRequests()).toBe(0);
  });

  it("holds the bigger model until the fast program has run once", async () => {
    const { paths, program, biggerModelRequests } = await setup();
    const fast = await program("app/voice/whisper-cli", answers("fast"));
    await program("app/voice/whisper-cli-compat", answers("compat"));
    const runtime = new SpeechRuntime(paths, PC, { bundledWhisperBin: fast, catalog: [FLOOR, BIG] });

    expect((await runtime.transcribeWav(wav())).text).toBe("fast heard with ggml-floor.bin");
    expect(biggerModelRequests()).toBe(0);
    expect((await runtime.transcribeWav(wav())).text).toBe("fast heard with ggml-floor.bin");
    expect(biggerModelRequests()).toBe(1);
  });

  it("starts the bigger model on the first dictation where there is no slower program, as on a Mac", async () => {
    const { paths, program, biggerModelRequests } = await setup();
    const builtIn = await program("app/voice/whisper-cli", answers("built-in"));
    const runtime = new SpeechRuntime(paths, PC, { bundledWhisperBin: builtIn, catalog: [FLOOR, BIG] });
    expect((await runtime.transcribeWav(wav())).text).toBe("built-in heard with ggml-floor.bin");
    expect(biggerModelRequests()).toBe(1);
  });

  it("reports a failure that is not an illegal instruction instead of retrying", async () => {
    const { paths, program } = await setup();
    const fast = await program("app/voice/whisper-cli", "#!/bin/sh\necho broken >&2\nexit 3\n");
    await program("app/voice/whisper-cli-compat", answers("compat"));
    const runtime = new SpeechRuntime(paths, PC, { bundledWhisperBin: fast, catalog: [FLOOR] });
    await expect(runtime.transcribeWav(wav())).rejects.toThrow();
  });
});

describe("isIllegalInstruction", () => {
  it("recognises the signal on Mac and Linux and the exit code on Windows", () => {
    expect(isIllegalInstruction({ signal: "SIGILL" })).toBe(true);
    expect(isIllegalInstruction({ code: 3221225501 })).toBe(true);
    expect(isIllegalInstruction({ signal: "SIGTERM" })).toBe(false);
    expect(isIllegalInstruction({ code: 1 })).toBe(false);
    expect(isIllegalInstruction(new Error("nope"))).toBe(false);
    expect(isIllegalInstruction(null)).toBe(false);
  });
});
