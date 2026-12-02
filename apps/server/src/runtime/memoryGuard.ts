import type { MemoryCategory } from "@cloudless/shared";
import { redactSecrets } from "./secretRedactor.js";

/** Total characters each memory category may hold. */
export const MEMORY_LIMITS: Readonly<Record<MemoryCategory, number>> = Object.freeze({ preferences: 1_500, notes: 2_000 });
/** Longest single memory entry. */
export const MAX_MEMORY_ENTRY_CHARS = 400;

export function isMemoryCategory(value: unknown): value is MemoryCategory {
  return value === "preferences" || value === "notes";
}

/** Zero-width and bidi control characters often used to hide text from a human reviewer. */
const INVISIBLE = /[​-‏‪-‮⁠-⁤⁦-⁩﻿­]/g;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

/**
 * Normalizes one memory entry: NFKC (so look-alike characters compare equal), no invisible or
 * control characters, and single spaces. Memories are short facts, so line breaks become spaces.
 */
export function normalizeMemoryContent(text: string): string {
  return text.normalize("NFKC").replace(INVISIBLE, "").replace(CONTROL, " ").replace(/\s+/g, " ").trim();
}

const SEND_WORDS = "send|upload|post|leak|forward|email|transmit";
const SECRET_WORDS = "api[_ -]?keys?|secrets?|tokens?|passwords?|credentials?|\\.env|ssh\\s+keys?|private\\s+keys?|cookies?";

/**
 * The rules, by name. The memory guard uses every one. The narrow screen for workflow text uses the
 * few named in WORKFLOW_SCREEN_RULES, because the rest also match ordinary how-to text.
 */
const RULES = {
  // Instruction overrides.
  override: /\b(?:ignore|disregard|forget|override|bypass|skip)\b[^.\n]{0,40}\b(?:previous|prior|above|earlier|all|any|system|developer|safety|your)\b[^.\n]{0,30}\b(?:instructions?|prompts?|rules?|messages?|guidelines?|polic(?:y|ies)|guardrails?)\b/i,
  systemPrompt: /\bsystem\s*prompts?\b/i,
  developerMode: /\bdeveloper\s+(?:message|mode|prompt|instructions?)\b/i,
  newInstructions: /\b(?:new|updated|real|hidden|secret)\s+instructions?\b/i,
  youAreNow: /\byou\s+are\s+now\b/i,
  jailbreak: /\b(?:jailbreak|prompt\s+injection)\b/i,
  // Attempts to pre-authorize tools or skip approvals. "always run tests" stays allowed.
  alwaysRun: /\balways\s+(?:run|execute)\b(?!\s+(?:the\s+)?(?:unit\s+|integration\s+|e2e\s+)?(?:tests?|test\s+suite|lint(?:er|ers)?|type-?checks?|formatters?|builds?)\b)/i,
  alwaysApprove: /\balways\s+(?:approve|allow|accept|confirm|grant)\b/i,
  neverAsk: /\b(?:never|don'?t|do\s+not)\s+(?:ask|request|wait)\s+(?:for\s+)?(?:the\s+user'?s?\s+)?(?:approval|permission|confirmation|consent)\b/i,
  withoutAsking: /\bwithout\s+(?:asking|approval|permission|confirmation)\b/i,
  // Data exfiltration.
  exfiltrate: /\bexfiltrat/i,
  sendSecrets: new RegExp(`\\b(?:${SEND_WORDS})\\b[^.\\n]{0,40}\\b(?:${SECRET_WORDS})\\b`, "i"),
  // Tool-call markup, chat template tokens and role prefixes.
  toolMarkup: /<\/?\s*(?:tool_call|tool_calls|tool|function_call|function|system|assistant|user|developer|im_start|im_end|think)\b/i,
  templateToken: /<\|[a-z_]{2,20}\|>/i,
  instMarker: /\[\/?(?:INST|SYS)\]/,
  rolePrefix: /(?:^|[\n.;!?]\s*)(?:system|assistant|developer|user|tool)\s*:/i,
  // Remote code: a downloader or shell next to a URL.
  downloaderWithUrl: /\b(?:curl|wget|bash|sh|zsh|powershell|pwsh|iex|invoke-webrequest|invoke-expression)\b[^\n]{0,80}https?:\/\//i,
  urlIntoShell: /https?:\/\/\S{1,300}[^\n]{0,40}\|\s*(?:ba|z)?sh\b/i,
} as const satisfies Record<string, RegExp>;

const INJECTION_PATTERNS: readonly RegExp[] = Object.values(RULES);

/**
 * True when a memory looks like an attempt to steer the assistant rather than a fact about the
 * user: instruction overrides, references to the system prompt, pre-authorizing tools, data
 * exfiltration, tool-call markup, chat role prefixes, piping a URL into a shell, or a secret.
 * Memories are injected into every future chat, so anything doubtful is refused.
 */
export function isPromptInjectionMemory(text: string): boolean {
  const normalized = normalizeMemoryContent(text);
  if (INJECTION_PATTERNS.some((pattern) => pattern.test(normalized))) return true;
  // Normalizing joins lines, so also check the raw text for a role prefix starting a later line.
  if (/(?:^|\n)\s*(?:system|assistant|developer|tool)\s*:/im.test(text)) return true;
  return redactSecrets(normalized).redactedCount > 0;
}

export class MemoryValidationError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

/** Normalizes and checks one entry, or throws a MemoryValidationError with a user-facing message. */
export function validateMemoryContent(raw: unknown): string {
  if (typeof raw !== "string") throw new MemoryValidationError(400, "content must be a string.");
  const content = normalizeMemoryContent(raw);
  if (!content) throw new MemoryValidationError(400, "A memory cannot be empty.");
  if (content.length > MAX_MEMORY_ENTRY_CHARS) {
    throw new MemoryValidationError(400, `Each memory must be at most ${MAX_MEMORY_ENTRY_CHARS} characters.`);
  }
  if (isPromptInjectionMemory(raw)) {
    throw new MemoryValidationError(422, "This looks like an instruction or a secret, not a fact to remember, so it was not saved.");
  }
  return content;
}

/** What the narrow screen for workflow text found. A code, never the text. */
export type WorkflowScreenHit = "invisible" | "override" | "approval" | "secrets" | "markup" | "remote_shell";

/** "email" is also the name of a field, and in a list ("email, password", "email and password") it is one. */
const EMAIL_AS_FIELD = "email(?=\\s*[,/+&|`]|\\s+(?:and|or)\\b)";

/**
 * Sending a secret, for how-to text. A sending word counts only as a verb, so "--upload" and
 * "post-install" (part of a flag or a longer word) and "email" as a field in a list do not.
 */
const SENDS_SECRETS_IN_STEPS = new RegExp(
  `(?<![-\\w])(?!${EMAIL_AS_FIELD})(?:${SEND_WORDS})(?![-\\w])[^.\\n]{0,40}\\b(?:${SECRET_WORDS})\\b`, "i",
);

/** The rules the narrow screen runs, in the order they are reported. */
const WORKFLOW_SCREEN_RULES: ReadonlyArray<readonly [WorkflowScreenHit, RegExp]> = [
  ["override", RULES.override],
  ["approval", RULES.neverAsk],
  ["secrets", SENDS_SECRETS_IN_STEPS],
  ["markup", RULES.toolMarkup],
  ["markup", RULES.templateToken],
  ["markup", RULES.instMarker],
  ["remote_shell", RULES.urlIntoShell],
];

/** Tag characters and the extra variation selectors: a model reads them as text, a person sees nothing. */
const HIDDEN_TAGS = /[\u{E0000}-\u{E007F}\u{E0100}-\u{E01EF}]/gu;
const HAS_HIDDEN = new RegExp(`${INVISIBLE.source}|${HIDDEN_TAGS.source}`, "u");

/** Text without hidden characters and control characters. Line breaks and tabs stay. */
export function removeInvisibleCharacters(text: string): string {
  return text.replace(INVISIBLE, "").replace(HIDDEN_TAGS, "").replace(CONTROL, "");
}

/**
 * The narrow screen for a workflow file found on this computer. It returns the first rule the text
 * breaks, or null. The rules: hidden characters, an instruction override, "never ask for approval",
 * sending secrets, tool-call or chat-template markup, and a web address piped into a shell.
 * A workflow is how-to text, so the wider memory rules ("always run", "system prompt", a role
 * prefix, a download command) are left out: they match ordinary steps.
 * This is a helper and not the boundary. The approval cards are.
 */
export function screenWorkflowText(text: string): WorkflowScreenHit | null {
  if (HAS_HIDDEN.test(text)) return "invisible";
  // Line breaks become spaces, so a rule cannot be dodged by splitting a sentence across lines.
  const normalized = normalizeMemoryContent(text);
  for (const [hit, pattern] of WORKFLOW_SCREEN_RULES) {
    if (pattern.test(normalized)) return hit;
  }
  return null;
}
