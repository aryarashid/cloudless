import { describe, expect, it, vi } from "vitest";
import type { MemoryEntry, SavedWorkflow, SurfaceState } from "@cloudless/shared";
import type { ChatCompletionInputMessage } from "../engineTypes.js";
import {
  ATTACHED_WORKFLOW_FRAME_TOKENS, attachedWorkflowCardCap, attachedWorkflowCharLimit, attachedWorkflowFits, buildLayeredSystemPrompt,
  buildOrchestratorToolDefinitions, compactHistoryIfNeeded, estimateTokens, messageBudget, messageTokenCost, prefixBlockCharLimit,
  renderAttachedWorkflow, renderMemorySnapshot, renderProjectInstructions, renderWorkflowIndex, routingHintFrom,
} from "../runtime/agentOrchestrator.js";
import { buildCapabilityGuidance, buildToolDefinitions, type AgentCapabilities } from "../runtime/agentTools.js";
import { SYSTEM_GUIDANCE } from "../runtime/promptRouter.js";
import { toolNamesForSurface } from "../runtime/surfaces.js";

const K4 = 4_096;
const K8 = 8_192;
const K16 = 16_384;
const K32 = 32_768;

/** The message that asks for the workflow: the newest message of the turn. */
const NEWEST = "I have a merge conflict after rebasing, resolve it";
/** An invented folder. A real one would put this computer's paths into the test. */
const FOLDER = "/srv/projects/field-notes";

const CHAT: SurfaceState = { surface: "chat", groups: [] };
const PROJECT: SurfaceState = { surface: "project", groups: [] };

/** What the chat route turns on for a signed-in desktop session with nothing saved yet. */
const BASE_CAPS: AgentCapabilities = {
  imageAvailable: true, webAccessEnabled: true, workspacePath: null, browserPreviewAvailable: true, deviceBridgeAvailable: true,
  subagentsAvailable: true, memoryAvailable: true, pastChatsAvailable: true, workflowsAvailable: false, planAvailable: true,
  clarifyAvailable: true,
};

interface Turn {
  contextLength: number;
  surface: SurfaceState;
  /** Set for a chat with a linked folder. */
  folder?: string;
  /** The text of the folder's instruction file, when it has one. */
  instructionFile?: string;
  memories?: MemoryEntry[];
  savedWorkflows?: SavedWorkflow[];
  /** Messages before the newest one. */
  earlier?: string[];
}

/** One turn's numbers, worked out the way the chat route works them out, with the real tool schemas. */
function turn(input: Turn) {
  const { contextLength, surface } = input;
  const saved = input.savedWorkflows ?? [];
  const caps: AgentCapabilities = { ...BASE_CAPS, workspacePath: input.folder ?? null, workflowsAvailable: saved.length > 0 };
  const tools = [...buildToolDefinitions(caps, surface), ...buildOrchestratorToolDefinitions(toolNamesForSurface(caps, surface))];
  const toolReserve = tools.length > 0 ? estimateTokens(JSON.stringify(tools)) + 256 : 0;
  const workspaceLines = input.folder ? [`[Linked workspace] ${input.folder.split("/").pop()} at ${input.folder}`] : [];
  if (input.instructionFile) {
    workspaceLines.push(renderProjectInstructions("AGENTS.md", input.instructionFile, prefixBlockCharLimit(contextLength, 4_096)));
  }
  const prompt = buildLayeredSystemPrompt({
    capabilityGuidance: buildCapabilityGuidance(caps, surface),
    customInstructions: "",
    memorySnapshot: renderMemorySnapshot(input.memories ?? [], contextLength),
    workflowIndex: renderWorkflowIndex(saved, contextLength),
    workspaceContext: workspaceLines.join("\n"),
    routingHint: routingHintFrom(SYSTEM_GUIDANCE[input.folder ? "coding" : "chat"]),
  });
  const history: ChatCompletionInputMessage[] = [...(input.earlier ?? []), NEWEST]
    .map((content, index, all) => ({ role: (all.length - index) % 2 === 1 ? "user" : "assistant", content }) as ChatCompletionInputMessage);
  const summaryLine = messageBudget(contextLength, toolReserve);
  const promptTokens = messageTokenCost({ role: "system", content: prompt });
  const historyTokens = history.reduce((sum, message) => sum + messageTokenCost(message), 0);
  return {
    tools, toolReserve, prompt, history, summaryLine, promptTokens, historyTokens,
    limit: attachedWorkflowCharLimit({ contextLength, summaryLine, promptTokens, historyTokens }),
  };
}

const memory = (category: MemoryEntry["category"], index: number, chars: number): MemoryEntry => ({
  id: `m-${category}-${index}`, category, content: `Fact ${index}: ${"likes short plain answers. ".repeat(20)}`.slice(0, chars), createdAt: 1, updatedAt: 1,
});
/** As much memory as the two lists hold: 1,500 characters of preferences and 2,000 of notes. */
const FULL_MEMORY: MemoryEntry[] = [
  ...[400, 400, 400, 300].map((chars, index) => memory("preferences", index, chars)),
  ...[400, 400, 400, 400, 400].map((chars, index) => memory("notes", index, chars)),
];
/** More saved workflows than the list in the prompt has room for. */
const FULL_INDEX: SavedWorkflow[] = Array.from({ length: 20 }, (_, index) => ({
  id: `w-${index}`, name: `Weekly update ${index + 1}`, description: "Write the weekly update for the team from what shipped and what slipped. ".repeat(3).slice(0, 160),
  instructions: "1. List what shipped.", createdAt: 1, updatedAt: 1,
}));
const FULL_INSTRUCTION_FILE = "Use two spaces. Run the checks before you say a change is done.\n".repeat(80).slice(0, 4_096);

/* ------------------------------------------------------------------------ */
/* The most a card may ever hold                                            */
/* ------------------------------------------------------------------------ */

describe("the most a workflow card may hold", () => {
  it("is a tenth of the model's window, and never more than 8,000 characters", () => {
    expect(attachedWorkflowCardCap(K4)).toBe(1_433);
    expect(attachedWorkflowCardCap(K8)).toBe(2_867);
    expect(attachedWorkflowCardCap(K16)).toBe(5_734);
    expect(attachedWorkflowCardCap(K32)).toBe(8_000);
    expect(attachedWorkflowCardCap(131_072)).toBe(8_000);
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) expect(attachedWorkflowCardCap(bad), String(bad)).toBe(0);
  });

  it("is what a turn with plenty of room gets", () => {
    const roomy = { summaryLine: 1_000_000, promptTokens: 300, historyTokens: 20 };
    expect(attachedWorkflowCharLimit({ contextLength: K4, ...roomy })).toBe(1_433);
    expect(attachedWorkflowCharLimit({ contextLength: K8, ...roomy })).toBe(2_867);
    expect(attachedWorkflowCharLimit({ contextLength: K16, ...roomy })).toBe(5_734);
    expect(attachedWorkflowCharLimit({ contextLength: K32, ...roomy })).toBe(8_000);
  });
});

/* ------------------------------------------------------------------------ */
/* The room that is left                                                    */
/* ------------------------------------------------------------------------ */

describe("the room left for a workflow card", () => {
  /** A turn with exactly `room` tokens between what is already sent and the line where a summary starts. */
  const withRoom = (room: number, historyTokens = 400) => ({
    contextLength: K32, promptTokens: 600, historyTokens, summaryLine: 600 + historyTokens + ATTACHED_WORKFLOW_FRAME_TOKENS + room,
  });

  it("is a quarter of what is free below the line, in characters", () => {
    expect(attachedWorkflowCharLimit(withRoom(2_000))).toBe(1_750);
    expect(attachedWorkflowCharLimit(withRoom(4_000))).toBe(3_500);
    // From here up the cap holds.
    expect(attachedWorkflowCharLimit(withRoom(9_143))).toBe(8_000);
    expect(attachedWorkflowCharLimit(withRoom(50_000))).toBe(8_000);
  });

  it("is nothing when it would be under 800 characters", () => {
    expect(attachedWorkflowCharLimit(withRoom(915))).toBe(800);
    expect(attachedWorkflowCharLimit(withRoom(914))).toBe(0); // 799 characters.
    expect(attachedWorkflowCharLimit(withRoom(0))).toBe(0);
    expect(attachedWorkflowCharLimit(withRoom(-500))).toBe(0);
    // 800 is a floor on the room. A short workflow is sent whole in it.
    const short = "Roast it. ".repeat(30).trim();
    const rendered = renderAttachedWorkflow({ kind: "found", name: "roasting", body: short }, attachedWorkflowCharLimit(withRoom(915)));
    expect(rendered?.card).toContain(short);
    expect(rendered?.shortened).toBe(false);
    expect(renderAttachedWorkflow({ kind: "found", name: "roasting", body: short }, attachedWorkflowCharLimit(withRoom(914)))).toBeNull();
  });

  it("shrinks as the chat grows, and is gone before the chat reaches the line", () => {
    const at = (historyTokens: number) => attachedWorkflowCharLimit({ contextLength: K8, summaryLine: 5_214, promptTokens: 344, historyTokens });
    expect(at(23)).toBe(2_867);
    // 5,214 less 344, the frame and 3,277 for a full card leaves 1,353 for the chat so far.
    expect(at(5_214 - 344 - ATTACHED_WORKFLOW_FRAME_TOKENS - 3_277)).toBe(2_867);
    expect(at(2_500)).toBe(Math.floor((5_214 - 344 - 2_500 - ATTACHED_WORKFLOW_FRAME_TOKENS) * 3.5 / 4));
    expect(at(2_500)).toBeLessThan(2_867);
    expect(at(3_000)).toBeLessThan(at(2_500));
    expect(at(3_000)).toBeGreaterThanOrEqual(800);
    expect(at(4_000)).toBe(0);
    // A chat just under the line gets no card, so a matching message there never starts a summary.
    expect(at(5_214 - 344 - 10)).toBe(0);
    expect(at(6_000)).toBe(0);
  });

  it("is nothing when a number is missing or is not one", () => {
    const good = { contextLength: K8, summaryLine: 5_214, promptTokens: 344, historyTokens: 23 };
    expect(attachedWorkflowCharLimit(good)).toBe(2_867);
    for (const key of ["contextLength", "summaryLine", "promptTokens", "historyTokens"] as const) {
      for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, undefined as unknown as number]) {
        expect(attachedWorkflowCharLimit({ ...good, [key]: bad }), `${key} ${String(bad)}`).toBe(0);
      }
    }
    expect(attachedWorkflowCharLimit({ ...good, promptTokens: -50 })).toBe(2_867);
    expect(attachedWorkflowCharLimit({ ...good, contextLength: 0 })).toBe(0);
  });

  it("never lets a card of that size push the chat past the line", async () => {
    const longest = "a".repeat(64);
    const body = Array.from({ length: 400 }, (_, index) => `${index + 1}. Do the next part of the job and check it.`).join("\n");
    let attached = 0;
    for (const contextLength of [K4, K8, K16, K32]) {
      const base = turn({ contextLength, surface: CHAT });
      for (let earlierTokens = 0; earlierTokens < base.summaryLine; earlierTokens += 97) {
        // Eight messages, so only the size decides whether a summary starts.
        const earlier = Array.from({ length: 8 }, () => "x".repeat(Math.floor((earlierTokens / 8) * 3.5)));
        const now = turn({ contextLength, surface: CHAT, earlier });
        if (now.limit === 0) continue;
        const rendered = renderAttachedWorkflow({ kind: "found", name: longest, body }, now.limit);
        expect(rendered).not.toBeNull();
        const system: ChatCompletionInputMessage = { role: "system", content: buildLayeredSystemPrompt({ identity: now.prompt, attachedWorkflow: rendered!.card }) };
        const total = messageTokenCost(system) + now.historyTokens;
        expect(total, `${contextLength} with ${earlierTokens} earlier`).toBeLessThanOrEqual(now.summaryLine);
        expect(attachedWorkflowFits(rendered!.card, now)).toBe(true);
        attached += 1;
      }
      // The same holds in the code that starts the summary: with a card of the full size it is not called.
      const earlier = Array.from({ length: 8 }, () => "x".repeat(200));
      const now = turn({ contextLength, surface: CHAT, earlier });
      const rendered = renderAttachedWorkflow({ kind: "found", name: longest, body }, now.limit)!;
      const summarize = vi.fn(async () => "summary");
      const messages: ChatCompletionInputMessage[] = [
        { role: "system", content: buildLayeredSystemPrompt({ identity: now.prompt, attachedWorkflow: rendered.card }) }, ...now.history,
      ];
      const result = await compactHistoryIfNeeded({
        messages, keys: now.history.map((_, index) => `k${index}`), contextLength, reservedTokens: now.toolReserve, summarize,
      });
      expect(summarize).not.toHaveBeenCalled();
      expect(result.messages).toBe(messages);
    }
    expect(attached).toBeGreaterThan(40);
  });
});

/* ------------------------------------------------------------------------ */
/* A card kept from an earlier turn                                         */
/* ------------------------------------------------------------------------ */

describe("a card kept from an earlier turn", () => {
  const card = renderAttachedWorkflow({ kind: "saved", name: "Weekly update", instructions: "1. List what shipped.\n".repeat(60) }, 2_867)!.card;
  const cost = Math.ceil((card.length + 2) / 3.5);

  it("stays while the chat with it is at or under the line", () => {
    expect(attachedWorkflowFits(card, { summaryLine: 5_214, promptTokens: 344, historyTokens: 23 })).toBe(true);
    expect(attachedWorkflowFits(card, { summaryLine: 344 + 2_000 + cost, promptTokens: 344, historyTokens: 2_000 })).toBe(true);
    // A card that was cut to fit stays on the next turn, though less room is left than when it attached.
    const tight = { contextLength: K8, summaryLine: 5_214, promptTokens: 344, historyTokens: 3_000 };
    const cut = renderAttachedWorkflow({ kind: "saved", name: "Weekly update", instructions: "1. List what shipped.\n".repeat(300) }, attachedWorkflowCharLimit(tight))!;
    expect(cut.shortened).toBe(true);
    expect(attachedWorkflowFits(cut.card, { ...tight, historyTokens: tight.historyTokens + 300 })).toBe(true);
  });

  it("goes when it would push the chat past the line, or a number is not one", () => {
    expect(attachedWorkflowFits(card, { summaryLine: 344 + 2_000 + cost - 1, promptTokens: 344, historyTokens: 2_000 })).toBe(false);
    expect(attachedWorkflowFits(card, { summaryLine: 5_214, promptTokens: 344, historyTokens: 5_000 })).toBe(false);
    expect(attachedWorkflowFits(card, { summaryLine: Number.NaN, promptTokens: 344, historyTokens: 23 })).toBe(false);
    expect(attachedWorkflowFits(card, { summaryLine: 5_214, promptTokens: 344, historyTokens: Number.NaN })).toBe(false);
    expect(attachedWorkflowFits("", { summaryLine: 5_214, promptTokens: 344, historyTokens: 23 })).toBe(false);
  });
});

/* ------------------------------------------------------------------------ */
/* Real turns                                                               */
/* ------------------------------------------------------------------------ */

describe("the room on real turns, with the tool lists the app sends", () => {
  /**
   * A bare project: a chat with a linked folder and nothing else that takes room. That means no
   * project brief, no instruction file in the folder, no memory, no saved workflow (so no list of
   * them and no load_workflow tool), and only the base tool groups: no browser, device or research tools.
   */
  const bareProject = (contextLength: number) => turn({ contextLength, surface: PROJECT, folder: FOLDER });

  it("gives a plain chat on an 8K model the full 2,867 characters", () => {
    const chat = turn({ contextLength: K8, surface: CHAT });
    expect(chat.tools.length).toBeGreaterThan(0);
    expect(chat.limit).toBe(2_867);
  });

  it("gives a bare project on an 8K model the full 2,867 characters", () => {
    const project = bareProject(K8);
    // The folder's own tools are in the list, and the tool for saved workflows is not.
    const names = project.tools.map((tool) => tool.function.name);
    expect(names).toContain("workspace_read_file");
    expect(names).not.toContain("load_workflow");
    expect(names).not.toContain("run_agent_swarm");
    expect(project.prompt).toContain(`[Linked workspace] field-notes at ${FOLDER}`);
    expect(project.prompt).not.toContain("[Project brief]");
    expect(project.prompt).not.toContain("[Project instructions from");
    expect(project.prompt).not.toContain("[What you remember about the user]");
    expect(project.prompt).not.toContain("[Saved workflows]");
    expect(project.limit).toBe(2_867);
  });

  it("gives a project on a 4K model nothing", () => {
    expect(bareProject(K4).limit).toBe(0);
    // The tool list alone takes most of a 4K window there.
    expect(bareProject(K4).toolReserve).toBeGreaterThan(1_500);
  });

  it("gives larger models the full cap in a chat and in a bare project", () => {
    expect(turn({ contextLength: K16, surface: CHAT }).limit).toBe(5_734);
    expect(bareProject(K16).limit).toBe(5_734);
    expect(turn({ contextLength: K32, surface: CHAT }).limit).toBe(8_000);
    expect(bareProject(K32).limit).toBe(8_000);
  });

  it("gives a plain chat on a 4K model most of its 1,433 characters", () => {
    const { limit } = turn({ contextLength: K4, surface: CHAT });
    expect(limit).toBeGreaterThanOrEqual(1_250);
    expect(limit).toBeLessThanOrEqual(1_433);
  });

  it("gives an 8K project with the browser, device and research tools about 1,750 characters", () => {
    const { limit } = turn({ contextLength: K8, surface: { surface: "project", groups: ["browser", "device", "research"] }, folder: FOLDER });
    expect(limit).toBeGreaterThanOrEqual(1_500);
    expect(limit).toBeLessThanOrEqual(2_000);
  });

  it("gives nothing when memory, the saved list or an instruction file have used the room", () => {
    expect(turn({ contextLength: K4, surface: CHAT, memories: FULL_MEMORY, savedWorkflows: FULL_INDEX }).limit).toBe(0);
    expect(turn({
      contextLength: K8, surface: PROJECT, folder: FOLDER, instructionFile: FULL_INSTRUCTION_FILE, memories: FULL_MEMORY, savedWorkflows: FULL_INDEX,
    }).limit).toBe(0);
    // The same 8K chat with nothing saved keeps the full cap, so it is those parts that took the room.
    expect(turn({ contextLength: K8, surface: CHAT, memories: FULL_MEMORY, savedWorkflows: FULL_INDEX }).limit).toBeGreaterThan(0);
  });

  it("gives a long chat nothing, and the turn starts no summary", async () => {
    // Eight earlier messages that bring the chat to just under the line.
    const start = turn({ contextLength: K8, surface: CHAT });
    const free = start.summaryLine - start.promptTokens - start.historyTokens;
    const earlier = Array.from({ length: 8 }, () => "x".repeat(Math.floor(((free - 8 * 8 - 20) / 8) * 3.5)));
    const long = turn({ contextLength: K8, surface: CHAT, earlier });
    expect(long.summaryLine - long.promptTokens - long.historyTokens).toBeGreaterThanOrEqual(0);
    expect(long.summaryLine - long.promptTokens - long.historyTokens).toBeLessThan(40);
    expect(long.limit).toBe(0);
    const summarize = vi.fn(async () => "summary");
    await compactHistoryIfNeeded({
      messages: [{ role: "system", content: long.prompt }, ...long.history], keys: long.history.map((_, index) => `k${index}`),
      contextLength: K8, reservedTokens: long.toolReserve, summarize,
    });
    expect(summarize).not.toHaveBeenCalled();
  });
});
