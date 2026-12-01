import type { ChatAttachment } from "@cloudless/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  createPastedTextAttachment,
  LARGE_PASTE_CHARS,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENTS,
} from "../attachments";
import {
  addDraftAttachments,
  beginDraftRead,
  clearDraft,
  draftDocumentsInFlight,
  draftReadsInFlight,
  loadDraftAttachments,
  loadDraftText,
  NEW_CHAT_DRAFT_KEY,
  resetDraftStoreForTests,
  saveDraftAttachments,
  saveDraftText,
  moveDraft,
} from "../draftStore";

function installMemoryStorage(): void {
  const store = new Map<string, string>();
  const storage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, String(value));
    },
    removeItem: (key: string) => {
      store.delete(key);
    },
    clear: () => {
      store.clear();
    },
  };
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: storage });
  Object.defineProperty(globalThis, "window", { configurable: true, value: { localStorage: storage } });
}

describe("draftStore", () => {
  beforeEach(() => {
    installMemoryStorage();
    resetDraftStoreForTests();
  });

  afterEach(() => {
    resetDraftStoreForTests();
  });

  it("isolates text and attachment drafts per conversation", () => {
    const fileA: ChatAttachment = { name: "notes.txt", size: 12, content: "hello notes\n" };
    saveDraftText("chat-a", "Draft for A");
    saveDraftAttachments("chat-a", [fileA]);
    saveDraftText("chat-b", "Draft for B");
    saveDraftText(NEW_CHAT_DRAFT_KEY, "Fresh chat draft");

    expect(loadDraftText("chat-a")).toBe("Draft for A");
    expect(loadDraftAttachments("chat-a")).toEqual([fileA]);
    expect(loadDraftText("chat-b")).toBe("Draft for B");
    expect(loadDraftAttachments("chat-b")).toEqual([]);
    expect(loadDraftText(NEW_CHAT_DRAFT_KEY)).toBe("Fresh chat draft");

    clearDraft("chat-a");
    expect(loadDraftText("chat-a")).toBe("");
    expect(loadDraftAttachments("chat-a")).toEqual([]);
    expect(loadDraftText("chat-b")).toBe("Draft for B");
  });

  it("moves an unsent draft to the chat it now belongs to", () => {
    const file = { name: "notes.txt", size: 5, content: "hello" };
    saveDraftText(NEW_CHAT_DRAFT_KEY, "Half-written thought");
    saveDraftAttachments(NEW_CHAT_DRAFT_KEY, [file]);

    moveDraft(NEW_CHAT_DRAFT_KEY, "chat-new");
    expect(loadDraftText("chat-new")).toBe("Half-written thought");
    expect(loadDraftAttachments("chat-new")).toEqual([file]);
    expect(loadDraftText(NEW_CHAT_DRAFT_KEY)).toBe("");
    expect(loadDraftAttachments(NEW_CHAT_DRAFT_KEY)).toEqual([]);

    // Nothing to move leaves the destination's own draft alone.
    saveDraftText("chat-b", "Draft for B");
    moveDraft(NEW_CHAT_DRAFT_KEY, "chat-b");
    expect(loadDraftText("chat-b")).toBe("Draft for B");
    moveDraft("chat-b", "chat-b");
    expect(loadDraftText("chat-b")).toBe("Draft for B");
  });

  it("takes files still being read along when a draft moves", () => {
    const file = { name: "report.pdf", size: 5, content: "hello" };
    const read = beginDraftRead(NEW_CHAT_DRAFT_KEY, 2, 1);
    expect(read.key).toBe(NEW_CHAT_DRAFT_KEY);

    // Nothing is typed or attached yet. The read alone is enough to move.
    moveDraft(NEW_CHAT_DRAFT_KEY, "chat-new");
    expect(read.key).toBe("chat-new");
    expect(draftReadsInFlight("chat-new")).toBe(2);
    expect(draftDocumentsInFlight("chat-new")).toBe(1);
    expect(draftReadsInFlight(NEW_CHAT_DRAFT_KEY)).toBe(0);
    expect(draftDocumentsInFlight(NEW_CHAT_DRAFT_KEY)).toBe(0);

    // A read begun for the next new chat stays with it.
    const later = beginDraftRead(NEW_CHAT_DRAFT_KEY, 1);
    addDraftAttachments(read.key, [file]);
    read();
    expect(loadDraftAttachments("chat-new")).toEqual([file]);
    expect(loadDraftAttachments(NEW_CHAT_DRAFT_KEY)).toEqual([]);
    expect(draftReadsInFlight("chat-new")).toBe(0);
    expect(draftDocumentsInFlight("chat-new")).toBe(0);
    expect(draftReadsInFlight(NEW_CHAT_DRAFT_KEY)).toBe(1);
    later();
    expect(draftReadsInFlight(NEW_CHAT_DRAFT_KEY)).toBe(0);
  });

  it("recovers cleanly from corrupt localStorage data", () => {
    globalThis.localStorage.setItem("cloudless:drafts:v1", "{not valid json");
    expect(loadDraftText("chat-a")).toBe("");
    saveDraftText("chat-a", "Recovered");
    expect(loadDraftText("chat-a")).toBe("Recovered");
  });
});

describe("createPastedTextAttachment", () => {
  it("keeps short pastes inline and converts long pastes into numbered text chips", () => {
    expect(createPastedTextAttachment("short message", [])).toBeNull();
    expect(createPastedTextAttachment(" ".repeat(LARGE_PASTE_CHARS + 50), [])).toBeNull();

    const longText = "line of log output\n".repeat(Math.ceil(LARGE_PASTE_CHARS / 19));
    const first = createPastedTextAttachment(longText, []);
    expect(first).not.toBeNull();
    expect(first?.name).toBe("Pasted text.txt");
    expect(first?.mimeType).toBe("text/plain");
    expect(first?.size).toBe(new TextEncoder().encode(longText).byteLength);

    const second = createPastedTextAttachment(longText, first ? [first] : []);
    expect(second?.name).toBe("Pasted text 2.txt");

    // Leaves paste inline when attachment cap or max byte cap is exceeded.
    const full = Array.from({ length: MAX_ATTACHMENTS }, (_, i) => ({
      name: `f${i}.txt`,
      size: 10,
      content: "0123456789",
    }));
    expect(createPastedTextAttachment(longText, full)).toBeNull();
    expect(createPastedTextAttachment("x".repeat(MAX_ATTACHMENT_BYTES + 10), [])).toBeNull();
  });
});
