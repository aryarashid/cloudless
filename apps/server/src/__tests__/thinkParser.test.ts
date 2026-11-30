import { describe, expect, it } from "vitest";
import { ThinkStreamParser } from "../runtime/llamaRuntime.js";
import type { StreamChunk } from "../engineTypes.js";

function parse(chunks: string[]) {
  const parser = new ThinkStreamParser();
  const segments: StreamChunk[] = [];
  for (const chunk of chunks) segments.push(...parser.push(chunk));
  segments.push(...parser.flush());
  // A token may be emitted in pieces. Preserve their channel and order.
  const merged: StreamChunk[] = [];
  for (const { type, delta } of segments) {
    if (!delta) continue;
    const last = merged.at(-1);
    if (last?.type === type) last.delta += delta;
    else merged.push({ type, delta });
  }
  return merged;
}

const reasoning = (delta: string): StreamChunk => ({ type: "reasoning", delta });
const content = (delta: string): StreamChunk => ({ type: "content", delta });

describe("ThinkStreamParser", () => {
  it("keeps ordinary answer text unchanged", () => {
    expect(parse(["  Plain", " answer", "\n"])).toEqual([content("  Plain answer\n")]);
  });

  it("separates a complete reasoning block from its answer in a single chunk", () => {
    expect(parse(["<think>reason</think>answer"])).toEqual([reasoning("reason"), content("answer")]);
  });

  it("recognizes delimiters split at different positions", () => {
    expect(parse(["<", "th", "ink>", "reason", "</th", "ink>", "answer"]))
      .toEqual([reasoning("reason"), content("answer")]);
  });

  it.each([1, 2])("handles the whole exchange in %i-character chunks", size => {
    const input = "<think>reason</think>answer";
    const chunks: string[] = [];
    for (let i = 0; i < input.length; i += size) chunks.push(input.slice(i, i + size));
    expect(parse(chunks)).toEqual([reasoning("reason"), content("answer")]);
  });

  it("recognizes a reasoning block surrounded by whitespace and newlines", () => {
    const chunks = parse([" \n", "<think>\nline one\nline two\n</think>", "\n\nanswer"]);
    expect(chunks.filter(c => c.type === "reasoning").map(c => c.delta).join("").trim()).toBe("line one\nline two");
    expect(chunks.filter(c => c.type === "content").map(c => c.delta).join("").trim()).toBe("answer");
  });

  it("flushes an unclosed reasoning block including a partial closing tag", () => {
    expect(parse(["<think>", "unfinished", "</th"])).toEqual([reasoning("unfinished</th")]);
  });

  it("preserves a false start and a trailing incomplete opener as literal content", () => {
    expect(parse(["a <", "thi", "ng>", " b", " <th"])).toEqual([content("a <thing> b <th")]);
  });
});
