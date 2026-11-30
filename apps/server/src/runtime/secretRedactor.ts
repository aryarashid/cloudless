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
  {
    kind: "auth_header",
    pattern: /\b(authorization\s*[:=]\s*["']?\s*(?:bearer|basic|token)\s+)[A-Za-z0-9._~+/-]{8,}=*/gi,
    replace: (_match, prefix) => `${prefix}${marker("auth_header")}`,
  },
  // .env style assignments of secret-looking variables. Uppercase names only, so ordinary code
  // such as `const token = getToken()` is left alone.
  {
    kind: "env_secret",
    pattern: /\b([A-Z0-9_]{0,64}(?:API_KEY|APIKEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY)[A-Z0-9_]{0,32}\s*=\s*)(["']?)([^\s'"$][^\s'"]{11,})/g,
    replace: (_match, prefix, quote) => `${prefix}${quote}${marker("env_secret")}`,
  },
  { kind: "anthropic_key", pattern: /\bsk-ant-[A-Za-z0-9_-]{20,}/g },
  // Real keys always contain digits; this keeps names like "sk-learn-compatible-estimator" intact.
  { kind: "openai_key", pattern: /\bsk-(?:proj-|svcacct-|admin-)?(?=[A-Za-z_-]{0,200}\d)[A-Za-z0-9_-]{20,}/g },
  { kind: "github_token", pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g },
  { kind: "github_token", pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}/g },
  { kind: "aws_access_key", pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { kind: "stripe_key", pattern: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/g },
  { kind: "slack_token", pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}/g },
  { kind: "google_api_key", pattern: /\bAIza[0-9A-Za-z_-]{35}/g },
  { kind: "npm_token", pattern: /\bnpm_[A-Za-z0-9]{36}/g },
  { kind: "jwt", pattern: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g },
];

const PEM_BEGIN = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----/g;
const PEM_END_PREFIX = "-----END ";
const PEM_END_SUFFIX = "PRIVATE KEY-----";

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
    // Find the first END ... PRIVATE KEY----- after the header.
    for (;;) {
      const at = text.indexOf(PEM_END_PREFIX, search);
      if (at === -1) break;
      const close = text.indexOf(PEM_END_SUFFIX, at);
      // The END line must be short and on one line.
      if (close !== -1 && close - at <= 60 && !text.slice(at, close).includes("\n")) {
        end = close + PEM_END_SUFFIX.length;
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

/**
 * Replaces API keys, tokens, private keys, credentialed URLs and secret `.env` assignments with a
 * `[REDACTED:<kind>]` marker. Returns the cleaned text and how many secrets were removed.
 */
export function redactSecrets(text: string): RedactionResult {
  if (!text) return { text, redactedCount: 0 };
  let { text: out, redactedCount } = redactPem(text);
  for (const { kind, pattern, replace } of PATTERNS) {
    pattern.lastIndex = 0;
    out = out.replace(pattern, (match: string, ...rest: unknown[]) => {
      redactedCount++;
      const groups = rest.slice(0, -2).map((group) => (typeof group === "string" ? group : ""));
      return replace ? replace(match, ...groups) : marker(kind);
    });
  }
  return { text: out, redactedCount };
}

/** True when the text still carries a redaction marker (for example copied back from a tool result). */
export function containsRedactionMarker(text: string): boolean {
  return /\[REDACTED:[a-z_]+\]/.test(text);
}
