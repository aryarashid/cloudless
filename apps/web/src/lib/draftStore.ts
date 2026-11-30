import type { ChatAttachment } from "@cloudless/shared";

import { readStored, writeStored } from "./utils";

const STORAGE_KEY = "cloudless:drafts:v1";
const MAX_DRAFTS = 50;

/** Key for a new unsent conversation's draft. */
export const NEW_CHAT_DRAFT_KEY = "__new__";

interface StoredDraft {
  text: string;
  updatedAt: number;
}

type DraftMap = Record<string, StoredDraft>;

const memoryAttachments = new Map<string, ChatAttachment[]>();

function readMap(): DraftMap {
  const raw = readStored(STORAGE_KEY);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: DraftMap = {};
    for (const [key, entry] of Object.entries(parsed as Record<string, unknown>)) {
      if (
        entry &&
        typeof entry === "object" &&
        typeof (entry as StoredDraft).text === "string" &&
        typeof (entry as StoredDraft).updatedAt === "number" &&
        (entry as StoredDraft).text.length > 0
      ) {
        out[key] = { text: (entry as StoredDraft).text, updatedAt: (entry as StoredDraft).updatedAt };
      }
    }
    return out;
  } catch {
    return {};
  }
}

function writeMap(map: DraftMap): void {
  const entries = Object.entries(map);
  if (entries.length === 0) {
    writeStored(STORAGE_KEY, "");
    return;
  }
  if (entries.length > MAX_DRAFTS) {
    entries.sort((a, b) => b[1].updatedAt - a[1].updatedAt);
    entries.length = MAX_DRAFTS;
  }
  writeStored(STORAGE_KEY, JSON.stringify(Object.fromEntries(entries)));
}

export function loadDraftText(conversationKey: string): string {
  return readMap()[conversationKey]?.text ?? "";
}

export function saveDraftText(conversationKey: string, text: string): void {
  const map = readMap();
  if (!text) {
    if (conversationKey in map) {
      delete map[conversationKey];
      writeMap(map);
    }
    return;
  }
  map[conversationKey] = { text, updatedAt: Date.now() };
  writeMap(map);
}

export function loadDraftAttachments(conversationKey: string): ChatAttachment[] {
  return memoryAttachments.get(conversationKey) ?? [];
}

export function saveDraftAttachments(conversationKey: string, attachments: ChatAttachment[]): void {
  if (attachments.length === 0) {
    memoryAttachments.delete(conversationKey);
  } else {
    memoryAttachments.set(conversationKey, attachments);
  }
}

export function clearDraft(conversationKey: string): void {
  saveDraftText(conversationKey, "");
  memoryAttachments.delete(conversationKey);
}

export function resetDraftStoreForTests(): void {
  memoryAttachments.clear();
  writeStored(STORAGE_KEY, "");
}
