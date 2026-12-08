import { lstatSync, readdirSync, readFileSync, type Dirent } from "node:fs";
import path from "node:path";
import { redactSecrets } from "./secretRedactor.js";

export interface ProjectBriefOptions {
  /** Other chats in the same folder; the three newest are listed. */
  recentChats?: Array<{ title: string; updatedAt: number }>;
  /** The newest work done in another chat in this folder, so a new chat can pick up where it left off. */
  lastSession?: LastSession | null;
  /** Upper bound on the brief's length. Defaults to 700 characters. */
  maxChars?: number;
}

/** The parts of an earlier run the brief uses. A `RunRecord` fits. */
export interface LastSession {
  status: string;
  startedAt: number;
  files: ReadonlyArray<{ path: string }>;
  lastCheck: { command: string; outcome: string } | null;
  plan: ReadonlyArray<{ label: string; status: string }>;
}

const LAST_SESSION_FILES = 4;
const LAST_SESSION_CHARS = 260;
const COMMAND_CHARS = 60;

const DEFAULT_MAX_CHARS = 700;
const MAX_MANIFEST_BYTES = 256 * 1024;
const LAYOUT_LIMIT = 16;
const MIN_LAYOUT_NAMES = 4;
const NAME_CHARS = 40;
const TITLE_CHARS = 60;
const RECENT_CHATS = 3;

/** Folders that hold dependencies, caches or build output rather than the project itself. */
const IGNORED = new Set([
  "node_modules", "bower_components", "dist", "build", "out", "target", "coverage", "__pycache__", "venv", "vendor",
  "Pods", "DerivedData", "obj", "tmp",
]);

type PackageManager = "npm" | "pnpm" | "yarn" | "bun";

/** One line of plain text: control and format characters removed, whitespace collapsed, cut to `max`. */
function oneLine(text: string, max: number): string {
  const flat = text
    .replace(/[\t\n\v\f\r\u2028\u2029]+/g, " ")
    .replace(/[\p{Cc}\p{Cf}]/gu, "")
    .replace(/\s+/g, " ")
    .trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** Reads a small regular file in the root. Never follows a symbolic link; null when missing or too big. */
function readManifest(root: string, name: string): string | null {
  try {
    const file = path.join(root, name);
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.size > MAX_MANIFEST_BYTES) return null;
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

function isRegularFile(root: string, name: string): boolean {
  try {
    return lstatSync(path.join(root, name)).isFile();
  } catch {
    return false;
  }
}

function parseJson(text: string | null): Record<string, unknown> | null {
  if (!text) return null;
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function packageManager(names: ReadonlySet<string>, manifest: Record<string, unknown> | null): PackageManager {
  if (names.has("pnpm-lock.yaml")) return "pnpm";
  if (names.has("yarn.lock")) return "yarn";
  if (names.has("bun.lockb") || names.has("bun.lock")) return "bun";
  if (names.has("package-lock.json") || names.has("npm-shrinkwrap.json")) return "npm";
  const declared = typeof manifest?.packageManager === "string" ? /^(npm|pnpm|yarn|bun)@/.exec(manifest.packageManager)?.[1] : undefined;
  if (declared) return declared as PackageManager;
  if (names.has("pnpm-workspace.yaml")) return "pnpm";
  return "npm";
}

function scriptCommand(pm: PackageManager, script: string): string {
  if (pm === "npm") return script === "test" ? "npm test" : `npm run ${script}`;
  if (pm === "bun") return `bun run ${script}`;
  return `${pm} ${script}`;
}

interface Detected {
  kinds: string[];
  checks: string[];
  run: string | null;
}

function detect(root: string, entries: Dirent[]): Detected {
  const names = new Set(entries.map((entry) => entry.name));
  const dirs = new Set(entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name));
  const kinds: string[] = [];
  const checks: string[] = [];
  let run: string | null = null;

  if (names.has("package.json") && isRegularFile(root, "package.json")) {
    const manifest = parseJson(readManifest(root, "package.json"));
    const pm = packageManager(names, manifest);
    const workspaces = manifest?.workspaces;
    const hasWorkspaces = Array.isArray(workspaces) ? workspaces.length > 0
      : typeof workspaces === "object" && workspaces !== null;
    if (names.has("pnpm-workspace.yaml")) kinds.push("Node.js monorepo (pnpm workspaces)");
    else if (hasWorkspaces) kinds.push(`Node.js monorepo (${pm} workspaces)`);
    else kinds.push("Node.js");
    if (names.has("tsconfig.json")) kinds.push("TypeScript");
    const scripts = manifest?.scripts;
    if (typeof scripts === "object" && scripts !== null) {
      const has = (name: string) => {
        const body = (scripts as Record<string, unknown>)[name];
        return typeof body === "string" && body.trim().length > 0;
      };
      for (const name of ["test", "typecheck", "lint", "build"]) {
        if (!has(name)) continue;
        // npm's placeholder test script only prints an error.
        if (name === "test" && /no test specified/i.test(String((scripts as Record<string, unknown>).test))) continue;
        checks.push(scriptCommand(pm, name));
      }
      if (has("dev")) run = scriptCommand(pm, "dev");
    }
  }

  const cargo = readManifest(root, "Cargo.toml");
  if (cargo !== null) {
    kinds.push(/^\s*\[workspace\]/m.test(cargo) ? "Rust workspace" : "Rust");
    checks.push("cargo test");
  }

  const pyproject = readManifest(root, "pyproject.toml");
  const python = pyproject !== null || ["setup.py", "setup.cfg", "requirements.txt", "Pipfile"].some((name) => isRegularFile(root, name));
  if (python) {
    kinds.push("Python");
    const setupCfg = readManifest(root, "setup.cfg");
    const usesPytest = isRegularFile(root, "pytest.ini") || isRegularFile(root, "conftest.py") || dirs.has("tests") ||
      dirs.has("test") || /pytest/.test(pyproject ?? "") || /\[tool:pytest\]/.test(setupCfg ?? "");
    if (usesPytest) checks.push("pytest");
  }

  if (isRegularFile(root, "go.mod")) {
    kinds.push("Go");
    checks.push("go test ./...");
  }

  if (isRegularFile(root, "Package.swift")) {
    kinds.push("Swift package");
    checks.push("swift test");
  }
  if ([...names].some((name) => name.endsWith(".xcodeproj") || name.endsWith(".xcworkspace"))) kinds.push("Xcode project");

  if (["build.gradle", "build.gradle.kts", "settings.gradle", "settings.gradle.kts"].some((name) => isRegularFile(root, name))) {
    kinds.push("Gradle");
    checks.push(isRegularFile(root, "gradlew") ? "./gradlew test" : "gradle test");
  } else if (isRegularFile(root, "pom.xml")) {
    kinds.push("Maven");
    checks.push("mvn test");
  }

  if (isRegularFile(root, "Gemfile")) {
    kinds.push("Ruby");
    if (dirs.has("spec")) checks.push("bundle exec rspec");
    else if (isRegularFile(root, "Rakefile")) checks.push("bundle exec rake test");
  }

  const composer = readManifest(root, "composer.json");
  if (composer !== null) {
    kinds.push("PHP");
    const scripts = parseJson(composer)?.scripts;
    if (typeof scripts === "object" && scripts !== null && "test" in scripts) checks.push("composer test");
    else if (isRegularFile(root, "phpunit.xml") || isRegularFile(root, "phpunit.xml.dist")) checks.push("vendor/bin/phpunit");
  }

  const makefile = readManifest(root, "Makefile");
  if (makefile !== null && /^test\s*:/m.test(makefile)) checks.push("make test");

  return { kinds, checks, run };
}

/** Top-level names, folders first, skipping hidden and generated ones. */
function layoutNames(entries: Dirent[]): string[] {
  const visible = entries.filter((entry) => !entry.name.startsWith(".") && !IGNORED.has(entry.name));
  const order = (a: Dirent, b: Dirent) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  const folders = visible.filter((entry) => entry.isDirectory()).sort(order);
  const files = visible.filter((entry) => !entry.isDirectory()).sort(order);
  return [
    ...folders.map((entry) => `${oneLine(entry.name, NAME_CHARS)}/`),
    ...files.map((entry) => oneLine(entry.name, NAME_CHARS)),
  ].filter((name) => name && name !== "/");
}

function layoutLine(names: string[], shown: number): string | null {
  const count = Math.min(shown, names.length);
  const rest = names.length - count;
  if (count === 0) return null;
  return `Layout: ${[...names.slice(0, count), ...(rest > 0 ? [`+${rest} more`] : [])].join(", ")}`;
}

function earlierLines(chats: ProjectBriefOptions["recentChats"]): string[] {
  if (!Array.isArray(chats)) return [];
  return chats
    .filter((chat) => chat && typeof chat.title === "string")
    .map((chat, index) => ({ chat, index, at: typeof chat.updatedAt === "number" && Number.isFinite(chat.updatedAt) ? chat.updatedAt : null }))
    .sort((a, b) => (b.at ?? Number.NEGATIVE_INFINITY) - (a.at ?? Number.NEGATIVE_INFINITY) || a.index - b.index)
    .slice(0, RECENT_CHATS)
    .flatMap(({ chat, at }) => {
      const title = oneLine(redactSecrets(chat.title).text, TITLE_CHARS);
      if (!title) return [];
      let date = "";
      try {
        if (at !== null) date = ` (${new Date(at).toISOString().slice(0, 10)})`;
      } catch {
        date = "";
      }
      return [`Earlier here: ${title}${date}`];
    });
}

const OUTCOME_WORDS: Record<string, string> = {
  exit_ok: "passed", exit_error: "failed", timed_out: "timed out", stopped: "was stopped", output_limit: "hit its output limit",
  spawn_error: "could not start",
};

/**
 * One line on what the last session in this folder did: when, how it ended, the files it changed,
 * its last command and how that went, and plan progress. Paths, the command and the plan step are
 * cut to one short line and redacted; no tool output is copied. "" when there is nothing to say.
 */
export function lastSessionLine(run: LastSession | null | undefined, max = LAST_SESSION_CHARS): string {
  if (!run || typeof run !== "object") return "";
  const parts: string[] = [];
  const files: string[] = [];
  for (const file of Array.isArray(run.files) ? run.files : []) {
    const name = typeof file?.path === "string" ? oneLine(redactSecrets(file.path).text, NAME_CHARS) : "";
    if (name && !files.includes(name)) files.push(name);
  }
  if (files.length) {
    const shown = files.slice(-LAST_SESSION_FILES);
    parts.push(`changed ${shown.join(", ")}${files.length > shown.length ? ` +${files.length - shown.length} more` : ""}`);
  }
  const check = run.lastCheck;
  if (check && typeof check.command === "string" && check.command.trim()) {
    const outcome = OUTCOME_WORDS[check.outcome] ?? "ran";
    parts.push(`\`${oneLine(redactSecrets(check.command).text, COMMAND_CHARS)}\` ${outcome}`);
  }
  const plan = Array.isArray(run.plan) ? run.plan : [];
  if (plan.length) {
    const done = plan.filter((step) => step?.status === "done" || step?.status === "skipped").length;
    const next = plan.find((step) => step?.status === "in_progress" || step?.status === "pending");
    const label = next && typeof next.label === "string" ? oneLine(redactSecrets(next.label).text, 50) : "";
    parts.push(`plan ${done}/${plan.length} done${label && done < plan.length ? `, next: ${label}` : ""}`);
  }
  if (!parts.length) return "";
  let date = "";
  try {
    if (Number.isFinite(run.startedAt)) date = new Date(run.startedAt).toISOString().slice(0, 10);
  } catch {
    date = "";
  }
  const ended = run.status === "paused" ? "paused" : run.status === "failed" ? "failed" : run.status === "running" ? "still running"
    : run.status === "done" ? "" : "stopped";
  const head = `Last session here${date || ended ? ` (${[date, ended].filter(Boolean).join(", ")})` : ""}: `;
  let line = head + parts.join("; ");
  while (line.length > max && parts.length > 1) {
    parts.shift();
    line = head + parts.join("; ");
  }
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/**
 * A short, plain description of a linked folder: what kind of project it is, the commands that
 * check it, its top-level layout, what the last session here did and the most recent other chats
 * about it. Read only and deterministic: manifests are parsed for known fields only, script bodies and file contents are
 * never copied, symbolic links are not followed, and names are cleaned and cut. Returns "" when
 * the folder cannot be read. Treat the result as data, not instructions.
 */
export function buildProjectBrief(root: string, options: ProjectBriefOptions = {}): string {
  try {
    if (typeof root !== "string" || !path.isAbsolute(root)) return "";
    const max = typeof options.maxChars === "number" && Number.isFinite(options.maxChars)
      ? Math.max(1, Math.floor(options.maxChars)) : DEFAULT_MAX_CHARS;
    let entries: Dirent[];
    try {
      entries = readdirSync(root, { withFileTypes: true });
    } catch {
      return "";
    }
    const { kinds, checks, run } = detect(root, entries);
    const head = [
      ...(kinds.length ? [`Kind: ${kinds.join(", ")}`] : []),
      ...(checks.length ? [`Check: ${checks.join(", ")}`] : []),
      ...(run ? [`Run: ${run}`] : []),
    ];
    const names = layoutNames(entries);
    let earlier = earlierLines(options.recentChats);
    let session = lastSessionLine(options.lastSession);
    let shown = Math.min(LAYOUT_LIMIT, names.length);
    const render = () => {
      const layout = layoutLine(names, shown);
      return [...head, ...(layout ? [layout] : []), ...(session ? [session] : []), ...earlier].join("\n");
    };
    let text = render();
    while (text.length > max && shown > MIN_LAYOUT_NAMES) {
      shown--;
      text = render();
    }
    while (text.length > max && earlier.length) {
      earlier = earlier.slice(0, -1);
      text = render();
    }
    if (text.length > max && session) {
      session = "";
      text = render();
    }
    while (text.length > max && shown > 0) {
      shown--;
      text = render();
    }
    if (text.length <= max) return text;
    // Still too long: keep whole lines that fit, or cut the first one.
    const kept: string[] = [];
    for (const line of text.split("\n")) {
      if ([...kept, line].join("\n").length > max) break;
      kept.push(line);
    }
    if (kept.length) return kept.join("\n");
    return max > 1 ? `${text.slice(0, max - 1)}…` : text.slice(0, max);
  } catch {
    return "";
  }
}
