import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LOOK_AT_PICTURE_STEP, type ModelUse, type RunRecord } from "@cloudless/shared";
import { applyRunPatch, RUN_LIMITS, RunRecorder, sanitizeRunRecord, type RunStore } from "../runtime/runRecorder.js";
import { CloudlessDatabase } from "../storage/database.js";

const tmpDirs: string[] = [];
afterEach(() => {
  while (tmpDirs.length) rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

type Kind = "sqlite" | "json";
const KINDS: Kind[] = ["sqlite", "json"];

function openDb(kind: Kind): { db: CloudlessDatabase; file: string } {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "cloudless-run-truth-")));
  tmpDirs.push(dir);
  const file = path.join(dir, "cloudless.db");
  if (kind === "json") writeFileSync(`${file}.json`, JSON.stringify({ conversations: [], messages: [], settings: {} }));
  return { db: new CloudlessDatabase(file), file };
}

function use(id: string, patch: Partial<ModelUse> = {}): ModelUse {
  return {
    id, need: "see", origin: "recipe", modelId: "looker-small", modelName: "Looker Small", outcome: "ok",
    loadMs: 1_200, promptTokensPerSecond: 310.5, tokensPerSecond: 41.2, durationMs: 5_400, authorEngine: "llama", authorLoadMs: 2_100,
    ...patch,
  };
}

function blank(patch: Partial<RunRecord> = {}): RunRecord {
  return {
    id: "run-1", conversationId: "chat-1", userMessageId: "user-1", messageId: null, status: "running", surface: "chat",
    startedAt: 1_000, updatedAt: 1_000, rounds: 0, budgetReached: false, error: null, tools: [], toolCount: 0, plan: [],
    subagents: [], compaction: null, memoryEvents: [], files: [], lastCheck: null,
    ...patch,
  };
}

/** A store that keeps the last patch, the way the database would after cleaning it. */
function memoryStore(run: RunRecord): RunStore & { current: RunRecord } {
  const store = {
    current: sanitizeRunRecord(run),
    updateRun(_id: string, patch: Partial<RunRecord>) {
      store.current = applyRunPatch(store.current, patch);
      return store.current;
    },
  };
  return store;
}

describe("what a run record keeps about a model that helped", () => {
  it("keeps a use through cleaning and a patch", () => {
    const first = use("use-1", { flagged: true, fetchedProjector: true });
    const cleaned = sanitizeRunRecord(blank({ modelUses: [first] }));
    expect(cleaned.modelUses).toEqual([first]);
    // Cleaning twice changes nothing.
    expect(sanitizeRunRecord(cleaned)).toEqual(cleaned);

    const second = use("use-2", { outcome: "timed_out", loadMs: null, promptTokensPerSecond: null, tokensPerSecond: null, authorEngine: null, authorLoadMs: null });
    const patched = applyRunPatch(cleaned, { modelUses: [first, second] });
    expect(patched.modelUses).toEqual([first, second]);
    // A patch that does not name the list leaves it alone.
    expect(applyRunPatch(patched, { rounds: 2 }).modelUses).toEqual([first, second]);
    // A patch with a value of the wrong type is ignored.
    expect(applyRunPatch(patched, { modelUses: "none" as never }).modelUses).toEqual([first, second]);
  });

  it.each(KINDS)("keeps a use through a save and a reload (%s)", (kind) => {
    const { db, file } = openDb(kind);
    const chat = db.createConversation("m");
    const user = db.addMessage({ conversationId: chat.id, role: "user", content: "What is in this picture?" });
    const run = db.createRun({ conversationId: chat.id, userMessageId: user.id, surface: "chat" });
    expect(run).not.toHaveProperty("modelUses");

    const recorder = new RunRecorder(db, run, { flushIntervalMs: 0 });
    recorder.recordModelUse(use("use-1"));
    const finished = recorder.finish("done");
    expect(finished.modelUses).toEqual([use("use-1")]);
    expect(db.getRun(run.id)?.modelUses).toEqual([use("use-1")]);
    db.close();

    const reopened = new CloudlessDatabase(file);
    try {
      expect(reopened.getRun(run.id)?.modelUses).toEqual([use("use-1")]);
      expect(reopened.listRuns(chat.id)[0]?.modelUses).toEqual([use("use-1")]);
    } finally {
      reopened.close();
    }
  });

  it("keeps the newest 20 uses", () => {
    expect(RUN_LIMITS.modelUses).toBe(20);
    const store = memoryStore(blank());
    const recorder = new RunRecorder(store, store.current, { flushIntervalMs: 0 });
    for (let i = 1; i <= 21; i++) recorder.recordModelUse(use(`use-${i}`));
    const kept = recorder.finish("done").modelUses ?? [];
    expect(kept).toHaveLength(20);
    expect(kept[0]?.id).toBe("use-2");
    expect(kept.at(-1)?.id).toBe("use-21");
    // The same cap holds for a record that arrives whole.
    const many = Array.from({ length: 30 }, (_, i) => use(`use-${i + 1}`));
    expect(sanitizeRunRecord(blank({ modelUses: many })).modelUses?.map((item) => item.id)).toEqual(many.slice(-20).map((item) => item.id));
  });

  it("drops every field it does not know, so no prompt or result text is stored", () => {
    const loud = {
      ...use("use-1"), prompt: "Describe the picture", result: "A cat on a sofa", text: "A cat", files: ["/somewhere/cat.png"],
      modelName: `Looker ${"x".repeat(400)}`,
    } as unknown as ModelUse;
    const [kept] = sanitizeRunRecord(blank({ modelUses: [loud] })).modelUses ?? [];
    expect(Object.keys(kept!).sort()).toEqual([
      "authorEngine", "authorLoadMs", "durationMs", "id", "loadMs", "modelId", "modelName", "need", "origin", "outcome",
      "promptTokensPerSecond", "tokensPerSecond",
    ]);
    expect(kept!.modelName.length).toBeLessThanOrEqual(RUN_LIMITS.text);
    expect(JSON.stringify(kept)).not.toContain("cat");
  });

  it("drops a use it cannot read and mends one that is half right", () => {
    const uses = [
      null, "use", { id: "no-need", modelId: "m" }, { ...use("wrong-need"), need: "hear" }, { ...use("wrong-origin"), origin: "model" },
      { ...use("no-model"), modelId: "" },
      { ...use("odd"), outcome: "exploded", loadMs: -5, tokensPerSecond: Number.NaN, durationMs: "long", authorEngine: "other", flagged: "yes", fetchedProjector: false },
    ] as unknown as ModelUse[];
    expect(sanitizeRunRecord(blank({ modelUses: uses })).modelUses).toEqual([
      use("odd", { outcome: "failed", loadMs: null, tokensPerSecond: null, durationMs: 0, authorEngine: null }),
    ]);
  });

  it("reads a record with no uses as before", () => {
    const cleaned = sanitizeRunRecord(blank());
    expect(cleaned).not.toHaveProperty("modelUses");
    expect(sanitizeRunRecord(blank({ modelUses: [] }))).not.toHaveProperty("modelUses");
    expect(applyRunPatch(cleaned, { rounds: 1 })).not.toHaveProperty("modelUses");
  });

  it("lists the step that says a picture is being looked at, and does not count it as a tool call", () => {
    const store = memoryStore(blank());
    const recorder = new RunRecorder(store, store.current, { flushIntervalMs: 0 });
    recorder.onEvent({ type: "tool_call", id: "look-1", name: LOOK_AT_PICTURE_STEP, label: "Looking at your picture" });
    recorder.onEvent({ type: "tool_result", id: "look-1", name: LOOK_AT_PICTURE_STEP, label: "Looked at your picture", ok: true });
    recorder.onEvent({ type: "tool_call", id: "call-1", name: "calculate", label: "Working it out" });
    const record = recorder.finish("done");
    expect(record.tools.map((tool) => tool.name)).toEqual([LOOK_AT_PICTURE_STEP, "calculate"]);
    expect(record.toolCount).toBe(1);
    expect(sanitizeRunRecord({ ...record, toolCount: 0 }).toolCount).toBe(1);
  });
});
