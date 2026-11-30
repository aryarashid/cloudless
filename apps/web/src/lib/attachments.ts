import type { ChatAttachment } from "@cloudless/shared";

import { api } from "./api";
import { errorMessage } from "./utils";

/** Most files one message can carry, and the largest each may be. The server enforces the same limits. */
export const MAX_ATTACHMENTS = 5;
export const MAX_ATTACHMENT_BYTES = 250_000;
/** A picture the model looks at. Sent whole, so it is kept small. */
export const MAX_IMAGE_BYTES = 2_000_000;
/** Raw screenshot cap before client-side downscaling tries to fit it under MAX_IMAGE_BYTES. */
const MAX_RAW_IMAGE_BYTES = 15_000_000;
const MAX_DOWNSCALED_EDGE = 1600;
/** All the pictures on one message together. The server accepts up to 8 MiB of them per message. */
export const MAX_IMAGE_TOTAL_BYTES = 8_000_000;
/** A PDF, Word or Excel file. Only the text read out of it is sent on. */
export const MAX_DOCUMENT_BYTES = 10_000_000;
/** Pasted text at or above this length becomes a clean file chip so long logs do not flood the composer. */
export const LARGE_PASTE_CHARS = 8_000;

/** Offered in the file picker. Other plain-text files still work when dropped or chosen. */
export const ATTACHMENT_ACCEPT = [
  "text/*",
  "image/png,image/jpeg,image/webp",
  ".png,.jpg,.jpeg,.webp,.pdf,.docx,.xlsx",
  ".txt,.md,.markdown,.csv,.tsv,.json,.jsonl,.js,.mjs,.cjs,.ts,.tsx,.jsx,.py,.rb,.php,.java,.kt",
  ".c,.h,.cpp,.hpp,.cs,.go,.rs,.swift,.html,.htm,.css,.scss,.sql,.yml,.yaml,.toml,.ini,.env,.xml",
  ".svg,.log,.sh,.bash,.zsh,.ps1,.bat,.lua,.r,.dart,.vue,.svelte,.tex,.diff,.patch,.gradle,.conf",
].join(",");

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

/** The picture's real format, read from its first bytes. A file's name and type can both be wrong. */
export function sniffImageType(bytes: Uint8Array): ImageMime | null {
  const starts = (signature: readonly number[], offset = 0) =>
    signature.every((byte, index) => bytes[offset + index] === byte);
  if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (starts([0xff, 0xd8, 0xff])) return "image/jpeg";
  if (starts([0x52, 0x49, 0x46, 0x46]) && starts([0x57, 0x45, 0x42, 0x50], 8)) return "image/webp";
  return null;
}

/** Shrinks oversized Retina screenshots client-side so they fit within MAX_IMAGE_BYTES. */
async function downscaleOversizedImage(file: File): Promise<{ bytes: Uint8Array; mimeType: ImageMime } | null> {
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

/**
 * Reads the files a person chose or dropped. Text and code come back ready to send, pictures come
 * back for the model to look at, and PDF, Word and Excel files come back as the text inside them.
 * Anything too large, unreadable, already attached or over the limit is left out with a reason.
 */
export async function readAttachments(
  files: readonly File[],
  existing: readonly ChatAttachment[],
  { extract = api.extractAttachment }: { extract?: DocumentExtractor } = {},
): Promise<AttachmentResult> {
  const attachments: ChatAttachment[] = [];
  const problems = new Set<string>();
  const taken = new Set(existing.map((file) => `${file.name}:${file.size}`));
  // A document is listed at the size of its text, so the same one is recognised by name.
  const documents = new Set(existing.filter((file) => file.kind === "document").map((file) => file.name));
  let imageBytes = existing.reduce((total, file) => total + (isImageAttachment(file) ? file.size : 0), 0);
  let room = MAX_ATTACHMENTS - existing.length;

  for (const file of files) {
    const key = `${file.name}:${file.size}`;
    if (taken.has(key)) continue;
    if (room <= 0) {
      problems.add(`You can attach up to ${MAX_ATTACHMENTS} files to a message.`);
      break;
    }

    if (file.type.startsWith("image/") ? file.type !== "image/svg+xml" : IMAGE_EXTENSION.test(file.name)) {
      const picturesOnly = `“${file.name}” isn't a picture Cloudless can look at. It reads PNG, JPEG and WebP images.`;
      if (!/^image\/(png|jpeg|webp)$/i.test(file.type) && !IMAGE_EXTENSION.test(file.name)) {
        problems.add(picturesOnly);
        continue;
      }
      let bytes: Uint8Array | null = null;
      let mimeType: ImageMime | null = null;
      if (file.size > MAX_IMAGE_BYTES) {
        if (file.size <= MAX_RAW_IMAGE_BYTES) {
          const resized = await downscaleOversizedImage(file);
          if (resized) {
            bytes = resized.bytes;
            mimeType = resized.mimeType;
          }
        }
        if (!bytes) {
          problems.add(`“${file.name}” is over ${megabytes(MAX_IMAGE_BYTES)}. Try a smaller picture.`);
          continue;
        }
      }
      const effectiveSize = bytes ? bytes.byteLength : file.size;
      if (imageBytes + effectiveSize > MAX_IMAGE_TOTAL_BYTES) {
        problems.add(`The pictures on one message can add up to about ${megabytes(MAX_IMAGE_TOTAL_BYTES)}. Send “${file.name}” in the next message.`);
        continue;
      }
      if (!bytes) {
        try {
          bytes = new Uint8Array(await file.arrayBuffer());
        } catch {
          problems.add(`“${file.name}” couldn't be opened.`);
          continue;
        }
        mimeType = sniffImageType(bytes);
        if (!mimeType) {
          problems.add(picturesOnly);
          continue;
        }
      }
      taken.add(key);
      room -= 1;
      imageBytes += bytes.byteLength;
      attachments.push({
        name: file.name,
        size: bytes.byteLength,
        // The picture travels in `dataUrl`. There is no text to send alongside it.
        content: "",
        mimeType: mimeType!,
        kind: "image",
        dataUrl: `data:${mimeType!};base64,${bytesToBase64(bytes)}`,
      });
      continue;
    }

    if (isDocumentFile(file)) {
      if (documents.has(file.name)) continue;
      if (file.size > MAX_DOCUMENT_BYTES) {
        problems.add(`“${file.name}” is over ${megabytes(MAX_DOCUMENT_BYTES)}. Try a smaller file, or paste the part you need.`);
        continue;
      }
      const extension = /\.([a-z]+)$/i.exec(file.name)?.[1]?.toLowerCase() ?? "";
      let extracted: ChatAttachment;
      try {
        extracted = await extract({
          name: file.name,
          mimeType: file.type || DOCUMENT_MIME[extension] || "application/octet-stream",
          base64: bytesToBase64(new Uint8Array(await file.arrayBuffer())),
        });
      } catch (error) {
        const reason = errorMessage(error, "");
        problems.add(`“${file.name}” couldn't be read.${reason ? ` ${reason}` : ""}`);
        continue;
      }
      if (!extracted.content.trim()) {
        problems.add(`“${file.name}” has no text to read. A scanned page works better as a picture.`);
        continue;
      }
      const { text, clipped } = clampText(extracted.content, MAX_ATTACHMENT_BYTES);
      if (clipped) problems.add(`“${file.name}” is long, so only the first part was attached.`);
      taken.add(key);
      documents.add(file.name);
      room -= 1;
      attachments.push({
        name: file.name,
        // What is sent is the text, so that is the size that counts.
        size: new TextEncoder().encode(text).byteLength,
        content: text,
        mimeType: "text/plain",
        kind: "document",
      });
      continue;
    }

    if (file.size > MAX_ATTACHMENT_BYTES) {
      problems.add(`“${file.name}” is over ${MAX_ATTACHMENT_BYTES / 1000} KB. Try a smaller file, or paste the part you need.`);
      continue;
    }
    const unsupported = `“${file.name}” isn't a file Cloudless can read. It reads text, code, pictures, PDF, Word and Excel files.`;
    if (BINARY_TYPE.test(file.type) && !TEXT_TYPE.test(file.type)) {
      problems.add(unsupported);
      continue;
    }
    let content: string;
    try {
      content = await file.text();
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
    taken.add(key);
    room -= 1;
    attachments.push({
      name: file.name,
      size: file.size,
      content,
      ...(file.type ? { mimeType: file.type } : {}),
    });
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
