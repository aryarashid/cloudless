// Run after pnpm build. This measures the storage work before inference, not model speed.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { cpus, tmpdir, totalmem } from "node:os";
import { join } from "node:path";
import { getHeapStatistics } from "node:v8";
import { CloudlessDatabase } from "../apps/server/dist/storage/database.js";

const directory = mkdtempSync(join(tmpdir(), "cloudless-bench-"));
const db = new CloudlessDatabase(join(directory, "benchmark.db"));
const measure = (run, count = 20) => {
  const samples = [];
  for (let i = 0; i < count; i++) {
    const start = performance.now();
    run(i);
    samples.push(performance.now() - start);
  }
  const cold = samples.shift();
  samples.sort((a, b) => a - b);
  return { firstMs: +cold.toFixed(2), repeatMedianMs: +samples[Math.floor(samples.length / 2)].toFixed(2) };
};

try {
  const chat = db.createConversation("auto", "Long conversation");
  for (let i = 0; i < 1000; i++) {
    db.addMessage({ conversationId: chat.id, role: "user", content: "Summarize section " + i });
    db.addMessage({ conversationId: chat.id, role: "assistant", content: "Summary ".repeat(128) + i,
      reasoning: "Notes about this section. ".repeat(320) });
  }
  const history = measure(() => {
    const messages = db.listMessages(chat.id, { forPrompt: true });
    assert.equal(messages.length, 2000);
    assert.ok(messages.at(-1).content.endsWith("999"));
  });
  const collection = "Plans";
  const start = performance.now();
  for (let file = 0; file < 20; file++) {
    const content = Array.from({ length: 200 }, (_, i) =>
      "[Page " + (i + 1) + "]\nPolicy " + (file * 200 + i) + " defines vacation days. " +
      "Employees request paid leave from the human resources team. ".repeat(11)).join("\n");
    const { files } = db.library({ action: "add", collection, name: file + ".txt", content });
    assert.equal(files.at(-1).passages, 200);
  }
  const indexMs = Math.round(performance.now() - start);
  const search = measure(i => {
    const { hits } = db.library({ action: "search", collection, query: "vacation policy " + (i * 200 + i) });
    assert.equal(hits[0].name, i + ".txt");
    assert.equal(hits[0].page, i + 1);
  });
  console.log(JSON.stringify({ cpu: cpus()[0]?.model, ramGiB: Math.round(totalmem() / 2 ** 30),
    heapLimitMiB: Math.round(getHeapStatistics().heap_size_limit / 2 ** 20),
    history2000: history, indexMs, search4000: search }));
} finally {
  db.close();
  rmSync(directory, { recursive: true, force: true });
}
