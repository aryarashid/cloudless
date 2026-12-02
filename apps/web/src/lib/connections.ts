import {
  CONNECTION_ID_PATTERN,
  MAX_HIDDEN_CONNECTION_IDS,
  type ConnectionCardInfo,
  type ConnectionsResponse,
  type ConnectionState,
  type ConnectionSummary,
  type ToolApprovalRequest,
} from "@cloudless/shared";

/**
 * The words and small decisions behind "Connections": the programs other AI apps set up on this
 * computer so an assistant can reach an app or a service. The server sends a name, the apps that
 * set a connection up, the program it runs and a state. Everything a person reads about them is
 * written in this file, and none of it holds a setting, an argument or a path.
 */

// ─────────────────────────────────── Words ───────────────────────────────────

/** What the section in Settings says. Kept in one place so one test can read every word of it. */
export const CONNECTION_WORDS = {
  heading: "Connections",
  // The only place the other apps' word for these is said, so a person who knows it can tell what this is.
  copy:
    "Cloudless can use the connections other AI apps set up on this computer (they call them MCP servers). " +
    "A connection lets the assistant reach an app or a service. The first time a chat needs one, Cloudless asks you.",
  switchLabel: "Use connections found on this computer",
  noneFound: "None found on this computer.",
  noneUsable: "None that Cloudless can use yet.",
  off: "Off. Cloudless is not looking for connections from other apps.",
  looking: "Looking…",
  needsWeb: "Connections are off while web access is off, because a connection can reach the internet.",
  forget: "Forget",
  forgetHint: "Cloudless will ask again before it uses this connection.",
  forgetFailed: "That connection could not be forgotten. Try again.",
  tooMany: "Too many connections are switched off. Switch one back on first.",
  // On the card that asks.
  cardProgram: "Cloudless does not control what this program does. It may use the internet.",
  cardKept: "If you allow it, Cloudless will not ask again for this connection.",
  // A chat is asked each time after it has read outside content or earlier chats. The line fits both.
  cardEachTime: "This chat has read outside content or earlier chats, so Cloudless asks each time here.",
  cardNote: "This runs a program on your computer.",
} as const;

const STATE_LABELS: Record<ConnectionState, string> = {
  allowed: "Allowed",
  ask: "Will ask first",
  off: "Off",
  unsupported: "Not supported yet",
};

const STATES = Object.keys(STATE_LABELS) as ConnectionState[];

/** A connection's state in plain words. A state this version has no words for reads as one that asks. */
export const connectionStateLabel = (state: ConnectionState): string =>
  (Object.hasOwn(STATE_LABELS, state) ? STATE_LABELS[state] : null) ?? STATE_LABELS.ask;

/** "Cursor", "Cursor and Claude", "Cursor, Claude and Zed". */
export function joinNames(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** "Set up by Cursor." Said of a connection whose app is not known as "Set up by another app." */
export const setUpBy = (sources: readonly string[]): string => `Set up by ${joinNames(sources) || "another app"}.`;

/** The quiet line under a connection's name in Settings: who set it up and what it runs. */
export function connectionRowNote(row: Pick<ConnectionSummary, "sources" | "program" | "state">): string {
  if (row.state === "unsupported") return `${setUpBy(row.sources)} It runs somewhere else, which Cloudless cannot use yet.`;
  return row.program ? `${setUpBy(row.sources)} Runs ${row.program}.` : setUpBy(row.sources);
}

// ─────────────────────────────────── Readers ───────────────────────────────────

const NAME_LIMIT = 80;
const PROGRAM_LIMIT = 120;
const SOURCE_LIMIT = 40;
const MAX_SOURCES = 12;
const MAX_ROWS = 200;

/** One short line: no line breaks, no runs of spaces. */
const oneLine = (value: unknown, limit: number): string =>
  typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, limit) : "";

const readSources = (value: unknown): string[] =>
  (Array.isArray(value) ? value : []).map((entry) => oneLine(entry, SOURCE_LIMIT)).filter(Boolean).slice(0, MAX_SOURCES);

function readRow(value: unknown): ConnectionSummary | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const id = typeof record.id === "string" && CONNECTION_ID_PATTERN.test(record.id) ? record.id : "";
  const name = oneLine(record.name, NAME_LIMIT);
  if (!id || !name) return null;
  // A state this version does not know is shown as one that asks, which is the careful reading.
  const state = (STATES as readonly unknown[]).includes(record.state) ? (record.state as ConnectionState) : "ask";
  return {
    id,
    name,
    sources: readSources(record.sources),
    program: oneLine(record.program, PROGRAM_LIMIT),
    state,
    enabled: state !== "off" && state !== "unsupported",
  };
}

/**
 * The answer of GET /api/connections, read with care: only the fields known here go on to the
 * screen, each cut to a short line. Null when the answer is not the list at all.
 */
export function readConnections(value: unknown): ConnectionsResponse | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (!Array.isArray(record.connections)) return null;
  const seen = new Set<string>();
  const connections: ConnectionSummary[] = [];
  for (const entry of record.connections.slice(0, MAX_ROWS)) {
    const row = readRow(entry);
    if (!row || seen.has(row.id)) continue;
    seen.add(row.id);
    connections.push(row);
  }
  return { enabled: record.enabled !== false, webAccess: record.webAccess !== false, connections };
}

/** What a card says about the connection it asks for, read with the same care. Null when it says nothing usable. */
export function readConnectionCard(value: unknown): ConnectionCardInfo | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const name = oneLine(record.name, NAME_LIMIT);
  if (!name) return null;
  const tool = oneLine(record.tool, NAME_LIMIT);
  return {
    name,
    sources: readSources(record.sources),
    program: oneLine(record.program, PROGRAM_LIMIT),
    ...(tool ? { tool } : {}),
    remembered: record.remembered === true,
  };
}

// ─────────────────────────────────── Settings ───────────────────────────────────

/**
 * The one line under the switch. `on` is where the switch points. Right after it moves the list
 * has not caught up, and the line goes by the switch.
 */
export function connectionsStatusLine(found: ConnectionsResponse, on = found.enabled, webAccess = found.webAccess): string {
  if (!on) return CONNECTION_WORDS.off;
  if (!webAccess) return CONNECTION_WORDS.needsWeb;
  if (!found.enabled) return CONNECTION_WORDS.looking;
  const usable = found.connections.filter((row) => row.state !== "unsupported");
  if (found.connections.length === 0) return CONNECTION_WORDS.noneFound;
  // Only ones that run somewhere else were found. They are listed below, and none can be used.
  if (usable.length === 0) return CONNECTION_WORDS.noneUsable;
  const allowed = usable.filter((row) => row.state === "allowed").length;
  const count = `${usable.length.toLocaleString("en-US")} found`;
  return allowed > 0 ? `${count}, ${allowed.toLocaleString("en-US")} allowed.` : `${count}.`;
}

/** The rows in the order they are shown: by name, with the ones Cloudless cannot use yet last. */
export function sortConnections(rows: readonly ConnectionSummary[]): ConnectionSummary[] {
  const last = (row: ConnectionSummary) => (row.state === "unsupported" ? 1 : 0);
  return [...rows].sort((a, b) => last(a) - last(b) || a.name.localeCompare(b.name));
}

/** The new list of switched-off ids after one row's switch moves, or why it cannot move. */
export function setConnectionEnabled(
  hidden: readonly string[],
  id: string,
  enabled: boolean,
): { ids: string[] } | { problem: string } {
  const rest = hidden.filter((entry) => entry !== id && CONNECTION_ID_PATTERN.test(entry));
  if (enabled) return { ids: rest };
  if (rest.length >= MAX_HIDDEN_CONNECTION_IDS) return { problem: CONNECTION_WORDS.tooMany };
  return { ids: [...rest, id] };
}

/** One row as it looks the moment its switch moves, before the server has answered. */
export function withConnectionEnabled(rows: readonly ConnectionSummary[], id: string, enabled: boolean): ConnectionSummary[] {
  return rows.map((row) => {
    if (row.id !== id || row.state === "unsupported") return row;
    // Switched back on, it asks first until the list says it was allowed before.
    return { ...row, enabled, state: enabled ? (row.state === "off" ? "ask" : row.state) : "off" };
  });
}

// ─────────────────────────────────── The card ───────────────────────────────────

/** What the card that asks about a connection says, line by line. */
export interface ConnectionCardWords {
  /** Who set it up and what it runs. */
  about: string;
  /** That the program is not Cloudless's own. */
  program: string;
  /** Whether a yes is kept. */
  kept: string;
  /** What a single call would send, when the card is about one call. Shown as it is, in a box. */
  sends: string;
}

/**
 * The lines of a card that asks to use a connection, or null for any other card. Built from the
 * few facts the server sends about the connection, so nothing of its settings can be on the card.
 */
export function connectionCardWords(approval: Pick<ToolApprovalRequest, "risk" | "connection" | "detail">): ConnectionCardWords | null {
  if (approval.risk !== "connection") return null;
  const card = readConnectionCard(approval.connection);
  if (!card) return null;
  const runs = card.program ? ` It runs ${card.program} on this computer.` : " It runs a program on this computer.";
  return {
    about: `${setUpBy(card.sources)}${runs}`,
    program: CONNECTION_WORDS.cardProgram,
    kept: card.remembered ? CONNECTION_WORDS.cardKept : CONNECTION_WORDS.cardEachTime,
    // Only a card about one call shows what would be sent. The other detail repeats the lines above.
    sends: card.tool ? approval.detail.trim() : "",
  };
}
