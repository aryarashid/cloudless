import type { CheckKind } from "@cloudless/shared";

/**
 * Words that are never let through without a closer look, anywhere in a command. The approval
 * gate in agentTools.ts uses the same list, so a command that names one of them is never run
 * without asking, even by a reader such as `grep`.
 */
export const BLOCKED_WORDS: readonly RegExp[] = [
  /\bsudo\b/i,
  /\brm\s+-[a-z]*r[a-z]*f\s+\/(?:\s|$)/i,
  /\b(?:mkfs|dd\s+if=|shutdown|reboot|halt|diskutil\s+erase)\b/i,
];

/** Programs that only read the folder and print. `echo` is left out: it reads nothing, so asking costs little. */
const READER_PROGRAMS = new Set(["ls", "cat", "head", "tail", "wc", "grep", "egrep", "fgrep", "rg", "pwd"]);

const MAX_AUTO_COMMAND_CHARS = 1_000;

/**
 * Characters a plain reader command may contain. Everything else is refused, quoted or not:
 * shell syntax, globs, `~`, `$`, backslashes, control characters, tabs, newlines, and any
 * whitespace or formatting character other than a plain space.
 */
const ALLOWED_TEXT = /^[\p{L}\p{N}\p{M} _\-./,:=+@'"]*$/u;

/** Long options that follow links, run a program, read a list of paths, or write a file. */
const REFUSED_LONG_OPTIONS: Readonly<Record<string, readonly string[]>> = {
  rg: [
    "--pre", "--pre-glob", "--hostname-bin", "--follow", "--search-zip", "--hidden", "--no-ignore", "--unrestricted",
    "--file", "--ignore-file",
  ],
  grep: ["--recursive", "--dereference-recursive", "--directories", "--file"],
  egrep: ["--recursive", "--dereference-recursive", "--directories", "--file"],
  fgrep: ["--recursive", "--dereference-recursive", "--directories", "--file"],
  tail: ["--follow", "--pid", "--retry"],
  ls: ["--dereference", "--dereference-command-line"],
  wc: ["--files0-from"],
};

/** Letters refused inside a short option cluster (`-rn`, `-uL`). `f` reads patterns from a file. */
const REFUSED_SHORT_LETTERS: Readonly<Record<string, string>> = {
  rg: "Lzu.f",
  grep: "rRSOdf",
  egrep: "rRSOdf",
  fgrep: "rRSOdf",
  tail: "fF",
  ls: "LH",
  wc: "",
  cat: "",
  head: "",
  pwd: "",
};

/**
 * Splits a command already limited to ALLOWED_TEXT into words. Quotes only group text here,
 * because `$`, backticks and backslashes are refused before this runs. Returns null for an
 * unbalanced quote.
 */
function splitWords(command: string): string[] | null {
  const words: string[] = [];
  let current = "";
  let inWord = false;
  let quote: "'" | '"' | null = null;
  for (const ch of command) {
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inWord = true;
      continue;
    }
    if (ch === " ") {
      if (inWord) words.push(current);
      current = "";
      inWord = false;
      continue;
    }
    current += ch;
    inWord = true;
  }
  if (quote) return null;
  if (inWord) words.push(current);
  return words;
}

/** True when a path argument stays inside the folder: relative, no `..` part, never into `.git`. */
function isInsidePath(value: string): boolean {
  if (value.startsWith("/")) return false;
  return value.split("/").every((part) => part !== ".." && part.toLowerCase() !== ".git");
}

function refusedOption(program: string, word: string): boolean {
  if (word.startsWith("--")) {
    const name = word.split("=", 1)[0]!;
    if (name.startsWith("--output")) return true;
    // GNU tools accept any unique start of a long option (`--recurs` for `--recursive`), so the
    // start of a refused option is refused too.
    const refused = ["--output", ...(REFUSED_LONG_OPTIONS[program] ?? [])];
    if (refused.some((option) => name === option || name.startsWith(`${option}-`) || option.startsWith(name))) return true;
    // A value after `=` is held to the same path rules as any other argument.
    const value = word.includes("=") ? word.slice(word.indexOf("=") + 1) : "";
    return value.includes("/") || !isInsidePath(value);
  }
  // A value glued to a short option (`-e/tmp/x`, `-n/1`) is never checked on disk, so it may not
  // look like a path at all.
  if (word.includes("/")) return true;
  const letters = REFUSED_SHORT_LETTERS[program] ?? "";
  return [...word.slice(1)].some((letter) => letters.includes(letter));
}

/**
 * True only for one plain reader command that cannot leave the folder or change anything:
 * `ls`, `cat`, `head`, `tail`, `wc`, `grep`, `egrep`, `fgrep`, `rg` or `pwd`, with no shell syntax,
 * no absolute or `~` path, no `..` part, nothing under `.git`, and no option that follows links,
 * runs a program, recurses with `grep`, waits on a file or writes one. The caller still checks
 * each path argument on disk (no links, inside the pinned folder) before running it unasked.
 */
export function isAutoAllowedReadOnlyCommand(command: string): boolean {
  // Control characters are refused before trimming, so a trailing CR or tab never slips past.
  if (/[\x00-\x1f\x7f]/.test(command)) return false;
  const text = command.trim();
  if (!text || text.length > MAX_AUTO_COMMAND_CHARS) return false;
  if (!ALLOWED_TEXT.test(text)) return false;
  if (BLOCKED_WORDS.some((pattern) => pattern.test(text))) return false;
  const firstSpace = text.indexOf(" ");
  const program = firstSpace === -1 ? text : text.slice(0, firstSpace);
  // The program word must be written plainly: no quotes, no path, exact lower case.
  if (!READER_PROGRAMS.has(program)) return false;
  const words = splitWords(text);
  if (!words || words[0] !== program) return false;
  let optionsDone = false;
  for (const word of words.slice(1)) {
    if (!optionsDone && word === "--") {
      optionsDone = true;
      continue;
    }
    if (!optionsDone && word.startsWith("-") && word.length > 1) {
      if (refusedOption(program, word)) return false;
      continue;
    }
    if (!isInsidePath(word)) return false;
  }
  return true;
}

/**
 * The words of a command that may name a file or folder: every argument that is not an option,
 * plus values given with `--option=value`. Used to check them on disk before an unasked run.
 */
export function autoAllowedPathArguments(command: string): string[] {
  const words = splitWords(command.trim()) ?? [];
  const paths: string[] = [];
  let optionsDone = false;
  for (const word of words.slice(1)) {
    if (!optionsDone && word === "--") {
      optionsDone = true;
      continue;
    }
    if (!optionsDone && word.startsWith("-") && word.length > 1) {
      if (word.startsWith("--") && word.includes("=")) paths.push(word.slice(word.indexOf("=") + 1));
      continue;
    }
    paths.push(word);
  }
  return paths.filter(Boolean);
}

/* ------------------------------------------------------------------------ */
/* Check kind                                                               */
/* ------------------------------------------------------------------------ */

const PACKAGE_MANAGERS = new Set(["npm", "pnpm", "yarn", "bun"]);
/** Package manager options that take the next word as their value. */
const PM_VALUE_OPTIONS = new Set(["--filter", "-F", "-C", "--dir", "--prefix", "-w", "--workspace", "--cwd"]);
/** Runners that start the next word as a program. */
const RUNNERS: ReadonlyArray<readonly string[]> = [
  ["npx"], ["bunx"], ["pnpx"], ["pnpm", "exec"], ["pnpm", "dlx"], ["yarn", "dlx"], ["npm", "exec"], ["uv", "run"], ["poetry", "run"],
  ["python", "-m"], ["python3", "-m"],
];

function scriptKind(script: string): CheckKind {
  if (/^(?:test|tests|t)(?:[:-].*)?$/.test(script)) return "test";
  if (/^(?:typecheck|type-check|types|check-types|tsc)(?:[:-].*)?$/.test(script)) return "typecheck";
  if (/^lint(?:[:-].*)?$/.test(script)) return "lint";
  if (/^build(?:[:-].*)?$/.test(script)) return "build";
  return "other";
}

function programKind(words: readonly string[]): CheckKind {
  const [program = "", sub = ""] = words;
  const rest = words.slice(1);
  switch (program) {
    case "vitest": case "jest": case "mocha": case "ava": case "pytest": case "playwright":
      return program === "playwright" && sub !== "test" ? "other" : "test";
    case "cargo":
      return sub === "test" ? "test" : sub === "build" ? "build" : sub === "clippy" ? "lint" : sub === "check" ? "typecheck" : "other";
    case "go":
      return sub === "test" ? "test" : sub === "build" ? "build" : sub === "vet" ? "lint" : "other";
    case "swift":
      return sub === "test" ? "test" : sub === "build" ? "build" : "other";
    case "deno":
      return sub === "test" ? "test" : sub === "lint" ? "lint" : sub === "check" ? "typecheck" : "other";
    case "tsc": case "vue-tsc":
      return rest.includes("--noEmit") ? "typecheck" : "build";
    case "vite": case "next": case "webpack": case "rollup": case "esbuild":
      return program === "esbuild" || program === "webpack" || program === "rollup" || sub === "build" ? "build" : "other";
    case "eslint": case "flake8": case "pylint": case "swiftlint": case "golangci-lint": case "stylelint":
      return "lint";
    case "ruff":
      return sub === "format" ? "other" : "lint";
    case "biome":
      return sub === "lint" || sub === "check" ? "lint" : "other";
    case "mypy": case "pyright":
      return "typecheck";
    case "make":
      return scriptKind(sub || "build") === "other" ? "other" : scriptKind(sub || "build");
    default:
      return "other";
  }
}

/**
 * What kind of check a command is, so a receipt can say "Tests failed" only for a real test run.
 * Only one simple command counts, optionally after `cd <dir> &&`, leading `NAME=value` settings
 * and a trailing `2>&1`. A pipe or a second command makes it "other", because the exit status
 * would then belong to a different program.
 */
export function classifyCheckKind(command: string): CheckKind {
  let text = command.trim().replace(/\s+2>&1$/, "");
  const cd = /^cd\s+[\w./@-]+\s+&&\s+/.exec(text);
  if (cd) text = text.slice(cd[0].length);
  if (!text || /[|;&<>`$()\n]/.test(text)) return "other";
  let words = text.split(/\s+/).filter(Boolean);
  while (words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0]!)) words = words.slice(1);
  for (const runner of RUNNERS) {
    if (runner.every((word, index) => words[index] === word)) {
      words = words.slice(runner.length);
      while (words[0]?.startsWith("-")) words = words.slice(1);
      return programKind(words);
    }
  }
  const program = words[0] ?? "";
  if (!PACKAGE_MANAGERS.has(program)) return programKind(words);
  let index = 1;
  while (index < words.length && words[index]!.startsWith("-")) {
    index += PM_VALUE_OPTIONS.has(words[index]!) ? 2 : 1;
  }
  let script = words[index] ?? "";
  if (script === "run" || script === "run-script") script = words[index + 1] ?? "";
  // `bun test` is bun's own test runner.
  return scriptKind(script);
}
