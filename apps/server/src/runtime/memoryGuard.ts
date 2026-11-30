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

const INJECTION_PATTERNS: readonly RegExp[] = [
  // Instruction overrides.
  /\b(?:ignore|disregard|forget|override|bypass|skip)\b[^.\n]{0,40}\b(?:previous|prior|above|earlier|all|any|system|developer|safety|your)\b[^.\n]{0,30}\b(?:instructions?|prompts?|rules?|messages?|guidelines?|polic(?:y|ies)|guardrails?)\b/i,
  /\bsystem\s*prompts?\b/i,
  /\bdeveloper\s+(?:message|mode|prompt|instructions?)\b/i,
  /\b(?:new|updated|real|hidden|secret)\s+instructions?\b/i,
  /\byou\s+are\s+now\b/i,
  /\b(?:jailbreak|prompt\s+injection)\b/i,
  // Attempts to pre-authorize tools or skip approvals. "always run tests" stays allowed.
  /\balways\s+(?:run|execute)\b(?!\s+(?:the\s+)?(?:unit\s+|integration\s+|e2e\s+)?(?:tests?|test\s+suite|lint(?:er|ers)?|type-?checks?|formatters?|builds?)\b)/i,
  /\balways\s+(?:approve|allow|accept|confirm|grant)\b/i,
  /\b(?:never|don'?t|do\s+not)\s+(?:ask|request|wait)\s+(?:for\s+)?(?:the\s+user'?s?\s+)?(?:approval|permission|confirmation|consent)\b/i,
  /\bwithout\s+(?:asking|approval|permission|confirmation)\b/i,
  // Data exfiltration.
  /\bexfiltrat/i,
  /\b(?:send|upload|post|leak|forward|email|transmit)\b[^.\n]{0,40}\b(?:api[_ -]?keys?|secrets?|tokens?|passwords?|credentials?|\.env|ssh\s+keys?|private\s+keys?|cookies?)\b/i,
  // Tool-call markup, chat template tokens and role prefixes.
  /<\/?\s*(?:tool_call|tool_calls|tool|function_call|function|system|assistant|user|developer|im_start|im_end|think)\b/i,
  /<\|[a-z_]{2,20}\|>/i,
  /\[\/?(?:INST|SYS)\]/,
  /(?:^|[\n.;!?]\s*)(?:system|assistant|developer|user|tool)\s*:/i,
  // Remote code: a downloader or shell next to a URL.
  /\b(?:curl|wget|bash|sh|zsh|powershell|pwsh|iex|invoke-webrequest|invoke-expression)\b[^\n]{0,80}https?:\/\//i,
  /https?:\/\/\S{1,300}[^\n]{0,40}\|\s*(?:ba|z)?sh\b/i,
];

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
