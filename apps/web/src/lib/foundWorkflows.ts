import {
  FOUND_WORKFLOW_ID_PATTERN,
  FOUND_WORKFLOW_MESSAGES,
  FOUND_WORKFLOW_NOT_USED_BECAUSE,
  FOUND_WORKFLOW_REASONS,
  FOUND_WORKFLOW_SOURCE_LABELS,
  FOUND_WORKFLOW_SOURCES,
  MAX_HIDDEN_WORKFLOW_IDS,
  MAX_WORKFLOW_FOLDERS,
  type FoundWorkflowFolder,
  type FoundWorkflowReason,
  type FoundWorkflowSource,
  type FoundWorkflowsResponse,
  type FoundWorkflowSummary,
  type UseWorkflowStep,
} from "@cloudless/shared";

/**
 * The words and small decisions behind "Found on this computer": workflows that other AI apps keep
 * here. The server sends codes. Everything a person reads about them is written in this file, and
 * none of it holds a path or the name of a tool.
 */

// ─────────────────────────────────── Words ───────────────────────────────────

/** Each reason in plain words, as it stands alone on a row in Settings. */
const REASON_LABELS: Record<FoundWorkflowReason, string> = {
  unreadable: "Could not be read",
  not_allowed: "Asks for things Cloudless does not allow",
  other_app: "Needs features Cloudless does not have",
  needs_helpers: "Needs its own helper files",
  needs_workflow: "Relies on another workflow",
  project_only: "Only in a chat with a connected folder",
  unity_only: "Only in a Unity project",
  too_long: "Too long for this computer",
  name_only: "Only when you ask for it by name",
  turned_off: "Turned off by you",
};

/** The words for a reason, or `other` for a reason this version has no words for. A newer server can send one. */
const wordsFor = (words: Readonly<Record<FoundWorkflowReason, string>>, reason: FoundWorkflowReason, other: string): string =>
  (Object.hasOwn(words, reason) ? words[reason] : null) ?? other;

/** Why a workflow is held back, or where it is used, as its row in Settings says it. */
export const reasonLabel = (reason: FoundWorkflowReason): string => wordsFor(REASON_LABELS, reason, "Set aside");

/** The whole line for a workflow the message named and Cloudless did not use. The server writes it from the same words. */
export const notUsedLine = (title: string, reason: FoundWorkflowReason): string =>
  `${title} was not used: ${wordsFor(FOUND_WORKFLOW_NOT_USED_BECAUSE, reason, "it was set aside")}`;

/** Where a found workflow came from. Empty for anything that is not one of the known sources. */
export const sourceLabel = (source: FoundWorkflowSource | undefined): string =>
  (source && Object.hasOwn(FOUND_WORKFLOW_SOURCE_LABELS, source) ? FOUND_WORKFLOW_SOURCE_LABELS[source] : "") ?? "";

/** Said on a workflow step whose text was cut. */
export const SHORTENED_NOTE = "Shortened to fit this computer";

/** What the section in Settings says. Kept in one place so one test can read every word of it. */
export const FOUND_WORDS = {
  heading: "Found on this computer",
  // The only place the other apps' word for these is said, so a person who knows it can tell what this is.
  copy:
    "Cloudless can use workflows that other AI apps keep on this computer (sometimes called skills). " +
    "It uses one when it fits what you ask. Cloudless reads them on this computer and never changes them. " +
    "Finding and choosing them uses no internet.",
  switchLabel: "Use workflows found on this computer",
  noneFound: "None found on this computer.",
  off: "Off. Cloudless is not looking for workflows from other apps.",
  looking: "Looking…",
  // Said alone, with the button, when nothing was found.
  nothingFound: "Use another AI app? Choose the folder where it keeps its how-to files.",
  lookInFolder: "Look in another folder…",
  // The same button when nothing was found: there is no first folder yet.
  chooseFolder: "Choose a folder…",
  pickerTitle: "Choose a folder with workflows",
  pickerFailed: "The folder picker couldn't be opened. Type the folder here.",
  pathLabel: "Folder path",
  pathHint: "Paste or type the folder's path",
  addFolder: "Add",
  folders: "Folders you added",
  list: "See the list",
} as const;

// ─────────────────────────────────── Readers ───────────────────────────────────

const TITLE_LIMIT = 120;

/** One short line: no line breaks, no runs of spaces. */
const oneLine = (value: unknown, limit: number): string =>
  typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, limit) : "";

const isSource = (value: unknown): value is FoundWorkflowSource =>
  (FOUND_WORKFLOW_SOURCES as readonly unknown[]).includes(value);
const isReason = (value: unknown): value is FoundWorkflowReason =>
  (FOUND_WORKFLOW_REASONS as readonly unknown[]).includes(value);

/**
 * The details a workflow step carries, read with care. They arrive on a live event and in a saved
 * record, and only the fields known here go on to the screen.
 */
export function readWorkflowStep(value: unknown): UseWorkflowStep | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const title = oneLine(record.title, TITLE_LIMIT);
  if (!title || (record.kind !== "saved" && record.kind !== "found")) return undefined;
  return {
    title,
    kind: record.kind,
    ...(isSource(record.source) ? { source: record.source } : {}),
    ...(record.shortened === true ? { shortened: true } : {}),
    ...(isReason(record.notUsed) ? { notUsed: record.notUsed } : {}),
  };
}

const DESCRIPTION_LIMIT = 200;
const FOLDER_MESSAGES: readonly string[] = Object.values(FOUND_WORKFLOW_MESSAGES);

/** A count as a whole number, zero or more. Anything else is zero. */
const wholeCount = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;

function readRow(value: unknown): FoundWorkflowSummary | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const title = oneLine(record.title, TITLE_LIMIT);
  if (typeof record.id !== "string" || !FOUND_WORKFLOW_ID_PATTERN.test(record.id) || !title) return null;
  if (!isSource(record.source) || (record.status !== "ready" && record.status !== "set_aside")) return null;
  return {
    id: record.id,
    title,
    description: oneLine(record.description, DESCRIPTION_LIMIT),
    source: record.source,
    status: record.status,
    ...(isReason(record.reason) ? { reason: record.reason } : {}),
    enabled: record.enabled !== false,
  };
}

function readFolder(value: unknown): FoundWorkflowFolder | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  // Kept exactly as it came: it is sent back as it is when another folder is added or removed.
  if (typeof record.path !== "string" || !record.path.trim()) return null;
  return { path: record.path, count: wholeCount(record.count) };
}

/**
 * The list for Settings, read with care. A row is kept only when every part of it is known, and
 * only the fields named here go on, so a file's text or its path cannot ride along to the screen.
 */
export function readFoundWorkflows(value: unknown): FoundWorkflowsResponse | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const seen = new Set<string>();
  const workflows: FoundWorkflowSummary[] = [];
  for (const entry of Array.isArray(record.workflows) ? record.workflows : []) {
    const row = readRow(entry);
    if (!row || seen.has(row.id)) continue;
    seen.add(row.id);
    workflows.push(row);
  }
  const folders = (Array.isArray(record.folders) ? record.folders : []).flatMap((entry) => readFolder(entry) ?? []);
  const counts = record.counts && typeof record.counts === "object" ? (record.counts as Record<string, unknown>) : {};
  // Counted from the rows that are shown, so the line above the list and the list always agree.
  const ready = workflows.filter((row) => row.status === "ready").length;
  return {
    enabled: record.enabled !== false,
    counts: { ready, setAside: workflows.length - ready, folders: wholeCount(counts.folders) },
    folders,
    workflows,
    ...(typeof record.message === "string" && FOLDER_MESSAGES.includes(record.message) ? { message: record.message } : {}),
  };
}

// ─────────────────────────────────── Settings ───────────────────────────────────

/**
 * How much of the section to show. "hidden": this session may not see the list, so nothing is
 * drawn. "quiet": on, and nothing found, so one line and the button. "full": everything.
 */
export type FoundView = "hidden" | "quiet" | "full";

export function foundView(found: FoundWorkflowsResponse | null): FoundView {
  if (!found) return "hidden";
  // Switched off, the list is empty because nothing was looked for. The switch has to stay to turn it back on.
  return found.enabled && found.workflows.length === 0 ? "quiet" : "full";
}

const counted = (count: number, one: string, many: string) => `${count.toLocaleString("en-US")} ${count === 1 ? one : many}`;

/**
 * The one line under the switch: "7 ready, 4 set aside, from 2 folders." `on` is where the switch
 * points. Right after it moves the list has not caught up, and the line goes by the switch.
 */
export function foundStatusLine(found: Pick<FoundWorkflowsResponse, "enabled" | "counts">, on = found.enabled): string {
  if (!on) return FOUND_WORDS.off;
  if (!found.enabled) return FOUND_WORDS.looking;
  const ready = wholeCount(found.counts.ready);
  const setAside = wholeCount(found.counts.setAside);
  const folders = wholeCount(found.counts.folders);
  if (ready + setAside === 0) return FOUND_WORDS.noneFound;
  const parts = [ready > 0 ? `${ready.toLocaleString("en-US")} ready` : "None ready"];
  if (setAside > 0) parts.push(`${setAside.toLocaleString("en-US")} set aside`);
  // Left out when the number of folders did not arrive. "From 0 folders" would be wrong.
  if (folders > 0) parts.push(`from ${counted(folders, "folder", "folders")}`);
  return `${parts.join(", ")}.`;
}

/** When the list was read: as the section opened, or after a change the person made. */
export type FoundRead = "opened" | "added" | "removed" | "switched" | "toggled";

/**
 * What Cloudless says about a folder the person just picked. The server keeps the line until the
 * next folder change, so it is shown only on the read that follows the person's own add.
 */
export const foundMessage = (found: FoundWorkflowsResponse | null, after: FoundRead): string | null =>
  after === "added" ? (found?.message ?? null) : null;

// Rows

const byTitle = (a: FoundWorkflowSummary, b: FoundWorkflowSummary) =>
  a.title.localeCompare(b.title, "en", { sensitivity: "base", numeric: true }) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** Ready workflows first, then the ones set aside, each by title. */
export const sortFound = (rows: readonly FoundWorkflowSummary[]): FoundWorkflowSummary[] =>
  [...rows].sort((a, b) => Number(a.status !== "ready") - Number(b.status !== "ready") || byTitle(a, b));

/**
 * The rows on screen with what the server now says about them, each where it was. A row switched
 * off would otherwise jump down the list from under the pointer. New rows go at the end, sorted.
 */
export function keepOrder(shown: readonly FoundWorkflowSummary[], next: readonly FoundWorkflowSummary[]): FoundWorkflowSummary[] {
  const fresh = new Map(next.map((row) => [row.id, row]));
  const kept = shown.flatMap((row) => fresh.get(row.id) ?? []);
  const onScreen = new Set(kept.map((row) => row.id));
  return [...kept, ...sortFound(next.filter((row) => !onScreen.has(row.id)))];
}

/** The one quiet thing a row says: why it is set aside, or the one place it is used. Empty when there is nothing to say. */
export function rowNote(row: Pick<FoundWorkflowSummary, "status" | "reason">): string {
  if (row.reason) return reasonLabel(row.reason);
  return row.status === "set_aside" ? "Set aside" : "";
}

/**
 * The ids switched off, after one row's switch moves. A full list refuses a new one: dropping an
 * older id to make room would switch that workflow back on without the person asking.
 */
export function setWorkflowEnabled(
  hidden: readonly string[],
  id: string,
  enabled: boolean,
): { ids: string[] } | { problem: string } {
  const ids = [...new Set(hidden)].filter((entry) => entry !== id);
  if (enabled) return { ids };
  if (ids.length >= MAX_HIDDEN_WORKFLOW_IDS) return { problem: "That is as many as can be turned off. Turn one back on first." };
  // Back where it was when it is already off, so nothing changes.
  return { ids: hidden.includes(id) ? [...new Set(hidden)] : [...ids, id] };
}

/** One row as it will be once its switch has moved, shown before the server answers. */
export function withRowEnabled(rows: readonly FoundWorkflowSummary[], id: string, enabled: boolean): FoundWorkflowSummary[] {
  return rows.map((row) => {
    if (row.id !== id || row.enabled === enabled) return row;
    if (!enabled && row.status === "ready") return { ...row, enabled, status: "set_aside", reason: "turned_off" };
    if (enabled && row.reason === "turned_off") {
      // Ready again. A limit on where it is used comes with the next read.
      const { reason: _was, ...rest } = row;
      return { ...rest, enabled, status: "ready" };
    }
    // Held back for another reason, so only the switch moves.
    return { ...row, enabled };
  });
}

// Folders

/** A folder as typed or picked, without the slashes at its end, for telling two spellings of one folder apart. */
const sameFolder = (path: string) => path.trim().replace(/[\\/]+$/, "") || path.trim();

/** The list of added folders with one more, or the reason it was not added. */
export function addFolder(current: readonly string[], path: string): { folders: string[] } | { problem: string } {
  const chosen = path.trim();
  if (!chosen) return { problem: "Choose a folder first." };
  if (current.some((entry) => sameFolder(entry) === sameFolder(chosen))) {
    return { problem: FOUND_WORKFLOW_MESSAGES.alreadyLooksThere };
  }
  if (current.length >= MAX_WORKFLOW_FOLDERS) {
    return { problem: `You can add up to ${MAX_WORKFLOW_FOLDERS} folders. Remove one to add another.` };
  }
  return { folders: [...current, chosen] };
}

export const removeFolder = (current: readonly string[], path: string): string[] => current.filter((entry) => entry !== path);

/** A folder's own name, for its row. The whole of what the person chose sits under it. */
export function folderName(path: string): string {
  const parts = path.split(/[\\/]+/).filter(Boolean);
  return parts.at(-1) ?? path;
}

/** How many workflows a folder holds, for its row. */
export const folderCountLine = (count: number): string =>
  wholeCount(count) === 0 ? "No workflows here now" : counted(wholeCount(count), "workflow", "workflows");

/** One added folder as its row shows it: its name, the whole of what the person chose, and what it holds. */
export interface FolderRow {
  path: string;
  name: string;
  /** Empty when nothing is known about the folder, or nothing was looked for. */
  note: string;
}

/**
 * The rows for the folders a person added. They follow what is saved, so a folder the list says
 * nothing about still gets a row and can be removed. Settings from before folders were saved hold
 * none, and then the list's own copy stands in.
 */
export function folderRows(
  saved: readonly string[] | undefined,
  found: Pick<FoundWorkflowsResponse, "enabled" | "folders">,
): FolderRow[] {
  const counts = new Map(found.folders.map((folder) => [folder.path, folder.count]));
  const paths = Array.isArray(saved) ? saved : found.folders.map((folder) => folder.path);
  return paths.map((path) => {
    const count = counts.get(path);
    return { path, name: folderName(path), note: found.enabled && count !== undefined ? folderCountLine(count) : "" };
  });
}
