import { createHash } from "node:crypto";
import { join } from "node:path";
import { redactSecrets } from "./secretRedactor.js";

/**
 * Where other AI apps keep their list of connections (what those apps call MCP servers), and how
 * to read each list. Nothing here opens a file or starts a program: it turns a path and a file's
 * text into entries.
 *
 * Each app's path and format was checked in that app's own documentation on 2026-12-02. The link
 * is next to each one. An app whose format could not be confirmed there is not read.
 *
 * A connection's settings and arguments can hold passwords and API keys. They stay in `launch`,
 * which is not enumerable, so turning an entry into JSON or logging it leaves them out.
 */

export const CONNECTION_LIMITS = Object.freeze({
  /** A list larger than this is not read. One app keeps its whole state in the same file. */
  fileBytes: 8 * 1024 * 1024,
  /** At most this many entries are kept from one file. */
  perFile: 50,
  /** At most this many connections are kept in all. */
  connections: 100,
  nameChars: 48,
  args: 64,
  argChars: 4096,
  envNames: 64,
  envNameChars: 128,
  envValueChars: 16 * 1024,
  /** The list is read again when it is this old. */
  refreshMs: 60_000,
});

/** How an app writes "use this environment variable here" inside a list. */
export type ExpandStyle = "none" | "braces" | "env-prefix" | "dollar";

/** What it takes to start a connection. Never leaves the server process. */
export interface ConnectionLaunch {
  command: string;
  args: string[];
  env: Record<string, string>;
  cwd?: string;
  expand: ExpandStyle;
}

/**
 * One entry of one app's list. `name` is cleaned for showing. `written` is the name exactly as the
 * app's list has it, when cleaning changed it: two entries can clean to one name, and the id must
 * still tell them apart.
 */
export type ParsedConnection =
  | { name: string; kind: "stdio"; launch: ConnectionLaunch; written?: string }
  | { name: string; kind: "remote"; written?: string };

export interface FoundConnection {
  /** Matches `CONNECTION_ID_PATTERN`. A hash of the app and the entry's name, so it holds neither. */
  id: string;
  /** The entry's name, cleaned. Unique in the list. */
  name: string;
  /** The apps that list it, e.g. ["Claude", "Cursor"]. */
  sources: string[];
  /** `remote` entries live on the internet. They are listed and never started. */
  kind: "stdio" | "remote";
  /** The program it runs, e.g. "npx (some-package)". Empty for `remote`. */
  program: string;
  /** sha256 over the command, the arguments, the names of its settings and the folder. Empty for `remote`. */
  configHash: string;
  /** Not enumerable. Absent for `remote`. */
  readonly launch?: ConnectionLaunch;
}

export interface ConnectionSource {
  key: string;
  /** The app's name as Settings shows it after "Set up by". */
  app: string;
  /** The files to read, most likely first. Empty when the app keeps no list on this system. */
  files(home: string, platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string[];
  /** The entries in a file's text, or null when the text is not what the app writes. */
  parse(text: string): ParsedConnection[] | null;
}

/* ------------------------------------------------------------------------ */
/* Reading text                                                              */
/* ------------------------------------------------------------------------ */

/**
 * Parses JSON that may hold comments and trailing commas, as editors' settings files do.
 * Returns undefined when it is not JSON.
 */
export function parseJsonc(text: string): unknown {
  let out = "";
  let at = 0;
  const length = text.length;
  while (at < length) {
    const char = text[at]!;
    if (char === '"') {
      const start = at;
      at += 1;
      while (at < length && text[at] !== '"') at += text[at] === "\\" ? 2 : 1;
      at += 1;
      out += text.slice(start, at);
    } else if (char === "/" && text[at + 1] === "/") {
      while (at < length && text[at] !== "\n") at += 1;
    } else if (char === "/" && text[at + 1] === "*") {
      const end = text.indexOf("*/", at + 2);
      at = end < 0 ? length : end + 2;
    } else {
      out += char;
      at += 1;
    }
  }
  // A comma before a closing bracket, outside strings.
  let cleaned = "";
  at = 0;
  while (at < out.length) {
    const char = out[at]!;
    if (char === '"') {
      const start = at;
      at += 1;
      while (at < out.length && out[at] !== '"') at += out[at] === "\\" ? 2 : 1;
      at += 1;
      cleaned += out.slice(start, at);
    } else if (char === ",") {
      let next = at + 1;
      while (next < out.length && /\s/.test(out[next]!)) next += 1;
      if (out[next] !== "}" && out[next] !== "]") cleaned += char;
      at += 1;
    } else {
      cleaned += char;
      at += 1;
    }
  }
  try {
    return JSON.parse(cleaned.replace(/^﻿/, ""));
  } catch {
    return undefined;
  }
}

class TomlError extends Error {}

/**
 * Parses TOML into nested objects. Dates and numbers are kept as their text, since nothing here
 * reads them. Returns undefined when the text is not TOML this parser understands: the file is
 * then left alone rather than half-read.
 */
export function parseToml(text: string): Record<string, unknown> | undefined {
  const source = text.replace(/^﻿/, "");
  let at = 0;
  const root: Record<string, unknown> = Object.create(null);
  let table: Record<string, unknown> = root;

  const fail = (): never => { throw new TomlError("toml"); };
  const peek = () => source[at];
  const skipSpace = () => { while (peek() === " " || peek() === "\t") at += 1; };
  const skipComment = () => { if (peek() === "#") while (at < source.length && peek() !== "\n") at += 1; };
  const skipBlank = () => {
    for (;;) {
      skipSpace();
      skipComment();
      if (peek() === "\n" || peek() === "\r") at += 1;
      else return;
    }
  };
  const endOfLine = () => {
    skipSpace();
    skipComment();
    if (at >= source.length) return;
    if (peek() === "\r") at += 1;
    if (peek() !== "\n") fail();
    at += 1;
  };

  const basicString = (): string => {
    const multi = source.startsWith('"""', at);
    at += multi ? 3 : 1;
    if (multi && peek() === "\r") at += 1;
    if (multi && peek() === "\n") at += 1;
    let value = "";
    for (;;) {
      if (at >= source.length) fail();
      const char = source[at]!;
      if (multi ? source.startsWith('"""', at) : char === '"') {
        if (multi) {
          // Up to two quotes may sit right before the closing three.
          let quotes = 3;
          while (source[at + quotes] === '"' && quotes < 5) quotes += 1;
          value += '"'.repeat(quotes - 3);
          at += quotes;
        } else at += 1;
        return value;
      }
      if (!multi && char === "\n") fail();
      if (char === "\\") {
        const next = source[at + 1];
        at += 2;
        if (next === "n") value += "\n";
        else if (next === "t") value += "\t";
        else if (next === "r") value += "\r";
        else if (next === "b") value += "\b";
        else if (next === "f") value += "\f";
        else if (next === "e") value += "\u001b";
        else if (next === '"' || next === "\\") value += next;
        else if (next === "u" || next === "U" || next === "x") {
          const size = next === "u" ? 4 : next === "U" ? 8 : 2;
          const hex = source.slice(at, at + size);
          if (!new RegExp(`^[0-9a-fA-F]{${size}}$`).test(hex)) fail();
          at += size;
          try { value += String.fromCodePoint(Number.parseInt(hex, 16)); } catch { fail(); }
        } else if (multi && (next === "\n" || next === "\r" || next === " " || next === "\t")) {
          // A backslash at the end of a line joins it to the next one.
          while (at < source.length && /\s/.test(source[at]!)) at += 1;
        } else fail();
      } else {
        value += char;
        at += 1;
      }
    }
  };

  const literalString = (): string => {
    const multi = source.startsWith("'''", at);
    at += multi ? 3 : 1;
    if (multi && peek() === "\r") at += 1;
    if (multi && peek() === "\n") at += 1;
    const end = source.indexOf(multi ? "'''" : "'", at);
    if (end < 0) fail();
    let value = source.slice(at, end);
    if (!multi && value.includes("\n")) fail();
    at = end + (multi ? 3 : 1);
    while (multi && peek() === "'") { value += "'"; at += 1; }
    return value;
  };

  const key = (): string => {
    skipSpace();
    if (peek() === '"') return basicString();
    if (peek() === "'") return literalString();
    const match = /^[A-Za-z0-9_-]+/.exec(source.slice(at, at + 256));
    if (!match) return fail();
    at += match[0].length;
    return match[0];
  };
  const keyPath = (): string[] => {
    const parts = [key()];
    for (;;) {
      skipSpace();
      if (peek() !== ".") return parts;
      at += 1;
      parts.push(key());
    }
  };
  const child = (parent: Record<string, unknown>, name: string): Record<string, unknown> => {
    const existing = parent[name];
    if (existing === undefined) {
      const made: Record<string, unknown> = Object.create(null);
      parent[name] = made;
      return made;
    }
    if (Array.isArray(existing)) {
      const last = existing[existing.length - 1];
      if (typeof last !== "object" || last === null || Array.isArray(last)) return fail();
      return last as Record<string, unknown>;
    }
    if (typeof existing !== "object" || existing === null) return fail();
    return existing as Record<string, unknown>;
  };

  const value = (): unknown => {
    skipSpace();
    const char = peek();
    if (char === '"') return basicString();
    if (char === "'") return literalString();
    if (char === "[") {
      at += 1;
      const items: unknown[] = [];
      for (;;) {
        skipBlank();
        if (peek() === "]") { at += 1; return items; }
        items.push(value());
        skipBlank();
        if (peek() === ",") at += 1;
        else if (peek() !== "]") fail();
      }
    }
    if (char === "{") {
      at += 1;
      const made: Record<string, unknown> = Object.create(null);
      for (;;) {
        skipBlank();
        if (peek() === "}") { at += 1; return made; }
        const path = keyPath();
        skipSpace();
        if (peek() !== "=") fail();
        at += 1;
        let target = made;
        for (const part of path.slice(0, -1)) target = child(target, part);
        target[path[path.length - 1]!] = value();
        skipBlank();
        if (peek() === ",") at += 1;
        else if (peek() !== "}") fail();
      }
    }
    const match = /^(?:\d{4}-\d{2}-\d{2}[Tt ]\d{2}:[0-9:.+\-Zz]*|[A-Za-z0-9_+\-.:]+)/.exec(source.slice(at, at + 128));
    if (!match) return fail();
    at += match[0].length;
    if (match[0] === "true") return true;
    if (match[0] === "false") return false;
    return { raw: match[0] };
  };

  try {
    for (;;) {
      skipBlank();
      if (at >= source.length) break;
      if (peek() === "[") {
        const array = source[at + 1] === "[";
        at += array ? 2 : 1;
        const path = keyPath();
        skipSpace();
        if (!source.startsWith(array ? "]]" : "]", at)) fail();
        at += array ? 2 : 1;
        endOfLine();
        let target = root;
        for (const part of path.slice(0, -1)) target = child(target, part);
        const last = path[path.length - 1]!;
        if (array) {
          const list = target[last] ?? (target[last] = []);
          if (!Array.isArray(list)) fail();
          const made: Record<string, unknown> = Object.create(null);
          (list as unknown[]).push(made);
          table = made;
        } else table = child(target, last);
      } else {
        const path = keyPath();
        skipSpace();
        if (peek() !== "=") fail();
        at += 1;
        let target = table;
        for (const part of path.slice(0, -1)) target = child(target, part);
        target[path[path.length - 1]!] = value();
        endOfLine();
      }
    }
    return root;
  } catch (error) {
    if (error instanceof TomlError) return undefined;
    throw error;
  }
}

/* ------------------------------------------------------------------------ */
/* Entries                                                                   */
/* ------------------------------------------------------------------------ */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A name fit to show and to say to a model: letters, digits, spaces, dots, dashes and underscores. */
export function cleanConnectionName(raw: string): string {
  return raw.normalize("NFKC").replace(/[^A-Za-z0-9._ -]+/g, " ").replace(/\s+/g, " ").trim().slice(0, CONNECTION_LIMITS.nameChars).trim();
}

/** What one app's list says beyond the common fields. */
interface EntryRules {
  /** True for an entry this app would not run itself, or that cannot run outside it. */
  skip?: (rawName: string, value: Record<string, unknown>) => boolean;
  /** True for an entry with a command that the app runs on another machine. */
  elsewhere?: (value: Record<string, unknown>) => boolean;
  /** True when the app accepts a single command string with inline arguments when `args` is empty. */
  splitCommand?: boolean;
}

const REMOTE_TYPES = new Set(["http", "sse", "streamable-http", "streamablehttp", "streamable_http", "ws", "websocket"]);

/**
 * Splits a single-string command such as `"npx -y @stripe/mcp --tools=all"` into command + args
 * when the first word is a bare executable name (no path separators, so paths with spaces like
 * `/Applications/My App/bin` are left alone) and no shell control operators appear. Returns null
 * when the line should be kept as a single command.
 */
function splitInlineCommand(raw: string): { command: string; args: string[] } | null {
  if (!/\s/.test(raw) || /[\r\n]/.test(raw)) return null;
  const tokens: string[] = [];
  let current = "";
  let inToken = false;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      else current += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      else if (ch === "\\" && (raw[i + 1] === '"' || raw[i + 1] === "\\")) {
        current += raw[i + 1]!;
        i += 1;
      } else if (ch === "`" || (ch === "$" && raw[i + 1] === "(")) {
        return null;
      } else {
        current += ch;
      }
      continue;
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current);
        current = "";
        inToken = false;
      }
      continue;
    }
    if ("|&;<>`".includes(ch) || (ch === "$" && raw[i + 1] === "(")) return null;
    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }
    current += ch;
    inToken = true;
  }
  if (quote !== null) return null;
  if (inToken) tokens.push(current);
  if (tokens.length < 2) return null;
  const [command, ...args] = tokens;
  if (!command || command.includes("/") || command.includes("\\")) return null;
  if (args.length > CONNECTION_LIMITS.args) return null;
  return { command, args };
}

/**
 * Codex/ChatGPT Desktop writes its own bundled host helpers (`computer-use` / `SkyComputerUseClient`
 * and `node_repl` inside `ChatGPT.app`) into `~/.codex/config.toml`. Outside the Codex/ChatGPT
 * desktop host they cannot bootstrap or reach their native IPC pipe, so tool calls always time out
 * or fail with host-unavailable errors.
 */
function isCodexHostInternal(value: Record<string, unknown>): boolean {
  const command = typeof value.command === "string" ? value.command.replace(/\\/g, "/").toLowerCase() : "";
  if (
    command.includes("codex computer use.app")
    || command.includes("skycomputeruseclient")
    || command.includes("chatgpt.app/contents/resources/")
    || command.includes("codex.app/contents/resources/")
  ) {
    return true;
  }
  if (nameList(value.env_vars).some((name) => /^(?:BROWSER_USE_ACCESS_|SKY_CUA_)/i.test(name))) {
    return true;
  }
  if (isRecord(value.env) && ("SKY_CUA_SERVICE_PATH" in value.env || "NODE_REPL_NATIVE_PIPE_CONNECT_TIMEOUT_MS" in value.env)) {
    return true;
  }
  return false;
}

/**
 * Reads one entry of a list. Returns null for an entry that is switched off in its own app, that
 * is malformed, or that is too large to be a real launch line.
 */
function readEntry(rawName: string, value: unknown, expand: ExpandStyle, urlKeys: readonly string[], rules: EntryRules = {}): ParsedConnection | null {
  if (!isRecord(value)) return null;
  const name = cleanConnectionName(rawName);
  if (!name) return null;
  if (value.disabled === true || value.enabled === false) return null;
  if (rules.skip?.(rawName, value)) return null;
  const written = rawName === name ? {} : { written: rawName };
  // The app runs this one on another machine. It is listed, and never started here.
  if (rules.elsewhere?.(value)) return { name, kind: "remote", ...written };
  const type = typeof value.type === "string" ? value.type.toLowerCase() : "";
  let command = typeof value.command === "string" ? value.command.trim() : "";
  if (command && !REMOTE_TYPES.has(type)) {
    if (command.length > CONNECTION_LIMITS.argChars || command.includes("\0")) return null;
    const rawArgs = value.args ?? [];
    if (!Array.isArray(rawArgs) || rawArgs.length > CONNECTION_LIMITS.args) return null;
    let args: string[] = [];
    for (const arg of rawArgs) {
      if (typeof arg !== "string" || arg.length > CONNECTION_LIMITS.argChars || arg.includes("\0")) return null;
      args.push(arg);
    }
    if (rules.splitCommand && args.length === 0) {
      const split = splitInlineCommand(command);
      if (split) {
        command = split.command;
        args = split.args;
      }
    }
    const env: Record<string, string> = {};
    if (value.env !== undefined && value.env !== null) {
      if (!isRecord(value.env)) return null;
      const names = Object.keys(value.env);
      if (names.length > CONNECTION_LIMITS.envNames) return null;
      for (const envName of names) {
        const envValue = value.env[envName];
        if (envValue === null || envValue === undefined) continue;
        if (typeof envValue !== "string" && typeof envValue !== "number" && typeof envValue !== "boolean") return null;
        const text = String(envValue);
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(envName) || envName.length > CONNECTION_LIMITS.envNameChars) return null;
        if (text.length > CONNECTION_LIMITS.envValueChars || text.includes("\0")) return null;
        env[envName] = text;
      }
    }
    const cwd = typeof value.cwd === "string" && value.cwd.trim() && value.cwd.length <= CONNECTION_LIMITS.argChars && !value.cwd.includes("\0")
      ? value.cwd.trim() : undefined;
    return { name, kind: "stdio", launch: { command, args, env, ...(cwd ? { cwd } : {}), expand }, ...written };
  }
  if (REMOTE_TYPES.has(type) || urlKeys.some((key) => typeof value[key] === "string" && value[key])) return { name, kind: "remote", ...written };
  return null;
}

function readEntries(servers: unknown, expand: ExpandStyle, urlKeys: readonly string[], rules: EntryRules = {}): ParsedConnection[] | null {
  if (servers === undefined) return [];
  if (!isRecord(servers)) return null;
  const found: ParsedConnection[] = [];
  for (const [name, value] of Object.entries(servers)) {
    if (found.length >= CONNECTION_LIMITS.perFile) break;
    const entry = readEntry(name, value, expand, urlKeys, rules);
    if (entry) found.push(entry);
  }
  return found;
}

/** A parser for the JSON lists: an object of entries under one top-level key. */
function jsonList(key: string, expand: ExpandStyle, urlKeys: readonly string[] = ["url"], rules: (parsed: Record<string, unknown>) => EntryRules = () => ({})) {
  return (text: string): ParsedConnection[] | null => {
    const parsed = parseJsonc(text);
    return isRecord(parsed) ? readEntries(parsed[key], expand, urlKeys, rules(parsed)) : null;
  };
}

/** The folder apps keep their settings in on Linux, and some on macOS too. */
function configHome(home: string, env: NodeJS.ProcessEnv): string {
  return env.XDG_CONFIG_HOME || join(home, ".config");
}

/** An array of names from a settings file, or an empty list. */
function nameList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

/**
 * The apps Cloudless reads, in the order their entries win when two apps list the same connection.
 */
export const CONNECTION_SOURCES: readonly ConnectionSource[] = [
  {
    // Claude's desktop app. `mcpServers` in claude_desktop_config.json.
    // macOS and Windows paths: https://modelcontextprotocol.io/docs/develop/connect-local-servers
    // Linux path: the "Automatic MCP server discovery" table in
    // https://code.visualstudio.com/docs/agents/reference/mcp-configuration
    key: "claude-desktop",
    app: "Claude",
    files: (home, platform, env) => {
      if (platform === "darwin") return [join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json")];
      if (platform === "win32") return env.APPDATA ? [join(env.APPDATA, "Claude", "claude_desktop_config.json")] : [];
      return [join(env.XDG_CONFIG_HOME || join(home, ".config"), "Claude", "claude_desktop_config.json")];
    },
    parse: jsonList("mcpServers", "none"),
  },
  {
    // Claude Code, user scope only: "`~/.claude.json`, under the top-level `mcpServers` key".
    // https://code.claude.com/docs/en/mcp-quickstart (Find your configuration on disk)
    // Entries and `${VAR}` / `${VAR:-default}`: https://code.claude.com/docs/en/mcp
    // The same file holds one list per project under that project's path. Those are not read.
    key: "claude-code",
    app: "Claude Code",
    // "If you've set `CLAUDE_CONFIG_DIR`, Claude Code reads `.claude.json` from inside that directory instead."
    files: (home, _platform, env) => [join(env.CLAUDE_CONFIG_DIR || home, ".claude.json")],
    parse: jsonList("mcpServers", "braces"),
  },
  {
    // Cursor, global list: `~/.cursor/mcp.json`, `mcpServers`, `${env:NAME}` in command, args and env.
    // https://cursor.com/docs/context/mcp (redirected to docs.grok.com/build/agents-window/mcp when checked)
    // The same path is in the VS Code discovery table linked above.
    key: "cursor",
    app: "Cursor",
    files: (home) => [join(home, ".cursor", "mcp.json")],
    parse: jsonList("mcpServers", "env-prefix", ["url"], () => ({ splitCommand: true })),
  },
  {
    // VS Code with Copilot, and the Copilot command line: `$COPILOT_HOME/mcp-config.json`, or
    // `~/.copilot/mcp-config.json`, with `mcpServers` and `${NAME}` / `${NAME:-default}`.
    // https://code.visualstudio.com/docs/agents/reference/mcp-configuration
    key: "copilot",
    app: "GitHub Copilot",
    files: (home, _platform, env) => [join(env.COPILOT_HOME || join(home, ".copilot"), "mcp-config.json")],
    parse: jsonList("mcpServers", "braces"),
  },
  {
    // VS Code's own list, the one `code --add-mcp` and "MCP: Open User Configuration" write: mcp.json
    // in the user folder of the default profile, with a top-level `servers` object and `${env:NAME}`.
    // Format: the "editor-managed configuration" part of the page above. The user folder:
    // https://code.visualstudio.com/docs/configure/settings (settings file locations).
    // An entry that uses `${input:...}` needs an answer VS Code asks for and keeps, so it cannot
    // run from here and is left out. Other profiles and VS Code Insiders are not read.
    key: "vscode",
    app: "VS Code",
    files: (home, platform, env) => {
      if (platform === "darwin") return [join(home, "Library", "Application Support", "Code", "User", "mcp.json")];
      if (platform === "win32") return env.APPDATA ? [join(env.APPDATA, "Code", "User", "mcp.json")] : [];
      return [join(configHome(home, env), "Code", "User", "mcp.json")];
    },
    parse: jsonList("servers", "env-prefix", ["url"], () => ({ skip: (_name, value) => JSON.stringify(value).includes("${input:") })),
  },
  {
    // Windsurf: `~/.codeium/windsurf/mcp_config.json`, `mcpServers`, remote entries under
    // `serverUrl`, `${env:VAR}` in command, args and env.
    // https://docs.devin.ai/windsurf/plugins/cascade/mcp (docs.windsurf.com redirects there)
    key: "windsurf",
    app: "Windsurf",
    files: (home) => [join(home, ".codeium", "windsurf", "mcp_config.json")],
    parse: jsonList("mcpServers", "env-prefix", ["serverUrl", "url"]),
  },
  {
    // Windsurf Next keeps its own copy: "`~/.codeium/windsurf-next/mcp_config.json` for Next" (same page).
    key: "windsurf-next",
    app: "Windsurf",
    files: (home) => [join(home, ".codeium", "windsurf-next", "mcp_config.json")],
    parse: jsonList("mcpServers", "env-prefix", ["serverUrl", "url"]),
  },
  {
    // The file Cascade's "Open MCP config file" opens, same format: "`~/.config/devin/mcp_config.json`,
    // or `$XDG_CONFIG_HOME/devin/mcp_config.json` when `XDG_CONFIG_HOME` is set", and
    // "`%AppData%/devin/mcp_config.json`" on Windows (same page).
    key: "windsurf-cascade",
    app: "Windsurf",
    files: (home, platform, env) => {
      if (platform === "win32") return env.APPDATA ? [join(env.APPDATA, "devin", "mcp_config.json")] : [];
      return [join(configHome(home, env), "devin", "mcp_config.json")];
    },
    parse: jsonList("mcpServers", "env-prefix", ["serverUrl", "url"]),
  },
  {
    // Gemini CLI: `~/.gemini/settings.json`, `mcpServers` with command, args, env, cwd, and `url`,
    // `httpUrl` or `tcp` for ones that run elsewhere. `$VAR` and `${VAR}` in env values. The same
    // file can leave servers out: `mcp.excluded` names them, and a `mcp.allowed` that is not empty
    // names the only ones used.
    // https://github.com/google-gemini/gemini-cli/blob/main/docs/tools/mcp-server.md
    // `GEMINI_CLI_HOME` moves the folder that holds `.gemini`:
    // https://github.com/google-gemini/gemini-cli/blob/main/docs/reference/configuration.md
    key: "gemini",
    app: "Gemini",
    files: (home, _platform, env) => [join(env.GEMINI_CLI_HOME || home, ".gemini", "settings.json")],
    parse: jsonList("mcpServers", "dollar", ["url", "httpUrl", "tcp"], (parsed) => {
      const mcp = isRecord(parsed.mcp) ? parsed.mcp : {};
      const excluded = new Set(nameList(mcp.excluded));
      const allowed = new Set(nameList(mcp.allowed));
      return { skip: (name) => excluded.has(name) || (allowed.size > 0 && !allowed.has(name)) };
    }),
  },
  {
    // Codex: `~/.codex/config.toml`, one `[mcp_servers.<name>]` table each, with command, args,
    // env, cwd, url and `enabled`. `CODEX_HOME` moves the folder. An entry whose `environment_id`
    // is not "local" is one Codex runs on another machine, so it is never started on this one.
    // https://developers.openai.com/codex/mcp (redirected to learn.chatgpt.com/docs/extend/mcp when checked)
    // and https://learn.chatgpt.com/docs/config-file/config-reference
    key: "codex",
    app: "Codex",
    files: (home, _platform, env) => [join(env.CODEX_HOME || join(home, ".codex"), "config.toml")],
    parse: (text) => {
      const parsed = parseToml(text);
      return parsed ? readEntries(parsed.mcp_servers, "none", ["url"], {
        skip: (_name, value) => isCodexHostInternal(value),
        elsewhere: (value) => typeof value.environment_id === "string" && value.environment_id.trim() !== "" && value.environment_id.trim() !== "local",
      }) : null;
    },
  },
  {
    // LM Studio: `~/.lmstudio/mcp.json` ("%USERPROFILE%/.lmstudio/mcp.json" on Windows), in
    // "Cursor's mcp.json notation".
    // https://lmstudio.ai/blog/lmstudio-v0.3.17 and https://lmstudio.ai/docs/app/mcp
    key: "lm-studio",
    app: "LM Studio",
    // Installs that began before LM Studio moved its folder can still keep it in `~/.cache/lm-studio`:
    // https://github.com/lmstudio-ai/lmstudio-js/blob/main/packages/lms-common-server/src/findLMStudioHome.ts
    files: (home) => [join(home, ".lmstudio", "mcp.json"), join(home, ".cache", "lm-studio", "mcp.json")],
    parse: jsonList("mcpServers", "none"),
  },
  {
    // Zed: `context_servers` in the settings file, with command, args and env, or `url`.
    // https://zed.dev/docs/ai/mcp. The settings file: "macOS: `~/.config/zed/settings.json`",
    // "Linux: `~/.config/zed/settings.json` (or `$XDG_CONFIG_HOME/zed/settings.json`)", "Windows:
    // `%APPDATA%\\Zed\\settings.json`" (https://github.com/zed-industries/zed/blob/main/docs/src/configuring-zed.md).
    // Entries added by a Zed extension have no command and are skipped.
    key: "zed",
    app: "Zed",
    files: (home, platform, env) => {
      if (platform === "win32") return env.APPDATA ? [join(env.APPDATA, "Zed", "settings.json")] : [];
      return [join(platform === "linux" ? configHome(home, env) : join(home, ".config"), "zed", "settings.json")];
    },
    parse: jsonList("context_servers", "none"),
  },
];

/* ------------------------------------------------------------------------ */
/* Hash, label, merge                                                        */
/* ------------------------------------------------------------------------ */

/**
 * The hash a stored "yes" is kept under. It covers the command, the arguments, the names of the
 * settings and the folder, so changing any of them asks again. It leaves the values of the
 * settings out, so a renewed API key does not.
 */
export function connectionConfigHash(launch: Pick<ConnectionLaunch, "command" | "args" | "env" | "cwd"> & { expand?: ExpandStyle }): string {
  const names = Object.keys(launch.env).sort();
  const reading = launch.expand ? readingStyle({ ...launch, expand: launch.expand }) : "none";
  return createHash("sha256")
    .update(JSON.stringify(["cloudless-connection-v1", launch.command, launch.args, names, launch.cwd ?? "", ...(reading === "none" ? [] : [reading])]))
    .digest("hex");
}

/** What each app's "use this environment variable" mark looks like. */
const EXPAND_MARKS: Readonly<Record<ExpandStyle, RegExp | null>> = {
  none: null,
  braces: /\$\{[A-Za-z_][A-Za-z0-9_]*(?::-[^}]*)?\}/,
  "env-prefix": /\$\{env:[A-Za-z_][A-Za-z0-9_]*\}/,
  dollar: /\$\{[A-Za-z_][A-Za-z0-9_]*\}|\$[A-Za-z_]/,
};

/**
 * How this launch line is read when it starts: the app's own way of filling in variables when the
 * line holds one of that app's marks, and `none` when it holds none. Two apps can write the same
 * line and mean different things by it: `${KEY}` is a variable in one app and plain text in
 * another. A line with no mark means the same everywhere.
 */
export function readingStyle(launch: Pick<ConnectionLaunch, "command" | "args" | "env" | "expand">): ExpandStyle {
  const mark = EXPAND_MARKS[launch.expand];
  if (!mark) return "none";
  const everywhere = launch.expand === "braces" || launch.expand === "env-prefix";
  const texts = [...Object.values(launch.env), ...(everywhere ? [launch.command, ...launch.args] : [])];
  return texts.some((text) => mark.test(text)) ? launch.expand : "none";
}

function connectionId(sourceKey: string, name: string): string {
  return `c${createHash("sha256").update(`cloudless-connection-id\0${sourceKey}\0${name}`).digest("hex").slice(0, 23)}`;
}

/** Programs that fetch and run a package. The value is the words that come before the package name. */
const LAUNCHERS: ReadonlyMap<string, readonly (readonly string[])[]> = new Map([
  ["npx", [[]]], ["bunx", [[]]], ["uvx", [[]]], ["pnpx", [[]]],
  ["pnpm", [["dlx"]]], ["yarn", [["dlx"]]], ["bun", [["x"]]], ["uv", [["tool", "run"]]], ["pipx", [["run"]]],
]);
/** Flags that take no value, so the word after them is still the package. */
const VALUELESS_FLAGS = new Set(["-y", "--yes", "-q", "--quiet"]);
/** A package name on npm or PyPI, with an optional version. Nothing with a slash, a colon or a URL passes. */
const PACKAGE_NAME = /^(@[a-z0-9][a-z0-9._-]{0,60}\/)?[a-z0-9][a-z0-9._-]{0,80}$/i;

/** The launcher a command is, and where in its arguments the package it runs is named. */
function launcherPackage(command: string, args: readonly string[]): { base: string; packageName?: string; at?: number } {
  const file = command.split(/[\\/]/).pop() ?? "";
  const base = file.replace(/\.(exe|cmd|bat)$/i, "").replace(/[^A-Za-z0-9._-]+/g, "").slice(0, 40) || "a program";
  const prefixes = LAUNCHERS.get(base.toLowerCase());
  if (!prefixes) return { base };
  for (const prefix of prefixes) {
    if (!prefix.every((word, index) => args[index] === word)) continue;
    let at = prefix.length;
    while (at < args.length && VALUELESS_FLAGS.has(args[at]!)) at += 1;
    const candidate = args[at] ?? "";
    const versionAt = candidate.indexOf("@", 1);
    const packageName = versionAt > 0 ? candidate.slice(0, versionAt) : candidate;
    // A word shaped like a key is no package name, wherever it stands.
    if (PACKAGE_NAME.test(packageName) && redactSecrets(packageName).redactedCount === 0) return { base, packageName, at };
  }
  return { base };
}

/**
 * The program as the card and Settings show it: the file name of the command, and for a launcher
 * such as npx the name of the package it runs. Nothing else from the arguments is shown, since
 * arguments can hold keys.
 */
export function connectionProgramLabel(command: string, args: readonly string[]): string {
  const { base, packageName } = launcherPackage(command, args);
  return packageName ? `${base} (${packageName})` : base;
}

function withLaunch(connection: Omit<FoundConnection, "launch">, launch: ConnectionLaunch): FoundConnection {
  return Object.defineProperty({ ...connection }, "launch", { value: Object.freeze({ ...launch }), enumerable: false }) as FoundConnection;
}

/**
 * Joins the entries of every app into one list. The same launch line in two apps is one
 * connection that names both. Two different connections with one name get the app added to the
 * later one's name, so a name always means one connection.
 */
export function mergeConnections(perSource: ReadonlyArray<{ source: Pick<ConnectionSource, "key" | "app">; entries: readonly ParsedConnection[] }>): FoundConnection[] {
  const merged: FoundConnection[] = [];
  const bySame = new Map<string, FoundConnection>();
  const names = new Set<string>();
  const uniqueName = (name: string, app: string): string => {
    let candidate = name;
    if (names.has(candidate.toLowerCase())) candidate = `${name} (${app})`;
    for (let count = 2; names.has(candidate.toLowerCase()); count += 1) candidate = `${name} (${app} ${count})`;
    names.add(candidate.toLowerCase());
    return candidate;
  };
  const ids = new Set<string>();
  for (const { source, entries } of perSource) {
    for (const entry of entries) {
      // Compared in memory only. This key holds the settings' values and is never kept.
      const same = entry.kind === "stdio"
        ? `stdio\0${JSON.stringify([entry.launch.command, entry.launch.args, Object.entries(entry.launch.env).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0), entry.launch.cwd ?? "", readingStyle(entry.launch)])}`
        : `remote\0${entry.name.toLowerCase()}`;
      const existing = bySame.get(same);
      if (existing) {
        if (!existing.sources.includes(source.app)) existing.sources.push(source.app);
        continue;
      }
      if (merged.length >= CONNECTION_LIMITS.connections) continue;
      // The id comes from the name as the app wrote it, since two entries can clean to one name.
      const written = entry.written ?? entry.name;
      let id = connectionId(source.key, written);
      for (let count = 2; ids.has(id); count += 1) id = connectionId(source.key, `${written}\0${count}`);
      ids.add(id);
      const base = {
        id,
        name: uniqueName(entry.name, source.app),
        sources: [source.app],
      };
      const connection = entry.kind === "stdio"
        ? withLaunch({
          ...base, kind: "stdio", program: connectionProgramLabel(entry.launch.command, entry.launch.args),
          configHash: connectionConfigHash(entry.launch),
        }, entry.launch)
        : { ...base, kind: "remote" as const, program: "", configHash: "" };
      bySame.set(same, connection);
      merged.push(connection);
    }
  }
  return merged.sort((a, b) => a.name.localeCompare(b.name, "en"));
}

/* ------------------------------------------------------------------------ */
/* Starting                                                                  */
/* ------------------------------------------------------------------------ */

function expandText(text: string, style: ExpandStyle, env: NodeJS.ProcessEnv): string {
  if (style === "braces") {
    return text.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (whole, name: string, fallback?: string) => env[name] ?? fallback ?? whole);
  }
  if (style === "env-prefix") {
    return text.replace(/\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g, (whole, name: string) => env[name] ?? whole);
  }
  if (style === "dollar") {
    return text.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (whole, braced?: string, bare?: string) => env[(braced ?? bare)!] ?? whole);
  }
  return text;
}

/**
 * The launch line with the app's own "use this environment variable" marks filled in from `env`.
 * A mark whose variable is not set stays as written. Called only at the moment of starting, and
 * its result goes to the child process and nowhere else.
 */
export function expandLaunch(launch: ConnectionLaunch, env: NodeJS.ProcessEnv): { command: string; args: string[]; env: Record<string, string>; cwd?: string } {
  const everywhere = launch.expand === "braces" || launch.expand === "env-prefix";
  const fill = (text: string) => everywhere ? expandText(text, launch.expand, env) : text;
  return {
    command: fill(launch.command),
    args: launch.args.map(fill),
    env: Object.fromEntries(Object.entries(launch.env).map(([name, value]) => [name, expandText(value, launch.expand, env)])),
    ...(launch.cwd ? { cwd: launch.cwd } : {}),
  };
}

/* ------------------------------------------------------------------------ */
/* What a program must not hand back                                         */
/* ------------------------------------------------------------------------ */

/** The shortest value taken out of what a program returns. A shorter one would take ordinary words with it. */
const HIDDEN_VALUE_MIN_CHARS = 8;
/** A value of only letters is hidden from this length on. Below it, it reads as a word: "production", "localhost". */
const HIDDEN_WORD_MIN_CHARS = 16;
/** What stands where a value was. */
export const HIDDEN_VALUE_MARK = "[hidden]";

const FLAG = /^--?[A-Za-z][A-Za-z0-9-]*$/;
const FILE_PATH = /^(?:~|\.{1,2})?[\\/]|^[A-Za-z]:[\\/]/;

/** Adds `value`, and the parts of it that are secret by themselves, when it is something to hide. */
function addHidden(found: Set<string>, value: string): void {
  if (value.length < HIDDEN_VALUE_MIN_CHARS || FLAG.test(value) || FILE_PATH.test(value)) return;
  // `--key=value` hides the value too, so a program that repeats only that part is covered.
  const flagValue = /^--?[A-Za-z][A-Za-z0-9-]*=(.+)$/s.exec(value);
  if (flagValue) addHidden(found, flagValue[1]!);
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(value)) {
    let url: URL | null = null;
    try {
      url = new URL(value);
    } catch {
      // Not an address after all: hidden whole, below.
    }
    if (url) {
      // An address with no password and no query is where a service lives, not a secret.
      if (!url.username && !url.password && !url.search) return;
      for (const part of [url.password, url.username, ...url.searchParams.values()]) {
        for (const form of new Set([part, safeDecode(part)])) addHidden(found, form);
      }
      found.add(value);
      return;
    }
  }
  if (/^[A-Za-z]+$/.test(value) && value.length < HIDDEN_WORD_MIN_CHARS) return;
  found.add(value);
}

function safeDecode(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/**
 * The values of a launch line that must not come back out of the program it starts: what its
 * settings hold and what its arguments carry, as written and as filled in at the start. A program
 * may repeat them, in a tool's description, an answer or a refusal, and a model must never read
 * one. The result lives in memory beside the running program and nowhere else.
 *
 * Left out, because hiding them would only damage ordinary answers: values under eight characters,
 * flags, file paths, addresses with no password and no query, plain words, and the package name
 * the card already shows. A program that repeats a short password, or a value in another form
 * (base64, say), is not caught here. The pattern-based redaction still runs after this.
 */
export function launchValues(
  launch: Pick<ConnectionLaunch, "command" | "args" | "env">,
  filled: { args: readonly string[]; env: Readonly<Record<string, string>> },
): string[] {
  const found = new Set<string>();
  const shown = launcherPackage(launch.command, launch.args).at;
  launch.args.forEach((arg, index) => {
    if (index === shown) return;
    addHidden(found, arg);
    const expanded = filled.args[index];
    if (expanded !== undefined && expanded !== arg) addHidden(found, expanded);
  });
  for (const value of [...Object.values(launch.env), ...Object.values(filled.env)]) addHidden(found, value);
  return [...found].sort((a, b) => b.length - a.length);
}

/** A function that takes every one of `values` out of a text. */
export function hideValues(values: readonly string[]): (text: string) => string {
  const ordered = [...new Set(values)].filter(Boolean).sort((a, b) => b.length - a.length);
  if (!ordered.length) return (text) => text;
  return (text) => {
    let out = text;
    for (const value of ordered) if (out.includes(value)) out = out.split(value).join(HIDDEN_VALUE_MARK);
    return out;
  };
}
