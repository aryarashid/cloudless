#!/usr/bin/env node
// Compares llama-server generation speed across launch-flag sets on the same model.
//
//   node scripts/bench-speculation.mjs --server <llama-server> --model <file.gguf> \
//     [--rounds 2] [--arms base,shipped] [--workloads chat,rewrite] [--cpu]
//
// Each arm runs as its own llama-server. Requests alternate between arms, so a machine
// that heats up or slows down affects every arm the same way. Prints the median
// generated tokens per second per workload and arm, and the speed-up over the first arm.
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { readFileSync } from "node:fs";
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
  },
});
if (!values.server || !values.model) {
  console.error("usage: bench-speculation.mjs --server <llama-server> --model <file.gguf> [--rounds N] [--arms a,b] [--workloads a,b] [--cpu]");
  process.exit(2);
}

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const source = (file) => readFileSync(join(repo, file), "utf8");

// The flag sets compared. The first one picked is the baseline. "shipped" is what
// buildServerArgs in apps/server/src/runtime/llamaRuntime.ts passes on Metal and CUDA.
const ARMS = {
  base: [],
  "ngram-mod": ["--spec-type", "ngram-mod"],
  shipped: ["--spec-type", "ngram-mod", "--spec-ngram-mod-n-match", "32"],
};
const armNames = values.arms ? values.arms.split(",") : Object.keys(ARMS);
for (const name of armNames) if (!ARMS[name]) throw new Error(`Unknown arm ${name}. Known: ${Object.keys(ARMS).join(", ")}`);

const diffTs = source("apps/web/src/lib/diff.ts");
const downloadTs = source("apps/web/src/lib/download.ts");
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
  // A whole-file rewrite with a small change, as the write_file tool asks for.
  rewrite: {
    maxTokens: 2500,
    prompts: [
      `Here is a file:\n\n\`\`\`ts\n${diffTs}\n\`\`\`\n\nAdd a short JSDoc comment above every exported function that does not have one. Change nothing else. Reply with the full updated file in one code block.`,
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

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer().once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

function startArm(name, port) {
  const args = [
    "--model", values.model, "--host", "127.0.0.1", "--port", String(port),
    "--ctx-size", values.ctx, "--jinja", "--parallel", "1", "--no-webui",
    ...(values.cpu ? ["-ngl", "0", "--threads", "4"] : ["-ngl", "99", "--flash-attn", "on"]),
    ...ARMS[name],
  ];
  const child = spawn(values.server, args, { stdio: "ignore" });
  return { name, port, child };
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

async function complete(arm, prompt, maxTokens, seed) {
  const res = await fetch(`http://127.0.0.1:${arm.port}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      messages: [{ role: "user", content: prompt }],
      max_tokens: maxTokens,
      // Greedy, so every arm writes nearly the same text and the speeds compare like for like.
      temperature: 0,
      seed,
      cache_prompt: false,
      chat_template_kwargs: { enable_thinking: false },
    }),
  });
  if (!res.ok) throw new Error(`${arm.name}: HTTP ${res.status} ${await res.text()}`);
  const body = await res.json();
  return { tps: body.timings.predicted_per_second, tokens: body.timings.predicted_n, text: body.choices[0].message.content };
}

const arms = [];
for (const name of armNames) arms.push(startArm(name, await freePort()));
const stopAll = () => arms.forEach((arm) => arm.child.kill());
process.on("exit", stopAll);
try {
  await Promise.all(arms.map(waitHealthy));
  const results = {};
  const rounds = Number(values.rounds);
  const picked = values.workloads ? values.workloads.split(",") : Object.keys(WORKLOADS);
  for (const name of picked) if (!WORKLOADS[name]) throw new Error(`Unknown workload ${name}. Known: ${Object.keys(WORKLOADS).join(", ")}`);
  for (const [workload, { maxTokens, prompts }] of Object.entries(WORKLOADS).filter(([name]) => picked.includes(name))) {
    for (let round = 0; round < rounds; round++) {
      for (const [p, prompt] of prompts.entries()) {
        const seed = 1000 + round * 31 + p;
        // Alternate which arm goes first so neither always runs on a warmer machine.
        const order = round % 2 === 0 ? arms : [...arms].reverse();
        for (const arm of order) {
          const r = await complete(arm, prompt, maxTokens, seed);
          ((results[workload] ??= {})[arm.name] ??= []).push(r.tps);
          console.error(`${workload} ${arm.name} round ${round}: ${r.tps.toFixed(1)} tok/s, ${r.tokens} tokens`);
        }
      }
    }
  }
  const median = (xs) => {
    const sorted = [...xs].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  };
  const baseline = arms[0].name;
  console.log(`workload  ${arms.map((a) => a.name.padStart(12)).join(" ")}  (median tokens/s, speed-up vs ${baseline})`);
  for (const [workload, byArm] of Object.entries(results)) {
    const base = median(byArm[baseline]);
    const cells = arms.map((a) => {
      const m = median(byArm[a.name]);
      return `${m.toFixed(1)} (${(m / base).toFixed(2)}x)`.padStart(12);
    });
    console.log(`${workload.padEnd(8)}  ${cells.join(" ")}`);
  }
} finally {
  stopAll();
}
