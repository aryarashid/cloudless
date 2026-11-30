import type { ChatAttachment } from "@cloudless/shared";

/** Most files one message can carry, and the largest each may be. The server enforces the same limits. */
export const MAX_ATTACHMENTS = 5;
export const MAX_ATTACHMENT_BYTES = 250_000;
/** Pasted text at or above this length becomes a clean file chip so long logs do not flood the composer. */
export const LARGE_PASTE_CHARS = 8_000;

/** Offered in the file picker. Other plain-text files still work when dropped or chosen. */
export const ATTACHMENT_ACCEPT = [
  "text/*",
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

export interface AttachmentResult {
  attachments: ChatAttachment[];
  /** Plain-language notes about files that were left out, one per kind of problem. */
  problems: string[];
}

/**
 * Reads the files a person chose or dropped. Text and code come back ready to send; anything too
 * large, not text, already attached or over the limit is left out with a reason.
 */
export async function readAttachments(
  files: readonly File[],
  existing: readonly ChatAttachment[],
): Promise<AttachmentResult> {
  const attachments: ChatAttachment[] = [];
  const problems = new Set<string>();
  const taken = new Set(existing.map((file) => `${file.name}:${file.size}`));
  let room = MAX_ATTACHMENTS - existing.length;

  for (const file of files) {
    const key = `${file.name}:${file.size}`;
    if (taken.has(key)) continue;
    if (room <= 0) {
      problems.add(`You can attach up to ${MAX_ATTACHMENTS} files to a message.`);
      break;
    }
    if (file.size > MAX_ATTACHMENT_BYTES) {
      problems.add(`“${file.name}” is over ${MAX_ATTACHMENT_BYTES / 1000} KB. Try a smaller file, or paste the part you need.`);
      continue;
    }
    const unsupported = `“${file.name}” isn't a text file. Cloudless can read text, documents and code.`;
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
