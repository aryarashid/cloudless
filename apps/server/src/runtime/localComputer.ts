import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import nodePath from "node:path";
import { CONNECTION_SOURCES } from "./connectionConfigs.js";

/** Maximum file size read by `local_read_file` (matches workspace file reads). */
export const MAX_LOCAL_FILE_BYTES = 512 * 1024;
const DEFAULT_MAX_ENTRIES = 150;
const DEFAULT_WALK_BUDGET_MS = 3_000;
const MAX_VISITED_DIRS = 2_000;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export const SENSITIVE_PATH_ERROR =
  "That path is protected because it can hold passwords or keys, so Cloudless will not read it.";

/** Directory names that can hold credentials, keys, or private browser/app vaults. */
const SENSITIVE_DIR_NAMES = new Set([
  ".ssh",
  ".gnupg",
  ".gpg",
  ".aws",
  ".kube",
  ".azure",
  ".gcloud",
  ".password-store",
  ".1password",
  ".android-keys",
  ".appstoreconnect",
  ".blacksmith",
  ".cli-proxy-api",
  ".docker",
  "keychains",
]);

/** Relative path prefixes (lowercase, POSIX slashes) under the home folder that hold credentials or private vaults. */
const SENSITIVE_HOME_SUBPATHS: readonly string[] = [
  ".config/gh",
  ".config/gcloud",
  ".config/hub",
  ".config/agent-access",
  ".config/op",
  ".config/1password",
  "library/keychains",
  "library/cookies",
  "library/mail",
  "library/messages",
  "library/safari",
  "library/accounts",
  "library/group containers",
  "library/application support/google/chrome",
  "library/application support/firefox",
  "library/application support/1password",
  "library/application support/bravesoftware",
  "library/application support/arc",
  "library/application support/microsoft edge",
];

/** Exact lowercase filenames that commonly store secrets or tokens. */
const SENSITIVE_FILE_NAMES = new Set([
  ".env",
  ".netrc",
  ".npmrc",
  ".pypirc",
  ".yarnrc",
  ".yarnrc.yml",
  ".git-credentials",
  ".pgpass",
  ".my.cnf",
  ".htpasswd",
  ".claude.json",
  ".aider.conf.yml",
  "credentials",
  "credentials.json",
  "credentials.toml",
  "secrets.json",
  "secrets.yaml",
  "secrets.yml",
  "token.json",
  "auth.json",
]);

/** Safe `.env.*` template filenames that hold examples rather than live secrets. */
const SAFE_ENV_TEMPLATE = /^\.env\.(?:example|sample|template|dist)$/i;
const SENSITIVE_KEY_FILE = /^(?:id_(?:rsa|ed25519|ecdsa|dsa)(?:\..+)?|.*\.(?:pem|key|p12|pfx|jks|keystore|kdbx|ovpn|ppk))$/i;
const SENSITIVE_HOME_DOTFILE = /^\..*(?:token|secret|key|cred|auth|password|history)/i;
const SENSITIVE_SYSTEM_PATHS = new Set([
  "/etc/shadow",
  "/etc/master.passwd",
  "/etc/sudoers",
  "/private/etc/shadow",
  "/private/etc/master.passwd",
  "/private/etc/sudoers",
]);

/** Heavy build, dependency, or system directories skipped while walking. */
const SKIPPED_WALK_DIRS = new Set([
  ".git",
  ".trash",
  "node_modules",
  "dist",
  "build",
  "target",
  ".next",
  "vendor",
  "pods",
  "deriveddata",
  "__pycache__",
  "venv",
  ".venv",
]);

/** Large macOS/OS user folders not expanded during a home-root walk unless explicitly requested. */
const HOME_ROOT_NO_DESCEND = new Set([
  "library",
  "pictures",
  "music",
  "movies",
  "applications",
  "public",
  "appdata",
]);

/** Root-level overview filenames reported for each discovered git repository (names only, never contents). */
const REPO_OVERVIEW_NAMES = new Set([
  "readme.md",
  "readme.txt",
  "readme.rst",
  "readme",
  "package.json",
  "cargo.toml",
  "pyproject.toml",
  "setup.py",
  "go.mod",
  "gemfile",
  "pubspec.yaml",
  "project.yml",
  "composer.json",
  "makefile",
  "cmakelists.txt",
  "agents.md",
  "claude.md",
]);

function posixLower(value: string): string {
  return value.replace(/\\/g, "/").toLowerCase();
}

function pathParts(value: string): string[] {
  return value.replace(/\\/g, "/").split("/").filter(Boolean);
}

function connectionConfigPathsFor(homeDir: string): Set<string> {
  const paths = new Set<string>();
  const homes = new Set([nodePath.resolve(homeDir)]);
  try {
    homes.add(realpathSync(homeDir));
  } catch {
    // Ignore when homeDir does not exist on disk yet.
  }
  for (const home of homes) {
    for (const source of CONNECTION_SOURCES) {
      let files: string[] = [];
      try {
        files = source.files(home, process.platform, process.env);
      } catch {
        continue;
      }
      for (const file of files) {
        const resolved = nodePath.resolve(file);
        paths.add(posixLower(resolved));
        try {
          paths.add(posixLower(realpathSync(resolved)));
        } catch {
          // Config file may not exist yet; normalized path still protects it.
        }
      }
    }
  }
  return paths;
}

/**
 * True when `targetPath` points to or lives inside a sensitive credential, key, or vault location.
 * Checked on both the requested path and the resolved realpath so symlinks cannot bypass it.
 */
export function isSensitiveLocalPath(targetPath: string, homeDir: string = homedir()): boolean {
  const normalized = nodePath.resolve(targetPath);
  const lowerPosix = posixLower(normalized);
  if (SENSITIVE_SYSTEM_PATHS.has(lowerPosix)) return true;
  if (connectionConfigPathsFor(homeDir).has(lowerPosix)) return true;

  const parts = pathParts(normalized).map((part) => part.toLowerCase());
  for (const part of parts) {
    if (SENSITIVE_DIR_NAMES.has(part)) return true;
  }

  const base = parts.at(-1) ?? "";
  if (base) {
    if (SENSITIVE_FILE_NAMES.has(base)) return true;
    if (base.startsWith(".env.") && !SAFE_ENV_TEMPLATE.test(base)) return true;
    if (SENSITIVE_KEY_FILE.test(base)) return true;
  }

  const resolvedHome = nodePath.resolve(homeDir);
  const relFromHome = nodePath.relative(resolvedHome, normalized);
  if (relFromHome && !relFromHome.startsWith("..") && !nodePath.isAbsolute(relFromHome)) {
    const relPosix = posixLower(relFromHome);
    for (const prefix of SENSITIVE_HOME_SUBPATHS) {
      if (relPosix === prefix || relPosix.startsWith(`${prefix}/`)) return true;
    }
    // Top-level sensitive dotfiles in $HOME (e.g. ~/.atlassian-token, ~/.emulator_console_auth_token).
    if (!relPosix.includes("/") && SENSITIVE_HOME_DOTFILE.test(relPosix)) return true;
  }

  return false;
}

/** Shortens a path under `homeDir` to `~` or `~/...` for readable output. */
export function formatLocalDisplayPath(targetPath: string, homeDir: string = homedir()): string {
  const resolvedHome = nodePath.resolve(homeDir);
  const resolvedTarget = nodePath.resolve(targetPath);
  if (resolvedTarget === resolvedHome) return "~";
  const rel = nodePath.relative(resolvedHome, resolvedTarget);
  if (rel && !rel.startsWith("..") && !nodePath.isAbsolute(rel)) {
    return `~/${rel.replace(/\\/g, "/")}`;
  }
  return resolvedTarget;
}

/** Expands `~` / `~/...` and resolves relative paths against `homeDir`. */
export function expandLocalPath(rawPath: string, homeDir: string = homedir()): string {
  const trimmed = rawPath.trim();
  if (trimmed.includes("\0")) throw new Error("Path contains an invalid character.");
  const baseHome = nodePath.resolve(homeDir);
  if (!trimmed || trimmed === "~") return baseHome;
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return nodePath.resolve(baseHome, trimmed.slice(2));
  }
  return nodePath.isAbsolute(trimmed) ? nodePath.resolve(trimmed) : nodePath.resolve(baseHome, trimmed);
}

export interface ResolvedLocalPath {
  requested: string;
  resolved: string;
  display: string;
}

/**
 * Resolves a local path, verifies it exists, and refuses sensitive credential paths both before
 * and after symlink resolution.
 */
export function resolveLocalPath(rawPath: string, homeDir: string = homedir()): ResolvedLocalPath {
  const effectiveHome = (() => {
    try {
      return realpathSync(homeDir);
    } catch {
      return nodePath.resolve(homeDir);
    }
  })();
  const requested = expandLocalPath(rawPath, effectiveHome);
  if (isSensitiveLocalPath(requested, effectiveHome) || isSensitiveLocalPath(requested, homeDir)) {
    throw new Error(SENSITIVE_PATH_ERROR);
  }
  let resolved: string;
  try {
    resolved = realpathSync(requested);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") throw new Error(`Path not found: ${rawPath.trim() || "~"}.`);
    if (code === "EACCES" || code === "EPERM") throw new Error(`Cannot access: ${rawPath.trim() || "~"}.`);
    throw error;
  }
  if (isSensitiveLocalPath(resolved, effectiveHome) || isSensitiveLocalPath(resolved, homeDir)) {
    throw new Error(SENSITIVE_PATH_ERROR);
  }
  return {
    requested,
    resolved,
    display: formatLocalDisplayPath(resolved, effectiveHome),
  };
}

function isGitRepoDir(dirPath: string): boolean {
  try {
    const info = lstatSync(nodePath.join(dirPath, ".git"), { throwIfNoEntry: false });
    return Boolean(info && (info.isDirectory() || info.isFile()));
  } catch {
    return false;
  }
}

function repoOverviewFiles(dirPath: string): string[] {
  try {
    const entries = readdirSync(dirPath, { withFileTypes: true });
    const found: string[] = [];
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      if (REPO_OVERVIEW_NAMES.has(entry.name.toLowerCase())) found.push(entry.name);
    }
    return found.sort((a, b) => {
      const aReadme = a.toLowerCase().startsWith("readme") ? 0 : 1;
      const bReadme = b.toLowerCase().startsWith("readme") ? 0 : 1;
      return aReadme - bReadme || a.localeCompare(b, "en");
    }).slice(0, 6);
  } catch {
    return [];
  }
}

export interface LocalRepoEntry {
  path: string;
  files: string[];
}

export interface LocalListResult {
  path: string;
  entries?: string[];
  repos?: LocalRepoEntry[];
  total: number;
  more: number;
  partial: boolean;
}

/**
 * Lists visible files and folders on this computer, or scans for local git repositories when
 * `reposOnly` is true. Skips hidden dotfiles/dotdirs, sensitive paths, symlinks, and heavy build
 * directories, and stops cleanly under a time and directory budget.
 */
export function listLocalFiles(options: {
  path?: string;
  depth?: number;
  reposOnly?: boolean;
  homeDir?: string;
  maxEntries?: number;
  budgetMs?: number;
} = {}): LocalListResult {
  const home = options.homeDir ?? homedir();
  const effectiveHome = (() => {
    try {
      return realpathSync(home);
    } catch {
      return nodePath.resolve(home);
    }
  })();
  const reposOnly = options.reposOnly === true;
  const maxDepth = Math.max(1, Math.min(reposOnly ? 4 : 3, Math.floor(options.depth ?? (reposOnly ? 3 : 2))));
  const maxEntries = Math.max(1, Math.min(300, Math.floor(options.maxEntries ?? DEFAULT_MAX_ENTRIES)));
  const deadline = Date.now() + Math.max(100, options.budgetMs ?? DEFAULT_WALK_BUDGET_MS);

  const target = resolveLocalPath(options.path ?? "~", effectiveHome);
  let rootStat;
  try {
    rootStat = statSync(target.resolved);
  } catch {
    throw new Error(`Folder not found: ${target.display}.`);
  }
  if (!rootStat.isDirectory()) {
    throw new Error(`${target.display} is a file, not a folder. Use local_read_file to read it.`);
  }

  const atHomeRoot = target.resolved === effectiveHome;
  let visitedDirs = 0;
  let partial = false;

  if (reposOnly) {
    const repos: LocalRepoEntry[] = [];
    const scanRepos = (folder: string, depth: number): void => {
      if (partial) return;
      if (Date.now() > deadline || visitedDirs >= MAX_VISITED_DIRS) {
        partial = true;
        return;
      }
      visitedDirs += 1;
      if (depth > 0 && isGitRepoDir(folder)) {
        repos.push({
          path: formatLocalDisplayPath(folder, effectiveHome),
          files: repoOverviewFiles(folder),
        });
        return;
      }
      if (depth >= maxDepth) return;
      let children;
      try {
        children = readdirSync(folder, { withFileTypes: true });
      } catch {
        return;
      }
      children.sort((a, b) => a.name.localeCompare(b.name, "en"));
      for (const child of children) {
        if (!child.isDirectory() || child.isSymbolicLink()) continue;
        if (child.name.startsWith(".")) continue;
        const lower = child.name.toLowerCase();
        if (SKIPPED_WALK_DIRS.has(lower)) continue;
        if (depth === 0 && atHomeRoot && HOME_ROOT_NO_DESCEND.has(lower)) continue;
        const full = nodePath.join(folder, child.name);
        if (isSensitiveLocalPath(full, effectiveHome)) continue;
        scanRepos(full, depth + 1);
        if (partial) return;
      }
    };

    // If the requested folder itself is a git repo, include it directly.
    if (isGitRepoDir(target.resolved)) {
      repos.push({
        path: target.display,
        files: repoOverviewFiles(target.resolved),
      });
    } else {
      scanRepos(target.resolved, 0);
    }

    const shown = repos.slice(0, maxEntries);
    return {
      path: target.display,
      repos: shown,
      total: repos.length,
      more: Math.max(0, repos.length - shown.length),
      partial,
    };
  }

  const entries: string[] = [];
  const walk = (folder: string, prefix: string, depth: number): void => {
    if (partial) return;
    if (Date.now() > deadline || visitedDirs >= MAX_VISITED_DIRS) {
      partial = true;
      return;
    }
    visitedDirs += 1;
    let children;
    try {
      children = readdirSync(folder, { withFileTypes: true });
    } catch {
      return;
    }
    children.sort((a, b) => a.name.localeCompare(b.name, "en"));
    for (const child of children) {
      if (child.isSymbolicLink()) continue;
      if (child.name.startsWith(".")) continue;
      const lower = child.name.toLowerCase();
      if (child.isDirectory() && SKIPPED_WALK_DIRS.has(lower)) continue;
      const full = nodePath.join(folder, child.name);
      if (isSensitiveLocalPath(full, effectiveHome)) continue;
      const rel = prefix ? `${prefix}/${child.name}` : child.name;
      if (child.isDirectory()) {
        const isRepo = isGitRepoDir(full);
        const skipDescend = (depth === 1 && atHomeRoot && HOME_ROOT_NO_DESCEND.has(lower)) || isRepo;
        if (depth < maxDepth && !skipDescend) {
          const before = entries.length;
          walk(full, rel, depth + 1);
          if (entries.length === before) entries.push(`${rel}/`);
          if (partial) return;
        } else {
          entries.push(isRepo ? `${rel}/ [git repo]` : `${rel}/`);
        }
      } else if (child.isFile()) {
        entries.push(rel);
      }
    }
  };

  walk(target.resolved, "", 1);
  const shown = entries.slice(0, maxEntries);
  return {
    path: target.display,
    entries: shown,
    total: entries.length,
    more: Math.max(0, entries.length - shown.length),
    partial,
  };
}

export interface LocalFileRead {
  path: string;
  displayPath: string;
  content: string;
  size: number;
}

/**
 * Reads a UTF-8 text file on this computer up to 512 KB, blocking sensitive paths, non-regular
 * files (FIFOs/devices/directories), and binary content.
 */
export function readLocalFile(rawPath: string, homeDir: string = homedir()): LocalFileRead {
  const target = resolveLocalPath(rawPath, homeDir);
  let fd: number;
  try {
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
    fd = openSync(target.resolved, flags);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") throw new Error(`File not found: ${target.display}.`);
    if (code === "ELOOP") throw new Error(SENSITIVE_PATH_ERROR);
    if (code === "EACCES" || code === "EPERM") throw new Error(`Cannot read ${target.display}.`);
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (stat.isDirectory()) {
      throw new Error(`${target.display} is a folder, not a file. Use local_list_files to inspect it.`);
    }
    if (!stat.isFile()) throw new Error(`Expected a regular file: ${target.display}.`);
    if (stat.size > MAX_LOCAL_FILE_BYTES) {
      throw new Error(`File is larger than 512 KB: ${target.display}.`);
    }
    const bytes = Buffer.allocUnsafe(MAX_LOCAL_FILE_BYTES + 1);
    let size = 0;
    while (size < bytes.length) {
      const count = readSync(fd, bytes, size, bytes.length - size, null);
      if (!count) break;
      size += count;
    }
    if (size > MAX_LOCAL_FILE_BYTES) {
      throw new Error(`File is larger than 512 KB: ${target.display}.`);
    }
    let content: string;
    try {
      content = utf8.decode(bytes.subarray(0, size));
    } catch {
      throw new Error(`Only UTF-8 text files can be read directly: ${target.display}.`);
    }
    if (/[\x00-\x08\x0b\x0e-\x1f\x7f]/.test(content)) {
      throw new Error(`Only UTF-8 text files can be read directly: ${target.display}.`);
    }
    return { path: target.resolved, displayPath: target.display, content, size };
  } finally {
    closeSync(fd);
  }
}

/** Resolves an optional working directory for `local_run_command`, defaulting to `homeDir`. */
export function resolveLocalCommandCwd(rawCwd: string | undefined, homeDir: string = homedir()): { path: string; display: string } {
  const effectiveHome = (() => {
    try {
      return realpathSync(homeDir);
    } catch {
      return nodePath.resolve(homeDir);
    }
  })();
  const requested = expandLocalPath(rawCwd?.trim() || "~", effectiveHome);
  let resolved: string;
  try {
    resolved = realpathSync(requested);
    if (!statSync(resolved).isDirectory()) throw new Error(`Working folder is not a directory: ${rawCwd || "~"}.`);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Working folder")) throw error;
    throw new Error(`Working folder not found: ${rawCwd || "~"}.`);
  }
  return { path: resolved, display: formatLocalDisplayPath(resolved, effectiveHome) };
}
