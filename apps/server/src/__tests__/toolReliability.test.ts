import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { IBrowserPreviewController, ToolCallRecord } from "../engineTypes.js";
import {
  buildToolDefinitions, canonicalToolArguments, executeAgentTool, extractInlineToolCalls,
  groupToolCallsForExecution, isReadOnlyParallelSafeTool, parseToolArguments,
  verifyHtmlDocument, type AgentCapabilities, type ToolExecutionContext,
} from "../runtime/agentTools.js";
import { OutputStore } from "../runtime/outputStore.js";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const allCaps: AgentCapabilities = {
  imageAvailable: true, webAccessEnabled: true, workspacePath: "/", localComputerAvailable: true,
  browserPreviewAvailable: true, deviceBridgeAvailable: true, subagentsAvailable: true,
  memoryAvailable: true, pastChatsAvailable: true, workflowsAvailable: true, planAvailable: true,
  clarifyAvailable: true, connectionNames: ["test"],
};

function workspace(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "cloudless-tool-reliability-")));
  tempDirs.push(dir);
  writeFileSync(join(dir, "present.txt"), "first line\nsecond line\n");
  return dir;
}

function context(extra: Partial<ToolExecutionContext> = {}): ToolExecutionContext {
  return {
    caps: { imageAvailable: false, webAccessEnabled: false, workspacePath: null },
    signal: new AbortController().signal,
    generatedImages: [],
    ...extra,
  };
}

function call(name: string, args: string | Record<string, unknown> = {}, id = name): ToolCallRecord {
  return { id, name, arguments: typeof args === "string" ? args : JSON.stringify(args) };
}

function previewContext(extra: Partial<ToolExecutionContext> = {}) {
  const open = vi.fn<IBrowserPreviewController["open"]>(async ({ html, width, height }) => ({
    sessionId: "session", url: "about:srcdoc", title: "Saved demo", width: width ?? 1024, height: height ?? 768,
    consoleErrors: [], pageErrors: [], failedRequests: [], brokenImages: 0, overflowX: false,
    interactiveElements: [], textPreview: html ?? "", mode: "static-fallback",
  }));
  const browserPreview: IBrowserPreviewController = {
    open, snapshot: vi.fn(), click: vi.fn(), type: vi.fn(), evaluate: vi.fn(), resize: vi.fn(), reload: vi.fn(),
  };
  const base = context({ browserPreview, ...extra });
  return { open, ctx: { ...base, caps: { ...base.caps, browserPreviewAvailable: true } } };
}

describe("local model tool argument repair", () => {
  it("leaves valid JSON data and escaped strings alone", () => {
    const raw = String.raw` {"b": null, "s": "True,} None ' \t \n \\d \u263a", "a": [true, false, 1e3], "__proto__": {"x": 1}} `;
    expect(parseToolArguments(raw)).toEqual({ ok: true, args: JSON.parse(raw) });
    expect(canonicalToolArguments(raw)).toBe(JSON.stringify(JSON.parse(raw)));
    expect(parseToolArguments("")).toEqual({ ok: true, args: {} });
    expect(parseToolArguments(" \n\t")).toEqual({ ok: true, args: {} });
    expect(parseToolArguments(JSON.stringify('{"path":"notes.txt"}'))).toEqual({
      ok: true, args: { path: "notes.txt" },
    });
  });

  it("repairs raw controls and invalid backslash escapes without touching literal punctuation", () => {
    const html = "<script>\r\n\tconst re = /\\s+\\d+/; const txt = 'True,}';</script>\u0001";
    expect(parseToolArguments('{"html":"' + html + '","query":"has ,] and ,}",}')).toEqual({
      ok: true, args: { html, query: "has ,] and ,}" },
    });
  });

  it("combines Python syntax, escaped quotes, literal newlines, and nested trailing commas", () => {
    const raw = String.raw`{'meta':{'text':'it\'s "quoted" and \\ escaped and \u263a',},'items':[True,False,None,'None',{"literal": "True"},],}`;
    expect(parseToolArguments(raw)).toEqual({
      ok: true,
      args: {
        meta: { text: 'it\'s "quoted" and \\ escaped and ☺' },
        items: [true, false, null, "None", { literal: "True" }],
      },
    });
    expect(parseToolArguments("{'text':'one\n\ttwo'}")).toEqual({
      ok: true, args: { text: "one\n\ttwo" },
    });
  });

  it.each([
    "```json\r\n{'path':'docs/{a}.txt',}\r\n```",
    "```JSON\n{'path':'docs/{a}.txt'}",
    "{'path':'docs/{a}.txt'}\n```",
    "Here are the arguments:\n{'path':'docs/{a}.txt'}\nDone.",
    '```json\n"{\\"path\\":\\"docs/{a}.txt\\"}"\n```',
  ])("unwraps model formatting around an object (%s)", (raw) => {
    expect(parseToolArguments(raw)).toEqual({ ok: true, args: { path: "docs/{a}.txt" } });
  });

  it.each([
    ['{"html":"<main>{started', { html: "<main>{started" }],
    ["{'items': [{'name': 'first", { items: [{ name: "first" }] }],
    ['{"filters":[{"ready": True,', { filters: [{ ready: true }] }],
    ['{"path":"present.txt"', { path: "present.txt" }],
    ["```json\n{'path': 'present.txt\n```", { path: "present.txt" }],
    ['{"text":"tail\\', { text: "tail\\" }],
  ])("marks recovered EOF delimiters as truncated (%s)", (raw, args) => {
    expect(parseToolArguments(raw)).toEqual({ ok: true, args, truncated: true });
    expect(JSON.parse(canonicalToolArguments(raw))).toEqual(args);
  });

  it.each([
    '["array", {"path":"a"}', "null", "9", '{"path":', '{"pa', '{"path": "a", "ne',
    '{"path": "a",,}', '{,}', '{"items":[,]}', '{"items":[1}', '{"number":1e',
    '{"bad":Trueish}', '{"a":1} {"b":2}', "{unquoted: 'value'}",
  ])("rejects ambiguous or non-object input (%s)", (raw) => {
    expect(parseToolArguments(raw).ok).toBe(false);
  });

  it("repairs formatted inline envelopes but never strips away truncation information", () => {
    const valid = "<tool_call>```json\n{'name':'workspace_read_file','parameters':{'path':'present.txt',},}\n```</tool_call>";
    const inline = extractInlineToolCalls(valid);
    expect(inline.cleanedContent).toBe("");
    expect(inline.toolCalls).toEqual([expect.objectContaining({
      name: "workspace_read_file", arguments: '{"path":"present.txt"}',
    })]);
    const truncated = '<tool_call>{"name":"workspace_run_command","arguments":{"command":"echo cut</tool_call>';
    expect(extractInlineToolCalls(truncated)).toEqual({ cleanedContent: truncated, toolCalls: [] });
  });
});

describe("tool execution recovery", () => {
  it("reads successfully after repair and preserves aliases and typed arguments", async () => {
    const ctx = context({ caps: { ...allCaps, workspacePath: workspace() } });
    const repaired = await executeAgentTool(call("workspace_read_file", "{'file_path':'present.txt','startLine':'2','maxLines':1,}"), ctx);
    expect(JSON.parse(repaired.content)).toMatchObject({ ok: true, path: "present.txt", startLine: 2, endLine: 2 });
    const truncated = await executeAgentTool(call("workspace_read_file", '{"path":"present.txt'), ctx);
    expect(JSON.parse(truncated.content)).toMatchObject({ ok: true, path: "present.txt", startLine: 1 });
  });

  it.each([
    ["workspace_read_file", {}, /Missing: path/],
    ["workspace_read_file", { path: 123 }, /path must be a string/],
    ["workspace_read_file", { path: "missing.txt" }, /not found/],
    ["workspace_read_file", { path: "../outside.txt" }, /relative file path/],
    ["workspace_read_file", "{path:", /not valid JSON/],
    ["workspace_edit_file", { path: "missing.txt", find: "old", replace: "new" }, /not found/],
    ["workspace_edit_file", { path: "present.txt", find: "", replace: "" }, /find is required/],
  ] as const)("gives exact workspace parameters and a file discovery fallback for %s", async (name, args, problem) => {
    const requestApproval = vi.fn(async () => "allow" as const);
    const ctx = context({ caps: { ...allCaps, workspacePath: workspace() }, requestApproval });
    const result = await executeAgentTool(call(name, args), ctx);
    expect(result.ok).toBe(false);
    const { error } = JSON.parse(result.content);
    expect(error).toMatch(problem);
    expect(error).toContain("path (string, required)");
    expect(error).toContain("workspace_list_files");
    if (name === "workspace_edit_file") {
      expect(error).toContain("find (string, required)");
      expect(error).toContain("replace (string, required)");
    }
    expect(requestApproval).not.toHaveBeenCalled();
  });

  it("does not suggest a tool outside the allowed surface or change denial guidance", async () => {
    const ctx = context({ caps: { ...allCaps, workspacePath: workspace() }, allowedTools: new Set(["workspace_edit_file"]) });
    const hidden = await executeAgentTool(call("workspace_read_file", "{broken"), ctx);
    expect(hidden.content).toContain("not available here");
    expect(hidden.content).not.toContain("workspace_list_files");
    const missing = await executeAgentTool(call("workspace_edit_file", { path: "gone.txt", find: "x", replace: "y" }), ctx);
    expect(missing.content).toContain("exact path relative to");
    expect(missing.content).not.toContain("workspace_list_files");
    const denied = await executeAgentTool(call("workspace_edit_file", { path: "present.txt", find: "first", replace: "new" }), {
      ...ctx, requestApproval: async () => "deny",
    });
    expect(denied.denied).toBe(true);
    expect(denied.content).toContain("Do not retry");
  });

  it.each([
    ["workspace_edit_file", '{"path":"present.txt","find":"first","replace":"partial'],
    ["workspace_write_file", '{"path":"present.txt","content":"partial'],
    ["workspace_run_command", '{"command":"echo partial"'],
    ["browser_open", '{"html":"<p>partial'],
  ] as const)("does not start or ask approval for a truncated %s call", async (name, args) => {
    const requestApproval = vi.fn(async () => "allow" as const);
    const { ctx, open } = previewContext({ caps: { ...allCaps, workspacePath: workspace() }, requestApproval });
    const result = await executeAgentTool(call(name, args), ctx);
    expect(result.ok).toBe(false);
    expect(result.content).toContain("Resend the complete JSON object");
    expect(requestApproval).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
  });

  it.each(["verify_html", "browser_open"])("explains how to recover from empty, invalid or placeholder %s input", async (name) => {
    const { ctx, open } = previewContext({ getLatestHtmlArtifact: () => null });
    for (const args of [{}, { html: "  " }, { html: "latest" }, { html: "```html\n```" }, { html: 42 }, { html: "placeholder" }, "{invalid"]) {
      const result = await executeAgentTool(call(name, args), ctx);
      expect(result.ok, JSON.stringify(args)).toBe(false);
      expect(result.content).toContain("Omit html");
      expect(result.content).toContain("latest");
      expect(result.content).toContain("HTML artifact");
    }
    expect(open).not.toHaveBeenCalled();
  });

  it("uses a saved artifact for verify_html and browser_open without sending the HTML again", async () => {
    const html = "<title>Saved demo</title><p>Saved HTML.</p>";
    const { ctx, open } = previewContext({ getLatestHtmlArtifact: () => html });
    for (const args of [{}, { html: " latest " }, { html: "```html\n```" }]) {
      expect((await executeAgentTool(call("verify_html", args), ctx)).ok).toBe(true);
      expect((await executeAgentTool(call("browser_open", args), ctx)).ok).toBe(true);
    }
    expect(open).toHaveBeenCalledTimes(3);
    expect(open).toHaveBeenLastCalledWith(expect.objectContaining({ html, userInitiated: false, allowExternalNetwork: false }));
    const invalid = await executeAgentTool(call("verify_html", { html: 42 }), ctx);
    expect(invalid.ok).toBe(false);
    expect(invalid.content).toContain("html must be a string");
  });

  it("unwraps named HTML fences before opening an explicit preview", async () => {
    const { ctx, open } = previewContext();
    const html = "<title>Named file</title>";
    const result = await executeAgentTool(call("browser_open", { html: "```html index.html\n" + html + "\n```" }), ctx);
    expect(result.ok).toBe(true);
    expect(open).toHaveBeenCalledWith(expect.objectContaining({ html }));
  });
});

describe("parallel read-only grouping", () => {
  it("uses a strict allowlist and defaults all unclassified tools to sequential", () => {
    const safe = ["verify_html", "workspace_list_files", "workspace_read_file", "workspace_search", "read_output", "load_workflow"];
    const offered = buildToolDefinitions(allCaps).map((definition) => definition.function.name);
    expect(offered.filter(isReadOnlyParallelSafeTool).sort()).toEqual(safe.sort());
    for (const name of ["delegate_subagent", "run_agent_swarm", "connection:read", "workspace_read", "", "Verify_HTML"]) {
      expect(isReadOnlyParallelSafeTool(name), name).toBe(false);
    }
  });

  it("preserves order and identity across consecutive reads, adjacent writes, and unknown tools", () => {
    const inputs = Object.freeze([
      call("verify_html", {}, "1"), call("workspace_read_file", {}, "2"),
      call("browser_open", {}, "3"), call("workspace_edit_file", {}, "4"),
      call("workspace_search", {}, "5"), call("read_output", {}, "6"),
      call("new_tool", {}, "7"), call("load_workflow", {}, "8"),
    ]);
    const batches = groupToolCallsForExecution(inputs);
    expect(batches.map(({ parallel, calls }) => [parallel, calls.map(({ id }) => id)])).toEqual([
      [true, ["1", "2"]], [false, ["3"]], [false, ["4"]], [true, ["5", "6"]], [false, ["7"]], [true, ["8"]],
    ]);
    expect(batches.flatMap((batch) => batch.calls)).toEqual(inputs);
    expect(batches[0]?.calls[0]).toBe(inputs[0]);
    expect(groupToolCallsForExecution([])).toEqual([]);
  });

  it("does not evict a saved result when a long verify_html report shares the batch", async () => {
    const outputStore = new OutputStore({ maxEntries: 1 });
    const id = outputStore.put("chat", "saved output");
    const ctx = context({ outputStore, conversationId: "chat", allowedTools: new Set(["verify_html", "read_output"]) });
    const html = '<p id="repeat">example</p>'.repeat(150);
    await executeAgentTool(call("verify_html", { html }), ctx);
    const read = await executeAgentTool(call("read_output", { id }), ctx);
    expect(read.ok).toBe(true);
    expect(read.content).toContain("saved output");
    expect(outputStore.size).toBe(1);
  });
});

describe("static HTML diagnostics", () => {
  it("flags duplicate ids including case-insensitive attribute names and decoded values", () => {
    const report = verifyHtmlDocument("<title>Demo</title>\n<div id='tab'></div>\n<div ID=t&#97;b></div>\n<div id='Tab'></div>");
    expect(report.ok).toBe(false);
    expect(report.issues).toEqual(['Duplicate id="tab" at HTML line 3 (first used at line 2).']);
    expect(verifyHtmlDocument('<div id="a&amp;quot;"></div><div id="a&quot;"></div>').issues).toEqual([]);
  });

  it("does not scan comments, script/style bodies, textarea, or other attribute values as HTML", () => {
    const report = verifyHtmlDocument([
      "<title>Demo</title>",
      '<div id="real" data-sample=\'id="real" onclick="fake()"\'>Here</div>',
      '<!-- <div id="real"></div><script><style> -->',
      '<textarea><div id="real"></div></textarea>',
      '<style>div::after { content: "<div id=\'real\'><script></script>"; }</style>',
      "<script>const sample = '<div id=\"real\">'; document.querySelector('#real');</script>",
    ].join("\n"));
    expect(report.issues).toEqual([]);
  });

  it("checks bare handler calls against all executable inline script blocks", () => {
    const html = [
      "<title>Demo</title>",
      '<button onclick="logIt(); return missingClick(event)">Click</button>',
      '<form onsubmit="return missingSubmit()"><input onchange="missingChange()"></form>',
      '<div onclick="document.querySelector(\'button\'); this.focus(); alert(&quot;ok&quot;); window.location.reload(); console.log(history.length)"></div>',
      "<script>const logIt = () => {}; // function missingClick() {}",
      'const decoy = "function missingSubmit() {}";</script>',
      '<script type="text/plain">function missingChange() {}</script>',
    ].join("\n");
    const result = verifyHtmlDocument(html);
    expect(result.ok).toBe(false);
    expect(result.issues).toEqual([
      expect.stringMatching(/onclick at HTML line 2 calls "missingClick"/),
      expect.stringMatching(/onsubmit at HTML line 3 calls "missingSubmit"/),
      expect.stringMatching(/onchange at HTML line 3 calls "missingChange"/),
    ]);
  });

  it("accepts declarations, arrow bindings and named global assignments in later blocks", () => {
    const result = verifyHtmlDocument([
      "<title>Runnable</title>",
      '<button onclick="go(); followUp(); finish(); café()">Click</button>',
      "<script>async function go() {} const followUp = () => {}; const café = function() {};</script>",
      "<script>window.finish = function() {};</script>",
      '<script type="module">import thing from "./thing.js"; await thing();</script>',
    ].join("\n"));
    expect(result.ok).toBe(true);
    expect(result.issues).toEqual([]);
  });

  it.each([
    ["<title>Demo</title>\n<script>const x = 1;\n</style>", /<script> at HTML line 2.*<\/script>/],
    ["<title>Demo</title>\n<style>body { color: red }\n</script>", /<style> at HTML line 2.*<\/style>/],
    ["<title>Demo</title>\n</script>\n</style>", /Unexpected <\/script> at HTML line 2/],
    ["<title>Demo</title>\n<script />", /<script> at HTML line 2.*<\/script>/],
  ])("reports unmatched raw text tags at their HTML line (%s)", (html, diagnostic) => {
    const report = verifyHtmlDocument(html);
    expect(report.ok).toBe(false);
    expect(report.issues.join("\n")).toMatch(diagnostic);
  });

  it("reports the original JS syntax line and missing DOM ids without executing scripts", () => {
    const report = verifyHtmlDocument([
      "<title>Demo</title>",
      "<script>throw new Error('must not run');</script>",
      '<script data-sample=">" type="text/javascript">',
      "  document.getElementById('missing-one'); document.querySelector('#missing-two');",
      "  const x = ;",
      "</script>",
    ].join("\r\n"));
    expect(report.ok).toBe(false);
    expect(report.issues).toEqual([
      expect.stringMatching(/JavaScript syntax error in <script> #2 at HTML line 5/),
      expect.stringContaining("#missing-one"),
      expect.stringContaining("#missing-two"),
    ]);
  });

  it("recognizes comma-separated and destructured script declarators for inline handlers", () => {
    const report = verifyHtmlDocument(`<!doctype html><html><head><title>Counter</title></head><body>
      <button onclick="decrement()">-</button>
      <button onclick="resetAll()">Reset</button>
      <script>
        let count = 0, decrement = () => { count--; };
        const { reset: resetAll } = { reset() { count = 0; } };
      </script>
    </body></html>`);
    expect(report.ok).toBe(true);
    expect(report.issues).toEqual([]);
  });
});
