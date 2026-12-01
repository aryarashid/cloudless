import type { ChatAttachment } from "@cloudless/shared";

import { mergeAttachments, mergeProblems } from "./attachments";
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
/** Files still being read for each draft. A draft is not sent while this is above zero. */
const readsInFlight = new Map<string, number>();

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

/**
 * Changes a draft's files in one step, from what is attached at this moment. Files are read in the
 * background, and two reads can finish in either order, so each adds to the latest list instead of
 * to the one it saw when it began.
 */
export function updateDraftAttachments(
  conversationKey: string,
  update: (current: ChatAttachment[]) => ChatAttachment[],
): ChatAttachment[] {
  const next = update(loadDraftAttachments(conversationKey));
  saveDraftAttachments(conversationKey, next);
  return next;
}

/**
 * Adds files to a draft, held to the limits of one message as they stand when the files arrive.
 * Returns the draft's new list and a note for each kind of file that found no room. `first` puts
 * the new files ahead of the ones already there, for a message brought back to be edited.
 */
export function addDraftAttachments(
  conversationKey: string,
  added: readonly ChatAttachment[],
  { first = false }: { first?: boolean } = {},
): { attachments: ChatAttachment[]; problems: string[] } {
  let problems: string[] = [];
  const attachments = updateDraftAttachments(conversationKey, (current) => {
    const merged = first ? mergeAttachments(added, current) : mergeAttachments(current, added);
    problems = mergeProblems(merged);
    return merged.attachments;
  });
  return { attachments, problems };
}

/**
 * Notes that files are being read for a draft. Call what comes back when the read ends, however it
 * ends. Batches overlap and finish in any order, so each one takes away only what it added.
 */
export function beginDraftRead(conversationKey: string, files: number): () => void {
  const count = Math.max(0, Math.floor(files));
  readsInFlight.set(conversationKey, draftReadsInFlight(conversationKey) + count);
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    const left = draftReadsInFlight(conversationKey) - count;
    if (left > 0) readsInFlight.set(conversationKey, left);
    else readsInFlight.delete(conversationKey);
  };
}

/** How many files a draft is still waiting on. Asked at the moment of sending, not at the last render. */
export function draftReadsInFlight(conversationKey: string): number {
  return readsInFlight.get(conversationKey) ?? 0;
}

export function clearDraft(conversationKey: string): void {
  saveDraftText(conversationKey, "");
  memoryAttachments.delete(conversationKey);
}

/**
 * Hands a draft to another conversation, text and files. Used when the unsent "new chat" becomes a
 * real one by a route other than sending (linking a folder, picking a starter), so what was being
 * written stays in the chat it was written in. A draft with nothing in it moves nothing.
 */
export function moveDraft(fromKey: string, toKey: string): void {
  if (fromKey === toKey) return;
  const text = loadDraftText(fromKey);
  const files = loadDraftAttachments(fromKey);
  if (!text && files.length === 0) return;
  if (text) saveDraftText(toKey, text);
  if (files.length > 0) saveDraftAttachments(toKey, files);
  clearDraft(fromKey);
}

export function resetDraftStoreForTests(): void {
  memoryAttachments.clear();
  readsInFlight.clear();
  writeStored(STORAGE_KEY, "");
}
