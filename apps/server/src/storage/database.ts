import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { AppSettings, ChatAttachment, ChatMessage, Conversation, GeneratedImage } from "@cloudless/shared";

type StoredSettings = AppSettings & { dismissedModelIds: string[] };

const defaultSettings: StoredSettings = {
  theme: "system",
  defaultModelId: null,
  autoSetupCompleted: false,
  dismissedModelIds: [],
  systemPrompt: "",
  localApiEnabled: false,
  webAccessEnabled: true,
  temperature: 0.7,
  storageBudgetGB: 0,
  autoCleanupEnabled: true,
};

type StoredConversation = Omit<Conversation, "messageCount" | "lastMessagePreview">;
type ConversationPatch = Partial<Pick<Conversation, "title" | "modelId" | "pinned" | "workspacePath">>;
type NewMessage = Pick<ChatMessage, "conversationId" | "role" | "content"> &
  Partial<Omit<ChatMessage, "conversationId" | "role" | "content">>;
type JsonStore = { conversations: StoredConversation[]; messages: ChatMessage[]; settings: StoredSettings };

function normalizeSettings(settings?: Partial<AppSettings>): StoredSettings {
  const ids = settings?.dismissedModelIds;
  return { ...defaultSettings, ...settings, dismissedModelIds: Array.isArray(ids) ? [...ids] : [] };
}
type ConversationRow = Omit<Conversation, "pinned" | "workspacePath"> & { pinned: number; workspace_path: string | null };
type MessageRow = Omit<ChatMessage, "aborted" | "attachments" | "images"> & {
  aborted: number; attachments: string | null; images: string | null;
};
type MessagePosition = { rowid: number; createdAt: number };

const conversationSelect = `
  SELECT c.*,
    (SELECT count(*) FROM messages WHERE conversationId = c.id) AS messageCount,
    coalesce((SELECT content FROM messages WHERE conversationId = c.id
      ORDER BY createdAt DESC, rowid DESC LIMIT 1), '') AS lastMessagePreview
  FROM conversations c`;

function fromConversationRow(row: unknown): Conversation {
  const { workspace_path: workspacePath, pinned, ...conversation } = row as ConversationRow;
  return { ...conversation, workspacePath, pinned: Boolean(pinned), lastMessagePreview: preview(conversation.lastMessagePreview) };
}

function fromMessageRow({ attachments, images, aborted, ...row }: MessageRow): ChatMessage {
  return {
    ...row, aborted: Boolean(aborted),
    attachments: attachments === null ? null : JSON.parse(attachments) as ChatAttachment[],
    images: images === null ? null : JSON.parse(images) as GeneratedImage[],
  };
}

function cloneMessage(message: ChatMessage): ChatMessage {
  return {
    ...message,
    attachments: message.attachments?.map((attachment) => ({ ...attachment })) ?? null,
    images: message.images?.map((image) => ({ ...image })) ?? null,
  };
}

function preview(content: string): string {
  return content.replace(/\s+/g, " ").trim().slice(0, 160);
}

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

export class CloudlessDatabase {
  private readonly sqlite?: DatabaseSync;
  private readonly jsonPath: string;
  private json?: JsonStore;
  private closed = false;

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
      const data: JsonStore = jsonExists
        ? JSON.parse(readFileSync(this.jsonPath, "utf8")) as JsonStore
        : { conversations: [], messages: [], settings: defaultSettings };
      this.json = {
        ...data,
        conversations: data.conversations.map((conversation) => ({ ...conversation, workspacePath: conversation.workspacePath ?? null })),
        settings: normalizeSettings(data.settings),
      };
      return;
    }

    this.sqlite = new SQLite(dbPath);
    try {
      this.sqlite.exec(`
        PRAGMA busy_timeout = 5000;
        PRAGMA foreign_keys = ON;
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
      `);
      this.transaction(() => {
        this.sqlite!.exec(`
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
        `);
        const columns = this.sqlite!.prepare("PRAGMA table_info(messages)").all();
        if (!columns.some((column) => column.name === "attachments")) {
          this.sqlite!.exec("ALTER TABLE messages ADD COLUMN attachments TEXT");
        }
        if (!columns.some((column) => column.name === "images")) {
          this.sqlite!.exec("ALTER TABLE messages ADD COLUMN images TEXT");
        }
        if (!this.sqlite!.prepare("PRAGMA table_info(conversations)").all().some((column) => column.name === "workspace_path")) {
          this.sqlite!.exec("ALTER TABLE conversations ADD COLUMN workspace_path TEXT");
        }
        this.sqlite!.prepare("INSERT OR IGNORE INTO settings VALUES (1, ?)").run(JSON.stringify(defaultSettings));
      });
    } catch (error) {
      this.sqlite.close();
      throw error;
    }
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
    return {
      ...conversation,
      messageCount: count,
      lastMessagePreview: preview(last?.content ?? ""),
    };
  }

  listConversations(search?: string): Conversation[] {
    const query = search?.trim().toLowerCase();
    if (this.sqlite) {
      const where = query ? `WHERE instr(lower(c.title), ?) > 0 OR EXISTS (
        SELECT 1 FROM messages m WHERE m.conversationId = c.id AND instr(lower(m.content), ?) > 0
      )` : "";
      const statement = this.sqlite.prepare(`${conversationSelect} ${where}
        ORDER BY c.pinned DESC, c.updatedAt DESC, c.rowid DESC`);
      return (query ? statement.all(query, query) : statement.all()).map(fromConversationRow);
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
        return {
          ...conversation, messageCount: summary?.count ?? 0,
          lastMessagePreview: preview(summary?.last.content ?? ""),
        };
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

  createConversation(modelId: string, title = "New chat"): Conversation {
    const now = Date.now();
    const conversation: StoredConversation = {
      id: randomUUID(), title, modelId, createdAt: now, updatedAt: now, pinned: false, workspacePath: null,
    };
    if (this.sqlite) {
      this.sqlite.prepare("INSERT INTO conversations (id, title, modelId, createdAt, updatedAt, pinned) VALUES (?, ?, ?, ?, ?, 0)")
        .run(conversation.id, title, modelId, now, now);
    } else {
      this.writeJson({ ...this.state, conversations: [...this.state.conversations, conversation] });
    }
    return { ...conversation, messageCount: 0, lastMessagePreview: "" };
  }

  updateConversation(id: string, patch: ConversationPatch): Conversation | undefined {
    const current = this.getConversation(id);
    if (!current || Object.keys(patch).length === 0) return current;
    const next = {
      ...current,
      title: patch.title ?? current.title,
      modelId: patch.modelId ?? current.modelId,
      pinned: patch.pinned ?? current.pinned,
      workspacePath: patch.workspacePath === undefined ? current.workspacePath ?? null : patch.workspacePath,
      updatedAt: Date.now(),
    };
    if (this.sqlite) {
      this.sqlite.prepare("UPDATE conversations SET title = ?, modelId = ?, pinned = ?, workspace_path = ?, updatedAt = ? WHERE id = ?")
        .run(next.title, next.modelId, Number(next.pinned), next.workspacePath, next.updatedAt, id);
    } else {
      const { messageCount: _count, lastMessagePreview: _preview, ...stored } = next;
      this.writeJson({ ...this.state, conversations: this.state.conversations.map((item) => item.id === id ? stored : item) });
    }
    return next;
  }

  deleteConversation(id: string): void {
    if (this.sqlite) {
      this.sqlite.prepare("DELETE FROM conversations WHERE id = ?").run(id);
    } else {
      this.writeJson({
        ...this.state,
        conversations: this.state.conversations.filter((item) => item.id !== id),
        messages: this.state.messages.filter((item) => item.conversationId !== id),
      });
    }
  }

  listMessages(conversationId: string): ChatMessage[] {
    if (this.sqlite) {
      const rows = this.sqlite.prepare("SELECT * FROM messages WHERE conversationId = ? ORDER BY createdAt, rowid")
        .all(conversationId) as unknown as MessageRow[];
      return rows.map(fromMessageRow);
    }
    return this.state.messages.filter((item) => item.conversationId === conversationId)
      .sort((a, b) => a.createdAt - b.createdAt).map(cloneMessage);
  }

  hasMessage(conversationId: string, messageId: string): boolean {
    if (this.sqlite) {
      return Boolean(this.sqlite.prepare("SELECT 1 FROM messages WHERE conversationId = ? AND id = ?")
        .get(conversationId, messageId));
    }
    return this.jsonPosition(conversationId, messageId) !== -1;
  }

  addMessage(input: NewMessage): ChatMessage {
    const message: ChatMessage = {
      id: input.id ?? randomUUID(), conversationId: input.conversationId, role: input.role,
      content: input.content, attachments: input.attachments?.map((attachment) => ({ ...attachment })) ?? null,
      images: input.images?.map((image) => ({ ...image })) ?? null,
      reasoning: input.reasoning ?? null,
      reasoningDurationMs: input.reasoningDurationMs ?? null, modelId: input.modelId ?? null,
      createdAt: input.createdAt ?? Date.now(), tokensPerSecond: input.tokensPerSecond ?? null,
      aborted: input.aborted ?? false,
    };
    const now = Date.now();
    if (this.sqlite) {
      this.transaction(() => {
        this.sqlite!.prepare(`INSERT INTO messages
          (id, conversationId, role, content, reasoning, reasoningDurationMs, modelId, createdAt, tokensPerSecond, aborted, attachments, images)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(message.id, message.conversationId, message.role, message.content, message.reasoning,
            message.reasoningDurationMs, message.modelId, message.createdAt, message.tokensPerSecond,
            Number(message.aborted), message.attachments ? JSON.stringify(message.attachments) : null,
            message.images ? JSON.stringify(message.images) : null);
        this.sqlite!.prepare("UPDATE conversations SET updatedAt = ? WHERE id = ?").run(now, message.conversationId);
      });
    } else {
      if (!this.state.conversations.some((item) => item.id === message.conversationId)) {
        throw new Error("Conversation not found.");
      }
      if (this.state.messages.some((item) => item.id === message.id)) throw new Error("Message ID already exists.");
      this.writeJson({
        ...this.state,
        conversations: this.state.conversations.map((item) =>
          item.id === message.conversationId ? { ...item, updatedAt: now } : item),
        messages: [...this.state.messages, message],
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
          this.sqlite!.prepare("UPDATE conversations SET updatedAt = ? WHERE id = ?").run(now, conversationId);
        }
      });
    } else {
      const index = this.jsonPosition(conversationId, messageId);
      if (index < 0) return;
      const messages = this.jsonMessagesThrough(conversationId, index);
      if (messages.length === this.state.messages.length) return;
      this.writeJson({
        ...this.state, messages,
        conversations: this.state.conversations.map((item) =>
          item.id === conversationId ? { ...item, updatedAt: now } : item),
      });
    }
  }

  replaceMessageAndTruncateAfter(
    conversationId: string, messageId: string, content: string, attachments?: ChatAttachment[] | null,
  ): ChatMessage | undefined {
    const now = Date.now();
    if (this.sqlite) {
      return this.transaction(() => {
        const anchor = this.sqlite!.prepare(`SELECT rowid, createdAt FROM messages
          WHERE conversationId = ? AND id = ? AND role = 'user'`).get(conversationId, messageId) as MessagePosition | undefined;
        if (!anchor) return;
        const row = this.sqlite!.prepare("UPDATE messages SET content = ?, attachments = ? WHERE rowid = ? RETURNING *")
          .get(content, attachments ? JSON.stringify(attachments) : null, anchor.rowid) as unknown as MessageRow;
        this.deleteSqliteMessagesAfter(conversationId, anchor);
        this.sqlite!.prepare("UPDATE conversations SET updatedAt = ? WHERE id = ?").run(now, conversationId);
        return fromMessageRow(row);
      });
    }
    const index = this.jsonPosition(conversationId, messageId);
    const anchor = this.state.messages[index];
    if (anchor?.role !== "user") return;
    const message = cloneMessage({ ...anchor, content, attachments });
    this.writeJson({
      ...this.state,
      messages: this.jsonMessagesThrough(conversationId, index).map((item) => item === anchor ? message : item),
      conversations: this.state.conversations.map((item) =>
        item.id === conversationId ? { ...item, updatedAt: now } : item),
    });
    return cloneMessage(message);
  }

  getSettings(): StoredSettings {
    if (this.sqlite) {
      const row = this.sqlite.prepare("SELECT value FROM settings WHERE id = 1").get() as { value: string };
      return normalizeSettings(JSON.parse(row.value) as AppSettings);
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

  listReferencedImageIds(): Set<string> {
    const ids = new Set<string>();
    if (this.sqlite) {
      for (const row of this.sqlite.prepare("SELECT images FROM messages WHERE images IS NOT NULL").iterate()) {
        for (const { id } of JSON.parse(row.images as string) as GeneratedImage[]) ids.add(id);
      }
    } else {
      for (const message of this.state.messages) {
        for (const { id } of message.images ?? []) ids.add(id);
      }
    }
    return ids;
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
