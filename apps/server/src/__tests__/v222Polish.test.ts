import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { BrowserPreviewSnapshot, GeneratedImage } from "@cloudless/shared";
import {
  assertPublicUrl,
  classifyCommandRisk,
  executeAgentTool,
  isPrivateOrReservedIp,
  verifyHtmlDocument,
} from "../runtime/agentTools.js";
import { redactSecrets } from "../runtime/secretRedactor.js";

const tmpDirs: string[] = [];
afterEach(() => {
  while (tmpDirs.length > 0) rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

// Built at run time so no credential-shaped literal sits in the repo.
const FAKE_GITHUB = `ghp_${"a1B2c3D4e5".repeat(4)}`;
const FAKE_ANTHROPIC = `sk-ant-${"a1B2c3D4e5".repeat(4)}`;

describe("secret redaction (v2.2.2)", () => {
  it("redacts connection strings with an empty user or a driver suffix", () => {
    for (const input of [
      "REDIS_URL=redis://:p4ssw0rdS3cret@cache.internal:6379/0",
      "DATABASE_URL=postgresql+psycopg2://app:s3cretpass@db.internal/app",
      "mysql+pymysql://root:hunter2hunter2@127.0.0.1/app",
      "mongodb+srv://app:s3cretpass@cluster0.example.net/app",
    ]) {
      const out = redactSecrets(input);
      expect(out.redactedCount, input).toBe(1);
      expect(out.text, input).toContain("[REDACTED:password]@");
      expect(out.text, input).not.toMatch(/p4ssw0rdS3cret|s3cretpass|hunter2hunter2/);
    }
    expect(redactSecrets("redis://:p4ssw0rdS3cret@cache.internal:6379/0").text).toBe(
      "redis://:[REDACTED:password]@cache.internal:6379/0",
    );
  });

  it("leaves connection strings without a password alone", () => {
    for (const text of ["redis://cache.internal:6379/0", "postgres://localhost:5432/app", "postgresql+psycopg2://db.internal/app"]) {
      expect(redactSecrets(text)).toEqual({ text, redactedCount: 0 });
    }
  });

  it("does not treat code or plain settings as secrets just because the name looks secret", () => {
    for (const text of [
      'SECRET_KEY = os.environ.get("DJANGO_SECRET")',
      "const API_TOKEN = process.env.API_TOKEN_VALUE;",
      "const API_TOKEN = import.meta.env.VITE_API_TOKEN_NAME;",
      "TOKEN_ENDPOINT=https://oauth2.googleapis.com/token",
      "MAX_TOKENS=1000000000000",
      "AUTH_TOKEN = settings.load_token(path)",
    ]) {
      expect(redactSecrets(text), text).toEqual({ text, redactedCount: 0 });
    }
  });

  it("redacts secrets that only resemble code, a number or a plain link", () => {
    const token = "9f8a7b6c5d4e3f2a1b0c9d8e";
    for (const text of [
      "DB_PASSWORD=Hunter2(x)9fkqLmZ",
      "DB_PASSWORD=Hunter2(x)wq",
      "ADMIN_PASSWORD=Summer2024[!]rainfall",
      "SECRET_KEY=k3x9v(8n-2m!q7w#e5r)t1y",
      'DB_PASSWORD=Hunter2Hunter2("x")9fkqLmZ',
      `SLACK_WEBHOOK_SECRET=https://hooks.example.com/services/T024BE7LD/B024BE7LD/${token}`,
      `BOT_TOKEN_URL=https://api.example.org/bot123456789:${token}/sendMessage`,
      `API_TOKEN=ENV-${token}`,
      `API_TOKEN=process.env-${token}`,
      "PIN_PASSWORD=482913370245",
      "ADMIN_PASSWORD=482913370245",
      "ACCOUNT_TOKEN=482913370245",
      "WINDOWS_PASSWORD=482913370245",
    ]) {
      const out = redactSecrets(text);
      expect(out.redactedCount, text).toBe(1);
      expect(out.text, text).toBe(`${text.slice(0, text.indexOf("=") + 1)}[REDACTED:env_secret]${text.includes('("x")') ? '"x")9fkqLmZ' : ""}`);
    }
  });

  it("still redacts real unquoted secret assignments", () => {
    for (const text of [
      "DATABASE_PASSWORD=hunter2hunter2hunter2",
      "API_TOKEN=9f8e7d6c5b4a39281706f5e4d3c2b1a0",
      "WEBHOOK_SECRET=https://user:pw12345678@hooks.example.com/x",
      "SESSION_SECRET=aGVsbG8td29ybGQtMTIzNDU2Nzg5MA==",
    ]) {
      const out = redactSecrets(text);
      expect(out.redactedCount, text).toBeGreaterThan(0);
      expect(out.text, text).toContain("[REDACTED:");
    }
  });
});

describe("browser tool output redaction (v2.2.2)", () => {
  function setup(overrides: Partial<BrowserPreviewSnapshot>, evaluated: unknown) {
    const snap = (): BrowserPreviewSnapshot => ({
      sessionId: "s1", url: "http://127.0.0.1/x", title: "T", width: 800, height: 600, mode: "chromium",
      consoleErrors: [], pageErrors: [], failedRequests: [], brokenImages: 0, overflowX: false,
      interactiveElements: [], textPreview: "", ...overrides,
    });
    const browserPreview = {
      open: async () => snap(),
      snapshot: async () => snap(),
      click: async () => snap(),
      type: async () => snap(),
      evaluate: async () => ({ value: evaluated }),
      resize: async () => snap(),
      reload: async () => snap(),
      closeIfExternal: async () => {},
    };
    const ctx = {
      signal: new AbortController().signal, generatedImages: [] as GeneratedImage[], previewState: {} as { last?: BrowserPreviewSnapshot },
      caps: { imageAvailable: false, webAccessEnabled: false, workspacePath: null, browserPreviewAvailable: true, deviceBridgeAvailable: false },
      browserPreview, isWebAccessEnabled: () => false, webPolicyRevision: () => 1,
    };
    return (name: string, args: Record<string, unknown>) =>
      executeAgentTool({ id: name, name, arguments: JSON.stringify(args) }, ctx as never);
  }

  it("redacts secrets in page text, console errors, page errors and failed requests", async () => {
    const run = setup({
      title: `Token ${FAKE_GITHUB}`,
      textPreview: `ANTHROPIC_API_KEY=${FAKE_ANTHROPIC}`,
      consoleErrors: [`401 with Authorization: Bearer ${FAKE_GITHUB}`],
      pageErrors: [`Uncaught Error: bad key ${FAKE_ANTHROPIC}`],
      failedRequests: [`https://api.example.com/v1?key=${FAKE_GITHUB}`],
    }, 1);
    const result = await run("browser_snapshot", {});
    expect(result.ok).toBe(true);
    expect(result.content).not.toContain(FAKE_GITHUB);
    expect(result.content).not.toContain(FAKE_ANTHROPIC);
    expect(result.content).toContain("[REDACTED:");
    expect(result.summary).not.toContain(FAKE_GITHUB);
  });

  it("redacts secrets in the value a page script returns", async () => {
    const run = setup({}, { token: FAKE_GITHUB });
    await run("browser_snapshot", {});
    const result = await run("browser_evaluate", { expression: "window.config" });
    expect(result.ok).toBe(true);
    expect(result.content).not.toContain(FAKE_GITHUB);
    expect(result.summary).not.toContain(FAKE_GITHUB);
    expect(result.content).toContain("[REDACTED:github_token]");
  });
});

describe("command gate (v2.2.2)", () => {
  async function gate(command: string): Promise<{ ok: boolean; asked: boolean; content: string }> {
    const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "cloudless-gate-")));
    tmpDirs.push(dir);
    let asked = false;
    // The approver always denies, so nothing in this test ever runs for real.
    const result = await executeAgentTool(
      { id: "c", name: "workspace_run_command", arguments: JSON.stringify({ command }) },
      {
        signal: new AbortController().signal, generatedImages: [] as GeneratedImage[],
        caps: { imageAvailable: false, webAccessEnabled: false, workspacePath: dir },
        requestApproval: async () => { asked = true; return "deny"; },
      } as never,
    );
    return { ok: result.ok, asked, content: result.content };
  }

  it("asks for approval, rather than refusing outright, when a blocked word is only an argument", async () => {
    for (const command of [
      "grep -rn shutdown src", "grep sudo README.md", "git log --grep=reboot", "npm run halt-check",
      "cat docs/shutdown.md", "echo 'dd if=/dev/zero'", "ls mkfs-notes",
    ]) {
      const result = await gate(command);
      expect(result.asked, command).toBe(true);
      expect(result.content, command).not.toContain("blocked for safety");
    }
  });

  it("refuses system-destroying commands before any approval prompt", async () => {
    for (const command of [
      "sudo rm -rf /", "sudo ls", "ls && sudo ls", "shutdown -h now", "reboot", "halt", "/sbin/reboot",
      "mkfs.ext4 /dev/sdb", "dd if=/dev/zero of=/dev/disk2", "diskutil eraseDisk JHFS+ X disk2",
      "rm -rf /", "rm -fr /", "rm -rf /*", "rm -r -f /", "FOO=1 rm -rf /", "echo hi; rm -rf / ", "env sudo ls",
      "sh -c 'sudo ls'", "bash -lc \"rm -rf /\"",
    ]) {
      const result = await gate(command);
      expect(result.ok, command).toBe(false);
      expect(result.asked, command).toBe(false);
      expect(result.content, command).toContain("blocked for safety");
    }
  });

  it("keeps refusing what the word block list refused, however the command is wrapped", async () => {
    for (const command of [
      "timeout -s KILL 5 reboot", "doas -u root reboot", "env -C /tmp rm -rf /", "env -u FOO sudo ls", "xargs -I % sudo rm %",
      "bash -l -c 'sudo rm -rf /tmp/x'", "bash --login -c 'shutdown -h now'", "RM -rf /", "shutdown.exe /s",
      "systemctl reboot", "launchctl reboot", "setsid reboot", "caffeinate -i shutdown -h now", "find . -exec sudo rm {} \\;",
      "ssh host sudo reboot", "echo 'sudo reboot' | sh", "python3 -c \"os.system('shutdown -h now')\"", "function f { reboot; }; f",
      "GIT_PAGER=reboot git log", "git -c core.pager=reboot log", "rg --pre sudo x", "echo $(sudo ls)", "cat x | xargs reboot",
      'echo "$(echo harmless; reboot)"', 'echo "$(echo ok; sudo ls)"', 'echo "`echo ok; shutdown -h now`"', "cat <(echo ok; reboot)",
      "echo $(echo ok; echo $(reboot))", "grep reboot notes.md; echo ${X:-$(reboot)}",
      "npm run halt-check --script-shell=sudo", "grep -r shutdown . && $SHELL -c reboot", "awk 'BEGIN { system(\"reboot\") }'",
    ]) {
      const result = await gate(command);
      expect(result.ok, command).toBe(false);
      expect(result.asked, command).toBe(false);
      expect(result.content, command).toContain("blocked for safety");
    }
  });

  it("flags a wrapped or oddly cased rm as destructive", () => {
    for (const command of [
      "timeout -s KILL 5 rm -rf x", "env -C /tmp rm -rf x", "xargs -I % rm -rf %", "bash -l -c 'rm -rf x'",
      'bash --login -c "rm -rf x"', "RM -rf x", "/bin/RM -rf x",
    ]) {
      expect(classifyCommandRisk(command).highRisk, command).toBe(true);
    }
    for (const command of ["xargs grep rm", "env -u rm ls", "timeout 5 ls -rf"]) {
      expect(classifyCommandRisk(command).highRisk, command).toBe(false);
    }
  });

  it("flags rm behind wrapper options and shell keywords as destructive", () => {
    for (const command of [
      'find . -name "*.log" -print0 | xargs -0 rm -rf', "xargs -I{} rm -rf {}", "env -i rm -rf x", "nice -n 10 rm -rf x",
      'for f in *; do rm -rf "$f"; done', "if true; then rm -rf x; fi", "{ rm -rf x; }", "! rm -rf x",
      "while read f; do rm -f $f; done", "if a; then b; else rm -rf x; fi",
    ]) {
      expect(classifyCommandRisk(command).highRisk, command).toBe(true);
    }
    for (const command of ["env NODE_ENV=test npm test", "nice -n 10 npm run build", "xargs -0 ls", "for f in *; do echo rm; done", "time npm test"]) {
      expect(classifyCommandRisk(command).highRisk, command).toBe(false);
    }
  });
});

describe("verify_html script types (v2.2.2)", () => {
  const page = (script: string) => `<!doctype html><html><head><title>T</title></head><body><div id="app"></div>${script}</body></html>`;

  it("accepts module scripts, templates and shaders", () => {
    for (const script of [
      '<script type="module">import { a } from "./a.js"; const r = await Promise.resolve(1); export {};</script>',
      '<script type="x-shader/x-fragment">precision mediump float; void main() { gl_FragColor = vec4(1.0); }</script>',
      '<script type="text/template"><div>{{ name }}</div></script>',
      "<script type=module>import x from './x.js';</script>",
      '<script type="speculationrules">{"prerender":[{"source":"list","urls":["/next"]}]}</script>',
    ]) {
      const result = verifyHtmlDocument(page(script));
      expect(result.issues, script).toEqual([]);
      expect(result.ok, script).toBe(true);
    }
  });

  it("still reports syntax errors in classic scripts, with or without a type", () => {
    for (const script of [
      "<script>function bad( {</script>",
      '<script type="text/javascript">function bad( {</script>',
      '<script type="application/javascript">function bad( {</script>',
      '<script type="">function bad( {</script>',
      '<script defer data-type="module">function bad( {</script>',
    ]) {
      const result = verifyHtmlDocument(page(script));
      expect(result.ok, script).toBe(false);
      expect(result.issues.some((issue) => issue.includes("JavaScript syntax error")), script).toBe(true);
    }
  });
});

describe("web fetch address guard (v2.2.2)", () => {
  it("treats NAT64, 6to4, site-local and benchmark ranges as private", async () => {
    for (const address of ["64:ff9b::a9fe:a9fe", "fec0::1", "2002:7f00:1::1", "198.18.0.1", "192.0.0.8", "2001:db8::1", "::ffff:10.0.0.1"]) {
      expect(isPrivateOrReservedIp(address), address).toBe(true);
    }
    for (const address of ["93.184.216.34", "2606:4700:4700::1111", "8.8.8.8", "::ffff:93.184.216.34"]) {
      expect(isPrivateOrReservedIp(address), address).toBe(false);
    }
    await expect(assertPublicUrl("http://[64:ff9b::a9fe:a9fe]/latest/meta-data/")).rejects.toThrow();
  });
});
