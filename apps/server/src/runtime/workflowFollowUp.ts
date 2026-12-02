/**
 * Whether a message reads as a short follow-up to the workflow in use ("Make it shorter", "Again"),
 * in code. A wrong yes keeps another app's steps in front of the model for a question they have
 * nothing to do with, so the rule leans towards no.
 */
import { isBareContinuation } from "./promptRouter.js";

/** A follow-up is at most this long. */
export const WORKFLOW_FOLLOW_UP_MAX_CHARS = 60;
/** A workflow stays for at most this many follow-ups in a row. Asking for it again starts the count over. */
export const WORKFLOW_FOLLOW_UP_MAX_TURNS = 2;
/** A message this short says too little to be about something else: "Shorter", "As a table", "In French please". */
const FEW_WORDS = 3;

/** Words that point back at what was just made. "this", "these" and "one" are left out: they also begin new asks. */
const POINTS_BACK = new Set([
  "it", "its", "that", "those", "them", "again", "another", "instead", "also", "too", "same", "more", "less",
  "shorter", "longer", "rest", "above", "previous",
]);

/**
 * True for a short message that goes on with the work in hand: a bare "continue", three words or
 * fewer, or a word that points back ("Make it shorter", "Do the same for the second plan").
 * False for a short message that stands by itself ("What should I cook tonight?").
 */
export function isShortFollowUp(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > WORKFLOW_FOLLOW_UP_MAX_CHARS) return false;
  if (isBareContinuation(trimmed)) return true;
  // "it's" and "that's" count as "it" and "that".
  const words = trimmed.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  return words.length <= FEW_WORDS || words.some((word) => POINTS_BACK.has(word));
}
