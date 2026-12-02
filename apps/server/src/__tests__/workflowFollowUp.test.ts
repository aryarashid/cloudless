import { describe, expect, it } from "vitest";
import { WORKFLOW_FOLLOW_UP_MAX_CHARS, WORKFLOW_FOLLOW_UP_MAX_TURNS, isShortFollowUp } from "../runtime/workflowFollowUp.js";

describe("a short follow-up to the workflow in use", () => {
  it("is a message that goes on with the work in hand", () => {
    for (const text of [
      "Make it shorter", "Shorter", "Again", "Try again", "As a table", "In French please", "Keep going.",
      "Continue where you left off", "Now do the same for the second plan", "Can you make that less formal?",
      "It's too long, cut the rest", "Add one more point about cost", "  Go on  ", "Thanks",
    ]) expect(isShortFollowUp(text), text).toBe(true);
  });

  it("is not a short message that stands by itself", () => {
    for (const text of [
      "What should I cook tonight?", "Is the museum open on Sunday?", "Tell me a joke about cats",
      "How far is the moon from here?", "Write a poem about the sea", "What is the capital of France?",
      "Translate this sentence into Spanish for me", "", "   ",
    ]) expect(isShortFollowUp(text), text).toBe(false);
  });

  it("is never longer than 60 characters, whatever it says", () => {
    expect(WORKFLOW_FOLLOW_UP_MAX_CHARS).toBe(60);
    const sixty = "Say more about the second point and keep going until done ok";
    expect(sixty).toHaveLength(60);
    expect(isShortFollowUp(sixty)).toBe(true);
    expect(isShortFollowUp(`  ${sixty}  `)).toBe(true);
    expect(isShortFollowUp(`${sixty}!`)).toBe(false);
    expect(isShortFollowUp(`Make it shorter ${"and shorter ".repeat(5)}`)).toBe(false);
  });

  it("does not read a pointing word inside a longer word", () => {
    expect(isShortFollowUp("Where does the river Aire reach the sea?")).toBe(false);
    expect(isShortFollowUp("Which cities have the best item markets?")).toBe(false);
  });

  it("keeps a workflow for two follow-ups in a row", () => {
    expect(WORKFLOW_FOLLOW_UP_MAX_TURNS).toBe(2);
  });
});
