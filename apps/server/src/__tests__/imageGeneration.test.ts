import { EventEmitter } from "node:events";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HardwareProfile } from "@cloudless/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CloudlessPaths, ILlamaRuntime, IStorageManager } from "../engineTypes.js";
import { IMAGE_MODEL_CATALOG, ImageRuntime } from "../runtime/imageRuntime.js";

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

  // A sparse "installed" model: valid header, exact catalog size.
  const swift = IMAGE_MODEL_CATALOG.find((model) => model.id === "sd-turbo")!;
  const header = Buffer.from('{"__metadata__":{}}');
  const length = Buffer.alloc(8);
  length.writeBigUInt64LE(BigInt(header.length));
  const modelPath = join(paths.imageModelsDir, swift.hfFile);
  await writeFile(modelPath, Buffer.concat([length, header]));
  await truncate(modelPath, swift.sizeBytes);
});

afterEach(async () => {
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
