import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { AppSettings, ChatMessage, Conversation } from "@cloudless/shared";

const defaultSettings: AppSettings = {
  theme: "system",
  defaultModelId: null,
  autoSetupCompleted: false,
  systemPrompt: "",
  localApiEnabled: false,
  temperature: 0.7,
};

type StoredConversation = Omit<Conversation, "messageCount" | "lastMessagePreview">;
type ConversationPatch = Partial<Pick<Conversation, "title" | "modelId" | "pinned">>;
type NewMessage = Pick<ChatMessage, "conversationId" | "role" | "content"> &
  Partial<Omit<ChatMessage, "conversationId" | "role" | "content">>;
type JsonStore = { conversations: StoredConversation[]; messages: ChatMessage[]; settings: AppSettings };
type ConversationRow = Omit<Conversation, "pinned"> & { pinned: number };
type MessageRow = Omit<ChatMessage, "aborted"> & { aborted: number };

const conversationSelect = `
  SELECT c.*,
    (SELECT count(*) FROM messages WHERE conversationId = c.id) AS messageCount,
    coalesce((SELECT content FROM messages WHERE conversationId = c.id
      ORDER BY createdAt DESC, rowid DESC LIMIT 1), '') AS lastMessagePreview
  FROM conversations c`;

function fromConversationRow(row: unknown): Conversation {
  const conversation = row as ConversationRow;
  return { ...conversation, pinned: Boolean(conversation.pinned), lastMessagePreview: preview(conversation.lastMessagePreview) };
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
      this.json = { ...data, settings: { ...defaultSettings, ...data.settings } };
      return;
    }

    this.sqlite = new SQLite(dbPath);
    try {
      this.sqlite.exec(`
        PRAGMA foreign_keys = ON;
        PRAGMA journal_mode = WAL;
        PRAGMA busy_timeout = 5000;
        CREATE TABLE IF NOT EXISTS conversations (
          id TEXT PRIMARY KEY, title TEXT NOT NULL, modelId TEXT NOT NULL,
          createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL, pinned INTEGER NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS messages (
          id TEXT PRIMARY KEY, conversationId TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
          role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system')), content TEXT NOT NULL,
          reasoning TEXT, reasoningDurationMs REAL, modelId TEXT, createdAt INTEGER NOT NULL,
          tokensPerSecond REAL, aborted INTEGER NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS messages_conversation_created ON messages(conversationId, createdAt);
        CREATE TABLE IF NOT EXISTS settings (id INTEGER PRIMARY KEY CHECK (id = 1), value TEXT NOT NULL) STRICT;
      `);
      this.sqlite.prepare("INSERT OR IGNORE INTO settings VALUES (1, ?)").run(JSON.stringify(defaultSettings));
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
    const messages = this.listMessages(conversation.id);
    return {
      ...conversation,
      messageCount: messages.length,
      lastMessagePreview: preview(messages.at(-1)?.content ?? ""),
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
    return this.state.conversations
      .slice().reverse()
      .filter((conversation) => !query || conversation.title.toLowerCase().includes(query) ||
        this.state.messages.some((message) => message.conversationId === conversation.id &&
          message.content.toLowerCase().includes(query)))
      .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt)
      .map((conversation) => this.describe(conversation));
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
      id: randomUUID(), title, modelId, createdAt: now, updatedAt: now, pinned: false,
    };
    if (this.sqlite) {
      this.sqlite.prepare("INSERT INTO conversations VALUES (?, ?, ?, ?, ?, 0)")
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
      updatedAt: Date.now(),
    };
    if (this.sqlite) {
      this.sqlite.prepare("UPDATE conversations SET title = ?, modelId = ?, pinned = ?, updatedAt = ? WHERE id = ?")
        .run(next.title, next.modelId, Number(next.pinned), next.updatedAt, id);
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
      return rows.map((row) => ({ ...row, aborted: Boolean(row.aborted) }));
    }
    return this.state.messages.filter((item) => item.conversationId === conversationId)
      .sort((a, b) => a.createdAt - b.createdAt).map((item) => ({ ...item }));
  }

  addMessage(input: NewMessage): ChatMessage {
    const message: ChatMessage = {
      id: input.id ?? randomUUID(), conversationId: input.conversationId, role: input.role,
      content: input.content, reasoning: input.reasoning ?? null,
      reasoningDurationMs: input.reasoningDurationMs ?? null, modelId: input.modelId ?? null,
      createdAt: input.createdAt ?? Date.now(), tokensPerSecond: input.tokensPerSecond ?? null,
      aborted: input.aborted ?? false,
    };
    const now = Date.now();
    if (this.sqlite) {
      this.transaction(() => {
        this.sqlite!.prepare("INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
          .run(message.id, message.conversationId, message.role, message.content, message.reasoning,
            message.reasoningDurationMs, message.modelId, message.createdAt, message.tokensPerSecond, Number(message.aborted));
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
    return message;
  }

  /** Retain the anchor message and delete every later message in its conversation. */
  deleteMessagesAfter(conversationId: string, messageId: string): void {
    const messages = this.listMessages(conversationId);
    const anchor = messages.findIndex((message) => message.id === messageId);
    if (anchor < 0 || anchor === messages.length - 1) return;
    const later = new Set(messages.slice(anchor + 1).map((message) => message.id));
    const now = Date.now();
    if (this.sqlite) {
      this.transaction(() => {
        const remove = this.sqlite!.prepare("DELETE FROM messages WHERE conversationId = ? AND id = ?");
        for (const id of later) remove.run(conversationId, id);
        this.sqlite!.prepare("UPDATE conversations SET updatedAt = ? WHERE id = ?").run(now, conversationId);
      });
    } else {
      this.writeJson({
        ...this.state, messages: this.state.messages.filter((message) => !later.has(message.id)),
        conversations: this.state.conversations.map((item) =>
          item.id === conversationId ? { ...item, updatedAt: now } : item),
      });
    }
  }

  getSettings(): AppSettings {
    if (this.sqlite) {
      const row = this.sqlite.prepare("SELECT value FROM settings WHERE id = 1").get() as { value: string };
      return { ...defaultSettings, ...JSON.parse(row.value) as AppSettings };
    }
    return { ...this.state.settings };
  }

  updateSettings(patch: Partial<AppSettings>): AppSettings {
    const settings = { ...this.getSettings(), ...patch };
    if (this.sqlite) {
      this.sqlite.prepare("UPDATE settings SET value = ? WHERE id = 1").run(JSON.stringify(settings));
    } else {
      this.writeJson({ ...this.state, settings });
    }
    return { ...settings };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.sqlite?.close();
  }
}
