import type { FoundWorkflowReason } from "@cloudless/shared";
import { WORKFLOW_COMMON_WORDS, WORKFLOW_FUNCTION_WORDS } from "./workflowCommonWords.js";

/**
 * Picks at most one workflow for a message, in code. No model call, no file and no network: the
 * same message and the same lists always give the same answer.
 *
 * The order is trust first, then how plainly the message asks:
 *   1. a saved workflow whose full name is in the message
 *   2. a found workflow named after "/" or "$", or next to the word workflow or skill
 *   3. a found workflow the message names, or whose quoted trigger it opens with
 *   4. in a chat that already holds untrusted text only: enough shared words, or two words that
 *      stand together in the description
 * A found workflow's text is not the person's own, and using one marks the chat for good. So a
 * chat with nothing untrusted in it reads less of the message and stops after step 3.
 */

/** Where the picker reads and how much each part of a workflow may weigh. */
export const WORKFLOW_PICKER_LIMITS = Object.freeze({
  /** In a chat with nothing untrusted in it, only this much of the instruction part is read. */
  instructionChars: 300,
  /** In a chat that already holds untrusted text, this much of the message is read. */
  markedChars: 4_000,
  /** The words of a name must sit within this many words of each other to name the workflow. */
  nameWindowWords: 8,
  /** Only the first few words of a name count, so a long name cannot collect points. */
  nameWords: 4,
  /** A one-word name shorter than this never counts by itself: "db" is inside too many sentences. */
  oneWordNameChars: 5,
  /** How far into a description single words and quoted triggers are read. */
  descriptionChars: 400,
  /** How far into a description two-word phrases are read. The list in Settings shows this much. */
  phraseChars: 200,
  /** The most a description can add to a score, so a stuffed one cannot win on length. */
  descriptionPoints: 2,
  /** A quoted trigger longer than this many words is not a trigger. */
  triggerWords: 5,
  /** Words that add up must sit within this many words of each other, so a long paste does not add up by chance. */
  countWindowWords: 30,
  /** The winner must lead the next workflow by this many points. A closer race attaches nothing. */
  margin: 2,
});

/** What the picker reads of a saved workflow: only its name. */
export interface PickableSavedWorkflow {
  id: string;
  name: string;
}

/** What the picker reads of a found workflow. `FoundWorkflow` fits. */
export interface PickableFoundWorkflow {
  id: string;
  /** The checked name, e.g. "fixing-merge-conflicts". */
  name: string;
  description: string;
  flags: { nameOnly: boolean };
}

/** A found workflow this turn may not use, with the reason. `eligible().held` fits. */
export interface HeldBackWorkflow<Found> {
  workflow: Found;
  reason: FoundWorkflowReason;
}

/**
 * Why a found workflow was picked, as a short code for logs:
 * "slash" the message starts with "/name" or "$name", "asked" the name stands next to the word
 * workflow or skill, "name" the message says the name, "trigger" it opens with words the
 * description quotes, "phrase" it holds two words that stand together in the description,
 * "count" enough of its words are in the name and the description.
 */
export type FoundWorkflowSign = "slash" | "asked" | "name" | "trigger" | "phrase" | "count";

export interface PickWorkflowInput<Saved extends PickableSavedWorkflow, Found extends PickableFoundWorkflow> {
  /** The person's message. */
  text: string;
  /** True when the chat already holds untrusted text: a linked folder, an attachment, or the stored mark. */
  marked: boolean;
  saved: readonly Saved[];
  /** The found workflows this turn may use: `eligible().usable`. */
  found: readonly Found[];
  /** The found workflows this turn may not use: `eligible().held`. Read only to say why one was not used. */
  held?: readonly HeldBackWorkflow<Found>[];
}

export type WorkflowPick<Saved, Found> =
  | { kind: "saved"; workflow: Saved; sign: "saved_name" }
  | { kind: "found"; workflow: Found; sign: FoundWorkflowSign };

export interface PickWorkflowResult<Saved, Found> {
  /** The one workflow to attach, or null. */
  pick: WorkflowPick<Saved, Found> | null;
  /** Set only when nothing is picked and the message asked outright for a workflow that is held back. */
  notUsed: HeldBackWorkflow<Found> | null;
}

/* ------------------------------------------------------------------------ */
/* Words                                                                    */
/* ------------------------------------------------------------------------ */

const LIMITS = WORKFLOW_PICKER_LIMITS;

/** An underscore stays inside a word, so "db_url" is never read as "db". */
const WORD = /[\p{L}\p{N}_]+/gu;
const WORD_END = /[\p{L}\p{N}_]+$/u;
const WORD_CHAR = /[\p{L}\p{N}_]/u;
/** Anything between two words but spaces, hyphens, quotes and emphasis marks means they do not stand together. */
const BREAK = /[^ \t\-'"`*‘’“”]/;
/** A full stop or the like and then a space, or a new line: the next word begins a sentence. */
const SENTENCE_END = /[.!?;:][)\]"'’”]*\s|[\r\n]/;
/** Marks that join two words with no space: "porter.json", "docs/porter", "porter-house". */
const GLUE = /^[-./\\:@=#~+&%]+$/;
const VOWEL = /[aeiouy]/;

/**
 * A light stem: plurals, -ing, -ed and a final e, so "roasting" meets "roast" and "rebased" meets
 * "rebase". It is deliberately crude. Two words that share a stem by accident still need the
 * rest of a sign to matter.
 */
function stem(word: string): string {
  if (word.length < 4) return word;
  let stemmed = word;
  if (stemmed.length > 4 && stemmed.endsWith("ies")) stemmed = `${stemmed.slice(0, -3)}y`;
  else if (/(?:s|x|z|ch|sh)es$/.test(stemmed)) stemmed = stemmed.slice(0, -2);
  else if (stemmed.endsWith("s") && !/(?:ss|us|is)$/.test(stemmed)) stemmed = stemmed.slice(0, -1);

  if (stemmed.length > 4 && stemmed.endsWith("ied")) {
    stemmed = `${stemmed.slice(0, -3)}y`;
  } else {
    const cut = stemmed.endsWith("ing") ? 3 : stemmed.endsWith("ed") && !stemmed.endsWith("eed") ? 2 : 0;
    const base = cut ? stemmed.slice(0, -cut) : "";
    // "bring" and "string" are not "br" and "str" with an ending.
    if (base.length >= 3 && VOWEL.test(base)) {
      // "stopped" and "running" lose the doubled letter. "calling" and "passing" keep theirs.
      stemmed = base.length > 3 && /([^aeioulszf])\1$/.test(base) ? base.slice(0, -1) : base;
    }
  }
  if (stemmed.length >= 4 && stemmed.endsWith("e")) stemmed = stemmed.slice(0, -1);
  return stemmed;
}

const FUNCTION_WORDS = new Set(WORKFLOW_FUNCTION_WORDS);
const COMMON_STEMS = new Set(WORKFLOW_COMMON_WORDS.map(stem));
/** Words that join two things. The words on either side of one do not stand together. */
const JOINING_WORDS = new Set(["and", "or", "but", "nor", "then"]);

interface Token {
  /** Lower case, as written. */
  raw: string;
  stem: string;
  /** Something other than a space or a hyphen stands between this word and the one before. */
  brk: boolean;
  /** This word is joined to the one before with no space, as in a file name, a path or a longer word. */
  glued: boolean;
  /** This word begins a sentence. */
  opens: boolean;
}

function tokenize(text: string): Token[] {
  // Look-alike letters fold to plain ones, and "let's" reads as "lets".
  const lower = text.normalize("NFKC").toLowerCase().replace(/(?<=[\p{L}\p{N}])['’](?=\p{L})/gu, "");
  const tokens: Token[] = [];
  let end = 0;
  for (const match of lower.matchAll(WORD)) {
    const at = match.index ?? 0;
    const gap = lower.slice(end, at);
    tokens.push({
      raw: match[0],
      stem: stem(match[0]),
      brk: tokens.length > 0 && BREAK.test(gap),
      glued: tokens.length > 0 && GLUE.test(gap),
      opens: tokens.length === 0 || SENTENCE_END.test(gap),
    });
    end = at + match[0].length;
  }
  return tokens;
}

/** A small word or a bare number. It is skipped and never counts. */
const isSmall = (raw: string): boolean => FUNCTION_WORDS.has(raw) || /^\d+$/.test(raw);

/** A word that says something about what the message is about. */
const isEvidence = (token: Token): boolean => token.raw.length >= 3 && !isSmall(token.raw) && !COMMON_STEMS.has(token.stem);

const unique = (values: string[]): string[] => [...new Set(values)];

/** The first `limit` characters, without a word cut in half at the end. */
function cutToWords(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const cut = text.slice(0, limit);
  return WORD_CHAR.test(text.charAt(limit)) ? cut.replace(WORD_END, "") : cut;
}

/**
 * The part of the message the picker reads. In a chat with nothing untrusted in it that is the
 * instruction: what stands before the first ": " or line break, where pasted text usually begins.
 */
function readPart(text: string, marked: boolean): string {
  const trimmed = text.trimStart();
  if (marked) return cutToWords(trimmed, LIMITS.markedChars);
  const pasteAt = trimmed.search(/:\s|[\r\n]/);
  return cutToWords(pasteAt < 0 ? trimmed : trimmed.slice(0, pasteAt), LIMITS.instructionChars);
}

/**
 * Pairs of words that stand together: side by side, or with one small word between, and no
 * punctuation or joining word. "planning a schema change" gives "plan schema" and "schema change".
 */
function pairsOf(tokens: readonly Token[], counts: (token: Token) => boolean, needsEvidence: boolean): string[] {
  const pairs: string[] = [];
  for (let i = 0; i < tokens.length - 1; i += 1) {
    const first = tokens[i];
    if (!first || !counts(first)) continue;
    let second = tokens[i + 1];
    if (!second || second.brk) continue;
    if (!counts(second)) {
      if (!isSmall(second.raw) || JOINING_WORDS.has(second.raw)) continue;
      second = tokens[i + 2];
      if (!second || second.brk || !counts(second)) continue;
    }
    if (needsEvidence && !isEvidence(first) && !isEvidence(second)) continue;
    pairs.push(`${first.stem} ${second.stem}`);
  }
  return pairs;
}

/* ------------------------------------------------------------------------ */
/* The message                                                              */
/* ------------------------------------------------------------------------ */

interface Message {
  /** The part that is read, lower case, for the "/name" form. */
  text: string;
  tokens: Token[];
  /** Where each stem stands. Small words are left out. */
  places: Map<string, number[]>;
  /** Every word as written. */
  raws: Set<string>;
  /** The pairs of words that stand together. */
  pairs: Set<string>;
  /** Where an ask may begin: after "please" or "can you". In a plain chat, only the start of the message. */
  starts: number[];
  /** The message opens as a question about something, not as a request for work. */
  question: boolean;
}

const PLEASE = new Set(["please", "pls"]);
const MODALS = new Set(["can", "could", "would", "will"]);
const ASKED = new Set(["you", "we", "u"]);
const QUESTION_WORDS = new Set([
  "what", "whats", "where", "when", "why", "how", "who", "whom", "whose", "which", "is", "isnt", "are", "arent", "was",
  "were", "am", "does", "doesnt", "did", "didnt", "has", "have", "had", "should", "shall", "may", "might", "must",
]);
const DO_SUBJECTS = new Set(["i", "we", "you", "they", "people"]);

const rawAt = (tokens: readonly Token[], at: number): string => tokens[at]?.raw ?? "";

/** Skips "please", "can you" and "let's" where an ask begins. */
function afterOpener(tokens: readonly Token[], at: number): number {
  let i = at;
  if (PLEASE.has(rawAt(tokens, i))) i += 1;
  if (MODALS.has(rawAt(tokens, i)) && ASKED.has(rawAt(tokens, i + 1))) {
    i += 2;
    if (PLEASE.has(rawAt(tokens, i)) || rawAt(tokens, i) === "just") i += 1;
  } else if (rawAt(tokens, i) === "lets") {
    i += 1;
  } else if (rawAt(tokens, i) === "let" && rawAt(tokens, i + 1) === "us") {
    i += 2;
  }
  return i;
}

/** "Is a cover letter still worth sending?" asks about cover letters. "Can you write one?" asks for one. */
function opensAsQuestion(tokens: readonly Token[]): boolean {
  const at = PLEASE.has(rawAt(tokens, 0)) ? 1 : 0;
  const first = rawAt(tokens, at);
  const second = rawAt(tokens, at + 1);
  if (MODALS.has(first)) return !ASKED.has(second);
  if (first === "do") return DO_SUBJECTS.has(second);
  return QUESTION_WORDS.has(first);
}

function readMessage(text: string, marked: boolean): Message {
  const part = readPart(text, marked);
  const tokens = tokenize(part);
  const places = new Map<string, number[]>();
  tokens.forEach((token, at) => {
    if (isSmall(token.raw)) return;
    const list = places.get(token.stem);
    if (list) list.push(at);
    else places.set(token.stem, [at]);
  });
  const starts: number[] = [];
  tokens.forEach((token, at) => {
    // A chat with nothing untrusted in it reads a trigger only where the message itself begins.
    if (at === 0 || (marked && token.opens)) starts.push(afterOpener(tokens, at));
  });
  return {
    text: part.toLowerCase(),
    tokens,
    places,
    raws: new Set(tokens.map((token) => token.raw)),
    pairs: new Set(pairsOf(tokens, (token) => token.raw.length >= 2 && !isSmall(token.raw), false)),
    starts,
    question: opensAsQuestion(tokens),
  };
}

/** The words `stems`, in order and standing together, begin at `at`. */
function runAt(tokens: readonly Token[], at: number, stems: readonly string[]): boolean {
  if (stems.length === 0 || at + stems.length > tokens.length) return false;
  return stems.every((wanted, offset) => {
    const token = tokens[at + offset];
    return token !== undefined && token.stem === wanted && (offset === 0 || !token.brk);
  });
}

const hasRun = (message: Message, stems: readonly string[]): boolean =>
  message.tokens.some((_, at) => runAt(message.tokens, at, stems));

/**
 * The words begin at `at` and are not part of something longer. "porter.json", "docs/cover-letter"
 * and "cover-letter-template" hold a name, but they are a file, a path and another thing.
 */
function aloneAt(tokens: readonly Token[], at: number, stems: readonly string[]): boolean {
  return runAt(tokens, at, stems) && tokens[at]?.glued !== true && tokens[at + stems.length]?.glued !== true;
}

const standsAlone = (message: Message, stems: readonly string[]): boolean =>
  message.tokens.some((_, at) => aloneAt(message.tokens, at, stems));

const beginsWith = (message: Message, stems: readonly string[]): boolean =>
  message.starts.some((at) => aloneAt(message.tokens, at, stems));

/** Every one of `stems` is in the message, and some place holds them all within `span` words. */
function closeTogether(message: Message, stems: readonly string[], span: number): boolean {
  const marks: { at: number; which: number }[] = [];
  for (const [which, wanted] of stems.entries()) {
    const list = message.places.get(wanted);
    if (!list) return false;
    for (const at of list) marks.push({ at, which });
  }
  marks.sort((a, b) => a.at - b.at);
  const seen = new Map<number, number>();
  let left = 0;
  for (const mark of marks) {
    seen.set(mark.which, (seen.get(mark.which) ?? 0) + 1);
    while (seen.size === stems.length) {
      const first = marks[left];
      if (!first) break;
      if (mark.at - first.at < span) return true;
      const count = (seen.get(first.which) ?? 1) - 1;
      if (count === 0) seen.delete(first.which);
      else seen.set(first.which, count);
      left += 1;
    }
  }
  return false;
}

/* ------------------------------------------------------------------------ */
/* Saved workflows                                                          */
/* ------------------------------------------------------------------------ */

/**
 * The saved workflow whose full name stands in the message as a phrase, word for word. The longer
 * name wins. "tie" when two of the same length are both there: nothing attaches then, and no
 * found workflow takes the place of the person's own.
 */
function pickSaved<Saved extends PickableSavedWorkflow>(saved: readonly Saved[], message: Message): Saved | "tie" | null {
  let best: Saved | null = null;
  let length = 0;
  let tie = false;
  for (const workflow of saved) {
    const words = tokenize(workflow.name).map((token) => token.raw);
    if (words.length === 0) continue;
    const there = message.tokens.some((_, at) => words.every((word, offset) => {
      const token = message.tokens[at + offset];
      return token !== undefined && token.raw === word && (offset === 0 || !token.brk);
    }));
    if (!there) continue;
    if (words.length > length) {
      best = workflow;
      length = words.length;
      tie = false;
    } else if (words.length === length) {
      tie = true;
    }
  }
  return tie ? "tie" : best;
}

/* ------------------------------------------------------------------------ */
/* Found workflows                                                          */
/* ------------------------------------------------------------------------ */

interface Candidate<Found> {
  workflow: Found;
  nameOnly: boolean;
  /** The name as written, lower case: what follows "/" or "$". */
  exact: string;
  /** The words of the name as written, for "the desk research skill". */
  words: string[];
  /** Every word of the name, stemmed. */
  stems: string[];
  /** The first few words of the name that are not small words. */
  counted: string[];
  /** Those of `counted` that say something. */
  evidence: string[];
  /** A one-word name too short to count by itself. */
  short: string | null;
  /** Words of the description that say something and are not in the name. */
  described: string[];
  /** Pairs of words that stand together in the description. */
  pairs: string[];
  /** Words the description puts in quotes, as stems. */
  triggers: string[][];
}

const QUOTED = /(?<![\p{L}\p{N}])['"‘“]([^'"‘’“”\n]{1,80})['"’”](?![\p{L}\p{N}])/gu;

function prepare<Found extends PickableFoundWorkflow>(workflow: Found): Candidate<Found> {
  const name = tokenize(workflow.name);
  const stems = name.map((token) => token.stem);
  const counted = name.slice(0, LIMITS.nameWords).filter((token) => !isSmall(token.raw));
  const only = name.length === 1 ? name[0] : undefined;
  const short = only && only.raw.length < LIMITS.oneWordNameChars ? only.raw : null;

  const read = cutToWords(workflow.description, LIMITS.descriptionChars);
  const inName = new Set(stems);
  const described = unique(tokenize(read).filter((token) => isEvidence(token) && !inName.has(token.stem)).map((token) => token.stem));
  // A short name may be one of the two words: "db migration".
  const pairs = unique(pairsOf(
    tokenize(cutToWords(workflow.description, LIMITS.phraseChars)),
    (token) => token.raw === short || (token.raw.length >= 3 && !isSmall(token.raw)),
    true,
  ));
  const triggers: string[][] = [];
  for (const match of read.matchAll(QUOTED)) {
    const words = tokenize(match[1] ?? "");
    if (words.length === 0 || words.length > LIMITS.triggerWords) continue;
    // "help" and "do it" say nothing of their own. One telling word does, and so do two plain ones together.
    if (!words.some(isEvidence) && words.filter((token) => !isSmall(token.raw)).length < 2) continue;
    triggers.push(words.map((token) => token.stem));
  }
  return {
    workflow,
    nameOnly: workflow.flags.nameOnly,
    exact: workflow.name.toLowerCase(),
    words: name.map((token) => token.raw),
    stems,
    counted: unique(counted.map((token) => token.stem)),
    evidence: unique(counted.filter(isEvidence).map((token) => token.stem)),
    short,
    described,
    pairs,
    triggers,
  };
}

interface Weight {
  /** The whole name stands in the message as one phrase. */
  named: boolean;
  nameHits: string[];
  describedHits: string[];
  phrase: boolean;
  points: number;
}

/** 3 points for each telling word of the name in the message, and at most 2 from the description. */
function weigh<Found>(candidate: Candidate<Found>, message: Message): Weight {
  const nameHits = candidate.evidence.filter((wanted) => message.places.has(wanted));
  const describedHits = candidate.described.filter((wanted) => message.places.has(wanted));
  const phrase = candidate.pairs.some((pair) => message.pairs.has(pair));
  // A short name counts as a word of the name only beside a phrase from its own description.
  const shortHit = phrase && candidate.short !== null && message.raws.has(candidate.short) ? 1 : 0;
  const fromDescription = phrase ? LIMITS.descriptionPoints : Math.min(LIMITS.descriptionPoints, describedHits.length);
  // Said as one phrase, every word of the name counts, common or not: "bug report".
  const named = candidate.stems.length > 1 && hasRun(message, candidate.stems);
  const fromName = named ? Math.max(candidate.counted.length, nameHits.length) : nameHits.length + shortHit;
  return { named, nameHits, describedHits, phrase, points: 3 * fromName + fromDescription };
}

/** The message says the workflow's name, or opens with words its description quotes. */
function strongSign<Found>(candidate: Candidate<Found>, message: Message, weight: Weight, marked: boolean): FoundWorkflowSign | null {
  const oneWord = candidate.stems.length === 1;
  if (oneWord) {
    // A one-word name counts where an ask begins: "Deslop this". Said in passing it could be any
    // sentence ("the porter was rude"), so there it needs a word from the description beside it.
    const telling = candidate.short === null && candidate.evidence.length === 1;
    if (telling && beginsWith(message, candidate.stems)) return "name";
    if (telling && marked && !candidate.nameOnly && weight.nameHits.length === 1 && weight.describedHits.length > 0) return "name";
  } else {
    const phrase = weight.named;
    if (marked && !candidate.nameOnly) {
      // The whole name as a phrase counts whatever its words. Apart, one of them must be a telling word.
      if (phrase) return "name";
      if (candidate.counted.length >= 2 && candidate.evidence.length > 0 && closeTogether(message, candidate.counted, LIMITS.nameWindowWords)) {
        return "name";
      }
    } else if (phrase && candidate.evidence.length > 0 && (marked || (!message.question && standsAlone(message, candidate.stems)))) {
      // With nothing untrusted in the chat yet, the name must be said for itself and not in a question about it.
      return "name";
    }
  }
  if (candidate.nameOnly) return null;

  for (const trigger of candidate.triggers) {
    if (marked) {
      if (beginsWith(message, trigger)) return "trigger";
      // In the middle of a sentence it needs one more word of the workflow's beside it.
      const others = [...weight.nameHits, ...weight.describedHits].filter((hit) => !trigger.includes(hit));
      if (others.length > 0 && hasRun(message, trigger)) return "trigger";
    } else if (trigger.some((word) => candidate.stems.includes(word)) && beginsWith(message, trigger)) {
      // With nothing untrusted in the chat yet, a trigger must also hold a word of the name.
      return "trigger";
    }
  }
  return null;
}

/** Enough words of the name and the description, close together. At least one must be a word of the name. */
function addsUp(message: Message, weight: Weight): boolean {
  const marks: { at: number; word: string; name: boolean }[] = [];
  for (const word of weight.nameHits) for (const at of message.places.get(word) ?? []) marks.push({ at, word, name: true });
  for (const word of weight.describedHits) for (const at of message.places.get(word) ?? []) marks.push({ at, word, name: false });
  marks.sort((a, b) => a.at - b.at);
  for (const [index, first] of marks.entries()) {
    const names = new Set<string>();
    const others = new Set<string>();
    for (let next = index; next < marks.length; next += 1) {
      const mark = marks[next];
      if (!mark || mark.at - first.at >= LIMITS.countWindowWords) break;
      (mark.name ? names : others).add(mark.word);
    }
    if (names.size > 0 && names.size + Math.min(LIMITS.descriptionPoints, others.size) >= 3) return true;
  }
  return false;
}

interface Scored<Found> {
  candidate: Candidate<Found>;
  sign: FoundWorkflowSign;
  points: number;
}

/** The one with the most points, when it leads the next by the margin. A closer race picks none. */
function leader<Found>(scored: Scored<Found>[]): Scored<Found> | null {
  const sorted = [...scored].sort((a, b) => b.points - a.points);
  const first = sorted[0];
  const second = sorted[1];
  if (!first) return null;
  return !second || first.points - second.points >= LIMITS.margin ? first : null;
}

const ASKING_WORDS = new Set(["workflow", "skill"]);
const CALLED = new Set(["called", "named"]);

/**
 * The longest name that stands right before the word workflow or skill, or right after it:
 * "use the desk research skill", "the workflow called db". The first one wins among equals.
 */
function askedByName<Entry>(message: Message, byName: ReadonlyMap<string, Entry>, longest: number): Entry | null {
  const { tokens } = message;
  let best: Entry | null = null;
  let bestLength = 0;
  const together = (from: number, length: number): string | null => {
    if (from < 0 || from + length > tokens.length) return null;
    const words: string[] = [];
    for (let at = from; at < from + length; at += 1) {
      const token = tokens[at];
      if (!token || (at > from && token.brk)) return null;
      words.push(token.raw);
    }
    return words.join(" ");
  };
  for (const [at, token] of tokens.entries()) {
    if (!ASKING_WORDS.has(token.raw)) continue;
    for (let length = longest; length > bestLength; length -= 1) {
      const before = token.brk ? null : together(at - length, length);
      const after = at + 1 + (CALLED.has(rawAt(tokens, at + 1)) ? 1 : 0);
      const follows = tokens[after]?.brk || tokens[at + 1]?.brk ? null : together(after, length);
      const entry = (before !== null ? byName.get(before) : undefined) ?? (follows !== null ? byName.get(follows) : undefined);
      if (entry !== undefined) {
        best = entry;
        bestLength = length;
        break;
      }
    }
  }
  return best;
}

interface Named<Found> {
  usable?: Candidate<Found>;
  held?: HeldBackWorkflow<Found>;
}

/** Picks the workflow a message asks for, if any. At most one, and never one together with a reason. */
export function pickWorkflow<Saved extends PickableSavedWorkflow, Found extends PickableFoundWorkflow>(
  input: PickWorkflowInput<Saved, Found>,
): PickWorkflowResult<Saved, Found> {
  const message = readMessage(input.text, input.marked);
  if (message.tokens.length === 0) return { pick: null, notUsed: null };

  // The person's own workflows come first. One named in the message beats every found one.
  const own = pickSaved(input.saved, message);
  if (own === "tie") return { pick: null, notUsed: null };
  if (own) return { pick: { kind: "saved", workflow: own, sign: "saved_name" }, notUsed: null };

  // A found workflow with a saved one's name is left out, so it cannot be taken for the person's own.
  const savedNames = new Set(input.saved.map((workflow) => tokenize(workflow.name).map((token) => token.stem).join(" ")));
  const nameKey = (workflow: Found): string => tokenize(workflow.name).map((token) => token.stem).join(" ");
  const candidates = input.found.filter((workflow) => !savedNames.has(nameKey(workflow))).map(prepare);
  const held = (input.held ?? []).filter((entry) => !savedNames.has(nameKey(entry.workflow)));

  // Asked for outright: "/name", "$name", or the name next to the word workflow or skill.
  const byExact = new Map<string, Named<Found>>();
  const byWords = new Map<string, Named<Found>>();
  let longest = 0;
  const remember = (map: Map<string, Named<Found>>, key: string, entry: Named<Found>): void => {
    const known = map.get(key);
    // The first of two with one name stands for both. One that may be used comes before one that may not.
    map.set(key, { usable: known?.usable ?? entry.usable, held: known?.held ?? entry.held });
  };
  for (const candidate of candidates) {
    remember(byExact, candidate.exact, { usable: candidate });
    remember(byWords, candidate.words.join(" "), { usable: candidate });
    longest = Math.max(longest, candidate.words.length);
  }
  for (const entry of held) {
    const words = tokenize(entry.workflow.name).map((token) => token.raw);
    remember(byExact, entry.workflow.name.toLowerCase(), { held: entry });
    remember(byWords, words.join(" "), { held: entry });
    longest = Math.max(longest, words.length);
  }
  const answer = (named: Named<Found> | null | undefined, sign: FoundWorkflowSign): PickWorkflowResult<Saved, Found> | null => {
    if (named?.usable) return { pick: { kind: "found", workflow: named.usable.workflow, sign }, notUsed: null };
    if (named?.held) return { pick: null, notUsed: named.held };
    return null;
  };
  const slash = /^[/$]([a-z0-9]+(?:-[a-z0-9]+)*)(?=$|\s|[.,:;!?](?:\s|$))/.exec(message.text);
  const outright = answer(slash ? byExact.get(slash[1] ?? "") : null, "slash") ?? answer(askedByName(message, byWords, longest), "asked");
  if (outright) return outright;

  // Named in the message, or its trigger opens it. These come before any counting of words.
  const weighed = candidates.map((candidate) => ({ candidate, weight: weigh(candidate, message) }));
  const strong: Scored<Found>[] = [];
  for (const { candidate, weight } of weighed) {
    const sign = strongSign(candidate, message, weight, input.marked);
    if (sign) strong.push({ candidate, sign, points: weight.points });
  }
  let chosen: Scored<Found> | null = null;
  if (strong.length > 0) {
    chosen = leader(strong);
  } else if (input.marked) {
    // Only in a chat that already holds untrusted text: two words that stand together in the
    // description, or enough shared words. Never for a workflow that is by name only.
    const loose: Scored<Found>[] = [];
    for (const { candidate, weight } of weighed) {
      if (candidate.nameOnly) continue;
      if (weight.phrase) loose.push({ candidate, sign: "phrase", points: weight.points });
      else if (addsUp(message, weight)) loose.push({ candidate, sign: "count", points: weight.points });
    }
    chosen = leader(loose);
  }
  return chosen ? { pick: { kind: "found", workflow: chosen.candidate.workflow, sign: chosen.sign }, notUsed: null } : { pick: null, notUsed: null };
}
