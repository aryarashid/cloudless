#!/usr/bin/env node
/*
 * Compare local model swaps before deciding whether to build soft delegation.
 * Build the shared and server packages first. Then run:
 * node scripts/time-swaps.mjs --data-dir /tmp/swaps-data --output-dir /tmp/swaps-results --models-dir ~/.cloudless/models --seed review-1
 * Both destination folders must be empty. Linked model files are only read.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { access, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { cpus, homedir, tmpdir, totalmem } from "node:os";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const help = `Usage: node scripts/time-swaps.mjs --data-dir DIR --output-dir DIR --seed TEXT [options]

  --models-dir DIR    Read installed GGUF files through links in the fresh data folder.
  --download          Download missing recommended models into the fresh data folder.
  --balanced ID       Use this installed balanced model instead of the recommendation.
  --smart ID          Use this installed smart model instead of the recommendation.
  --limit N           Run the first N of 12 prompts (1 to 12).
  --help              Show this text.

Build first: pnpm --filter @cloudless/shared build && pnpm --filter @cloudless/server build
Uses the llama engine. CLOUDLESS_LLAMA_SERVER_PATH may select its executable.
Never pass the normal app data folder. Destination folders must start empty.
The script leaves data and reports for inspection. Remove them after judging.
Only a full run on Apple silicon with 16 GB and the default trio can decide the ruling.
The seed repeats answer ordering, not model generation. Judge before opening key.json.`;

const fixtures = {
  "orders.json": JSON.stringify([
    { id: "A", units: 3, price: 12, region: "north", paid: true },
    { id: "B", units: 2, price: 20, region: "south", paid: false },
    { id: "C", units: 5, price: 8, region: "north", paid: true },
    { id: "D", units: 1, price: 30, region: "south", paid: true },
  ], null, 2) + "\n",
  "rules.md": "# Order rules\nOnly paid orders ship. North shipping is 4 per order; south is 7.\nDiscount paid orders with at least 4 units by 10 percent before shipping.\nRevenue means paid goods after discounts, excluding shipping.\n",
  "totals.mjs": "export function revenue(orders) {\n  return orders.reduce((sum, order) => sum + order.units * order.price, 0);\n}\n",
  "launch.md": "# Launch\nGoal: send the first paid orders on Friday.\nSam owns packing. Lee owns payment checks. Jo owns customer notices.\nPacking takes one day after payment checks. Notices go after packing.\nRisk: unpaid orders must not enter the shipping queue.\n",
  "notes.md": "# Meeting notes\nPayment checks finish Wednesday afternoon. Packing can start Thursday.\nThe north courier collects Friday morning. The south courier collects Monday.\nJo is unavailable Thursday. Customers need an honest dispatch date.\n",
};
const prompts = [
  "Read orders.json and rules.md. Which orders ship, and what is the total charged including shipping? Show the arithmetic.",
  "Read launch.md and notes.md. Give a three-step plan with owners and dates. Point out the promise that must change.",
  "Read totals.mjs, rules.md and orders.json. Explain the revenue bug and give the correct revenue without editing files.",
  "Fix totals.mjs so revenue follows rules.md. Use file edit tools, not commands. Explain your change briefly.",
  "Read orders.json and rules.md. Compare paid goods revenue by region and explain why gross order value is misleading.",
  "Read launch.md and notes.md. Write a short customer notice that accurately distinguishes north and south dispatch dates.",
  "Read orders.json and rules.md. If order B is paid tomorrow, how much do revenue and shipping charges each increase?",
  "Read totals.mjs and rules.md. Propose three focused test cases with exact expected results, including an unpaid order.",
  "Read launch.md, notes.md and rules.md. Name the two biggest launch risks and one practical response to each.",
  "Read orders.json and rules.md. Write a compact packing checklist that excludes unpaid orders and shows units by region.",
  "Read launch.md and notes.md. Can every customer truthfully be promised Friday dispatch? Explain the dependency chain.",
  "Read all five files. Summarize the project for a new teammate in under 120 words, including the code bug and delivery risk.",
];
const ways = { smart: "Smart alone", balanced: "Balanced alone", delegate: "Balanced with smart helper", handover: "Smart after balanced" };
const opts = {};
for (let i = 2; i < process.argv.length; i++) {
  const name = process.argv[i];
  if (name === "--help") { console.log(help); process.exit(0); }
  if (name === "--download") { opts.download = true; continue; }
  assert(["--data-dir", "--output-dir", "--models-dir", "--seed", "--limit", "--balanced", "--smart"].includes(name), `Unknown option: ${name}`);
  assert(!Object.hasOwn(opts, name.slice(2)), `Repeated option: ${name}`);
  const value = process.argv[++i];
  assert(value && !value.startsWith("--"), `Missing value for ${name}`);
  opts[name.slice(2)] = value;
}
assert(opts["data-dir"] && opts["output-dir"] && opts.seed, help);
assert(opts["models-dir"] || opts.download, "Supply --models-dir or --download.");
const limit = opts.limit === undefined ? prompts.length : Number(opts.limit);
assert(Number.isInteger(limit) && limit >= 1 && limit <= prompts.length, "--limit must be 1 to 12.");
const bundle = fileURLToPath(new URL("../apps/server/dist/server.mjs", import.meta.url));
await access(bundle).catch(() => { throw new Error("Build the shared and server packages first."); });
const expand = value => resolve(value === "~" || value.startsWith("~/") ? join(homedir(), value.slice(1)) : value);
const within = (parent, child) => { const rel = relative(parent, child); return !rel || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep)); };
async function canonical(path) {
  try { return await realpath(path); }
  catch (error) {
    if (error.code !== "ENOENT") throw error;
    const parent = resolve(path, "..");
    assert(parent !== path, "Cannot resolve destination.");
    return join(await canonical(parent), basename(path));
  }
}
const dataDir = await canonical(expand(opts["data-dir"]));
const outputDir = await canonical(expand(opts["output-dir"]));
const modelDir = opts["models-dir"] ? await realpath(expand(opts["models-dir"])) : null;
const normalDirs = [await canonical(join(homedir(), ".cloudless"))];
if (process.env.CLOUDLESS_DATA_DIR?.trim()) normalDirs.push(await canonical(expand(process.env.CLOUDLESS_DATA_DIR.trim())));
for (const dir of normalDirs) {
  assert(!within(dir, dataDir) && !within(dataDir, dir), "The data folder overlaps the normal app data folder.");
  assert(!within(dir, outputDir) && !within(outputDir, dir), "The output folder overlaps the normal app data folder.");
}
assert(!within(dataDir, outputDir) && !within(outputDir, dataDir), "Data and output folders must be separate.");
if (modelDir) assert(!within(dataDir, modelDir) && !within(outputDir, modelDir) && !within(modelDir, dataDir) && !within(modelDir, outputDir), "Destination folders must not overlap the model source.");
async function emptyDirectory(path) {
  await mkdir(path, { recursive: true });
  assert((await readdir(path)).length === 0, "Destination folder is not empty.");
}
await emptyDirectory(dataDir);
await emptyDirectory(outputDir);

const stop = new AbortController();
const interrupt = () => stop.abort(new Error("Timing run interrupted."));
process.once("SIGINT", interrupt);
process.once("SIGTERM", interrupt);
let child, exited, lines, project;
const posix = process.platform !== "win32";
const token = randomUUID();
const rows = [];
let base;
async function deadline(promise, ms, message) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); })]); }
  finally { clearTimeout(timer); }
}
async function request(path, body, method = body === undefined ? "GET" : "POST", timeout = 20_000) {
  const response = await fetch(base + path, {
    method, headers: { "Content-Type": "application/json", "X-Cloudless-Token": token },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.any([stop.signal, AbortSignal.timeout(timeout)]),
  });
  assert(response.ok, `${method} ${path.split("/").slice(-1)[0]} returned HTTP ${response.status}.`);
  return response;
}
const json = async (...args) => (await request(...args)).json();
async function resetProject() {
  for (const name of await readdir(project)) await rm(join(project, name), { recursive: true, force: true });
  for (const [name, content] of Object.entries(fixtures)) await writeFile(join(project, name), content);
}
async function changedFiles() {
  const changes = [];
  const names = new Set([...Object.keys(fixtures), ...await readdir(project)]);
  for (const name of [...names].sort()) {
    const info = await lstat(join(project, name)).catch(() => null);
    const content = info?.isFile() && info.size < 512 * 1024 ? await readFile(join(project, name), "utf8") : "[missing or unreadable]";
    if (content !== fixtures[name]) changes.push({ name, content });
  }
  return changes;
}
async function conversation(modelId) {
  const chat = await json("/api/conversations", { title: "Timing fixture", modelId });
  await json(`/api/conversations/${chat.id}/workspace`, { path: project });
  return chat.id;
}
async function turn(id, modelId, content, smartModelName) {
  const started = performance.now();
  const response = await request(`/api/conversations/${id}/messages`, { modelId, content, mode: "chat", enableThinking: false }, "POST", 30 * 60_000);
  assert.match(response.headers.get("content-type") ?? "", /text\/event-stream/);
  let buffer = "", answer = "", firstMs = null, loadingMs = null, doneMs = null, message, run;
  const helpers = new Map();
  const delegateCalls = new Set();
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    buffer += chunk;
    let match;
    while ((match = /\r?\n\r?\n/.exec(buffer))) {
      const frame = buffer.slice(0, match.index);
      buffer = buffer.slice(match.index + match[0].length);
      const data = frame.split(/\r?\n/).filter(line => line.startsWith("data:")).map(line => line.slice(5)).join("\n");
      if (!data) continue;
      const event = JSON.parse(data);
      const now = performance.now() - started;
      if (event.type === "error") throw new Error("The model turn failed. Inspect the isolated run record.");
      if (event.type === "model_loading" && loadingMs === null && firstMs === null) loadingMs = now;
      if (event.type === "content_delta") {
        answer += event.delta;
        if (/\S/.test(answer)) firstMs ??= now;
      }
      if (event.type === "tool_call" && event.name === "delegate_subagent") delegateCalls.add(event.id);
      if (event.type === "subagent_update") helpers.set(event.subagent.id, event.subagent);
      if (event.type === "run_finished") run = event.run;
      if (event.type === "approval_required") {
        const allowed = ["workspace_edit_file", "workspace_write_file"].includes(event.approval.toolName) && event.approval.workspacePath === project;
        await json(`/api/conversations/${id}/approvals/${event.approval.id}`, { decision: allowed ? "allow" : "deny" });
      }
      if (event.type === "clarify_required") throw new Error("The model asked a question instead of completing the fixed prompt.");
      if (event.type === "done") { message = event.message; doneMs = now; }
    }
  }
  assert(!buffer.trim() && message && !message.aborted && answer.trim() && firstMs !== null, "The answer did not finish normally.");
  assert(run?.status === "done", "The run did not complete its task budget.");
  assert(message.modelId === modelId, "The requested seat was not used.");
  assert(Number.isFinite(message.tokensPerSecond) && message.tokensPerSecond > 0, "The stream did not report generation speed.");
  for (const helper of run.subagents ?? []) helpers.set(helper.id, helper);
  const smartHelpers = [...helpers.values()].filter(helper => helper.modelName === smartModelName);
  return {
    answer: answer.trim(), firstMs, totalMs: doneMs, workflowMs: doneMs,
    loadingGapMs: loadingMs === null ? null : firstMs - loadingMs,
    tokensPerSecond: message.tokensPerSecond, delegateCalls: delegateCalls.size,
    helperCount: helpers.size, smartDone: smartHelpers.some(helper => helper.status === "done"),
    asked: [...helpers.values()].map(helper => helper.asked ?? "none").join(",") || "n/a",
    changes: await changedFiles(),
  };
}
const cell = value => String(value).replaceAll("|", "\\|").replaceAll("\n", " ");
const number = value => value === null ? "n/a" : value.toFixed(1);
const median = values => { const sorted = values.filter(value => value !== null).sort((a, b) => a - b); return sorted.length ? (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2 : null; };
function shuffled(items, seed) {
  let counter = 0;
  const result = [...items];
  for (let i = result.length - 1; i > 0; i--) {
    const n = createHash("sha256").update(`${seed}:${counter++}`).digest().readUInt32LE();
    const j = Math.floor(n / 2 ** 32 * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}
async function reports(models, catalog) {
  const memoryGB = totalmem() / 1024 ** 3;
  const apple = process.platform === "darwin" && /Apple/i.test(cpus()[0]?.model ?? "");
  const chipFamily = apple ? "Apple silicon" : "Other";
  const hardwareCounts = apple && Math.round(memoryGB) === 16;
  const defaults = ["fast", "balanced", "smart"].every(role => catalog.some(model => model.recommendedRole === role && model.status === "installed")) &&
    ["balanced", "smart"].every(role => catalog.find(model => model.recommendedRole === role)?.definition.id === models[role].definition.id);
  // A delegation sample counts only with one call and one helper, which is the smart seat and finishes.
  // A second call or a failed helper before a good one is a different workflow.
  const protocolComplete = rows.every(row => row.way === "delegate"
    ? row.delegateCalls === 1 && row.helperCount === 1 && row.smartDone
    : row.delegateCalls === 0 && row.helperCount === 0);
  const eligible = hardwareCounts && defaults && limit === prompts.length && protocolComplete;
  const identity = `${chipFamily}; ${memoryGB.toFixed(1)} GiB memory. ${eligible ? "This run counts for the ruling after blind judging." : "This run decides nothing."}`;
  const table = ["# Model swap timing", "", identity, "",
    `Prompts: ${limit}/${prompts.length}. Engine: llama. Parent thinking: off; smart helpers use their model default. Seed: ${cell(opts.seed)}.`,
    `Balanced: ${cell(models.balanced.definition.id)}. Smart: ${cell(models.smart.definition.id)}. Default trio installed and selected: ${defaults ? "yes" : "no"}.`, "",
    `All four methods followed the requested delegation protocol: ${protocolComplete ? "yes" : "no"}.`, "",
    "Each prompt starts from the same fixture files. Smart alone starts after activating balanced; then balanced alone, its smart handover, and delegation run in that order. No other warm-up is used.",
    "TTFW is request to first non-whitespace content, including tool narration if present. Total is request to done. Handover workflow time adds the preceding balanced turn. The win rule compares median workflow time. Generation speed is the last reported parent generation rate, not whole-workflow throughput.",
    "Loading gap is the first loading event before content to first content. n/a means no such event was sent; it is not zero. Helper loading is not separately exposed. Medians omit n/a values and show their sample count. No separate load or prefill estimate is made.",
    "Delegation is requested, never forced. Calls counts delegate_subagent calls and helpers counts helpers started; done requires the selected smart-seat model in the stream or run record. A delegation sample follows the protocol only with exactly one call and one helper that finishes. Catalog role and recommended seat can differ. Asked is the size each helper call asked for, as the helper's own record reports it; none means the call named no size. A missing, failed or repeated helper is not a successful delegation sample.", "",
    "| Way | Samples | Median TTFW ms | Median total ms | Median workflow ms | Median loading gap ms (n) | Median tokens/s |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
  ];
  for (const [way, label] of Object.entries(ways)) {
    const group = rows.filter(row => row.way === way);
    table.push(`| ${label} | ${group.length} | ${number(median(group.map(row => row.firstMs)))} | ${number(median(group.map(row => row.totalMs)))} | ${number(median(group.map(row => row.workflowMs)))} | ${number(median(group.map(row => row.loadingGapMs)))} (${group.filter(row => row.loadingGapMs !== null).length}) | ${number(median(group.map(row => row.tokensPerSecond)))} |`);
  }
  table.push("", "Each cell lists TTFW / total / workflow / loading gap in ms; tokens/s; delegate calls / helpers / smart done / asked.", "",
    `| Prompt | ${Object.values(ways).join(" | ")} |`, "| --- | --- | --- | --- | --- |");
  for (let p = 0; p < limit; p++) {
    const cells = Object.keys(ways).map(way => {
      const row = rows.find(item => item.prompt === p && item.way === way);
      return `${number(row.firstMs)} / ${number(row.totalMs)} / ${number(row.workflowMs)} / ${number(row.loadingGapMs)}; ${number(row.tokensPerSecond)}; ${row.delegateCalls} / ${row.helperCount} / ${row.smartDone} / ${row.asked}`;
    });
    table.push(`| ${p + 1} | ${cells.join(" | ")} |`);
  }
  table.push("", "## Win rule", "", "Judge the answers blind first. Delegation wins only if way 3 is better than way 2 on more prompts than it is worse, and neither way 1 nor way 4 is judged as good in the same or less median time. Otherwise use a router rule or a handover. A short run, a changed trio, or any computer other than Apple silicon with 16 GB decides nothing. Failed or missing delegation cannot establish a win.", "");
  const sheet = ["# Blind judging sheet", "", "Judge before opening key.json or results.md. Rank the four answers for each prompt, allow ties, and note factual errors or incomplete edits. Labels change for each prompt. Timing and model identities are withheld. Method-identifying lines are omitted from every answer.", ""];
  const key = { seed: opts.seed, prompts: [] };
  const neutral = (text, hideMethod = true) => {
    let value = text.replaceAll(project, "[fixture folder]");
    for (const model of Object.values(models)) for (const name of [model.definition.id, model.definition.displayName]) value = value.replaceAll(name, "[assistant]");
    return hideMethod ? value.split("\n").filter(line => !/\b(?:delegate_subagent|run_agent_swarm|delegat\w*|subagents?|helpers?|handover|smart|balanced|(?:previous|preceding|earlier) (?:answer|response)|model identity)\b/i.test(line)).join("\n").trim() : value;
  };
  for (let p = 0; p < limit; p++) {
    sheet.push(`## Prompt ${p + 1}`, "", prompts[p], "");
    const labels = {};
    shuffled(rows.filter(row => row.prompt === p), `${opts.seed}:${p}`).forEach((row, i) => {
      const label = String.fromCharCode(65 + i);
      labels[label] = row.way;
      sheet.push(`### Answer ${label}`, "", neutral(row.answer), "", "Fixture file changes:", "");
      if (!row.changes.length) sheet.push("None.", "");
      for (const change of row.changes) sheet.push(`File: ${change.name}`, "", "````text", neutral(change.content, false), "````", "");
    });
    key.prompts.push({ prompt: p + 1, labels });
    sheet.push("Ranking (ties allowed): ______", "Notes: ______", "");
  }
  await writeFile(join(outputDir, "results.md"), table.join("\n"), { flag: "wx" });
  await writeFile(join(outputDir, "judging.md"), sheet.join("\n"), { flag: "wx" });
  await writeFile(join(outputDir, "key.json"), JSON.stringify(key, null, 2) + "\n", { flag: "wx" });
  console.log(eligible ? "Reports ready for blind judging." : "Reports ready. This run decides nothing.");
}
try {
  if (modelDir) {
    await mkdir(join(dataDir, "models"));
    for (const name of await readdir(modelDir)) {
      if (!name.endsWith(".gguf")) continue;
      const source = await realpath(join(modelDir, name));
      if ((await stat(source)).isFile()) await symlink(source, join(dataDir, "models", name));
    }
  }
  project = await realpath(await mkdtemp(join(tmpdir(), "cloudless-timing-project-")));
  const bundledBinary = fileURLToPath(new URL(`../apps/desktop/resources/runtime/${process.arch}/${process.platform === "win32" ? "llama-server.exe" : "llama-server"}`, import.meta.url));
  const runtimePath = process.env.CLOUDLESS_LLAMA_SERVER_PATH || (await access(bundledBinary).then(() => bundledBinary, () => undefined));
  child = spawn(process.execPath, [bundle], {
    env: { ...process.env, ...(runtimePath ? { CLOUDLESS_LLAMA_SERVER_PATH: runtimePath } : {}), CLOUDLESS_DATA_DIR: dataDir,
      CLOUDLESS_API_TOKEN: token, CLOUDLESS_PORT: "0", CLOUDLESS_PARENT_PIPE: "1", CLOUDLESS_DISABLE_AUTO_SETUP: "1", CLOUDLESS_DISABLE_AUTO_MLX: "1" },
    detached: posix, stdio: ["pipe", "pipe", "pipe"],
  });
  exited = new Promise((resolve, reject) => { child.once("error", reject); child.once("exit", (code, signal) => resolve({ code, signal })); });
  child.stderr.resume(); // Do not copy server diagnostics or machine details into reports.
  lines = createInterface({ input: child.stdout });
  const work = async () => {
    base = await deadline(new Promise(resolve => lines.on("line", line => {
      const match = /^CLOUDLESS_SERVER_READY:(http:\/\/127\.0\.0\.1:\d+)$/.exec(line.trim());
      if (match) resolve(match[1]);
    })), 30_000, "Server startup timed out.");
    await json("/api/settings", { autoCleanupEnabled: false, memoryEnabled: false, webAccessEnabled: false, inferenceEngine: "llama", temperature: 0.2 }, "PATCH");
    let catalog = await json("/api/models");
    const models = {};
    for (const role of ["balanced", "smart"]) {
      const model = opts[role] ? catalog.find(item => item.definition.id === opts[role]) : catalog.find(item => item.recommendedRole === role);
      assert(model, `No ${role} model was selected.`);
      assert(model.recommendedRole === role || model.definition.role === role, `The ${role} model must have that seat or catalog role.`);
      models[role] = model;
    }
    assert(models.balanced.definition.id !== models.smart.definition.id, "The two seats must use different models.");
    const needed = opts.download ? [...new Map([...catalog.filter(item => item.recommendedRole === "fast"), ...Object.values(models)].map(item => [item.definition.id, item])).values()] : Object.values(models);
    for (const model of needed) {
      if (model.status === "installed") continue;
      assert(opts.download, "A selected model is missing. Supply installed models or --download.");
      console.log("Downloading a missing model into the isolated data folder.");
      await json(`/api/models/${encodeURIComponent(model.definition.id)}/download`, {});
      const expires = Date.now() + 60 * 60_000;
      for (;;) {
        const state = (await json("/api/models")).find(item => item.definition.id === model.definition.id);
        if (state?.status === "installed") break;
        assert(state && state.status !== "error" && Date.now() < expires, "Model download failed or timed out.");
        await delay(1000, undefined, { signal: stop.signal });
      }
    }
    catalog = await json("/api/models");
    const installed = catalog.filter(model => model.status === "installed");
    const helper = installed.find(model => model.recommendedRole === "smart") ??
      installed.find(model => model.definition.role === "smart" && !model.definition.specialty) ??
      installed.find(model => model.definition.role === "smart");
    assert(helper?.definition.id === models.smart.definition.id, "The smart helper would resolve to a different model. Use the recommended smart model or a source folder containing only the chosen seats.");
    for (let p = 0; p < limit; p++) {
      await resetProject();
      await json(`/api/models/${encodeURIComponent(models.balanced.definition.id)}/activate`, {}, "POST", 10 * 60_000);
      let balancedId, balanced;
      for (const way of ["smart", "balanced", "handover", "delegate"]) {
        if (way !== "handover") await resetProject();
        const modelId = models[way === "smart" || way === "handover" ? "smart" : "balanced"].definition.id;
        const id = way === "handover" ? balancedId : await conversation(modelId);
        const instructions = way === "delegate"
          ? 'Use delegate_subagent with tier: "smart" exactly once to solve this task in the linked folder. Include the full task and folder path in its instructions. Use readOnly: false only if an edit is requested. Then give your final answer from its findings. Do not mention delegation or model identity in your final answer.'
          : way === "handover"
            ? "Review the preceding answer against the fixture files. Improve or correct it and give your own complete answer to the same task. Do not call helpers. Do not mention model identity."
            : "Do this task yourself without helpers. Do not call delegate_subagent or run_agent_swarm. Do not mention model identity.";
        const result = await turn(id, modelId, `${prompts[p]}\n\n${instructions}\nUse only linked fixture files and file tools. Do not use commands, networks, memory, or other chats. Do not ask questions. Keep the final answer under 180 words.`, models.smart.definition.displayName);
        if (way === "balanced") { balancedId = id; balanced = result; }
        if (way === "handover") result.workflowMs += balanced.totalMs;
        rows.push({ prompt: p, way, ...result });
        console.log(`Prompt ${p + 1}/${limit}: ${ways[way]} complete.`);
      }
    }
    await reports(models, catalog);
  };
  await Promise.race([work(), exited.then(() => { throw new Error("Server exited before the run finished."); }), new Promise((_, reject) => stop.signal.addEventListener("abort", () => reject(stop.signal.reason), { once: true }))]);
} finally {
  stop.abort();
  try {
    if (child) {
      if (child.exitCode === null && child.signalCode === null) child.stdin.end();
      const result = await deadline(exited, 10_000, "Server shutdown timed out.");
      assert(result.code === 0, "Server did not shut down cleanly.");
    }
  } finally {
    if (child?.pid && posix) {
      try { process.kill(-child.pid, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH") throw error; }
    } else if (child && child.exitCode === null) child.kill("SIGKILL");
    lines?.close();
    if (project) await rm(project, { recursive: true, force: true });
    process.removeListener("SIGINT", interrupt);
    process.removeListener("SIGTERM", interrupt);
  }
}
