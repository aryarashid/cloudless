import { createHash } from "node:crypto";
import { constants, realpathSync, type BigIntStats } from "node:fs";
import { lstat, open, opendir, realpath, stat, type FileHandle } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  FOUND_WORKFLOW_MESSAGES, MAX_WORKFLOW_FOLDERS,
  type FoundWorkflowFolder, type FoundWorkflowReason, type FoundWorkflowSource, type FoundWorkflowStatus, type FoundWorkflowSummary,
} from "@cloudless/shared";
import { removeInvisibleCharacters, screenWorkflowText } from "./memoryGuard.js";
import { redactSecrets } from "./secretRedactor.js";

/*
 * Workflow files that other AI apps keep on this computer: where they are, which are safe to use,
 * and the list kept in memory. Everything here only reads. Nothing in a found folder is ever
 * changed, and no path, file text or name from a file is logged.
 *
 * This module must not import agentOrchestrator.ts, which builds the card from what is found here.
 */

/** Sizes that bound a scan. One large or odd folder can never use up the whole allowance. */
export const FOUND_WORKFLOW_LIMITS = Object.freeze({
  /** Most bytes of one workflow file. A larger file is set aside unread. */
  fileBytes: 64 * 1024,
  /** Most workflows one scan keeps. */
  workflows: 500,
  /** Most folder entries looked at under one root, both levels counted. */
  entriesPerRoot: 600,
  /** Longest one scan may take, in milliseconds. It then returns what it has. */
  scanMs: 5_000,
  /** Longest a turn waits for the look at one picked file, in milliseconds. It then goes on without the workflow. */
  recheckMs: 2_000,
  /** Longest an approval check waits for one look at a folder that is read or at a path it names, in milliseconds. The path is then taken as written. */
  rootsMs: 1_000,
  /** Longest description kept for choosing. The list in Settings shows less. */
  descriptionChars: 1_024,
  /** Longest description a list row shows. */
  summaryChars: 200,
  /** A body longer than this many card caps is too long for this computer. */
  tooLongFactor: 3,
  /** How often, at most, a turn may start a check for changed files, in milliseconds. */
  refreshMs: 60_000,
});

/* ------------------------------------------------------------------------ */
/* The opening block                                                        */
/* ------------------------------------------------------------------------ */

/** The opening `---` block of a workflow file, read into fields, and the text after it. */
export interface WorkflowFileParts {
  /** Top-level keys in lower case. A list value is an array, anything else is text. */
  fields: Record<string, string | string[]>;
  body: string;
}

function unquote(value: string): string {
  const text = value.trim();
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (typeof parsed === "string") return parsed;
    } catch {
      // Not a JSON string (a YAML-only escape, say): keep what is between the quotes.
    }
    return text.slice(1, -1);
  }
  if (text.length >= 2 && text.startsWith("'") && text.endsWith("'")) return text.slice(1, -1).replace(/''/g, "'");
  return text;
}

/** Splits `[a, "b, c", d]` on the commas that are not inside quotes. */
function inlineList(text: string): string[] {
  const items: string[] = [];
  let current = "";
  let quote = "";
  for (const char of text.slice(1, -1)) {
    if (quote) {
      current += char;
      if (char === quote) quote = "";
    } else if (char === '"' || char === "'") {
      quote = char;
      current += char;
    } else if (char === ",") {
      items.push(current);
      current = "";
    } else {
      current += char;
    }
  }
  items.push(current);
  return items.map(unquote).filter(Boolean);
}

function dedent(lines: readonly string[]): string[] {
  const indents = lines.filter((line) => line.trim()).map((line) => line.length - line.trimStart().length);
  const indent = indents.length ? Math.min(...indents) : 0;
  return lines.map((line) => line.slice(Math.min(indent, line.length - line.trimStart().length)));
}

/** A `>` value: lines of one paragraph join with a space, and an empty line starts a new one. */
function fold(lines: readonly string[]): string {
  const paragraphs: string[] = [];
  let current: string[] = [];
  for (const line of lines) {
    if (line.trim()) {
      current.push(line.trim());
    } else if (current.length) {
      paragraphs.push(current.join(" "));
      current = [];
    }
  }
  if (current.length) paragraphs.push(current.join(" "));
  return paragraphs.join("\n");
}

function listItems(lines: readonly string[]): string[] {
  const items: string[] = [];
  for (const line of lines) {
    const item = /^\s*-(?:\s+(.*))?$/.exec(line);
    if (item) items.push((item[1] ?? "").trim());
    // A line under an item belongs to that item.
    else if (items.length && line.trim()) items[items.length - 1] = `${items[items.length - 1]} ${line.trim()}`.trim();
  }
  return items.map(unquote).filter(Boolean);
}

function readFields(lines: readonly string[]): Record<string, string | string[]> {
  const fields: Record<string, string | string[]> = {};
  let index = 0;
  while (index < lines.length) {
    const key = /^([A-Za-z_][\w.-]*)[ \t]*:(?:[ \t]+(.*))?$/.exec(lines[index]!);
    index += 1;
    // Lenient: a comment, an empty line or a line with no key at the left edge is skipped.
    if (!key) continue;
    const rest = (key[2] ?? "").trim();
    // The value runs on over indented and empty lines. A list may also sit at the left edge.
    const under: string[] = [];
    while (index < lines.length) {
      const line = lines[index]!;
      if (line.trim() && !/^[ \t]/.test(line) && !(rest === "" && /^-(?:\s|$)/.test(line))) break;
      under.push(line);
      index += 1;
    }
    const filled = under.filter((line) => line.trim());
    let value: string | string[];
    if (/^[>|][+-]?\d?[+-]?(?:\s+#.*)?$/.test(rest)) {
      const block = dedent(under);
      value = rest.startsWith(">") ? fold(block) : block.join("\n").replace(/\n+$/, "");
    } else if (rest === "" && filled.length && /^\s*-(?:\s|$)/.test(filled[0]!)) {
      value = listItems(filled);
    } else if (rest === "") {
      // A nested block. No field read from it is used, so its lines are kept as text.
      value = filled.map((line) => line.trim()).join("\n");
    } else if (rest.startsWith("[") && rest.endsWith("]")) {
      value = inlineList(rest);
    } else {
      value = unquote([rest, ...filled.map((line) => line.trim())].join(" "));
    }
    const name = key[1]!.toLowerCase();
    if (!(name in fields)) fields[name] = value;
  }
  return fields;
}

/**
 * Reads the opening block of a workflow file. The server has no YAML parser, so this is a small
 * reader for the shapes these files use: `key: value`, quoted values, `>`, `>-` and `|` blocks, a
 * value that runs onto indented lines, and lists. It is lenient: a colon inside a value is fine
 * and a line it cannot place is skipped. Returns null when the file does not open with a `---`
 * line or the block never closes.
 */
export function readWorkflowFrontmatter(text: string): WorkflowFileParts | null {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  if (lines[0]?.trimEnd() !== "---") return null;
  const end = lines.findIndex((line, index) => index > 0 && line.trimEnd() === "---");
  if (end < 0) return null;
  return { fields: readFields(lines.slice(1, end)), body: lines.slice(end + 1).join("\n") };
}

/* ------------------------------------------------------------------------ */
/* Names and descriptions                                                   */
/* ------------------------------------------------------------------------ */

const WORKFLOW_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_WORKFLOW_NAME_CHARS = 64;

/**
 * The name when it is safe to show and to put in a prompt: lowercase letters, digits and single
 * hyphens, at most 64 characters. Anything else gives null. The name sits outside the fence (the
 * card header, the step line), so no other text from a file may ever stand in for it.
 */
export function checkedWorkflowName(value: unknown): string | null {
  return typeof value === "string" && value.length <= MAX_WORKFLOW_NAME_CHARS && WORKFLOW_NAME.test(value) ? value : null;
}

/** A checked name in plain words: "panel-review" gives "Panel review". */
export function workflowTitle(name: string): string {
  const words = name.replace(/-/g, " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * A description as one line: no hidden or control characters, single spaces, secrets removed, at
 * most `FOUND_WORKFLOW_LIMITS.descriptionChars`. Quote marks stay, because the picker reads the
 * phrases an author put in quotes. Anything that is not text gives "".
 */
export function cleanWorkflowDescription(value: unknown): string {
  if (typeof value !== "string") return "";
  const line = removeInvisibleCharacters(value).replace(/\s+/g, " ").trim();
  return redactSecrets(line).text.slice(0, FOUND_WORKFLOW_LIMITS.descriptionChars).trimEnd();
}

/** The name for a row whose file gave no safe name: the folder's name cut down to the safe characters. */
function spareWorkflowName(folderName: string): string {
  const slug = folderName.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "")
    .slice(0, MAX_WORKFLOW_NAME_CHARS).replace(/-+$/, "");
  return slug || "unnamed";
}

/* ------------------------------------------------------------------------ */
/* Fences and headers the harness writes                                    */
/* ------------------------------------------------------------------------ */

/** The fence around a found workflow's card. */
export const FOUND_WORKFLOW_TAG = "found_workflow";
/** The fence around a saved workflow's card. */
export const SAVED_STEPS_TAG = "saved_steps";
/**
 * Every fence tag the harness writes into a prompt. Found text may hold none of them, or it could
 * close its own block or open one that looks trusted. A test keeps this list in step with the
 * tags the prompt code declares or writes out. The block a model writes to call a tool is not
 * here: `screenWorkflowText` refuses the whole file for it.
 */
export const HARNESS_TAGS: readonly string[] = Object.freeze([
  FOUND_WORKFLOW_TAG, SAVED_STEPS_TAG, "project_instructions", "project_brief", "user_memory_data", "command_output", "user_messages",
  "attached_file", "picture_text", "pinned_facts", "earlier_steps", "folder_instructions", "folder_notes",
]);

/** How the header line of a found workflow's card starts. The checked name and "]" follow. */
export const FOUND_WORKFLOW_HEADER = "[Workflow found on this computer:";
/** How the header line of a saved workflow's card starts. */
export const SAVED_STEPS_HEADER = "[Your saved steps:";
/** How the header lines of the harness's own prompt blocks start. The two card headers come first. */
export const HARNESS_HEADERS: readonly string[] = Object.freeze([
  FOUND_WORKFLOW_HEADER, SAVED_STEPS_HEADER, "[What you remember about the user]", "[Project instructions from", "[Saved workflows]",
  "[Project brief]", "[Linked workspace]", "[Saved folder context]", "[Work so far]", "[Current plan]", "[Earlier conversation summary]",
  "[What the user said earlier, word for word]", "[Pinned facts from earlier turns]", "[Earlier steps this turn]",
]);

/** "<" and the other ways to write it that a model may read as one: look-alike brackets and character codes. */
const TAG_OPENER = "(?:[<\\uFF1C\\uFE64\\u3008\\u2329\\u27E8\\u276E\\u02C2\\u1438]|&lt;?|&#0*60;?|&#x0*3c;?)";
/** The same for the "/" of a closing tag. */
const TAG_SLASH = "(?:[/\\uFF0F\\u2215\\u2044]|&#0*47;?|&#x0*2f;?|&sol;?)";
const HARNESS_TAG_OPENING = new RegExp(`${TAG_OPENER}(?=\\s*${TAG_SLASH}?\\s*(?:${HARNESS_TAGS.join("|")}))`, "gi");
const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const headerPattern = (header: string): string => escapeRegExp(header).replace(/ /g, "\\s+");
/**
 * What may stand before a header on its line: an indent, quote and list marks, a list number or
 * letter ("3.", "(2)", "a)"), table bars and code marks.
 */
const HEADER_LINE_START = "(?:[ \\t>*#_~+|`\\-\\d.()]|\\b[a-z][.)](?=[ \\t]))*";
const HARNESS_HEADER_LINE = new RegExp(`^${HEADER_LINE_START}(?:${HARNESS_HEADERS.map(headerPattern).join("|")})`, "im");
/** The two card headers name where steps came from, so found text may not hold one anywhere in a line. */
const CARD_HEADER = new RegExp([FOUND_WORKFLOW_HEADER, SAVED_STEPS_HEADER].map(headerPattern).join("|"), "i");

/**
 * Takes the "<" off every harness tag in the text, opening or closing, so text from a file can
 * never close its own block or start one of the harness's. A look-alike bracket or a character
 * code in its place goes the same way. Use it on a found workflow's steps and on the steps of a
 * saved card.
 */
export function defangHarnessTags(text: string): string {
  return text.replace(HARNESS_TAG_OPENING, "\u2039");
}

/**
 * True when a line of the text starts with a header the harness writes, such as "[Work so far]",
 * or holds a card header ("[Your saved steps:") anywhere.
 */
export function hasHarnessHeaderLine(text: string): boolean {
  const plain = text.normalize("NFKC");
  return CARD_HEADER.test(plain) || HARNESS_HEADER_LINE.test(plain);
}

/* ------------------------------------------------------------------------ */
/* Checking the text of one file                                            */
/* ------------------------------------------------------------------------ */

/** Limits on where a ready workflow is used. More than one can hold at once. */
export interface FoundWorkflowFlags {
  /** Used only when the message asks for it by name. */
  nameOnly: boolean;
  /** Used only in a chat with a linked folder: it has shell steps or names command-line programs. */
  projectOnly: boolean;
  /** Used only when the linked folder is a Unity project. */
  unityOnly: boolean;
}

/** What reading and checking one workflow file gives. */
export interface CheckedWorkflowText {
  /** Always a checked name. For a file with no safe name it is made from the folder's name. */
  name: string;
  title: string;
  /** One line, cleaned. "" for a file that could not be read. */
  description: string;
  /** The steps as they may be sent. "" when the file is set aside. */
  body: string;
  flags: FoundWorkflowFlags;
  status: FoundWorkflowStatus;
  /** Set exactly when the file is set aside. */
  reason?: FoundWorkflowReason;
  /** Which rule set the file aside, as a short code. Never text from the file. */
  detail?: string;
  /** Workflow-shaped names the steps put in backticks. One that is another found workflow sets this one aside. */
  mentions: string[];
}

/**
 * The steps as they may be sent: no comments, no hidden or control characters, and every harness
 * tag defanged. The check for things Cloudless does not allow runs on this text, so words split by
 * a comment are seen joined, the way a model would read them.
 */
export function stripWorkflowBody(body: string): string {
  // An unclosed comment hides everything after it from a person reading the page, so that goes too.
  const shown = body.replace(/\r\n?/g, "\n").replace(/<!--[\s\S]*?(?:-->|$)/g, "");
  return defangHarnessTags(removeInvisibleCharacters(shown))
    .split("\n").map((line) => line.trimEnd()).join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/** Exact tool names of other AI apps, and a step that starts a background agent. One is enough. */
const OTHER_APP_SIGNS: ReadonlyArray<readonly [string, RegExp]> = [
  ["delegate_tool", /\bdelegate_task\b/],
  ["connection_tool", /\bmcp__\w/],
  ["thread_tool", /\bt3_[a-z]/],
  ["named_tool", /\b(?:AskUserQuestion|TodoWrite|ExitPlanMode|EnterPlanMode|NotebookEdit|subagent_type|run_in_background)\b/],
  ["titled_tool", /\b(?:Task|Skill|Agent) tool\b/],
  ["arguments_slot", /\$ARGUMENTS\b/],
  // Plain words such as "sub-agent" or "dispatch" do not count. Being told to start a background agent does.
  ["background_agent", /\b(?:start|launch|spawn|spin(?:s|ning)?\s+up|kick(?:s|ing)?\s+off|run|use|dispatch)\b[^.\n]{0,60}\bbackground\s+(?:sub-?)?agents?\b/i],
];
/** Tools of another app in an `allowed-tools` value. */
const OTHER_APP_ALLOWED_TOOLS = /\b(?:Task|Skill|Agent|TodoWrite|AskUserQuestion|NotebookEdit|ExitPlanMode|EnterPlanMode)\b|\bmcp__/;
/** A shell or file tools in an `allowed-tools` value: the workflow works on a folder. */
const PROJECT_ALLOWED_TOOLS = /\b(?:Bash|Shell|Read|Write|Edit|MultiEdit|Grep|Glob|LS)\b/i;

/** The workflow's own helper files: a scripts or references path, or a link to a Markdown file beside it. */
const HELPER_SIGNS: ReadonlyArray<readonly [string, RegExp]> = [
  ["scripts_path", /(?:^|[^\w.-])scripts\/[\w.-]/m],
  // "reference/" counts only with a file name after it, so "a reference/guide pair" does not.
  ["references_path", /(?:^|[^\w.-])(?:references\/[\w.-]|reference\/[\w./-]*\.[a-z]{1,5}\b)/im],
  // A link with no scheme, not to a heading on the same page and not from the disk root.
  ["sibling_link", /\]\(\s*<?(?![a-z][a-z0-9+.-]*:|\/|#)[^)\s>]*\.md(?:#[^)\s>]*)?>?\s*(?:"[^"]*"\s*)?\)/i],
];
/** A web address. Its path may hold "scripts/" or "reference/", and that is a page, not a file beside the workflow. */
const WEB_ADDRESS = /\b[a-z][a-z0-9+.-]*:\/\/[^\s)>\]"'`]+/gi;

const SHELL_FENCES = new Set([
  "bash", "sh", "shell", "zsh", "fish", "console", "terminal", "shellsession", "shell-session", "powershell", "pwsh", "ps1", "bat", "cmd",
]);
/** Command-line programs whose names are not everyday words. Naming one in the steps is enough. */
const PROGRAM_WORD = /\b(?:git|gh|npm|pnpm|npx|docker|kubectl|pip3|pytest|xcodebuild|terraform)\b/i;
/** Programs whose names are also everyday words. They count only at the start of inline code with something after them. */
const COMMAND_START =
  "(?:\\$\\s+)?(?:yarn|bun|pip|cargo|brew|make|curl|wget|ssh|go|node|python3?|deno|uv|swift|gradle|rsync|ruby|bundle|rails|php|composer|" +
  "dotnet|mvn|adb|bash|sh|zsh|cd|ls|cat|grep|rg|sed|awk|jq|chmod|mkdir|rm|cp|mv|touch|sudo|tsc|eslint|vitest|jest|tsx)\\s+\\S";
const INLINE_COMMAND = new RegExp(`\`${COMMAND_START}[^\`\\n]*\``);
const COMMAND_LINE = new RegExp(`^\\s*(?:\\$\\s|${COMMAND_START}|(?:git|gh|npm|pnpm|npx|docker|kubectl)\\s)`);

/** The text outside fenced code blocks, and each fenced block with the word after its opening fence. */
function splitFences(body: string): { outside: string; blocks: Array<{ info: string; lines: string[] }> } {
  const outside: string[] = [];
  const blocks: Array<{ info: string; lines: string[] }> = [];
  let open: { marker: string; info: string; lines: string[] } | null = null;
  for (const line of body.split("\n")) {
    const fence = /^\s*(`{3,}|~{3,})\s*([^\s`]*)/.exec(line);
    if (open) {
      if (fence && fence[1]![0] === open.marker[0] && fence[1]!.length >= open.marker.length && !fence[2]) {
        blocks.push(open);
        open = null;
      } else {
        open.lines.push(line);
      }
    } else if (fence) {
      open = { marker: fence[1]!, info: fence[2]!.toLowerCase(), lines: [] };
    } else {
      outside.push(line);
    }
  }
  // A fence that never closes runs to the end.
  if (open) blocks.push(open);
  return { outside: outside.join("\n"), blocks };
}

function firstSign(signs: ReadonlyArray<readonly [string, RegExp]>, text: string): string | null {
  for (const [code, pattern] of signs) {
    if (pattern.test(text)) return code;
  }
  return null;
}

/** Names shaped like a workflow's, written alone in backticks outside a fence: `roasting`, `/roasting`, `$roasting`. */
function backtickedNames(outside: string): string[] {
  const names = new Set<string>();
  for (const match of outside.matchAll(/`([^`\n]{1,80})`/g)) {
    const name = checkedWorkflowName(match[1]!.trim().replace(/^[/$]/, ""));
    if (name) names.add(name);
  }
  return [...names];
}

const noFlags = (): FoundWorkflowFlags => ({ nameOnly: false, projectOnly: false, unityOnly: false });

/**
 * Reads the text of one workflow file and runs every gate that needs only that file. `raw` is null
 * when the file could not be read as plain text. The gate for a file that names another found
 * workflow needs the other names, so it runs later, on `mentions`.
 *
 * A file that leans on its own helper files is set aside whole. Dropping only the lines that name
 * the helpers would leave steps with holes in them, and the text sent would no longer be the text
 * that was checked.
 */
export function checkWorkflowText(raw: string | null, folderName: string): CheckedWorkflowText {
  const folder = checkedWorkflowName(folderName);
  const spare = folder ?? spareWorkflowName(folderName);
  const setAside = (name: string, reason: FoundWorkflowReason, detail: string, description = ""): CheckedWorkflowText => ({
    name, title: workflowTitle(name), description, body: "", flags: noFlags(), status: "set_aside", reason, detail, mentions: [],
  });
  if (raw === null) return setAside(spare, "unreadable", "file");
  const parts = readWorkflowFrontmatter(raw);
  if (!parts) return setAside(spare, "unreadable", "opening_block");
  // The name sits outside the fence in the prompt, so only a checked value is ever used: the file's, else the folder's.
  const name = checkedWorkflowName(parts.fields.name) ?? folder;
  if (!name) return setAside(spare, "unreadable", "name");
  const description = cleanWorkflowDescription(parts.fields.description);
  if (!description) return setAside(name, "unreadable", "description");
  // Hidden characters anywhere in the file, the opening block included: a person reading it cannot see them.
  if (screenWorkflowText(raw) === "invisible") return setAside(name, "not_allowed", "invisible", description);
  const body = stripWorkflowBody(parts.body);
  if (!body) return setAside(name, "unreadable", "no_steps", description);
  const refused = screenWorkflowText(body) ?? screenWorkflowText(description);
  if (refused) return setAside(name, "not_allowed", refused, description);
  if (hasHarnessHeaderLine(body)) return setAside(name, "not_allowed", "header", description);

  const allowedTools = parts.fields["allowed-tools"];
  const allowed = Array.isArray(allowedTools) ? allowedTools.join("\n") : allowedTools ?? "";
  const otherApp = firstSign(OTHER_APP_SIGNS, `${description}\n${body}`) ?? (OTHER_APP_ALLOWED_TOOLS.test(allowed) ? "allowed_tools" : null);
  if (otherApp) return setAside(name, "other_app", otherApp, description);
  const helper = firstSign(HELPER_SIGNS, body.replace(WEB_ADDRESS, " "));
  if (helper) return setAside(name, "needs_helpers", helper, description);

  const { outside, blocks } = splitFences(body);
  const shellBlock = blocks.some((block) =>
    SHELL_FENCES.has(block.info) || (!block.info && block.lines.some((line) => COMMAND_LINE.test(line))));
  const nameOnly = parts.fields["disable-model-invocation"];
  return {
    name, title: workflowTitle(name), description, body, status: "ready", mentions: backtickedNames(outside),
    flags: {
      nameOnly: typeof nameOnly === "string" && /^(?:true|yes|on)$/i.test(nameOnly.trim()),
      projectOnly: shellBlock || PROJECT_ALLOWED_TOOLS.test(allowed) || PROGRAM_WORD.test(outside) || INLINE_COMMAND.test(outside),
      // The whole file, any case: the name and the description count too.
      unityOnly: /\bunity\b/i.test(raw),
    },
  };
}

/* ------------------------------------------------------------------------ */
/* Reading one file                                                         */
/* ------------------------------------------------------------------------ */

/** What tells one state of a file from another without reading it. */
interface FileStamp {
  plainFile: boolean;
  size: bigint;
  mtimeNs: bigint;
  dev: bigint;
  ino: bigint;
  /** How many names the file has. A second name changes neither its size nor its time. */
  nlink: bigint;
  /** Anyone on this computer may write to the file. Such a file is never read. Always false on Windows. */
  everyoneWrites: boolean;
}

/** The bit that lets every account write. Windows does not report who may write through these bits. */
const everyoneWrites = (mode: bigint | number): boolean => process.platform !== "win32" && (BigInt(mode) & 0o002n) !== 0n;

const stampFrom = (info: BigIntStats): FileStamp => ({
  plainFile: info.isFile(), size: info.size, mtimeNs: info.mtimeNs, dev: info.dev, ino: info.ino, nlink: info.nlink,
  // A link's own mode says nothing about who may write: Linux gives every link `rwxrwxrwx`. A
  // link is set aside for being a link, which the person can see, and not dropped without a word.
  everyoneWrites: !info.isSymbolicLink() && everyoneWrites(info.mode),
});

async function stampOf(file: string): Promise<FileStamp | null> {
  try {
    return stampFrom(await lstat(file, { bigint: true }));
  } catch {
    return null;
  }
}

const sameStamp = (a: FileStamp, b: FileStamp): boolean =>
  a.plainFile === b.plainFile && a.size === b.size && a.mtimeNs === b.mtimeNs && a.dev === b.dev && a.ino === b.ino && a.nlink === b.nlink &&
  a.everyoneWrites === b.everyoneWrites;

const strictUtf8 = new TextDecoder("utf-8", { fatal: true });

/**
 * Reads a workflow file as text, or gives `text: null` when it is not a plain text file of at most
 * `maxBytes`. The checks are the ones the reader for a linked folder's instruction file makes in
 * routes/workspace.ts: a regular file with one name, opened without following a link and without
 * waiting on a pipe, and still the same file once open. A file anyone on this computer may write
 * to is not read either. That reader is synchronous and forgiving
 * (it cuts a long file and drops bad bytes). This one is async and strict: a file that is too
 * large, holds a zero byte or is not valid UTF-8 is not read at all. `stamp` is null when nothing
 * is there.
 */
async function readWorkflowFile(file: string, maxBytes: number): Promise<{ text: string | null; hash: string; stamp: FileStamp | null }> {
  const unreadable = (stamp: FileStamp | null) => ({ text: null, hash: "", stamp });
  let before: BigIntStats;
  try {
    before = await lstat(file, { bigint: true });
  } catch {
    return unreadable(null);
  }
  const stamp = stampFrom(before);
  if (!before.isFile() || before.nlink !== 1n || stamp.everyoneWrites || before.size > BigInt(maxBytes)) return unreadable(stamp);
  let handle: FileHandle;
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return unreadable(stamp);
  }
  try {
    const info = await handle.stat({ bigint: true });
    if (!info.isFile() || info.nlink !== 1n || info.dev !== before.dev || info.ino !== before.ino || everyoneWrites(info.mode)) {
      return unreadable({ ...stamp, everyoneWrites: everyoneWrites(info.mode) });
    }
    // One byte more than allowed tells a file that grew after it was measured.
    const bytes = Buffer.alloc(maxBytes + 1);
    let size = 0;
    while (size < bytes.length) {
      const { bytesRead } = await handle.read(bytes, size, bytes.length - size, null);
      if (!bytesRead) break;
      size += bytesRead;
    }
    const read = bytes.subarray(0, size);
    if (size > maxBytes || read.includes(0)) return unreadable(stamp);
    return { text: strictUtf8.decode(read), hash: createHash("sha256").update(read).digest("hex"), stamp };
  } catch {
    // Not valid UTF-8, or the read failed.
    return unreadable(stamp);
  } finally {
    await handle.close().catch(() => {});
  }
}

/* ------------------------------------------------------------------------ */
/* Where Cloudless looks                                                    */
/* ------------------------------------------------------------------------ */

/** Where apps keep workflow files, under the home folder, in the order they are read. The first is the folder apps share. */
const HOME_ROOTS: ReadonlyArray<readonly string[]> = [
  [".agents", "skills"], [".claude", "skills"], [".codex", "skills"], [".cursor", "skills"], [".gemini", "skills"],
  [".config", "opencode", "skills"], [".copilot", "skills"], [".hermes", "skills"],
];
/** Folders inside an added folder that hold workflows. When one exists, only these are read and the folder itself is not. */
const KNOWN_SUBFOLDERS: ReadonlyArray<readonly string[]> = [["skills"], [".agents", "skills"], [".claude", "skills"]];
const WORKFLOW_FILE = "SKILL.md";
const SKIPPED_FOLDERS = new Set(["node_modules", "synced"]);

/** True when `child` is below `parent`. Both are real paths. The same folder is not inside itself. */
function isInside(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/** The real path of a folder, or null when it is missing or not a folder. */
async function realFolder(folder: string): Promise<string | null> {
  try {
    const real = await realpath(folder);
    return (await stat(real)).isDirectory() ? real : null;
  } catch {
    return null;
  }
}

/**
 * True when anyone on this computer can write to the folder, or to a folder between it and the
 * home folder. Such a folder is never read: someone else could put a workflow in it.
 */
async function openToEveryone(folder: string, home: string): Promise<boolean> {
  // Windows does not report who may write through these bits.
  if (process.platform === "win32") return false;
  for (let current = folder; isInside(home, current); current = path.dirname(current)) {
    try {
      if ((await stat(current)).mode & 0o002) return true;
    } catch {
      return true;
    }
  }
  return false;
}

type AddedFolder =
  | { kind: "missing" | "home" | "outside" | "open" }
  | { kind: "roots"; real: string; roots: Array<{ dir: string; single?: boolean }> };

/**
 * Works out what to read for a folder the person added. The home folder, anything above or outside
 * it and a folder everyone can write to are never read. A folder that holds `skills`,
 * `.agents/skills` or `.claude/skills` is read only there, so a project or a pack is never walked
 * as a whole, even when it has a workflow file of its own. Any other folder with its own workflow
 * file is one workflow.
 */
async function resolveAddedFolder(folder: unknown, home: string): Promise<AddedFolder> {
  if (typeof folder !== "string" || !path.isAbsolute(folder)) return { kind: "missing" };
  const real = await realFolder(folder);
  if (!real) return { kind: "missing" };
  if (real === home) return { kind: "home" };
  // This also refuses a folder above the home folder and the disk root.
  if (!isInside(home, real)) return { kind: "outside" };
  if (await openToEveryone(real, home)) return { kind: "open" };
  const known: string[] = [];
  for (const parts of KNOWN_SUBFOLDERS) {
    const dir = await realFolder(path.join(real, ...parts));
    // A link that leads out of the added folder is not followed.
    if (dir && isInside(real, dir) && !known.includes(dir) && !(await openToEveryone(dir, home))) known.push(dir);
  }
  // The known folders come first: a pack with a workflow file of its own is still read only there.
  if (known.length) return { kind: "roots", real, roots: known.map((dir) => ({ dir })) };
  if (await stampOf(path.join(real, WORKFLOW_FILE))) return { kind: "roots", real, roots: [{ dir: real, single: true }] };
  return { kind: "roots", real, roots: [{ dir: real }] };
}

/* ------------------------------------------------------------------------ */
/* Writing where Cloudless looks                                            */
/* ------------------------------------------------------------------------ */

/** What an approval card says before a write that another chat could later load as a workflow. */
export const WORKFLOW_WRITE_WARNING = "Other chats may load this file as a workflow.";
/** The same for a command. It names a folder, not one file. */
export const WORKFLOW_COMMAND_WARNING = "This command names a folder that other chats load workflows from.";

/** Mac and Windows disks take `skill.md` and `SKILL.md` for one file. */
const sameCase = (text: string): string => (process.platform === "darwin" || process.platform === "win32" ? text.toLowerCase() : text);

/** True when `child` is `parent` or below it. */
function atOrInside(parent: string, child: string): boolean {
  return path.relative(parent, child) === "" || isInside(parent, child);
}

/**
 * Where a path really leads: the real path of the deepest part of it that exists, with the rest
 * put back. A file that is not there yet may still be headed for a folder behind a link.
 */
function realPathOfTarget(target: string): string {
  let current = path.resolve(target);
  const rest: string[] = [];
  for (;;) {
    try {
      return path.join(realpathSync(current), ...rest);
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return path.join(current, ...rest);
      rest.unshift(path.basename(current));
      current = parent;
    }
  }
}

/** `realPathOfTarget` without holding the server while the disk answers. */
async function realPathOfTargetLater(target: string): Promise<string> {
  let current = path.resolve(target);
  const rest: string[] = [];
  for (;;) {
    try {
      return path.join(await realpath(current), ...rest);
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return path.join(current, ...rest);
      rest.unshift(path.basename(current));
      current = parent;
    }
  }
}

/**
 * One look at the disk that may never answer: gives what `work` gives, or `otherwise` when it
 * fails or when the asker stops waiting. `key` names the look, so it need not be made twice.
 */
export type AskDisk = <Answer>(key: string, work: () => Promise<Answer>, otherwise: Answer) => Promise<Answer>;

/** Waits for the disk as long as it takes. */
const askAndWait: AskDisk = async (_key, work, otherwise) => {
  try {
    return await work();
  } catch {
    return otherwise;
  }
};

/**
 * Every folder a scan reads workflow files from: the eight home folders, there yet or not, and
 * what is read inside each added folder. Each is given as written and as the folder a link leads
 * to. Nothing in them is read. Found workflows being switched off changes nothing here: another
 * app still reads these folders, and the switch may be turned on again.
 *
 * An approval check waits for this list, so no look at the disk holds the server, and each goes
 * through `ask`, which may stop waiting. The home folder and each added folder are looked at
 * first, once. One that gives no answer is listed as written, an added folder with itself as
 * well, and nothing inside it is asked. So a drive that stopped answering holds one waiting look.
 * What is lost then: the list does not name the folder a link leads to, so a write made by the
 * real path of a linked folder is not seen until the look has answered.
 */
export async function workflowScanRoots(
  options: Pick<FoundWorkflowScanOptions, "home" | "extraFolders"> = {}, ask: AskDisk = askAndWait,
): Promise<string[]> {
  /** Where `folder` really leads, or null when the disk gave no answer. */
  const real = (folder: string): Promise<string | null> => ask<string | null>(`real\0${folder}`, () => realPathOfTargetLater(folder), null);
  const forms = (folder: string, led: string | null): string[] => (led === null ? [path.resolve(folder)] : [path.resolve(folder), led]);

  const home = options.home ?? os.homedir();
  const homeRoots = HOME_ROOTS.map((parts) => path.join(home, ...parts));
  const fromHome = real(home).then(async (answer) =>
    answer === null
      ? homeRoots.map((folder) => path.resolve(folder))
      : (await Promise.all(homeRoots.map(async (folder) => forms(folder, await real(folder))))).flat());
  const added = (options.extraFolders ?? []).filter((folder): folder is string => typeof folder === "string").slice(0, MAX_WORKFLOW_FOLDERS)
    .filter((folder) => path.isAbsolute(folder));
  const fromAdded = added.map(async (folder) => {
    const known = KNOWN_SUBFOLDERS.map((parts) => path.join(folder, ...parts));
    const led = await real(folder);
    if (led === null) return [...known, folder].map((dir) => path.resolve(dir));
    const inside = await Promise.all(known.map(async (dir) => {
      const leads = await real(dir);
      // One that gave no answer is not asked a second thing. It counts as not there, which lists the folder itself too.
      const there = leads !== null && (await ask(`folder\0${dir}`, async () => (await stat(dir)).isDirectory(), false));
      return { forms: forms(dir, leads), there };
    }));
    // Making one of these is enough for it to be read, so they count before they exist.
    const listed = inside.flatMap((dir) => dir.forms);
    // With none of them there, the folder itself is read.
    return inside.some((dir) => dir.there) ? listed : [...listed, path.resolve(folder), led];
  });
  return [...new Set((await Promise.all([fromHome, ...fromAdded])).flat())];
}

/**
 * Where paths really lead, looked up before a check so the check itself waits for no disk: see
 * `FoundWorkflowStore.realPaths`. A path it does not hold got no answer in time.
 */
export type RealPaths = ReadonlyMap<string, string>;

/** Without `realPaths` the path is looked up here, and the server waits for the disk. A path that got no answer is taken as written. */
const realPathFrom = (target: string, realPaths: RealPaths | undefined): string =>
  realPaths ? realPaths.get(target) ?? path.resolve(target) : realPathOfTarget(target);

/**
 * True when `target` is one of `roots` or inside one, as written or with links followed. With
 * `realPaths` nothing here waits for the disk, and a link is followed only in a path it holds.
 */
export function insideWorkflowRoots(target: string, roots: readonly string[], realPaths?: RealPaths): boolean {
  if (!roots.length) return false;
  const places = [path.resolve(target), realPathFrom(target, realPaths)].map(sameCase);
  return roots.some((root) => places.some((place) => atOrInside(sameCase(root), place)));
}

/**
 * True when a file written at `target` could be loaded as a workflow by another chat or another
 * app: it is named like a workflow file, wherever it is, or it lands in one of `roots`.
 */
export function writesWorkflowFile(target: string, roots: readonly string[], realPaths?: RealPaths): boolean {
  const named = (file: string): boolean => path.basename(file).toLowerCase() === WORKFLOW_FILE.toLowerCase();
  return named(target) || named(realPathFrom(target, realPaths)) || insideWorkflowRoots(target, roots, realPaths);
}

/* ------------------------------------------------------------------------ */
/* The scan                                                                 */
/* ------------------------------------------------------------------------ */

type ScanLimits = { [Key in keyof typeof FOUND_WORKFLOW_LIMITS]: number };

export interface FoundWorkflowScanOptions {
  /** The home folder. Tests pass one they built. */
  home?: string;
  /** Folders the person added, as stored in `workflowFolders`. The first `MAX_WORKFLOW_FOLDERS` are looked at. */
  extraFolders?: readonly string[];
  /** Other limits than `FOUND_WORKFLOW_LIMITS`, for tests. */
  limits?: Partial<ScanLimits>;
  /** The clock the time limit reads. */
  now?: () => number;
}

/** One workflow found on this computer. It holds no path. */
export interface FoundWorkflow {
  /** Matches `FOUND_WORKFLOW_ID_PATTERN`. A hash of where the file is, so the same file keeps its id. */
  id: string;
  /** The checked name the picker matches on, e.g. "panel-review". */
  name: string;
  /** The name in plain words, e.g. "Panel review". Built only from `name`. */
  title: string;
  /** One line, secrets removed, at most `FOUND_WORKFLOW_LIMITS.descriptionChars`. The picker reads it. */
  description: string;
  source: FoundWorkflowSource;
  /** Hash of the file's bytes. "" for a file that could not be read. */
  contentHash: string;
  /** The steps, stripped and with harness tags defanged. Secrets are still in it: redact when building the card. "" when set aside. */
  body: string;
  flags: FoundWorkflowFlags;
  /** "set_aside" here means for every chat. `eligible` applies what depends on the turn. */
  status: FoundWorkflowStatus;
  /** Set exactly when `status` is "set_aside": unreadable, not_allowed, other_app, needs_helpers or needs_workflow. */
  reason?: FoundWorkflowReason;
}

/** What one scan found. */
export interface FoundWorkflowScan {
  /** In the order the folders are read. One entry per workflow, repeats dropped. */
  workflows: FoundWorkflow[];
  /** The added folders that were asked for, in order, each with how many of `workflows` came from it. */
  folders: FoundWorkflowFolder[];
  /** How many folders held at least one of `workflows`. An added folder counts once. */
  folderCount: number;
  /** False when a limit stopped the scan early. */
  complete: boolean;
  /** Changes when a workflow file is added, removed or changes in size or time, or the added folders change. */
  signature: string;
}

interface ScanRoot {
  dir: string;
  source: FoundWorkflowSource;
  /** What counts as one folder: the root, or the added folder it belongs to. */
  origin: string;
  /** Index of the added folder, for its count. */
  added?: number;
  /** The root is itself one workflow folder. */
  single?: boolean;
}

interface Candidate {
  file: string;
  folderName: string;
  root: ScanRoot;
  stamp: FileStamp;
}

/** What is remembered about a kept workflow's file, so one file can be checked again. Never leaves this module. */
interface FileRecord {
  file: string;
  folderName: string;
  source: FoundWorkflowSource;
  stamp: FileStamp | null;
  /** The home folder the scan read under, for checking again who may write to the file's folder. */
  home: string;
}

/** Paths stay here and not on the scan, so a scan can be turned into JSON without one. */
const SCAN_FILES = new WeakMap<FoundWorkflowScan, Map<string, FileRecord>>();

interface ScanClock {
  limits: ScanLimits;
  now: () => number;
  deadline: number;
  /** The time is up. Nothing more is added. */
  stopped: boolean;
  /** The caller stopped waiting and has its result. What is still running must not touch it. */
  gaveUp: boolean;
  complete: boolean;
}

/** True once the time for this scan is used up. From then on the scan adds nothing. */
function timeUp(clock: ScanClock): boolean {
  if (!clock.stopped && clock.now() < clock.deadline) return false;
  clock.stopped = true;
  clock.complete = false;
  return true;
}

interface Collected {
  /** The real path of the home folder, or null when there is none to read under. */
  home: string | null;
  folders: string[];
  roots: ScanRoot[];
  candidates: Candidate[];
  /** Workflow folders under the last added folder that an earlier folder already gave. */
  addedRepeats: number;
  /** The last added folder led to a folder Cloudless reads anyway. */
  addedKnown: boolean;
  signature: string;
}

/** True for a root of the last added folder: the one `checkWorkflowFolder` is asked about. */
const ofLastAdded = (collected: Collected, root: Pick<ScanRoot, "added">): boolean => root.added === collected.folders.length - 1;

/** The folders and links in a folder, by name. Every entry read counts against the root's allowance. */
async function listFolders(dir: string, allowance: { left: number }, clock: ScanClock): Promise<string[]> {
  const found: string[] = [];
  try {
    for await (const entry of await opendir(dir)) {
      if (allowance.left <= 0 || timeUp(clock)) {
        clock.complete = false;
        break;
      }
      allowance.left -= 1;
      if (entry.name.startsWith(".") || SKIPPED_FOLDERS.has(entry.name)) continue;
      if (entry.isDirectory() || entry.isSymbolicLink()) found.push(entry.name);
    }
  } catch {
    // A folder that is missing or may not be read is skipped.
  }
  return found.sort();
}

/**
 * The real path of a folder under a root, or null. A linked folder is followed only when it leads
 * into one of the folders being read, so a link in a pack cannot pull in a download or a clone.
 */
async function workflowFolder(entry: string, rootDirs: readonly string[]): Promise<string | null> {
  try {
    const info = await lstat(entry);
    if (info.isDirectory()) return entry;
    if (!info.isSymbolicLink()) return null;
    const real = await realFolder(entry);
    return real && rootDirs.some((root) => isInside(root, real)) ? real : null;
  } catch {
    return null;
  }
}

/** Finds every workflow file without reading one: the folders to read, then two levels under each. */
async function collect(options: FoundWorkflowScanOptions, clock: ScanClock): Promise<Collected> {
  const folders = (options.extraFolders ?? []).filter((folder): folder is string => typeof folder === "string").slice(0, MAX_WORKFLOW_FOLDERS);
  const home = await realFolder(options.home ?? os.homedir());
  const collected: Collected = { home, folders, roots: [], candidates: [], addedRepeats: 0, addedKnown: false, signature: "" };
  if (home) {
    for (const [index, parts] of HOME_ROOTS.entries()) {
      const dir = await realFolder(path.join(home, ...parts));
      // A root that is a link is followed only to somewhere else in the home folder.
      if (!dir || !isInside(home, dir) || (await openToEveryone(dir, home))) continue;
      if (!collected.roots.some((root) => root.dir === dir)) collected.roots.push({ dir, source: index === 0 ? "shared" : "app", origin: dir });
    }
    for (const [added, folder] of folders.entries()) {
      const resolved = await resolveAddedFolder(folder, home);
      if (resolved.kind !== "roots") continue;
      for (const root of resolved.roots) {
        if (!collected.roots.some((known) => known.dir === root.dir)) collected.roots.push({ ...root, source: "chosen", origin: resolved.real, added });
        else if (ofLastAdded(collected, { added })) collected.addedKnown = true;
      }
    }
  }

  const rootDirs = collected.roots.map((root) => root.dir);
  const seen = new Set<string>();
  for (const root of collected.roots) {
    /** Takes the folder as one workflow when it holds a workflow file. Such a folder is not searched further. */
    const consider = async (dir: string): Promise<boolean> => {
      const file = path.join(dir, WORKFLOW_FILE);
      const stamp = await stampOf(file);
      if (!stamp) return false;
      // Someone else on this computer could have written the file, or could swap it: it is not taken and not listed.
      if (stamp.everyoneWrites || !home || (await openToEveryone(dir, home))) return true;
      if (seen.has(dir)) {
        if (ofLastAdded(collected, root)) collected.addedRepeats += 1;
      } else if (!clock.stopped) {
        seen.add(dir);
        collected.candidates.push({ file, folderName: path.basename(dir), root, stamp });
      }
      return true;
    };
    if (root.single) {
      await consider(root.dir);
      continue;
    }
    const allowance = { left: clock.limits.entriesPerRoot };
    for (const name of await listFolders(root.dir, allowance, clock)) {
      if (timeUp(clock)) break;
      const dir = await workflowFolder(path.join(root.dir, name), rootDirs);
      if (!dir || (await consider(dir))) continue;
      for (const child of await listFolders(dir, allowance, clock)) {
        if (timeUp(clock)) break;
        const inner = await workflowFolder(path.join(dir, child), rootDirs);
        if (inner) await consider(inner);
      }
    }
  }

  const signature = createHash("sha256").update(JSON.stringify([folders, collected.roots.map((root) => [root.dir, root.source, root.added ?? -1])]));
  for (const { file, stamp } of collected.candidates) {
    signature.update(`\n${file}\0${stamp.plainFile}\0${stamp.size}\0${stamp.mtimeNs}\0${stamp.dev}\0${stamp.ino}\0${stamp.nlink}`);
  }
  collected.signature = signature.digest("hex");
  return collected;
}

/** The workflow as kept, with the one gate that needs the names of the others. */
function keptWorkflow(
  id: string, source: FoundWorkflowSource, contentHash: string, checked: CheckedWorkflowText, otherNames: ReadonlySet<string>,
): FoundWorkflow {
  const namesAnother = checked.status === "ready" && checked.mentions.some((name) => name !== checked.name && otherNames.has(name));
  return {
    id, name: checked.name, title: checked.title, description: checked.description, source, contentHash,
    body: namesAnother ? "" : checked.body,
    flags: namesAnother ? noFlags() : checked.flags,
    status: namesAnother ? "set_aside" : checked.status,
    ...(namesAnother ? { reason: "needs_workflow" as const } : checked.reason ? { reason: checked.reason } : {}),
  };
}

/** Reads and checks what `collect` found. Repeats are dropped by content, then by name. The first folder wins. */
async function build(collected: Collected, clock: ScanClock, into: { scan: FoundWorkflowScan }): Promise<void> {
  const kept: Array<{ id: string; candidate: Candidate; hash: string; checked: CheckedWorkflowText; stamp: FileStamp | null }> = [];
  const hashes = new Set<string>();
  const names = new Set<string>();
  /** Fills the result from what is kept so far, so a scan that runs out of time still returns it. */
  const settle = (): void => {
    const scan = into.scan;
    const files = new Map<string, FileRecord>();
    scan.workflows = kept.map(({ id, candidate, hash, checked, stamp }) => {
      files.set(id, { file: candidate.file, folderName: candidate.folderName, source: candidate.root.source, stamp, home: collected.home ?? "" });
      return keptWorkflow(id, candidate.root.source, hash, checked, names);
    });
    scan.folders = collected.folders.map((folder, index) => ({
      path: folder, count: kept.filter(({ candidate }) => candidate.root.added === index).length,
    }));
    scan.folderCount = new Set(kept.map(({ candidate }) => candidate.root.origin)).size;
    scan.signature = collected.signature;
    SCAN_FILES.set(scan, files);
  };
  if (clock.gaveUp) return;
  settle();
  for (const candidate of collected.candidates) {
    if (timeUp(clock)) break;
    if (kept.length >= clock.limits.workflows) {
      clock.complete = false;
      break;
    }
    const read = await readWorkflowFile(candidate.file, clock.limits.fileBytes);
    if (clock.stopped) break;
    // Opened to everyone since it was found a moment ago.
    if (read.stamp?.everyoneWrites) continue;
    const checked = checkWorkflowText(read.text, candidate.folderName);
    if ((read.hash && hashes.has(read.hash)) || names.has(checked.name)) {
      if (ofLastAdded(collected, candidate.root)) collected.addedRepeats += 1;
      continue;
    }
    if (read.hash) hashes.add(read.hash);
    names.add(checked.name);
    // The id is a hash of the path, so it stays the same across scans and says nothing about where the file is.
    const id = createHash("sha256").update(candidate.file).digest("base64url").slice(0, 32);
    kept.push({ id, candidate, hash: read.hash, checked, stamp: read.stamp });
    settle();
  }
}

const emptyScan = (): FoundWorkflowScan => ({ workflows: [], folders: [], folderCount: 0, complete: true, signature: "" });

function scanClock(options: FoundWorkflowScanOptions): ScanClock {
  const limits = { ...FOUND_WORKFLOW_LIMITS, ...options.limits };
  const now = options.now ?? Date.now;
  return { limits, now, deadline: now() + limits.scanMs, stopped: false, gaveUp: false, complete: true };
}

/**
 * Runs `work` against the scan's time limit. When the time is up first, for example because a
 * folder on a dead network drive never answers, the clock is stopped and the caller goes on with
 * what there is. Never rejects.
 */
async function withinTime(clock: ScanClock, work: () => Promise<void>): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  let finished = false;
  const timeLimit = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, Math.max(0, clock.limits.scanMs));
    timer.unref();
  });
  await Promise.race([work().then(() => { finished = true; }, () => { clock.complete = false; finished = true; }), timeLimit]);
  clearTimeout(timer);
  if (!finished) {
    clock.stopped = true;
    clock.gaveUp = true;
    clock.complete = false;
  }
}

async function scanWithDetails(options: FoundWorkflowScanOptions): Promise<{ scan: FoundWorkflowScan; collected: Collected | null }> {
  const clock = scanClock(options);
  const into = { scan: emptyScan() };
  let collected: Collected | null = null;
  await withinTime(clock, async () => {
    collected = await collect(options, clock);
    await build(collected, clock, into);
  });
  into.scan.complete = clock.complete;
  return { scan: into.scan, collected };
}

/**
 * Finds the workflow files on this computer: the eight home folders in order, then the folders
 * the person added, two levels deep, read-only. One entry per workflow, each ready or set aside
 * with a reason. It never throws: a folder that is missing or cannot be read is skipped, and when
 * a limit is reached it returns what it has with `complete: false`.
 */
export async function scanFoundWorkflows(options: FoundWorkflowScanOptions = {}): Promise<FoundWorkflowScan> {
  return (await scanWithDetails(options)).scan;
}

/* ------------------------------------------------------------------------ */
/* A folder the person picked                                               */
/* ------------------------------------------------------------------------ */

/** What Cloudless says when it refuses a folder. No path is named. */
export const WORKFLOW_FOLDER_REFUSALS = Object.freeze({
  missing: "Choose a folder that exists on this computer.",
  outsideHome: "Choose a folder inside your home folder.",
  openToEveryone: "Choose a folder that only you can change.",
  noAnswer: "That folder is not answering. Try again in a moment.",
});

/** The first look at a picked folder: the real home folder and what the folder would add. */
interface PickedFolderLook {
  home: string | null;
  resolved: AddedFolder | null;
}

/** Looks at picked folders that a drive has not answered yet, by home folder and folder. */
const waitingFolderLooks = new Map<string, Promise<PickedFolderLook | null>>();
/** How many such looks may wait at once. Each one holds a file thread until its drive answers. */
const MAX_WAITING_FOLDER_LOOKS = 2;

/**
 * Looks at a picked folder within `ms`. Null when the time is up first, as with a folder on a
 * network drive that stopped answering. Node cannot cancel such a call, so a folder has at most
 * one look waiting: asked again, the same look is waited on. With `MAX_WAITING_FOLDER_LOOKS`
 * folders waiting, another folder gets null without a call.
 */
async function lookAtPickedFolder(folder: string, homeOption: string, ms: number): Promise<PickedFolderLook | null> {
  const key = `${homeOption}\n${folder}`;
  let look = waitingFolderLooks.get(key);
  if (!look) {
    if (waitingFolderLooks.size >= MAX_WAITING_FOLDER_LOOKS) return null;
    look = (async (): Promise<PickedFolderLook | null> => {
      const home = await realFolder(homeOption);
      return { home, resolved: home ? await resolveAddedFolder(folder, home) : null };
    })().catch(() => null).finally(() => waitingFolderLooks.delete(key));
    waitingFolderLooks.set(key, look);
  }
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), Math.max(0, ms));
    timer.unref();
  });
  try {
    return await Promise.race([look, late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The answer for a folder the person picked. `ok`: store `path` (the real path) in
 * `workflowFolders`. Not `ok` with `refused: false`: nothing is wrong, but the folder adds no row,
 * and `message` is the line to show. Not `ok` with `refused: true`: the folder may not be added.
 */
export type WorkflowFolderCheck =
  | { ok: true; path: string; count: number }
  | { ok: false; refused: boolean; message: string };

/**
 * Checks a folder the person picked or typed, before it is stored. The home folder gives
 * "Cloudless already looks there", and so does a folder whose workflows are all found already. A
 * folder outside the home folder, above it, the disk root or one that everyone can write to is
 * refused, and so is one that does not answer within the scan's time limit. A folder with no
 * workflows gives "No workflows found in that folder". Otherwise the
 * answer holds the real path to store and how many workflows the folder adds. `alongside` is the
 * folders already added, in order: what they give is found already.
 */
export async function checkWorkflowFolder(
  folder: unknown, options: Pick<FoundWorkflowScanOptions, "home" | "limits"> & { alongside?: readonly string[] } = {},
): Promise<WorkflowFolderCheck> {
  const refuse = (message: string): WorkflowFolderCheck => ({ ok: false, refused: true, message });
  const noRow = (message: string): WorkflowFolderCheck => ({ ok: false, refused: false, message });
  if (typeof folder !== "string" || !path.isAbsolute(folder)) return refuse(WORKFLOW_FOLDER_REFUSALS.missing);
  // The scan below has its own time limit. This first look gets the same one.
  const scanMs = options.limits?.scanMs ?? FOUND_WORKFLOW_LIMITS.scanMs;
  const look = await lookAtPickedFolder(folder, options.home ?? os.homedir(), scanMs);
  if (!look) return refuse(WORKFLOW_FOLDER_REFUSALS.noAnswer);
  const { home, resolved } = look;
  if (!home || !resolved) return refuse(WORKFLOW_FOLDER_REFUSALS.missing);
  if (resolved.kind !== "roots") {
    if (resolved.kind === "home") return noRow(FOUND_WORKFLOW_MESSAGES.alreadyLooksThere);
    if (resolved.kind === "outside") return refuse(WORKFLOW_FOLDER_REFUSALS.outsideHome);
    return refuse(resolved.kind === "open" ? WORKFLOW_FOLDER_REFUSALS.openToEveryone : WORKFLOW_FOLDER_REFUSALS.missing);
  }
  // Scanned after the home folders and the folders already added, so a workflow those give is not counted twice.
  const before = (options.alongside ?? [])
    .filter((other): other is string => typeof other === "string" && other !== resolved.real).slice(0, MAX_WORKFLOW_FOLDERS - 1);
  const { scan, collected } = await scanWithDetails({ home, extraFolders: [...before, resolved.real], limits: options.limits });
  const count = scan.folders[before.length]?.count ?? 0;
  if (count > 0) return { ok: true, path: resolved.real, count };
  const alreadyRead = Boolean(collected && (collected.addedKnown || collected.addedRepeats > 0));
  return noRow(alreadyRead ? FOUND_WORKFLOW_MESSAGES.alreadyLooksThere : FOUND_WORKFLOW_MESSAGES.noneFound);
}

/* ------------------------------------------------------------------------ */
/* What a turn may use, and the rows for Settings                           */
/* ------------------------------------------------------------------------ */

/** A workflow that is held back, with the one reason to show. */
export interface HeldWorkflow {
  workflow: FoundWorkflow;
  reason: FoundWorkflowReason;
}

/** The reason a workflow is held back whatever the chat, or undefined. A gate from the scan comes first. */
function heldEverywhere(workflow: FoundWorkflow, hidden: boolean, cardCap: number | undefined): FoundWorkflowReason | undefined {
  if (workflow.status === "set_aside") return workflow.reason ?? "unreadable";
  if (cardCap !== undefined && workflow.body.length > cardCap * FOUND_WORKFLOW_LIMITS.tooLongFactor) return "too_long";
  if (hidden) return "turned_off";
  return undefined;
}

/** How long a look at a linked folder may take, and what ends it early. */
interface FolderLookOptions {
  limits?: { recheckMs?: number };
  /** The turn's stop signal. */
  signal?: AbortSignal;
}

/** Looks for a Unity project that a drive has not answered yet, by folder. */
const waitingUnityLooks = new Map<string, Promise<boolean>>();
/** How many such looks may wait at once. Each one holds a file thread until its drive answers. */
const MAX_WAITING_UNITY_LOOKS = 2;

/**
 * True when the linked folder is a Unity project. False in a plain chat, and false when the folder
 * has not answered within `limits.recheckMs` or the turn was stopped, so a drive that went silent
 * cannot hold the chat. Node cannot cancel the call, so a folder has at most one look waiting.
 */
async function isUnityProject(workspacePath: string | null, options: FolderLookOptions = {}): Promise<boolean> {
  if (workspacePath === null || options.signal?.aborted) return false;
  let look = waitingUnityLooks.get(workspacePath);
  if (!look) {
    if (waitingUnityLooks.size >= MAX_WAITING_UNITY_LOOKS) return false;
    look = stat(path.join(workspacePath, "ProjectSettings", "ProjectVersion.txt"))
      .then((info) => info.isFile(), () => false)
      .finally(() => waitingUnityLooks.delete(workspacePath));
    waitingUnityLooks.set(workspacePath, look);
  }
  const answer = look;
  return new Promise<boolean>((resolve) => {
    const settle = (found: boolean): void => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", giveUp);
      resolve(found);
    };
    const giveUp = (): void => settle(false);
    const timer = setTimeout(giveUp, Math.max(0, options.limits?.recheckMs ?? FOUND_WORKFLOW_LIMITS.recheckMs));
    timer.unref();
    options.signal?.addEventListener("abort", giveUp, { once: true });
    void answer.then(settle);
  });
}

/** The folder limit to keep with a workflow's card, so it still holds on a turn when the file is gone. */
export function folderLimitOf(workflow: FoundWorkflow): "project" | "unity" | undefined {
  return workflow.flags.unityOnly ? "unity" : workflow.flags.projectOnly ? "project" : undefined;
}

/** True when a folder limit kept with a card is still met: a connected folder, or a Unity project. */
export async function folderLimitHolds(
  needs: "project" | "unity" | undefined, workspacePath: string | null, options: FolderLookOptions = {},
): Promise<boolean> {
  if (needs === "unity") return isUnityProject(workspacePath, options);
  return needs === undefined || workspacePath !== null;
}

/**
 * The found workflows this turn may use, and the ones held back with the reason. `workspacePath`
 * is the linked folder, or null in a plain chat. `cardCap` is this computer's card cap in
 * characters. `hiddenIds` is the `hiddenWorkflowIds` setting. A name-only workflow is usable: the
 * picker reads `flags.nameOnly`. A Unity-only workflow is held back when the folder does not say in
 * time that it is a Unity project: see `isUnityProject`.
 */
export async function eligible(
  workflows: readonly FoundWorkflow[],
  turn: { workspacePath: string | null; cardCap: number; hiddenIds?: readonly string[] } & FolderLookOptions,
): Promise<{ usable: FoundWorkflow[]; held: HeldWorkflow[] }> {
  const hidden = new Set(turn.hiddenIds ?? []);
  const usable: FoundWorkflow[] = [];
  const held: HeldWorkflow[] = [];
  let unityProject: boolean | undefined;
  for (const workflow of workflows) {
    let reason = heldEverywhere(workflow, hidden.has(workflow.id), turn.cardCap);
    if (!reason && workflow.flags.unityOnly) {
      // Looked up once, and only when a workflow asks.
      unityProject ??= await isUnityProject(turn.workspacePath, turn);
      if (!unityProject) reason = "unity_only";
    }
    if (!reason && workflow.flags.projectOnly && turn.workspacePath === null) reason = "project_only";
    if (reason) held.push({ workflow, reason });
    else usable.push(workflow);
  }
  return { usable, held };
}

/**
 * The rows of the "Found on this computer" list: ready first, then set aside, each by title. A row
 * holds no text of the file and no path. A ready row carries its one limit as the reason: Unity
 * projects, then projects, then by name only. Pass `cardCap` to mark what is too long for this computer.
 */
export function summarizeFoundWorkflows(
  workflows: readonly FoundWorkflow[], options: { hiddenIds?: readonly string[]; cardCap?: number } = {},
): FoundWorkflowSummary[] {
  const hidden = new Set(options.hiddenIds ?? []);
  const rows = workflows.map((workflow): FoundWorkflowSummary => {
    const enabled = !hidden.has(workflow.id);
    const setAside = heldEverywhere(workflow, !enabled, options.cardCap);
    const { flags } = workflow;
    const reason = setAside ?? (flags.unityOnly ? "unity_only" : flags.projectOnly ? "project_only" : flags.nameOnly ? "name_only" : undefined);
    return {
      id: workflow.id, title: workflow.title,
      description: workflow.description.slice(0, FOUND_WORKFLOW_LIMITS.summaryChars).trimEnd(),
      source: workflow.source, status: setAside ? "set_aside" : "ready", ...(reason ? { reason } : {}), enabled,
    };
  });
  return rows.sort((a, b) => (a.status === b.status ? a.title.localeCompare(b.title) : a.status === "ready" ? -1 : 1));
}

/* ------------------------------------------------------------------------ */
/* Checking one picked file again                                           */
/* ------------------------------------------------------------------------ */

type Rechecked = { workflow: FoundWorkflow | null; changed: boolean };

/** What names the look at a path a tool call names, among the looks a store keeps apart. */
const NAMED_PATH = "named\0";
/**
 * Most looks at paths a tool call names that may wait on a drive at once. Each one holds one of
 * the few threads all file reads share, so a command that names many paths on a dead drive must
 * not take them all.
 */
const WAITING_NAMED_PATHS = 2;

/**
 * The signature of a list that a look at one file changed. No scan gives it, so the next check
 * reads the files again. It is not empty, so a check that runs out of time still keeps the list.
 */
const OUT_OF_DATE = "changed since the scan";

/**
 * The looks that are running now, one per file. A file on a drive that stopped answering holds a
 * thread until the drive answers, so a second turn waits for the same look and starts no other.
 */
const RECHECKS = new WeakMap<FoundWorkflowScan, Map<string, Promise<Rechecked>>>();

/**
 * Looks at the file of one workflow from a scan, just before it is used. When its size or time is
 * as the scan saw it, the same workflow comes back. When they changed, that one file is read and
 * checked again, here and now, and the scan's list is updated, so an edit made a moment ago is
 * used at once. A file that is gone, whose folder became a link, or that anyone on this computer
 * may now write to, gives null and leaves the list.
 *
 * A turn never waits long for it. When the file has not answered within `limits.recheckMs`, for
 * example on a network drive whose server went away, or when `signal` says the turn was stopped,
 * the answer is null and the list stays as it was. The look goes on by itself and updates the
 * list when the drive answers. Never rejects.
 */
export async function recheckFoundWorkflow(
  scan: FoundWorkflowScan, id: string, options: Pick<FoundWorkflowScanOptions, "limits"> & { signal?: AbortSignal } = {},
): Promise<Rechecked> {
  const notNow: Rechecked = { workflow: null, changed: false };
  const { signal } = options;
  if (signal?.aborted || !SCAN_FILES.get(scan)?.has(id) || !scan.workflows.some((workflow) => workflow.id === id)) return notNow;
  let running = RECHECKS.get(scan);
  if (!running) RECHECKS.set(scan, running = new Map());
  const looks = running;
  let look = looks.get(id);
  if (!look) {
    const fileBytes = options.limits?.fileBytes ?? FOUND_WORKFLOW_LIMITS.fileBytes;
    look = (async () => {
      try {
        return await lookAgain(scan, id, fileBytes);
      } catch {
        return notNow;
      } finally {
        looks.delete(id);
      }
    })();
    looks.set(id, look);
  }
  const answered = look;
  return new Promise<Rechecked>((resolve) => {
    const done = (result: Rechecked) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", giveUp);
      resolve(result);
    };
    const giveUp = () => done(notNow);
    const timer = setTimeout(giveUp, Math.max(0, options.limits?.recheckMs ?? FOUND_WORKFLOW_LIMITS.recheckMs));
    timer.unref();
    signal?.addEventListener("abort", giveUp, { once: true });
    void answered.then(done);
  });
}

/** The look itself. It may answer long after the turn that asked stopped waiting, so it finds the workflow by id each time. */
async function lookAgain(scan: FoundWorkflowScan, id: string, fileBytes: number): Promise<Rechecked> {
  const files = SCAN_FILES.get(scan);
  const record = files?.get(id);
  if (!files || !record) return { workflow: null, changed: false };
  // The list is replaced, not edited, so a turn that is reading the old one still sees it whole.
  const gone = (): { workflow: null; changed: true } => {
    scan.workflows = scan.workflows.filter((workflow) => workflow.id !== id);
    files.delete(id);
    // The list no longer matches what the scan saw, so the next check must read the files again.
    // Without this a folder that is closed to everyone again would stay out: the file itself
    // never changed, so the check would find the signature it knows and keep the shortened list.
    scan.signature = OUT_OF_DATE;
    return { workflow: null, changed: true };
  };
  // The scan kept the real path of the folder. When that path now passes through a link, the file
  // behind it is another file, perhaps outside every folder Cloudless reads. The next scan decides.
  const folder = path.dirname(record.file);
  if ((await realFolder(folder)) !== folder) return gone();
  // Who may write can change without the file changing, so it is looked at every time.
  if (!record.home || (await openToEveryone(folder, record.home))) return gone();
  const stamp = await stampOf(record.file);
  if (!stamp || stamp.everyoneWrites) return gone();
  if (record.stamp && sameStamp(stamp, record.stamp)) {
    return { workflow: scan.workflows.find((workflow) => workflow.id === id) ?? null, changed: false };
  }
  const read = await readWorkflowFile(record.file, fileBytes);
  if (!read.stamp || read.stamp.everyoneWrites) return gone();
  const otherNames = new Set(scan.workflows.filter((workflow) => workflow.id !== id).map((workflow) => workflow.name));
  const workflow = keptWorkflow(id, record.source, read.hash, checkWorkflowText(read.text, record.folderName), otherNames);
  scan.workflows = scan.workflows.map((kept) => (kept.id === id ? workflow : kept));
  files.set(id, { ...record, stamp: read.stamp });
  return { workflow, changed: true };
}

/* ------------------------------------------------------------------------ */
/* The list kept in memory                                                  */
/* ------------------------------------------------------------------------ */

export interface FoundWorkflowStoreOptions {
  /** The home folder. Tests pass one they built. */
  home?: string;
  /** False while found workflows are off: the switch in Settings, or a session that is not privileged. Read on every call. */
  enabled: () => boolean;
  /** The folders the person added (`workflowFolders`). Read on every check. */
  folders: () => readonly string[];
  now?: () => number;
  limits?: Partial<ScanLimits>;
}

/**
 * The found workflows, kept in memory and never in the database. `start` scans once in the
 * background. `current` is what a turn calls: it answers at once with what is known, and at most
 * once a minute it also starts a background check that reads the files again only when a size or a
 * time changed. `fresh` waits for such a check and is for the list in Settings. While `enabled`
 * says no, nothing is scanned and the list is empty. A check that runs out of time keeps the list
 * from before. No call here throws or rejects, and nothing is logged.
 */
export class FoundWorkflowStore {
  /** How many times the folders were looked at, and how many times the files were read. */
  readonly stats = { checks: 0, scans: 0 };
  private scan = emptyScan();
  private checkedAt: number | null = null;
  private running: Promise<void> | null = null;
  /** True while a check that ran out of time is still waiting on a drive. */
  private waitingOnDrive = false;
  /** Looks at the disk for an approval check that are still running. One for each path at a time. */
  private readonly looks = new Map<string, Promise<unknown>>();
  /** Those that ran out of time and have not answered since. They are not waited for again. */
  private readonly silentLooks = new Set<string>();

  constructor(private readonly options: FoundWorkflowStoreOptions) {}

  /** Starts the first scan in the background and returns at once. */
  start(): void {
    if (this.on()) void this.check();
  }

  /** What is known now. Never waits. The list may be empty while the first scan runs. */
  current(): FoundWorkflowScan {
    if (!this.on()) return this.scan;
    const refreshMs = this.options.limits?.refreshMs ?? FOUND_WORKFLOW_LIMITS.refreshMs;
    if (this.checkedAt === null || this.now() - this.checkedAt >= refreshMs) void this.check();
    return this.scan;
  }

  /** Waits for a check of the files as they are now. Call it for the list in Settings and after the added folders change. */
  async fresh(): Promise<FoundWorkflowScan> {
    if (!this.on()) return this.scan;
    // A check that began before this call may have missed a change made since.
    await this.idle();
    if (this.on()) await this.check();
    return this.scan;
  }

  /**
   * Checks one picked workflow's file again just before its card is built. Gives the workflow to
   * use (the same one when the file has not changed, a newly read and checked one when it has),
   * or null when the file is gone, the id is unknown or found workflows are off. Also null when
   * the file did not answer in time or `signal` says the turn was stopped: see `recheckFoundWorkflow`.
   */
  async recheck(id: string, signal?: AbortSignal): Promise<FoundWorkflow | null> {
    if (!this.on()) return null;
    return (await recheckFoundWorkflow(this.scan, id, { limits: this.options.limits, signal })).workflow;
  }

  /**
   * Checks a folder the person picked, before it is stored: see `checkWorkflowFolder`. `alongside`
   * is the folders already added. It looks in this store's home folder and changes nothing here.
   */
  async checkFolder(folder: unknown, alongside: readonly string[] = []): Promise<WorkflowFolderCheck> {
    try {
      return await checkWorkflowFolder(folder, { home: this.options.home, limits: this.options.limits, alongside });
    } catch {
      return { ok: false, refused: true, message: WORKFLOW_FOLDER_REFUSALS.missing };
    }
  }

  /**
   * The folders a scan reads from this store's home folder and the added folders: see
   * `workflowScanRoots`. The same whether found workflows are on or off. An approval check waits
   * for it, so each look at the disk has a time limit: a folder that gives no answer within
   * `limits.rootsMs` is listed as written, and it is not waited for again until it has answered.
   * So a drive that stopped answering slows one check, once. Until it answers, the list does not
   * name the folder a link in it leads to. Never rejects.
   */
  async scanRoots(): Promise<string[]> {
    let folders: readonly string[] = [];
    try {
      folders = this.options.folders();
    } catch {
      // The settings could not be read. The home folders still count.
    }
    return workflowScanRoots({ home: this.options.home, extraFolders: folders }, (key, work, otherwise) => this.askDisk(key, work, otherwise));
  }

  /**
   * Where each of `targets` really leads, for an approval check that must not hold the server:
   * see `insideWorkflowRoots`. They are asked one after another, each with the time limit of
   * `scanRoots`. A path that gives no answer is left out, so the check takes it as written and
   * follows no link in it, and it is not waited for again until it has answered. While two such
   * paths are waiting, no other path is looked up. Never rejects.
   */
  async realPaths(targets: readonly string[]): Promise<Map<string, string>> {
    const found = new Map<string, string>();
    for (const target of new Set(targets)) {
      let waiting = 0;
      for (const key of this.silentLooks) if (key.startsWith(NAMED_PATH)) waiting += 1;
      if (waiting >= WAITING_NAMED_PATHS) break;
      const real = await this.askDisk<string | null>(`${NAMED_PATH}${target}`, () => realPathOfTargetLater(target), null);
      if (real !== null) found.set(target, real);
    }
    return found;
  }

  /** One look at the disk with a time limit. Callers that ask for the same path at once share the look. */
  private async askDisk<Answer>(key: string, work: () => Promise<Answer>, otherwise: Answer): Promise<Answer> {
    if (this.silentLooks.has(key)) return otherwise;
    let look = this.looks.get(key) as Promise<Answer> | undefined;
    if (!look) {
      const started: Promise<Answer> = work().catch(() => otherwise).finally(() => {
        if (this.looks.get(key) === started) this.looks.delete(key);
        this.silentLooks.delete(key);
      });
      this.looks.set(key, look = started);
    }
    const asked = look;
    const late = Symbol("late");
    let timer: NodeJS.Timeout | undefined;
    const tooLate = new Promise<typeof late>((resolve) => {
      timer = setTimeout(() => resolve(late), Math.max(0, this.options.limits?.rootsMs ?? FOUND_WORKFLOW_LIMITS.rootsMs));
      timer.unref();
    });
    const answer = await Promise.race([asked, tooLate]);
    clearTimeout(timer);
    if (answer !== late) return answer as Answer;
    if (this.looks.get(key) === asked) this.silentLooks.add(key);
    return otherwise;
  }

  /** Resolves when no check is running. For tests and for shutting down. */
  async idle(): Promise<void> {
    while (this.running) await this.running;
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  /** The switch, read safely: a turn must not fail because the settings could not be read. */
  private enabled(): boolean {
    try {
      return this.options.enabled();
    } catch {
      return false;
    }
  }

  private on(): boolean {
    if (this.enabled()) return true;
    // Switched off: forget the list, so nothing found is used or shown.
    if (this.checkedAt !== null || this.scan.workflows.length) {
      this.scan = emptyScan();
      this.checkedAt = null;
    }
    return false;
  }

  private check(): Promise<void> {
    if (this.running) return this.running;
    // A check that ran out of time still holds a thread until its drive answers. Starting another
    // one every minute would use them all up, so wait for that one to finish first.
    if (this.waitingOnDrive) return Promise.resolve();
    this.checkedAt = this.now();
    const work: Promise<void> = (async () => {
      this.stats.checks += 1;
      const options: FoundWorkflowScanOptions = {
        home: this.options.home, extraFolders: this.options.folders(), limits: this.options.limits, now: this.options.now,
      };
      const clock = scanClock(options);
      const into = { scan: emptyScan() };
      let read = false;
      let answered = false;
      await withinTime(clock, async () => {
        try {
          const collected = await collect(options, clock);
          // Nothing was added, removed or changed: keep the list as it is.
          if (collected.signature === this.scan.signature) return;
          read = true;
          this.stats.scans += 1;
          await build(collected, clock, into);
        } finally {
          answered = true;
          this.waitingOnDrive = false;
        }
      });
      if (!answered) this.waitingOnDrive = true;
      into.scan.complete = clock.complete;
      // What a check that ran out of time read is kept when there is no list yet. Its signature is
      // that of every file it found, read or not, so the next check would take the list for whole
      // and never read the rest. Mark it out of date.
      if (clock.stopped) into.scan.signature = OUT_OF_DATE;
      // A check that ran out of time, for example on waking from sleep, found only part of the list. Keep the list from before.
      const cutShort = clock.stopped && this.scan.signature !== "";
      // Switched off while the check ran: keep nothing, and look again once it is back on.
      if (!this.enabled()) this.checkedAt = null;
      else if (read && !cutShort) this.scan = into.scan;
    })().catch(() => {}).finally(() => {
      if (this.running === work) this.running = null;
    });
    this.running = work;
    return work;
  }
}
