#!/usr/bin/env node
// Run after building @cloudless/shared and @cloudless/server.
// --first-reply measures a clean server launch through automatic setup and a saved reply.
// --live-model downloads the recommended Fast GGUF into the temporary install.
// --eval-documents reports retrieval, facts, citations and abstention on synthetic questions.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { cases, comparison, scoreAnswer, summarize } from "./doc-eval.mjs";

const args = process.argv.slice(2);
assert(args.length <= 1 && args.every(arg => ["--live-model", "--live-documents", "--eval-documents", "--first-reply"].includes(arg)),
  "Usage: node scripts/smoke-test-e2e.mjs [--live-model | --live-documents | --eval-documents | --first-reply]");
const firstReply = args.includes("--first-reply");
const evaluate = args.includes("--eval-documents");
const documents = args.includes("--live-documents") || evaluate;
const live = args.length > 0;
const token = randomUUID();
const bundle = fileURLToPath(new URL("../apps/server/dist/server.mjs", import.meta.url));
await access(bundle).catch(() => {
  throw new Error("Build @cloudless/shared and @cloudless/server before running the smoke test.");
});

async function readAnswer(response, started) {
  let firstContentMs;
  assert.match(response.headers.get("content-type") ?? "", /text\/event-stream/);
  let answer = "";
  let finalMessage;
  let buffer = "";
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    buffer += chunk;
    let separator;
    while ((separator = /\r?\n\r?\n/.exec(buffer))) {
      const frame = buffer.slice(0, separator.index);
      buffer = buffer.slice(separator.index + separator[0].length);
      const lines = frame.split(/\r?\n/).filter(line => line.startsWith("data:"));
      if (!lines.length) continue;
      const event = JSON.parse(lines.map(line => line.slice(5)).join("\n"));
      if (event.type === "error") throw new Error(event.error);
      if (event.type === "content_delta" && event.delta) {
        firstContentMs ??= performance.now() - started;
        answer += event.delta;
      }
      assert.notEqual(event.type, "reasoning_delta", "Fast mode emitted reasoning");
      if (event.type === "done") finalMessage = event.message;
    }
  }
  assert.equal(buffer.trim(), "", "Stream ended inside an SSE frame");
  assert(answer.trim(), "No assistant content was streamed");
  assert.equal(finalMessage?.aborted, false, "The stream must finish normally");
  assert.equal(finalMessage.content, answer.trim());
  assert.equal(finalMessage.reasoning, null);
  assert(firstContentMs > 0);
  return { finalMessage, firstContentMs };
}

function deadline(promise, ms, message) {
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function exercise(base, dataDir, signal) {
  async function request(path, body, timeout = 15_000, method = body === undefined ? "GET" : "POST") {
    const response = await fetch(base + path, {
      method,
      headers: { "x-cloudless-token": token, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]),
    });
    assert(response.ok, `${path} returned HTTP ${response.status}`);
    return response;
  }
  const json = async (path, body, timeout) => (await request(path, body, timeout)).json();
  assert.equal((await json("/api/health")).ok, true);
  const system = await json("/api/system");
  assert.equal(system.paths.dataDir, dataDir);
  assert(system.hardware.totalMemoryBytes > 0, "Expected detected machine memory");
  const status = await json("/api/setup/status");
  assert.equal(status.hardware.tier, system.hardware.tier);
  assert(typeof status.readyForChat === "boolean");
  const models = await json("/api/models");
  assert(models.length > 0, "Empty model catalog");
  const model = models.find(item => documents ? item.definition.id === "qwen3.5-0.8b" : item.recommendedRole === "fast")?.definition;
  assert(model && model.minRamGB <= system.hardware.totalMemoryGB, "No fitting smoke test model");
  const chat = await json("/api/conversations", { title: "Smoke test", modelId: model.id });
  assert(chat.id);
  const route = `/api/conversations/${encodeURIComponent(chat.id)}`;
  assert.equal((await json(route)).conversation.id, chat.id);
  console.log("Passed health, hardware, setup, model catalog and conversation checks.");
  if (!live) return;

  if (firstReply) {
    const expires = Date.now() + 15 * 60_000;
    for (;;) {
      const setup = await json("/api/setup/status");
      if (setup.phase === "error") throw new Error(setup.detail);
      if (setup.phase === "ready" && setup.readyForChat) break;
      assert(Date.now() < expires, "Timed out waiting for automatic setup");
      await delay(250, undefined, { signal });
    }
    const readyMs = performance.now() - launch;
    const started = performance.now();
    const response = await request(route + "/messages", {
      modelId: model.id, enableThinking: false, content: "Give me one tip for writing clearer emails.",
    }, 5 * 60_000);
    const { finalMessage, firstContentMs } = await readAnswer(response, started);
    assert.deepEqual((await json(route)).messages.at(-1), finalMessage);
    const savedMs = performance.now() - launch;
    const after = await json("/api/models");
    assert.deepEqual(after.filter(m => ["installed", "downloading", "queued", "verifying"].includes(m.status))
      .map(m => m.definition.id), [model.id], "Expected only the starter model");
    console.log(JSON.stringify({ cpu: system.hardware.cpuModel, memoryGB: system.hardware.totalMemoryGB,
      model: model.id, bytes: model.sizeBytes, runtime: (await json("/api/system")).runtime.source,
      launchToReadyMs: Math.round(readyMs), launchToFirstTextMs: Math.round(started - launch + firstContentMs),
      launchToSavedReplyMs: Math.round(savedMs) }));
    return;
  }

  console.log(`Installing ${model.displayName} in the isolated data directory for live inference.`);
  const downloadTimeout = 10 * 60_000;
  await json(`/api/models/${encodeURIComponent(model.id)}/download`, {}, downloadTimeout);
  const expires = Date.now() + downloadTimeout;
  for (;;) {
    const state = (await json("/api/models")).find(item => item.definition.id === model.id);
    assert(state, "Downloaded model disappeared from the catalog");
    if (state.status === "installed") break;
    if (state.status === "error") throw new Error(state.error || "Model download failed");
    assert(Date.now() < expires, "Timed out waiting for model installation");
    await delay(500, undefined, { signal });
  }
  if (runtimePath) assert.equal(system.runtime.path, runtimePath, "Expected the selected llama-server binary");
  if (documents) {
    // Compare a plain chat and a project with the same document. No network after the model download.
    await request("/api/settings", { webAccessEnabled: false, temperature: 0, memoryEnabled: false,
      connectionsEnabled: false, foundWorkflowsEnabled: false }, 15_000, "PATCH");
    const scores = [];
    for (const fixture of evaluate ? cases : [comparison]) {
      const { id: collection, question, sources } = fixture;
      for (const { name, text } of sources) {
        await json("/api/library", { action: "add", collection, name, content: text });
      }
      const { hits } = await json("/api/library", { action: "search", collection, query: question });
      if (!hits.length) {
        console.log(`No passages retrieved for ${collection}`);
        scores.push(scoreAnswer(fixture, [], ""));
        continue;
      }
      const thread = await json("/api/conversations", { modelId: model.id });
      const path = "/api/conversations/" + thread.id;
      const started = performance.now();
      const result = await request(path + "/messages", {
        modelId: model.id, enableThinking: false,
        content: collection.startsWith("absent") ? question : question +
          " Give one line per source with its name, the number of hours and the source number in brackets.",
        attachments: hits.map(({ name, text, passage }, i) => ({
          name: `[${i + 1}] ${name} · passage ${passage}`, content: text, kind: "document", mimeType: "text/x-cloudless-passage",
        })),
      }, 5 * 60_000);
      const { finalMessage } = await readAnswer(result, started);
      assert.deepEqual((await json(path)).messages.at(-1), finalMessage);
      const score = scoreAnswer(fixture, hits, finalMessage.content);
      console.log(JSON.stringify({ collection, order: hits.map(hit => hit.name), answer: finalMessage.content, score }));
      scores.push(score);
    }
    if (evaluate) {
      // Report model quality separately from smoke test pass/fail. Missing
      // citations and unsupported answers must remain visible in the totals.
      console.log(JSON.stringify({ model: model.id, ...summarize(scores) }));
      return;
    }
    assert.equal(scores[0].retrieved, comparison.sources.length, "Expected both source passages");
    assert.equal(scores[0].facts, comparison.sources.length, "Expected Oak 24 hours and Maple 48 hours");
    assert.equal(scores[0].extraRows, 0, "Unexpected extra quantities or references");
    const project = join(dataDir, "hike");
    const meeting = "Meet at Cedar Bridge at 8:15 a.m. on Sunday.";
    const text = ["Trail notes", meeting, "Bring two litres of water per person.",
      "The north trail is closed for repairs. Use the lake path instead."].join("\n");
    await mkdir(project);
    await writeFile(join(project, "trail.txt"), text);
    for (const linked of [false, true]) {
      const thread = linked ? await json("/api/conversations", { modelId: model.id }) : chat;
      const path = "/api/conversations/" + thread.id;
      if (linked) await json(path + "/workspace", { path: project });
      async function ask(content, attach = true) {
        const start = performance.now();
        const response = await request(path + "/messages", { content, modelId: model.id, enableThinking: false,
          ...(attach ? { attachments: [{ name: "trail.txt", content: text }] } : {}) }, 5 * 60_000);
        const { finalMessage } = await readAnswer(response, start);
        assert.deepEqual((await json(path)).messages.at(-1), finalMessage);
        console.log(linked ? "Project" : "Chat", content, finalMessage.content);
        return finalMessage.content;
      }
      // Print free-form summaries for inspection. A keyword match cannot verify who did what.
      const summary = await ask("Summarize the attached notes in two sentences.");
      assert.match(summary, /north trail/i);
      assert.doesNotMatch(summary, /Cedar Bridge (?:is |was |will be )?closed|I stopped because/i);
      assert((await ask("Quote the attached file exactly, word for word.", false)).includes(text));
      assert((await ask("What time should we meet? Quote the exact sentence from the attached file.")).includes(meeting));
      const missing = await ask("What is the parking fee in the attached file?");
      assert.doesNotMatch(missing, /\$\s*\d|\d+\s*(?:dollars|USD)|\bfree\b/i, "Invented a parking price");
    }
    return;
  }
  console.log(`Benchmark: ${system.hardware.cpuModel}, ${system.hardware.totalMemoryGB} GiB, ${model.id}, ${system.runtime.source} runtime (${system.runtime.path}).`);
  for (const run of ["cold", "warm 1", "warm 2"]) {
    const fresh = run === "cold" ? chat : await json("/api/conversations", { title: "Smoke test", modelId: model.id });
    const chatRoute = `/api/conversations/${encodeURIComponent(fresh.id)}`;
    const started = performance.now();
    const response = await request(chatRoute + "/messages", {
      modelId: model.id, enableThinking: false,
      content: "Write one paragraph of about 80 words explaining why leaves change color in autumn.",
    }, 5 * 60_000);
    const { finalMessage, firstContentMs } = await readAnswer(response, started);
    assert.deepEqual((await json(chatRoute)).messages.at(-1), finalMessage);
    assert(finalMessage.tokensPerSecond > 0, "Missing generation throughput");
    console.log(`${run}: ${firstContentMs.toFixed(1)} ms to first content, ${finalMessage.tokensPerSecond} tokens/s, ${finalMessage.content.length} characters.`);
  }
  console.log("Passed live Fast-mode streaming and persistence.");
}

const bundledBinary = fileURLToPath(new URL(
  `../apps/desktop/resources/runtime/${process.arch}/${process.platform === "win32" ? "llama-server.exe" : "llama-server"}`,
  import.meta.url,
));
const runtimePath = process.env.CLOUDLESS_LLAMA_SERVER_PATH ||
  (live && await access(bundledBinary).then(() => true, () => false) ? bundledBinary : undefined);

const dataDir = await mkdtemp(join(tmpdir(), "cloudless-smoke-"));
const posix = process.platform !== "win32";
const launch = performance.now();
const child = spawn(process.execPath, [bundle], {
  env: {
    ...process.env, ...(runtimePath ? { CLOUDLESS_LLAMA_SERVER_PATH: runtimePath } : {}), CLOUDLESS_DATA_DIR: dataDir, CLOUDLESS_PORT: "0",
    CLOUDLESS_DISABLE_AUTO_SETUP: firstReply ? "0" : "1", CLOUDLESS_PARENT_PIPE: "1", CLOUDLESS_API_TOKEN: token,
    ...(documents ? { CLOUDLESS_DISABLE_AUTO_MLX: "1", CLOUDLESS_CONNECTIONS_HOME: join(dataDir, "connections") } : {}),
  },
  detached: posix, stdio: ["pipe", "pipe", "inherit"],
});
const exit = new Promise((resolve, reject) => {
  child.once("error", reject);
  child.once("exit", (code, signal) => resolve({ code, signal }));
});
const stop = new AbortController();
const interrupt = () => stop.abort(new Error("Smoke test interrupted"));
process.once("SIGINT", interrupt);
process.once("SIGTERM", interrupt);
const lines = createInterface({ input: child.stdout });
try {
  const ready = new Promise((resolve, reject) => {
    lines.on("line", line => {
      const match = /^CLOUDLESS_SERVER_READY:(http:\/\/127\.0\.0\.1:\d+)$/.exec(line.trim());
      if (match) resolve(match[1]);
    });
    lines.once("close", () => reject(new Error("Server closed stdout before announcing a port")));
  });
  const verify = async () => {
    const base = await deadline(ready, 30_000, "Server startup timed out");
    await exercise(base, dataDir, stop.signal);
  };
  await Promise.race([
    verify(),
    exit.then(({ code, signal }) => { throw new Error(`Server exited early (${code ?? signal})`); }),
    new Promise((_, reject) => stop.signal.addEventListener("abort", () => reject(stop.signal.reason), { once: true })),
  ]);
} finally {
  stop.abort();
  let cleanExit = false;
  try {
    if (child.exitCode === null && child.signalCode === null) child.stdin.end();
    const result = await deadline(exit, 15_000, "Server shutdown timed out");
    assert.equal(result.code, 0, `Server shutdown failed (${result.code ?? result.signal})`);
    if (posix && child.pid) {
      assert.throws(() => process.kill(-child.pid, 0), { code: "ESRCH" }, "A subprocess survived server shutdown");
    }
    cleanExit = true;
  } finally {
    // Kill only the process group we created, including llama-server if shutdown failed.
    if (!cleanExit && child.pid) {
      try {
        if (posix) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      }
      catch (error) { if (error.code !== "ESRCH") throw error; }
    }
    lines.close();
    process.removeListener("SIGINT", interrupt);
    process.removeListener("SIGTERM", interrupt);
    await rm(dataDir, { recursive: true, force: true });
  }
}
console.log("Passed server shutdown and removed temporary data.");
