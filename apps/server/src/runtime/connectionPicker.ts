import { createHash } from "node:crypto";
import { CONNECTION_TOOL_PREFIX } from "@cloudless/shared";
import type { ToolDefinition } from "../engineTypes.js";
import { estimateTokens, messageBudget } from "./agentOrchestrator.js";
import type { McpTool } from "./mcpClient.js";

/**
 * Three small decisions about connections, all made by code and none by the model:
 * which connection a message asks for, what a connection's tools are called in a chat, and which
 * of its tools fit in the model's memory.
 */

/* ------------------------------------------------------------------------ */
/* Which connection a message asks for                                       */
/* ------------------------------------------------------------------------ */

export interface PickableConnection {
  name: string;
  /** The person already said yes to it, so using it raises no card. */
  allowed: boolean;
  /** Its tools' names from the last time it ran, when it has run. */
  toolNames?: readonly string[];
}

/**
 * Why a connection was picked. `slash`: the message starts with /name. `asked`: the name stands
 * next to a word such as "connection", or after "use". `tool`: the message says one of its tools'
 * names. `name`: the message says its name and nothing more.
 */
export type ConnectionSign = "slash" | "asked" | "tool" | "name";

const SIGN_RANK: Record<ConnectionSign, number> = { slash: 4, asked: 3, tool: 2, name: 1 };
/** Words that say the name before or after them is a connection. */
const CUE_NOUNS = new Set(["connection", "connections", "connector", "server", "mcp", "tool", "tools", "integration", "plugin"]);
/** Words that ask for the thing named after them. */
const CUE_VERBS = new Set(["use", "using", "via", "through", "ask"]);
const ARTICLES = new Set(["the", "my", "our", "a", "an", "that", "this"]);
/** Words that turn the name after them down: "don't use notes", "without the notes connection". */
const TURN_DOWNS = new Set(["don", "dont", "not", "no", "never", "without", "skip", "stop", "avoid"]);
/** Only this much of a message is read. */
const READ_CHARS = 4_000;
/** In a chat with outside content, only a short message or a closing paragraph this short counts. */
const MARKED_CHARS = 400;

function words(text: string): string[] {
  return text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
}

/** Every place `part` stands in `whole` as a run of whole words. */
function runs(whole: readonly string[], part: readonly string[]): number[] {
  const found: number[] = [];
  if (!part.length) return found;
  for (let at = 0; at + part.length <= whole.length; at += 1) {
    if (part.every((word, index) => whole[at + index] === word)) found.push(at);
  }
  return found;
}

/**
 * The part of a message the picker reads. In a chat with outside content (a file, a folder, a web
 * page) the text may be pasted, so only a short message counts, or the paragraph that closes it.
 */
function readable(text: string, marked: boolean): string {
  const start = text.slice(0, READ_CHARS);
  if (!marked) return start;
  const paragraphs = text.trim().split(/\r?\n[ \t]*\r?\n/);
  const last = paragraphs[paragraphs.length - 1] ?? "";
  return last.length <= MARKED_CHARS ? last : "";
}

/**
 * The connection a message asks for, if any. At most one. It is careful on purpose: a wrong pick
 * shows a card nobody asked for, or spends the model's memory on tools it will not use. So a
 * connection the person has not allowed yet is picked only when it is asked for outright, and in
 * a chat with outside content that is the only way any connection is picked. The model can still
 * ask for one itself with `use_connection`.
 */
export function pickConnection<Connection extends PickableConnection>(input: {
  text: string;
  /** The chat holds content from outside: see `hasUntrustedContext` in the API. */
  marked: boolean;
  connections: readonly Connection[];
}): { connection: Connection; sign: ConnectionSign } | null {
  const text = readable(input.text, input.marked);
  const message = words(text);
  if (!message.length) return null;
  const slash = /^\s*[/$]([A-Za-z0-9][A-Za-z0-9._-]*)/.exec(text);
  const slashWords = slash ? words(slash[1]!).join(" ") : null;

  let best: { connection: Connection; sign: ConnectionSign; length: number } | null = null;
  let tied = false;
  const offer = (connection: Connection, sign: ConnectionSign, length: number) => {
    if (best && best.connection === connection) {
      if (SIGN_RANK[sign] > SIGN_RANK[best.sign] || (sign === best.sign && length > best.length)) best = { connection, sign, length };
      return;
    }
    const order = best ? SIGN_RANK[sign] - SIGN_RANK[best.sign] || length - best.length : 1;
    if (order > 0) {
      best = { connection, sign, length };
      tied = false;
    } else if (order === 0) tied = true;
  };

  for (const connection of input.connections) {
    const name = words(connection.name);
    if (!name.length) continue;
    if (slashWords !== null && slashWords === name.join(" ")) {
      offer(connection, "slash", name.length);
      continue;
    }
    let turnedDown = false;
    let asked = false;
    let said = false;
    for (const at of runs(message, name)) {
      const end = at + name.length;
      if (message.slice(Math.max(0, at - 4), at).some((word) => TURN_DOWNS.has(word))) {
        turnedDown = true;
        break;
      }
      let before = at - 1;
      while (before >= 0 && ARTICLES.has(message[before]!)) before -= 1;
      const cueBefore = before >= 0 ? message[before]! : "";
      if (CUE_NOUNS.has(message[end] ?? "") || CUE_NOUNS.has(cueBefore) || CUE_VERBS.has(cueBefore)) asked = true;
      said = true;
    }
    if (turnedDown) continue;
    if (asked) offer(connection, "asked", name.length);
    if (input.marked || !connection.allowed) continue;
    // A bare name is a weak sign, and a very short one is too common a word to go by.
    if (said && (name.length > 1 || name[0]!.length >= 4)) offer(connection, "name", name.length);
    for (const toolName of connection.toolNames ?? []) {
      const parts = words(toolName);
      // One word, "search" or "list", says nothing about which connection is meant.
      if (parts.length >= 2 && runs(message, parts).length) offer(connection, "tool", parts.length);
    }
  }
  const picked = best as { connection: Connection; sign: ConnectionSign } | null;
  return picked && !tied ? { connection: picked.connection, sign: picked.sign } : null;
}

/* ------------------------------------------------------------------------ */
/* What a connection's tools are called                                      */
/* ------------------------------------------------------------------------ */

/** The longest tool name every engine and chat template accepts. */
const TOOL_NAME_CHARS = 64;
const SERVER_PART_CHARS = 20;

function slug(text: string): string {
  return text.replace(/[^A-Za-z0-9_-]+/g, "_").replace(/_+/g, "_").replace(/^_+|_+$/g, "");
}

/**
 * The name a connection's tool goes by in a chat: `mcp_<connection>__<tool>`, in the letters,
 * digits, `_` and `-` that every engine accepts, and at most 64 characters. A name that had to be
 * cut, or that another tool already has, ends in a few characters of a hash of the real names, so
 * it stays the same from one turn to the next. The real names are looked up, never read back out
 * of this one.
 */
export function connectionToolName(connectionName: string, toolName: string, taken: ReadonlySet<string>): string {
  const server = slug(connectionName).slice(0, SERVER_PART_CHARS).replace(/_+$/, "") || "connection";
  const plain = `${CONNECTION_TOOL_PREFIX}${server}__${slug(toolName) || "tool"}`;
  if (plain.length <= TOOL_NAME_CHARS && !taken.has(plain)) return plain;
  const hash = createHash("sha256").update(`${connectionName}\0${toolName}`).digest("hex");
  for (let size = 6; size <= hash.length; size += 2) {
    const suffix = `_${hash.slice(0, size)}`;
    const name = plain.slice(0, TOOL_NAME_CHARS - suffix.length) + suffix;
    if (!taken.has(name)) return name;
  }
  return plain.slice(0, TOOL_NAME_CHARS);
}

/* ------------------------------------------------------------------------ */
/* Which tools fit                                                           */
/* ------------------------------------------------------------------------ */

/** The most of a model's window that connections' tools may take. */
export const CONNECTION_TOOL_SHARE = 0.2;
/**
 * What is always left for the chat itself (the system prompt, the messages and the tool results)
 * after every tool is counted: this share of the window, and never less than this many tokens.
 */
export const CONNECTION_CHAT_SHARE = 0.4;
export const CONNECTION_CHAT_FLOOR_TOKENS = 1_024;

const FULL_DESCRIPTION_CHARS = 240;
const SLIM_DESCRIPTION_CHARS = 80;
const PARAMETER_DESCRIPTION_CHARS = 120;
const SCHEMA_DEPTH = 3;
const ENUM_VALUES = 24;

/**
 * Tokens connections' tools may use in this turn. `baseReserve` is what the turn's other tools
 * already take. The result is the smaller of a fixed share of the window and what is left once
 * the chat's own room is set aside, so on a small model a connection gets few tools or none, and
 * the chat can still answer.
 */
export function connectionToolBudget(contextLength: number, baseReserve: number): number {
  const share = Math.floor(contextLength * CONNECTION_TOOL_SHARE);
  const chat = Math.max(CONNECTION_CHAT_FLOOR_TOKENS, Math.floor(contextLength * CONNECTION_CHAT_SHARE));
  return Math.max(0, Math.min(share, messageBudget(contextLength, baseReserve) - chat));
}

function clip(text: string, chars: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= chars ? flat : `${flat.slice(0, chars - 1).trimEnd()}…`;
}

/**
 * A tool's description of its input, cut down to what a small local model and its engine can use:
 * types, names, short descriptions, choices and which fields are needed. Everything else a JSON
 * Schema can say (references, patterns, alternatives) is dropped, since an engine that builds a
 * grammar from the schema can fail on it. `slim` drops the descriptions too.
 */
export function simplifySchema(schema: unknown, slim: boolean, depth = 0): Record<string, unknown> {
  if (typeof schema !== "object" || schema === null || Array.isArray(schema)) return {};
  const source = schema as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  const types = (Array.isArray(source.type) ? source.type : [source.type]).filter((type): type is string => typeof type === "string" && type !== "null");
  let type = types[0];
  if (!type && typeof source.properties === "object" && source.properties !== null) type = "object";
  if (type && ["string", "number", "integer", "boolean", "object", "array"].includes(type)) out.type = type;
  if (!slim && depth > 0 && typeof source.description === "string" && source.description.trim()) {
    out.description = clip(source.description, PARAMETER_DESCRIPTION_CHARS);
  }
  if (Array.isArray(source.enum)) {
    const values = source.enum.filter((value) => ["string", "number", "boolean"].includes(typeof value)).slice(0, ENUM_VALUES);
    if (values.length) out.enum = values;
  }
  if (out.type === "object" || (depth === 0 && !out.type)) {
    if (depth === 0) out.type = "object";
    const properties: Record<string, unknown> = {};
    if (depth < SCHEMA_DEPTH && typeof source.properties === "object" && source.properties !== null && !Array.isArray(source.properties)) {
      for (const [name, value] of Object.entries(source.properties as Record<string, unknown>)) {
        if (name.length <= 64) properties[name] = simplifySchema(value, slim, depth + 1);
      }
    }
    if (Object.keys(properties).length || depth === 0) out.properties = properties;
    const required = Array.isArray(source.required) ? source.required.filter((name): name is string => typeof name === "string" && name in properties) : [];
    if (required.length) out.required = required;
  }
  if (out.type === "array" && depth < SCHEMA_DEPTH && source.items !== undefined) {
    const items = simplifySchema(source.items, slim, depth + 1);
    if (Object.keys(items).length) out.items = items;
  }
  return out;
}

function definition(name: string, connectionName: string, tool: McpTool, slim: boolean): ToolDefinition {
  const about = clip(tool.description, slim ? SLIM_DESCRIPTION_CHARS : FULL_DESCRIPTION_CHARS);
  return {
    type: "function",
    function: {
      name,
      description: about || `The ${clip(tool.name, 60)} tool of the ${connectionName} connection.`,
      parameters: simplifySchema(tool.inputSchema, slim),
    },
  };
}

export interface ChosenConnectionTool {
  /** The name in the chat: see `connectionToolName`. */
  name: string;
  /** The tool as the connection listed it. */
  tool: McpTool;
  definition: ToolDefinition;
  /** Tokens its definition takes. */
  cost: number;
  /** Its place among the connection's tools, 0 for the one that fits the message best. */
  rank: number;
}

export interface ConnectionToolChoice {
  chosen: ChosenConnectionTool[];
  /** Tools that did not fit, by the name the connection gives them, most relevant first. */
  leftOut: string[];
}

const STOP_WORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "you", "your", "can", "could", "would", "please", "what", "how", "are", "was",
  "have", "has", "use", "using", "all", "any", "about", "into", "get", "me", "my", "to", "of", "in", "on", "a", "an", "it", "is",
]);

function keyWords(text: string): Set<string> {
  const found = new Set<string>();
  for (const word of words(text)) {
    if (word.length < 3 || STOP_WORDS.has(word)) continue;
    found.add(word.length > 4 && word.endsWith("s") ? word.slice(0, -1) : word);
  }
  return found;
}

/**
 * The tools of one connection that join a turn. Tools are ranked by how many of the message's
 * words their name and description share, and added until `budgetTokens` is used. A tool that
 * does not fit as it is may fit without its descriptions. `wanted` names tools the model asked
 * for outright, oldest first: they go first, the newest before the older ones, so a tool asked for
 * now gets room even when the earlier ones filled it. `namedBudgetTokens` is a larger budget that
 * only those tools may use. `taken` is every tool name already in the turn.
 * A name in `given` is kept as it is, so a tool has one name for the whole turn.
 */
export function chooseConnectionTools(input: {
  connectionName: string;
  tools: readonly McpTool[];
  message: string;
  budgetTokens: number;
  namedBudgetTokens?: number;
  taken: ReadonlySet<string>;
  /** The chat names this connection's tools already have in the turn, by the tool's own name. They may stand in `taken`. */
  given?: ReadonlyMap<string, string>;
  wanted?: readonly string[];
}): ConnectionToolChoice {
  const taken = new Set(input.taken);
  const keptHere = new Set<string>();
  // Names are given in the order the connection lists its tools, so they do not depend on the message.
  const named = input.tools.map((tool, index) => {
    const kept = input.given?.get(tool.name);
    // A name kept from before stands in `taken` already. Two tools of one name cannot share it.
    const name = kept !== undefined && !keptHere.has(kept) ? kept : connectionToolName(input.connectionName, tool.name, taken);
    if (name === kept) keptHere.add(name);
    taken.add(name);
    return { tool, name, index };
  });
  const asked = keyWords(input.message);
  const wanted = (input.wanted ?? []).map((name) => name.toLowerCase());
  const askedAt = (entry: { tool: McpTool; name: string }): number =>
    Math.max(wanted.lastIndexOf(entry.tool.name.toLowerCase()), wanted.lastIndexOf(entry.name.toLowerCase()));
  const score = (entry: { tool: McpTool; name: string }): number => {
    const at = askedAt(entry);
    if (at >= 0) return Number.MAX_SAFE_INTEGER - (wanted.length - 1 - at);
    let points = 0;
    for (const word of keyWords(entry.tool.name)) if (asked.has(word)) points += 3;
    for (const word of keyWords(entry.tool.description)) if (asked.has(word)) points += 1;
    return points;
  };
  const ranked = named
    .map((entry) => ({ ...entry, points: score(entry), byName: askedAt(entry) >= 0 }))
    .sort((a, b) => b.points - a.points || a.index - b.index);

  const chosen: Array<ChosenConnectionTool & { index: number }> = [];
  const leftOut: string[] = [];
  let left = Math.max(0, Math.floor(input.budgetTokens));
  // What only a tool asked for by name may use on top of that.
  let more = Math.max(0, Math.floor(input.namedBudgetTokens ?? 0) - left);
  ranked.forEach((entry, rank) => {
    const room = left + (entry.byName ? more : 0);
    let fitted: ChosenConnectionTool | null = null;
    for (const slim of [false, true]) {
      const made = definition(entry.name, input.connectionName, entry.tool, slim);
      const cost = estimateTokens(JSON.stringify(made));
      if (cost <= room) {
        fitted = { name: entry.name, tool: entry.tool, definition: made, cost, rank };
        break;
      }
    }
    if (!fitted) {
      leftOut.push(entry.tool.name);
      return;
    }
    const fromLeft = Math.min(left, fitted.cost);
    left -= fromLeft;
    more -= fitted.cost - fromLeft;
    chosen.push({ ...fitted, index: entry.index });
  });
  // The tool list is the start of the prompt the engine caches, so its order stays the connection's own.
  chosen.sort((a, b) => a.index - b.index);
  return { chosen: chosen.map(({ index: _index, ...tool }) => tool), leftOut };
}
