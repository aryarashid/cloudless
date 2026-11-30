/**
 * Redacts common credentials from tool output before it reaches the model context or SQLite.
 *
 * Every pattern starts with a fixed literal (a key prefix, a URL scheme, a header name) and uses
 * only simple character classes after it, so matching stays linear in the input size. PEM blocks
 * are found with indexOf instead of a lazy regex, so a run of unterminated headers can never cause
 * quadratic rescans.
 */

/** Marker left where a secret was. Tools refuse to write it back into files. */
export const REDACTION_MARKER = "[REDACTED";

export interface RedactionResult {
  text: string;
  redactedCount: number;
}

interface SecretPattern {
  kind: string;
  pattern: RegExp;
  /** Builds the replacement. Defaults to replacing the whole match. */
  replace?: (match: string, ...groups: string[]) => string;
  /** When set, a match is only redacted if this returns true (cheaper than a lookahead per restart). */
  accept?: (match: string) => boolean;
}

const marker = (kind: string) => `${REDACTION_MARKER}:${kind}]`;

const PATTERNS: readonly SecretPattern[] = [
  // Connection strings with an embedded password: keep scheme, user and host, drop the password.
  {
    kind: "password",
    pattern: /\b((?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqps?):\/\/[^\s:/@'"]{1,256}:)([^\s@/'"]{1,512})@/gi,
    replace: (_match, prefix) => `${prefix}${marker("password")}@`,
  },
  // Authorization headers: keep the header name and scheme so the output still reads correctly.
  // No two adjacent quantifiers can match the same characters: the optional quote group must
  // start with a quote, so a long run of spaces is scanned once instead of once per split point.
  {
    kind: "auth_header",
    pattern: /\b(authorization[\s\u00a0]*[:=][\s\u00a0]*(?:["'][\s\u00a0]*)?(?:bearer|basic|token)[\s\u00a0]+)[A-Za-z0-9._~+/-]{8,}=*/gi,
    replace: (_match, prefix) => `${prefix}${marker("auth_header")}`,
  },
  // .env style assignments of secret-looking variables. Uppercase names only, so ordinary code
  // such as `const token = getToken()` is left alone. Quoted values are matched through their
  // closing quote (including embedded spaces) on the same line, in linear time.
  {
    kind: "env_secret",
    pattern: /\b([A-Z0-9_]{0,64}(?:API_KEY|APIKEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY)[A-Z0-9_]{0,32}\s*=\s*)"([^"$\r\n][^"\r\n]{11,})("?)/g,
    replace: (_match, prefix, _value, close) => `${prefix}"${marker("env_secret")}${close}`,
  },
  {
    kind: "env_secret",
    pattern: /\b([A-Z0-9_]{0,64}(?:API_KEY|APIKEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY)[A-Z0-9_]{0,32}\s*=\s*)'([^'$\r\n][^'\r\n]{11,})('?)/g,
    replace: (_match, prefix, _value, close) => `${prefix}'${marker("env_secret")}${close}`,
  },
  {
    kind: "env_secret",
    pattern: /\b([A-Z0-9_]{0,64}(?:API_KEY|APIKEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY)[A-Z0-9_]{0,32}\s*=\s*)([^\s'"$][^\s'"]{11,})/g,
    replace: (_match, prefix) => `${prefix}${marker("env_secret")}`,
  },
  { kind: "anthropic_key", pattern: /\bsk-ant-[A-Za-z0-9_-]{20,}/g },
  // Real keys always contain digits; this keeps names like "sk-learn-compatible-estimator" intact.
  // The digit check runs once per match instead of as a lookahead at every `sk-` restart.
  { kind: "openai_key", pattern: /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}/g, accept: (match) => /\d/.test(match) },
  { kind: "github_token", pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g },
  { kind: "github_token", pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}/g },
  { kind: "aws_access_key", pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { kind: "stripe_key", pattern: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/g },
  { kind: "slack_token", pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}/g },
  { kind: "google_api_key", pattern: /\bAIza[0-9A-Za-z_-]{35}/g },
  { kind: "npm_token", pattern: /\bnpm_[A-Za-z0-9]{36}/g },
  // JWTs are found by redactJwts: a regex restarts at every `-eyJ` and rescans the segment each time.
];

const PEM_BEGIN = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----/g;
const PEM_END_PREFIX = "-----END ";
const PEM_END_SUFFIX = "PRIVATE KEY-----";
/** Longest distance from "-----END " to "PRIVATE KEY-----" on a valid END line. */
const PEM_END_MAX_GAP = 60;

/** Replaces every PEM private key block. An unterminated block is redacted to the end of the text. */
function redactPem(text: string): RedactionResult {
  if (!text.includes("PRIVATE KEY-----")) return { text, redactedCount: 0 };
  const parts: string[] = [];
  let count = 0;
  let last = 0;
  PEM_BEGIN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = PEM_BEGIN.exec(text)) !== null) {
    const start = match.index;
    let end = text.length;
    let search = start + match[0].length;
    // Find the first END ... PRIVATE KEY----- after the header. Each END candidate is checked
    // only inside its own short window and the scan always moves forward, so this is linear.
    for (;;) {
      const at = text.indexOf(PEM_END_PREFIX, search);
      if (at === -1) break;
      const window = text.slice(at, at + PEM_END_MAX_GAP + PEM_END_SUFFIX.length);
      const close = window.indexOf(PEM_END_SUFFIX);
      // The END line must be short and on one line.
      if (close !== -1 && close <= PEM_END_MAX_GAP && !window.slice(0, close).includes("\n")) {
        end = at + close + PEM_END_SUFFIX.length;
        break;
      }
      search = at + PEM_END_PREFIX.length;
    }
    parts.push(text.slice(last, start), marker("private_key"));
    count++;
    last = end;
    if (end >= text.length) break;
    PEM_BEGIN.lastIndex = end;
  }
  if (!count) return { text, redactedCount: 0 };
  parts.push(text.slice(last));
  return { text: parts.join(""), redactedCount: count };
}

/** [A-Za-z0-9_-]: the base64url alphabet of a JWT segment. */
function isBase64Url(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 45 || code === 95;
}

/** A regex word character ([A-Za-z0-9_]), for the `\b` check before a JWT. */
function isWordChar(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;
}

function base64UrlRunEnd(text: string, from: number): number {
  let i = from;
  while (i < text.length && isBase64Url(text.charCodeAt(i))) i++;
  return i;
}

/**
 * Replaces `eyJ<10+>.eyJ<10+>.<10+>` JSON Web Tokens in one forward pass. When a candidate fails,
 * every other `eyJ` inside its first segment shares the same segment end and would fail the same
 * way, so the scan resumes after that segment and never rescans it.
 */
function redactJwts(text: string): RedactionResult {
  if (!text.includes("eyJ")) return { text, redactedCount: 0 };
  const parts: string[] = [];
  let count = 0;
  let last = 0;
  let from = 0;
  for (;;) {
    const at = text.indexOf("eyJ", from);
    if (at === -1) break;
    if (at > 0 && isWordChar(text.charCodeAt(at - 1))) {
      from = at + 1;
      continue;
    }
    const firstEnd = base64UrlRunEnd(text, at + 3);
    let end = -1;
    if (firstEnd - (at + 3) >= 10 && text.charCodeAt(firstEnd) === 46 && text.startsWith("eyJ", firstEnd + 1)) {
      const secondEnd = base64UrlRunEnd(text, firstEnd + 4);
      if (secondEnd - (firstEnd + 4) >= 10 && text.charCodeAt(secondEnd) === 46) {
        const thirdEnd = base64UrlRunEnd(text, secondEnd + 1);
        if (thirdEnd - (secondEnd + 1) >= 10) end = thirdEnd;
      }
    }
    if (end === -1) {
      from = Math.max(at + 1, firstEnd);
      continue;
    }
    parts.push(text.slice(last, at), marker("jwt"));
    count++;
    last = end;
    from = end;
  }
  if (!count) return { text, redactedCount: 0 };
  parts.push(text.slice(last));
  return { text: parts.join(""), redactedCount: count };
}

/**
 * Replaces API keys, tokens, private keys, credentialed URLs and secret `.env` assignments with a
 * `[REDACTED:<kind>]` marker. Returns the cleaned text and how many secrets were removed.
 *
 * Always redact the complete text first and shorten it afterwards: a secret cut in half no longer
 * matches its pattern. Use `truncateRedacted` for the shortening.
 */
export function redactSecrets(text: string): RedactionResult {
  if (!text) return { text, redactedCount: 0 };
  let { text: out, redactedCount } = redactPem(text);
  for (const { kind, pattern, replace, accept } of PATTERNS) {
    pattern.lastIndex = 0;
    out = out.replace(pattern, (match: string, ...rest: unknown[]) => {
      if (accept && !accept(match)) return match;
      redactedCount++;
      const groups = rest.slice(0, -2).map((group) => (typeof group === "string" ? group : ""));
      return replace ? replace(match, ...groups) : marker(kind);
    });
  }
  const jwts = redactJwts(out);
  return { text: jwts.text, redactedCount: redactedCount + jwts.redactedCount };
}

/** Characters that end a token: whitespace, quotes and brackets. No secret pattern spans them. */
function isTokenBoundary(code: number): boolean {
  return code <= 0x20 || code === 0x22 || code === 0x27 || code === 0x60 || code === 0x3c || code === 0x3e ||
    code === 0x28 || code === 0x29 || code === 0x5b || code === 0x5d || code === 0x7b || code === 0x7d ||
    code === 0x2c || code === 0x3b || code === 0x85 || code === 0xa0 || code === 0x2028 || code === 0x2029;
}

/**
 * Drops the trailing token of text that was cut mid-stream. The cut may have split a secret, and a
 * fragment is too short for its pattern to recognize, so it is removed rather than shown.
 */
export function dropTrailingPartialToken(text: string): string {
  let end = text.length;
  while (end > 0 && !isTokenBoundary(text.charCodeAt(end - 1))) end--;
  return text.slice(0, end).trimEnd();
}

/**
 * Shortens already-redacted text to at most `maxChars`, dropping a token split by the cut. Text
 * that fits is returned unchanged.
 */
export function truncateRedacted(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  return { text: dropTrailingPartialToken(text.slice(0, Math.max(0, maxChars))), truncated: true };
}

/** True when the text still carries a redaction marker (for example copied back from a tool result). */
export function containsRedactionMarker(text: string): boolean {
  return /\[REDACTED:[a-z_]+\]/.test(text);
}
