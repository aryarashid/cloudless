export type Value =
  | { t: "u32"; v: number }
  | { t: "str"; v: string }
  | { t: "strs"; v: string[] }
  | { t: "i32s"; v: number[] };

export function ggufHeader(entries: Record<string, Value>, magic = "GGUF"): Buffer {
  const parts: Buffer[] = [];
  const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); parts.push(b); };
  const u64 = (n: number) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); parts.push(b); };
  const str = (s: string) => { const b = Buffer.from(s, "utf8"); u64(b.length); parts.push(b); };
  parts.push(Buffer.from(magic, "ascii"));
  u32(3);
  u64(0);
  u64(Object.keys(entries).length);
  for (const [key, value] of Object.entries(entries)) {
    str(key);
    if (value.t === "u32") { u32(4); u32(value.v); }
    if (value.t === "str") { u32(8); str(value.v); }
    if (value.t === "strs") { u32(9); u32(8); u64(value.v.length); value.v.forEach(str); }
    if (value.t === "i32s") { u32(9); u32(5); u64(value.v.length); for (const n of value.v) { const b = Buffer.alloc(4); b.writeInt32LE(n); parts.push(b); } }
  }
  return Buffer.concat(parts);
}
