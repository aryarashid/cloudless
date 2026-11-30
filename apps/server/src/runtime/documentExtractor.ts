/**
 * Turns uploaded documents (PDF, Word .docx, Excel .xlsx and plain text) into plain text or
 * Markdown that fits in a chat attachment. Only Node built-ins are used.
 *
 * Every parser here reads untrusted bytes, so each loop is bounded by the input length or an
 * explicit cap, inflated output has a byte budget, and scanning uses indexOf rather than regexes
 * over whole files.
 */
import { inflateRawSync, inflateSync, constants as zlibConstants } from "node:zlib";

export type DocumentKind = "pdf" | "docx" | "xlsx" | "text";

/** Thrown for unsupported, damaged or empty documents. The message is safe to show to a person. */
export class DocumentExtractionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DocumentExtractionError";
  }
}

export const MAX_DOCUMENT_BYTES = 10 * 1024 * 1024;
/** Stays under the chat attachment cap of 250 KB. */
export const MAX_EXTRACTED_CHARS = 240_000;

/**
 * The server measures attachments in UTF-8 bytes, so non-ASCII text is also held to this many
 * bytes. 240,000 accented or CJK characters would otherwise exceed the 250 KB cap.
 */
const MAX_EXTRACTED_BYTES = MAX_EXTRACTED_CHARS;
/** Parsers stop collecting once they have this much text; the rest would be truncated anyway. */
const COLLECT_LIMIT = MAX_EXTRACTED_CHARS + 4_096;

const UNSUPPORTED_MESSAGE = "Cloudless can read PDF, Word (.docx), Excel (.xlsx), and text files.";
const NO_PDF_TEXT_MESSAGE = "This PDF has no extractable text (it may be a scanned image).";

// ---------------------------------------------------------------------------------------------
// Detection
// ---------------------------------------------------------------------------------------------

const TEXT_EXTENSIONS = new Set(
  (
    "txt text md markdown mdx rst adoc csv tsv json jsonl ndjson geojson js mjs cjs ts tsx jsx mts cts py rb php " +
    "java kt kts scala groovy c h cc cpp cxx hpp hh cs go rs swift m mm html htm xhtml css scss sass less sql " +
    "yml yaml toml ini cfg conf env properties xml svg log sh bash zsh fish ps1 bat cmd lua r dart vue svelte " +
    "astro tex bib diff patch gradle graphql gql proto tf hcl dockerfile makefile cmake ex exs erl hs ml " +
    "clj elm nim zig jl pl pm srt vtt org"
  ).split(" "),
);
const TEXT_MIME = /^(text\/|application\/(json|ld\+json|xml|javascript|typescript|x-sh|x-yaml|yaml|toml|sql|x-httpd-php|csv|x-ndjson))/i;
const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

function extensionOf(name: string): string {
  const base = (name.split(/[\\/]/).pop() ?? "").toLowerCase();
  if (base === "dockerfile" || base === "makefile") return base;
  const dot = base.lastIndexOf(".");
  return dot >= 0 ? base.slice(dot + 1) : "";
}

function startsWithAscii(data: Buffer, text: string, at = 0): boolean {
  if (data.length < at + text.length) return false;
  for (let index = 0; index < text.length; index += 1) {
    if (data[at + index] !== text.charCodeAt(index)) return false;
  }
  return true;
}

/** Where "%PDF-" starts. Readers accept a little junk before it, within the first 1 KB. */
function pdfHeaderOffset(data: Buffer): number {
  return data.subarray(0, 1024).indexOf("%PDF-");
}

/** True when a sample decodes as UTF-8 (or UTF-16 with a BOM) without NULs or many bad bytes. */
function looksLikeText(data: Buffer): boolean {
  if (data.length === 0) return true;
  if ((data[0] === 0xff && data[1] === 0xfe) || (data[0] === 0xfe && data[1] === 0xff)) return true;
  const sample = data.subarray(0, 8192);
  if (sample.includes(0)) return false;
  let controls = 0;
  for (const byte of sample) {
    if (byte < 0x20 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0d && byte !== 0x0c && byte !== 0x1b) controls += 1;
  }
  if (controls > Math.max(4, sample.length * 0.01)) return false;
  // Cut a possibly split trailing character before counting replacement characters.
  const text = sample.toString("utf8", 0, sample.length === data.length ? sample.length : sample.length - 4);
  let unreadable = 0;
  for (const character of text) if (character === "\uFFFD") unreadable += 1;
  return unreadable <= Math.max(8, text.length * 0.02);
}

export function detectDocumentKind(name: string, mimeType: string | undefined, data: Buffer): DocumentKind | null {
  const extension = extensionOf(name);
  const mime = (mimeType ?? "").toLowerCase().split(";")[0]?.trim() ?? "";

  const pdfAt = pdfHeaderOffset(data);
  // Only trust a late header for files that claim to be PDFs, so notes about PDFs stay text.
  if (pdfAt === 0 || (pdfAt > 0 && (extension === "pdf" || mime === "application/pdf"))) return "pdf";

  if (data.length >= 4 && data.readUInt32LE(0) === 0x04034b50) {
    try {
      const entries = readZipEntries(data);
      if (entries.has("word/document.xml")) return "docx";
      if (entries.has("xl/workbook.xml") || [...entries.keys()].some((key) => key.startsWith("xl/worksheets/"))) {
        return "xlsx";
      }
      return null;
    } catch {
      // A damaged Office file still gets routed so the person hears that it is damaged.
      if (extension === "docx" || mime === DOCX_MIME) return "docx";
      if (extension === "xlsx" || mime === XLSX_MIME) return "xlsx";
      return null;
    }
  }

  if (extension === "pdf" || mime === "application/pdf") return "pdf";
  if (extension === "docx" || mime === DOCX_MIME) return "docx";
  if (extension === "xlsx" || mime === XLSX_MIME) return "xlsx";

  if (TEXT_EXTENSIONS.has(extension) || TEXT_MIME.test(mime)) return looksLikeText(data) ? "text" : null;
  // Unknown names: accept anything that reads as text (README, LICENSE, .gitignore and so on).
  if (!mime || mime === "application/octet-stream") return looksLikeText(data) ? "text" : null;
  return null;
}

// ---------------------------------------------------------------------------------------------
// ZIP
// ---------------------------------------------------------------------------------------------

const MAX_ZIP_ENTRIES = 20_000;
const MAX_ZIP_ENTRY_BYTES = 50 * 1024 * 1024;
/** Total bytes every deflated entry of one archive may inflate to, across all reads. */
export const MAX_ZIP_INFLATED_TOTAL = 64 * 1024 * 1024;
const ZIP_DAMAGED = "This file looks like a ZIP-based document but it is damaged.";

/**
 * Reads a ZIP central directory. Each value inflates its entry on demand, so listing names is
 * cheap. Supports stored (0) and deflate (8) entries; ZIP64, encryption and other methods throw.
 * Every inflate charges its declared size to one budget shared by the whole archive, so many
 * medium entries (or one entry read repeatedly) cannot add up to unbounded work.
 */
export function readZipEntries(data: Buffer, inflateBudget = MAX_ZIP_INFLATED_TOTAL): Map<string, () => Buffer> {
  const budget = { remaining: inflateBudget };
  if (data.length < 22) throw new DocumentExtractionError(ZIP_DAMAGED);

  // The end-of-central-directory record sits in the last 22 bytes plus up to 64 KB of comment.
  let eocd = -1;
  const lowest = Math.max(0, data.length - 22 - 0xffff);
  for (let at = data.length - 22; at >= lowest; at -= 1) {
    if (data[at] === 0x50 && data.readUInt32LE(at) === 0x06054b50) {
      eocd = at;
      break;
    }
  }
  if (eocd < 0) throw new DocumentExtractionError(ZIP_DAMAGED);

  const entryCount = data.readUInt16LE(eocd + 10);
  const directorySize = data.readUInt32LE(eocd + 12);
  const directoryOffset = data.readUInt32LE(eocd + 16);
  if (entryCount === 0xffff || directorySize === 0xffffffff || directoryOffset === 0xffffffff) {
    throw new DocumentExtractionError("This file uses the ZIP64 format, which Cloudless can't read. Re-save it and try again.");
  }
  if (directoryOffset + directorySize > data.length) throw new DocumentExtractionError(ZIP_DAMAGED);
  if (entryCount > MAX_ZIP_ENTRIES) throw new DocumentExtractionError("This file has too many parts to read.");

  const entries = new Map<string, () => Buffer>();
  let at = directoryOffset;
  for (let index = 0; index < entryCount; index += 1) {
    if (at + 46 > data.length || data.readUInt32LE(at) !== 0x02014b50) throw new DocumentExtractionError(ZIP_DAMAGED);
    const flags = data.readUInt16LE(at + 8);
    const method = data.readUInt16LE(at + 10);
    const compressedSize = data.readUInt32LE(at + 20);
    const size = data.readUInt32LE(at + 24);
    const nameLength = data.readUInt16LE(at + 28);
    const extraLength = data.readUInt16LE(at + 30);
    const commentLength = data.readUInt16LE(at + 32);
    const localOffset = data.readUInt32LE(at + 42);
    const nameEnd = at + 46 + nameLength;
    if (nameEnd > data.length) throw new DocumentExtractionError(ZIP_DAMAGED);
    const name = data.toString("utf8", at + 46, nameEnd).replace(/\\/g, "/");
    at = nameEnd + extraLength + commentLength;
    if (compressedSize === 0xffffffff || size === 0xffffffff || localOffset === 0xffffffff) {
      throw new DocumentExtractionError("This file uses the ZIP64 format, which Cloudless can't read. Re-save it and try again.");
    }
    if (name.endsWith("/") || entries.has(name)) continue;
    entries.set(name, () => readZipEntry(data, { name, flags, method, compressedSize, size, localOffset }, budget));
  }
  return entries;
}

function readZipEntry(
  data: Buffer,
  entry: { name: string; flags: number; method: number; compressedSize: number; size: number; localOffset: number },
  budget: { remaining: number },
): Buffer {
  if (entry.flags & 0x1) throw new DocumentExtractionError("This file is password-protected, so Cloudless can't read it.");
  if (entry.size > MAX_ZIP_ENTRY_BYTES) throw new DocumentExtractionError("This document is too large to read once uncompressed.");
  const local = entry.localOffset;
  if (local + 30 > data.length || data.readUInt32LE(local) !== 0x04034b50) throw new DocumentExtractionError(ZIP_DAMAGED);
  // Name and extra lengths come from the local header: they can differ from the central copy.
  const start = local + 30 + data.readUInt16LE(local + 26) + data.readUInt16LE(local + 28);
  const end = start + entry.compressedSize;
  if (end > data.length) throw new DocumentExtractionError(ZIP_DAMAGED);
  const raw = data.subarray(start, end);
  if (entry.method === 0) return raw;
  if (entry.method !== 8) throw new DocumentExtractionError("This file uses a compression method Cloudless can't read.");
  // Charge the declared size before inflating: output can never exceed it, failed or not.
  if (entry.size > budget.remaining) {
    throw new DocumentExtractionError("This document is too large to read once uncompressed.");
  }
  budget.remaining -= entry.size;
  try {
    // The output may not exceed the declared size, which itself is capped, so a bomb stops early.
    return inflateRawSync(raw, { maxOutputLength: Math.max(1, entry.size) });
  } catch {
    throw new DocumentExtractionError(ZIP_DAMAGED);
  }
}

// ---------------------------------------------------------------------------------------------
// XML (just enough for Office Open XML)
// ---------------------------------------------------------------------------------------------

type XmlToken =
  | { type: "open"; name: string; attrs: string; selfClosing: boolean }
  | { type: "close"; name: string }
  | { type: "text"; text: string };

/** A linear tokenizer. Comments, processing instructions and doctypes are skipped. */
function* xmlTokens(xml: string): Generator<XmlToken> {
  const length = xml.length;
  let at = 0;
  while (at < length) {
    const lt = xml.indexOf("<", at);
    if (lt < 0) {
      yield { type: "text", text: decodeXmlEntities(xml.slice(at)) };
      return;
    }
    if (lt > at) yield { type: "text", text: decodeXmlEntities(xml.slice(at, lt)) };
    if (xml.startsWith("<!--", lt)) {
      const end = xml.indexOf("-->", lt + 4);
      at = end < 0 ? length : end + 3;
      continue;
    }
    if (xml.startsWith("<![CDATA[", lt)) {
      const end = xml.indexOf("]]>", lt + 9);
      yield { type: "text", text: xml.slice(lt + 9, end < 0 ? length : end) };
      at = end < 0 ? length : end + 3;
      continue;
    }
    if (xml.startsWith("<?", lt)) {
      const end = xml.indexOf("?>", lt + 2);
      at = end < 0 ? length : end + 2;
      continue;
    }
    if (xml.startsWith("<!", lt)) {
      const end = xml.indexOf(">", lt + 2);
      at = end < 0 ? length : end + 1;
      continue;
    }
    // Find the closing '>' outside quoted attribute values.
    let end = lt + 1;
    let quote = 0;
    while (end < length) {
      const code = xml.charCodeAt(end);
      if (quote) {
        if (code === quote) quote = 0;
      } else if (code === 0x22 || code === 0x27) {
        quote = code;
      } else if (code === 0x3e) {
        break;
      }
      end += 1;
    }
    if (end >= length) return;
    const inner = xml.slice(lt + 1, end);
    at = end + 1;
    if (inner.startsWith("/")) {
      yield { type: "close", name: inner.slice(1).trim() };
      continue;
    }
    const selfClosing = inner.endsWith("/");
    const body = selfClosing ? inner.slice(0, -1) : inner;
    let nameEnd = 0;
    while (nameEnd < body.length && nameEnd < 256 && !/\s/.test(body.charAt(nameEnd))) nameEnd += 1;
    yield { type: "open", name: body.slice(0, nameEnd), attrs: body.slice(nameEnd), selfClosing };
  }
}

/** Real Office attribute lists are short; anything longer is junk and is not worth scanning. */
const MAX_ATTRIBUTE_TEXT = 4_096;

function isXmlSpace(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

/**
 * Walks `name="value"` / `name='value'` pairs in one forward pass with no regex, so hostile
 * attribute lists can never backtrack. Every step moves forward; junk is skipped a character at a
 * time. `visit` returns true to stop early. Values are passed raw (entities still encoded).
 */
export function scanXmlAttributes(fullAttrs: string, visit: (name: string, rawValue: string) => boolean | void): void {
  const attrs = fullAttrs.length > MAX_ATTRIBUTE_TEXT ? fullAttrs.slice(0, MAX_ATTRIBUTE_TEXT) : fullAttrs;
  const length = attrs.length;
  let at = 0;
  while (at < length) {
    while (at < length && isXmlSpace(attrs.charCodeAt(at))) at += 1;
    const nameStart = at;
    while (at < length) {
      const code = attrs.charCodeAt(at);
      if (isXmlSpace(code) || code === 0x3d || code === 0x22 || code === 0x27) break;
      at += 1;
    }
    const nameEnd = at;
    while (at < length && isXmlSpace(attrs.charCodeAt(at))) at += 1;
    if (at >= length) return;
    if (attrs.charCodeAt(at) !== 0x3d) {
      // Not an attribute assignment: step past one character and look again.
      if (at === nameStart) at += 1;
      continue;
    }
    at += 1;
    while (at < length && isXmlSpace(attrs.charCodeAt(at))) at += 1;
    const quote = attrs.charCodeAt(at);
    if (quote !== 0x22 && quote !== 0x27) continue;
    const close = attrs.indexOf(quote === 0x22 ? '"' : "'", at + 1);
    if (close < 0) return;
    if (nameEnd > nameStart && visit(attrs.slice(nameStart, nameEnd), attrs.slice(at + 1, close))) return;
    at = close + 1;
  }
}

function xmlAttribute(fullAttrs: string, name: string): string | undefined {
  if (!fullAttrs.includes(name)) return undefined;
  let value: string | undefined;
  scanXmlAttributes(fullAttrs, (attrName, raw) => {
    if (attrName !== name) return false;
    value = decodeXmlEntities(raw);
    return true;
  });
  return value;
}

/** The value of an attribute by local name (`r:id`, `id`, ...), for namespaced relationship ids. */
function xmlAttributeByLocalName(fullAttrs: string, local: string): string | undefined {
  let value: string | undefined;
  scanXmlAttributes(fullAttrs, (attrName, raw) => {
    if (localName(attrName).toLowerCase() !== local) return false;
    value = decodeXmlEntities(raw);
    return true;
  });
  return value;
}

const NAMED_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function codePointText(codePoint: number): string {
  if (!Number.isFinite(codePoint) || codePoint <= 0 || codePoint > 0x10ffff) return "";
  if (codePoint >= 0xd800 && codePoint <= 0xdfff) return "";
  return String.fromCodePoint(codePoint);
}

/** One pass, so "&amp;lt;" becomes "&lt;" and not "<". */
function decodeXmlEntities(text: string): string {
  if (!text.includes("&")) return text;
  return text.replace(/&(#[xX][0-9a-fA-F]{1,6}|#[0-9]{1,7}|amp|lt|gt|quot|apos);/g, (whole, body: string) => {
    if (body.startsWith("#x") || body.startsWith("#X")) return codePointText(Number.parseInt(body.slice(2), 16));
    if (body.startsWith("#")) return codePointText(Number.parseInt(body.slice(1), 10));
    return NAMED_ENTITIES[body] ?? whole;
  });
}

function readZipText(entries: Map<string, () => Buffer>, name: string): string | undefined {
  const read = entries.get(name);
  if (!read) return undefined;
  const bytes = read();
  const start = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
  return bytes.toString("utf8", start);
}

/** Appends without letting one paragraph, cell or string grow past what could ever be shown. */
function appendCapped(target: string, text: string): string {
  return target.length >= COLLECT_LIMIT ? target : target + text;
}

function escapeTableCell(text: string): string {
  return text.replace(/\s+/g, " ").trim().replace(/\\/g, "\\\\").replace(/\|/g, "\\|");
}

function markdownTable(rows: string[][]): string {
  let width = 1;
  for (const row of rows) width = Math.max(width, row.length);
  const line = (row: string[]) => `| ${Array.from({ length: width }, (_, index) => row[index] ?? "").join(" | ")} |`;
  const [header = [], ...body] = rows;
  return [line(header), `| ${Array.from({ length: width }, () => "---").join(" | ")} |`, ...body.map(line)].join("\n");
}

// ---------------------------------------------------------------------------------------------
// DOCX
// ---------------------------------------------------------------------------------------------

interface DocxParagraph {
  text: string;
  heading: number;
}
interface DocxTable {
  rows: string[][];
  row: string[] | null;
  cell: string[] | null;
  /** Characters held by this table, so a huge table stops growing once it can't be shown. */
  chars: number;
  extraRows: number;
}

/**
 * Reads the main body of a Word document. Headers, footers, footnotes, comments and tracked
 * deletions are left out.
 */
export function extractDocxText(data: Buffer): string {
  const entries = readZipEntries(data);
  const xml = readZipText(entries, "word/document.xml");
  if (xml === undefined) throw new DocumentExtractionError("This isn't a Word document Cloudless can read.");

  const blocks: string[] = [];
  let collected = 0;
  const paragraphs: DocxParagraph[] = [];
  const tables: DocxTable[] = [];
  let runDepth = 0;
  let textDepth = 0;
  let fallbackDepth = 0;

  const emit = (block: string) => {
    blocks.push(block);
    collected += block.length + 1;
  };
  const finishParagraph = (paragraph: DocxParagraph) => {
    const table = tables.at(-1);
    if (table?.cell) {
      if (paragraph.text.trim() && table.chars < COLLECT_LIMIT) {
        table.cell.push(paragraph.text);
        table.chars += paragraph.text.length;
      }
      return;
    }
    const outer = paragraphs.at(-1);
    if (outer) {
      // A text box inside a run: keep its text as its own line before the outer paragraph.
      if (paragraph.text.trim()) emit(paragraph.text);
      return;
    }
    if (paragraph.heading > 0 && paragraph.text.trim()) {
      emit("");
      emit(`${"#".repeat(paragraph.heading)} ${paragraph.text.trim()}`);
      emit("");
    } else {
      emit(paragraph.text);
    }
  };

  for (const token of xmlTokens(xml)) {
    if (collected > COLLECT_LIMIT && tables.length === 0 && paragraphs.length === 0) break;
    if (fallbackDepth > 0) {
      if (token.type === "open" && token.name === "mc:Fallback" && !token.selfClosing) fallbackDepth += 1;
      else if (token.type === "close" && token.name === "mc:Fallback") fallbackDepth -= 1;
      continue;
    }
    if (token.type === "text") {
      const paragraph = paragraphs.at(-1);
      if (textDepth > 0 && paragraph) paragraph.text = appendCapped(paragraph.text, token.text);
      continue;
    }
    if (token.type === "open") {
      const paragraph = paragraphs.at(-1);
      switch (token.name) {
        case "mc:Fallback":
          // Older-format copies of drawings and text boxes; the mc:Choice branch already has the text.
          if (!token.selfClosing) fallbackDepth = 1;
          break;
        case "w:p":
          if (token.selfClosing) finishParagraph({ text: "", heading: 0 });
          else paragraphs.push({ text: "", heading: 0 });
          break;
        case "w:pStyle": {
          const style = xmlAttribute(token.attrs, "w:val") ?? "";
          const level = /^heading\s*([1-6])$/i.exec(style)?.[1];
          if (paragraph && level) paragraph.heading = Number(level);
          else if (paragraph && /^(title)$/i.test(style)) paragraph.heading = 1;
          else if (paragraph && /^(subtitle)$/i.test(style)) paragraph.heading = 2;
          break;
        }
        case "w:r":
          if (!token.selfClosing) runDepth += 1;
          break;
        case "w:t":
          if (!token.selfClosing) textDepth += 1;
          break;
        case "w:tab":
          if (runDepth > 0 && paragraph) paragraph.text = appendCapped(paragraph.text, "\t");
          break;
        case "w:br":
        case "w:cr":
          if (runDepth > 0 && paragraph) paragraph.text = appendCapped(paragraph.text, "\n");
          break;
        case "w:noBreakHyphen":
          if (runDepth > 0 && paragraph) paragraph.text = appendCapped(paragraph.text, "-");
          break;
        case "w:tbl":
          if (!token.selfClosing) tables.push({ rows: [], row: null, cell: null, chars: 0, extraRows: 0 });
          break;
        case "w:tr": {
          const table = tables.at(-1);
          if (table && !token.selfClosing) table.row = [];
          break;
        }
        case "w:tc": {
          const table = tables.at(-1);
          if (table && !token.selfClosing) table.cell = [];
          else if (table?.row) table.row.push("");
          break;
        }
      }
      continue;
    }
    switch (token.name) {
      case "w:p": {
        const paragraph = paragraphs.pop();
        if (paragraph) finishParagraph(paragraph);
        break;
      }
      case "w:r":
        runDepth = Math.max(0, runDepth - 1);
        break;
      case "w:t":
        textDepth = Math.max(0, textDepth - 1);
        break;
      case "w:tc": {
        const table = tables.at(-1);
        if (table?.cell) {
          const row = (table.row ??= []);
          if (row.length < MAX_SHEET_COLUMNS) row.push(escapeTableCell(table.cell.join(" ")));
          table.cell = null;
        }
        break;
      }
      case "w:tr": {
        const table = tables.at(-1);
        if (table?.row) {
          if (table.chars < COLLECT_LIMIT && table.rows.length < MAX_SHEET_ROWS) table.rows.push(table.row);
          else table.extraRows += 1;
          table.row = null;
        }
        break;
      }
      case "w:tbl": {
        const table = tables.pop();
        if (!table || table.rows.length === 0) break;
        const parent = tables.at(-1);
        if (parent?.cell) {
          // A table nested in a cell is flattened into that cell's text.
          const flat = table.rows.map((row) => row.filter(Boolean).join(", ")).join("; ");
          if (parent.chars < COLLECT_LIMIT) parent.cell.push(flat);
          parent.chars += flat.length;
        } else {
          emit("");
          emit(markdownTable(table.rows));
          if (table.extraRows > 0) emit(`\n[… ${table.extraRows} more rows]`);
          emit("");
        }
        break;
      }
    }
  }
  return tidyText(blocks.join("\n"));
}

// ---------------------------------------------------------------------------------------------
// XLSX
// ---------------------------------------------------------------------------------------------

const MAX_SHEET_ROWS = 500;
const MAX_SHEET_COLUMNS = 50;
const MAX_SHEETS = 100;
/** Workbook relationships kept (sheets, styles, themes...). Real workbooks have a handful. */
export const MAX_WORKBOOK_RELATIONSHIPS = 1_000;
/** Shared strings kept; later ones read as empty cells. */
export const MAX_SHARED_STRINGS = 200_000;
/** Characters held across all shared strings together. */
export const MAX_SHARED_STRING_CHARS = 8 * 1024 * 1024;
/** Largest workbook.xml or workbook.xml.rels text parsed. Real ones are a few KB. */
const MAX_WORKBOOK_METADATA_CHARS = 4 * 1024 * 1024;

function readSharedStrings(xml: string | undefined): string[] {
  if (xml === undefined) return [];
  const strings: string[] = [];
  let current: string | null = null;
  let textDepth = 0;
  let phoneticDepth = 0;
  let chars = 0;
  for (const token of xmlTokens(xml)) {
    // Limits apply while parsing, so a hostile table never builds a huge list first.
    if (strings.length >= MAX_SHARED_STRINGS) break;
    if (token.type === "open") {
      const name = localName(token.name);
      if (name === "si") {
        if (token.selfClosing) strings.push("");
        else current = "";
      } else if (name === "rPh" && !token.selfClosing) phoneticDepth += 1;
      else if (name === "t" && !token.selfClosing) textDepth += 1;
    } else if (token.type === "close") {
      const name = localName(token.name);
      if (name === "si") {
        strings.push(current ?? "");
        current = null;
      } else if (name === "rPh") phoneticDepth = Math.max(0, phoneticDepth - 1);
      else if (name === "t") textDepth = Math.max(0, textDepth - 1);
    } else if (current !== null && textDepth > 0 && phoneticDepth === 0) {
      const room = Math.min(COLLECT_LIMIT - current.length, MAX_SHARED_STRING_CHARS - chars);
      if (room <= 0) continue;
      const text = token.text.length > room ? token.text.slice(0, room) : token.text;
      current += text;
      chars += text.length;
    }
  }
  return strings;
}

function localName(name: string): string {
  const colon = name.indexOf(":");
  return colon >= 0 ? name.slice(colon + 1) : name;
}

function resolveZipPath(base: string, target: string): string {
  const joined = target.startsWith("/") ? target.slice(1) : `${base}${target}`;
  const parts: string[] = [];
  for (const part of joined.split("/")) {
    if (part === "..") parts.pop();
    else if (part && part !== ".") parts.push(part);
  }
  return parts.join("/");
}

function listSheets(entries: Map<string, () => Buffer>): { name: string; path: string }[] {
  const sheets: { name: string; path: string }[] = [];
  const workbook = readZipText(entries, "xl/workbook.xml");
  const relsXml = readZipText(entries, "xl/_rels/workbook.xml.rels");
  if ((workbook?.length ?? 0) > MAX_WORKBOOK_METADATA_CHARS || (relsXml?.length ?? 0) > MAX_WORKBOOK_METADATA_CHARS) {
    throw new DocumentExtractionError("This workbook's sheet list is too large to read.");
  }
  if (workbook !== undefined && relsXml !== undefined) {
    const targets = new Map<string, string>();
    for (const token of xmlTokens(relsXml)) {
      if (targets.size >= MAX_WORKBOOK_RELATIONSHIPS) break;
      if (token.type !== "open" || localName(token.name) !== "Relationship") continue;
      const id = xmlAttribute(token.attrs, "Id");
      const target = xmlAttribute(token.attrs, "Target");
      if (id && target && id.length <= 256 && target.length <= 1_024) targets.set(id, resolveZipPath("xl/", target));
    }
    for (const token of xmlTokens(workbook)) {
      // Stop at the sheet limit while parsing, never after building the whole list.
      if (sheets.length >= MAX_SHEETS) break;
      if (token.type !== "open" || localName(token.name) !== "sheet") continue;
      const id = xmlAttributeByLocalName(token.attrs, "id");
      const path = id ? targets.get(id) : undefined;
      if (path && entries.has(path)) {
        const name = xmlAttribute(token.attrs, "name")?.slice(0, 200) ?? `Sheet ${sheets.length + 1}`;
        sheets.push({ name, path });
      }
    }
  }
  if (sheets.length > 0) return sheets;
  const numbered: { path: string; number: number }[] = [];
  for (const path of entries.keys()) {
    const match = /^xl\/worksheets\/sheet(\d{1,6})\.xml$/.exec(path);
    if (match) numbered.push({ path, number: Number(match[1]) });
  }
  return numbered
    .sort((left, right) => left.number - right.number)
    .slice(0, MAX_SHEETS)
    .map((item) => ({ name: `Sheet ${item.number}`, path: item.path }));
}

/** "C5" -> 2 (zero-based). Returns -1 when there is no column part. */
function columnIndex(reference: string): number {
  let column = 0;
  let index = 0;
  while (index < reference.length && index < 4) {
    const code = reference.charCodeAt(index) | 0x20;
    if (code < 0x61 || code > 0x7a) break;
    column = column * 26 + (code - 0x60);
    index += 1;
  }
  return index === 0 ? -1 : column - 1;
}

/** Appends at most up to `limit` characters in total, slicing the new text before it is stored. */
function appendWithin(target: string, text: string, limit: number): string {
  const room = limit - target.length;
  if (room <= 0) return target;
  return target + (text.length > room ? text.slice(0, room) : text);
}

/** Characters one Markdown table cell costs beyond its text: the " | " separator. */
const CELL_OVERHEAD = 3;

function renderSheet(
  xml: string,
  shared: string[],
  budget: { remaining: number },
): { table: string; extraRows: number; extraColumns: boolean; truncated: boolean } | null {
  const rows: string[][] = [];
  let extraRows = 0;
  let extraColumns = false;
  let truncated = false;
  let row: string[] | null = null;
  let nextColumn = 0;
  let cell: { column: number; type: string } | null = null;
  let value = "";
  let inlineText = "";
  let valueDepth = 0;
  let inlineDepth = 0;
  let textDepth = 0;
  let phoneticDepth = 0;

  const finishRow = () => {
    if (!row) return;
    while (row.length > 0 && !row.at(-1)) row.pop();
    if (row.length > 0) {
      if (rows.length < MAX_SHEET_ROWS) rows.push(row);
      else extraRows += 1;
    }
    row = null;
  };

  for (const token of xmlTokens(xml)) {
    // The output budget is shared by the whole workbook. Once it is spent, stop reading XML.
    if (budget.remaining <= 0) {
      truncated = true;
      break;
    }
    if (token.type === "text") {
      if (!cell) continue;
      const limit = Math.min(COLLECT_LIMIT, budget.remaining);
      if (valueDepth > 0) value = appendWithin(value, token.text, limit);
      else if (inlineDepth > 0 && textDepth > 0 && phoneticDepth === 0) inlineText = appendWithin(inlineText, token.text, limit);
      continue;
    }
    const name = localName(token.name);
    if (token.type === "open") {
      if (name === "row") {
        finishRow();
        row = [];
        nextColumn = 0;
        if (token.selfClosing) finishRow();
      } else if (name === "c") {
        const reference = xmlAttribute(token.attrs, "r");
        const column = reference ? columnIndex(reference) : -1;
        const resolved = column >= 0 ? column : nextColumn;
        nextColumn = resolved + 1;
        if (token.selfClosing) continue;
        cell = { column: resolved, type: xmlAttribute(token.attrs, "t") ?? "n" };
        value = "";
        inlineText = "";
      } else if (name === "v" && !token.selfClosing) valueDepth += 1;
      else if (name === "is" && !token.selfClosing) inlineDepth += 1;
      else if (name === "t" && !token.selfClosing) textDepth += 1;
      else if (name === "rPh" && !token.selfClosing) phoneticDepth += 1;
      continue;
    }
    if (name === "v") valueDepth = Math.max(0, valueDepth - 1);
    else if (name === "is") inlineDepth = Math.max(0, inlineDepth - 1);
    else if (name === "t") textDepth = Math.max(0, textDepth - 1);
    else if (name === "rPh") phoneticDepth = Math.max(0, phoneticDepth - 1);
    else if (name === "row") finishRow();
    else if (name === "c" && cell) {
      let text: string;
      switch (cell.type) {
        case "s":
          text = shared[Number.parseInt(value.trim(), 10)] ?? "";
          break;
        case "inlineStr":
          text = inlineText;
          break;
        case "b":
          text = value.trim() === "1" ? "TRUE" : value.trim() === "" ? "" : "FALSE";
          break;
        default:
          text = value;
      }
      if (cell.column >= MAX_SHEET_COLUMNS) {
        if (text.trim()) extraColumns = true;
        cell = null;
        continue;
      }
      // Slice to what the budget still allows before escaping or storing anything.
      if (text.length > budget.remaining) {
        text = text.slice(0, Math.max(0, budget.remaining));
        truncated = true;
      }
      text = escapeTableCell(text);
      if (text) {
        // Cells may appear without a <row> wrapper in malformed files.
        row ??= [];
        const padding = Math.max(0, cell.column - row.length);
        budget.remaining -= text.length + CELL_OVERHEAD * (padding + 1);
        while (row.length < cell.column) row.push("");
        row[cell.column] = text;
      }
      cell = null;
    }
  }
  finishRow();
  if (rows.length === 0) return null;
  return { table: markdownTable(rows), extraRows, extraColumns, truncated };
}

/** Reads every non-empty sheet as a Markdown table. Values are shown as stored: dates stay serial numbers. */
export function extractXlsxText(data: Buffer): string {
  const entries = readZipEntries(data);
  const sheets = listSheets(entries).slice(0, MAX_SHEETS);
  if (sheets.length === 0) throw new DocumentExtractionError("This isn't an Excel workbook Cloudless can read.");
  const shared = readSharedStrings(readZipText(entries, "xl/sharedStrings.xml"));
  const sections: string[] = [];
  // One running output budget for every sheet, checked before each cell is escaped or stored.
  const budget = { remaining: COLLECT_LIMIT };
  for (const sheet of sheets) {
    // Never inflate another sheet once the output is full.
    if (budget.remaining <= 0) break;
    const xml = readZipText(entries, sheet.path);
    if (xml === undefined) continue;
    const rendered = renderSheet(xml, shared, budget);
    if (!rendered) continue;
    const notes: string[] = [];
    if (rendered.extraRows > 0) notes.push(`[… ${rendered.extraRows} more rows]`);
    if (rendered.extraColumns) notes.push(`[… columns after ${MAX_SHEET_COLUMNS} left out]`);
    if (rendered.truncated) notes.push("[… the rest of the workbook was left out to fit the attachment limit]");
    const title = sheet.name.replace(/\s+/g, " ").trim().slice(0, 200);
    const section = [`## ${title}`, "", rendered.table, ...(notes.length ? ["", ...notes] : [])].join("\n");
    sections.push(section);
    budget.remaining -= title.length + 4 + notes.join("\n").length;
    if (rendered.truncated) break;
  }
  if (sections.length === 0) throw new DocumentExtractionError("This spreadsheet has no cells with values.");
  return sections.join("\n\n");
}

// ---------------------------------------------------------------------------------------------
// PDF
// ---------------------------------------------------------------------------------------------

export const PDF_INFLATE_BUDGET = 64 * 1024 * 1024;
const MAX_PDF_STREAMS = 20_000;
const MAX_PDF_OPERANDS = 4_096;
/** Longest bare token (number or operator) worth decoding. Real ones are a few characters. */
const MAX_PDF_TOKEN_LENGTH = 64;
/** Deflate cannot expand input by more than about 1032:1, so this bounds any valid stream. */
const MAX_DEFLATE_RATIO = 1_032;

/** Windows-1252 characters in 0x80-0x9F, which PDFs with WinAnsiEncoding use for quotes and dashes. */
const WIN_ANSI: Record<number, string> = {
  0x80: "€", 0x82: "‚", 0x83: "ƒ", 0x84: "„", 0x85: "…", 0x86: "†", 0x87: "‡", 0x88: "ˆ", 0x89: "‰",
  0x8a: "Š", 0x8b: "‹", 0x8c: "Œ", 0x8e: "Ž", 0x91: "‘", 0x92: "’", 0x93: "“", 0x94: "”", 0x95: "•",
  0x96: "–", 0x97: "—", 0x98: "˜", 0x99: "™", 0x9a: "š", 0x9b: "›", 0x9c: "œ", 0x9e: "ž", 0x9f: "Ÿ",
};

/** Streams that never hold page text: images, fonts, metadata, cross-reference and object streams. */
const SKIPPED_STREAM = /\/Subtype\s*\/(Image|XML|Type1C|CIDFontType0C|OpenType)\b|\/Type\s*\/(XRef|ObjStm|Metadata|EmbeddedFile|XObject\s*\/Subtype\s*\/Image)\b|\/Length[123]\b|\/FontFile/;

function isPdfWhitespace(byte: number): boolean {
  return byte === 0x20 || byte === 0x0a || byte === 0x0d || byte === 0x09 || byte === 0x0c || byte === 0x00;
}

function isPdfDelimiter(byte: number): boolean {
  return (
    byte === 0x28 || byte === 0x29 || byte === 0x3c || byte === 0x3e || byte === 0x5b || byte === 0x5d ||
    byte === 0x7b || byte === 0x7d || byte === 0x2f || byte === 0x25
  );
}

/** Returns the filter names for a stream dictionary, e.g. ["FlateDecode"]. */
function streamFilters(dictionary: string): string[] {
  const at = dictionary.lastIndexOf("/Filter");
  if (at < 0) return [];
  const rest = dictionary.slice(at + 7, at + 7 + 200).trimStart();
  if (rest.startsWith("[")) {
    const end = rest.indexOf("]");
    return [...rest.slice(1, end < 0 ? undefined : end).matchAll(/\/([A-Za-z0-9]+)/g)].map((match) => match[1] ?? "");
  }
  const name = /^\/([A-Za-z0-9]+)/.exec(rest)?.[1];
  return name ? [name] : [];
}

/** A zlib stream starts with a deflate CMF byte and a header checksum divisible by 31. */
function hasZlibHeader(raw: Buffer): boolean {
  if (raw.length < 2) return false;
  const cmf = raw[0]!;
  const flg = raw[1]!;
  return (cmf & 0x0f) === 8 && (cmf >> 4) <= 7 && ((cmf << 8) | flg) % 31 === 0;
}

/**
 * Inflates one Flate stream, charging the shared budget for every attempt, including ones that
 * fail. Exactly one attempt runs: zlib-wrapped or raw deflate, chosen from the header. Sync flush
 * keeps what inflates before a damaged or missing end, which many real PDFs have.
 */
export function inflatePdfStream(raw: Buffer, budget: { remaining: number }): Buffer | null {
  if (budget.remaining <= 0) return null;
  // A valid stream can never need more than this, so the cap only ever stops hostile input.
  const maxOutputLength = Math.max(1, Math.min(budget.remaining, raw.length * MAX_DEFLATE_RATIO + 1_024));
  const options = { maxOutputLength, finishFlush: zlibConstants.Z_SYNC_FLUSH };
  try {
    const out = hasZlibHeader(raw) ? inflateSync(raw, options) : inflateRawSync(raw, options);
    budget.remaining -= Math.max(out.length, 1);
    return out;
  } catch {
    // The failed attempt may have produced up to maxOutputLength bytes before it gave up.
    // Charge that sound upper bound so repeated corrupt streams cannot do unbounded work.
    budget.remaining -= maxOutputLength;
    return null;
  }
}

/** Collects decoded content streams that might show text, in file order. */
function pdfContentStreams(data: Buffer): Buffer[] {
  const streams: Buffer[] = [];
  const budget = { remaining: PDF_INFLATE_BUDGET };
  let at = 0;
  let previousEnd = 0;
  for (let count = 0; count < MAX_PDF_STREAMS && budget.remaining > 0; count += 1) {
    const keyword = data.indexOf("stream", at, "latin1");
    if (keyword < 0) break;
    at = keyword + 6;
    if (keyword >= 3 && startsWithAscii(data, "end", keyword - 3)) continue;
    let start = keyword + 6;
    if (data[start] === 0x0d) start += 1;
    if (data[start] === 0x0a) start += 1;
    else if (data[start - 1] !== 0x0d) continue;

    let dictionary = data.toString("latin1", Math.max(previousEnd, keyword - 4096), keyword);
    const objectAt = dictionary.lastIndexOf("obj");
    if (objectAt >= 0) dictionary = dictionary.slice(objectAt + 3);

    let end = -1;
    const lengthMatch = /\/Length\s+(\d{1,10})(?!\d)(?!\s+\d+\s+R)/.exec(dictionary);
    if (lengthMatch?.[1]) {
      const candidate = start + Number(lengthMatch[1]);
      if (candidate <= data.length) {
        let probe = candidate;
        while (probe < data.length && probe < candidate + 4 && isPdfWhitespace(data[probe] ?? 0)) probe += 1;
        if (startsWithAscii(data, "endstream", probe)) end = candidate;
      }
    }
    if (end < 0) {
      const endKeyword = data.indexOf("endstream", start, "latin1");
      if (endKeyword < 0) break;
      end = endKeyword;
      if (data[end - 1] === 0x0a) end -= 1;
      if (data[end - 1] === 0x0d) end -= 1;
    }
    at = Math.max(at, end + 9);
    previousEnd = at;
    if (SKIPPED_STREAM.test(dictionary)) continue;

    const raw = data.subarray(start, Math.max(start, end));
    const filters = streamFilters(dictionary);
    let decoded: Buffer | null;
    if (filters.length === 0) decoded = raw;
    else if (filters.length === 1 && (filters[0] === "FlateDecode" || filters[0] === "Fl")) decoded = inflatePdfStream(raw, budget);
    else continue; // Image codecs and filter chains other than plain Flate are not text we can read.
    if (!decoded) continue;
    if (decoded.indexOf("BT") >= 0) streams.push(decoded);
  }
  return streams;
}

type PdfOperand = number | Buffer | PdfOperand[] | null;

class PdfTextCollector {
  private readonly parts: string[] = [];
  length = 0;
  /** Strings dropped because they look like two-byte glyph codes (Identity-H fonts). */
  undecodable = 0;
  /** Text decoded one byte per character, kept to judge whether the fonts were read correctly. */
  singleByteSample = "";
  private inText = false;
  private fontSize = 0;
  private leading = 0;
  /** The text line matrix [a b c d e f]. */
  private line: number[] = [1, 0, 0, 1, 0, 0];
  private moved = false;
  private forceNewline = false;
  private lastY: number | null = null;
  private estimatedEndX = 0;

  run(content: Buffer): void {
    const length = content.length;
    let stack: PdfOperand[] = [];
    const arrays: PdfOperand[][] = [];
    const push = (value: PdfOperand) => {
      const target = arrays.at(-1) ?? stack;
      if (target.length < MAX_PDF_OPERANDS) target.push(value);
    };
    let at = 0;
    while (at < length && this.length < COLLECT_LIMIT) {
      const byte = content[at]!;
      if (isPdfWhitespace(byte)) {
        at += 1;
      } else if (byte === 0x25) {
        while (at < length && content[at] !== 0x0a && content[at] !== 0x0d) at += 1;
      } else if (byte === 0x28) {
        const [value, next] = readLiteralString(content, at + 1);
        push(value);
        at = next;
      } else if (byte === 0x3c) {
        if (content[at + 1] === 0x3c) {
          at += 2;
        } else {
          const [value, next] = readHexString(content, at + 1);
          push(value);
          at = next;
        }
      } else if (byte === 0x3e) {
        at += content[at + 1] === 0x3e ? 2 : 1;
      } else if (byte === 0x5b) {
        if (arrays.length < 32) arrays.push([]);
        at += 1;
      } else if (byte === 0x5d) {
        const array = arrays.pop();
        if (array) push(array);
        at += 1;
      } else if (byte === 0x2f) {
        at += 1;
        while (at < length && !isPdfWhitespace(content[at]!) && !isPdfDelimiter(content[at]!)) at += 1;
        push(null);
      } else if (byte === 0x7b || byte === 0x7d) {
        at += 1;
      } else {
        const start = at;
        while (at < length && !isPdfWhitespace(content[at]!) && !isPdfDelimiter(content[at]!)) at += 1;
        if (at === start) {
          // A delimiter no branch above consumes, such as a stray ")". Always move forward.
          at += 1;
          continue;
        }
        if (at - start > MAX_PDF_TOKEN_LENGTH) {
          // No real number or operator is this long. Treat it as junk and drop the operands.
          stack = [];
          arrays.length = 0;
          continue;
        }
        const number = parsePdfNumber(content, start, at);
        if (number !== null) {
          push(number);
          continue;
        }
        const word = content.toString("latin1", start, at);
        if (word === "ID") {
          at = skipInlineImage(content, at);
        } else {
          this.operator(word, stack);
        }
        stack = [];
        arrays.length = 0;
      }
    }
  }

  text(): string {
    return this.parts.join("");
  }

  private operator(name: string, stack: PdfOperand[]): void {
    const number = (fromEnd: number): number => {
      const value = stack[stack.length - fromEnd];
      return typeof value === "number" && Number.isFinite(value) ? value : 0;
    };
    const last = stack.at(-1);
    switch (name) {
      case "BT":
        this.inText = true;
        this.line = [1, 0, 0, 1, 0, 0];
        this.moved = true;
        break;
      case "ET":
        this.inText = false;
        break;
      case "Tf":
        this.fontSize = number(1);
        break;
      case "TL":
        this.leading = number(1);
        break;
      case "Td":
        this.translate(number(2), number(1));
        break;
      case "TD":
        this.leading = -number(1);
        this.translate(number(2), number(1));
        break;
      case "Tm":
        this.line = [number(6), number(5), number(4), number(3), number(2), number(1)];
        this.moved = true;
        break;
      case "T*":
        this.nextLine();
        break;
      case "Tj":
        if (Buffer.isBuffer(last)) this.show(last);
        break;
      case "'":
        this.nextLine();
        if (Buffer.isBuffer(last)) this.show(last);
        break;
      case '"':
        this.nextLine();
        if (Buffer.isBuffer(last)) this.show(last);
        break;
      case "TJ":
        if (Array.isArray(last)) {
          for (const item of last) {
            // One TJ array can hold thousands of strings: stop as soon as the collector is full.
            if (this.length >= COLLECT_LIMIT) break;
            if (Buffer.isBuffer(item)) this.show(item);
            else if (typeof item === "number" && item < -200 && this.inText) this.append(" ");
          }
        }
        break;
    }
  }

  private translate(tx: number, ty: number): void {
    const [a = 1, b = 0, c = 0, d = 1, e = 0, f = 0] = this.line;
    this.line = [a, b, c, d, tx * a + ty * c + e, tx * b + ty * d + f];
    this.moved = true;
  }

  private nextLine(): void {
    this.translate(0, -this.leading);
    this.forceNewline = true;
  }

  /** Separators and single-byte text also go to the sample; UTF-16 text is known to be decoded right. */
  private append(text: string, sample = true): void {
    // Never store more than the collector can return.
    const room = COLLECT_LIMIT - this.length;
    if (room <= 0) return;
    const kept = text.length > room ? text.slice(0, room) : text;
    this.parts.push(kept);
    this.length += kept.length;
    const sampleRoom = PDF_SAMPLE_CHARS - this.singleByteSample.length;
    if (sample && sampleRoom > 0) this.singleByteSample += kept.length > sampleRoom ? kept.slice(0, sampleRoom) : kept;
  }

  private show(bytes: Buffer): void {
    // Text outside BT/ET is invalid; ignoring it keeps stray binary data from leaking in.
    if (!this.inText || this.length >= COLLECT_LIMIT) return;
    const text = decodePdfString(bytes);
    if (text === null) {
      this.undecodable += 1;
      return;
    }
    if (!text) return;
    const [, b = 0, , d = 1, x = 0, y = 0] = this.line;
    const scale = Math.hypot(b, d) || 1;
    const size = Math.abs(this.fontSize * scale) || 10;
    if (this.lastY !== null && this.length > 0) {
      const dy = Math.abs(y - this.lastY);
      if (this.forceNewline || dy > size * 0.5) {
        this.append(dy > size * 1.8 ? "\n\n" : "\n");
      } else if (this.moved && x - this.estimatedEndX > size * 0.15) {
        // A jump along the same line, such as a table column or a separately placed word.
        this.append(" ");
      }
    }
    if (this.moved) this.estimatedEndX = x;
    // Widths are not read from the font, so assume an average glyph of half the font size.
    this.estimatedEndX += text.length * size * 0.5;
    this.append(text, !isUtf16PdfString(bytes));
    this.lastY = y;
    this.moved = false;
    this.forceNewline = false;
  }
}

/**
 * Parses a PDF number token ([+-] digits [. digits] or [+-] . digits) in one linear pass with no
 * regex, so hostile operands cannot trigger backtracking. Returns null for anything else.
 */
export function parsePdfNumber(content: Buffer, start: number, end: number): number | null {
  let at = start;
  if (at < end && (content[at] === 0x2b || content[at] === 0x2d)) at += 1;
  let digits = 0;
  let dot = false;
  for (; at < end; at += 1) {
    const byte = content[at]!;
    if (byte >= 0x30 && byte <= 0x39) digits += 1;
    else if (byte === 0x2e && !dot) dot = true;
    else return null;
  }
  if (digits === 0) return null;
  const value = Number(content.toString("latin1", start, end));
  return Number.isFinite(value) ? value : null;
}

/** Reads a literal string starting after its "(". Returns the bytes and the index after ")". */
/** Longest PDF string kept. Real strings are short; the scan still runs to the closing paren. */
const MAX_PDF_STRING_BYTES = 64 * 1024;

/** Reused scratch space for string decoding; parsing is synchronous, so one buffer is enough. */
const pdfStringScratch = Buffer.alloc(MAX_PDF_STRING_BYTES);

function readLiteralString(content: Buffer, start: number): [Buffer, number] {
  const out = pdfStringScratch;
  let size = 0;
  const push = (byte: number) => {
    if (size < out.length) out[size++] = byte;
  };
  let depth = 1;
  let at = start;
  const length = content.length;
  while (at < length) {
    const byte = content[at]!;
    if (byte === 0x5c) {
      const next = content[at + 1];
      at += 2;
      if (next === undefined) break;
      switch (next) {
        case 0x6e: push(0x0a); break; // \n
        case 0x72: push(0x0d); break; // \r
        case 0x74: push(0x09); break; // \t
        case 0x62: push(0x08); break; // \b
        case 0x66: push(0x0c); break; // \f
        case 0x0d: // line continuation
          if (content[at] === 0x0a) at += 1;
          break;
        case 0x0a:
          break;
        default:
          if (next >= 0x30 && next <= 0x37) {
            let value = next - 0x30;
            for (let digits = 1; digits < 3; digits += 1) {
              const digit = content[at];
              if (digit === undefined || digit < 0x30 || digit > 0x37) break;
              value = value * 8 + (digit - 0x30);
              at += 1;
            }
            push(value & 0xff);
          } else {
            push(next); // \( \) \\ and unknown escapes keep the character
          }
      }
      continue;
    }
    if (byte === 0x28) depth += 1;
    else if (byte === 0x29) {
      depth -= 1;
      if (depth === 0) return [Buffer.from(out.subarray(0, size)), at + 1];
    }
    push(byte);
    at += 1;
  }
  return [Buffer.from(out.subarray(0, size)), length];
}

function readHexString(content: Buffer, start: number): [Buffer, number] {
  const end = content.indexOf(0x3e, start);
  const stop = end < 0 ? content.length : end;
  const digits = content.toString("latin1", start, Math.min(stop, start + MAX_PDF_STRING_BYTES * 2)).replace(/[^0-9a-fA-F]/g, "");
  const padded = digits.length % 2 ? `${digits}0` : digits;
  return [Buffer.from(padded, "hex"), end < 0 ? content.length : end + 1];
}

/** Skips inline image data after "ID" up to the "EI" that ends it. */
function skipInlineImage(content: Buffer, start: number): number {
  let at = start + 1;
  while (at < content.length) {
    const found = content.indexOf("EI", at, "latin1");
    if (found < 0) return content.length;
    const before = content[found - 1];
    const after = content[found + 2];
    if (before !== undefined && isPdfWhitespace(before) && (after === undefined || isPdfWhitespace(after))) return found + 2;
    at = found + 2;
  }
  return content.length;
}

/**
 * Decodes a PDF string. UTF-16BE strings with a BOM are read properly; everything else is read
 * as PDFDocEncoding/WinAnsi. Fonts with custom encodings or ToUnicode CMaps (common for subset
 * and CID fonts) are not resolved, so such text may come out wrong. Strings that look like
 * two-byte glyph codes return null rather than gibberish.
 */
function isUtf16PdfString(bytes: Buffer): boolean {
  return bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff;
}

function decodePdfString(bytes: Buffer): string | null {
  if (isUtf16PdfString(bytes)) {
    const body = Buffer.from(bytes.subarray(2, 2 + ((bytes.length - 2) & ~1)));
    return body.swap16().toString("utf16le").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "");
  }
  if (bytes.length >= 2) {
    let zeros = 0;
    for (const byte of bytes) if (byte === 0) zeros += 1;
    if (zeros * 10 >= bytes.length * 3) return null;
  }
  let text = "";
  for (const byte of bytes) {
    if (byte >= 0x20 && byte < 0x7f) text += String.fromCharCode(byte);
    else if (byte === 0x09 || byte === 0x0a || byte === 0x0d) text += " ";
    else if (byte >= 0xa0) text += String.fromCharCode(byte);
    else if (byte >= 0x80) text += WIN_ANSI[byte] ?? "";
  }
  return text;
}

const PDF_SAMPLE_CHARS = COLLECT_LIMIT;
const WORD_TOKEN = /^[("“‘'[]*[\p{L}\p{N}]+(?:[-'’.,/&:@][\p{L}\p{N}]+)*[)"”’'\].,;:!?%*]*$/u;
const DOUBLE_LETTER_OR_DIGIT = /\p{L}{2}|\p{N}/u;

/**
 * Share of non-space characters that sit in word-like tokens. Prose scores above 0.65 and source
 * code about 0.4 to 0.6. Subset fonts with custom encodings, decoded one byte per character,
 * come out as symbol soup such as `!"#$%&'()` or `¯3¸–ÞbaŽ` and score under 0.3.
 */
function wordLikeShare(sample: string): number {
  let words = 0;
  let total = 0;
  for (const token of sample.split(/\s+/)) {
    if (!token) continue;
    total += token.length;
    // Long tokens are judged by their start, which keeps the regex cheap.
    const head = token.length > 64 ? token.slice(0, 64) : token;
    if ((WORD_TOKEN.test(head) && DOUBLE_LETTER_OR_DIGIT.test(head)) || /^[-–—•·*]$/.test(head)) words += token.length;
  }
  return total === 0 ? 1 : words / total;
}

export function extractPdfText(data: Buffer): string {
  if (pdfHeaderOffset(data) < 0) throw new DocumentExtractionError("This file isn't a PDF Cloudless can read.");
  const collector = new PdfTextCollector();
  for (const stream of pdfContentStreams(data)) {
    if (collector.length >= COLLECT_LIMIT) break;
    collector.run(stream);
  }
  const text = tidyText(collector.text());
  const sample = collector.singleByteSample.trim();
  if (text && sample.length >= 200 && wordLikeShare(sample) < 0.3) {
    // Sending this to a model would only produce confident nonsense.
    throw new DocumentExtractionError("This PDF stores its text with font encodings Cloudless can't decode yet.");
  }
  if (text) return text;
  if (data.indexOf("/Encrypt", 0, "latin1") >= 0) {
    throw new DocumentExtractionError("This PDF is encrypted, so Cloudless can't read its text. Save an unlocked copy and try again.");
  }
  if (collector.undecodable > 0) {
    throw new DocumentExtractionError("This PDF stores its text with font encodings Cloudless can't decode yet.");
  }
  throw new DocumentExtractionError(NO_PDF_TEXT_MESSAGE);
}

// ---------------------------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------------------------

/** Collapses runs of spaces, trims line ends and keeps at most one blank line between paragraphs. */
function tidyText(text: string): string {
  // Line by line, because a regex like /[ \t]+\n/ is quadratic on long runs of tabs.
  const lines: string[] = [];
  let blank = 0;
  for (const raw of text.replace(/\r\n?/g, "\n").split("\n")) {
    const line = raw
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\uFFFD]/g, "")
      .replace(/[ \u00a0]{2,}/g, " ")
      .trimEnd()
      .replace(/^ +/, "");
    if (line) {
      if (blank > 0 && lines.length > 0) lines.push("");
      lines.push(line);
      blank = 0;
    } else {
      blank += 1;
    }
  }
  return lines.join("\n");
}

function decodeText(data: Buffer): string {
  if (data[0] === 0xff && data[1] === 0xfe) return data.toString("utf16le", 2, 2 + ((data.length - 2) & ~1));
  if (data[0] === 0xfe && data[1] === 0xff) {
    return Buffer.from(data.subarray(2, 2 + ((data.length - 2) & ~1))).swap16().toString("utf16le");
  }
  const sample = data.subarray(0, 65_536);
  let nuls = 0;
  for (const byte of sample) if (byte === 0) nuls += 1;
  if (nuls > Math.max(2, sample.length / 1000)) throw new DocumentExtractionError(UNSUPPORTED_MESSAGE);
  const text = data.toString("utf8");
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

const TRUNCATION_NOTE = "\n\n[Truncated: document was longer than the attachment limit, so only the beginning is included.]";

function truncate(content: string): { content: string; truncated: boolean } {
  if (content.length <= MAX_EXTRACTED_CHARS && Buffer.byteLength(content) <= MAX_EXTRACTED_BYTES) {
    return { content, truncated: false };
  }
  let cut = content.slice(0, MAX_EXTRACTED_CHARS - TRUNCATION_NOTE.length);
  const byteBudget = MAX_EXTRACTED_BYTES - Buffer.byteLength(TRUNCATION_NOTE);
  if (Buffer.byteLength(cut) > byteBudget) {
    cut = Buffer.from(cut).subarray(0, byteBudget).toString("utf8");
    // A character split by the byte cut decodes as U+FFFD; drop it.
    if (cut.endsWith("\uFFFD")) cut = cut.slice(0, -1);
  }
  const lastCode = cut.charCodeAt(cut.length - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) cut = cut.slice(0, -1);
  // End on a line or word break when one is close.
  const breakAt = Math.max(cut.lastIndexOf("\n"), cut.lastIndexOf(" "));
  if (breakAt > cut.length - 1_000 && breakAt > 0) cut = cut.slice(0, breakAt);
  return { content: `${cut.trimEnd()}${TRUNCATION_NOTE}`, truncated: true };
}

const KIND_LABEL: Record<DocumentKind, string> = { pdf: "PDF", docx: "Word", xlsx: "Excel", text: "text" };

export function extractDocumentText(input: { name: string; mimeType?: string; data: Buffer }): {
  kind: DocumentKind;
  content: string;
  truncated: boolean;
} {
  const { name, mimeType, data } = input;
  if (data.length > MAX_DOCUMENT_BYTES) {
    throw new DocumentExtractionError(
      `This file is ${(data.length / (1024 * 1024)).toFixed(1)} MB. Cloudless can read documents up to ${MAX_DOCUMENT_BYTES / (1024 * 1024)} MB.`,
    );
  }
  const kind = detectDocumentKind(name, mimeType, data);
  if (!kind) throw new DocumentExtractionError(UNSUPPORTED_MESSAGE);

  let content: string;
  try {
    switch (kind) {
      case "pdf":
        content = extractPdfText(data);
        break;
      case "docx":
        content = extractDocxText(data);
        break;
      case "xlsx":
        content = extractXlsxText(data);
        break;
      case "text":
        content = decodeText(data);
        break;
    }
  } catch (error) {
    if (error instanceof DocumentExtractionError) throw error;
    // zlib errors, out-of-range reads and the like all mean the file is damaged.
    throw new DocumentExtractionError(`Cloudless couldn't read this ${KIND_LABEL[kind]} file. It may be damaged.`);
  }

  content = content.replace(/\r\n?/g, "\n");
  if (kind !== "text") content = content.trim();
  if (!content.trim()) {
    throw new DocumentExtractionError(kind === "text" ? "This file is empty." : `This ${KIND_LABEL[kind]} file has no text to read.`);
  }
  return { kind, ...truncate(content) };
}
