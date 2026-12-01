import { randomBytes } from "node:crypto";

/** Most entries kept across all conversations. The oldest is dropped first. */
export const OUTPUT_STORE_MAX_ENTRIES = 30;
/** Most UTF-8 bytes kept for one output. Longer text keeps its start and end. */
export const OUTPUT_STORE_MAX_BYTES = 256 * 1024;
/** Lines returned by one read when the caller does not say, and the most it may ask for. */
export const DEFAULT_READ_LINES = 200;
export const MAX_READ_LINES = 400;
/** Bytes of numbered text one read returns at most, so it always fits in one tool result. */
export const READ_BUDGET_BYTES = 12 * 1024;
/** Longest line shown whole. Stored output wraps longer lines; a file read cuts them with a note. */
export const MAX_LINE_CHARS = 2_000;

export interface LineSlice {
  startLine: number;
  endLine: number;
  /** Set when lines follow the slice. */
  nextStartLine?: number;
  /** Lines numbered like `  12| text`, joined with newlines. */
  content: string;
}

/** Splits text into lines. A final newline does not start another line, and empty text has none. */
export function splitLines(text: string): string[] {
  if (!text) return [];
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

/** Cuts one line to MAX_LINE_CHARS without splitting a surrogate pair. */
function cutLine(line: string, maxChars: number): string {
  if (line.length <= maxChars) return line;
  let end = maxChars;
  const code = line.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return `${line.slice(0, end)} [${line.length - end} more characters on this line]`;
}

/** Splits a line longer than maxChars into pieces, never inside a surrogate pair. */
function wrapLine(line: string, maxChars: number): string[] {
  if (line.length <= maxChars) return [line];
  const parts: string[] = [];
  for (let at = 0; at < line.length; ) {
    let end = Math.min(line.length, at + maxChars);
    const code = line.charCodeAt(end - 1);
    if (end < line.length && code >= 0xd800 && code <= 0xdbff) end -= 1;
    parts.push(line.slice(at, end));
    at = end;
  }
  return parts;
}

/** Bytes a line adds once it is inside a JSON string, newline included. */
function jsonBytes(line: string): number {
  return Buffer.byteLength(JSON.stringify(line), "utf8");
}

/**
 * Numbers a run of lines (`  12| text`) starting at `startLine` (1-based). Stops at `maxLines` or
 * before the JSON-escaped text would pass `budgetBytes`, and always returns at least one line when
 * there is one. `nextStartLine` tells the caller where to continue.
 */
export function sliceNumberedLines(
  lines: readonly string[],
  startLine: number,
  maxLines: number,
  budgetBytes = READ_BUDGET_BYTES,
  maxLineChars = MAX_LINE_CHARS,
): LineSlice {
  const total = lines.length;
  if (!total) return { startLine: 1, endLine: 0, content: "" };
  const start = Math.min(Math.max(1, Math.floor(startLine) || 1), total);
  const count = Math.min(Math.max(1, Math.floor(maxLines) || 1), MAX_READ_LINES);
  const lastWanted = Math.min(total, start + count - 1);
  const width = String(lastWanted).length;
  const out: string[] = [];
  let used = 0;
  let line = start;
  for (; line <= lastWanted; line++) {
    const numbered = `${String(line).padStart(width)}| ${cutLine(lines[line - 1]!, maxLineChars)}`;
    const cost = jsonBytes(numbered);
    if (out.length && used + cost > budgetBytes) break;
    out.push(numbered);
    used += cost;
  }
  const endLine = line - 1;
  return { startLine: start, endLine, ...(endLine < total ? { nextStartLine: endLine + 1 } : {}), content: out.join("\n") };
}

interface StoredOutput {
  conversationId: string;
  lines: string[];
  bytes: number;
}

/** Keeps at most `maxBytes` of text: the start and the end, cut at line breaks, with a note between. */
function keepHeadAndTail(text: string, maxBytes: number): string {
  const buffer = Buffer.from(text, "utf8");
  if (buffer.length <= maxBytes) return text;
  const headLimit = Math.floor(maxBytes * 0.6);
  const tailLimit = maxBytes - headLimit - 200;
  let headEnd = buffer.lastIndexOf(10, headLimit);
  if (headEnd <= 0) {
    headEnd = headLimit;
    while (headEnd > 0 && (buffer[headEnd]! & 0xc0) === 0x80) headEnd--;
  }
  let tailStart = buffer.indexOf(10, buffer.length - tailLimit);
  if (tailStart === -1) {
    tailStart = buffer.length - tailLimit;
    while (tailStart < buffer.length && (buffer[tailStart]! & 0xc0) === 0x80) tailStart++;
  } else {
    tailStart += 1;
  }
  const omitted = tailStart - headEnd;
  return `${buffer.subarray(0, headEnd).toString("utf8")}\n[... ${omitted} bytes in the middle were not kept ...]\n${buffer.subarray(tailStart).toString("utf8")}`;
}

/**
 * Long tool results and command output, kept in memory so the model can read them by line with
 * `read_output` instead of carrying all of it in the prompt. Text must already be redacted.
 * Entries belong to one conversation: a read from another conversation finds nothing.
 */
export class OutputStore {
  private readonly entries = new Map<string, StoredOutput>();
  private totalBytes = 0;

  constructor(private readonly options: { maxEntries?: number; maxBytes?: number } = {}) {}

  get size(): number {
    return this.entries.size;
  }

  /** UTF-8 bytes held across all entries. */
  get bytes(): number {
    return this.totalBytes;
  }

  put(conversationId: string, text: string): string {
    const maxEntries = this.options.maxEntries ?? OUTPUT_STORE_MAX_ENTRIES;
    const kept = keepHeadAndTail(text, this.options.maxBytes ?? OUTPUT_STORE_MAX_BYTES);
    while (this.entries.size >= maxEntries) {
      const oldest = this.entries.keys().next().value!;
      this.remove(oldest);
    }
    let id: string;
    do id = `out_${randomBytes(5).toString("hex")}`; while (this.entries.has(id));
    const bytes = Buffer.byteLength(kept, "utf8");
    // Long lines are wrapped so read_output can page through all of them.
    this.entries.set(id, { conversationId, lines: splitLines(kept).flatMap((line) => wrapLine(line, MAX_LINE_CHARS)), bytes });
    this.totalBytes += bytes;
    return id;
  }

  read(
    conversationId: string,
    id: string,
    startLine = 1,
    maxLines = DEFAULT_READ_LINES,
  ): (LineSlice & { id: string; totalLines: number }) | null {
    const entry = this.entries.get(id);
    if (!entry || entry.conversationId !== conversationId) return null;
    return { id, totalLines: entry.lines.length, ...sliceNumberedLines(entry.lines, startLine, maxLines) };
  }

  /** Drops one conversation's outputs, or every output when no id is given. */
  clear(conversationId?: string): void {
    for (const [id, entry] of [...this.entries]) {
      if (conversationId === undefined || entry.conversationId === conversationId) this.remove(id);
    }
  }

  private remove(id: string): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    this.entries.delete(id);
    this.totalBytes -= entry.bytes;
  }
}
