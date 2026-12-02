import { describe, expect, it } from "vitest";
import type { ModelRole, ModelState, RunRecord } from "@cloudless/shared";
import { getModelDefinition } from "../models/catalog.js";
import { pickHelperModel } from "../runtime/agentOrchestrator.js";
import { sanitizeRunRecord } from "../runtime/runRecorder.js";

function installed(id: string, recommendedRole: ModelRole | null): ModelState {
  const definition = getModelDefinition(id);
  if (!definition) throw new Error(`No catalog model ${id}`);
  return {
    definition, status: "installed", localPath: `/models/${id}.gguf`, recommendedRole,
  } as ModelState;
}

describe("the model a helper runs on", () => {
  // The three models a 16 GB computer gets. The one in the Smart seat is a "balanced" model in the catalog.
  const fast = installed("qwen3.5-2b", "fast");
  const balanced = installed("gemma4-e4b", "balanced");
  const smart = installed("qwen3.5-9b", "smart");
  const set = [fast, balanced, smart];

  it("uses a different catalog role for the Smart seat on this set, which is what the test is about", () => {
    expect(smart.definition.role).toBe("balanced");
  });

  it("gives a helper asked for as smart the Smart seat, and says so", () => {
    const picked = pickHelperModel("smart", set, balanced);
    expect(picked.model.definition.id).toBe("qwen3.5-9b");
    expect(picked.tier).toBe("smart");
  });

  it("gives a helper asked for as balanced the Balanced seat, not the Smart-seat model that the catalog also calls balanced", () => {
    const picked = pickHelperModel("balanced", [smart, fast, balanced], fast);
    expect(picked.model.definition.id).toBe("gemma4-e4b");
    expect(picked.tier).toBe("balanced");
  });

  it("uses the caller's own model and its seat when no size is asked for", () => {
    const picked = pickHelperModel(undefined, set, smart);
    expect(picked.model.definition.id).toBe("qwen3.5-9b");
    expect(picked.tier).toBe("smart");
  });

  it("falls back to the caller's model, with the caller's seat, when nothing fills the asked-for size", () => {
    const picked = pickHelperModel("smart", [fast, balanced], balanced);
    expect(picked.model.definition.id).toBe("gemma4-e4b");
    expect(picked.tier).toBe("balanced");
  });

  it("uses the catalog role for a hand-picked model that has no seat", () => {
    const loose = installed("qwen3.5-9b", null);
    const picked = pickHelperModel(undefined, [fast, balanced], loose);
    expect(picked.tier).toBe("balanced");
  });
});

describe("a stored helper record", () => {
  const run = (subagents: unknown[]): RunRecord => ({
    id: "run-1", conversationId: "chat-1", userMessageId: "user-1", messageId: null, status: "done", surface: "chat",
    startedAt: 1_000, updatedAt: 1_000, rounds: 0, budgetReached: false, error: null, tools: [], toolCount: 0, plan: [],
    subagents: subagents as RunRecord["subagents"], compaction: null, memoryEvents: [], files: [], lastCheck: null,
  });
  const helper = { id: "sub_1", role: "r", task: "t", modelName: "Qwen", tier: "smart", status: "done" };

  it("keeps the size the call asked for", () => {
    expect(sanitizeRunRecord(run([{ ...helper, asked: "smart" }])).subagents[0]?.asked).toBe("smart");
  });

  it("drops an asked-for size that is not one of the three, and leaves it out when none was named", () => {
    expect("asked" in sanitizeRunRecord(run([{ ...helper, asked: "huge" }])).subagents[0]!).toBe(false);
    expect("asked" in sanitizeRunRecord(run([helper])).subagents[0]!).toBe(false);
  });
});
