import { describe, expect, it } from "vitest";
import { hasInlineToolCallMarkup, InlineToolCallStreamFilter, stripInlineToolCallBlocks } from "../runtime/agentTools.js";

// What Gemma 4 wrote as its whole reply on a final round that offered no tools (seen live).
const GEMMA_CALL = '<|tool_call>call:workspace_read_file{path:<|"|>README.md<|"|>}<tool_call|>';

function streamThrough(text: string, size: number): string {
  const filter = new InlineToolCallStreamFilter();
  let out = "";
  for (let i = 0; i < text.length; i += size) out += filter.push(text.slice(i, i + size));
  return out + filter.flush();
}

describe("Gemma 4 tool-call markup in visible text", () => {
  it("is hidden from the stream at any chunk size", () => {
    const text = `README.md has 80 lines.${GEMMA_CALL} Done.`;
    for (const size of [1, 2, 3, 5, 13, text.length]) {
      expect(streamThrough(text, size)).toBe("README.md has 80 lines. Done.");
    }
    expect(streamThrough(GEMMA_CALL, 4)).toBe("");
    expect(streamThrough(`Checking.<|tool_call>call:web_search{q:`, 3)).toBe("Checking.");
  });

  it("is stripped from the finished reply, closed or not", () => {
    expect(hasInlineToolCallMarkup(GEMMA_CALL)).toBe(true);
    expect(stripInlineToolCallBlocks(GEMMA_CALL)).toBe("");
    expect(stripInlineToolCallBlocks(`Answer first.\n${GEMMA_CALL}\nAnd after.`)).toBe("Answer first.\n\nAnd after.");
    expect(stripInlineToolCallBlocks("Answer.<|tool_call>call:x{")).toBe("Answer.");
  });

  it("leaves ordinary text and the older form alone and working", () => {
    expect(hasInlineToolCallMarkup("a <|channel|> token and tool_call> text")).toBe(false);
    expect(streamThrough('Hi<tool_call>{"name":"x"}</tool_call> there', 2)).toBe("Hi there");
  });
});
