import { describe, expect, it } from "vitest";
import type { ChatCompletionInputMessage } from "../engineTypes.js";
import { clampText, estimateTokens, messageTokenCost, trimMessagesToContext, TRUNCATION_NOTICE } from "../runtime/agentOrchestrator.js";

const WIDE = /[　-ヿ㐀-䶿一-鿿가-힯]/g;
/**
 * An upper bound on what a local tokenizer spends: Gemma 4 and gpt-oss measured 0.50 to 0.85 tokens
 * per CJK character on these strings, and about 4.5 characters per token on English.
 */
const realTokens = (text: string) => (text.match(WIDE)?.length ?? 0) + (text.length - (text.match(WIDE)?.length ?? 0)) / 3.5;

const chinese = "我们今天讨论本地模型的上下文窗口和缓存。".repeat(60);
const japanese = "ローカルモデルの文脈窓を正しく数えます。".repeat(60);
const korean = "로컬 모델의 문맥 창을 올바르게 셉니다. ".repeat(60);

describe("token estimates for Chinese, Japanese and Korean", () => {
  it("counts about one token per character", () => {
    for (const text of [chinese, japanese, korean]) {
      expect(estimateTokens(text)).toBeGreaterThanOrEqual(Math.floor(realTokens(text)));
      expect(messageTokenCost({ role: "user", content: text })).toBeGreaterThanOrEqual(Math.floor(realTokens(text)));
    }
  });

  it("leaves English estimates as they were", () => {
    const english = "The quick brown fox jumps over the lazy dog. ".repeat(40);
    expect(estimateTokens(english)).toBe(Math.ceil(english.length / 3.5) + 8);
  });

  it("cuts CJK text where its tokens run out", () => {
    const cut = clampText(chinese, 300);
    expect(cut.endsWith(TRUNCATION_NOTICE)).toBe(true);
    expect(realTokens(cut)).toBeLessThanOrEqual(300);
    expect(realTokens(cut)).toBeGreaterThan(200);
    expect(clampText("短い", 300)).toBe("短い");
  });

  it("trims a long CJK conversation to fit the window the engine really has", () => {
    const contextLength = 4096;
    const messages: ChatCompletionInputMessage[] = [{ role: "system", content: "You are helpful." }];
    for (let turn = 0; turn < 12; turn++) {
      messages.push({ role: "user", content: `${turn}: ${chinese.slice(0, 400)}` });
      messages.push({ role: "assistant", content: japanese.slice(0, 400) });
    }
    messages.push({ role: "user", content: "最後の質問です。" });
    const trimmed = trimMessagesToContext(messages, contextLength);
    const used = trimmed.reduce((sum, message) => sum + realTokens(typeof message.content === "string" ? message.content : ""), 0);
    expect(used).toBeLessThan(contextLength);
    expect(trimmed.at(-1)).toEqual({ role: "user", content: "最後の質問です。" });
  });
});
