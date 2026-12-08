import type { HardwareProfile } from "@cloudless/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CloudlessPaths, StreamChunk, StreamCompletionOptions } from "../engineTypes.js";
import { HarmonyStreamParser, ReplyFormatParser } from "../runtime/harmonyStream.js";
import { ThinkStreamParser } from "../runtime/llamaRuntime.js";
import { MlxRuntime } from "../runtime/mlxRuntime.js";

/** Feeds text in small pieces so special tokens are split across pushes, then joins what came out. */
function run(text: string, size = 3) {
  const parser = new ReplyFormatParser(new ThinkStreamParser());
  const chunks: StreamChunk[] = [];
  for (let at = 0; at < text.length; at += size) chunks.push(...parser.push(text.slice(at, at + size)));
  chunks.push(...parser.flush());
  const join = (type: StreamChunk["type"]) => chunks.filter((chunk) => chunk.type === type).map((chunk) => chunk.delta).join("");
  return { reasoning: join("reasoning"), content: join("content"), toolCalls: parser.toolCalls };
}

describe("Harmony replies from gpt-oss", () => {
  it("splits analysis into reasoning and final into content", () => {
    for (const size of [1, 3, 7, 1000]) {
      const out = run(
        "<|channel|>analysis<|message|>The user wants a greeting.<|end|><|start|>assistant<|channel|>final<|message|>Hello there!<|return|>",
        size,
      );
      expect(out).toEqual({ reasoning: "The user wants a greeting.", content: "Hello there!", toolCalls: [] });
    }
  });

  it("turns a commentary message addressed to a function into a tool call", () => {
    const out = run(
      '<|channel|>analysis<|message|>Search: "best laptop"<|end|><|start|>assistant<|channel|>commentary to=functions.web_search <|constrain|>json<|message|>{"query":"best laptop"}',
    );
    expect(out.reasoning).toBe('Search: "best laptop"');
    expect(out.content).toBe("");
    expect(out.toolCalls).toEqual([{ id: expect.stringMatching(/^call_[0-9a-f-]{12}$/), name: "web_search", arguments: '{"query":"best laptop"}' }]);
  });

  it("reads the recipient before the channel too, and ends a call at <|call|>", () => {
    const parser = new HarmonyStreamParser();
    parser.push('<|start|>assistant to=functions.verify_html<|channel|>commentary json<|message|>{"html":"<p>a</p>"}<|call|>');
    parser.flush();
    expect(parser.toolCalls).toEqual([{ id: expect.stringMatching(/^call_[0-9a-f-]{12}$/), name: "verify_html", arguments: '{"html":"<p>a</p>"}' }]);
  });

  it("gives every call its own id, across rounds too", () => {
    const ids = [1, 2].flatMap(() => run('<|channel|>commentary to=functions.a<|message|>{}<|end|><|start|>assistant<|channel|>commentary to=functions.b<|message|>{}').toolCalls.map((call) => call.id));
    expect(new Set(ids).size).toBe(4);
  });

  it("shows plain commentary (a preamble) as content", () => {
    expect(run("<|channel|>commentary<|message|>Let me check.<|end|>").content).toBe("Let me check.");
  });

  it("leaves ordinary replies, think tags and HTML alone", () => {
    expect(run("Hello <b>world</b> and a < b, <|not harmony")).toEqual({
      reasoning: "", content: "Hello <b>world</b> and a < b, <|not harmony", toolCalls: [],
    });
    expect(run("<think>Plan it.</think>Answer.")).toMatchObject({ reasoning: "Plan it.", content: "Answer." });
    expect(run("<")).toMatchObject({ content: "<" });
  });
});

describe("gpt-oss on Apple MLX", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("runs the tool call and keeps the reasoning out of the reply", async () => {
    const runtime = new MlxRuntime({} as CloudlessPaths, { tier: "standard", isAppleSilicon: true } as HardwareProfile);
    Object.assign(runtime, { activeModelId: "gpt-oss-20b", server: { port: 9999, modelId: "gpt-oss-20b", exited: false, apiKey: null } });
    vi.spyOn(runtime, "ensureModelLoaded").mockResolvedValue(undefined);
    // What mlx_lm.server sent for gpt-oss: the whole Harmony text as content, one token at a time.
    const raw = '<|channel|>analysis<|message|>Need to search.<|end|><|start|>assistant<|channel|>commentary to=functions.web_search <|constrain|>json<|message|>{"query":"solar 2026"}';
    const pieces = raw.match(/<\|[a-z_]+\|>|[^<]+|</g)!;
    const body = pieces.map((piece) => `data: ${JSON.stringify({ choices: [{ delta: { content: piece } }] })}\n\n`).join("")
      + `data: ${JSON.stringify({ choices: [{ finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`;
    vi.stubGlobal("fetch", vi.fn(async () => new Response(body, { headers: { "Content-Type": "text/event-stream" } })));
    const shown: StreamChunk[] = [];
    const turn: StreamCompletionOptions = {
      modelId: "gpt-oss-20b",
      modelPath: "/unused",
      contextLength: 4096,
      messages: [{ role: "user", content: "Search solar news" }],
      tools: [{ type: "function", function: { name: "web_search", description: "Search", parameters: { type: "object", properties: {} } } }],
    };
    const result = await runtime.streamChatCompletion(turn, (chunk) => shown.push(chunk));
    expect(result.content).toBe("");
    expect(result.reasoning).toBe("Need to search.");
    expect(result.toolCalls).toEqual([{ id: expect.stringMatching(/^call_[0-9a-f-]{12}$/), name: "web_search", arguments: '{"query":"solar 2026"}' }]);
    expect(shown.filter((chunk) => chunk.type === "content")).toEqual([]);
  });
});
