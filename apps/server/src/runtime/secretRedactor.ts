/**
 * Redacts common credentials from tool output before it reaches the model context or SQLite.
 *
 * Every pattern starts with a fixed literal or a short bounded run (a key prefix, a URL scheme, a
 * header name) and uses only simple character classes after it, so matching stays linear in the
 * input size. PEM blocks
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

/** Base64 characters decoded to check a `-----BEGIN` header: 120 is 90 bytes, past any PEM header line. */
const BASE64_PEM_HEAD_CHARS = 120;

/** True when the first line of a base64 run, decoded, is a private key header. */
function decodedStartNamesPrivateKey(base64: string): boolean {
  try {
    // A wrapped run: its first lines joined without their line breaks.
    const joined = base64.slice(0, 2 * BASE64_PEM_HEAD_CHARS).replace(/[\r\n]/g, "");
    const size = Math.min(joined.length, BASE64_PEM_HEAD_CHARS);
    const head = joined.slice(0, size - (size % 4));
    const decoded = Buffer.from(head, "base64").toString("latin1");
    return decoded.split("\n", 1)[0]!.includes("PRIVATE KEY");
  } catch {
    return false;
  }
}

/** `-----BEGIN` in base64. */
const BASE64_PEM_START = "LS0tLS1CRUdJTi";
/** A shorter base64 run from `LS0tLS1CRUdJTi` is not taken for a key. */
const BASE64_PEM_MIN_CHARS = 40;
/** A first line at least this long may start a wrapped block (`base64` wraps at 76, `openssl base64` at 64). */
const BASE64_PEM_MIN_WIDTH = 60;
/**
 * The decoded end of a whole PEM: its END line and its line break. Without the line break, the next
 * line may still hold it (`Cg==`), so that line is taken too.
 */
const PEM_END_LINE = /-----END [^\n]*-----(?:\r?\n)+$/;

/** [A-Za-z0-9+/]: the base64 alphabet without padding. */
function isBase64(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 43 || code === 47;
}

function base64RunEnd(text: string, from: number): number {
  let i = from;
  while (i < text.length && isBase64(text.charCodeAt(i))) i++;
  return i;
}

/** Where up to two `=` starting at `from` end. */
function base64PaddingEnd(text: string, from: number): number {
  let i = from;
  while (i < from + 2 && text.charCodeAt(i) === 61) i++;
  return i;
}

/**
 * The line after the line break at `from` when it can belong to a wrapped base64 block: one or more
 * base64 characters, up to two `=`, then a line break or the end of the text. A line that starts
 * with `LS0tLS1CRUdJTi` starts a block of its own, so it never joins the one before it.
 */
function nextBase64Line(text: string, from: number): { start: number; runEnd: number; end: number } | null {
  let start = from;
  if (text.charCodeAt(start) === 13) start++;
  if (text.charCodeAt(start) !== 10) return null;
  start++;
  if (text.startsWith(BASE64_PEM_START, start)) return null;
  const runEnd = base64RunEnd(text, start);
  if (runEnd === start) return null;
  const end = base64PaddingEnd(text, runEnd);
  const next = text.charCodeAt(end);
  if (end < text.length && next !== 10 && next !== 13) return null;
  return { start, runEnd, end };
}

/**
 * True when full lines of a wrapped block already make a whole PEM: their joined length is whole
 * base64 and the last 60 characters (all on the last line, which ends at `lineEnd`) decode to an
 * END line. A line after a whole PEM is not part of it.
 */
function base64BlockIsWhole(text: string, lineEnd: number, joinedLength: number): boolean {
  if (joinedLength % 4 !== 0) return false;
  const tail = Buffer.from(text.slice(lineEnd - BASE64_PEM_MIN_WIDTH, lineEnd), "base64").toString("latin1");
  return PEM_END_LINE.test(tail);
}

/**
 * Replaces private keys in base64, as in Kubernetes secrets or `base64 key.pem`. A run from
 * `LS0tLS1CRUdJTi` is redacted only when its decoded start names a private key, so a certificate
 * stays. A first line of 60 or more characters with no padding goes on over the next lines of a
 * wrapped block: every next line of exactly the wrap width with no padding, then at most one shorter
 * or padded line, unless the lines so far already decode to a whole PEM. The wrap width is the first
 * line's, or the second line's when that is longer (a prefix shortened the first line). So a key's short last line is
 * taken, and a line after a key that ends on a full line (`done`) is not. Each block is judged on
 * its own and the scan resumes after it, so this is one forward pass.
 */
function redactBase64Pems(text: string, keepLineBreaks: boolean): RedactionResult {
  if (!text.includes(BASE64_PEM_START)) return { text, redactedCount: 0 };
  const parts: string[] = [];
  const owed: OwedLineBreaks[] = [];
  let length = 0;
  let count = 0;
  let last = 0;
  let from = 0;
  for (;;) {
    const start = text.indexOf(BASE64_PEM_START, from);
    if (start === -1) break;
    const firstEnd = base64RunEnd(text, start + BASE64_PEM_START.length);
    const width = firstEnd - start;
    if (width < BASE64_PEM_MIN_CHARS) {
      from = firstEnd;
      continue;
    }
    let end = base64PaddingEnd(text, firstEnd);
    // A whole key on one line takes no line after it.
    if (end === firstEnd && width >= BASE64_PEM_MIN_WIDTH && !base64BlockIsWhole(text, end, width)) {
      let joined = width;
      let line = nextBase64Line(text, end);
      // A first line shortened by a prefix (`key: LS0t...` wrapped whole) takes the next line's width.
      const lineWidth = line && line.end === line.runEnd ? Math.max(width, line.runEnd - line.start) : width;
      while (line && line.end === line.runEnd && line.runEnd - line.start === lineWidth) {
        end = line.end;
        joined += lineWidth;
        line = nextBase64Line(text, end);
      }
      if (line && line.end - line.start <= lineWidth && !base64BlockIsWhole(text, end, joined)) end = line.end;
    }
    from = end;
    if (!decodedStartNamesPrivateKey(text.slice(start, Math.min(end, start + 2 * BASE64_PEM_HEAD_CHARS)))) continue;
    const replacement = marker("private_key");
    parts.push(text.slice(last, start), replacement);
    length += start - last + replacement.length;
    const lost = keepLineBreaks ? lostLineBreaks(text.slice(start, end), replacement) : 0;
    if (lost) owed.push({ at: length, count: lost });
    count++;
    last = end;
  }
  if (!count) return { text, redactedCount: 0 };
  parts.push(text.slice(last));
  return { text: insertOwedLineBreaks(parts.join(""), owed), redactedCount: count };
}

const PATTERNS: readonly SecretPattern[] = [
  // Private keys in base64 are found by redactBase64Pems, before these patterns, so no pattern
  // can take a key's first line and leave the rest.
  // Database connection strings with an embedded password: keep scheme, user and host, drop the
  // password. The user may be empty (`redis://:password@host`) and the scheme may carry a driver
  // suffix (`postgresql+psycopg2://`, `mongodb+srv://`). Everything between the user's colon and
  // the `@` is the password here, even when it starts with digits (`postgres://u:5432,x@db`).
  {
    kind: "password",
    pattern: /\b((?:postgres(?:ql)?|mysql|mariadb|mongodb|rediss?|amqps?)(?:\+[a-z0-9]{1,32})?:\/\/[^\s:/@'"]{0,256}:)([^\s@/'"]{1,512})@/gi,
    replace: (_match, prefix) => `${prefix}${marker("password")}@`,
  },
  // Links with an embedded password in any other scheme (`https://`, `git+ssh://`, `ftp://`).
  // `?`, `#` and `[` end the user part, so a query or an IPv6 host is not read as one. A password
  // may hold `?` or `#`, but a port followed by `,` `;` or by a query or fragment with a `name=`
  // in it (`http://localhost:3000?to=a@b.com`) is not a password, nor is an image tag before a
  // digest (`docker://alpine:3.19@sha256:...`). The database schemes above are left to their own
  // pattern, the scheme starts only where a scheme can (not at `srv` in `mongodb+srv://`), and a
  // password already redacted is not counted again.
  {
    kind: "password",
    pattern: /(?<![a-z0-9+.-])(?!(?:postgres(?:ql)?|mysql|mariadb|mongodb|rediss?|amqps?)(?:\+[a-z0-9]{1,32})?:\/\/)([a-z][a-z0-9+.-]{0,63}:\/\/[^\s:/@?#[\]'"]{0,256}:)(?!\d{1,5}(?:[,;]|[?#&][^\s@/'"=]{0,512}=))(?!\[REDACTED:)([^\s@/'"]{1,512})@(?!sha(?:256|512):)/gi,
    replace: (_match, prefix) => `${prefix}${marker("password")}@`,
  },
  // Authorization headers: keep the header name and scheme so the output still reads correctly.
  // The name may end with a quote, as in JSON or a dict (`"Authorization": "Bearer ..."`).
  // No two adjacent quantifiers can match the same characters: the optional quote group must
  // start with a quote, so a long run of spaces is scanned once instead of once per split point.
  {
    kind: "auth_header",
    pattern: /\b(authorization["']?[\s\u00a0]*[:=][\s\u00a0]*(?:["'][\s\u00a0]*)?(?:bearer|basic|token)[\s\u00a0]+)[A-Za-z0-9._~+/-]{8,}=*/gi,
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

/** How many line breaks a replacement lost compared with the text it replaced. */
function lostLineBreaks(match: string, replacement: string): number {
  return Math.max(0, countLineBreaks(match) - countLineBreaks(replacement));
}

/** Line breaks one replacement owes: `count` of them, from position `at` of the redacted text. */
interface OwedLineBreaks {
  at: number;
  count: number;
}

/**
 * Puts the line breaks each replacement lost just before the next line break after it, or at the
 * end of the text when none follows. The rest of the replaced text's last line stays next to its
 * marker, so later patterns see the same line they see without `keepLineBreaks`. `owed` must be in
 * ascending order. Each line break is searched for once, so this stays linear.
 */
function insertOwedLineBreaks(text: string, owed: readonly OwedLineBreaks[]): string {
  if (!owed.length) return text;
  const parts: string[] = [];
  let last = 0;
  let index = 0;
  while (index < owed.length) {
    let at = text.indexOf("\n", owed[index]!.at);
    if (at === -1) at = text.length;
    let count = 0;
    while (index < owed.length && owed[index]!.at <= at) count += owed[index++]!.count;
    parts.push(text.slice(last, at), "\n".repeat(count));
    last = at;
  }
  parts.push(text.slice(last));
  return parts.join("");
}

/** Replaces every PEM private key block. An unterminated block is redacted to the end of the text. */
function redactPem(text: string, keepLineBreaks: boolean): RedactionResult {
  if (!text.includes("PRIVATE KEY-----")) return { text, redactedCount: 0 };
  const parts: string[] = [];
  const owed: OwedLineBreaks[] = [];
  let length = 0;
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
    const replacement = marker("private_key");
    parts.push(text.slice(last, start), replacement);
    length += start - last + replacement.length;
    const lost = keepLineBreaks ? lostLineBreaks(text.slice(start, end), replacement) : 0;
    if (lost) owed.push({ at: length, count: lost });
    count++;
    last = end;
    if (end >= text.length) break;
    PEM_BEGIN.lastIndex = end;
  }
  if (!count) return { text, redactedCount: 0 };
  parts.push(text.slice(last));
  return { text: insertOwedLineBreaks(parts.join(""), owed), redactedCount: count };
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
  const owed: OwedLineBreaks[] = [];
  let length = 0;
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
    const replacement = marker("jwt");
    parts.push(text.slice(last, at), replacement);
    length += at - last + replacement.length;
    const lost = keepLineBreaks ? lostLineBreaks(text.slice(at, end), replacement) : 0;
    if (lost) owed.push({ at: length, count: lost });
    count++;
    last = end;
    from = end;
  }
  if (!count) return { text, redactedCount: 0 };
  parts.push(text.slice(last));
  return { text: insertOwedLineBreaks(parts.join(""), owed), redactedCount: count };
}

/**
 * Replaces API keys, tokens, private keys, credentialed URLs and secret `.env` assignments with a
 * `[REDACTED:<kind>]` marker. Returns the cleaned text and how many secrets were removed.
 *
 * Always redact the complete text first and shorten it afterwards: a secret cut in half no longer
 * matches its pattern. Use `truncateRedacted` for the shortening.
 *
 * With `keepLineBreaks`, the line breaks a replaced secret had are put back just before the next line
 * break after it (or at the end of the text), so the result has exactly as many "\n" as the input,
 * its lines line up with the input's, and every pattern matches what it matches without the option.
 */
export function redactSecrets(text: string, options: { keepLineBreaks?: boolean } = {}): RedactionResult {
  if (!text) return { text, redactedCount: 0 };
  const keepLineBreaks = options.keepLineBreaks === true;
  let { text: out, redactedCount } = redactPem(text, keepLineBreaks);
  const base64Pems = redactBase64Pems(out, keepLineBreaks);
  out = base64Pems.text;
  redactedCount += base64Pems.redactedCount;
  for (const { kind, pattern, replace, accept } of PATTERNS) {
    pattern.lastIndex = 0;
    const owed: OwedLineBreaks[] = [];
    // How much longer the redacted text is than this pass's input so far, to place owed line breaks.
    let shift = 0;
    out = out.replace(pattern, (match: string, ...rest: unknown[]) => {
      const offset = rest[rest.length - 2] as number;
      if (accept) {
        const end = offset + match.length;
        const line = (rest[rest.length - 1] as string).slice(end, end + MAX_LINE_LOOKAHEAD);
        if (!accept(match, /^[^\r\n]*/.exec(line)![0])) return match;
      }
      redactedCount++;
      const groups = rest.slice(0, -2).map((group) => (typeof group === "string" ? group : ""));
      const replacement = replace ? replace(match, ...groups) : marker(kind);
      const lost = keepLineBreaks ? lostLineBreaks(match, replacement) : 0;
      if (lost) owed.push({ at: offset + shift + replacement.length, count: lost });
      shift += replacement.length - match.length;
      return replacement;
    });
    out = insertOwedLineBreaks(out, owed);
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

/** An unfinished last line longer than this keeps its start instead of being dropped whole. */
const MAX_DROPPED_LINE_CHARS = 2_000;
/** Characters cut from the end of such a long unfinished line, before its last partial word. */
const LONG_LINE_DROPPED_CHARS = 600;

/**
 * Drops the unfinished last line of output that may have been cut off or is still arriving: all
 * after the last "\n" or "\r" (progress bars redraw a line with "\r" only). A secret can hold
 * characters that end a word (`;` `,` a space inside quotes), so dropping only the last word could
 * still show the start of one. Every "\n" and "\r" is kept. When the unfinished line is longer than
 * 2,000 characters (one huge line, such as minified output cut at the output limit), its last 600
 * characters and then its last partial word are dropped. That leaves a very long value partly shown.
 */
export function dropUnfinishedLine(text: string): string {
  const start = Math.max(text.lastIndexOf("\n"), text.lastIndexOf("\r")) + 1;
  if (text.length - start <= MAX_DROPPED_LINE_CHARS) return text.slice(0, start);
  return text.slice(0, start) + dropTrailingPartialToken(text.slice(start, text.length - LONG_LINE_DROPPED_CHARS));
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
