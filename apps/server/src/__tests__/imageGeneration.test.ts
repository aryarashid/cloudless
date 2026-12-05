import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { EventEmitter } from "node:events";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HardwareProfile } from "@cloudless/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CloudlessPaths, ILlamaRuntime, IStorageManager } from "../engineTypes.js";
import { IMAGE_MODEL_CATALOG, ImageRuntime, planSdReleaseAssets, resolveSdReleasePlans, sdReleaseAssetCandidates, type SdReleasePlan } from "../runtime/imageRuntime.js";

/**
 * Drives the real spawn / parse / cleanup path against a stand-in `sd-cli`
 * shell script, so no model or GPU is needed.
 */
const FAKE_SD = `#!/bin/sh
if [ "$1" = "--help" ]; then
  echo "stable-diffusion.cpp (fake)"
  echo "  -m, --model <string>      path to full model"
  echo "  -p, --prompt <string>     the prompt to render"
  echo "  -o, --output <string>     path to write result image to"
  echo "  -W, --width <int>"
  echo "  -H, --height <int>"
  echo "  --steps <int>             number of sample steps"
  echo "  --cfg-scale <float>       guidance"
  echo "  -s, --seed                RNG seed (default: 42)"
  echo "  --sampling-method         one of [euler, euler_a, heun]"
  if [ -n "$FAKE_SD_NEW" ]; then
    echo "  --diffusion-model <string>"
    echo "  --vae <string>"
    echo "  --llm <string>"
  fi
  exit 0
fi
out=""; prev=""
for a in "$@"; do [ "$prev" = "-o" ] && out="$a"; prev="$a"; done
printf '%s\\n' "$@" > "$FAKE_SD_DIR/args.txt"
echo "start" >> "$FAKE_SD_DIR/events.log"
if [ "$FAKE_SD_MODE" = "fail" ]; then echo "ggml: failed to allocate buffer" >&2; exit 1; fi
echo "[I] loading 280/1229 tensors from model.safetensors"
printf '  |#####     | 232/280 -   3.97GB/s\\r  |##########| 280/280 -   3.12GB/s\\n'
echo "[I] sampling started: method=euler_a, steps=4"
printf '  |==>   | 1/4 -   4.07it/s\\r  |====>  | 2/4 -   8.61it/s\\r  |=====>| 4/4 -   8.58it/s\\n'
echo "[I] sampling completed, taking 0.60s"
printf '\\211PNG\\r\\n\\032\\n0123456789' > "$out"
echo $$ > "$FAKE_SD_DIR/pid"
if [ "$FAKE_SD_MODE" = "slow" ]; then exec sleep 30; fi
if [ "$FAKE_SD_MODE" = "brief" ]; then sleep 0.3; fi
echo "end" >> "$FAKE_SD_DIR/events.log"
exit 0
`;

const GB = 1024 ** 3;
const hardware = (totalMemoryGB: number): HardwareProfile => ({
  platform: "darwin",
  arch: "arm64",
  cpuModel: "Test",
  cpuCores: 8,
  totalMemoryBytes: totalMemoryGB * GB,
  totalMemoryGB,
  availableMemoryGB: totalMemoryGB / 2,
  freeDiskBytes: 500 * GB,
  freeDiskGB: 500,
  gpuAcceleration: "metal",
  gpuName: "Apple GPU",
  isAppleSilicon: true,
  tier: "standard",
  tierLabel: "Standard",
  summary: "test",
});

let root = "";
let paths: CloudlessPaths;
let fakeDir = "";
const savedEnv = { ...process.env };

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "cloudless-gen-"));
  const dataDir = join(root, "data");
  paths = {
    dataDir,
    modelsDir: join(dataDir, "models"),
    imageModelsDir: join(dataDir, "image-models"),
    imagesDir: join(dataDir, "images"),
    runtimeDir: join(dataDir, "runtime"),
    sdRuntimeDir: join(dataDir, "runtime", "sd"),
    dbPath: join(dataDir, "cloudless.db"),
    logsDir: join(dataDir, "logs"),
  };
  fakeDir = join(root, "fake");
  await mkdir(fakeDir, { recursive: true });
  await mkdir(paths.imageModelsDir, { recursive: true });
  const script = join(fakeDir, "sd-cli");
  await writeFile(script, FAKE_SD);
  await chmod(script, 0o755);
  process.env.CLOUDLESS_SD_CLI_PATH = script;
  process.env.FAKE_SD_DIR = fakeDir;
  delete process.env.FAKE_SD_MODE;
  delete process.env.FAKE_SD_NEW;

  // A sparse "installed" model: valid header, exact catalog size.
  const swift = IMAGE_MODEL_CATALOG.find((model) => model.id === "sd-turbo")!;
  const header = Buffer.from('{"__metadata__":{}}');
  const length = Buffer.alloc(8);
  length.writeBigUInt64LE(BigInt(header.length));
  const modelPath = join(paths.imageModelsDir, swift.files[0]!.localName);
  await writeFile(modelPath, Buffer.concat([length, header]));
  await truncate(modelPath, swift.sizeBytes);
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  process.env = { ...savedEnv };
  await rm(root, { recursive: true, force: true });
});

class FakeLlama extends EventEmitter {
  stops = 0;
  async stop() {
    this.stops += 1;
  }
}

function fakeStorage() {
  const used: string[] = [];
  return {
    used,
    storage: Object.assign(new EventEmitter(), {
      recordModelUsed: (id: string) => used.push(id),
      getLastUsedAt: () => null,
      ensureSpaceForDownload: async () => ({ ok: true, freedBytes: 0 }),
    }) as unknown as IStorageManager,
  };
}

async function waitFor(check: () => Promise<boolean>, ms = 5000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("timed out");
}

const exists = (file: string) => readFile(file).then(() => true, () => false);

type EngineInstaller = {
  detectSdBinary(): Promise<string | null>;
  installSdPlan(plan: SdReleasePlan, report: (progress: number, detail: string) => void): Promise<string>;
  downloadEngine(url: string, destination: string, onProgress: (fraction: number) => void, expectedSha256?: string): Promise<void>;
};

const PINNED_SD_TAG = "master-1158-b3319c0";
const VERIFIED_DOWNLOAD_ERROR = "The image engine download couldn't be verified.";

async function engineFixture() {
  const fixtureDir = join(root, "archive-source");
  await mkdir(fixtureDir);
  await writeFile(join(fixtureDir, "sd-cli"), FAKE_SD.replace(
    'if [ "$1" = "--help" ]; then',
    'if [ "$1" = "--help" ]; then\n  echo probed > "$FAKE_SD_DIR/probed"',
  ));
  await writeFile(join(fixtureDir, "library.txt"), "shared library fixture");
  const archive = join(root, "fixture.zip");
  await promisify(execFile)("zip", ["-q", archive, "sd-cli", "library.txt"], { cwd: fixtureDir });
  const bytes = await readFile(archive);
  const fetcher = vi.fn(async () => new Response(bytes, { headers: { "content-length": String(bytes.length) } }));
  vi.stubGlobal("fetch", fetcher);
  await mkdir(paths.sdRuntimeDir, { recursive: true });
  const runtime = new ImageRuntime(paths, hardware(32));
  const installer = runtime as unknown as EngineInstaller;
  const plan = planSdReleaseAssets(sdReleaseAssetCandidates("darwin", "arm64", "metal"), null)[0]!;
  return { runtime, installer, plan, bytes, fetcher };
}

describe("Pinned image engine installation", () => {
  it("stops the whole installation on a wrong hash without trying another backend", async () => {
    const { fetcher } = await engineFixture();
    vi.stubGlobal("process", { ...process, platform: "win32", arch: "x64" });
    const runtime = new ImageRuntime(paths, { ...hardware(32), gpuAcceleration: "cuda" });
    vi.spyOn(runtime as unknown as EngineInstaller, "detectSdBinary").mockResolvedValue(null);
    const log = vi.spyOn(runtime as unknown as { writeLog(text: string): void }, "writeLog");
    await expect(runtime.ensureSdBinary()).rejects.toThrow(VERIFIED_DOWNLOAD_ERROR);
    expect(fetcher).toHaveBeenCalledOnce();
    expect(log).toHaveBeenCalledWith(expect.stringContaining(VERIFIED_DOWNLOAD_ERROR));
    expect(await exists(join(fakeDir, "probed"))).toBe(false);
    expect(await readdir(paths.sdRuntimeDir)).toEqual([]);
  });

  it("has pinned hashes for every supported platform and backend", async () => {
    const { installer } = await engineFixture();
    const checked = new Set<string>();
    const stop = new Error("Checked the hash before downloading");
    vi.spyOn(installer, "downloadEngine").mockImplementation(async (url, _destination, _progress, expectedHash) => {
      expect(expectedHash).toMatch(/^[a-f0-9]{64}$/);
      checked.add(url);
      throw stop;
    });
    for (const [platform, arch, gpu] of [
      ["darwin", "arm64", "metal"], ["linux", "x64", "rocm"], ["win32", "x64", "cuda"],
    ] as const) {
      for (const plan of planSdReleaseAssets(sdReleaseAssetCandidates(platform, arch, gpu), null)) {
        await expect(installer.installSdPlan(plan, () => {})).rejects.toBe(stop);
      }
    }
    expect(checked.size).toBe(7);
  });

  it("refuses a wrong archive before unpacking or running it and removes the download", async () => {
    const { installer, plan } = await engineFixture();
    const stages: string[] = [];
    await expect(installer.installSdPlan(plan, (_, detail) => stages.push(detail))).rejects.toThrow(VERIFIED_DOWNLOAD_ERROR);
    expect(stages).not.toContain("Unpacking the image engine");
    expect(await exists(join(fakeDir, "probed"))).toBe(false);
    expect(await readdir(paths.sdRuntimeDir)).toEqual([]);
  });

  it("refuses an asset with no pinned hash before downloading or unpacking it", async () => {
    const { installer, plan, fetcher } = await engineFixture();
    await expect(installer.installSdPlan({ ...plan, name: "unknown-engine.zip" }, () => {})).rejects.toThrow(VERIFIED_DOWNLOAD_ERROR);
    expect(fetcher).not.toHaveBeenCalled();
    expect(await exists(join(fakeDir, "probed"))).toBe(false);
    expect(await readdir(paths.sdRuntimeDir)).toEqual([]);
  });

  it("refuses an unlisted CUDA runtime before downloading either archive", async () => {
    const { installer, fetcher } = await engineFixture();
    const plan = planSdReleaseAssets(sdReleaseAssetCandidates("win32", "x64", "cuda"), null)[0]!;
    await expect(installer.installSdPlan({ ...plan, cudart: { ...plan.cudart!, name: "unknown-cudart.zip" } }, () => {}))
      .rejects.toThrow(VERIFIED_DOWNLOAD_ERROR);
    expect(fetcher).not.toHaveBeenCalled();
    expect(await readdir(paths.sdRuntimeDir)).toEqual([]);
  });

  it("installs and starts an archive after its hash matches", async () => {
    const { installer, plan, bytes } = await engineFixture();
    const download = installer.downloadEngine.bind(installer);
    const fixtureHash = createHash("sha256").update(bytes).digest("hex");
    // Keep the real download and hash check, substituting a small test archive's hash.
    const downloadSpy = vi.spyOn(installer, "downloadEngine").mockImplementation((url, destination, progress, expectedHash) => {
      expect(expectedHash).toBe("86246d121bbf143065064dfcfb005cdb2f14d5911a7b814187a5fc46a79a4ec8");
      return download(url, destination, progress, fixtureHash);
    });
    const binary = await installer.installSdPlan(plan, () => {});
    expect(binary).toBe(join(paths.sdRuntimeDir, "sd-cli"));
    expect(downloadSpy).toHaveBeenCalledOnce();
    expect(await readFile(join(fakeDir, "probed"), "utf8")).toBe("probed\n");
    expect(await readdir(paths.sdRuntimeDir)).toEqual(expect.arrayContaining(["sd-cli", "library.txt"]));
    expect((await readdir(paths.sdRuntimeDir)).some((name) => name.startsWith("."))).toBe(false);
  });

  it("rejects a wrong CUDA archive before either archive is unpacked", async () => {
    const { installer, bytes } = await engineFixture();
    const plan = planSdReleaseAssets(sdReleaseAssetCandidates("win32", "x64", "cuda"), null)[0]!;
    const download = installer.downloadEngine.bind(installer);
    const fixtureHash = createHash("sha256").update(bytes).digest("hex");
    const downloadSpy = vi.spyOn(installer, "downloadEngine").mockImplementation((url, destination, progress, expectedHash) => {
      expect(expectedHash).toBe(url === plan.url
        ? "46cb539d4539dcf8981f60a194853c8b7c547675b8808d1e69aab5787f9d81d1"
        : "fe20366827d357c00797eebb58244dddab7fd9a348d70090c3871004c320f38d");
      return download(url, destination, progress, url === plan.url ? fixtureHash : expectedHash);
    });
    const stages: string[] = [];
    await expect(installer.installSdPlan(plan, (_, detail) => stages.push(detail))).rejects.toThrow(VERIFIED_DOWNLOAD_ERROR);
    expect(downloadSpy).toHaveBeenCalledTimes(2);
    expect(stages).not.toContain("Unpacking the image engine");
    expect(await exists(join(fakeDir, "probed"))).toBe(false);
    expect(await readdir(paths.sdRuntimeDir)).toEqual([]);
  });

  it("does not let a release list change the pinned build or download URLs", () => {
    const candidates = sdReleaseAssetCandidates("win32", "x64", "cuda");
    const pinned = planSdReleaseAssets(candidates, null);
    const assets = pinned.flatMap((plan) => [plan, ...(plan.cudart ? [plan.cudart] : [])]);
    const releases = [
      { tag_name: "newer-build", assets: assets.map((asset) => ({ name: asset.name.replace("b3319c0", "future"), browser_download_url: "https://example.test/changed.zip" })) },
      { tag_name: PINNED_SD_TAG, assets: assets.map((asset) => ({ name: asset.name, browser_download_url: "https://example.test/replaced.zip" })) },
    ];
    expect(planSdReleaseAssets(candidates, releases)).toEqual(pinned);
    expect(pinned.every((plan) => plan.tag === PINNED_SD_TAG)).toBe(true);
  });

  it("resolves every supported platform without fetching a release list", async () => {
    const fetcher = vi.fn(() => { throw new Error("Release lists must not choose the engine"); });
    vi.stubGlobal("fetch", fetcher);
    for (const [platform, arch, gpu] of [
      ["darwin", "arm64", "metal"], ["linux", "x64", "rocm"], ["win32", "x64", "cuda"],
    ] as const) {
      const plans = await resolveSdReleasePlans({ gpuAcceleration: "cpu", gpuBackend: gpu }, platform, arch);
      expect(plans.length).toBeGreaterThan(0);
      for (const plan of plans) {
        expect(plan.tag).toBe(PINNED_SD_TAG);
        expect(plan.url).toContain(`/releases/download/${PINNED_SD_TAG}/`);
      }
    }
    expect(fetcher).not.toHaveBeenCalled();
  });
});

describe("ImageRuntime.generateImage", () => {
  it("runs sd-cli with safe argv, reports sampling progress and frees RAM on small machines", async () => {
    const llama = new FakeLlama();
    const { storage, used } = fakeStorage();
    const runtime = new ImageRuntime(paths, hardware(16), {
      llamaRuntime: llama as unknown as ILlamaRuntime,
      storageManager: storage,
    });
    const prompt = `a "cat"; rm -rf ~ $(whoami) \`id\``;
    const statuses: Array<{ stage: string; detail: string; progress?: number }> = [];
    const image = await runtime.generateImage({ prompt, modelId: "sd-turbo", onStatus: (s) => statuses.push(s) });

    expect(image).toMatchObject({ modelId: "sd-turbo", modelName: "Swift Studio", width: 512, height: 512 });
    expect(image.url).toBe(`/api/images/${image.id}`);
    expect(runtime.getImagePath(image.id)).toBe(join(paths.imagesDir, `${image.id}.png`));
    expect(llama.stops).toBe(1);
    expect(used).toEqual(["sd-turbo"]);

    const args = (await readFile(join(fakeDir, "args.txt"), "utf8")).split("\n");
    expect(args[args.indexOf("-p") + 1]).toBe(prompt);
    expect(args[args.indexOf("-s") + 1]).toBe("-1");
    expect(args[args.indexOf("--sampling-method") + 1]).toBe("euler_a");
    expect(args[args.indexOf("--steps") + 1]).toBe("4");
    expect(args[args.indexOf("--cfg-scale") + 1]).toBe("1");

    const details = statuses.map((s) => s.detail);
    expect(details).toContain("Painting, step 4 of 4");
    expect(details.some((d) => /280/.test(d))).toBe(false); // tensor-loading bars aren't steps
    expect(statuses[0]?.stage).toBe("preparing_engine");
    expect(statuses.at(-1)).toMatchObject({ stage: "generating", progress: 1 });
    const progress = statuses.filter((s) => s.stage === "generating").map((s) => s.progress ?? 0);
    expect([...progress].sort((a, b) => a - b)).toEqual(progress);
  });

  it("keeps the chat model loaded on machines with plenty of memory", async () => {
    const llama = new FakeLlama();
    const runtime = new ImageRuntime(paths, hardware(32), { llamaRuntime: llama as unknown as ILlamaRuntime });
    await runtime.generateImage({ prompt: "a fox", modelId: "sd-turbo" });
    expect(llama.stops).toBe(0);
  });

  it("keeps a chat model loaded only when both fit, counting one still loading", async () => {
    const chat = (active: string | null, loading: string | null = null) =>
      Object.assign(new FakeLlama(), { getActiveModelId: () => active, getLoadingModelId: () => loading });
    for (const [llama, stops] of [
      [chat("qwen3.5-2b"), 0],
      [chat(null, "qwen3.5-2b"), 0],
      [chat("a-model-this-runtime-cannot-size"), 1],
      [chat(null, "a-model-this-runtime-cannot-size"), 1],
    ] as const) {
      const runtime = new ImageRuntime(paths, hardware(32), { llamaRuntime: llama as unknown as ILlamaRuntime });
      await runtime.generateImage({ prompt: "a fox", modelId: "sd-turbo" });
      expect(llama.stops).toBe(stops);
    }
  });

  it("falls back to an installed model when the automatic pick cannot be fetched or run", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("gone", { status: 404 })));
    // The stand-in engine is too old for the newer models.
    const old = new ImageRuntime(paths, hardware(16));
    expect(old.getActiveModel().id).toBe("z-image-turbo");
    expect(await old.generateImage({ prompt: "a fox" })).toMatchObject({ modelId: "sd-turbo" });

    // A new enough engine, but the download fails. The picture does not wait to find that out.
    process.env.FAKE_SD_NEW = "1";
    const runtime = new ImageRuntime(paths, hardware(16), { storageManager: fakeStorage().storage });
    expect(await runtime.generateImage({ prompt: "a fox" })).toMatchObject({ modelId: "sd-turbo" });
    await waitFor(async () => runtime.getModel("z-image-turbo")?.status === "error");

    // An older engine gets the single-file model, even when a newer model it cannot run is installed.
    await rm(join(paths.imageModelsDir, IMAGE_MODEL_CATALOG[0]!.files[0]!.localName));
    for (const file of IMAGE_MODEL_CATALOG.find((model) => model.id === "flux2-klein")!.files) {
      const target = join(paths.imageModelsDir, file.localName);
      const header = Buffer.alloc(16);
      if (file.localName.endsWith(".gguf")) {
        header.write("GGUF", 0, "ascii");
        header.writeUInt32LE(3, 4);
      } else {
        header.writeBigUInt64LE(4n, 0);
        header.write("{}  ", 8, "utf8");
      }
      await writeFile(target, header);
      await truncate(target, file.sizeBytes);
    }
    delete process.env.FAKE_SD_NEW;
    const bare = new ImageRuntime(paths, hardware(16), { storageManager: fakeStorage().storage });
    await bare.initialize();
    expect(bare.getModel("flux2-klein")?.status).toBe("installed");
    const ensure = vi.spyOn(bare, "ensureImageModel").mockResolvedValue(join(paths.imageModelsDir, "sd_turbo.safetensors"));
    expect(await bare.generateImage({ prompt: "a fox" })).toMatchObject({ modelId: "sd-turbo" });
    expect(ensure).toHaveBeenCalledWith("sd-turbo", expect.any(Function), undefined);
    process.env.FAKE_SD_NEW = "1";

    // A model the owner chose is not swapped for another, even one that is installed.
    expect(runtime.setChosenModel("z-image-turbo")).toBe(true);
    await expect(runtime.generateImage({ prompt: "a fox" })).rejects.toThrow(/404/);
  });

  it("makes the picture with a model already here while the newer pick downloads behind it", async () => {
    process.env.FAKE_SD_NEW = "1";
    const runtime = new ImageRuntime(paths, hardware(16), { storageManager: fakeStorage().storage });
    // A download that never ends: the picture must not wait for it.
    const ensure = vi.spyOn(runtime, "ensureImageModel").mockReturnValue(new Promise<string>(() => undefined));
    expect(runtime.getActiveModel().id).toBe("z-image-turbo");
    expect(await runtime.generateImage({ prompt: "a fox" })).toMatchObject({ modelId: "sd-turbo" });
    expect(ensure).toHaveBeenCalledTimes(1);
    expect(ensure).toHaveBeenCalledWith("z-image-turbo");

    // A model the owner chose waits for its own download. Nothing stands in for it.
    ensure.mockRejectedValue(new Error("offline"));
    expect(runtime.setChosenModel("z-image-turbo")).toBe(true);
    await expect(runtime.generateImage({ prompt: "a fox" })).rejects.toThrow(/offline/);
  });

  it("starts no download behind a picture when the engine here cannot run the newer pick", async () => {
    // The stand-in engine is too old for the newer models.
    const runtime = new ImageRuntime(paths, hardware(16), { storageManager: fakeStorage().storage });
    const ensure = vi.spyOn(runtime, "ensureImageModel");
    expect(await runtime.generateImage({ prompt: "a fox" })).toMatchObject({ modelId: "sd-turbo" });
    expect(ensure).not.toHaveBeenCalled();
  });

  it("explains an out-of-memory failure and leaves no partial image", async () => {
    process.env.FAKE_SD_MODE = "fail";
    const runtime = new ImageRuntime(paths, hardware(32));
    await expect(runtime.generateImage({ prompt: "a fox", modelId: "sd-turbo" })).rejects.toThrow(/Not enough memory/);
    expect(await readdir(paths.imagesDir)).toEqual([]);
  });

  it("stops on abort: kills sd-cli, removes the partial PNG and frees the model", async () => {
    process.env.FAKE_SD_MODE = "slow";
    const runtime = new ImageRuntime(paths, hardware(32));
    const controller = new AbortController();
    const run = runtime.generateImage({ prompt: "a fox", modelId: "sd-turbo", signal: controller.signal });
    const outcome = run.then(() => "resolved", (error: Error) => error.name);
    await waitFor(() => exists(join(fakeDir, "pid")));
    const pid = Number(await readFile(join(fakeDir, "pid"), "utf8"));

    expect(runtime.getBusyModelIds().has("sd-turbo")).toBe(true);
    expect(runtime.getInFlightImageIds().size).toBe(1);
    await expect(runtime.deleteModel("sd-turbo")).rejects.toThrow(/creating an image/);

    controller.abort();
    expect(await outcome).toBe("AbortError");
    expect(() => process.kill(pid, 0)).toThrow();
    expect(await readdir(paths.imagesDir)).toEqual([]);
    expect(runtime.getBusyModelIds().size).toBe(0);
    expect(runtime.getInFlightImageIds().size).toBe(0);
  });

  it("runs concurrent requests one at a time", async () => {
    process.env.FAKE_SD_MODE = "brief";
    const runtime = new ImageRuntime(paths, hardware(32));
    const [a, b] = await Promise.all([
      runtime.generateImage({ prompt: "one", modelId: "sd-turbo" }),
      runtime.generateImage({ prompt: "two", modelId: "sd-turbo" }),
    ]);
    expect(a.id).not.toBe(b.id);
    const events = (await readFile(join(fakeDir, "events.log"), "utf8")).trim().split("\n");
    expect(events).toEqual(["start", "end", "start", "end"]);
  });

  it("rejects an already-aborted request without spawning", async () => {
    const runtime = new ImageRuntime(paths, hardware(32));
    const controller = new AbortController();
    controller.abort();
    await expect(runtime.generateImage({ prompt: "a fox", signal: controller.signal })).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(await exists(join(fakeDir, "events.log"))).toBe(false);
  });
});

describe("ImageRuntime cancellation and holds (v2.2.2)", () => {
  const settle = <T,>(run: Promise<T>, ms = 500) =>
    Promise.race([
      run.then(() => "resolved", (error: Error) => error.name),
      new Promise<string>((resolve) => setTimeout(() => resolve("still waiting"), ms)),
    ]);

  it("Stop releases a request that is waiting for the image engine to install", async () => {
    const runtime = new ImageRuntime(paths, hardware(32));
    // An install that never finishes on its own, like a slow engine download.
    vi.spyOn(runtime, "ensureSdBinary").mockReturnValue(new Promise<string>(() => {}));
    const controller = new AbortController();
    const run = runtime.generateImage({ prompt: "a fox", modelId: "sd-turbo", signal: controller.signal });
    await new Promise((r) => setTimeout(r, 30));
    controller.abort();
    expect(await settle(run)).toBe("AbortError");
    expect(runtime.getBusyModelIds().size).toBe(0);
  });

  it("a request that joins an engine install another request started still sees its progress", async () => {
    const runtime = new ImageRuntime(paths, hardware(32));
    // A slow first-time engine download that reports progress through the callback it was given.
    let report: ((progress: number, detail: string) => void) | undefined;
    let failInstall: (error: Error) => void = () => {};
    vi.spyOn(runtime as unknown as { doEnsureSdBinary: (onProgress?: (p: number, d: string) => void) => Promise<string> }, "doEnsureSdBinary")
      .mockImplementation((onProgress) => {
        report = onProgress;
        return new Promise<string>((_, reject) => { failInstall = reject; });
      });

    // The first request starts the install, then the user stops it.
    const firstStop = new AbortController();
    const first = runtime.generateImage({ prompt: "a fox", modelId: "sd-turbo", signal: firstStop.signal })
      .catch((error: Error) => error.name);
    await waitFor(async () => report !== undefined);
    firstStop.abort();
    expect(await first).toBe("AbortError");

    // A second request arrives while the shared install keeps going.
    const seen: Array<number | undefined> = [];
    const second = runtime.generateImage({
      prompt: "a cat", modelId: "sd-turbo",
      onStatus: (status) => { if (status.stage === "preparing_engine") seen.push(status.progress); },
    }).catch((error: Error) => error.message);
    await new Promise((r) => setTimeout(r, 20));

    report?.(0.5, "Downloading the image engine");
    expect(seen).toContain(0.5);

    failInstall(new Error("install ended"));
    expect(await second).toBe("install ended");
  });

  it("does not start painting when Stop arrives while memory is being freed", async () => {
    const controller = new AbortController();
    class StoppingLlama extends FakeLlama {
      override async stop() {
        this.stops += 1;
        controller.abort();
      }
    }
    const runtime = new ImageRuntime(paths, hardware(16), { llamaRuntime: new StoppingLlama() as unknown as ILlamaRuntime });
    const stages: string[] = [];
    const run = runtime.generateImage({
      prompt: "a fox", modelId: "sd-turbo", signal: controller.signal, onStatus: (s) => stages.push(s.stage),
    });
    await expect(run).rejects.toMatchObject({ name: "AbortError" });
    expect(stages).not.toContain("generating");
    expect(await exists(join(fakeDir, "events.log"))).toBe(false);
  });

  it("a new caller is not failed by a download another caller already stopped", async () => {
    const model = IMAGE_MODEL_CATALOG.find((entry) => entry.id !== "sd-turbo")!;
    let admissions = 0;
    let releaseFirst: (value: { ok: boolean; freedBytes: number }) => void = () => {};
    const { storage } = fakeStorage();
    (storage as unknown as { ensureSpaceForDownload: unknown }).ensureSpaceForDownload = () => {
      admissions += 1;
      if (admissions === 1) return new Promise((resolve) => { releaseFirst = resolve; });
      return Promise.resolve({ ok: false, freedBytes: 0, message: "no space for the second caller" });
    };
    const runtime = new ImageRuntime(paths, hardware(32), { storageManager: storage });
    await runtime.initialize();

    const controller = new AbortController();
    const first = runtime.ensureImageModel(model.id, undefined, controller.signal);
    const firstOutcome = first.then(() => "resolved", (error: Error) => error.name);
    await waitFor(async () => admissions === 1);
    controller.abort();
    expect(await firstOutcome).toBe("AbortError");

    // The stopped transfer is still winding down when the second caller arrives.
    const second = runtime.ensureImageModel(model.id).then(() => "resolved", (error: Error) => `${error.name}: ${error.message}`);
    releaseFirst({ ok: true, freedBytes: 0 });
    const outcome = await second;
    expect(outcome).not.toContain("AbortError");
    expect(outcome).toContain("no space for the second caller");
    expect(admissions).toBe(2);
  });

  it("Stop releases a caller that is waiting out a download someone else stopped", async () => {
    const model = IMAGE_MODEL_CATALOG.find((entry) => entry.id !== "sd-turbo")!;
    let admissions = 0;
    let releaseFirst: (value: { ok: boolean; freedBytes: number }) => void = () => {};
    const { storage } = fakeStorage();
    (storage as unknown as { ensureSpaceForDownload: unknown }).ensureSpaceForDownload = () => {
      admissions += 1;
      return new Promise((resolve) => { releaseFirst = resolve; });
    };
    const runtime = new ImageRuntime(paths, hardware(32), { storageManager: storage });
    await runtime.initialize();

    const firstStop = new AbortController();
    const first = runtime.ensureImageModel(model.id, undefined, firstStop.signal).catch((error: Error) => error.name);
    await waitFor(async () => admissions === 1);
    firstStop.abort();
    expect(await first).toBe("AbortError");

    // The stopped transfer has not wound down yet. The second caller waits for it, then stops.
    const secondStop = new AbortController();
    let secondOutcome = "pending";
    void runtime.ensureImageModel(model.id, undefined, secondStop.signal).then(
      () => { secondOutcome = "resolved"; },
      (error: Error) => { secondOutcome = error.name; },
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    secondStop.abort();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(secondOutcome).toBe("AbortError");
    expect(admissions).toBe(1);
    releaseFirst({ ok: false, freedBytes: 0 });
  });

  it("holds a finished image against cleanup until its message is saved", async () => {
    const runtime = new ImageRuntime(paths, hardware(32));
    const image = await runtime.generateImage({ prompt: "a fox", modelId: "sd-turbo" });
    expect(runtime.getInFlightImageIds().has(image.id)).toBe(true);
    runtime.releaseImageHolds([image.id]);
    expect(runtime.getInFlightImageIds().has(image.id)).toBe(false);

    // A held image can still be deleted on purpose (the turn was cancelled), which drops the hold.
    const second = await runtime.generateImage({ prompt: "a hare", modelId: "sd-turbo" });
    await runtime.deleteImageFile(second.id);
    expect(runtime.getImagePath(second.id)).toBeNull();
    expect(runtime.getInFlightImageIds().size).toBe(0);
  });
});
