import type { ToolGroup } from "@cloudless/shared";

/** The panel beside the chat, by tab. "diff" is shown as "Changes". */
export type WorkbenchTab = "code" | "preview" | "diff" | "folder" | "browser" | "device";

/** Tabs that wait in the overflow menu until they have something to show or were used. */
export type QuietTab = "browser" | "device";
export const QUIET_TABS: readonly QuietTab[] = ["browser", "device"];

/** Which changes the Changes tab shows: the files this chat rewrote, or the folder's own changes. */
export type ChangesSource = "reply" | "folder";

/** How the panel stands for one conversation. Each chat keeps its own. */
export interface BenchState {
  open: boolean;
  tab: WorkbenchTab;
  artifactId: string | null;
  /** The person closed it themselves, so it does not open on its own again in this chat. */
  dismissed: boolean;
  /** Something new was written while it was closed. Shown as a dot on the pill. */
  fresh: boolean;
  /** A reply opened a page while another tab was showing. Shown as a dot on the Browser tab. */
  browserFresh?: boolean;
  /** Quiet tabs the person has had open in this chat. The next reply is told, so it can use them. */
  used?: readonly QuietTab[];
  /** Which changes the Changes tab shows. Left out, the tab picks for itself. */
  changesSource?: ChangesSource;
}

export const BENCH_CLOSED: BenchState = { open: false, tab: "code", artifactId: null, dismissed: false, fresh: false };

export const isQuietTab = (tab: unknown): tab is QuietTab => tab === "browser" || tab === "device";

/**
 * Applies a change to one chat's panel. Every change goes through here, so a quiet tab counts as
 * used however it came to be on show. A page offered while the panel is closed does not count: the
 * person has not opened it yet.
 */
export function patchBenchState(current: BenchState, patch: Partial<BenchState>): BenchState {
  const next = { ...current, ...patch };
  const used = next.used ?? [];
  if (next.open && isQuietTab(next.tab) && !used.includes(next.tab)) next.used = [...used, next.tab];
  return next;
}

/**
 * When the side panel reads the linked folder again. It changes when a reply finishes, when
 * "N files changed" is followed, and when a reply's changes are undone, so the panel never shows
 * the folder as it stood before. `stamp` counts the first two; the notes say which replies were undone.
 */
export function folderReadKey(stamp: number, notes: Readonly<Record<string, { filesUndone?: boolean }>>): string {
  let undone = 0;
  for (const turn of Object.values(notes)) if (turn.filesUndone) undone += 1;
  return `${stamp}:${undone}`;
}

/** The tool groups to hint to the next reply: the quiet tabs the person opened in this chat. */
export function surfaceHints(bench: BenchState): ToolGroup[] {
  return QUIET_TABS.filter((tab) => bench.used?.includes(tab));
}

/**
 * The tabs in the row, and the quiet ones left for the overflow menu. Code, Preview and Changes
 * show when there is something in them. Folder is always there, so one can be connected. Browser
 * and Device join the row once they have something or were used, and the tab on show always does.
 */
export function benchTabs(input: {
  hasCode: boolean;
  hasPreview: boolean;
  hasChanges: boolean;
  tab: WorkbenchTab;
  shown: readonly QuietTab[];
}): { tabs: WorkbenchTab[]; more: QuietTab[] } {
  const tabs: WorkbenchTab[] = [];
  if (input.hasCode) tabs.push("code");
  if (input.hasPreview) tabs.push("preview");
  if (input.hasChanges) tabs.push("diff");
  tabs.push("folder");
  const more: QuietTab[] = [];
  for (const tab of QUIET_TABS) {
    if (input.shown.includes(tab) || input.tab === tab) tabs.push(tab);
    else more.push(tab);
  }
  return { tabs, more };
}

export type ChangeTone = "add" | "del" | "rename" | "edit";

/** A Git status code in words: Edited, Removed, Renamed, Added or New. */
export function gitStatusWord(status: string): { word: string; tone: ChangeTone } {
  const code = status.trim().toUpperCase();
  if (code.includes("?")) return { word: "New", tone: "add" };
  if (code.includes("A")) return { word: "Added", tone: "add" };
  if (code.includes("D")) return { word: "Removed", tone: "del" };
  if (code.includes("R")) return { word: "Renamed", tone: "rename" };
  return { word: "Edited", tone: "edit" };
}

// ─────────────────────────────── Remembered per chat ───────────────────────────────

const STORE_KEY = "cloudless:panels:v1";
/** Only the most recent chats are kept, so the record never grows without end. */
const MAX_SAVED = 200;
const TABS: ReadonlySet<string> = new Set<WorkbenchTab>(["code", "preview", "diff", "folder", "browser", "device"]);

interface SavedBench {
  open: boolean;
  tab: WorkbenchTab;
  dismissed: boolean;
  used?: QuietTab[];
}

function storage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

function readAll(): Record<string, unknown> {
  try {
    const raw = storage()?.getItem(STORE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function writeAll(all: Record<string, unknown>): void {
  try {
    const target = storage();
    if (!target) return;
    if (Object.keys(all).length === 0) target.removeItem(STORE_KEY);
    else target.setItem(STORE_KEY, JSON.stringify(all));
  } catch {
    // Storage can be full or blocked. The panel then lasts for this session only.
  }
}

/**
 * How the panel stood when this chat was last open, or null. It opens again only in a wide window,
 * where it sits beside the chat: in a narrow one it would cover the chat. A quiet tab nobody
 * opened is not brought back.
 */
export function readSavedBench(conversationId: string, { wide }: { wide: boolean }): BenchState | null {
  const all = readAll();
  const saved = Object.hasOwn(all, conversationId) ? all[conversationId] : undefined;
  if (!saved || typeof saved !== "object") return null;
  const record = saved as Record<string, unknown>;
  const used = Array.isArray(record.used) ? QUIET_TABS.filter((tab) => (record.used as unknown[]).includes(tab)) : [];
  let tab: WorkbenchTab = typeof record.tab === "string" && TABS.has(record.tab) ? (record.tab as WorkbenchTab) : "code";
  if (isQuietTab(tab) && !used.includes(tab)) tab = "code";
  return {
    ...BENCH_CLOSED,
    open: record.open === true && wide,
    tab,
    dismissed: record.dismissed === true,
    ...(used.length > 0 ? { used } : {}),
  };
}

/** Remembers how the panel stands for this chat. A panel with nothing worth keeping takes no room. */
export function saveBench(conversationId: string, state: BenchState): void {
  const all = readAll();
  delete all[conversationId];
  const used = surfaceHints(state);
  const plain = !state.open && !state.dismissed && state.tab === "code" && used.length === 0;
  if (!plain) {
    const saved: SavedBench = { open: state.open, tab: state.tab, dismissed: state.dismissed };
    if (used.length > 0) saved.used = used as QuietTab[];
    // Added last, so the oldest chats are the first to go.
    all[conversationId] = saved;
    const keys = Object.keys(all);
    for (const key of keys.slice(0, Math.max(0, keys.length - MAX_SAVED))) delete all[key];
  }
  writeAll(all);
}

/** Drops what was remembered for a chat, for example when it is deleted. */
export function forgetSavedBench(conversationId: string): void {
  const all = readAll();
  if (!Object.hasOwn(all, conversationId)) return;
  delete all[conversationId];
  writeAll(all);
}

// ─────────────────────────────── Folder tree keys ───────────────────────────────

export interface TreeLikeNode {
  entry: { path: string; kind: "dir" | "file" };
  children: readonly TreeLikeNode[];
}

export interface VisibleTreeItem {
  path: string;
  isFolder: boolean;
  open: boolean;
  parentPath: string | null;
  firstChildPath: string | null;
}

/** Visible rows of the folder tree in reading order, with parent and first-child links for arrow keys. */
export function flattenVisibleTree(
  nodes: readonly TreeLikeNode[],
  expanded: ReadonlySet<string>,
  parentPath: string | null = null,
): VisibleTreeItem[] {
  const out: VisibleTreeItem[] = [];
  for (const node of nodes) {
    const isFolder = node.entry.kind === "dir";
    const open = isFolder && expanded.has(node.entry.path);
    const firstChildPath = open && node.children.length > 0 ? (node.children[0]?.entry.path ?? null) : null;
    out.push({ path: node.entry.path, isFolder, open, parentPath, firstChildPath });
    if (open && node.children.length > 0) {
      out.push(...flattenVisibleTree(node.children, expanded, node.entry.path));
    }
  }
  return out;
}

export type TreeKeyAction = { type: "focus"; path: string } | { type: "toggle"; path: string };

/**
 * Standard WAI-ARIA tree navigation on the visible folder rows.
 * Up/Down/Home/End move focus across visible rows; Right expands a closed folder or steps into its
 * first child; Left collapses an open folder or moves to the parent folder.
 */
export function treeKeyAction(
  key: string,
  path: string,
  items: readonly VisibleTreeItem[],
): TreeKeyAction | null {
  const index = items.findIndex((item) => item.path === path);
  if (index === -1) return null;
  const current = items[index];
  if (!current) return null;
  switch (key) {
    case "ArrowDown": {
      const next = items[index + 1];
      return next ? { type: "focus", path: next.path } : null;
    }
    case "ArrowUp": {
      const prev = items[index - 1];
      return prev ? { type: "focus", path: prev.path } : null;
    }
    case "Home": {
      const first = items[0];
      return first ? { type: "focus", path: first.path } : null;
    }
    case "End": {
      const last = items.at(-1);
      return last ? { type: "focus", path: last.path } : null;
    }
    case "ArrowRight":
      if (!current.isFolder) return null;
      if (!current.open) return { type: "toggle", path: current.path };
      return current.firstChildPath ? { type: "focus", path: current.firstChildPath } : null;
    case "ArrowLeft":
      if (current.isFolder && current.open) return { type: "toggle", path: current.path };
      return current.parentPath ? { type: "focus", path: current.parentPath } : null;
    default:
      return null;
  }
}
