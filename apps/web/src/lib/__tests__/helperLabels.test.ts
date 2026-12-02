import {
  LOOK_AT_PICTURE_STEP,
  type ChatMessage,
  type ChatStreamEvent,
  type RunRecord,
  type RunToolEvent,
} from "@cloudless/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { api, readActivity } from "../api";
import { forgetConversation, primeConversation, sendMessage, useChatSession } from "../chatStore";
import {
  COULD_NOT_LOOK_AT_PICTURE,
  HELPER_LABELS,
  helperLine,
  LOOKED_AT_PICTURE,
  LOOKING_AT_PICTURE,
} from "../helperLabels";
import { countSteps, isHostLine, liveToolText, pausedLine, stepNote, stepTotal, toolSummary } from "../runActivity";

// The line for a picture read by a model that can see, for one that cannot: its words, and how it
// stays out of every step count, live and after a reload.

vi.mock("react", async (load) => ({
  ...(await load<typeof import("react")>()),
  useSyncExternalStore: (_subscribe: unknown, read: () => unknown) => read(),
}));

const id = "picture-chat";
const session = () => useChatSession(id);
const settle = () => new Promise((resolve) => setTimeout(resolve, 15));

/** What a server might send as the step's own label. None of it may reach the screen. */
const SERVER_LABEL = "Asking gemma-4-12b-it-Q4_K_M.gguf (vision model) to look";

const look = (patch: Partial<RunToolEvent> = {}): RunToolEvent => ({
  id: "look-1", name: LOOK_AT_PICTURE_STEP, label: SERVER_LABEL, startedAt: 1, ...patch,
});
const read = (stepId: string, file: string): RunToolEvent => ({
  id: stepId, name: "workspace_read_file", label: "Reading file", detail: file, ok: true, startedAt: 1,
});
const weekly: RunToolEvent = {
  id: "w1", name: "use_workflow", label: "Following your saved steps: Weekly update", ok: true, startedAt: 1,
  workflow: { title: "Weekly update", kind: "saved" },
};

const msg = (messageId: string, role: "user" | "assistant", content = "text"): ChatMessage => ({
  id: messageId, conversationId: id, role, content, attachments: null, createdAt: 1,
  reasoning: null, reasoningDurationMs: null, modelId: "fast", tokensPerSecond: null, aborted: false,
});

const run = (patch: Partial<RunRecord> = {}): RunRecord => ({
  id: "r1", conversationId: id, userMessageId: "u1", messageId: "a1", status: "done", surface: "chat",
  startedAt: 1, updatedAt: 2, rounds: 1, tools: [], toolCount: 0, plan: [], subagents: [], compaction: null,
  memoryEvents: [], files: [], lastCheck: null, ...patch,
});

function openReply() {
  const encoder = new TextEncoder();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start: (c) => void (controller = c) });
  return {
    response: new Response(body),
    emit: (event: ChatStreamEvent) => controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`)),
    close: () => controller.close(),
  };
}

beforeEach(() => {
  vi.stubGlobal("window", { setTimeout, clearTimeout });
  vi.spyOn(api, "getActivity").mockResolvedValue({ runs: [] });
});

afterEach(() => {
  forgetConversation(id);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// ─────────────────────────────────── Words ───────────────────────────────────

it("keeps every label to plain words, with no model id and no jargon", () => {
  const labels = Object.values(HELPER_LABELS).flatMap((lines) => Object.values(lines));
  expect(labels.length).toBeGreaterThan(0);
  for (const label of labels) {
    // Letters, spaces and a plain apostrophe only. A model id needs a digit, a dot or a hyphen.
    expect(label).toMatch(/^[A-Za-z][A-Za-z' ]*$/);
    expect(label).not.toMatch(/model|engine|gguf/i);
    expect(label).not.toMatch(/\bram\b/i);
    expect(label).not.toMatch(/[‒-―]/);
    expect(label).toBe(label.trim());
  }
});

it("reads Looking at your picture while it runs and Looked at your picture once it is done", () => {
  expect(LOOKING_AT_PICTURE).toBe("Looking at your picture");
  expect(LOOKED_AT_PICTURE).toBe("Looked at your picture");
  expect(helperLine(LOOK_AT_PICTURE_STEP, "live")).toBe("Looking at your picture");
  expect(helperLine(LOOK_AT_PICTURE_STEP, "done")).toBe("Looked at your picture");
  // A step with no line of its own gets none.
  expect(helperLine("workspace_read_file", "live")).toBeNull();
  expect(helperLine("toString", "live")).toBeNull();
});

it("says the line in its own words, whatever label the server sent", () => {
  expect(liveToolText({ ...look(), status: "running" })).toBe("Looking at your picture");
  expect(liveToolText({ ...look(), status: "done" })).toBe("Looked at your picture");
  // A saved step says how it went with `ok`.
  expect(liveToolText(look({ ok: true }))).toBe("Looked at your picture");
  expect(toolSummary([look({ ok: true })])).toBe("Looked at your picture");
  expect(toolSummary([{ ...look(), status: "done" }])).toBe("Looked at your picture");
  // Beside other parts it reads as one of them.
  expect(toolSummary([weekly, look({ ok: true }), read("t1", "a.md")]))
    .toBe("Used your steps: Weekly update, looked at your picture, read 1 file");
  // The quiet words beside the line are not the server's either.
  expect(stepNote(look({ ok: true, summary: SERVER_LABEL }))).toBe("");
  expect(stepNote({ ...read("t1", "a.md"), summary: "12 lines" })).toBe("12 lines");
});

it("does not say it looked when the look failed", () => {
  expect(COULD_NOT_LOOK_AT_PICTURE).toBe("Couldn't look at your picture");
  expect(helperLine(LOOK_AT_PICTURE_STEP, "failed")).toBe("Couldn't look at your picture");
  expect(liveToolText(look({ ok: false }))).toBe("Couldn't look at your picture");
  expect(liveToolText({ ...look(), status: "error" })).toBe("Couldn't look at your picture");
  // The line says so itself, so it is not also counted as a step that didn't work.
  expect(toolSummary([look({ ok: false })])).toBe("Couldn't look at your picture");
  expect(toolSummary([look({ ok: false }), read("t1", "a.md")])).toBe("Couldn't look at your picture, read 1 file");
});

it("does not say it looked when the look never finished", () => {
  // Stopped part way: the step has no outcome. The closed line leaves it out.
  expect(toolSummary([look()])).toBe("");
  expect(toolSummary([look(), read("t1", "a.md")])).toBe("Read 1 file");
  expect(liveToolText(look())).toBe("Looking at your picture");
});

// ─────────────────────────────────── Counts ───────────────────────────────────

it("leaves the picture line out of every step count, through the same rule as the workflow line", () => {
  expect(isHostLine(look())).toBe(true);
  expect(isHostLine(weekly)).toBe(true);
  expect(isHostLine(read("t1", "a.md"))).toBe(false);

  expect(countSteps([look({ ok: true })])).toBe(0);
  expect(stepTotal([look({ ok: true })])).toBe(0);
  expect(countSteps([weekly])).toBe(0);
  expect(countSteps([weekly, look({ ok: true }), read("t1", "a.md")])).toBe(1);
  expect(stepTotal([weekly, look({ ok: true }), read("t1", "a.md")])).toBe(1);
  // A count the record reports still wins when it is more.
  expect(stepTotal([look({ ok: true }), read("t1", "a.md")], 40)).toBe(40);
  expect(pausedLine(stepTotal([look({ ok: true }), read("t1", "a.md"), read("t2", "b.md")])))
    .toBe("Paused to check in. 2 steps so far.");

  // It is not a step the record dropped, and steps the record did drop are still counted.
  expect(toolSummary([look({ ok: true }), read("t1", "a.md")], 1)).toBe("Looked at your picture, read 1 file");
  expect(toolSummary([look({ ok: true }), read("t1", "a.md")], 4))
    .toBe("Looked at your picture, read 1 file, 3 more steps");
});

it("shows no step count for a turn whose only step is the picture line", () => {
  for (const only of [look({ ok: true }), look({ ok: false }), look()]) {
    expect(stepTotal([only])).toBe(0);
    expect(toolSummary([only], stepTotal([only]))).not.toMatch(/\bsteps?\b/);
  }
});

// ─────────────────────────────── From the server to the screen ───────────────────────────────

it("shows the line live and under the finished reply, and counts no step for it", async () => {
  primeConversation(id);
  const stream = openReply();
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(stream.response));
  const turn = sendMessage(id, "What is in this picture?");
  await settle();
  stream.emit({ type: "user_message", message: msg("u1", "user") });
  stream.emit({ type: "tool_call", id: "look-1", name: LOOK_AT_PICTURE_STEP, label: SERVER_LABEL });
  await settle();
  const live = session().stream?.toolEvents ?? [];
  expect(live).toHaveLength(1);
  expect(liveToolText(live[0]!)).toBe("Looking at your picture");

  stream.emit({ type: "tool_result", id: "look-1", name: LOOK_AT_PICTURE_STEP, label: SERVER_LABEL, ok: true });
  await settle();
  const looked = session().stream?.toolEvents ?? [];
  expect(liveToolText(looked[0]!)).toBe("Looked at your picture");
  expect(toolSummary(looked)).toBe("Looked at your picture");

  stream.emit({ type: "done", message: msg("a1", "assistant") });
  stream.close();
  await turn;
  const notes = session().turnNotes.a1;
  expect(notes?.tools).toHaveLength(1);
  expect(notes?.toolCount).toBe(0);
  expect(toolSummary(notes?.tools ?? [], stepTotal(notes?.tools ?? [], notes?.toolCount))).toBe("Looked at your picture");
});

it("rebuilds a saved record's count from its list without the picture line", () => {
  const bare = (tools: RunToolEvent[]) => ({ ...run({ tools }), toolCount: undefined });
  expect(readActivity({ runs: [bare([look({ ok: true })])] }).runs[0]?.toolCount).toBe(0);
  expect(readActivity({ runs: [bare([weekly, look({ ok: true }), read("t1", "a.md")])] }).runs[0]?.toolCount).toBe(1);
  const [saved] = readActivity({ runs: [bare([look({ ok: true })])] }).runs[0]?.tools ?? [];
  expect(liveToolText(saved!)).toBe("Looked at your picture");
});
