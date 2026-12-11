import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { HardwareProfile } from "@cloudless/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PictureImports } from "../models/pictureImports.js";
import { ensureCloudlessDirs, resolveCloudlessPaths } from "../paths.js";
import { buildSdArgs, ImageRuntime } from "../runtime/imageRuntime.js";

function checkpoint(context = 768) {
  let payloadSize = 0;
  const tensors: [string, number[]][] = [
    ["first_stage_model.decoder.conv_out.weight", [3, 2]],
    ["model.diffusion_model.input_blocks.0.0.weight", [2, 4]],
    ["model.diffusion_model.middle_block.attn2.to_k.weight", [2, context]],
    ["cond_stage_model.transformer.text_model.embeddings.token_embedding.weight", [2, 2]],
  ];
  const header = Buffer.from(JSON.stringify(Object.fromEntries(tensors.map(([k, shape]) => {
    const offset = payloadSize;
    payloadSize += shape.reduce((a, b) => a * b, 1) * 2;
    return [k, { shape, dtype: "F16", data_offsets: [offset, payloadSize] }];
  }))));
  const prefix = Buffer.alloc(8);
  prefix.writeBigUInt64LE(BigInt(header.length));
  return Buffer.concat([prefix, header, Buffer.alloc(payloadSize, 1)]);
}

const hardware = { totalMemoryGB: 128, freeDiskBytes: 500 * 1024 ** 3, isAppleSilicon: true } as HardwareProfile;
let paths: ReturnType<typeof resolveCloudlessPaths>;
let runtime: ImageRuntime;
let online = true;
let imports: PictureImports;
beforeEach(async () => {
  vi.stubEnv("CLOUDLESS_DATA_DIR", await mkdtemp(path.join(os.tmpdir(), "picture-import-")));
  paths = resolveCloudlessPaths();
  await ensureCloudlessDirs(paths);
  runtime = new ImageRuntime(paths, hardware);
  await runtime.initialize();
  online = true;
  imports = new PictureImports(paths, 128, runtime, () => online);
});
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await runtime.stop();
  await rm(paths.dataDir, { recursive: true, force: true });
});

describe("custom picture models", () => {
  it("identifies Qwen's Q6 encoder, asks before fetching, and uses Turbo's noise schedule", async () => {
    const net = vi.fn(() => { throw new Error("unexpected network request"); });
    vi.stubGlobal("fetch", net);
    const repo = "AtomicChat/Qwen-Image-2.1-Turbo-Uncensored-GGUF";
    const request = { url: `https://huggingface.co/${repo}/blob/main/Qwen-Image-2.1-Turbo-Uncensored-AD-Q6_K.gguf` };
    const plan = (await imports.plan(request))!;
    const picture = plan.inspection.picture!;
    expect(picture.files.map(f => [f.role, f.sizeBytes])).toEqual([["diffusion", 4201694944], ["text_encoder", 7490550720], ["vae", 675509688]]);
    expect(picture.missingBytes).toBe(12367755352);
    expect(runtime.getModel(plan.definition.id)).toBeUndefined();
    await expect(imports.add(plan, { modelId: plan.definition.id, hashes: [] })).rejects.toThrow(/Check the model again/);
    expect(net).not.toHaveBeenCalled();
    online = false;
    expect((await imports.plan(request))?.inspection.ok).toBe(false);
    const features = { samplingMethod: true, seed: true, eulerA: true, stepsFlag: "--steps", diffusionModel: true, llm: true };
    const run = { prompt: "an orange", outputPath: "out.png", width: 512, height: 512 };
    expect(() => buildSdArgs(plan.definition, ".", features, run)).toThrow(/noise schedule/);
    const args = buildSdArgs(plan.definition, ".", { ...features, customSigmas: true }, run);
    expect(args[args.indexOf("--sigmas") + 1]).toBe("1,0.978453,0.95418,0.926626,0.89508,0.845148,0.704534,0.414568,0");
    expect(args[args.indexOf("--llm") + 1]).toContain("text_encoder.gguf");
  });

  it("adds a complete local checkpoint offline, restores the option and preserves the source on removal", async () => {
    online = false;
    const original = path.join(paths.modelsDir, "My landscape.safetensors");
    await writeFile(original, checkpoint());
    const plan = (await imports.plan({ path: original }))!;
    const { id } = plan.definition;
    expect(plan.inspection.picture).toMatchObject({ missingBytes: 0, files: [{ role: "checkpoint", available: true }] });
    await imports.add(plan, { modelId: id, hashes: [] });
    const installed = await runtime.ensureImageModel(id);
    expect(await readFile(installed)).toEqual(checkpoint());
    expect(runtime.getRecommendedModel().id).not.toBe(id);
    await runtime.stop();
    runtime = new ImageRuntime(paths, hardware);
    await new PictureImports(paths, 128, runtime, () => false).restore();
    await runtime.initialize();
    expect(runtime.getModel(id)?.status).toBe("installed");
    expect(runtime.setChosenModel(id)).toBe(true);
    expect(runtime.getActiveModel().id).toBe(id);
    await runtime.deleteModel(id);
    expect(await readFile(original)).toEqual(checkpoint());
    expect(runtime.getModel(id)).toBeUndefined();
    await writeFile(original, checkpoint(1024));
    await expect(imports.plan({ path: original })).rejects.toThrow(/complete Stable Diffusion/);
  });

  it("checks an explicitly linked checkpoint and reuses a matching renamed file", async () => {
    const bytes = checkpoint();
    const hash = createHash("sha256").update(bytes).digest("hex");
    const revision = "a".repeat(40);
    const name = "landscape.safetensors";
    const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
      if (String(url).includes("/api/models/")) return Response.json({ sha: revision, siblings: [{ rfilename: name, size: bytes.length, lfs: { sha256: hash } }] });
      const range = new Headers(init?.headers).get("Range")!;
      expect(String(url)).toContain(revision);
      const start = Number(/bytes=(\d+)-/.exec(range)![1]);
      return new Response(bytes.subarray(start), { status: 206 });
    });
    imports = new PictureImports(paths, 128, runtime, () => true, undefined, fetchImpl);
    const request = { url: `https://huggingface.co/models/example/landscapes/blob/main/${name}` };
    const first = (await imports.plan(request))!;
    expect(first.inspection.picture?.missingBytes).toBe(bytes.length);
    await writeFile(path.join(paths.imageModelsDir, "renamed.safetensors"), bytes);
    const second = (await imports.plan(request))!;
    expect(second.inspection.picture?.missingBytes).toBe(0);
    expect(second.definition.id).toBe(first.definition.id);
    expect(second.definition.files[0]?.downloadUrl).toContain(revision);
  });

  it("counts resumable bytes and reports a failed download in the picker", async () => {
    const url = "AtomicChat/Qwen-Image-2.1-Turbo-GGUF";
    const initial = (await imports.plan({ url }))!;
    const first = initial.definition.files[0]!;
    await writeFile(path.join(paths.imageModelsDir, first.localName + ".part"), Buffer.from("GGUF"));
    const plan = (await imports.plan({ url }))!;
    expect(plan.inspection.picture!.missingBytes).toBe(initial.definition.sizeBytes - 4);
    vi.stubGlobal("fetch", vi.fn(async () => new Response("gone", { status: 404 })));
    await imports.add(plan, { modelId: plan.definition.id, hashes: plan.inspection.picture!.files.map(f => f.sha256) });
    await expect(runtime.ensureImageModel(plan.definition.id)).rejects.toThrow();
    expect(runtime.getModel(plan.definition.id)).toMatchObject({ status: "error", error: expect.any(String) });
  });

  it("uses family-specific parts for a custom FLUX quant and rejects projectors", async () => {
    const plan = (await imports.plan({ url: "https://huggingface.co/leejet/FLUX.2-klein-4B-GGUF/blob/main/flux-2-klein-4b-Q4_0.gguf" }))!;
    expect(plan.definition.files.map(f => path.basename(f.hfFile))).toEqual(["flux-2-klein-4b-Q4_0.gguf", "Qwen3-4B-Q4_K_M.gguf", "flux2-vae.safetensors"]);
    await expect(imports.plan({ url: "https://huggingface.co/AtomicChat/Qwen-Image-2.1-Turbo-Uncensored-GGUF/blob/main/mmproj-Qwen-Image-2.1-Turbo-Uncensored-F16.gguf" })).rejects.toThrow(/no matching picture pipeline/);
    expect(await imports.plan({ url: "unsloth/Qwen3-VL-8B-Instruct-GGUF" })).toBeNull();
  });
});
