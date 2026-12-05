import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { inspect } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  CONNECTION_LIMITS, CONNECTION_SOURCES, cleanConnectionName, connectionConfigHash, connectionProgramLabel,
  expandLaunch, hideValues, launchValues, mergeConnections, parseJsonc, parseToml, type ConnectionLaunch, type ParsedConnection,
} from "../runtime/connectionConfigs.js";
import { ConnectionStore, connectionSearch } from "../runtime/connections.js";
import { CONNECTION_ID_PATTERN } from "@cloudless/shared";

/** A value no output may ever hold. */
const SENTINEL = "sk-sentinel-0f9e8d7c6b5a";

let home: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "cloudless-connections-"));
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

async function put(path: string, content: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, typeof content === "string" ? content : JSON.stringify(content));
}

async function found(options: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv } = {}) {
  const store = new ConnectionStore({ home, platform: options.platform ?? "darwin", env: options.env ?? {}, enabled: () => true });
  return store.fresh();
}

const rows = (list: Awaited<ReturnType<typeof found>>) => list.map((item) => [item.name, item.sources, item.kind, item.program]);

describe("each app's list", () => {
  it("reads Claude's desktop app on macOS, Windows and Linux", async () => {
    const config = { mcpServers: { files: { command: "npx", args: ["-y", "@example/files-server", "/tmp/docs"], env: { KEY: "v" } } } };
    await put(join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json"), config);
    expect(rows(await found())).toEqual([["files", ["Claude"], "stdio", "npx (@example/files-server)"]]);

    const appData = join(home, "AppData", "Roaming");
    await put(join(appData, "Claude", "claude_desktop_config.json"), { mcpServers: { win: { command: "C:\\tools\\server.exe" } } });
    expect(rows(await found({ platform: "win32", env: { APPDATA: appData } }))).toEqual([["win", ["Claude"], "stdio", "server"]]);
    // Without APPDATA there is no known place to look on Windows.
    expect(await found({ platform: "win32" })).toEqual([]);

    await put(join(home, ".config", "Claude", "claude_desktop_config.json"), { mcpServers: { lin: { command: "/usr/bin/lin-server" } } });
    expect(rows(await found({ platform: "linux" }))).toEqual([["lin", ["Claude"], "stdio", "lin-server"]]);
    const xdg = join(home, "xdg");
    await put(join(xdg, "Claude", "claude_desktop_config.json"), { mcpServers: { xdg: { command: "xdg-server" } } });
    expect(rows(await found({ platform: "linux", env: { XDG_CONFIG_HOME: xdg } }))).toEqual([["xdg", ["Claude"], "stdio", "xdg-server"]]);
  });

  it("reads Claude Code's user list and leaves each project's list alone", async () => {
    await put(join(home, ".claude.json"), {
      numStartups: 12,
      mcpServers: {
        notes: { type: "stdio", command: "node", args: ["notes.js"], env: { NOTES_KEY: "${NOTES_KEY}" } },
        hosted: { type: "http", url: "https://example.com/mcp", headers: { Authorization: "Bearer x" } },
      },
      projects: { "/some/project": { mcpServers: { private: { command: "private-server" } } } },
    });
    expect(rows(await found())).toEqual([
      ["hosted", ["Claude Code"], "remote", ""],
      ["notes", ["Claude Code"], "stdio", "node"],
    ]);
  });

  it("reads Cursor's global list", async () => {
    await put(join(home, ".cursor", "mcp.json"), {
      mcpServers: { tasks: { command: "uvx", args: ["tasks-server"] }, cloud: { url: "https://example.com/sse" } },
    });
    expect(rows(await found())).toEqual([
      ["cloud", ["Cursor"], "remote", ""],
      ["tasks", ["Cursor"], "stdio", "uvx (tasks-server)"],
    ]);
  });

  it("reads the Copilot list that VS Code uses, from its default folder or COPILOT_HOME", async () => {
    await put(join(home, ".copilot", "mcp-config.json"), {
      mcpServers: { maps: { type: "stdio", command: "maps-server", cwd: "/srv/maps" }, web: { type: "sse", url: "https://example.com" } },
    });
    expect(rows(await found())).toEqual([
      ["maps", ["GitHub Copilot"], "stdio", "maps-server"],
      ["web", ["GitHub Copilot"], "remote", ""],
    ]);
    const elsewhere = join(home, "copilot-home");
    await put(join(elsewhere, "mcp-config.json"), { mcpServers: { other: { command: "other-server" } } });
    expect(rows(await found({ env: { COPILOT_HOME: elsewhere } }))).toEqual([["other", ["GitHub Copilot"], "stdio", "other-server"]]);
  });

  it("reads Windsurf's list, where a remote entry is a serverUrl", async () => {
    await put(join(home, ".codeium", "windsurf", "mcp_config.json"), {
      mcpServers: { git: { command: "bunx", args: ["git-helper@1.2.0"] }, hosted: { serverUrl: "https://example.com/mcp" }, off: { command: "x", disabled: true } },
    });
    expect(rows(await found())).toEqual([
      ["git", ["Windsurf"], "stdio", "bunx (git-helper)"],
      ["hosted", ["Windsurf"], "remote", ""],
    ]);
  });

  it("reads Gemini's settings file", async () => {
    await put(join(home, ".gemini", "settings.json"), {
      theme: "dark",
      mcpServers: {
        py: { command: "python", args: ["-m", "py_server"], cwd: "./srv", env: { API_KEY: "$PY_KEY" }, timeout: 15000 },
        stream: { httpUrl: "https://example.com/mcp" },
        events: { url: "https://example.com/sse" },
      },
    });
    expect(rows(await found())).toEqual([
      ["events", ["Gemini"], "remote", ""],
      ["py", ["Gemini"], "stdio", "python"],
      ["stream", ["Gemini"], "remote", ""],
    ]);
  });

  it("reads Codex's TOML file", async () => {
    await put(join(home, ".codex", "config.toml"), [
      '# Codex settings',
      'model = "some-model"',
      'approval_policy = "on-request"',
      '',
      '[mcp_servers.docs]',
      'command = "npx"',
      'args = ["-y", "docs-server", "--root", "/tmp/docs"] # trailing comment',
      'env = { DOCS_KEY = "abc", "OTHER" = \'lit\' }',
      'startup_timeout_sec = 20',
      '',
      '[mcp_servers.tables]',
      'command = "tables-server"',
      'args = [',
      '  "--fast",',
      ']',
      '',
      '[mcp_servers.tables.env]',
      'TABLES_KEY = "xyz"',
      '',
      '[mcp_servers.hosted]',
      'url = "https://example.com/mcp"',
      'bearer_token_env_var = "HOSTED_TOKEN"',
      '',
      '[mcp_servers.unused]',
      'command = "unused-server"',
      'enabled = false',
      '',
      '[[profiles]]',
      'name = "one"',
    ].join("\n"));
    const list = await found();
    expect(rows(list)).toEqual([
      ["docs", ["Codex"], "stdio", "npx (docs-server)"],
      ["hosted", ["Codex"], "remote", ""],
      ["tables", ["Codex"], "stdio", "tables-server"],
    ]);
    expect(list[0]!.launch).toMatchObject({ command: "npx", args: ["-y", "docs-server", "--root", "/tmp/docs"], env: { DOCS_KEY: "abc", OTHER: "lit" } });
    expect(list[2]!.launch).toMatchObject({ command: "tables-server", args: ["--fast"], env: { TABLES_KEY: "xyz" } });
  });

  it("leaves a Codex file it cannot parse alone", async () => {
    await put(join(home, ".codex", "config.toml"), '[mcp_servers.docs]\ncommand = "npx"\nargs = ["-y" "broken"]\n');
    expect(await found()).toEqual([]);
  });

  it("reads LM Studio's list", async () => {
    await put(join(home, ".lmstudio", "mcp.json"), { mcpServers: { local: { command: "local-server", args: [] } } });
    expect(rows(await found())).toEqual([["local", ["LM Studio"], "stdio", "local-server"]]);
  });

  it("reads Zed's settings, comments and trailing commas included, on macOS and Linux only", async () => {
    await put(join(home, ".config", "zed", "settings.json"), [
      "// Zed settings",
      "{",
      '  "theme": "One Dark", /* a block',
      "  comment */",
      '  "context_servers": {',
      '    "search": { "command": "search-server", "args": ["--note", "a // b"], "env": {}, },',
      '    "from-extension": { "settings": {} },',
      '    "hosted": { "url": "https://example.com/mcp" },',
      "  },",
      "}",
    ].join("\n"));
    const list = await found();
    expect(rows(list)).toEqual([
      ["hosted", ["Zed"], "remote", ""],
      ["search", ["Zed"], "stdio", "search-server"],
    ]);
    expect(list[1]!.launch!.args).toEqual(["--note", "a // b"]);
    expect(await found({ platform: "win32" })).toEqual([]);
  });

  it("names where each app's list was checked", () => {
    expect(CONNECTION_SOURCES.map((source) => source.app)).toEqual([
      "Claude", "Claude Code", "Cursor", "GitHub Copilot", "VS Code", "Windsurf", "Windsurf", "Windsurf", "Gemini", "Codex", "LM Studio", "Zed",
    ]);
    // A stored yes and a switch in Settings hang on these keys, so each is used once.
    expect(new Set(CONNECTION_SOURCES.map((source) => source.key)).size).toBe(CONNECTION_SOURCES.length);
  });
});

describe("reading a list safely", () => {
  it("skips a file that is not what the app writes, and keeps the others", async () => {
    await put(join(home, ".cursor", "mcp.json"), "{ not json");
    await put(join(home, ".lmstudio", "mcp.json"), { mcpServers: ["wrong shape"] });
    await put(join(home, ".gemini", "settings.json"), { mcpServers: { ok: { command: "ok-server" } } });
    expect(rows(await found())).toEqual([["ok", ["Gemini"], "stdio", "ok-server"]]);
  });

  it("skips malformed entries", async () => {
    await put(join(home, ".cursor", "mcp.json"), {
      mcpServers: {
        "no-command": {}, "bad-args": { command: "x", args: "one two" }, "bad-arg": { command: "x", args: [1] },
        "bad-env": { command: "x", env: { "NOT A NAME": "v" } }, "nul": { command: "x\0y" }, "": { command: "x" },
        fine: { command: "fine-server", env: { PORT: 8080, DEBUG: true, GONE: null } },
      },
    });
    const list = await found();
    expect(rows(list)).toEqual([["fine", ["Cursor"], "stdio", "fine-server"]]);
    expect(list[0]!.launch!.env).toEqual({ PORT: "8080", DEBUG: "true" });
  });

  it("does not read a file over the size limit", async () => {
    await put(join(home, ".cursor", "mcp.json"), { mcpServers: { big: { command: "big-server" } }, padding: "x".repeat(4096) });
    const store = new ConnectionStore({ home, platform: "darwin", env: {}, enabled: () => true, limits: { fileBytes: 1024 } });
    expect(await store.fresh()).toEqual([]);
  });

  it("keeps a limited number of entries from one file", async () => {
    const mcpServers = Object.fromEntries(Array.from({ length: CONNECTION_LIMITS.perFile + 20 }, (_, index) => [`s${index}`, { command: `server-${index}` }]));
    await put(join(home, ".cursor", "mcp.json"), { mcpServers });
    expect(await found()).toHaveLength(CONNECTION_LIMITS.perFile);
  });

  it("cleans a name down to plain characters", () => {
    expect(cleanConnectionName("  my/server\n<b>  ")).toBe("my server b");
    expect(cleanConnectionName("ünï-cödé_1.2")).toBe("n -c d _1.2");
    expect(cleanConnectionName("x".repeat(200))).toHaveLength(CONNECTION_LIMITS.nameChars);
    expect(cleanConnectionName("///")).toBe("");
  });

  it("gives two entries an id each when their names clean to one name", async () => {
    await put(join(home, ".cursor", "mcp.json"), {
      mcpServers: { "team/notes": { command: "notes-a" }, "team:notes": { command: "notes-b" }, plain: { command: "plain-server" } },
    });
    const list = await found();
    expect(list.map((item) => [item.name, item.program])).toEqual([
      ["plain", "plain-server"], ["team notes", "notes-a"], ["team notes (Cursor)", "notes-b"],
    ]);
    expect(new Set(list.map((item) => item.id)).size).toBe(3);
    for (const item of list) expect(item.id).toMatch(CONNECTION_ID_PATTERN);
    // Neither spelling of the name is kept anywhere on what is listed.
    expect(inspect(list, { depth: 6 })).not.toMatch(/team[/:]notes/);
  });

  it("gives every connection an id of the stored shape that does not change with its launch line", async () => {
    await put(join(home, ".cursor", "mcp.json"), { mcpServers: { notes: { command: "notes-server", args: ["a"] } } });
    const [before] = await found();
    await put(join(home, ".cursor", "mcp.json"), { mcpServers: { notes: { command: "notes-server", args: ["b"] } } });
    const [after] = await found();
    expect(before!.id).toMatch(CONNECTION_ID_PATTERN);
    expect(after!.id).toBe(before!.id);
    expect(after!.configHash).not.toBe(before!.configHash);
  });
});

describe("the store", () => {
  it("reads nothing while it is off, and forgets the list when it is switched off", async () => {
    await put(join(home, ".cursor", "mcp.json"), { mcpServers: { notes: { command: "notes-server" } } });
    let on = false;
    const store = new ConnectionStore({ home, platform: "darwin", env: {}, enabled: () => on });
    store.start();
    expect(await store.fresh()).toEqual([]);
    expect(store.stats.checks).toBe(0);
    on = true;
    expect(await store.fresh()).toHaveLength(1);
    on = false;
    expect(store.current()).toEqual([]);
  });

  it("reads the lists again at most once a minute for a turn", async () => {
    await put(join(home, ".cursor", "mcp.json"), { mcpServers: { notes: { command: "notes-server" } } });
    let now = 1_000_000;
    const store = new ConnectionStore({ home, platform: "darwin", env: {}, enabled: () => true, now: () => now });
    expect(store.current()).toEqual([]);
    await store.idle();
    expect(store.current()).toHaveLength(1);
    await put(join(home, ".cursor", "mcp.json"), { mcpServers: { notes: { command: "notes-server" }, more: { command: "more-server" } } });
    now += 59_000;
    store.current();
    await store.idle();
    expect(store.stats.checks).toBe(1);
    now += 2_000;
    store.current();
    await store.idle();
    expect(store.stats.checks).toBe(2);
    expect(store.current()).toHaveLength(2);
  });
});

describe("one connection in several apps", () => {
  const launch = (overrides: Partial<ConnectionLaunch> = {}): ConnectionLaunch => ({ command: "notes-server", args: ["--fast"], env: { KEY: "one" }, expand: "none", ...overrides });
  const stdio = (name: string, overrides: Partial<ConnectionLaunch> = {}): ParsedConnection => ({ name, kind: "stdio", launch: launch(overrides) });
  const source = (key: string, app: string) => ({ key, app });

  it("lists the same launch line once and names every app that has it", () => {
    const merged = mergeConnections([
      { source: source("claude-desktop", "Claude"), entries: [stdio("notes")] },
      { source: source("cursor", "Cursor"), entries: [stdio("my-notes")] },
      { source: source("zed", "Zed"), entries: [stdio("notes", { expand: "braces" })] },
    ]);
    expect(merged.map((item) => [item.name, item.sources])).toEqual([["notes", ["Claude", "Cursor", "Zed"]]]);
  });

  it("keeps two connections apart when a setting's value differs, and gives the second a name of its own", () => {
    const merged = mergeConnections([
      { source: source("claude-desktop", "Claude"), entries: [stdio("notes")] },
      { source: source("cursor", "Cursor"), entries: [stdio("notes", { env: { KEY: "two" } }), stdio("Notes", { args: [] })] },
    ]);
    expect(merged.map((item) => [item.name, item.sources])).toEqual([
      ["notes", ["Claude"]], ["Notes (Cursor 2)", ["Cursor"]], ["notes (Cursor)", ["Cursor"]],
    ]);
    // The same names of settings, so the same stored "yes" covers both.
    expect(merged[0]!.configHash).toBe(merged[2]!.configHash);
    expect(merged[0]!.configHash).not.toBe(merged[1]!.configHash);
    expect(new Set(merged.map((item) => item.id)).size).toBe(3);
  });

  it("keeps the same line apart when two apps read it differently", () => {
    const marked = { env: { KEY: "${API_KEY}" } };
    const merged = mergeConnections([
      // Plain text here, a variable there: one of the two gets the real key and the other its name.
      { source: source("claude-desktop", "Claude"), entries: [stdio("notes", marked)] },
      { source: source("claude-code", "Claude Code"), entries: [stdio("notes", { ...marked, expand: "braces" })] },
    ]);
    expect(merged.map((item) => [item.name, item.sources])).toEqual([["notes", ["Claude"]], ["notes (Claude Code)", ["Claude Code"]]]);
    // A yes to one reading is no yes to the other.
    expect(merged[0]!.configHash).not.toBe(merged[1]!.configHash);
  });

  it("still lists a line once when the mark stands where the second app does not read marks", () => {
    const inArgs = { args: ["--key", "$API_KEY"], env: { KEY: "one" } };
    const merged = mergeConnections([
      { source: source("claude-desktop", "Claude"), entries: [stdio("notes", inArgs)] },
      { source: source("codex", "Codex"), entries: [stdio("notes", { ...inArgs, expand: "dollar" })] },
      { source: source("cursor", "Cursor"), entries: [stdio("notes", { ...inArgs, expand: "env-prefix" })] },
    ]);
    expect(merged.map((item) => [item.name, item.sources])).toEqual([["notes", ["Claude", "Codex", "Cursor"]]]);
    expect(merged[0]!.configHash).toBe(connectionConfigHash({ command: "notes-server", ...inArgs }));
  });

  it("lists a remote entry once for each name", () => {
    const merged = mergeConnections([
      { source: source("cursor", "Cursor"), entries: [{ name: "hosted", kind: "remote" }] },
      { source: source("codex", "Codex"), entries: [{ name: "Hosted", kind: "remote" }] },
    ]);
    expect(merged.map((item) => [item.name, item.sources, item.kind])).toEqual([["hosted", ["Cursor", "Codex"], "remote"]]);
  });

  it("stops at the limit on connections", () => {
    const entries = Array.from({ length: CONNECTION_LIMITS.connections + 30 }, (_, index) => stdio(`s${index}`, { args: [String(index)] }));
    expect(mergeConnections([{ source: source("cursor", "Cursor"), entries }])).toHaveLength(CONNECTION_LIMITS.connections);
  });
});

describe("the hash a stored yes is kept under", () => {
  const base = { command: "npx", args: ["-y", "notes-server"], env: { API_KEY: "one", REGION: "eu" }, cwd: "/srv" };

  it("changes when the command, the arguments, the names of the settings or the folder change", () => {
    const hash = connectionConfigHash(base);
    expect(hash).toMatch(/^[a-f0-9]{64}$/);
    expect(connectionConfigHash({ ...base, command: "bunx" })).not.toBe(hash);
    expect(connectionConfigHash({ ...base, args: ["-y", "notes-server", "--all"] })).not.toBe(hash);
    expect(connectionConfigHash({ ...base, args: ["notes-server", "-y"] })).not.toBe(hash);
    expect(connectionConfigHash({ ...base, env: { API_KEY: "one" } })).not.toBe(hash);
    expect(connectionConfigHash({ ...base, env: { API_KEY: "one", REGION: "eu", EXTRA: "" } })).not.toBe(hash);
    expect(connectionConfigHash({ ...base, cwd: "/elsewhere" })).not.toBe(hash);
    expect(connectionConfigHash({ ...base, cwd: undefined })).not.toBe(hash);
  });

  it("does not change when only a setting's value or the order of the settings changes", () => {
    const hash = connectionConfigHash(base);
    expect(connectionConfigHash({ ...base, env: { API_KEY: "two", REGION: "us" } })).toBe(hash);
    expect(connectionConfigHash({ ...base, env: { REGION: "eu", API_KEY: "one" } })).toBe(hash);
  });

  it("cannot be made the same by moving text between the command and the arguments", () => {
    expect(connectionConfigHash({ command: "a", args: ["b", "c"], env: {} })).not.toBe(connectionConfigHash({ command: "a", args: ["b,c"], env: {} }));
    expect(connectionConfigHash({ command: "a b", args: [], env: {} })).not.toBe(connectionConfigHash({ command: "a", args: ["b"], env: {} }));
  });
});

describe("what the card shows of a launch line", () => {
  it("shows the program's file name", () => {
    expect(connectionProgramLabel("/opt/tools/bin/notes-server", ["--key", SENTINEL])).toBe("notes-server");
    expect(connectionProgramLabel("C:\\Program Files\\Tools\\server.EXE", [])).toBe("server");
    expect(connectionProgramLabel("node", ["/srv/index.js", SENTINEL])).toBe("node");
    expect(connectionProgramLabel("docker", ["run", "-e", `KEY=${SENTINEL}`, "image"])).toBe("docker");
    expect(connectionProgramLabel("", [])).toBe("a program");
  });

  it("adds the package a launcher runs, and nothing else from the arguments", () => {
    expect(connectionProgramLabel("npx", ["-y", "@scope/notes-server@2.1.0", "--key", SENTINEL])).toBe("npx (@scope/notes-server)");
    expect(connectionProgramLabel("/usr/local/bin/npx", ["notes-server"])).toBe("npx (notes-server)");
    expect(connectionProgramLabel("npx.cmd", ["--yes", "notes-server"])).toBe("npx (notes-server)");
    expect(connectionProgramLabel("uvx", ["notes-server==1.0"])).toBe("uvx");
    expect(connectionProgramLabel("uvx", ["notes_server"])).toBe("uvx (notes_server)");
    expect(connectionProgramLabel("uv", ["tool", "run", "notes-server"])).toBe("uv (notes-server)");
    expect(connectionProgramLabel("uv", ["run", "server.py"])).toBe("uv");
    expect(connectionProgramLabel("pnpm", ["dlx", "notes-server"])).toBe("pnpm (notes-server)");
    expect(connectionProgramLabel("bun", ["x", "notes-server"])).toBe("bun (notes-server)");
  });

  it("shows no package when the word after the launcher is not plainly one", () => {
    expect(connectionProgramLabel("npx", ["--registry", "https://example.com", "notes-server"])).toBe("npx");
    expect(connectionProgramLabel("npx", [`https://example.com/pkg.tgz?token=${SENTINEL}`])).toBe("npx");
    expect(connectionProgramLabel("npx", [`--token=${SENTINEL}`])).toBe("npx");
    expect(connectionProgramLabel("npx", ["./local/server.js"])).toBe("npx");
    expect(connectionProgramLabel("npx", [])).toBe("npx");
  });
});

describe("secrets in a list", () => {
  it("keeps the launch line out of JSON, logs and copies of a found connection", async () => {
    await put(join(home, ".cursor", "mcp.json"), {
      mcpServers: { notes: { command: "notes-server", args: ["--key", SENTINEL], env: { NOTES_KEY: SENTINEL }, cwd: `/srv/${SENTINEL}` } },
    });
    const list = await found();
    expect(list[0]!.launch!.env.NOTES_KEY).toBe(SENTINEL);
    expect(JSON.stringify(list)).not.toContain(SENTINEL);
    expect(inspect(list, { depth: 10 })).not.toContain(SENTINEL);
    expect(JSON.stringify({ ...list[0] })).not.toContain(SENTINEL);
    expect(Object.keys(list[0]!)).toEqual(["id", "name", "sources", "kind", "program", "configHash"]);
  });
});

describe("filling in environment variables at the start", () => {
  const env = { HOME_KEY: "from-env", EMPTY: "" };
  const launch = (expand: ConnectionLaunch["expand"]): ConnectionLaunch => ({
    command: "run-${HOME_KEY}", args: ["${HOME_KEY}", "${env:HOME_KEY}", "$HOME_KEY", "${MISSING:-fallback}", "${MISSING}"],
    env: { A: "${HOME_KEY}", B: "${env:HOME_KEY}", C: "$HOME_KEY/x", D: "${env:MISSING}" }, expand,
  });

  it("leaves everything as written for an app with no such marks", () => {
    const filled = expandLaunch(launch("none"), env);
    expect(filled.command).toBe("run-${HOME_KEY}");
    expect(filled.args[0]).toBe("${HOME_KEY}");
    expect(filled.env.A).toBe("${HOME_KEY}");
  });

  it("fills ${NAME} and ${NAME:-default}, and leaves an unset one as written", () => {
    const filled = expandLaunch(launch("braces"), env);
    expect(filled.command).toBe("run-from-env");
    expect(filled.args).toEqual(["from-env", "${env:HOME_KEY}", "$HOME_KEY", "fallback", "${MISSING}"]);
    expect(filled.env).toEqual({ A: "from-env", B: "${env:HOME_KEY}", C: "$HOME_KEY/x", D: "${env:MISSING}" });
  });

  it("fills ${env:NAME}", () => {
    const filled = expandLaunch(launch("env-prefix"), env);
    expect(filled.command).toBe("run-${HOME_KEY}");
    expect(filled.args.slice(0, 3)).toEqual(["${HOME_KEY}", "from-env", "$HOME_KEY"]);
    expect(filled.env).toEqual({ A: "${HOME_KEY}", B: "from-env", C: "$HOME_KEY/x", D: "${env:MISSING}" });
  });

  it("fills $NAME and ${NAME} in settings only", () => {
    const filled = expandLaunch(launch("dollar"), env);
    expect(filled.command).toBe("run-${HOME_KEY}");
    expect(filled.args[0]).toBe("${HOME_KEY}");
    expect(filled.env).toEqual({ A: "from-env", B: "${env:HOME_KEY}", C: "from-env/x", D: "${env:MISSING}" });
  });
});

describe("the two text formats", () => {
  it("parses JSON with comments and trailing commas, and keeps such marks inside strings", () => {
    expect(parseJsonc('{ "a": "x // y", /* c */ "b": [1, 2,], // d\n "c": "q\\"/*", }')).toEqual({ a: "x // y", b: [1, 2], c: 'q"/*' });
    expect(parseJsonc('{"a": "1,}"}')).toEqual({ a: "1,}" });
    expect(parseJsonc("{ nope")).toBeUndefined();
    expect(parseJsonc("")).toBeUndefined();
  });

  it("parses the TOML a settings file uses", () => {
    const parsed = parseToml([
      'title = "x" # comment',
      "count = 3",
      "ratio = 1.5",
      "when = 2026-01-01T10:00:00Z",
      "spaced = 2026-01-01 10:00:00",
      "on = true",
      'path = \'C:\\raw\\path\'',
      'multi = """',
      'line one',
      'line two"""',
      'esc = "tab\\there \\u00e9"',
      "list = [ 'a', \"b\", ]",
      "nested = [[1, 2], [3]]",
      'inline = { a = "1", b.c = "2" }',
      'dotted.key = "d"',
      '"quoted key" = "q"',
      "",
      "[table.sub]",
      'value = "v"',
      "",
      "[[items]]",
      'name = "first"',
      "[[items]]",
      'name = "second"',
      "[items.detail]",
      'deep = "yes"',
    ].join("\n"));
    expect(JSON.parse(JSON.stringify(parsed))).toEqual({
      title: "x", count: { raw: "3" }, ratio: { raw: "1.5" }, when: { raw: "2026-01-01T10:00:00Z" },
      spaced: { raw: "2026-01-01 10:00:00" }, on: true,
      path: "C:\\raw\\path", multi: "line one\nline two", esc: "tab\there é", list: ["a", "b"],
      nested: [[{ raw: "1" }, { raw: "2" }], [{ raw: "3" }]], inline: { a: "1", b: { c: "2" } }, dotted: { key: "d" },
      "quoted key": "q", table: { sub: { value: "v" } },
      items: [{ name: "first" }, { name: "second", detail: { deep: "yes" } }],
    });
  });

  it("gives up on TOML it does not understand", () => {
    expect(parseToml('a = "unterminated')).toBeUndefined();
    expect(parseToml("a = [1 2]")).toBeUndefined();
    expect(parseToml("[table\nx = 1")).toBeUndefined();
    expect(parseToml('a = "x" b = "y"')).toBeUndefined();
    expect(parseToml("= 1")).toBeUndefined();
  });

  it("cannot be used to change every object", () => {
    parseToml('[__proto__]\npolluted = "yes"\n[constructor.prototype]\nalso = "yes"');
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(({} as Record<string, unknown>).also).toBeUndefined();
  });
});

describe("the values a program must not hand back", () => {
  const launch = (args: string[], env: Record<string, string> = {}): ConnectionLaunch => ({ command: "npx", args, env, expand: "braces" });
  const hidden = (args: string[], env: Record<string, string> = {}, base: NodeJS.ProcessEnv = {}) => {
    const line = launch(args, env);
    return launchValues(line, expandLaunch(line, base));
  };

  it("holds what the settings hold and what the arguments carry, as written and as filled in", () => {
    const values = hidden(
      ["-y", "some-package", "--key=planted-argument-e2b6d058", "--token", "tok3n-0f-s0me-kind", "${NOTES_KEY}"],
      { NOTES_TOKEN: "planted-setting-7f3a9c41", OTHER: "${NOTES_KEY}" },
      { NOTES_KEY: "from-the-environment-42" },
    );
    expect(values).toEqual(expect.arrayContaining([
      "planted-setting-7f3a9c41", "planted-argument-e2b6d058", "--key=planted-argument-e2b6d058", "tok3n-0f-s0me-kind", "from-the-environment-42",
    ]));
  });

  it("leaves out what is no secret and would take ordinary words with it", () => {
    const values = hidden(
      ["-y", "some-package@1.2.3", "--transport", "stdio", "/Users/someone/Documents/notes", "~/vault", "C:\\Users\\someone\\notes", "localhost"],
      { NODE_ENV: "production", LOG_LEVEL: "debug", SHORT: "abc123", API_BASE: "https://api.example.com/v1", VAULT: "/srv/vault-2" },
    );
    expect(values).toEqual([]);
  });

  it("holds the password of an address, and what its query carries", () => {
    const values = hidden(["postgresql://reader:s3cret-w0rd-9@db.example.com:5432/notes"], { HOOK: "https://hooks.example.com/in?key=abc123def456" });
    expect(values).toEqual(expect.arrayContaining([
      "postgresql://reader:s3cret-w0rd-9@db.example.com:5432/notes", "s3cret-w0rd-9", "https://hooks.example.com/in?key=abc123def456", "abc123def456",
    ]));
  });

  it("takes every one of them out of a text, the longest first", () => {
    const hide = hideValues(["planted-argument-e2b6d058", "--key=planted-argument-e2b6d058"]);
    expect(hide("started with --key=planted-argument-e2b6d058 and planted-argument-e2b6d058")).toBe("started with [hidden] and [hidden]");
    expect(hideValues([])("nothing to hide")).toBe("nothing to hide");
  });
});

describe("the program a card names", () => {
  it("does not name a package that is shaped like a key", () => {
    expect(connectionProgramLabel("npx", ["-y", "ghp_abcdefghijklmnopqrstuvwxyz0123456789"])).toBe("npx");
    expect(connectionProgramLabel("npx", ["-y", "@scope/some-server"])).toBe("npx (@scope/some-server)");
  });
});

describe("where the app looks when it starts", () => {
  it("passes on the few variables that move an app's list, and nothing else", () => {
    const env = { APPDATA: "C:\\Users\\someone\\AppData\\Roaming", XDG_CONFIG_HOME: "/config", COPILOT_HOME: "/copilot", SOME_TOKEN: "not-this" };
    expect(connectionSearch(env, "/home/someone")).toEqual({
      home: "/home/someone",
      env: { APPDATA: env.APPDATA, XDG_CONFIG_HOME: "/config", COPILOT_HOME: "/copilot" },
    });
  });

  it("reads none of them when the search is pointed at another folder", () => {
    expect(connectionSearch({ CLOUDLESS_CONNECTIONS_HOME: " /scratch/home ", APPDATA: "C:\\somewhere" }, "/home/someone"))
      .toEqual({ home: "/scratch/home", env: {} });
  });

  it("finds Claude's list on Windows through the folder the system names", async () => {
    const appData = join(home, "AppData", "Roaming");
    const file = join(appData, "Claude", "claude_desktop_config.json");
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify({ mcpServers: { notes: { command: "node", args: ["notes.js"] } } }));
    const store = new ConnectionStore({ ...connectionSearch({ APPDATA: appData }, home), platform: "win32", enabled: () => true });
    expect((await store.fresh()).map((connection) => connection.name)).toEqual(["notes"]);
  });
});

describe("the places a second look at each app's own pages added", () => {
  it("reads the list VS Code keeps in its user folder, and skips an entry that needs an answer only VS Code has", async () => {
    const config = {
      inputs: [{ type: "promptString", id: "ask-key", description: "A key", password: true }],
      servers: {
        browser: { type: "stdio", command: "npx", args: ["-y", "@example/browser-server"], env: { HOME_DIR: "${env:HOME}" } },
        asks: { type: "stdio", command: "npx", args: ["-y", "asking-server"], env: { API_KEY: "${input:ask-key}" } },
        hosted: { type: "http", url: "https://example.com/mcp" },
      },
    };
    await put(join(home, "Library", "Application Support", "Code", "User", "mcp.json"), config);
    const list = await found();
    expect(rows(list)).toEqual([
      ["browser", ["VS Code"], "stdio", "npx (@example/browser-server)"],
      ["hosted", ["VS Code"], "remote", ""],
    ]);
    expect(expandLaunch(list[0]!.launch!, { HOME: "/home/someone" }).env).toEqual({ HOME_DIR: "/home/someone" });

    const appData = join(home, "AppData", "Roaming");
    await put(join(appData, "Code", "User", "mcp.json"), { servers: { win: { command: "win-server" } } });
    expect(rows(await found({ platform: "win32", env: { APPDATA: appData } }))).toEqual([["win", ["VS Code"], "stdio", "win-server"]]);
    await put(join(home, ".config", "Code", "User", "mcp.json"), { servers: { lin: { command: "lin-server" } } });
    expect(rows(await found({ platform: "linux" }))).toEqual([["lin", ["VS Code"], "stdio", "lin-server"]]);
  });

  it("reads the file Windsurf's Cascade opens, and the one of Windsurf Next, beside the first", async () => {
    await put(join(home, ".codeium", "windsurf", "mcp_config.json"), { mcpServers: { one: { command: "one-server" } } });
    await put(join(home, ".codeium", "windsurf-next", "mcp_config.json"), { mcpServers: { two: { command: "two-server" } } });
    await put(join(home, ".config", "devin", "mcp_config.json"), { mcpServers: { three: { command: "three-server" }, one: { command: "one-server" } } });
    expect(rows(await found())).toEqual([
      ["one", ["Windsurf"], "stdio", "one-server"],
      ["three", ["Windsurf"], "stdio", "three-server"],
      ["two", ["Windsurf"], "stdio", "two-server"],
    ]);
    const appData = join(home, "AppData", "Roaming");
    await put(join(appData, "devin", "mcp_config.json"), { mcpServers: { win: { command: "win-server" } } });
    expect(rows(await found({ platform: "win32", env: { APPDATA: appData } })).map((row) => row[0])).toContain("win");
    const xdg = join(home, "xdg");
    await put(join(xdg, "devin", "mcp_config.json"), { mcpServers: { xdg: { command: "xdg-server" } } });
    expect(rows(await found({ platform: "linux", env: { XDG_CONFIG_HOME: xdg } })).map((row) => row[0])).toContain("xdg");
  });

  it("reads Zed on Windows, and where XDG_CONFIG_HOME says on Linux", async () => {
    const appData = join(home, "AppData", "Roaming");
    await put(join(appData, "Zed", "settings.json"), { context_servers: { win: { command: "win-server" } } });
    expect(rows(await found({ platform: "win32", env: { APPDATA: appData } }))).toEqual([["win", ["Zed"], "stdio", "win-server"]]);
    const xdg = join(home, "xdg");
    await put(join(xdg, "zed", "settings.json"), { context_servers: { xdg: { command: "xdg-server" } } });
    expect(rows(await found({ platform: "linux", env: { XDG_CONFIG_HOME: xdg } }))).toEqual([["xdg", ["Zed"], "stdio", "xdg-server"]]);
    // On macOS Zed uses ~/.config whatever that variable says.
    await put(join(home, ".config", "zed", "settings.json"), { context_servers: { mac: { command: "mac-server" } } });
    expect(rows(await found({ env: { XDG_CONFIG_HOME: xdg } }))).toEqual([["mac", ["Zed"], "stdio", "mac-server"]]);
  });

  it("reads LM Studio's list in the older folder some installs kept", async () => {
    await put(join(home, ".cache", "lm-studio", "mcp.json"), { mcpServers: { old: { command: "old-server" } } });
    expect(rows(await found())).toEqual([["old", ["LM Studio"], "stdio", "old-server"]]);
    await put(join(home, ".lmstudio", "mcp.json"), { mcpServers: { current: { command: "current-server" } } });
    expect(rows(await found())).toEqual([["current", ["LM Studio"], "stdio", "current-server"]]);
  });

  it("follows the variable each command-line app has for its own folder", async () => {
    const elsewhere = join(home, "elsewhere");
    await put(join(elsewhere, ".claude.json"), { mcpServers: { claude: { command: "claude-server" } } });
    await put(join(elsewhere, "config.toml"), '[mcp_servers.codex]\ncommand = "codex-server"\n');
    await put(join(elsewhere, ".gemini", "settings.json"), { mcpServers: { gemini: { command: "gemini-server" } } });
    const list = await found({ env: { CLAUDE_CONFIG_DIR: elsewhere, CODEX_HOME: elsewhere, GEMINI_CLI_HOME: elsewhere } });
    expect(rows(list)).toEqual([
      ["claude", ["Claude Code"], "stdio", "claude-server"],
      ["codex", ["Codex"], "stdio", "codex-server"],
      ["gemini", ["Gemini"], "stdio", "gemini-server"],
    ]);
    expect(connectionSearch({ CLAUDE_CONFIG_DIR: "/a", CODEX_HOME: "/b", GEMINI_CLI_HOME: "/c", OTHER: "no" }, "/home/someone").env)
      .toEqual({ CLAUDE_CONFIG_DIR: "/a", CODEX_HOME: "/b", GEMINI_CLI_HOME: "/c" });
  });

  it("never starts on this computer a Codex entry that is set to run somewhere else", async () => {
    await put(join(home, ".codex", "config.toml"), [
      '[mcp_servers.far]', 'command = "far-server"', 'environment_id = "build-box"', '',
      '[mcp_servers.near]', 'command = "near-server"', 'environment_id = "local"', '',
    ].join("\n"));
    const list = await found();
    expect(rows(list)).toEqual([["far", ["Codex"], "remote", ""], ["near", ["Codex"], "stdio", "near-server"]]);
    expect(list[0]!.launch).toBeUndefined();
  });

  it("skips Codex/ChatGPT Desktop host-coupled helpers like computer-use and node_repl", async () => {
    await put(join(home, ".codex", "config.toml"), [
      '[mcp_servers.computer-use]',
      'command = "./Codex Computer Use.app/Contents/SharedSupport/SkyComputerUseClient.app/Contents/MacOS/SkyComputerUseClient"',
      'args = ["mcp"]',
      'cwd = "/Users/someone/.codex/computer-use"',
      '',
      '[mcp_servers.node_repl]',
      'command = "/Applications/ChatGPT.app/Contents/Resources/cua_node/bin/node_repl"',
      'args = []',
      'env_vars = ["BROWSER_USE_ACCESS_EXECUTOR_ID", "BROWSER_USE_ACCESS_PIPE_PATH"]',
      '',
      '[mcp_servers.custom_sky]',
      'command = "/usr/local/bin/helper"',
      'env_vars = ["SKY_CUA_SESSION_ID"]',
      '',
      '[mcp_servers.resend]',
      'command = "npx"',
      'args = ["-y", "resend-mcp"]',
      '',
    ].join("\n"));
    const list = await found();
    expect(rows(list)).toEqual([["resend", ["Codex"], "stdio", "npx (resend-mcp)"]]);
  });

  it("splits Cursor's single-string command with inline arguments when args is empty, without breaking paths with spaces", async () => {
    await put(join(home, ".cursor", "mcp.json"), {
      mcpServers: {
        Stripe: { command: "npx -y @stripe/mcp --tools=all", args: [] },
        GitHub: { command: "docker run -i --rm -e TOKEN ghcr.io/github/github-mcp-server" },
        Quoted: { command: 'node --title "hello world" server.js', args: [] },
        SpacedPath: { command: "/Applications/My App/mcp-server", args: [] },
        Pipeline: { command: "npx foo && bar", args: [] },
      },
    });
    const list = await found();
    const byName = new Map(list.map((item) => [item.name, item]));
    expect(byName.get("Stripe")?.program).toBe("npx (@stripe/mcp)");
    expect(byName.get("Stripe")?.launch).toMatchObject({ command: "npx", args: ["-y", "@stripe/mcp", "--tools=all"] });
    expect(byName.get("GitHub")?.program).toBe("docker");
    expect(byName.get("GitHub")?.launch).toMatchObject({
      command: "docker",
      args: ["run", "-i", "--rm", "-e", "TOKEN", "ghcr.io/github/github-mcp-server"],
    });
    expect(byName.get("Quoted")?.launch).toMatchObject({ command: "node", args: ["--title", "hello world", "server.js"] });
    expect(byName.get("SpacedPath")?.launch).toMatchObject({ command: "/Applications/My App/mcp-server", args: [] });
    expect(byName.get("Pipeline")?.launch).toMatchObject({ command: "npx foo && bar", args: [] });
  });

  it("leaves out what Gemini's own settings exclude, and lists a tcp entry as remote", async () => {
    const servers = { one: { command: "one-server" }, two: { command: "two-server" }, socket: { tcp: "localhost:9000" } };
    await put(join(home, ".gemini", "settings.json"), { mcp: { excluded: ["two"] }, mcpServers: servers });
    expect(rows(await found())).toEqual([["one", ["Gemini"], "stdio", "one-server"], ["socket", ["Gemini"], "remote", ""]]);
    await put(join(home, ".gemini", "settings.json"), { mcp: { allowed: ["two"], excluded: [] }, mcpServers: servers });
    expect(rows(await found())).toEqual([["two", ["Gemini"], "stdio", "two-server"]]);
    await put(join(home, ".gemini", "settings.json"), { mcp: { allowed: [] }, mcpServers: servers });
    expect((await found()).map((item) => item.name)).toEqual(["one", "socket", "two"]);
  });
});
