import { library } from "./library.js";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  CONNECTION_ID_PATTERN, FOUND_WORKFLOW_ID_PATTERN, FOUND_WORKFLOW_SOURCES, MAX_HIDDEN_CONNECTION_IDS, MAX_HIDDEN_WORKFLOW_IDS, MAX_WORKFLOW_FOLDERS,
  type AgentSurface, type AppSettings, type AttachedWorkflow, type AttachedWorkflowState, type ChatAttachment, type ChatMessage,
  type Conversation, type FolderTask, type FoundWorkflowSource, type GeneratedImage, type MemoryCategory, type MemoryEntry, type MemorySnapshot, type MemorySource,
  type QueuedFollowUp, type RunRecord, type SavedWorkflow, type SurfaceState, type ToolGroup,
} from "@cloudless/shared";
import { MAX_MEMORY_ENTRY_CHARS, MEMORY_LIMITS, MemoryValidationError } from "../runtime/memoryGuard.js";
import { cleanModelControls } from "../runtime/modelControls.js";
import { applyRunPatch, isAgentSurface, runHoldsWork, sanitizeRunRecord, type RunPatch } from "../runtime/runRecorder.js";
import { redactSecrets } from "../runtime/secretRedactor.js";

type StoredSettings = AppSettings & {
  dismissedModelIds: string[]; foundWorkflowsEnabled: boolean; hiddenWorkflowIds: string[];
  connectionsEnabled: boolean; hiddenConnectionIds: string[];
};

const defaultSettings: StoredSettings = {
  theme: "system",
  defaultModelId: null,
  autoSetupCompleted: false,
  dismissedModelIds: [],
  systemPrompt: "",
  localApiEnabled: false,
  webAccessEnabled: true,
  memoryEnabled: true,
  autoLearnEnabled: true,
  temperature: 0.7,
  storageBudgetGB: 0,
  autoCleanupEnabled: true,
  inferenceEngine: "auto",
  imageModelId: null,
  foundWorkflowsEnabled: true,
  hiddenWorkflowIds: [],
  connectionsEnabled: true,
  hiddenConnectionIds: [],
};

/**
 * What saved settings that cannot be read fall back to. Switches that reach the network or delete
 * files stay off, since the person may have turned them off and must not find them silently on.
 */
const DAMAGED_SETTINGS_FALLBACK: Partial<AppSettings> = { webAccessEnabled: false, autoCleanupEnabled: false };

/**
 * Settings for a store started over after damage. Setup already ran on this computer, and the
 * switches the person may have turned off stay off.
 */
function recoveredSettings(): StoredSettings {
  return { ...defaultSettings, ...DAMAGED_SETTINGS_FALLBACK, autoSetupCompleted: true };
}

/** A rolling summary of older turns, persisted so a restart never re-summarizes. */
export interface StoredCompaction {
  /** Keys of the history messages the summary covers, joined. Used as a prefix check. */
  coveredKey: string;
  coveredCount: number;
  summary: string;
}

/** Server-only per-conversation prompt state. Never returned to clients. */
export interface ConversationPromptState {
  compaction: StoredCompaction | null;
  /** Rendered personal memory frozen on the conversation's first turn. null = not captured yet. */
  memorySnapshot: string | null;
  /** Rendered workflow index frozen on the conversation's first turn. null = not captured yet. */
  workflowSnapshot: string | null;
  /** Short description of the linked folder, built once per link. null = not built yet. */
  projectBrief: string | null;
  /** The conversation's surface and tool groups. null = not decided yet. */
  surfaceState: SurfaceState | null;
}

/** Prompt pieces that `setPromptSnapshots` can save. Leave a field out to keep its value. */
export interface PromptSnapshotsPatch {
  memorySnapshot?: string | null;
  workflowSnapshot?: string | null;
  projectBrief?: string | null;
  surfaceState?: SurfaceState | null;
}

/** Another conversation linked to the same folder. Title and preview are redacted. */
export interface FolderConversation {
  conversationId: string;
  title: string;
  updatedAt: number;
  preview: string;
}

/** A stored "always allow" for one exact command in one folder. Only a hash of the command is kept. */
type StoredCommandGrant = { folderKey: string; commandHash: string; createdAt: number };
type StoredConnectionGrant = { configHash: string; createdAt: number };
/** The most stored "yes" answers for connections. The oldest go first. */
export const MAX_CONNECTION_GRANTS = 500;
const CONNECTION_CONFIG_HASH = /^[a-f0-9]{64}$/;

/** Grants kept per folder; the oldest go first. */
export const MAX_COMMAND_GRANTS_PER_FOLDER = 500;

/** `workspaceIdentity` and the prompt state are server-only: stored but never returned with a conversation. */
type StoredConversation = Omit<Conversation, "messageCount" | "lastMessagePreview"> & {
  workspaceIdentity?: string | null;
  compaction?: StoredCompaction | null;
  memorySnapshot?: string | null;
  workflowSnapshot?: string | null;
  projectBrief?: string | null;
  surfaceState?: SurfaceState | null;
  untrustedContext?: boolean;
  pastChatsAccessed?: boolean;
  connectionOutput?: boolean;
  localFilesRead?: boolean;
  /** The chat's workflow state. Read through `readAttachedState`, because an older or edited file can hold anything. */
  attachedWorkflow?: unknown;
};
type ConversationPatch = Partial<Pick<Conversation, "title" | "modelId" | "pinned" | "workspacePath" | "ignoreInstructionFile">> & {
  /** Identity of the linked folder (path, device and inode). Cleared whenever the path changes without one. */
  workspaceIdentity?: string | null;
};
/** A stored message may carry the client's idempotency key; it is never returned to clients. */
type StoredMessage = ChatMessage & { clientMessageId?: string | null };
type NewMessage = Pick<ChatMessage, "conversationId" | "role" | "content"> &
  Partial<Omit<ChatMessage, "conversationId" | "role" | "content">>;
/** Durable pre-edit file snapshot so "Undo these changes" survives app restarts. */
export interface FileSnapshotRecord {
  token: string;
  root: string;
  rootDev: number;
  rootIno: number;
  path: string;
  previous: string | null;
  mode: number;
  appliedHash: string;
  createdAt: number;
}

/** Maximum durable file undo snapshots kept on disk (oldest pruned automatically). */
export const MAX_FILE_SNAPSHOTS = 250;
/** Maximum total bytes stored across durable file undo snapshots (oldest pruned automatically). */
export const MAX_FILE_SNAPSHOT_TOTAL_BYTES = 24 * 1024 * 1024;
/** Maximum age of durable file undo snapshots before hygiene prunes them (7 days). */
export const FILE_SNAPSHOT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** Maximum queued follow-up messages per conversation. */
export const MAX_QUEUED_PER_CONVERSATION = 20;

type JsonStore = {
  conversations: StoredConversation[];
  messages: StoredMessage[];
  settings: StoredSettings;
  memories: MemoryEntry[];
  workflows: SavedWorkflow[];
  runs: RunRecord[];
  commandGrants: StoredCommandGrant[];
  connectionGrants: StoredConnectionGrant[];
  queuedMessages?: QueuedFollowUp[];
  fileSnapshots?: FileSnapshotRecord[];
  /** Set when this store replaced a damaged one; see RECOVERED_FROM_KEY. */
  recoveredFrom?: string;
};

/** A run that changed files, ran a check or made a plan: something a later session can pick up from. */
function runLeftWork(run: RunRecord): boolean {
  return run.rounds > 0 && (run.files.length > 0 || run.lastCheck !== null || run.plan.length > 0);
}

export class StoreValidationError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

/** Local wall time, including after a daylight-saving change. Skip missed days. */
export function nextFolderRun(time: string, now: number) {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new StoreValidationError(400, "Choose a valid local time.");
  const date = new Date(now);
  const setTime = () => date.setHours(Number(time.slice(0, 2)), Number(time.slice(3)), 0, 0);
  if (setTime() <= now) {
    date.setDate(date.getDate() + 1);
    setTime();
  }
  return date.getTime();
}

export const MAX_WORKFLOWS = 50;
export const WORKFLOW_LIMITS = Object.freeze({ name: 60, description: 160, instructions: 8_000 });
/** Sizes of what a chat stores about its workflow: the card and short texts in characters, and how many stopped ids. */
export const ATTACHED_WORKFLOW_LIMITS = Object.freeze({ card: 16_000, text: 200, removedIds: 20 });

/** One hit from searching past chats. */
export interface MessageSearchHit {
  conversationId: string;
  conversationTitle: string;
  messageId: string;
  role: "user" | "assistant";
  createdAt: number;
  snippet: string;
}

export interface MessageWindow {
  conversationId: string;
  title: string;
  messages: Array<Pick<ChatMessage, "id" | "role" | "content" | "createdAt">>;
}

/** The strings in a stored list that pass `keep`, each once, in order. Anything else is dropped. */
function uniqueStrings(value: unknown, keep: (item: string) => boolean): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((item): item is string => typeof item === "string" && keep(item)))];
}

const isWorkflowId = (value: string) => FOUND_WORKFLOW_ID_PATTERN.test(value);
const isConnectionId = (value: string) => CONNECTION_ID_PATTERN.test(value);

function normalizeSettings(settings?: Partial<AppSettings>): StoredSettings {
  const ids = settings?.dismissedModelIds;
  const eng = settings?.inferenceEngine;
  const inferenceEngine = eng === "auto" || eng === "mlx" || eng === "llama" ? eng : "auto";
  // A v2.7.14 global override can be attributed to a model only when the person pinned one.
  // Stale thinking values are checked against the installed file before they are offered or used.
  const legacy = (settings ?? {}) as Partial<AppSettings> & Record<string, unknown>;
  const { workflowFolders: storedFolders, modelControls: storedControls, advancedModelControls,
    contextWindowTokens, thinkingLevel, ...rest } = legacy;
  let migrated: unknown;
  if (typeof advancedModelControls === "boolean") {
    if (rest.defaultModelId && rest.defaultModelId !== "auto") {
      migrated = { [rest.defaultModelId]: {
        ...(advancedModelControls ? { contextWindowTokens, thinking: thinkingLevel === "auto" ? undefined : thinkingLevel } : {}),
        temperature: rest.temperature === defaultSettings.temperature ? undefined : rest.temperature,
      } };
    }
    rest.temperature = defaultSettings.temperature;
  }
  const modelControls = cleanModelControls(storedControls ?? migrated);
  const workflowFolders = uniqueStrings(storedFolders, isAbsolute).slice(0, MAX_WORKFLOW_FOLDERS);
  return {
    ...defaultSettings, ...rest, inferenceEngine, dismissedModelIds: Array.isArray(ids) ? [...ids] : [],
    imageModelId: typeof settings?.imageModelId === "string" && settings.imageModelId ? settings.imageModelId : null,
    // Left out when empty, like the workflow folders.
    ...(Object.keys(modelControls).length ? { modelControls } : {}),
    foundWorkflowsEnabled: settings?.foundWorkflowsEnabled !== false,
    autoLearnEnabled: settings?.autoLearnEnabled !== false,
    hiddenWorkflowIds: uniqueStrings(settings?.hiddenWorkflowIds, isWorkflowId).slice(0, MAX_HIDDEN_WORKFLOW_IDS),
    connectionsEnabled: settings?.connectionsEnabled !== false,
    hiddenConnectionIds: uniqueStrings(settings?.hiddenConnectionIds, isConnectionId).slice(0, MAX_HIDDEN_CONNECTION_IDS),
    // Left out when empty, so a session that may not read the folders gets the same settings as one with none.
    ...(workflowFolders.length ? { workflowFolders } : {}),
  };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * A clean copy of an attached workflow, or a `StoreValidationError` naming the field that is wrong.
 * With `redact` the card and title lose anything shaped like a secret, so only redacted text is stored.
 */
function cleanAttachedWorkflow(value: unknown, redact: boolean): AttachedWorkflow {
  const fail = (field: string): never => {
    throw new StoreValidationError(400, `${field} is missing or not valid.`);
  };
  if (!isRecord(value)) return fail("workflow");
  const text = (field: string, max: number = ATTACHED_WORKFLOW_LIMITS.text, secret = false): string => {
    const item = value[field];
    if (typeof item !== "string") return fail(field);
    // Redacted before it is measured: a marker can be longer than what it replaces, and the read checks the stored text.
    const cleaned = secret && redact ? redactSecrets(item).text : item;
    return cleaned.trim() && cleaned.length <= max ? cleaned : fail(field);
  };
  const workflowId = text("workflowId");
  if (!isWorkflowId(workflowId)) return fail("workflowId");
  const kind = value.kind === "saved" || value.kind === "found" ? value.kind : fail("kind");
  // Only a found workflow has a source, and it always has one.
  const source = kind === "found"
    ? FOUND_WORKFLOW_SOURCES.includes(value.source as FoundWorkflowSource) ? value.source as FoundWorkflowSource : fail("source")
    : undefined;
  if (typeof value.shortened !== "boolean") return fail("shortened");
  // Only a found workflow carries a folder limit. Anything else in this field is a damaged value.
  const needs = value.needs === undefined ? undefined
    : kind === "found" && (value.needs === "project" || value.needs === "unity") ? value.needs : fail("needs");
  if (value.runId !== null && typeof value.runId !== "string") return fail("runId");
  if (typeof value.attachedAt !== "number" || !Number.isFinite(value.attachedAt)) return fail("attachedAt");
  const followUps = value.followUps === undefined ? 0
    : typeof value.followUps === "number" && Number.isInteger(value.followUps) && value.followUps >= 0 && value.followUps <= 1_000
      ? value.followUps : fail("followUps");
  return {
    workflowId, kind, name: text("name"), title: text("title", ATTACHED_WORKFLOW_LIMITS.text, true),
    ...(source ? { source } : {}),
    card: text("card", ATTACHED_WORKFLOW_LIMITS.card, true), contentHash: text("contentHash"), shortened: value.shortened,
    ...(needs ? { needs } : {}),
    messageId: text("messageId"), runId: value.runId === null ? null : text("runId"), attachedAt: value.attachedAt,
    ...(followUps > 0 ? { followUps } : {}),
  };
}

/** A chat's stored workflow state. A missing or damaged value reads as nothing attached, never as an error. */
function readAttachedState(value: unknown): AttachedWorkflowState {
  if (!isRecord(value)) return { attached: null, removedIds: [] };
  let attached: AttachedWorkflow | null = null;
  try {
    if (value.attached != null) attached = cleanAttachedWorkflow(value.attached, false);
  } catch {
    attached = null;
  }
  return { attached, removedIds: uniqueStrings(value.removedIds, isWorkflowId).slice(-ATTACHED_WORKFLOW_LIMITS.removedIds) };
}

function parseAttachedState(raw: string | null | undefined): AttachedWorkflowState {
  if (!raw) return readAttachedState(null);
  try {
    return readAttachedState(JSON.parse(raw));
  } catch {
    return readAttachedState(null);
  }
}

/** The text stored for a state, or null for an empty one, so a chat with no workflow stores nothing. */
const attachedStateJson = (state: AttachedWorkflowState) =>
  state.attached || state.removedIds.length ? JSON.stringify(state) : null;

type ConversationRow = {
  id: string; title: string; modelId: string; createdAt: number; updatedAt: number; pinned: number;
  workspace_path: string | null; ignore_instruction_file?: number | null; found_workflow_used?: number | null;
  messageCount: number; lastMessagePreview: string;
};
type MessageRow = Omit<ChatMessage, "aborted" | "attachments" | "images" | "clarifications"> & {
  aborted: number; attachments: string | null; images: string | null; clarifications?: string | null; client_message_id?: string | null;
};
type MessagePosition = { rowid: number; createdAt: number };
type PromptStateRow = {
  compaction_summary: string | null; compaction_covered_key: string | null; compaction_covered_count: number | null;
  memory_snapshot: string | null; workflow_snapshot: string | null;
  project_brief: string | null; surface_state: string | null;
};
type RunRow = {
  id: string; conversation_id: string; user_message_id: string; message_id: string | null; status: string;
  started_at: number; updated_at: number; record: string;
};

const TOOL_GROUPS = new Set<ToolGroup>(["browser", "device", "research", "computer"]);

/** A surface state with known values only, or null. */
function cleanSurfaceState(value: unknown): SurfaceState | null {
  if (typeof value !== "object" || value === null) return null;
  const { surface, groups } = value as { surface?: unknown; groups?: unknown };
  if (!isAgentSurface(surface) || !Array.isArray(groups)) return null;
  if (!groups.every((group) => TOOL_GROUPS.has(group as ToolGroup))) return null;
  return { surface: surface as AgentSurface, groups: [...new Set(groups as ToolGroup[])] };
}

function parseSurfaceState(raw: string | null): SurfaceState | null {
  if (!raw) return null;
  try {
    return cleanSurfaceState(JSON.parse(raw));
  } catch {
    return null;
  }
}

const sameSurfaceState = (a: SurfaceState | null, b: SurfaceState | null) => JSON.stringify(a) === JSON.stringify(b);

/** A run read back from storage, with the indexed columns as the source of truth. Undefined if damaged. */
function fromRunRow(row: RunRow): RunRecord | undefined {
  try {
    const record = JSON.parse(row.record) as RunRecord;
    return sanitizeRunRecord({
      ...record,
      id: row.id, conversationId: row.conversation_id, userMessageId: row.user_message_id, messageId: row.message_id,
      status: row.status as RunRecord["status"], startedAt: Number(row.started_at), updatedAt: Number(row.updated_at),
    }, { redact: false });
  } catch {
    return undefined;
  }
}

const commandHash = (command: string) => createHash("sha256").update(command, "utf8").digest("hex");
const clampLimit = (limit: unknown, fallback: number, max: number) =>
  typeof limit === "number" && Number.isFinite(limit) ? Math.min(Math.max(1, Math.floor(limit)), max) : fallback;

/**
 * Deletes runs that point at a message that is gone: their user message, or a saved reply. Runs
 * inside the same transaction as the message delete, so no run outlives its message.
 */
const deleteOrphanRunsSql = `DELETE FROM runs WHERE conversation_id = ? AND (
  NOT EXISTS (SELECT 1 FROM messages m WHERE m.id = runs.user_message_id AND m.conversationId = runs.conversation_id)
  OR (message_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM messages m WHERE m.id = runs.message_id AND m.conversationId = runs.conversation_id)))`;

/**
 * A failed run keeps its changed files, their undo and its work so far when its reply is removed
 * for a retry. It then points at no reply, so the orphan delete leaves it alone.
 */
const detachFailedRunsSql = `UPDATE runs SET message_id = NULL WHERE conversation_id = ? AND status = 'failed'
  AND message_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM messages m WHERE m.id = runs.message_id AND m.conversationId = runs.conversation_id)`;

const conversationSelect = `
  SELECT c.id, c.title, c.modelId, c.createdAt, c.updatedAt, c.pinned, c.workspace_path, c.ignore_instruction_file,
    c.found_workflow_used,
    (SELECT count(*) FROM messages WHERE conversationId = c.id) AS messageCount,
    coalesce((SELECT content FROM messages WHERE conversationId = c.id
      ORDER BY createdAt DESC, rowid DESC LIMIT 1), '') AS lastMessagePreview
  FROM conversations c`;

/** Builds the public conversation shape explicitly, so server-only columns never reach clients. */
function publicConversation(
  stored: Pick<StoredConversation,
    "id" | "title" | "modelId" | "createdAt" | "updatedAt" | "pinned" | "workspacePath" | "ignoreInstructionFile" | "foundWorkflowUsed">,
  messageCount: number,
  lastMessagePreview: string,
): Conversation {
  return {
    id: stored.id,
    title: stored.title,
    modelId: stored.modelId,
    workspacePath: stored.workspacePath ?? null,
    ignoreInstructionFile: Boolean(stored.ignoreInstructionFile),
    createdAt: stored.createdAt,
    updatedAt: stored.updatedAt,
    pinned: Boolean(stored.pinned),
    messageCount,
    lastMessagePreview: preview(lastMessagePreview),
    // Sent only when true, so a chat that never used a found workflow looks as it did before.
    ...(stored.foundWorkflowUsed ? { foundWorkflowUsed: true } : {}),
  };
}

function fromConversationRow(row: unknown): Conversation {
  const value = row as ConversationRow;
  return publicConversation({
    id: value.id, title: value.title, modelId: value.modelId, createdAt: value.createdAt, updatedAt: value.updatedAt,
    pinned: Boolean(value.pinned), workspacePath: value.workspace_path,
    ignoreInstructionFile: Boolean(value.ignore_instruction_file),
    foundWorkflowUsed: Boolean(value.found_workflow_used),
  }, Number(value.messageCount), value.lastMessagePreview);
}

/**
 * A message's stored list (files, pictures or questions), or null when it is missing or damaged.
 * One damaged value then costs that list only, never the message or the rest of the chat.
 */
function parseStoredList<T>(raw: string | null | undefined, field: string, messageId: string): T[] | null {
  if (!raw) return null;
  try {
    const value: unknown = JSON.parse(raw);
    if (Array.isArray(value) && value.every(isRecord)) return value as T[];
  } catch {
    // Reported below.
  }
  console.error(`Cloudless could not read the ${field} saved with message ${messageId}.`);
  return null;
}

/**
 * Reads one stored list for a cleanup scan: the entries, or null when the value is not a readable
 * list of records. A cleanup that gets null must assume the row still uses anything, and delete nothing.
 */
function readCleanupList(value: unknown): Record<string, unknown>[] | null {
  if (value == null) return [];
  let parsed = value;
  if (typeof value === "string") {
    try {
      parsed = JSON.parse(value);
    } catch {
      return null;
    }
  }
  return Array.isArray(parsed) && parsed.every(isRecord) ? parsed : null;
}

function fromMessageRow({ attachments, images, clarifications, aborted, client_message_id: _clientId, ...row }: MessageRow): ChatMessage {
  const asked = parseStoredList<NonNullable<ChatMessage["clarifications"]>[number]>(clarifications, "questions", row.id);
  return {
    ...row, aborted: Boolean(aborted),
    attachments: parseStoredList<ChatAttachment>(attachments, "files", row.id),
    images: parseStoredList<GeneratedImage>(images, "pictures", row.id),
    ...(asked ? { clarifications: asked } : {}),
  };
}

function cloneMessage({ clientMessageId: _clientId, ...message }: StoredMessage): ChatMessage {
  return {
    ...message,
    attachments: message.attachments?.map((attachment) => ({ ...attachment })) ?? null,
    images: message.images?.map((image) => ({ ...image })) ?? null,
    ...(message.clarifications?.length ? { clarifications: message.clarifications.map((item) => ({ ...item })) } : {}),
  };
}

function preview(content: string): string {
  // Most previews fit in the first few lines, even when a reply spans a whole document.
  // Expand the prefix only if collapsing whitespace left it too short.
  for (let end = 512; ; end *= 2) {
    const text = content.slice(0, end).replace(/\s+/g, " ").trim();
    if (text.length >= 160 || end >= content.length) return text.slice(0, 160);
  }
}

/** What startup did with a saved-data file it could not read. */
export interface DatabaseRecovery {
  /** Where the damaged file was moved. Its -wal and -shm files, if any, sit beside it with the same name. */
  backupPath: string;
}

/**
 * True only for SQLite's own "this file is damaged" answers: SQLITE_CORRUPT (11) and SQLITE_NOTADB
 * (26). A busy, locked, full or unreadable file is not damaged, and must never be moved aside.
 */
export function isCorruptDatabaseError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const errcode = (error as { errcode?: unknown }).errcode;
  if (typeof errcode === "number") return (errcode & 0xff) === 11 || (errcode & 0xff) === 26;
  return /\b(?:SQLITE_CORRUPT|SQLITE_NOTADB)\b|file is not a database|database disk image is malformed/i.test(error.message);
}

/**
 * Moves a damaged saved-data file aside, with its SQLite sidecar files, so the next open starts
 * fresh and the original bytes stay on disk for recovery. Any rename that fails puts back what
 * was already moved and throws: a new database beside a stale WAL file is worse than not starting.
 */
export function quarantineDamagedFile(file: string, sidecars: readonly string[] = []): DatabaseRecovery {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  let backupPath = `${file}.corrupt-${stamp}`;
  for (let n = 2; existsSync(backupPath); n++) backupPath = `${file}.corrupt-${stamp}-${n}`;
  const moves: Array<[string, string]> = [[file, backupPath]];
  for (const suffix of sidecars) {
    if (existsSync(`${file}${suffix}`)) moves.push([`${file}${suffix}`, `${backupPath}${suffix}`]);
  }
  const done: Array<[string, string]> = [];
  try {
    for (const [from, to] of moves) {
      renameSync(from, to);
      done.push([from, to]);
    }
  } catch (error) {
    for (const [from, to] of done.reverse()) {
      try { renameSync(to, from); } catch { /* leave it where it is; the error below says what failed */ }
    }
    throw error;
  }
  return { backupPath };
}

/** Marks a database started over after damage, so pictures the old one used are never cleaned up as unused. */
const RECOVERED_FROM_KEY = "recovered_from";

function loadSqlite(): typeof DatabaseSync | undefined {
  try {
    return (createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite")).DatabaseSync;
  } catch (error) {
    if (["ERR_UNKNOWN_BUILTIN_MODULE", "MODULE_NOT_FOUND", "ERR_MODULE_NOT_FOUND"].includes(
      (error as NodeJS.ErrnoException).code ?? "",
    )) return undefined;
    throw error;
  }
}

/**
 * Turns free text into a safe FTS5 query: letter and digit runs only, each quoted as a prefix
 * term and joined with AND. Quotes, operators and column filters (`C++`, `foo:bar`, `NEAR(`)
 * can never reach the FTS parser. Returns null when no searchable term remains.
 */
export function buildFtsQuery(search: string): string | null {
  const terms = search.normalize("NFKC").match(/[\p{L}\p{N}]+/gu)?.slice(0, 12) ?? [];
  if (!terms.length) return null;
  return terms.map((term) => `"${term.toLowerCase()}"*`).join(" ");
}

/** The letter and digit runs of a search, lowercased: the terms an FTS match can hit. */
function searchTerms(search: string): string[] {
  return (search.normalize("NFKC").match(/[\p{L}\p{N}]+/gu) ?? []).slice(0, 12).map((term) => term.toLowerCase());
}

/**
 * A short plain-text window of `content` around the earliest of `needles`. The content is
 * redacted first, so no cut and no highlight can ever land inside a credential.
 */
function redactedExcerpt(content: string, needles: readonly string[]): string {
  const flat = redactSecrets(content).text.replace(/\s+/g, " ").trim();
  const lower = flat.toLowerCase();
  let at = -1;
  let length = 0;
  for (const needle of needles) {
    if (!needle) continue;
    const index = lower.indexOf(needle);
    if (index !== -1 && (at === -1 || index < at)) {
      at = index;
      length = needle.length;
    }
  }
  const start = Math.max(0, at - 80);
  const end = Math.min(flat.length, (at === -1 ? 0 : at + length) + 120);
  return `${start > 0 ? "…" : ""}${flat.slice(start, end)}${end < flat.length ? "…" : ""}`;
}

/** Name, description and instructions checked and cleaned for storage. */
function cleanWorkflowFields(input: { name?: unknown; description?: unknown; instructions?: unknown }, partial: boolean) {
  const out: Partial<Pick<SavedWorkflow, "name" | "description" | "instructions">> = {};
  const line = (value: string) => value.normalize("NFKC").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  if (input.name !== undefined || !partial) {
    if (typeof input.name !== "string") throw new StoreValidationError(400, "name must be a string.");
    const name = line(input.name);
    if (!name || name.length > WORKFLOW_LIMITS.name) {
      throw new StoreValidationError(400, `Workflow names must be 1 to ${WORKFLOW_LIMITS.name} characters.`);
    }
    out.name = name;
  }
  // The description is optional (0-160 characters), matching the workflow editor.
  if (input.description !== undefined || !partial) {
    const raw = input.description ?? "";
    if (typeof raw !== "string") throw new StoreValidationError(400, "description must be a string.");
    const description = line(raw);
    if (description.length > WORKFLOW_LIMITS.description) {
      throw new StoreValidationError(400, `Workflow descriptions must be at most ${WORKFLOW_LIMITS.description} characters.`);
    }
    out.description = description;
  }
  if (input.instructions !== undefined || !partial) {
    if (typeof input.instructions !== "string") throw new StoreValidationError(400, "instructions must be a string.");
    const instructions = input.instructions.replace(/\u0000/g, "").replace(/\r\n?/g, "\n").trim();
    if (!instructions || instructions.length > WORKFLOW_LIMITS.instructions) {
      throw new StoreValidationError(400, `Workflow instructions must be 1 to ${WORKFLOW_LIMITS.instructions} characters.`);
    }
    out.instructions = instructions;
  }
  return out;
}

/** Clears the persisted compaction summary; used inside edit and truncate transactions. */
const clearCompactionSql = "compaction_summary = NULL, compaction_covered_key = NULL, compaction_covered_count = NULL";

const FTS_TRIGGERS = [
  "messages_fts_ai", "messages_fts_ad", "messages_fts_au", "conversations_fts_ai", "conversations_fts_au", "conversations_fts_ad",
];

const staleMemory = () => new MemoryValidationError(409, "This memory was already edited since then.");

export class CloudlessDatabase {
  /** Set once by the constructor; openSqlite also sets it while it brings the tables up to date. */
  private sqlite?: DatabaseSync;
  private readonly jsonPath: string;
  private json?: JsonStore;
  private closed = false;
  /** True when the SQLite build has FTS5 and the search index is in sync. */
  private fts = false;
  /** Damaged saved settings are reported once, not on every read. */
  private settingsDamageReported = false;
  /** A message list that picture cleanup cannot read is reported once, not on every scan. */
  private cleanupDamageReported = false;
  /** Set when this launch found the saved data damaged, moved it aside and started fresh. */
  readonly recovery: DatabaseRecovery | null = null;
  /** True when this store replaced a damaged one: pictures it does not know about may belong to the backup. */
  private replacedDamagedStore = false;

  constructor(dbPath: string) {
    this.jsonPath = dbPath === ":memory:" ? dbPath : `${dbPath}.json`;
    if (dbPath !== ":memory:") mkdirSync(dirname(dbPath), { recursive: true });
    // Keep using an existing fallback store when launching under a newer Node version.
    const jsonExists = this.jsonPath !== ":memory:" && existsSync(this.jsonPath);
    const SQLite = jsonExists ? undefined : loadSqlite();
    if (!SQLite) {
      if (!jsonExists && dbPath !== ":memory:" && existsSync(dbPath)) {
        throw new Error("This Cloudless database requires a Node runtime with built-in SQLite.");
      }
      let data: Partial<JsonStore> = { conversations: [], messages: [], settings: defaultSettings };
      if (jsonExists) {
        const text = readFileSync(this.jsonPath, "utf8");
        let parsed: unknown;
        try {
          parsed = JSON.parse(text);
        } catch (error) {
          if (!(error instanceof SyntaxError)) throw error;
        }
        if (isRecord(parsed)) {
          data = parsed as Partial<JsonStore>;
        } else {
          // Unreadable saved data would stop every launch. Keep it aside and start over.
          this.recovery = quarantineDamagedFile(this.jsonPath);
          console.error(`Cloudless could not read its saved data. It moved the damaged file to ${this.recovery.backupPath} and started fresh.`);
          data = { conversations: [], messages: [], settings: recoveredSettings(), recoveredFrom: this.recovery.backupPath };
        }
      }
      this.json = {
        conversations: (data.conversations ?? []).map((conversation) => ({ ...conversation, workspacePath: conversation.workspacePath ?? null })),
        messages: data.messages ?? [],
        settings: normalizeSettings(data.settings),
        memories: Array.isArray(data.memories) ? data.memories : [],
        workflows: Array.isArray(data.workflows) ? data.workflows : [],
        runs: Array.isArray(data.runs) ? data.runs : [],
        commandGrants: Array.isArray(data.commandGrants) ? data.commandGrants : [],
        connectionGrants: Array.isArray(data.connectionGrants) ? data.connectionGrants : [],
        queuedMessages: Array.isArray(data.queuedMessages) ? data.queuedMessages : [],
        fileSnapshots: Array.isArray(data.fileSnapshots) ? data.fileSnapshots : [],
        ...(typeof data.recoveredFrom === "string" ? { recoveredFrom: data.recoveredFrom } : {}),
      };
      this.replacedDamagedStore = typeof data.recoveredFrom === "string";
      if (this.recovery) this.writeJson(this.json);
      return;
    }

    let sqlite: DatabaseSync;
    for (let attempt = 0; ; attempt++) {
      try {
        sqlite = this.openSqlite(SQLite, dbPath);
        break;
      } catch (error) {
        // Only a damaged file is moved aside, and only once: a second failure is not about the file.
        if (attempt || dbPath === ":memory:" || !isCorruptDatabaseError(error)) throw error;
        this.recovery = quarantineDamagedFile(dbPath, ["-wal", "-shm", "-journal"]);
        console.error(`Cloudless could not read its saved data. It moved the damaged file to ${this.recovery.backupPath} and started fresh.`);
      }
    }
    this.sqlite = sqlite;
    if (this.recovery) {
      // The person may have turned web access or cleanup off, so the new database must not switch them on.
      sqlite.prepare("UPDATE settings SET value = ? WHERE id = 1").run(JSON.stringify(recoveredSettings()));
      sqlite.prepare("INSERT OR REPLACE INTO cloudless_meta (key, value) VALUES (?, ?)")
        .run(RECOVERED_FROM_KEY, this.recovery.backupPath);
    }
    this.replacedDamagedStore = Boolean(
      sqlite.prepare("SELECT 1 FROM cloudless_meta WHERE key = ?").get(RECOVERED_FROM_KEY),
    );
    this.fts = this.setupFullTextSearch();
  }

  /** Opens the SQLite file and brings its tables up to date. Closes it again on any failure. */
  private openSqlite(SQLite: typeof DatabaseSync, dbPath: string): DatabaseSync {
    const sqlite = new SQLite(dbPath);
    this.sqlite = sqlite;
    try {
      // SQLite lower() folds ASCII only; use the same Unicode casing as the JSON store.
      sqlite.function("cloudless_lower", { deterministic: true },
        (value) => typeof value === "string" ? value.toLowerCase() : null);
      sqlite.exec(`
        PRAGMA busy_timeout = 5000;
        PRAGMA foreign_keys = ON;
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
      `);
      this.transaction(() => {
        this.sqlite!.exec(`
        CREATE TABLE IF NOT EXISTS library_files (
          id TEXT PRIMARY KEY, collection TEXT NOT NULL, name TEXT NOT NULL, passages INTEGER NOT NULL,
          chunks TEXT NOT NULL, vectors BLOB NOT NULL, UNIQUE(collection, name)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS folder_context (
          folder_key TEXT PRIMARY KEY, instructions TEXT NOT NULL, memory TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS library_links (
          file_id TEXT PRIMARY KEY REFERENCES library_files(id) ON DELETE CASCADE,
          chat_id TEXT NOT NULL, workspace_key TEXT NOT NULL, digest TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS conversations (
          id TEXT PRIMARY KEY, title TEXT NOT NULL, modelId TEXT NOT NULL,
          createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL, pinned INTEGER NOT NULL, workspace_path TEXT
        ) STRICT;
        CREATE TABLE IF NOT EXISTS messages (
          id TEXT PRIMARY KEY, conversationId TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
          role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system')), content TEXT NOT NULL,
          reasoning TEXT, reasoningDurationMs REAL, modelId TEXT, createdAt INTEGER NOT NULL,
          tokensPerSecond REAL, aborted INTEGER NOT NULL, attachments TEXT, images TEXT
        ) STRICT;
        CREATE INDEX IF NOT EXISTS messages_conversation_created ON messages(conversationId, createdAt);
        CREATE INDEX IF NOT EXISTS conversations_updated ON conversations(updatedAt DESC);
        CREATE INDEX IF NOT EXISTS conversations_pinned_updated ON conversations(pinned, updatedAt);
        CREATE TABLE IF NOT EXISTS settings (id INTEGER PRIMARY KEY CHECK (id = 1), value TEXT NOT NULL) STRICT;
        CREATE TABLE IF NOT EXISTS memories (
          id TEXT PRIMARY KEY, category TEXT NOT NULL CHECK (category IN ('preferences', 'notes')),
          content TEXT NOT NULL, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS workflows (
          id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL, instructions TEXT NOT NULL,
          createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL
        ) STRICT;
        CREATE UNIQUE INDEX IF NOT EXISTS workflows_name ON workflows(lower(name));
        CREATE TABLE IF NOT EXISTS folder_tasks (
          folder_key TEXT PRIMARY KEY, id TEXT UNIQUE NOT NULL,
          workflow_id TEXT NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
          time TEXT, next_run INTEGER, last_run INTEGER, report TEXT, error TEXT
        ) STRICT;
        CREATE TABLE IF NOT EXISTS cloudless_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
        CREATE TABLE IF NOT EXISTS runs (
          id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
          user_message_id TEXT NOT NULL, message_id TEXT, status TEXT NOT NULL,
          started_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, record TEXT NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS runs_conversation_started ON runs(conversation_id, started_at);
        CREATE INDEX IF NOT EXISTS runs_status ON runs(status);
        CREATE TABLE IF NOT EXISTS command_grants (
          folder_key TEXT NOT NULL, command_hash TEXT NOT NULL, created_at INTEGER NOT NULL,
          PRIMARY KEY (folder_key, command_hash)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS connection_grants (
          config_hash TEXT PRIMARY KEY, created_at INTEGER NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS queued_messages (
          id TEXT PRIMARY KEY,
          conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
          client_message_id TEXT NOT NULL,
          content TEXT NOT NULL,
          attachments TEXT,
          model_id TEXT,
          mode TEXT,
          position INTEGER NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('queued', 'held')),
          error TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS queued_messages_conv_pos ON queued_messages(conversation_id, position, created_at);
        CREATE UNIQUE INDEX IF NOT EXISTS queued_messages_conv_client ON queued_messages(conversation_id, client_message_id);
        CREATE TABLE IF NOT EXISTS file_snapshots (
          token TEXT PRIMARY KEY,
          root TEXT NOT NULL,
          root_dev INTEGER NOT NULL,
          root_ino INTEGER NOT NULL,
          path TEXT NOT NULL,
          previous TEXT,
          mode INTEGER NOT NULL,
          applied_hash TEXT NOT NULL,
          created_at INTEGER NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS file_snapshots_created ON file_snapshots(created_at);
        `);
        const columns = this.sqlite!.prepare("PRAGMA table_info(messages)").all();
        if (!columns.some((column) => column.name === "attachments")) {
          this.sqlite!.exec("ALTER TABLE messages ADD COLUMN attachments TEXT");
        }
        if (!columns.some((column) => column.name === "images")) {
          this.sqlite!.exec("ALTER TABLE messages ADD COLUMN images TEXT");
        }
        if (!columns.some((column) => column.name === "client_message_id")) {
          this.sqlite!.exec("ALTER TABLE messages ADD COLUMN client_message_id TEXT");
        }
        if (!columns.some((column) => column.name === "clarifications")) {
          this.sqlite!.exec("ALTER TABLE messages ADD COLUMN clarifications TEXT");
        }
        const conversationColumns = new Set(this.sqlite!.prepare("PRAGMA table_info(conversations)").all()
          .map((column) => column.name as string));
        // Additive migrations only: older databases gain the columns, nothing is rewritten.
        const added: Array<[string, string]> = [
          ["workspace_path", "TEXT"],
          ["workspace_identity", "TEXT"],
          ["compaction_summary", "TEXT"],
          ["compaction_covered_key", "TEXT"],
          ["compaction_covered_count", "INTEGER"],
          ["memory_snapshot", "TEXT"],
          ["workflow_snapshot", "TEXT"],
          ["ignore_instruction_file", "INTEGER NOT NULL DEFAULT 0"],
          ["untrusted_context", "INTEGER NOT NULL DEFAULT 0"],
          ["past_chats_accessed", "INTEGER NOT NULL DEFAULT 0"],
          ["project_brief", "TEXT"],
          ["surface_state", "TEXT"],
          ["attached_workflow", "TEXT"],
          ["found_workflow_used", "INTEGER NOT NULL DEFAULT 0"],
          ["connection_output", "INTEGER NOT NULL DEFAULT 0"],
          ["local_files_read", "INTEGER NOT NULL DEFAULT 0"],
        ];
        for (const [name, type] of added) {
          if (!conversationColumns.has(name)) this.sqlite!.exec(`ALTER TABLE conversations ADD COLUMN ${name} ${type}`);
        }
        const memoryColumns = new Set(this.sqlite!.prepare("PRAGMA table_info(memories)").all()
          .map((column) => column.name as string));
        if (!memoryColumns.has("source")) this.sqlite!.exec("ALTER TABLE memories ADD COLUMN source TEXT");
        if (!memoryColumns.has("source_conversation_id")) {
          this.sqlite!.exec("ALTER TABLE memories ADD COLUMN source_conversation_id TEXT");
        }
        const workflowColumns = new Set(this.sqlite!.prepare("PRAGMA table_info(workflows)").all()
          .map((column) => column.name as string));
        if (!workflowColumns.has("last_used_at")) this.sqlite!.exec("ALTER TABLE workflows ADD COLUMN last_used_at INTEGER");
        if (!workflowColumns.has("use_count")) {
          this.sqlite!.exec("ALTER TABLE workflows ADD COLUMN use_count INTEGER NOT NULL DEFAULT 0");
        }
        this.sqlite!.prepare("INSERT OR IGNORE INTO settings VALUES (1, ?)").run(JSON.stringify(defaultSettings));
      });
      // Startup reads the settings first; a damaged settings page must be found here, not there.
      this.sqlite!.prepare("SELECT value FROM settings WHERE id = 1").get();
    } catch (error) {
      try { sqlite.close(); } catch { /* already unusable */ }
      this.sqlite = undefined;
      throw error;
    }
    return sqlite;
  }

  /**
   * Creates the FTS5 index and the triggers that keep it in sync with every insert, edit,
   * truncation, rename and (cascading) delete, then backfills it when it is missing rows or out of
   * step. Without FTS5 the triggers are dropped so writes never fail, and search falls back to
   * substring matching.
   */
  private setupFullTextSearch(): boolean {
    const sqlite = this.sqlite!;
    // Writes made while the triggers were missing (a build without FTS5, or a dropped trigger)
    // never reached the index, so its text may be stale even when the row counts line up.
    const existing = new Set((sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all() as Array<{ name: string }>)
      .map((row) => row.name));
    const triggersMissing = FTS_TRIGGERS.some((name) => !existing.has(name));
    const markedDirty = Boolean(sqlite.prepare("SELECT 1 FROM cloudless_meta WHERE key = 'fts_dirty'").get());
    try {
      sqlite.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
        conversationId UNINDEXED, messageId UNINDEXED, role UNINDEXED, title, content,
        tokenize = 'unicode61 remove_diacritics 2'
      )`);
      this.transaction(() => {
        sqlite.exec(`
          CREATE TRIGGER IF NOT EXISTS messages_fts_ai AFTER INSERT ON messages BEGIN
            INSERT INTO messages_fts(rowid, conversationId, messageId, role, title, content)
            VALUES (new.rowid, new.conversationId, new.id, new.role,
              coalesce((SELECT title FROM conversations WHERE id = new.conversationId), ''), new.content);
          END;
          CREATE TRIGGER IF NOT EXISTS messages_fts_ad AFTER DELETE ON messages BEGIN
            DELETE FROM messages_fts WHERE rowid = old.rowid;
          END;
          CREATE TRIGGER IF NOT EXISTS messages_fts_au AFTER UPDATE OF content, role ON messages BEGIN
            UPDATE messages_fts SET content = new.content, role = new.role WHERE rowid = new.rowid;
          END;
          CREATE TRIGGER IF NOT EXISTS conversations_fts_ai AFTER INSERT ON conversations BEGIN
            INSERT INTO messages_fts(rowid, conversationId, messageId, role, title, content)
            VALUES (-new.rowid, new.id, NULL, 'title', new.title, '');
          END;
          CREATE TRIGGER IF NOT EXISTS conversations_fts_au AFTER UPDATE OF title ON conversations
            WHEN old.title IS NOT new.title BEGIN
            UPDATE messages_fts SET title = new.title
              WHERE rowid = -new.rowid OR rowid IN (SELECT rowid FROM messages WHERE conversationId = new.id);
          END;
          CREATE TRIGGER IF NOT EXISTS conversations_fts_ad AFTER DELETE ON conversations BEGIN
            DELETE FROM messages_fts WHERE rowid = -old.rowid;
          END;
        `);
        const count = (sql: string) => Number((sqlite.prepare(sql).get() as { n: number }).n);
        const messages = count("SELECT count(*) AS n FROM messages");
        const conversations = count("SELECT count(*) AS n FROM conversations");
        const indexed = count("SELECT count(*) AS n FROM messages_fts");
        // Every message row must sit at its own rowid in the index (a VACUUM can renumber rowids).
        const aligned = indexed === messages + conversations &&
          count("SELECT count(*) AS n FROM messages m JOIN messages_fts f ON f.rowid = m.rowid AND f.messageId = m.id") === messages;
        if (!aligned || triggersMissing || markedDirty) {
          sqlite.exec(`
            DELETE FROM messages_fts;
            INSERT INTO messages_fts(rowid, conversationId, messageId, role, title, content)
              SELECT m.rowid, m.conversationId, m.id, m.role, c.title, m.content
              FROM messages m JOIN conversations c ON c.id = m.conversationId;
            INSERT INTO messages_fts(rowid, conversationId, messageId, role, title, content)
              SELECT -rowid, id, NULL, 'title', title, '' FROM conversations;
          `);
        }
        sqlite.exec("DELETE FROM cloudless_meta WHERE key = 'fts_dirty'");
      });
      return true;
    } catch {
      // No FTS5 in this SQLite build: make sure no trigger references the index, and remember
      // that the index (if a later build has FTS5) must be rebuilt before it is trusted again.
      for (const name of FTS_TRIGGERS) {
        try { sqlite.exec(`DROP TRIGGER IF EXISTS ${name}`); } catch { /* best effort */ }
      }
      try {
        sqlite.prepare("INSERT OR REPLACE INTO cloudless_meta (key, value) VALUES ('fts_dirty', '1')").run();
      } catch { /* best effort */ }
      return false;
    }
  }

  /** Whether ranked full-text search is available (false on the JSON store or without FTS5). */
  get fullTextSearchAvailable(): boolean {
    return this.fts;
  }

  private get state(): JsonStore {
    if (this.closed || !this.json) throw new Error("Cloudless database is closed.");
    return this.json;
  }

  private writeJson(next: JsonStore): void {
    if (this.jsonPath !== ":memory:") {
      const temporary = `${this.jsonPath}.${randomUUID()}.tmp`;
      try {
        writeFileSync(temporary, JSON.stringify(next), { flag: "wx", mode: 0o600, flush: true });
        renameSync(temporary, this.jsonPath);
      } finally {
        rmSync(temporary, { force: true });
      }
    }
    this.json = next;
  }

  private transaction<T>(operation: () => T): T {
    this.sqlite!.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      this.sqlite!.exec("COMMIT");
      return result;
    } catch (error) {
      this.sqlite!.exec("ROLLBACK");
      throw error;
    }
  }

  private describe(conversation: StoredConversation): Conversation {
    let count = 0;
    let last: ChatMessage | undefined;
    for (const message of this.state.messages) {
      if (message.conversationId !== conversation.id) continue;
      count++;
      if (!last || message.createdAt >= last.createdAt) last = message;
    }
    return publicConversation(conversation, count, last?.content ?? "");
  }

  /** Conversation ids ranked by FTS5 relevance (best first), or null when FTS is unavailable or fails. */
  private rankedConversationIds(search: string): string[] | null {
    if (!this.sqlite || !this.fts) return null;
    const query = buildFtsQuery(search);
    if (!query) return [];
    try {
      const rows = this.sqlite.prepare(`SELECT conversationId, bm25(messages_fts, 0, 0, 0, 4.0, 1.0) AS score
        FROM messages_fts WHERE messages_fts MATCH ? ORDER BY score LIMIT 2000`).all(query) as Array<{ conversationId: string }>;
      return [...new Set(rows.map((row) => row.conversationId))];
    } catch {
      return null;
    }
  }

  listConversations(search?: string): Conversation[] {
    const query = search?.trim().toLowerCase();
    if (this.sqlite) {
      const all = () => this.sqlite!.prepare(`${conversationSelect} ORDER BY c.pinned DESC, c.updatedAt DESC, c.rowid DESC`)
        .all().map(fromConversationRow);
      if (!query) return all();
      // Substring matches keep mid-word and CJK searches working; ranked FTS hits come first.
      const substring = this.sqlite.prepare(`${conversationSelect} WHERE instr(cloudless_lower(c.title), ?) > 0 OR EXISTS (
          SELECT 1 FROM messages m WHERE m.conversationId = c.id AND instr(cloudless_lower(m.content), ?) > 0
        ) ORDER BY c.pinned DESC, c.updatedAt DESC, c.rowid DESC`).all(query, query).map(fromConversationRow);
      const ranked = this.rankedConversationIds(query);
      if (!ranked?.length) return substring;
      const byId = new Map(substring.map((conversation) => [conversation.id, conversation]));
      const missing = ranked.filter((id) => !byId.has(id));
      if (missing.length) {
        const wanted = new Set(missing);
        for (const conversation of all()) if (wanted.has(conversation.id)) byId.set(conversation.id, conversation);
      }
      const rankedSet = new Set(ranked);
      return [
        ...ranked.flatMap((id) => byId.get(id) ?? []),
        ...substring.filter((conversation) => !rankedSet.has(conversation.id)),
      ];
    }
    const summaries = new Map<string, { count: number; last: ChatMessage; matches: boolean }>();
    for (const message of this.state.messages) {
      const summary = summaries.get(message.conversationId);
      const matches = Boolean(query && message.content.toLowerCase().includes(query));
      if (!summary) summaries.set(message.conversationId, { count: 1, last: message, matches });
      else {
        summary.count++;
        if (message.createdAt >= summary.last.createdAt) summary.last = message;
        summary.matches ||= matches;
      }
    }
    return this.state.conversations
      .slice().reverse()
      .filter((conversation) => !query || conversation.title.toLowerCase().includes(query) ||
        summaries.get(conversation.id)?.matches)
      .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt)
      .map((conversation) => {
        const summary = summaries.get(conversation.id);
        return publicConversation(conversation, summary?.count ?? 0, summary?.last.content ?? "");
      });
  }

  getConversation(id: string): Conversation | undefined {
    if (this.sqlite) {
      const row = this.sqlite.prepare(`${conversationSelect} WHERE c.id = ?`).get(id);
      return row ? fromConversationRow(row) : undefined;
    }
    const conversation = this.state.conversations.find((item) => item.id === id);
    return conversation ? this.describe(conversation) : undefined;
  }

  createConversation(modelId: string, title = "New chat", original?: Pick<Conversation, "id" | "createdAt" | "updatedAt">): Conversation {
    const now = Date.now();
    const conversation: StoredConversation = {
      id: original?.id ?? randomUUID(), title, modelId, createdAt: original?.createdAt ?? now, updatedAt: original?.updatedAt ?? now, pinned: false, workspacePath: null,
      ignoreInstructionFile: false,
    };
    if (this.sqlite) {
      this.sqlite.prepare("INSERT INTO conversations (id, title, modelId, createdAt, updatedAt, pinned) VALUES (?, ?, ?, ?, ?, 0)")
        .run(conversation.id, title, modelId, conversation.createdAt, conversation.updatedAt);
    } else {
      this.writeJson({ ...this.state, conversations: [...this.state.conversations, conversation] });
    }
    return publicConversation(conversation, 0, "");
  }

  updateConversation(id: string, patch: ConversationPatch): Conversation | undefined {
    const current = this.getConversation(id);
    if (!current || Object.keys(patch).length === 0) return current;
    const next: Conversation = {
      ...current,
      title: patch.title ?? current.title,
      modelId: patch.modelId ?? current.modelId,
      pinned: patch.pinned ?? current.pinned,
      workspacePath: patch.workspacePath === undefined ? current.workspacePath ?? null : patch.workspacePath,
      ignoreInstructionFile: patch.ignoreInstructionFile ?? Boolean(current.ignoreInstructionFile),
      updatedAt: Date.now(),
    };
    // A new path never inherits the old folder's identity.
    const identity = patch.workspaceIdentity !== undefined
      ? patch.workspaceIdentity
      : patch.workspacePath !== undefined && patch.workspacePath !== current.workspacePath
        ? null
        : this.getWorkspaceIdentity(id);
    // Linking, relinking or unlinking a folder makes its brief stale; the surface stays.
    const dropBrief = patch.workspacePath !== undefined || patch.workspaceIdentity !== undefined;
    if (this.sqlite) {
      this.sqlite.prepare(`UPDATE conversations SET title = ?, modelId = ?, pinned = ?, workspace_path = ?,
        workspace_identity = ?, ignore_instruction_file = ?, updatedAt = ?,
        project_brief = CASE WHEN ? THEN NULL ELSE project_brief END WHERE id = ?`)
        .run(next.title, next.modelId, Number(next.pinned), next.workspacePath ?? null,
          identity === null ? null : JSON.stringify(identity), Number(next.ignoreInstructionFile), next.updatedAt,
          Number(dropBrief), id);
    } else {
      // Merge onto the stored row so server-only state (snapshots, compaction) survives every patch.
      this.writeJson({
        ...this.state,
        conversations: this.state.conversations.map((item) => item.id === id ? {
          ...item,
          title: next.title,
          modelId: next.modelId,
          pinned: next.pinned,
          workspacePath: next.workspacePath ?? null,
          ignoreInstructionFile: Boolean(next.ignoreInstructionFile),
          updatedAt: next.updatedAt,
          workspaceIdentity: identity,
          projectBrief: dropBrief ? null : item.projectBrief ?? null,
        } : item),
      });
    }
    return next;
  }

  /** Records the linked folder's identity without touching anything else (used for older links). */
  setWorkspaceIdentity(id: string, identity: string | null): void {
    // A different folder identity means the brief may describe another folder.
    const dropBrief = this.getWorkspaceIdentity(id) !== identity;
    if (this.sqlite) {
      this.sqlite.prepare(`UPDATE conversations SET workspace_identity = ?,
        project_brief = CASE WHEN ? THEN NULL ELSE project_brief END WHERE id = ?`)
        .run(identity === null ? null : JSON.stringify(identity), Number(dropBrief), id);
      return;
    }
    this.writeJson({
      ...this.state,
      conversations: this.state.conversations.map((item) => item.id === id
        ? { ...item, workspaceIdentity: identity, projectBrief: dropBrief ? null : item.projectBrief ?? null } : item),
    });
  }

  /**
   * The identity (path, device and inode) recorded when the conversation's folder was linked,
   * or null for folders linked before identities were stored. Survives restarts.
   */
  getWorkspaceIdentity(id: string): string | null {
    if (this.sqlite) {
      const row = this.sqlite.prepare("SELECT workspace_identity FROM conversations WHERE id = ?").get(id) as
        { workspace_identity: string | null } | undefined;
      if (!row?.workspace_identity) return null;
      try {
        const parsed: unknown = JSON.parse(row.workspace_identity);
        return typeof parsed === "string" ? parsed : null;
      } catch {
        return null;
      }
    }
    return this.state.conversations.find((item) => item.id === id)?.workspaceIdentity ?? null;
  }

  folderTask(key: string) {
    const task = this.sqlite?.prepare(`SELECT id, workflow_id AS workflowId, time, next_run AS nextRun,
      last_run AS lastRun, report, error FROM folder_tasks WHERE folder_key=?`)
      .get(JSON.stringify(key)) as FolderTask | undefined;
    const revision = createHash("sha256").update(JSON.stringify([key, task?.id])).digest("hex");
    return { task: task ?? null, revision };
  }

  changeFolderTask(key: string, revision: string, spec: { workflowId: string; time: string | null } | null) {
    const db = this.sqlite;
    if (!db) throw new StoreValidationError(503, "Folder tasks require SQLite.");
    this.transaction(() => {
      const current = this.folderTask(key);
      if (current.revision !== revision) throw new StoreValidationError(409, "The folder or task changed. Reopen the task.");
      if (!spec) {
        db.prepare("DELETE FROM folder_tasks WHERE folder_key=?").run(JSON.stringify(key));
        return;
      }
      if (!this.getWorkflow(spec.workflowId)) throw new StoreValidationError(404, "Choose a saved workflow.");
      const next = spec.time === null ? null : nextFolderRun(spec.time, Date.now());
      const keep = current.task?.workflowId === spec.workflowId ? current.task : null;
      db.prepare(`INSERT OR REPLACE INTO folder_tasks
        (folder_key, id, workflow_id, time, next_run, last_run, report, error) VALUES (?,?,?,?,?,?,?,?)`)
        .run(JSON.stringify(key), randomUUID(), spec.workflowId, spec.time, next,
          keep?.lastRun ?? null, keep?.report ?? null, keep?.error ?? null);
    });
  }

  dueFolderTasks(now: number) {
    if (!this.sqlite) return [];
    // Only a still-linked chat can supply the folder identity. Validate it on disk before inference.
    return this.sqlite.prepare(`SELECT t.id, min(c.id) AS chatId FROM folder_tasks t
      JOIN conversations c ON c.workspace_identity=t.folder_key
      WHERE t.next_run <= ? GROUP BY t.id ORDER BY t.next_run`).all(now) as { id: string; chatId: string }[];
  }

  finishFolderTask(task: FolderTask, now: number, report: string | null, error: string | null) {
    const next = task.time && task.nextRun != null && task.nextRun <= now ? nextFolderRun(task.time, now) : task.nextRun;
    this.sqlite?.prepare(`UPDATE folder_tasks SET next_run=?, last_run=?, report=?, error=? WHERE id=?`)
      .run(next, now, report, error, task.id);
  }

  // A workspace key includes a NUL followed by device/inode. Encode it just like workspace_identity.
  folderContext(key: string) {
    const row = this.sqlite?.prepare("SELECT instructions, memory FROM folder_context WHERE folder_key = ?")
      .get(JSON.stringify(key)) as { instructions: string; memory: string } | undefined;
    const { instructions, memory } = row ?? { instructions: "", memory: "" };
    const revision = createHash("sha256").update(JSON.stringify([key, instructions, memory])).digest("hex");
    return { instructions, memory, revision };
  }

  saveFolderContext(key: string, revision: string, instructions: string, memory: string) {
    const db = this.sqlite;
    if (!db) throw new StoreValidationError(503, "Saving folder context requires SQLite.");
    if (instructions.length > 1000 || memory.length > 1500 || (instructions + memory).includes("\0")) {
      throw new StoreValidationError(400, "Use up to 1,000 characters for instructions and 1,500 for notes.");
    }
    this.transaction(() => {
      if (revision !== this.folderContext(key).revision) {
        throw new StoreValidationError(409, "The folder or its notes changed. Reopen folder context before saving.");
      }
      if (!instructions.trim() && !memory.trim()) {
        db.prepare("DELETE FROM folder_context WHERE folder_key = ?").run(JSON.stringify(key));
      } else {
        db.prepare(`INSERT INTO folder_context VALUES (?, ?, ?)
          ON CONFLICT(folder_key) DO UPDATE SET instructions=excluded.instructions, memory=excluded.memory`)
          .run(JSON.stringify(key), instructions.trim(), memory.trim());
      }
    });
  }

  /** Server-only prompt state (persisted compaction summary and frozen snapshots). */
  getPromptState(id: string): ConversationPromptState | undefined {
    if (this.sqlite) {
      const row = this.sqlite.prepare(`SELECT compaction_summary, compaction_covered_key, compaction_covered_count,
        memory_snapshot, workflow_snapshot, project_brief, surface_state FROM conversations WHERE id = ?`).get(id) as
        PromptStateRow | undefined;
      if (!row) return undefined;
      return {
        compaction: row.compaction_summary !== null && row.compaction_covered_key !== null && row.compaction_covered_count !== null
          ? { summary: row.compaction_summary, coveredKey: row.compaction_covered_key, coveredCount: Number(row.compaction_covered_count) }
          : null,
        memorySnapshot: row.memory_snapshot,
        workflowSnapshot: row.workflow_snapshot,
        projectBrief: row.project_brief,
        surfaceState: parseSurfaceState(row.surface_state),
      };
    }
    const stored = this.state.conversations.find((item) => item.id === id);
    if (!stored) return undefined;
    return {
      compaction: stored.compaction ? { ...stored.compaction } : null,
      memorySnapshot: stored.memorySnapshot ?? null,
      workflowSnapshot: stored.workflowSnapshot ?? null,
      projectBrief: typeof stored.projectBrief === "string" ? stored.projectBrief : null,
      surfaceState: cleanSurfaceState(stored.surfaceState),
    };
  }

  /** Saves (or clears) the compaction summary. Does not touch updatedAt; writes only on change. */
  setCompaction(id: string, compaction: StoredCompaction | null): void {
    const current = this.getPromptState(id);
    if (!current) return;
    const same = compaction === null
      ? current.compaction === null
      : current.compaction !== null && current.compaction.summary === compaction.summary &&
        current.compaction.coveredKey === compaction.coveredKey && current.compaction.coveredCount === compaction.coveredCount;
    if (same) return;
    if (this.sqlite) {
      this.sqlite.prepare(`UPDATE conversations SET compaction_summary = ?, compaction_covered_key = ?,
        compaction_covered_count = ? WHERE id = ?`)
        .run(compaction?.summary ?? null, compaction?.coveredKey ?? null, compaction?.coveredCount ?? null, id);
      return;
    }
    this.writeJson({
      ...this.state,
      conversations: this.state.conversations.map((item) => item.id === id
        ? { ...item, compaction: compaction ? { ...compaction } : null } : item),
    });
  }

  /**
   * Saves the frozen memory and workflow index, the project brief and the surface state for a
   * conversation. Fields left out keep their value. Does not touch updatedAt; writes only on change.
   */
  setPromptSnapshots(id: string, snapshots: PromptSnapshotsPatch): void {
    const current = this.getPromptState(id);
    if (!current) return;
    const pick = <T>(value: T | undefined, fallback: T) => value === undefined ? fallback : value;
    const memory = pick(snapshots.memorySnapshot, current.memorySnapshot);
    const workflows = pick(snapshots.workflowSnapshot, current.workflowSnapshot);
    const brief = pick(snapshots.projectBrief, current.projectBrief);
    const surface = snapshots.surfaceState === undefined ? current.surfaceState : cleanSurfaceState(snapshots.surfaceState);
    if (memory === current.memorySnapshot && workflows === current.workflowSnapshot && brief === current.projectBrief &&
      sameSurfaceState(surface, current.surfaceState)) return;
    if (this.sqlite) {
      this.sqlite.prepare(`UPDATE conversations SET memory_snapshot = ?, workflow_snapshot = ?, project_brief = ?,
        surface_state = ? WHERE id = ?`)
        .run(memory, workflows, brief, surface === null ? null : JSON.stringify(surface), id);
      return;
    }
    this.writeJson({
      ...this.state,
      conversations: this.state.conversations.map((item) => item.id === id
        ? { ...item, memorySnapshot: memory, workflowSnapshot: workflows, projectBrief: brief, surfaceState: surface } : item),
    });
  }

  /**
   * The stored workflow state of a chat, or undefined when the chat does not exist. `stale` is true
   * when storage holds more than the state read from it, such as a damaged card.
   */
  private storedAttachedState(id: string): { state: AttachedWorkflowState; stale: boolean } | undefined {
    let state: AttachedWorkflowState;
    let raw: string | null;
    if (this.sqlite) {
      const row = this.sqlite.prepare("SELECT attached_workflow FROM conversations WHERE id = ?").get(id) as
        { attached_workflow: string | null } | undefined;
      if (!row) return undefined;
      raw = row.attached_workflow;
      state = parseAttachedState(raw);
    } else {
      const stored = this.state.conversations.find((item) => item.id === id);
      if (!stored) return undefined;
      raw = stored.attachedWorkflow == null ? null : JSON.stringify(stored.attachedWorkflow);
      state = readAttachedState(stored.attachedWorkflow);
    }
    return { state, stale: raw !== attachedStateJson(state) };
  }

  /** Writes the state, or nothing at all when it is empty. `found` also sets the chat's found-workflow mark. */
  private writeAttachedState(id: string, state: AttachedWorkflowState, found = false): void {
    const value = attachedStateJson(state);
    if (this.sqlite) {
      this.sqlite.prepare(`UPDATE conversations SET attached_workflow = ?,
        found_workflow_used = CASE WHEN ? THEN 1 ELSE found_workflow_used END WHERE id = ?`)
        .run(value, Number(found), id);
      return;
    }
    this.writeJson({
      ...this.state,
      conversations: this.state.conversations.map((item) => item.id === id
        ? { ...item, attachedWorkflow: value === null ? null : state, ...(found ? { foundWorkflowUsed: true } : {}) } : item),
    });
  }

  /**
   * Server-only: the workflow whose card is in this chat's prompt, and the workflows the person stopped
   * here. Empty for a chat with nothing stored, for an unknown chat and for a damaged value. No route
   * returns it, and it is deleted with the chat.
   */
  getAttachedWorkflowState(id: string): AttachedWorkflowState {
    return this.storedAttachedState(id)?.state ?? { attached: null, removedIds: [] };
  }

  /**
   * Stores the workflow now attached to a chat, replacing any earlier one. The card and title are
   * redacted here, so only redacted text is ever stored. A found workflow marks the chat as having used
   * one, and that mark stays. Throws `StoreValidationError` for a workflow it cannot store. Does nothing
   * for an unknown chat. Does not touch updatedAt, and does not check `removedIds`: the caller decides.
   */
  setAttachedWorkflow(id: string, workflow: AttachedWorkflow): void {
    const attached = cleanAttachedWorkflow(workflow, true);
    const current = this.storedAttachedState(id);
    if (!current) return;
    this.writeAttachedState(id, { attached, removedIds: current.state.removedIds }, attached.kind === "found");
  }

  /**
   * Drops the stored card. With `removeForChat` the workflow that was attached is also remembered in
   * `removedIds` (the newest 20), for a person who stopped it. The found-workflow mark stays either way.
   * Writes only when there is a card, or damaged leftovers, to drop.
   */
  clearAttachedWorkflow(id: string, options: { removeForChat?: boolean } = {}): void {
    const current = this.storedAttachedState(id);
    if (!current) return;
    const { attached, removedIds } = current.state;
    if (!attached && !current.stale) return;
    const kept = options.removeForChat && attached
      ? [...removedIds.filter((item) => item !== attached.workflowId), attached.workflowId].slice(-ATTACHED_WORKFLOW_LIMITS.removedIds)
      : removedIds;
    this.writeAttachedState(id, { attached: null, removedIds: kept });
  }

  /**
   * Other conversations linked to the same folder path that have at least one message, newest
   * first. Titles and previews are redacted before they are cut.
   */
  listConversationsInFolder(workspacePath: string, excludeId: string, limit = 3, identity?: string): FolderConversation[] {
    if (typeof workspacePath !== "string" || !workspacePath) return [];
    const max = clampLimit(limit, 3, 50);
    type Row = { id: string; title: string; updatedAt: number; last: string };
    let rows: Row[];
    if (this.sqlite) {
      rows = this.sqlite.prepare(`SELECT c.id, c.title, c.updatedAt,
          (SELECT content FROM messages WHERE conversationId = c.id ORDER BY createdAt DESC, rowid DESC LIMIT 1) AS last
        FROM conversations c
        WHERE c.workspace_path = ? AND c.id <> ? AND (? IS NULL OR c.workspace_identity = ?)
          AND EXISTS (SELECT 1 FROM messages WHERE conversationId = c.id)
        ORDER BY c.updatedAt DESC, c.rowid DESC LIMIT ?`).all(
          workspacePath, excludeId, identity ?? null, JSON.stringify(identity ?? null), max,
        ) as Row[];
    } else {
      const last = new Map<string, StoredMessage>();
      for (const message of this.state.messages) {
        const seen = last.get(message.conversationId);
        if (!seen || message.createdAt >= seen.createdAt) last.set(message.conversationId, message);
      }
      rows = this.state.conversations
        .map((conversation, index) => ({ conversation, index }))
        .filter(({ conversation }) => conversation.workspacePath === workspacePath && conversation.id !== excludeId &&
          (identity === undefined || conversation.workspaceIdentity === identity) &&
          last.has(conversation.id))
        .sort((a, b) => b.conversation.updatedAt - a.conversation.updatedAt || b.index - a.index)
        .slice(0, max)
        .map(({ conversation }) => ({
          id: conversation.id, title: conversation.title, updatedAt: conversation.updatedAt, last: last.get(conversation.id)!.content,
        }));
    }
    return rows.map((row) => ({
      conversationId: row.id,
      title: redactSecrets(row.title).text,
      updatedAt: Number(row.updatedAt),
      preview: preview(redactSecrets(row.last ?? "").text),
    }));
  }

  /**
   * Persisted provenance flags so cross-chat reads and web egress stay gated across turns and restarts.
   * `connectionOutput`: a connection's answer is in the chat. That is somebody else's text, so memory
   * writes, past chats and web reads ask first, but it does not make the connection itself ask again.
   */
  getConversationTaint(id: string): { untrustedContext: boolean; pastChatsAccessed: boolean; connectionOutput: boolean; localFilesRead: boolean } {
    if (this.sqlite) {
      const row = this.sqlite.prepare("SELECT untrusted_context, past_chats_accessed, connection_output, local_files_read FROM conversations WHERE id = ?")
        .get(id) as { untrusted_context?: number | null; past_chats_accessed?: number | null; connection_output?: number | null; local_files_read?: number | null } | undefined;
      return {
        untrustedContext: Boolean(row?.untrusted_context),
        pastChatsAccessed: Boolean(row?.past_chats_accessed),
        connectionOutput: Boolean(row?.connection_output),
        localFilesRead: Boolean(row?.local_files_read),
      };
    }
    const found = this.state.conversations.find((item) => item.id === id);
    return {
      untrustedContext: Boolean(found?.untrustedContext),
      pastChatsAccessed: Boolean(found?.pastChatsAccessed),
      connectionOutput: Boolean(found?.connectionOutput),
      localFilesRead: Boolean(found?.localFilesRead),
    };
  }

  /** Monotonically sets the provenance flags without touching updatedAt. */
  markConversationTaint(id: string, patch: { untrustedContext?: boolean; pastChatsAccessed?: boolean; connectionOutput?: boolean; localFilesRead?: boolean }): void {
    const current = this.getConversationTaint(id);
    const nextUntrusted = current.untrustedContext || Boolean(patch.untrustedContext);
    const nextPastChats = current.pastChatsAccessed || Boolean(patch.pastChatsAccessed);
    const nextConnection = current.connectionOutput || Boolean(patch.connectionOutput);
    const nextLocalRead = current.localFilesRead || Boolean(patch.localFilesRead);
    if (
      nextUntrusted === current.untrustedContext
      && nextPastChats === current.pastChatsAccessed
      && nextConnection === current.connectionOutput
      && nextLocalRead === current.localFilesRead
    ) return;
    if (this.sqlite) {
      this.sqlite.prepare("UPDATE conversations SET untrusted_context = ?, past_chats_accessed = ?, connection_output = ?, local_files_read = ? WHERE id = ?")
        .run(Number(nextUntrusted), Number(nextPastChats), Number(nextConnection), Number(nextLocalRead), id);
      return;
    }
    this.writeJson({
      ...this.state,
      conversations: this.state.conversations.map((item) => item.id === id
        ? { ...item, untrustedContext: nextUntrusted, pastChatsAccessed: nextPastChats, connectionOutput: nextConnection, localFilesRead: nextLocalRead } : item),
    });
  }

  deleteConversation(id: string): void {
    if (this.sqlite) {
      this.sqlite.prepare("DELETE FROM conversations WHERE id = ?").run(id);
    } else {
      this.writeJson({
        ...this.state,
        conversations: this.state.conversations.filter((item) => item.id !== id),
        messages: this.state.messages.filter((item) => item.conversationId !== id),
        runs: this.state.runs.filter((run) => run.conversationId !== id),
        queuedMessages: (this.state.queuedMessages ?? []).filter((item) => item.conversationId !== id),
      });
    }
  }

  listMessages(conversationId: string, options: { forPrompt?: boolean } = {}): ChatMessage[] {
    if (this.sqlite) {
      // A long chat can have many MB of reasoning that never enters the next prompt.
      // Leave it in SQLite for these reads. Viewing the chat still loads the full record.
      const columns = options.forPrompt
        ? "id, conversationId, role, content, NULL AS reasoning, reasoningDurationMs, modelId, createdAt, tokensPerSecond, aborted, attachments, images, clarifications"
        : "*";
      const rows = this.sqlite.prepare(`SELECT ${columns} FROM messages WHERE conversationId = ? ORDER BY createdAt, rowid`)
        .all(conversationId) as unknown as MessageRow[];
      return rows.map(fromMessageRow);
    }
    return this.state.messages.filter((item) => item.conversationId === conversationId)
      .sort((a, b) => a.createdAt - b.createdAt)
      .map(item => cloneMessage(options.forPrompt ? { ...item, reasoning: null } : item));
  }

  getMessage(conversationId: string, messageId: string): ChatMessage | undefined {
    if (this.sqlite) {
      const row = this.sqlite.prepare("SELECT * FROM messages WHERE conversationId = ? AND id = ?")
        .get(conversationId, messageId) as unknown as MessageRow | undefined;
      return row ? fromMessageRow(row) : undefined;
    }
    const message = this.state.messages[this.jsonPosition(conversationId, messageId)];
    return message ? cloneMessage(message) : undefined;
  }

  /**
   * Searches user and assistant messages across conversations. Uses ranked FTS5 when available and
   * falls back to case-insensitive substring matching (also when FTS finds nothing, so mid-word
   * and CJK searches still work). Empty, aborted and system rows are skipped.
   *
   * Titles and excerpts are built from raw text that is redacted first; SQLite's snippet() is never
   * used, because its highlight markers could split a credential so the redactor misses it.
   */
  searchMessages(query: string, options: { excludeConversationId?: string; limit?: number } = {}): MessageSearchHit[] {
    const limit = Math.min(Math.max(1, Math.floor(options.limit ?? 5)), 20);
    const exclude = options.excludeConversationId ?? null;
    const needle = query.trim().toLowerCase();
    if (!needle) return [];
    type Row = { messageId: string; conversationId: string; role: "user" | "assistant"; createdAt: number; content: string; title: string };
    const toHit = (row: Row, needles: readonly string[]): MessageSearchHit => ({
      conversationId: row.conversationId,
      conversationTitle: redactSecrets(row.title).text,
      messageId: row.messageId,
      role: row.role,
      createdAt: Number(row.createdAt),
      snippet: redactedExcerpt(row.content, needles),
    });
    if (this.sqlite) {
      const fts = this.fts ? buildFtsQuery(needle) : null;
      if (fts) {
        try {
          const rows = this.sqlite.prepare(`SELECT f.messageId AS messageId,
              bm25(messages_fts, 0, 0, 0, 2.0, 1.0) AS score,
              m.content AS content, m.conversationId AS conversationId, m.role AS role, m.createdAt AS createdAt, c.title AS title
            FROM messages_fts f
            JOIN messages m ON m.id = f.messageId
            JOIN conversations c ON c.id = m.conversationId
            WHERE messages_fts MATCH ? AND f.role IN ('user', 'assistant') AND m.aborted = 0
              AND length(trim(m.content)) > 0 AND (? IS NULL OR m.conversationId <> ?)
            ORDER BY score LIMIT ?`).all(fts, exclude, exclude, limit) as Row[];
          if (rows.length) {
            const terms = searchTerms(needle);
            return rows.map((row) => toHit(row, [needle, ...terms]));
          }
        } catch {
          // Fall through to substring search.
        }
      }
      const rows = this.sqlite.prepare(`SELECT m.id AS messageId, m.conversationId AS conversationId, m.role AS role,
          m.createdAt AS createdAt, m.content AS content, c.title AS title
        FROM messages m JOIN conversations c ON c.id = m.conversationId
        WHERE m.role IN ('user', 'assistant') AND m.aborted = 0 AND length(trim(m.content)) > 0
          AND (? IS NULL OR m.conversationId <> ?) AND (instr(cloudless_lower(m.content), ?) > 0 OR instr(cloudless_lower(c.title), ?) > 0)
        ORDER BY m.createdAt DESC LIMIT ?`).all(exclude, exclude, needle, needle, limit) as Row[];
      return rows.map((row) => toHit(row, [needle]));
    }
    const titles = new Map(this.state.conversations.map((conversation) => [conversation.id, conversation.title]));
    return this.state.messages
      .filter((message) => (message.role === "user" || message.role === "assistant") && !message.aborted &&
        message.content.trim() && message.conversationId !== exclude && titles.has(message.conversationId) &&
        (message.content.toLowerCase().includes(needle) || titles.get(message.conversationId)!.toLowerCase().includes(needle)))
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, limit)
      .map((message) => toHit({
        messageId: message.id, conversationId: message.conversationId, role: message.role as "user" | "assistant",
        createdAt: message.createdAt, content: message.content, title: titles.get(message.conversationId)!,
      }, [needle]));
  }

  /**
   * Up to `radius` readable messages on each side of a message (user and assistant turns with
   * text, never aborted rows), so a search hit can be read in context. On SQLite this reads only
   * the anchor and at most `radius` rows on each side through the (conversationId, createdAt)
   * index, selecting only id, role, content and createdAt.
   */
  getMessageWindow(conversationId: string, messageId: string, radius = 3): MessageWindow | undefined {
    const span = Math.min(Math.max(0, Math.floor(radius)), 10);
    type WindowRow = Pick<ChatMessage, "id" | "role" | "content" | "createdAt">;
    const pick = ({ id, role, content, createdAt }: WindowRow): WindowRow => ({ id, role, content, createdAt: Number(createdAt) });
    if (this.sqlite) {
      const conversation = this.sqlite.prepare("SELECT title FROM conversations WHERE id = ?").get(conversationId) as
        { title: string } | undefined;
      if (!conversation) return undefined;
      const anchor = this.sqlite.prepare(`SELECT rowid, id, role, content, createdAt, aborted FROM messages
        WHERE conversationId = ? AND id = ?`).get(conversationId, messageId) as
        (WindowRow & { rowid: number; aborted: number }) | undefined;
      if (!anchor) return undefined;
      const readable = "role IN ('user', 'assistant') AND aborted = 0 AND length(trim(content)) > 0";
      const before = span ? (this.sqlite.prepare(`SELECT id, role, content, createdAt FROM messages
        WHERE conversationId = ? AND ${readable} AND (createdAt, rowid) < (?, ?)
        ORDER BY createdAt DESC, rowid DESC LIMIT ?`).all(conversationId, anchor.createdAt, anchor.rowid, span) as WindowRow[]).reverse() : [];
      const after = span ? this.sqlite.prepare(`SELECT id, role, content, createdAt FROM messages
        WHERE conversationId = ? AND ${readable} AND (createdAt, rowid) > (?, ?)
        ORDER BY createdAt, rowid LIMIT ?`).all(conversationId, anchor.createdAt, anchor.rowid, span) as WindowRow[] : [];
      const hit = (anchor.role === "user" || anchor.role === "assistant") && !anchor.aborted && anchor.content.trim() ? [anchor] : [];
      return { conversationId, title: conversation.title, messages: [...before, ...hit, ...after].map(pick) };
    }
    const conversation = this.state.conversations.find((item) => item.id === conversationId);
    if (!conversation) return undefined;
    const all = this.state.messages.filter((item) => item.conversationId === conversationId)
      .sort((a, b) => a.createdAt - b.createdAt);
    const index = all.findIndex((message) => message.id === messageId);
    if (index === -1) return undefined;
    const readable = (message: ChatMessage) =>
      (message.role === "user" || message.role === "assistant") && !message.aborted && Boolean(message.content.trim());
    const before: ChatMessage[] = [];
    for (let i = index - 1; i >= 0 && before.length < span; i--) if (readable(all[i]!)) before.unshift(all[i]!);
    const after: ChatMessage[] = [];
    for (let i = index + 1; i < all.length && after.length < span; i++) if (readable(all[i]!)) after.push(all[i]!);
    const hit = readable(all[index]!) ? [all[index]!] : [];
    return { conversationId, title: conversation.title, messages: [...before, ...hit, ...after].map(pick) };
  }

  /**
   * Finds a user message previously saved in this conversation with the given client message id.
   * A client retrying a send it never got an acknowledgement for resolves it idempotently instead
   * of inserting a duplicate, even if newer messages arrived in the meantime.
   */
  findUserMessageByClientId(conversationId: string, clientMessageId: string): ChatMessage | undefined {
    if (this.sqlite) {
      const row = this.sqlite.prepare(`SELECT * FROM messages WHERE conversationId = ? AND role = 'user'
        AND client_message_id = ? ORDER BY createdAt DESC, rowid DESC LIMIT 1`)
        .get(conversationId, clientMessageId) as unknown as MessageRow | undefined;
      return row ? fromMessageRow(row) : undefined;
    }
    let found: StoredMessage | undefined;
    for (const message of this.state.messages) {
      if (message.conversationId !== conversationId || message.role !== "user") continue;
      if (message.clientMessageId !== clientMessageId) continue;
      if (!found || message.createdAt >= found.createdAt) found = message;
    }
    return found ? cloneMessage(found) : undefined;
  }

  /**
   * Replaces one message's attachments (used to move legacy inline images to disk), but only if
   * they still equal `expected`, so an edit made in the meantime is never overwritten. False if
   * the message is gone or changed.
   */
  updateMessageAttachments(
    conversationId: string, messageId: string, attachments: ChatAttachment[] | null, expected: ChatAttachment[] | null,
  ): boolean {
    const before = expected ? JSON.stringify(expected) : null;
    if (this.sqlite) {
      return Number(this.sqlite.prepare("UPDATE messages SET attachments = ? WHERE conversationId = ? AND id = ? AND attachments IS ?")
        .run(attachments ? JSON.stringify(attachments) : null, conversationId, messageId, before).changes) > 0;
    }
    const index = this.jsonPosition(conversationId, messageId);
    if (index < 0) return false;
    const current = this.state.messages[index]!.attachments;
    if ((current ? JSON.stringify(current) : null) !== before) return false;
    const copy = attachments?.map((attachment) => ({ ...attachment })) ?? null;
    this.writeJson({ ...this.state, messages: this.state.messages.map((item, i) => i === index ? { ...item, attachments: copy } : item) });
    return true;
  }

  /**
   * Which of these stored image URLs (/api/images/attach_...) some message still references. A
   * message whose files cannot be read might reference any of them, so then all of them count.
   */
  referencedAttachmentUrls(imageUrls: Iterable<string>): Set<string> {
    const wanted = new Set(imageUrls);
    const found = new Set<string>();
    if (!wanted.size) return found;
    const visit = (stored: unknown): boolean => {
      const attachments = readCleanupList(stored);
      if (!attachments) return false;
      for (const { imageUrl } of attachments) if (typeof imageUrl === "string" && wanted.has(imageUrl)) found.add(imageUrl);
      return true;
    };
    // A list that is not valid JSON is read too: it may have been cut off before its image link.
    const rows = this.storedColumn("attachments",
      "instr(attachments, '/api/images/attach_') > 0 OR (attachments IS NOT NULL AND NOT json_valid(attachments))");
    for (const stored of rows) {
      if (!visit(stored)) {
        this.reportCleanupDamage();
        return wanted;
      }
    }
    // Also retain attachment files still referenced by queued follow-up messages.
    if (this.sqlite) {
      const queuedRows = this.sqlite
        .prepare("SELECT attachments FROM queued_messages WHERE attachments IS NOT NULL")
        .all() as Array<{ attachments: unknown }>;
      for (const row of queuedRows) {
        if (!visit(row.attachments)) {
          this.reportCleanupDamage();
          return wanted;
        }
      }
    } else {
      for (const item of this.state.queuedMessages ?? []) {
        if (item.attachments && !visit(item.attachments)) {
          this.reportCleanupDamage();
          return wanted;
        }
      }
    }
    return found;
  }

  hasMessage(conversationId: string, messageId: string): boolean {
    if (this.sqlite) {
      return Boolean(this.sqlite.prepare("SELECT 1 FROM messages WHERE conversationId = ? AND id = ?")
        .get(conversationId, messageId));
    }
    return this.jsonPosition(conversationId, messageId) !== -1;
  }

  addMessage(input: NewMessage, options: { clientMessageId?: string; conversationUpdatedAt?: number } = {}): ChatMessage {
    const clientMessageId = options.clientMessageId ?? null;
    const message: ChatMessage = {
      id: input.id ?? randomUUID(), conversationId: input.conversationId, role: input.role,
      content: input.content, attachments: input.attachments?.map((attachment) => ({ ...attachment })) ?? null,
      images: input.images?.map((image) => ({ ...image })) ?? null,
      ...(input.clarifications?.length ? { clarifications: input.clarifications.map((item) => ({ ...item })) } : {}),
      reasoning: input.reasoning ?? null,
      reasoningDurationMs: input.reasoningDurationMs ?? null, modelId: input.modelId ?? null,
      createdAt: input.createdAt ?? Date.now(), tokensPerSecond: input.tokensPerSecond ?? null,
      aborted: input.aborted ?? false,
    };
    const now = options.conversationUpdatedAt ?? Date.now();
    // A chat is ordered by time. When the computer's clock moves back, a new message would sort
    // above the older ones, and editing it would delete them. It is never older than the chat's newest.
    const notBefore = (newest: number | null | undefined) => {
      if (input.createdAt === undefined && typeof newest === "number" && newest > message.createdAt) message.createdAt = newest;
    };
    if (this.sqlite) {
      this.transaction(() => {
        notBefore((this.sqlite!.prepare("SELECT max(createdAt) AS newest FROM messages WHERE conversationId = ?")
          .get(message.conversationId) as { newest: number | null } | undefined)?.newest);
        this.sqlite!.prepare(`INSERT INTO messages
          (id, conversationId, role, content, reasoning, reasoningDurationMs, modelId, createdAt, tokensPerSecond, aborted, attachments, images,
            clarifications, client_message_id)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(message.id, message.conversationId, message.role, message.content, message.reasoning,
            message.reasoningDurationMs, message.modelId, message.createdAt, message.tokensPerSecond,
            Number(message.aborted), message.attachments ? JSON.stringify(message.attachments) : null,
            message.images ? JSON.stringify(message.images) : null,
            message.clarifications?.length ? JSON.stringify(message.clarifications) : null,
            clientMessageId);
        this.sqlite!.prepare("UPDATE conversations SET updatedAt = ? WHERE id = ?").run(now, message.conversationId);
      });
    } else {
      if (!this.state.conversations.some((item) => item.id === message.conversationId)) {
        throw new Error("Conversation not found.");
      }
      if (this.state.messages.some((item) => item.id === message.id)) throw new Error("Message ID already exists.");
      for (const item of this.state.messages) if (item.conversationId === message.conversationId) notBefore(item.createdAt);
      this.writeJson({
        ...this.state,
        conversations: this.state.conversations.map((item) =>
          item.id === message.conversationId ? { ...item, updatedAt: now } : item),
        messages: [...this.state.messages, clientMessageId ? { ...message, clientMessageId } : message],
      });
    }
    return this.sqlite ? message : cloneMessage(message);
  }

  private deleteSqliteMessagesAfter(conversationId: string, { rowid, createdAt }: MessagePosition): number | bigint {
    return this.sqlite!.prepare("DELETE FROM messages WHERE conversationId = ? AND (createdAt, rowid) > (?, ?)")
      .run(conversationId, createdAt, rowid).changes;
  }

  private jsonPosition(conversationId: string, messageId: string): number {
    return this.state.messages.findIndex((message) => message.conversationId === conversationId && message.id === messageId);
  }

  private jsonMessagesThrough(conversationId: string, index: number): ChatMessage[] {
    const { messages } = this.state;
    const { createdAt } = messages[index]!;
    return messages.filter((message, i) => message.conversationId !== conversationId ||
      message.createdAt < createdAt || (message.createdAt === createdAt && i <= index));
  }

  /** Retain the anchor message and delete every later message in its conversation. */
  deleteMessagesAfter(conversationId: string, messageId: string): void {
    const now = Date.now();
    if (this.sqlite) {
      this.transaction(() => {
        const anchor = this.sqlite!.prepare("SELECT rowid, createdAt FROM messages WHERE conversationId = ? AND id = ?")
          .get(conversationId, messageId) as MessagePosition | undefined;
        if (anchor && this.deleteSqliteMessagesAfter(conversationId, anchor)) {
          // The summary may cover deleted turns, so it goes in the same transaction.
          this.sqlite!.prepare(`UPDATE conversations SET updatedAt = ?, ${clearCompactionSql} WHERE id = ?`).run(now, conversationId);
        }
        this.sqlite!.prepare(detachFailedRunsSql).run(conversationId);
        this.sqlite!.prepare(deleteOrphanRunsSql).run(conversationId);
      });
    } else {
      const index = this.jsonPosition(conversationId, messageId);
      if (index < 0) return;
      const messages = this.jsonMessagesThrough(conversationId, index);
      if (messages.length === this.state.messages.length) return;
      // As in SQLite: a failed run whose reply goes stays, pointing at no reply.
      const kept = new Set(messages.map((message) => message.id));
      const runs = this.state.runs.map((run) =>
        run.conversationId === conversationId && run.status === "failed" && run.messageId !== null && !kept.has(run.messageId)
          ? { ...run, messageId: null } : run);
      this.writeJson({
        ...this.state, messages,
        conversations: this.state.conversations.map((item) =>
          item.id === conversationId ? { ...item, updatedAt: now, compaction: null } : item),
        runs: this.runsWithMessages(runs, messages, conversationId),
      });
    }
  }

  /** JSON store: the runs that still point only at messages in `messages`. */
  private runsWithMessages(runs: RunRecord[], messages: StoredMessage[], conversationId: string, dropUserMessageId?: string): RunRecord[] {
    const ids = new Set(messages.filter((message) => message.conversationId === conversationId).map((message) => message.id));
    return runs.filter((run) => run.conversationId !== conversationId || (
      ids.has(run.userMessageId) && run.userMessageId !== dropUserMessageId && (run.messageId === null || ids.has(run.messageId))
    ));
  }

  /**
   * Records the model a question is asked again on, so "Continue" after a cut-off retry stays on
   * it. Returns the saved question, or nothing when it is gone.
   */
  setMessageModel(conversationId: string, messageId: string, modelId: string): ChatMessage | undefined {
    if (this.sqlite) {
      const row = this.sqlite.prepare("UPDATE messages SET modelId = ? WHERE conversationId = ? AND id = ? RETURNING *")
        .get(modelId, conversationId, messageId) as unknown as MessageRow | undefined;
      return row ? fromMessageRow(row) : undefined;
    }
    const index = this.jsonPosition(conversationId, messageId);
    if (index < 0) return;
    const message = { ...this.state.messages[index]!, modelId };
    this.writeJson({ ...this.state, messages: this.state.messages.map((item, i) => i === index ? message : item) });
    return cloneMessage(message);
  }

  /** Replaces a question's text and files. `modelId` is the model the edit runs on; without one the old id stays. */
  replaceMessageAndTruncateAfter(
    conversationId: string, messageId: string, content: string, attachments?: ChatAttachment[] | null, modelId?: string | null,
  ): ChatMessage | undefined {
    const now = Date.now();
    if (this.sqlite) {
      return this.transaction(() => {
        const anchor = this.sqlite!.prepare(`SELECT rowid, createdAt FROM messages
          WHERE conversationId = ? AND id = ? AND role = 'user'`).get(conversationId, messageId) as MessagePosition | undefined;
        if (!anchor) return;
        const row = this.sqlite!.prepare(`UPDATE messages SET content = ?, attachments = ?, modelId = coalesce(?, modelId),
          client_message_id = NULL WHERE rowid = ? RETURNING *`)
          .get(content, attachments ? JSON.stringify(attachments) : null, modelId ?? null, anchor.rowid) as unknown as MessageRow;
        this.deleteSqliteMessagesAfter(conversationId, anchor);
        // An edited turn invalidates any summary of it, atomically with the edit.
        this.sqlite!.prepare(`UPDATE conversations SET updatedAt = ?, ${clearCompactionSql} WHERE id = ?`).run(now, conversationId);
        // The edited request is a new request: runs that answered the old text no longer describe it.
        this.sqlite!.prepare("DELETE FROM runs WHERE conversation_id = ? AND user_message_id = ?").run(conversationId, messageId);
        this.sqlite!.prepare(deleteOrphanRunsSql).run(conversationId);
        return fromMessageRow(row);
      });
    }
    const index = this.jsonPosition(conversationId, messageId);
    const anchor = this.state.messages[index];
    if (anchor?.role !== "user") return;
    const message = cloneMessage({ ...anchor, content, attachments: attachments ?? null, modelId: modelId ?? anchor.modelId });
    const messages = this.jsonMessagesThrough(conversationId, index).map((item) => item === anchor ? message : item);
    this.writeJson({
      ...this.state,
      messages,
      conversations: this.state.conversations.map((item) =>
        item.id === conversationId ? { ...item, updatedAt: now, compaction: null } : item),
      runs: this.runsWithMessages(this.state.runs, messages, conversationId, messageId),
    });
    return cloneMessage(message);
  }

  /* ---------------------------------------------------------------------- */
  /* Personal memory                                                        */
  /* ---------------------------------------------------------------------- */

  listMemories(): MemoryEntry[] {
    if (this.sqlite) {
      const rows = this.sqlite.prepare(
        "SELECT id, category, content, createdAt, updatedAt, source, source_conversation_id FROM memories ORDER BY createdAt, rowid",
      ).all() as Array<{
        id: string; category: MemoryCategory; content: string; createdAt: number; updatedAt: number;
        source?: string | null; source_conversation_id?: string | null;
      }>;
      return rows.map((row) => ({
        id: row.id,
        category: row.category,
        content: row.content,
        createdAt: Number(row.createdAt),
        updatedAt: Number(row.updatedAt),
        ...(row.source === "user" || row.source === "assistant" || row.source === "learned" ? { source: row.source } : {}),
        ...(typeof row.source_conversation_id === "string" && row.source_conversation_id
          ? { sourceConversationId: row.source_conversation_id }
          : {}),
      }));
    }
    return this.state.memories.map((entry) => ({ ...entry }));
  }

  getMemorySnapshot(enabled: boolean): MemorySnapshot {
    const entries = this.listMemories();
    const preferences = entries.filter((entry) => entry.category === "preferences");
    const notes = entries.filter((entry) => entry.category === "notes");
    const chars = (list: MemoryEntry[]) => list.reduce((sum, entry) => sum + entry.content.length, 0);
    return {
      preferences, notes,
      preferencesChars: chars(preferences), preferencesLimit: MEMORY_LIMITS.preferences,
      notesChars: chars(notes), notesLimit: MEMORY_LIMITS.notes,
      enabled,
    };
  }

  getMemory(id: string): MemoryEntry | undefined {
    return this.listMemories().find((entry) => entry.id === id);
  }

  /** Checks the per-entry and per-category limits and duplicates for a write. */
  private checkMemoryRoom(category: MemoryCategory, content: string, replacingId?: string): void {
    if (content.length > MAX_MEMORY_ENTRY_CHARS) {
      throw new MemoryValidationError(400, `Each memory must be at most ${MAX_MEMORY_ENTRY_CHARS} characters.`);
    }
    const others = this.listMemories().filter((entry) => entry.category === category && entry.id !== replacingId);
    if (others.some((entry) => entry.content.toLowerCase() === content.toLowerCase())) {
      throw new MemoryValidationError(409, "That is already remembered.");
    }
    const used = others.reduce((sum, entry) => sum + entry.content.length, 0);
    if (used + content.length > MEMORY_LIMITS[category]) {
      throw new MemoryValidationError(413,
        `Memory ${category} are full (${used}/${MEMORY_LIMITS[category]} characters). Remove or shorten an entry first.`);
    }
  }

  addMemory(
    category: MemoryCategory,
    content: string,
    options?: { source?: MemorySource; sourceConversationId?: string | null },
  ): MemoryEntry {
    this.checkMemoryRoom(category, content);
    const now = Date.now();
    const source = options?.source;
    const sourceConversationId = options?.sourceConversationId ?? null;
    // A note learned in the background reaches chats when they next start, as in Hermes. Open
    // chats keep their frozen memory, so the engine can reuse its prompt cache instead of
    // re-reading the whole chat for a note the user did not ask for. Edits and deletes still clear.
    const keepSnapshots = source === "learned";
    const entry: MemoryEntry = {
      id: `mem_${randomUUID().replaceAll("-", "").slice(0, 20)}`,
      category,
      content,
      createdAt: now,
      updatedAt: now,
      ...(source ? { source } : {}),
      ...(sourceConversationId ? { sourceConversationId } : {}),
    };
    if (this.sqlite) {
      this.transaction(() => {
        this.sqlite!.prepare(
          "INSERT INTO memories (id, category, content, createdAt, updatedAt, source, source_conversation_id) VALUES (?, ?, ?, ?, ?, ?, ?)",
        ).run(entry.id, entry.category, entry.content, entry.createdAt, entry.updatedAt, source ?? null, sourceConversationId);
        if (keepSnapshots) return;
        this.clearSqliteMemorySnapshots();
      });
    } else {
      this.writeJson({
        ...this.state,
        memories: [...this.state.memories, entry],
        conversations: keepSnapshots ? this.state.conversations : this.jsonWithoutMemorySnapshots(),
      });
    }
    return { ...entry };
  }

  /**
   * Every memory change but a learned note drops the frozen memory of every conversation, so the next turn of any chat
   * sees the change (a deleted memory stops reaching old chats). Runs in the same transaction as the
   * memory write, and only after it succeeded. Does not touch updatedAt.
   */
  private clearSqliteMemorySnapshots(): void {
    this.sqlite!.exec("UPDATE conversations SET memory_snapshot = NULL WHERE memory_snapshot IS NOT NULL");
  }

  private jsonWithoutMemorySnapshots(): StoredConversation[] {
    return this.state.conversations.map((item) => item.memorySnapshot == null ? item : { ...item, memorySnapshot: null });
  }

  /**
   * Replaces one entry's content. Returns the updated entry and what it held before. With
   * `expectedUpdatedAt`, the write only happens if the entry was not edited since that revision
   * (409 otherwise), so a stale undo or approval never overwrites a newer edit.
   */
  updateMemory(id: string, content: string, expectedUpdatedAt?: number): { entry: MemoryEntry; previousContent: string } | undefined {
    const current = this.getMemory(id);
    if (!current) return undefined;
    if (expectedUpdatedAt !== undefined && current.updatedAt !== expectedUpdatedAt) throw staleMemory();
    this.checkMemoryRoom(current.category, content, id);
    // Strictly increasing, so two edits in the same millisecond still get different revisions.
    const entry: MemoryEntry = { ...current, content, updatedAt: Math.max(Date.now(), current.updatedAt + 1) };
    if (this.sqlite) {
      this.transaction(() => {
        const changed = this.sqlite!.prepare("UPDATE memories SET content = ?, updatedAt = ? WHERE id = ? AND updatedAt = ?")
          .run(content, entry.updatedAt, id, current.updatedAt).changes;
        if (!Number(changed)) throw staleMemory();
        this.clearSqliteMemorySnapshots();
      });
    } else {
      this.writeJson({
        ...this.state,
        memories: this.state.memories.map((item) => item.id === id ? entry : item),
        conversations: this.jsonWithoutMemorySnapshots(),
      });
    }
    return { entry: { ...entry }, previousContent: current.content };
  }

  /** Deletes one entry. With `expectedUpdatedAt`, only if it was not edited since then (409 otherwise). */
  /**
   * Deletes one memory. Open chats' frozen memory snapshots are cleared so the deletion reaches
   * them, except for `keepSnapshots`: the learning loop's own rollover, which must not reset every
   * open chat's prompt cache for a learned note nobody touched.
   */
  deleteMemory(id: string, expectedUpdatedAt?: number, options: { keepSnapshots?: boolean } = {}): MemoryEntry | undefined {
    const current = this.getMemory(id);
    if (!current) return undefined;
    if (expectedUpdatedAt !== undefined && current.updatedAt !== expectedUpdatedAt) throw staleMemory();
    if (this.sqlite) {
      this.transaction(() => {
        const changed = this.sqlite!.prepare("DELETE FROM memories WHERE id = ? AND updatedAt = ?").run(id, current.updatedAt).changes;
        if (!Number(changed)) throw staleMemory();
        if (!options.keepSnapshots) this.clearSqliteMemorySnapshots();
      });
    } else {
      this.writeJson({
        ...this.state,
        memories: this.state.memories.filter((item) => item.id !== id),
        conversations: options.keepSnapshots ? this.state.conversations : this.jsonWithoutMemorySnapshots(),
      });
    }
    return current;
  }

  /* ---------------------------------------------------------------------- */
  /* Runs                                                                   */
  /* ---------------------------------------------------------------------- */

  /** Starts the durable record of one assistant turn. Throws when the conversation does not exist. */
  createRun(input: {
    conversationId: string; userMessageId: string; surface: RunRecord["surface"]; kind?: RunRecord["kind"];
    /** The folder the run works in, so its work is never shown as done in another folder after a relink. */
    workspacePath?: string | null;
  }): RunRecord {
    const now = Date.now();
    // `kind` lives in the record JSON only, so no column or migration is needed.
    const run = sanitizeRunRecord({
      id: randomUUID(), conversationId: input.conversationId, userMessageId: input.userMessageId, messageId: null,
      status: "running", surface: isAgentSurface(input.surface) ? input.surface : "chat",
      ...(input.kind === "image" ? { kind: "image" as const } : {}), startedAt: now, updatedAt: now,
      rounds: 0, budgetReached: false, error: null, tools: [], toolCount: 0, plan: [], subagents: [], compaction: null,
      memoryEvents: [], files: [], lastCheck: null,
      ...(input.workspacePath ? { workspacePath: input.workspacePath } : {}),
    });
    if (this.sqlite) {
      if (!this.sqlite.prepare("SELECT 1 FROM conversations WHERE id = ?").get(run.conversationId)) {
        throw new Error("Conversation not found.");
      }
      this.sqlite.prepare(`INSERT INTO runs (id, conversation_id, user_message_id, message_id, status, started_at, updated_at, record)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(run.id, run.conversationId, run.userMessageId, run.messageId, run.status, run.startedAt, run.updatedAt, JSON.stringify(run));
    } else {
      if (!this.state.conversations.some((item) => item.id === run.conversationId)) throw new Error("Conversation not found.");
      this.writeJson({ ...this.state, runs: [...this.state.runs, run] });
    }
    return structuredClone(run);
  }

  /** One run by id, or undefined. */
  getRun(id: string): RunRecord | undefined {
    if (this.sqlite) {
      const row = this.sqlite.prepare("SELECT * FROM runs WHERE id = ?").get(id) as RunRow | undefined;
      return row ? fromRunRow(row) : undefined;
    }
    const run = this.state.runs.find((item) => item.id === id);
    return run ? sanitizeRunRecord(structuredClone(run), { redact: false }) : undefined;
  }

  /**
   * Updates a run. Identity fields and the start time never change, values of the wrong type are
   * ignored, text is redacted and cut, lists are capped. Returns the stored run, or undefined.
   */
  updateRun(id: string, patch: RunPatch): RunRecord | undefined {
    const current = this.getRun(id);
    if (!current) return undefined;
    const next = applyRunPatch(current, patch);
    if (this.sqlite) {
      const changed = this.sqlite.prepare(`UPDATE runs SET message_id = ?, status = ?, updated_at = ?, record = ? WHERE id = ?`)
        .run(next.messageId, next.status, next.updatedAt, JSON.stringify(next), id).changes;
      if (!Number(changed)) return undefined;
    } else {
      this.writeJson({ ...this.state, runs: this.state.runs.map((item) => item.id === id ? next : item) });
    }
    return structuredClone(next);
  }

  /** The most recent run whose user message still exists. */
  latestRun(conversationId: string): RunRecord | undefined {
    return this.listRuns(conversationId, 1)[0];
  }

  /** The latest run's reply for this question. Null means the run saved no reply. */
  latestRunReplyId(conversationId: string, userMessageId: string): string | null | undefined {
    if (this.sqlite) {
      const row = this.sqlite.prepare(`SELECT message_id FROM runs WHERE conversation_id = ? AND user_message_id = ?
        ORDER BY started_at DESC, rowid DESC LIMIT 1`).get(conversationId, userMessageId) as
        { message_id: string | null } | undefined;
      return row?.message_id;
    }
    let latest: RunRecord | undefined;
    for (const run of this.state.runs) {
      if (run.conversationId === conversationId && run.userMessageId === userMessageId &&
          (!latest || run.startedAt >= latest.startedAt)) latest = run;
    }
    return latest?.messageId;
  }

  /**
   * The newest run that "work so far" should describe (see `runHoldsWork`), with the same order and
   * the same "user message still exists" rule as `listRuns`. Looks through every run of the
   * conversation, so any number of image or empty turns after it cannot hide it.
   */
  /**
   * The newest run with work from another chat linked to the same folder, for a new chat's brief.
   * Looks at the few most recently active chats there, so it stays cheap.
   */
  latestRunInFolder(workspacePath: string, excludeId: string, chats = 5, identity?: string): RunRecord | undefined {
    let newest: RunRecord | undefined;
    for (const chat of this.listConversationsInFolder(workspacePath, excludeId, chats, identity)) {
      // Only a run that left something to carry on from, in this folder: a plain question and
      // answer says nothing, and work a relinked chat did in another folder is not "here".
      const run = this.latestRunWithWork(chat.conversationId, (candidate) => candidate.workspacePath === workspacePath && runLeftWork(candidate));
      if (run && (!newest || run.startedAt > newest.startedAt)) newest = run;
    }
    return newest;
  }

  latestRunWithWork(conversationId: string, holdsWork: (run: RunRecord) => boolean = runHoldsWork): RunRecord | undefined {
    if (this.sqlite) {
      const page = 200;
      const statement = this.sqlite.prepare(`SELECT r.rowid AS run_rowid, r.* FROM runs r WHERE r.conversation_id = ? AND EXISTS (
          SELECT 1 FROM messages m WHERE m.id = r.user_message_id AND m.conversationId = r.conversation_id)
          AND (r.started_at < ? OR (r.started_at = ? AND r.rowid < ?))
        ORDER BY r.started_at DESC, r.rowid DESC LIMIT ?`);
      let startedAt = Number.MAX_SAFE_INTEGER;
      let rowid = Number.MAX_SAFE_INTEGER;
      for (;;) {
        const rows = statement.all(conversationId, startedAt, startedAt, rowid, page) as (RunRow & { run_rowid: number })[];
        for (const row of rows) {
          // A damaged record is skipped, not taken as the end.
          const run = fromRunRow(row);
          if (run && holdsWork(run)) return run;
        }
        if (rows.length < page) return undefined;
        const last = rows.at(-1)!;
        startedAt = Number(last.started_at);
        rowid = Number(last.run_rowid);
      }
    }
    const ids = new Set(this.state.messages.filter((message) => message.conversationId === conversationId).map((message) => message.id));
    const newestFirst = this.state.runs
      .map((run, index) => ({ run, index }))
      .filter(({ run }) => run.conversationId === conversationId && ids.has(run.userMessageId))
      .sort((a, b) => b.run.startedAt - a.run.startedAt || b.index - a.index);
    for (const { run } of newestFirst) {
      const clean = sanitizeRunRecord(structuredClone(run), { redact: false });
      if (holdsWork(clean)) return clean;
    }
    return undefined;
  }

  /** The newest `limit` runs (at most 200) whose user message still exists, oldest first. */
  listRuns(conversationId: string, limit = 50): RunRecord[] {
    const max = clampLimit(limit, 50, 200);
    if (this.sqlite) {
      const rows = this.sqlite.prepare(`SELECT r.* FROM runs r WHERE r.conversation_id = ? AND EXISTS (
          SELECT 1 FROM messages m WHERE m.id = r.user_message_id AND m.conversationId = r.conversation_id)
        ORDER BY r.started_at DESC, r.rowid DESC LIMIT ?`).all(conversationId, max) as RunRow[];
      return rows.flatMap((row) => fromRunRow(row) ?? []).reverse();
    }
    const ids = new Set(this.state.messages.filter((message) => message.conversationId === conversationId).map((message) => message.id));
    return this.state.runs
      .map((run, index) => ({ run, index }))
      .filter(({ run }) => run.conversationId === conversationId && ids.has(run.userMessageId))
      .sort((a, b) => b.run.startedAt - a.run.startedAt || b.index - a.index)
      .slice(0, max)
      .reverse()
      .map(({ run }) => sanitizeRunRecord(structuredClone(run), { redact: false }));
  }

  /** At startup: runs still marked running were cut off when the app closed. Returns how many. */
  markRunningRunsInterrupted(): number {
    if (this.sqlite) {
      return Number(this.sqlite.prepare("UPDATE runs SET status = 'interrupted' WHERE status = 'running'").run().changes);
    }
    const running = this.state.runs.filter((run) => run.status === "running").length;
    if (!running) return 0;
    this.writeJson({
      ...this.state,
      runs: this.state.runs.map((run) => run.status === "running" ? { ...run, status: "interrupted" } : run),
    });
    return running;
  }

  /* ---------------------------------------------------------------------- */
  /* Command grants                                                         */
  /* ---------------------------------------------------------------------- */

  /** Whether this exact command text was allowed for this folder. */
  hasCommandGrant(folderKey: string, command: string): boolean {
    if (typeof folderKey !== "string" || !folderKey || typeof command !== "string" || !command) return false;
    const hash = commandHash(command);
    if (this.sqlite) {
      return Boolean(this.sqlite.prepare("SELECT 1 FROM command_grants WHERE folder_key = ? AND command_hash = ?").get(folderKey, hash));
    }
    return this.state.commandGrants.some((grant) => grant.folderKey === folderKey && grant.commandHash === hash);
  }

  /** Always allows this exact command text in this folder. Stores a SHA-256 hash, never the text. */
  addCommandGrant(folderKey: string, command: string): void {
    if (typeof folderKey !== "string" || !folderKey || typeof command !== "string" || !command) return;
    const hash = commandHash(command);
    const now = Date.now();
    if (this.sqlite) {
      this.transaction(() => {
        this.sqlite!.prepare(`INSERT INTO command_grants (folder_key, command_hash, created_at) VALUES (?, ?, ?)
          ON CONFLICT (folder_key, command_hash) DO UPDATE SET created_at = excluded.created_at`).run(folderKey, hash, now);
        this.sqlite!.prepare(`DELETE FROM command_grants WHERE folder_key = ? AND rowid NOT IN (
          SELECT rowid FROM command_grants WHERE folder_key = ? ORDER BY created_at DESC, rowid DESC LIMIT ?)`)
          .run(folderKey, folderKey, MAX_COMMAND_GRANTS_PER_FOLDER);
      });
      return;
    }
    const others = this.state.commandGrants.filter((grant) => !(grant.folderKey === folderKey && grant.commandHash === hash));
    const folder = others.filter((grant) => grant.folderKey === folderKey);
    const evict = new Set(folder.length >= MAX_COMMAND_GRANTS_PER_FOLDER
      ? folder.sort((a, b) => a.createdAt - b.createdAt).slice(0, folder.length - MAX_COMMAND_GRANTS_PER_FOLDER + 1)
      : []);
    this.writeJson({
      ...this.state,
      commandGrants: [...others.filter((grant) => !evict.has(grant)), { folderKey, commandHash: hash, createdAt: now }],
    });
  }

  commandGrantCount(folderKey: string): number {
    if (!this.sqlite) return this.state.commandGrants.filter((grant) => grant.folderKey === folderKey).length;
    const row = this.sqlite.prepare("SELECT COUNT(*) AS total FROM command_grants WHERE folder_key = ?").get(folderKey) as { total: number };
    return row.total;
  }

  /** Forgets the grants for one folder, or for every folder when no key is given. */
  clearCommandGrants(folderKey?: string): void {
    if (this.sqlite) {
      if (folderKey === undefined) this.sqlite.exec("DELETE FROM command_grants");
      else this.sqlite.prepare("DELETE FROM command_grants WHERE folder_key = ?").run(folderKey);
      return;
    }
    const commandGrants = folderKey === undefined ? [] : this.state.commandGrants.filter((grant) => grant.folderKey !== folderKey);
    if (commandGrants.length === this.state.commandGrants.length) return;
    this.writeJson({ ...this.state, commandGrants });
  }

  /* ---------------------------------------------------------------------- */
  /* Connection grants                                                      */
  /* ---------------------------------------------------------------------- */

  /**
   * Whether the person said yes to the connection with this config hash. The hash covers the
   * command, its arguments, the names of its settings and its folder, so a changed entry has no
   * grant. Only the hash is stored: nothing here can start anything or names anything.
   */
  hasConnectionGrant(configHash: string): boolean {
    if (typeof configHash !== "string" || !CONNECTION_CONFIG_HASH.test(configHash)) return false;
    if (this.sqlite) return Boolean(this.sqlite.prepare("SELECT 1 FROM connection_grants WHERE config_hash = ?").get(configHash));
    return this.state.connectionGrants.some((grant) => grant.configHash === configHash);
  }

  addConnectionGrant(configHash: string): void {
    if (typeof configHash !== "string" || !CONNECTION_CONFIG_HASH.test(configHash)) return;
    const now = Date.now();
    if (this.sqlite) {
      this.transaction(() => {
        this.sqlite!.prepare(`INSERT INTO connection_grants (config_hash, created_at) VALUES (?, ?)
          ON CONFLICT (config_hash) DO UPDATE SET created_at = excluded.created_at`).run(configHash, now);
        this.sqlite!.prepare(`DELETE FROM connection_grants WHERE rowid NOT IN (
          SELECT rowid FROM connection_grants ORDER BY created_at DESC, rowid DESC LIMIT ?)`).run(MAX_CONNECTION_GRANTS);
      });
      return;
    }
    const others = this.state.connectionGrants.filter((grant) => grant.configHash !== configHash)
      .sort((a, b) => a.createdAt - b.createdAt).slice(-(MAX_CONNECTION_GRANTS - 1));
    this.writeJson({ ...this.state, connectionGrants: [...others, { configHash, createdAt: now }] });
  }

  /** Forgets one stored yes, so the connection asks again. */
  removeConnectionGrant(configHash: string): void {
    if (typeof configHash !== "string" || !configHash) return;
    if (this.sqlite) {
      this.sqlite.prepare("DELETE FROM connection_grants WHERE config_hash = ?").run(configHash);
      return;
    }
    const connectionGrants = this.state.connectionGrants.filter((grant) => grant.configHash !== configHash);
    if (connectionGrants.length !== this.state.connectionGrants.length) this.writeJson({ ...this.state, connectionGrants });
  }

  /* ---------------------------------------------------------------------- */
  /* Saved workflows                                                        */
  /* ---------------------------------------------------------------------- */

  listWorkflows(): SavedWorkflow[] {
    if (this.sqlite) {
      const rows = this.sqlite.prepare(
        "SELECT id, name, description, instructions, createdAt, updatedAt, last_used_at, use_count FROM workflows ORDER BY createdAt, rowid",
      ).all() as Array<{
        id: string; name: string; description: string; instructions: string; createdAt: number; updatedAt: number;
        last_used_at?: number | null; use_count?: number | null;
      }>;
      return rows.map((row) => ({
        id: row.id,
        name: row.name,
        description: row.description,
        instructions: row.instructions,
        createdAt: Number(row.createdAt),
        updatedAt: Number(row.updatedAt),
        ...(typeof row.last_used_at === "number" ? { lastUsedAt: Number(row.last_used_at) } : {}),
        ...(typeof row.use_count === "number" && row.use_count > 0 ? { useCount: Number(row.use_count) } : {}),
      }));
    }
    return this.state.workflows.map((workflow) => ({ ...workflow }));
  }

  /** Notes that a saved workflow was used in a chat, so freshness and popularity stay accurate. */
  recordWorkflowUsed(id: string): void {
    const now = Date.now();
    if (this.sqlite) {
      this.sqlite.prepare("UPDATE workflows SET last_used_at = ?, use_count = coalesce(use_count, 0) + 1 WHERE id = ?")
        .run(now, id);
    } else {
      const found = this.state.workflows.some((item) => item.id === id);
      if (!found) return;
      this.writeJson({
        ...this.state,
        workflows: this.state.workflows.map((item) =>
          item.id === id ? { ...item, lastUsedAt: now, useCount: (item.useCount ?? 0) + 1 } : item,
        ),
      });
    }
  }

  getWorkflow(id: string): SavedWorkflow | undefined {
    return this.listWorkflows().find((workflow) => workflow.id === id);
  }

  /** Case-insensitive lookup by name (whitespace collapsed). */
  findWorkflowByName(name: string): SavedWorkflow | undefined {
    const wanted = name.normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();
    if (!wanted) return undefined;
    return this.listWorkflows().find((workflow) => workflow.name.toLowerCase() === wanted);
  }

  createWorkflow(input: { name?: unknown; description?: unknown; instructions?: unknown }): SavedWorkflow {
    const fields = cleanWorkflowFields(input, false) as Pick<SavedWorkflow, "name" | "description" | "instructions">;
    const existing = this.listWorkflows();
    if (existing.length >= MAX_WORKFLOWS) throw new StoreValidationError(409, `You can save up to ${MAX_WORKFLOWS} workflows.`);
    if (existing.some((workflow) => workflow.name.toLowerCase() === fields.name.toLowerCase())) {
      throw new StoreValidationError(409, "A workflow with that name already exists.");
    }
    const now = Date.now();
    const workflow: SavedWorkflow = { id: `wf_${randomUUID().replaceAll("-", "").slice(0, 20)}`, ...fields, createdAt: now, updatedAt: now };
    if (this.sqlite) {
      this.sqlite.prepare("INSERT INTO workflows (id, name, description, instructions, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)")
        .run(workflow.id, workflow.name, workflow.description, workflow.instructions, now, now);
    } else {
      this.writeJson({ ...this.state, workflows: [...this.state.workflows, workflow] });
    }
    return { ...workflow };
  }

  updateWorkflow(id: string, patch: { name?: unknown; description?: unknown; instructions?: unknown }): SavedWorkflow | undefined {
    const current = this.getWorkflow(id);
    if (!current) return undefined;
    const fields = cleanWorkflowFields(patch, true);
    if (fields.name && this.listWorkflows().some((workflow) => workflow.id !== id && workflow.name.toLowerCase() === fields.name!.toLowerCase())) {
      throw new StoreValidationError(409, "A workflow with that name already exists.");
    }
    const workflow: SavedWorkflow = { ...current, ...fields, updatedAt: Date.now() };
    if (this.sqlite) {
      this.sqlite.prepare("UPDATE workflows SET name = ?, description = ?, instructions = ?, updatedAt = ? WHERE id = ?")
        .run(workflow.name, workflow.description, workflow.instructions, workflow.updatedAt, id);
    } else {
      this.writeJson({ ...this.state, workflows: this.state.workflows.map((item) => item.id === id ? workflow : item) });
    }
    return { ...workflow };
  }

  deleteWorkflow(id: string): boolean {
    if (!this.getWorkflow(id)) return false;
    if (this.sqlite) this.sqlite.prepare("DELETE FROM workflows WHERE id = ?").run(id);
    else this.writeJson({ ...this.state, workflows: this.state.workflows.filter((item) => item.id !== id) });
    return true;
  }

  /* ---------------------------------------------------------------------- */
  /* Server-side follow-up queue (T3 QueuedRunOrder pattern)                */
  /* ---------------------------------------------------------------------- */

  listQueuedMessages(conversationId: string): QueuedFollowUp[] {
    if (this.sqlite) {
      const rows = this.sqlite.prepare(
        `SELECT id, conversation_id, client_message_id, content, attachments, model_id, mode, position, status, error, created_at, updated_at
         FROM queued_messages WHERE conversation_id = ? ORDER BY position ASC, created_at ASC`,
      ).all(conversationId) as Array<{
        id: string; conversation_id: string; client_message_id: string; content: string;
        attachments: string | null; model_id: string | null; mode: string | null;
        position: number; status: "queued" | "held"; error: string | null; created_at: number; updated_at: number;
      }>;
      return rows.map((row) => ({
        id: row.id,
        conversationId: row.conversation_id,
        clientMessageId: row.client_message_id,
        content: row.content,
        attachments: parseStoredList<ChatAttachment>(row.attachments, "queued files", row.id),
        modelId: row.model_id ?? null,
        mode: row.mode === "image" ? "image" : null,
        position: Number(row.position),
        status: row.status === "held" ? "held" : "queued",
        error: row.error ?? null,
        createdAt: Number(row.created_at),
        updatedAt: Number(row.updated_at),
      }));
    }
    return (this.state.queuedMessages ?? [])
      .filter((item) => item.conversationId === conversationId)
      .sort((a, b) => a.position - b.position || a.createdAt - b.createdAt)
      .map((item) => ({ ...item, attachments: item.attachments ? item.attachments.map((file) => ({ ...file })) : null }));
  }

  getQueuedMessage(conversationId: string, queueId: string): QueuedFollowUp | undefined {
    return this.listQueuedMessages(conversationId).find((item) => item.id === queueId);
  }

  countQueuedMessages(conversationId: string): number {
    if (this.sqlite) {
      const row = this.sqlite.prepare("SELECT count(*) AS n FROM queued_messages WHERE conversation_id = ?")
        .get(conversationId) as { n: number };
      return Number(row.n);
    }
    return (this.state.queuedMessages ?? []).filter((item) => item.conversationId === conversationId).length;
  }

  enqueueMessage(input: {
    conversationId: string;
    content: string;
    attachments?: ChatAttachment[] | null;
    modelId?: string | null;
    mode?: "image" | null;
    clientMessageId?: string;
    status?: "queued" | "held";
    /** Internal recovery path for already-acknowledged steers so they are never lost even when the user queue is full. */
    bypassLimit?: boolean;
  }): QueuedFollowUp {
    const clientMessageId = input.clientMessageId?.trim() || randomUUID();
    const existingList = this.listQueuedMessages(input.conversationId);
    const duplicate = existingList.find((item) => item.clientMessageId === clientMessageId);
    if (duplicate) return duplicate;
    if (!input.bypassLimit && existingList.length >= MAX_QUEUED_PER_CONVERSATION) {
      throw new StoreValidationError(409, `You can queue up to ${MAX_QUEUED_PER_CONVERSATION} follow-up messages per chat.`);
    }
    const now = Date.now();
    const position = existingList.reduce((max, item) => Math.max(max, item.position), 0) + 1;
    const item: QueuedFollowUp = {
      id: `q_${randomUUID().replaceAll("-", "").slice(0, 16)}`,
      conversationId: input.conversationId,
      clientMessageId,
      content: input.content,
      attachments: input.attachments?.length ? input.attachments : null,
      modelId: input.modelId ?? null,
      mode: input.mode === "image" ? "image" : null,
      position,
      status: input.status === "held" ? "held" : "queued",
      error: null,
      createdAt: now,
      updatedAt: now,
    };
    if (this.sqlite) {
      this.sqlite.prepare(
        `INSERT INTO queued_messages
         (id, conversation_id, client_message_id, content, attachments, model_id, mode, position, status, error, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        item.id, item.conversationId, item.clientMessageId, item.content,
        item.attachments ? JSON.stringify(item.attachments) : null,
        item.modelId ?? null, item.mode ?? null, item.position, item.status, null, item.createdAt, item.updatedAt,
      );
    } else {
      this.writeJson({ ...this.state, queuedMessages: [...(this.state.queuedMessages ?? []), item] });
    }
    return { ...item };
  }

  updateQueuedMessage(
    conversationId: string,
    queueId: string,
    patch: { content?: string; status?: "queued" | "held"; error?: string | null },
  ): QueuedFollowUp | undefined {
    const current = this.getQueuedMessage(conversationId, queueId);
    if (!current) return undefined;
    const next: QueuedFollowUp = {
      ...current,
      ...(patch.content !== undefined ? { content: patch.content } : {}),
      ...(patch.status !== undefined ? { status: patch.status } : {}),
      ...(patch.error !== undefined ? { error: patch.error } : {}),
      updatedAt: Date.now(),
    };
    if (this.sqlite) {
      this.sqlite.prepare(
        "UPDATE queued_messages SET content = ?, status = ?, error = ?, updated_at = ? WHERE id = ? AND conversation_id = ?",
      ).run(next.content, next.status, next.error ?? null, next.updatedAt, queueId, conversationId);
    } else {
      this.writeJson({
        ...this.state,
        queuedMessages: (this.state.queuedMessages ?? []).map((item) =>
          item.id === queueId && item.conversationId === conversationId ? next : item,
        ),
      });
    }
    return next;
  }

  deleteQueuedMessage(conversationId: string, queueId: string): boolean {
    if (this.sqlite) {
      return Number(this.sqlite.prepare("DELETE FROM queued_messages WHERE id = ? AND conversation_id = ?")
        .run(queueId, conversationId).changes) > 0;
    }
    const before = this.state.queuedMessages ?? [];
    const after = before.filter((item) => !(item.id === queueId && item.conversationId === conversationId));
    if (after.length === before.length) return false;
    this.writeJson({ ...this.state, queuedMessages: after });
    return true;
  }

  /** Returns the oldest runnable (`status === "queued"`) follow-up without deleting it. */
  peekNextQueuedMessage(conversationId: string): QueuedFollowUp | undefined {
    return this.listQueuedMessages(conversationId).find((item) => item.status === "queued");
  }

  /** Atomically pops the oldest runnable (`status === "queued"`) follow-up for a conversation. */
  popNextQueuedMessage(conversationId: string): QueuedFollowUp | undefined {
    const next = this.peekNextQueuedMessage(conversationId);
    if (!next) return undefined;
    return this.deleteQueuedMessage(conversationId, next.id) ? next : undefined;
  }

  /** Marks all queued follow-ups as held (e.g. after a user Stop or failure) so they wait for the user. */
  holdQueuedMessages(conversationId: string): QueuedFollowUp[] {
    const now = Date.now();
    if (this.sqlite) {
      this.sqlite.prepare("UPDATE queued_messages SET status = 'held', updated_at = ? WHERE conversation_id = ? AND status = 'queued'")
        .run(now, conversationId);
    } else {
      const list = this.state.queuedMessages ?? [];
      if (list.some((item) => item.conversationId === conversationId && item.status === "queued")) {
        this.writeJson({
          ...this.state,
          queuedMessages: list.map((item) =>
            item.conversationId === conversationId && item.status === "queued"
              ? { ...item, status: "held" as const, updatedAt: now }
              : item,
          ),
        });
      }
    }
    return this.listQueuedMessages(conversationId);
  }

  /** At startup: follow-ups left queued when the app last quit are held so they never surprise-send after a restart. */
  holdAllQueuedMessages(): number {
    const now = Date.now();
    if (this.sqlite) {
      return Number(
        this.sqlite.prepare("UPDATE queued_messages SET status = 'held', updated_at = ? WHERE status = 'queued'")
          .run(now).changes,
      );
    }
    const list = this.state.queuedMessages ?? [];
    const queuedCount = list.filter((item) => item.status === "queued").length;
    if (queuedCount === 0) return 0;
    this.writeJson({
      ...this.state,
      queuedMessages: list.map((item) =>
        item.status === "queued" ? { ...item, status: "held" as const, updatedAt: now } : item,
      ),
    });
    return queuedCount;
  }

  /* ---------------------------------------------------------------------- */
  /* Durable file undo snapshots (survives app restarts)                    */
  /* ---------------------------------------------------------------------- */

  saveFileSnapshot(snapshot: Omit<FileSnapshotRecord, "createdAt">): void {
    const now = Date.now();
    const record: FileSnapshotRecord = { ...snapshot, createdAt: now };
    const cutoff = now - FILE_SNAPSHOT_TTL_MS;
    if (this.sqlite) {
      this.transaction(() => {
        this.sqlite!.prepare(
          `INSERT OR REPLACE INTO file_snapshots (token, root, root_dev, root_ino, path, previous, mode, applied_hash, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          record.token, record.root, record.rootDev, record.rootIno, record.path,
          record.previous, record.mode, record.appliedHash, record.createdAt,
        );
        this.sqlite!.prepare("DELETE FROM file_snapshots WHERE created_at < ?").run(cutoff);
        this.sqlite!.prepare(
          `DELETE FROM file_snapshots WHERE token NOT IN (
             SELECT token FROM file_snapshots ORDER BY created_at DESC, rowid DESC LIMIT ?
           )`,
        ).run(MAX_FILE_SNAPSHOTS);
        // Enforce total byte cap by dropping oldest snapshots once cumulative size exceeds budget.
        const rows = this.sqlite!.prepare(
          "SELECT token, COALESCE(LENGTH(CAST(previous AS BLOB)), 0) AS bytes FROM file_snapshots ORDER BY created_at DESC, rowid DESC",
        ).all() as Array<{ token: string; bytes: number }>;
        let totalBytes = 0;
        const evict: string[] = [];
        for (let i = 0; i < rows.length; i++) {
          const row = rows[i]!;
          totalBytes += Number(row.bytes) || 0;
          if (i > 0 && totalBytes > MAX_FILE_SNAPSHOT_TOTAL_BYTES) {
            evict.push(row.token);
          }
        }
        if (evict.length > 0) {
          const del = this.sqlite!.prepare("DELETE FROM file_snapshots WHERE token = ?");
          for (const token of evict) del.run(token);
        }
      });
    } else {
      const next = [...(this.state.fileSnapshots ?? []).filter((item) => item.token !== record.token && item.createdAt >= cutoff), record];
      if (next.length > MAX_FILE_SNAPSHOTS) next.splice(0, next.length - MAX_FILE_SNAPSHOTS);
      let totalBytes = 0;
      const keptReversed: FileSnapshotRecord[] = [];
      for (let i = next.length - 1; i >= 0; i--) {
        const entry = next[i]!;
        const bytes = entry.previous ? Buffer.byteLength(entry.previous, "utf8") : 0;
        totalBytes += bytes;
        if (keptReversed.length === 0 || totalBytes <= MAX_FILE_SNAPSHOT_TOTAL_BYTES) {
          keptReversed.push(entry);
        }
      }
      this.writeJson({ ...this.state, fileSnapshots: keptReversed.reverse() });
    }
  }

  getFileSnapshot(token: string): FileSnapshotRecord | undefined {
    if (this.sqlite) {
      const row = this.sqlite.prepare(
        "SELECT token, root, root_dev, root_ino, path, previous, mode, applied_hash, created_at FROM file_snapshots WHERE token = ?",
      ).get(token) as {
        token: string; root: string; root_dev: number; root_ino: number; path: string;
        previous: string | null; mode: number; applied_hash: string; created_at: number;
      } | undefined;
      if (!row) return undefined;
      return {
        token: row.token,
        root: row.root,
        rootDev: Number(row.root_dev),
        rootIno: Number(row.root_ino),
        path: row.path,
        previous: row.previous,
        mode: Number(row.mode),
        appliedHash: row.applied_hash,
        createdAt: Number(row.created_at),
      };
    }
    return (this.state.fileSnapshots ?? []).find((item) => item.token === token);
  }

  deleteFileSnapshot(token: string): void {
    if (this.sqlite) {
      this.sqlite.prepare("DELETE FROM file_snapshots WHERE token = ?").run(token);
    } else {
      const current = this.state.fileSnapshots ?? [];
      if (!current.some((item) => item.token === token)) return;
      this.writeJson({ ...this.state, fileSnapshots: current.filter((item) => item.token !== token) });
    }
  }

  library(body: Record<string, unknown>, read?: Parameters<typeof library>[2]) {
    if (!this.sqlite) throw new StoreValidationError(503, "The document library requires SQLite.");
    const run = () => library(this.sqlite!, body, read);
    return body.action === "link" || body.action === "search" ? this.transaction(run) : run();
  }

  getSettings(): StoredSettings {
    if (this.sqlite) {
      const row = this.sqlite.prepare("SELECT value FROM settings WHERE id = 1").get() as { value: string };
      let stored: unknown;
      try {
        stored = JSON.parse(row.value);
      } catch {
        stored = undefined;
      }
      if (isRecord(stored)) return normalizeSettings(stored as Partial<AppSettings>);
      if (!this.settingsDamageReported) {
        this.settingsDamageReported = true;
        console.error("Cloudless could not read its saved settings. It is using safe defaults until settings are saved again.");
      }
      return normalizeSettings(DAMAGED_SETTINGS_FALLBACK);
    }
    return normalizeSettings(this.state.settings);
  }

  updateSettings(patch: Partial<AppSettings>): StoredSettings {
    const settings = normalizeSettings({ ...this.getSettings(), ...patch });
    if (this.sqlite) {
      this.sqlite.prepare("UPDATE settings SET value = ? WHERE id = 1").run(JSON.stringify(settings));
    } else {
      this.writeJson({ ...this.state, settings });
    }
    return normalizeSettings(settings);
  }

  /**
   * The ids of the generated pictures some message still shows, or null when a message's picture
   * list cannot be read. Null means "unknown": cleanup then removes no picture at all, so a damaged
   * row never makes a picture it uses look unused, and never blocks a download or a chat delete.
   */
  listReferencedImageIds(): Set<string> | null {
    // After a fresh start the damaged backup may still point at pictures this database never saw.
    if (this.replacedDamagedStore) return null;
    const ids = new Set<string>();
    const rows = this.storedColumn("images", "images IS NOT NULL");
    for (const stored of rows) {
      const images = readCleanupList(stored);
      if (!images || images.some((image) => typeof image.id !== "string")) {
        this.reportCleanupDamage();
        return null;
      }
      for (const { id } of images) ids.add(id as string);
    }
    return ids;
  }

  /** One stored list per message, read a row at a time so large legacy rows are never all in memory. */
  private *storedColumn(column: "attachments" | "images", where: string): Generator<unknown> {
    if (!this.sqlite) {
      for (const message of this.state.messages) yield message[column];
      return;
    }
    for (const row of this.sqlite.prepare(`SELECT ${column} FROM messages WHERE ${where}`).iterate()) yield row[column];
  }

  private reportCleanupDamage(): void {
    if (this.cleanupDamageReported) return;
    this.cleanupDamageReported = true;
    console.error("Cloudless could not read the files or pictures saved with a message. It is keeping every picture until that is fixed.");
  }

  checkpointWal(): void {
    if (!this.closed) this.sqlite?.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.sqlite?.close();
  }
}
