import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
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
async function startServer(port: number, extraEnv: Record<string, string>) {
  const dataDir = await mkdtemp(join(tmpdir(), "cloudless-entry-"));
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
  return { child, exited, ready, output: () => ({ stdout, stderr }) };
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
