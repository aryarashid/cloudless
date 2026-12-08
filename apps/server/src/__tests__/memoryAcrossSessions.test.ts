import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { MemoryEntry, RunRecord } from "@cloudless/shared";
import { LearningIdleQueue, type TurnLearningDigest } from "../runtime/learningLoop.js";
import { MEMORY_LIMITS } from "../runtime/memoryGuard.js";
import { buildProjectBrief, lastSessionLine } from "../runtime/projectBrief.js";
import { CloudlessDatabase } from "../storage/database.js";

const tmpDirs: string[] = [];
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function tmp(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

type Kind = "sqlite" | "json";
const KINDS: Kind[] = ["sqlite", "json"];
function openDb(kind: Kind): CloudlessDatabase {
  const file = path.join(tmp("cl-mem-"), "cloudless.db");
  if (kind === "json") writeFileSync(`${file}.json`, JSON.stringify({ conversations: [], messages: [], settings: {} }));
  return new CloudlessDatabase(file);
}

describe("a new chat in a folder picks up where the last one left off", () => {
  it.each(KINDS)("puts the last session's files, check and plan in the brief (%s)", (kind) => {
    const db = openDb(kind);
    try {
      const folder = tmp("cl-folder-");
      mkdirSync(path.join(folder, "src"));
      writeFileSync(path.join(folder, "package.json"), JSON.stringify({ name: "app", scripts: { test: "vitest run" } }));
      const earlier = db.createConversation("m");
      db.updateConversation(earlier.id, { workspacePath: folder });
      const asked = db.addMessage({ conversationId: earlier.id, role: "user", content: "Add a parser" });
      const run = db.createRun({ conversationId: earlier.id, userMessageId: asked.id, surface: "project", workspacePath: folder });
      db.updateRun(run.id, {
        status: "paused", rounds: 6, toolCount: 5,
        files: [{ path: "src/parser.ts", action: "created" }, { path: "src/index.ts", action: "edited" }, { path: "src/parser.ts", action: "edited" }],
        lastCheck: { command: "npm test", kind: "test", outcome: "exit_ok", exitCode: 0, durationMs: 900, tail: "", at: 1 },
        plan: [
          { id: "1", label: "Write the parser", status: "done" },
          { id: "2", label: "Wire it into the CLI", status: "pending" },
        ],
      });
      const other = db.createConversation("m");
      db.updateConversation(other.id, { workspacePath: tmp("cl-other-") });

      const fresh = db.createConversation("m");
      const last = db.latestRunInFolder(folder, fresh.id);
      expect(last?.id).toBe(run.id);
      const brief = buildProjectBrief(folder, { recentChats: db.listConversationsInFolder(folder, fresh.id, 3), lastSession: last ?? null });
      expect(brief).toMatch(/Last session here \(\d{4}-\d{2}-\d{2}, paused\): changed src\/parser\.ts, src\/index\.ts; `npm test` passed; plan 1\/2 done, next: Wire it into the CLI/);
      // A chat in another folder sees nothing from this one.
      expect(db.latestRunInFolder(path.join(folder, "nope"), fresh.id)).toBeUndefined();
      // A later plain question and answer in the folder does not hide the session that did the work.
      const question = db.addMessage({ conversationId: earlier.id, role: "user", content: "What does the parser return?" });
      const chat = db.createRun({ conversationId: earlier.id, userMessageId: question.id, surface: "project", workspacePath: folder });
      db.updateRun(chat.id, { status: "done", rounds: 1, toolCount: 0 });
      expect(db.latestRunInFolder(folder, fresh.id)?.id).toBe(run.id);
      // Relinked to another folder, the chat's old work is not shown as done there.
      const moved = tmp("cl-moved-");
      db.updateConversation(earlier.id, { workspacePath: moved });
      expect(db.latestRunInFolder(moved, fresh.id)).toBeUndefined();
      expect(db.latestRunInFolder(folder, fresh.id)).toBeUndefined();
    } finally {
      db.close();
    }
  });

  it("says nothing for a session that only chatted, and keeps the line short", () => {
    const base: Pick<RunRecord, "status" | "startedAt" | "files" | "lastCheck" | "plan"> = { status: "done", startedAt: 0, files: [], lastCheck: null, plan: [] };
    expect(lastSessionLine(base)).toBe("");
    expect(lastSessionLine(null)).toBe("");
    const many = lastSessionLine({ ...base, files: Array.from({ length: 30 }, (_, i) => ({ path: `src/some/deep/folder/file${i}.ts` })) }, 120);
    expect(many.length).toBeLessThanOrEqual(120);
    expect(many).toMatch(/\+26 more|…$/);
  });

  it("drops the line before the folder's kind and checks when the brief is tight", () => {
    const folder = tmp("cl-tight-");
    writeFileSync(path.join(folder, "package.json"), JSON.stringify({ name: "app", scripts: { test: "vitest run" } }));
    const lastSession = { status: "done", startedAt: 0, files: [{ path: "a.ts" }], lastCheck: null, plan: [] };
    expect(buildProjectBrief(folder, { lastSession, maxChars: 700 })).toContain("Last session here");
    const tight = buildProjectBrief(folder, { lastSession, maxChars: 60 });
    expect(tight).not.toContain("Last session here");
    expect(tight).toContain("Check: npm test");
  });
});

describe("learned notes leave open chats' memory alone", () => {
  it.each(KINDS)("keeps frozen snapshots on a learned add or rollover, and still clears them on a user add or delete (%s)", (kind) => {
    const db = openDb(kind);
    try {
      const chat = db.createConversation("m");
      const snapshot = () => db.getPromptState(chat.id)?.memorySnapshot;
      db.setPromptSnapshots(chat.id, { memorySnapshot: "[frozen]" });
      const learned = db.addMemory("notes", "The project tests run with npm test.", { source: "learned", sourceConversationId: chat.id });
      expect(snapshot()).toBe("[frozen]");
      // The learning loop's own rollover keeps them too.
      const rolled = db.addMemory("notes", "The build uses tsc.", { source: "learned", sourceConversationId: chat.id });
      db.deleteMemory(rolled.id, undefined, { keepSnapshots: true });
      expect(snapshot()).toBe("[frozen]");
      db.deleteMemory(learned.id);
      expect(snapshot()).toBeNull();
      db.setPromptSnapshots(chat.id, { memorySnapshot: "[frozen]" });
      db.addMemory("notes", "Has a dog");
      expect(snapshot()).toBeNull();
    } finally {
      db.close();
    }
  });
});

describe("learned notes roll over when memory is full", () => {
  const digest: TurnLearningDigest = {
    conversationId: "c1", runId: "r1", modelId: "m", userPrompt: "fix the build", steers: ["always run the linter"], assistantSummary: "Fixed.",
    run: {
      id: "r1", conversationId: "c1", userMessageId: "u1", messageId: "a1", status: "done", surface: "project", startedAt: 1, updatedAt: 1,
      rounds: 3, budgetReached: false, error: null, tools: [], toolCount: 3, plan: [], subagents: [], compaction: null, memoryEvents: [],
      files: [{ path: "src/a.ts", action: "edited" }], lastCheck: { command: "npm run lint", kind: "lint", outcome: "exit_ok", exitCode: 0, durationMs: 1, tail: "", at: 1 },
    },
    tainted: false,
  };

  async function learnInto(memories: MemoryEntry[]) {
    let store = [...memories];
    const removed: string[] = [];
    const queue = new LearningIdleQueue({
      idleSettleMs: 5,
      isEnabled: () => true,
      getActiveModelId: () => "m",
      listMemories: () => store,
      addMemory: (category, content, options) => {
        const used = store.filter((entry) => entry.category === category).reduce((sum, entry) => sum + entry.content.length, 0);
        if (used + content.length > MEMORY_LIMITS[category]) throw new Error("full");
        const entry: MemoryEntry = { id: `new${store.length}`, category, content, createdAt: 99, updatedAt: 99, source: options.source };
        store = [...store, entry];
        return entry;
      },
      removeMemory: (id) => {
        removed.push(id);
        store = store.filter((entry) => entry.id !== id);
      },
      extractNotes: async () => JSON.stringify({ notes: [{ category: "notes", content: "Run npm run lint before finishing a change here." }] }),
    });
    queue.enqueue(digest);
    await new Promise((resolve) => setTimeout(resolve, 60));
    queue.stop();
    return { store, removed };
  }

  const note = (id: string, createdAt: number, extra: Partial<MemoryEntry> = {}): MemoryEntry =>
    ({ id, category: "notes", content: `${id} `.padEnd(199, "x"), createdAt, updatedAt: createdAt, ...extra });

  it("drops the oldest untouched learned note to fit a new one", async () => {
    const full = Array.from({ length: 10 }, (_, i) => note(`n${i}`, i + 1, { source: i < 3 ? undefined : "learned" }));
    const { store, removed } = await learnInto(full);
    expect(removed).toEqual(["n3"]);
    expect(store.map((entry) => entry.content)).toContain("Run npm run lint before finishing a change here.");
  });

  it("never removes notes the user wrote or edited", async () => {
    const full = Array.from({ length: 10 }, (_, i) => note(`n${i}`, i + 1, i % 2 ? { source: "learned", updatedAt: i + 50 } : {}));
    const { store, removed } = await learnInto(full);
    expect(removed).toEqual([]);
    expect(store).toHaveLength(10);
  });
});
