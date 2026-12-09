import {
  isConnectionToolName,
  LOOK_AT_PICTURE_STEP,
  USE_CONNECTION_TOOL,
  USE_WORKFLOW_STEP,
  type RunCheck,
  type RunFileChange,
  type UseWorkflowStep,
  type WebSource,
} from "@cloudless/shared";

import { notUsedLine, SHORTENED_NOTE, sourceLabel } from "./foundWorkflows";
import { helperLine, type HelperState } from "./helperLabels";

/**
 * Plain words for what a reply did: the one line that updates while it works, the summary left
 * behind once it is done, and the receipt for files and checks. No tool names reach the screen.
 */

/** One step as the summary needs it. Fits a live step and a saved one alike. */
export interface ActivityStep {
  name: string;
  label?: string;
  detail?: string;
  /** Saved steps: false when the step failed. Unset while it runs. */
  ok?: boolean;
  /** Live steps: how the step is going. */
  status?: "running" | "done" | "error";
  /** Only on the line that says a workflow is in use: which one, and where it came from. */
  workflow?: UseWorkflowStep;
  /** Web pages found or read by this step. */
  sources?: readonly WebSource[];
  /** Number of pages whose bodies were read during a search step. */
  pagesRead?: number;
}

export const KEEP_GOING_PROMPT = "Keep going.";
export const CONTINUE_PROMPT = "Continue where you left off.";

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

/** Steps that already have their own place under a reply (memory chips, plan, helpers, questions). */
const SHOWN_ELSEWHERE: ReadonlySet<string> = new Set([
  "remember",
  "update_plan",
  "delegate_subagent",
  "run_agent_swarm",
  "ask_user",
  "read_output",
]);

interface Group {
  matches: (name: string) => boolean;
  /** Count distinct targets (such as files) rather than every call. */
  distinct?: boolean;
  /** The words claim a result, such as a changed file, so a step that failed is left out. */
  onlyIfWorked?: boolean;
  say: (count: number) => string;
}

const GROUPS: readonly Group[] = [
  {
    matches: (name) => name === "workspace_read_file" || name === "local_read_file",
    distinct: true,
    say: (n) => `read ${plural(n, "file")}`,
  },
  {
    matches: (name) => name === "workspace_write_file" || name === "workspace_edit_file",
    distinct: true,
    onlyIfWorked: true,
    say: (n) => `changed ${plural(n, "file")}`,
  },
  {
    matches: (name) => name === "workspace_run_command" || name === "local_run_command",
    say: (n) => `ran ${plural(n, "command")}`,
  },
  {
    matches: (name) => name === "workspace_list_files" || name === "workspace_search",
    say: () => "looked through the folder",
  },
  {
    matches: (name) => name === "local_list_files",
    say: () => "looked through your files",
  },
  { matches: (name) => name === "web_search", say: (n) => (n === 1 ? "searched the web" : `searched the web ${n} times`) },
  { matches: (name) => name === "web_fetch", say: (n) => `read ${plural(n, "webpage")}` },
  { matches: (name) => name.startsWith("browser_"), say: () => "used the preview" },
  { matches: (name) => name.startsWith("device_"), say: () => "used the device" },
  { matches: (name) => name === "generate_image", onlyIfWorked: true, say: (n) => `made ${plural(n, "picture")}` },
  { matches: (name) => name === "verify_html", say: () => "checked the page" },
  { matches: (name) => name === "search_past_chats", say: () => "looked through past chats" },
  { matches: (name) => name === "load_workflow", say: () => "used a workflow" },
  // Turning a connection on and each call to it count as one thing, and no tool name is said.
  {
    matches: (name) => name === USE_CONNECTION_TOOL || isConnectionToolName(name),
    say: () => "used a connection",
  },
];

/** What the model's own look at a workflow says, and what a workflow line says when its name is not known. */
const WORKFLOW_GROUP = GROUPS.find((entry) => entry.matches("load_workflow"))!;
const WEB_FETCH_GROUP = GROUPS.find((entry) => entry.matches("web_fetch"))!;

const failed = (step: Pick<ActivityStep, "ok" | "status">) => step.ok === false || step.status === "error";

/**
 * The line that says a workflow is in use. The app adds it to a reply's steps. The model did not
 * ask for it, so it is never counted as a step.
 */
export const isWorkflowLine = (step: Pick<ActivityStep, "name">) => step.name === USE_WORKFLOW_STEP;

/**
 * A workflow found on this computer was used. One the message named and Cloudless did not use does
 * not count, and neither do the person's own saved steps.
 */
export const usedFoundWorkflow = (step: Pick<ActivityStep, "name" | "workflow">): boolean =>
  isWorkflowLine(step) && step.workflow?.kind === "found" && !step.workflow.notUsed;

/** The lines the app adds to a reply's steps itself. The server keeps the same list. */
const HOST_LINES: ReadonlySet<string> = new Set([USE_WORKFLOW_STEP, LOOK_AT_PICTURE_STEP]);

/**
 * A line the app added to a reply's steps: a workflow in use, or a picture looked at before the
 * reply was written. The model did not ask for it, so it is never counted as a step. The one rule
 * every count goes through.
 */
export const isHostLine = (step: Pick<ActivityStep, "name">) => HOST_LINES.has(step.name);

/** How many steps a list holds, without the lines the app added itself. */
export function countSteps(steps: readonly Pick<ActivityStep, "name">[]): number {
  return steps.reduce((count, step) => (isHostLine(step) ? count : count + 1), 0);
}

/** How a line the app added is going. One with no outcome yet is still under way. */
function helperState(step: Pick<ActivityStep, "ok" | "status">): HelperState {
  if (failed(step)) return "failed";
  return step.ok === true || step.status === "done" ? "done" : "live";
}

/**
 * A line the app added, for the closed summary, in its own words and never the server's. Null for
 * one that never finished: it neither looked nor failed, so the summary says nothing of it.
 */
function hostPart(step: Pick<ActivityStep, "name" | "ok" | "status">): string | null {
  const state = helperState(step);
  const line = state === "live" ? null : helperLine(step.name, state);
  return line ? line.charAt(0).toLowerCase() + line.slice(1) : null;
}

/**
 * Every step a reply took: the count its record reports, or what the list holds when that is more.
 * The one place the count is rebuilt from the list, so each screen agrees on it.
 */
export function stepTotal(steps: readonly Pick<ActivityStep, "name">[], reported = 0): number {
  return Math.max(Number.isFinite(reported) ? reported : 0, countSteps(steps));
}

/** The workflow a reply followed, for the closed line. Null when the step does not say which. */
function workflowPart(workflow: UseWorkflowStep | undefined): string | null {
  const title = workflow?.title.trim();
  if (!workflow || !title) return null;
  if (workflow.notUsed) return notUsedLine(title, workflow.notUsed);
  return workflow.kind === "saved" ? `used your steps: ${title}` : `used steps from this computer: ${title}`;
}

/**
 * "Read 6 files, ran 2 commands" for a reply's steps, in the order they first came up. `total` is
 * every step the reply took, which can be more than the record still lists. Empty when there is
 * nothing worth a line.
 */
export function toolSummary(steps: readonly ActivityStep[], total: number = countSteps(steps)): string {
  // A text key is a part that is already worded: the workflow the reply followed, by name.
  const counts = new Map<Group | string, Set<string> | number>();
  let others = 0;
  let failures = 0;
  let namedWorkflow = false;
  for (const [index, step] of steps.entries()) {
    if (SHOWN_ELSEWHERE.has(step.name)) continue;
    if (isWorkflowLine(step)) {
      const part = workflowPart(step.workflow);
      if (part) counts.set(part, 1);
      else counts.set(WORKFLOW_GROUP, 1);
      if (part && !step.workflow?.notUsed) namedWorkflow = true;
      continue;
    }
    // Any other line the app added says how it went itself, so it is no step and no failed step.
    if (isHostLine(step)) {
      const part = hostPart(step);
      if (part) counts.set(part, 1);
      continue;
    }
    if (failed(step)) failures += 1;
    const group = GROUPS.find((entry) => entry.matches(step.name));
    if (!group) {
      others += 1;
      continue;
    }
    // A failed edit changed nothing. It is said once, as a step that didn't work.
    if (group.onlyIfWorked && failed(step)) continue;
    if (group.distinct) {
      const seen = (counts.get(group) as Set<string> | undefined) ?? new Set<string>();
      seen.add(step.detail?.trim() || `#${index}`);
      counts.set(group, seen);
    } else {
      counts.set(group, ((counts.get(group) as number | undefined) ?? 0) + 1);
    }
    if (step.name === "web_search" && typeof step.pagesRead === "number" && step.pagesRead > 0) {
      counts.set(WEB_FETCH_GROUP, ((counts.get(WEB_FETCH_GROUP) as number | undefined) ?? 0) + step.pagesRead);
    }
  }
  // A workflow that is named is said once, however the reply came to it.
  if (namedWorkflow) counts.delete(WORKFLOW_GROUP);
  const parts = [...counts].map(([group, value]) =>
    typeof group === "string" ? group : group.say(typeof value === "number" ? value : value.size),
  );
  if (others > 0) parts.push(plural(others, "other step"));
  const dropped = Math.max(0, total - countSteps(steps));
  if (dropped > 0) parts.push(plural(dropped, "more step"));
  if (failures > 0) parts.push(`${plural(failures, "step")} didn't work`);
  const text = parts.join(", ");
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : "";
}

const baseName = (path: string) => path.split(/[\\/]/).filter(Boolean).pop() ?? path;

/** The line that says a workflow is in use, as one step in the opened list. */
function workflowLineText(step: Pick<ActivityStep, "label" | "workflow">): string {
  const { workflow } = step;
  const title = workflow?.title.trim();
  if (workflow?.notUsed && title) return notUsedLine(title, workflow.notUsed);
  const label = step.label?.trim();
  if (label) return label;
  if (!workflow || !title) return "Following a workflow";
  return workflow.kind === "saved"
    ? `Following your saved steps: ${title}`
    : `Following a workflow found on this computer: ${title}`;
}

function hostOf(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.hostname.replace(/^www\./i, "") || null;
  } catch {
    return null;
  }
}

/** Unique, safe web sources from a reply's steps, with pages whose bodies were read first. */
export function collectSources(steps: readonly ActivityStep[], limit = 6): WebSource[] {
  const byUrl = new Map<string, WebSource>();
  for (const step of steps) {
    for (const source of step.sources ?? []) {
      if (!/^https?:\/\//i.test(source.url)) continue;
      const existing = byUrl.get(source.url);
      if (!existing) {
        byUrl.set(source.url, source);
      } else if (source.read && !existing.read) {
        byUrl.set(source.url, { ...existing, ...source, read: true });
      }
    }
  }
  const all = [...byUrl.values()];
  const read = all.filter((item) => item.read);
  const rest = all.filter((item) => !item.read);
  return [...read, ...rest].slice(0, limit);
}

/** The step under way, the way a person would say it: "Reading app.ts", "Running pnpm test". */
export function liveToolText(
  step: Pick<ActivityStep, "name" | "label" | "detail" | "workflow" | "ok" | "status">,
): string {
  if (isWorkflowLine(step)) return workflowLineText(step);
  // A line the app added reads in its own words, whatever label came with it.
  const line = isHostLine(step) ? helperLine(step.name, helperState(step)) : null;
  if (line) return line;
  const detail = step.detail?.trim() ?? "";
  switch (step.name) {
    case "workspace_read_file":
    case "local_read_file":
      return detail ? `Reading ${baseName(detail)}` : "Reading a file";
    case "workspace_write_file":
      return detail ? `Writing ${baseName(detail)}` : "Writing a file";
    case "workspace_edit_file":
      return detail ? `Editing ${baseName(detail)}` : "Editing a file";
    case "workspace_run_command":
    case "local_run_command":
      return detail ? `Running ${detail}` : "Running a command";
    case "workspace_list_files":
      return "Looking through the folder";
    case "local_list_files":
      return step.label?.trim() || "Looking through your files";
    case "workspace_search":
      return detail ? `Searching the folder for ${detail}` : "Searching the folder";
    case "web_search":
      return detail ? `Searching the web for ${detail}` : "Searching the web";
    case "web_fetch": {
      const host = detail ? hostOf(detail) : null;
      return host ? `Reading ${host}` : "Reading a webpage";
    }
    default:
      return step.label?.trim() || "Working";
  }
}

/**
 * The quiet words beside a step in the opened list. For a workflow they say where it came from and
 * whether it was cut, built from those two facts alone, so a path can never show up there.
 */
export function stepNote(step: Pick<ActivityStep, "name" | "workflow"> & { summary?: string }): string {
  // A line the app added never shows the summary sent with it, which is not written for the screen.
  if (!isHostLine(step)) return step.summary?.trim() ?? "";
  const { workflow } = step;
  if (!workflow || workflow.notUsed) return "";
  const parts = [sourceLabel(workflow.source), workflow.shortened ? SHORTENED_NOTE : ""].filter(Boolean);
  return parts.length > 1 ? `${parts.join(". ")}.` : (parts[0] ?? "");
}

/** A workflow the message named that Cloudless did not use. Its step is neither done nor failed. */
export const workflowNotUsed = (step: Pick<ActivityStep, "name" | "workflow">): boolean =>
  isWorkflowLine(step) && Boolean(step.workflow?.notUsed);

/** How the last check went, from its real outcome and kind only. */
export function checkLine(check: Pick<RunCheck, "kind" | "outcome">): string {
  switch (check.outcome) {
    case "timed_out":
      return "Timed out";
    case "stopped":
      return "Command stopped";
    case "output_limit":
      return "Stopped, too much output";
    case "spawn_error":
      return "Command couldn't start";
    default:
      break;
  }
  const ok = check.outcome === "exit_ok";
  switch (check.kind) {
    case "test":
      return ok ? "Tests pass" : "Tests failed";
    case "build":
      return ok ? "Build works" : "Build failed";
    case "typecheck":
      return ok ? "Type check passes" : "Type check failed";
    case "lint":
      return ok ? "Lint passes" : "Lint failed";
    default:
      return ok ? "Command finished" : "Command failed";
  }
}

/** Only a command that reported success counts as passed. */
export const checkPassed = (check: Pick<RunCheck, "outcome">) => check.outcome === "exit_ok";

/** How many different files a reply changed. */
export function changedFileCount(files: readonly RunFileChange[]): number {
  return new Set(files.map((file) => file.path)).size;
}

/** The undo handles a reply left, newest change first, so each undo meets the file as it left it. */
export function undoTokensNewestFirst(files: readonly RunFileChange[]): string[] {
  return files.flatMap((file) => (file.undoToken ? [file.undoToken] : [])).reverse();
}

/** What to say after undoing a reply's changes. Counts are per change, as `undoRunChanges` gives them. */
export function undoReport(result: { restored: number; unavailable: number; failed: number }): {
  tone: "success" | "info" | "error";
  text: string;
} {
  const { restored, unavailable, failed } = result;
  if (failed > 0) {
    return { tone: "error", text: "Some changes couldn't be undone. Check the folder and try again." };
  }
  if (restored === 0 && unavailable === 0) return { tone: "info", text: "There's nothing to undo." };
  if (unavailable === 0) return { tone: "success", text: "Changes undone." };
  if (restored === 0) {
    return { tone: "info", text: "Undo is no longer available. The files changed since, or Cloudless restarted." };
  }
  return {
    tone: "info",
    text: `Undid ${plural(restored, "change")}. ${plural(unavailable, "change")} ${
      unavailable === 1 ? "was" : "were"
    } left as ${unavailable === 1 ? "it is" : "they are"}, because the file changed since.`,
  };
}

export const pausedLine = (steps: number) =>
  `Paused to check in. ${plural(Math.max(0, Math.round(steps)), "step")} so far.`;

/** The desktop app closing and a browser window closing look the same in the record. */
export const interruptedLine = (desktop: boolean) =>
  desktop ? "Stopped when the app closed." : "Stopped when the window closed.";

/**
 * Under a reply whose turn failed. The reason is the server's own sentence, when it saved one.
 * `wrote` is false for a reply that failed before it had any text or picture to show.
 */
export const failedLine = (wrote: boolean, reason?: string | null) =>
  [wrote ? "This reply couldn't be finished." : "Failed before anything was written.", reason?.trim()]
    .filter(Boolean)
    .join(" ");

/** "12s", "1m 05s": short, and steady in width as it counts. */
export function formatElapsed(milliseconds: number): string {
  const total = Math.max(0, Math.floor(milliseconds / 1000));
  if (total < 60) return `${total}s`;
  return `${Math.floor(total / 60)}m ${String(total % 60).padStart(2, "0")}s`;
}
