import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import type { LibraryHit, LibraryResult } from "@cloudless/shared";
import { StoreValidationError } from "./database.js";

const width = 256;
let model: { vocab: Map<string, number>; weights: Buffer } | undefined;

function loadModel() {
  if (model) return model;
  const url = import.meta.url.endsWith("/server.mjs") ? "./potion-8m.bin" : "../../resources/potion-8m.bin";
  const data = readFileSync(new URL(url, import.meta.url));
  const start = 4 + data.readUInt32LE();
  const vocab: Record<string, number> = JSON.parse(data.toString("utf8", 4, start));
  model = { vocab: new Map(Object.entries(vocab)), weights: data.subarray(start) };
  return model;
}

function words(text: string) {
  return text.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "").match(/[\p{L}\p{N}]+/gu) ?? [];
}

// Greedy WordPiece tokenization and normalized mean pooling. Keep the original
// per-token magnitudes, which encode the model's frequency weighting.
function embed(tokens: string[]) {
  const { vocab, weights } = loadModel();
  const summed = new Float32Array(width);
  for (const token of tokens) {
    if (token.length > 100) continue;
    const ids: number[] = [];
    for (let i = 0; i < token.length;) {
      let end = token.length;
      let id: number | undefined;
      while (end > i) {
        id = vocab.get((i ? "##" : "") + token.slice(i, end));
        if (id !== undefined) break;
        end--;
      }
      if (id === undefined) { ids.length = 0; break; }
      ids.push(id);
      i = end;
    }
    for (const id of ids) {
      const offset = id * (width + 4);
      const scale = weights.readFloatLE(offset);
      for (let j = 0; j < width; j++) summed[j] = summed[j]! + scale * weights.readInt8(offset + 4 + j);
    }
  }
  const norm = Math.hypot(...summed) || 1;
  return summed.map(x => x / norm);
}

function excerpts(content: string) {
  const chunks: Omit<LibraryHit, "name">[] = [];
  let page: number | null = null;
  for (const part of content.split(/^(?=\[Page \d+\]\r?$)/m)) {
    const heading = /^\[Page (\d+)\]\r?\n/.exec(part);
    if (heading) page = Number(heading[1]);
    let rest = part.slice(heading?.[0].length ?? 0).trim();
    while (rest) {
      const window = rest.slice(0, 800);
      const boundary = Math.max(window.lastIndexOf(". "), window.lastIndexOf("\n"), window.lastIndexOf(" "));
      const end = rest.length <= 800 ? rest.length : boundary > 400 ? boundary + 1 : 800;
      chunks.push({ page, passage: chunks.length + 1, text: rest.slice(0, end).trim() });
      if (chunks.length > 600) throw new StoreValidationError(400, "Split this document into smaller files.");
      rest = rest.slice(end).trimStart();
    }
  }
  return chunks;
}

function search(db: DatabaseSync, collection: string, query: string): LibraryHit[] {
  const terms = words(query).filter(t => !/^(a|the|how|does|what|is|are|in|of|my|and|do|to|compare|between|documents|files|these|those)$/.test(t));
  const comparison = /\b(compare|versus|differences?|contrast|vs)\b/i.test(query);
  const vector = embed(terms);
  const candidates: (LibraryHit & { score: number })[] = [];
  const rows = db.prepare("SELECT name, chunks, vectors FROM library_files WHERE collection=? ORDER BY name");
  for (const row of rows.iterate(collection)) {
    const chunks: Omit<LibraryHit, "name">[] = JSON.parse(String(row.chunks));
    const vectors = Buffer.from(row.vectors as Uint8Array);
    chunks.forEach((chunk, i) => {
      const tokens = new Set(words(chunk.text));
      const exact = terms.filter(t => tokens.has(t)).length;
      let cosine = 0;
      for (let j = 0; j < width; j++) cosine += vector[j]! * vectors.readFloatLE(4 * (i * width + j));
      if (!exact && cosine < 0.24 && !(comparison && !terms.length && !i)) return;
      candidates.push({ ...chunk, name: String(row.name), score: cosine + exact / Math.max(terms.length, 1) });
    });
  }
  candidates.sort((a, b) => b.score - a.score);
  const selected: LibraryHit[] = [];
  const seen = new Set<string>();
  // Show a passage per document first so one long file cannot crowd out the other side of a comparison.
  for (const repeats of [false, true]) {
    for (const candidate of candidates) {
      if ((!repeats && seen.has(candidate.name)) || selected.includes(candidate)) continue;
      seen.add(candidate.name);
      selected.push(candidate);
      if (selected.length === 5) break;
    }
    if (selected.length === 5) break;
  }
  return selected.map(({ name, page, passage, text }) => ({ name, page, passage, text }));
}

export function library(db: DatabaseSync, body: Record<string, unknown>): LibraryResult {
  function field(key: string, max: number) {
    const text = body[key];
    if (typeof text !== "string" || !text.trim() || text.length > max || text.includes("\0") ||
        (key !== "content" && key !== "query" && /[\r\n]/.test(text))) {
      throw new StoreValidationError(400, `Invalid ${key}. Use up to ${max} characters.`);
    }
    return text.trim();
  }
  let hits: LibraryHit[] = [];
  switch (body.action) {
    case "list": break;
    case "remove":
      db.prepare("DELETE FROM library_files WHERE id=?").run(field("id", 36));
      break;
    case "add": {
      const collection = field("collection", 60);
      const name = field("name", 255);
      const content = field("content", 250000);
      if (db.prepare("SELECT 1 FROM library_files WHERE collection=? AND name=?").get(collection, name)) {
        throw new StoreValidationError(409, "A file with this name already exists. Rename it or remove the old copy.");
      }
      const chunks = excerpts(content);
      const count = db.prepare("SELECT sum(passages) AS total FROM library_files WHERE collection=?").get(collection);
      if (!chunks.length || Number(count?.total) + chunks.length > 4000) {
        throw new StoreValidationError(400, "Use a non-empty file and up to 4,000 passages per collection.");
      }
      const vectors = Buffer.alloc(chunks.length * width * 4);
      chunks.forEach(({ text }, i) => embed(words(text)).forEach((x, j) => vectors.writeFloatLE(x, 4 * (i * width + j))));
      db.prepare("INSERT INTO library_files (id, collection, name, passages, chunks, vectors) VALUES (?,?,?,?,?,?)")
        .run(randomUUID(), collection, name, chunks.length, JSON.stringify(chunks), vectors);
      break;
    }
    case "search":
      hits = search(db, field("collection", 60), field("query", 2000));
      break;
    default: throw new StoreValidationError(400, "Unknown library action.");
  }
  const files = db.prepare("SELECT id, collection, name, passages FROM library_files ORDER BY collection, name").all();
  return { files: files.map(f => ({ id: String(f.id), name: String(f.name), collection: String(f.collection), passages: Number(f.passages) })), hits };
}
