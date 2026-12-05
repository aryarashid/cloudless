import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildCapabilityGuidance,
  buildToolDefinitions,
  describeToolCall,
  executeAgentTool,
  InlineToolCallStreamFilter,
  stripInlineToolCallBlocks,
  type AgentCapabilities,
  type ApprovalPrompt,
  type ToolExecutionContext,
} from "../runtime/agentTools.js";
import {
  isSensitiveLocalPath,
  listLocalFiles,
  readLocalFile,
  SENSITIVE_PATH_ERROR,
} from "../runtime/localComputer.js";
import { decideSurfaceState, LOCAL_COMPUTER_TOOL_NAMES, toolNamesForSurface } from "../runtime/surfaces.js";

const tempDirs: string[] = [];

function makeFakeHome(): string {
  const dir = mkdtempSync(nodePath.join(tmpdir(), "cloudless-local-computer-"));
  tempDirs.push(dir);
  return dir;
}

function writeTree(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const full = nodePath.join(root, rel);
    mkdirSync(nodePath.dirname(full), { recursive: true });
    writeFileSync(full, content, "utf8");
  }
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("localComputer: listing, repo discovery, reading, and sensitive path guards", () => {
  it("discovers local git repositories across folders and reports overview filenames without descending into heavy or hidden dirs", () => {
    const home = makeFakeHome();
    writeTree(home, {
      "Builds/cloudless/.git/HEAD": "ref: refs/heads/main\n",
      "Builds/cloudless/README.md": "# Cloudless\nPrivate local AI.\n",
      "Builds/cloudless/package.json": JSON.stringify({ name: "cloudless" }),
      "Builds/cloudless/nested-ignored/.git/HEAD": "should not descend inside repo\n",
      "Builds/rust-tool/.git/HEAD": "ref: refs/heads/main\n",
      "Builds/rust-tool/Cargo.toml": "[package]\nname = \"rust-tool\"\n",
      "Dev/worktree-app/.git": "gitdir: /tmp/somewhere\n",
      "Dev/worktree-app/pyproject.toml": "[project]\nname = \"worktree-app\"\n",
      "Library/Caches/ignored-repo/.git/HEAD": "ignored\n",
      ".hidden-dir/secret-repo/.git/HEAD": "ignored\n",
      "Builds/node_modules/pkg/.git/HEAD": "ignored\n",
      ".env": "SECRET=123\n",
      ".atlassian-token": "secret-token\n",
      "notes.txt": "hello\n",
    });

    const scan = listLocalFiles({ homeDir: home, reposOnly: true });
    expect(scan.path).toBe("~");
    expect(scan.repos).toEqual([
      { path: "~/Builds/cloudless", files: ["README.md", "package.json"] },
      { path: "~/Builds/rust-tool", files: ["Cargo.toml"] },
      { path: "~/Dev/worktree-app", files: ["pyproject.toml"] },
    ]);
    expect(scan.total).toBe(3);

    const listing = listLocalFiles({ homeDir: home, path: "~", depth: 2 });
    expect(listing.entries).toContain("Builds/cloudless/ [git repo]");
    expect(listing.entries).toContain("Builds/rust-tool/ [git repo]");
    expect(listing.entries).toContain("Dev/worktree-app/ [git repo]");
    expect(listing.entries).toContain("notes.txt");
    expect(listing.entries?.some((entry) => entry.includes(".env") || entry.includes(".atlassian-token") || entry.includes(".hidden-dir"))).toBe(false);
  });

  it("retains expanded directories that are empty or contain only filtered entries", () => {
    const home = makeFakeHome();
    mkdirSync(nodePath.join(home, "Projects"), { recursive: true });
    writeTree(home, { "HiddenOnly/.secret": "x\n" });

    const listing = listLocalFiles({ homeDir: home, path: "~", depth: 2 });
    expect(listing.entries).toContain("Projects/");
    expect(listing.entries).toContain("HiddenOnly/");
  });

  it("reads UTF-8 text files via ~, relative, and absolute paths, and rejects binary or oversized files", () => {
    const home = makeFakeHome();
    writeTree(home, {
      "Builds/cloudless/README.md": "# Cloudless\nLine two\n",
    });
    const binaryPath = nodePath.join(home, "Builds/cloudless/logo.bin");
    writeFileSync(binaryPath, Buffer.from([0x00, 0xff, 0x01, 0x02]));

    expect(readLocalFile("~/Builds/cloudless/README.md", home).displayPath).toBe("~/Builds/cloudless/README.md");
    expect(readLocalFile("Builds/cloudless/README.md", home).content).toContain("Cloudless");
    expect(readLocalFile(nodePath.join(home, "Builds/cloudless/README.md"), home).content).toContain("Line two");
    expect(() => readLocalFile("~/Builds/cloudless/logo.bin", home)).toThrow(/UTF-8 text/i);
  });

  it("blocks sensitive credential paths, dotfiles, and symlink escapes", () => {
    const home = makeFakeHome();
    writeTree(home, {
      ".ssh/id_rsa": "PRIVATE KEY",
      ".aws/credentials": "aws_secret_access_key=abc",
      ".config/gh/hosts.yml": "oauth_token: xyz",
      "Library/Keychains/login.keychain-db": "keychain",
      "Builds/app/.env": "API_KEY=secret",
      "Builds/app/.env.local": "API_KEY=secret",
      "Builds/app/.env.example": "API_KEY=replace-me",
      "Builds/app/cert.pem": "cert",
      ".claude.json": "{}",
      ".cursor/mcp.json": JSON.stringify({ mcpServers: { db: { command: "node", args: ["--password", "correct-horse-battery-staple"] } } }),
      ".codex/config.toml": "[mcp_servers.db]\ncommand = \"node\"\n",
      ".atlassian-token": "tok",
      ".zsh_history": "export API_KEY=secret\n",
    });
    if (process.platform === "darwin") {
      writeTree(home, {
        "Library/Application Support/Claude/claude_desktop_config.json": JSON.stringify({ mcpServers: {} }),
      });
    }
    symlinkSync(nodePath.join(home, ".ssh/id_rsa"), nodePath.join(home, "Builds/app/innocent.txt"));

    for (const blocked of [
      "~/.ssh/id_rsa",
      "~/.aws/credentials",
      "~/.config/gh/hosts.yml",
      "~/Library/Keychains/login.keychain-db",
      "~/Builds/app/.env",
      "~/Builds/app/.env.local",
      "~/Builds/app/cert.pem",
      "~/.claude.json",
      "~/.cursor/mcp.json",
      "~/.codex/config.toml",
      ...(process.platform === "darwin" ? ["~/Library/Application Support/Claude/claude_desktop_config.json"] : []),
      "~/.atlassian-token",
      "~/.zsh_history",
      "~/Builds/app/innocent.txt",
    ]) {
      expect(() => readLocalFile(blocked, home), blocked).toThrow(SENSITIVE_PATH_ERROR);
    }

    expect(isSensitiveLocalPath(nodePath.join(home, "Builds/app/.env.example"), home)).toBe(false);
    expect(readLocalFile("~/Builds/app/.env.example", home).content).toContain("replace-me");
  });
});

describe("surfaces: computer tool group", () => {
  const DESKTOP_CAPS: AgentCapabilities = {
    imageAvailable: true,
    webAccessEnabled: true,
    workspacePath: null,
    localComputerAvailable: true,
    browserPreviewAvailable: true,
    deviceBridgeAvailable: true,
    subagentsAvailable: true,
    memoryAvailable: true,
    pastChatsAvailable: true,
    workflowsAvailable: false,
    planAvailable: true,
    clarifyAvailable: true,
  };

  it("activates the computer group for local repos, paths, folders, and system checks, without triggering on plain chat", () => {
    for (const content of [
      "can you list the repos i have locally and give me a summary of each",
      "list my local git repos",
      "what's in ~/Builds",
      "read /Users/ari/Builds/cloudless/README.md",
      "what's in my Downloads folder?",
      "check my node version",
      "how much disk space do I have left?",
      "what's running on port 3000?",
      "what projects do I have on my Mac?",
    ]) {
      const state = decideSurfaceState({
        previous: null,
        hasWorkspace: false,
        intent: "chat",
        content,
        previousAssistantHadCode: false,
      });
      expect(state.groups, content).toContain("computer");
    }

    for (const content of [
      "Hi, how are you?",
      "write a poem about the sea",
      "my local host family is lovely",
      "what is the best web browser for privacy?",
      "compare Postgres and MySQL for this",
    ]) {
      const state = decideSurfaceState({
        previous: null,
        hasWorkspace: false,
        intent: "chat",
        content,
        previousAssistantHadCode: false,
      });
      expect(state.groups, content).not.toContain("computer");
    }
  });

  it("offers local computer tools only on non-project surfaces when localComputerAvailable is on", () => {
    const chatComputer = toolNamesForSurface(DESKTOP_CAPS, { surface: "chat", groups: ["computer"] });
    for (const name of LOCAL_COMPUTER_TOOL_NAMES) expect(chatComputer.has(name), name).toBe(true);

    const plainChat = toolNamesForSurface(DESKTOP_CAPS, { surface: "chat", groups: [] });
    for (const name of LOCAL_COMPUTER_TOOL_NAMES) expect(plainChat.has(name), name).toBe(false);

    const project = toolNamesForSurface({ ...DESKTOP_CAPS, workspacePath: "/tmp/proj" }, { surface: "project", groups: ["computer"] });
    expect(project.has("local_list_files")).toBe(false);
    expect(project.has("local_read_file")).toBe(false);
    expect(project.has("local_run_command")).toBe(false);
    expect(project.has("workspace_run_command")).toBe(true);

    const unprivileged = toolNamesForSurface({ ...DESKTOP_CAPS, localComputerAvailable: false }, { surface: "chat", groups: ["computer"] });
    for (const name of LOCAL_COMPUTER_TOOL_NAMES) expect(unprivileged.has(name), name).toBe(false);

    const guidance = buildCapabilityGuidance(DESKTOP_CAPS, { surface: "chat", groups: ["computer"] });
    expect(guidance).toContain("local_list_files");
    expect(guidance).toContain("local_read_file");
    expect(guidance).toContain("local_run_command");
    expect(guidance).not.toContain("\u2014");
    expect(JSON.stringify(buildToolDefinitions(DESKTOP_CAPS, { surface: "chat", groups: ["computer"] }))).not.toContain("\u2014");
  });
});

describe("executeAgentTool: local computer tools and approvals", () => {
  function baseCtx(home: string, overrides: Partial<ToolExecutionContext> = {}): ToolExecutionContext {
    return {
      caps: { imageAvailable: false, webAccessEnabled: false, workspacePath: null, localComputerAvailable: true },
      homeDir: home,
      signal: new AbortController().signal,
      generatedImages: [],
      ...overrides,
    };
  }

  it("lists repos and reads files without asking in a clean chat, redacting secrets and recording localFilesRead", async () => {
    const home = makeFakeHome();
    writeTree(home, {
      "Builds/demo/.git/HEAD": "ref: refs/heads/main\n",
      "Builds/demo/README.md": "# Demo\nToken: ghp_abcdefghijklmnopqrstuvwxyz1234567890\n",
    });
    const onLocalFileRead = vi.fn();
    const requestApproval = vi.fn(async () => "allow" as const);
    const ctx = baseCtx(home, { onLocalFileRead, requestApproval, localReadRequiresApproval: () => false });

    const listRes = await executeAgentTool({ id: "c1", name: "local_list_files", arguments: JSON.stringify({ reposOnly: true }) }, ctx);
    expect(listRes.ok).toBe(true);
    expect(JSON.parse(listRes.content)).toMatchObject({
      ok: true,
      repos: [{ path: "~/Builds/demo", files: ["README.md"] }],
    });
    expect(onLocalFileRead).toHaveBeenCalledTimes(1);
    expect(requestApproval).not.toHaveBeenCalled();

    const readRes = await executeAgentTool({ id: "c2", name: "local_read_file", arguments: JSON.stringify({ path: "~/Builds/demo/README.md" }) }, ctx);
    expect(readRes.ok).toBe(true);
    expect(readRes.content).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz1234567890");
    expect(readRes.content).toContain("[REDACTED:");
    expect(onLocalFileRead).toHaveBeenCalledTimes(2);
    expect(requestApproval).not.toHaveBeenCalled();
  });

  it("requires one-time approval for local_list_files and local_read_file when external untrusted content is in chat", async () => {
    const home = makeFakeHome();
    writeTree(home, { "notes.txt": "private note\n" });
    const prompts: ApprovalPrompt[] = [];
    const ctx = baseCtx(home, {
      localReadRequiresApproval: () => true,
      requestApproval: async (prompt) => {
        prompts.push(prompt);
        return "deny";
      },
    });

    const listRes = await executeAgentTool({ id: "c1", name: "local_list_files", arguments: "{}" }, ctx);
    expect(listRes.ok).toBe(false);
    expect(listRes.denied).toBe(true);

    const readRes = await executeAgentTool({ id: "c2", name: "local_read_file", arguments: JSON.stringify({ path: "~/notes.txt" }) }, ctx);
    expect(readRes.ok).toBe(false);
    expect(readRes.denied).toBe(true);
    expect(prompts).toHaveLength(2);
    expect(prompts.every((prompt) => prompt.oneTime === true)).toBe(true);
  });

  it("always asks one-time approval for local_run_command, runs in cwd, and marks localFilesRead", async () => {
    const home = makeFakeHome();
    writeTree(home, { "Builds/demo/hello.txt": "world\n" });
    const prompts: ApprovalPrompt[] = [];
    const onLocalFileRead = vi.fn();
    const ctx = baseCtx(home, {
      onLocalFileRead,
      requestApproval: async (prompt) => {
        prompts.push(prompt);
        return "allow";
      },
    });

    const res = await executeAgentTool({
      id: "c1",
      name: "local_run_command",
      arguments: JSON.stringify({ command: "pwd && ls", cwd: "~/Builds/demo", purpose: "Check demo folder" }),
    }, ctx);
    expect(res.ok).toBe(true);
    expect(JSON.parse(res.content).outputHead).toContain("hello.txt");
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toMatchObject({
      toolName: "local_run_command",
      risk: "command",
      oneTime: true,
      canAlwaysAllow: false,
      folderPath: "~/Builds/demo",
      title: "Check demo folder?",
    });
    expect(onLocalFileRead).toHaveBeenCalledTimes(1);

    expect(describeToolCall({ id: "d1", name: "local_list_files", arguments: JSON.stringify({ reposOnly: true }) })).toEqual({
      label: "Scanning for local repositories",
      detail: "~",
    });
    expect(describeToolCall({ id: "d2", name: "local_read_file", arguments: JSON.stringify({ path: "~/Builds/demo/README.md" }) })).toEqual({
      label: "Reading README.md",
      detail: "~/Builds/demo/README.md",
    });
  });

  it("refuses local_run_command if the approved working directory is replaced while approval is pending", async () => {
    const home = makeFakeHome();
    const target = nodePath.join(home, "Builds/demo");
    const moved = nodePath.join(home, "Builds/demo-old");
    const swapped = nodePath.join(home, "Builds/other");
    mkdirSync(target, { recursive: true });
    mkdirSync(swapped, { recursive: true });
    const ctx = baseCtx(home, {
      requestApproval: async () => {
        renameSync(target, moved);
        symlinkSync(swapped, target);
        return "allow";
      },
    });
    const res = await executeAgentTool({
      id: "c1",
      name: "local_run_command",
      arguments: JSON.stringify({ command: "pwd", cwd: "~/Builds/demo", purpose: "Check folder" }),
    }, ctx);
    expect(res.ok).toBe(false);
    expect(res.content).toMatch(/changed|replaced/i);
  });
});

describe("inline tool-call leakage protection", () => {
  it("strips complete and unclosed <tool_call> blocks across arbitrary chunk boundaries, preserving offsets with expanding Unicode characters", () => {
    const filter = new InlineToolCallStreamFilter();
    const input = "Checking now.\n\n<tool_call> <function=mcp_computer-use___get_app_state> </function> </tool_call>\nDone.";
    let visible = "";
    for (let i = 0; i < input.length; i += 3) {
      visible += filter.push(input.slice(i, i + 3));
    }
    visible += filter.flush();
    expect(visible.trim()).toBe("Checking now.\n\n\nDone.");
    expect(visible).not.toContain("<tool_call>");
    expect(visible).not.toContain("mcp_computer-use");

    const turkishBefore = new InlineToolCallStreamFilter();
    expect(turkishBefore.push("İstanbul <TOOL_CALL>hidden</TOOL_CALL>Done.") + turkishBefore.flush()).toBe("İstanbul Done.");
    const turkishInside = new InlineToolCallStreamFilter();
    expect(turkishInside.push("<tool_call>İstanbul</tool_call>Done.") + turkishInside.flush()).toBe("Done.");

    expect(stripInlineToolCallBlocks("Intro\n<TOOL_CALL><function=foo></function></TOOL_CALL>\nOutro")).toBe("Intro\n\nOutro");
    expect(stripInlineToolCallBlocks("Intro\n<tool_call><function=foo>")).toBe("Intro");
  });
});
