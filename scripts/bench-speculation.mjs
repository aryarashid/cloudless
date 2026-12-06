#!/usr/bin/env node
// Compares llama-server generation speed across launch-flag sets on the same model.
//
//   node scripts/bench-speculation.mjs --server <llama-server> --model <file.gguf> \
//     [--rounds 2] [--arms base,shipped] [--workloads chat,rewrite] [--temperature 0.7] [--cpu] [--dump dir]
//
// Each arm runs as its own llama-server. Requests alternate between arms, so a machine
// that heats up or slows down affects every arm the same way. Every workload and round gets
// fresh servers: ngram-mod keeps what it has seen across requests, so a server that already
// wrote a file would guess the next copy of it far better than a real first request can.
// Prints the median generated tokens per second per workload and arm, and the speed-up over
// the first arm.
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    server: { type: "string" },
    model: { type: "string" },
    rounds: { type: "string", default: "2" },
    cpu: { type: "boolean", default: false },
    arms: { type: "string" },
    workloads: { type: "string" },
    ctx: { type: "string", default: "16384" },
    // 0 is greedy, so arms write nearly the same text. The app samples at 0.7.
    temperature: { type: "string", default: "0" },
    dump: { type: "string" },
  },
});
if (!values.server || !values.model) {
  console.error("usage: bench-speculation.mjs --server <llama-server> --model <file.gguf> [--rounds N] [--arms a,b] [--workloads a,b] [--temperature T] [--cpu] [--dump dir]");
  process.exit(2);
}

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const source = (file) => readFileSync(join(repo, file), "utf8");

// The flag sets compared. The first one picked is the baseline. "shipped" is what
// buildServerArgs in apps/server/src/runtime/llamaRuntime.ts passes.
const ARMS = {
  base: [],
  "ngram-mod": ["--spec-type", "ngram-mod"],
  shipped: ["--spec-type", "ngram-mod", "--spec-ngram-mod-n-match", "32"],
};
const armNames = values.arms ? values.arms.split(",") : Object.keys(ARMS);
for (const name of armNames) if (!ARMS[name]) throw new Error(`Unknown arm ${name}. Known: ${Object.keys(ARMS).join(", ")}`);

const diffTs = source("apps/web/src/lib/diff.ts");
const downloadTs = source("apps/web/src/lib/download.ts");
// Numbered the way the read tool numbers a file (sliceNumberedLines in apps/server/src/runtime/outputStore.ts).
function numbered(text) {
  const lines = text.replace(/\n$/, "").split("\n");
  const width = String(lines.length).length;
  return lines.map((line, i) => `${String(i + 1).padStart(width)}| ${line}`).join("\n");
}
const tool = (name, description, properties) => ({
  type: "function",
  function: { name, description, parameters: { type: "object", properties, required: Object.keys(properties) } },
});
const WORKLOADS = {
  chat: {
    maxTokens: 400,
    prompts: [
      "Explain in about 300 words why the sky is blue.",
      "Write a short story of about 300 words about a lighthouse keeper.",
      "Give me 10 tips for better sleep, a sentence or two each.",
      "Compare cats and dogs as pets in about 250 words.",
    ],
  },
  // A whole-file rewrite of a file pasted into the chat.
  rewrite: {
    maxTokens: 2500,
    prompts: [
      `Here is a file:\n\n\`\`\`ts\n${diffTs}\n\`\`\`\n\nAdd a short JSDoc comment above every exported function that does not have one. Change nothing else. Reply with the full updated file in one code block.`,
    ],
  },
  // The same rewrite the way a linked-folder chat runs it: the read result arrives as JSON with
  // numbered lines, and the model saves the file through a write tool call. The file never
  // appears word for word in the chat, so ngram-mod has nothing to copy and this stays near 1x.
  folderrewrite: {
    maxTokens: 2500,
    prompts: [[
      { role: "user", content: "In diff.ts, add a short JSDoc comment above every exported function that does not have one. Change nothing else, and save the whole file with workspace_write_file." },
      { role: "assistant", content: "", tool_calls: [{ id: "call_1", type: "function", function: { name: "workspace_read_file", arguments: JSON.stringify({ path: "diff.ts" }) } }] },
      { role: "tool", tool_call_id: "call_1", content: JSON.stringify({ ok: true, path: "diff.ts", totalLines: diffTs.split("\n").length, content: numbered(diffTs) }) },
    ]],
    tools: [
      tool("workspace_read_file", "Read a file in the linked folder with line numbers.", { path: { type: "string" } }),
      tool("workspace_write_file", "Write the full contents of a file in the linked folder.", { path: { type: "string" }, content: { type: "string" } }),
    ],
  },
  // An exact-text edit, as the edit_file tool asks for: quote the old lines, then the new ones.
  edit: {
    maxTokens: 1200,
    prompts: [
      `Here is a file:\n\n\`\`\`ts\n${downloadTs}\n\`\`\`\n\nRename every variable called \`response\` to \`res\`. Reply with one JSON object per change, each with "old_text" (the exact original lines) and "new_text".`,
    ],
  },
  // New code with nothing to copy from, to check speculation does not slow it down.
  novel: {
    maxTokens: 1200,
    prompts: ["Write a single-file HTML page for a pomodoro timer with start, pause and reset buttons and a progress ring. Reply with the code only."],
  },
};
const picked = values.workloads ? values.workloads.split(",") : Object.keys(WORKLOADS);
for (const name of picked) if (!WORKLOADS[name]) throw new Error(`Unknown workload ${name}. Known: ${Object.keys(WORKLOADS).join(", ")}`);

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer().once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

async function startArm(name) {
  const port = await freePort();
  const args = [
    "--model", values.model, "--host", "127.0.0.1", "--port", String(port),
    "--ctx-size", values.ctx, "--jinja", "--parallel", "1", "--no-webui",
    ...(values.cpu ? ["-ngl", "0", "--threads", "4"] : ["-ngl", "99", "--flash-attn", "on"]),
    ...ARMS[name],
  ];
  const child = spawn(values.server, args, { stdio: "ignore" });
  const exited = new Promise((resolve) => child.once("exit", resolve));
  return { name, port, child, exited };
}

async function waitHealthy(arm) {
  for (let i = 0; i < 600; i++) {
    if (arm.child.exitCode !== null) throw new Error(`${arm.name} exited while loading`);
    try {
      const res = await fetch(`http://127.0.0.1:${arm.port}/health`);
      if (res.ok && arm.child.exitCode === null) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`${arm.name} did not load`);
}

async function complete(arm, prompt, maxTokens, seed, tools) {
  const res = await fetch(`http://127.0.0.1:${arm.port}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      messages: typeof prompt === "string" ? [{ role: "user", content: prompt }] : prompt,
      ...(tools ? { tools } : {}),
      max_tokens: maxTokens,
      temperature: Number(values.temperature),
      seed,
      cache_prompt: false,
      chat_template_kwargs: { enable_thinking: false },
    }),
  });
  if (!res.ok) throw new Error(`${arm.name}: HTTP ${res.status} ${await res.text()}`);
  const body = await res.json();
  const t = body.timings;
  const message = body.choices[0].message;
  const text = [message.content ?? "", ...(message.tool_calls ?? []).map((c) => `${c.function.name} ${c.function.arguments}`)].join("\n");
  const drafted = t.draft_n ? `, ${t.draft_n_accepted}/${t.draft_n} drafted accepted` : "";
  return { tps: t.predicted_per_second, tokens: t.predicted_n, drafted, text };
}

let arms = [];
const stopAll = () => arms.forEach((arm) => arm.child.kill());
process.on("exit", stopAll);
const results = {};
const rounds = Number(values.rounds);
try {
  for (const [workload, { maxTokens, prompts, tools }] of Object.entries(WORKLOADS).filter(([name]) => picked.includes(name))) {
    for (let round = 0; round < rounds; round++) {
      arms = await Promise.all(armNames.map(startArm));
      await Promise.all(arms.map(waitHealthy));
      for (const [p, prompt] of prompts.entries()) {
        const seed = 1000 + round * 31 + p;
        // Alternate which arm goes first so neither always runs on a warmer machine.
        const order = round % 2 === 0 ? arms : [...arms].reverse();
        for (const arm of order) {
          const r = await complete(arm, prompt, maxTokens, seed, tools);
          ((results[workload] ??= {})[arm.name] ??= []).push(r.tps);
          if (values.dump) {
            mkdirSync(values.dump, { recursive: true });
            writeFileSync(join(values.dump, `${workload}-${arm.name}-${round}-${p}.txt`), r.text);
          }
          console.error(`${workload} ${arm.name} round ${round}: ${r.tps.toFixed(1)} tok/s, ${r.tokens} tokens${r.drafted}`);
        }
      }
      stopAll();
      await Promise.all(arms.map((arm) => arm.exited));
    }
  }
  const median = (xs) => {
    const sorted = [...xs].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  };
  const baseline = armNames[0];
  console.log(`workload       ${armNames.map((a) => a.padStart(14)).join(" ")}  (median tokens/s, speed-up vs ${baseline})`);
  for (const [workload, byArm] of Object.entries(results)) {
    const base = median(byArm[baseline]);
    const cells = armNames.map((a) => {
      const m = median(byArm[a]);
      return `${m.toFixed(1)} (${(m / base).toFixed(2)}x)`.padStart(14);
    });
    console.log(`${workload.padEnd(13)}  ${cells.join(" ")}`);
  }
} finally {
  stopAll();
}
