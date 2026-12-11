import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { constants as fsConstants, createReadStream, createWriteStream, existsSync, type WriteStream } from "node:fs";
import {
  access,
  chmod,
  mkdir,
  open,
  readdir,
  rename,
  rm,
  stat,
  truncate,
  type FileHandle,
} from "node:fs/promises";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { promisify } from "node:util";
import type {
  GeneratedImage,
  HardwareProfile,
  ImageModelDefinition,
  ImageModelFile,
  ImageModelFileRole,
  ImageModelState,
  ModelLicense,
} from "@cloudless/shared";
import { formatBytes } from "@cloudless/shared";
import type {
  CloudlessPaths,
  IImageRuntime,
  ILlamaRuntime,
  ImageGenerationOptions,
  IStorageManager,
} from "../engineTypes.js";
import { getFreeDiskBytes, gpuBackendOf, type GpuBackend } from "../hardware/profiler.js";
import { getModelDefinition } from "../models/catalog.js";

const execFileAsync = promisify(execFile);

const GB = 1024 ** 3;
const USER_AGENT = "Cloudless/1.0 (local image engine)";
/** This build includes the safetensors bounds fix from master-764-e22272e. */
const SD_PINNED_TAG = "master-1158-b3319c0";
const SD_PINNED_ASSETS: Partial<Record<string, string>> = {
  "darwin-arm64": "sd-master-b3319c0-bin-Darwin-macOS-26.7.2-arm64.zip",
  "linux-x64": "sd-master-b3319c0-bin-Linux-Ubuntu-26.04-x86_64.zip",
  "linux-x64-vulkan": "sd-master-b3319c0-bin-Linux-Ubuntu-26.04-x86_64-vulkan.zip",
  "linux-x64-rocm": "sd-master-b3319c0-bin-Linux-Ubuntu-24.04-x86_64-rocm-10.1.0.zip",
  "win32-x64-cuda": "sd-master-b3319c0-bin-win-cuda12-x64.zip",
  "win32-x64-cudart": "cudart-sd-bin-win-cu12-x64.zip",
  "win32-x64-vulkan": "sd-master-b3319c0-bin-win-vulkan-x64.zip",
  "win32-x64-cpu": "sd-master-b3319c0-bin-win-cpu-x64.zip",
};
/** Each archive was downloaded and hashed, then checked against the GitHub release API's SHA-256 value. */
const PINNED_SD_ASSET_DIGESTS: Readonly<Record<string, string>> = Object.freeze({
  "sd-master-b3319c0-bin-Darwin-macOS-26.7.2-arm64.zip": "86246d121bbf143065064dfcfb005cdb2f14d5911a7b814187a5fc46a79a4ec8",
  "sd-master-b3319c0-bin-Linux-Ubuntu-26.04-x86_64.zip": "bc1c7a8929de9afd98b87655db44b1f40c1719af8322c4f7c1a85169669d1da7",
  "sd-master-b3319c0-bin-Linux-Ubuntu-26.04-x86_64-vulkan.zip": "882d6c759fd8aa9ef88be489173eefd50cd661945ab279074109c7c47ca86f2c",
  "sd-master-b3319c0-bin-Linux-Ubuntu-24.04-x86_64-rocm-10.1.0.zip": "c9cf0796a0558175175a44fe197d33ec7b0578196d3cc583ef45a080b8cb5d8c",
  "sd-master-b3319c0-bin-win-cuda12-x64.zip": "46cb539d4539dcf8981f60a194853c8b7c547675b8808d1e69aab5787f9d81d1",
  "cudart-sd-bin-win-cu12-x64.zip": "fe20366827d357c00797eebb58244dddab7fd9a348d70090c3871004c320f38d",
  "sd-master-b3319c0-bin-win-vulkan-x64.zip": "aff51913e94a2b3165fd058660a61fabc882333e57d811154e50ab67bb439555",
  "sd-master-b3319c0-bin-win-cpu-x64.zip": "100ddf7399cdd90df16b1d257ff71febaad041583c05df673f6234c52994e74d",
});

class SdVerificationError extends Error {
  constructor() {
    super("The image engine download couldn't be verified.");
  }
}

function pinnedSdDigest(name: string): string {
  if (!Object.hasOwn(PINNED_SD_ASSET_DIGESTS, name)) throw new SdVerificationError();
  return PINNED_SD_ASSET_DIGESTS[name]!;
}
const PROGRESS_THROTTLE_MS = 150;
const STALL_TIMEOUT_MS = 45_000;
const MAX_NETWORK_RETRIES = 4;
/**
 * How long a picture model download keeps retrying without a single new byte. Long enough to ride
 * out a Wi-Fi reconnect after the computer wakes or a router restart, as chat model downloads do.
 */
const NETWORK_RETRY_WINDOW_MS = 10 * 60_000;
const MAX_RETRY_BACKOFF_MS = 30_000;
const DISK_SAFETY_BYTES = 512 * 1024 ** 2;
const LOG_ROTATE_BYTES = 5 * 1024 ** 2;
/** RAM below this: unload the chat model before generating so the two never compete. */
const SHARED_RAM_LIMIT_GB = 24;
/** Room a loaded chat model takes beyond its file: its context and working memory. */
const CHAT_MODEL_OVERHEAD_GB = 2;
const IMAGE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

/* ------------------------------------------------------------------------ */
/* Catalog                                                                  */
/* ------------------------------------------------------------------------ */

/**
 * Both Stability picture models come under the Stability AI Community License (the `LICENSE.md` in
 * each repository at the pinned revision, checked 2026-12-02). It asks for a copy of the agreement,
 * a notice file and a visible "Powered by Stability AI"; `THIRD_PARTY_NOTICES.md` and
 * `licenses/` carry the first two and the app shows the third.
 */
const STABILITY_COMMUNITY_LICENSE = (repo: string, revision: string) =>
  Object.freeze({
    name: "Stability AI Community License",
    url: `https://huggingface.co/${repo}/blob/${revision}/LICENSE.md`,
    notice: "Powered by Stability AI",
  });

/**
 * Apache 2.0 statements, each at the publisher's own repository and pinned to a commit
 * (checked 2026-12-02). The GGUF and ComfyUI re-packs Cloudless downloads carry the licence of
 * the work they were made from.
 */
const APACHE = (url: string) => Object.freeze({ name: "Apache 2.0", url });
const LICENSES = {
  zImage: APACHE("https://github.com/Tongyi-MAI/Z-Image/blob/26f23eda626ffadda020b04ff79488e1d72004cd/LICENSE"),
  flux2Klein: APACHE(
    "https://huggingface.co/black-forest-labs/FLUX.2-klein-4B/blob/e7b7dc27f91deacad38e78976d1f2b499d76a294/LICENSE.md",
  ),
  ernieImage: APACHE("https://huggingface.co/baidu/ERNIE-Image-Turbo/blob/bc68c81e2a1730a394d5fc9fae70713dee940140/LICENSE"),
  qwenImage: APACHE("https://github.com/QwenLM/Qwen-Image/blob/6b5e1f5cec987d404be5ac6657db3b9aacb56a89/LICENSE"),
  qwen3Instruct2507: APACHE(
    "https://huggingface.co/Qwen/Qwen3-4B-Instruct-2507/blob/cdbee75f17c01a7cc42f958dc650907174af0554/LICENSE",
  ),
  qwen3: APACHE("https://huggingface.co/Qwen/Qwen3-4B/blob/1cfa9a7208912126459214e8b04321603b3df60c/LICENSE"),
  ministral3: APACHE(
    "https://huggingface.co/mistralai/Ministral-3-3B-Instruct-2512/blob/d07744a1b69c36ce86636d90ac03c7ca710d40d4/README.md",
  ),
  qwen25Vl: APACHE(
    "https://huggingface.co/Qwen/Qwen2.5-VL-7B-Instruct/blob/cc594898137f460bfe9f0759e9844b3ce807cfb5/README.md",
  ),
  /** Black Forest Labs: "The weights of the autoencoder are also released under apache-2.0". */
  flux1Autoencoder: APACHE(
    "https://github.com/black-forest-labs/flux/blob/802fb4713906133fcbd0d8dc5351620ca4773036/README.md",
  ),
  /** Black Forest Labs: "The autoencoder is released under Apache 2.0". */
  flux2Autoencoder: APACHE(
    "https://github.com/black-forest-labs/flux2/blob/50fe5162777813d869182b139e83b10743caef15/README.md",
  ),
  qwenImageVae: APACHE("https://huggingface.co/Qwen/Qwen-Image/blob/75e0b4be04f60ec59a75f475837eced720f823b6/LICENSE"),
};

function hfFile(
  role: ImageModelFileRole,
  hfRepo: string,
  hfRevision: string,
  file: string,
  localName: string,
  sizeBytes: number,
  sha256: string,
  license?: ModelLicense,
): ImageModelFile {
  return Object.freeze({
    role,
    hfRepo,
    hfRevision,
    hfFile: file,
    localName,
    sizeBytes,
    sha256,
    downloadUrl: `https://huggingface.co/${hfRepo}/resolve/${hfRevision}/${file}`,
    ...(license ? { license } : {}),
  });
}

/** Freezes a catalog entry and sets its total size from its files. */
function pictureModel(definition: Omit<ImageModelDefinition, "sizeBytes">): ImageModelDefinition {
  const files = Object.freeze([...definition.files]) as ImageModelFile[];
  return Object.freeze({ ...definition, files, sizeBytes: files.reduce((sum, file) => sum + file.sizeBytes, 0) });
}

/** The Z-Image text encoder and autoencoder, stored under each Z-Image model's own name. */
const zImageParts = (id: string) => [
  hfFile(
    "text_encoder",
    "unsloth/Qwen3-4B-Instruct-2507-GGUF",
    "a06e946bb6b655725eafa393f4a9745d460374c9",
    "Qwen3-4B-Instruct-2507-Q4_K_M.gguf",
    `${id}--Qwen3-4B-Instruct-2507-Q4_K_M.gguf`,
    2_497_281_120,
    "3605803b982cb64aead44f6c1b2ae36e3acdb41d8e46c8a94c6533bc4c67e597",
    LICENSES.qwen3Instruct2507,
  ),
  hfFile(
    "vae",
    "Comfy-Org/z_image_turbo",
    "6fc90a3b1b653e935a0d175e260736de25b84df5",
    "split_files/vae/ae.safetensors",
    `${id}--ae.safetensors`,
    335_304_388,
    "afc8e28272cd15db3919bacdb6918ce9c1ed22e96cb12c4d5ed0fba823529e38",
    LICENSES.flux1Autoencoder,
  ),
];

/** The Qwen-Image text encoder and autoencoder, stored under each Qwen-Image model's own name. */
const qwenImageParts = (id: string) => [
  hfFile(
    "text_encoder",
    "unsloth/Qwen2.5-VL-7B-Instruct-GGUF",
    "68bb8bc4b7df5289c143aaec0ab477a7d4051aab",
    "Qwen2.5-VL-7B-Instruct-Q4_K_M.gguf",
    `${id}--Qwen2.5-VL-7B-Instruct-Q4_K_M.gguf`,
    4_683_072_384,
    "d16776dcd9a28d42758c2958ed3a752aabf20a305252cd64ff2be72b4a78c503",
    LICENSES.qwen25Vl,
  ),
  hfFile(
    "vae",
    "Comfy-Org/Qwen-Image_ComfyUI",
    "1f12b17be14c89b026c51a91d67c32f84bb047bc",
    "split_files/vae/qwen_image_vae.safetensors",
    `${id}--qwen_image_vae.safetensors`,
    253_806_246,
    "a70580f0213e67967ee9c95f05bb400e8fb08307e017a924bf3441223e023d1f",
    LICENSES.qwenImageVae,
  ),
];

/**
 * Every picture model Cloudless can download. The two Stability models are single files; the
 * newer ones are a diffusion model, a text encoder and an autoencoder. Sizes and SHA-256 digests
 * were checked against the downloaded files, and each newer model made a picture on the pinned
 * stable-diffusion.cpp build with the arguments {@link buildSdArgs} gives it.
 */
export const IMAGE_MODEL_CATALOG: readonly ImageModelDefinition[] = Object.freeze([
  pictureModel({
    id: "sd-turbo",
    license: STABILITY_COMMUNITY_LICENSE("stabilityai/sd-turbo", "b261bac6fd2cf515557d5d0707481eafa0485ec2"),
    displayName: "Swift Studio",
    shortName: "Swift",
    tagline: "Fast local illustrations & concepts",
    minRamGB: 8,
    files: [
      hfFile(
        "checkpoint",
        "stabilityai/sd-turbo",
        "b261bac6fd2cf515557d5d0707481eafa0485ec2",
        "sd_turbo.safetensors",
        "sd_turbo.safetensors",
        5_214_561_328,
        "3f067a1b943cf162f2b8f8588f6cf5824bd5b4c7d1d88d87164b9ca123616549",
      ),
    ],
    steps: 4,
    cfgScale: 1.0,
    defaultWidth: 512,
    defaultHeight: 512,
  }),
  pictureModel({
    id: "sdxl-turbo",
    license: STABILITY_COMMUNITY_LICENSE("stabilityai/sdxl-turbo", "71153311d3dbb46851df1931d3ca6e939de83304"),
    displayName: "Clear Studio",
    shortName: "Clear",
    tagline: "Crisp, detailed local images in seconds",
    minRamGB: 14,
    files: [
      hfFile(
        "checkpoint",
        "stabilityai/sdxl-turbo",
        "71153311d3dbb46851df1931d3ca6e939de83304",
        "sd_xl_turbo_1.0_fp16.safetensors",
        "sd_xl_turbo_1.0_fp16.safetensors",
        6_938_081_905,
        "e869ac7d6942cb327d68d5ed83a40447aadf20e0c3358d98b2cc9e270db0da26",
      ),
    ],
    steps: 4,
    cfgScale: 1.0,
    defaultWidth: 768,
    defaultHeight: 768,
  }),
  pictureModel({
    id: "z-image-turbo",
    license: LICENSES.zImage,
    displayName: "Z-Image Studio",
    shortName: "Z-Image",
    tagline: "Lifelike photos and clear lettering",
    minRamGB: 16,
    files: [
      hfFile(
        "diffusion",
        "leejet/Z-Image-Turbo-GGUF",
        "c61c0e422dc8b541b7548cf33a4ef8302b0f8085",
        "z_image_turbo-Q4_K.gguf",
        "z-image-turbo--z_image_turbo-Q4_K.gguf",
        3_864_250_304,
        "14b375ab4f226bc5378f68f37e899ef3c2242b8541e61e2bc1aff40976086fbd",
      ),
      ...zImageParts("z-image-turbo"),
    ],
    steps: 8,
    cfgScale: 1.0,
    sampler: "euler",
    defaultWidth: 1024,
    defaultHeight: 1024,
  }),
  pictureModel({
    id: "z-image-turbo-plus",
    license: LICENSES.zImage,
    displayName: "Z-Image Studio Plus",
    shortName: "Z-Image Plus",
    tagline: "Lifelike photos with finer detail",
    minRamGB: 24,
    files: [
      hfFile(
        "diffusion",
        "leejet/Z-Image-Turbo-GGUF",
        "c61c0e422dc8b541b7548cf33a4ef8302b0f8085",
        "z_image_turbo-Q8_0.gguf",
        "z-image-turbo-plus--z_image_turbo-Q8_0.gguf",
        6_577_440_704,
        "df1c5baa86d1398c979495a6072dbcee79444fdb884a2445582ba0769c44e9a1",
      ),
      ...zImageParts("z-image-turbo-plus"),
    ],
    steps: 8,
    cfgScale: 1.0,
    sampler: "euler",
    defaultWidth: 1024,
    defaultHeight: 1024,
  }),
  pictureModel({
    id: "flux2-klein",
    license: LICENSES.flux2Klein,
    displayName: "FLUX.2 Klein Studio",
    shortName: "Klein",
    tagline: "Quick, clean pictures in a few steps",
    minRamGB: 16,
    files: [
      hfFile(
        "diffusion",
        "leejet/FLUX.2-klein-4B-GGUF",
        "3b1f5a9dc3abb32238b053aeb3d823c30afdacbd",
        "flux-2-klein-4b-Q8_0.gguf",
        "flux2-klein--flux-2-klein-4b-Q8_0.gguf",
        4_300_629_440,
        "0bba6951258ec8f92d51114a8fa13e66828297bfff58a738f52729b3ef66fa28",
      ),
      hfFile(
        "text_encoder",
        "unsloth/Qwen3-4B-GGUF",
        "22c9fc8a8c7700b76a1789366280a6a5a1ad1120",
        "Qwen3-4B-Q4_K_M.gguf",
        "flux2-klein--Qwen3-4B-Q4_K_M.gguf",
        2_497_281_312,
        "f6f851777709861056efcdad3af01da38b31223a3ba26e61a4f8bf3a2195813a",
        LICENSES.qwen3,
      ),
      hfFile(
        "vae",
        "Comfy-Org/flux2-klein-4B",
        "5b3abca5c0dc1ecd4eaf3340868d09063fc1c965",
        "split_files/vae/flux2-vae.safetensors",
        "flux2-klein--flux2-vae.safetensors",
        336_211_292,
        "868fe7b343cc8f3a19dbcfcafbc3d5f888802be3f89bd81b65b3621a066ce8f3",
        LICENSES.flux2Autoencoder,
      ),
    ],
    steps: 4,
    cfgScale: 1.0,
    sampler: "euler",
    defaultWidth: 1024,
    defaultHeight: 1024,
  }),
  pictureModel({
    id: "ernie-image-turbo",
    license: LICENSES.ernieImage,
    displayName: "ERNIE Image Studio",
    shortName: "ERNIE Image",
    tagline: "Posters and scenes with words in them",
    minRamGB: 24,
    files: [
      hfFile(
        "diffusion",
        "unsloth/ERNIE-Image-Turbo-GGUF",
        "a38270280633a5d318a9f51c18ef95eefb07c423",
        "ernie-image-turbo-Q8_0.gguf",
        "ernie-image-turbo--ernie-image-turbo-Q8_0.gguf",
        8_694_907_584,
        "c90af9c9a2cf6f7d0404c3fb17e84391c59b240362284f702168f8d71cfeba5d",
      ),
      hfFile(
        "text_encoder",
        "unsloth/Ministral-3-3B-Instruct-2512-GGUF",
        "7564922f37fa5bbb62b87f09a55c12f1f91d7a6a",
        "Ministral-3-3B-Instruct-2512-Q4_K_M.gguf",
        "ernie-image-turbo--Ministral-3-3B-Instruct-2512-Q4_K_M.gguf",
        2_146_497_824,
        "fd46fc371ff0509bfa8657ac956b7de8534d7d9baaa4947975c0648c3aa397f4",
        LICENSES.ministral3,
      ),
      hfFile(
        "vae",
        "Comfy-Org/ERNIE-Image",
        "50509a88bc4fb9e89583a98605f4c81dc221eb8c",
        "vae/flux2-vae.safetensors",
        "ernie-image-turbo--flux2-vae.safetensors",
        336_213_556,
        "d64f3a68e1cc4f9f4e29b6e0da38a0204fe9a49f2d4053f0ec1fa1ca02f9c4b5",
        LICENSES.flux2Autoencoder,
      ),
    ],
    steps: 8,
    cfgScale: 1.0,
    sampler: "euler",
    defaultWidth: 1024,
    defaultHeight: 1024,
  }),
  pictureModel({
    id: "qwen-image",
    license: LICENSES.qwenImage,
    displayName: "Qwen Image Studio",
    shortName: "Qwen Image",
    tagline: "Rich scenes and long lettering, takes longer",
    minRamGB: 32,
    files: [
      hfFile(
        "diffusion",
        "unsloth/Qwen-Image-2512-GGUF",
        "899597deea5b6e8593a021684b4571e06b59ebea",
        "qwen-image-2512-Q4_K_M.gguf",
        "qwen-image--qwen-image-2512-Q4_K_M.gguf",
        13_299_575_328,
        "134aa66a4cb27b46e7528486a37d87736a03e48cea6ba88e5de2068543ec6bcc",
      ),
      ...qwenImageParts("qwen-image"),
    ],
    steps: 20,
    cfgScale: 2.5,
    sampler: "euler",
    flowShift: 3,
    defaultWidth: 1024,
    defaultHeight: 1024,
  }),
  pictureModel({
    id: "qwen-image-plus",
    license: LICENSES.qwenImage,
    displayName: "Qwen Image Studio Plus",
    shortName: "Qwen Image Plus",
    tagline: "Rich scenes and long lettering, finest detail",
    minRamGB: 48,
    files: [
      hfFile(
        "diffusion",
        "unsloth/Qwen-Image-2512-GGUF",
        "899597deea5b6e8593a021684b4571e06b59ebea",
        "qwen-image-2512-Q8_0.gguf",
        "qwen-image-plus--qwen-image-2512-Q8_0.gguf",
        22_354_590_240,
        "be8144b3c6983dec6c6c3fe8c383d41ce92ed0bf40f288ebb8fd403d02cdab76",
      ),
      ...qwenImageParts("qwen-image-plus"),
    ],
    steps: 20,
    cfgScale: 2.5,
    sampler: "euler",
    flowShift: 3,
    defaultWidth: 1024,
    defaultHeight: 1024,
  }),
]);

/**
 * The models Cloudless picks by itself, best first. It takes the first one this computer has the
 * memory for and the disk room to download. Swift Studio is the floor. The others are there to
 * choose in Settings.
 *
 * The newer ones are picked on Apple silicon only. There the graphics chip shares the computer's
 * memory, so that one number says what fits. A separate graphics card has its own, smaller memory,
 * which this pick does not know, so those computers keep Swift Studio unless the owner chooses.
 */
const AUTO_PICK_ORDER = ["z-image-turbo-plus", "z-image-turbo", "sd-turbo"] as const;
/** Room left on the disk after a picture model download. */
const PICK_DISK_HEADROOM_BYTES = 8 * GB;

/**
 * The model to use when nobody chose one. `bytesPresent` holds each model's own bytes already on
 * disk, which count as room for that model only, so the pick does not flip once its download
 * finishes. Exported for tests.
 */
export function recommendImageModel(
  catalog: readonly ImageModelDefinition[],
  hardware: Pick<HardwareProfile, "totalMemoryGB" | "freeDiskBytes" | "isAppleSilicon">,
  bytesPresent: ReadonlyMap<string, number> = new Map(),
  installedIds: ReadonlySet<string> = new Set(),
): ImageModelDefinition {
  for (const id of AUTO_PICK_ORDER) {
    const model = catalog.find((entry) => entry.id === id);
    if (!model || hardware.totalMemoryGB < model.minRamGB) continue;
    if (!hardware.isAppleSilicon && !model.files.some((file) => file.role === "checkpoint")) continue;
    const room = hardware.freeDiskBytes + (bytesPresent.get(id) ?? 0);
    if (installedIds.has(id) || room >= model.sizeBytes + PICK_DISK_HEADROOM_BYTES) return model;
  }
  return catalog.find((entry) => entry.id === "sd-turbo") ?? catalog[0]!;
}

/* ------------------------------------------------------------------------ */
/* Intent detection                                                         */
/* ------------------------------------------------------------------------ */

/** Nouns that make "generate/create/make ..." an image request. */
const IMAGE_NOUNS =
  "images?|pictures?|pics?|photos?|photographs?|illustrations?|drawings?|paintings?|sketch(?:es)?|artworks?|art|portraits?|logos?|wallpapers?|icons?|posters?|scenes?|renders?|renderings?|avatars?|banners?|stickers?|selfies?|headshots?|mascots?|album\\s+covers?|cover\\s+art|concept\\s+art|pixel\\s+art|digital\\s+art|watercolou?rs?|cartoons?|comics?|profile\\s+pic(?:ture)?s?|pfps?|(?:desktop|phone|lock\\s?screen|zoom|iphone|android)\\s+backgrounds?|thumbnails?";
/**
 * The image noun must head its phrase: "an image of a fox", "a logo for my
 * shop", "a wallpaper." Not a modifier, as in "an image upload form" or
 * "an icon button".
 */
const NOUN_HEAD_FOLLOWER =
  "(?=\\s*$|\\s*[,.!?;:]|\\s+(?:of|for|showing|depicting|featuring|with|where|that|in|about|on|from|inspired|like|based|please|pls|thanks?|in\\s+the\\s+style)\\b)";
/** Modifier words before the noun; prepositions and conjunctions end a noun phrase. */
const MODIFIER =
  "(?:(?!(?:with|for|of|and|or|to|that|in|on|from|about|using|which|who|so|but)\\b)[\\w'’-]+\\s+)";
/**
 * Question words, auxiliaries and instruction verbs. "Is a photo of my passport enough?" and
 * "Explain the art of negotiation" ask about a picture or a title, not for one, so these words
 * cannot come before the noun in a request that opens with the noun. The negated forms ask too,
 * with or without the apostrophe: "Isn't a photo of my passport enough?". So does "do" before a
 * person: "do I need photos of my receipts". "Would love a picture of a fox", "Wouldn't mind a
 * picture of a fox" and "Why not a picture of a fox?" are requests.
 */
const QUESTION_LEAD =
  "(?:is|are|was|were|does|did|has|have|had|could|should)(?:n['’]?t)?|can(?:['’]?t|not)?|don['’]?t|won['’]?t|would(?:n['’]?t(?!\\s+(?:mind|hate)\\b)|(?!\\s+(?:love|like)\\b))|will|what|why(?!\\s+not\\b)|how|when|where|explain|describe|summari[sz]e|tell|define|do(?=\\s+(?:i|you|we|they|people)\\b)";
/**
 * "do" opens a request far more often than a question: "do pixel art of a dragon", "do more
 * pictures of the fox". It counts as a question word only in a sentence that ends with a question
 * mark, and never before an article or a number: "Do a sketch of my dog?" is still a request.
 */
const DO_QUESTION_LEAD = "do(?!\\s+(?:me\\s+|us\\s+)?(?:an?|another|some|one|two|three|four|\\d+)\\b)";
/** Nouns that make "image of X" wording generic: they are dropped from the prompt. */
const GENERIC_NOUNS = /^(?:an?\s+|the\s+|some\s+)?(?:images?|pictures?|pics?)\s+(?:of|showing|depicting|featuring|with|where)\s+/i;

const STRONG_VERBS = "draw|paint|sketch|illustrate|doodle";
const WEAK_VERBS =
  "generate|create|make|render|produce|design|craft|show|give|get|imagine|visualize|visualise|send";

/** Things the chat model should answer (charts, code, markup), never the image engine. */
const NON_IMAGE_OBJECT =
  /\b(?:charts?|graphs?|diagrams?|plots?|flow\s?charts?|histograms?|scatter\s?plots?|mind\s?maps?|timelines?|org(?:anization(?:al)?)?\s+charts?|wireframes?|schematics?|tables?|spreadsheets?|infographics?|venn|gantt|erds?|outlines?|uml|dashboards?)\b/i;
/** Markup, code, and interactive 3D/graphics tooling: requests mentioning these are for the chat model. */
const TECH_SIGNAL =
  /\b(?:svg|html|css|ascii|mermaid|plantuml|uml|tikz|latex|matplotlib|seaborn|plotly|d3(?:\.js)?|javascript|typescript|c\+\+|golang|sql|regex|json|yaml|xml|jsx|tsx|opengl|webgl|webgpu|three\s*\.?\s*js|threejs|3js|r3f|react[-\s]?three|babylon(?:\.?js)?|p5(?:\.?js)?|pixi(?:\.?js)?|phaser|a-frame|playcanvas|html5?\s+canvas|canvas\s+(?:api|element|game|animation|demo|app|scene|code|render(?:ing)?)|shader|glsl|wgsl|unity|unreal|godot|blender|interactive|playable|simulation)\b|\b(?:in|using|with)\s+(?:python|java|rust|swift|go|react|vue|kotlin|ruby|php|pillow|pil|opencv|node|3d)\b|\b3d\s+(?:scene|world|city|app|demo|viewer|game|model|environment|canvas)\b|\bpython\s+(?:code|script|program)\b|\bhow\s+(?:do|can|to|would|should)\b/i;
/**
 * Words that only rule out an image when they are part of the request itself,
 * not the subject: "write a script that draws..." vs "an image of a programmer writing code".
 */
const TECH_FRAME =
  /\b(?:code|script|snippet|component|function|program|programme|algorithm|api|prompt|alt[-\s]text|caption|description|filename)\b/i;
/** Idioms where the verb isn't about pictures at all. */
const IDIOMS = [
  /\bdraw(?:s|ing)?\s+(?:up|on|upon|from|out|in|near|back|down|together|to\s+a\s+close)\b/i,
  /\bdraw(?:s|ing)?\s+(?:a\s+|the\s+|your\s+|my\s+|some\s+)?(?:conclusions?|comparisons?|parallels?|distinctions?|lines?\s+between|line\b|attention|inspiration|lots|straws|blood|blank|breath|criticism|fire|ire|cards?|crowds?|interest|support|closer|lessons?|salary|pension|water|bath)\b/i,
  /\bpaint(?:s|ing)?\s+(?:a\s+)?(?:vivid\s+|clear\s+|bleak\s+|rosy\s+|grim\s+|full\s+|different\s+|complete\s+)?picture\s+of\s+(?:what|how|why|who|life|the\s+(?:situation|economy|state|future|past))\b/i,
  /\bpaint(?:s|ing)?\s+(?:the\s+town|yourself|myself|themselves|them|him|her|us)\b/i,
  /\bmake(?:s)?\s+a\s+scene\b(?!\s+(?:of|with|showing|depicting|where|featuring))/i,
  /\bsketch(?:es|ing)?\s+(?:out\s+)?(?:a\s+|the\s+|an\s+)?(?:plan|outline|idea|proposal|strategy|architecture|approach|roadmap|design\s+doc|spec)\b/i,
  /\billustrat(?:e|es|ing)\s+(?:how|why|what|the\s+(?:point|concept|idea|difference)|this\s+point|my\s+point|with\s+an?\s+example)\b/i,
  /\b(?:the\s+)?(?:big|bigger|full|whole)\s+picture\b/i,
  /\bget\s+the\s+picture\b|\bpicture\s+this\b|\bin\s+the\s+picture\b/i,
];

const LEADING_FILLER =
  /^(?:(?:hey|hi|ok(?:ay)?|so|yo|cloudless)[,!.\s]+)*(?:(?:please|pls|kindly)\s+)?(?:(?:can|could|would|will)\s+you\s+(?:please\s+)?|i\s+(?:want|need|would\s+like|'d\s+like|’d\s+like)\s+(?:you\s+to\s+)?|i'd\s+love\s+(?:you\s+to\s+|it\s+if\s+you\s+could\s+)?|let'?s\s+|go\s+ahead\s+and\s+|try\s+to\s+|help\s+me\s+)?(?:please\s+)?/i;
const TRAILING_FILLER =
  /(?:[\s,]+(?:for\s+me|for\s+us|please|pls|thanks?|thank\s+you|thx|now|quickly|real\s+quick))+[\s.!?]*$|[\s.!?]+$/i;
/** Messages longer than this are pasted material, not a picture request. */
const MAX_INTENT_CHARS = 600;

export interface ImageIntent {
  isImageRequest: boolean;
  imagePrompt: string;
}

function cleanPrompt(raw: string): string {
  let text = raw.trim().replace(/^[:\-–—,\s]+/, "");
  for (let i = 0; i < 3; i += 1) text = text.replace(TRAILING_FILLER, "").trim();
  text = text.replace(GENERIC_NOUNS, "");
  return text.replace(/^["'“”‘’]+|["'“”‘’]+$/g, "").replace(/\s+/g, " ").trim();
}

const MEDIUM_WORDS =
  /\b(?:watercolou?r|oil|acrylic|gouache|ink|pencil|charcoal|pastel|crayon|painting|drawing|sketch|illustration|line\s?art|pixel\s?art|vector|cartoon|anime|comic)\b/i;

function strongVerbPrompt(verb: string, object: string): string {
  if (MEDIUM_WORDS.test(object)) return object;
  const lead = verb.toLowerCase();
  if (lead.startsWith("paint")) return `painting of ${object}`;
  if (lead.startsWith("sketch")) return `sketch of ${object}`;
  if (lead.startsWith("illustrat")) return `illustration of ${object}`;
  if (lead.startsWith("doodle")) return `doodle of ${object}`;
  return `drawing of ${object}`;
}

/** The request part of a phrase, before its subject ("of a fox ..."). */
function frameOf(phrase: string): string {
  return phrase.split(/\s+(?:of|showing|depicting|featuring|where)\s+/i)[0] ?? phrase;
}

function detectInSentence(sentence: string): ImageIntent | null {
  const body = sentence.replace(LEADING_FILLER, "").trim();
  if (!body) return null;

  // "draw a cat", "paint me a watercolor fox"
  const strong = new RegExp(`^(${STRONG_VERBS})(?:s|ing)?\\s+(?:me\\s+|us\\s+)?(.+)$`, "i").exec(body);
  if (strong) {
    const object = cleanPrompt(strong[2]!);
    if (!object) return null;
    if (/^(?:it|this|that|something|anything)$/i.test(object)) return { isImageRequest: true, imagePrompt: "" };
    const lead = object.split(/\s+/).slice(0, 5).join(" ");
    if (NON_IMAGE_OBJECT.test(lead) || TECH_FRAME.test(frameOf(lead))) return null;
    return { isImageRequest: true, imagePrompt: strongVerbPrompt(strong[1]!, object) };
  }

  // "generate an image of ...", "make me a logo for ...", "show me a picture of ..."
  const weak = new RegExp(
    `^(?:${WEAK_VERBS})(?:s|ing)?\\s+(?:me\\s+|us\\s+)?(?:up\\s+)?((?:(?:an?|the|some|one|two|three|four|\\d+|another|few|couple\\s+of)\\s+)?${MODIFIER}{0,4}?(?:${IMAGE_NOUNS})${NOUN_HEAD_FOLLOWER}.*)$`,
    "i",
  ).exec(body);
  if (weak) {
    const phrase = weak[1]!;
    const frame = frameOf(phrase);
    if (NON_IMAGE_OBJECT.test(frame) || TECH_FRAME.test(frame)) return null;
    return { isImageRequest: true, imagePrompt: cleanPrompt(phrase) };
  }

  // "an image of a red fox", "picture of a sunset please", "i want a wallpaper of ..."
  // "Can you do pixel art of a dragon?" ends with a question mark and is still a request.
  // A question word inside a hyphenated word ("a how-to poster showing knots") describes the picture.
  // A bracket, quote or emoji after the question mark does not hide it.
  const asked = /\?[^\p{L}\p{N}]*$/u.test(sentence) && !/\byou\b/i.test(LEADING_FILLER.exec(sentence)?.[0] ?? "");
  const questionLead = asked ? `${QUESTION_LEAD}|${DO_QUESTION_LEAD}` : QUESTION_LEAD;
  const nounLed = new RegExp(
    `^(?:(?:i\\s+(?:want|need|would\\s+like|'d\\s+like)|can\\s+i\\s+(?:get|have|see)|may\\s+i\\s+have)\\s+)?((?:an?\\s+|the\\s+|some\\s+)?(?:(?!(?:${questionLead})\\b(?!-))${MODIFIER}){0,3}?(?:${IMAGE_NOUNS})\\s+(?:of|showing|depicting|featuring)\\s+.+)$`,
    "i",
  ).exec(body);
  if (nounLed) {
    const phrase = nounLed[1]!;
    const frame = frameOf(phrase);
    if (NON_IMAGE_OBJECT.test(frame) || TECH_FRAME.test(frame)) return null;
    return { isImageRequest: true, imagePrompt: cleanPrompt(phrase) };
  }
  return null;
}

/**
 * Recognizes plain requests for a picture ("draw a lighthouse", "generate an
 * image of a fox") and leaves charts, diagrams, code and markup to the chat model.
 */
export function detectImageIntent(text: string): ImageIntent {
  const none: ImageIntent = { isImageRequest: false, imagePrompt: "" };
  const input = (text ?? "").replace(/\s+/g, " ").trim();
  if (!input || input.length > MAX_INTENT_CHARS) return none;
  if (TECH_SIGNAL.test(input)) return none;
  if (IDIOMS.some((pattern) => pattern.test(input))) return none;

  const sentences = input
    .split(/(?<=[.!?;])\s+/)
    .map((part) => part.trim())
    .filter(Boolean);
  // The ask is the opening or closing line; a sentence buried in the middle
  // ("Paint the fence white.") is content, not a request.
  const candidates = sentences.length <= 2 ? sentences : [sentences[0]!, sentences[sentences.length - 1]!];
  for (const sentence of candidates) {
    const found = detectInSentence(sentence);
    if (found) {
      return { isImageRequest: true, imagePrompt: found.imagePrompt || cleanPrompt(input) };
    }
  }
  return none;
}

/* ------------------------------------------------------------------------ */
/* File checks                                                              */
/* ------------------------------------------------------------------------ */

const MAX_SAFETENSORS_HEADER = 100_000_000;

async function readHead(filePath: string, length: number): Promise<{ bytes: Buffer; size: number } | null> {
  let handle: FileHandle | undefined;
  try {
    handle = await open(filePath, "r");
    const info = await handle.stat();
    if (!info.isFile()) return null;
    const bytes = Buffer.alloc(length);
    const { bytesRead } = await handle.read(bytes, 0, length, 0);
    return { bytes: bytes.subarray(0, bytesRead), size: info.size };
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/**
 * True for a complete safetensors file: an 8-byte little-endian header length
 * that fits in the file, followed by a JSON object. Rejects HTML error pages,
 * captive-portal pages, empty files and truncated downloads.
 */
export async function verifySafetensorsHeader(filePath: string): Promise<boolean> {
  const head = await readHead(filePath, 9);
  if (!head || head.size < 16 || head.bytes.length < 9) return false;
  const headerLength = head.bytes.readBigUInt64LE(0);
  if (headerLength <= 2n || headerLength >= BigInt(MAX_SAFETENSORS_HEADER)) return false;
  if (headerLength > BigInt(head.size - 8)) return false;
  return head.bytes[8] === 0x7b;
}

/** Looser check for a `.part` file, which may be shorter than its own header. */
async function looksLikeSafetensorsPrefix(filePath: string): Promise<boolean> {
  const head = await readHead(filePath, 9);
  if (!head) return false;
  if (head.bytes.length < 9) return head.size < 9; // too short to judge: keep it
  const headerLength = head.bytes.readBigUInt64LE(0);
  return headerLength > 2n && headerLength < BigInt(MAX_SAFETENSORS_HEADER) && head.bytes[8] === 0x7b;
}

const GGUF_MAGIC = Buffer.from("GGUF", "ascii");

/** True for a file that starts like a GGUF model: the magic, then a version this engine reads. */
export async function verifyGgufHeader(filePath: string): Promise<boolean> {
  const head = await readHead(filePath, 8);
  if (!head || head.size < 32 || head.bytes.length < 8) return false;
  if (!head.bytes.subarray(0, 4).equals(GGUF_MAGIC)) return false;
  const version = head.bytes.readUInt32LE(4);
  return version >= 2 && version <= 3;
}

/** Looser check for a `.part` file, which may hold only the first few bytes. */
async function looksLikeGgufPrefix(filePath: string): Promise<boolean> {
  const head = await readHead(filePath, 4);
  if (!head) return false;
  if (head.bytes.length < 4) return GGUF_MAGIC.subarray(0, head.bytes.length).equals(head.bytes);
  return head.bytes.equals(GGUF_MAGIC);
}

const isGguf = (name: string) => /\.gguf$/i.test(name);

/** The format check that fits a complete model file. */
function verifyModelFile(filePath: string, name: string): Promise<boolean> {
  return isGguf(name) ? verifyGgufHeader(filePath) : verifySafetensorsHeader(filePath);
}

/** The format check that fits a partial download of a model file. */
export function looksLikeModelPrefix(filePath: string, name: string): Promise<boolean> {
  return isGguf(name) ? looksLikeGgufPrefix(filePath) : looksLikeSafetensorsPrefix(filePath);
}

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

async function isPng(filePath: string): Promise<boolean> {
  const head = await readHead(filePath, PNG_MAGIC.length);
  return !!head && head.size > PNG_MAGIC.length && head.bytes.equals(PNG_MAGIC);
}

async function fileSize(filePath: string): Promise<number> {
  try {
    const info = await stat(filePath);
    return info.isFile() ? info.size : 0;
  } catch {
    return 0;
  }
}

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

async function findFileRecursive(dir: string, names: readonly string[], depth = 4): Promise<string | null> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const name of names) {
    if (entries.some((entry) => entry.isFile() && entry.name === name)) return path.join(dir, name);
  }
  if (depth <= 0) return null;
  for (const entry of entries) {
    if (entry.isDirectory()) {
      const found = await findFileRecursive(path.join(dir, entry.name), names, depth - 1);
      if (found) return found;
    }
  }
  return null;
}

function partialProgress(bytes: number, total: number): number {
  if (!(total > 0) || !(bytes > 0)) return 0;
  return Math.min(bytes / total, 0.999);
}

function parseContentRange(header: string | null): { start: number | null; total: number | null } {
  const match = header ? /bytes\s+(\d+)-\d+\/(\d+|\*)/i.exec(header) : null;
  if (!match) return { start: null, total: null };
  return { start: Number(match[1]), total: match[2] === "*" ? null : Number(match[2]) };
}

class FatalDownloadError extends Error {}

/** An engine download failure that another attempt can fix: a drop, a stall or a busy server. */
class EngineDownloadRetryable extends Error {}

/** Filesystem failures that retrying the network cannot fix. */
const FATAL_FILE_ERRORS = new Set(["ENOSPC", "EDQUOT", "EACCES", "EPERM", "EROFS", "EISDIR", "ENOTDIR"]);

function isRetryableEngineDownloadError(error: unknown): boolean {
  if (error instanceof EngineDownloadRetryable) return true;
  if (!(error instanceof Error) || error instanceof SdVerificationError) return false;
  if (FATAL_FILE_ERRORS.has((error as { code?: string }).code ?? "")) return false;
  // Plain Errors are our own fatal ones (HTTP 4xx, rate limits). Network failures come
  // from fetch and the body stream as TypeError("fetch failed") or "terminated".
  return error instanceof TypeError || /terminated|ECONNRESET|ETIMEDOUT|EPIPE|socket|other side closed/i.test(
    `${error.message} ${String((error as { cause?: unknown }).cause ?? "")}`,
  );
}

/** The model could not be downloaded, or this engine cannot run it. Nothing was generated. */
class ModelUnavailableError extends Error {
  constructor(
    readonly original: unknown,
    /** The engine lacks what the model needs, so only a single-file model can run on it. */
    readonly engineTooOld = false,
  ) {
    super(original instanceof Error ? original.message : String(original));
  }
}

/** Waits for shared work, but lets this caller go as soon as its own signal aborts. */
function waitUnlessAborted<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return work;
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError());
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

function abortError(message = "Image generation was stopped"): Error {
  const error = new Error(message);
  error.name = "AbortError";
  return error;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === "AbortError" || (error as { code?: string }).code === "ABORT_ERR");
}

function friendlyError(message: string): string {
  if (/ENOSPC/i.test(message)) return "Your disk is full. Free up some space and try again.";
  if (/ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|fetch failed|network/i.test(message)) {
    return "Couldn't reach the download server. Check your internet connection and try again.";
  }
  return message;
}

function waitMs(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(abortError());
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function lastLines(text: string, count = 3): string {
  return text
    .split(/\r?\n|\r/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(-count)
    .join(" ");
}

/* ------------------------------------------------------------------------ */
/* sd-cli discovery                                                         */
/* ------------------------------------------------------------------------ */

export interface SdFeatures {
  customSigmas?: boolean;
  diffusionFlashAttention?: boolean;
  samplingMethod: boolean;
  eulerA: boolean;
  seed: boolean;
  stepsFlag: string;
  /** Takes a model in parts: `--diffusion-model`, `--llm` and `--vae`. */
  diffusionModel: boolean;
  llm: boolean;
}

/** Runs `--help` once. Null when the binary is not stable-diffusion.cpp or cannot start. */
export async function probeSdBinary(binary: string): Promise<SdFeatures | null> {
  let text = "";
  try {
    const { stdout, stderr } = await execFileAsync(binary, ["--help"], {
      cwd: path.dirname(binary),
      timeout: 15_000,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
      env: sdEnv(binary),
    });
    text = `${stdout}\n${stderr}`;
  } catch (error) {
    // Some builds exit non-zero after printing help; a missing library prints nothing useful.
    const failed = error as { stdout?: string; stderr?: string };
    text = `${failed.stdout ?? ""}\n${failed.stderr ?? ""}`;
  }
  // `sd` is also a common find-and-replace tool. Only accept the real engine.
  if (!/stable-diffusion|--sampling-method|--cfg-scale/i.test(text)) return null;
  if (!/(^|\s)-m[,\s]|--model\b/.test(text) || !/(^|\s)-p[,\s]|--prompt\b/.test(text)) return null;
  const has = (flag: string) => new RegExp(`(^|[\\s,])${flag.replace(/[-]/g, "\\-")}(?=[\\s,=<]|$)`, "m").test(text);
  return {
    customSigmas: has("--sigmas"),
    diffusionFlashAttention: has("--diffusion-fa"),
    samplingMethod: has("--sampling-method"),
    eulerA: /euler_a/.test(text),
    seed: has("--seed") || has("-s"),
    stepsFlag: has("--steps") ? "--steps" : has("--sample-steps") ? "--sample-steps" : "--steps",
    diffusionModel: has("--diffusion-model") && has("--vae"),
    llm: has("--llm"),
  };
}

/** Lets a binary find its shared libraries when they sit beside it (Linux). */
function sdEnv(binary: string): NodeJS.ProcessEnv {
  if (process.platform !== "linux") return process.env;
  const dir = path.dirname(binary);
  const current = process.env.LD_LIBRARY_PATH;
  return { ...process.env, LD_LIBRARY_PATH: current ? `${dir}:${current}` : dir };
}

export interface SdAssetCandidate {
  backend: GpuBackend;
  pattern: RegExp;
  fallbackKey: string;
  /** CUDA runtime DLLs shipped as a separate download. */
  cudart: { pattern: RegExp; fallbackKey: string } | null;
}

const SD_ASSETS = {
  darwinMetal: { backend: "metal", pattern: /^sd-.+-bin-Darwin-macOS-[\d.]+-arm64\.zip$/, fallbackKey: "darwin-arm64", cudart: null },
  linuxRocm: {
    backend: "rocm",
    pattern: /^sd-.+-bin-Linux-Ubuntu-[\d.]+-x86_64-rocm-[\d.]+\.zip$/,
    fallbackKey: "linux-x64-rocm",
    cudart: null,
  },
  linuxVulkan: {
    backend: "vulkan",
    pattern: /^sd-.+-bin-Linux-Ubuntu-[\d.]+-x86_64-vulkan\.zip$/,
    fallbackKey: "linux-x64-vulkan",
    cudart: null,
  },
  linuxCpu: { backend: "cpu", pattern: /^sd-.+-bin-Linux-Ubuntu-[\d.]+-x86_64\.zip$/, fallbackKey: "linux-x64", cudart: null },
  winCuda: {
    backend: "cuda",
    pattern: /^sd-.+-bin-win-cuda12-x64\.zip$/,
    fallbackKey: "win32-x64-cuda",
    cudart: { pattern: /^cudart-sd-bin-win-cu12-x64\.zip$/, fallbackKey: "win32-x64-cudart" },
  },
  winVulkan: { backend: "vulkan", pattern: /^sd-.+-bin-win-vulkan-x64\.zip$/, fallbackKey: "win32-x64-vulkan", cudart: null },
  winCpu: { backend: "cpu", pattern: /^sd-.+-bin-win-cpu-x64\.zip$/, fallbackKey: "win32-x64-cpu", cudart: null },
} satisfies Record<string, SdAssetCandidate>;

/**
 * Official sd.cpp builds for this machine, best first. Each later entry is the
 * fallback when the one before is missing or fails to start (no CUDA driver,
 * no Vulkan loader, no ROCm). Exported for tests.
 */
export function sdReleaseAssetCandidates(
  platform: NodeJS.Platform,
  arch: string,
  gpu: GpuBackend,
): SdAssetCandidate[] {
  if (platform === "darwin" && arch === "arm64") return [SD_ASSETS.darwinMetal];
  if (platform === "linux" && arch === "x64") {
    if (gpu === "rocm") return [SD_ASSETS.linuxRocm, SD_ASSETS.linuxVulkan, SD_ASSETS.linuxCpu];
    // sd.cpp ships no Linux CUDA build; Vulkan drives NVIDIA cards well.
    if (gpu === "vulkan" || gpu === "cuda") return [SD_ASSETS.linuxVulkan, SD_ASSETS.linuxCpu];
    return [SD_ASSETS.linuxCpu];
  }
  if (platform === "win32" && arch === "x64") {
    if (gpu === "cuda") return [SD_ASSETS.winCuda, SD_ASSETS.winVulkan, SD_ASSETS.winCpu];
    if (gpu === "vulkan" || gpu === "rocm") return [SD_ASSETS.winVulkan, SD_ASSETS.winCpu];
    return [SD_ASSETS.winCpu];
  }
  return [];
}

interface ReleaseAssetChoice {
  patterns: RegExp[];
  fallbackKeys: string[];
}

/** Older shape of {@link sdReleaseAssetCandidates}, kept for callers and tests. */
export function sdReleaseAssetPatterns(
  platform: NodeJS.Platform,
  arch: string,
  gpu: GpuBackend,
): ReleaseAssetChoice | null {
  const candidates = sdReleaseAssetCandidates(platform, arch, gpu);
  if (candidates.length === 0) return null;
  return { patterns: candidates.map((c) => c.pattern), fallbackKeys: candidates.map((c) => c.fallbackKey) };
}

interface GithubRelease {
  draft?: boolean;
  tag_name?: string;
  assets?: Array<{ name: string; browser_download_url: string; size?: number }>;
}

interface SdAsset {
  name: string;
  url: string;
  tag: string;
  fromApi: boolean;
}

export interface SdReleasePlan extends SdAsset {
  backend: GpuBackend;
  cudart: { name: string; url: string } | null;
}

function pinnedSdAsset(key: string): { name: string; url: string } | null {
  const name = SD_PINNED_ASSETS[key];
  return name
    ? { name, url: `https://github.com/leejet/stable-diffusion.cpp/releases/download/${SD_PINNED_TAG}/${name}` }
    : null;
}

/**
 * Pairs each candidate with the pinned build and its CUDA runtime.
 * Release lists cannot change the tag, filenames or URLs. Exported for tests.
 */
export function planSdReleaseAssets(
  candidates: readonly SdAssetCandidate[],
  _releases: readonly GithubRelease[] | null,
): SdReleasePlan[] {
  const plans: SdReleasePlan[] = [];
  for (const candidate of candidates) {
    const pinned = pinnedSdAsset(candidate.fallbackKey);
    const cudart = candidate.cudart ? pinnedSdAsset(candidate.cudart.fallbackKey) : null;
    if (pinned && (!candidate.cudart || cudart)) {
      plans.push({ backend: candidate.backend, ...pinned, tag: SD_PINNED_TAG, fromApi: false, cudart });
    }
  }
  return plans;
}

/** Every usable sd.cpp build for this machine, best first. */
export async function resolveSdReleasePlans(
  hardware: Pick<HardwareProfile, "gpuAcceleration"> & { gpuBackend?: GpuBackend },
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): Promise<SdReleasePlan[]> {
  const candidates = sdReleaseAssetCandidates(platform, arch, gpuBackendOf(hardware));
  if (candidates.length === 0) {
    throw new FatalDownloadError(`Image generation isn't available for ${platform} on ${arch} yet.`);
  }
  const plans = planSdReleaseAssets(candidates, null);
  if (plans.length === 0) throw new FatalDownloadError("Couldn't find an image engine build for this computer.");
  return plans;
}

/** Finds the pinned sd.cpp build for this machine. Exported for the live test. */
export async function resolveSdReleaseAsset(
  hardware: Pick<HardwareProfile, "gpuAcceleration"> & { gpuBackend?: GpuBackend },
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): Promise<SdAsset> {
  const [first] = await resolveSdReleasePlans(hardware, platform, arch);
  const { name, url, tag, fromApi } = first!;
  return { name, url, tag, fromApi };
}

/* ------------------------------------------------------------------------ */
/* Runtime                                                                  */
/* ------------------------------------------------------------------------ */

type ProgressFn = (progress: number, detail: string) => void;

interface PictureImportDownload {
  allowedHashes: ReadonlySet<string>;
  protectedModelIds: ReadonlySet<string>;
}

interface ActiveDownload {
  importPlan?: PictureImportDownload;
  controller: AbortController;
  promise: Promise<string>;
  listeners: Set<ProgressFn>;
  waiters: number;
}

interface ActiveGeneration {
  child: ChildProcess;
}

/**
 * Local text-to-image on stable-diffusion.cpp (`sd-cli`).
 *
 * Events:
 * - `image_models_update` `ImageModelState[]`
 * - `sd_runtime_update` `{ ready, path, progress }`
 */
export class ImageRuntime extends EventEmitter implements IImageRuntime {
  private readonly catalog: ImageModelDefinition[];
  private readonly states = new Map<string, ImageModelState>();
  private readonly downloads = new Map<string, ActiveDownload>();
  private readonly generations = new Set<ActiveGeneration>();
  private readonly inFlightImageIds = new Set<string>();
  /** Finished images whose message is not saved yet. Cleanup must not treat them as orphans. */
  private readonly heldImageIds = new Set<string>();
  /** Image models a generation is reading right now. */
  private readonly busyModelIds = new Map<string, number>();
  private storageManager: IStorageManager | null;
  private readonly llamaRuntime: ILlamaRuntime | null;

  private readonly networkAllowed: () => boolean;
  private sdBinary: string | null = null;
  private sdFeatures: SdFeatures | null = null;
  private sdProgress = 0;
  private ensureSdPromise: Promise<string> | null = null;
  /** Everyone waiting on the shared engine install, so a request that joins it late still sees progress. */
  private readonly sdInstallListeners = new Set<ProgressFn>();
  private initPromise: Promise<void> | null = null;
  private initialized = false;
  private generationChain: Promise<void> = Promise.resolve();
  private lastEmit = 0;
  private emitTimer: NodeJS.Timeout | null = null;
  private exitHookInstalled = false;
  private logStream: WriteStream | null = null;
  /** The model chosen in Settings. Null: the automatic pick. */
  private chosenModelId: string | null = null;
  /**
   * Engine download pacing. A connection with no new bytes for `stallMs` is dropped and resumed.
   * Attempts that receive nothing use `retryDelaysMs`; a download that has not received a byte
   * yet gets only the first entry, so an offline start still fails quickly.
   */
  private readonly engineDownload = { stallMs: STALL_TIMEOUT_MS, retryDelaysMs: [1_000, 3_000, 10_000, 30_000] };
  /**
   * Picture model download pacing. Once bytes have arrived, a dropped connection is retried with
   * growing waits and the download gives up only after a few tries and `retryWindowMs` with no new
   * bytes. Before the first byte it gives up after a few tries, so a picture asked for offline
   * still falls back to an installed model quickly.
   */
  private readonly modelDownload = { retryWindowMs: NETWORK_RETRY_WINDOW_MS, maxRetryBackoffMs: MAX_RETRY_BACKOFF_MS };

  constructor(
    private readonly paths: CloudlessPaths,
    private readonly hardware: HardwareProfile,
    deps?: { llamaRuntime?: ILlamaRuntime; storageManager?: IStorageManager; catalog?: readonly ImageModelDefinition[]; networkAllowed?: () => boolean },
  ) {
    super();
    this.catalog = [];
    this.networkAllowed = deps?.networkAllowed ?? (() => true);
    this.llamaRuntime = deps?.llamaRuntime ?? null;
    this.storageManager = deps?.storageManager ?? null;
    for (const definition of deps?.catalog ?? IMAGE_MODEL_CATALOG) this.registerPictureModel(definition);
    this.markRecommended();
  }

  registerPictureModel(definition: ImageModelDefinition): void {
    if (this.states.has(definition.id)) return;
    this.catalog.push(definition);
    this.states.set(definition.id, {
      definition, recommended: false, status: "not_installed", downloadedBytes: 0,
      totalBytes: definition.sizeBytes, progress: 0, speedBytesPerSec: 0,
      etaSeconds: null, error: null, localPath: null, lastUsedAt: null,
    });
  }

  /** StorageManager also takes this runtime, so one side is wired after construction. */
  setStorageManager(storageManager: IStorageManager | null): void {
    this.storageManager = storageManager;
  }

  private filePath(file: ImageModelFile): string {
    return path.join(this.paths.imageModelsDir, file.localName);
  }

  private partPath(file: ImageModelFile): string {
    return `${this.filePath(file)}.part`;
  }

  /** The file that stands for the model on disk: its checkpoint or its diffusion model. */
  private mainFile(definition: ImageModelDefinition): ImageModelFile {
    return definition.files.find((file) => file.role === "checkpoint" || file.role === "diffusion") ?? definition.files[0]!;
  }

  /** A complete file: the pinned size and a header that fits its format. */
  private async fileInPlace(file: ImageModelFile): Promise<boolean> {
    const finalPath = this.filePath(file);
    return (await fileSize(finalPath)) === file.sizeBytes && (await verifyModelFile(finalPath, file.localName));
  }

  /** Bytes of the model already on disk: complete files plus partial downloads. */
  private async bytesPresent(definition: ImageModelDefinition): Promise<number> {
    let bytes = 0;
    for (const file of definition.files) {
      bytes += (await this.fileInPlace(file)) ? file.sizeBytes : Math.min(await fileSize(this.partPath(file)), file.sizeBytes);
    }
    return bytes;
  }

  /** Bytes the model still has to download, across all its files. */
  private async remainingBytes(definition: ImageModelDefinition): Promise<number> {
    return Math.max(0, definition.sizeBytes - (await this.bytesPresent(definition)));
  }

  /* ------------------------------- models -------------------------------- */

  initialize(): Promise<void> {
    this.initPromise ??= this.scan().finally(() => {
      this.initPromise = null;
    });
    return this.initPromise;
  }

  private async scan(): Promise<void> {
    await mkdir(this.paths.imageModelsDir, { recursive: true });
    await mkdir(this.paths.imagesDir, { recursive: true });
    let entries: string[] = [];
    try {
      entries = await readdir(this.paths.imageModelsDir);
    } catch {
      entries = [];
    }
    const present = new Set(entries);
    for (const state of this.states.values()) {
      const { definition } = state;
      if (this.downloads.has(definition.id)) {
        continue;
      }
      let modelBytes = 0;
      let complete = true;
      for (const file of definition.files) {
        const finalPath = this.filePath(file);
        const partPath = this.partPath(file);
        const finalBytes = present.has(file.localName) ? await fileSize(finalPath) : 0;
        let partBytes = present.has(`${file.localName}.part`) ? await fileSize(partPath) : 0;
        if (finalBytes === file.sizeBytes && (await verifyModelFile(finalPath, file.localName))) {
          modelBytes += finalBytes;
          continue;
        }
        complete = false;
        if (finalBytes > 0) await rm(finalPath, { force: true });
        if (partBytes > 0 && (partBytes > file.sizeBytes || !(await looksLikeModelPrefix(partPath, file.localName)))) {
          await rm(partPath, { force: true });
          partBytes = 0;
        }
        modelBytes += partBytes;
      }
      if (complete) {
        Object.assign(state, {
          status: "installed",
          downloadedBytes: definition.sizeBytes,
          totalBytes: definition.sizeBytes,
          progress: 1,
          speedBytesPerSec: 0,
          etaSeconds: null,
          error: null,
          localPath: this.filePath(this.mainFile(definition)),
        } satisfies Partial<ImageModelState>);
        continue;
      }
      Object.assign(state, {
        status: "not_installed",
        downloadedBytes: modelBytes,
        totalBytes: definition.sizeBytes,
        progress: partialProgress(modelBytes, definition.sizeBytes),
        speedBytesPerSec: 0,
        etaSeconds: null,
        error: null,
        localPath: null,
      } satisfies Partial<ImageModelState>);
    }
    this.markRecommended();
    this.initialized = true;
    this.emitModels(true);
  }

  private markRecommended(): void {
    const pick = this.pickRecommended();
    for (const state of this.states.values()) state.recommended = state.definition.id === pick.id;
  }

  private pickRecommended(): ImageModelDefinition {
    const installed = new Set(
      [...this.states.values()].filter((state) => state.status === "installed").map((state) => state.definition.id),
    );
    const bytesPresent = new Map([...this.states.values()].map((state) => [state.definition.id, state.downloadedBytes]));
    return recommendImageModel(this.catalog, this.hardware, bytesPresent, installed);
  }

  private definition(modelId: string): ImageModelDefinition {
    const found = this.catalog.find((model) => model.id === modelId);
    if (!found) throw new Error(`Unknown image model: ${modelId}`);
    return found;
  }

  /** The model Cloudless picks for this computer when nobody chose one. */
  getRecommendedModel(): ImageModelDefinition {
    const recommended = [...this.states.values()].find((state) => state.recommended);
    return recommended?.definition ?? this.pickRecommended();
  }

  /** True when this computer has the memory the model needs. */
  fitsThisComputer(modelId: string): boolean {
    const definition = this.catalog.find((model) => model.id === modelId);
    return !!definition && this.hardware.totalMemoryGB >= definition.minRamGB;
  }

  /**
   * Uses the model chosen in Settings for pictures from now on; null goes back to the automatic
   * pick. Returns false, and changes nothing, for a model that does not exist or does not fit.
   */
  setChosenModel(modelId: string | null): boolean {
    if (modelId === null) {
      this.chosenModelId = null;
      return true;
    }
    if (!this.fitsThisComputer(modelId)) return false;
    this.chosenModelId = modelId;
    return true;
  }

  /** The model a picture uses when the request names none: the chosen one, else the automatic pick. */
  getActiveModel(): ImageModelDefinition {
    const chosen = this.chosenModelId ? this.catalog.find((model) => model.id === this.chosenModelId) : undefined;
    return chosen ?? this.getRecommendedModel();
  }

  getModels(): ImageModelState[] {
    return [...this.states.values()].map((state) => this.snapshot(state));
  }

  getModel(modelId: string): ImageModelState | undefined {
    const state = this.states.get(modelId);
    return state ? this.snapshot(state) : undefined;
  }

  private snapshot(state: ImageModelState): ImageModelState {
    const lastUsedAt = this.storageManager?.getLastUsedAt(state.definition.id) ?? state.lastUsedAt ?? null;
    return { ...state, lastUsedAt, fitsThisComputer: this.fitsThisComputer(state.definition.id) };
  }

  /** Image ids whose PNG is being written right now. Storage hygiene must leave them alone. */
  getInFlightImageIds(): ReadonlySet<string> {
    return new Set([...this.inFlightImageIds, ...this.heldImageIds]);
  }

  /** Hands finished images back to normal cleanup once their message is saved or the turn is over. */
  releaseImageHolds(imageIds: readonly string[]): void {
    for (const id of imageIds) this.heldImageIds.delete(id);
  }

  /** Image models in use by a running generation. Storage eviction must skip them. */
  getBusyModelIds(): ReadonlySet<string> {
    return new Set(this.busyModelIds.keys());
  }

  getSdRuntimeInfo(): { ready: boolean; path: string | null; progress: number } {
    return { ready: this.sdBinary !== null, path: this.sdBinary, progress: this.sdProgress };
  }

  /**
   * Resolves with the path of the model's main file once every file is in place, downloading
   * (or resuming from `.part` files) first. Concurrent callers share one download. Aborting
   * `signal` detaches this caller; the transfer stops (keeping the `.part` files) once no caller
   * is waiting.
   */
  async ensureImageModel(modelId: string, onProgress?: ProgressFn, signal?: AbortSignal, importPlan?: PictureImportDownload): Promise<string> {
    const state = this.states.get(modelId);
    if (!state) throw new Error(`Unknown image model: ${modelId}`);
    if (!this.initialized) await this.initialize();
    if (state.status === "installed" && state.localPath && (await this.allFilesPresent(state.definition))) {
      return state.localPath;
    }
    if (signal?.aborted) throw abortError();

    let download = this.downloads.get(modelId);
    if (download?.controller.signal.aborted) {
      // The last waiter stopped this transfer and it is still winding down. Joining it would
      // hand this caller a "Download stopped" it never asked for, so wait it out and start over.
      await waitUnlessAborted(download.promise.catch(() => undefined), signal);
      if (signal?.aborted) throw abortError();
      return this.ensureImageModel(modelId, onProgress, signal, importPlan);
    }
    if (!download) {
      const controller = new AbortController();
      const created: ActiveDownload = { importPlan, controller, listeners: new Set(), waiters: 0, promise: Promise.resolve("") };
      created.promise = this.runDownload(state, created).finally(() => {
        if (this.downloads.get(modelId) === created) this.downloads.delete(modelId);
      });
      // Keep an unobserved failure from crashing the process; callers see it through `wait`.
      created.promise.catch(() => undefined);
      this.downloads.set(modelId, created);
      download = created;
    }
    const active = download;
    if (onProgress) active.listeners.add(onProgress);
    active.waiters += 1;
    try {
      if (!signal) return await active.promise;
      return await new Promise<string>((resolve, reject) => {
        const onAbort = () => reject(abortError("Download stopped"));
        signal.addEventListener("abort", onAbort, { once: true });
        active.promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
      });
    } finally {
      if (onProgress) active.listeners.delete(onProgress);
      active.waiters -= 1;
      if (active.waiters <= 0 && signal?.aborted && this.downloads.get(modelId) === active) {
        active.controller.abort();
      }
    }
  }

  /** Every file of the model is on disk at its pinned size. */
  private async allFilesPresent(definition: ImageModelDefinition): Promise<boolean> {
    for (const file of definition.files) {
      if ((await fileSize(this.filePath(file))) !== file.sizeBytes) return false;
    }
    return true;
  }

  private async runDownload(state: ImageModelState, download: ActiveDownload): Promise<string> {
    const { definition } = state;
    const { signal } = download.controller;
    const report = (progress: number, detail: string) => {
      for (const listener of download.listeners) {
        try {
          listener(progress, detail);
        } catch {
          // a listener's bug must not break the download
        }
      }
    };
    this.update(state, { status: "queued", error: null, speedBytesPerSec: 0, etaSeconds: null });

    const reservationId = `image:${definition.id}`;
    try {
      await mkdir(this.paths.imageModelsDir, { recursive: true });
      const remaining = await this.remainingBytes(definition);
      if (this.storageManager) {
        const space = await this.storageManager.ensureSpaceForDownload(remaining, {
          protectedModelIds: download.importPlan?.protectedModelIds ?? new Set([definition.id]),
          reservationId,
          signal,
        });
        if (signal.aborted) throw abortError("Download stopped");
        if (!space.ok) {
          throw new FatalDownloadError(
            space.message ?? `Not enough disk space for ${definition.displayName} (${formatBytes(remaining)}).`,
          );
        }
      }

      // Set once this run has received bytes. Only then is a long outage worth waiting out.
      let receivedBytes = false;
      let lastProgressAt = Date.now();
      for (const file of definition.files) {
        if (await this.fileInPlace(file)) continue;
        if (download.importPlan && !download.importPlan.allowedHashes.has(file.sha256)) {
          throw new FatalDownloadError("A local picture file is missing. Check the model again to review its download.");
        }
        if (!file.downloadUrl) throw new FatalDownloadError("Add the original picture model file again in Settings > Models.");
        const partPath = this.partPath(file);
        let attempt = 0;
        let lastPartBytes = await fileSize(partPath);
        for (;;) {
          if (signal.aborted) throw abortError("Download stopped");
          try {
            await this.downloadOnce(state, file, signal, report, download.importPlan);
            receivedBytes = true;
            lastProgressAt = Date.now();
            break;
          } catch (error) {
            if (signal.aborted || isAbortError(error)) throw abortError("Download stopped");
            const partBytes = await fileSize(partPath);
            if (partBytes > lastPartBytes) {
              attempt = 0;
              receivedBytes = true;
              lastProgressAt = Date.now();
            }
            lastPartBytes = partBytes;
            attempt += 1;
            const diskFull = (error as { code?: string } | null)?.code === "ENOSPC";
            // Give up on a dropped connection only after a few tries and a stretch with no new bytes,
            // so a short outage (Wi-Fi reconnecting after sleep) does not end a long download.
            const retriesExhausted =
              attempt > MAX_NETWORK_RETRIES &&
              (!receivedBytes || Date.now() - lastProgressAt >= this.modelDownload.retryWindowMs);
            if (error instanceof FatalDownloadError || diskFull || retriesExhausted) {
              throw diskFull ? new FatalDownloadError("ENOSPC") : error;
            }
            this.update(state, { speedBytesPerSec: 0, etaSeconds: null });
            const backoffMs = Math.min(1000 * 2 ** Math.min(attempt - 1, 10), this.modelDownload.maxRetryBackoffMs);
            await waitMs(backoffMs, signal).catch(() => undefined);
          }
        }
      }
      const finalPath = this.filePath(this.mainFile(definition));
      this.update(state, {
        status: "installed",
        localPath: finalPath,
        downloadedBytes: definition.sizeBytes,
        totalBytes: definition.sizeBytes,
        progress: 1,
        speedBytesPerSec: 0,
        etaSeconds: null,
        error: null,
      });
      report(1, `${definition.displayName} is ready`);
      return finalPath;
    } catch (error) {
      const bytes = await this.bytesPresent(definition);
      if (isAbortError(error)) {
        this.update(state, {
          status: "not_installed",
          downloadedBytes: bytes,
          totalBytes: definition.sizeBytes,
          progress: partialProgress(bytes, definition.sizeBytes),
          speedBytesPerSec: 0,
          etaSeconds: null,
          error: null,
        });
        throw error;
      }
      const message = friendlyError(error instanceof Error ? error.message : String(error));
      this.update(state, {
        status: "error",
        downloadedBytes: bytes,
        progress: partialProgress(bytes, definition.sizeBytes),
        speedBytesPerSec: 0,
        etaSeconds: null,
        error: message,
      });
      throw new Error(message);
    } finally {
      this.storageManager?.releaseDownloadBytes?.(reservationId);
    }
  }

  /** One HTTP attempt for one file, with Range resume. Resolves once the file is in place. */
  private async downloadOnce(
    state: ImageModelState,
    file: ImageModelFile,
    signal: AbortSignal,
    report: ProgressFn,
    importPlan?: PictureImportDownload,
  ): Promise<void> {
    const { definition } = state;
    const partPath = this.partPath(file);
    const attempt = new AbortController();
    const attemptSignal = AbortSignal.any([signal, attempt.signal]);
    let stallTimer: NodeJS.Timeout | undefined;
    const armStall = () => {
      clearTimeout(stallTimer);
      stallTimer = setTimeout(() => attempt.abort(), STALL_TIMEOUT_MS);
    };
    // Bytes of the model's other files, so progress covers the whole model.
    const otherBytes = (await this.bytesPresent(definition)) - Math.min(await fileSize(partPath), file.sizeBytes);

    let totalBytes: number;
    try {
      const reserveForRestart = async () => {
        if (!this.storageManager) return;
        const needed = await this.remainingBytes(definition);
        const space = await this.storageManager.ensureSpaceForDownload(needed, {
          protectedModelIds: importPlan?.protectedModelIds ?? new Set([definition.id]),
          reservationId: `image:${definition.id}`,
          signal,
        });
        if (signal.aborted) throw abortError("Download stopped");
        if (!space.ok) {
          throw new FatalDownloadError(
            space.message ?? `Not enough disk space for ${definition.displayName} (${formatBytes(needed)}).`,
          );
        }
      };

      armStall();
      let offset = await fileSize(partPath);
      if (offset > file.sizeBytes) {
        await rm(partPath, { force: true });
        offset = 0;
        await reserveForRestart();
      }
      if (offset === file.sizeBytes) {
        clearTimeout(stallTimer);
        await this.finalize(state, file, otherBytes, signal);
        return;
      }
      const headers: Record<string, string> = { "User-Agent": USER_AGENT };
      if (offset > 0) headers.Range = `bytes=${offset}-`;
      if (definition.custom && !this.networkAllowed()) throw new FatalDownloadError("Turn on web access to fetch the missing picture files.");
      const response = await fetch(file.downloadUrl, { headers, redirect: "follow", signal: attemptSignal });

      if (response.status === 416) {
        await response.body?.cancel().catch(() => undefined);
        await rm(partPath, { force: true });
        await reserveForRestart();
        throw new Error("Download restarted after a mismatch");
      }
      if (response.status !== 200 && response.status !== 206) {
        await response.body?.cancel().catch(() => undefined);
        const fatal = response.status === 404 || response.status === 401 || response.status === 403;
        const message = `Download server replied ${response.status}`;
        throw fatal ? new FatalDownloadError(message) : new Error(message);
      }
      if (!response.body) throw new Error("Download returned no data");
      if (/text\/html/i.test(response.headers.get("content-type") ?? "")) {
        await response.body.cancel().catch(() => undefined);
        throw new Error("The download server sent a web page instead of the model file");
      }
      if (response.status === 206) {
        const range = parseContentRange(response.headers.get("content-range"));
        if (range.start !== null && range.start !== offset) {
          await response.body.cancel().catch(() => undefined);
          await rm(partPath, { force: true });
          await reserveForRestart();
          throw new Error("Download restarted after a range mismatch");
        }
        const length = response.headers.get("content-length");
        // No total and no length (a chunked reply): the pinned size is the only size there is.
        totalBytes = range.total ?? (length === null ? file.sizeBytes : offset + Number(length));
      } else {
        const hadPartial = offset > 0;
        if (hadPartial) await truncate(partPath, 0).catch(() => undefined);
        offset = 0;
        // A chunked reply has no Content-Length. Expect the pinned size; the size and SHA-256 checks still judge the bytes.
        const length = response.headers.get("content-length");
        totalBytes = length === null ? file.sizeBytes : Number(length);
        if (hadPartial) {
          try {
            await reserveForRestart();
          } catch (error) {
            await response.body.cancel().catch(() => undefined);
            throw error;
          }
        }
      }
      if (totalBytes !== file.sizeBytes) {
        await response.body.cancel().catch(() => undefined);
        throw new FatalDownloadError(
          `The download server offered a file of an unexpected size (${formatBytes(totalBytes)}).`,
        );
      }

      // This file and the ones after it must fit, not only this one.
      const freeBytes = await getFreeDiskBytes(this.paths.imageModelsDir);
      const remaining = await this.remainingBytes(definition);
      if (freeBytes > 0 && freeBytes < remaining + DISK_SAFETY_BYTES) {
        await response.body.cancel().catch(() => undefined);
        throw new FatalDownloadError(
          `Not enough disk space. ${definition.displayName} needs ${formatBytes(remaining + DISK_SAFETY_BYTES)} free, but only ${formatBytes(freeBytes)} is available.`,
        );
      }

      let downloaded = offset;
      let windowStart = Date.now();
      let windowBytes = 0;
      let speed = 0;
      const total = definition.sizeBytes;
      const modelBytes = () => otherBytes + downloaded;
      this.update(state, {
        status: "downloading",
        downloadedBytes: modelBytes(),
        totalBytes: total,
        progress: partialProgress(modelBytes(), total),
        error: null,
      });
      let lastReport = 0;
      const counter = new Transform({
        transform: (chunk: Buffer, _encoding, callback) => {
          armStall();
          // Without a Content-Length nothing else stops a server that sends more than the file holds.
          if (downloaded + chunk.length > file.sizeBytes) {
            callback(new FatalDownloadError("The download server sent more data than the image model holds."));
            return;
          }
          downloaded += chunk.length;
          windowBytes += chunk.length;
          const now = Date.now();
          const elapsed = now - windowStart;
          if (elapsed >= 500) {
            const instant = (windowBytes * 1000) / elapsed;
            speed = speed === 0 ? instant : speed * 0.7 + instant * 0.3;
            windowStart = now;
            windowBytes = 0;
            this.storageManager?.reserveDownloadBytes?.(`image:${definition.id}`, Math.max(0, total - modelBytes()));
          }
          const progress = partialProgress(modelBytes(), total);
          this.update(
            state,
            {
              downloadedBytes: modelBytes(),
              progress,
              speedBytesPerSec: Math.round(speed),
              etaSeconds: speed > 0 ? Math.max(0, Math.round((total - modelBytes()) / speed)) : null,
            },
            true,
          );
          if (now - lastReport >= PROGRESS_THROTTLE_MS) {
            lastReport = now;
            report(progress, `Downloading ${definition.displayName} (${formatBytes(modelBytes())} of ${formatBytes(total)})`);
          }
          callback(null, chunk);
        },
      });
      await pipeline(
        Readable.fromWeb(response.body as unknown as WebReadableStream<Uint8Array>),
        counter,
        createWriteStream(partPath, { flags: offset > 0 ? "a" : "w" }),
        { signal: attemptSignal },
      );
    } catch (error) {
      if (signal.aborted) throw abortError("Download stopped");
      if (attempt.signal.aborted) throw new Error("The connection stalled");
      throw error;
    } finally {
      clearTimeout(stallTimer);
    }

    const written = await fileSize(partPath);
    if (written < totalBytes) {
      throw new Error(`Connection dropped at ${formatBytes(written)} of ${formatBytes(totalBytes)}`);
    }
    await this.finalize(state, file, otherBytes, signal);
  }

  /** Checks a finished `.part` file's size, format and SHA-256, then moves it into place. */
  private async finalize(state: ImageModelState, file: ImageModelFile, otherBytes: number, signal: AbortSignal): Promise<void> {
    const partPath = this.partPath(file);
    const size = await fileSize(partPath);
    this.update(state, {
      status: "verifying",
      downloadedBytes: otherBytes + size,
      progress: partialProgress(otherBytes + size, state.definition.sizeBytes),
      speedBytesPerSec: 0,
      etaSeconds: null,
    });
    if (size !== file.sizeBytes || !(await verifyModelFile(partPath, file.localName))) {
      await rm(partPath, { force: true });
      throw new FatalDownloadError("The downloaded file isn't a valid image model. Please try again.");
    }
    const actual = await sha256File(partPath, signal);
    if (actual !== file.sha256.toLowerCase()) {
      await rm(partPath, { force: true });
      throw new FatalDownloadError("The downloaded image model failed its integrity check (SHA-256 mismatch). Please try again.");
    }
    if (signal.aborted) throw abortError("Download stopped");
    await rename(partPath, this.filePath(file));
  }

  async deleteModel(modelId: string): Promise<void> {
    const state = this.states.get(modelId);
    if (!state) throw new Error(`Unknown image model: ${modelId}`);
    if (this.busyModelIds.has(modelId)) {
      throw new Error(`${state.definition.displayName} is creating an image right now. Try again when it's done.`);
    }
    for (let download = this.downloads.get(modelId); download; download = this.downloads.get(modelId)) {
      download.controller.abort();
      await download.promise.catch(() => undefined);
    }
    const dir = path.resolve(this.paths.imageModelsDir) + path.sep;
    for (const file of state.definition.files) {
      for (const target of [this.filePath(file), this.partPath(file)]) {
        if (path.resolve(target).startsWith(dir)) await rm(target, { force: true });
      }
    }
    if (state.definition.custom) {
      await rm(path.join(this.paths.dataDir, "picture-imports", modelId + ".json"), { force: true });
      this.states.delete(modelId);
      this.catalog.splice(this.catalog.indexOf(state.definition), 1);
      if (this.chosenModelId === modelId) this.chosenModelId = null;
      this.emitModels(true);
      return;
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
    });
  }

  private update(state: ImageModelState, patch: Partial<ImageModelState>, throttle = false): void {
    const statusChanged = patch.status !== undefined && patch.status !== state.status;
    Object.assign(state, patch);
    this.emitModels(!throttle || statusChanged);
  }

  private emitModels(force: boolean): void {
    const now = Date.now();
    if (!force && now - this.lastEmit < PROGRESS_THROTTLE_MS) {
      // Trailing emit so the last progress tick is never lost.
      this.emitTimer ??= setTimeout(() => {
        this.emitTimer = null;
        this.emitModels(true);
      }, PROGRESS_THROTTLE_MS);
      return;
    }
    if (this.emitTimer) {
      clearTimeout(this.emitTimer);
      this.emitTimer = null;
    }
    this.lastEmit = now;
    this.emit("image_models_update", this.getModels());
  }

  /* ------------------------------ sd binary ------------------------------ */

  private get binaryNames(): string[] {
    return process.platform === "win32" ? ["sd-cli.exe", "sd.exe"] : ["sd-cli", "sd"];
  }

  /** Finds a working sd-cli, downloading the official build when none is present. */
  async ensureSdBinary(onProgress?: ProgressFn): Promise<string> {
    if (this.sdBinary && this.sdFeatures && (await isExecutable(this.sdBinary))) return this.sdBinary;
    if (onProgress) this.sdInstallListeners.add(onProgress);
    this.ensureSdPromise ??= this.doEnsureSdBinary((progress, detail) => {
      for (const listener of this.sdInstallListeners) {
        try {
          listener(progress, detail);
        } catch {
          // one waiter's broken listener must not hide progress from the others
        }
      }
    }).finally(() => {
      this.ensureSdPromise = null;
      this.sdInstallListeners.clear();
    });
    return this.ensureSdPromise;
  }

  private async detectSdBinary(): Promise<string | null> {
    const candidates: string[] = [];
    const fromEnv = process.env.CLOUDLESS_SD_CLI_PATH?.trim();
    if (process.env.CLOUDLESS_MAC_APP_STORE === "1") {
      const features = fromEnv && await isExecutable(fromEnv) ? await probeSdBinary(fromEnv) : null;
      if (!fromEnv || !features) throw new Error("The bundled picture engine is unavailable. Reinstall Cloudless from the Mac App Store.");
      this.sdFeatures = features;
      this.sdBinary = fromEnv;
      this.setSdProgress(1);
      return fromEnv;
    }
    if (fromEnv) candidates.push(fromEnv);
    const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
    if (resourcesPath) {
      for (const name of this.binaryNames) candidates.push(path.join(resourcesPath, "runtime", "sd", name));
    }
    for (const name of this.binaryNames) candidates.push(path.join(this.paths.sdRuntimeDir, name));

    const finder = process.platform === "win32" ? "where" : "which";
    for (const name of process.platform === "win32" ? ["sd-cli", "sd"] : ["sd-cli", "sd"]) {
      try {
        const { stdout } = await execFileAsync(finder, [name], { timeout: 3000, windowsHide: true });
        const found = stdout.split(/\r?\n/).map((line) => line.trim()).find(Boolean);
        if (found) candidates.push(found);
      } catch {
        // not on PATH
      }
    }

    for (const candidate of candidates) {
      if (!(await isExecutable(candidate))) continue;
      const features = await probeSdBinary(candidate);
      if (features) {
        this.sdBinary = candidate;
        this.sdFeatures = features;
        this.setSdProgress(1);
        return candidate;
      }
    }
    return null;
  }

  private async doEnsureSdBinary(onProgress?: ProgressFn): Promise<string> {
    const found = await this.detectSdBinary();
    if (found) return found;

    const report = (progress: number, detail: string) => {
      this.setSdProgress(progress);
      onProgress?.(progress, detail);
    };
    report(0, "Finding the image engine");
    const dir = this.paths.sdRuntimeDir;
    await mkdir(dir, { recursive: true });
    try {
      const plans = await resolveSdReleasePlans(this.hardware);
      const failures: string[] = [];
      for (const [index, plan] of plans.entries()) {
        try {
          const binary = await this.installSdPlan(plan, report);
          report(1, "Image engine ready");
          return binary;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          this.writeLog(`[${new Date().toISOString()}] image engine ${plan.name} failed: ${message}\n`);
          // A download that fails its check ends the install. No other build is tried.
          if (error instanceof SdVerificationError) throw error;
          failures.push(message);
          if (index < plans.length - 1) report(0, "Trying another image engine build");
        }
      }
      throw new Error(failures[failures.length - 1] ?? "The image engine couldn't start on this computer.");
    } catch (error) {
      this.sdBinary = null;
      this.sdFeatures = null;
      this.setSdProgress(0);
      if (error instanceof SdVerificationError) throw error;
      const message = friendlyError(error instanceof Error ? error.message : String(error));
      throw new Error(`Couldn't set up the image engine: ${message}`);
    }
  }

  /**
   * Unpacks one build (plus its CUDA runtime) in a staging folder and probes it
   * there. Only a build that starts is moved into the runtime folder.
   */
  private async installSdPlan(plan: SdReleasePlan, report: ProgressFn): Promise<string> {
    const dir = this.paths.sdRuntimeDir;
    const stamp = `${Date.now()}-${process.pid}`;
    const archivePath = path.join(dir, `.download-${stamp}.zip`);
    const cudartArchive = plan.cudart ? path.join(dir, `.download-${stamp}-cudart.zip`) : null;
    const stagingDir = path.join(dir, `.staging-${stamp}`);
    const share = plan.cudart ? 0.7 : 0.85;
    try {
      const mainDigest = pinnedSdDigest(plan.name);
      const cudartDigest = plan.cudart ? pinnedSdDigest(plan.cudart.name) : null;
      await this.downloadEngine(plan.url, archivePath, (fraction) =>
        report(fraction * share, "Downloading the image engine"),
        mainDigest,
      );
      if (plan.cudart && cudartArchive) {
        await this.downloadEngine(plan.cudart.url, cudartArchive, (fraction) =>
          report(share + fraction * (0.85 - share), "Downloading the GPU runtime"),
          cudartDigest!,
        );
      }
      report(0.88, "Unpacking the image engine");
      const mainDir = path.join(stagingDir, "main");
      await mkdir(mainDir, { recursive: true });
      await extractZip(archivePath, mainDir);
      const extracted = await findFileRecursive(mainDir, this.binaryNames);
      if (!extracted) throw new Error("The image engine download did not contain sd-cli.");
      const sourceDir = path.dirname(extracted);
      if (cudartArchive) {
        const cudartDir = path.join(stagingDir, "cudart");
        await mkdir(cudartDir, { recursive: true });
        await extractZip(cudartArchive, cudartDir);
        // CUDA runtime DLLs must sit beside sd-cli.
        for (const file of await listFilesDeep(cudartDir)) {
          await rename(file, path.join(sourceDir, path.basename(file)));
        }
      }
      if (process.platform !== "win32") {
        for (const entry of await readdir(sourceDir)) {
          if (/^sd(-cli|-server)?$/.test(entry)) await chmod(path.join(sourceDir, entry), 0o755).catch(() => undefined);
        }
      }
      if (process.platform === "darwin") {
        await execFileAsync("xattr", ["-dr", "com.apple.quarantine", stagingDir]).catch(() => undefined);
      }
      if (!(await probeSdBinary(extracted))) {
        throw new Error(
          process.platform === "darwin"
            ? "The image engine couldn't start. It needs macOS 26 or later on Apple silicon."
            : `The ${plan.backend} image engine couldn't start on this computer.`,
        );
      }

      // Shared libraries ship beside the binary; move the whole folder's contents.
      for (const entry of await readdir(sourceDir)) {
        const target = path.join(dir, entry);
        await rm(target, { recursive: true, force: true });
        await rename(path.join(sourceDir, entry), target);
      }
      const binary = path.join(dir, path.basename(extracted));
      const features = await probeSdBinary(binary);
      if (!features) throw new Error("The image engine couldn't start on this computer.");
      this.sdBinary = binary;
      this.sdFeatures = features;
      return binary;
    } finally {
      await rm(archivePath, { force: true });
      if (cudartArchive) await rm(cudartArchive, { force: true });
      await rm(stagingDir, { recursive: true, force: true });
    }
  }

  /**
   * Downloads one engine archive and checks its pinned SHA-256. A slow link is fine as long as
   * bytes keep arriving: there is no cap on the whole transfer. A drop, a stall or a 5xx resumes
   * from the bytes already on disk. A 4xx, a disk error or a wrong hash fails at once, and
   * nothing is left behind on any failure.
   */
  private async downloadEngine(
    url: string,
    destination: string,
    onProgress: (fraction: number) => void,
    expectedSha256: string,
  ): Promise<void> {
    if (!/^[a-f0-9]{64}$/.test(expectedSha256)) throw new SdVerificationError();
    const { retryDelaysMs } = this.engineDownload;
    try {
      // Only this call's bytes may be resumed.
      await rm(destination, { force: true });
      let failuresWithoutProgress = 0;
      // The most bytes ever on disk in this call. Only a new high-water mark resets the budget, so a
      // server that ignores Range and drops at the same point cannot keep the loop going forever.
      let mostBytes = 0;
      let total = 0;
      for (;;) {
        try {
          total = await this.downloadEngineAttempt(url, destination, onProgress, total);
          break;
        } catch (error) {
          const after = await fileSize(destination);
          failuresWithoutProgress = after > mostBytes ? 0 : failuresWithoutProgress + 1;
          mostBytes = Math.max(mostBytes, after);
          // Before the first byte, allow one quick retry only, so being offline is not a long wait
          // multiplied by every build on the ladder.
          const budget = mostBytes > 0 ? retryDelaysMs.length : Math.min(1, retryDelaysMs.length);
          if (!isRetryableEngineDownloadError(error) || failuresWithoutProgress > budget) throw error;
          const message = error instanceof Error ? error.message : String(error);
          this.writeLog(`[${new Date().toISOString()}] image engine download interrupted at ${after} bytes (${message}); resuming\n`);
          await new Promise((resolve) => setTimeout(resolve, retryDelaysMs[Math.max(0, failuresWithoutProgress - 1)]));
        }
      }
      // Hash the file on disk: a resumed download arrives in more than one stream.
      const hash = createHash("sha256");
      for await (const chunk of createReadStream(destination)) hash.update(chunk as Buffer);
      if (hash.digest("hex") !== expectedSha256) throw new SdVerificationError();
    } catch (error) {
      await rm(destination, { force: true }).catch(() => undefined);
      throw error;
    }
    onProgress(1);
  }

  /** One HTTP request, resuming from the bytes in `destination`. Resolves with the full size, or 0 if unknown. */
  private async downloadEngineAttempt(
    url: string,
    destination: string,
    onProgress: (fraction: number) => void,
    knownTotal: number,
  ): Promise<number> {
    let offset = await fileSize(destination);
    const stall = new AbortController();
    let stallTimer: NodeJS.Timeout | undefined;
    const armStall = () => {
      clearTimeout(stallTimer);
      stallTimer = setTimeout(() => stall.abort(), this.engineDownload.stallMs);
    };
    armStall();
    try {
      const headers: Record<string, string> = { "User-Agent": USER_AGENT };
      if (offset > 0) headers.Range = `bytes=${offset}-`;
      const response = await fetch(url, { headers, redirect: "follow", signal: stall.signal });
      if (response.status === 416) {
        // The bytes on disk do not fit the file the server has. Start over.
        await response.body?.cancel().catch(() => undefined);
        await rm(destination, { force: true });
        throw new EngineDownloadRetryable("The image engine download restarted after a size mismatch");
      }
      if (!response.ok || !response.body) {
        await response.body?.cancel().catch(() => undefined);
        if (response.status === 403 || response.status === 429) {
          throw new Error("GitHub rate-limited the image engine download. Wait a few minutes and try again.");
        }
        const message = `Engine download failed (${response.status})`;
        if (response.status >= 500 || response.status === 408) throw new EngineDownloadRetryable(message);
        throw new Error(message);
      }
      let total: number;
      if (response.status === 206) {
        const range = parseContentRange(response.headers.get("content-range"));
        if (range.start !== offset) {
          await response.body.cancel().catch(() => undefined);
          await rm(destination, { force: true });
          throw new EngineDownloadRetryable("The image engine download restarted after a range mismatch");
        }
        total = range.total ?? knownTotal;
      } else {
        // A full reply: the server ignored the Range header, or there was nothing to resume.
        offset = 0;
        total = Number(response.headers.get("content-length") ?? 0);
      }
      let received = offset;
      let lastReport = 0;
      const body = Readable.fromWeb(response.body as unknown as WebReadableStream<Uint8Array>);
      body.on("data", (chunk: Buffer) => {
        armStall();
        received += chunk.length;
        const now = Date.now();
        if (total > 0 && now - lastReport > PROGRESS_THROTTLE_MS) {
          lastReport = now;
          onProgress(Math.min(received / total, 1));
        }
      });
      await pipeline(body, createWriteStream(destination, { flags: offset > 0 ? "a" : "w" }));
      if (total > 0 && received < total) {
        throw new EngineDownloadRetryable(`The image engine download ended early at ${received} of ${total} bytes`);
      }
      return total;
    } catch (error) {
      if (stall.signal.aborted) throw new EngineDownloadRetryable("The image engine download stalled");
      throw error;
    } finally {
      clearTimeout(stallTimer);
    }
  }

  private setSdProgress(progress: number): void {
    this.sdProgress = progress;
    this.emit("sd_runtime_update", this.getSdRuntimeInfo());
  }

  /* ------------------------------ generation ----------------------------- */

  /** Requests run one at a time; each waits for the previous to finish. */
  generateImage(options: ImageGenerationOptions): Promise<GeneratedImage> {
    const run = this.generationChain.then(() => this.runGeneration(options));
    this.generationChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** A model named in the request, else the one chosen in Settings, else the automatic pick. */
  private pickModelId(requested?: string): string {
    if (requested && this.states.has(requested)) return requested;
    return this.getActiveModel().id;
  }

  /**
   * True when the loaded chat model and this picture model fit in memory together. Below
   * SHARED_RAM_LIMIT_GB the chat model always makes room. A chat model this runtime cannot size
   * counts as filling the computer.
   */
  private chatCanStayLoaded(definition: ImageModelDefinition): boolean {
    if (this.hardware.totalMemoryGB < SHARED_RAM_LIMIT_GB) return false;
    const runtime = this.llamaRuntime as Partial<Pick<ILlamaRuntime, "getActiveModelId" | "getLoadingModelId">> | null;
    // A chat model still loading counts as loaded.
    const chatId =
      (typeof runtime?.getActiveModelId === "function" ? runtime.getActiveModelId() : null) ??
      (typeof runtime?.getLoadingModelId === "function" ? runtime.getLoadingModelId() : null);
    if (!chatId) return true;
    const chat = getModelDefinition(chatId);
    if (!chat) return false;
    const chatGB = (chat.sizeBytes + (chat.mmproj?.sizeBytes ?? 0)) / GB + CHAT_MODEL_OVERHEAD_GB;
    return chatGB + definition.minRamGB <= this.hardware.totalMemoryGB;
  }

  private async runGeneration(options: ImageGenerationOptions): Promise<GeneratedImage> {
    const { signal } = options;
    if (signal?.aborted) throw abortError();
    const prompt = options.prompt.trim();
    if (!prompt) throw new Error("Describe the image you'd like to create.");
    if (!this.initialized) await this.initialize();

    const picked = this.pickModelId(options.modelId);
    const automatic = picked !== options.modelId && picked !== this.chosenModelId;
    // The automatic pick may still need a download of several gigabytes. A model already on this
    // computer makes this picture now, and the pick is fetched behind it for the next one.
    const ready = automatic && this.states.get(picked)?.status !== "installed" ? this.installedFallback(picked) : null;
    const modelId = ready ?? picked;
    try {
      const picture = await this.generateOn(modelId, prompt, options);
      if (ready) this.fetchForLater(picked);
      return picture;
    } catch (error) {
      if (!(error instanceof ModelUnavailableError)) throw error;
      // The automatic pick could not be fetched or run here. A model already on this computer
      // still makes the picture, so an existing install keeps working offline.
      // An engine found on this computer may be older than the one Cloudless installs. Then only a
      // single-file model can run, so use one, even if it has to download first.
      const fallback = !automatic || signal?.aborted
        ? null
        : error.engineTooOld
          ? (this.installedFallback(modelId, true) ?? this.singleFileFallback())
          : this.installedFallback(modelId);
      if (!fallback) throw error.original;
      return await this.generateOn(fallback, prompt, options);
    }
  }

  /** Starts fetching a model with nobody waiting on it, when the engine here can run it. */
  private fetchForLater(modelId: string): void {
    const features = this.sdFeatures;
    if (!features || this.downloads.has(modelId)) return;
    try {
      assertEngineSupports(this.definition(modelId), features);
    } catch {
      return;
    }
    // A failure shows in the model's state, and the next picture tries again from the partial files.
    void this.ensureImageModel(modelId).catch(() => undefined);
  }

  private async generateOn(modelId: string, prompt: string, options: ImageGenerationOptions): Promise<GeneratedImage> {
    this.busyModelIds.set(modelId, (this.busyModelIds.get(modelId) ?? 0) + 1);
    try {
      return await this.generateWithModel(modelId, prompt, options);
    } finally {
      const left = (this.busyModelIds.get(modelId) ?? 1) - 1;
      if (left > 0) this.busyModelIds.set(modelId, left);
      else this.busyModelIds.delete(modelId);
    }
  }

  /** True for a model stored as one checkpoint file, which any supported engine can run. */
  private isSingleFile(id: string): boolean {
    return this.catalog.find((model) => model.id === id)?.files.some((file) => file.role === "checkpoint") === true;
  }

  /** The best single-file model that fits this computer, installed or not. */
  private singleFileFallback(): string | null {
    const order = [...AUTO_PICK_ORDER, ...this.catalog.filter((model) => !model.custom).map((model) => model.id)];
    return order.find((id) => this.isSingleFile(id) && this.fitsThisComputer(id)) ?? null;
  }

  /** The best installed model that fits this computer, other than `skip`. */
  private installedFallback(skip: string, singleFileOnly = false): string | null {
    const order = [...AUTO_PICK_ORDER, ...this.catalog.filter((model) => !model.custom).map((model) => model.id)];
    for (const id of order) {
      if (id === skip || this.states.get(id)?.status !== "installed" || !this.fitsThisComputer(id)) continue;
      if (singleFileOnly && !this.isSingleFile(id)) continue;
      return id;
    }
    return null;
  }

  private async generateWithModel(
    modelId: string,
    prompt: string,
    options: ImageGenerationOptions,
  ): Promise<GeneratedImage> {
    const { signal } = options;
    const definition = this.definition(modelId);
    const modelName = definition.displayName;
    const status = (stage: "preparing_engine" | "downloading_model" | "generating", detail: string, progress?: number) => {
      try {
        options.onStatus?.({ stage, modelName, detail, ...(progress === undefined ? {} : { progress }) });
      } catch {
        // a status listener's bug must not break generation
      }
    };

    status("preparing_engine", "Getting the image engine ready", 0);
    // The engine install is shared and keeps going for the next request; Stop only releases this one.
    const binary = await waitUnlessAborted(
      this.ensureSdBinary((progress, detail) => status("preparing_engine", detail, progress)),
      signal,
    );
    const features = this.sdFeatures ?? (await probeSdBinary(binary));
    if (!features) throw new Error("The image engine couldn't start.");
    // Before any download, so an old engine does not cost the owner gigabytes for nothing.
    try {
      assertEngineSupports(definition, features);
    } catch (error) {
      throw new ModelUnavailableError(error, true);
    }
    if (signal?.aborted) throw abortError();

    let modelPath = this.states.get(modelId)?.status === "installed" ? this.states.get(modelId)?.localPath ?? null : null;
    if (!modelPath) {
      status("downloading_model", `Downloading ${modelName} (one time, ${formatBytes(definition.sizeBytes)})`, 0);
      try {
        modelPath = await this.ensureImageModel(
          modelId,
          (progress, detail) => status("downloading_model", detail, progress),
          signal,
        );
      } catch (error) {
        if (isAbortError(error) || signal?.aborted) throw error;
        throw new ModelUnavailableError(error);
      }
    }
    if (signal?.aborted) throw abortError();

    if (this.llamaRuntime && !this.chatCanStayLoaded(definition)) {
      status("preparing_engine", "Making room in memory", 1);
      await this.llamaRuntime.stop().catch(() => undefined);
      if (signal?.aborted) throw abortError();
    }

    const width = clampDimension(options.width ?? definition.defaultWidth);
    const height = clampDimension(options.height ?? definition.defaultHeight);
    const imageId = randomUUID();
    const outputPath = path.join(this.paths.imagesDir, `${imageId}.png`);
    await mkdir(this.paths.imagesDir, { recursive: true });
    if (signal?.aborted) throw abortError();

    const args = buildSdArgs(definition, this.paths.imageModelsDir, features, { prompt, outputPath, width, height });

    status("generating", "Starting to paint", 0);
    const startedAt = Date.now();
    this.inFlightImageIds.add(imageId);
    try {
      await this.runSdCli(binary, args, definition, signal, (progress, detail) => status("generating", detail, progress));
      if (!(await isPng(outputPath))) {
        throw new Error("The image engine finished without producing a picture.");
      }
    } catch (error) {
      await rm(outputPath, { force: true }).catch(() => undefined);
      throw error;
    } finally {
      this.inFlightImageIds.delete(imageId);
    }
    // Synchronous with the removal above, so cleanup never sees the image unprotected.
    this.heldImageIds.add(imageId);

    const now = Date.now();
    const state = this.states.get(modelId);
    if (state) state.lastUsedAt = now;
    this.storageManager?.recordModelUsed(modelId);
    status("generating", "Done", 1);
    return {
      id: imageId,
      prompt,
      modelId,
      modelName,
      width,
      height,
      url: `/api/images/${imageId}`,
      createdAt: now,
      durationMs: now - startedAt,
    };
  }

  private async runSdCli(
    binary: string,
    args: string[],
    definition: ImageModelDefinition,
    signal: AbortSignal | undefined,
    onProgress: ProgressFn,
  ): Promise<void> {
    await this.openLog();
    if (signal?.aborted) throw abortError();
    this.installExitHook();
    this.writeLog(`\n[${new Date().toISOString()}] sd-cli ${definition.id}\n`);

    await new Promise<void>((resolve, reject) => {
      // argv array, never a shell: the prompt is user text.
      const child = spawn(binary, args, {
        cwd: path.dirname(binary),
        env: sdEnv(binary),
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      const generation: ActiveGeneration = { child };
      this.generations.add(generation);
      let tail = "";
      let buffer = "";
      let lastProgress = -1;
      let lastReport = 0;
      let settled = false;
      let killTimer: NodeJS.Timeout | undefined;
      let aborted = false;
      let decodeAnnounced = false;
      let loadAnnounced = false;

      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        signal?.removeEventListener("abort", onAbort);
        this.generations.delete(generation);
        if (error) reject(error);
        else resolve();
      };
      // Settle only once the process is gone, so the caller's cleanup of the
      // partial PNG can't race a final write.
      const onAbort = () => {
        aborted = true;
        child.kill("SIGTERM");
        killTimer = setTimeout(() => child.kill("SIGKILL"), 3000);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) onAbort();

      const handle = (chunk: Buffer) => {
        const text = chunk.toString("utf8");
        this.writeLog(text);
        tail = (tail + text).slice(-4000);
        buffer += text;
        const lines = buffer.split(/\r|\n/);
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          // Tensor-loading bars look the same but end in GB/s or MB/s; only
          // sampling bars end in it/s or s/it.
          const step = /(\d+)\s*\/\s*(\d+)\s*-\s*[\d.]+\s*(?:it\/s|s\/it)/.exec(line);
          if (step) {
            const done = Number(step[1]);
            const total = Number(step[2]);
            if (total > 0 && done <= total) {
              const progress = 0.1 + (done / total) * 0.8;
              const now = Date.now();
              if (progress > lastProgress && (now - lastReport >= PROGRESS_THROTTLE_MS || done === total)) {
                lastProgress = progress;
                lastReport = now;
                onProgress(progress, `Painting, step ${done} of ${total}`);
              }
            }
            continue;
          }
          if (!loadAnnounced && /loading\s+\d+\/\d+\s+tensors|loading tensors from/i.test(line)) {
            loadAnnounced = true;
            onProgress(0.05, `Loading ${definition.displayName}`);
          }
          if (!decodeAnnounced && /sampling completed|computing vae decode|decode_first_stage/i.test(line)) {
            decodeAnnounced = true;
            onProgress(0.94, "Adding the finishing touches");
          }
        }
      };
      child.stdout?.on("data", handle);
      child.stderr?.on("data", handle);
      child.on("error", (error) => finish(new Error(`The image engine couldn't start: ${error.message}`)));
      child.on("close", (code, killed) => {
        if (settled) return;
        if (aborted) return finish(abortError());
        if (code === 0) return finish();
        const reason = lastLines(tail.replace(/\x1b\[[0-9;]*m/g, ""));
        finish(
          new Error(
            /out of memory|failed to allocate|bad_alloc/i.test(reason)
              ? "Not enough memory to create this image. Close some apps and try again."
              : `The image engine stopped (${killed ?? code}). ${reason}`.trim(),
          ),
        );
      });
    });
  }

  /* ------------------------------ images on disk ------------------------- */

  /** Path of a generated image, or null for a malformed id or a missing file. */
  getImagePath(imageId: string): string | null {
    if (typeof imageId !== "string" || !IMAGE_ID_PATTERN.test(imageId)) return null;
    const dir = path.resolve(this.paths.imagesDir);
    const target = path.resolve(dir, `${imageId}.png`);
    if (path.dirname(target) !== dir) return null;
    return existsSync(target) ? target : null;
  }

  async deleteImageFile(imageId: string): Promise<void> {
    if (typeof imageId !== "string" || !IMAGE_ID_PATTERN.test(imageId)) return;
    if (this.inFlightImageIds.has(imageId)) return;
    this.heldImageIds.delete(imageId);
    const dir = path.resolve(this.paths.imagesDir);
    const target = path.resolve(dir, `${imageId}.png`);
    if (path.dirname(target) !== dir) return;
    await rm(target, { force: true });
  }

  /** Kills running generations and stops downloads (their `.part` files are kept). */
  async stop(): Promise<void> {
    for (const download of this.downloads.values()) download.controller.abort();
    const exits: Promise<void>[] = [];
    for (const { child } of this.generations) {
      if (child.exitCode !== null || child.signalCode !== null) continue;
      exits.push(
        new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            child.kill("SIGKILL");
            resolve();
          }, 3000);
          child.once("close", () => {
            clearTimeout(timer);
            resolve();
          });
          child.kill("SIGTERM");
        }),
      );
    }
    await Promise.all([...exits, ...[...this.downloads.values()].map((d) => d.promise.catch(() => undefined))]);
    this.generations.clear();
    if (this.emitTimer) {
      clearTimeout(this.emitTimer);
      this.emitTimer = null;
    }
    const stream = this.logStream;
    this.logStream = null;
    stream?.end();
  }

  private installExitHook(): void {
    if (this.exitHookInstalled) return;
    this.exitHookInstalled = true;
    process.once("exit", () => {
      for (const { child } of this.generations) {
        if (child.exitCode === null) child.kill("SIGKILL");
      }
    });
  }

  private async openLog(): Promise<void> {
    if (this.logStream && !this.logStream.destroyed && !this.logStream.writableEnded) return;
    this.logStream = null;
    try {
      await mkdir(this.paths.logsDir, { recursive: true });
      const logPath = path.join(this.paths.logsDir, "sd-cli.log");
      const size = await stat(logPath).then((info) => info.size, () => 0);
      if (size > LOG_ROTATE_BYTES) await rename(logPath, `${logPath}.1`).catch(() => undefined);
      const stream = createWriteStream(logPath, { flags: "a" });
      stream.on("error", () => {
        stream.destroy();
        if (this.logStream === stream) this.logStream = null;
      });
      this.logStream = stream;
    } catch {
      this.logStream = null;
    }
  }

  private writeLog(text: string): void {
    const stream = this.logStream;
    if (stream && !stream.destroyed && !stream.writableEnded) stream.write(text);
  }
}

/** sd.cpp wants multiples of 64; keep sizes in a range turbo models handle well. */
/** Throws when the engine lacks a flag the model needs. */
function assertEngineSupports(definition: ImageModelDefinition, features: SdFeatures): void {
  const roles = new Set(definition.files.map((file) => file.role));
  if (definition.sigmas && !features.customSigmas) throw new Error(`This image engine lacks the noise schedule required by ${definition.displayName}.`);
  if (roles.has("checkpoint")) return;
  if (!features.diffusionModel || (roles.has("text_encoder") && !features.llm)) {
    throw new Error(`This image engine is too old for ${definition.displayName}.`);
  }
}

/** The sd-cli argument list for one picture. An argv array, never a shell string. */
export function buildSdArgs(
  definition: ImageModelDefinition,
  modelsDir: string,
  features: SdFeatures,
  run: { prompt: string; outputPath: string; width: number; height: number },
): string[] {
  assertEngineSupports(definition, features);
  const fileFor = (role: ImageModelFileRole) => {
    const file = definition.files.find((candidate) => candidate.role === role);
    return file ? path.join(modelsDir, file.localName) : null;
  };
  const args: string[] = [];
  const checkpoint = fileFor("checkpoint");
  if (checkpoint) {
    args.push("-m", checkpoint);
  } else {
    args.push("--diffusion-model", fileFor("diffusion")!);
    const textEncoder = fileFor("text_encoder");
    if (textEncoder) args.push("--llm", textEncoder);
    const vae = fileFor("vae");
    if (vae) args.push("--vae", vae);
  }
  args.push(
    "-p", run.prompt,
    "-o", run.outputPath,
    "-W", String(run.width),
    "-H", String(run.height),
    features.stepsFlag, String(definition.steps),
    "--cfg-scale", String(definition.cfgScale),
  );
  // The engine's own default sampler differs by model family, so name it.
  const sampler = definition.sampler ?? (features.eulerA ? "euler_a" : null);
  if (features.samplingMethod && sampler) args.push("--sampling-method", sampler);
  if (definition.sigmas) {
    args.push("--sigmas", definition.sigmas.join(","));
    if (features.diffusionFlashAttention) args.push("--diffusion-fa");
  }
  if (definition.flowShift !== undefined) args.push("--flow-shift", String(definition.flowShift));
  // sd-cli defaults to seed 42, which would give the same picture for the same prompt.
  if (features.seed) args.push("-s", "-1");
  return args;
}

function clampDimension(value: number): number {
  const n = Number.isFinite(value) ? value : 512;
  return Math.min(1024, Math.max(256, Math.round(n / 64) * 64));
}

async function extractZip(archivePath: string, destination: string): Promise<void> {
  if (process.platform === "win32") {
    await execFileAsync(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "Expand-Archive -LiteralPath $env:CLOUDLESS_ZIP -DestinationPath $env:CLOUDLESS_DEST -Force",
      ],
      {
        timeout: 180_000,
        windowsHide: true,
        env: { ...process.env, CLOUDLESS_ZIP: archivePath, CLOUDLESS_DEST: destination },
      },
    );
    return;
  }
  try {
    await execFileAsync("unzip", ["-o", "-q", archivePath, "-d", destination], { timeout: 180_000 });
  } catch {
    // bsdtar (macOS) reads zip; GNU tar may not, so unzip goes first.
    await execFileAsync("tar", ["-xf", archivePath, "-C", destination], { timeout: 180_000 });
  }
}

async function listFilesDeep(dir: string, depth = 3): Promise<string[]> {
  const out: string[] = [];
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isFile()) out.push(full);
    else if (entry.isDirectory() && depth > 0) out.push(...(await listFilesDeep(full, depth - 1)));
  }
  return out;
}

export async function sha256File(filePath: string, signal?: AbortSignal): Promise<string> {
  const hash = createHash("sha256");
  const stream = createReadStream(filePath);
  const onAbort = () => stream.destroy(abortError("Download stopped"));
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    for await (const chunk of stream) {
      if (signal?.aborted) throw abortError("Download stopped");
      hash.update(chunk as Buffer);
    }
    return hash.digest("hex");
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}
