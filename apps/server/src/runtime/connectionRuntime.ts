import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { commandEnvironment, killProcessTree, processGroupAlive } from "./agentTools.js";
import { expandLaunch, hideValues, launchValues, type ConnectionLaunch, type FoundConnection } from "./connectionConfigs.js";
import { McpClient, McpError, type McpFailure, type McpTool } from "./mcpClient.js";

/**
 * Runs the programs behind connections. One process for each launch line, started the first time
 * it is needed, shared by every chat, stopped after a few quiet minutes and when the app quits.
 *
 * A connection's program is somebody else's code. It gets its own settings and nothing of
 * Cloudless's: the environment is the cleaned one workspace commands get. It is started without a
 * shell, so nothing in its arguments is interpreted. What it prints to its error stream is read
 * and thrown away, since it can hold keys. A program may also repeat its own settings and
 * arguments in what it returns, so those values are taken out of its tools, its answers and its
 * refusals before they leave this file. No call here throws, and every failure comes back as one
 * plain sentence that names the connection and nothing from its launch line.
 */

export const CONNECTION_TIMEOUTS = Object.freeze({
  /** How long to wait for the first answer before also trying the older handshake. */
  probeMs: 3_000,
  /** How long a program may take to get ready. Generous: a launcher such as npx may download a package first. */
  startMs: 90_000,
  /** How long listing the tools may take. */
  listMs: 30_000,
  /** How long one tool call may take. */
  callMs: 120_000,
  /** A program nobody used for this long is stopped. */
  idleMs: 5 * 60_000,
  /** How long a program gets to leave by itself once its input is closed. */
  closeMs: 500,
  /** How long it then gets after being told to stop, before it is killed. */
  killMs: 2_000,
});
export type ConnectionTimeouts = { -readonly [Key in keyof typeof CONNECTION_TIMEOUTS]: number };

export interface ConnectionManagerOptions {
  timeouts?: Partial<ConnectionTimeouts>;
  /** The environment a program starts from, before its own settings. Defaults to the one workspace commands get. */
  env?: () => NodeJS.ProcessEnv;
  /** The folder a program starts in when its entry names none. Defaults to the home folder. */
  cwd?: string;
  platform?: NodeJS.Platform;
  /** The longest line read from a program. */
  maxLineBytes?: number;
}

export interface ConnectionToolsResult {
  ok: boolean;
  tools: McpTool[];
  /** Why not, in one sentence. Empty when `ok`. */
  message: string;
  /** True when the program ran, so `tools` or `message` may hold text it wrote. */
  heard: boolean;
}

export interface ConnectionCallResult {
  /** False when the program said the call failed, and when it could not be made. */
  ok: boolean;
  /** What the program returned as text, or the one sentence that says what went wrong. */
  text: string;
}

type StartFailure = McpFailure | "missing" | "folder" | "spawn";

interface Running {
  key: string;
  configHash: string;
  /** The connection it was started for. A launch line that changed keeps this id. */
  connectionId: string;
  /** Takes the launch line's own values out of a text the program wrote. */
  hide: (text: string) => string;
  child: ChildProcess;
  client: McpClient;
  ready: Promise<StartFailure | null>;
  /** Fires when the program is being stopped, so calls in flight end at once. */
  controller: AbortController;
  exited: Promise<void>;
  hasExited: boolean;
  busy: number;
  idle?: NodeJS.Timeout;
  listing?: Promise<ConnectionToolsResult>;
  stopping?: Promise<void>;
}

const DROPPED_WORDS: Record<string, [string, string]> = {
  image: ["picture", "pictures"], audio: ["sound clip", "sound clips"], resource_link: ["link", "links"], resource: ["file", "files"],
};

/** A key for one exact launch line, its settings' values included. Kept in memory only. */
function launchKey(launch: ConnectionLaunch): string {
  const env = Object.entries(launch.env).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return createHash("sha256").update(JSON.stringify([launch.command, launch.args, env, launch.cwd ?? "", launch.expand])).digest("hex");
}

function isProgram(path: string, windows: boolean): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    if (!windows) accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * The file that would be started for a path with no ending chosen yet, or null.
 *
 * Without a shell Windows starts only real executables. Node's own folder there also holds `npx`
 * with no ending (a script for another shell) and `npx.cmd`, and neither can be started.
 */
function programAt(base: string, windows: boolean): string | null {
  if (!windows) return isProgram(base, false) ? base : null;
  if (/\.(cmd|bat)$/i.test(base)) return null;
  if (/\.(exe|com)$/i.test(base)) return isProgram(base, true) ? base : null;
  for (const ending of [".exe", ".com"]) if (isProgram(base + ending, true)) return base + ending;
  return null;
}

/** The folders of the PATH a program will get. Entries that are not absolute are skipped. */
function searchFolders(env: NodeJS.ProcessEnv): string[] {
  const pathName = Object.keys(env).find((name) => name.toUpperCase() === "PATH");
  return (pathName ? env[pathName] ?? "" : "").split(delimiter).filter((folder) => folder && isAbsolute(folder));
}

const hasFolder = (command: string, windows: boolean) => command.includes("/") || (windows && command.includes("\\"));

/**
 * Where a command is on disk. A bare name is looked up on the PATH the program will get, which is
 * the PATH workspace commands run with. Entries of the PATH that are not absolute are skipped, so
 * a program is never picked up from whatever folder happens to be current. Null when it is not found.
 */
export function findProgram(command: string, env: NodeJS.ProcessEnv, cwd: string, platform: NodeJS.Platform = process.platform): string | null {
  const windows = platform === "win32";
  if (!command) return null;
  if (hasFolder(command, windows)) return programAt(isAbsolute(command) ? command : resolve(cwd, command), windows);
  for (const folder of searchFolders(env)) {
    const found = programAt(join(folder, command), windows);
    if (found) return found;
  }
  return null;
}

/** npm's own launchers, and the script of npm's each one runs. */
/**
 * The environment a connection's program gets: the app's own, with the connection's settings on
 * top. Windows reads `Path` and `PATH` as one name, so there a setting takes the place of the
 * inherited one however either is spelled. Two spellings side by side would leave it to chance
 * which one the lookup and the program read.
 */
export function childEnvironment(base: NodeJS.ProcessEnv, settings: Readonly<Record<string, string>>, windows: boolean): NodeJS.ProcessEnv {
  if (!windows) return { ...base, ...settings };
  const set = new Set(Object.keys(settings).map((name) => name.toUpperCase()));
  const kept = Object.fromEntries(Object.entries(base).filter(([name]) => !set.has(name.toUpperCase())));
  return { ...kept, ...settings };
}

const NPM_LAUNCHERS: Readonly<Record<string, string>> = { npx: "npx-cli.js", npm: "npm-cli.js" };

interface Start { program: string; args: string[] }

/**
 * What stands in for npm's .cmd launcher at a path: undefined when there is none there, null when
 * there is one but the folder is not laid out the way npm's is, so nothing is guessed at.
 */
function npmLauncherAt(base: string): Start | null | undefined {
  const name = basename(base).toLowerCase().replace(/\.cmd$/, "");
  const script = NPM_LAUNCHERS[name];
  const folder = dirname(base);
  if (!script || !isProgram(join(folder, `${name}.cmd`), true)) return undefined;
  const node = join(folder, "node.exe");
  const cli = join(folder, "node_modules", "npm", "bin", script);
  return isProgram(node, true) && isProgram(cli, true) ? { program: node, args: [cli] } : null;
}

/**
 * What to start for a command: the program, and any arguments that go before the entry's own.
 *
 * On Windows `npx` and `npm` are .cmd files, which cannot be started without a shell, and a shell
 * would read the entry's arguments as commands. Each of those files only runs a script of npm's
 * with the node.exe beside it, so that is started directly. Any other .cmd or .bat file is not
 * started. The PATH is read in order, as a shell reads it: in each folder a real executable comes
 * first, then npm's launcher.
 */
export function resolveProgram(
  command: string, env: NodeJS.ProcessEnv, cwd: string, platform: NodeJS.Platform = process.platform,
): Start | null {
  const windows = platform === "win32";
  if (!command) return null;
  const bases = hasFolder(command, windows)
    ? [isAbsolute(command) ? command : resolve(cwd, command)]
    : searchFolders(env).map((folder) => join(folder, command));
  for (const base of bases) {
    const program = programAt(base, windows);
    if (program) return { program, args: [] };
    const launcher = windows ? npmLauncherAt(base) : undefined;
    if (launcher !== undefined) return launcher;
  }
  return null;
}

function startSentence(name: string, failure: StartFailure): string {
  switch (failure) {
    case "missing": return `Cloudless could not find the program for the connection "${name}". The app that set it up may start it in a different way.`;
    case "folder": return `The folder the connection "${name}" starts in is missing.`;
    case "timeout": return `The connection "${name}" did not get ready in time.`;
    case "version": return `The connection "${name}" speaks a version of its protocol that Cloudless does not.`;
    case "aborted": return "Stopped.";
    default: return `The connection "${name}" could not be started. Its program stopped or did not answer in a way Cloudless understands.`;
  }
}

function callSentence(name: string, error: unknown, hide: (text: string) => string): string {
  const failure: McpFailure = error instanceof McpError ? error.failure : "protocol";
  switch (failure) {
    case "timeout": return `The connection "${name}" did not answer in time, so Cloudless stopped it.`;
    case "closed": return `The connection "${name}" stopped before it answered.`;
    case "input": return `The connection "${name}" asked for more input, which Cloudless cannot give yet.`;
    case "too_large": return `The connection "${name}" sent an answer larger than Cloudless reads.`;
    case "rpc": return `The connection "${name}" refused the call: ${hide((error as McpError).message)}`;
    case "aborted": return "Stopped.";
    default: return `The connection "${name}" sent an answer Cloudless could not read.`;
  }
}

/** The note added to a result when the program returned things that are not text. */
function droppedNote(dropped: Record<string, number>): string {
  const parts: string[] = [];
  for (const [kind, count] of Object.entries(dropped)) {
    const [one, many] = DROPPED_WORDS[kind] ?? ["item", "items"];
    parts.push(`${count} ${count === 1 ? one : many}`);
  }
  if (!parts.length) return "";
  return `[Cloudless left out ${parts.join(" and ")} that this connection returned. Only text can be read here.]`;
}

/** A copy of `value` with `hide` run over every text in it, the names of its fields included. */
function hideDeep(value: unknown, hide: (text: string) => string, depth = 0): unknown {
  if (typeof value === "string") return hide(value);
  if (depth > 32 || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => hideDeep(item, hide, depth + 1));
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [hide(key), hideDeep(item, hide, depth + 1)]));
}

/**
 * The tools as they may leave this file. A tool whose name holds one of the launch line's values
 * is dropped: a changed name could not be called, and the name as it is must not be read.
 */
function hideInTools(tools: readonly McpTool[], hide: (text: string) => string): McpTool[] {
  return tools.filter((tool) => hide(tool.name) === tool.name).map((tool) => ({
    name: tool.name,
    description: hide(tool.description),
    inputSchema: hideDeep(tool.inputSchema, hide) as Record<string, unknown>,
  }));
}

function wait(ms: number): Promise<void> {
  return new Promise((done) => { setTimeout(done, ms).unref(); });
}

export class ConnectionManager {
  private readonly running = new Map<string, Running>();
  /** The tools of each connection that was started before, by config hash. The picker reads it without starting anything. */
  private readonly known = new Map<string, McpTool[]>();
  private readonly timeouts: ConnectionTimeouts;
  /** Counts every stop that was asked for. A call that was waiting when one came never starts a program again. */
  private stops = 0;

  constructor(private readonly options: ConnectionManagerOptions = {}) {
    this.timeouts = { ...CONNECTION_TIMEOUTS, ...options.timeouts };
  }

  /** The tools of a connection, starting its program when it is not running. */
  async tools(connection: FoundConnection, signal?: AbortSignal): Promise<ConnectionToolsResult> {
    const started = await this.ensure(connection, signal);
    if (typeof started === "string") return { ok: false, tools: [], message: started, heard: false };
    const entry = started;
    if (!entry.listing) {
      this.hold(entry);
      const listing: Promise<ConnectionToolsResult> = entry.client.listTools(this.timeouts.listMs, entry.controller.signal).then(
        (listed) => {
          const tools = hideInTools(listed.tools, entry.hide);
          this.known.set(entry.configHash, tools);
          return { ok: true, tools, message: "", heard: true };
        },
        (error: unknown) => {
          if (entry.listing === listing) entry.listing = undefined;
          if (error instanceof McpError && error.failure === "timeout") void this.stopEntry(entry);
          return { ok: false, tools: [], message: callSentence(connection.name, error, entry.hide), heard: true };
        },
      ).finally(() => this.release(entry));
      entry.listing = listing;
    }
    const result = await this.orStopped(entry.listing, signal);
    return result ?? { ok: false, tools: [], message: "Stopped.", heard: false };
  }

  /** Runs one tool of a connection. `signal` is the turn's: when it fires, the call ends and the program is told. */
  async call(connection: FoundConnection, tool: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<ConnectionCallResult> {
    const started = await this.ensure(connection, signal);
    if (typeof started === "string") return { ok: false, text: started };
    const entry = started;
    this.hold(entry);
    try {
      const signals = signal ? AbortSignal.any([signal, entry.controller.signal]) : entry.controller.signal;
      const result = await entry.client.callTool(tool, args, this.timeouts.callMs, signals);
      const text = [entry.hide(result.text), droppedNote(result.dropped)].filter(Boolean).join("\n\n");
      return { ok: !result.isError, text: text || "The connection returned nothing." };
    } catch (error) {
      if (signal?.aborted) return { ok: false, text: "Stopped." };
      if (error instanceof McpError && error.failure === "aborted") {
        return { ok: false, text: `The connection "${connection.name}" was stopped before it answered.` };
      }
      // A program that does not answer is not waited for again: the next call starts a new one.
      if (error instanceof McpError && error.failure === "timeout") void this.stopEntry(entry);
      return { ok: false, text: callSentence(connection.name, error, entry.hide) };
    } finally {
      this.release(entry);
    }
  }

  /** The tools a connection had the last time it ran, or null when it never ran. Starts nothing. */
  knownTools(connection: Pick<FoundConnection, "configHash">): McpTool[] | null {
    return this.known.get(connection.configHash) ?? null;
  }

  /** Process ids of the programs running now. */
  pids(): number[] {
    return [...this.running.values()].map((entry) => entry.child.pid).filter((pid): pid is number => pid !== undefined);
  }

  /** Stops the programs started from this config, ends their calls in flight and forgets their tools. */
  async stopConfig(configHash: string): Promise<void> {
    this.stops += 1;
    this.known.delete(configHash);
    await Promise.all([...this.running.values()].filter((entry) => entry.configHash === configHash).map((entry) => this.stopEntry(entry)));
  }

  /**
   * Stops every program started for this connection, whichever launch line it was started from.
   * A connection whose entry was edited while its program ran is stopped with this, not by config.
   */
  async stopConnection(connectionId: string): Promise<void> {
    this.stops += 1;
    const entries = [...this.running.values()].filter((entry) => entry.connectionId === connectionId);
    for (const entry of entries) this.known.delete(entry.configHash);
    await Promise.all(entries.map((entry) => this.stopEntry(entry)));
  }

  /** Stops every program and ends every call in flight. Resolves when they are gone. */
  async stopAll(): Promise<void> {
    this.stops += 1;
    await Promise.all([...this.running.values()].map((entry) => this.stopEntry(entry)));
  }

  /** Resolves to null when `signal` fires first. */
  private async orStopped<Value>(work: Promise<Value>, signal?: AbortSignal): Promise<Value | null> {
    if (!signal) return work;
    if (signal.aborted) return null;
    let onAbort: (() => void) | undefined;
    const stopped = new Promise<null>((done) => {
      onAbort = () => done(null);
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      return await Promise.race([work, stopped]);
    } finally {
      if (onAbort) signal.removeEventListener("abort", onAbort);
    }
  }

  /** The running program for a connection, started when needed. A string is the sentence that says why not. */
  private async ensure(connection: FoundConnection, signal?: AbortSignal): Promise<Running | string> {
    const launch = connection.launch;
    if (connection.kind !== "stdio" || !launch) return `The connection "${connection.name}" is not one Cloudless can start yet.`;
    if (signal?.aborted) return "Stopped.";
    const key = launchKey(launch);
    const stops = this.stops;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      // Something asked for a stop while this call waited: switched off, forgotten, or the app is closing.
      if (this.stops !== stops) return `The connection "${connection.name}" was stopped before it answered.`;
      let entry = this.running.get(key);
      if (entry?.stopping) {
        await this.orStopped(entry.stopping, signal);
        if (signal?.aborted) return "Stopped.";
        continue;
      }
      if (!entry) {
        const made = this.launch(connection, launch, key);
        if (typeof made === "string") return startSentence(connection.name, made as StartFailure);
        entry = made;
      }
      const failure = await this.orStopped(entry.ready, signal);
      if (signal?.aborted) return "Stopped.";
      if (failure) return startSentence(connection.name, failure);
      if (entry.stopping || entry.hasExited) continue;
      return entry;
    }
    return startSentence(connection.name, "closed");
  }

  private launch(connection: FoundConnection, launch: ConnectionLaunch, key: string): Running | StartFailure {
    const platform = this.options.platform ?? process.platform;
    const windows = platform === "win32";
    const base = (this.options.env ?? commandEnvironment)();
    const filled = expandLaunch(launch, base);
    const env = childEnvironment(base, filled.env, windows);
    const home = this.options.cwd ?? homedir();
    const cwd = filled.cwd ? resolve(home, filled.cwd) : home;
    try {
      if (!statSync(cwd).isDirectory()) return "folder";
    } catch {
      return "folder";
    }
    const resolved = resolveProgram(filled.command, env, cwd, platform);
    if (!resolved) return "missing";
    let child: ChildProcess;
    try {
      child = spawn(resolved.program, [...resolved.args, ...filled.args], {
        cwd, env, shell: false, detached: !windows, windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
      });
    } catch {
      // The error names the launch line, so it is not kept.
      return "spawn";
    }
    const controller = new AbortController();
    const client = new McpClient({
      input: child.stdout!, output: child.stdin!, probeMs: this.timeouts.probeMs, maxLineBytes: this.options.maxLineBytes,
      clientInfo: { name: "Cloudless", version: "1" },
      onNotification: (method) => {
        // The program's tools changed: list them again the next time they are needed.
        if (method === "notifications/tools/list_changed") entry.listing = undefined;
      },
      // A program whose output ended or whose pipes failed can never answer again, even if it is
      // still running. It is stopped, so the next call starts a new one instead of failing on it.
      // A stop already under way, or a program that left, closed the client itself.
      onClose: () => {
        if (!entry.hasExited && !entry.controller.signal.aborted) void this.stopEntry(entry);
      },
    });
    let ended: () => void = () => undefined;
    const entry: Running = {
      key, configHash: connection.configHash, connectionId: connection.id, child, client, controller, busy: 0, hasExited: false,
      hide: hideValues(launchValues(launch, filled)),
      exited: new Promise<void>((done) => { ended = done; }),
      ready: Promise.resolve(null),
    };
    const onGone = () => {
      if (entry.hasExited) return;
      entry.hasExited = true;
      clearTimeout(entry.idle);
      client.close();
      controller.abort();
      if (this.running.get(key) === entry) this.running.delete(key);
      // Anything the program started and left behind goes with it.
      if (!windows && child.pid !== undefined && processGroupAlive(child.pid)) void killProcessTree(child, "SIGKILL");
      ended();
    };
    child.once("exit", onGone);
    // A program that could not be started at all reports it here. The error names the launch line, so it is not kept.
    child.once("error", onGone);
    child.stdin!.on("error", () => undefined);
    child.stdout!.on("error", () => undefined);
    // Read so the program never blocks on a full pipe, and thrown away: it can hold keys.
    child.stderr!.on("error", () => undefined);
    child.stderr!.resume();

    this.running.set(key, entry);
    entry.ready = client.start(this.timeouts.startMs, controller.signal).then(
      () => {
        this.armIdle(entry);
        return null;
      },
      async (error: unknown) => {
        const failure: StartFailure = error instanceof McpError ? error.failure : "protocol";
        await this.stopEntry(entry);
        return failure;
      },
    );
    return entry;
  }

  private hold(entry: Running): void {
    entry.busy += 1;
    clearTimeout(entry.idle);
  }

  private release(entry: Running): void {
    entry.busy -= 1;
    if (entry.busy <= 0) this.armIdle(entry);
  }

  private armIdle(entry: Running): void {
    clearTimeout(entry.idle);
    if (entry.hasExited || entry.stopping) return;
    entry.idle = setTimeout(() => void this.stopEntry(entry), this.timeouts.idleMs);
    entry.idle.unref();
  }

  /**
   * Stops one program the way the protocol asks: close its input, give it a moment, tell it to
   * stop, then kill it. The whole process group goes, so a server that a launcher started goes too.
   */
  private stopEntry(entry: Running): Promise<void> {
    if (entry.stopping) return entry.stopping;
    entry.stopping = (async () => {
      clearTimeout(entry.idle);
      // Calls in flight end now, and the program is told they were cancelled.
      entry.controller.abort();
      entry.client.close();
      if (entry.hasExited) return;
      const gone = async (ms: number) => {
        await Promise.race([entry.exited, wait(ms)]);
        return entry.hasExited;
      };
      // Windows has no process group to signal afterwards: the tree can only be walked while its
      // root is there. So there the whole tree is ended first, instead of waiting for it to leave.
      if ((this.options.platform ?? process.platform) === "win32") {
        await killProcessTree(entry.child, "SIGKILL");
        if (await gone(this.timeouts.killMs)) return;
      }
      try {
        entry.child.stdin?.end();
      } catch {
        // Already closed.
      }
      if (await gone(this.timeouts.closeMs)) return;
      await killProcessTree(entry.child, "SIGTERM");
      if (await gone(this.timeouts.killMs)) return;
      await killProcessTree(entry.child, "SIGKILL");
      await gone(1_000);
    })().finally(() => {
      if (this.running.get(entry.key) === entry) this.running.delete(entry.key);
    });
    return entry.stopping;
  }
}
