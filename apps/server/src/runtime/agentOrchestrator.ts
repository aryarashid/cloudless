import { randomUUID } from "node:crypto";
import type { ChatStreamEvent, ModelRole, SubagentUpdate } from "@cloudless/shared";
import type {
  ChatCompletionInputMessage,
  ChatContentPart,
  ILlamaRuntime,
  StreamCompletionResult,
  ToolCallRecord,
  ToolDefinition,
} from "../engineTypes.js";
import {
  buildCapabilityGuidance,
  buildToolDefinitions,
  capToolResult,
  contentText,
  executeAgentTool,
  READ_ONLY_TOOL_NAMES,
  type AgentCapabilities,
  type ToolExecutionContext,
  type ToolExecutionOutcome,
} from "./agentTools.js";

/* ------------------------------------------------------------------------ */
/* Token Estimation & Group-Aware Context Trimming                          */
/* ------------------------------------------------------------------------ */

/** Rough per-image prompt cost for vision models (fixed, never the data URL length). */
export const IMAGE_TOKEN_ESTIMATE = 800;
const CHARS_PER_TOKEN = 3.5;

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / CHARS_PER_TOKEN) + 8;
}

export function messageTokenCost(message: ChatCompletionInputMessage): number {
  let chars = 0;
  let images = 0;
  if (typeof message.content === "string") chars += message.content.length;
  else if (Array.isArray(message.content)) {
    for (const part of message.content) {
      if (part.type === "text") chars += part.text.length;
      else images += 1;
    }
  }
  if (message.tool_calls) chars += JSON.stringify(message.tool_calls).length;
  return Math.ceil(chars / CHARS_PER_TOKEN) + 8 + images * IMAGE_TOKEN_ESTIMATE;
}

function clampText(text: string, maxTokens: number): string {
  const maxChars = Math.max(256, Math.floor(Math.max(1, maxTokens - 8) * CHARS_PER_TOKEN));
  if (text.length <= maxChars) return text;
  const notice = "\n\n[Truncated to fit the local model context window]";
  return `${text.slice(0, Math.max(0, maxChars - notice.length)).trimEnd()}${notice}`;
}

/** Shrinks one message to roughly `maxTokens`, keeping tool results valid JSON and images intact. */
function clampMessage(message: ChatCompletionInputMessage, maxTokens: number): ChatCompletionInputMessage {
  if (messageTokenCost(message) <= maxTokens) return message;
  if (message.role === "tool" && typeof message.content === "string") {
    const bytes = Math.max(512, Math.floor(maxTokens * CHARS_PER_TOKEN));
    return { ...message, content: capToolResult(message.content, bytes) };
  }
  if (typeof message.content === "string") return { ...message, content: clampText(message.content, maxTokens) };
  if (Array.isArray(message.content)) {
    const imageCost = message.content.filter((part) => part.type === "image_url").length * IMAGE_TOKEN_ESTIMATE;
    let remaining = Math.max(256, maxTokens - imageCost);
    const parts: ChatContentPart[] = message.content.map((part) => {
      if (part.type !== "text") return part;
      const text = clampText(part.text, remaining);
      remaining = Math.max(64, remaining - estimateTokens(text));
      return { type: "text", text };
    });
    return { ...message, content: parts };
  }
  return message;
}

/**
 * Splits history into units that must be kept or dropped together: an assistant turn that
 * called tools travels with its tool results, so trimming never leaves an orphaned half.
 */
export function groupMessages(messages: readonly ChatCompletionInputMessage[]): ChatCompletionInputMessage[][] {
  const groups: ChatCompletionInputMessage[][] = [];
  for (const message of messages) {
    const last = groups.at(-1);
    if (message.role === "tool") {
      const head = last?.[0];
      if (last && head?.role === "assistant" && head.tool_calls?.length) last.push(message);
      // A tool result without its call is meaningless to the model; drop it.
      continue;
    }
    groups.push([message]);
  }
  return groups;
}

/** Replaces a completed tool call's arguments with a short, still valid JSON placeholder. */
function compactToolCallArguments(message: ChatCompletionInputMessage): ChatCompletionInputMessage {
  if (message.role !== "assistant" || !message.tool_calls?.length) return message;
  return {
    ...message,
    tool_calls: message.tool_calls.map((call) => call.function.arguments.length <= 200 ? call : {
      ...call,
      function: {
        ...call.function,
        arguments: JSON.stringify({
          _compacted: `Arguments (${call.function.arguments.length} characters) were removed to fit the context window. The call already ran; see its result.`,
        }),
      },
    }),
  };
}

/** Drops image parts from a message, leaving the text and a short note per image. */
function withoutImages(message: ChatCompletionInputMessage): ChatCompletionInputMessage {
  return Array.isArray(message.content) ? { ...message, content: contentText(message.content) } : message;
}

/**
 * Keeps the system prompt, the whole active exchange (latest user message and every tool round
 * after it), then as many earlier groups as fit, newest first. Every tool result is capped at
 * 16 KB first; if the active exchange still does not fit, older tool results in it shrink, then
 * bulky arguments of completed tool calls (for example a huge write_file) are compacted, and
 * only then is the user message clamped. If it is still over, the oldest completed
 * assistant+tool groups are dropped together, then the system prompt is clamped. The result
 * always fits the budget and never contains an orphaned tool result.
 *
 * `reservedTokens` is room kept for what is sent beside the messages, such as the tool schemas
 * (callers pass `estimateTokens(JSON.stringify(tools)) + 256`).
 */
export function trimMessagesToContext(
  messages: ChatCompletionInputMessage[],
  contextLength: number,
  reservedTokens = 0,
): ChatCompletionInputMessage[] {
  const reserved = Number.isFinite(reservedTokens) ? Math.max(0, Math.floor(reservedTokens)) : 0;
  const budget = Math.max(256, Math.max(1024, Math.floor(contextLength * 0.75)) - reserved);
  let system = messages[0]?.role === "system" ? messages[0] : undefined;
  const body = (system ? messages.slice(1) : messages).map((message) =>
    message.role === "tool" && typeof message.content === "string"
      ? { ...message, content: capToolResult(message.content) }
      : message);

  const lastUser = body.findLastIndex((message) => message.role === "user");
  const activeStart = lastUser === -1 ? 0 : lastUser;
  const active = groupMessages(body.slice(activeStart)).flat();
  const earlier = groupMessages(body.slice(0, activeStart));

  let systemCost = system ? messageTokenCost(system) : 0;
  const cost = (list: readonly ChatCompletionInputMessage[]) => list.reduce((sum, m) => sum + messageTokenCost(m), 0);

  let activeCost = cost(active);
  if (systemCost + activeCost > budget) {
    // Shrink tool results first, oldest first, but never below a useful floor.
    for (let i = 0; i < active.length && systemCost + activeCost > budget; i++) {
      const item = active[i]!;
      if (item.role !== "tool") continue;
      const overflow = systemCost + activeCost - budget;
      const current = messageTokenCost(item);
      const shrunk = clampMessage(item, Math.max(256, current - overflow));
      active[i] = shrunk;
      activeCost += messageTokenCost(shrunk) - current;
    }
    // Then compact the arguments of completed tool calls, oldest first, before touching the
    // request. Every assistant tool call in the active exchange is completed, because its
    // results follow it.
    for (let i = 0; i < active.length && systemCost + activeCost > budget; i++) {
      const item = active[i]!;
      if (item.role !== "assistant" || !item.tool_calls?.length) continue;
      const compacted = compactToolCallArguments(item);
      activeCost += messageTokenCost(compacted) - messageTokenCost(item);
      active[i] = compacted;
    }
    // Drop the oldest completed assistant+tool groups BEFORE ever shortening the user request.
    if (systemCost + activeCost > budget && active.length > 1) {
      const head = active[0]!.role === "user" ? [active[0]!] : [];
      const groups = groupMessages(active.slice(head.length));
      while (groups.length && systemCost + cost(head) + cost(groups.flat()) > budget) groups.shift();
      active.splice(0, active.length, ...head, ...groups.flat());
      activeCost = cost(active);
    }
    // Only then clamp the user request itself so the turn still fits.
    const head = active[0];
    if (head && systemCost + activeCost > budget) {
      const current = messageTokenCost(head);
      const allowed = Math.max(256, budget - systemCost - (activeCost - current));
      const clamped = clampMessage(head, allowed);
      active[0] = clamped;
      activeCost += messageTokenCost(clamped) - current;
    }
  }
  // Still over: images go first, then the system prompt and the request are clamped to fit.
  if (systemCost + activeCost > budget) {
    for (let i = 0; i < active.length; i++) active[i] = withoutImages(active[i]!);
    activeCost = cost(active);
  }
  if (system && systemCost + activeCost > budget) {
    system = clampMessage(system, Math.max(64, budget - activeCost));
    systemCost = messageTokenCost(system);
  }
  for (let i = 0; i < active.length && systemCost + activeCost > budget; i++) {
    const item = active[i]!;
    const current = messageTokenCost(item);
    const clamped = clampMessage(item, Math.max(16, current - (systemCost + activeCost - budget)));
    active[i] = clamped;
    activeCost += messageTokenCost(clamped) - current;
  }

  let used = systemCost + activeCost;
  const keptEarlier: ChatCompletionInputMessage[][] = [];
  for (let i = earlier.length - 1; i >= 0; i--) {
    const group = earlier[i]!;
    const groupCost = cost(group);
    if (used + groupCost > budget) break;
    keptEarlier.unshift(group);
    used += groupCost;
  }
  // Earlier history should open on a user turn, not a reply to a question the model can't see.
  while (keptEarlier.length && keptEarlier[0]![0]!.role !== "user") keptEarlier.shift();

  const result = [...keptEarlier.flat(), ...active];
  return system ? [system, ...result] : result;
}

/* ------------------------------------------------------------------------ */
/* Rolling Context Compaction                                               */
/* ------------------------------------------------------------------------ */

export const SUMMARY_HEADER = "[Earlier conversation summary]";
const COMPACTION_THRESHOLD = 0.75;
const COMPACTION_MIN_MESSAGES = 6;
const SUMMARY_MAX_CHARS = 2_400;

export interface CompactionCache {
  /** Keys of the body messages the summary covers, joined. Used as a prefix check. */
  coveredKey: string;
  coveredCount: number;
  summary: string;
}

export interface CompactionResult {
  messages: ChatCompletionInputMessage[];
  cache?: CompactionCache;
  compacted?: { summarizedMessages: number; summaryPreview: string };
}

export const SUMMARIZER_SYSTEM_PROMPT = [
  "You compress chat history for a local assistant that is running out of context.",
  "Write a concise summary of the conversation so far, in plain bullet points.",
  "Keep: the user's goals and preferences, decisions made, facts and numbers, file names and paths, code or designs produced, generated image URLs (/api/images/...), and open tasks.",
  "Drop greetings and filler. Do not invent anything. Do not address the user. Stay under 300 words.",
].join("\n");

function withSummary(
  system: ChatCompletionInputMessage | undefined,
  summary: string,
  rest: ChatCompletionInputMessage[],
): ChatCompletionInputMessage[] {
  const base = system ? contentText(system.content).trim() : "";
  const block = `${SUMMARY_HEADER}\n${summary}`;
  return [{ role: "system", content: base ? `${base}\n\n${block}` : block }, ...rest];
}

function transcriptOf(messages: readonly ChatCompletionInputMessage[], maxChars: number): string {
  const lines = messages.map((message) => {
    const label = message.role === "user" ? "User" : message.role === "assistant" ? "Assistant" : message.role === "tool" ? `Tool (${message.name ?? "result"})` : "System";
    let text = contentText(message.content, "[image]").trim();
    if (!text && message.tool_calls?.length) text = `called ${message.tool_calls.map((c) => c.function.name).join(", ")}`;
    if (text.length > 1_500) text = `${text.slice(0, 1_500)} …`;
    return `${label}: ${text}`;
  });
  let transcript = lines.join("\n\n");
  // Keep the most recent part when the older history is very long.
  if (transcript.length > maxChars) transcript = `…${transcript.slice(transcript.length - maxChars)}`;
  return transcript;
}

/**
 * When history passes ~75% of the context window and has more than six messages, folds older
 * turns into a short summary inside the leading system message. The latest exchange stays
 * verbatim. A cached summary is reused while it still fits, so most turns cost nothing extra.
 * `keys` identify body messages (id plus content length), so edits and regenerations invalidate it.
 */
export async function compactHistoryIfNeeded(options: {
  messages: ChatCompletionInputMessage[];
  keys: readonly string[];
  contextLength: number;
  summarize: (transcript: string) => Promise<string>;
  cache?: CompactionCache;
}): Promise<CompactionResult> {
  const { messages, keys, contextLength, summarize } = options;
  const system = messages[0]?.role === "system" ? messages[0] : undefined;
  const body = system ? messages.slice(1) : messages;
  if (keys.length !== body.length) return { messages };
  const threshold = Math.floor(contextLength * COMPACTION_THRESHOLD);
  const total = (list: readonly ChatCompletionInputMessage[]) => list.reduce((sum, m) => sum + messageTokenCost(m), 0);

  const cache = options.cache;
  const cacheApplies = Boolean(
    cache && cache.coveredCount < body.length && keys.slice(0, cache.coveredCount).join("|") === cache.coveredKey,
  );
  if (cache && cacheApplies) {
    const reused = withSummary(system, cache.summary, body.slice(cache.coveredCount));
    if (total(reused) <= threshold) return { messages: reused, cache };
  }
  if (total(messages) <= threshold || body.length <= COMPACTION_MIN_MESSAGES) {
    return { messages, ...(cache && cacheApplies ? { cache } : {}) };
  }

  // Keep a recent tail of about 40% of the window so later turns can reuse this summary.
  const lastUser = body.findLastIndex((message) => message.role === "user");
  if (lastUser <= 0) return { messages };
  const tailBudget = Math.floor(contextLength * 0.4);
  let tailStart = lastUser;
  let tailCost = total(body.slice(lastUser));
  for (let i = lastUser - 1; i > 0; i--) {
    if (body[i]!.role !== "user") continue;
    const extra = total(body.slice(i, tailStart));
    if (tailCost + extra > tailBudget) break;
    tailStart = i;
    tailCost += extra;
  }
  const from = cache && cacheApplies && cache.coveredCount <= tailStart ? cache.coveredCount : 0;
  const older = body.slice(from, tailStart);
  if (from === 0 && older.length < 2) return { messages };

  const transcriptBudget = Math.max(4_000, Math.floor(contextLength * 0.5 * CHARS_PER_TOKEN));
  const previous = from > 0 && cache ? `Summary of the conversation before this point:\n${cache.summary}\n\n` : "";
  const transcript = `${previous}${transcriptOf(older, transcriptBudget - previous.length)}`;
  let summary = (await summarize(transcript)).trim();
  if (!summary) throw new Error("The summary was empty.");
  if (summary.length > SUMMARY_MAX_CHARS) summary = `${summary.slice(0, SUMMARY_MAX_CHARS).trimEnd()} …`;

  const nextCache: CompactionCache = { coveredKey: keys.slice(0, tailStart).join("|"), coveredCount: tailStart, summary };
  return {
    messages: withSummary(system, summary, body.slice(tailStart)),
    cache: nextCache,
    compacted: { summarizedMessages: tailStart, summaryPreview: summary.slice(0, 240) },
  };
}

/* ------------------------------------------------------------------------ */
/* Local Multi-Agent Orchestrator                                           */
/* ------------------------------------------------------------------------ */

export const MAX_SWARM_TASKS = 4;
export const MAX_SUBAGENT_TOOL_ROUNDS = 4;
export const MAX_SUBAGENT_SUMMARY_BYTES = 4 * 1024;
export const ORCHESTRATOR_TOOL_NAMES: ReadonlySet<string> = new Set(["delegate_subagent", "run_agent_swarm"]);

export interface SubagentTask {
  role: string;
  task: string;
  tier?: ModelRole;
  readOnly?: boolean;
}

export interface ResolvedSubagentModel {
  modelId: string;
  modelPath: string;
  contextLength: number;
  modelName: string;
  tier: ModelRole;
}

export interface OrchestratorDeps {
  runtime: Pick<ILlamaRuntime, "streamChatCompletion">;
  /** The shared single-model runtime queue. Acquired per model round, never held across tools. */
  useRuntime: <T>(run: () => Promise<T>, signal?: AbortSignal) => Promise<T>;
  /** Maps a tier to an installed model, falling back to the parent's model. */
  resolveModel: (tier?: ModelRole) => ResolvedSubagentModel;
  activeModelId: () => string | null;
  parentModelId: string;
  caps: AgentCapabilities;
  /** Shared tool context (signal, approvals, image queue, preview). Caps and allowlist are set per subagent. */
  toolContext: Omit<ToolExecutionContext, "caps" | "allowedTools">;
  emit: (event: ChatStreamEvent) => void;
  temperature?: number;
}

export interface SubagentResult {
  id: string;
  role: string;
  modelName: string;
  tier: ModelRole;
  ok: boolean;
  summary: string;
  toolCalls: number;
  durationMs: number;
}

const tierSchema = {
  type: "string",
  enum: ["fast", "balanced", "smart"],
  description: "Model size to use: fast (quick lookups), balanced, or smart (hard reasoning). Defaults to your own model.",
};

const taskProperties = {
  role: { type: "string", description: "Short role name, such as \"researcher\" or \"code reviewer\"." },
  task: { type: "string", description: "Complete, self-contained instructions. The subagent cannot see this conversation." },
  tier: tierSchema,
  readOnly: {
    type: "boolean",
    description: "Default true: only read/search/inspect tools. Set false to let it edit files or run commands (the user still approves each one).",
  },
};

export function buildOrchestratorToolDefinitions(): ToolDefinition[] {
  return [
    {
      type: "function",
      function: {
        name: "delegate_subagent",
        description:
          "Hand one focused sub-task to a local subagent that works in its own fresh context window with its own tools, then returns a compact summary.",
        parameters: { type: "object", properties: taskProperties, required: ["role", "task"] },
      },
    },
    {
      type: "function",
      function: {
        name: "run_agent_swarm",
        description:
          "Run up to 4 independent sub-tasks with local subagents. Cloudless schedules them to avoid model swaps and returns each subagent's summary.",
        parameters: {
          type: "object",
          properties: {
            tasks: {
              type: "array",
              maxItems: MAX_SWARM_TASKS,
              minItems: 1,
              items: { type: "object", properties: taskProperties, required: ["role", "task"] },
            },
          },
          required: ["tasks"],
        },
      },
    },
  ];
}

export function parseSubagentTask(raw: unknown): SubagentTask {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Each task must be an object.");
  const { role, task, tier, readOnly } = raw as Record<string, unknown>;
  if (typeof role !== "string" || !role.trim()) throw new Error("role is required.");
  if (typeof task !== "string" || !task.trim()) throw new Error("task is required.");
  if (tier !== undefined && tier !== null && tier !== "fast" && tier !== "balanced" && tier !== "smart") {
    throw new Error("tier must be fast, balanced, or smart.");
  }
  if (readOnly !== undefined && readOnly !== null && typeof readOnly !== "boolean") throw new Error("readOnly must be a boolean.");
  return {
    role: role.trim().slice(0, 60),
    task: task.trim().slice(0, 8_000),
    ...(typeof tier === "string" ? { tier } : {}),
    readOnly: readOnly !== false,
  };
}

function capBytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let end = Math.min(text.length, maxBytes);
  while (end > 0 && Buffer.byteLength(text.slice(0, end), "utf8") > maxBytes - 4) end = Math.floor(end * 0.9);
  return `${text.slice(0, end).trimEnd()} …`;
}

function subagentSystemPrompt(task: SubagentTask, caps: AgentCapabilities, toolNames: readonly string[]): string {
  return [
    `You are a focused ${task.role} subagent working for the main Cloudless assistant on this computer.`,
    "Complete only the task you are given. You cannot talk to the user, and you cannot start other subagents.",
    toolNames.length ? `Tools available to you: ${toolNames.join(", ")}.` : "You have no tools; answer from your own knowledge.",
    task.readOnly ? "You are read-only: inspect and report, do not change anything." : "",
    toolNames.length ? buildCapabilityGuidance(caps) : "",
    "Finish with a compact report for the main assistant: key findings, concrete facts (paths, URLs, numbers), and anything left unresolved. Use short bullet points. No preamble.",
  ].filter(Boolean).join("\n\n");
}

/** Runs one subagent in a fresh context with up to four tool rounds. Never throws for task errors. */
export async function runSubagent(
  task: SubagentTask,
  deps: OrchestratorDeps,
  options: { model?: ResolvedSubagentModel; summaryBytes?: number } = {},
): Promise<SubagentResult> {
  const id = `sub_${randomUUID().slice(0, 12)}`;
  const started = Date.now();
  const signal = deps.toolContext.signal;
  let model: ResolvedSubagentModel;
  try {
    model = options.model ?? deps.resolveModel(task.tier);
  } catch (error) {
    const summary = error instanceof Error ? error.message : "No local model is available for this subagent.";
    return { id, role: task.role, modelName: "", tier: task.tier ?? "balanced", ok: false, summary, toolCalls: 0, durationMs: 0 };
  }
  const update = (status: SubagentUpdate["status"], extra: Partial<SubagentUpdate> = {}) =>
    deps.emit({
      type: "subagent_update",
      subagent: { id, role: task.role, task: task.task.slice(0, 200), modelName: model.modelName, tier: model.tier, status, ...extra },
    });
  update("running");

  const caps: AgentCapabilities = { ...deps.caps, subagentsAvailable: false };
  const available = buildToolDefinitions(caps).filter((tool) => !ORCHESTRATOR_TOOL_NAMES.has(tool.function.name));
  const tools = task.readOnly ? available.filter((tool) => READ_ONLY_TOOL_NAMES.has(tool.function.name)) : available;
  const allowedTools = new Set(tools.map((tool) => tool.function.name));
  const messages: ChatCompletionInputMessage[] = [
    { role: "system", content: subagentSystemPrompt(task, caps, [...allowedTools]) },
    { role: "user", content: task.task },
  ];

  // Tool schemas share the context window with the messages.
  const toolReserve = estimateTokens(JSON.stringify(tools)) + 256;
  let finalText = "";
  let toolCallCount = 0;
  try {
    for (let round = 0; round <= MAX_SUBAGENT_TOOL_ROUNDS; round++) {
      signal.throwIfAborted();
      const finalRound = round === MAX_SUBAGENT_TOOL_ROUNDS || tools.length === 0;
      const result: StreamCompletionResult = await deps.useRuntime(() => deps.runtime.streamChatCompletion({
        modelId: model.modelId,
        modelPath: model.modelPath,
        contextLength: model.contextLength,
        messages: trimMessagesToContext(messages, model.contextLength, finalRound ? 0 : toolReserve),
        ...(finalRound ? {} : { tools }),
        temperature: deps.temperature ?? 0.4,
        // Small tiers answer faster without a thinking block; smart keeps the model default.
        ...(model.tier === "smart" ? {} : { enableThinking: false }),
        signal,
      }, () => {}), signal);
      if (result.aborted) {
        if (signal.aborted) signal.throwIfAborted();
        throw new Error("The local model stopped before the subagent finished.");
      }
      const calls: ToolCallRecord[] = result.toolCalls ?? [];
      if (result.content.trim()) finalText = result.content.trim();
      if (!calls.length || finalRound) break;
      messages.push({
        role: "assistant",
        content: result.content || null,
        tool_calls: calls.map((call) => ({ id: call.id, type: "function" as const, function: { name: call.name, arguments: call.arguments } })),
      });
      for (const call of calls) {
        signal.throwIfAborted();
        toolCallCount += 1;
        const outcome = await executeAgentTool(call, { ...deps.toolContext, caps, allowedTools });
        messages.push({ role: "tool", tool_call_id: call.id, name: call.name, content: outcome.content });
      }
    }
    const summary = capBytes(finalText || "The subagent finished without a written report.", options.summaryBytes ?? MAX_SUBAGENT_SUMMARY_BYTES);
    const durationMs = Date.now() - started;
    update("done", { summary, durationMs });
    return { id, role: task.role, modelName: model.modelName, tier: model.tier, ok: true, summary, toolCalls: toolCallCount, durationMs };
  } catch (error) {
    const durationMs = Date.now() - started;
    const summary = signal.aborted ? "Stopped." : error instanceof Error ? error.message : "The subagent failed.";
    update("error", { summary, durationMs });
    if (signal.aborted) throw error;
    return { id, role: task.role, modelName: model.modelName, tier: model.tier, ok: false, summary, toolCalls: toolCallCount, durationMs };
  }
}

export interface SwarmGroup {
  model: ResolvedSubagentModel;
  items: Array<{ index: number; task: SubagentTask }>;
}

/**
 * Groups tasks by the model they resolve to, so each model loads once and tasks sharing it run
 * back to back (warm weights, reusable KV prefix). The already-loaded model goes first; the
 * parent's model goes last so the main conversation resumes without another swap.
 */
export function planSwarm(tasks: readonly SubagentTask[], deps: Pick<OrchestratorDeps, "resolveModel" | "activeModelId" | "parentModelId">): SwarmGroup[] {
  const groups = new Map<string, SwarmGroup>();
  tasks.forEach((task, index) => {
    const model = deps.resolveModel(task.tier);
    const group = groups.get(model.modelId) ?? { model, items: [] };
    group.items.push({ index, task });
    groups.set(model.modelId, group);
  });
  const active = deps.activeModelId();
  const rank = (group: SwarmGroup) =>
    group.model.modelId === active ? 0 : group.model.modelId === deps.parentModelId ? 2 : 1;
  return [...groups.values()]
    .map((group, order) => ({ group, order }))
    .sort((a, b) => rank(a.group) - rank(b.group) || a.order - b.order)
    .map(({ group }) => group);
}

export async function runAgentSwarm(tasks: readonly SubagentTask[], deps: OrchestratorDeps): Promise<SubagentResult[]> {
  if (!tasks.length) throw new Error("tasks must include at least one task.");
  if (tasks.length > MAX_SWARM_TASKS) throw new Error(`A swarm can run at most ${MAX_SWARM_TASKS} tasks.`);
  const summaryBytes = Math.min(MAX_SUBAGENT_SUMMARY_BYTES, Math.floor(14 * 1024 / tasks.length));
  const results: SubagentResult[] = new Array(tasks.length);
  for (const group of planSwarm(tasks, deps)) {
    for (const { index, task } of group.items) {
      results[index] = await runSubagent(task, deps, { model: group.model, summaryBytes });
    }
  }
  return results;
}

function resultPayload(result: SubagentResult) {
  return {
    role: result.role,
    model: result.modelName,
    tier: result.tier,
    ok: result.ok,
    toolCalls: result.toolCalls,
    summary: result.summary,
  };
}

/**
 * Dispatches `delegate_subagent` and `run_agent_swarm`. Only the main assistant (depth 0) may
 * call these; subagents run at depth 1 and are refused here as well as by their tool allowlist.
 */
export async function executeOrchestratorTool(
  call: ToolCallRecord,
  deps: OrchestratorDeps,
  depth: number,
): Promise<ToolExecutionOutcome> {
  const fail = (message: string): ToolExecutionOutcome => ({
    ok: false,
    summary: message.slice(0, 80),
    content: JSON.stringify({ ok: false, error: message }),
  });
  if (depth > 0) return fail("Subagents cannot start other subagents.");
  let args: Record<string, unknown>;
  try {
    const parsed = JSON.parse(call.arguments || "{}") as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Tool arguments must be a JSON object.");
    args = parsed as Record<string, unknown>;
  } catch (error) {
    return fail(error instanceof Error ? error.message : "Invalid JSON arguments.");
  }
  try {
    if (call.name === "delegate_subagent") {
      const result = await runSubagent(parseSubagentTask(args), deps);
      return {
        ok: result.ok,
        summary: result.ok ? `${result.role} finished` : result.summary.slice(0, 80),
        content: capToolResult(JSON.stringify(resultPayload(result))),
      };
    }
    if (call.name === "run_agent_swarm") {
      if (!Array.isArray(args.tasks)) throw new Error("tasks must be an array.");
      if (args.tasks.length > MAX_SWARM_TASKS) throw new Error(`A swarm can run at most ${MAX_SWARM_TASKS} tasks.`);
      const tasks = args.tasks.map(parseSubagentTask);
      const results = await runAgentSwarm(tasks, deps);
      const okCount = results.filter((r) => r.ok).length;
      return {
        ok: okCount > 0,
        summary: `${okCount}/${results.length} subagents finished`,
        content: capToolResult(JSON.stringify({ ok: okCount > 0, results: results.map(resultPayload) })),
      };
    }
    return fail(`Unknown tool "${call.name}".`);
  } catch (error) {
    if (deps.toolContext.signal.aborted) throw error;
    return fail(error instanceof Error ? error.message : "Subagent run failed.");
  }
}
