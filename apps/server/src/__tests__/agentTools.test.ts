import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { gzipSync } from "node:zlib";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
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
  isPrivateOrReservedIp,
  parseDuckDuckGoResults,
  ToolCallAccumulator,
  verifyHtmlDocument,
} from "../runtime/agentTools.js";
import { routePrompt } from "../runtime/promptRouter.js";
import { getModelDefinition } from "../models/catalog.js";
import { CloudlessDatabase } from "../storage/database.js";

const tmpDirs: string[] = [];
function makeTmpDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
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
      { title: "Cloudless Docs", url: "https://cloudless.ai/docs", snippet: "Private local AI documentation." },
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
      expect(describeToolCall({ id: "1", name: "web_fetch", arguments: raw })).toEqual({ label: "Reading webpage" });
    }
    expect(describeToolCall({ id: "1", name: "workspace_run_command", arguments: '{"command":"npm test"}' }).detail).toBe("npm test");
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
