import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { HardwareProfile } from "@cloudless/shared";
import { ModelManager } from "../models/manager.js";
import { ensureCloudlessDirs, resolveCloudlessPaths } from "../paths.js";

vi.mock("../hardware/profiler.js", async (original) => ({
  ...(await original<typeof import("../hardware/profiler.js")>()),
  getFreeDiskBytes: async () => 500 * 1024 ** 3,
}));

const hardware = { tier: "standard", totalMemoryGB: 16, freeDiskBytes: 500 * 1024 ** 3, freeDiskGB: 500 } as HardwareProfile;
const dirs: string[] = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function managerWithFetch(fetchImpl: () => Promise<Response>) {
  const dir = await mkdtemp(join(tmpdir(), "cloudless-retry-"));
  dirs.push(dir);
  vi.stubEnv("CLOUDLESS_DATA_DIR", dir);
  const paths = resolveCloudlessPaths();
  await ensureCloudlessDirs(paths);
  const fetchMock = vi.fn(fetchImpl);
  vi.stubGlobal("fetch", fetchMock);
  const manager = new ModelManager(paths, hardware);
  manager.maxRetryBackoffMs = 1;
  await manager.initialize();
  return { manager, fetchMock };
}

it("keeps retrying a dropped connection well past a handful of quick tries", async () => {
  // The network is down for 8 tries, as when Wi-Fi is still reconnecting after the computer wakes.
  // The old rule gave up after 5 quick tries. Then the server answers (here with a 404, which ends it).
  let calls = 0;
  const { manager, fetchMock } = await managerWithFetch(async () => {
    calls += 1;
    if (calls <= 8) throw new TypeError("fetch failed");
    return new Response("gone", { status: 404 });
  });
  await manager.startDownload("qwen3.5-0.8b");
  await vi.waitFor(() => expect(manager.getModel("qwen3.5-0.8b")?.status).toBe("error"), { timeout: 10_000 });
  expect(fetchMock).toHaveBeenCalledTimes(9);
  expect(manager.getModel("qwen3.5-0.8b")?.error).toMatch(/moved|unavailable/i);
});

it("gives up once the connection has given nothing for the whole retry window", async () => {
  const { manager, fetchMock } = await managerWithFetch(async () => {
    throw new TypeError("fetch failed");
  });
  manager.retryWindowMs = 300;
  const started = Date.now();
  await manager.startDownload("qwen3.5-0.8b");
  await vi.waitFor(() => expect(manager.getModel("qwen3.5-0.8b")?.status).toBe("error"), { timeout: 10_000 });
  expect(Date.now() - started).toBeGreaterThanOrEqual(300);
  expect(fetchMock.mock.calls.length).toBeGreaterThan(5);
  expect(manager.getModel("qwen3.5-0.8b")?.error).toMatch(/internet connection/i);
});
