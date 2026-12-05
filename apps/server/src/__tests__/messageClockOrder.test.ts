import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CloudlessDatabase } from "../storage/database.js";

const dirs: string[] = [];

function openDb(kind: "sqlite" | "json"): CloudlessDatabase {
  const dir = mkdtempSync(path.join(os.tmpdir(), "cloudless-clock-"));
  dirs.push(dir);
  const file = path.join(dir, "cloudless.db");
  if (kind === "json") writeFileSync(`${file}.json`, JSON.stringify({ conversations: [], messages: [], settings: {} }));
  return new CloudlessDatabase(file);
}

afterEach(() => {
  vi.useRealTimers();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const HOUR = 60 * 60 * 1000;

describe("messages saved after the computer's clock moves back", () => {
  it.each(["sqlite", "json"] as const)("stay after the older messages, and editing one keeps the older chat (%s)", (kind) => {
    const db = openDb(kind);
    try {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(Date.UTC(2026, 11, 5, 12));
      const chat = db.createConversation("m");
      db.addMessage({ conversationId: chat.id, role: "user", content: "old question" });
      const oldAnswer = db.addMessage({ conversationId: chat.id, role: "assistant", content: "old answer" });

      // The clock is corrected (a manual change, a dual-boot clock mismatch, a restored VM).
      vi.setSystemTime(Date.UTC(2026, 11, 5, 12) - HOUR);
      const question = db.addMessage({ conversationId: chat.id, role: "user", content: "new question" });
      const answer = db.addMessage({ conversationId: chat.id, role: "assistant", content: "new answer" });

      expect(question.createdAt).toBeGreaterThanOrEqual(oldAnswer.createdAt);
      expect(answer.createdAt).toBeGreaterThanOrEqual(question.createdAt);
      expect(db.listMessages(chat.id).map((message) => message.content))
        .toEqual(["old question", "old answer", "new question", "new answer"]);
      // What the caller got back is what was stored.
      expect(db.getMessage(chat.id, question.id)?.createdAt).toBe(question.createdAt);

      // Asking the newest question again removes only its own reply.
      db.deleteMessagesAfter(chat.id, question.id);
      expect(db.listMessages(chat.id).map((message) => message.content))
        .toEqual(["old question", "old answer", "new question"]);

      // Editing the newest question keeps everything said before it.
      db.addMessage({ conversationId: chat.id, role: "assistant", content: "another answer" });
      db.replaceMessageAndTruncateAfter(chat.id, question.id, "new question, edited");
      expect(db.listMessages(chat.id).map((message) => message.content))
        .toEqual(["old question", "old answer", "new question, edited"]);
    } finally {
      db.close();
    }
  });

  it.each(["sqlite", "json"] as const)("keeps a time the caller chose, and other chats do not hold a chat back (%s)", (kind) => {
    const db = openDb(kind);
    try {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(10_000);
      const first = db.createConversation("m");
      db.addMessage({ conversationId: first.id, role: "user", content: "later chat", createdAt: 50_000 });
      const second = db.createConversation("m");
      expect(db.addMessage({ conversationId: second.id, role: "user", content: "hello" }).createdAt).toBe(10_000);
      expect(db.addMessage({ conversationId: first.id, role: "user", content: "set", createdAt: 7 }).createdAt).toBe(7);
    } finally {
      db.close();
    }
  });
});
