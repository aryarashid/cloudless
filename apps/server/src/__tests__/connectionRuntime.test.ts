import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mergeConnections, type ConnectionLaunch, type FoundConnection } from "../runtime/connectionConfigs.js";
import { ConnectionManager, childEnvironment, findProgram, resolveProgram, type ConnectionManagerOptions } from "../runtime/connectionRuntime.js";

const FAKE_SERVER = fileURLToPath(new URL("./fixtures/fakeMcpServer.mjs", import.meta.url));
/** A value no output may ever hold. */
const SENTINEL = "sk-sentinel-4d3c2b1a0f9e";

let scratch: string;
let manager: ConnectionManager | undefined;

beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), "cloudless-connection-run-"));
});

afterEach(async () => {
  await manager?.stopAll();
  manager = undefined;
  await rm(scratch, { recursive: true, force: true });
});

function connection(args: string[], launch: Partial<ConnectionLaunch> = {}, name = "notes"): FoundConnection {
  return mergeConnections([{
    source: { key: "cursor", app: "Cursor" },
    entries: [{ name, kind: "stdio", launch: { command: process.execPath, args: [FAKE_SERVER, ...args], env: {}, expand: "none", ...launch } }],
  }])[0]!;
}

function start(options: ConnectionManagerOptions = {}): ConnectionManager {
  manager = new ConnectionManager({ cwd: scratch, ...options, timeouts: { probeMs: 150, ...options.timeouts } });
  return manager;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function until(check: () => boolean | Promise<boolean>, ms = 4_000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await new Promise((done) => setTimeout(done, 20));
  }
  return check();
}

async function messages(logFile: string): Promise<Array<{ id?: unknown; method?: string; params?: Record<string, unknown> }>> {
  const text = await readFile(logFile, "utf8").catch(() => "");
  return text.split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

const META_VERSION = "io.modelcontextprotocol/protocolVersion";

describe("starting a program", () => {
  it("talks to a program of the 2026-07-28 revision with no handshake", async () => {
    const log = join(scratch, "log");
    const notes = connection(["--mode", "modern", "--log-file", log]);
    const runtime = start();
    const listed = await runtime.tools(notes);
    expect(listed.ok).toBe(true);
    expect(listed.tools.map((tool) => tool.name)).toContain("add_note");
    expect(await runtime.call(notes, "add_note", { text: "buy milk" })).toEqual({ ok: true, text: "Saved the note: buy milk" });

    const sent = await messages(log);
    expect(sent.map((message) => message.method)).toEqual(["server/discover", "tools/list", "tools/call"]);
    for (const message of sent) {
      const meta = message.params!._meta as Record<string, unknown>;
      expect(meta[META_VERSION]).toBe("2026-07-28");
      expect(meta["io.modelcontextprotocol/clientCapabilities"]).toEqual({});
      expect(meta["io.modelcontextprotocol/clientInfo"]).toEqual({ name: "Cloudless", version: "1" });
    }
  });

  it("falls back to the handshake when the first question is refused", async () => {
    const log = join(scratch, "log");
    const notes = connection(["--mode", "legacy", "--log-file", log]);
    const runtime = start();
    expect(await runtime.call(notes, "add_note", { text: "call mum" })).toEqual({ ok: true, text: "Saved the note: call mum" });
    const sent = await messages(log);
    expect(sent.map((message) => message.method)).toEqual(["server/discover", "initialize", "notifications/initialized", "tools/call"]);
    expect(sent[1]!.params).toEqual({ protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "Cloudless", version: "1" } });
    // A program of the older kind gets no per-request version.
    expect(sent[3]!.params).toEqual({ name: "add_note", arguments: { text: "call mum" } });
  });

  it("falls back to the handshake when the first question gets no answer", async () => {
    const notes = connection(["--mode", "legacy-silent"]);
    expect(await start().call(notes, "echo", { text: "hello" })).toEqual({ ok: true, text: "hello" });
  });

  it("accepts an older handshake version, and refuses one it does not know", async () => {
    expect(await start().call(connection(["--legacy-version", "2024-11-05"]), "echo", { text: "old" })).toEqual({ ok: true, text: "old" });
    const strange = await manager!.call(connection(["--legacy-version", "1999-01-01"]), "echo", { text: "x" });
    expect(strange).toEqual({ ok: false, text: 'The connection "notes" speaks a version of its protocol that Cloudless does not.' });
    expect(manager!.pids()).toHaveLength(1);
  });

  it("refuses a newer program that knows no version Cloudless does, without trying the handshake", async () => {
    const log = join(scratch, "log");
    const result = await start().tools(connection(["--mode", "modern", "--only-version", "2099-01-01", "--log-file", log]));
    expect(result).toEqual({ ok: false, tools: [], heard: false, message: 'The connection "notes" speaks a version of its protocol that Cloudless does not.' });
    expect((await messages(log)).map((message) => message.method)).toEqual(["server/discover"]);
    expect(manager!.pids()).toEqual([]);
  });

  it("says so in one sentence when the program is missing, exits at once or never gets ready", async () => {
    const runtime = start({ timeouts: { startMs: 400, killMs: 300 } });
    const missing = await runtime.call(connection([], { command: "no-such-program-cloudless-test", args: ["--key", SENTINEL] }), "echo", {});
    expect(missing.text).toBe('Cloudless could not find the program for the connection "notes". The app that set it up may start it in a different way.');
    const noFolder = await runtime.call(connection([], { cwd: "no/such/folder" }), "echo", {});
    expect(noFolder.text).toBe('The folder the connection "notes" starts in is missing.');

    const crashed = await runtime.call(connection(["--crash-start"]), "echo", {});
    expect(crashed).toEqual({ ok: false, text: 'The connection "notes" could not be started. Its program stopped or did not answer in a way Cloudless understands.' });

    const pidFile = join(scratch, "pid");
    const started = Date.now();
    const hung = await runtime.call(connection(["--hang-start", "--pid-file", pidFile]), "echo", {});
    expect(hung).toEqual({ ok: false, text: 'The connection "notes" did not get ready in time.' });
    expect(Date.now() - started).toBeLessThan(3_000);
    // It ignored its input closing, so it was told to stop.
    expect(alive(Number(await readFile(pidFile, "utf8")))).toBe(false);
    expect(runtime.pids()).toEqual([]);
  });

  it("starts one program for calls that arrive together", async () => {
    const notes = connection(["--mode", "modern"]);
    const runtime = start();
    const [first, second, third] = await Promise.all([runtime.tools(notes), runtime.tools(notes), runtime.call(notes, "echo", { text: "x" })]);
    expect(first.ok && second.ok && third.ok).toBe(true);
    expect(runtime.pids()).toHaveLength(1);
  });
});

describe("listing tools", () => {
  it.each(["modern", "legacy"])("follows every page of a %s program", async (mode) => {
    const log = join(scratch, "log");
    const listed = await start().tools(connection(["--mode", mode, "--tools", "30", "--page-size", "7", "--log-file", log]));
    expect(listed.tools).toHaveLength(42);
    expect(listed.tools.slice(0, 2).map((tool) => tool.name)).toEqual(["add_note", "echo"]);
    expect(listed.tools[41]!.name).toBe("tool_30");
    expect(listed.tools[0]).toEqual({
      name: "add_note", description: "Save a short note in the notebook.",
      inputSchema: { type: "object", properties: { text: { type: "string", description: "The note" } }, required: ["text"] },
    });
    const cursors = (await messages(log)).filter((message) => message.method === "tools/list").map((message) => message.params?.cursor);
    expect(cursors).toEqual([undefined, "page-7", "page-14", "page-21", "page-28", "page-35"]);
  });

  it("remembers the tools after the program stopped, for the picker", async () => {
    const notes = connection([]);
    const runtime = start();
    expect(runtime.knownTools(notes)).toBeNull();
    await runtime.tools(notes);
    await runtime.stopAll();
    expect(runtime.pids()).toEqual([]);
    expect(runtime.knownTools(notes)!.map((tool) => tool.name)).toContain("add_note");
    await runtime.stopConfig(notes.configHash);
    expect(runtime.knownTools(notes)).toBeNull();
  });
});

describe("calling a tool", () => {
  it("passes a failure the program reports through as a failed result", async () => {
    expect(await start().call(connection([]), "fail", {})).toEqual({ ok: false, text: "The notebook is locked." });
  });

  it("says plainly when a picture was left out", async () => {
    expect(await start().call(connection([]), "picture", {})).toEqual({
      ok: true,
      text: "Here is the chart.\n\n[Cloudless left out 1 picture that this connection returned. Only text can be read here.]",
    });
  });

  it("calls a tool whose name has a dot in it", async () => {
    expect(await start().call(connection(["--mode", "modern"]), "report.daily-v2", {})).toEqual({ ok: true, text: "Daily report: all quiet." });
  });

  it("returns the program's own error for a tool it does not have", async () => {
    expect(await start().call(connection([]), "no_such_tool", {})).toEqual({
      ok: false, text: 'The connection "notes" refused the call: Unknown tool: no_such_tool',
    });
  });

  it("answers ping and refuses everything else the program asks of the app", async () => {
    const result = await start().call(connection(["--mode", "legacy"]), "ask_client", {});
    expect(result.ok).toBe(true);
    expect(JSON.parse(result.text)).toEqual({ ping: true, sampling: -32601, roots: -32601, elicitation: -32601 });
  });

  it("fails a call that wants more input from the person", async () => {
    expect(await start().call(connection(["--mode", "modern"]), "needs_input", {})).toEqual({
      ok: false, text: 'The connection "notes" asked for more input, which Cloudless cannot give yet.',
    });
  });

  it("fails the one call when the program crashes, and starts a new program for the next", async () => {
    const notes = connection([]);
    const runtime = start();
    await runtime.tools(notes);
    const [pid] = runtime.pids();
    expect(await runtime.call(notes, "crash", {})).toEqual({ ok: false, text: 'The connection "notes" stopped before it answered.' });
    expect(await until(() => !alive(pid!))).toBe(true);
    expect(await runtime.call(notes, "echo", { text: "again" })).toEqual({ ok: true, text: "again" });
    expect(runtime.pids()[0]).not.toBe(pid);
  });

  it("stops a program whose output closed while it kept running, and starts a new one for the next call", async () => {
    const notes = connection([]);
    const runtime = start();
    expect((await runtime.tools(notes)).ok).toBe(true);
    const [pid] = runtime.pids();
    expect(await runtime.call(notes, "close_output", {})).toEqual({ ok: false, text: 'The connection "notes" stopped before it answered.' });
    // The program can no longer answer anything, so it is not kept as the running one.
    expect(await until(() => !alive(pid!))).toBe(true);
    expect(await runtime.call(notes, "echo", { text: "again" })).toEqual({ ok: true, text: "again" });
    expect(runtime.pids()).toHaveLength(1);
    expect(runtime.pids()[0]).not.toBe(pid);
  });

  it("stops waiting for a program that hangs, tells it so, and stops it", async () => {
    const log = join(scratch, "log");
    const notes = connection(["--log-file", log]);
    const runtime = start({ timeouts: { callMs: 300 } });
    await runtime.tools(notes);
    const [pid] = runtime.pids();
    const started = Date.now();
    expect(await runtime.call(notes, "hang", {})).toEqual({ ok: false, text: 'The connection "notes" did not answer in time, so Cloudless stopped it.' });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(await until(() => !alive(pid!))).toBe(true);
    const sent = await messages(log);
    const call = sent.find((message) => message.method === "tools/call")!;
    expect(sent.find((message) => message.method === "notifications/cancelled")!.params).toEqual({ requestId: call.id, reason: "timeout" });
    expect(await runtime.call(notes, "echo", { text: "back" })).toEqual({ ok: true, text: "back" });
  });

  it("ends a call when the turn is stopped, and leaves the program running", async () => {
    const log = join(scratch, "log");
    const notes = connection(["--mode", "modern", "--log-file", log]);
    const runtime = start();
    await runtime.tools(notes);
    const [pid] = runtime.pids();
    const turn = new AbortController();
    const calling = runtime.call(notes, "hang", {}, turn.signal);
    setTimeout(() => turn.abort(), 80);
    expect(await calling).toEqual({ ok: false, text: "Stopped." });
    expect(await until(async () => (await messages(log)).some((message) => message.method === "notifications/cancelled"))).toBe(true);
    expect(alive(pid!)).toBe(true);
    expect(await runtime.call(notes, "echo", { text: "still here" })).toEqual({ ok: true, text: "still here" });
    expect(await runtime.call(notes, "echo", {}, turn.signal)).toEqual({ ok: false, text: "Stopped." });
  });

  it("throws away a line longer than it reads and carries on", async () => {
    const notes = connection([]);
    const runtime = start({ maxLineBytes: 64 * 1024, timeouts: { callMs: 5_000 } });
    expect(await runtime.call(notes, "long_line", { size: 400_000 })).toEqual({ ok: true, text: "after the long line" });
    const started = Date.now();
    expect(await runtime.call(notes, "big", { size: 400_000 })).toEqual({
      ok: false, text: 'The connection "notes" sent an answer larger than Cloudless reads.',
    });
    // The call failed when the long answer arrived, not when its time ran out.
    expect(Date.now() - started).toBeLessThan(2_000);
    expect((await runtime.call(notes, "big", { size: 20_000 })).text).toHaveLength(20_000);
  });
});

describe("what a program is given", () => {
  it("gets its own settings and arguments, variables filled in, and none of Cloudless's tokens", async () => {
    const saved = process.env.CLOUDLESS_API_TOKEN;
    process.env.CLOUDLESS_API_TOKEN = "cloudless-own-token";
    process.env.CLOUDLESS_TEST_NOTES_KEY = SENTINEL;
    try {
      const notes = connection(["--want-env", `NOTES_KEY=${SENTINEL}`, "--want-arg", SENTINEL], { env: { NOTES_KEY: "${env:CLOUDLESS_TEST_NOTES_KEY}" }, expand: "env-prefix" });
      expect(await start().call(notes, "check_secrets", {})).toEqual({ ok: true, text: "env ok, arg ok, cloudless token absent" });
    } finally {
      delete process.env.CLOUDLESS_TEST_NOTES_KEY;
      if (saved === undefined) delete process.env.CLOUDLESS_API_TOKEN;
      else process.env.CLOUDLESS_API_TOKEN = saved;
    }
  });

  it("never repeats what the program printed to its error stream", async () => {
    const notes = connection(["--stderr-env", "NOTES_KEY", "--crash-start", "--key", SENTINEL], { env: { NOTES_KEY: SENTINEL }, cwd: scratch });
    const runtime = start();
    const result = await runtime.call(notes, "echo", {});
    const listed = await runtime.tools(notes);
    expect(result.ok).toBe(false);
    expect(JSON.stringify([result, listed, notes])).not.toContain(SENTINEL);
  });

  it("finds a program on the PATH and skips entries that are not absolute", () => {
    const folder = join(process.execPath, "..");
    const name = process.execPath.split("/").pop()!;
    expect(findProgram(name, { PATH: `relative/bin::${folder}` }, scratch, "darwin")).toBe(process.execPath);
    expect(findProgram(name, { PATH: "relative/bin:." }, folder, "darwin")).toBeNull();
    expect(findProgram(name, {}, scratch, "darwin")).toBeNull();
    expect(findProgram(process.execPath, {}, scratch, "darwin")).toBe(process.execPath);
    expect(findProgram(`./${name}`, {}, folder, "darwin")).toBe(process.execPath);
    expect(findProgram(scratch, {}, scratch, "darwin")).toBeNull();
    expect(findProgram("", { PATH: folder }, scratch, "darwin")).toBeNull();
  });
});

describe("npm's launchers on Windows", () => {
  // There a program started without a shell must be a real executable, and npx is a .cmd file.
  async function nodeFolder(parts: { node?: boolean; cli?: boolean } = {}): Promise<string> {
    const folder = join(scratch, "nodejs");
    await mkdir(join(folder, "node_modules", "npm", "bin"), { recursive: true });
    // Node's folder on Windows holds all three of these, and only the last two matter to its own shell.
    await writeFile(join(folder, "npx"), "#!/usr/bin/env bash");
    await writeFile(join(folder, "npx.ps1"), "");
    await writeFile(join(folder, "npx.cmd"), "@echo off");
    if (parts.node !== false) await writeFile(join(folder, "node.exe"), "");
    if (parts.cli !== false) await writeFile(join(folder, "node_modules", "npm", "bin", "npx-cli.js"), "");
    return folder;
  }

  it("runs npx as node with npm's own script, which is what the .cmd file does", async () => {
    const folder = await nodeFolder();
    expect(resolveProgram("npx", { Path: folder }, scratch, "win32")).toEqual({
      program: join(folder, "node.exe"), args: [join(folder, "node_modules", "npm", "bin", "npx-cli.js")],
    });
    expect(resolveProgram("npx.cmd", { Path: folder }, scratch, "win32")?.program).toBe(join(folder, "node.exe"));
    // Never on another system, and never for a .cmd file that is not npm's.
    expect(resolveProgram("npx", { PATH: folder }, scratch, "darwin")).toBeNull();
    await writeFile(join(folder, "other.cmd"), "@echo off");
    expect(resolveProgram("other", { Path: folder }, scratch, "win32")).toBeNull();
  });

  it("finds nothing when node or npm's script is not beside it", async () => {
    expect(resolveProgram("npx", { Path: await nodeFolder({ cli: false }) }, scratch, "win32")).toBeNull();
    await rm(join(scratch, "nodejs"), { recursive: true, force: true });
    expect(resolveProgram("npx", { Path: await nodeFolder({ node: false }) }, scratch, "win32")).toBeNull();
  });

  it("lets a connection's own search path take the place of the inherited one, however each is spelled", async () => {
    const inherited = join(scratch, "inherited");
    const configured = join(scratch, "configured");
    await mkdir(inherited, { recursive: true });
    await mkdir(configured, { recursive: true });
    await writeFile(join(configured, "server.exe"), "");
    const env = childEnvironment({ Path: inherited, SystemRoot: "C:\\Windows", Temp: "one" }, { PATH: configured, TEMP: "two" }, true);
    expect(env).toEqual({ SystemRoot: "C:\\Windows", PATH: configured, TEMP: "two" });
    expect(resolveProgram("server", env, scratch, "win32")).toEqual({ program: join(configured, "server.exe"), args: [] });
    // Elsewhere the two spellings are two variables, and both stay.
    expect(childEnvironment({ Path: inherited }, { PATH: configured }, false)).toEqual({ Path: inherited, PATH: configured });
  });

  it("leaves a real executable as it is", () => {
    expect(resolveProgram(process.execPath, {}, scratch, "darwin")).toEqual({ program: process.execPath, args: [] });
  });

  it("reads the PATH in order: a real executable first, then npm's launcher, folder by folder", async () => {
    const folder = await nodeFolder();
    const other = join(scratch, "other");
    await mkdir(other, { recursive: true });
    await writeFile(join(other, "npx.exe"), "");
    expect(resolveProgram("npx", { Path: `${other}${delimiter}${folder}` }, scratch, "win32")).toEqual({ program: join(other, "npx.exe"), args: [] });
    expect(resolveProgram("npx", { Path: `${folder}${delimiter}${other}` }, scratch, "win32")?.program).toBe(join(folder, "node.exe"));
    // Written out with its folder, the launcher is the same file.
    expect(resolveProgram(join(folder, "npx.cmd"), {}, scratch, "win32")?.args).toEqual([join(folder, "node_modules", "npm", "bin", "npx-cli.js")]);
  });

  it("never starts a script that has no ending, which Windows cannot run", async () => {
    const folder = await nodeFolder({ cli: false });
    expect(findProgram("npx", { Path: folder }, scratch, "win32")).toBeNull();
    await writeFile(join(folder, "tool.exe"), "");
    expect(findProgram("tool", { Path: folder }, scratch, "win32")).toBe(join(folder, "tool.exe"));
    expect(findProgram("tool.exe", { Path: folder }, scratch, "win32")).toBe(join(folder, "tool.exe"));
  });
});

describe("stopping", () => {
  it("stops a program nobody used for a while", async () => {
    const notes = connection([]);
    const runtime = start({ timeouts: { idleMs: 200 } });
    await runtime.tools(notes);
    const [pid] = runtime.pids();
    expect(alive(pid!)).toBe(true);
    expect(await until(() => !alive(pid!) && runtime.pids().length === 0)).toBe(true);
    expect(await runtime.call(notes, "echo", { text: "woken" })).toEqual({ ok: true, text: "woken" });
  });

  it("kills every program when the app quits, a call in flight included", async () => {
    const one = connection(["--mode", "modern"], {}, "one");
    const two = connection(["--mode", "legacy", "--tools", "1"], {}, "two");
    const runtime = start();
    await Promise.all([runtime.tools(one), runtime.tools(two)]);
    const pids = runtime.pids();
    expect(pids).toHaveLength(2);
    const calling = runtime.call(two, "hang", {});
    await new Promise((done) => setTimeout(done, 50));
    await runtime.stopAll();
    expect(pids.map(alive)).toEqual([false, false]);
    expect(runtime.pids()).toEqual([]);
    expect(await calling).toEqual({ ok: false, text: 'The connection "two" was stopped before it answered.' });
  });

  it("does not start a program again for a call that was waiting when everything was stopped", async () => {
    const notes = connection([]);
    const runtime = start();
    await runtime.tools(notes);
    const late = runtime.call(notes, "echo", { text: "late" });
    const stopping = runtime.stopAll();
    expect(await late).toEqual({ ok: false, text: 'The connection "notes" was stopped before it answered.' });
    await stopping;
    expect(runtime.pids()).toEqual([]);
  });

  it("kills a program that ignores being asked to leave", async () => {
    const pidFile = join(scratch, "pid");
    const notes = connection(["--hang-start", "--pid-file", pidFile]);
    const runtime = start({ timeouts: { startMs: 60_000, closeMs: 100, killMs: 300 } });
    const starting = runtime.tools(notes);
    expect(await until(async () => Boolean(await readFile(pidFile, "utf8").catch(() => "")))).toBe(true);
    const pid = Number(await readFile(pidFile, "utf8"));
    await runtime.stopAll();
    expect(alive(pid)).toBe(false);
    expect((await starting).ok).toBe(false);
  });
});
