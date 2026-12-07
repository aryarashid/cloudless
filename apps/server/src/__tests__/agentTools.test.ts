import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import { gzipSync } from "node:zlib";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BrowserPreviewSnapshot } from "@cloudless/shared";
import type { GeneratedImage, HardwareProfile, ModelState } from "@cloudless/shared";
import type {
  CloudlessPaths,
  IImageRuntime,
  ILlamaRuntime,
  IModelManager,
  ISetupOrchestrator,
  StreamCompletionOptions,
  StreamCompletionResult,
} from "../engineTypes.js";
import { createApiServer } from "../routes/api.js";
import {
  assertPublicUrl,
  buildCapabilityGuidance,
  buildToolDefinitions,
  capToolResult,
  describeToolCall,
  executeAgentTool,
  extractInlineToolCalls,
  InlineToolCallStreamFilter,
  pinnedHttpGet,
  runWebFetch,
  htmlToMarkdown,
  inlineLocalVisualImages,
  MAX_HTML_TO_MARKDOWN_INPUT,
  pinWorkspaceRoot,
  redactLines,
  runWorkspaceCommand,
  asciiLowerCase,
  waitForActiveCommands,
  verifyWorkspaceRoot,
  WorkspaceChangedError,
  type ApprovalPrompt,
  isPrivateOrReservedIp,
  detectStaleYearsInQuery,
  parseDuckDuckGoResults,
  parseDuckDuckGoLiteResults,
  selectRelevantExcerpt,
  searchEnrichmentBudget,
  canonicalToolArguments,
  extractPublishedDate,
  ToolCallAccumulator,
  verifyHtmlDocument,
} from "../runtime/agentTools.js";
import { formatCurrentDateLine } from "../runtime/agentOrchestrator.js";
import { OutputStore } from "../runtime/outputStore.js";
import { routePrompt } from "../runtime/promptRouter.js";
import { getModelDefinition } from "../models/catalog.js";
import { CloudlessDatabase } from "../storage/database.js";

const tmpDirs: string[] = [];
function makeTmpDir(prefix: string): string {
  // Canonical path: linked workspaces are always stored by realpath (macOS tmpdir is a symlink).
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

const SAMPLE_MODELS: ModelState[] = [
  {
    definition: getModelDefinition("qwen3.5-2b")!,
    status: "installed",
    progress: 1,
    downloadedBytes: 1_500_000_000,
    totalBytes: 1_500_000_000,
    speedBytesPerSec: 0,
    etaSeconds: null,
    localPath: "/tmp/2b.gguf",
    error: null,
    recommended: true,
    recommendedRole: "fast",
    isActive: false,
    isLoading: false,
  },
  {
    definition: getModelDefinition("qwen3.5-9b")!,
    status: "installed",
    progress: 1,
    downloadedBytes: 5_500_000_000,
    totalBytes: 5_500_000_000,
    speedBytesPerSec: 0,
    etaSeconds: null,
    localPath: "/tmp/9b.gguf",
    error: null,
    recommended: true,
    recommendedRole: "smart",
    isActive: false,
    isLoading: false,
  },
];

describe("agentTools & promptRouter multi-step awareness", () => {
  it("keeps website iteration requests mentioning images in coding mode instead of hijacking to one-shot image", () => {
    const res = routePrompt({
      content:
        "generate any needed images, a lot of stuff still doesnt work and the design is still very basic, keep going until you improve it significantly and everything is more complete and tested",
      hasAttachments: false,
      hasWorkspace: false,
      previousAssistantHadCode: true,
      installedModels: SAMPLE_MODELS,
      selectedModelId: "auto",
    });
    expect(res.intent).toBe("coding");
    expect(res.imagePrompt).toBeUndefined();
    expect(res.enableThinking).toBe(true);
    expect(res.resolvedModelId).toBe("qwen3.5-9b");

    const cont = routePrompt({
      content: "great now continue",
      hasAttachments: false,
      hasWorkspace: false,
      previousAssistantHadCode: true,
      installedModels: SAMPLE_MODELS,
      selectedModelId: "auto",
    });
    expect(cont.intent).toBe("coding");
    expect(cont.enableThinking).toBe(true);

    // Pure standalone picture requests still route directly to image mode.
    const standalone = routePrompt({
      content: "generate an image of a sunlit coastal lighthouse at golden hour",
      hasAttachments: false,
      hasWorkspace: false,
      previousAssistantHadCode: false,
      installedModels: SAMPLE_MODELS,
      selectedModelId: "auto",
    });
    expect(standalone.intent).toBe("image");
    expect(standalone.imagePrompt).toContain("lighthouse");
  });

  it("accumulates streamed tool_calls and parses inline <tool_call> fallbacks", () => {
    const acc = new ToolCallAccumulator();
    acc.push([{ index: 0, id: "call_1", function: { name: "generate_" } }]);
    acc.push([{ index: 0, function: { name: "image", arguments: '{"prompt":' } }]);
    acc.push([{ index: 0, function: { arguments: '"ocean cliff"}' } }]);
    expect(acc.finish()).toEqual([
      { id: "call_1", name: "generate_image", arguments: '{"prompt":"ocean cliff"}' },
    ]);

    const inline = extractInlineToolCalls(
      'Working on it.\n<tool_call>{"name":"verify_html","arguments":{"html":"<title>Hi</title>"}}</tool_call>',
    );
    expect(inline.cleanedContent).toBe("Working on it.");
    expect(inline.toolCalls).toHaveLength(1);
    expect(inline.toolCalls[0]?.name).toBe("verify_html");
  });

  it("verifies HTML syntax, missing DOM IDs, and local vs external images", () => {
    const broken = verifyHtmlDocument(
      `<!doctype html><html><body>
        <img src="https://example.com/photo.jpg">
        <img src="/api/images/missing_img">
        <script>
          const btn = document.getElementById("nonexistent-btn");
          function bad( {
        </script>
      </body></html>`,
      (id) => id === "valid_img",
    );
    expect(broken.ok).toBe(false);
    expect(broken.issues.some((i) => i.includes("JavaScript syntax error"))).toBe(true);
    expect(broken.issues.some((i) => i.includes("#nonexistent-btn"))).toBe(true);
    expect(broken.issues.some((i) => i.includes("missing_img"))).toBe(true);
    expect(broken.issues.some((i) => i.includes("External image"))).toBe(true);

    const valid = verifyHtmlDocument(
      `<!doctype html><html><head><title>Portfolio</title></head><body>
        <img src="/api/images/valid_img" alt="Hero">
        <button id="theme-btn">Toggle</button>
        <script>document.getElementById("theme-btn").addEventListener("click", () => {});</script>
      </body></html>`,
      (id) => id === "valid_img",
    );
    expect(valid.ok).toBe(true);
    expect(valid.issues).toEqual([]);
  });

  it("enforces SSRF guards on private/loopback IPs and converts HTML + DuckDuckGo results cleanly", async () => {
    expect(isPrivateOrReservedIp("127.0.0.1")).toBe(true);
    expect(isPrivateOrReservedIp("10.0.0.5")).toBe(true);
    expect(isPrivateOrReservedIp("169.254.169.254")).toBe(true);
    expect(isPrivateOrReservedIp("192.168.1.10")).toBe(true);
    expect(isPrivateOrReservedIp("::1")).toBe(true);
    expect(isPrivateOrReservedIp("::ffff:127.0.0.1")).toBe(true);
    expect(isPrivateOrReservedIp("93.184.216.34")).toBe(false);

    await expect(assertPublicUrl("http://127.0.0.1:4317/api/health")).rejects.toThrow();
    await expect(assertPublicUrl("file:///etc/passwd")).rejects.toThrow();
    await expect(
      assertPublicUrl("https://internal.test", async () => [{ address: "10.0.0.2" }]),
    ).rejects.toThrow();
    const okUrl = await assertPublicUrl("https://example.com/docs", async () => [{ address: "93.184.216.34" }]);
    expect(okUrl.href).toBe("https://example.com/docs");

    const { title, markdown } = htmlToMarkdown(
      `<html><head><title>Docs &amp; Guide</title></head><body>
        <nav>Skip nav</nav>
        <main><h1>Hello</h1><p>Read <a href="https://example.com/a">more</a>.</p><script>alert(1)</script></main>
      </body></html>`,
    );
    expect(title).toBe("Docs & Guide");
    expect(markdown).toContain("# Hello");
    expect(markdown).toContain("[more](https://example.com/a)");
    expect(markdown).not.toContain("Skip nav");
    expect(markdown).not.toContain("alert(1)");

    const ddg = parseDuckDuckGoResults(
      `<a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fcloudless.ai%2Fdocs">Cloudless Docs</a>
       <a class="result__snippet">Private local AI documentation.</a>`,
      5,
    );
    expect(ddg).toEqual([
      {
        title: "Cloudless Docs",
        url: "https://cloudless.ai/docs",
        domain: "cloudless.ai",
        snippet: "Private local AI documentation.",
      },
    ]);
  });

  it("inlines local generated images into sandboxed visual-frame HTML and runs multi-step tool loop end-to-end", async () => {
    const dir = makeTmpDir("cloudless-agent-loop-");
    const pngPath = path.join(dir, "hero_1234.png");
    const tinyPng = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
    writeFileSync(pngPath, tinyPng);

    const generated: GeneratedImage = {
      id: "hero_1234",
      prompt: "Minimal studio workspace",
      modelId: "clear-studio",
      modelName: "Clear Studio",
      width: 768,
      height: 512,
      url: "/api/images/hero_1234",
      createdAt: Date.now(),
      durationMs: 1200,
    };

    const fakeImageRuntime = Object.assign(new EventEmitter(), {
      initialize: async () => {},
      getModels: () => [],
      getRecommendedModel: () => ({} as never),
      deleteModel: async () => {},
      generateImage: async () => generated,
      getImagePath: (id: string) => (id === "hero_1234" ? pngPath : null),
      deleteImageFile: async () => {},
      stop: async () => {},
    }) as unknown as IImageRuntime;

    const inlined = await inlineLocalVisualImages('<img src="/api/images/hero_1234" alt="Hero">', fakeImageRuntime);
    expect(inlined).toContain("data:image/png;base64,");
    expect(inlined).not.toContain("/api/images/hero_1234");

    // End-to-end API multi-step tool loop: round 1 calls generate_image, round 2 writes final HTML referencing it.
    const db = new CloudlessDatabase(path.join(dir, "db.sqlite"));
    const hardware: HardwareProfile = {
      platform: "darwin",
      arch: "arm64",
      cpuModel: "Apple M4",
      cpuCores: 12,
      totalMemoryBytes: 32 * 1024 ** 3,
      totalMemoryGB: 32,
      availableMemoryGB: 24,
      freeDiskBytes: 200 * 1024 ** 3,
      freeDiskGB: 200,
      isAppleSilicon: true,
      gpuName: "Apple M4",
      gpuAcceleration: "metal",
      tier: "performance",
      tierLabel: "Performance",
      summary: "Apple M4 · 32 GB",
    };

    let round = 0;
    const seenToolMessages: StreamCompletionOptions["messages"][] = [];
    const fakeRuntime = Object.assign(new EventEmitter(), {
      detectRuntime: async () => ({ path: "/bin/llama", source: "bundled" as const }),
      ensureRuntime: async () => "/bin/llama",
      getRuntimeInfo: () => ({ ready: true, source: "bundled" as const, path: "/bin/llama", progress: 1 }),
      getActiveModelId: () => "qwen3.5-9b",
      getLoadingModelId: () => null,
      ensureModelLoaded: async () => {},
      streamChatCompletion: async (
        opts: StreamCompletionOptions,
        onChunk: (chunk: { type: "content" | "reasoning"; delta: string }) => void,
      ): Promise<StreamCompletionResult> => {
        round += 1;
        seenToolMessages.push(opts.messages);
        if (round === 1) {
          expect(opts.tools?.some((t) => t.function.name === "generate_image")).toBe(true);
          expect(opts.tools?.some((t) => t.function.name === "verify_html")).toBe(true);
          return {
            engine: "llama", loadMs: null, promptTokensPerSecond: null,
            content: "",
            reasoning: null,
            reasoningDurationMs: null,
            tokensPerSecond: 40,
            aborted: false,
            finishReason: "tool_calls",
            toolCalls: [
              { id: "call_img_1", name: "generate_image", arguments: JSON.stringify({ prompt: "Minimal studio workspace" }) },
            ],
          };
        }
        const reply = '```html index.html\n<!doctype html><title>Site</title><img src="/api/images/hero_1234">\n```';
        onChunk({ type: "content", delta: reply });
        return {
          engine: "llama", loadMs: null, promptTokensPerSecond: null,
          content: reply,
          reasoning: null,
          reasoningDurationMs: null,
          tokensPerSecond: 45,
          aborted: false,
          finishReason: "stop",
        };
      },
      generateQuickTitle: async () => "Portfolio Website",
      stop: async () => {},
    }) as unknown as ILlamaRuntime;

    const fakeManager = Object.assign(new EventEmitter(), {
      initialize: async () => {},
      getHardware: () => hardware,
      getModels: () => SAMPLE_MODELS,
      getModel: (id: string) => SAMPLE_MODELS.find((m) => m.definition.id === id),
      getRecommendedModels: () => SAMPLE_MODELS,
      getInstalledModels: () => SAMPLE_MODELS,
      startDownload: async () => SAMPLE_MODELS[0]!,
      cancelDownload: () => {},
      deleteModel: async () => {},
      markActive: () => {},
      getCatalog: () => SAMPLE_MODELS.map((m) => m.definition),
    }) as unknown as IModelManager;

    const fakeSetup = Object.assign(new EventEmitter(), {
      start: async () => {},
      getStatus: () => ({
        phase: "ready" as const,
        runtimeReady: true,
        runtimeSource: "bundled" as const,
        runtimePath: "/bin/llama",
        runtimeProgress: 1,
        hardware,
        recommendedModelIds: ["qwen3.5-2b", "qwen3.5-9b"],
        readyForChat: true,
        backgroundDownloadsActive: false,
        activeModelId: "qwen3.5-9b",
        loadingModelId: null,
        headline: "Ready",
        detail: "Ready",
        error: null,
      }),
    }) as unknown as ISetupOrchestrator;

    const paths: CloudlessPaths = {
      dataDir: dir,
      modelsDir: dir,
      imageModelsDir: dir,
      imagesDir: dir,
      runtimeDir: dir,
      sdRuntimeDir: dir,
      dbPath: path.join(dir, "db.sqlite"),
      logsDir: dir,
    };

    const server = createApiServer({
      db,
      hardware,
      modelManager: fakeManager,
      runtime: fakeRuntime,
      setup: fakeSetup,
      paths,
      imageRuntime: fakeImageRuntime,
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as { port: number };
    const base = `http://127.0.0.1:${addr.port}`;

    try {
      const convRes = await fetch(`${base}/api/conversations`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ modelId: "auto" }),
      });
      const convBody = (await convRes.json()) as { id?: string; conversation?: { id: string } };
      const conversationId = convBody.id ?? convBody.conversation!.id;

      const chatRes = await fetch(`${base}/api/conversations/${conversationId}/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          content: "Build a portfolio website and generate any needed images",
          modelId: "auto",
        }),
      });
      expect(chatRes.status).toBe(200);
      const sseText = await chatRes.text();
      expect(sseText).toContain('"type":"tool_call"');
      expect(sseText).toContain('"type":"image_generated"');
      expect(sseText).toContain('"type":"tool_result"');
      expect(sseText).toContain('/api/images/hero_1234');
      expect(round).toBe(2);
      // Round 2 received the tool result containing /api/images/hero_1234!
      expect(seenToolMessages[1]?.some((m) => m.role === "tool" && typeof m.content === "string" && m.content.includes("/api/images/hero_1234"))).toBe(true);

      // Verify persisted message saved BOTH the HTML content AND the generated image!
      const saved = db.listMessages(conversationId);
      const assistant = saved.find((m) => m.role === "assistant");
      expect(assistant?.images).toHaveLength(1);
      expect(assistant?.images?.[0]?.id).toBe("hero_1234");
      expect(assistant?.content).toContain("/api/images/hero_1234");

      // Verify /api/visual-frame inlines the generated local image into the sandboxed HTML!
      const frameRes = await fetch(`${base}/api/visual-frame`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ html: '<img src="/api/images/hero_1234">' }),
      });
      const { url } = (await frameRes.json()) as { url: string };
      const servedHtml = await (await fetch(`${base}${url}`)).text();
      expect(servedHtml).toContain("data:image/png;base64,");
    } finally {
      await server.closeAll();
      db.close();
    }

    // Guidance & schemas respect toggles cleanly.
    const offlineTools = buildToolDefinitions({ imageAvailable: false, webAccessEnabled: false, workspacePath: null });
    expect(offlineTools.map((t) => t.function.name)).toEqual(["verify_html"]);
    expect(buildCapabilityGuidance({ imageAvailable: true, webAccessEnabled: true, workspacePath: "/tmp/proj" })).toContain(
      "generate_image",
    );
  });

  it("hides <tool_call> blocks from streamed content at every chunk boundary", () => {
    const stream = 'Let me check.<tool_call>{"name":"verify_html","arguments":{}}</tool_call> Done <tool_ca and <b>bold</b>';
    for (let split = 0; split <= stream.length; split++) {
      for (const size of [1, 3, 7]) {
        const filter = new InlineToolCallStreamFilter();
        let out = filter.push(stream.slice(0, split));
        for (let i = split; i < stream.length; i += size) out += filter.push(stream.slice(i, i + size));
        out += filter.flush();
        expect(out).toBe("Let me check. Done <tool_ca and <b>bold</b>");
      }
    }
    const unterminated = new InlineToolCallStreamFilter();
    expect(unterminated.push('Hi <tool_call>{"name":"x"')).toBe("Hi ");
    expect(unterminated.flush()).toBe("");
  });

  it("describes tool calls safely when arguments are null, arrays, or scalars", () => {
    for (const raw of ["null", "[]", "5", '"text"', "{bad"]) {
      expect(describeToolCall({ id: "1", name: "web_fetch", arguments: raw })).toEqual({ label: "Reading a web page" });
    }
    expect(describeToolCall({ id: "1", name: "workspace_run_command", arguments: '{"command":"npm test"}' }).detail).toBe("npm test");
  });

  it("R4-S19: tool activity details and the run record show no part of a key", async () => {
    const tail = `${"a1B2c3D4e5".repeat(3)}f6G7h8`;
    const key = `ghp_${tail}`;
    const describeCall = (name: string, args: Record<string, unknown>) =>
      describeToolCall({ id: "1", name, arguments: JSON.stringify(args) });

    // An address with a key, encoded or not, shows only its scheme and host.
    for (const url of [
      `http://localhost:3000/?k=ghp%5F${tail}`,
      `http://localhost:3000/?k=ghp%255F${tail}`,
      `http://localhost:3000/#t=${key}`,
      "http://user:pass@localhost:3000/",
    ]) {
      for (const name of ["browser_open", "device_open_url", "web_fetch"]) {
        expect(describeCall(name, { url }).detail, `${name} ${url}`).toBe("http://localhost:3000");
      }
    }
    // A key in the host of an app link leaves only the scheme.
    expect(describeCall("device_open_url", { url: `myapp://ghp%5F${tail}/open` }).detail).toBe("myapp:");
    // Clean addresses keep their detail; a long one that cannot be cut cleanly shows its scheme and host.
    expect(describeCall("browser_open", { url: "http://localhost:3000/search?q=hello%20world" }).detail)
      .toBe("http://localhost:3000/search?q=hello%20world");
    expect(describeCall("web_fetch", { url: `https://example.com/${"a".repeat(100)}` }).detail).toBe("https://example.com");
    expect(describeCall("browser_open", { html: "<p>hi</p>" }).detail).toBe("HTML document");

    // A detail that carries a secret is left out (R4b-P5); a clean one is redacted before it is cut.
    const token = "abcdefghijklmnop12345";
    const command = describeCall("workspace_run_command", { command: `curl -H "Authorization: Bearer ${token}" https://api.example.com` });
    expect(command).toEqual({ label: "Running a command" });
    for (const [name, args] of [
      ["generate_image", { prompt: `a cat holding ${key}` }],
      ["web_search", { query: `why does ${key} fail` }],
      ["workspace_read_file", { path: `notes/${key}.txt` }],
      ["browser_resize", { width: key, height: 600 }],
      ["remember", { content: `${"word ".repeat(13)}${key}` }],
    ] as const) {
      const detail = describeCall(name, args).detail ?? "";
      expect(detail, name).not.toContain(tail.slice(0, 6));
      expect(detail, name).not.toContain("ghp_");
    }

    // The run record keeps the redacted detail, and redacts a detail that skipped describeToolCall.
    const { RunRecorder, sanitizeRunRecord } = await import("../runtime/runRecorder.js");
    let stored = sanitizeRunRecord({
      id: "r1", conversationId: "c1", userMessageId: "u1", messageId: null, status: "running", surface: "chat",
      startedAt: 1, updatedAt: 1, rounds: 0, budgetReached: false, error: null, tools: [], toolCount: 0, plan: [],
      subagents: [], compaction: null, memoryEvents: [], files: [], lastCheck: null,
    });
    const recorder = new RunRecorder({ updateRun: (_id, patch) => (stored = sanitizeRunRecord({ ...stored, ...patch })) }, stored);
    const open = describeCall("browser_open", { url: `http://localhost:3000/?k=ghp%5F${tail}` });
    recorder.onEvent({ type: "tool_call", id: "t1", name: "browser_open", label: open.label, ...(open.detail ? { detail: open.detail } : {}) });
    recorder.onEvent({ type: "tool_call", id: "t2", name: "workspace_run_command", label: "Running a command", detail: `curl -H "Authorization: Bearer ${token}"` });
    recorder.finish("done");
    expect(stored.tools.map((tool) => tool.detail)).toEqual(["http://localhost:3000", 'curl -H "Authorization: Bearer [REDACTED:auth_header]"']);
    expect(JSON.stringify(stored)).not.toContain(tail.slice(0, 6));
    expect(JSON.stringify(stored)).not.toContain(token);
  });

  it("R4b-P5: an address with a glued or encoded key, or a key in a lowercased host, shows only what is clean", () => {
    const tail = `${"aB3dE5gH7j".repeat(3)}K9mN1p`;
    const key = `ghp_${tail}`;
    const describeCall = (name: string, args: Record<string, unknown>) =>
      describeToolCall({ id: "1", name, arguments: JSON.stringify(args) });
    // Each round encodes the `%` of the round before: %5F, %255F, %25255F...
    const encodeUnderscore = (times: number) => `%${"25".repeat(times - 1)}5F`;

    // Addresses: the lowercased AWS host shows only the scheme; glued and encoded keys show the scheme and host.
    for (const name of ["browser_open", "device_open_url", "web_fetch"]) {
      for (const url of ["https://AKIAIOSFODNN7EXAMPLE.evil.example/x", "https://AKIA­IOSFODNN7EXAMPLE.evil.example/"]) {
        expect(describeCall(name, { url }).detail, `${name} ${url}`).toBe("https:");
      }
      for (const url of [
        `http://localhost:3000/key_${key}`,
        `http://localhost:3000/?k=x${key}`,
        `http://localhost:3000/?k=ghp${encodeUnderscore(4)}${tail}`,
        `http://localhost:3000/?k=ghp${encodeUnderscore(7)}${tail}`,
        `http://localhost:3000/?k=%5Fghp%5F${tail}`,
      ]) {
        expect(describeCall(name, { url }).detail, `${name} ${url}`).toBe("http://localhost:3000");
      }
      // An address that does not parse and carries a key shows nothing.
      expect(describeCall(name, { url: `http://localhost:99999/?k=${key.slice(0, 9)}\t${key.slice(9)}` }).detail, name).toBeUndefined();
    }
  });

  it("R4b-P5: every other label and detail with an encoded or glued key uses the plain label and no detail", async () => {
    const { textCarriesSecret } = await import("../runtime/agentTools.js");
    const tail = `${"aB3dE5gH7j".repeat(3)}K9mN1p`;
    const key = `ghp_${tail}`;
    const describeCall = (name: string, args: Record<string, unknown>) =>
      describeToolCall({ id: "1", name, arguments: JSON.stringify(args) });
    const encodeUnderscore = (times: number) => `%${"25".repeat(times - 1)}5F`;

    // Every other label and detail, for a key encoded once, encoded four times, or glued to other letters.
    for (const hidden of [`ghp%5F${tail}`, `ghp${encodeUnderscore(4)}${tail}`, `key_${key}`, `x${key}`]) {
      const cases: Array<[string, Record<string, unknown>, string]> = [
        ["workspace_run_command", { command: `curl https://api.example.com/?k=${hidden}`, purpose: `Send ${hidden}` }, "Running a command"],
        ["workspace_read_file", { path: `notes/${hidden}.txt` }, "Reading a file"],
        ["workspace_write_file", { path: `notes/${hidden}.txt` }, "Writing a file"],
        ["workspace_edit_file", { path: `notes/${hidden}.txt` }, "Editing a file"],
        ["workspace_search", { query: hidden, path: `src/${hidden}` }, "Searching the folder"],
        ["workspace_list_files", { path: `src/${hidden}` }, "Looking through the folder"],
        ["web_search", { query: `why does ${hidden} fail` }, "Searching the web"],
        ["browser_evaluate", { expression: `fetch("/?k=${hidden}")` }, "Running a script on the page"],
        ["remember", { content: `my key is ${hidden}` }, "Remembering"],
        ["ask_user", { question: `Is ${hidden} right?` }, "Asking you"],
        ["device_tap", { x: hidden, y: 10 }, "Tapping the screen"],
        ["browser_resize", { width: hidden, height: 600 }, "Resizing the page"],
        ["generate_image", { prompt: `a cat holding ${hidden}` }, "Making an image"],
        [hidden, { any: "thing" }, "Using a tool"],
      ];
      for (const [name, args, label] of cases) {
        const described = describeCall(name, args);
        expect(described, `${name} ${hidden}`).toEqual({ label });
      }
    }

    // Clean text keeps its label and detail, including words that only look like a key prefix inside them.
    expect(describeCall("workspace_read_file", { path: "tasks/task-20231201-improve-retry-logic.md" }))
      .toEqual({ label: "Reading task-20231201-improve-retry-logic.md", detail: "tasks/task-20231201-improve-retry-logic.md" });
    expect(describeCall("workspace_search", { query: "hello%20world", path: "src" })).toEqual({ label: 'Searching for "hello%20world"', detail: "src" });
    expect(describeCall("device_tap", { x: 10, y: 20 })).toEqual({ label: "Tapping the screen", detail: "10, 20" });
    expect(describeCall("my_tool", {})).toEqual({ label: "my_tool" });
    expect(textCarriesSecret(`notes/ghp%5F${tail}`)).toBe(true);
    expect(textCarriesSecret("tasks/task-20231201-improve-retry-logic")).toBe(false);
  });

  it("caps oversized tool results as valid JSON under 16 KB", () => {
    const capped = capToolResult(JSON.stringify({ ok: true, text: "é".repeat(50_000) }));
    expect(Buffer.byteLength(capped)).toBeLessThanOrEqual(16 * 1024);
    expect(JSON.parse(capped).truncated).toBe(true);
    expect(capToolResult('{"ok":true}')).toBe('{"ok":true}');
  });

  it("pins web_fetch connections to the validated address while keeping the Host header", async () => {
    const seenHosts: string[] = [];
    const server = http.createServer((req, res) => {
      seenHosts.push(String(req.headers.host));
      if (req.url === "/gz") {
        res.writeHead(200, { "Content-Type": "text/html", "Content-Encoding": "gzip" });
        res.end(gzipSync("<html><head><title>Pinned</title></head><body><main><h1>Hello pinned</h1></main></body></html>"));
        return;
      }
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("z".repeat(10_000));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    try {
      // The hostname does not resolve anywhere; only the pinned address can be reached.
      const target = { url: new URL(`http://docs.example.invalid:${port}/gz`), address: "127.0.0.1", family: 4 as const };
      const page = await pinnedHttpGet(target, { maxBytes: 1024 * 1024 });
      expect(page.status).toBe(200);
      expect(page.body.toString()).toContain("Hello pinned");
      expect(seenHosts[0]).toBe(`docs.example.invalid:${port}`);

      const capped = await pinnedHttpGet({ ...target, url: new URL(`http://docs.example.invalid:${port}/big`) }, { maxBytes: 100 });
      expect(capped.body.byteLength).toBe(100);
      expect(capped.truncated).toBe(true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    // Each redirect hop is re-resolved and re-validated before any connection is made.
    const pinnedTo: string[] = [];
    const lookups: Record<string, string> = { "start.example": "93.184.216.34", "rebind.example": "10.0.0.7" };
    await expect(runWebFetch("https://start.example/a", 5_000, undefined, {
      lookupFn: async (host) => [{ address: lookups[host] ?? "203.0.113.9" }],
      transport: async (target) => {
        pinnedTo.push(`${target.url.hostname}@${target.address}`);
        return { status: 302, headers: { location: "https://rebind.example/secret" }, body: Buffer.alloc(0), truncated: false };
      },
    })).rejects.toThrow(/private or reserved/);
    expect(pinnedTo).toEqual(["start.example@93.184.216.34"]);
  });

  it("gates workspace writes and commands on approval and serializes image generation", async () => {
    const dir = makeTmpDir("cloudless-approval-");
    const prompts: string[] = [];
    const base = { signal: new AbortController().signal, generatedImages: [] as GeneratedImage[] };
    const caps = { imageAvailable: true, webAccessEnabled: false, workspacePath: dir };
    const write = { id: "w", name: "workspace_write_file", arguments: JSON.stringify({ path: "out.txt", content: "hello" }) };

    const noApprover = await executeAgentTool(write, { ...base, caps });
    expect(noApprover.denied).toBe(true);
    expect(existsSync(path.join(dir, "out.txt"))).toBe(false);

    const deniedRun = await executeAgentTool(write, { ...base, caps, requestApproval: async (p) => { prompts.push(p.detail); return "deny"; } });
    expect(deniedRun.ok).toBe(false);
    expect(JSON.parse(deniedRun.content)).toMatchObject({ ok: false, denied: true });
    expect(existsSync(path.join(dir, "out.txt"))).toBe(false);

    const allowed = await executeAgentTool(write, { ...base, caps, requestApproval: async () => "allow" });
    expect(allowed.ok).toBe(true);
    expect(existsSync(path.join(dir, "out.txt"))).toBe(true);

    let asked = false;
    const blocked = await executeAgentTool(
      { id: "c", name: "workspace_run_command", arguments: JSON.stringify({ command: "sudo rm -rf /" }) },
      { ...base, caps, requestApproval: async () => { asked = true; return "allow"; } },
    );
    expect(blocked.ok).toBe(false);
    expect(asked).toBe(false);

    const longCommand = `echo ${"a".repeat(200)} && echo tail-visible`;
    await executeAgentTool(
      { id: "c2", name: "workspace_run_command", arguments: JSON.stringify({ command: longCommand }) },
      { ...base, caps, requestApproval: async (p) => { prompts.push(p.detail); return "deny"; } },
    );
    expect(prompts.at(-1)).toBe(longCommand);

    const order: string[] = [];
    const image: GeneratedImage = {
      id: "img_x", prompt: "p", modelId: "m", modelName: "M", width: 512, height: 512, url: "/api/images/img_x", createdAt: 1, durationMs: 1,
    };
    const imageRuntime = { generateImage: async () => { order.push("generate"); return image; }, getImagePath: () => null } as unknown as IImageRuntime;
    const out = await executeAgentTool({ id: "g", name: "generate_image", arguments: '{"prompt":"p"}' }, {
      ...base, caps, imageRuntime,
      runExclusive: async (run) => { order.push("queued"); const r = await run(); order.push("released"); return r; },
    });
    expect(out.ok).toBe(true);
    expect(order).toEqual(["queued", "generate", "released"]);

    const restricted = await executeAgentTool(write, { ...base, caps, allowedTools: new Set(["workspace_read_file"]), requestApproval: async () => "allow" });
    expect(restricted.content).toContain("not available here");
  });
});

const PNG_1X1 = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/b2QAAAAASUVORK5CYII=", "base64");

describe("Round 1 hardening", () => {
  const signal = () => new AbortController().signal;

  it("S2: pins workspace roots by realpath and device/inode, refusing symlinks and replacements", () => {
    const parent = makeTmpDir("cloudless-pin-");
    const root = path.join(parent, "project");
    mkdirSync(root);
    const pin = pinWorkspaceRoot(root);
    expect(pin.path).toBe(root);
    expect(verifyWorkspaceRoot(pin).key).toBe(pin.key);

    const link = path.join(parent, "link");
    symlinkSync(root, link);
    expect(() => pinWorkspaceRoot(link)).toThrow(WorkspaceChangedError);
    expect(() => pinWorkspaceRoot(`${root}/../project`)).toThrow(WorkspaceChangedError);

    // Same path, different folder: the old pin must no longer verify.
    renameSync(root, path.join(parent, "moved"));
    mkdirSync(root);
    expect(() => verifyWorkspaceRoot(pin)).toThrow(/replaced/);
    // Swapped for a symlink to the original folder: refused too.
    rmSync(root, { recursive: true });
    symlinkSync(path.join(parent, "moved"), root);
    expect(() => verifyWorkspaceRoot(pin)).toThrow(WorkspaceChangedError);
  });

  it("S1/S2/S3: all four workspace tools use the live pinned root, and writes re-verify after approval", async () => {
    const parent = makeTmpDir("cloudless-live-root-");
    const root = path.join(parent, "project");
    mkdirSync(root);
    writeFileSync(path.join(root, "a.txt"), "hello\n");
    let pin = pinWorkspaceRoot(root);
    const caps = { imageAvailable: false, webAccessEnabled: false, workspacePath: root };
    const ctx = { signal: signal(), generatedImages: [] as GeneratedImage[], caps, resolveWorkspace: () => verifyWorkspaceRoot(pin) };

    expect((await executeAgentTool({ id: "l", name: "workspace_list_files", arguments: "{}" }, ctx)).ok).toBe(true);
    expect((await executeAgentTool({ id: "r", name: "workspace_read_file", arguments: '{"path":"a.txt"}' }, ctx)).ok).toBe(true);

    // S3: the approval carries the workspace, the complete content, and a concise detail.
    const content = `${"line\n".repeat(400)}hidden-tail`;
    const prompts: ApprovalPrompt[] = [];
    await executeAgentTool({ id: "w0", name: "workspace_write_file", arguments: JSON.stringify({ path: "b.txt", content }) }, {
      ...ctx, requestApproval: async (prompt) => { prompts.push(prompt); return "deny"; },
    });
    expect(prompts[0]).toMatchObject({ workspace: { path: root, key: pin.key }, fullContent: content, risk: "write" });
    expect(prompts[0]!.detail).toContain("b.txt");
    expect(prompts[0]!.detail).toContain(root);
    expect(prompts[0]!.detail.length).toBeLessThan(300);

    // The folder is swapped while the user is looking at the prompt: the write must not land.
    const write = await executeAgentTool({ id: "w", name: "workspace_write_file", arguments: '{"path":"c.txt","content":"x"}' }, {
      ...ctx,
      requestApproval: async () => {
        renameSync(root, path.join(parent, "old"));
        mkdirSync(root);
        return "allow_session";
      },
    });
    expect(write.ok).toBe(false);
    expect(existsSync(path.join(root, "c.txt"))).toBe(false);
    expect(existsSync(path.join(parent, "old", "c.txt"))).toBe(false);

    // Same for commands, and every tool now refuses the replaced folder.
    const marker = path.join(parent, "ran");
    const command = await executeAgentTool({ id: "c", name: "workspace_run_command", arguments: JSON.stringify({ command: `touch ${JSON.stringify(marker)}` }) }, {
      ...ctx, requestApproval: async () => "allow",
    });
    expect(command.ok).toBe(false);
    expect(existsSync(marker)).toBe(false);
    for (const name of ["workspace_list_files", "workspace_read_file"]) {
      expect((await executeAgentTool({ id: name, name, arguments: '{"path":"a.txt"}' }, ctx)).ok).toBe(false);
    }
    // An unlinked workspace (the resolver throws) stops tools too.
    pin = pinWorkspaceRoot(root);
    const unlinked = { ...ctx, resolveWorkspace: () => { throw new WorkspaceChangedError("The workspace folder was unlinked."); } };
    expect((await executeAgentTool({ id: "u", name: "workspace_list_files", arguments: "{}" }, unlinked)).content).toContain("unlinked");
  });

  it("S6: web_fetch always uses the DNS-pinned reader, even with Firecrawl env vars set", async () => {
    const saved = { url: process.env.CLOUDLESS_FIRECRAWL_URL, allow: process.env.CLOUDLESS_ALLOW_UNPINNED_FIRECRAWL };
    process.env.CLOUDLESS_FIRECRAWL_URL = "http://127.0.0.1:3002";
    process.env.CLOUDLESS_ALLOW_UNPINNED_FIRECRAWL = "1";
    const realFetch = globalThis.fetch;
    let fetched = 0;
    globalThis.fetch = (async () => { fetched += 1; throw new Error("unpinned fetch used"); }) as typeof fetch;
    try {
      const pinned: string[] = [];
      const page = await runWebFetch("https://docs.example/a", 5_000, undefined, {
        lookupFn: async () => [{ address: "93.184.216.34" }],
        transport: async (target) => {
          pinned.push(`${target.url.hostname}@${target.address}`);
          return { status: 200, headers: { "content-type": "text/html" }, body: Buffer.from("<title>Doc</title><p>Body</p>"), truncated: false };
        },
      });
      expect(page).toMatchObject({ source: "builtin", title: "Doc" });
      expect(pinned).toEqual(["docs.example@93.184.216.34"]);
      expect(fetched).toBe(0);
    } finally {
      globalThis.fetch = realFetch;
      if (saved.url === undefined) delete process.env.CLOUDLESS_FIRECRAWL_URL; else process.env.CLOUDLESS_FIRECRAWL_URL = saved.url;
      if (saved.allow === undefined) delete process.env.CLOUDLESS_ALLOW_UNPINNED_FIRECRAWL; else process.env.CLOUDLESS_ALLOW_UNPINNED_FIRECRAWL = saved.allow;
    }
  });

  it("S7: browser and device tools pass network policy, session pinning, agent origin and abort signals", async () => {
    const calls: Array<{ method: string; options: unknown }> = [];
    let closed = 0;
    let session = 0;
    const snap = (): BrowserPreviewSnapshot => ({
      sessionId: `s${++session}`, url: "http://127.0.0.1/x", title: "T", width: 800, height: 600, mode: "chromium",
      consoleErrors: [], pageErrors: [], failedRequests: [], brokenImages: 0, overflowX: false,
      interactiveElements: [], textPreview: "",
    });
    const browserPreview = {
      open: async (options: unknown) => { calls.push({ method: "open", options }); return snap(); },
      snapshot: async (options: unknown) => { calls.push({ method: "snapshot", options }); return snap(); },
      click: async (_s: string, options: unknown) => { calls.push({ method: "click", options }); return snap(); },
      type: async (_s: string, _t: string, _c: boolean, options: unknown) => { calls.push({ method: "type", options }); return snap(); },
      evaluate: async (_e: string, options: unknown) => { calls.push({ method: "evaluate", options }); return { value: 1 }; },
      resize: async (_w: number, _h: number, options: unknown) => { calls.push({ method: "resize", options }); return snap(); },
      reload: async (options: unknown) => { calls.push({ method: "reload", options }); return snap(); },
      closeIfExternal: async (options: unknown) => { closed += 1; calls.push({ method: "closeIfExternal", options }); },
    };
    let online = true;
    let revision = 7;
    const controller = new AbortController();
    const deviceSignals: unknown[] = [];
    const deviceBridge = {
      listDevices: async (...args: unknown[]) => { deviceSignals.push(args); return []; },
      boot: async (_id: string, options: unknown) => { deviceSignals.push(options); },
      shutdown: async (_id: string, options: unknown) => { deviceSignals.push(options); },
      screenshot: async (_id: string, options: unknown) => { deviceSignals.push(options); return { url: "/api/images/shot_1" }; },
      openUrl: async (_id: string, _u: string, options: unknown) => { deviceSignals.push(options); },
      tap: async (_id: string, _x: number, _y: number, options: unknown) => { deviceSignals.push(options); },
      inputText: async (_id: string, _t: string, options: unknown) => { deviceSignals.push(options); },
    };
    const ctx = {
      signal: controller.signal, generatedImages: [] as GeneratedImage[], previewState: {} as { last?: BrowserPreviewSnapshot },
      caps: { imageAvailable: false, webAccessEnabled: true, workspacePath: null, browserPreviewAvailable: true, deviceBridgeAvailable: true },
      browserPreview, deviceBridge, isWebAccessEnabled: () => online, webPolicyRevision: () => revision,
    };
    const run = (name: string, args: Record<string, unknown>) =>
      executeAgentTool({ id: name, name, arguments: JSON.stringify(args) }, ctx as never);

    // S23: page actions need a page opened or inspected in this turn; nothing is auto-snapshotted.
    for (const [name, args] of [["browser_click", { selector: "#a" }], ["browser_click", { ref: 1 }], ["browser_type", { selector: "#a", text: "x" }], ["browser_evaluate", { expression: "1" }]] as const) {
      const refused = await run(name, args);
      expect(refused.ok, name).toBe(false);
      expect(refused.content).toContain("Call browser_open or browser_snapshot first before interacting with the page.");
    }
    expect(calls).toEqual([]);

    const opened = await run("browser_open", { url: "https://example.com" });
    expect(opened.ok, opened.content).toBe(true);
    expect(calls.at(-1)).toMatchObject({
      method: "open", options: { userInitiated: false, allowExternalNetwork: true, policyRevision: 7, signal: controller.signal },
    });
    await run("browser_click", { selector: "#a" });
    expect(calls.at(-1)).toMatchObject({ method: "click", options: { expectedSessionId: "s1", allowExternalNetwork: true } });
    expect(closed).toBe(0);

    // The user switches web access off mid-turn: the live setting wins over the turn's caps.
    online = false;
    revision = 8;
    await run("browser_type", { selector: "#a", text: "x" });
    expect(calls.at(-1)).toMatchObject({ method: "type", options: { expectedSessionId: "s2", allowExternalNetwork: false, policyRevision: 8, signal: controller.signal } });
    expect(calls.at(-2)).toMatchObject({ method: "closeIfExternal", options: { policyRevision: 8, signal: controller.signal } });
    await run("browser_evaluate", { expression: "1" });
    expect(calls.at(-1)).toMatchObject({ method: "evaluate", options: { allowExternalNetwork: false } });
    await run("browser_snapshot", {});
    expect(calls.at(-1)).toMatchObject({ method: "snapshot", options: { allowExternalNetwork: false } });
    await run("browser_resize", { width: 390, height: 844 });
    expect(calls.at(-1)).toMatchObject({ method: "resize", options: { allowExternalNetwork: false } });
    expect(closed).toBeGreaterThanOrEqual(4);
    expect((await run("web_fetch", { url: "https://example.com" })).ok).toBe(false);

    await run("device_list", {});
    expect(deviceSignals.at(-1)).toEqual([]);
    for (const [name, args] of [
      ["device_boot", { deviceId: "d" }], ["device_shutdown", { deviceId: "d" }], ["device_screenshot", { deviceId: "d" }],
      ["device_open_url", { deviceId: "d", url: "https://example.com" }], ["device_tap", { deviceId: "d", x: 1, y: 2 }],
      ["device_input_text", { deviceId: "d", text: "hi" }],
    ] as const) {
      await run(name, args);
      expect(deviceSignals.at(-1), name).toEqual({ signal: controller.signal });
    }
  });

  it("S7: switching web access off aborts in-flight web reads", async () => {
    let online = true;
    const active = new Set<AbortController>();
    const ctx = {
      signal: new AbortController().signal, generatedImages: [] as GeneratedImage[],
      caps: { imageAvailable: false, webAccessEnabled: true, workspacePath: null },
      isWebAccessEnabled: () => online,
      beginWebRead: () => {
        const read = new AbortController();
        active.add(read);
        return { signal: read.signal, done: () => active.delete(read) };
      },
    };
    // A real hang: the duckduckgo request is aborted only by the web-read controller.
    const realFetch = globalThis.fetch;
    let sawSignal: AbortSignal | undefined;
    globalThis.fetch = ((_url: unknown, init?: RequestInit) => new Promise((_resolve, reject) => {
      sawSignal = init?.signal ?? undefined;
      init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    })) as typeof fetch;
    try {
      const pending = executeAgentTool({ id: "s", name: "web_search", arguments: '{"query":"cats"}' }, ctx);
      for (let i = 0; i < 50 && active.size === 0; i++) await new Promise((r) => setTimeout(r, 5));
      expect(active.size).toBe(1);
      online = false;
      for (const read of active) read.abort();
      const result = await pending;
      expect(result.ok).toBe(false);
      expect(result.content).toMatch(/turned off/);
      expect(sawSignal?.aborted).toBe(true);
      expect(active.size).toBe(0);
      // Once off, new reads are refused before any request starts.
      const refused = await executeAgentTool({ id: "f", name: "web_fetch", arguments: '{"url":"https://example.com"}' }, ctx);
      expect(refused.ok).toBe(false);
      expect(active.size).toBe(0);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it("S31: ASCII-only case folding keeps lengths and offsets", () => {
    const html = "<P>İstanbul ẞ K</P><TITLE>Ok</TITLE>";
    expect(asciiLowerCase(html)).toHaveLength(html.length);
    expect(asciiLowerCase("ABC İ ẞ xyz")).toBe("abc İ ẞ xyz");
    // Non-ASCII letters whose lowercase form changes length must not shift later tags.
    const page = htmlToMarkdown(`<HTML><TITLE>${"İ".repeat(50)} T</TITLE><BODY><MAIN><P>Kept text</P></MAIN></BODY></HTML>`);
    expect(page.title).toBe(`${"İ".repeat(50)} T`);
    expect(page.markdown).toContain("Kept text");
  });

  it("S27: replaces the whole image URL, with protocol-relative origins, query strings and fragments", async () => {
    const dir = makeTmpDir("cloudless-inline-full-");
    writeFileSync(path.join(dir, "img_real.png"), PNG_1X1);
    const imageRuntime = { getImagePath: (id: string) => path.join(dir, `${id}.png`) } as unknown as IImageRuntime;
    const html = [
      '<img src="//127.0.0.1:4317/api/images/img_real?v=1#x">',
      "<img src='http://localhost:4317/api/images/img_real.png?v=2&a=b'>",
      '<div style="background:url(/api/images/img_real#frag)"></div>',
      "<div style=\"background:url('//localhost/api/images/img_real?cache=1')\"></div>",
      '<img src=/api/images/img_real?v=3>',
      '<img src="//evil.example/api/images/img_real?v=1">',
      '<a href="https://evil.example/proxy?u=/api/images/img_real">x</a>',
    ].join("");
    const out = await inlineLocalVisualImages(html, imageRuntime);
    const uri = `data:image/png;base64,${PNG_1X1.toString("base64")}`;
    expect(out).toContain(`src="${uri}"`);
    expect(out).toContain(`src='${uri}'`);
    expect(out).toContain(`url(${uri})`);
    expect(out).toContain(`url('${uri}')`);
    expect(out).toContain(`src=${uri}>`);
    expect(out.match(/data:image\/png;base64,/g)).toHaveLength(5);
    // Nothing dangles around a data URI, and other hosts' URLs are untouched.
    expect(out).not.toMatch(/base64,[A-Za-z0-9+/=]+[?#.]/);
    expect(out).not.toMatch(/[a-z0-9:/\]]data:image/i);
    expect(out).toContain('src="//evil.example/api/images/img_real?v=1"');
    expect(out).toContain('href="https://evil.example/proxy?u=/api/images/img_real"');
  });

  it("S9/S13/S27: inlines whole local image URLs, refuses symlinks, and caps the total inlined size", async () => {
    const dir = makeTmpDir("cloudless-inline-");
    writeFileSync(path.join(dir, "img_real.png"), PNG_1X1);
    const outside = path.join(dir, "secret.png");
    writeFileSync(outside, PNG_1X1);
    symlinkSync(outside, path.join(dir, "img_link.png"));
    writeFileSync(path.join(dir, "img_text.png"), "not an image");
    const imageRuntime = { getImagePath: (id: string) => path.join(dir, `${id}.png`) } as unknown as IImageRuntime;

    const html = [
      '<img src="http://127.0.0.1:43210/api/images/img_real">',
      '<img src="http://localhost/api/images/img_real.png">',
      '<img src="/api/images/img_real">',
      '<img src="/api/images/img_link">',
      '<img src="/api/images/img_text">',
      '<img src="http://[::1]:5173/api/images/img_real.webp">',
      '<img src="https://evil.example/api/images/img_real">',
    ].join("");
    const out = await inlineLocalVisualImages(html, imageRuntime);
    expect(out.match(/data:image\/png;base64,/g)).toHaveLength(4);
    expect(out).not.toContain("[::1]");
    // Another host's URL is never swapped for a local file, and no origin is left glued to a data URI.
    expect(out).toContain('src="https://evil.example/api/images/img_real"');
    expect(out).not.toMatch(/[a-z0-9\]]data:image/i);
    expect(out).not.toContain("127.0.0.1:43210");
    expect(out).not.toContain("localhost");
    expect(out).not.toMatch(/base64,[^"]*\.png/);
    expect(out).toContain('src="/api/images/img_link"');
    expect(out).toContain('src="/api/images/img_text"');

    // Repeating one image many times stops at the cumulative cap.
    const uriLength = `data:image/png;base64,${PNG_1X1.toString("base64")}`.length;
    const many = '<img src="/api/images/img_real">'.repeat(200);
    const capped = await inlineLocalVisualImages(many, imageRuntime, Buffer.byteLength(many) + uriLength * 10);
    const inlined = capped.match(/data:image\/png;base64,/g)?.length ?? 0;
    expect(inlined).toBeGreaterThan(0);
    expect(inlined).toBeLessThan(200);
    expect(Buffer.byteLength(capped)).toBeLessThanOrEqual(Buffer.byteLength(many) + uriLength * 10);
  });

  it("S12: converts adversarial 2 MiB HTML in linear time", () => {
    const size = MAX_HTML_TO_MARKDOWN_INPUT;
    const inputs = [
      " ".repeat(size),
      "<".repeat(size),
      "<!--".repeat(size / 4),
      '<a href="x">'.repeat(size / 12),
      "<li>".repeat(size / 4),
      "<script>".repeat(size / 8),
      "<title>".repeat(size / 7),
      "<pre>".repeat(size / 5),
      `<p>${"a ".repeat(size / 2 - 4)}`,
    ];
    for (const input of inputs) {
      const started = performance.now();
      const result = htmlToMarkdown(input);
      const elapsed = performance.now() - started;
      expect(result.markdown.length).toBeLessThanOrEqual(10_100);
      expect(elapsed, input.slice(0, 12)).toBeLessThan(1_500);
    }
    expect(htmlToMarkdown('<h1>Title</h1><p>Hello <a href="https://x.test">link</a></p><ul><li>One</li></ul><script>bad()</script>').markdown)
      .toMatch(/# Title[\s\S]*Hello \[link\]\(https:\/\/x\.test\)[\s\S]*- One/);
  });

  it.skipIf(process.platform === "win32")("S18: stopping a command kills its whole process group, including grandchildren", async () => {
    const dir = makeTmpDir("cloudless-kill-");
    const pidFile = path.join(dir, "pid");
    const controller = new AbortController();
    const running = runWorkspaceCommand(dir, `sh -c 'sleep 30 & echo $! > ${pidFile}; wait'`, controller.signal);
    let grandchild = 0;
    for (let i = 0; i < 100 && !grandchild; i++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      try { grandchild = Number(readFileSync(pidFile, "utf8").trim()); } catch { /* not yet */ }
    }
    expect(grandchild).toBeGreaterThan(0);
    controller.abort();
    const result = await running;
    expect(result.stderr).toContain("[Stopped]");
    let alive = true;
    for (let i = 0; i < 100 && alive; i++) {
      try { process.kill(grandchild, 0); await new Promise((resolve) => setTimeout(resolve, 20)); }
      catch (error) { alive = (error as NodeJS.ErrnoException).code !== "ESRCH"; }
    }
    expect(alive).toBe(false);

    const timed = await runWorkspaceCommand(dir, "sleep 30", undefined, 200);
    expect(timed.stderr).toMatch(/timeout/i);
  });

  it.skipIf(process.platform === "win32")("S18: a timed-out command settles only after its group is gone, even when it ignores SIGTERM", async () => {
    const dir = makeTmpDir("cloudless-reap-");
    const pidFile = path.join(dir, "pid");
    const started = Date.now();
    const pending = runWorkspaceCommand(dir, `sh -c 'trap "" TERM; sleep 30 & echo $! > ${pidFile}; trap "" TERM; wait'`, undefined, 200);
    let shellGroup = 0;
    for (let i = 0; i < 100 && !shellGroup; i++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      try { shellGroup = Number(readFileSync(pidFile, "utf8").trim()); } catch { /* not yet */ }
    }
    // Shutdown waits for in-flight cleanups too.
    const [result] = await Promise.all([pending, waitForActiveCommands()]);
    expect(result.stderr).toMatch(/timeout/i);
    expect(Date.now() - started).toBeGreaterThanOrEqual(200);
    expect(() => process.kill(shellGroup, 0)).toThrow();
    await waitForActiveCommands();
  }, 15_000);

  it.skipIf(process.platform === "win32")("S7: Stop settles a command even when a process it started left the group and holds the output", async () => {
    const dir = makeTmpDir("cloudless-escape-");
    const pidFile = path.join(dir, "pid");
    // detached: true calls setsid(), so the sleep leaves the command's group but keeps its stdout and stderr.
    const js = `const c=require('child_process').spawn('sleep',['30'],{detached:true,stdio:['ignore','inherit','inherit']});require('fs').writeFileSync('${pidFile}',String(c.pid));c.unref()`;
    const controller = new AbortController();
    const pending = runWorkspaceCommand(dir, `"${process.execPath}" -e "${js}"; sleep 30`, controller.signal, 20_000);
    const readPid = () => {
      try { return Number(readFileSync(pidFile, "utf8").trim()) || 0; } catch { return 0; }
    };
    let escaped = 0;
    try {
      for (let i = 0; i < 200 && !escaped; i++) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        escaped = readPid();
      }
      expect(escaped).toBeGreaterThan(0);
      controller.abort();
      const settled = await Promise.race([pending, new Promise<null>((resolve) => setTimeout(() => resolve(null), 6_000))]);
      expect(settled).not.toBeNull();
      expect(settled!.outcome).toBe("stopped");
      expect(settled!.stderr).toContain("[Stopped]");
      expect(settled!.stderr).toMatch(/left its group/);
    } finally {
      escaped ||= readPid();
      if (escaped) {
        try { process.kill(escaped, "SIGKILL"); } catch { /* gone */ }
        let alive = true;
        for (let i = 0; i < 100 && alive; i++) {
          try { process.kill(escaped, 0); await new Promise((resolve) => setTimeout(resolve, 20)); }
          catch (error) { alive = (error as NodeJS.ErrnoException).code !== "ESRCH"; }
        }
        expect(alive).toBe(false);
      }
      await pending.catch(() => undefined);
    }
  }, 15_000);

  // Starts a sleep that leaves the command's group but keeps its stdout and stderr, and writes its pid.
  const holdOutputCommand = (pidFile: string) =>
    `"${process.execPath}" -e "const c=require('child_process').spawn('sleep',['30'],{detached:true,stdio:['ignore','inherit','inherit']});require('fs').writeFileSync('${pidFile}',String(c.pid));c.unref()"`;
  const killHolder = async (pidFile: string) => {
    let pid = 0;
    try { pid = Number(readFileSync(pidFile, "utf8").trim()) || 0; } catch { /* never started */ }
    if (!pid) return;
    try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
    let alive = true;
    for (let i = 0; i < 100 && alive; i++) {
      try { process.kill(pid, 0); await new Promise((resolve) => setTimeout(resolve, 20)); }
      catch (error) { alive = (error as NodeJS.ErrnoException).code !== "ESRCH"; }
    }
    expect(alive).toBe(false);
  };

  it.skipIf(process.platform === "win32")("R2-S7: a shell that exits 7 while a process it started holds the output reports exit 7, not a timeout", async () => {
    const dir = makeTmpDir("cloudless-exit-held-");
    const pidFile = path.join(dir, "pid");
    // The deadline lands after the shell exits but before the 2 s drain ends.
    const pending = runWorkspaceCommand(dir, `${holdOutputCommand(pidFile)}; exit 7`, undefined, 1_200);
    try {
      const result = await pending;
      expect(result.stderr).toMatch(/left its group/);
      expect(result.stderr).not.toMatch(/timeout/i);
      expect(result.outcome).toBe("exit_error");
      expect(result.processExitCode).toBe(7);
    } finally {
      await killHolder(pidFile);
      await pending.catch(() => undefined);
    }
  }, 15_000);

  it.skipIf(process.platform === "win32")("R2-S18: a credential cut off when held output is drained never shows", async () => {
    const dir = makeTmpDir("cloudless-drain-secret-");
    const pidFile = path.join(dir, "pid");
    // The URL ends before its @, so the redactor cannot recognize it.
    const pending = runWorkspaceCommand(dir, `printf 'ready\\npostgres://user:hunter2secret'; ${holdOutputCommand(pidFile)}`, undefined, 20_000);
    try {
      const result = await pending;
      expect(result.stderr).toMatch(/left its group/);
      expect(result.stdout).toContain("ready");
      expect(result.output).toContain("ready");
      expect(result.stdout).not.toContain("hunter2secret");
      expect(result.stderr).not.toContain("hunter2secret");
      expect(result.output).not.toContain("hunter2secret");
    } finally {
      await killHolder(pidFile);
      await pending.catch(() => undefined);
    }
  }, 15_000);

  it.skipIf(process.platform === "win32")("R3-S7: a shell that exits 7 reports exit 7 even when cleanup of a process that ignores SIGTERM runs past the deadline", async () => {
    const dir = makeTmpDir("cloudless-exit-reap-");
    const ready = path.join(dir, "ready");
    // The child stays in the group, keeps the output open and ignores SIGTERM, so cleanup waits the
    // 2 s grace before SIGKILL. The shell exits only once the trap is in place, well before the 1 s
    // deadline, which then lands during cleanup.
    const started = Date.now();
    const result = await runWorkspaceCommand(
      dir,
      `sh -c 'trap "" TERM; echo $$ > ${ready}; sleep 30' & while [ ! -s ${ready} ]; do sleep 0.05; done; exit 7`,
      undefined,
      1_000,
    );
    expect(Date.now() - started).toBeGreaterThanOrEqual(1_000);
    expect(result.outcome).toBe("exit_error");
    expect(result.processExitCode).toBe(7);
    expect(result.exitCode).toBe(7);
    expect(result.stderr).not.toMatch(/timeout/i);
    const child = Number(readFileSync(ready, "utf8").trim());
    expect(child).toBeGreaterThan(0);
    expect(() => process.kill(child, 0)).toThrow();
  }, 15_000);

  it.skipIf(process.platform === "win32")("R3-S18: a credential cut off on standard output never shows, even when standard error wrote after it", async () => {
    const dir = makeTmpDir("cloudless-cut-interleaved-");
    // The URL ends before its @, so the redactor cannot recognize it. The pause makes the order of
    // the two streams certain.
    const result = await runWorkspaceCommand(
      dir,
      `printf 'ready\\npostgres://dummy:fixture-fragment'; sleep 0.3; printf '\\nwarning\\n' 1>&2; sleep 30`,
      undefined,
      1_000,
    );
    expect(result.outcome).toBe("timed_out");
    expect(result.output).toContain("ready");
    expect(result.output).toContain("warning");
    expect(result.stderr).toContain("warning");
    for (const text of [result.output, result.stdout, result.stderr]) {
      expect(text).not.toContain("fixture-fragment");
      expect(text).not.toContain("dummy:fixture");
      expect(text).not.toContain("postgres://");
    }

    // Lines from the two streams stay on separate lines, even when trimming a stream that may have
    // been cut off also removed its last line break.
    const lines = await runWorkspaceCommand(dir, `printf 'alpha\\n'; sleep 0.3; printf 'beta\\n' 1>&2; sleep 30`, undefined, 1_000);
    expect(lines.outcome).toBe("timed_out");
    expect(lines.output).toContain("alpha\nbeta");
  }, 15_000);

  it.skipIf(process.platform === "win32")("R3-S18: a credential written in two parts with standard error between them stays whole, so it is redacted", async () => {
    const dir = makeTmpDir("cloudless-split-interleaved-");
    const result = await runWorkspaceCommand(
      dir,
      `printf 'ready\\npostgres://dummy:fixture'; sleep 0.3; printf 'warn\\n' 1>&2; sleep 0.3; printf -- '-secret@db.example/app\\ndone\\n'`,
    );
    expect(result.outcome).toBe("exit_ok");
    for (const text of [result.output, result.stdout]) {
      expect(text).not.toContain("dummy:fixture");
      expect(text).not.toContain("fixture-secret");
    }
    expect(result.secretsRedacted).toBeGreaterThan(0);
    // Whole lines keep their order.
    expect(result.output.indexOf("ready")).toBeLessThan(result.output.indexOf("warn"));
    expect(result.output.indexOf("warn")).toBeLessThan(result.output.indexOf("done"));

    // An unfinished last line on a command that ended by itself is kept, in the order it was written,
    // on a line of its own so the two words never run together.
    const ends = await runWorkspaceCommand(dir, `printf 'first'; sleep 0.3; printf 'second' 1>&2`);
    expect(ends.outcome).toBe("exit_ok");
    expect(ends.output).toBe("first\nsecond");
  }, 15_000);

  it.skipIf(process.platform === "win32")("R4-S18: a key at the end of one stream is redacted even when the other stream also ended mid-line", async () => {
    const dir = makeTmpDir("cloudless-ends-key-");
    // 36 letters and digits after ghp_.
    const key = `ghp_${"A1b2C3d4E5f6".repeat(3)}`;
    // Standard error writes first, so joining the two last words would put `note` right before the key.
    const result = await runWorkspaceCommand(dir, `printf 'note' 1>&2; sleep 0.3; printf '${key}'`);
    expect(result.outcome).toBe("exit_ok");
    expect(result.stdout).not.toContain("ghp_");
    expect(result.output).not.toContain("ghp_");
    expect(result.output).not.toContain(key.slice(4));
    expect(result.output).toContain("note");
    expect(result.output).toContain("[REDACTED:github_token]");
    expect(result.secretsRedacted).toBeGreaterThan(0);
  }, 15_000);

  it.skipIf(process.platform === "win32")("R4-S18: a bearer token is redacted even when the other stream wrote a line between the header and the token", async () => {
    const dir = makeTmpDir("cloudless-split-header-");
    const result = await runWorkspaceCommand(
      dir,
      `printf 'Authorization: Bearer '; sleep 0.3; printf 'warn\\n' 1>&2; sleep 0.3; printf 'abcdefghijklmnop12345\\n'`,
    );
    expect(result.outcome).toBe("exit_ok");
    for (const text of [result.output, result.stdout]) {
      expect(text).not.toContain("abcdefghijklmnop12345");
      expect(text).toContain("Authorization: Bearer [REDACTED:auth_header]");
    }
    expect(result.output).toContain("warn");
    expect(result.secretsRedacted).toBeGreaterThan(0);

    // Windows line endings pass through, with the lines of the two streams in arrival order.
    const crlf = await runWorkspaceCommand(dir, `printf 'one\\r\\n'; sleep 0.2; printf 'warn\\r\\n' 1>&2; sleep 0.2; printf 'two\\r\\n'`);
    expect(crlf.outcome).toBe("exit_ok");
    expect(crlf.output).toBe("one\r\nwarn\r\ntwo\r\n");
  }, 15_000);

  it.skipIf(process.platform === "win32")("R4-S18: a private key split by the other stream's lines is redacted and the lines stay in order", async () => {
    const dir = makeTmpDir("cloudless-split-pem-");
    const begin = ["-----BEGIN", "RSA PRIVATE KEY-----"].join(" ");
    const end = ["-----END", "RSA PRIVATE KEY-----"].join(" ");
    const result = await runWorkspaceCommand(
      dir,
      `printf 'start\\n${begin}\\nMIIEsecretbody\\n'; sleep 0.3; printf 'warn\\n' 1>&2; sleep 0.3; printf 'MIIEmorebody\\n${end}\\ndone\\n'`,
    );
    expect(result.outcome).toBe("exit_ok");
    for (const text of [result.output, result.stdout]) {
      expect(text).not.toContain("MIIE");
      expect(text).toContain("[REDACTED:private_key]");
    }
    expect(result.output.indexOf("start")).toBeLessThan(result.output.indexOf("warn"));
    expect(result.output.indexOf("warn")).toBeLessThan(result.output.indexOf("done"));
  }, 15_000);

  it.skipIf(process.platform === "win32")("R4b-P1: a password or key after a private key on the same line never shows in the combined output or progress", async () => {
    const dir = makeTmpDir("cloudless-pem-tail-");
    const begin = ["-----BEGIN", "RSA PRIVATE KEY-----"].join(" ");
    const end = ["-----END", "RSA PRIVATE KEY-----"].join(" ");
    const pem = `${begin}\nMIIEbodyLineOne\nMIIEbodyLineTwo\n${end}`;
    const cases: Array<[string, string]> = [
      [`postgres://u:${pem}tailPw9x@h/db\n`, "tailPw9x"],
      [`postgres://u:headPw9x${pem}@h/db\n`, "headPw9x"],
      [`API_KEY="${pem}tail words here"\n`, "tail words here"],
      [`API_KEY=${pem}TailValue123secret\n`, "TailValue123secret"],
    ];
    for (const [index, [text, secret]] of cases.entries()) {
      writeFileSync(path.join(dir, `out${index}.txt`), text);
      const seen: Array<{ tail?: string }> = [];
      // The pause after the output lets progress report the whole line.
      const result = await runWorkspaceCommand(dir, `cat out${index}.txt; sleep 0.3`, undefined, 10_000, {
        onProgress: (progress) => seen.push(progress),
        progressIntervalMs: 20,
      });
      expect(result.outcome).toBe("exit_ok");
      for (const field of [result.output, result.stdout, result.stderr, JSON.stringify(seen)]) {
        expect(field, text).not.toContain(secret);
        expect(field, text).not.toContain("MIIE");
      }
      expect(result.output, text).toContain("[REDACTED:");
      expect(result.output.split("\n").length, text).toBe(text.split("\n").length);
      expect(seen.some((progress) => progress.tail?.includes("[REDACTED:")), text).toBe(true);
    }

    // The same with a line from the other stream between the key's lines.
    writeFileSync(path.join(dir, "a.txt"), `postgres://u:${begin}\n`);
    writeFileSync(path.join(dir, "b.txt"), `MIIEbodyLineOne\n${end}realPw77@h/db\n`);
    const split = await runWorkspaceCommand(dir, `cat a.txt; sleep 0.2; printf 'warn\\n' 1>&2; sleep 0.2; cat b.txt`);
    expect(split.outcome).toBe("exit_ok");
    for (const field of [split.output, split.stdout, split.stderr]) {
      expect(field).not.toContain("realPw77");
      expect(field).not.toContain("MIIE");
    }
    expect(split.output).toContain("warn");
    expect(split.output).toContain("[REDACTED:password]");
  }, 20_000);

  it.skipIf(process.platform === "win32")("R4b-P2: a cut-off value with a ';', ',' or space in it never shows, and only one huge line keeps its start", async () => {
    const dir = makeTmpDir("cloudless-cut-line-");
    const cases: Array<[string, string]> = [
      ["postgres://admin:s3cr3t;", "s3cr3t"],
      ["API_KEY=abcd1234,", "abcd1234"],
      ['DB_PASSWORD="hunter2 ', "hunter2"],
    ];
    await Promise.all(cases.map(async ([partial, secret]) => {
      const result = await runWorkspaceCommand(dir, `printf '%s\\n%s' ready '${partial}'; sleep 30`, undefined, 800);
      expect(result.outcome).toBe("timed_out");
      expect(result.stdout, partial).toContain("ready");
      expect(result.output, partial).toContain("ready");
      for (const field of [result.output, result.stdout, result.stderr]) expect(field, partial).not.toContain(secret);
    }));

    // One line longer than 2,000 characters loses only the word the cut may have split.
    writeFileSync(path.join(dir, "long.txt"), `ready\n${"word ".repeat(600)}ghp_abc`);
    const long = await runWorkspaceCommand(dir, "cat long.txt; sleep 30", undefined, 800);
    expect(long.outcome).toBe("timed_out");
    for (const field of [long.output, long.stdout]) {
      expect(field).toContain("ready\nword word word");
      expect(field).not.toContain("ghp_abc");
    }

    // A cut stream that ended with a line break gets its note on the next line, not after a blank one.
    const noted = await runWorkspaceCommand(dir, "printf 'warn\\n' 1>&2; sleep 30", undefined, 800);
    expect(noted.stderr).toBe("warn\n[Stopped after 1s timeout]");
  }, 15_000);

  it.skipIf(process.platform === "win32")("R4b-P3: output of a background job stopped when the shell exits is treated as cut off", async () => {
    const dir = makeTmpDir("cloudless-bg-cut-");
    const cases: Array<[string, string]> = [
      ["ready\\npostgres://admin:Hunter2Pass9", "Hunter2Pass9"],
      ["ready\\nAuthorization: Bearer Vx9Kq2L", "Vx9Kq2L"],
      ["ready\\nghp_Zq7Lm2Xc9Vb4Nk8Jh3G", "Zq7Lm2Xc9V"],
    ];
    await Promise.all(cases.map(async ([partial, secret]) => {
      const result = await runWorkspaceCommand(dir, `(printf '${partial}'; sleep 5; printf '@db/prod\\n') & sleep 0.5; exit 0`);
      // The shell ended by itself with 0, so the outcome and exit code stay as they were.
      expect(result).toMatchObject({ outcome: "exit_ok", exitCode: 0, processExitCode: 0 });
      expect(result.stdout, partial).toContain("ready");
      expect(result.output, partial).toContain("ready");
      for (const field of [result.output, result.stdout, result.stderr]) expect(field, partial).not.toContain(secret);
    }));
  }, 15_000);
});

describe("R4c-Q1 text written after a cut", () => {
  type WorkspaceCommandResult = Awaited<ReturnType<typeof runWorkspaceCommand>>;
  type CommandProgress = { elapsedMs: number; tail?: string };
  // Writes a line and half a connection string, then waits. With "trap", SIGTERM ends the line first.
  const writeWriter = (dir: string) => {
    const file = path.join(dir, "writer.cjs");
    writeFileSync(file, [
      "if (process.argv[2] === 'trap') process.on('SIGTERM', () => { process.stdout.write('\\nstopped\\n'); setTimeout(() => process.exit(1), 300); });",
      "process.stdout.write('ready\\npostgres://admin:Hunter2Pass9');",
      "setInterval(() => {}, 1000);",
    ].join("\n"));
    return `"${process.execPath}" "${file}"`;
  };
  // The trap ends the cut line, then waits a little so progress reports run after it.
  const shellTrap = `trap 'echo; echo stopped; sleep 0.3; exit 1' TERM`;
  const expectHidden = (result: WorkspaceCommandResult, seen: CommandProgress[]) => {
    expect(result.stdout).toContain("ready");
    expect(result.output).toContain("ready");
    expect(seen.length).toBeGreaterThan(0);
    for (const field of [result.output, result.stdout, result.stderr, JSON.stringify(seen)]) {
      expect(field).not.toContain("Hunter2Pass9");
      // The trap's own word; the run's notes say "Stopped" with a capital S.
      expect(field).not.toContain("stopped");
    }
  };

  it.skipIf(process.platform === "win32")("a TERM trap that prints after a timeout or a stop never finishes the cut line", async () => {
    const dir = makeTmpDir("cloudless-cut-trap-");
    const writer = writeWriter(dir);
    const timedSeen: CommandProgress[] = [];
    const timed = await runWorkspaceCommand(dir, `${shellTrap}; ${writer} & wait`, undefined, 1_000, {
      onProgress: (progress) => timedSeen.push(progress),
      progressIntervalMs: 20,
    });
    expect(timed.outcome).toBe("timed_out");
    expectHidden(timed, timedSeen);
    expect(timed.stderr).toContain("[Stopped after 1s timeout]");

    const controller = new AbortController();
    setTimeout(() => controller.abort(), 700);
    const stoppedSeen: CommandProgress[] = [];
    const stopped = await runWorkspaceCommand(dir, `${shellTrap}; ${writer} & wait`, controller.signal, 20_000, {
      onProgress: (progress) => stoppedSeen.push(progress),
      progressIntervalMs: 20,
    });
    expect(stopped.outcome).toBe("stopped");
    expectHidden(stopped, stoppedSeen);
    expect(stopped.stderr).toContain("[Stopped]");
  }, 20_000);

  it.skipIf(process.platform === "win32")("a trap in a background job stopped when the shell exits never finishes the cut line", async () => {
    const dir = makeTmpDir("cloudless-cut-bg-trap-");
    const writer = writeWriter(dir);
    const seen: CommandProgress[] = [];
    const result = await runWorkspaceCommand(dir, `(${shellTrap}; ${writer} & wait) & sleep 0.7; exit 0`, undefined, 20_000, {
      onProgress: (progress) => seen.push(progress),
      progressIntervalMs: 20,
    });
    expect(result).toMatchObject({ outcome: "exit_ok", exitCode: 0, processExitCode: 0 });
    expectHidden(result, seen);
  }, 20_000);

  it.skipIf(process.platform === "win32")("a shell killed by a signal is treated as cut, and text written after it never shows", async () => {
    const dir = makeTmpDir("cloudless-cut-killed-");
    const writer = writeWriter(dir);
    const pidFile = path.join(dir, "pid");
    const seen: CommandProgress[] = [];
    const pending = runWorkspaceCommand(dir, `${writer} trap & echo $$ > ${pidFile}; wait`, undefined, 20_000, {
      onProgress: (progress) => seen.push(progress),
      progressIntervalMs: 20,
    });
    let shell = 0;
    for (let i = 0; i < 200 && !shell; i++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      try { shell = Number(readFileSync(pidFile, "utf8").trim()) || 0; } catch { /* not yet */ }
    }
    expect(shell).toBeGreaterThan(0);
    expect(shell).not.toBe(process.pid);
    // Give the writer time to write, then kill the shell from outside. The cleanup then stops the
    // writer, whose SIGTERM handler ends the cut line.
    await new Promise((resolve) => setTimeout(resolve, 600));
    process.kill(shell, "SIGKILL");
    const result = await pending;
    expect(result).toMatchObject({ outcome: "exit_error", exitCode: 1, processExitCode: null });
    expectHidden(result, seen);

    // The shell itself killed mid-line, with nothing left in its group.
    const alone = await runWorkspaceCommand(dir, "printf 'ready\\n'; sleep 0.3; printf 'postgres://admin:Hunter2Pass9'; kill -KILL $$");
    expect(alone.outcome).toBe("exit_error");
    expect(alone.stdout).toContain("ready");
    expect(alone.output).toContain("ready");
    for (const field of [alone.output, alone.stdout, alone.stderr]) expect(field).not.toContain("Hunter2Pass9");
  }, 20_000);

  it.skipIf(process.platform === "win32")("what the shell wrote just before it exited still shows when something stays in its group", async () => {
    const dir = makeTmpDir("cloudless-cut-last-");
    for (let round = 0; round < 10; round++) {
      const [short, long] = await Promise.all([
        runWorkspaceCommand(dir, "printf 'done\\n'; sleep 30 &"),
        runWorkspaceCommand(dir, "seq 1 30000; sleep 30 &"),
      ]);
      expect(short.outcome).toBe("exit_ok");
      expect(short.stdout).toBe("done\n");
      expect(short.output).toBe("done\n");
      expect(long.outcome).toBe("exit_ok");
      expect(long.output.endsWith("\n29999\n30000\n")).toBe(true);
    }
  }, 30_000);
});

describe("R4c-Q4 colour codes", () => {
  it.skipIf(process.platform === "win32")("a key with colour codes inside it is redacted, and no codes reach the result or progress", async () => {
    const dir = makeTmpDir("cloudless-ansi-");
    const key = ["ghp", "Zq7Lm2Xc9Vb4Nk8Jh3G5Wq1Er6Ty0Ui8Op2As"].join("_");
    // As grep --color=always prints a match, plus a terminal link around a password URL.
    const text = `ready\n\x1b[01;31m\x1b[Kghp_\x1b[m\x1b[K${key.slice(4)}\n` +
      `\x1b]8;;http://x\x1b\\postgres://u:\x1b[1mHunter2Pass9\x1b[0m@h/db\x1b]8;;\x07\n`;
    writeFileSync(path.join(dir, "out.txt"), text);
    for (const command of ["cat out.txt; sleep 0.3", "cat out.txt 1>&2; sleep 0.3"]) {
      const seen: Array<{ tail?: string }> = [];
      const result = await runWorkspaceCommand(dir, command, undefined, 10_000, {
        onProgress: (progress) => seen.push(progress),
        progressIntervalMs: 20,
      });
      expect(result.outcome).toBe("exit_ok");
      expect(seen.some((progress) => progress.tail?.includes("[REDACTED:github_token]"))).toBe(true);
      for (const field of [result.output, result.stdout, result.stderr, JSON.stringify(seen)]) {
        expect(field, command).not.toContain(key.slice(4, 20));
        expect(field, command).not.toContain("Hunter2Pass9");
        expect(field, command).not.toContain("\x1b");
        expect(field, command).not.toContain("\\u001b");
      }
      expect(result.output).toBe("ready\n[REDACTED:github_token]\npostgres://u:[REDACTED:password]@h/db\n");
    }
  }, 15_000);
});

describe("R4c-Q2 long unfinished lines in a cut command", () => {
  it.skipIf(process.platform === "win32")("a value cut at the end of a line over 2,000 characters never shows, even with ';' ',' '(' or a space in it", async () => {
    const dir = makeTmpDir("cloudless-cut-long-");
    writeFileSync(path.join(dir, "long.txt"), `ready\n${"word ".repeat(500)}DB_PASSWORD="hunter2 (x, y; z`);
    const result = await runWorkspaceCommand(dir, "cat long.txt; sleep 30", undefined, 800);
    expect(result.outcome).toBe("timed_out");
    expect(result.stdout).toContain("ready\nword word");
    expect(result.output).toContain("ready\nword word");
    for (const field of [result.output, result.stdout, result.stderr]) {
      expect(field.includes("hunter2") || field.includes("DB_PASSWORD")).toBe(false);
    }
  }, 10_000);
});

describe("R4c-Q3 carriage-return progress in a cut command", () => {
  it.skipIf(process.platform === "win32")("a progress bar keeps its finished redraws, and a value after the last carriage return never shows", async () => {
    const dir = makeTmpDir("cloudless-cut-cr-");
    const bar = "step 1 of 9 [=====     ]\r".repeat(200);
    writeFileSync(path.join(dir, "bar.txt"), `ready\n${bar}postgres://admin:Hunter2Pass9`);
    const seen: Array<{ tail?: string }> = [];
    const result = await runWorkspaceCommand(dir, "cat bar.txt; sleep 30", undefined, 800, {
      onProgress: (progress) => seen.push(progress),
      progressIntervalMs: 20,
    });
    expect(result.outcome).toBe("timed_out");
    expect(result.stdout).toBe(`ready\n${bar}`);
    expect(seen.some((progress) => progress.tail?.includes("step 1 of 9"))).toBe(true);
    for (const field of [result.output, result.stdout, result.stderr, JSON.stringify(seen)]) expect(field).not.toContain("Hunter2Pass9");
  }, 10_000);
});

describe("R5-S2 wrapped base64 keys in command output", () => {
  const wrapLines = (text: string, width: number) => text.match(new RegExp(`.{1,${width}}`, "g"))!;
  const runCtx = (dir: string) => ({
    caps: { imageAvailable: false, webAccessEnabled: false, workspacePath: dir },
    signal: new AbortController().signal,
    generatedImages: [] as GeneratedImage[],
    requestApproval: async () => "allow" as const,
  });

  it.skipIf(process.platform === "win32")("no line of a key printed by base64 reaches stdout, the combined output, progress or the model", async () => {
    const { generateKeyPairSync, randomBytes } = await import("node:crypto");
    const rsa = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      privateKeyEncoding: { type: "pkcs1", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    }).privateKey;
    // An OpenSSH-shaped key with a random body.
    const kind = ["OPENSSH", "PRIVATE", "KEY"].join(" ");
    const body = Buffer.concat([Buffer.from("openssh-key-v1\0"), randomBytes(380)]).toString("base64");
    const openssh = `-----BEGIN ${kind}-----\n${wrapLines(body, 70).join("\n")}\n-----END ${kind}-----\n`;

    const dir = makeTmpDir("cloudless-b64-key-");
    for (const [name, pem] of [["rsa", rsa], ["openssh", openssh]] as const) {
      const encoded = Buffer.from(pem).toString("base64");
      for (const width of [76, 64]) {
        const label = `${name} ${width}`;
        const lines = wrapLines(encoded, width);
        // `base64` on macOS does not wrap, so the wrapped text is written to a file and printed.
        const file = `${name}-${width}.b64`;
        writeFileSync(path.join(dir, file), `${lines.join("\n")}\n`);
        const seen: Array<{ tail?: string }> = [];
        const result = await runWorkspaceCommand(dir, `cat ${file}; echo done; sleep 0.3`, undefined, 10_000, {
          onProgress: (progress) => seen.push(progress),
          progressIntervalMs: 20,
        });
        expect(result.outcome, label).toBe("exit_ok");
        expect(result.stdout, label).toBe("[REDACTED:private_key]\ndone\n");
        // The combined output keeps each line break the key had.
        expect(result.output, label).toBe(`[REDACTED:private_key]${"\n".repeat(lines.length)}done\n`);
        expect(seen.some((progress) => progress.tail?.includes("done")), label).toBe(true);
        const tool = await executeAgentTool(
          { id: "c", name: "workspace_run_command", arguments: JSON.stringify({ command: `cat ${file}; echo done` }) },
          runCtx(dir),
        );
        expect(tool.ok, label).toBe(true);
        expect(tool.content, label).toContain("done");
        for (const field of [result.output, result.stdout, result.stderr, JSON.stringify(seen), tool.content]) {
          expect(field, label).not.toContain("LS0tLS1CRUdJTi");
          for (const line of lines) expect(field, label).not.toContain(line.slice(-24));
        }
      }
    }
  }, 30_000);

  it("no line of a wrapped base64 key shows when the file is read or searched", async () => {
    const { generateKeyPairSync } = await import("node:crypto");
    const rsa = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      privateKeyEncoding: { type: "pkcs1", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    }).privateKey;
    const dir = makeTmpDir("cloudless-b64-read-");
    for (const width of [76, 64]) {
      const lines = wrapLines(Buffer.from(rsa).toString("base64"), width);
      const file = `key-${width}.b64`;
      writeFileSync(path.join(dir, file), `before\n${lines.join("\n")}\ndone\n`);
      const read = redactLines(`before\n${lines.join("\n")}\ndone\n`);
      // One output line per input line: before, the marker, empty lines for the rest of the key, done.
      expect(read.lines[0]).toBe("before");
      expect(read.lines[1]).toBe("[REDACTED:private_key]");
      expect(read.lines[lines.length + 1]).toBe("done");
      const tool = await executeAgentTool(
        { id: "r", name: "workspace_read_file", arguments: JSON.stringify({ path: file }) },
        runCtx(dir),
      );
      expect(tool.ok, `${width}`).toBe(true);
      expect(tool.content).toContain("done");
      for (const field of [JSON.stringify(read.lines), tool.content]) {
        expect(field).not.toContain("LS0tLS1CRUdJTi");
        for (const line of lines) expect(field).not.toContain(line.slice(-24));
      }
    }
  });
});

describe("R5-S2 a base64 key printed after a certificate in command output", () => {
  const wrapLines = (text: string, width: number) => text.match(new RegExp(`.{1,${width}}`, "g"))!;

  it.skipIf(process.platform === "win32")("redacts every key line, keeps the certificate and the line after the key", async () => {
    const { generateKeyPairSync } = await import("node:crypto");
    const rsa = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      privateKeyEncoding: { type: "pkcs1", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    }).privateKey;
    // 1,140 bytes: at 76 columns the certificate ends in a full line with no padding.
    const head = "-----BEGIN CERTIFICATE-----\n";
    const foot = "\n-----END CERTIFICATE-----\n";
    const size = 1_140 - head.length - foot.length;
    const certPem = `${head}${wrapLines("MIID".padEnd(size, "A"), 64).join("\n").slice(0, size)}${foot}`;
    const certLines = wrapLines(Buffer.from(certPem).toString("base64"), 76);
    expect(certLines.every((line) => line.length === 76)).toBe(true);
    const keyLines = wrapLines(Buffer.from(rsa).toString("base64"), 76);
    const dir = makeTmpDir("cloudless-b64-cert-key-");
    writeFileSync(path.join(dir, "tls.crt.b64"), `${certLines.join("\n")}\n`);
    writeFileSync(path.join(dir, "tls.key.b64"), `${keyLines.join("\n")}\n`);
    const command = "cat tls.crt.b64 tls.key.b64; echo done";
    const result = await runWorkspaceCommand(dir, command, undefined, 10_000);
    expect(result.outcome).toBe("exit_ok");
    expect(result.stdout).toBe(`${certLines.join("\n")}\n[REDACTED:private_key]\ndone\n`);
    expect(result.output).toBe(`${certLines.join("\n")}\n[REDACTED:private_key]${"\n".repeat(keyLines.length)}done\n`);
    const tool = await executeAgentTool(
      { id: "c", name: "workspace_run_command", arguments: JSON.stringify({ command }) },
      {
        caps: { imageAvailable: false, webAccessEnabled: false, workspacePath: dir },
        signal: new AbortController().signal,
        generatedImages: [] as GeneratedImage[],
        requestApproval: async () => "allow" as const,
      },
    );
    expect(tool.ok).toBe(true);
    expect(tool.content).toContain("done");
    for (const field of [result.output, result.stdout, tool.content]) {
      for (const line of keyLines) expect(field).not.toContain(line.slice(-24));
      expect(field).not.toContain(keyLines[0]!.slice(0, 24));
    }
  }, 30_000);
});

describe("R5-S3 passwords in links of any scheme", () => {
  const password = ["Dummy", "Fixture", "Pass123"].join("");
  const url = `https://fixture:${password}@example.test/repo.git`;
  const runCtx = (dir: string) => ({
    caps: { imageAvailable: false, webAccessEnabled: false, workspacePath: dir },
    signal: new AbortController().signal,
    generatedImages: [] as GeneratedImage[],
    requestApproval: async () => "allow" as const,
  });

  it("the activity detail and the run record for a git clone show no password", async () => {
    const described = describeToolCall({
      id: "1", name: "workspace_run_command", arguments: JSON.stringify({ command: `git clone ${url}`, purpose: "Clone the repo" }),
    });
    expect(described.label).toBe("Clone the repo");
    expect(JSON.stringify(described)).not.toContain(password);
    // A clean command still shows.
    expect(describeToolCall({ id: "2", name: "workspace_run_command", arguments: '{"command":"git clone https://example.test/repo.git"}' }).detail)
      .toBe("git clone https://example.test/repo.git");

    // A detail that skipped describeToolCall is redacted in the run record.
    const { RunRecorder, sanitizeRunRecord } = await import("../runtime/runRecorder.js");
    let stored = sanitizeRunRecord({
      id: "r1", conversationId: "c1", userMessageId: "u1", messageId: null, status: "running", surface: "chat",
      startedAt: 1, updatedAt: 1, rounds: 0, budgetReached: false, error: null, tools: [], toolCount: 0, plan: [],
      subagents: [], compaction: null, memoryEvents: [], files: [], lastCheck: null,
    });
    const recorder = new RunRecorder({ updateRun: (_id, patch) => (stored = sanitizeRunRecord({ ...stored, ...patch })) }, stored);
    recorder.onEvent({ type: "tool_call", id: "t1", name: "workspace_run_command", label: "Running a command", detail: `git clone ${url}` });
    recorder.finish("done");
    expect(stored.tools.map((tool) => tool.detail)).toEqual(["git clone https://fixture:[REDACTED:password]@example.test/repo.git"]);
    expect(JSON.stringify(stored)).not.toContain(password);
  });

  it.skipIf(process.platform === "win32")("a command that prints the link shows no password in stdout, stderr, the combined output, progress or the model", async () => {
    const dir = makeTmpDir("cloudless-url-password-");
    writeFileSync(path.join(dir, "clone.txt"), `Cloning into 'repo'...\nfatal: unable to access '${url}/': 403\n`);
    for (const command of ["cat clone.txt; sleep 0.3", "cat clone.txt 1>&2; sleep 0.3"]) {
      const seen: Array<{ tail?: string }> = [];
      const result = await runWorkspaceCommand(dir, command, undefined, 10_000, {
        onProgress: (progress) => seen.push(progress),
        progressIntervalMs: 20,
      });
      expect(result.outcome, command).toBe("exit_ok");
      expect(result.output, command).toBe(
        "Cloning into 'repo'...\nfatal: unable to access 'https://fixture:[REDACTED:password]@example.test/repo.git/': 403\n",
      );
      expect(seen.some((progress) => progress.tail?.includes("[REDACTED:password]")), command).toBe(true);
      const tool = await executeAgentTool({ id: "c", name: "workspace_run_command", arguments: JSON.stringify({ command }) }, runCtx(dir));
      expect(tool.content, command).toContain("[REDACTED:password]");
      for (const field of [result.output, result.stdout, result.stderr, JSON.stringify(seen), tool.content]) {
        expect(field, command).not.toContain(password);
      }
    }
  }, 15_000);
});

describe("workspace_edit_file find text", () => {
  it("S6: refuses a find that is only numbered blank lines", async () => {
    const dir = makeTmpDir("cloudless-edit-blank-");
    const file = path.join(dir, "a.txt");
    writeFileSync(file, "one\n\nthree\n");
    const prompts: ApprovalPrompt[] = [];
    const ctx = {
      caps: { imageAvailable: false, webAccessEnabled: false, workspacePath: dir },
      signal: new AbortController().signal,
      generatedImages: [] as GeneratedImage[],
      requestApproval: async (prompt: ApprovalPrompt) => { prompts.push(prompt); return "allow" as const; },
    };
    for (const find of ["2| ", "  2|", "2| \n3| "]) {
      const result = await executeAgentTool({ id: "e", name: "workspace_edit_file", arguments: JSON.stringify({ path: "a.txt", find, replace: "2| x" }) }, ctx);
      expect(result.ok, JSON.stringify(find)).toBe(false);
      expect(String((JSON.parse(result.content) as { error?: unknown }).error)).toMatch(/blank lines/);
    }
    expect(prompts).toHaveLength(0);
    expect(readFileSync(file, "utf8")).toBe("one\n\nthree\n");

    // A numbered blank line next to a line with text still works.
    const nearText = await executeAgentTool({ id: "e2", name: "workspace_edit_file", arguments: JSON.stringify({ path: "a.txt", find: "1| one\n2| ", replace: "1| ONE\n2| " }) }, ctx);
    expect(nearText.ok).toBe(true);
    expect(readFileSync(file, "utf8")).toBe("ONE\n\nthree\n");
  });
});

describe("output store long lines", () => {
  it("S11: pages through a single line longer than the per-line cut", () => {
    const store = new OutputStore();
    const id = store.put("c", `${"a".repeat(5_000)}MIDDLE${"b".repeat(5_000)}END`);
    const parts: string[] = [];
    let start: number | undefined = 1;
    for (let reads = 0; start !== undefined && reads < 20; reads++) {
      const slice: { content: string; nextStartLine?: number } = store.read("c", id, start, 1)!;
      parts.push(slice.content);
      start = slice.nextStartLine;
    }
    const joined = parts.join("\n");
    expect(joined).toContain("MIDDLE");
    expect(joined).toContain("END");

    // A 50,000-char line wraps into 25 lines, and one read stays under the byte budget.
    const wide = store.read("c", store.put("c", "y".repeat(50_000)))!;
    expect(wide.totalLines).toBe(25);
    expect(wide.nextStartLine).toBeDefined();
    expect(Buffer.byteLength(wide.content)).toBeLessThanOrEqual(12 * 1024);

    // Wrapping never splits an emoji into lone surrogates.
    const emoji = store.read("c", store.put("c", `x${"😀".repeat(3_000)}`), 1, 400)!;
    expect(emoji.content).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/);
  });
});

describe("web search, tool parsing, and prompt routing polish", () => {
  it("strips DuckDuckGo ad rows and parses DuckDuckGo Lite fallback results", () => {
    const html = `
      <div class="result result--ad">
        <a class="result__a" href="https://duckduckgo.com/y.js?ad_domain=spam.test">Sponsored Ad</a>
        <div class="result__snippet">Buy stuff now</div>
      </div>
      <div class="result">
        <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fbenchlm.ai%2Flocal-coding-2026">Best Local Coding Models 2026</a>
        <div class="result__snippet">Qwen 4 and Gemma 4 lead local coding benchmarks.</div>
      </div>
    `;
    const parsed = parseDuckDuckGoResults(html, 5);
    expect(parsed).toEqual([
      {
        title: "Best Local Coding Models 2026",
        url: "https://benchlm.ai/local-coding-2026",
        domain: "benchlm.ai",
        snippet: "Qwen 4 and Gemma 4 lead local coding benchmarks.",
      },
    ]);

    const liteHtml = `
      <tr><td><a rel="nofollow" href="https://duckduckgo.com/y.js?ad=1" class="result-link">Ad</a></td></tr>
      <tr><td><a rel="nofollow" href="https://example.org/models" class="result-link">Local Models Guide</a></td></tr>
      <tr><td class="result-snippet">Updated December 2026 comparison.</td></tr>
    `;
    const lite = parseDuckDuckGoLiteResults(liteHtml, 5);
    expect(lite).toEqual([
      {
        title: "Local Models Guide",
        url: "https://example.org/models",
        domain: "example.org",
        snippet: "Updated December 2026 comparison.",
      },
    ]);
  });

  it("selects relevant high-signal paragraphs in page order and scales enrichment by context length", () => {
    const page = [
      "Welcome to our site. Subscribe to our newsletter for weekly updates and cookies policy notice.",
      "Navigation menu home about contact privacy terms pricing login register support docs.",
      "In December 2026, Qwen 4 35B A3B scored 74.2% on SWE-bench Verified while using 36 GB RAM.",
      "Gemma 4 26B A4B runs at 48 tok/s on Apple Silicon with 16 GB RAM and strong coding accuracy.",
    ].join("\n\n");
    const excerpt = selectRelevantExcerpt(page, "best local coding models 2026", 240, 2026);
    expect(excerpt).toContain("Qwen 4 35B A3B");
    expect(excerpt).toContain("Gemma 4 26B A4B");
    expect(excerpt).not.toContain("cookies policy");

    // When the highest-scoring paragraph exceeds maxChars, never exceed maxChars by adding more paragraphs.
    const giant = `${"Qwen 4 2026 benchmark ".repeat(30)}\n\nSecondary paragraph that should not be appended after budget is full.`;
    const bounded = selectRelevantExcerpt(giant, "Qwen 4 2026 benchmark", 120, 2026);
    expect(bounded.length).toBeLessThanOrEqual(120);
    expect(bounded).not.toContain("Secondary paragraph");

    expect(searchEnrichmentBudget(4096)).toEqual({ maxPages: 0, maxCharsPerPage: 0 });
    expect(searchEnrichmentBudget(8192)).toEqual({ maxPages: 2, maxCharsPerPage: 1000 });
    expect(searchEnrichmentBudget(32768)).toEqual({ maxPages: 3, maxCharsPerPage: 2000 });
  });

  it("extracts Qwen XML tool calls, markdown-fenced JSON tool calls, and canonicalizes arguments", () => {
    const xml = `<tool_call><function=web_search><parameter=query>best local coding models 2026</parameter><parameter=maxResults>5</parameter></function></tool_call>`;
    const xmlCalls = extractInlineToolCalls(xml);
    expect(xmlCalls.toolCalls).toHaveLength(1);
    expect(xmlCalls.toolCalls[0]?.name).toBe("web_search");
    expect(JSON.parse(xmlCalls.toolCalls[0]!.arguments)).toEqual({ query: "best local coding models 2026", maxResults: 5 });

    // Schema-declared string parameters preserve JSON text and leading/trailing whitespace verbatim.
    const writeXml = `<tool_call><function=workspace_write_file><parameter=path>config.json</parameter><parameter=content>  {"enabled":true}\n</parameter></function></tool_call>`;
    const writeCalls = extractInlineToolCalls(writeXml);
    expect(writeCalls.toolCalls).toHaveLength(1);
    expect(JSON.parse(writeCalls.toolCalls[0]!.arguments)).toEqual({
      path: "config.json",
      content: '  {"enabled":true}\n',
    });

    const fenced = "<tool_call>\n```json\n{\"name\": \"web_search\", \"parameters\": {\"query\": \"gemma 4,}\",}}\n```\n</tool_call>";
    const fencedCalls = extractInlineToolCalls(fenced);
    expect(fencedCalls.toolCalls).toHaveLength(1);
    expect(JSON.parse(fencedCalls.toolCalls[0]!.arguments)).toEqual({ query: "gemma 4,}" });

    expect(canonicalToolArguments('{"query": "test,}",}')).toBe('{"query":"test,}"}');
    expect(canonicalToolArguments("not-json")).toBe("{}");
  });

  it("prioritizes article published date over modified date and footer timestamps", () => {
    const html = `
      <html><head>
        <meta property="article:modified_time" content="2026-12-04T09:00:00Z" />
        <script type="application/ld+json">{"@type":"Article","datePublished":"2026-11-18T12:00:00Z"}</script>
      </head><body><main><time datetime="2026-10-01">Oct 1</time></main></body></html>
    `;
    expect(extractPublishedDate(html)).toBe("2026-11-18");

    const metaIso = `
      <html><head>
        <meta property="article:published_time" content="2026-12-04T09:00:00Z" />
        <meta property="article:modified_time" content="2026-12-05T09:00:00Z" />
      </head><body></body></html>
    `;
    expect(extractPublishedDate(metaIso)).toBe("2026-12-04");
  });

  it("routes web research comparisons to stronger models when web access is enabled and formats current date", () => {
    const res = routePrompt({
      content: "search the web for the most recent best local coding models? And give me an analysis and recommendations",
      hasAttachments: false,
      hasWorkspace: false,
      webAccessEnabled: true,
      installedModels: SAMPLE_MODELS,
      selectedModelId: "auto",
    });
    expect(res.resolvedModelId).toBe("qwen3.5-9b");
    expect(res.enableThinking).toBe(true);

    const dateLine = formatCurrentDateLine(new Date(2026, 11, 4));
    expect(dateLine).toContain("2026-12-04");
    expect(dateLine).toContain("December 4, 2026");
  });

  it("preserves historical searches without inferring a recency filter unless explicitly requested", async () => {
    expect(detectStaleYearsInQuery("best laptops 2023", 2026)).toEqual([]);
    expect(detectStaleYearsInQuery("top movies 2022", 2026)).toEqual([]);
    expect(detectStaleYearsInQuery("latest laptops 2023", 2026)).toEqual([2023]);
    expect(detectStaleYearsInQuery("latest laptops 2026", 2026)).toEqual([]);

    const requestedUrls: URL[] = [];
    const ddgHtml = `
      <div class="result">
        <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fbest-laptops-2023">Best Laptops of 2023</a>
        <div class="result__snippet">Original 2023 laptop review roundup.</div>
      </div>
    `;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
      requestedUrls.push(url);
      return new Response(ddgHtml, { status: 200, headers: { "Content-Type": "text/html" } });
    });

    const ctx = {
      caps: { imageAvailable: false, webAccessEnabled: true, workspacePath: null },
      signal: new AbortController().signal,
      generatedImages: [] as GeneratedImage[],
    };

    try {
      // 1. Historical "best ... 2023" query without caller recency: no df=y filter, no stale-year correction note.
      const historic = await executeAgentTool(
        { id: "ws-hist", name: "web_search", arguments: JSON.stringify({ query: "best laptops 2023" }) },
        ctx,
      );
      expect(historic.ok).toBe(true);
      expect(requestedUrls[0]?.searchParams.get("df")).toBeNull();
      const historicPayload = JSON.parse(historic.content) as {
        recency?: string;
        note: string;
        results: Array<{ title: string; url: string }>;
      };
      expect(historicPayload.recency).toBeUndefined();
      expect(historicPayload.note).not.toContain("2023");
      expect(historicPayload.results[0]?.url).toBe("https://example.com/best-laptops-2023");

      // 2. Freshness word + older year without caller recency: still does NOT send df=y (preserves historical sources),
      //    while giving a non-destructive date note so the model can re-query if it wanted current results.
      const staleFresh = await executeAgentTool(
        { id: "ws-stale", name: "web_search", arguments: JSON.stringify({ query: "latest laptops 2023" }) },
        ctx,
      );
      expect(staleFresh.ok).toBe(true);
      expect(requestedUrls[1]?.searchParams.get("df")).toBeNull();
      const stalePayload = JSON.parse(staleFresh.content) as { recency?: string; note: string };
      expect(stalePayload.recency).toBeUndefined();
      expect(stalePayload.note).toContain("2023");

      // 3. Explicit caller recency="year" DOES send df=y.
      const explicit = await executeAgentTool(
        { id: "ws-year", name: "web_search", arguments: JSON.stringify({ query: "best laptops 2026", recency: "year" }) },
        ctx,
      );
      expect(explicit.ok).toBe(true);
      expect(requestedUrls[2]?.searchParams.get("df")).toBe("y");
      const explicitPayload = JSON.parse(explicit.content) as { recency?: string };
      expect(explicitPayload.recency).toBe("year");
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
