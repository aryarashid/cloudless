import type { ChatAttachment } from "@cloudless/shared";

import { api, resolveApiUrl } from "./api";
import { errorMessage } from "./utils";

/** Most files one message can carry, and the largest each may be. The server enforces the same limits. */
export const MAX_ATTACHMENTS = 5;
export const MAX_ATTACHMENT_BYTES = 250_000;
/** A picture the model looks at. Sent whole, so it is kept small. */
export const MAX_IMAGE_BYTES = 2_000_000;
/** Raw screenshot cap before client-side downscaling tries to fit it under MAX_IMAGE_BYTES. */
const MAX_RAW_IMAGE_BYTES = 15_000_000;
const MAX_DOWNSCALED_EDGE = 1600;
/** The largest picture that is opened at all, to be shrunk. Checked from its header, before any pixel is decoded. */
export const MAX_DECODE_EDGE = 8192;
export const MAX_DECODE_PIXELS = 36_000_000;
/** The largest picture that is sent on as it is. */
export const MAX_KEPT_EDGE = 4096;
export const MAX_KEPT_PIXELS = 16_000_000;
/** All the pictures on one message together. The server accepts up to 8 MiB of them per message. */
export const MAX_IMAGE_TOTAL_BYTES = 8_000_000;
/** A PDF, Word or Excel file. Only the text read out of it is sent on. */
export const MAX_DOCUMENT_BYTES = 10_000_000;
/** Pasted text at or above this length becomes a clean file chip so long logs do not flood the composer. */
export const LARGE_PASTE_CHARS = 8_000;

/** Text, code and documents. Every model reads these, so they are always offered. */
const READABLE_ACCEPT = [
  "text/*",
  ".pdf,.docx,.xlsx",
  ".txt,.md,.markdown,.csv,.tsv,.json,.jsonl,.js,.mjs,.cjs,.ts,.tsx,.jsx,.py,.rb,.php,.java,.kt",
  ".c,.h,.cpp,.hpp,.cs,.go,.rs,.swift,.html,.htm,.css,.scss,.sql,.yml,.yaml,.toml,.ini,.env,.xml",
  ".svg,.log,.sh,.bash,.zsh,.ps1,.bat,.lua,.r,.dart,.vue,.svelte,.tex,.diff,.patch,.gradle,.conf",
];
const PICTURE_ACCEPT = ["image/png,image/jpeg,image/webp", ".png,.jpg,.jpeg,.webp"];
const READABLE_EXTENSIONS = new Set(READABLE_ACCEPT.flatMap((entry) => entry.split(",")).filter((entry) => entry.startsWith(".")));

/** Offered in the file picker. Other plain-text files still work when dropped or chosen. */
export const ATTACHMENT_ACCEPT = [...READABLE_ACCEPT, ...PICTURE_ACCEPT].join(",");

/** The file picker's list. Pictures are offered only when the model in use can look at them. */
export function attachmentAccept(visionAvailable: boolean): string {
  return visionAvailable ? ATTACHMENT_ACCEPT : READABLE_ACCEPT.join(",");
}

/** Said when a picture is chosen, dropped or pasted and the model in use cannot look at it. */
export const VISION_UNAVAILABLE_NOTICE =
  "Local models here read text, code, PDF, Word, and Excel files. Image vision isn't supported by the active model yet.";

/** Types that are never text, turned away before the file is read. */
const BINARY_TYPE = /^(image\/(?!svg)|audio\/|video\/|font\/|application\/(pdf|zip|gzip|x-|vnd\.|octet-stream|msword))/i;
const TEXT_TYPE = /^(text\/|application\/(json|xml|javascript|typescript|x-sh|x-yaml|yaml|toml|sql|x-httpd-php))/i;

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 KB";
  if (bytes < 1024) return `${bytes} B`;
  const kilobytes = bytes / 1024;
  if (kilobytes < 1024) return `${kilobytes < 10 ? kilobytes.toFixed(1) : Math.round(kilobytes)} KB`;
  return `${(kilobytes / 1024).toFixed(1)} MB`;
}

/** Text decoded from a binary file is full of empty bytes and characters that could not be read. */
function looksBinary(text: string): boolean {
  const sample = text.slice(0, 8000);
  if (sample.includes("\u0000")) return true;
  let unreadable = 0;
  for (const character of sample) if (character === "�") unreadable += 1;
  return unreadable > Math.max(8, sample.length * 0.02);
}

/**
 * Bytes that are not UTF-8 but read as Western text saved the old way (Windows-1252), such as a CSV
 * from Excel on Windows: no control bytes, mostly plain letters, and accented letters that stand
 * alone among them. Binary data, damaged UTF-8 and text in other old encodings (Cyrillic, Greek,
 * Chinese, Japanese) do not pass, and are judged as they always were.
 */
function looksWindows1252(bytes: Uint8Array): boolean {
  let plain = 0;
  let high = 0;
  let single = 0;
  let joined = 0;
  let run = 0;
  for (let index = 0; index <= bytes.length; index += 1) {
    // One step past the end, a plain byte closes the last run.
    const byte = bytes[index] ?? 0x20;
    if (byte >= 0x80) {
      // The five bytes Windows-1252 gives no character to.
      if (byte === 0x81 || byte === 0x8d || byte === 0x8f || byte === 0x90 || byte === 0x9d) return false;
      high += 1;
      run += 1;
      continue;
    }
    // Control bytes other than tab, line feed, form feed and carriage return.
    if (byte === 0x7f || (byte < 0x20 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0c && byte !== 0x0d)) return false;
    if ((byte >= 0x41 && byte <= 0x5a) || (byte >= 0x61 && byte <= 0x7a)) plain += 1;
    if (run === 1) single += 1;
    else if (run > 1) joined += 1;
    run = 0;
  }
  return single > joined && plain >= high * 2;
}

/** UTF-16 text, told by the byte order mark it starts with. Null for anything else. */
function utf16Encoding(bytes: Uint8Array): "utf-16le" | "utf-16be" | null {
  // An even length: two bytes to each piece of a character.
  if (bytes.length < 2 || bytes.length % 2 !== 0) return null;
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return "utf-16le";
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return "utf-16be";
  return null;
}

// ─────────────────────────────── Images and documents ───────────────────────────────

type ImageMime = "image/png" | "image/jpeg" | "image/webp";

const IMAGE_EXTENSION = /\.(png|jpe?g|webp)$/i;
const DOCUMENT_EXTENSION = /\.(pdf|docx|xlsx)$/i;
const DOCUMENT_TYPE =
  /^application\/(pdf|vnd\.openxmlformats-officedocument\.(wordprocessingml\.document|spreadsheetml\.sheet))$/i;
const DOCUMENT_MIME: Record<string, string> = {
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
};

/** A PDF, Word or Excel file. The app reads the text out of it before it can be attached. */
export function isDocumentFile(file: { name: string; type: string }): boolean {
  return DOCUMENT_TYPE.test(file.type) || DOCUMENT_EXTENSION.test(file.name);
}

/** A picture attached for the model to look at, as opposed to a file it reads as text. */
export function isImageAttachment(file: ChatAttachment): boolean {
  return file.kind === "image" && typeof file.dataUrl === "string" && file.dataUrl.startsWith("data:image/");
}

/**
 * Where to show a sent picture from. A picture just attached carries its own pixels. One read back
 * from a saved conversation points at the copy this app keeps. Null when there is nothing to show.
 */
export function attachmentPictureSrc(file: ChatAttachment): string | null {
  if (file.kind !== "image") return null;
  if (typeof file.dataUrl === "string" && file.dataUrl.startsWith("data:image/")) return file.dataUrl;
  // Only this app's own picture store, never an address from somewhere else.
  if (typeof file.imageUrl === "string" && /^\/api\/images\/[\w.-]+(\?[\w.=&-]*)?$/.test(file.imageUrl)) {
    return resolveApiUrl(file.imageUrl);
  }
  return null;
}

/** The picture's real format, read from its first bytes. A file's name and type can both be wrong. */
export function sniffImageType(bytes: Uint8Array): ImageMime | null {
  const starts = (signature: readonly number[], offset = 0) =>
    signature.every((byte, index) => bytes[offset + index] === byte);
  if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (starts([0xff, 0xd8, 0xff])) return "image/jpeg";
  if (starts([0x52, 0x49, 0x46, 0x46]) && starts([0x57, 0x45, 0x42, 0x50], 8)) return "image/webp";
  return null;
}

export interface ImageDimensions {
  width: number;
  height: number;
}

/**
 * A picture's width and height, read from its header without decoding a single pixel. A tiny file
 * can claim to be enormous, and opening one of those would exhaust memory, so this is asked first.
 * Null for a header that is cut short, damaged or not one of the three formats.
 */
export function readImageDimensions(bytes: Uint8Array): ImageDimensions | null {
  const type = sniffImageType(bytes);
  const size =
    type === "image/png"
      ? pngDimensions(bytes)
      : type === "image/jpeg"
        ? jpegDimensions(bytes)
        : type === "image/webp"
          ? webpDimensions(bytes)
          : null;
  if (!size || !Number.isInteger(size.width) || !Number.isInteger(size.height)) return null;
  return size.width > 0 && size.height > 0 ? size : null;
}

const tagAt = (bytes: Uint8Array, offset: number, tag: string) =>
  [...tag].every((character, index) => bytes[offset + index] === character.charCodeAt(0));
const uint16be = (bytes: Uint8Array, offset: number) => ((bytes[offset] ?? 0) << 8) | (bytes[offset + 1] ?? 0);
const uint16le = (bytes: Uint8Array, offset: number) => (bytes[offset] ?? 0) | ((bytes[offset + 1] ?? 0) << 8);
const uint24le = (bytes: Uint8Array, offset: number) => uint16le(bytes, offset) | ((bytes[offset + 2] ?? 0) << 16);
// Multiplied, not shifted, so a value past two billion stays positive.
const uint32be = (bytes: Uint8Array, offset: number) => uint16be(bytes, offset) * 0x10000 + uint16be(bytes, offset + 2);

/** PNG: the first chunk is always IHDR, thirteen bytes that open with the width and the height. */
function pngDimensions(bytes: Uint8Array): ImageDimensions | null {
  if (bytes.length < 24 || uint32be(bytes, 8) !== 13 || !tagAt(bytes, 12, "IHDR")) return null;
  return { width: uint32be(bytes, 16), height: uint32be(bytes, 20) };
}

/** JPEG: a run of labelled segments. The frame header holds the size, and may sit after long notes. */
function jpegDimensions(bytes: Uint8Array): ImageDimensions | null {
  let offset = 2;
  while (offset + 1 < bytes.length) {
    if (bytes[offset] !== 0xff) return null;
    // Any number of fill bytes may come before a marker.
    while (bytes[offset + 1] === 0xff) offset += 1;
    const marker = bytes[offset + 1];
    if (marker === undefined) return null;
    offset += 2;
    // Markers that stand alone, with no length after them.
    if (marker === 0x01 || marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    // The picture data or the end arrived before any frame header.
    if (marker === 0xd9 || marker === 0xda) return null;
    if (offset + 2 > bytes.length) return null;
    const length = uint16be(bytes, offset);
    if (length < 2) return null;
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      // Baseline, extended and progressive are the kinds a browser shows. The rest are turned away.
      if (marker > 0xc2 || length < 8 || offset + 7 > bytes.length) return null;
      return { width: uint16be(bytes, offset + 5), height: uint16be(bytes, offset + 3) };
    }
    offset += length;
  }
  return null;
}

/** WebP: one of three first chunks, each keeping the size in a different place. */
function webpDimensions(bytes: Uint8Array): ImageDimensions | null {
  if (tagAt(bytes, 12, "VP8 ")) {
    // A key frame: its start code, then width and height in fourteen bits each.
    if (bytes.length < 30 || ((bytes[20] ?? 1) & 1) !== 0) return null;
    if (bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) return null;
    return { width: uint16le(bytes, 26) & 0x3fff, height: uint16le(bytes, 28) & 0x3fff };
  }
  if (tagAt(bytes, 12, "VP8L")) {
    if (bytes.length < 25 || bytes[20] !== 0x2f) return null;
    const [b0 = 0, b1 = 0, b2 = 0, b3 = 0] = bytes.subarray(21, 25);
    // Both are stored one less than they are.
    return {
      width: 1 + (((b1 & 0x3f) << 8) | b0),
      height: 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | (b1 >> 6)),
    };
  }
  if (tagAt(bytes, 12, "VP8X")) {
    if (bytes.length < 30) return null;
    return { width: 1 + uint24le(bytes, 24), height: 1 + uint24le(bytes, 27) };
  }
  return null;
}

const exceeds = ({ width, height }: ImageDimensions, edge: number, pixels: number) =>
  width > edge || height > edge || width * height > pixels;

/** Shrinks oversized Retina screenshots client-side so they fit within MAX_IMAGE_BYTES. */
async function downscaleOversizedImage(file: Blob): Promise<{ bytes: Uint8Array; mimeType: ImageMime } | null> {
  if (typeof createImageBitmap !== "function" || typeof document === "undefined") return null;
  let bitmap: ImageBitmap | null = null;
  try {
    bitmap = await createImageBitmap(file);
    const longest = Math.max(bitmap.width, bitmap.height);
    const scale = longest > MAX_DOWNSCALED_EDGE ? MAX_DOWNSCALED_EDGE / longest : 1;
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    // A JPEG cannot be see-through. Left unpainted, those areas would come out black.
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(bitmap, 0, 0, width, height);
    for (const quality of [0.86, 0.72]) {
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", quality));
      if (blob && blob.size > 0 && blob.size <= MAX_IMAGE_BYTES) {
        const bytes = new Uint8Array(await blob.arrayBuffer());
        if (sniffImageType(bytes) === "image/jpeg") return { bytes, mimeType: "image/jpeg" };
      }
    }
    return null;
  } catch {
    return null;
  } finally {
    bitmap?.close();
  }
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  // In pieces, because a whole file is too many arguments for one call.
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
}

/** Cuts text to a number of UTF-8 bytes without splitting a character. */
function clampText(text: string, maxBytes: number): { text: string; clipped: boolean } {
  const bytes = new TextEncoder().encode(text);
  if (bytes.byteLength <= maxBytes) return { text, clipped: false };
  const decoded = new TextDecoder().decode(bytes.subarray(0, maxBytes));
  return { text: decoded.replace(/\uFFFD+$/, ""), clipped: true };
}

const megabytes = (bytes: number) => `${Math.round(bytes / 1_000_000)} MB`;

/** Turns a PDF, Word or Excel file into its text. Swapped out in tests. */
export type DocumentExtractor = (file: { name: string; mimeType: string; base64: string }) => Promise<ChatAttachment>;

export interface AttachmentResult {
  attachments: ChatAttachment[];
  /** Plain-language notes about files that were left out, one per kind of problem. */
  problems: string[];
}

/** The same file, not merely one with the same name and size. */
export function sameAttachment(a: ChatAttachment, b: ChatAttachment): boolean {
  return (
    a.name === b.name &&
    a.size === b.size &&
    (a.kind ?? "text") === (b.kind ?? "text") &&
    (a.mimeType ?? "") === (b.mimeType ?? "") &&
    a.content === b.content &&
    (a.dataUrl ?? "") === (b.dataUrl ?? "")
  );
}

const pictureBytes = (files: readonly ChatAttachment[]) =>
  files.reduce((total, file) => total + (isImageAttachment(file) ? file.size : 0), 0);

export interface AttachmentMerge {
  attachments: ChatAttachment[];
  /** Left out because a message carries only so many files. */
  overCount: ChatAttachment[];
  /** Left out because the pictures on one message can only add up to so much. */
  overBytes: ChatAttachment[];
}

/**
 * Adds files to the ones a message already carries, in order. A file that is already there is
 * skipped, and nothing is added past the limits the server holds a message to.
 */
export function mergeAttachments(
  base: readonly ChatAttachment[],
  added: readonly ChatAttachment[],
): AttachmentMerge {
  const attachments = [...base];
  const overCount: ChatAttachment[] = [];
  const overBytes: ChatAttachment[] = [];
  let bytes = pictureBytes(attachments);
  for (const file of added) {
    if (attachments.some((entry) => sameAttachment(entry, file))) continue;
    if (attachments.length >= MAX_ATTACHMENTS) {
      overCount.push(file);
    } else if (isImageAttachment(file) && bytes + file.size > MAX_IMAGE_TOTAL_BYTES) {
      overBytes.push(file);
    } else {
      attachments.push(file);
      if (isImageAttachment(file)) bytes += file.size;
    }
  }
  return { attachments, overCount, overBytes };
}

const named = (files: readonly ChatAttachment[]) =>
  files.length === 1 ? `“${files[0]?.name}”` : `${files.length} files`;

/**
 * What to tell the person about the files a merge left out. Empty when everything fitted.
 * `outcome` finishes the sentence, for callers that did something other than leave them off.
 */
export function mergeProblems(
  { overCount, overBytes }: Pick<AttachmentMerge, "overCount" | "overBytes">,
  outcome: (count: number) => string = (count) => (count === 1 ? "was left off" : "were left off"),
): string[] {
  const problems: string[] = [];
  if (overCount.length > 0) {
    problems.push(
      `A message carries up to ${MAX_ATTACHMENTS} files, so ${named(overCount)} ${outcome(overCount.length)}.`,
    );
  }
  if (overBytes.length > 0) {
    problems.push(
      `The pictures on one message can add up to about ${megabytes(MAX_IMAGE_TOTAL_BYTES)}, so ${named(overBytes)} ${outcome(overBytes.length)}.`,
    );
  }
  return problems;
}

/**
 * Reads the files a person chose or dropped. Text and code come back ready to send, pictures come
 * back for the model to look at, and PDF, Word and Excel files come back as the text inside them.
 * Anything too large, unreadable, already attached or over the limit is left out with a reason.
 */
export async function readAttachments(
  files: readonly File[],
  existing: readonly ChatAttachment[],
  {
    extract = api.extractAttachment,
    scanPdf,
    offerScan,
    scanImage,
    offerImageOcr,
    visionAvailable = true,
  }: {
    extract?: DocumentExtractor;
    scanPdf?: (file: File) => Promise<string>;
    offerScan?: (file: File) => void;
    scanImage?: (file: File) => Promise<string>;
    offerImageOcr?: (file: File) => void;
    /** The model in use can look at pictures. When it cannot, a picture is turned away with a reason. */
    visionAvailable?: boolean;
  } = {},
): Promise<AttachmentResult> {
  const attachments: ChatAttachment[] = [];
  const problems = new Set<string>();
  // Compared whole once read: two different files can share a name and a size.
  const alreadyAttached = (file: ChatAttachment) =>
    existing.some((entry) => sameAttachment(entry, file)) || attachments.some((entry) => sameAttachment(entry, file));
  let imageBytes = pictureBytes(existing);
  let room = MAX_ATTACHMENTS - existing.length;

  for (const file of files) {
    const picture = file.type.startsWith("image/") ? file.type !== "image/svg+xml" : IMAGE_EXTENSION.test(file.name);
    // Said before anything else, and before the picture is read: it could not be seen anyway.
    if (picture && !visionAvailable && !scanImage) {
      if (offerImageOcr && (/^image\/(png|jpeg|webp)$/i.test(file.type) || IMAGE_EXTENSION.test(file.name))) {
        offerImageOcr(file);
        continue;
      }
      problems.add(VISION_UNAVAILABLE_NOTICE);
      continue;
    }
    if (room <= 0) {
      problems.add(`You can attach up to ${MAX_ATTACHMENTS} files to a message.`);
      break;
    }

    if (picture) {
      const picturesOnly = `“${file.name}” isn't a picture Cloudless can look at. It reads PNG, JPEG and WebP images.`;
      const tooLarge = `“${file.name}” is over ${megabytes(MAX_IMAGE_BYTES)}. Try a smaller picture.`;
      if (!/^image\/(png|jpeg|webp)$/i.test(file.type) && !IMAGE_EXTENSION.test(file.name)) {
        problems.add(picturesOnly);
        continue;
      }
      if (file.size > MAX_RAW_IMAGE_BYTES) {
        problems.add(tooLarge);
        continue;
      }
      let bytes: Uint8Array;
      try {
        bytes = new Uint8Array(await file.arrayBuffer());
      } catch {
        problems.add(`“${file.name}” couldn't be opened.`);
        continue;
      }
      let mimeType = sniffImageType(bytes);
      if (!mimeType) {
        problems.add(picturesOnly);
        continue;
      }
      // The header is believed before a single pixel is decoded, whatever the file's size on disk.
      const dimensions = readImageDimensions(bytes);
      if (!dimensions) {
        problems.add(`“${file.name}” looks damaged, so its size couldn't be read. Try saving it again as a PNG or JPEG.`);
        continue;
      }
      const span = `${dimensions.width.toLocaleString("en-US")} × ${dimensions.height.toLocaleString("en-US")} pixels`;
      if (exceeds(dimensions, MAX_DECODE_EDGE, MAX_DECODE_PIXELS)) {
        problems.add(`“${file.name}” is ${span}, which is too large to open safely. Try a smaller picture.`);
        continue;
      }
      if (scanImage) {
        let recognized: string;
        try {
          recognized = await scanImage(new File([bytes as BlobPart], file.name, { type: mimeType }));
        } catch (error) {
          const reason = errorMessage(error, "");
          problems.add(`“${file.name}” couldn't be read.${reason ? ` ${reason}` : ""}`);
          continue;
        }
        if (!recognized.trim()) {
          problems.add(`No English text was recognized in “${file.name}”. Try a sharper image.`);
          continue;
        }
        const { text, clipped } = clampText(recognized, MAX_ATTACHMENT_BYTES);
        const attachment: ChatAttachment = {
          name: file.name,
          size: new TextEncoder().encode(text).byteLength,
          content: text,
          mimeType: "text/plain",
          kind: "document",
        };
        if (alreadyAttached(attachment)) continue;
        if (clipped) problems.add(`“${file.name}” is long, so only the first part was attached.`);
        room -= 1;
        attachments.push(attachment);
        continue;
      }
      const oversized = exceeds(dimensions, MAX_KEPT_EDGE, MAX_KEPT_PIXELS);
      if (oversized || bytes.byteLength > MAX_IMAGE_BYTES) {
        const resized = await downscaleOversizedImage(new Blob([bytes as BlobPart], { type: mimeType }));
        if (!resized) {
          problems.add(
            oversized
              ? `“${file.name}” is ${span}, which is too large to send. Try a picture under ${MAX_KEPT_EDGE.toLocaleString("en-US")} pixels on its longest side.`
              : tooLarge,
          );
          continue;
        }
        bytes = resized.bytes;
        mimeType = resized.mimeType;
      }
      const attachment: ChatAttachment = {
        name: file.name,
        size: bytes.byteLength,
        // The picture travels in `dataUrl`. There is no text to send alongside it.
        content: "",
        mimeType,
        kind: "image",
        dataUrl: `data:${mimeType};base64,${bytesToBase64(bytes)}`,
      };
      if (alreadyAttached(attachment)) continue;
      if (imageBytes + bytes.byteLength > MAX_IMAGE_TOTAL_BYTES) {
        problems.add(`The pictures on one message can add up to about ${megabytes(MAX_IMAGE_TOTAL_BYTES)}. Send “${file.name}” in the next message.`);
        continue;
      }
      room -= 1;
      imageBytes += bytes.byteLength;
      attachments.push(attachment);
      continue;
    }

    if (isDocumentFile(file)) {
      // Read before it is judged a repeat. Two documents can share a name, and even a size and a
      // date, so only the words that come back say whether this one is already attached.
      if (file.size > MAX_DOCUMENT_BYTES) {
        problems.add(`“${file.name}” is over ${megabytes(MAX_DOCUMENT_BYTES)}. Try a smaller file, or paste the part you need.`);
        continue;
      }
      const extension = /\.([a-z]+)$/i.exec(file.name)?.[1]?.toLowerCase() ?? "";
      const isPdf = extension === "pdf" || file.type === "application/pdf";
      let content: string;
      try {
        content = scanPdf && isPdf ? await scanPdf(file) : (await extract({
          name: file.name,
          mimeType: file.type || DOCUMENT_MIME[extension] || "application/octet-stream",
          base64: bytesToBase64(new Uint8Array(await file.arrayBuffer())),
        })).content;
      } catch (error) {
        const reason = errorMessage(error, "");
        if (isPdf && !scanPdf && offerScan && /no extractable text|no text to read/i.test(reason)) {
          offerScan(file);
          continue;
        }
        problems.add(`“${file.name}” couldn't be read.${reason ? ` ${reason}` : ""}`);
        continue;
      }
      if (!content.trim()) {
        if (isPdf && !scanPdf && offerScan) { offerScan(file); continue; }
        problems.add(
          visionAvailable
            ? `“${file.name}” has no text to read. A scanned page works better as a picture.`
            : `“${file.name}” has no text to read. It may be a scan, which the active model can't look at yet.`,
        );
        continue;
      }
      const { text, clipped } = clampText(content, MAX_ATTACHMENT_BYTES);
      const attachment: ChatAttachment = {
        name: file.name,
        // What is sent is the text, so that is the size that counts.
        size: new TextEncoder().encode(text).byteLength,
        content: text,
        mimeType: "text/plain",
        kind: "document",
      };
      // A repeat only when the name and every word match. Two reports with one name both attach.
      if (alreadyAttached(attachment)) continue;
      if (clipped) problems.add(`“${file.name}” is long, so only the first part was attached.`);
      room -= 1;
      attachments.push(attachment);
      continue;
    }

    if (file.size > MAX_ATTACHMENT_BYTES) {
      problems.add(`“${file.name}” is over ${MAX_ATTACHMENT_BYTES / 1000} KB. Try a smaller file, or paste the part you need.`);
      continue;
    }
    const unsupported = visionAvailable
      ? `“${file.name}” isn't a file Cloudless can read. It reads text, code, pictures, PDF, Word and Excel files.`
      : `“${file.name}” isn't a file Cloudless can read. It reads text, code, PDF, Word and Excel files.`;
    // Browsers can label .ts as video or code as octet-stream. For advertised text
    // extensions, inspect the contents below instead of trusting that MIME type.
    const extension = /\.[^.]+$/.exec(file.name)?.[0]?.toLowerCase() ?? "";
    if (BINARY_TYPE.test(file.type) && !TEXT_TYPE.test(file.type) && !READABLE_EXTENSIONS.has(extension)) {
      problems.add(unsupported);
      continue;
    }
    let content: string;
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const utf16 = utf16Encoding(bytes);
      if (utf16) {
        // Notepad's "Unicode" and Windows PowerShell's `>` save text this way, marked by its first two bytes.
        content = new TextDecoder(utf16).decode(bytes);
      } else {
        try {
          content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        } catch {
          // Not UTF-8. Western text from an older Windows program is read as what it is. Anything
          // else is read as UTF-8 all the same, so a binary file is still caught below.
          content = new TextDecoder(looksWindows1252(bytes) ? "windows-1252" : "utf-8").decode(bytes);
        }
      }
    } catch {
      problems.add(`“${file.name}” couldn't be opened.`);
      continue;
    }
    if (looksBinary(content)) {
      problems.add(unsupported);
      continue;
    }
    if (!content.trim()) {
      problems.add(`“${file.name}” is empty.`);
      continue;
    }
    // What is sent is the text as UTF-8, which can be larger than the file was on disk: an accented
    // letter saved the old Windows way takes one byte there and two once read. The server holds each
    // file's text to the same limit, and turns the whole message away when one is over it.
    const { text, clipped } = clampText(content, MAX_ATTACHMENT_BYTES);
    const attachment: ChatAttachment = {
      name: file.name,
      size: clipped ? new TextEncoder().encode(text).byteLength : file.size,
      content: text,
      ...(file.type ? { mimeType: file.type } : {}),
    };
    if (alreadyAttached(attachment)) continue;
    if (clipped) problems.add(`“${file.name}” is long, so only the first part was attached.`);
    room -= 1;
    attachments.push(attachment);
  }

  return { attachments, problems: [...problems] };
}

/** True when a drag carries files, as opposed to selected text or a link. */
export function dragHasFiles(event: DragEvent): boolean {
  return Array.from(event.dataTransfer?.types ?? []).includes("Files");
}

/**
 * Turns a very long plain-text paste into a file attachment chip so logs, CSVs, and code dumps
 * stay readable without lagging the composer. Returns null when the paste should stay inline.
 */
export function createPastedTextAttachment(
  text: string,
  existing: readonly ChatAttachment[],
): ChatAttachment | null {
  if (text.length < LARGE_PASTE_CHARS) return null;
  if (!text.trim()) return null;
  if (existing.length >= MAX_ATTACHMENTS) return null;
  const size = new TextEncoder().encode(text).byteLength;
  if (size <= 0 || size > MAX_ATTACHMENT_BYTES) return null;

  const taken = new Set(existing.map((file) => file.name));
  let name = "Pasted text.txt";
  let suffix = 2;
  while (taken.has(name)) {
    name = `Pasted text ${suffix}.txt`;
    suffix += 1;
  }

  return {
    name,
    size,
    content: text,
    mimeType: "text/plain",
  };
}
