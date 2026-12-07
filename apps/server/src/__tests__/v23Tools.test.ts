import { execFileSync } from "node:child_process";
import {
  existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  GeneratedImage, MemoryCategory, MemoryEntry, RunCheck, RunFileChange, SurfaceState, ToolGroup,
} from "@cloudless/shared";
import type { IDeviceBridgeController, ToolCallRecord } from "../engineTypes.js";
import { buildOrchestratorToolDefinitions } from "../runtime/agentOrchestrator.js";
import {
  approvalGrantKey, buildCapabilityGuidance, buildToolDefinitions, capToolResult, describeToolCall, executeAgentTool, isOneTimeApproval,
  READ_ONLY_TOOL_NAMES, redactLines, runWorkspaceCommand,
  type AgentCapabilities, type ApprovalDecision, type ApprovalPrompt, type ToolExecutionContext,
} from "../runtime/agentTools.js";
import { classifyCheckKind, isAutoAllowedReadOnlyCommand } from "../runtime/commandPolicy.js";
import { OutputStore } from "../runtime/outputStore.js";
import { decideSurfaceState, toolNamesForSurface } from "../runtime/surfaces.js";
import { applyWorkspaceEdit, listWorkspaceFiles, unifiedDiff } from "../routes/workspace.js";

function hasGit(): boolean {
  try {
    execFileSync("git", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    writeFileSync(path.join(root, rel), content);
  }
}

const tmpDirs: string[] = [];
function makeTmpDir(prefix = "cloudless-v23-"): string {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tmpDirs.length > 0) rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

describe("command policy: read-only auto-allow", () => {
  it("allows one plain reader command inside the folder", () => {
    for (const command of [
      "ls", "ls -la", "ls src", "ls -la src/components", "pwd", "pwd -P",
      "cat package.json", "cat src/app.ts README.md", "head -n 40 src/app.ts", "head -c 200 notes.txt",
      "tail -n 50 server.log", "tail -n +20 src/app.ts", "wc -l src/app.ts", "wc -c a b",
      "grep -n TODO src/app.ts", "grep -o foo notes.txt", "grep -c 'hello world' notes.txt", "grep -i \"login failed\" app.log",
      "egrep -n foo a.txt", "fgrep -n foo a.txt",
      "cat café.md", "  ls -la  ",
    ]) {
      expect(isAutoAllowedReadOnlyCommand(command), command).toBe(true);
    }
  });

  it("refuses any shell syntax, even inside quotes", () => {
    for (const command of [
      "cat a | sh", "ls; rm -rf x", "ls && rm x", "ls || true", "ls &", "cat a > b", "cat < a", "cat a >> b",
      "cat $(whoami)", "cat `id`", "cat ${HOME}/x", "cat $HOME", "ls (x)", "ls {a,b}", "cat *.ts", "cat a?",
      "cat [ab]", "cat ~/x", "cat ~", "ls !x", "ls # comment", "grep 'a|b' x", "grep \"$(id)\" x", "grep 'a;b' x",
      "grep \"a`id`\" x", "cat a\\ b", "cat 'a", "cat \"a", "ls\nrm -rf x", "ls\trm", "ls\r", "cat a\u0000b",
      "cat a", "cat a b", "cat a‮b", "ls ^x", "ls %x",
    ]) {
      expect(isAutoAllowedReadOnlyCommand(command), JSON.stringify(command)).toBe(false);
    }
  });

  it("refuses programs outside the reader list, wrappers, paths and assignments", () => {
    for (const command of [
      "", "   ", "echo hi", "git status", "git log", "find . -name x", "sed -n 1p a", "awk 1 a", "sort -o out a",
      "env ls", "command ls", "nice cat a", "time cat a", "/bin/ls", "./ls", "bin/cat a", "\\ls", "LS", "Cat a",
      "FOO=1 ls", "xargs cat", "sh -c ls", "bash ls", "node -e 1", "python -c 1", "npm test", "touch a", "rm a",
      "ls'' x", "'ls' x",
    ]) {
      expect(isAutoAllowedReadOnlyCommand(command), command).toBe(false);
    }
  });

  it("asks before any rg command, because rg opens files under a folder that were never checked", () => {
    for (const command of [
      "rg TODO", "rg -n useState src", "rg --files", "rg -i 'some phrase' docs", "rg --ignore-case x", "rg outside .",
    ]) {
      expect(isAutoAllowedReadOnlyCommand(command), command).toBe(false);
    }
  });

  it("refuses paths that leave the folder", () => {
    for (const command of [
      "cat /etc/passwd", "ls /", "ls /Users", "cat ../secret", "cat src/../../x", "ls ..", "cat a/..", "grep -r x ..",
      "cat 'a/../../b'", "cat \"/etc/hosts\"", "grep -f /etc/passwd a", "grep --file=/etc/passwd a",
      "grep --file=../x a", "rg --ignore-file=/x y", "cat .git/config", "cat .GIT/config", "ls src/.git", "rg x .git",
    ]) {
      expect(isAutoAllowedReadOnlyCommand(command), command).toBe(false);
    }
  });

  it("refuses flags that follow links, run programs, write files or wait forever", () => {
    for (const command of [
      "rg --pre cat x", "rg --pre=cat x", "rg --pre-glob '*.x' x", "rg --hostname-bin=x y", "rg -L x", "rg --follow x",
      "rg -uL x", "rg -z x", "rg --search-zip x", "rg --hidden x", "rg -uu x", "rg --no-ignore x", "rg -. x",
      "grep -R x src", "grep -rn x src", "grep -r x", "grep --recursive x src", "grep -S x src", "grep -O x src",
      "grep --dereference-recursive x src", "grep -d recurse x src", "grep --directories=recurse x src",
      "tail -f a.log", "tail -F a.log", "tail --follow a.log", "tail -nf a.log", "tail --follow=name a.log",
      "ls -L", "ls -lL src", "ls --dereference", "ls -H src", "wc --files0-from=list", "cat --output=x a",
      "grep --output x a", "ls -R --output=x",
      // `--` can be the value of the option before it, so the flags after it are still read as flags.
      "grep -e -- -rS -e x .", "grep -e -- -r -e x .", "grep --include -- -r -e x .", "rg -e -- --pre=sh x",
      "rg --regexp -- -L x", "rg -e -- -uu -e x", "ls -D -- -LR .", "grep -- -x a.txt",
    ]) {
      expect(isAutoAllowedReadOnlyCommand(command), command).toBe(false);
    }
  });

  it("refuses shortened long options, which GNU tools accept as the full option", () => {
    for (const command of [
      "grep --recurs TODO src", "grep --recur TODO", "grep --dereference-rec TODO src", "grep --direct=recurse TODO src",
      "grep --fil=patterns.txt a", "tail --fol a.log", "tail --foll=name a.log", "tail --pi=1 a.log", "tail --ret a.log",
      "wc --files0=list", "ls --deref", "rg --fol x", "rg --hid x", "rg --no-ign x", "rg --unr x", "rg --pr=cat x",
      "rg --search-z x", "rg --hostname=x y", "cat --out=x a", "grep --outp x a",
    ]) {
      expect(isAutoAllowedReadOnlyCommand(command), command).toBe(false);
    }
    // Full options that are not refused still work.
    for (const command of ["grep --files-with-matches TODO a.txt", "grep --line-number TODO a.txt"]) {
      expect(isAutoAllowedReadOnlyCommand(command), command).toBe(true);
    }
  });

  it("refuses options that read another file or carry a path in a short option", () => {
    for (const command of [
      "grep -f patterns.txt a.txt", "grep -fpatterns.txt a.txt", "grep --file=patterns.txt a.txt", "rg -f list x",
      "rg --file list x", "grep -e/tmp/x a.txt", "head -n/1 a.txt", "rg --ignore-file=x y", "rg --ignore-file x y",
    ]) {
      expect(isAutoAllowedReadOnlyCommand(command), command).toBe(false);
    }
  });

  it("refuses commands that carry a blocked word, so the old approval gate still sees them", () => {
    for (const command of ["grep -n shutdown src/app.ts", "grep sudo README.md", "cat docs/shutdown.md", "ls mkfs-notes", "cat reboot.txt"]) {
      expect(isAutoAllowedReadOnlyCommand(command), command).toBe(false);
    }
  });

  it("refuses very long commands", () => {
    expect(isAutoAllowedReadOnlyCommand(`cat ${"a".repeat(2_000)}`)).toBe(false);
  });
});

describe("command policy: check kind", () => {
  it.each([
    ["npm test", "test"], ["npm t", "test"], ["npm run test", "test"], ["npm run test:unit", "test"], ["pnpm test", "test"],
    ["pnpm -r test", "test"], ["pnpm --filter web test", "test"], ["yarn test", "test"], ["bun test", "test"],
    ["npx vitest run", "test"], ["vitest", "test"], ["npx jest src", "test"], ["pytest -q", "test"],
    ["python -m pytest tests", "test"], ["cargo test", "test"], ["go test ./...", "test"], ["swift test", "test"],
    ["cd app && npm test", "test"], ["CI=1 npm test", "test"], ["npm test 2>&1", "test"],
    ["npm run build", "build"], ["pnpm build", "build"], ["yarn build", "build"], ["tsc -b", "build"], ["tsc", "build"],
    ["cargo build --release", "build"], ["go build ./...", "build"], ["swift build", "build"], ["npx vite build", "build"],
    ["npm run lint", "lint"], ["pnpm lint", "lint"], ["eslint .", "lint"], ["npx eslint src", "lint"], ["ruff check .", "lint"],
    ["cargo clippy", "lint"],
    ["npm run typecheck", "typecheck"], ["pnpm typecheck", "typecheck"], ["tsc --noEmit", "typecheck"],
    ["npx tsc --noEmit -p .", "typecheck"], ["mypy src", "typecheck"], ["npm run type-check", "typecheck"],
    ["npm test | tail -20", "other"], ["npm test; echo done", "other"], ["npm test && npm run build", "other"],
    ["npm test > out.txt", "other"], ["ls", "other"], ["npm install", "other"], ["npm run dev", "other"],
    ["echo npm test", "other"], ["git commit -m test", "other"], ["", "other"],
  ] as const)("%s -> %s", (command, kind) => {
    expect(classifyCheckKind(command)).toBe(kind);
  });
});

describe("output store", () => {
  const lines = (count: number, width = 0) => Array.from({ length: count }, (_, i) => `line ${i + 1}${"x".repeat(width)}`).join("\n");

  it("keeps outputs per conversation and reads them by line", () => {
    const store = new OutputStore();
    const id = store.put("c1", lines(500));
    expect(id).toMatch(/^out_[a-z0-9]+$/);
    expect(store.read("c2", id)).toBeNull();
    expect(store.read("c1", "out_missing")).toBeNull();
    const first = store.read("c1", id)!;
    expect(first).toMatchObject({ id, totalLines: 500, startLine: 1, endLine: 200, nextStartLine: 201 });
    expect(first.content.split("\n")[0]).toBe("  1| line 1");
    const next = store.read("c1", id, 450, 1_000)!;
    expect(next).toMatchObject({ startLine: 450, endLine: 500 });
    expect(next.nextStartLine).toBeUndefined();
    expect(store.read("c1", id, 1, 1_000)!.endLine).toBe(400);
    expect(store.read("c1", id, 9_999)).toMatchObject({ startLine: 500, endLine: 500 });
  });

  it("keeps each read under its byte budget and wraps very long lines", () => {
    const store = new OutputStore();
    const id = store.put("c", lines(300, 1_000));
    const slice = store.read("c", id, 1, 400)!;
    expect(Buffer.byteLength(slice.content)).toBeLessThanOrEqual(12 * 1024);
    expect(slice.nextStartLine).toBe(slice.endLine + 1);
    const wide = store.read("c", store.put("c", "y".repeat(50_000)))!;
    expect(wide.totalLines).toBe(25);
    expect(wide.nextStartLine).toBeDefined();
    expect(Buffer.byteLength(wide.content)).toBeLessThanOrEqual(12 * 1024);
  });

  it("evicts the oldest of 30 entries and keeps the head and tail of a huge output", () => {
    const store = new OutputStore();
    const first = store.put("c", "first");
    for (let i = 0; i < 30; i++) store.put("c", `n${i}`);
    expect(store.size).toBe(30);
    expect(store.read("c", first)).toBeNull();
    const big = `HEAD\n${"z".repeat(100)}\n`.repeat(3_000) + "TAIL";
    const id = store.put("c", big);
    const startRead = store.read("c", id, 1, 2)!;
    expect(startRead.content).toContain("HEAD");
    const total = startRead.totalLines;
    expect(store.read("c", id, total, 1)!.content).toContain("TAIL");
    const all = Array.from({ length: Math.ceil(total / 100) }, (_, i) => store.read("c", id, i * 100 + 1, 100)!.content).join("\n");
    expect(all).toMatch(/bytes in the middle were not kept/);
    expect(store.bytes).toBeLessThanOrEqual(30 * 256 * 1024);
  });

  it("clears one conversation or everything", () => {
    const store = new OutputStore();
    const a = store.put("a", "1");
    const b = store.put("b", "2");
    store.clear("a");
    expect(store.read("a", a)).toBeNull();
    expect(store.read("b", b)).not.toBeNull();
    store.clear();
    expect(store.size).toBe(0);
  });
});

const FAKE_KEY = `sk-ant-${"a1".repeat(16)}`;

function call(name: string, args: Record<string, unknown> | string): ToolCallRecord {
  return { id: `call_${name}`, name, arguments: typeof args === "string" ? args : JSON.stringify(args) };
}

type TestContext = ToolExecutionContext & { prompts: ApprovalPrompt[] };
function contextFor(dir: string | null, extra: Partial<ToolExecutionContext> = {}, decision: ApprovalDecision = "allow"): TestContext {
  const prompts: ApprovalPrompt[] = [];
  return {
    caps: { imageAvailable: false, webAccessEnabled: false, workspacePath: dir },
    signal: new AbortController().signal,
    generatedImages: [] as GeneratedImage[],
    requestApproval: async (prompt) => { prompts.push(prompt); return decision; },
    prompts,
    ...extra,
  };
}

async function runTool(ctx: ToolExecutionContext, name: string, args: Record<string, unknown> | string) {
  const outcome = await executeAgentTool(call(name, args), ctx);
  return { ...outcome, json: JSON.parse(outcome.content) as Record<string, unknown> };
}

describe.skipIf(process.platform === "win32")("command runner outcomes", () => {
  it("reports how a command ended, never exit 0 for a cut or stopped command", async () => {
    const dir = makeTmpDir();
    const ok = await runWorkspaceCommand(dir, "echo out; echo err 1>&2");
    expect(ok).toMatchObject({ outcome: "exit_ok", exitCode: 0, processExitCode: 0 });
    expect(ok.output).toContain("out");
    expect(ok.output).toContain("err");
    expect(ok.durationMs).toBeGreaterThanOrEqual(0);
    const failed = await runWorkspaceCommand(dir, "exit 2");
    expect(failed).toMatchObject({ outcome: "exit_error", exitCode: 2, processExitCode: 2 });
    const timed = await runWorkspaceCommand(dir, "sleep 5", undefined, 200);
    expect(timed.outcome).toBe("timed_out");
    expect(timed.processExitCode).toBeNull();
    expect(timed.exitCode).not.toBe(0);
    const flood = await runWorkspaceCommand(dir, `node -e 'process.stdout.write("a".repeat(300000))'`);
    expect(flood.outcome).toBe("output_limit");
    expect(flood.exitCode).not.toBe(0);
    expect(flood.processExitCode).toBeNull();
    const controller = new AbortController();
    const pending = runWorkspaceCommand(dir, "sleep 5", controller.signal);
    setTimeout(() => controller.abort(), 100);
    expect((await pending).outcome).toBe("stopped");
  }, 20_000);

  it("runs commands without Cloudless's own launch settings and tokens, and keeps the rest of the environment", async () => {
    const dir = makeTmpDir();
    const hidden = [
      "ELECTRON_RUN_AS_NODE", "CLOUDLESS_API_TOKEN", "CLOUDLESS_PREVIEW_BRIDGE_TOKEN", "CLOUDLESS_PREVIEW_BRIDGE_URL", "CLOUDLESS_PARENT_PIPE",
    ];
    const names = [...hidden, "CLOUDLESS_TEST_KEPT"];
    const saved = names.map((name) => [name, process.env[name]] as const);
    try {
      process.env.ELECTRON_RUN_AS_NODE = "1";
      for (const name of hidden.slice(1)) process.env[name] = "t";
      process.env.CLOUDLESS_TEST_KEPT = "kept";
      const shown = hidden.map((name) => `[$${name}]`).join("");
      const result = await runWorkspaceCommand(dir, `echo "${shown}"; echo "kept=$CLOUDLESS_TEST_KEPT"; echo "path=$PATH"; echo "home=$HOME"`);
      expect(result.outcome).toBe("exit_ok");
      const lines = result.stdout.split("\n");
      expect(lines[0]).toBe("[][][][][]");
      // Everything else, the PATH included, reaches the command unchanged.
      expect(lines[1]).toBe("kept=kept");
      expect(lines[2]).toBe(`path=${process.env.PATH ?? ""}`);
      expect(lines[3]).toBe(`home=${process.env.HOME ?? ""}`);
      // The same holds for a command the model runs through the tool.
      const viaTool = await runTool(contextFor(dir), "workspace_run_command", { command: `env | grep -c -E "^(${hidden.join("|")})=" || true` });
      expect(viaTool.json.outputHead).toBe("0\n");
      // The server's own environment is left as it was.
      expect(process.env.CLOUDLESS_API_TOKEN).toBe("t");
    } finally {
      // Deleted, not assigned: assigning undefined would store the text "undefined".
      for (const [name, value] of saved) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  it("runs commands so that git never waits on an editor or a password prompt", async () => {
    const dir = makeTmpDir();
    const names = ["GIT_EDITOR", "GIT_TERMINAL_PROMPT"];
    const saved = names.map((name) => [name, process.env[name]] as const);
    const show = 'echo "editor=$GIT_EDITOR prompt=$GIT_TERMINAL_PROMPT"';
    try {
      // Whatever the server was started with, a command gets these two values.
      process.env.GIT_EDITOR = "vi";
      process.env.GIT_TERMINAL_PROMPT = "1";
      expect((await runWorkspaceCommand(dir, show)).stdout).toBe("editor=true prompt=0\n");
      for (const name of names) delete process.env[name];
      expect((await runWorkspaceCommand(dir, show)).stdout).toBe("editor=true prompt=0\n");
      const viaTool = await runTool(contextFor(dir), "workspace_run_command", { command: show });
      expect(viaTool.json.outputHead).toBe("editor=true prompt=0\n");
      // The server's own environment is left as it was.
      expect(process.env.GIT_EDITOR).toBeUndefined();
    } finally {
      for (const [name, value] of saved) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  it("sends redacted progress while a command runs", async () => {
    const dir = makeTmpDir();
    const seen: Array<{ elapsedMs: number; tail?: string }> = [];
    const result = await runWorkspaceCommand(
      dir,
      `node -e 'console.log("tick ${FAKE_KEY}"); setTimeout(() => {}, 500)'`,
      undefined,
      10_000,
      { onProgress: (progress) => seen.push(progress), progressIntervalMs: 100 },
    );
    expect(result.outcome).toBe("exit_ok");
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.some((progress) => progress.tail?.includes("tick"))).toBe(true);
    expect(JSON.stringify(seen)).not.toContain(FAKE_KEY);
    expect(seen.at(-1)!.elapsedMs).toBeGreaterThan(0);
  });

  it("R3-S18: leaves a credential that is still arriving out of progress, even after the other stream writes", async () => {
    const dir = makeTmpDir();
    const seen: Array<{ elapsedMs: number; tail?: string }> = [];
    // Standard output stops mid-credential (before its @), then standard error writes a line.
    const result = await runWorkspaceCommand(
      dir,
      `printf 'ready\\npostgres://dummy:fixture-progress'; sleep 0.2; printf '\\nwarning\\n' 1>&2; sleep 0.6`,
      undefined,
      10_000,
      { onProgress: (progress) => seen.push(progress), progressIntervalMs: 100 },
    );
    expect(result.outcome).toBe("exit_ok");
    expect(seen.some((progress) => progress.tail?.includes("ready"))).toBe(true);
    expect(seen.some((progress) => progress.tail?.includes("warning"))).toBe(true);
    expect(JSON.stringify(seen)).not.toContain("fixture-progress");
    expect(JSON.stringify(seen)).not.toContain("dummy:fixture");
  });

  it("R4-S18: progress never shows a bearer token whose header came before a line from the other stream", async () => {
    const dir = makeTmpDir();
    const seen: Array<{ elapsedMs: number; tail?: string }> = [];
    const result = await runWorkspaceCommand(
      dir,
      `printf 'Authorization: Bearer '; sleep 0.2; printf 'warn\\n' 1>&2; sleep 0.2; printf 'abcdefghijklmnop12345\\n'; sleep 0.6`,
      undefined,
      10_000,
      { onProgress: (progress) => seen.push(progress), progressIntervalMs: 100 },
    );
    expect(result.outcome).toBe("exit_ok");
    expect(seen.some((progress) => progress.tail?.includes("warn"))).toBe(true);
    expect(seen.some((progress) => progress.tail?.includes("[REDACTED:auth_header]"))).toBe(true);
    expect(JSON.stringify(seen)).not.toContain("abcdefghijklmnop12345");
  });

  it("R4b-P2: progress leaves out a whole unfinished line, so a value with a ';', ',' or space in it never shows", async () => {
    const dir = makeTmpDir();
    const cases: Array<[string, string, string, string]> = [
      ["postgres://admin:s3cr3t;", "Pa55@db/prod", "s3cr3t", "[REDACTED:password]"],
      ["API_KEY=abcd1234,", "efgh5678ijkl", "abcd1234", "[REDACTED:env_secret]"],
      ['DB_PASSWORD="hunter2 ', 'correct horse"', "hunter2", "[REDACTED:env_secret]"],
    ];
    await Promise.all(cases.map(async ([start, rest, secret, marker]) => {
      const seen: Array<{ elapsedMs: number; tail?: string }> = [];
      // The value stops part way for half a second, then the line ends.
      const result = await runWorkspaceCommand(
        dir,
        `printf '%s\\n%s' ready '${start}'; sleep 0.5; printf '%s\\n' '${rest}'; sleep 0.3`,
        undefined,
        10_000,
        { onProgress: (progress) => seen.push(progress), progressIntervalMs: 20 },
      );
      expect(result.outcome).toBe("exit_ok");
      // Progress ran while the value was cut part way, and again once its line was whole.
      expect(seen.filter((progress) => progress.tail === "ready\n").length, start).toBeGreaterThan(3);
      expect(seen.some((progress) => progress.tail?.includes(marker)), start).toBe(true);
      expect(JSON.stringify(seen), start).not.toContain(secret);
      for (const field of [result.output, result.stdout]) {
        expect(field, start).toContain(marker);
        expect(field, start).not.toContain(secret);
      }
    }));
  });
});

describe.skipIf(process.platform === "win32")("workspace_run_command", () => {
  it("returns the real outcome with plain summaries and records each check", async () => {
    const dir = makeTmpDir();
    const checks: RunCheck[] = [];
    const ctx = contextFor(dir, { onCommandFinished: (check) => checks.push(check) });
    const ok = await runTool(ctx, "workspace_run_command", { command: "node -e 'console.log(1)'" });
    expect(ok.ok).toBe(true);
    expect(ok.summary).toBe("Finished");
    expect(ok.json).toMatchObject({ ok: true, outcome: "exit_ok", exitCode: 0, outputHead: "1\n" });
    expect(typeof ok.json.durationMs).toBe("number");
    const failed = await runTool(ctx, "workspace_run_command", { command: "exit 2" });
    expect(failed.ok).toBe(false);
    expect(failed.summary).toBe("Failed (exit 2)");
    expect(failed.json).toMatchObject({ ok: false, outcome: "exit_error", exitCode: 2 });
    const timed = await runTool(ctx, "workspace_run_command", { command: "sleep 5", timeoutSeconds: 1 });
    expect(timed.summary).toBe("Timed out after 1s");
    expect(timed.json).toMatchObject({ ok: false, outcome: "timed_out", exitCode: null });
    expect(checks.map((check) => [check.command, check.kind, check.outcome, check.exitCode])).toEqual([
      ["node -e 'console.log(1)'", "other", "exit_ok", 0],
      ["exit 2", "other", "exit_error", 2],
      ["sleep 5", "other", "timed_out", null],
    ]);
    expect(checks[0]!.tail).toContain("1");
  }, 20_000);

  it("keeps a throwing recorder from failing a command that ran", async () => {
    const dir = makeTmpDir();
    const ctx = contextFor(dir, {
      onCommandFinished: () => { throw new Error("recorder broke"); },
      onCommandProgress: () => { throw new Error("progress broke"); },
    });
    const result = await runTool(ctx, "workspace_run_command", { command: "exit 0" });
    expect(result.ok).toBe(true);
  });

  it("shows the start and end of long output and keeps all of it for read_output", async () => {
    const dir = makeTmpDir();
    const script = `node -e 'for (let i = 1; i <= 3000; i++) console.log("row " + i)'`;
    const bare = await runTool(contextFor(dir), "workspace_run_command", { command: script });
    expect(String(bare.json.outputHead)).toContain("row 1\n");
    expect(String(bare.json.outputTail)).toContain("row 3000");
    expect(bare.json.outputId).toBeUndefined();
    expect(bare.content.length).toBeLessThan(6_500);

    const store = new OutputStore();
    const ctx = contextFor(dir, { outputStore: store, conversationId: "conv", allowedTools: new Set(["workspace_run_command", "read_output"]) });
    const spilled = await runTool(ctx, "workspace_run_command", { command: script });
    const id = String(spilled.json.outputId);
    expect(id).toMatch(/^out_/);
    const middle = await runTool(ctx, "read_output", { id, startLine: 1500, maxLines: 5 });
    expect(middle.ok).toBe(true);
    expect(middle.json).toMatchObject({ startLine: 1500, endLine: 1504, totalLines: 3000 });
    expect(String(middle.json.content)).toContain("1500| row 1500");
    const other = await runTool({ ...ctx, conversationId: "someone-else" }, "read_output", { id });
    expect(other.ok).toBe(false);
  });

  it("asks with the command, its purpose, a title and the always-allow offer", async () => {
    const dir = makeTmpDir();
    const ctx = contextFor(dir, {}, "deny");
    // R4c-Q7: Always allow is offered for a project's checks only, so the card uses `make test`.
    await runTool(ctx, "workspace_run_command", { command: "make test", purpose: "Run the tests" });
    expect(ctx.prompts[0]).toMatchObject({
      toolName: "workspace_run_command", detail: "make test", command: "make test", purpose: "Run the tests",
      title: "Run the tests?", canAlwaysAllow: true, oneTime: true, risk: "command",
    });
    await runTool(ctx, "workspace_run_command", { command: "touch other" });
    expect(ctx.prompts[1]).toMatchObject({ title: "Run a command?", canAlwaysAllow: false });
    expect(ctx.prompts[1]!.purpose).toBeUndefined();
    mkdirSync(path.join(dir, "build"));
    await runTool(ctx, "workspace_run_command", { command: "rm -rf build" });
    expect(ctx.prompts[2]).toMatchObject({ highRisk: true, canAlwaysAllow: false });
    await runTool(ctx, "workspace_run_command", { command: "git clean --force -d" });
    expect(ctx.prompts[3]).toMatchObject({ highRisk: true, canAlwaysAllow: false });
  });

  it("counts allow_always as allow, also for one-time approvals", async () => {
    const dir = makeTmpDir();
    const result = await runTool(contextFor(dir, {}, "allow_always"), "workspace_run_command", { command: "touch made" });
    expect(result.ok).toBe(true);
    expect(existsSync(path.join(dir, "made"))).toBe(true);
  });

  it("says which word blocked a command, and never repeats the command's own text", async () => {
    const ctx = contextFor(makeTmpDir());
    const refusal = async (command: string): Promise<string> => {
      const result = await runTool(ctx, "workspace_run_command", { command });
      expect(result.ok, command).toBe(false);
      const error = String(result.json.error);
      expect(error, command).toMatch(/^That command is blocked for safety because it (?:contains|runs) "[a-z=/ -]+"\. /);
      expect(error, command).toMatch(/in their own terminal\.$/);
      expect(result.content, command).not.toContain(FAKE_KEY);
      // The activity row shows the first sentence whole, never a sentence cut in the middle.
      expect(result.summary, command).toBe(error.slice(0, error.indexOf(". ") + 1));
      expect(result.summary.length, command).toBeLessThanOrEqual(80);
      return error;
    };
    // The word is only mentioned, in a file name or a message: the refusal names it and the way out.
    for (const [command, word] of [
      ["true run src/shutdown.test.ts", "shutdown"],
      ['true commit -m "Fix shutdown hang"', "shutdown"],
      ["true add src/halt.ts", "halt"],
      ["npx vitest run src/Reboot.test.ts", "reboot"],
      ['true note "use SUDO here"', "sudo"],
      ['true note "mkfs is next"', "mkfs"],
      ['true note "then dd   if=x"', "dd if="],
      ['true note "diskutil  erase later"', "diskutil erase"],
      ['true note "never rm -rf / again"', "rm -rf /"],
      [`true ${FAKE_KEY} shutdown`, "shutdown"],
      ['echo "$(echo ok; sudo ls)"', "sudo"],
    ] as const) {
      const error = await refusal(command);
      expect(error, command).toContain(`because it contains "${word}". `);
      expect(error, command).toContain("only runs when every part is a plain reader such as grep or cat");
    }
    // The command itself is one Cloudless never runs: the refusal names the program.
    for (const [command, word] of [
      ["sudo ls", "sudo"], [`env sudo echo ${FAKE_KEY}`, "sudo"], ["sh -c 'sudo ls'", "sudo"], ["echo $(sudo ls)", "sudo"],
      ["shutdown -h now", "shutdown"], ["/sbin/reboot", "reboot"], ["ls && halt", "halt"],
      ["mkfs.ext4 /dev/sdb", "mkfs"], [`mkfs${FAKE_KEY} /dev/sdb`, "mkfs"],
      ["dd if=/dev/zero of=/dev/disk2", "dd if="], ["diskutil eraseDisk JHFS+ X disk2", "diskutil erase"],
      ["rm -fr /", "rm -rf /"], ["rm -rf /*", "rm -rf /"], ['bash -lc "rm -r -f /"', "rm -rf /"],
    ] as const) {
      const error = await refusal(command);
      expect(error, command).toContain(`because it runs "${word}". `);
      expect(error, command).toContain("even with approval");
    }
    expect(ctx.prompts).toHaveLength(0);
  });

  it("runs plain reads without asking, and asks when a path is a link or the PATH is unsafe", async () => {
    const dir = makeTmpDir();
    const outside = makeTmpDir();
    writeFileSync(path.join(dir, "a.txt"), "alpha\n");
    writeFileSync(path.join(outside, "secret.txt"), "outside\n");
    symlinkSync(path.join(outside, "secret.txt"), path.join(dir, "link.txt"));
    symlinkSync(outside, path.join(dir, "linkdir"));
    linkSync(path.join(outside, "secret.txt"), path.join(dir, "hard.txt"));
    const ctx = contextFor(dir, {}, "deny");
    const read = await runTool(ctx, "workspace_run_command", { command: "cat a.txt" });
    expect(read.ok).toBe(true);
    expect(read.json.outputHead).toBe("alpha\n");
    expect(ctx.prompts).toHaveLength(0);
    for (const command of [
      "cat link.txt", "ls linkdir", "cat linkdir/secret.txt", "cat hard.txt", "echo hi", "grep -r alpha .",
      "rg outside", "rg outside .", "grep -e -- -r -e alpha .",
    ]) {
      const result = await runTool(ctx, "workspace_run_command", { command });
      expect(result.json.denied, command).toBe(true);
    }
    expect(ctx.prompts).toHaveLength(9);
    const savedPath = process.env.PATH;
    try {
      process.env.PATH = `.:${savedPath ?? ""}`;
      expect((await runTool(ctx, "workspace_run_command", { command: "cat a.txt" })).json.denied).toBe(true);
      process.env.PATH = `${dir}:${savedPath ?? ""}`;
      expect((await runTool(ctx, "workspace_run_command", { command: "cat a.txt" })).json.denied).toBe(true);
    } finally {
      process.env.PATH = savedPath;
    }
    // Without an approver nothing runs, not even a plain read.
    const noApprover = await runTool({ ...contextFor(dir), requestApproval: undefined }, "workspace_run_command", { command: "cat a.txt" });
    expect(noApprover.ok).toBe(false);
  });
});

describe("workspace helpers", () => {
  it("exports the unified diff used for approvals", () => {
    const diff = unifiedDiff("a.txt", "one\ntwo\nthree\n", "one\nTWO\nthree\n");
    expect(diff).toContain("--- a/a.txt");
    expect(diff).toContain("-two");
    expect(diff).toContain("+TWO");
    expect(unifiedDiff("new.txt", null, "hi\n")).toContain("--- /dev/null");
  });

  it("refuses to write when the file changed since it was approved", async () => {
    const dir = makeTmpDir();
    writeFileSync(path.join(dir, "a.txt"), "changed by someone\n");
    await expect(applyWorkspaceEdit(dir, "a.txt", "new\n", { expectedPrevious: "old\n" })).rejects.toMatchObject({ status: 409 });
    await expect(applyWorkspaceEdit(dir, "a.txt", "new\n", { expectedPrevious: null })).rejects.toMatchObject({ status: 409 });
    expect(readFileSync(path.join(dir, "a.txt"), "utf8")).toBe("changed by someone\n");
    await expect(applyWorkspaceEdit(dir, "b.txt", "new\n", { expectedPrevious: "old\n" })).rejects.toMatchObject({ status: 409 });
    expect(existsSync(path.join(dir, "b.txt"))).toBe(false);
    const ok = await applyWorkspaceEdit(dir, "a.txt", "new\n", { expectedPrevious: "changed by someone\n" });
    expect(ok.created).toBe(false);
    expect(readFileSync(path.join(dir, "a.txt"), "utf8")).toBe("new\n");
    expect((await applyWorkspaceEdit(dir, "c.txt", "c\n", { expectedPrevious: null })).created).toBe(true);
    // Old callers pass no options and keep working.
    expect((await applyWorkspaceEdit(dir, "a.txt", "newer\n")).created).toBe(false);
  });

  it("lists files without ignored folders or links, and folds deep folders into counts", async () => {
    const dir = makeTmpDir();
    const outside = makeTmpDir();
    writeFiles(dir, {
      "README.md": "r", "src/app.ts": "a", "src/lib/util.ts": "u", "node_modules/x/index.js": "x", ".venv/lib/site.py": "s",
      "deep/a/b/c/d/e/f.txt": "f",
    });
    writeFileSync(path.join(outside, "secret.txt"), "s");
    symlinkSync(path.join(outside, "secret.txt"), path.join(dir, "link.txt"));
    symlinkSync(outside, path.join(dir, "linkdir"));
    const all = await listWorkspaceFiles(dir);
    expect(all.source).toBe("walk");
    expect(all.entries.map((entry) => entry.path)).toEqual(["README.md", "deep/a/b/c/d/e/f.txt", "src/app.ts", "src/lib/util.ts"]);
    const shallow = await listWorkspaceFiles(dir, { depth: 1 });
    expect(shallow.entries).toEqual([
      { path: "README.md", kind: "file" },
      { path: "deep/", kind: "dir", files: 1 },
      { path: "src/", kind: "dir", files: 2 },
    ]);
    const sub = await listWorkspaceFiles(dir, { path: "src" });
    expect(sub.entries.map((entry) => entry.path)).toEqual(["src/app.ts", "src/lib/util.ts"]);
    await expect(listWorkspaceFiles(dir, { path: "../x" })).rejects.toMatchObject({ status: 400 });
    await expect(listWorkspaceFiles(dir, { path: "linkdir" })).rejects.toMatchObject({ status: 400 });
    await expect(listWorkspaceFiles(dir, { path: "missing" })).rejects.toMatchObject({ status: 404 });
  });

  it("picks the deepest view that fits, and says how many more there are", async () => {
    const dir = makeTmpDir();
    const files: Record<string, string> = {};
    for (let i = 0; i < 250; i++) files[`pkg${String(i % 5)}/file${String(i).padStart(3, "0")}.ts`] = "x";
    writeFiles(dir, files);
    const overview = await listWorkspaceFiles(dir);
    expect(overview.entries).toHaveLength(5);
    expect(overview.entries[0]).toEqual({ path: "pkg0/", kind: "dir", files: 50 });
    const forced = await listWorkspaceFiles(dir, { depth: 5 });
    expect(forced.entries).toHaveLength(200);
    expect(forced.total).toBe(250);
  });

  it.skipIf(!hasGit())("honours .gitignore in a git folder and still lists new files", async () => {
    const dir = makeTmpDir();
    execFileSync("git", ["init", "-q"], { cwd: dir });
    writeFiles(dir, { ".gitignore": "secret-build/\n*.log\n", "src/app.ts": "a", "secret-build/out.js": "o", "debug.log": "d", "notes.md": "n" });
    const listing = await listWorkspaceFiles(dir);
    expect(listing.source).toBe("git");
    expect(listing.entries.map((entry) => entry.path)).toEqual([".gitignore", "notes.md", "src/app.ts"]);
  });

  it.skipIf(!hasGit())("omits tracked files whose parent path now crosses a symlink", async () => {
    const dir = makeTmpDir();
    const outside = makeTmpDir();
    execFileSync("git", ["init", "-q"], { cwd: dir });
    writeFiles(dir, { "src/sub/nested/target.txt": "tracked", "src/keep.txt": "keep" });
    execFileSync("git", ["add", "--", "src"], { cwd: dir });
    writeFiles(outside, { "nested/target.txt": "outside" });
    rmSync(path.join(dir, "src", "sub"), { recursive: true });
    symlinkSync(outside, path.join(dir, "src", "sub"), "junction");

    const listing = await listWorkspaceFiles(dir);
    expect(listing.source).toBe("git");
    expect(listing.entries).toEqual([{ path: "src/keep.txt", kind: "file" }]);
  });
});

const PEM = [
  "-----BEGIN RSA PRIVATE KEY-----",
  "MIIEowIBAAKCAQEAx1",
  "MIIEowIBAAKCAQEAx2",
  "-----END RSA PRIVATE KEY-----",
].join("\n");

describe("line-preserving redaction", () => {
  it("keeps one line per line, even for a private key block", () => {
    const text = `first\n${PEM}\nAPI_KEY=${"z9".repeat(10)}\nlast\n`;
    const result = redactLines(text);
    expect(result.lines).toHaveLength(7);
    expect(result.lines[0]).toBe("first");
    expect(result.lines.slice(1, 5).every((line) => line === "[REDACTED:private_key]")).toBe(true);
    expect(result.lines[5]).toBe("API_KEY=[REDACTED:env_secret]");
    expect(result.lines[6]).toBe("last");
    expect(result.changed).toEqual([false, true, true, true, true, true, false]);
    expect(result.redactedCount).toBe(2);
  });

  it("hides an unterminated key block to the end and keeps CR at line ends", () => {
    const result = redactLines("a\r\n-----BEGIN PRIVATE KEY-----\r\nAAAA\r\nBBBB");
    expect(result.lines).toEqual(["a\r", "[REDACTED:private_key]", "[REDACTED:private_key]", "[REDACTED:private_key]"]);
    expect(JSON.stringify(result.lines)).not.toContain("AAAA");
  });
});

describe("workspace reading tools", () => {
  it("reads a small file whole with numbered lines and hides secrets on their own lines", async () => {
    const dir = makeTmpDir();
    writeFileSync(path.join(dir, "a.ts"), `const a = 1;\n${PEM}\nconst b = 2;\n`);
    const result = await runTool(contextFor(dir), "workspace_read_file", { path: "a.ts" });
    expect(result.ok).toBe(true);
    expect(result.json).toMatchObject({ path: "a.ts", totalLines: 6, startLine: 1, endLine: 6, secretsRedacted: 1 });
    expect(result.json.nextStartLine).toBeUndefined();
    const lines = String(result.json.content).split("\n");
    expect(lines[0]).toBe("1| const a = 1;");
    expect(lines[5]).toBe("6| const b = 2;");
    expect(result.content).not.toContain("MIIEow");
  });

  it("reads long files in ranges and says where to continue", async () => {
    const dir = makeTmpDir();
    writeFileSync(path.join(dir, "big.txt"), Array.from({ length: 1_000 }, (_, i) => `line ${i + 1}`).join("\r\n") + "\r\n");
    const ctx = contextFor(dir);
    const first = await runTool(ctx, "workspace_read_file", { path: "big.txt" });
    expect(first.json).toMatchObject({ totalLines: 1_000, startLine: 1, endLine: 200, nextStartLine: 201 });
    expect(String(first.json.content)).not.toContain("\r");
    const ranged = await runTool(ctx, "workspace_read_file", { path: "big.txt", startLine: 990, maxLines: 50 });
    expect(ranged.json).toMatchObject({ startLine: 990, endLine: 1_000 });
    expect(String(ranged.json.content).split("\n")[0]).toBe(" 990| line 990");
    const capped = await runTool(ctx, "workspace_read_file", { path: "big.txt", startLine: 1, maxLines: 5_000 });
    expect(capped.json.endLine).toBe(400);
  });

  it("reads, edits and writes a file named with ./, a doubled slash or a trailing slash", async () => {
    const dir = makeTmpDir();
    writeFiles(dir, { "src/a.ts": "one\n", ".git/config": "[core]\n" });
    const ctx = contextFor(dir);
    for (const rel of ["./src/a.ts", "src//a.ts", "src/a.ts/", " .//src/a.ts "]) {
      const read = await runTool(ctx, "workspace_read_file", { path: rel });
      expect(read.json.ok, rel).toBe(true);
      expect(read.json.path, rel).toBe("src/a.ts");
    }
    const edited = await runTool(ctx, "workspace_edit_file", { path: "./src/a.ts", find: "one", replace: "two" });
    expect(edited.json.ok).toBe(true);
    expect(edited.json.path).toBe("src/a.ts");
    expect(ctx.prompts.at(-1)).toMatchObject({ label: "Edit src/a.ts" });
    expect(readFileSync(path.join(dir, "src/a.ts"), "utf8")).toBe("two\n");
    const written = await runTool(ctx, "workspace_write_file", { path: "./src//b.ts", content: "new\n" });
    expect(written.json).toMatchObject({ ok: true, path: "src/b.ts", created: true });
    expect(readFileSync(path.join(dir, "src/b.ts"), "utf8")).toBe("new\n");
    // List and search clean the path the same way.
    expect((await runTool(ctx, "workspace_list_files", { path: ".//src//" })).json.entries).toEqual(["src/a.ts", "src/b.ts"]);
    expect((await runTool(ctx, "workspace_search", { query: "two", path: "./src//a.ts" })).json.matches).toEqual(["src/a.ts:1: two"]);
    // Paths that leave the folder or reach into .git stay refused.
    for (const rel of ["../x", "./../x", "src/../../x", ".git/config", "./.git/config", "/etc/hosts", "//etc/hosts", "src\\a.ts"]) {
      const read = await runTool(ctx, "workspace_read_file", { path: rel });
      expect(read.json.ok, rel).toBe(false);
      expect(String(read.json.error), rel).toMatch(/relative file path inside the workspace/);
      const write = await runTool(ctx, "workspace_write_file", { path: rel, content: "x\n" });
      expect(write.json.ok, rel).toBe(false);
    }
    expect(existsSync(path.join(dir, "..", "x"))).toBe(false);
  });

  it("lists files with how many more there are", async () => {
    const dir = makeTmpDir();
    writeFiles(dir, { "a.ts": "a", "src/b.ts": "b", "node_modules/c/index.js": "c" });
    const result = await runTool(contextFor(dir), "workspace_list_files", {});
    expect(result.ok).toBe(true);
    expect(result.json).toMatchObject({ ok: true, entries: ["a.ts", "src/b.ts"], total: 2 });
    const sub = await runTool(contextFor(dir), "workspace_list_files", { path: "src" });
    expect(sub.json.entries).toEqual(["src/b.ts"]);
    const files: Record<string, string> = {};
    for (let i = 0; i < 230; i++) files[`f${String(i).padStart(3, "0")}.txt`] = "x";
    writeFiles(dir, files);
    const many = await runTool(contextFor(dir), "workspace_list_files", {});
    expect((many.json.entries as string[]).length).toBe(200);
    expect(many.json.more).toBe(32);
  });

  it("searches literally with smart case, skips ignored and binary files, and redacts hits", async () => {
    const dir = makeTmpDir();
    writeFiles(dir, {
      "src/login.ts": `export function login() {}\nconst LoginPage = 1;\nconst token = "${FAKE_KEY}"; // login key\n`,
      "src/other.ts": "nothing here\nfunction a(b) { return b.c; }\n",
      "node_modules/x/login.js": "login",
    });
    writeFileSync(path.join(dir, "img.bin"), Buffer.from([0x6c, 0x6f, 0x67, 0x69, 0x6e, 0x00, 0x01]));
    const ctx = contextFor(dir);
    const hits = await runTool(ctx, "workspace_search", { query: "login" });
    expect(hits.ok).toBe(true);
    expect(hits.json.matches).toEqual([
      "src/login.ts:1: export function login() {}",
      "src/login.ts:2: const LoginPage = 1;",
      "src/login.ts:3: const token = \"[REDACTED:anthropic_key]\"; // login key",
    ]);
    expect(hits.json.total).toBe(3);
    const exact = await runTool(ctx, "workspace_search", { query: "LoginPage" });
    expect(exact.json.matches).toEqual(["src/login.ts:2: const LoginPage = 1;"]);
    const literal = await runTool(ctx, "workspace_search", { query: "b.c;" });
    expect(literal.json.matches).toEqual(["src/other.ts:2: function a(b) { return b.c; }"]);
    const regex = await runTool(ctx, "workspace_search", { query: "^export\\s+function", regex: true });
    expect(regex.json.matches).toEqual(["src/login.ts:1: export function login() {}"]);
    const limited = await runTool(ctx, "workspace_search", { query: "login", maxResults: 1 });
    expect(limited.json).toMatchObject({ total: 3, more: 2 });
    const scoped = await runTool(ctx, "workspace_search", { query: "nothing", path: "src/other.ts" });
    expect(scoped.json.matches).toEqual(["src/other.ts:1: nothing here"]);
    const secret = await runTool(ctx, "workspace_search", { query: FAKE_KEY.slice(0, 16) });
    expect(secret.content).not.toContain(FAKE_KEY);
    expect(ctx.prompts).toHaveLength(0);
    const bad = await runTool(ctx, "workspace_search", { query: "(", regex: true });
    expect(bad.ok).toBe(false);
  });

  it("says which files a search skipped instead of claiming there are no matches", async () => {
    const dir = makeTmpDir();
    const big = `needle\n${"x\n".repeat(300 * 1024)}`;
    writeFiles(dir, { "big.json": big, "src/small.ts": "nothing here\n" });
    writeFileSync(path.join(dir, "img.bin"), Buffer.from([0x6e, 0x65, 0x65, 0x64, 0x6c, 0x65, 0x00, 0x01]));
    const ctx = contextFor(dir);
    // The only file in scope is too large to search.
    const scoped = await runTool(ctx, "workspace_search", { query: "needle", path: "big.json" });
    expect(scoped.json).toMatchObject({ ok: true, matches: [], total: 0, filesSearched: 0, skipped: 1 });
    expect(scoped.json.note).toBe("1 file was not searched because it is over 512 KB: big.json.");
    // Over the whole folder the files that were searched are counted, and both kinds of skip are named.
    const all = await runTool(ctx, "workspace_search", { query: "needle" });
    expect(all.json).toMatchObject({ ok: true, matches: [], total: 0, filesSearched: 1, skipped: 2 });
    expect(all.json.note).toBe(
      "No matches in the 1 file searched. 1 file was not searched because it is over 512 KB: big.json. "
      + "1 file was not searched because it is not plain text or could not be read.",
    );
    // A search with matches still names the large files it left out, at most three. Files that are
    // not text (images, fonts) are only counted then, so an ordinary search stays short.
    writeFiles(dir, { "b2.json": big, "b3.json": big, "b4.json": big, "src/hit.ts": "a needle\n" });
    const mixed = await runTool(ctx, "workspace_search", { query: "needle" });
    expect(mixed.json).toMatchObject({ matches: ["src/hit.ts:1: a needle"], total: 1, filesSearched: 2, skipped: 5 });
    expect(mixed.json.note).toBe("4 files were not searched because they are over 512 KB: b2.json, b3.json, b4.json and 1 more.");
    const onlyBinary = await runTool(ctx, "workspace_search", { query: "needle", path: "src" });
    expect(onlyBinary.json.note).toBeUndefined();
    writeFileSync(path.join(dir, "src/font.bin"), Buffer.from([0x00, 0x01]));
    const withBinary = await runTool(ctx, "workspace_search", { query: "needle", path: "src" });
    expect(withBinary.json).toMatchObject({ total: 1, skipped: 1 });
    expect(withBinary.json.note).toBeUndefined();
    // Nothing skipped: the plain answer stays.
    const clean = await runTool(ctx, "workspace_search", { query: "needle", path: "src/small.ts" });
    expect(clean.json.note).toBe("No matches.");
    expect(clean.json.skipped).toBeUndefined();
  });

  it("keeps a regex search case-insensitive when its only capitals are in escapes such as \\S", async () => {
    const dir = makeTmpDir();
    writeFiles(dir, { "n.ts": "// TODO: fix\n// todo: later\nFunction x\nfunction y\n" });
    const ctx = contextFor(dir);
    for (const query of ["todo\\S", "todo\\W", "todo\\D", "to\\Bdo", "\\x2F\\x2F todo"]) {
      const result = await runTool(ctx, "workspace_search", { query, regex: true });
      expect(result.json.matches, query).toEqual(["n.ts:1: // TODO: fix", "n.ts:2: // todo: later"]);
    }
    expect((await runTool(ctx, "workspace_search", { query: "function\\s+\\S+", regex: true })).json.total).toBe(2);
    // A capital the person typed still makes the search exact.
    expect((await runTool(ctx, "workspace_search", { query: "TODO\\S", regex: true })).json.matches).toEqual(["n.ts:1: // TODO: fix"]);
    expect((await runTool(ctx, "workspace_search", { query: "[A-Z]unction", regex: true })).json.matches).toEqual(["n.ts:3: Function x"]);
    expect((await runTool(ctx, "workspace_search", { query: "\\/\\/ TODO", regex: true })).json.matches).toEqual(["n.ts:1: // TODO: fix"]);
  });

  it("stops a runaway regex instead of hanging", async () => {
    const dir = makeTmpDir();
    writeFileSync(path.join(dir, "a.txt"), `${"a".repeat(40)}!\n`);
    const started = Date.now();
    const result = await runTool(contextFor(dir), "workspace_search", { query: "^(a+)+$", regex: true });
    expect(Date.now() - started).toBeLessThan(8_000);
    expect(result.ok).toBe(false);
    expect(String(result.json.error)).toMatch(/too long/i);
  }, 15_000);
});

describe("workspace editing tools", () => {
  it("replaces one exact match after a diff approval and shows the changed region", async () => {
    const dir = makeTmpDir();
    writeFileSync(path.join(dir, "app.ts"), "const a = 1;\nconst b = 2;\nconst c = 3;\n");
    const changes: RunFileChange[] = [];
    const ctx = contextFor(dir, { onFileChanged: (change) => changes.push(change) });
    const result = await runTool(ctx, "workspace_edit_file", { path: "app.ts", find: "const b = 2;", replace: "const b = 20;" });
    expect(result.ok).toBe(true);
    expect(readFileSync(path.join(dir, "app.ts"), "utf8")).toBe("const a = 1;\nconst b = 20;\nconst c = 3;\n");
    expect(ctx.prompts[0]).toMatchObject({
      toolName: "workspace_edit_file", label: "Edit app.ts", title: "Change 1 line in app.ts?", contentKind: "diff",
      grantKey: "workspace_files", risk: "write",
    });
    expect(ctx.prompts[0]!.fullContent).toContain("-const b = 2;");
    expect(ctx.prompts[0]!.fullContent).toContain("+const b = 20;");
    expect(String(result.json.content)).toContain("2| const b = 20;");
    expect(changes).toEqual([{ path: "app.ts", action: "edited", undoToken: expect.any(String) }]);
  });

  it("refuses ambiguous or missing matches with the details needed to retry", async () => {
    const dir = makeTmpDir();
    writeFileSync(path.join(dir, "a.txt"), "x = 1\ny = 2\nx = 1\n");
    const ctx = contextFor(dir);
    const twice = await runTool(ctx, "workspace_edit_file", { path: "a.txt", find: "x = 1", replace: "x = 3" });
    expect(twice.ok).toBe(false);
    expect(String(twice.json.error)).toMatch(/2 places.*lines 1, 3/);
    const none = await runTool(ctx, "workspace_edit_file", { path: "a.txt", find: "z = 9", replace: "z = 0" });
    expect(String(none.json.error)).toMatch(/not found/i);
    expect(ctx.prompts).toHaveLength(0);
    const all = await runTool(ctx, "workspace_edit_file", { path: "a.txt", find: "x = 1", replace: "x = 3", replaceAll: true });
    expect(all.ok).toBe(true);
    expect(readFileSync(path.join(dir, "a.txt"), "utf8")).toBe("x = 3\ny = 2\nx = 3\n");
  });

  it("accepts numbered lines copied from a read and tolerates indentation differences", async () => {
    const dir = makeTmpDir();
    writeFileSync(path.join(dir, "a.py"), "def f():\n    if x:\n        return 1\n    return 2\n");
    const ctx = contextFor(dir);
    const numbered = await runTool(ctx, "workspace_edit_file", { path: "a.py", find: "2|     if x:\n3|         return 1", replace: "    if y:\n        return 1" });
    expect(numbered.ok).toBe(true);
    expect(readFileSync(path.join(dir, "a.py"), "utf8")).toBe("def f():\n    if y:\n        return 1\n    return 2\n");
    const loose = await runTool(ctx, "workspace_edit_file", { path: "a.py", find: "if y:\n    return 1", replace: "if z:\n    return 9" });
    expect(loose.ok).toBe(true);
    expect(readFileSync(path.join(dir, "a.py"), "utf8")).toBe("def f():\n    if z:\n        return 9\n    return 2\n");
  });

  it.each([
    [
      "a new line typed without a number",
      "11| const v11 = 11;", "11| const v11 = 111;\nconst extra = 1;",
      "const v10 = 10;\nconst v11 = 111;\nconst extra = 1;\nconst v12 = 12;\n",
    ],
    [
      "an empty line between numbered lines",
      "14| const v14 = 14;\n15| const v15 = 15;", "14| const v14 = 140;\n\n15| const v15 = 150;",
      "const v13 = 13;\nconst v14 = 140;\n\nconst v15 = 150;\nconst v16 = 16;\n",
    ],
    [
      "padded numbers around a new line",
      " 9| const v9 = 9;\n10| const v10 = 10;", " 9| const v9 = 90;\n  const between = 1;\n10| const v10 = 100;",
      "const v8 = 8;\nconst v9 = 90;\n  const between = 1;\nconst v10 = 100;\nconst v11 = 11;\n",
    ],
    [
      "a numbered find that ends in a newline",
      "12| const v12 = 12;\n", "12| const v12 = 120;\n",
      "const v11 = 11;\nconst v12 = 120;\nconst v13 = 13;\n",
    ],
  ])("never writes read line numbers into the file: %s", async (_name, find, replace, expected) => {
    const dir = makeTmpDir();
    const file = path.join(dir, "v.ts");
    writeFileSync(file, Array.from({ length: 20 }, (_, i) => `const v${i + 1} = ${i + 1};\n`).join(""));
    const ctx = contextFor(dir);
    const result = await runTool(ctx, "workspace_edit_file", { path: "v.ts", find, replace });
    expect(result.json.error).toBeUndefined();
    expect(result.json.ok).toBe(true);
    const after = readFileSync(file, "utf8");
    expect(after).not.toMatch(/^\s*\d+\| /m);
    expect(after).toContain(expected);
    // The diff the user approves shows the same clean lines.
    expect(String(ctx.prompts[0]!.fullContent)).not.toMatch(/^\+\s*\d+\| /m);
  });

  it("keeps a typed line that starts with digits and a pipe when the find was copied from a read", async () => {
    const dir = makeTmpDir();
    const file = path.join(dir, "run.sh");
    writeFileSync(file, 'case "$1" in\n  1|2) echo low ;;\n  *) echo other ;;\nesac\n');
    const ctx = contextFor(dir);
    const result = await runTool(ctx, "workspace_edit_file", {
      path: "run.sh",
      find: "2|   1|2) echo low ;;\n3|   *) echo other ;;",
      replace: "  1|2) echo low ;;\n  3|4) echo mid ;;\n  *) echo other ;;",
    });
    expect(result.json.error).toBeUndefined();
    expect(readFileSync(file, "utf8")).toBe('case "$1" in\n  1|2) echo low ;;\n  3|4) echo mid ;;\n  *) echo other ;;\nesac\n');
    // A replacement copied from the read loses its number once, and the data after it stays.
    const data = path.join(dir, "people.txt");
    writeFileSync(data, "1|Alice|31\n2|Bob|40\n");
    const copied = await runTool(ctx, "workspace_edit_file", { path: "people.txt", find: "1| 1|Alice|31", replace: "1| 1|Alice|32" });
    expect(copied.json.error).toBeUndefined();
    expect(readFileSync(data, "utf8")).toBe("1|Alice|32\n2|Bob|40\n");
    // A find typed as "2|b" has no read shape, so its replacement still loses the number.
    const tight = path.join(dir, "t.txt");
    writeFileSync(tight, "a\nb\nc\n");
    const typed = await runTool(ctx, "workspace_edit_file", { path: "t.txt", find: "2|b", replace: "2|B" });
    expect(typed.json.error).toBeUndefined();
    expect(readFileSync(tight, "utf8")).toBe("a\nB\nc\n");
  });

  it.each([
    ["one line", "a\nb\nc\n", "2| b", "2|B", "a\nB\nc\n"],
    ["two lines", "a\nb\nc\nd\n", "2| b\n3| c", "2|B\n3|C", "a\nB\nC\nd\n"],
    ["a tab right after the pipe", "a\n\tb\nc\n", "2| \tb", "2|\tB", "a\n\tB\nc\n"],
    ["one line with the space and one without", "a\nb\nc\nd\n", "2| b\n3| c", "2| B\n3|C", "a\nB\nC\nd\n"],
    ["a find that ends in a newline", "a\nb\nc\n", "2| b\n", "2|B", "a\nB\nc\n"],
    ["padded numbers", "1\n2\n3\n4\n5\n6\n7\n8\nv9\nv10\n", " 9| v9\n10| v10", " 9|V9\n10|V10", "1\n2\n3\n4\n5\n6\n7\n8\nV9\nV10\n"],
  ])("drops a read number typed without its space when the find was copied from a read: %s", async (_name, before, find, replace, expected) => {
    const dir = makeTmpDir();
    const file = path.join(dir, "t.txt");
    writeFileSync(file, before);
    const ctx = contextFor(dir);
    const result = await runTool(ctx, "workspace_edit_file", { path: "t.txt", find, replace });
    expect(result.json.error).toBeUndefined();
    expect(readFileSync(file, "utf8")).toBe(expected);
    // The diff the user approves shows the same clean lines.
    expect(String(ctx.prompts[0]!.fullContent)).not.toMatch(/^\+\s*\d+\|/m);
  });

  it.each([
    ["the first find line is deleted", "a\n// old\nfoo()\nz\n", "2| // old\n3| foo()", "3|foo()", "a\nfoo()\nz\n"],
    ["a middle find line is deleted", "a\nb\n// old\nd\nz\n", "2| b\n3| // old\n4| d", "2|b\n4|d", "a\nb\nd\nz\n"],
    ["a blank first find line is deleted", "a\n\nb\nc\n", "2| \n3| b", "3|B", "a\nB\nc\n"],
    ["the numbers skip one", "a\nb\nc\nd\n", "2| b\n3| c", "2|B\n4|C", "a\nB\nC\nd\n"],
    // origin/main wrote the numbers in this one too.
    ["an empty line stands in for a numbered blank one", "a\nb\n\nd\ne\n", "2| b\n3| \n4| d", "2|B\n\n4|D", "a\nB\n\nD\ne\n"],
  ])("drops read numbers typed without their space when the replacement leaves out a find line: %s", async (_name, before, find, replace, expected) => {
    const dir = makeTmpDir();
    const file = path.join(dir, "t.txt");
    writeFileSync(file, before);
    const ctx = contextFor(dir);
    const result = await runTool(ctx, "workspace_edit_file", { path: "t.txt", find, replace });
    expect(result.json.error).toBeUndefined();
    expect(readFileSync(file, "utf8")).toBe(expected);
    expect(String(ctx.prompts[0]!.fullContent)).not.toMatch(/^\+\s*\d+\|/m);
  });

  it.each([
    ["a row whose id is its line number", "1|Alice|31\n2|Bob|40\n", "2| 2|Bob|40", "2|Bob|41", "1|Alice|31\n2|Bob|41\n"],
    ["a case arm on its own line number", "1|2) echo low ;;\n*) echo other ;;\n", "1| 1|2) echo low ;;", "1|2) echo LOW ;;", "1|2) echo LOW ;;\n*) echo other ;;\n"],
    ["an indented arm that starts with its line's number", 'case "$1" in\n  1|2) echo low ;;\n  *) echo other ;;\nesac\n', "3|   *) echo other ;;", "  3|4) echo mid ;;", 'case "$1" in\n  1|2) echo low ;;\n  3|4) echo mid ;;\nesac\n'],
  ])("keeps typed digits and a pipe when the find was copied from a read: %s", async (_name, before, find, replace, expected) => {
    const dir = makeTmpDir();
    const file = path.join(dir, "t.txt");
    writeFileSync(file, before);
    const ctx = contextFor(dir);
    const result = await runTool(ctx, "workspace_edit_file", { path: "t.txt", find, replace });
    expect(result.json.error).toBeUndefined();
    expect(readFileSync(file, "utf8")).toBe(expected);
  });

  it("keeps a typed line that starts with a tab and its own line number when the read padded its numbers", async () => {
    const dir = makeTmpDir();
    const file = path.join(dir, "run.sh");
    // 12 lines, so a read prints line 3 as " 3| " with one space of padding.
    const rest = Array.from({ length: 8 }, (_, i) => `echo ${i}\n`).join("");
    writeFileSync(file, `case "$1" in\n\t1|2) echo low ;;\n\t*) echo other ;;\nesac\n${rest}`);
    const ctx = contextFor(dir);
    const read = await runTool(ctx, "workspace_read_file", { path: "run.sh" });
    expect(String(read.json.content)).toContain(" 3| \t*) echo other ;;");
    const result = await runTool(ctx, "workspace_edit_file", { path: "run.sh", find: " 3| \t*) echo other ;;", replace: "\t3|4) echo mid ;;" });
    expect(result.json.error).toBeUndefined();
    expect(readFileSync(file, "utf8")).toBe(`case "$1" in\n\t1|2) echo low ;;\n\t3|4) echo mid ;;\nesac\n${rest}`);
  });

  it.each([
    ["one line", "foo\nnext\nlast\n", "1| foo\n", "1| bar", "bar\nnext\nlast\n"],
    ["two lines", "a\nb\nc\nd\n", "2| b\n3| c\n", "2| B\n3| C", "a\nB\nC\nd\n"],
    ["a replacement typed without a number", "foo\nnext\n", "1| foo\n", "bar", "bar\nnext\n"],
    ["CRLF endings", "one\r\ntwo\r\nthree\r\n", "2| two\n", "2| TWO", "one\r\nTWO\r\nthree\r\n"],
    ["an empty replacement deletes the line", "foo\nnext\nlast\n", "1| foo\n", "", "next\nlast\n"],
  ])("keeps the next line apart when a numbered find ends in a newline: %s", async (_name, before, find, replace, expected) => {
    const dir = makeTmpDir();
    const file = path.join(dir, "n.txt");
    writeFileSync(file, before);
    const ctx = contextFor(dir);
    const result = await runTool(ctx, "workspace_edit_file", { path: "n.txt", find, replace });
    expect(result.json.error).toBeUndefined();
    expect(readFileSync(file, "utf8")).toBe(expected);
  });

  it.each([
    ["the find ends on a blank line as a read prints it", "a\nb\n\nc\n", "2| b\n3| ", "2| b2", "a\nb2\nc\n"],
    ["the find ends on a trimmed blank line", "foo\n\nnext\n", "1| foo\n2|", "1| bar", "bar\nnext\n"],
    ["two new lines for a find that ends on a blank line", "foo\n\nnext\n", "1| foo\n2| ", "1| bar\n2| baz", "bar\nbaz\nnext\n"],
    ["the replacement ends on a numbered blank line", "foo\nnext\n", "1| foo\n", "1| bar\n2| ", "bar\n\nnext\n"],
  ])("adds or drops no blank line when a numbered find or replacement ends on one: %s", async (_name, before, find, replace, expected) => {
    const dir = makeTmpDir();
    const file = path.join(dir, "n.txt");
    writeFileSync(file, before);
    const ctx = contextFor(dir);
    const result = await runTool(ctx, "workspace_edit_file", { path: "n.txt", find, replace });
    expect(result.json.error).toBeUndefined();
    expect(readFileSync(file, "utf8")).toBe(expected);
  });

  it("joins no lines when the same blank-line edit is sent twice", async () => {
    const dir = makeTmpDir();
    const file = path.join(dir, "n.txt");
    writeFileSync(file, "a\nb\n\nc\n");
    const ctx = contextFor(dir);
    const edit = { path: "n.txt", find: "2| b\n3| ", replace: "2| b" };
    const first = await runTool(ctx, "workspace_edit_file", edit);
    expect(first.json.error).toBeUndefined();
    expect(readFileSync(file, "utf8")).toBe("a\nb\nc\n");
    // Line 3 is no longer blank, so the find no longer names lines of this file.
    const second = await runTool(ctx, "workspace_edit_file", edit);
    expect(String(second.json.error)).toMatch(/not found/i);
    expect(readFileSync(file, "utf8")).toBe("a\nb\nc\n");
    expect(ctx.prompts).toHaveLength(1);
  });

  it.each([
    ["a blank last line the file does not have", "a\nb\nc\n", "2| b\n3| ", "2| B"],
    ["the same with a trimmed number", "a\nb\nc\n", "2| b\n3|", "2| B"],
    ["a blank line after the file's last line", "a\nb\n", "2| b\n3| ", "2| B"],
    ["CRLF endings", "a\r\nb\r\nc\r\n", "2| b\n3| ", "2| B"],
    ["a blank first line the file does not have", "a\nb\nc\n", "2| \n3| b", "3| B"],
  ])("refuses a numbered find whose blank line is not blank in the file: %s", async (_name, before, find, replace) => {
    const dir = makeTmpDir();
    const file = path.join(dir, "n.txt");
    writeFileSync(file, before);
    const ctx = contextFor(dir);
    const result = await runTool(ctx, "workspace_edit_file", { path: "n.txt", find, replace });
    expect(String(result.json.error)).toMatch(/not found/i);
    expect(ctx.prompts).toHaveLength(0);
    expect(readFileSync(file, "utf8")).toBe(before);
  });

  it.each([
    ["the same text ends an earlier line", "b\nx\nb\n\nc\n", "3| b\n4| ", "3| B", "b\nx\nB\nc\n"],
    ["the same line three times", "b\nb\nb\n\nc\n", "2| b\n3| b\n4| ", "2| X", "b\nX\nc\n"],
    ["a blank line that holds spaces", "a\nb\n   \nc\n", "2| b\n3|", "2| B", "a\nB\nc\n"],
    ["trailing spaces the copy lost", "a\nb  \n\nc\n", "2| b\n3| ", "2| B", "a\nB\nc\n"],
    ["a tab the copy wrote as spaces", "a\n\tb\n\nc\n", "2|     b\n3| ", "2|     B", "a\n\tB\nc\n"],
    ["a blank first line that holds spaces", "a\n  \nb\nc\n", "2|\n3| b", "3| B", "a\nB\nc\n"],
  ])("takes the blank line a numbered find starts or ends on: %s", async (_name, before, find, replace, expected) => {
    const dir = makeTmpDir();
    const file = path.join(dir, "n.txt");
    writeFileSync(file, before);
    const ctx = contextFor(dir);
    const result = await runTool(ctx, "workspace_edit_file", { path: "n.txt", find, replace });
    expect(result.json.error).toBeUndefined();
    expect(readFileSync(file, "utf8")).toBe(expected);
  });

  const CSS = "a {\n  color: red;\n}\n\nb {\n  color: blue;\n}";
  const TWO_FUNCTIONS = "function a() {\n  if (x) {\n    y();\n  }\n}  \n\nfunction b() {\n  z();\n}\n\nmodule.exports = { a, b };\n";
  const NOTES = "# Notes\n\n- one\n- two  \n\nSee also:\n\n- three\n- two\n\nEnd\n- two\n";

  it.each([
    // The find numbers the file's last line, which has no final newline, so only an earlier line holds the text exactly.
    ["a closing brace on the last line of a file with no final newline", CSS, "7| }\n", "7| }\n8| \n9| c {\n10|   color: green;\n11| }\n", "3, 7"],
    ["a call on the last line of a file with no final newline", 'def main():\n    run()\n\nif __name__ == "__main__":\n    run()', "5|     run()\n", "5|     main()\n", "2, 5"],
    ["a line whose trailing spaces the copy lost", "x\nb  \ny\nb\n", "2| b\n", "2| B\n", "2, 4"],
    ["the last line after a blank line, with no final newline", "b\n\nb", "3| b\n", "3| B\n", "1, 3"],
    // The numbered line has trailing spaces the copy lost, so the blank line after it would pick another place.
    ["a closing brace before a blank line, twice", TWO_FUNCTIONS, "5| }\n6| ", "5| }\n6| \n7| function c() {}\n8| ", "4, 9"],
    ["a list item before a blank line and again at the end", NOTES, "4| - two\n5| ", "4| - TWO\n5| ", "9, 12"],
    ["a blank line the file does not have", "b  \n\nab\nb\n", "4| b\n5|", "", "3, 4"],
    ["a blank first line", "x\n\nbc\ny\nbd\n\n\tb\n", "6| \n7| b", "7| B", null],
    ["the text ends an earlier line and follows a later blank line", "ab\n\nb  \n\nb\n", "3| b\n4| ", "3| B", "1, 5"],
    // Two blocks alike, one blank line apart, and the find numbers a blank line at both ends.
    ["two rules that share a blank line", "intro  \n\n---  \n\n---  \n\nend\n", "4| \n5| ---\n6| ", "4| \n5| ***\n6| ", "2, 4"],
    ["two indented lines that share a blank line", "x\n\n\tend\n\n\tend\n\ny\n", "4| \n5|     end\n6| ", "4| \n5|     END\n6| ", "2, 4"],
  ])("refuses a numbered find that could only change a line it does not number: %s", async (_name, before, find, replace, lines) => {
    const dir = makeTmpDir();
    const file = path.join(dir, "n.txt");
    writeFileSync(file, before);
    const ctx = contextFor(dir);
    const result = await runTool(ctx, "workspace_edit_file", { path: "n.txt", find, replace });
    expect(String(result.json.error)).toContain(lines ? `matches 2 places (lines ${lines})` : "matches 2 places");
    expect(ctx.prompts).toHaveLength(0);
    expect(readFileSync(file, "utf8")).toBe(before);
  });

  it.each([
    ["two lines that end a file with no final newline", CSS, "6|   color: blue;\n7| }\n", "6|   color: navy;\n7| }\n", "a {\n  color: red;\n}\n\nb {\n  color: navy;\n}"],
    ["the last line of a file with no final newline", "a\nb\nc", "3| c\n", "3| C\n", "a\nb\nC"],
    ["an old line number on the only line with the text", "x\nq\nb\ny\n", "2| b\n", "2| B\n", "x\nq\nB\ny\n"],
    ["an old line number before a blank line", "q\na\nb\n\nc\n", "2| b\n3| ", "2| B", "q\na\nB\nc\n"],
    ["one rule between two blank lines", "x\n\n---  \n\ny\n", "2| \n3| ---\n4| ", "2| \n3| ***\n4| ", "x\n\n***\n\ny\n"],
  ])("still changes the one place a numbered find can mean: %s", async (_name, before, find, replace, expected) => {
    const dir = makeTmpDir();
    const file = path.join(dir, "n.txt");
    writeFileSync(file, before);
    const ctx = contextFor(dir);
    const result = await runTool(ctx, "workspace_edit_file", { path: "n.txt", find, replace });
    expect(result.json.error).toBeUndefined();
    expect(readFileSync(file, "utf8")).toBe(expected);
  });

  it.each([
    ["two rules with trailing spaces", "intro  \n\n---  \n\n---  \n\nend\n", "4| \n5| ---\n6| ", "4| \n5| ***\n6| ", "intro  \n\n***\n\n***\n\nend\n"],
    ["two rules copied exactly", "intro\n\n---\n\n---\n\nend\n", "4| \n5| ---\n6| ", "4| \n5| ***\n6| ", "intro\n\n***\n\n***\n\nend\n"],
    ["three rules in a row", "a\n\n---  \n\n---  \n\n---  \n\nb\n", "2| \n3| ---\n4| ", "2| \n3| ***\n4| ", "a\n\n***\n\n***\n\n***\n\nb\n"],
    ["a shared blank line that holds spaces", "intro\n\n---  \n  \n---  \n\nend\n", "4| \n5| ---\n6| ", "4| \n5| ***\n6| ", "intro\n\n***\n\n***\n\nend\n"],
    ["two indented lines", "x\n\n\tend\n\n\tend\n\ny\n", "4| \n5|     end\n6| ", "4| \n5|     END\n6| ", "x\n\n\tEND\n\n\tEND\n\ny\n"],
    ["a replacement that drops the blank lines, with trailing spaces", "intro  \n\n---  \n\n---  \n\nend\n", "4| \n5| ---\n6| ", "5| ***", "intro  \n***\n***\nend\n"],
    ["a replacement that drops the blank lines, copied exactly", "intro\n\n---\n\n---\n\nend\n", "4| \n5| ---\n6| ", "5| ***", "intro\n***\n***\nend\n"],
  ])("changes every place when places share a blank line and every place is asked for: %s", async (_name, before, find, replace, expected) => {
    const dir = makeTmpDir();
    const file = path.join(dir, "n.txt");
    writeFileSync(file, before);
    const ctx = contextFor(dir);
    const result = await runTool(ctx, "workspace_edit_file", { path: "n.txt", find, replace, replaceAll: true });
    expect(result.json.error).toBeUndefined();
    expect(readFileSync(file, "utf8")).toBe(expected);
  });

  it.each([
    ["three lines alike after a blank line that holds spaces", "b\n  \nb  \nb\nb\n", "2| \n3| b\n4| b", "2| \n4| b", "b\n\nb\nb\n"],
    [
      "a function after a blank line that holds spaces",
      "function a() {\n  x();\n}\n    \nfunction b() {  \n  y();\n}\n",
      "4| \n5| function b() {\n6|   y();",
      "4| \n5| function c() {\n6|   y();",
      "function a() {\n  x();\n}\n\nfunction c() {\n  y();\n}\n",
    ],
    ["an indented line after a blank line that holds a tab", "a\n\t\n  b\nc\n", "2|\n3| b", "3| B", "a\n  B\nc\n"],
  ])("indents the replacement like the first line with text, not like a blank first line: %s", async (_name, before, find, replace, expected) => {
    const dir = makeTmpDir();
    const file = path.join(dir, "n.txt");
    writeFileSync(file, before);
    const ctx = contextFor(dir);
    const result = await runTool(ctx, "workspace_edit_file", { path: "n.txt", find, replace });
    expect(result.json.error).toBeUndefined();
    expect(readFileSync(file, "utf8")).toBe(expected);
  });

  it("refuses to write a file where the path names a folder", async () => {
    const dir = makeTmpDir();
    const ctx = contextFor(dir);
    for (const rel of ["assets/", "src/components/ ", "assets//"]) {
      const refused = await runTool(ctx, "workspace_write_file", { path: rel, content: "" });
      expect(refused.json.ok, rel).toBe(false);
      expect(String(refused.json.error), rel).toMatch(/names a folder/);
    }
    expect(ctx.prompts).toHaveLength(0);
    expect(existsSync(path.join(dir, "assets"))).toBe(false);
    const written = await runTool(ctx, "workspace_write_file", { path: "assets/logo.svg", content: "<svg/>\n" });
    expect(written.json).toMatchObject({ ok: true, path: "assets/logo.svg", created: true });
  });

  it("keeps CRLF endings and a missing final newline", async () => {
    const dir = makeTmpDir();
    writeFileSync(path.join(dir, "w.txt"), "one\r\ntwo\r\nthree");
    const ctx = contextFor(dir);
    expect((await runTool(ctx, "workspace_edit_file", { path: "w.txt", find: "two\nthree", replace: "TWO\n2b\nthree" })).ok).toBe(true);
    expect(readFileSync(path.join(dir, "w.txt"), "utf8")).toBe("one\r\nTWO\r\n2b\r\nthree");
  });

  it("refuses redaction markers and matches on lines with hidden secrets", async () => {
    const dir = makeTmpDir();
    const original = `A=1\nAPI_KEY=${"z9".repeat(10)}\nB=2\n`;
    writeFileSync(path.join(dir, ".env"), original);
    const ctx = contextFor(dir);
    const marker = await runTool(ctx, "workspace_edit_file", { path: ".env", find: "API_KEY=[REDACTED:env_secret]", replace: "API_KEY=x" });
    expect(String(marker.json.error)).toMatch(/REDACTED/);
    const touching = await runTool(ctx, "workspace_edit_file", { path: ".env", find: "A=1\nAPI_KEY", replace: "A=2\nAPI_KEY" });
    expect(String(touching.json.error)).toMatch(/hidden secret/i);
    const around = await runTool(ctx, "workspace_edit_file", { path: ".env", find: "B=2", replace: "B=3" });
    expect(around.ok).toBe(true);
    expect(readFileSync(path.join(dir, ".env"), "utf8")).toBe(original.replace("B=2", "B=3"));
    expect(ctx.prompts.at(-1)!.fullContent).not.toContain("z9z9");
  });

  it("does not apply an approved edit over a file that changed meanwhile", async () => {
    const dir = makeTmpDir();
    const file = path.join(dir, "a.txt");
    writeFileSync(file, "old\n");
    const ctx = contextFor(dir, {
      requestApproval: async () => { writeFileSync(file, "someone else\nold\n"); return "allow"; },
    });
    const result = await runTool(ctx, "workspace_edit_file", { path: "a.txt", find: "old", replace: "new" });
    expect(result.ok).toBe(false);
    expect(readFileSync(file, "utf8")).toBe("someone else\nold\n");
  });

  it("shows a diff for a write over an existing file and the content for a new one", async () => {
    const dir = makeTmpDir();
    writeFileSync(path.join(dir, "a.txt"), "one\ntwo\n");
    const changes: RunFileChange[] = [];
    const ctx = contextFor(dir, { onFileChanged: (change) => changes.push(change) });
    expect((await runTool(ctx, "workspace_write_file", { path: "a.txt", content: "one\n2\n3\n" })).ok).toBe(true);
    expect(ctx.prompts[0]).toMatchObject({ contentKind: "diff", title: "Change 2 lines in a.txt?", grantKey: "workspace_files" });
    expect(ctx.prompts[0]!.fullContent).toContain("-two");
    expect((await runTool(ctx, "workspace_write_file", { path: "b.txt", content: "new\n" })).ok).toBe(true);
    expect(ctx.prompts[1]).toMatchObject({ contentKind: "file", title: "Create b.txt?", fullContent: "new\n", grantKey: "workspace_files" });
    expect(changes.map((change) => [change.path, change.action])).toEqual([["a.txt", "edited"], ["b.txt", "created"]]);
  });

  it("lets one allow-for-this-chat cover writes and edits through a shared grant key", () => {
    expect(approvalGrantKey({ toolName: "workspace_edit_file", grantKey: "workspace_files" })).toBe("workspace_files");
    expect(approvalGrantKey({ toolName: "remember" })).toBe("remember");
    expect(isOneTimeApproval({ toolName: "workspace_edit_file" })).toBe(false);
  });
});

describe("long results and context hooks", () => {
  const manyDevices = Array.from({ length: 50 }, (_, i) => ({
    id: `device-${i}`, name: `Test phone number ${i} ${"with a long name ".repeat(4)}`, platform: "ios", state: "shutdown",
  }));
  const bridge = { listDevices: async () => manyDevices } as unknown as IDeviceBridgeController;

  it("keeps a long result for read_output when the chat can read it, and caps it otherwise", async () => {
    const dir = makeTmpDir();
    const store = new OutputStore();
    const ctx = contextFor(dir, { outputStore: store, conversationId: "conv", deviceBridge: bridge });
    ctx.caps.deviceBridgeAvailable = true;
    const spilled = await runTool(ctx, "device_list", {});
    expect(spilled.ok).toBe(true);
    expect(spilled.json).toMatchObject({ ok: true, spilled: true, outputId: expect.stringMatching(/^out_/) });
    expect(spilled.content.length).toBeLessThan(5_000);
    expect(String(spilled.json.head)).toContain("device-0");
    expect(String(spilled.json.tail)).toContain("device-49");
    const read = await runTool(ctx, "read_output", { id: spilled.json.outputId as string, maxLines: 400 });
    expect(String(read.json.content)).toContain("device-25");

    const chatOnly = contextFor(null, { outputStore: store, conversationId: "conv", deviceBridge: bridge });
    chatOnly.caps.deviceBridgeAvailable = true;
    const capped = await runTool(chatOnly, "device_list", {});
    expect(capped.json.spilled).toBeUndefined();
    expect(capped.json.devices).toHaveLength(50);
  });

  it("marks the new reading tools as read-only for helpers", () => {
    expect(READ_ONLY_TOOL_NAMES.has("workspace_search")).toBe(true);
    expect(READ_ONLY_TOOL_NAMES.has("read_output")).toBe(true);
    expect(READ_ONLY_TOOL_NAMES.has("workspace_edit_file")).toBe(false);
  });

  function memoryStore() {
    const entries: MemoryEntry[] = [];
    return {
      entries,
      store: {
        list: () => entries,
        add: (category: MemoryCategory, content: string) => {
          const entry = { id: `m${entries.length + 1}`, category, content, createdAt: 1, updatedAt: 1 } as MemoryEntry;
          entries.push(entry);
          return entry;
        },
        update: () => undefined,
        remove: () => undefined,
      },
    };
  }

  it("saves a memory at once when the chat does not need a card, and still reports it", async () => {
    const { entries, store } = memoryStore();
    const updates: string[] = [];
    const ctx = contextFor(null, {
      memory: store, memoryWritesNeedApproval: () => false, onMemoryUpdated: (event) => updates.push(event.action),
    }, "deny");
    ctx.caps.memoryAvailable = true;
    const saved = await runTool(ctx, "remember", { action: "add", category: "preferences", content: "Prefers short answers" });
    expect(saved.ok).toBe(true);
    expect(ctx.prompts).toHaveLength(0);
    expect(entries.map((entry) => entry.content)).toEqual(["Prefers short answers"]);
    expect(updates).toEqual(["add"]);
    expect(saved.content).not.toMatch(/next chat/i);

    const asking = contextFor(null, { memory: store, memoryWritesNeedApproval: () => true }, "deny");
    asking.caps.memoryAvailable = true;
    const refused = await runTool(asking, "remember", { action: "add", category: "notes", content: "Has a cat named Miso" });
    expect(refused.json.denied).toBe(true);
    expect(asking.prompts).toHaveLength(1);
  });

  it("lists recent chats in this folder when past-chat search has no query", async () => {
    let accessed = 0;
    const ctx = contextFor(null, {
      onPastChatsAccessed: () => { accessed++; },
      listRecentChatsHere: (limit) => Array.from({ length: Math.min(limit, 20) }, (_, i) => ({
        conversationId: `c${i}`, title: `Chat ${i}`, updatedAt: Date.UTC(2026, 10, 1 + i), preview: i === 0 ? `key ${FAKE_KEY}` : `preview ${i}`,
      })),
    }, "deny");
    ctx.caps.pastChatsAvailable = true;
    const recent = await runTool(ctx, "search_past_chats", {});
    expect(recent.ok).toBe(true);
    const chats = recent.json.recentChats as Array<{ conversationId: string; title: string; updated: string; preview: string }>;
    expect(chats).toHaveLength(8);
    expect(chats[0]).toMatchObject({ conversationId: "c0", title: "Chat 0", updated: "2026-11-01" });
    expect(recent.content).not.toContain(FAKE_KEY);
    expect(ctx.prompts).toHaveLength(0);
    expect(accessed).toBe(1);

    const tainted = contextFor(null, { pastChatsRequireApproval: () => true, listRecentChatsHere: () => [] }, "deny");
    tainted.caps.pastChatsAvailable = true;
    expect((await runTool(tainted, "search_past_chats", {})).json.denied).toBe(true);

    const none = contextFor(null, { searchPastChats: () => [] });
    none.caps.pastChatsAvailable = true;
    expect(String((await runTool(none, "search_past_chats", {})).json.error)).toMatch(/query is required/);
  });
});

describe("tool result cap", () => {
  it("keeps the start and the end of an oversized result as valid JSON", () => {
    const capped = capToolResult(JSON.stringify({ ok: true, text: `HEAD${"é".repeat(50_000)}TAIL` }));
    expect(Buffer.byteLength(capped)).toBeLessThanOrEqual(16 * 1024);
    const parsed = JSON.parse(capped) as { truncated: boolean; head: string; tail: string; originalBytes: number };
    expect(parsed.truncated).toBe(true);
    expect(parsed.head).toContain("HEAD");
    expect(parsed.tail).toContain("TAIL");
    const small = capToolResult(JSON.stringify({ text: "q".repeat(5_000) }), 512);
    expect(Buffer.byteLength(small)).toBeLessThanOrEqual(512);
    expect(JSON.parse(small).truncated).toBe(true);
  });

  it.each([
    ["long lines", `needle ${"a".repeat(220)}`],
    ["long lines of quotes and backslashes", `needle ${"\"\\".repeat(110)}`],
    ["long lines of non-ASCII text", `needle ${"é漢".repeat(110)}`],
  ])("keeps a search with many results a normal match list: %s", async (_name, line) => {
    const dir = makeTmpDir();
    writeFiles(dir, { "many.txt": `${Array.from({ length: 150 }, () => line).join("\n")}\n` });
    const result = await runTool(contextFor(dir), "workspace_search", { query: "needle", maxResults: 150 });
    expect(Buffer.byteLength(result.content)).toBeLessThanOrEqual(16 * 1024);
    expect(result.json.truncated).toBeUndefined();
    const matches = result.json.matches as string[];
    expect(Array.isArray(matches)).toBe(true);
    expect(result.json.total).toBe(150);
    expect(matches.length).toBeGreaterThan(10);
    // The matches shown are the first ones, in order, and the rest are counted.
    expect(matches.map((match) => match.split(":")[1])).toEqual(matches.map((_, index) => String(index + 1)));
    expect(result.json.more).toBe(150 - matches.length);
    expect(result.json.more).toBeGreaterThan(0);
    expect(String(result.json.note)).toContain(`${150 - matches.length} more matches are not shown.`);
  });
});

/* ------------------------------------------------------------------------ */
/* Surfaces                                                                 */
/* ------------------------------------------------------------------------ */

const ALL_CAPS: AgentCapabilities = {
  imageAvailable: true, webAccessEnabled: true, workspacePath: "/tmp/project", localComputerAvailable: true, browserPreviewAvailable: true,
  deviceBridgeAvailable: true, subagentsAvailable: true, memoryAvailable: true, pastChatsAvailable: true,
  workflowsAvailable: true, planAvailable: true, clarifyAvailable: true,
};
/** The plain desktop chat of the token budget: image, web, browser and device on, memory on, no workflows. */
const DESKTOP_CHAT_CAPS: AgentCapabilities = { ...ALL_CAPS, workspacePath: null, workflowsAvailable: false };
const BROWSER_TOOLS = ["browser_open", "browser_snapshot", "browser_click", "browser_type", "browser_evaluate", "browser_resize"];
const DEVICE_TOOLS = ["device_list", "device_boot", "device_screenshot", "device_open_url", "device_tap", "device_input_text", "device_shutdown"];
const WORKSPACE_TOOLS = [
  "workspace_list_files", "workspace_read_file", "workspace_search", "workspace_edit_file", "workspace_write_file",
  "workspace_run_command", "read_output",
];
const ALL_GROUP_SETS: ToolGroup[][] = [[], ["browser"], ["device"], ["research"], ["computer"], ["browser", "device", "research", "computer"]];
const ALL_STATES: SurfaceState[] = (["chat", "make", "project"] as const).flatMap((surface) => ALL_GROUP_SETS.map((groups) => ({ surface, groups })));

function surfaceFor(input: Partial<Parameters<typeof decideSurfaceState>[0]> = {}): SurfaceState {
  return decideSurfaceState({
    previous: null, hasWorkspace: false, intent: "chat", content: "hello", previousAssistantHadCode: false, ...input,
  });
}

function schemaTokens(tools: unknown): number {
  return Math.ceil(JSON.stringify(tools).length / 3.5);
}

/** The tools the lead sends for one surface: this module's definitions plus the orchestrator ones it allows. */
function toolsFor(caps: AgentCapabilities, state: SurfaceState) {
  const names = toolNamesForSurface(caps, state);
  return [...buildToolDefinitions(caps, state), ...buildOrchestratorToolDefinitions().filter((tool) => names.has(tool.function.name))];
}

describe("surfaces: deciding the surface", () => {
  it("is a project whenever a folder is linked, whatever the message", () => {
    for (const intent of ["chat", "coding", "image", "reasoning"] as const) {
      expect(surfaceFor({ hasWorkspace: true, intent }).surface).toBe("project");
    }
    expect(surfaceFor({ hasWorkspace: true, previous: { surface: "chat", groups: [] } }).surface).toBe("project");
  });

  it("is make for coding, for a thread that was already make, and after an answer with code", () => {
    expect(surfaceFor({ intent: "coding" }).surface).toBe("make");
    expect(surfaceFor({ previous: { surface: "make", groups: [] } }).surface).toBe("make");
    expect(surfaceFor({ previousAssistantHadCode: true }).surface).toBe("make");
  });

  it("is chat otherwise, and never moves down from make to chat", () => {
    expect(surfaceFor()).toEqual({ surface: "chat", groups: [] });
    expect(surfaceFor({ intent: "writing" }).surface).toBe("chat");
    expect(surfaceFor({ previous: { surface: "chat", groups: [] }, intent: "image" }).surface).toBe("chat");
    expect(surfaceFor({ previous: { surface: "make", groups: [] }, intent: "chat", content: "thanks!" }).surface).toBe("make");
  });

  it("falls back from project to make when the folder is unlinked", () => {
    expect(surfaceFor({ previous: { surface: "project", groups: [] }, hasWorkspace: false }).surface).toBe("make");
  });

  it("turns on groups from client hints and ignores unknown hints", () => {
    expect(surfaceFor({ hints: ["browser"] }).groups).toEqual(["browser"]);
    expect(surfaceFor({ hints: ["device"] }).groups).toEqual(["device"]);
    expect(surfaceFor({ hints: ["research", "files", "BROWSER", ""] }).groups).toEqual([]);
  });

  it("keeps groups for the rest of the thread, in a fixed order", () => {
    const first = surfaceFor({ content: "compare these three libraries" });
    expect(first.groups).toEqual(["research"]);
    const second = surfaceFor({ previous: first, hints: ["device"], content: "ok" });
    expect(second.groups).toEqual(["device", "research"]);
    const third = surfaceFor({ previous: second, content: "open localhost:3000" });
    expect(third.groups).toEqual(["browser", "device", "research"]);
    expect(surfaceFor({ previous: { surface: "chat", groups: ["research", "research", "browser"] } }).groups).toEqual(["browser", "research"]);
  });

  it("turns on the browser group from text about the preview, the browser, localhost or clicking", () => {
    for (const content of [
      "open localhost:3000", "check http://127.0.0.1:5173 for me", "does it look right in the browser?", "open it in the browser",
      "check the live preview", "the preview pane is blank", "click the Save button and see what happens", "click the login link",
    ]) {
      expect(surfaceFor({ content }).groups, content).toContain("browser");
    }
    for (const content of [
      "what is the best web browser for privacy?", "I was browsing recipes", "can you preview the plot of the book?",
      "my local host family is lovely", "click here to subscribe is a bad call to action",
    ]) {
      expect(surfaceFor({ content }).groups, content).not.toContain("browser");
    }
  });

  it("turns on the device group from text about simulators, emulators and phone apps", () => {
    for (const content of [
      "run it on the iOS simulator", "boot an Android emulator", "test my iPhone app", "does the android app crash?",
      "open the simulator", "check it on the ipad app",
    ]) {
      expect(surfaceFor({ content }).groups, content).toContain("device");
    }
    for (const content of ["my iPhone battery drains fast", "which android phone should I buy?", "is the app store down?"]) {
      expect(surfaceFor({ content }).groups, content).not.toContain("device");
    }
  });

  it("turns on the research group from research words or a reasoning intent", () => {
    for (const content of [
      "research the best vector databases", "compare Postgres and MySQL for this", "can you investigate why it is slow?",
      "look into the new API", "check several sources", "a deep dive on CRDTs", "give me a comparison of the plans",
      "use multiple sources please",
    ]) {
      expect(surfaceFor({ content }).groups, content).toContain("research");
    }
    expect(surfaceFor({ intent: "reasoning" }).groups).toEqual(["research"]);
    for (const content of ["hello there", "write a poem about the sea", "the researcher was late", "look at this"]) {
      expect(surfaceFor({ content }).groups, content).not.toContain("research");
    }
  });
});

describe("surfaces: tools per surface", () => {
  const names = (caps: AgentCapabilities, state: SurfaceState) => [...toolNamesForSurface(caps, state)].sort();

  it("gives plain chat only the light tools", () => {
    expect(names(ALL_CAPS, { surface: "chat", groups: [] })).toEqual(
      ["ask_user", "generate_image", "load_workflow", "remember", "search_past_chats", "web_fetch", "web_search"],
    );
  });

  it("gives make the page tools and the browser, but no folder tools", () => {
    const make = toolNamesForSurface(ALL_CAPS, { surface: "make", groups: [] });
    for (const name of ["generate_image", "verify_html", "web_search", "update_plan", ...BROWSER_TOOLS]) expect(make.has(name), name).toBe(true);
    for (const name of [...WORKSPACE_TOOLS, ...DEVICE_TOOLS, "delegate_subagent", "run_agent_swarm"]) expect(make.has(name), name).toBe(false);
  });

  it("gives a project the folder tools and one helper, but no image or page tools", () => {
    const project = toolNamesForSurface(ALL_CAPS, { surface: "project", groups: [] });
    for (const name of [...WORKSPACE_TOOLS, "web_search", "web_fetch", "update_plan", "delegate_subagent", "remember", "ask_user"]) {
      expect(project.has(name), name).toBe(true);
    }
    for (const name of ["generate_image", "verify_html", "run_agent_swarm", ...BROWSER_TOOLS, ...DEVICE_TOOLS]) {
      expect(project.has(name), name).toBe(false);
    }
  });

  it("adds each group's tools on any surface", () => {
    for (const surface of ["chat", "make", "project"] as const) {
      const all = toolNamesForSurface(ALL_CAPS, { surface, groups: ["browser", "device", "research"] });
      for (const name of [...BROWSER_TOOLS, ...DEVICE_TOOLS, "update_plan", "delegate_subagent", "run_agent_swarm"]) {
        expect(all.has(name), `${surface} ${name}`).toBe(true);
      }
    }
    const research = toolNamesForSurface(ALL_CAPS, { surface: "chat", groups: ["research"] });
    expect(["update_plan", "delegate_subagent", "run_agent_swarm"].every((name) => research.has(name))).toBe(true);
    expect(toolNamesForSurface(ALL_CAPS, { surface: "chat", groups: ["device"] }).has("device_tap")).toBe(true);
  });

  it("never offers a tool whose capability is off", () => {
    const none: AgentCapabilities = { imageAvailable: false, webAccessEnabled: false, workspacePath: null };
    for (const state of ALL_STATES) expect(names(none, state), JSON.stringify(state)).toEqual(state.surface === "make" ? ["verify_html"] : []);
    const project = toolNamesForSurface({ ...ALL_CAPS, workspacePath: null }, { surface: "project", groups: [] });
    for (const name of WORKSPACE_TOOLS) expect(project.has(name), name).toBe(false);
    expect(toolNamesForSurface({ ...ALL_CAPS, workflowsAvailable: false }, { surface: "chat", groups: [] }).has("load_workflow")).toBe(false);
    expect(toolNamesForSurface({ ...ALL_CAPS, subagentsAvailable: false }, { surface: "project", groups: ["research"] }).has("delegate_subagent")).toBe(false);
  });

  it("builds exactly the surface's tools, and every tool is reachable from some surface", () => {
    const orchestrator = new Set(buildOrchestratorToolDefinitions().map((tool) => tool.function.name));
    const reachable = new Set<string>();
    for (const state of ALL_STATES) {
      const allowed = toolNamesForSurface(ALL_CAPS, state);
      allowed.forEach((name) => reachable.add(name));
      const built = buildToolDefinitions(ALL_CAPS, state).map((tool) => tool.function.name).sort();
      expect(built, JSON.stringify(state)).toEqual([...allowed].filter((name) => !orchestrator.has(name)).sort());
    }
    for (const tool of [...buildToolDefinitions(ALL_CAPS), ...buildOrchestratorToolDefinitions()]) {
      expect(reachable.has(tool.function.name), tool.function.name).toBe(true);
    }
  });

  it("still builds every tool when no surface is given", () => {
    const all = buildToolDefinitions(ALL_CAPS).map((tool) => tool.function.name);
    for (const name of ["generate_image", "verify_html", ...WORKSPACE_TOOLS, ...BROWSER_TOOLS, ...DEVICE_TOOLS, "update_plan", "load_workflow"]) {
      expect(all, name).toContain(name);
    }
    expect(new Set(all).size).toBe(all.length);
    // Read-only subagents filter the same list.
    expect(all.filter((name) => READ_ONLY_TOOL_NAMES.has(name))).toEqual(
      expect.arrayContaining(["workspace_list_files", "workspace_read_file", "workspace_search", "read_output"]),
    );
  });

  it("describes the new coding tool parameters", () => {
    const schema = (name: string) => buildToolDefinitions(ALL_CAPS).find((tool) => tool.function.name === name)!.function.parameters as {
      properties: Record<string, unknown>; required?: string[];
    };
    expect(Object.keys(schema("workspace_list_files").properties).sort()).toEqual(["depth", "path"]);
    expect(Object.keys(schema("workspace_read_file").properties).sort()).toEqual(["maxLines", "path", "startLine"]);
    expect(schema("workspace_read_file").required).toEqual(["path"]);
    expect(Object.keys(schema("workspace_search").properties).sort()).toEqual(["maxResults", "path", "query", "regex"]);
    expect(schema("workspace_search").required).toEqual(["query"]);
    expect(Object.keys(schema("workspace_edit_file").properties).sort()).toEqual(["find", "path", "replace", "replaceAll"]);
    expect(schema("workspace_edit_file").required).toEqual(["path", "find", "replace"]);
    expect(Object.keys(schema("workspace_run_command").properties).sort()).toEqual(["command", "purpose", "timeoutSeconds"]);
    expect(Object.keys(schema("read_output").properties).sort()).toEqual(["id", "maxLines", "startLine"]);
    expect(schema("read_output").required).toEqual(["id"]);
  });
});

describe("surfaces: guidance", () => {
  const toolNames = [...buildToolDefinitions(ALL_CAPS), ...buildOrchestratorToolDefinitions()].map((tool) => tool.function.name);
  const mentions = (guidance: string, name: string) =>
    name.includes("_") ? new RegExp(`\\b${name}\\b`).test(guidance) : guidance.includes(`\`${name}\``);

  it("mentions only the tools the surface offers", () => {
    for (const caps of [ALL_CAPS, DESKTOP_CHAT_CAPS]) {
      for (const state of ALL_STATES) {
        const guidance = buildCapabilityGuidance(caps, state);
        const allowed = toolNamesForSurface(caps, state);
        for (const name of toolNames) {
          if (mentions(guidance, name)) expect(allowed.has(name), `${JSON.stringify(state)} mentions ${name}`).toBe(true);
        }
      }
    }
  });

  it("tells chat and make about local files and folders, and tells a project how to work", () => {
    for (const surface of ["chat", "make"] as const) {
      const desktopGuidance = buildCapabilityGuidance(DESKTOP_CHAT_CAPS, { surface, groups: [] });
      expect(desktopGuidance).toMatch(/connect a folder/i);
      expect(desktopGuidance).toMatch(/unrelated connections/i);
      expect(desktopGuidance).toMatch(/one question/i);
      const unprivilegedGuidance = buildCapabilityGuidance({ ...DESKTOP_CHAT_CAPS, localComputerAvailable: false }, { surface, groups: [] });
      expect(unprivilegedGuidance).toMatch(/link a folder/i);
      expect(unprivilegedGuidance).toMatch(/unrelated connections/i);
    }
    const project = buildCapabilityGuidance(ALL_CAPS, { surface: "project", groups: [] });
    expect(project).not.toMatch(/link a folder/i);
    for (const name of ["workspace_search", "workspace_edit_file", "workspace_run_command"]) expect(project).toContain(name);
    expect(buildCapabilityGuidance(ALL_CAPS)).toContain("workspace_edit_file");
  });

  it("keeps the old guidance when no surface is given", () => {
    const guidance = buildCapabilityGuidance(ALL_CAPS);
    for (const name of ["generate_image", "verify_html", "web_search", "workspace_read_file", "browser_open", "device_list", "`remember`", "delegate_subagent"]) {
      expect(guidance, name).toContain(name);
    }
    expect(guidance).not.toMatch(/link a folder/i);
    expect(guidance).not.toMatch(/next chat/i);
  });

  it("uses no em dashes in any schema or guidance", () => {
    expect(JSON.stringify(buildToolDefinitions(ALL_CAPS))).not.toContain("\u2014");
    expect(buildCapabilityGuidance(ALL_CAPS)).not.toContain("\u2014");
    for (const state of ALL_STATES) expect(buildCapabilityGuidance(ALL_CAPS, state)).not.toContain("\u2014");
  });
});

describe("surfaces: token budget", () => {
  it("keeps plain desktop chat at most 1,100 schema tokens", () => {
    const state = surfaceFor();
    expect(state).toEqual({ surface: "chat", groups: [] });
    expect(schemaTokens(toolsFor(DESKTOP_CHAT_CAPS, state))).toBeLessThanOrEqual(1_100);
  });

  it("keeps the project surface at most 1,800 schema tokens", () => {
    const caps = { ...DESKTOP_CHAT_CAPS, workspacePath: "/tmp/project" };
    const state = surfaceFor({ hasWorkspace: true, intent: "coding", content: "fix the failing test" });
    expect(state).toEqual({ surface: "project", groups: [] });
    expect(schemaTokens(toolsFor(caps, state))).toBeLessThanOrEqual(1_800);
    // Saved workflows add load_workflow and must still fit.
    expect(schemaTokens(toolsFor({ ...caps, workflowsAvailable: true }, state))).toBeLessThanOrEqual(1_800);
  });
});

/* ------------------------------------------------------------------------ */
/* Tool arguments and labels                                                */
/* ------------------------------------------------------------------------ */

describe("lenient tool arguments", () => {
  it("accepts arguments wrapped in a code fence or with trailing commas", async () => {
    const dir = makeTmpDir();
    writeFiles(dir, { "a.txt": "one\ntwo\n" });
    const ctx = contextFor(dir);
    for (const raw of [
      '```json\n{"path": "a.txt"}\n```', '{"path": "a.txt",}', '```\n{"path": "a.txt", "maxLines": 5,}\n```', '"{\\"path\\": \\"a.txt\\"}"',
    ]) {
      const result = await runTool(ctx, "workspace_read_file", raw);
      expect(result.json.ok, raw).toBe(true);
      expect(result.json.content, raw).toContain("1| one");
    }
  });

  it("keeps commas and brackets that sit inside strings", () => {
    expect(describeToolCall(call("workspace_search", '{"query": "a,}",}'))).toMatchObject({ label: 'Searching for "a,}"' });
    expect(describeToolCall(call("workspace_search", '{"query": "x\\",]",}'))).toMatchObject({ label: 'Searching for "x",]"' });
  });

  it("lists the tool's parameters when the arguments cannot be read", async () => {
    const ctx = contextFor(makeTmpDir());
    for (const raw of ["{path: a.txt}", "[1, 2]", "5", "null", "```\nnot json\n```"]) {
      const result = await runTool(ctx, "workspace_read_file", raw);
      expect(result.ok, raw).toBe(false);
      const error = String(result.json.error);
      expect(error, raw).toMatch(/workspace_read_file takes/);
      for (const name of ["path", "startLine", "maxLines"]) expect(error, raw).toContain(name);
    }
  });

  it("names a missing required field and lists the parameters", async () => {
    const dir = makeTmpDir();
    writeFiles(dir, { "a.txt": "one\n" });
    const ctx = contextFor(dir);
    const result = await runTool(ctx, "workspace_edit_file", { path: "a.txt", replace: "two" });
    expect(result.ok).toBe(false);
    expect(String(result.json.error)).toMatch(/Missing: find\./);
    expect(String(result.json.error)).toMatch(
      /workspace_edit_file takes: path \(string, required\), find \(string, required\), replace \(string, required\), replaceAll \(boolean\)\./,
    );
    expect(ctx.prompts).toHaveLength(0);
    // Present but empty values still reach the tool's own checks and messages.
    expect(String((await runTool(ctx, "workspace_edit_file", { path: "a.txt", find: "", replace: "x" })).json.error)).toMatch(/find is required/);
  });

  it("accepts true, false and numbers sent as text where the tool expects a boolean or a number", async () => {
    const dir = makeTmpDir();
    writeFiles(dir, {
      "a.txt": "x\nx\n",
      "long.txt": Array.from({ length: 300 }, (_, i) => `line ${i + 1}\n`).join(""),
      "n.ts": "// TODO: fix\n// todo: later\n",
    });
    const ctx = contextFor(dir);
    const edited = await runTool(ctx, "workspace_edit_file", { path: "a.txt", find: "x", replace: "y", replaceAll: "true" });
    expect(edited.json.error).toBeUndefined();
    expect(edited.json.ok).toBe(true);
    expect(readFileSync(path.join(dir, "a.txt"), "utf8")).toBe("y\ny\n");
    const ranged = await runTool(ctx, "workspace_read_file", { path: "long.txt", startLine: "120", maxLines: " 5 " });
    expect(ranged.json).toMatchObject({ startLine: 120, endLine: 124 });
    const pattern = await runTool(ctx, "workspace_search", { query: "todo\\S", regex: "TRUE", maxResults: "1" });
    expect(pattern.json).toMatchObject({ matches: ["n.ts:1: // TODO: fix"], total: 2, more: 1 });
    // "false" is false, not a truthy string.
    const single = await runTool(ctx, "workspace_edit_file", { path: "a.txt", find: "y", replace: "z", replaceAll: "false" });
    expect(String(single.json.error)).toMatch(/matches 2 places/);
  });

  it.skipIf(process.platform === "win32")("uses a timeout sent as text", async () => {
    const result = await runTool(contextFor(makeTmpDir()), "workspace_run_command", { command: "sleep 5", timeoutSeconds: "1" });
    expect(result.json).toMatchObject({ ok: false, outcome: "timed_out" });
    expect(result.summary).toBe("Timed out after 1s");
  }, 15_000);

  it("never changes a text argument that happens to read as a number or a boolean", async () => {
    const dir = makeTmpDir();
    writeFiles(dir, { "a.txt": "120\ntrue\n" });
    const ctx = contextFor(dir);
    expect((await runTool(ctx, "workspace_edit_file", { path: "a.txt", find: "120", replace: "121" })).json.ok).toBe(true);
    expect((await runTool(ctx, "workspace_edit_file", { path: "a.txt", find: "true", replace: "false" })).json.ok).toBe(true);
    expect(readFileSync(path.join(dir, "a.txt"), "utf8")).toBe("121\nfalse\n");
    expect((await runTool(ctx, "workspace_write_file", { path: "b.txt", content: "true" })).json.ok).toBe(true);
    expect(readFileSync(path.join(dir, "b.txt"), "utf8")).toBe("true");
    expect((await runTool(ctx, "workspace_search", { query: "121" })).json.matches).toEqual(["a.txt:1: 121"]);
  });

  it("names the field and its type when text cannot be read as a number or a boolean", async () => {
    const dir = makeTmpDir();
    writeFiles(dir, { "a.txt": "x\nx\n" });
    const ctx = contextFor(dir);
    const lines = await runTool(ctx, "workspace_read_file", { path: "a.txt", maxLines: "lots" });
    expect(lines.ok).toBe(false);
    expect(String(lines.json.error)).toMatch(/^maxLines must be a whole number, such as 5\. workspace_read_file takes: /);
    const all = await runTool(ctx, "workspace_edit_file", { path: "a.txt", find: "x", replace: "y", replaceAll: "yes" });
    expect(all.ok).toBe(false);
    expect(String(all.json.error)).toMatch(/^replaceAll must be true or false\. workspace_edit_file takes: /);
    expect(readFileSync(path.join(dir, "a.txt"), "utf8")).toBe("x\nx\n");
    expect(ctx.prompts).toHaveLength(0);
    // The value is not repeated back, so a secret pasted into the wrong field is never echoed.
    const secret = await runTool(ctx, "workspace_read_file", { path: "a.txt", startLine: FAKE_KEY });
    expect(secret.ok).toBe(false);
    expect(secret.content).not.toContain(FAKE_KEY);
    // An empty value means the field was left out, as before.
    const blank = await runTool(ctx, "workspace_read_file", { path: "a.txt", startLine: "", maxLines: " " });
    expect(blank.json).toMatchObject({ ok: true, startLine: 1, endLine: 2 });
    // So does a null, or the word a model writes for one.
    const nothing = await runTool(ctx, "workspace_read_file", { path: "a.txt", startLine: null, maxLines: "None" });
    expect(nothing.json).toMatchObject({ ok: true, startLine: 1, endLine: 2 });
    const unset = await runTool(ctx, "workspace_edit_file", { path: "a.txt", find: "x\nx", replace: "y", replaceAll: "null" });
    expect(unset.json.error).toBeUndefined();
    expect(readFileSync(path.join(dir, "a.txt"), "utf8")).toBe("y\n");
  });

  it("does not describe a tool that is not available here", async () => {
    const ctx = contextFor(makeTmpDir(), { allowedTools: new Set(["web_search"]) });
    const result = await runTool(ctx, "workspace_read_file", "{bad");
    expect(String(result.json.error)).toMatch(/not available here/);
    expect(String(result.json.error)).not.toContain("startLine");
  });
});

describe("tool call labels", () => {
  const label = (name: string, args: Record<string, unknown> = {}, options?: { workspacePath?: string | null }) =>
    describeToolCall(call(name, args), options);

  it("uses plain words", () => {
    expect(label("workspace_list_files").label).toBe("Looking through the folder");
    expect(label("workspace_read_file", { path: "src/app.ts" })).toEqual({ label: "Reading app.ts", detail: "src/app.ts" });
    expect(label("workspace_search", { query: "login" }).label).toBe('Searching for "login"');
    expect(label("workspace_edit_file", { path: "src/app.ts" }).label).toBe("Editing app.ts");
    expect(label("workspace_run_command", { command: "npm test", purpose: "Run the tests" })).toEqual({ label: "Run the tests", detail: "npm test" });
    expect(label("workspace_run_command", { command: "npm test" })).toEqual({ label: "Running a command", detail: "npm test" });
    expect(label("delegate_subagent", { role: "reviewer" }).label).toBe("Asking a helper");
    expect(label("run_agent_swarm", { tasks: [{}, {}, {}] }).label).toBe("Working with 3 helpers");
    expect(label("load_workflow", { name: "Release" }).label).toBe("Following your saved steps");
    expect(label("verify_html").label).toBe("Checking the page");
    expect(label("browser_snapshot").label).toBe("Checking the page");
    expect(label("web_search", { query: "vite" }).label).toBe("Searching the web");
    expect(label("web_fetch", { url: "https://example.com" }).label).toBe("Reading a web page");
    expect(label("read_output", { id: "out_1" }).label).toBe("Reading more output");
  });

  it("says Creating for a new file and Editing for an existing one", () => {
    const dir = makeTmpDir();
    writeFiles(dir, { "src/app.ts": "x\n" });
    expect(label("workspace_write_file", { path: "src/app.ts" }, { workspacePath: dir }).label).toBe("Editing app.ts");
    expect(label("workspace_write_file", { path: "src/new.ts" }, { workspacePath: dir }).label).toBe("Creating new.ts");
    expect(label("workspace_write_file", { path: "src/new.ts" }).label).toBe("Writing new.ts");
    expect(label("workspace_write_file", { path: "../outside.ts" }, { workspacePath: dir }).label).toBe("Writing outside.ts");
  });

  it("keeps labels short, plain and free of secrets", () => {
    const long = label("workspace_run_command", { command: "npm test", purpose: `Run ${"x".repeat(300)}` });
    expect(long.label.length).toBeLessThanOrEqual(80);
    const secret = label("workspace_run_command", { command: "npm test", purpose: `use ${FAKE_KEY}` });
    expect(secret.label).not.toContain(FAKE_KEY);
    const names = ["workspace_list_files", "workspace_read_file", "workspace_search", "workspace_edit_file", "workspace_write_file",
      "workspace_run_command", "read_output", "delegate_subagent", "run_agent_swarm", "load_workflow", "verify_html", "browser_open",
      "browser_click", "device_tap", "remember", "search_past_chats", "update_plan", "ask_user", "generate_image", "web_search", "web_fetch"];
    for (const name of names) expect(label(name).label, name).not.toMatch(/\u2014/);
    expect(label("workspace_read_file").label).toBe("Reading a file");
    expect(label("workspace_search").label).toBe("Searching the folder");
  });
});

/* ------------------------------------------------------------------------ */
/* Browser preview: local pages with internet access                        */
/* ------------------------------------------------------------------------ */

describe("browser preview: local pages online", () => {
  type Snapshot = NonNullable<NonNullable<ToolExecutionContext["previewState"]>["last"]>;
  function previewContext(options: { online: boolean; egressNeedsApproval: boolean; decision?: ApprovalDecision }) {
    const opened: Array<Record<string, unknown>> = [];
    const snapshot = (url: string): Snapshot => ({
      sessionId: "s1", url, title: "Local", width: 800, height: 600, mode: "chromium",
      consoleErrors: [], pageErrors: [], failedRequests: [], brokenImages: 0, overflowX: false, interactiveElements: [], textPreview: "",
    });
    const browserPreview = {
      open: async (request: Record<string, unknown>) => { opened.push(request); return snapshot(String(request.url)); },
      closeIfExternal: async () => {},
    };
    const ctx = contextFor(null, {
      caps: { imageAvailable: false, webAccessEnabled: options.online, workspacePath: null, browserPreviewAvailable: true },
      browserPreview: browserPreview as never,
      previewState: {},
      isWebAccessEnabled: () => options.online,
      webEgressRequiresApproval: () => options.egressNeedsApproval,
    }, options.decision ?? "allow");
    return { ctx, opened, prompts: ctx.prompts };
  }

  it("S5: asks before the agent opens a local page with internet access when egress needs approval", async () => {
    // A local login route could forward this return URL to another site in a redirect.
    const url = "http://localhost:3000/login?returnTo=project-brief";
    const denied = previewContext({ online: true, egressNeedsApproval: true, decision: "deny" });
    const refused = await runTool(denied.ctx, "browser_open", { url });
    expect(refused.ok).toBe(false);
    expect(refused.denied).toBe(true);
    expect(denied.opened).toEqual([]);
    expect(denied.prompts).toHaveLength(1);
    expect(denied.prompts[0]).toMatchObject({
      toolName: "browser_open", grantKey: "local_preview_online", title: "Open localhost:3000 with internet access?", risk: "write",
    });
    expect(denied.prompts[0]!.detail).toContain(url);
    expect(denied.prompts[0]!.oneTime).toBeUndefined();
    expect(denied.prompts[0]!.workspace).toBeUndefined();
    expect(approvalGrantKey(denied.prompts[0]!)).toBe("local_preview_online");

    const allowed = previewContext({ online: true, egressNeedsApproval: true });
    expect((await runTool(allowed.ctx, "browser_open", { url })).ok).toBe(true);
    expect(allowed.prompts).toHaveLength(1);
    expect(allowed.opened).toHaveLength(1);
    expect(allowed.opened[0]).toMatchObject({ url, userInitiated: false, allowExternalNetwork: true });

    // A detected credential in the URL is refused before any card or request, even split by a tab
    // that the browser drops when it reads the address.
    for (const key of [FAKE_KEY, `${FAKE_KEY.slice(0, 12)}\t${FAKE_KEY.slice(12)}`]) {
      const secret = previewContext({ online: true, egressNeedsApproval: true });
      const leaked = await runTool(secret.ctx, "browser_open", { url: `http://localhost:3000/login?returnTo=${key}` });
      expect(leaked.ok).toBe(false);
      expect(secret.prompts).toEqual([]);
      expect(secret.opened).toEqual([]);
    }

    // Nothing changes when egress needs no approval, or when the page runs offline.
    for (const options of [{ online: true, egressNeedsApproval: false }, { online: false, egressNeedsApproval: true }]) {
      const quiet = previewContext(options);
      expect((await runTool(quiet.ctx, "browser_open", { url })).ok, JSON.stringify(options)).toBe(true);
      expect(quiet.prompts).toEqual([]);
      expect(quiet.opened[0]).toMatchObject({ url, allowExternalNetwork: options.online });
    }
  });

  function deviceContext(options: { egressNeedsApproval: boolean; decision?: ApprovalDecision }) {
    const openedUrls: string[] = [];
    const deviceBridge = { openUrl: async (_id: string, url: string) => { openedUrls.push(url); } };
    const ctx = contextFor(null, {
      caps: { imageAvailable: false, webAccessEnabled: true, workspacePath: null, deviceBridgeAvailable: true },
      deviceBridge: deviceBridge as never,
      webEgressRequiresApproval: () => options.egressNeedsApproval,
    }, options.decision ?? "allow");
    return { ctx, openedUrls, prompts: ctx.prompts };
  }

  it("S5: an app link with a local host on a device gets a one-time card, never the local page grant", async () => {
    // The host looks local, but the device hands myapp: links to an app.
    const url = "myapp://localhost/example";
    const denied = deviceContext({ egressNeedsApproval: true, decision: "deny" });
    const refused = await runTool(denied.ctx, "device_open_url", { deviceId: "sim-1", url });
    expect(refused.ok).toBe(false);
    expect(refused.denied).toBe(true);
    expect(denied.openedUrls).toEqual([]);
    expect(denied.prompts).toHaveLength(1);
    const prompt = denied.prompts[0]!;
    expect(prompt).toMatchObject({ toolName: "device_open_url", oneTime: true, detail: url });
    expect(prompt.grantKey).toBeUndefined();
    expect(isOneTimeApproval(prompt)).toBe(true);
    expect(approvalGrantKey(prompt)).not.toBe("local_preview_online");

    // Allowed once, it opens after that one card; the local page card does not follow.
    const allowed = deviceContext({ egressNeedsApproval: true });
    expect((await runTool(allowed.ctx, "device_open_url", { deviceId: "sim-1", url })).ok).toBe(true);
    expect(allowed.prompts).toHaveLength(1);
    expect(allowed.prompts[0]!.grantKey).toBeUndefined();
    expect(allowed.openedUrls).toEqual([url]);

    // A local web page on the device still gets the card that can be allowed for the chat.
    const local = deviceContext({ egressNeedsApproval: true, decision: "deny" });
    await runTool(local.ctx, "device_open_url", { deviceId: "sim-1", url: "http://localhost:3000/" });
    expect(local.prompts).toHaveLength(1);
    expect(local.prompts[0]).toMatchObject({ grantKey: "local_preview_online" });
    expect(local.prompts[0]!.oneTime).toBeUndefined();
  });

  it("S19: refuses a URL with a detected key in a clean chat before any card, local or not", async () => {
    const url = `http://localhost:3000/login?key=${FAKE_KEY}`;
    const clean = previewContext({ online: true, egressNeedsApproval: false });
    const refused = await runTool(clean.ctx, "browser_open", { url });
    expect(refused.ok).toBe(false);
    expect(refused.denied).toBeUndefined();
    expect(String(refused.json.error)).toBe("Refused to open a URL that contains a secret or credential.");
    expect(refused.content).not.toContain(FAKE_KEY);
    expect(clean.prompts).toEqual([]);
    expect(clean.opened).toEqual([]);

    // The same holds offline, with a tab the browser drops, and on a device for any address.
    const split = `${FAKE_KEY.slice(0, 12)}\t${FAKE_KEY.slice(12)}`;
    for (const [options, target] of [
      [{ online: false, egressNeedsApproval: false }, url],
      [{ online: true, egressNeedsApproval: false }, `http://127.0.0.1:3000/login?key=${split}`],
    ] as const) {
      const quiet = previewContext(options);
      expect((await runTool(quiet.ctx, "browser_open", { url: target })).ok, target).toBe(false);
      expect(quiet.prompts).toEqual([]);
      expect(quiet.opened).toEqual([]);
    }
    for (const target of [url, `myapp://localhost/login?key=${FAKE_KEY}`, `https://example.com/?key=${split}`]) {
      for (const egressNeedsApproval of [false, true]) {
        const device = deviceContext({ egressNeedsApproval });
        const result = await runTool(device.ctx, "device_open_url", { deviceId: "sim-1", url: target });
        expect(result.ok, target).toBe(false);
        expect(String(result.json.error), target).toBe("Refused to open a URL that contains a secret or credential.");
        expect(device.prompts, target).toEqual([]);
        expect(device.openedUrls, target).toEqual([]);
      }
    }

    // A clean local address with no key still opens without a card.
    const plain = previewContext({ online: true, egressNeedsApproval: false });
    expect((await runTool(plain.ctx, "browser_open", { url: "http://localhost:3000/login?next=home" })).ok).toBe(true);
    expect(plain.prompts).toEqual([]);
  });

  it("R4-S19: refuses a key hidden by percent-encoding, plus signs, the path, the hash or a password, before any card", async () => {
    const tail = `${"a1B2c3D4e5".repeat(3)}f6G7h8`;
    const encodedKey = `ghp%5F${tail}`;
    const refusedTargets = [
      `http://localhost:3000/?k=${encodedKey}`,
      // Encoded twice: the page or a redirect may decode it again.
      `http://localhost:3000/?k=ghp%255F${tail}`,
      `http://localhost:3000/?k=ghp%25255F${tail}`,
      // A search param reads + as a space, which completes the header pattern.
      "http://localhost:3000/?q=Authorization:+Bearer+abcdefghijklmnop12345",
      `http://localhost:3000/files/${encodedKey}`,
      `http://localhost:3000/#token=${encodedKey}`,
      `http://${encodedKey}@localhost:3000/`,
      // The browser drops the tab, which makes %5F whole again.
      `http://localhost:3000/?k=ghp%5\tF${tail}`,
      `https://example.com/?k=sk%2Dant%2D${FAKE_KEY.slice("sk-ant-".length)}`,
      `myapp://localhost/open?k=${encodedKey}`,
      // Any password is a credential, whatever it looks like.
      "http://user:pass@localhost:3000/",
    ];
    const message = "Refused to open a URL that contains a secret or credential.";
    for (const target of refusedTargets) {
      for (const egressNeedsApproval of [false, true]) {
        const preview = previewContext({ online: true, egressNeedsApproval });
        const opened = await runTool(preview.ctx, "browser_open", { url: target });
        expect(opened.ok, target).toBe(false);
        expect(String(opened.json.error), target).toBe(message);
        expect(opened.content, target).not.toContain(tail);
        expect(preview.prompts, target).toEqual([]);
        expect(preview.opened, target).toEqual([]);

        const device = deviceContext({ egressNeedsApproval });
        const onDevice = await runTool(device.ctx, "device_open_url", { deviceId: "sim-1", url: target });
        expect(onDevice.ok, target).toBe(false);
        expect(String(onDevice.json.error), target).toBe(message);
        expect(device.prompts, target).toEqual([]);
        expect(device.openedUrls, target).toEqual([]);
      }
    }

    // Ordinary addresses with percent-encoding, broken escapes or a lone % still open without a card.
    const openTargets = [
      "http://localhost:3000/search?q=hello%20world",
      "http://localhost:3000/a%E0%A4%A?x=%",
      "http://localhost:3000/?p=%&sale=50%25+off#top%2",
      "http://localhost:3000/%F0%9F%98%80/%FF%ED%A0%80",
    ];
    for (const target of openTargets) {
      const preview = previewContext({ online: true, egressNeedsApproval: false });
      expect((await runTool(preview.ctx, "browser_open", { url: target })).ok, target).toBe(true);
      expect(preview.prompts, target).toEqual([]);
      expect(preview.opened, target).toHaveLength(1);
      const device = deviceContext({ egressNeedsApproval: false });
      expect((await runTool(device.ctx, "device_open_url", { deviceId: "sim-1", url: target })).ok, target).toBe(true);
      expect(device.openedUrls, target).toEqual([target]);
    }
  });

  it("R4-S19: the tolerant percent-decoder decodes valid escapes and never throws", async () => {
    const { percentDecodeTolerant } = await import("../runtime/agentTools.js");
    expect(percentDecodeTolerant("hello%20world")).toBe("hello world");
    expect(percentDecodeTolerant("ghp%5Fabc")).toBe("ghp_abc");
    expect(percentDecodeTolerant("%E0%A4%A4")).toBe("त");
    expect(percentDecodeTolerant("%F0%9F%98%80")).toBe("\u{1F600}");
    expect(percentDecodeTolerant("%41%E0%A4%A")).toBe("A%E0%A4%A");
    for (const bad of ["%", "%%", "%A", "%ZZ", "%C3", "%FF", "%ED%A0%80", "%E0%A4%A", "100%", "%%41"]) {
      expect(() => percentDecodeTolerant(bad), bad).not.toThrow();
    }
    expect(percentDecodeTolerant("%")).toBe("%");
    expect(percentDecodeTolerant("%E0%A4%A")).toBe("%E0%A4%A");
    expect(percentDecodeTolerant("%ED%A0%80x%C3")).toBe("%ED%A0%80x%C3");
    expect(percentDecodeTolerant("%%41")).toBe("%A");
    expect(percentDecodeTolerant("%EF%BB%BFx")).toBe("﻿x");
  });

  it("R4b-P4: refuses a key glued to other letters, in a host in any case, encoded many times or in a URL that does not parse", async () => {
    const { urlCarriesSecret } = await import("../runtime/agentTools.js");
    const ghKey = `ghp_${"aB3dE5gH7j".repeat(3)}K9mN1p`;
    const ghTail = ghKey.slice(4);
    const awsKey = "AKIAIOSFODNN7EXAMPLE";
    const openAiKey = `sk-proj-${"Hq3Rw8Ty1U".repeat(3)}`;
    // Each round encodes the `%` of the round before: %5F, %255F, %25255F...
    const encodeUnderscore = (times: number) => `%${"25".repeat(times - 1)}5F`;
    const fullWidth = (text: string) => text.replace(/[!-~]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) + 0xfee0));
    const refusedTargets = [
      `http://localhost:3000/key_${ghKey}`,
      `http://localhost:3000/?k=%5Fghp%5F${ghTail}`,
      `http://localhost:3000/?k=x${ghKey}`,
      `http://localhost:3000/?k=${awsKey}_x`,
      `http://localhost:3000/?k=_${openAiKey}`,
      // The parser lowercases the host on the way to the server.
      `https://${awsKey}.evil.example/`,
      `https://${fullWidth(awsKey)}.evil.example/`,
      `https://AKIA­IOSFODNN7EXAMPLE.evil.example/`,
      `https://${awsKey.toLowerCase()}.evil.example/`,
      // Encoded four, six and ten times.
      `http://localhost:3000/?k=ghp${encodeUnderscore(4)}${ghTail}`,
      `http://localhost:3000/?k=ghp${encodeUnderscore(6)}${ghTail}`,
      `http://localhost:3000/?k=ghp${encodeUnderscore(10)}${ghTail}`,
      // A port out of range: the URL does not parse, and the tab still splits the key.
      `http://localhost:99999/?k=${ghKey.slice(0, 10)}\t${ghKey.slice(10)}`,
      `http://localhost:99999/?k=${ghKey.slice(0, 10)}\r\n${ghKey.slice(10)}`,
      `http://localhost:99999/?k=ghp%5\tF${ghTail}`,
    ];
    const message = "Refused to open a URL that contains a secret or credential.";
    for (const target of refusedTargets) {
      expect(urlCarriesSecret(target), target).toBe(true);
      const preview = previewContext({ online: true, egressNeedsApproval: false });
      const opened = await runTool(preview.ctx, "browser_open", { url: target });
      expect(opened.ok, target).toBe(false);
      expect(String(opened.json.error), target).toBe(message);
      expect(preview.prompts, target).toEqual([]);
      expect(preview.opened, target).toEqual([]);

      const device = deviceContext({ egressNeedsApproval: false });
      const onDevice = await runTool(device.ctx, "device_open_url", { deviceId: "sim-1", url: target });
      expect(onDevice.ok, target).toBe(false);
      expect(String(onDevice.json.error), target).toBe(message);
      expect(device.prompts, target).toEqual([]);
      expect(device.openedUrls, target).toEqual([]);

      // web_fetch uses the same check. The card it would ask for is denied, so nothing is fetched either way.
      const fetchCtx = contextFor(null, {
        caps: { imageAvailable: false, webAccessEnabled: true, workspacePath: null },
        webEgressRequiresApproval: () => true,
      }, "deny");
      const fetched = await runTool(fetchCtx, "web_fetch", { url: target });
      expect(fetched.ok, target).toBe(false);
      expect(String(fetched.json.error), target).toBe("Refused to fetch a URL that contains a secret or credential.");
      expect(fetchCtx.prompts, target).toEqual([]);
    }

    // Words that only look like a key prefix inside them, and ordinary encoding, still open without a card.
    for (const target of [
      "http://localhost:3000/tasks/task-20231201-improve-retry-logic",
      "http://localhost:3000/search?q=hello%20world",
      `http://localhost:3000/?p=${"%25".repeat(12)}41`,
    ]) {
      expect(urlCarriesSecret(target), target).toBe(false);
      const preview = previewContext({ online: true, egressNeedsApproval: false });
      expect((await runTool(preview.ctx, "browser_open", { url: target })).ok, target).toBe(true);
      expect(preview.prompts, target).toEqual([]);
      const device = deviceContext({ egressNeedsApproval: false });
      expect((await runTool(device.ctx, "device_open_url", { deviceId: "sim-1", url: target })).ok, target).toBe(true);
      expect(device.openedUrls, target).toEqual([target]);
    }
  });

  describe("R4c-Q5 and R4c-Q6: key checks in addresses and activity details", () => {
    const tail = `${"aB3dE5gH7j".repeat(3)}K9mN1p`;
    const describeCall = (name: string, args: Record<string, unknown>) =>
      describeToolCall({ id: "1", name, arguments: JSON.stringify(args) });
    const message = "Refused to open a URL that contains a secret or credential.";
    /** Refused by browser_open, device_open_url and web_fetch before any card, and shown only as scheme and host. */
    async function expectRefused(target: string, origin: string | undefined) {
      const { urlCarriesSecret } = await import("../runtime/agentTools.js");
      expect(urlCarriesSecret(target), target).toBe(true);
      const preview = previewContext({ online: true, egressNeedsApproval: false });
      const opened = await runTool(preview.ctx, "browser_open", { url: target });
      expect(opened.ok, target).toBe(false);
      expect(String(opened.json.error), target).toBe(message);
      expect(preview.prompts, target).toEqual([]);
      expect(preview.opened, target).toEqual([]);
      const device = deviceContext({ egressNeedsApproval: false });
      const onDevice = await runTool(device.ctx, "device_open_url", { deviceId: "sim-1", url: target });
      expect(String(onDevice.json.error), target).toBe(message);
      expect(device.prompts, target).toEqual([]);
      expect(device.openedUrls, target).toEqual([]);
      const fetchCtx = contextFor(null, {
        caps: { imageAvailable: false, webAccessEnabled: true, workspacePath: null },
        webEgressRequiresApproval: () => true,
      }, "deny");
      const fetched = await runTool(fetchCtx, "web_fetch", { url: target });
      expect(String(fetched.json.error), target).toBe("Refused to fetch a URL that contains a secret or credential.");
      expect(fetchCtx.prompts, target).toEqual([]);
      for (const name of ["browser_open", "device_open_url", "web_fetch"]) {
        expect(describeCall(name, { url: target }).detail, `${name} ${target}`).toBe(origin);
      }
    }

    it("R4c-Q5: ordinary addresses with words that only contain a key prefix open without a card", async () => {
      const { urlCarriesSecret } = await import("../runtime/agentTools.js");
      for (const target of [
        "http://localhost:3000/runs/task_test_1700000000000000",
        "http://localhost:3000/reports/benchmark_test_20240115resultsSummary",
        "http://localhost:3000/ci/fork_test_pullRequest12345678",
        "http://localhost:3000/monitor/disk_live_usageStatsDashboard",
        "http://localhost:3000/help/kiosk-admin-control-panel-settings",
        "http://localhost:3000/boards/task-proj-management-overview-2024",
        "https://www.asiapacificfoundation2024.org/",
        "https://asiabusinessreview2024.com/news",
      ]) {
        expect(urlCarriesSecret(target), target).toBe(false);
        const preview = previewContext({ online: true, egressNeedsApproval: false });
        const opened = await runTool(preview.ctx, "browser_open", { url: target });
        expect(opened.ok, `${target} ${String(opened.json.error)}`).toBe(true);
        expect(preview.prompts, target).toEqual([]);
        expect(preview.opened, target).toHaveLength(1);
        const device = deviceContext({ egressNeedsApproval: false });
        const onDevice = await runTool(device.ctx, "device_open_url", { deviceId: "sim-1", url: target });
        expect(onDevice.ok, `${target} ${String(onDevice.json.error)}`).toBe(true);
        expect(device.openedUrls, target).toEqual([target]);
        expect(describeCall("browser_open", { url: target }).detail, target).toBe(target);
      }
    });

    it("R4c-Q5: file paths with such words keep their activity label", async () => {
      const { textCarriesSecret } = await import("../runtime/agentTools.js");
      for (const file of [
        "src/network_test_connectivityCheck.ts",
        "runs/task_test_1700000000000000.json",
        "reports/benchmark_test_20240115resultsSummary.md",
        "ci/fork_test_pullRequest12345678.yml",
        "monitor/disk_live_usageStatsDashboard.ts",
        "help/kiosk-admin-control-panel-settings.md",
        "boards/task-proj-management-overview-2024.md",
      ]) {
        const name = file.split("/").at(-1)!;
        expect(textCarriesSecret(file), file).toBe(false);
        expect(describeCall("workspace_read_file", { path: file }), file).toEqual({ label: `Reading ${name}`, detail: file });
        expect(describeCall("workspace_edit_file", { path: file }), file).toEqual({ label: `Editing ${name}`, detail: file });
      }
    });

    it("R4c-Q5: a key after a non-letter, or glued for the distinctive prefixes, is still refused", async () => {
      const live = `sk_live_${"a1B2c3D4e5".repeat(2)}`;
      const anthropic = `sk-ant-api03-${"Zx9Yw8Vu7Ts6Rq5Po4Nm3Lk2"}`;
      for (const target of [
        `http://localhost:3000/files/${live}`,
        `http://localhost:3000/?k=${anthropic}`,
        `http://localhost:3000/?k=_rk_test_${"a1B2c3D4e5".repeat(2)}`,
        `http://localhost:3000/?k=%5F${live}`,
        `http://localhost:3000/?k=xghp_${tail}`,
        `http://localhost:3000/?k=AKIAIOSFODNN7EXAMPLE_x`,
        "https://x-akiaiosfodnn7example.evil.example/",
      ]) {
        await expectRefused(target, target.startsWith("https://x-") ? "https:" : "http://localhost:3000");
      }
    });

    it("R4c-Q6: an encoded tab inside an escape is dropped and the escape decoded again", async () => {
      const { textCarriesSecret } = await import("../runtime/agentTools.js");
      for (const hidden of [`ghp%5%09F${tail}`, `ghp%5%0AF${tail}`, `ghp%5%0D%0AF${tail}`, `ghp%5%2509F${tail}`]) {
        expect(textCarriesSecret(hidden), hidden).toBe(true);
        for (const target of [
          `http://localhost:3000/files/${hidden}`,
          `http://localhost:3000/#t=${hidden}`,
          `http://localhost:3000/?k=${hidden}`,
        ]) {
          await expectRefused(target, "http://localhost:3000");
        }
        expect(describeCall("workspace_read_file", { path: `notes/${hidden}.txt` }), hidden).toEqual({ label: "Reading a file" });
      }
      // Broken escapes and long inputs never throw.
      for (const text of ["%5%09", "%%09%", "%E0%09%A4", "%5%09F".repeat(20_000), `${"%25".repeat(5_000)}%09`]) {
        expect(() => textCarriesSecret(text)).not.toThrow();
      }
    });

    it("R4c-Q6: an AWS key id that is a whole app link scheme is never shown", () => {
      for (const url of ["AKIAIOSFODNN7EXAMPLE://open", "AKIAIOSFODNN7EXAMPLE://open/path?x=1", "x-AKIAIOSFODNN7EXAMPLE://open"]) {
        for (const name of ["device_open_url", "browser_open", "web_fetch"]) {
          expect(describeCall(name, { url }).detail, `${name} ${url}`).toBeUndefined();
        }
      }
      // A clean scheme, and one where the letters are only part of a longer word, still show.
      expect(describeCall("device_open_url", { url: "myapp://open" }).detail).toBe("myapp://open");
      expect(describeCall("device_open_url", { url: "asiapacificfoundation2024app://open" }).detail)
        .toBe("asiapacificfoundation2024app://open");
    });
  });

  describe("R5-S5: an AWS key id as a lower or mixed case app link scheme", () => {
    const describeCall = (name: string, args: Record<string, unknown>) =>
      describeToolCall({ id: "1", name, arguments: JSON.stringify(args) });
    const message = "Refused to open a URL that contains a secret or credential.";

    it("is refused before any card in a clean chat, and the activity detail shows none of the key", async () => {
      const { urlCarriesSecret } = await import("../runtime/agentTools.js");
      for (const url of [
        "akiaiosfodnn7example://open",
        "akiaiosfodnn7example://open/path?x=1",
        "akiaiosfodnn7example:open",
        "AkiaIOSFODNN7Example://open",
        "asiaIOSFODNN7EXAMPLE://open",
        "x-akiaiosfodnn7example://open",
      ]) {
        expect(urlCarriesSecret(url), url).toBe(true);
        const device = deviceContext({ egressNeedsApproval: false });
        const onDevice = await runTool(device.ctx, "device_open_url", { deviceId: "sim-1", url });
        expect(onDevice.ok, url).toBe(false);
        expect(String(onDevice.json.error), url).toBe(message);
        expect(onDevice.content, url).not.toMatch(/iosfodnn7/i);
        expect(device.prompts, url).toEqual([]);
        expect(device.openedUrls, url).toEqual([]);
        const preview = previewContext({ online: true, egressNeedsApproval: false });
        const opened = await runTool(preview.ctx, "browser_open", { url });
        expect(opened.ok, url).toBe(false);
        expect(String(opened.json.error), url).toBe(message);
        expect(preview.prompts, url).toEqual([]);
        expect(preview.opened, url).toEqual([]);
        for (const name of ["device_open_url", "browser_open"]) {
          const described = describeCall(name, { url });
          expect(described.detail, `${name} ${url}`).toBeUndefined();
          expect(JSON.stringify(described), `${name} ${url}`).not.toMatch(/akia|asia|iosfodnn7/i);
        }
      }
      // A clean scheme, and one where the letters are only part of a longer word, still open and show.
      for (const url of ["myapp://open", "asiapacificfoundation2024app://open"]) {
        expect(urlCarriesSecret(url), url).toBe(false);
        const device = deviceContext({ egressNeedsApproval: false });
        expect((await runTool(device.ctx, "device_open_url", { deviceId: "sim-1", url })).ok, url).toBe(true);
        expect(device.openedUrls, url).toEqual([url]);
        expect(describeCall("device_open_url", { url }).detail, url).toBe(url);
      }
    });
  });
});

describe.skipIf(process.platform === "win32")("R5-S4 Always allow only while paths stay in the folder through links", () => {
  /** A project folder with a sibling repo next to it. `linked` in the project links to the sibling, or is a real folder. */
  function projectWithSibling(linkedIsFolder = false) {
    const parent = makeTmpDir("cloudless-r5s4-");
    const root = path.join(parent, "project");
    const sibling = path.join(parent, "sibling");
    writeFiles(sibling, { "note.txt": "sibling\n", "bin/test": "#!/bin/sh\necho sibling\n" });
    mkdirSync(path.join(root, "packages", "lib"), { recursive: true });
    if (linkedIsFolder) mkdirSync(path.join(root, "linked", "bin"), { recursive: true });
    else symlinkSync(sibling, path.join(root, "linked"));
    return { root, sibling };
  }

  /** Whether the card for `command` offers Always allow. The card is denied, so nothing runs. */
  async function offered(root: string, command: string): Promise<boolean | undefined> {
    const ctx = contextFor(root, {}, "deny");
    await runTool(ctx, "workspace_run_command", { command });
    expect(ctx.prompts, command).toHaveLength(1);
    return ctx.prompts[0]!.canAlwaysAllow;
  }

  /** The text checks pass and nothing is high-risk, so only the path check can refuse. */
  async function expectTextOffered(command: string) {
    const { classifyCommandRisk, mayAlwaysAllow } = await import("../runtime/agentTools.js");
    expect(mayAlwaysAllow(command), command).toBe(true);
    expect(classifyCommandRisk(command).highRisk, command).toBe(false);
  }

  const throughLinked = [
    // The checker's examples.
    "cd linked && git add note.txt", "pytest linked", "make -C linked test", "npm --prefix linked test", "./linked/bin/test",
    // Neighbours: a path glued to an option, an option value, an argument file, a later part after cd.
    "make -Clinked test", "make -kClinked test", "make -C./linked test", "npm --prefix=linked test", "git -C linked add note.txt",
    "cd linked/bin && ./test", "pytest @linked/args.txt", "pytest --rootdir=linked", "make test && pytest linked",
  ];

  it("does not offer a command whose path goes through a link to a sibling folder", async () => {
    const { root } = projectWithSibling();
    for (const command of throughLinked) {
      await expectTextOffered(command);
      expect(await offered(root, command), command).toBe(false);
    }
  });

  it("offers the same commands when linked is a real folder in the project", async () => {
    const { root } = projectWithSibling(true);
    for (const command of throughLinked) {
      expect(await offered(root, command), command).toBe(true);
    }
  });

  it("offers a link that stays inside, and follows cd to the folder it moved to", async () => {
    const { root } = projectWithSibling();
    symlinkSync("./packages/lib", path.join(root, "lib-link"));
    for (const command of [
      "cd lib-link && npm test", "cd lib-link && ./check", "pytest lib-link", "make -C lib-link test", "cd lib-link && pytest",
      // After cd, `linked` names packages/linked, which does not exist, not the link at the top.
      "cd packages && pytest linked", "make test", "npm test",
    ]) {
      await expectTextOffered(command);
      expect(await offered(root, command), command).toBe(true);
    }
  });

  it("follows -C to a later folder in the same part, also one -C after another", async () => {
    const commands = ["make -C packages -C linked test", "git -C packages -C linked add note.txt", "pnpm -C packages test linked"];
    // packages/linked links to the sibling; nothing named linked is at the top.
    const { root: linkedRoot, sibling } = projectWithSibling(true);
    rmSync(path.join(linkedRoot, "linked"), { recursive: true });
    symlinkSync(sibling, path.join(linkedRoot, "packages", "linked"));
    // The same layout with packages/linked as a real folder.
    const { root: folderRoot } = projectWithSibling(true);
    rmSync(path.join(folderRoot, "linked"), { recursive: true });
    mkdirSync(path.join(folderRoot, "packages", "linked"));
    for (const command of commands) {
      await expectTextOffered(command);
      expect(await offered(linkedRoot, command), command).toBe(false);
      expect(await offered(folderRoot, command), command).toBe(true);
    }
  });

  it("refuses a dangling link, a link to an outside link, a link named with a colon and a program name that links out", async () => {
    const cases: Array<[string, (root: string, sibling: string) => void, string[]]> = [
      ["dangling", (root) => symlinkSync("./missing-target", path.join(root, "dangling")), ["pytest dangling", "./dangling/run"]],
      ["via", (root) => symlinkSync("./linked", path.join(root, "via")), ["cd via && make test", "pytest via/tests"]],
      ["run:it", (root, sibling) => symlinkSync(path.join(sibling, "bin", "test"), path.join(root, "run:it")), ["./run:it"]],
      ["pytest", (root, sibling) => symlinkSync(path.join(sibling, "bin", "test"), path.join(root, "pytest")), ["pytest -q"]],
    ];
    for (const [name, link, commands] of cases) {
      for (const command of commands) {
        await expectTextOffered(command);
        // A fresh project each time, so no other link in it refuses the command. These commands do
        // not name `linked`, so they are offered until the link is added.
        const { root, sibling } = projectWithSibling();
        expect(await offered(root, command), `${name}: ${command}`).toBe(true);
        link(root, sibling);
        expect(await offered(root, command), `${name}: ${command}`).toBe(false);
      }
    }
  });
});
