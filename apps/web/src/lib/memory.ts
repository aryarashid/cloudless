import type { MemoryCategory, MemoryEntry, MemorySnapshot } from "@cloudless/shared";

import { MEMORY_LIMITS } from "./api";

export const MEMORY_SECTIONS: readonly { category: MemoryCategory; title: string; hint: string; placeholder: string }[] = [
  {
    category: "preferences",
    title: "About you",
    hint: "Who you are and how you like things done.",
    placeholder: "For example: I prefer short answers with examples.",
  },
  {
    category: "notes",
    title: "Notes",
    hint: "Things worth keeping about your projects and work.",
    placeholder: "For example: The shop site is built with Astro.",
  },
];

export interface MemoryMeter {
  used: number;
  limit: number;
  /** What is being typed would not fit. */
  over: boolean;
  /** Close enough to full that it is worth a glance. */
  near: boolean;
}

/**
 * How full one kind of memory is, counting what is being typed right now. It starts from the
 * server's own count and swaps the edited entry's saved words for the draft, so the number agrees
 * with the server however it counts.
 */
export function memoryMeter(
  snapshot: MemorySnapshot | null,
  category: MemoryCategory,
  draft = "",
  editing?: Pick<MemoryEntry, "content"> | null,
): MemoryMeter {
  const saved = category === "preferences" ? snapshot?.preferencesChars : snapshot?.notesChars;
  const limit = (category === "preferences" ? snapshot?.preferencesLimit : snapshot?.notesLimit) || MEMORY_LIMITS[category];
  const used = Math.max(0, (saved ?? 0) - (editing?.content.length ?? 0) + draft.trim().length);
  return { used, limit, over: used > limit, near: used > limit * 0.9 };
}

/** A few words of an entry, enough to recognise it in a line of chat. */
export function memorySnippet(content: string, length = 72): string {
  const line = content.replace(/\s+/g, " ").trim();
  return line.length > length ? `${line.slice(0, length - 1).trimEnd()}…` : line;
}
