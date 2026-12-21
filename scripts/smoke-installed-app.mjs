import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { _electron } from "playwright-core";

const modelId = "qwen3.5-0.8b";
const setupTimeout = 12 * 60_000;

async function request(page, route, body, method = body === undefined ? "GET" : "POST") {
  return page.evaluate(async ({ route, body, method }) => {
    const response = await fetch(route, {
      method, headers: body === undefined ? {} : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(90_000),
    });
    if (!response.ok) throw new Error(route + " returned HTTP " + response.status);
    return response.json();
  }, { route, body, method });
}

async function until(read, message) {
  const expires = Date.now() + setupTimeout;
  while (Date.now() < expires) {
    if (await read()) return;
    await delay(1000);
  }
  throw new Error(message);
}

async function prepareOfflineModel(page) {
  const catalog = await request(page, "/api/models");
  assert.ok(catalog.some(model => model.definition.id === modelId), "Small desktop model is missing");
  await request(page, "/api/settings", {
    dismissedModelIds: catalog.map(model => model.definition.id).filter(id => id !== modelId),
  }, "PATCH");
  await request(page, "/api/models/" + modelId + "/download", {});
  await until(async () => {
    const model = (await request(page, "/api/models")).find(item => item.definition.id === modelId);
    assert.notEqual(model?.status, "error", model?.error ?? "Model download failed");
    return model?.status === "installed";
  }, "Model download timed out");
  await request(page, "/api/setup/start", {});
  await until(async () => {
    const setup = await request(page, "/api/setup/status");
    assert.ok(!setup.error, setup.error);
    const system = await request(page, "/api/system");
    return setup.readyForChat && Boolean(system.runtime.path);
  }, "The installed app did not prepare its inference runtime");
  await request(page, "/api/settings", { webAccessEnabled: false, theme: "dark" }, "PATCH");
}

async function prepareRecommendedModel(page) {
  await until(async () => {
    const setup = await request(page, "/api/setup/status");
    assert.ok(!setup.error, setup.error);
    return setup.phase === "ready" && setup.readyForChat;
  }, "Automatic setup did not finish");
  const catalog = await request(page, "/api/models");
  const active = catalog.filter(m => ["installed", "downloading", "verifying", "queued"].includes(m.status));
  assert.equal(active.length, 1, "Setup should only install the starter model");
  assert.equal(active[0].status, "installed");
  await request(page, "/api/settings", { webAccessEnabled: false }, "PATCH");
  return active[0].definition.id;
}

async function offlineReply(page, conversationId, modelId) {
  const route = "/api/conversations/" + encodeURIComponent(conversationId);
  assert.equal((await request(page, "/api/settings")).webAccessEnabled, false);
  const answer = await page.evaluate(async ({ route, modelId }) => {
    const response = await fetch(route + "/messages", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: "Name a color in one word.", modelId, enableThinking: false }),
      signal: AbortSignal.timeout(4 * 60_000),
    });
    if (!response.ok || !response.headers.get("content-type")?.includes("text/event-stream")) {
      throw new Error("Expected an assistant reply stream. HTTP " + response.status);
    }
    const events = (await response.text()).split(/\r?\n/)
      .filter(line => line.startsWith("data:")).map(line => JSON.parse(line.slice(5)));
    const error = events.find(event => event.type === "error");
    if (error) throw new Error(error.error);
    const message = events.find(event => event.type === "done")?.message;
    const content = events.filter(event => event.type === "content_delta").map(event => event.delta).join("").trim();
    return { message, content };
  }, { route, modelId });
  assert.ok(answer.content.length > 0 && answer.message?.tokensPerSecond > 0, "No local inference result");
  assert.equal(answer.message.aborted, false);
  assert.equal(answer.content, answer.message.content);
  assert.deepEqual((await request(page, route)).messages.at(-1), answer.message);
  return answer.message;
}

export async function exerciseInstalledApp(executablePath, version, profile, { saved, previousRelease } = {}) {
  const dataDir = path.join(profile, "data");
  const automatic = !previousRelease && !saved;
  await mkdir(profile, { recursive: true });
  const env = { ...process.env, CLOUDLESS_DATA_DIR: dataDir, CLOUDLESS_CONNECTIONS_HOME: path.join(profile, "connections"),
    CLOUDLESS_DISABLE_AUTO_SETUP: automatic ? "0" : "1", CLOUDLESS_DISABLE_AUTO_MLX: "1" };
  // The release downloader needs GitHub's workflow token. The installed desktop app does not.
  delete env.GH_TOKEN;
  delete env.GITHUB_TOKEN;
  // Older Windows releases used the first tar on PATH. Give only the old app the
  // normal Windows shell order. The candidate must also work under Git Bash.
  if (previousRelease && process.platform === "win32") {
    const key = Object.keys(env).find(name => name.toUpperCase() === "PATH") ?? "PATH";
    env[key] = path.join(process.env.SystemRoot, "System32") + path.delimiter + (env[key] ?? "");
  }
  const launch = performance.now();
  const application = await _electron.launch({
    executablePath, args: ["--user-data-dir=" + path.join(profile, "renderer")], chromiumSandbox: true, timeout: 60_000,
    env,
  });
  try {
    assert.equal(await application.evaluate(({ app }) => app.getVersion()), version);
    const page = await application.firstWindow({ timeout: 60_000 });
    await page.waitForURL(/^http:\/\/127\.0\.0\.1:\d+\//, { timeout: 60_000 });
    assert.equal(await page.title(), "Cloudless");
    assert.equal(path.resolve((await request(page, "/api/system")).paths.dataDir), path.resolve(dataDir));
    let selected = modelId;
    let id;
    if (saved) {
      const settings = await request(page, "/api/settings");
      assert.equal(settings.theme, "dark", "Upgrade lost the chosen theme");
      assert.equal(settings.webAccessEnabled, false, "Upgrade turned web access on");
      const stored = await request(page, "/api/conversations/" + encodeURIComponent(saved.id));
      assert.deepEqual(stored.messages.at(-1), saved.message, "Upgrade lost the previous assistant reply");
      id = saved.id;
    } else {
      const chats = await request(page, "/api/conversations");
      assert.equal(chats.length, 0, "Expected a clean install profile");
      if (automatic) selected = await prepareRecommendedModel(page);
      else await prepareOfflineModel(page);
      id = (await request(page, "/api/conversations", { title: "Installer verification", modelId: selected })).id;
      assert.ok(id);
    }
    const message = await offlineReply(page, id, selected);
    if (automatic) {
      const elapsed = Math.round(performance.now() - launch);
      const system = await request(page, "/api/system");
      console.log(JSON.stringify({ platform: process.platform, memoryGB: system.hardware.totalMemoryGB,
        cpu: system.hardware.cpuModel, version, modelId: selected, cleanLaunchToSavedReplyMs: elapsed }));
      // Exercise the shipped model resource. Source tests would also pass if the installer omitted it.
      const collection = "Installer verification";
      await request(page, "/api/library", { action: "add", collection, name: "Terms.txt",
        content: "Employees receive twenty days of paid vacation." });
      const { hits } = await request(page, "/api/library", { action: "search", collection, query: "holiday entitlement" });
      assert.equal(hits[0]?.name, "Terms.txt", "Packaged semantic search failed");
    }
    console.log(`Cloudless ${version}: ${saved ? "upgraded profile, preserved reply and settings" : "clean profile, model installed"}, generated and saved an offline reply (${message.tokensPerSecond} tokens/s).`);
    return { id, message };
  } finally {
    await application.close();
  }
}
