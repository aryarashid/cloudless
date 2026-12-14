import { open } from "node:fs/promises";

/**
 * A header-only GGUF reader. It reads the key/value metadata at the front of a model file and never
 * the weights, so it can inspect a local file or the first few MB of a remote one before download.
 * Every length is capped: the input may be any file a person picks or any link they paste.
 */

/** Reads `length` bytes at `offset`. May return fewer bytes at the end of the source. */
export type ByteSource = (offset: number, length: number) => Promise<Buffer>;

export interface GgufMetadata {
  version: number;
  tensorCount: number;
  /** `general.architecture`, for example "llama", "qwen3", "gemma3". */
  architecture: string | null;
  name: string | null;
  /** `general.size_label`, for example "8B" or "30B-A3B". */
  sizeLabel: string | null;
  /** `general.type`: "model", or "mmproj"/"adapter" for files that are not a chat model. */
  fileType: string | null;
  contextLength: number | null;
  blockCount: number | null;
  embeddingLength: number | null;
  headCount: number | null;
  headCountKv: number | null;
  keyLength: number | null;
  valueLength: number | null;
  expertCount: number | null;
  expertUsedCount: number | null;
  /** Total pieces when the model is split across several files. */
  splitCount: number | null;
  hasChatTemplate: boolean;
  /** Whether the chat template mentions thinking/reasoning blocks. */
  templateMentionsThinking: boolean;
  /** What the chat template lets the caller set for thinking. */
  thinkingControls: ThinkingControls;
  /** `general.file_type` enum from llama.cpp (15 is Q4_K_M, for example). */
  quantizationType: number | null;
}

export class GgufError extends Error {}

const MAGIC = 0x46554747; // "GGUF" little-endian
const MAX_KV_COUNT = 100_000;
const MAX_KEY_BYTES = 1024;
/** Strings we keep (names, labels). Longer values are skipped, never buffered. */
const MAX_KEPT_STRING_BYTES = 4096;
/** The chat template is scanned in pieces up to this size. */
const MAX_TEMPLATE_BYTES = 512 * 1024;
const MAX_ARRAY_ITEMS = 50_000_000;
/** Stop reading after this much header. Real headers are a few MB (tokenizer vocab). */
export const MAX_HEADER_BYTES = 96 * 1024 * 1024;
const CHUNK_BYTES = 1024 * 1024;

const enum T {
  UINT8 = 0,
  INT8 = 1,
  UINT16 = 2,
  INT16 = 3,
  UINT32 = 4,
  INT32 = 5,
  FLOAT32 = 6,
  BOOL = 7,
  STRING = 8,
  ARRAY = 9,
  UINT64 = 10,
  INT64 = 11,
  FLOAT64 = 12,
}

const FIXED_SIZE: Record<number, number> = {
  [T.UINT8]: 1,
  [T.INT8]: 1,
  [T.UINT16]: 2,
  [T.INT16]: 2,
  [T.UINT32]: 4,
  [T.INT32]: 4,
  [T.FLOAT32]: 4,
  [T.BOOL]: 1,
  [T.UINT64]: 8,
  [T.INT64]: 8,
  [T.FLOAT64]: 8,
};

/** A forward-only reader over a ByteSource that keeps at most one chunk in memory. */
class Cursor {
  private buf: Buffer = Buffer.alloc(0);
  private bufStart = 0;
  pos = 0;

  constructor(private readonly source: ByteSource) {}

  private async ensure(n: number): Promise<void> {
    if (this.pos + n > MAX_HEADER_BYTES) throw new GgufError("The model's header is larger than expected.");
    const have = this.bufStart + this.buf.length - this.pos;
    if (this.pos >= this.bufStart && have >= n) return;
    const want = Math.max(n, CHUNK_BYTES);
    const chunk = await this.source(this.pos, want);
    if (chunk.length < n) throw new GgufError("The file ended before its header did.");
    this.buf = chunk;
    this.bufStart = this.pos;
  }

  async bytes(n: number): Promise<Buffer> {
    await this.ensure(n);
    const start = this.pos - this.bufStart;
    this.pos += n;
    return this.buf.subarray(start, start + n);
  }

  async skip(n: number): Promise<void> {
    if (n < 0 || this.pos + n > MAX_HEADER_BYTES) throw new GgufError("The model's header is larger than expected.");
    this.pos += n;
  }

  async u32(): Promise<number> {
    return (await this.bytes(4)).readUInt32LE(0);
  }

  async u64(): Promise<number> {
    const value = (await this.bytes(8)).readBigUInt64LE(0);
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new GgufError("The model's header has a value out of range.");
    return Number(value);
  }
}

async function readScalar(cursor: Cursor, type: number): Promise<number | boolean> {
  const b = await cursor.bytes(FIXED_SIZE[type]!);
  switch (type) {
    case T.UINT8:
      return b.readUInt8(0);
    case T.INT8:
      return b.readInt8(0);
    case T.UINT16:
      return b.readUInt16LE(0);
    case T.INT16:
      return b.readInt16LE(0);
    case T.UINT32:
      return b.readUInt32LE(0);
    case T.INT32:
      return b.readInt32LE(0);
    case T.FLOAT32:
      return b.readFloatLE(0);
    case T.BOOL:
      return b.readUInt8(0) !== 0;
    case T.UINT64: {
      const v = b.readBigUInt64LE(0);
      return v > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(v);
    }
    case T.INT64:
      return Number(b.readBigInt64LE(0));
    case T.FLOAT64:
      return b.readDoubleLE(0);
    default:
      throw new GgufError("The model's header has an unknown value type.");
  }
}

/** Reads a string, keeping it only when short enough; otherwise skips it and returns null. */
async function readString(cursor: Cursor, keep = MAX_KEPT_STRING_BYTES): Promise<string | null> {
  const length = await cursor.u64();
  if (length > keep) {
    await cursor.skip(length);
    return null;
  }
  return (await cursor.bytes(length)).toString("utf8");
}

/** Skips any value without buffering it (tokenizer arrays can hold hundreds of thousands of entries). */
async function skipValue(cursor: Cursor, type: number): Promise<void> {
  if (type === T.STRING) {
    await cursor.skip(await cursor.u64());
    return;
  }
  if (type === T.ARRAY) {
    const itemType = await cursor.u32();
    const count = await cursor.u64();
    if (count > MAX_ARRAY_ITEMS) throw new GgufError("The model's header has an array that is too long.");
    const fixed = FIXED_SIZE[itemType];
    if (fixed !== undefined) {
      await cursor.skip(fixed * count);
      return;
    }
    if (itemType === T.STRING || itemType === T.ARRAY) {
      for (let i = 0; i < count; i += 1) await skipValue(cursor, itemType);
      return;
    }
    throw new GgufError("The model's header has an unknown value type.");
  }
  const fixed = FIXED_SIZE[type];
  if (fixed === undefined) throw new GgufError("The model's header has an unknown value type.");
  await cursor.skip(fixed);
}

const INTEGER_TYPES = new Set<number>([T.UINT8, T.INT8, T.UINT16, T.INT16, T.UINT32, T.INT32, T.UINT64, T.INT64]);

/** Reads a short integer array and returns its average, or skips it and returns null. */
async function readIntArrayAverage(cursor: Cursor): Promise<number | null> {
  const itemType = await cursor.u32();
  const count = await cursor.u64();
  if (!INTEGER_TYPES.has(itemType) || count === 0 || count > 4096) {
    const fixed = FIXED_SIZE[itemType];
    if (fixed !== undefined && count <= MAX_ARRAY_ITEMS) {
      await cursor.skip(fixed * count);
      return null;
    }
    throw new GgufError("The model's header has an array Cloudless can't read.");
  }
  let total = 0;
  for (let i = 0; i < count; i += 1) total += Number(await readScalar(cursor, itemType));
  return total / count;
}

const THINKING = /<think>|enable_thinking|reasoning_content|thinking/i;

/** How a model's chat template lets the caller steer its thinking. */
export interface ThinkingControls {
  /** The template reads `enable_thinking`, so thinking can be turned on and off. */
  toggle: boolean;
  efforts: string[];
  /** The literal the template accepts to stop thinking. */
  offEffort?: string;
  /**
   * The template prints the thinking setting before the conversation (Qwen 4's "Reasoning effort is
   * set to ..." system line, gpt-oss's "Reasoning:"). Changing the setting then changes the start of
   * the prompt, and the engine has to read the whole conversation again.
   */
  promptHead?: boolean;
}

const EFFORT_ORDER = ["minimal", "low", "medium", "high", "xhigh", "max"];

/** Recognize explicit template controls. Unknown effort conventions stay on Automatic. */
export function thinkingControlsFromTemplate(template?: string | null): ThinkingControls {
  const controls = thinkingControlsFromSource((template ?? "").replace(/{#[\s\S]*?#}/g, ""));
  return thinkingSettingInPromptHead(template) ? { ...controls, promptHead: true } : controls;
}

/**
 * Whether the template prints a thinking variable before its first loop over the messages. Only
 * printed expressions count: a check that raises on a bad value leaves the prompt unchanged.
 */
export function thinkingSettingInPromptHead(template?: string | null): boolean {
  const source = (template ?? "").replace(/{#[\s\S]*?#}/g, "");
  const loop = source.search(/{%-?\s*for\s+\w+\s+in\s+messages\b/);
  if (loop <= 0) return false;
  const prints = source.slice(0, loop).match(/{{[\s\S]*?}}/g) ?? [];
  return prints.some(expression =>
    /\b(?:enable_thinking|reasoning_effort|thinking_mode|effort)\b/.test(expression.replace(/"[^"]*"|'[^']*'/g, "")));
}

function thinkingControlsFromSource(source: string): ThinkingControls {
  const expressions = source.match(/{(?:%[\s\S]*?%|{[\s\S]*?})}/g)?.join("\n") ?? "";
  const variables = expressions.replace(/"[^"]*"|'[^']*'/g, "");
  const toggle = /\benable_thinking\b/.test(variables);
  if (!/\breasoning_effort\b/.test(variables)) return { toggle, efforts: [] };

  // Qwen 4 rejects values outside this literal list. An arbitrary Jinja expression need not
  // follow the same convention, so never infer a list from partial matches or example text.
  const guard = /\breasoning_effort\s+not\s+in\s*[(\[]([^\])]+)[)\]]\s*-?%}\s*{{-?\s*raise_exception\b/.exec(expressions);
  const literals = guard?.[1];
  if (literals && /^\s*(?:['"][a-z][a-z_-]*['"]\s*,\s*)*['"][a-z][a-z_-]*['"]\s*,?\s*$/.test(literals)) {
    const values = [...literals.matchAll(/['"]([a-z_-]+)['"]/g)].map(match => match[1]!);
    const offEffort = values.find(value => value === "off" || value === "none");
    return { toggle, efforts: EFFORT_ORDER.filter(value => values.includes(value)), offEffort };
  }
  // The gpt-oss Harmony template prints the effort in its system message without an enum guard.
  const harmony = source.includes("<|start|>") && source.includes("<|channel|>") && source.includes("Reasoning:");
  return { toggle, efforts: harmony && !/\breasoning_effort\s+(?:not\s+)?in\b/.test(variables) ? ["low", "medium", "high"] : [] };
}

/** Parses the GGUF header from any byte source. Throws GgufError for anything that is not a GGUF model header. */
export async function readGgufMetadata(source: ByteSource): Promise<GgufMetadata> {
  const cursor = new Cursor(source);
  if ((await cursor.u32()) !== MAGIC) throw new GgufError("This is not a GGUF model file.");
  const version = await cursor.u32();
  if (version < 2 || version > 3) throw new GgufError(`This GGUF file uses version ${version}, which Cloudless can't read.`);
  const tensorCount = await cursor.u64();
  const kvCount = await cursor.u64();
  if (kvCount > MAX_KV_COUNT) throw new GgufError("The model's header has too many entries.");

  const numbers = new Map<string, number>();
  const strings = new Map<string, string>();
  let hasChatTemplate = false;
  let templateMentionsThinking = false;
  let thinkingControls = thinkingControlsFromTemplate(null);

  for (let i = 0; i < kvCount; i += 1) {
    const keyLength = await cursor.u64();
    if (keyLength > MAX_KEY_BYTES) throw new GgufError("The model's header has a key that is too long.");
    const key = (await cursor.bytes(keyLength)).toString("utf8");
    const type = await cursor.u32();
    if (type === T.STRING) {
      if (key === "tokenizer.chat_template") {
        hasChatTemplate = true;
        const template = await readString(cursor, MAX_TEMPLATE_BYTES);
        templateMentionsThinking = template !== null && THINKING.test(template);
        thinkingControls = thinkingControlsFromTemplate(template);
        continue;
      }
      const value = await readString(cursor);
      if (value !== null) strings.set(key, value);
      continue;
    }
    if (type === T.ARRAY) {
      // Some models (Gemma 4) give the KV head count per layer. Keep the average; skip every other array.
      if (key.endsWith(".attention.head_count_kv")) {
        const average = await readIntArrayAverage(cursor);
        if (average !== null) numbers.set(key, average);
        continue;
      }
      await skipValue(cursor, type);
      continue;
    }
    if (FIXED_SIZE[type] === undefined) throw new GgufError("The model's header has an unknown value type.");
    const value = await readScalar(cursor, type);
    if (typeof value === "number" && Number.isFinite(value)) numbers.set(key, value);
  }

  const architecture = strings.get("general.architecture") ?? null;
  const arch = (suffix: string): number | null => {
    if (!architecture) return null;
    const value = numbers.get(`${architecture}.${suffix}`);
    return typeof value === "number" && value >= 0 ? value : null;
  };

  return {
    version,
    tensorCount,
    architecture,
    name: strings.get("general.name") ?? null,
    sizeLabel: strings.get("general.size_label") ?? null,
    fileType: strings.get("general.type") ?? null,
    contextLength: arch("context_length"),
    blockCount: arch("block_count"),
    embeddingLength: arch("embedding_length"),
    headCount: arch("attention.head_count"),
    headCountKv: arch("attention.head_count_kv"),
    keyLength: arch("attention.key_length"),
    valueLength: arch("attention.value_length"),
    expertCount: arch("expert_count"),
    expertUsedCount: arch("expert_used_count"),
    splitCount: numbers.get("split.count") ?? null,
    hasChatTemplate,
    templateMentionsThinking,
    thinkingControls,
    quantizationType: numbers.get("general.file_type") ?? null,
  };
}

/** A ByteSource over a local file. Close it when done. */
export async function fileByteSource(filePath: string): Promise<{ source: ByteSource; close: () => Promise<void> }> {
  const handle = await open(filePath, "r");
  return {
    source: async (offset, length) => {
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, offset);
      return buffer.subarray(0, bytesRead);
    },
    close: () => handle.close(),
  };
}

/**
 * A ByteSource over HTTP ranged requests, for reading a remote model's header before download.
 * Reads ahead in large ranges so a typical header needs one to three requests.
 */
export function httpByteSource(
  url: string,
  init: { headers?: Record<string, string>; signal?: AbortSignal } = {},
  fetchImpl: typeof fetch = fetch,
): ByteSource {
  return async (offset, length) => {
    const span = Math.max(length, 8 * CHUNK_BYTES);
    const response = await fetchImpl(url, {
      headers: { ...init.headers, Range: `bytes=${offset}-${offset + span - 1}` },
      redirect: "follow",
      ...(init.signal ? { signal: init.signal } : {}),
    });
    if (response.status !== 206 && response.status !== 200) {
      await response.body?.cancel().catch(() => undefined);
      throw new GgufError(`The download server replied ${response.status} while reading the model's header.`);
    }
    // A server that ignores Range sends the whole file. Never buffer a model's weights to read its header.
    const declared = Number(response.headers.get("content-length") ?? "0");
    if (response.status === 200 && (!Number.isFinite(declared) || declared === 0 || declared > MAX_HEADER_BYTES)) {
      await response.body?.cancel().catch(() => undefined);
      throw new GgufError("The download server doesn't allow reading part of a file, so Cloudless can't check the model first.");
    }
    const body = Buffer.from(await response.arrayBuffer());
    // A server that ignores Range sends the whole file from byte 0.
    return response.status === 200 ? body.subarray(offset, offset + span) : body;
  };
}

/** llama.cpp `general.file_type` values, for a plain label when the file name has none. */
const FILE_TYPE_LABELS: Record<number, string> = {
  0: "F32",
  1: "F16",
  2: "Q4_0",
  3: "Q4_1",
  7: "Q8_0",
  8: "Q5_0",
  9: "Q5_1",
  10: "Q2_K",
  11: "Q3_K_S",
  12: "Q3_K_M",
  13: "Q3_K_L",
  14: "Q4_K_S",
  15: "Q4_K_M",
  16: "Q5_K_S",
  17: "Q5_K_M",
  18: "Q6_K",
  19: "IQ2_XXS",
  20: "IQ2_XS",
  21: "Q2_K_S",
  22: "IQ3_XS",
  23: "IQ3_XXS",
  24: "IQ1_S",
  25: "IQ4_NL",
  26: "IQ3_S",
  27: "IQ3_M",
  28: "IQ2_S",
  29: "IQ2_M",
  30: "IQ4_XS",
  31: "IQ1_M",
  32: "BF16",
  36: "TQ1_0",
  37: "TQ2_0",
  38: "MXFP4",
};

export function quantizationLabel(meta: Pick<GgufMetadata, "quantizationType">, fileName = ""): string {
  const fromName = /(?:^|[-_.])((?:UD-)?(?:I?Q\d(?:_[A-Z0-9]+)*|F16|BF16|F32|MXFP4|TQ\d_\d))(?=[-_.]|$)/i.exec(fileName);
  if (fromName) return fromName[1]!.toUpperCase();
  if (meta.quantizationType !== null && FILE_TYPE_LABELS[meta.quantizationType]) return FILE_TYPE_LABELS[meta.quantizationType]!;
  return "GGUF";
}
