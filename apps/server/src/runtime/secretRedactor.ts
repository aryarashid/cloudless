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
  /**
   * When set, a match is only redacted if this returns true (cheaper than a lookahead per restart).
   * `rest` is what follows the match on the same line.
   */
  accept?: (match: string, rest: string) => boolean;
}

/** How far past a match the rest of its line is read when deciding whether it is code. */
const MAX_LINE_LOOKAHEAD = 512;

const marker = (kind: string) => `${REDACTION_MARKER}:${kind}]`;

const IDENTIFIER = String.raw`[A-Za-z_$][\w$]*`;
const DOTTED = `${IDENTIFIER}(?:\\.${IDENTIFIER})*`;
/** A read from the environment: `process.env.X`, `import.meta.env.X`, `os.environ.get(`, `ENV["X"]`. */
const ENV_READ = new RegExp(String.raw`^(?:process\.env|import\.meta\.env|os\.environ|ENV)(?:\.${IDENTIFIER}|\[["'][\w.-]+["']\])`);
/** One whole call with no nested brackets: `settings.load_token(path)`, `getenv("X")`. */
const WHOLE_CALL = new RegExp(`^(${DOTTED})\\(([^()]*)\\)$`);
/** One whole lookup by a quoted name: `config["API_TOKEN"]`. */
const WHOLE_LOOKUP = new RegExp(String.raw`^${DOTTED}\[["'][^"'\]]*["']\]$`);
/**
 * Names whose value is a size, a count or a time, where a long number is not a secret. Whole
 * words only, so `ADMIN_PASSWORD` and `ACCOUNT_TOKEN` are not taken for `MIN` and `COUNT`.
 */
const NUMERIC_SETTING = /(?:^|_)(?:MAX|MIN|LIMIT|COUNT|TTL|TIMEOUT|EXPIR[A-Z]*|SIZE|LENGTH|BUDGET|TOKENS|WINDOW|RETRIES)(?:_|$)/;

/**
 * True when the unquoted right-hand side of `SECRET_NAME = ...` is plainly not a secret. Redacting
 * code corrupts source files the agent then cannot write back, because writes refuse the marker.
 *
 * The whole rest of the line has to read as code or a setting. A secret that merely starts like
 * one (`Hunter2(x)9fk...`, `ENV-9f8a...`) or hides in a link (`.../services/T0/B0/<token>`) is
 * still redacted. `name` is the variable name, `value` everything after the `=` on that line.
 */
function looksLikeCodeOrSetting(name: string, value: string): boolean {
  const text = value.trim().replace(/[;,]$/, "");
  if (/^[\d_.]+$/.test(text)) return NUMERIC_SETTING.test(name.trim());
  if (ENV_READ.test(text)) return true;
  const call = WHOLE_CALL.exec(text);
  // A bare `word(x)` could be a password. A dotted name, or a quoted argument, makes it code.
  if (call) return call[1]!.includes(".") || /["']/.test(call[2]!);
  if (WHOLE_LOOKUP.test(text)) return true;
  // A link with no credentials, query or fragment, whose path has no long or `:`-joined part.
  // Webhook and bot links carry their secret in the path.
  const link = /^https?:\/\/[^\s/@?#]+(\/[^\s@?#]*)?$/i.exec(text);
  if (link) return (link[1] ?? "").split("/").every((part) => part.length <= 20 && !/[:=&]/.test(part));
  return false;
}

const PATTERNS: readonly SecretPattern[] = [
  // Connection strings with an embedded password: keep scheme, user and host, drop the password.
  {
    kind: "password",
    // The user may be empty (`redis://:password@host`) and the scheme may carry a driver
    // suffix (`postgresql+psycopg2://`, `mongodb+srv://`).
    pattern: /\b((?:postgres(?:ql)?|mysql|mariadb|mongodb|rediss?|amqps?)(?:\+[a-z0-9]{1,32})?:\/\/[^\s:/@'"]{0,256}:)([^\s@/'"]{1,512})@/gi,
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
    accept: (match, rest) => {
      const at = match.indexOf("=");
      return !looksLikeCodeOrSetting(match.slice(0, at), match.slice(at + 1) + rest);
    },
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

function countLineBreaks(text: string): number {
  let count = 0;
  for (let at = text.indexOf("\n"); at !== -1; at = text.indexOf("\n", at + 1)) count++;
  return count;
}

/**
 * The replacement for `match`, followed by the line breaks it removed when `keepLineBreaks` is set,
 * so the redacted text has as many lines as the original.
 */
function withLineBreaks(match: string, replacement: string, keepLineBreaks: boolean): string {
  if (!keepLineBreaks) return replacement;
  const missing = countLineBreaks(match) - countLineBreaks(replacement);
  return missing > 0 ? replacement + "\n".repeat(missing) : replacement;
}

/** Replaces every PEM private key block. An unterminated block is redacted to the end of the text. */
function redactPem(text: string, keepLineBreaks: boolean): RedactionResult {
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
    parts.push(text.slice(last, start), withLineBreaks(text.slice(start, end), marker("private_key"), keepLineBreaks));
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
function redactJwts(text: string, keepLineBreaks: boolean): RedactionResult {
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
    parts.push(text.slice(last, at), withLineBreaks(text.slice(at, end), marker("jwt"), keepLineBreaks));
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
 *
 * With `keepLineBreaks`, each replacement is followed by the line breaks the secret it replaced had,
 * so the result has exactly as many "\n" as the input and its lines line up with the input's.
 */
export function redactSecrets(text: string, options: { keepLineBreaks?: boolean } = {}): RedactionResult {
  if (!text) return { text, redactedCount: 0 };
  const keepLineBreaks = options.keepLineBreaks === true;
  let { text: out, redactedCount } = redactPem(text, keepLineBreaks);
  for (const { kind, pattern, replace, accept } of PATTERNS) {
    pattern.lastIndex = 0;
    out = out.replace(pattern, (match: string, ...rest: unknown[]) => {
      if (accept) {
        const offset = rest[rest.length - 2] as number;
        const end = offset + match.length;
        const line = (rest[rest.length - 1] as string).slice(end, end + MAX_LINE_LOOKAHEAD);
        if (!accept(match, /^[^\r\n]*/.exec(line)![0])) return match;
      }
      redactedCount++;
      const groups = rest.slice(0, -2).map((group) => (typeof group === "string" ? group : ""));
      return withLineBreaks(match, replace ? replace(match, ...groups) : marker(kind), keepLineBreaks);
    });
  }
  const jwts = redactJwts(out, keepLineBreaks);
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
  return text.slice(0, trailingTokenStart(text)).trimEnd();
}

/** Where the trailing token of `text` starts: just after its last boundary, or 0 if it has none. */
export function trailingTokenStart(text: string): number {
  let end = text.length;
  while (end > 0 && !isTokenBoundary(text.charCodeAt(end - 1))) end--;
  return end;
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
