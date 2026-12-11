import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { CustomModelInspection, CustomModelRequest, ImageModelDefinition, ImageModelFile, ModelDefinition } from "@cloudless/shared";
import type { CloudlessPaths, IStorageManager } from "../engineTypes.js";
import { IMAGE_MODEL_CATALOG, ImageRuntime, looksLikeModelPrefix, sha256File } from "../runtime/imageRuntime.js";
import { fileByteSource, httpByteSource, type ByteSource } from "./gguf.js";
import { activeModelImports } from "./activeModelImports.js";
import { getActiveCatalog, getUserModels } from "./catalog.js";
import { pictureVariants } from "./pictureVariants.js";
import { CustomModelError, hfJson, parseHuggingFaceLink, type HuggingFaceLink } from "./modelSources.js";

function pinned(role: ImageModelFile["role"], repo: string, rev: string, name: string, sizeBytes: number, sha256: string): ImageModelFile {
  return { role, hfRepo: repo, hfRevision: rev, hfFile: name, localName: path.basename(name), sizeBytes, sha256,
    downloadUrl: `https://huggingface.co/${repo}/resolve/${rev}/${name}` };
}

const variants = pictureVariants.flatMap(group => group.files.map(([name, size, hash]) => ({
  family: group.family,
  file: pinned(group.family === "qwen21encoder" ? "text_encoder" : "diffusion", group.repo, group.revision, name, size, hash),
})));
const byHash = new Map(variants.map(v => [v.file.sha256, v]));
const standardEncoder = pinned("text_encoder", "unsloth/Qwen3-VL-8B-Instruct-GGUF", "b93a7ee713758252c555be4210c00540df954dc2",
  "Qwen3-VL-8B-Instruct-Q4_K_M.gguf", 5027785568, "108e7ff92b78eefd3db4741885104acba514255c11b617d3c7b197a5f46efe89");
const turboVae = pinned("vae", "Comfy-Org/Qwen-Image-2.1", "aacf31a6d48e707f352ecba714cee0680da3479b",
  "vae/qwen_image_2.1_vae_bf16.safetensors", 675509688, "bb21f7473051e1ac368515dd3f2e15cd44d7a11748ee8823e1ddca3e4876b7c9");
const gb = 1024 ** 3;

export function pictureImportHint(model: ModelDefinition): ModelDefinition {
  const variant = model.sha256 && byHash.get(model.sha256);
  if (!variant) return model;
  const label = variant.family === "qwen21encoder"
    ? `Qwen Image 2.1 Turbo (${variant.file.hfFile.replace(/^.*Uncensored-|\.gguf$/g, "")} encoder)`
    : variant.file.hfFile.replace(/\.gguf$/i, "");
  return { ...model, pictureImportName: label };
}

// Only identities are persisted. Download URLs, component roles and launch arguments come from the app.
type PictureRecord = { main: string; encoder?: string } | { checkpoint: "sd1" | "sdxl"; name: string; size: number; hash: string; source?: { repo: string; revision: string; file: string } };

function definitionFor(record: PictureRecord): ImageModelDefinition | null {
  let files: ImageModelFile[];
  let recipe: Omit<ImageModelDefinition, "files" | "sizeBytes" | "id">;
  if ("checkpoint" in record) {
    if (!["sd1", "sdxl"].includes(record.checkpoint) || !Number.isSafeInteger(record.size) || record.size <= 0 ||
      !/^[a-f0-9]{64}$/.test(record.hash) || typeof record.name !== "string" || record.name.length > 255 ||
      /[\\/\x00-\x1f]/.test(record.name) || !record.name.toLowerCase().endsWith(".safetensors")) return null;
    files = [{ role: "checkpoint", localName: "checkpoint.safetensors", hfFile: record.name, hfRepo: "local", hfRevision: "",
      sizeBytes: record.size, sha256: record.hash, downloadUrl: "" }];
    if (record.source) {
      const { repo, revision, file } = record.source;
      if (typeof repo !== "string" || typeof revision !== "string" || typeof file !== "string" || !/^[a-f0-9]{40}$/.test(revision)) return null;
      const link = parseHuggingFaceLink(`https://huggingface.co/${repo}/blob/${revision}/${file}`);
      if (link?.repo !== repo || link.revision !== revision || link.file !== file || path.basename(file) !== record.name) return null;
      files = [pinned("checkpoint", repo, revision, file, record.size, record.hash)];
    }
    const xl = record.checkpoint === "sdxl";
    recipe = { displayName: record.name.slice(0, -12), shortName: xl ? "Custom SDXL" : "Custom SD", tagline: "Stable Diffusion checkpoint",
      steps: 20, cfgScale: 7, minRamGB: xl ? 14 : 8, defaultWidth: xl ? 1024 : 512, defaultHeight: xl ? 1024 : 512 };
    const catalogModel = IMAGE_MODEL_CATALOG.find(m => m.files.some(f => f.role === "checkpoint" && f.sha256 === record.hash));
    if (catalogModel) {
      recipe = { ...catalogModel, displayName: recipe.displayName };
      files = catalogModel.files;
    }
  } else {
    const main = byHash.get(record.main);
    if (!main || main.file.role !== "diffusion") return null;
    if (main.family === "qwen21") {
      const encoder = record.encoder ? byHash.get(record.encoder)?.file : standardEncoder;
      if (encoder?.role !== "text_encoder") return null;
      files = [main.file, encoder, turboVae];
      const quant = (file: ImageModelFile) => file.hfFile.split("Turbo-").pop()!.replace(/\.gguf$/, "");
      recipe = { displayName: `Qwen Image 2.1 Turbo (${quant(main.file)}${record.encoder ? " · " + quant(encoder) + " encoder" : ""})`,
        shortName: "Qwen Image 2.1 Turbo", tagline: "Qwen Image 2.1 Turbo with Qwen3-VL and its matching VAE",
        minRamGB: 24, steps: 8, cfgScale: 1, sampler: "euler", defaultWidth: 1024, defaultHeight: 1024,
        sigmas: [1, 0.978453, 0.95418, 0.926626, 0.89508, 0.845148, 0.704534, 0.414568, 0],
        license: { name: "Qwen Research License", url: "https://huggingface.co/Qwen/Qwen-Image-2.1-Turbo/blob/main/LICENSE" } };
    } else {
      const base = IMAGE_MODEL_CATALOG.find(m => m.id === main.family);
      if (!base || record.encoder) return null;
      files = [main.file, ...base.files.filter(f => f.role !== "diffusion")];
      recipe = { ...base, displayName: main.file.hfFile.replace(/\.gguf$/, "") };
    }
  }
  const id = "picture-" + files.map(f => f.sha256.slice(0, 16)).join("-");
  const sizeBytes = files.reduce((sum, f) => sum + f.sizeBytes, 0);
  return { ...recipe, id, custom: true, sizeBytes, minRamGB: Math.max(recipe.minRamGB, Math.ceil(sizeBytes / gb * 1.35 + 3)),
    files: files.map(f => ({ ...f, localName: `${id}--${f.role}${path.extname(f.hfFile)}` })) };
}

/** Identify a full SD1 / SDXL base checkpoint by its denoiser dimensions, VAE and text encoder tensors. */
async function checkpointFamily(read: ByteSource, size: number): Promise<"sd1" | "sdxl" | null> {
  try {
    const prefix = await read(0, 8);
    if (prefix.length < 8) return null;
    const length = Number(prefix.readBigUInt64LE());
    if (length < 2 || length > Math.min(8 * 1024 * 1024, size - 8)) return null;
    const header = (await read(8, length)).subarray(0, length);
    if (header.length !== length) return null;
    const tensors = JSON.parse(header.toString("utf8"));
    if (!tensors || typeof tensors !== "object" || Array.isArray(tensors)) return null;
    const keys = Object.keys(tensors).filter(k => k !== "__metadata__");
    const payloadBytes = size - length - 8;
    let last = 0;
    for (const key of keys) {
      const offsets = tensors[key]?.data_offsets;
      if (!Array.isArray(offsets) || offsets.length !== 2 || !offsets.every(Number.isSafeInteger) ||
        offsets[0] < 0 || offsets[1] <= offsets[0] || offsets[1] > payloadBytes) return null;
      last = Math.max(last, offsets[1]);
    }
    if (last !== payloadBytes || !tensors["first_stage_model.decoder.conv_out.weight"] ||
      tensors["model.diffusion_model.input_blocks.0.0.weight"]?.shape?.[1] !== 4) return null;
    const context = tensors[keys.find(k => k.startsWith("model.diffusion_model.") && k.endsWith(".attn2.to_k.weight")) ?? ""]?.shape?.[1];
    if (context === 768 && keys.some(k => k.startsWith("cond_stage_model.transformer."))) return "sd1";
    if (context === 2048 && [0, 1].every(i => keys.some(k => k.startsWith(`conditioner.embedders.${i}.`)))) return "sdxl";
    return null;
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

const checkpointHelp = "Choose a complete Stable Diffusion 1.x or SDXL base checkpoint with its text encoder and VAE.";

async function remoteCheckpoint(link: HuggingFaceLink, fetchImpl: typeof fetch): Promise<PictureRecord> {
  const { body } = await hfJson(`https://huggingface.co/api/models/${link.repo}/revision/${encodeURIComponent(link.revision ?? "main")}?blobs=true`, fetchImpl);
  const info = body as { sha?: string; gated?: unknown; siblings?: { rfilename: string; size: number; lfs?: { sha256: string } }[] };
  const entry = info?.siblings?.find(f => f.rfilename === link.file);
  const revision = info?.sha;
  const hash = entry?.lfs?.sha256;
  if (info?.gated || !revision || !/^[a-f0-9]{40}$/.test(revision) || !entry || !Number.isSafeInteger(entry.size) || !hash || !/^[a-f0-9]{64}$/.test(hash)) {
    throw new CustomModelError("Cloudless needs a public checkpoint with a verified file size and checksum.");
  }
  const file = pinned("checkpoint", link.repo, revision, entry.rfilename, entry.size, hash);
  const family = await checkpointFamily(httpByteSource(file.downloadUrl, {}, fetchImpl), entry.size);
  if (!family) throw new CustomModelError(checkpointHelp);
  return { checkpoint: family, name: path.basename(entry.rfilename), size: entry.size, hash,
    source: { repo: link.repo, revision, file: entry.rfilename } };
}

interface PicturePlan {
  record: PictureRecord;
  definition: ImageModelDefinition;
  sources: Map<string, string>;
  inspection: CustomModelInspection;
}

export class PictureImports {
  private readonly active = new Set<string>();
  private readonly hashes = new Map<string, { stamp: string; hash: string }>();
  private readonly recordsDir: string;

  constructor(private readonly paths: Pick<CloudlessPaths, "modelsDir" | "imageModelsDir" | "dataDir">,
    private readonly memoryGB: number, private readonly runtime: ImageRuntime,
    private readonly online: () => boolean, private readonly storage?: IStorageManager, private readonly fetchImpl: typeof fetch = fetch) {
    this.recordsDir = path.join(paths.dataDir, "picture-imports");
  }

  async restore(): Promise<void> {
    for (const name of await readdir(this.recordsDir).catch(() => [] as string[])) {
      if (!/^picture-(?:[a-f0-9]{16}-?){1,3}\.json$/.test(name)) continue;
      try {
        const record: PictureRecord = JSON.parse(await readFile(path.join(this.recordsDir, name), "utf8"));
        const definition = definitionFor(record);
        if (definition && name === definition.id + ".json") this.runtime.registerPictureModel(definition);
      } catch { /* An unreadable record cannot supply a model. */ }
    }
  }

  private async hash(file: string): Promise<string> {
    const info = await stat(file, { bigint: true });
    const stamp = [info.dev, info.ino, info.size, info.ctimeNs, info.mtimeNs].join(":");
    const cached = this.hashes.get(file);
    if (cached?.stamp === stamp) return cached.hash;
    const hash = await sha256File(file);
    if (this.hashes.size > 512) this.hashes.clear();
    this.hashes.set(file, { stamp, hash });
    return hash;
  }

  private async inventory(selected?: string) {
    const dirs = new Set([this.paths.modelsDir, this.paths.imageModelsDir]);
    if (selected) dirs.add(path.dirname(selected));
    const files = new Map<number, string[]>();
    for (const dir of dirs) {
      const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if ((!entry.isFile() && !entry.isSymbolicLink()) || !/\.(gguf|safetensors)$/i.test(entry.name)) continue;
        const file = path.join(dir, entry.name);
        const info = await stat(file).catch(() => null);
        if (!info?.isFile()) continue;
        const matches = files.get(info.size) ?? [];
        matches.push(file);
        files.set(info.size, matches);
      }
    }
    return files;
  }

  async plan(request: CustomModelRequest): Promise<PicturePlan | null> {
    let selected = request.path;
    if (request.installedModelId) {
      const saved = getUserModels().find(m => m.id === request.installedModelId);
      if (!saved || !path.isAbsolute(this.paths.modelsDir) || path.basename(saved.hfFile) !== saved.hfFile)
        throw new CustomModelError("This downloaded model is no longer available.");
      selected = path.join(this.paths.modelsDir, saved.hfFile);
    }
    let record: PictureRecord | undefined;
    let sourceFile: ImageModelFile | undefined;
    let group = variants;
    if (selected) {
      if (!path.isAbsolute(selected) || selected.includes("\0")) return null;
      const info = await stat(selected).catch(() => null);
      if (!info?.isFile()) return null;
      if (/\.safetensors$/i.test(selected)) {
        const { source, close } = await fileByteSource(selected);
        const family = await checkpointFamily(source, info.size).finally(close);
        if (!family) throw new CustomModelError(checkpointHelp);
        record = { checkpoint: family, name: path.basename(selected), size: info.size, hash: await this.hash(selected) };
      } else {
        if (!/\.gguf$/i.test(selected) || !variants.some(v => v.file.sizeBytes === info.size)) return null;
        const v = byHash.get(await this.hash(selected));
        if (!v) return null;
        group = [v];
      }
    } else {
      const link = request.url && parseHuggingFaceLink(request.url);
      if (!link) return null;
      if (link.file?.toLowerCase().endsWith(".safetensors")) {
        if (!this.online()) throw new CustomModelError("Web access is off. Choose the local checkpoint file instead.");
        record = await remoteCheckpoint(link, this.fetchImpl);
      } else {
        group = variants.filter(v => v.file.hfRepo.toLowerCase() === link.repo.toLowerCase());
        if (!group.length) return null;
        if ((link.revision && link.revision !== "main" && link.revision !== group[0]!.file.hfRevision) || link.folder)
          throw new CustomModelError("Cloudless has no verified picture components for that revision or folder.");
        if (link.file) group = group.filter(v => v.file.hfFile === link.file);
        if (!group.length) throw new CustomModelError("This file has no matching picture pipeline. Choose a denoiser or a supported text encoder.");
      }
    }
    const inventory = await this.inventory(selected);
    const findLocal = async (file: ImageModelFile): Promise<string | undefined> => {
      for (const candidate of inventory.get(file.sizeBytes) ?? []) {
        if (await this.hash(candidate).catch(() => null) === file.sha256) return candidate;
      }
    };
    const preferred = async (options: typeof variants) => {
      for (const item of options) if (await findLocal(item.file)) return item;
      return options.find(v => /Q4_K(?:_M)?\.gguf$/i.test(v.file.hfFile)) ?? options[0]!;
    };
    if (!record) {
      const choice = await preferred(group);
      sourceFile = choice.file;
      if (choice.family === "qwen21encoder") {
        const main = await preferred(variants.filter(v => v.family === "qwen21"));
        record = { main: main.file.sha256, encoder: choice.file.sha256 };
      } else {
        record = { main: choice.file.sha256 };
        if (choice.family === "qwen21" && !await findLocal(standardEncoder)) {
          const candidate = await preferred(variants.filter(v => v.family === "qwen21encoder"));
          if (await findLocal(candidate.file)) record.encoder = candidate.file.sha256;
        }
      }
    }
    const definition = definitionFor(record);
    if (!definition) throw new CustomModelError("Cloudless cannot use this picture model file. Choose a supported version.");
    const sources = new Map<string, string>();
    for (const file of definition.files) {
      const target = path.join(this.paths.imageModelsDir, file.localName);
      const inPlace = inventory.get(file.sizeBytes)?.includes(target) && (await this.hash(target).catch(() => null)) === file.sha256;
      const local = inPlace ? target : await findLocal(file);
      if (local) sources.set(file.sha256, local);
    }
    let missingBytes = 0;
    const files = [];
    for (const file of definition.files) {
      const available = sources.has(file.sha256);
      let remainingBytes = available ? 0 : file.sizeBytes;
      if (!available) {
        const part = path.join(this.paths.imageModelsDir, file.localName + ".part");
        const bytes = (await stat(part).catch(() => null))?.size ?? 0;
        if (bytes > 0 && bytes <= file.sizeBytes && await looksLikeModelPrefix(part, file.localName)) remainingBytes -= bytes;
      }
      missingBytes += remainingBytes;
      files.push({ role: file.role, name: path.basename(file.hfFile), sizeBytes: file.sizeBytes,
        sha256: file.sha256, available, remainingBytes });
    }
    const reasons: string[] = [];
    if (this.memoryGB < definition.minRamGB) reasons.push(`This picture model needs about ${definition.minRamGB} GB of memory. This computer has ${Math.round(this.memoryGB)} GB.`);
    if (missingBytes && !this.online()) reasons.push("Turn on web access to fetch the missing picture files.");
    return { record, definition, sources, inspection: {
      picture: { modelId: definition.id, files, missingBytes }, source: selected ? "user-file" : "user-link",
      name: definition.displayName, fileName: sourceFile?.hfFile ?? definition.files[0]!.hfFile, sizeBytes: definition.sizeBytes,
      ...(sourceFile ? { repo: sourceFile.hfRepo, revision: sourceFile.hfRevision } : {}),
      ...(!selected && sourceFile ? { alternatives: variants.filter(v => v.file.hfRepo === sourceFile!.hfRepo).map(v => {
        const size = definition.sizeBytes - sourceFile!.sizeBytes + v.file.sizeBytes;
        return { fileName: v.file.hfFile, sizeBytes: v.file.sizeBytes, quantization: v.file.hfFile.replace(/\.gguf$/, ""),
          fits: Math.ceil(size / gb * 1.35 + 3) <= this.memoryGB };
      }) } : {}),
      ok: !reasons.length, reasons, notes: [], quantization: "", parameterLabel: "", architecture: null,
      contextLength: 0, nativeContextLength: null, estimatedMemoryGB: definition.minRamGB,
      fit: null, fitLabel: null, speedEstimate: null, supportsReasoning: false, vision: false,
      existingModelId: this.runtime.getModel(definition.id)?.status === "installed" &&
        definition.files.every(f => sources.get(f.sha256) === path.join(this.paths.imageModelsDir, f.localName)) ? definition.id : null,
    } };
  }

  async add(plan: PicturePlan, approval: CustomModelRequest["pictureDownload"]) {
    const { definition, inspection } = plan;
    const id = definition.id;
    if (!inspection.ok) throw new CustomModelError(inspection.reasons[0]!);
    if (approval?.modelId !== id || inspection.picture!.files.some(f => !f.available && !approval.hashes.includes(f.sha256))) {
      throw new CustomModelError("The required picture files changed. Check the model again before downloading.", 409);
    }
    const status = this.runtime.getModel(id)?.status;
    if (inspection.existingModelId || ["queued", "downloading", "verifying"].includes(status ?? "")) return { modelId: id, inspection };
    if (this.active.has(id)) throw new CustomModelError("Cloudless is already adding this picture model.", 409);
    this.active.add(id);
    const reservationId = `picture-import:${id}`;
    const created: string[] = [];
    const accepted = new Set(approval.hashes);
    const donors = new Set(plan.sources.values());
    const protectedIds = new Set([id,
      ...getActiveCatalog().filter(m => donors.has(path.join(this.paths.modelsDir, m.hfFile))).map(m => m.id),
      ...this.runtime.getModels().filter(m => m.definition.files.some(f => donors.has(path.join(this.paths.imageModelsDir, f.localName)))).map(m => m.definition.id),
    ]);
    try {
      await mkdir(this.paths.imageModelsDir, { recursive: true });
      const copies = definition.files.filter(f => plan.sources.has(f.sha256) && plan.sources.get(f.sha256) !== path.join(this.paths.imageModelsDir, f.localName));
      if (this.storage && copies.length) {
        const space = await this.storage.ensureSpaceForDownload(copies.reduce((sum, f) => sum + f.sizeBytes, 0), { reservationId, protectedModelIds: protectedIds, budgetOnly: true });
        if (!space.ok) throw new CustomModelError(space.message ?? "Not enough storage to add this picture model.", 507);
      }
      for (const file of copies) {
        const dest = path.join(this.paths.imageModelsDir, file.localName);
        const tmp = dest + "." + randomUUID() + ".importing";
        activeModelImports.add(tmp);
        try {
          await copyFile(plan.sources.get(file.sha256)!, tmp, constants.COPYFILE_FICLONE);
          if (await sha256File(tmp) !== file.sha256) throw new CustomModelError("A local file changed. Check the model again.");
          await rename(tmp, dest);
          created.push(dest);
        } finally {
          activeModelImports.delete(tmp);
          await rm(tmp, { force: true });
        }
      }
      // A same-size damaged file would otherwise pass the runtime's inexpensive startup check.
      for (const file of definition.files) {
        if (!plan.sources.has(file.sha256)) await rm(path.join(this.paths.imageModelsDir, file.localName), { force: true });
      }
      await mkdir(this.recordsDir, { recursive: true });
      const target = path.join(this.recordsDir, id + ".json");
      const tmp = target + "." + randomUUID();
      try { await writeFile(tmp, JSON.stringify(plan.record), { flush: true }); await rename(tmp, target); }
      finally { await rm(tmp, { force: true }); }
      this.runtime.registerPictureModel(definition);
      this.storage?.releaseDownloadBytes?.(reservationId);
      // The runtime owns progress, retries and errors after the form closes.
      void this.runtime.ensureImageModel(id, undefined, undefined, { allowedHashes: accepted, protectedModelIds: protectedIds }).catch(() => {});
      return { modelId: id, inspection };
    } catch (error) {
      await Promise.all(created.map(file => rm(file, { force: true })));
      throw error;
    } finally {
      this.storage?.releaseDownloadBytes?.(reservationId);
      this.active.delete(id);
    }
  }
}
