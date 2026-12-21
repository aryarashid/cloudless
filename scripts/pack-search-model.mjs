// Rebuild the bundled English search model from its pinned upstream files.
// node scripts/pack-search-model.mjs <directory containing tokenizer.json and model.safetensors>
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

function verified(name, digest) {
  const bytes = readFileSync(join(process.argv[2], name));
  if (createHash("sha256").update(bytes).digest("hex") !== digest) throw Error("Unexpected " + name);
  return bytes;
}
const tokenizer = verified("tokenizer.json", "e67e803f624fb4d67dea1c730d06e1067e1b14d830e2c2202569e3ef0f70bb50");
const model = verified("model.safetensors", "f65d0f325faadc1e121c319e2faa41170d3fa07d8c89abd48ca5358d9a223de2");
const vocab = Buffer.from(JSON.stringify(JSON.parse(tokenizer).model.vocab));
const start = 8 + Number(model.readBigUInt64LE());
const { shape: [rows, width] } = JSON.parse(model.subarray(8, start)).embeddings;
const output = Buffer.alloc(4 + vocab.length + rows * (width + 4));
output.writeUInt32LE(vocab.length);
vocab.copy(output, 4);
let offset = 4 + vocab.length;
for (let i = 0; i < rows; i++) {
  const row = Array.from({ length: width }, (_, j) => model.readFloatLE(start + (i * width + j) * 4));
  const scale = Math.max(...row.map(Math.abs)) / 127 || 1;
  output.writeFloatLE(scale, offset);
  offset += 4;
  for (const value of row) output.writeInt8(Math.round(value / scale), offset++);
}
writeFileSync(new URL("../apps/server/resources/potion-8m.bin", import.meta.url), output);
