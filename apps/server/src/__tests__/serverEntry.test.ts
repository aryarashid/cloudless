import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const entry = fileURLToPath(new URL("../index.ts", import.meta.url));
const serverDir = fileURLToPath(new URL("../..", import.meta.url));
const posix = process.platform !== "win32";
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Holds a loopback port the way another program would. */
async function occupyPort(): Promise<number> {
  const blocker = net.createServer();
  await new Promise<void>((resolve, reject) => {
    blocker.once("error", reject);
    blocker.listen(0, "127.0.0.1", () => resolve());
  });
  cleanups.push(() => new Promise<void>((resolve) => blocker.close(() => resolve())));
  return (blocker.address() as net.AddressInfo).port;
}

/** Starts the real server entry against a throwaway data folder. */
async function startServer(port: number, extraEnv: Record<string, string>, seed?: (dataDir: string) => Promise<void>) {
  const dataDir = await mkdtemp(join(tmpdir(), "cloudless-entry-"));
  await seed?.(dataDir);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    CLOUDLESS_DATA_DIR: dataDir,
    CLOUDLESS_PORT: String(port),
    CLOUDLESS_DISABLE_AUTO_SETUP: "1",
    CLOUDLESS_PARENT_PIPE: "1",
  };
  delete env.CLOUDLESS_PORT_FALLBACK;
  delete env.CLOUDLESS_WEB_DIST;
  delete env.CLOUDLESS_API_TOKEN;
  Object.assign(env, extraEnv);
  const child: ChildProcess = spawn(process.execPath, ["--import", "tsx", entry], {
    cwd: serverDir, env, detached: posix, stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout!.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
  child.stderr!.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
  child.stdin!.on("error", () => {});
  const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
  cleanups.push(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        if (posix && child.pid) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        // already gone
      }
      await exited;
    }
    await rm(dataDir, { recursive: true, force: true });
  });
  const readyUrl = () => /^CLOUDLESS_SERVER_READY:(http:\/\/127\.0\.0\.1:\d+)$/m.exec(stdout)?.[1] ?? null;
  /** The address the shell would read, or null when the server exits without announcing one. */
  const ready = async (): Promise<string | null> => {
    for (;;) {
      const url = readyUrl();
      if (url) return url;
      if (child.exitCode !== null || child.signalCode !== null) return readyUrl();
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  };
  return { child, exited, ready, dataDir, output: () => ({ stdout, stderr }) };
}

describe("server port", () => {
  it("moves to a free port when the preferred one is busy and CLOUDLESS_PORT_FALLBACK is 1", async () => {
    const busy = await occupyPort();
    const server = await startServer(busy, { CLOUDLESS_PORT_FALLBACK: "1" });
    const url = await server.ready();
    expect(url, server.output().stderr).not.toBeNull();
    const bound = Number(new URL(url!).port);
    expect(bound).toBeGreaterThan(0);
    expect(bound).not.toBe(busy);
    // Moving ports is not a failure, so nothing about it goes to the error output.
    expect(server.output().stderr).not.toMatch(/EADDRINUSE|in use/);

    // The announced address is the one that answers, and its own origin passes the local-origin check.
    const health = await fetch(`${url}/api/health`, { headers: { Origin: url! } });
    expect(health.status).toBe(200);
    expect(health.headers.get("access-control-allow-origin")).toBe(url);
    expect(((await health.json()) as { ok: boolean }).ok).toBe(true);
    const foreign = await fetch(`${url}/api/health`, { headers: { Origin: `http://127.0.0.1:${busy}` } });
    expect(foreign.status).toBe(403);

    server.child.stdin!.end();
    expect(await server.exited).toBe(0);
  }, 60_000);

  it("still refuses to start on a busy port without the flag", async () => {
    const busy = await occupyPort();
    const server = await startServer(busy, {});
    expect(await server.exited).toBe(1);
    expect(await server.ready()).toBeNull();
    expect(server.output().stderr).toMatch(/Cloudless could not start:.*EADDRINUSE/);
  }, 60_000);
});

describe("damaged saved data", () => {
  it("starts with a damaged cloudless.db, keeps it aside and says so on the health check", async () => {
    const garbage = Buffer.alloc(16_384, 0x41);
    const server = await startServer(await occupyPort(), { CLOUDLESS_PORT_FALLBACK: "1" },
      (dataDir) => writeFile(join(dataDir, "cloudless.db"), garbage));
    const url = await server.ready();
    expect(url, server.output().stderr).not.toBeNull();

    const health = (await (await fetch(`${url}/api/health`)).json()) as { ok: boolean; databaseRecovered?: { backupFile: string } };
    expect(health.ok).toBe(true);
    expect(health.databaseRecovered?.backupFile).toMatch(/^cloudless\.db\.corrupt-/);
    expect(await readFile(join(server.dataDir, health.databaseRecovered!.backupFile))).toEqual(garbage);
    expect(server.output().stderr).toContain("Cloudless could not read its saved data.");
    // The new database works: a chat can be created.
    const created = await fetch(`${url}/api/conversations`, {
      method: "POST", headers: { "Content-Type": "application/json", Origin: url! }, body: JSON.stringify({}),
    });
    expect(created.status, await created.clone().text()).toBeLessThan(300);

    server.child.stdin!.end();
    expect(await server.exited).toBe(0);
  }, 60_000);
});

describe("workflows found on this computer", () => {
  it("looks in the home folder when the desktop app starts the server with a token, and lists what is there", async () => {
    // A home folder of the test's own. The server never sees the real one.
    const home = await mkdtemp(join(tmpdir(), "cloudless-entry-home-"));
    cleanups.push(() => rm(home, { recursive: true, force: true }));
    const folder = join(home, ".agents", "skills", "roasting");
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, "SKILL.md"), [
      "---", "name: roasting", "description: Pick a plan apart to find its weak points. Use when the user says 'roast'.", "---", "",
      "1. Restate the plan in one line.", "2. List the three weakest points.", "",
    ].join("\n"));
    const server = await startServer(await occupyPort(), {
      CLOUDLESS_PORT_FALLBACK: "1", CLOUDLESS_API_TOKEN: "entry-token", HOME: home, USERPROFILE: home,
    });
    const url = await server.ready();
    expect(url, server.output().stderr).not.toBeNull();

    expect((await fetch(`${url}/api/found-workflows`)).status).toBe(401);
    const response = await fetch(`${url}/api/found-workflows`, { headers: { "X-Cloudless-Token": "entry-token" } });
    expect(response.status).toBe(200);
    const list = (await response.json()) as { enabled: boolean; counts: unknown; folders: unknown[]; workflows: Array<{ title: string; status: string }> };
    expect(list).toMatchObject({ enabled: true, counts: { ready: 1, setAside: 0, folders: 1 }, folders: [] });
    expect(list.workflows.map(({ title, status }) => ({ title, status }))).toEqual([{ title: "Roasting", status: "ready" }]);
    // Finding it wrote nothing about it to the server's output.
    const { stdout, stderr } = server.output();
    expect(stdout + stderr).not.toMatch(/roasting|SKILL\.md/i);
    expect(stdout + stderr).not.toContain(home);

    server.child.stdin!.end();
    expect(await server.exited).toBe(0);
  }, 60_000);
});
