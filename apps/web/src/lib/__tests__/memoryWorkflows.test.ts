import type { ChatMessage, MemorySnapshot, SavedWorkflow } from "@cloudless/shared";
import { afterEach, expect, it, vi } from "vitest";

import { api, MEMORY_LIMITS, readMemorySnapshot, readWorkflow, readWorkspaceInfo } from "../api";
import { memoryMeter, memorySnippet } from "../memory";
import {
  checkWorkflow,
  suggestWorkflow,
  WORKFLOW_DESCRIPTION_MAX,
  WORKFLOW_INSTRUCTIONS_MAX,
  WORKFLOW_LIMITS,
  WORKFLOW_NAME_MAX,
} from "../workflows";

afterEach(() => vi.unstubAllGlobals());

interface Call {
  path: string;
  method: string;
  body: unknown;
}

/** Answers every request with the next reply in line and records what was asked. */
function serve(...replies: unknown[]): Call[] {
  const calls: Call[] = [];
  let next = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn((path: string, init?: RequestInit) => {
      calls.push({
        path,
        method: init?.method ?? "GET",
        body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      });
      const reply = replies[Math.min(next, replies.length - 1)];
      next += 1;
      return Promise.resolve(reply instanceof Response ? reply : Response.json(reply ?? { ok: true }));
    }),
  );
  return calls;
}

const snapshot: MemorySnapshot = {
  preferences: [{ id: "p1", category: "preferences", content: "Likes short answers", createdAt: 1, updatedAt: 2 }],
  notes: [{ id: "n1", category: "notes", content: "Shop site uses Astro", createdAt: 3, updatedAt: 3 }],
  preferencesChars: 19, preferencesLimit: 1500, notesChars: 20, notesLimit: 2000, enabled: true,
};
const workflow: SavedWorkflow = {
  id: "w1", name: "Weekly report", description: "Sums up the week", instructions: "1. Read the notes\n2. Write it up",
  createdAt: 5, updatedAt: 6,
};

// ──────────────────────────────────── Memory ────────────────────────────────────

it("reads, adds, rewrites and removes memories at the agreed addresses", async () => {
  const calls = serve(snapshot, { ok: true });

  expect(await api.getMemory()).toEqual(snapshot);
  await api.addMemory("notes", "Deploys on Fridays");
  await api.updateMemory("n 1/x", "Deploys on Thursdays");
  await api.deleteMemory("p1");

  expect(calls).toEqual([
    { path: "/api/memory", method: "GET", body: undefined },
    { path: "/api/memory", method: "POST", body: { category: "notes", content: "Deploys on Fridays" } },
    { path: "/api/memory/n%201%2Fx", method: "PATCH", body: { content: "Deploys on Thursdays" } },
    { path: "/api/memory/p1", method: "DELETE", body: undefined },
  ]);
});

it("sends the revision it last saw when asked to, and nothing extra when not", async () => {
  const calls = serve({ ok: true });

  await api.updateMemory("n1", "Deploys on Thursdays", 1712);
  await api.deleteMemory("p 1", 1713);
  // Zero is a revision like any other.
  await api.updateMemory("n1", "Deploys on Fridays", 0);
  await api.deleteMemory("p1", 0);
  await api.updateMemory("n1", "Deploys on Mondays");
  await api.deleteMemory("p1");

  expect(calls).toEqual([
    { path: "/api/memory/n1", method: "PATCH", body: { content: "Deploys on Thursdays", expectedUpdatedAt: 1712 } },
    { path: "/api/memory/p%201?expectedUpdatedAt=1713", method: "DELETE", body: undefined },
    { path: "/api/memory/n1", method: "PATCH", body: { content: "Deploys on Fridays", expectedUpdatedAt: 0 } },
    { path: "/api/memory/p1?expectedUpdatedAt=0", method: "DELETE", body: undefined },
    { path: "/api/memory/n1", method: "PATCH", body: { content: "Deploys on Mondays" } },
    { path: "/api/memory/p1", method: "DELETE", body: undefined },
  ]);
});

it("reports a memory that changed in the meantime as a 409, in the server's own words", async () => {
  serve(Response.json({ error: "That memory has changed." }, { status: 409 }));
  await expect(api.deleteMemory("p1", 5)).rejects.toMatchObject({ status: 409, message: "That memory has changed." });
});

it("passes on the server's own words when a memory will not fit", async () => {
  serve(Response.json({ error: "That's more than Cloudless can keep about you." }, { status: 400 }));
  await expect(api.addMemory("preferences", "x".repeat(2000))).rejects.toThrow(
    "That's more than Cloudless can keep about you.",
  );
});

it("fills in whatever a memory report leaves out", () => {
  // Wrapped, with counts and limits missing and a broken entry mixed in.
  const read = readMemorySnapshot({
    memory: {
      preferences: [{ id: "p1", content: "Likes tea", createdAt: 4 }, { id: "", content: "no id" }, "nonsense"],
      notes: [{ id: "n1", content: "Twelve chars", category: "preferences" }],
      enabled: false,
    },
  });
  expect(read).toEqual({
    preferences: [{ id: "p1", category: "preferences", content: "Likes tea", createdAt: 4, updatedAt: 4 }],
    // An entry belongs to the list it arrived in.
    notes: [{ id: "n1", category: "notes", content: "Twelve chars", createdAt: 0, updatedAt: 0 }],
    preferencesChars: 9,
    preferencesLimit: MEMORY_LIMITS.preferences,
    notesChars: 12,
    notesLimit: MEMORY_LIMITS.notes,
    enabled: false,
  });
  expect(MEMORY_LIMITS).toEqual({ preferences: 1500, notes: 2000 });

  // Nothing at all still gives an empty, switched-on memory.
  expect(readMemorySnapshot(null)).toMatchObject({ preferences: [], notes: [], preferencesChars: 0, enabled: true });
  // The server's own count wins over a sum made here.
  expect(readMemorySnapshot({ ...snapshot, notesChars: 44 }).notesChars).toBe(44);
});

it("measures how full memory is while something is being typed", () => {
  expect(memoryMeter(snapshot, "preferences")).toEqual({ used: 19, limit: 1500, over: false, near: false });
  // Adding: the draft is counted on top of what is saved, without the spaces around it.
  expect(memoryMeter(snapshot, "notes", "  ten chars  ").used).toBe(29);
  // Editing: the entry's saved words are swapped for the draft.
  expect(memoryMeter(snapshot, "notes", "Astro", snapshot.notes[0]).used).toBe(5);

  const nearlyFull = { ...snapshot, preferencesChars: 1400 };
  expect(memoryMeter(nearlyFull, "preferences")).toMatchObject({ near: true, over: false });
  expect(memoryMeter(nearlyFull, "preferences", "x".repeat(100))).toMatchObject({ used: 1500, over: false });
  expect(memoryMeter(nearlyFull, "preferences", "x".repeat(101))).toMatchObject({ used: 1501, over: true });

  // Before the first report arrives the usual limits stand in.
  expect(memoryMeter(null, "preferences", "hi")).toEqual({ used: 2, limit: 1500, over: false, near: false });
  expect(memoryMeter(null, "notes").limit).toBe(2000);
});

it("shortens a memory to a few recognisable words", () => {
  expect(memorySnippet("  Likes   short\nanswers ")).toBe("Likes short answers");
  const long = memorySnippet("word ".repeat(40), 24);
  expect(long).toHaveLength(24);
  expect(long.endsWith("…")).toBe(true);
});

// ─────────────────────────────────── Workflows ───────────────────────────────────

it("lists, saves, changes and deletes workflows at the agreed addresses", async () => {
  const draft = { name: "Weekly report", description: "Sums up the week", instructions: "Write it up" };
  const calls = serve({ workflows: [workflow, { name: "no id" }, null] }, { workflow }, workflow, { ok: true });

  expect(await api.listWorkflows()).toEqual([workflow]);
  expect(await api.createWorkflow(draft)).toEqual(workflow);
  expect(await api.updateWorkflow("w1", { name: "Friday report" })).toEqual(workflow);
  await api.deleteWorkflow("w1");

  expect(calls).toEqual([
    { path: "/api/workflows", method: "GET", body: undefined },
    { path: "/api/workflows", method: "POST", body: draft },
    { path: "/api/workflows/w1", method: "PATCH", body: { name: "Friday report" } },
    { path: "/api/workflows/w1", method: "DELETE", body: undefined },
  ]);
});

it("reads a list of workflows whether or not it is wrapped", async () => {
  serve([workflow]);
  expect(await api.listWorkflows()).toEqual([workflow]);
  expect(readWorkflow({ id: "w2", name: "Bare" })).toEqual({
    id: "w2", name: "Bare", description: "", instructions: "", createdAt: 0, updatedAt: 0,
  });
  // A save the server only acknowledges has no workflow to hand back.
  expect(readWorkflow({ ok: true })).toBeNull();
});

const message = (role: ChatMessage["role"], content: string, index: number): ChatMessage => ({
  id: `m${index}`, conversationId: "c", role, content, attachments: null, createdAt: index,
  reasoning: null, reasoningDurationMs: null, modelId: null, tokensPerSecond: null, aborted: false,
});

it("drafts a workflow from what the person asked for, and nothing the replies said", () => {
  const draft = suggestWorkflow("Weekly sales report", [
    message("user", "Summarise this week's sales. Keep it to five bullets.", 1),
    message("assistant", "Here is the summary with SECRET figures.", 2),
    message("user", "Now turn it into an email to the team.", 3),
  ]);
  expect(draft).toEqual({
    name: "Weekly sales report",
    description: "Summarise this week's sales.",
    instructions:
      "1. Summarise this week's sales. Keep it to five bullets.\n2. Now turn it into an email to the team.",
  });
  expect(JSON.stringify(draft)).not.toContain("SECRET");
});

it("names an untitled chat after its first request and keeps a single request as it was written", () => {
  const draft = suggestWorkflow("New chat", [message("user", "Rename my photos by date.\nUse ISO dates.", 1)]);
  expect(draft.name).toBe("Rename my photos by date");
  expect(draft.instructions).toBe("Rename my photos by date.\nUse ISO dates.");

  const long = suggestWorkflow("", [message("user", "word ".repeat(400), 1)]);
  expect(long.name.length).toBeLessThanOrEqual(WORKFLOW_LIMITS.name);
  expect(long.description.length).toBeLessThanOrEqual(WORKFLOW_LIMITS.description);
  expect(long.name.endsWith("…")).toBe(true);

  expect(suggestWorkflow(null, [])).toEqual({ name: "", description: "", instructions: "" });
});

it("tidies a workflow before saving and says what is missing", () => {
  expect(checkWorkflow({ name: "  Weekly   report ", description: " Sums\nup ", instructions: "\n Write it up \n" })).toEqual({
    draft: { name: "Weekly report", description: "Sums up", instructions: "Write it up" },
    problem: null,
  });
  expect(checkWorkflow({ name: " ", description: "", instructions: "Do it" }).problem).toBe("Give the workflow a name.");
  expect(checkWorkflow({ name: "Report", description: "", instructions: "  " }).problem).toBe(
    "Say what Cloudless should do.",
  );
  expect(checkWorkflow({ name: "x".repeat(61), description: "", instructions: "Do it" }).problem).not.toBeNull();
});

it("takes every workflow the server would, to the character", () => {
  expect([WORKFLOW_NAME_MAX, WORKFLOW_DESCRIPTION_MAX, WORKFLOW_INSTRUCTIONS_MAX]).toEqual([60, 160, 8000]);
  expect(WORKFLOW_LIMITS).toEqual({ name: 60, description: 160, instructions: 8000 });

  // The longest of everything the server saves can be opened and saved again untouched.
  const longest = { name: "n".repeat(60), description: "d".repeat(160), instructions: "i".repeat(8000) };
  expect(checkWorkflow(longest)).toEqual({ draft: longest, problem: null });
  // A workflow needs no description at all.
  expect(checkWorkflow({ ...longest, description: "" }).problem).toBeNull();
  expect(checkWorkflow({ ...longest, description: "   " })).toMatchObject({ draft: { description: "" }, problem: null });

  // One character more of anything is turned away here, before the server has to.
  expect(checkWorkflow({ ...longest, name: "n".repeat(61) }).problem).toBe("That name is a little long.");
  expect(checkWorkflow({ ...longest, description: "d".repeat(161) }).problem).toBe("That description is a little long.");
  expect(checkWorkflow({ ...longest, instructions: "i".repeat(8001) }).problem).toBe(
    "Those instructions are too long to save.",
  );
});

it("drafts a workflow that fits, however long the chat was", () => {
  const long = "word ".repeat(400).trim();
  const draft = suggestWorkflow(null, Array.from({ length: 30 }, (_, index) => message("user", long, index)));
  expect(draft.name.length).toBeLessThanOrEqual(60);
  expect(draft.description.length).toBeLessThanOrEqual(160);
  expect(draft.instructions.length).toBeLessThanOrEqual(8000);
  expect(checkWorkflow(draft).problem).toBeNull();
});

// ─────────────────────────── Conversation, settings and folder ───────────────────────────

it("answers a question, and switches instruction files and memory on and off, at the agreed addresses", async () => {
  const calls = serve({ ok: true });

  await api.answerClarification("chat 1", "q/1", "Downloads");
  await api.updateConversation("chat 1", { ignoreInstructionFile: true });
  await api.updateSettings({ memoryEnabled: false });

  expect(calls).toEqual([
    { path: "/api/conversations/chat%201/clarify/q%2F1", method: "POST", body: { answer: "Downloads" } },
    { path: "/api/conversations/chat%201", method: "PATCH", body: { ignoreInstructionFile: true } },
    { path: "/api/settings", method: "PATCH", body: { memoryEnabled: false } },
  ]);
});

it("reads a folder's instruction file from the same answer that lists its files", async () => {
  const entries = [{ path: "AGENTS.md", name: "AGENTS.md", kind: "file", size: 120 }];
  serve({
    workspace: { path: "/Users/me/site", name: "site", isGitRepo: true, branch: "main", instructionFile: "AGENTS.md" },
    entries,
  });
  expect(await api.getWorkspace("chat")).toEqual({
    info: {
      path: "/Users/me/site", name: "site", isGitRepo: true, branch: "main",
      instructionFile: "AGENTS.md", ignoreInstructionFile: false,
    },
    entries,
  });

  // No instruction file, an empty name, or an older server that sends only the list.
  expect(readWorkspaceInfo({ workspace: { path: "/a", name: "a", instructionFile: null } })?.instructionFile).toBeNull();
  expect(readWorkspaceInfo({ workspace: { path: "/a", instructionFile: "  " } })?.instructionFile).toBeNull();
  expect(readWorkspaceInfo({ workspace: { path: "/a", instructionFile: ".cursorrules", ignoreInstructionFile: true } }))
    .toMatchObject({ instructionFile: ".cursorrules", ignoreInstructionFile: true });
  expect(readWorkspaceInfo({ entries })).toBeNull();
  expect(readWorkspaceInfo([])).toBeNull();
});
