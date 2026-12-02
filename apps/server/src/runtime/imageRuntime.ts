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
  ImageModelState,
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
const DISK_SAFETY_BYTES = 512 * 1024 ** 2;
const LOG_ROTATE_BYTES = 5 * 1024 ** 2;
/** RAM below this: unload the chat model before generating so the two never compete. */
const SHARED_RAM_LIMIT_GB = 24;
const IMAGE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

/* ------------------------------------------------------------------------ */
/* Catalog                                                                  */
/* ------------------------------------------------------------------------ */

/**
 * Both picture models come under the Stability AI Community License (the `LICENSE.md` in each
 * repository at the pinned revision, checked 2026-12-02). It asks for a copy of the agreement,
 * a notice file and a visible "Powered by Stability AI"; `THIRD_PARTY_NOTICES.md` and
 * `licenses/` carry the first two and the app shows the third.
 */
const STABILITY_COMMUNITY_LICENSE = (repo: string, revision: string) =>
  Object.freeze({
    name: "Stability AI Community License",
    url: `https://huggingface.co/${repo}/blob/${revision}/LICENSE.md`,
    notice: "Powered by Stability AI",
  });

/** Single-file public checkpoints (UNet + VAE + text encoders in one file). Sizes verified live. */
export const IMAGE_MODEL_CATALOG: readonly ImageModelDefinition[] = Object.freeze([
  Object.freeze({
    id: "sd-turbo",
    license: STABILITY_COMMUNITY_LICENSE("stabilityai/sd-turbo", "b261bac6fd2cf515557d5d0707481eafa0485ec2"),
    displayName: "Swift Studio",
    shortName: "Swift",
    tagline: "Fast local illustrations & concepts",
    minRamGB: 8,
    sizeBytes: 5_214_561_328,
    hfRepo: "stabilityai/sd-turbo",
    hfFile: "sd_turbo.safetensors",
    hfRevision: "b261bac6fd2cf515557d5d0707481eafa0485ec2",
    sha256: "3f067a1b943cf162f2b8f8588f6cf5824bd5b4c7d1d88d87164b9ca123616549",
    downloadUrl:
      "https://huggingface.co/stabilityai/sd-turbo/resolve/b261bac6fd2cf515557d5d0707481eafa0485ec2/sd_turbo.safetensors",
    steps: 4,
    cfgScale: 1.0,
    defaultWidth: 512,
    defaultHeight: 512,
  }),
  Object.freeze({
    id: "sdxl-turbo",
    license: STABILITY_COMMUNITY_LICENSE("stabilityai/sdxl-turbo", "71153311d3dbb46851df1931d3ca6e939de83304"),
    displayName: "Clear Studio",
    shortName: "Clear",
    tagline: "Crisp, detailed local images in seconds",
    minRamGB: 14,
    sizeBytes: 6_938_081_905,
    hfRepo: "stabilityai/sdxl-turbo",
    hfFile: "sd_xl_turbo_1.0_fp16.safetensors",
    hfRevision: "71153311d3dbb46851df1931d3ca6e939de83304",
    sha256: "e869ac7d6942cb327d68d5ed83a40447aadf20e0c3358d98b2cc9e270db0da26",
    downloadUrl:
      "https://huggingface.co/stabilityai/sdxl-turbo/resolve/71153311d3dbb46851df1931d3ca6e939de83304/sd_xl_turbo_1.0_fp16.safetensors",
    steps: 4,
    cfgScale: 1.0,
    defaultWidth: 768,
    defaultHeight: 768,
  }),
]);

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

interface SdFeatures {
  samplingMethod: boolean;
  eulerA: boolean;
  seed: boolean;
  stepsFlag: string;
}

/** Runs `--help` once. Null when the binary is not stable-diffusion.cpp or cannot start. */
async function probeSdBinary(binary: string): Promise<SdFeatures | null> {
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
    samplingMethod: has("--sampling-method"),
    eulerA: /euler_a/.test(text),
    seed: has("--seed") || has("-s"),
    stepsFlag: has("--steps") ? "--steps" : has("--sample-steps") ? "--sample-steps" : "--steps",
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

interface ActiveDownload {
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

  private sdBinary: string | null = null;
  private sdFeatures: SdFeatures | null = null;
  private sdProgress = 0;
  private ensureSdPromise: Promise<string> | null = null;
  private initPromise: Promise<void> | null = null;
  private initialized = false;
  private generationChain: Promise<void> = Promise.resolve();
  private lastEmit = 0;
  private emitTimer: NodeJS.Timeout | null = null;
  private exitHookInstalled = false;
  private logStream: WriteStream | null = null;

  constructor(
    private readonly paths: CloudlessPaths,
    private readonly hardware: HardwareProfile,
    deps?: { llamaRuntime?: ILlamaRuntime; storageManager?: IStorageManager },
  ) {
    super();
    this.llamaRuntime = deps?.llamaRuntime ?? null;
    this.storageManager = deps?.storageManager ?? null;
    for (const definition of IMAGE_MODEL_CATALOG) {
      this.states.set(definition.id, {
        definition,
        recommended: false,
        status: "not_installed",
        downloadedBytes: 0,
        totalBytes: definition.sizeBytes,
        progress: 0,
        speedBytesPerSec: 0,
        etaSeconds: null,
        error: null,
        localPath: null,
        lastUsedAt: null,
      });
    }
    this.markRecommended(0);
  }

  /** StorageManager also takes this runtime, so one side is wired after construction. */
  setStorageManager(storageManager: IStorageManager | null): void {
    this.storageManager = storageManager;
  }

  private finalPath(definition: ImageModelDefinition): string {
    return path.join(this.paths.imageModelsDir, definition.hfFile);
  }

  private partPath(definition: ImageModelDefinition): string {
    return `${this.finalPath(definition)}.part`;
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
    let bytesOnDisk = 0;
    for (const state of this.states.values()) {
      const { definition } = state;
      if (this.downloads.has(definition.id)) {
        bytesOnDisk += state.downloadedBytes;
        continue;
      }
      const finalPath = this.finalPath(definition);
      const partPath = this.partPath(definition);
      const finalBytes = present.has(definition.hfFile) ? await fileSize(finalPath) : 0;
      let partBytes = present.has(`${definition.hfFile}.part`) ? await fileSize(partPath) : 0;

      if (finalBytes === definition.sizeBytes && (await verifySafetensorsHeader(finalPath))) {
        bytesOnDisk += finalBytes;
        Object.assign(state, {
          status: "installed",
          downloadedBytes: finalBytes,
          totalBytes: finalBytes,
          progress: 1,
          speedBytesPerSec: 0,
          etaSeconds: null,
          error: null,
          localPath: finalPath,
        } satisfies Partial<ImageModelState>);
        continue;
      }
      if (finalBytes > 0) await rm(finalPath, { force: true });
      if (partBytes > 0 && (partBytes > definition.sizeBytes || !(await looksLikeSafetensorsPrefix(partPath)))) {
        await rm(partPath, { force: true });
        partBytes = 0;
      }
      bytesOnDisk += partBytes;
      Object.assign(state, {
        status: "not_installed",
        downloadedBytes: partBytes,
        totalBytes: definition.sizeBytes,
        progress: partialProgress(partBytes, definition.sizeBytes),
        speedBytesPerSec: 0,
        etaSeconds: null,
        error: null,
        localPath: null,
      } satisfies Partial<ImageModelState>);
    }
    this.markRecommended(bytesOnDisk);
    this.initialized = true;
    this.emitModels(true);
  }

  private markRecommended(bytesOnDisk: number): void {
    const pick = this.pickRecommended(bytesOnDisk);
    for (const state of this.states.values()) state.recommended = state.definition.id === pick.id;
  }

  private pickRecommended(bytesOnDisk: number): ImageModelDefinition {
    const [swift, clear] = [this.definition("sd-turbo"), this.definition("sdxl-turbo")];
    const clearState = this.states.get(clear.id);
    if (this.hardware.totalMemoryGB >= clear.minRamGB) {
      if (clearState?.status === "installed") return clear;
      // Count what's already on disk as available, so the pick doesn't flip after a download.
      const effectiveFree = this.hardware.freeDiskBytes + bytesOnDisk;
      if (effectiveFree >= clear.sizeBytes + 8 * GB) return clear;
    }
    return swift;
  }

  private definition(modelId: string): ImageModelDefinition {
    const found = IMAGE_MODEL_CATALOG.find((model) => model.id === modelId);
    if (!found) throw new Error(`Unknown image model: ${modelId}`);
    return found;
  }

  getRecommendedModel(): ImageModelDefinition {
    const recommended = [...this.states.values()].find((state) => state.recommended);
    return recommended?.definition ?? this.pickRecommended(0);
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
    return { ...state, lastUsedAt };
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
   * Resolves with the installed model path, downloading (or resuming from the
   * `.part` file) first. Concurrent callers share one download. Aborting
   * `signal` detaches this caller; the transfer stops (keeping the `.part`)
   * once no caller is waiting.
   */
  async ensureImageModel(modelId: string, onProgress?: ProgressFn, signal?: AbortSignal): Promise<string> {
    const state = this.states.get(modelId);
    if (!state) throw new Error(`Unknown image model: ${modelId}`);
    if (!this.initialized) await this.initialize();
    if (state.status === "installed" && state.localPath && (await fileSize(state.localPath)) === state.definition.sizeBytes) {
      return state.localPath;
    }
    if (signal?.aborted) throw abortError();

    let download = this.downloads.get(modelId);
    if (download?.controller.signal.aborted) {
      // The last waiter stopped this transfer and it is still winding down. Joining it would
      // hand this caller a "Download stopped" it never asked for, so wait it out and start over.
      await waitUnlessAborted(download.promise.catch(() => undefined), signal);
      if (signal?.aborted) throw abortError();
      return this.ensureImageModel(modelId, onProgress, signal);
    }
    if (!download) {
      const controller = new AbortController();
      const created: ActiveDownload = { controller, listeners: new Set(), waiters: 0, promise: Promise.resolve("") };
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

  private async runDownload(state: ImageModelState, download: ActiveDownload): Promise<string> {
    const { definition } = state;
    const { signal } = download.controller;
    const partPath = this.partPath(definition);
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
      const remaining = Math.max(0, definition.sizeBytes - (await fileSize(partPath)));
      if (this.storageManager) {
        const space = await this.storageManager.ensureSpaceForDownload(remaining, {
          protectedModelIds: new Set([definition.id]),
          reservationId,
        });
        if (!space.ok) {
          throw new FatalDownloadError(
            space.message ?? `Not enough disk space for ${definition.displayName} (${formatBytes(remaining)}).`,
          );
        }
      }

      let attempt = 0;
      let lastPartBytes = await fileSize(partPath);
      for (;;) {
        if (signal.aborted) throw abortError("Download stopped");
        try {
          const finalPath = await this.downloadOnce(state, signal, report);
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
          if (signal.aborted || isAbortError(error)) throw abortError("Download stopped");
          const partBytes = await fileSize(partPath);
          if (partBytes > lastPartBytes) attempt = 0;
          lastPartBytes = partBytes;
          attempt += 1;
          const diskFull = (error as { code?: string } | null)?.code === "ENOSPC";
          if (error instanceof FatalDownloadError || diskFull || attempt > MAX_NETWORK_RETRIES) {
            throw diskFull ? new FatalDownloadError("ENOSPC") : error;
          }
          this.update(state, { speedBytesPerSec: 0, etaSeconds: null });
          await waitMs(Math.min(1000 * 2 ** (attempt - 1), 15_000), signal).catch(() => undefined);
        }
      }
    } catch (error) {
      const bytes = await fileSize(partPath);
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

  /** One HTTP attempt with Range resume. Resolves with the installed path. */
  private async downloadOnce(state: ImageModelState, signal: AbortSignal, report: ProgressFn): Promise<string> {
    const { definition } = state;
    const partPath = this.partPath(definition);
    const finalPath = this.finalPath(definition);
    const attempt = new AbortController();
    const attemptSignal = AbortSignal.any([signal, attempt.signal]);
    let stallTimer: NodeJS.Timeout | undefined;
    const armStall = () => {
      clearTimeout(stallTimer);
      stallTimer = setTimeout(() => attempt.abort(), STALL_TIMEOUT_MS);
    };

    let totalBytes: number;
    try {
      const reserveFullForRestart = async () => {
        if (!this.storageManager) return;
        const space = await this.storageManager.ensureSpaceForDownload(definition.sizeBytes, {
          protectedModelIds: new Set([definition.id]),
          reservationId: `image:${definition.id}`,
        });
        if (!space.ok) {
          throw new FatalDownloadError(
            space.message ?? `Not enough disk space for ${definition.displayName} (${formatBytes(definition.sizeBytes)}).`,
          );
        }
      };

      armStall();
      let offset = await fileSize(partPath);
      if (offset > definition.sizeBytes) {
        await rm(partPath, { force: true });
        offset = 0;
        await reserveFullForRestart();
      }
      if (offset === definition.sizeBytes) {
        clearTimeout(stallTimer);
        return await this.finalize(state, partPath, finalPath, signal);
      }
      const headers: Record<string, string> = { "User-Agent": USER_AGENT };
      if (offset > 0) headers.Range = `bytes=${offset}-`;
      const response = await fetch(definition.downloadUrl, { headers, redirect: "follow", signal: attemptSignal });

      if (response.status === 416) {
        await response.body?.cancel().catch(() => undefined);
        await rm(partPath, { force: true });
        await reserveFullForRestart();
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
          await reserveFullForRestart();
          throw new Error("Download restarted after a range mismatch");
        }
        totalBytes = range.total ?? offset + Number(response.headers.get("content-length") ?? 0);
      } else {
        const hadPartial = offset > 0;
        if (hadPartial) await truncate(partPath, 0).catch(() => undefined);
        offset = 0;
        totalBytes = Number(response.headers.get("content-length") ?? 0);
        if (hadPartial) {
          try {
            await reserveFullForRestart();
          } catch (error) {
            await response.body.cancel().catch(() => undefined);
            throw error;
          }
        }
      }
      if (totalBytes !== definition.sizeBytes) {
        await response.body.cancel().catch(() => undefined);
        throw new FatalDownloadError(
          `The download server offered a file of an unexpected size (${formatBytes(totalBytes)}).`,
        );
      }

      const freeBytes = await getFreeDiskBytes(this.paths.imageModelsDir);
      const remaining = totalBytes - offset;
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
      const total = totalBytes;
      this.update(state, {
        status: "downloading",
        downloadedBytes: downloaded,
        totalBytes: total,
        progress: partialProgress(downloaded, total),
        error: null,
      });
      let lastReport = 0;
      const counter = new Transform({
        transform: (chunk: Buffer, _encoding, callback) => {
          armStall();
          downloaded += chunk.length;
          windowBytes += chunk.length;
          const now = Date.now();
          const elapsed = now - windowStart;
          if (elapsed >= 500) {
            const instant = (windowBytes * 1000) / elapsed;
            speed = speed === 0 ? instant : speed * 0.7 + instant * 0.3;
            windowStart = now;
            windowBytes = 0;
            this.storageManager?.reserveDownloadBytes?.(`image:${definition.id}`, Math.max(0, total - downloaded));
          }
          const progress = partialProgress(downloaded, total);
          this.update(
            state,
            {
              downloadedBytes: downloaded,
              progress,
              speedBytesPerSec: Math.round(speed),
              etaSeconds: speed > 0 ? Math.max(0, Math.round((total - downloaded) / speed)) : null,
            },
            true,
          );
          if (now - lastReport >= PROGRESS_THROTTLE_MS) {
            lastReport = now;
            report(progress, `Downloading ${definition.displayName} (${formatBytes(downloaded)} of ${formatBytes(total)})`);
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
    return this.finalize(state, partPath, finalPath, signal);
  }

  private async finalize(
    state: ImageModelState,
    partPath: string,
    finalPath: string,
    signal: AbortSignal,
  ): Promise<string> {
    const size = await fileSize(partPath);
    this.update(state, { status: "verifying", downloadedBytes: size, progress: 1, speedBytesPerSec: 0, etaSeconds: null });
    if (size !== state.definition.sizeBytes || !(await verifySafetensorsHeader(partPath))) {
      await rm(partPath, { force: true });
      throw new FatalDownloadError("The downloaded file isn't a valid image model. Please try again.");
    }
    if (state.definition.sha256) {
      const actual = await sha256File(partPath, signal);
      if (actual !== state.definition.sha256.toLowerCase()) {
        await rm(partPath, { force: true });
        throw new FatalDownloadError("The downloaded image model failed its integrity check (SHA-256 mismatch). Please try again.");
      }
    }
    if (signal.aborted) throw abortError("Download stopped");
    await rename(partPath, finalPath);
    return finalPath;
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
    for (const target of [this.finalPath(state.definition), this.partPath(state.definition)]) {
      if (path.resolve(target).startsWith(dir)) await rm(target, { force: true });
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
    this.ensureSdPromise ??= this.doEnsureSdBinary(onProgress).finally(() => {
      this.ensureSdPromise = null;
    });
    return this.ensureSdPromise;
  }

  private async detectSdBinary(): Promise<string | null> {
    const candidates: string[] = [];
    const fromEnv = process.env.CLOUDLESS_SD_CLI_PATH?.trim();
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

  private async downloadEngine(
    url: string,
    destination: string,
    onProgress: (fraction: number) => void,
    expectedSha256: string,
  ): Promise<void> {
    if (!/^[a-f0-9]{64}$/.test(expectedSha256)) throw new SdVerificationError();
    const response = await fetch(url, {
      headers: { "User-Agent": USER_AGENT },
      redirect: "follow",
      signal: AbortSignal.timeout(15 * 60 * 1000),
    });
    if (!response.ok || !response.body) throw new Error(`Engine download failed (${response.status})`);
    const total = Number(response.headers.get("content-length") ?? 0);
    let received = 0;
    let lastReport = 0;
    const hash = createHash("sha256");
    const body = Readable.fromWeb(response.body as unknown as WebReadableStream<Uint8Array>);
    body.on("data", (chunk: Buffer) => {
      hash.update(chunk);
      received += chunk.length;
      const now = Date.now();
      if (total > 0 && now - lastReport > PROGRESS_THROTTLE_MS) {
        lastReport = now;
        onProgress(Math.min(received / total, 1));
      }
    });
    try {
      await pipeline(body, createWriteStream(destination));
      if (total > 0 && received !== total) throw new Error("The image engine download was cut short.");
      if (hash.digest("hex") !== expectedSha256) throw new SdVerificationError();
    } catch (error) {
      await rm(destination, { force: true });
      throw error;
    }
    onProgress(1);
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

  private pickModelId(requested?: string): string {
    if (requested && this.states.has(requested)) return requested;
    const recommended = this.getRecommendedModel();
    if (this.states.get(recommended.id)?.status === "installed") return recommended.id;
    // Prefer any installed model over a multi-gigabyte download.
    const installed = [...this.states.values()].find((state) => state.status === "installed");
    return installed?.definition.id ?? recommended.id;
  }

  private async runGeneration(options: ImageGenerationOptions): Promise<GeneratedImage> {
    const { signal } = options;
    if (signal?.aborted) throw abortError();
    const prompt = options.prompt.trim();
    if (!prompt) throw new Error("Describe the image you'd like to create.");
    if (!this.initialized) await this.initialize();

    const modelId = this.pickModelId(options.modelId);
    this.busyModelIds.set(modelId, (this.busyModelIds.get(modelId) ?? 0) + 1);
    try {
      return await this.generateWithModel(modelId, prompt, options);
    } finally {
      const left = (this.busyModelIds.get(modelId) ?? 1) - 1;
      if (left > 0) this.busyModelIds.set(modelId, left);
      else this.busyModelIds.delete(modelId);
    }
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
    if (signal?.aborted) throw abortError();

    let modelPath = this.states.get(modelId)?.status === "installed" ? this.states.get(modelId)?.localPath ?? null : null;
    if (!modelPath) {
      status("downloading_model", `Downloading ${modelName} (one time, ${formatBytes(definition.sizeBytes)})`, 0);
      modelPath = await this.ensureImageModel(
        modelId,
        (progress, detail) => status("downloading_model", detail, progress),
        signal,
      );
    }
    if (signal?.aborted) throw abortError();

    if (this.llamaRuntime && this.hardware.totalMemoryGB < SHARED_RAM_LIMIT_GB) {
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

    const args = [
      "-m", modelPath,
      "-p", prompt,
      "-o", outputPath,
      "-W", String(width),
      "-H", String(height),
      features.stepsFlag, String(definition.steps),
      "--cfg-scale", String(definition.cfgScale),
    ];
    if (features.samplingMethod && features.eulerA) args.push("--sampling-method", "euler_a");
    // sd-cli defaults to seed 42, which would give the same picture for the same prompt.
    if (features.seed) args.push("-s", "-1");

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

async function sha256File(filePath: string, signal?: AbortSignal): Promise<string> {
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
