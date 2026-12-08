import {
  FOUND_WORKFLOW_REASONS, FOUND_WORKFLOW_SOURCES, LOOK_AT_PICTURE_STEP, USE_WORKFLOW_STEP,
  type AgentSurface, type ChatStreamEvent, type CheckKind, type CommandOutcome, type FoundWorkflowReason, type FoundWorkflowSource,
  type MemoryEntry, type ModelUse, type PlanStep, type RunCheck, type RunFileChange, type RunMemoryEvent, type RunRecord, type RunStatus,
  type RunToolEvent, type SubagentUpdate, type UseWorkflowStep, type WebSource,
} from "@cloudless/shared";
import { redactSecrets } from "./secretRedactor.js";

/** Size limits that keep a stored run small. */
export const RUN_LIMITS = Object.freeze({
  tools: 80,
  files: 100,
  plan: 50,
  subagents: 20,
  memoryEvents: 50,
  modelUses: 20,
  /** Labels, details, summaries, commands and errors. */
  text: 200,
  /** The end of a command's output. */
  tail: 1_500,
  path: 1_024,
  preview: 240,
  id: 200,
});

const RUN_STATUSES = new Set<RunStatus>(["running", "done", "paused", "stopped", "interrupted", "failed"]);
const SURFACES = new Set<AgentSurface>(["chat", "make", "project"]);
const CHECK_KINDS = new Set<CheckKind>(["test", "build", "lint", "typecheck", "other"]);
const OUTCOMES = new Set<CommandOutcome>(["exit_ok", "exit_error", "timed_out", "stopped", "output_limit", "spawn_error"]);
const PLAN_STATUSES = new Set<PlanStep["status"]>(["pending", "in_progress", "done", "skipped"]);
const SUBAGENT_STATUSES = new Set<SubagentUpdate["status"]>(["running", "done", "error"]);
const TIERS = new Set<SubagentUpdate["tier"]>(["fast", "balanced", "smart"]);
const MEMORY_ACTIONS = new Set<RunMemoryEvent["action"]>(["add", "patch", "remove"]);
const MEMORY_CATEGORIES = new Set<MemoryEntry["category"]>(["preferences", "notes"]);
const USE_OUTCOMES = new Set<ModelUse["outcome"]>(["ok", "failed", "timed_out", "cancelled", "not_available"]);
/** Steps the server sends as its own lines. They are listed with the tools and never counted as tool calls. */
const HOST_STEPS = new Set<string>([USE_WORKFLOW_STEP, LOOK_AT_PICTURE_STEP]);

export function isRunStatus(value: unknown): value is RunStatus {
  return typeof value === "string" && RUN_STATUSES.has(value as RunStatus);
}

export function isAgentSurface(value: unknown): value is AgentSurface {
  return typeof value === "string" && SURFACES.has(value as AgentSurface);
}

/**
 * Whether a run is the one "work so far" should describe: it reached the model and either holds
 * work (steps, a plan, file changes, a check) or ended a normal exchange (done or paused). An image
 * turn (no rounds) or an empty stopped, interrupted or failed turn is skipped, so it never hides the
 * work before it.
 */
export function runHoldsWork(run: RunRecord): boolean {
  return run.rounds > 0 && (
    run.status === "done" || run.status === "paused" || run.toolCount > 0 || run.plan.length > 0 ||
    run.files.length > 0 || run.lastCheck !== null
  );
}

type Loose = Record<string, unknown>;
const isObject = (value: unknown): value is Loose => typeof value === "object" && value !== null && !Array.isArray(value);
const finite = (value: unknown, fallback: number) => typeof value === "number" && Number.isFinite(value) ? value : fallback;
const count = (value: unknown) => Math.max(0, Math.floor(finite(value, 0)));

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** Redacts first, then cuts, so a cut can never leave part of a credential behind. */
function cleanText(value: unknown, max: number, redact: boolean): string {
  if (typeof value !== "string") return "";
  return clip(redact ? redactSecrets(value).text : value, max);
}

function optionalText(value: unknown, max: number, redact: boolean): string | undefined {
  return typeof value === "string" ? cleanText(value, max, redact) : undefined;
}

/** Keeps the end of command output, where failures are. */
function cleanTail(value: unknown, redact: boolean): string {
  if (typeof value !== "string") return "";
  const text = redact ? redactSecrets(value).text : value;
  return text.length > RUN_LIMITS.tail ? `…${text.slice(-(RUN_LIMITS.tail - 1))}` : text;
}

/**
 * The details of a workflow step, rebuilt field by field, so a stored run holds the workflow's title
 * and where it came from and never its text or a path. Anything of the wrong shape is left out.
 */
function cleanWorkflowStep(value: unknown, redact: boolean): UseWorkflowStep | undefined {
  if (!isObject(value) || (value.kind !== "saved" && value.kind !== "found")) return undefined;
  const title = cleanText(value.title, RUN_LIMITS.text, redact);
  if (!title.trim()) return undefined;
  const step: UseWorkflowStep = { title, kind: value.kind };
  // Only a found workflow has a source.
  if (step.kind === "found" && FOUND_WORKFLOW_SOURCES.includes(value.source as FoundWorkflowSource)) {
    step.source = value.source as FoundWorkflowSource;
  }
  if (value.shortened === true) step.shortened = true;
  if (FOUND_WORKFLOW_REASONS.includes(value.notUsed as FoundWorkflowReason)) step.notUsed = value.notUsed as FoundWorkflowReason;
  return step;
}

const SAFE_SOURCE_URL = /^https?:\/\/[^\s<>"']{4,500}$/i;

function cleanWebSources(value: unknown, redact: boolean): WebSource[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: WebSource[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (out.length >= 10) break;
    if (!isObject(item) || typeof item.url !== "string") continue;
    const rawUrl = item.url.trim();
    if (!SAFE_SOURCE_URL.test(rawUrl)) continue;
    const url = redact ? redactSecrets(rawUrl).text : rawUrl;
    if (!SAFE_SOURCE_URL.test(url) || seen.has(url)) continue;
    seen.add(url);
    const title = cleanText(item.title, RUN_LIMITS.text, redact).trim() || url;
    let domain = cleanText(item.domain, 120, redact).trim();
    if (!domain) {
      try {
        domain = new URL(url).hostname.replace(/^www\./i, "");
      } catch {
        continue;
      }
    }
    const publishedAt = typeof item.publishedAt === "string" && /^\d{4}-\d{2}-\d{2}/.test(item.publishedAt)
      ? item.publishedAt.slice(0, 10)
      : undefined;
    out.push({
      title,
      url,
      domain,
      ...(publishedAt ? { publishedAt } : {}),
      ...(item.read === true ? { read: true } : {}),
    });
  }
  return out.length > 0 ? out : undefined;
}

function cleanTool(value: Loose, redact: boolean): RunToolEvent {
  const tool: RunToolEvent = {
    id: clip(String(value.id ?? ""), RUN_LIMITS.id),
    name: clip(String(value.name ?? ""), 80),
    label: cleanText(value.label, RUN_LIMITS.text, redact),
    startedAt: finite(value.startedAt, 0),
  };
  const detail = optionalText(value.detail, RUN_LIMITS.text, redact);
  if (detail !== undefined) tool.detail = detail;
  if (typeof value.ok === "boolean") tool.ok = value.ok;
  const summary = optionalText(value.summary, RUN_LIMITS.text, redact);
  if (summary !== undefined) tool.summary = summary;
  if (typeof value.endedAt === "number" && Number.isFinite(value.endedAt)) tool.endedAt = value.endedAt;
  if (tool.name === USE_WORKFLOW_STEP) {
    const workflow = cleanWorkflowStep(value.workflow, redact);
    if (workflow) tool.workflow = workflow;
  }
  if (tool.name === "web_search" || tool.name === "web_fetch") {
    const sources = cleanWebSources(value.sources, redact);
    if (sources) tool.sources = sources;
    if (typeof value.pagesRead === "number" && Number.isFinite(value.pagesRead) && value.pagesRead > 0) {
      tool.pagesRead = Math.min(20, Math.floor(value.pagesRead));
    }
  }
  return tool;
}

function cleanPlanStep(value: Loose, redact: boolean): PlanStep {
  return {
    id: clip(String(value.id ?? ""), RUN_LIMITS.id),
    label: cleanText(value.label, RUN_LIMITS.text, redact),
    status: PLAN_STATUSES.has(value.status as PlanStep["status"]) ? value.status as PlanStep["status"] : "pending",
  };
}

function cleanSubagent(value: Loose, redact: boolean): SubagentUpdate {
  const subagent: SubagentUpdate = {
    id: clip(String(value.id ?? ""), RUN_LIMITS.id),
    role: cleanText(value.role, 80, redact),
    task: cleanText(value.task, RUN_LIMITS.text, redact),
    modelName: cleanText(value.modelName, 120, redact),
    tier: TIERS.has(value.tier as SubagentUpdate["tier"]) ? value.tier as SubagentUpdate["tier"] : "balanced",
    status: SUBAGENT_STATUSES.has(value.status as SubagentUpdate["status"]) ? value.status as SubagentUpdate["status"] : "error",
  };
  if (TIERS.has(value.asked as SubagentUpdate["tier"])) subagent.asked = value.asked as SubagentUpdate["tier"];
  const summary = optionalText(value.summary, RUN_LIMITS.text, redact);
  if (summary !== undefined) subagent.summary = summary;
  if (typeof value.durationMs === "number" && Number.isFinite(value.durationMs)) subagent.durationMs = value.durationMs;
  return subagent;
}

/**
 * Memory events keep their exact text: undo restores `previousContent`, and memory writes are
 * already screened for secrets before they are saved.
 */
function cleanMemoryEvent(value: Loose): RunMemoryEvent | null {
  const entry = value.entry;
  if (!MEMORY_ACTIONS.has(value.action as RunMemoryEvent["action"]) || !isObject(entry)) return null;
  if (typeof entry.id !== "string" || typeof entry.content !== "string") return null;
  const event: RunMemoryEvent = {
    action: value.action as RunMemoryEvent["action"],
    entry: {
      id: entry.id,
      category: MEMORY_CATEGORIES.has(entry.category as MemoryEntry["category"]) ? entry.category as MemoryEntry["category"] : "notes",
      content: entry.content,
      createdAt: finite(entry.createdAt, 0),
      updatedAt: finite(entry.updatedAt, 0),
    },
  };
  if (typeof value.previousContent === "string") event.previousContent = value.previousContent;
  return event;
}

/**
 * One entry per change, in order. A file edited twice keeps both entries, because each undo
 * handle reverts only its own edit.
 */
function cleanFiles(values: unknown[]): RunFileChange[] {
  const files: RunFileChange[] = [];
  for (const value of values) {
    if (files.length >= RUN_LIMITS.files) break;
    if (!isObject(value) || typeof value.path !== "string" || !value.path) continue;
    const path = clip(value.path, RUN_LIMITS.path);
    const action = value.action === "created" ? "created" : "edited";
    const undoToken = typeof value.undoToken === "string" && value.undoToken ? clip(value.undoToken, RUN_LIMITS.id) : undefined;
    files.push(undoToken ? { path, action, undoToken } : { path, action });
  }
  return files;
}

function cleanCheck(value: unknown, redact: boolean): RunCheck | null {
  if (!isObject(value) || !OUTCOMES.has(value.outcome as CommandOutcome)) return null;
  return {
    command: cleanText(value.command, RUN_LIMITS.text, redact),
    kind: CHECK_KINDS.has(value.kind as CheckKind) ? value.kind as CheckKind : "other",
    outcome: value.outcome as CommandOutcome,
    exitCode: typeof value.exitCode === "number" && Number.isInteger(value.exitCode) ? value.exitCode : null,
    durationMs: Math.max(0, finite(value.durationMs, 0)),
    tail: cleanTail(value.tail, redact),
    at: finite(value.at, 0),
  };
}

const objects = (value: unknown): Loose[] => Array.isArray(value) ? value.filter(isObject) : [];

/** A time or a speed: a finite number that is not negative, or null. */
const measure = (value: unknown): number | null => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;

/**
 * One job a model did for the answering model, rebuilt from the fields it may hold. Anything else,
 * such as a prompt or a result, is dropped. Null when it does not say what was needed or who did it.
 */
function cleanModelUse(value: Loose, redact: boolean): ModelUse | null {
  if (value.need !== "see" || value.origin !== "recipe") return null;
  if (typeof value.id !== "string" || !value.id || typeof value.modelId !== "string" || !value.modelId) return null;
  return {
    id: clip(value.id, RUN_LIMITS.id),
    need: "see",
    origin: "recipe",
    modelId: clip(value.modelId, RUN_LIMITS.id),
    modelName: cleanText(value.modelName, RUN_LIMITS.text, redact),
    outcome: USE_OUTCOMES.has(value.outcome as ModelUse["outcome"]) ? value.outcome as ModelUse["outcome"] : "failed",
    ...(value.flagged === true ? { flagged: true as const } : {}),
    ...(value.fetchedProjector === true ? { fetchedProjector: true as const } : {}),
    loadMs: measure(value.loadMs),
    promptTokensPerSecond: measure(value.promptTokensPerSecond),
    tokensPerSecond: measure(value.tokensPerSecond),
    durationMs: measure(value.durationMs) ?? 0,
    authorEngine: value.authorEngine === "llama" || value.authorEngine === "mlx" ? value.authorEngine : null,
    authorLoadMs: measure(value.authorLoadMs),
  };
}

/** The newest uses, oldest first. */
function cleanModelUses(value: unknown, redact: boolean): ModelUse[] {
  return objects(value).flatMap((item) => cleanModelUse(item, redact) ?? []).slice(-RUN_LIMITS.modelUses);
}

/**
 * Returns a run record that is safe and small enough to store: known values only, text redacted
 * and cut to its limit, the newest 80 tools, the first 100 file changes. Never throws. Running it twice
 * gives the same result. With `redact: false` it only checks the shape (for rows read back from
 * storage, which were redacted when written).
 */
export function sanitizeRunRecord(input: RunRecord, options: { redact?: boolean } = {}): RunRecord {
  const redact = options.redact ?? true;
  const value = (isObject(input) ? input : {}) as Loose;
  const rawTools = objects(value.tools);
  const startedAt = finite(value.startedAt, 0);
  const compaction = isObject(value.compaction) ? {
    summarizedMessages: count(value.compaction.summarizedMessages),
    summaryPreview: cleanText(value.compaction.summaryPreview, RUN_LIMITS.preview, redact),
  } : null;
  const modelUses = cleanModelUses(value.modelUses, redact);
  return {
    id: String(value.id ?? ""),
    conversationId: String(value.conversationId ?? ""),
    userMessageId: String(value.userMessageId ?? ""),
    messageId: typeof value.messageId === "string" ? value.messageId : null,
    status: isRunStatus(value.status) ? value.status : "interrupted",
    surface: isAgentSurface(value.surface) ? value.surface : "chat",
    // Only set for picture turns, so older records and text turns carry no `kind` at all.
    ...(value.kind === "image" ? { kind: "image" as const } : {}),
    startedAt,
    updatedAt: finite(value.updatedAt, startedAt),
    rounds: count(value.rounds),
    budgetReached: value.budgetReached === true,
    error: typeof value.error === "string" ? cleanText(value.error, RUN_LIMITS.text, redact) : null,
    tools: rawTools.slice(-RUN_LIMITS.tools).map((tool) => cleanTool(tool, redact)),
    // A step the server sends as its own line is listed, and is not a tool call.
    toolCount: Math.max(count(value.toolCount), rawTools.filter((tool) => !HOST_STEPS.has(String(tool.name))).length),
    plan: objects(value.plan).slice(0, RUN_LIMITS.plan).map((step) => cleanPlanStep(step, redact)),
    subagents: objects(value.subagents).slice(-RUN_LIMITS.subagents).map((item) => cleanSubagent(item, redact)),
    compaction,
    memoryEvents: objects(value.memoryEvents).slice(-RUN_LIMITS.memoryEvents).flatMap((event) => cleanMemoryEvent(event) ?? []),
    files: cleanFiles(Array.isArray(value.files) ? value.files : []),
    lastCheck: cleanCheck(value.lastCheck, redact),
    // Only set when a model helped, so older records and most turns carry no list at all.
    ...(modelUses.length ? { modelUses } : {}),
    ...(count(value.steers) > 0 ? { steers: count(value.steers) } : {}),
    ...(typeof value.workspacePath === "string" && value.workspacePath && value.workspacePath.length <= 4096
      ? { workspacePath: value.workspacePath } : {}),
  };
}

/** The fields a run update may change. Identity fields and the start time never change. */
export type RunPatch = Partial<Omit<RunRecord, "id" | "conversationId" | "userMessageId" | "startedAt">>;

/**
 * Applies a patch to a stored run: values of the wrong type or outside the known set are ignored,
 * identity fields are never touched, `updatedAt` is set to now, and the result is sanitized.
 */
export function applyRunPatch(current: RunRecord, patch: RunPatch, now = Date.now()): RunRecord {
  const next: RunRecord = { ...current };
  const input = (isObject(patch) ? patch : {}) as Loose;
  if (input.messageId === null || typeof input.messageId === "string") next.messageId = input.messageId as string | null;
  if (isRunStatus(input.status)) next.status = input.status;
  if (isAgentSurface(input.surface)) next.surface = input.surface;
  if (typeof input.rounds === "number" && Number.isFinite(input.rounds) && input.rounds >= 0) next.rounds = input.rounds;
  if (typeof input.budgetReached === "boolean") next.budgetReached = input.budgetReached;
  if (input.error === null || typeof input.error === "string") next.error = input.error as string | null;
  if (Array.isArray(input.tools)) next.tools = input.tools as RunToolEvent[];
  if (typeof input.toolCount === "number" && Number.isFinite(input.toolCount) && input.toolCount >= 0) next.toolCount = input.toolCount;
  if (Array.isArray(input.plan)) next.plan = input.plan as PlanStep[];
  if (Array.isArray(input.subagents)) next.subagents = input.subagents as SubagentUpdate[];
  if (input.compaction === null || isObject(input.compaction)) next.compaction = input.compaction as RunRecord["compaction"];
  if (Array.isArray(input.memoryEvents)) next.memoryEvents = input.memoryEvents as RunMemoryEvent[];
  if (Array.isArray(input.files)) next.files = input.files as RunFileChange[];
  if (input.lastCheck === null || isObject(input.lastCheck)) next.lastCheck = input.lastCheck as RunCheck | null;
  if (Array.isArray(input.modelUses)) next.modelUses = input.modelUses as ModelUse[];
  if (typeof input.steers === "number" && Number.isFinite(input.steers) && input.steers >= 0) next.steers = input.steers;
  next.updatedAt = Math.max(now, finite(current.updatedAt, 0));
  return sanitizeRunRecord(next);
}

/** Where a recorder writes. `CloudlessDatabase` satisfies it. */
export interface RunStore {
  updateRun(id: string, patch: Partial<RunRecord>): RunRecord | undefined;
}

const clone = <T>(value: T): T => structuredClone(value);

/**
 * Collects what one turn does (tools, plan, helpers, compaction, memory changes, files, the last
 * command) and saves it as it goes, so the record survives a reload or a crash. Writes at most
 * once per interval, plus once when the turn finishes. It never throws: a storage error is logged
 * once and the turn carries on.
 */
export class RunRecorder {
  readonly runId: string;
  private record: RunRecord;
  private readonly intervalMs: number;
  private dirty = false;
  private lastFlush = Number.NEGATIVE_INFINITY;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private final: RunRecord | undefined;
  private loggedError = false;

  constructor(private readonly store: RunStore, run: RunRecord, options: { flushIntervalMs?: number } = {}) {
    this.runId = run.id;
    this.record = sanitizeRunRecord(clone(run));
    const interval = options.flushIntervalMs;
    this.intervalMs = typeof interval === "number" && Number.isFinite(interval) && interval >= 0 ? interval : 750;
  }

  /** Records the stream events that describe the turn's work. Other events are ignored. */
  onEvent(event: ChatStreamEvent): void {
    if (this.final) return;
    try {
      if (this.apply(event)) this.changed();
    } catch (error) {
      this.logOnce(error);
    }
  }

  /**
   * Notes a file the turn created or edited. One entry per change, so every undo handle is kept
   * until the list is full. Then only a file already in the list is noted, in place of its oldest entry.
   */
  recordFile(change: RunFileChange): void {
    if (this.final) return;
    try {
      if (!change || typeof change.path !== "string" || !change.path) return;
      if (this.record.files.length >= RUN_LIMITS.files) {
        // When full, a file already in the list drops its oldest entry, so its newest undo handle is
        // always kept. Undo runs newest first, so that is the one that must still match the file.
        const oldest = this.record.files.findIndex((file) => file.path === change.path);
        if (oldest === -1) return;
        this.record.files.splice(oldest, 1);
      }
      const action = change.action === "created" ? "created" : "edited";
      this.record.files.push(change.undoToken ? { path: change.path, action, undoToken: change.undoToken } : { path: change.path, action });
      this.changed();
    } catch (error) {
      this.logOnce(error);
    }
  }

  /** Records the last command the turn ran, with its real outcome. */
  recordCheck(check: RunCheck): void {
    if (this.final) return;
    try {
      this.record.lastCheck = { ...check };
      this.changed();
    } catch (error) {
      this.logOnce(error);
    }
  }

  /**
   * Notes one job a model did for the answering model: who, how it ended and how long each part
   * took. The newest 20 are kept. No prompt and no result text is stored.
   */
  recordModelUse(use: ModelUse): void {
    if (this.final) return;
    try {
      const cleaned = isObject(use) ? cleanModelUse(use, true) : null;
      if (!cleaned) return;
      const uses = [...(this.record.modelUses ?? []), cleaned];
      this.record.modelUses = uses.slice(-RUN_LIMITS.modelUses);
      this.changed();
    } catch (error) {
      this.logOnce(error);
    }
  }

  /** Counts one model round. */
  countRound(): void {
    if (this.final) return;
    this.record.rounds += 1;
    this.changed();
  }

  /** The record as it stands, cleaned the same way storage would clean it. */
  snapshot(): RunRecord {
    if (this.final) return clone(this.final);
    try {
      return sanitizeRunRecord({ ...this.record, updatedAt: Math.max(Date.now(), this.record.updatedAt) });
    } catch {
      return clone(this.record);
    }
  }

  /**
   * Ends the run and writes it at once. Later events and calls are ignored, and calling it again
   * returns the same record without writing.
   */
  finish(status: RunStatus, patch: { messageId?: string | null; budgetReached?: boolean; error?: string | null } = {}): RunRecord {
    if (this.final) return clone(this.final);
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    try {
      if (isRunStatus(status)) this.record.status = status;
      if (patch.messageId !== undefined) this.record.messageId = patch.messageId;
      if (patch.budgetReached !== undefined) this.record.budgetReached = Boolean(patch.budgetReached);
      if (patch.error !== undefined) this.record.error = patch.error;
    } catch (error) {
      this.logOnce(error);
    }
    let stored: RunRecord | undefined;
    try {
      stored = this.store.updateRun(this.runId, {
        ...this.mutableFields(),
        status: this.record.status,
        messageId: this.record.messageId,
        budgetReached: Boolean(this.record.budgetReached),
        error: this.record.error ?? null,
      });
    } catch (error) {
      this.logOnce(error);
    }
    this.dirty = false;
    this.final = stored ? clone(stored) : this.snapshot();
    return clone(this.final);
  }

  /** True when the event changed the record. */
  private apply(event: ChatStreamEvent): boolean {
    const record = this.record;
    switch (event?.type) {
      case "tool_call": {
        const tool: RunToolEvent = { id: String(event.id), name: String(event.name), label: String(event.label ?? ""), startedAt: Date.now() };
        if (typeof event.detail === "string") tool.detail = event.detail;
        // Only the step the server sends for a workflow carries these details.
        if (tool.name === USE_WORKFLOW_STEP && event.workflow) tool.workflow = { ...event.workflow };
        record.tools.push(tool);
        if (record.tools.length > RUN_LIMITS.tools) record.tools.splice(0, record.tools.length - RUN_LIMITS.tools);
        // A step the server sends is its own line, so it never counts as work the turn did.
        if (!HOST_STEPS.has(tool.name)) record.toolCount += 1;
        return true;
      }
      case "tool_result": {
        for (let i = record.tools.length - 1; i >= 0; i--) {
          const tool = record.tools[i]!;
          if (tool.id !== event.id || tool.ok !== undefined) continue;
          tool.ok = Boolean(event.ok);
          if (typeof event.summary === "string") tool.summary = event.summary;
          if ((tool.name === "web_search" || tool.name === "web_fetch") && Array.isArray(event.sources)) {
            const sources = cleanWebSources(event.sources, false);
            if (sources) tool.sources = sources;
          }
          if (typeof event.pagesRead === "number" && Number.isFinite(event.pagesRead) && event.pagesRead > 0) {
            tool.pagesRead = Math.min(20, Math.floor(event.pagesRead));
          }
          tool.endedAt = Date.now();
          return true;
        }
        return false;
      }
      case "plan_updated":
        if (!Array.isArray(event.steps)) return false;
        record.plan = event.steps.map((step) => ({ ...step }));
        return true;
      case "subagent_update": {
        if (!event.subagent || typeof event.subagent.id !== "string") return false;
        const index = record.subagents.findIndex((item) => item.id === event.subagent.id);
        if (index === -1) record.subagents.push({ ...event.subagent });
        else record.subagents[index] = { ...event.subagent };
        if (record.subagents.length > RUN_LIMITS.subagents) record.subagents.splice(0, record.subagents.length - RUN_LIMITS.subagents);
        return true;
      }
      case "context_compacted":
        record.compaction = { summarizedMessages: event.summarizedMessages, summaryPreview: event.summaryPreview };
        return true;
      case "memory_updated": {
        if (!event.entry) return false;
        const memory: RunMemoryEvent = { action: event.action, entry: { ...event.entry } };
        if (typeof event.previousContent === "string") memory.previousContent = event.previousContent;
        record.memoryEvents.push(memory);
        if (record.memoryEvents.length > RUN_LIMITS.memoryEvents) {
          record.memoryEvents.splice(0, record.memoryEvents.length - RUN_LIMITS.memoryEvents);
        }
        return true;
      }
      case "steer_applied":
        record.steers = (record.steers ?? 0) + 1;
        return true;
      default:
        return false;
    }
  }

  private mutableFields(): Partial<RunRecord> {
    const record = sanitizeRunRecord(this.record);
    return {
      rounds: record.rounds, toolCount: record.toolCount, tools: record.tools, plan: record.plan, subagents: record.subagents,
      compaction: record.compaction, memoryEvents: record.memoryEvents, files: record.files, lastCheck: record.lastCheck,
      ...(record.modelUses ? { modelUses: record.modelUses } : {}),
      ...(record.steers ? { steers: record.steers } : {}),
    };
  }

  /** Writes now when the last write is at least one interval old, otherwise once the interval ends. */
  private changed(): void {
    this.dirty = true;
    if (this.final) return;
    const wait = this.lastFlush + this.intervalMs - Date.now();
    if (wait <= 0) {
      this.flush();
      return;
    }
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.flush();
    }, wait);
    this.timer.unref?.();
  }

  private flush(): void {
    if (!this.dirty || this.final) return;
    this.dirty = false;
    this.lastFlush = Date.now();
    try {
      this.store.updateRun(this.runId, this.mutableFields());
    } catch (error) {
      this.logOnce(error);
    }
  }

  private logOnce(error: unknown): void {
    if (this.loggedError) return;
    this.loggedError = true;
    const name = error instanceof Error ? error.name : "Error";
    console.error(`Cloudless could not save the activity of run ${this.runId} (${name}). The reply continues.`);
  }
}
