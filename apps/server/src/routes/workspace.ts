import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, readdirSync,
  realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync,
} from "node:fs";
import { devNull } from "node:os";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import type { WorkspaceApplyResult, WorkspaceEntry, WorkspaceGitStatus, WorkspaceInfo } from "@cloudless/shared";
import type { WorkspaceIdentity } from "../runtime/agentTools.js";
import { dropTrailingPartialToken, redactSecrets } from "../runtime/secretRedactor.js";

const maxFileBytes = 512 * 1024;
const maxGitDiffBytes = 200 * 1024;
const ignored = new Set([".git", "node_modules", "dist", "build", ".next", "target", ".ds_store"]);
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export class WorkspaceError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

function rootDirectory(path: string): string {
  if (!isAbsolute(path) || path.includes("\0")) throw new WorkspaceError(400, "Choose an absolute folder path.");
  try {
    const root = realpathSync(path);
    if (statSync(root).isDirectory()) return root;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EACCES") throw new WorkspaceError(403, "Cannot access this folder.");
  }
  throw new WorkspaceError(404, "Workspace folder not found.");
}

function safeComponent(part: string): boolean {
  if (!part || part === "." || part === ".." || part.toLowerCase() === ".git" || /[\\:\x00-\x1f\x7f]/.test(part)) return false;
  return process.platform !== "win32" ||
    (!/[. ]$|[<>|"?*]/.test(part) && !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part) &&
      !/^git~[0-9]+(?:\.|$)/i.test(part));
}

function contained(root: string, path: string): boolean {
  const local = relative(root, path);
  return Boolean(local) && !isAbsolute(local) && local !== ".." && !local.startsWith(".." + sep);
}

function requireStableRoot(root: string): void {
  if (realpathSync(root) !== root) throw new WorkspaceError(400, "Workspace folder changed.");
}

function filePath(root: string, path: string, createParents = false): string {
  const parts = path.split("/");
  if (!parts.every(safeComponent)) throw new WorkspaceError(400, "Use a relative file path inside the workspace.");
  requireStableRoot(root);
  let current = root;
  for (const [i, part] of parts.entries()) {
    current = join(current, part);
    const isFile = i === parts.length - 1;
    let info = lstatSync(current, { throwIfNoEntry: false });
    if (!info && !isFile && createParents) {
      mkdirSync(current);
      info = lstatSync(current);
    }
    if (!info) {
      if (isFile) return current;
      throw new WorkspaceError(404, "Workspace file not found.");
    }
    if (info.isSymbolicLink() || !contained(root, realpathSync(current))) {
      throw new WorkspaceError(400, "Symbolic links are not supported in workspace file paths.");
    }
    if (isFile ? !info.isFile() || info.nlink !== 1 : !info.isDirectory()) {
      throw new WorkspaceError(400, "Expected a regular workspace file.");
    }
  }
  return current;
}

function validateText(content: string): void {
  if (Buffer.byteLength(content) > maxFileBytes) throw new WorkspaceError(413, "Workspace files must be at most 512 KB.");
  if (/[\x00-\x08\x0b\x0e-\x1f\x7f]/.test(content)) throw new WorkspaceError(415, "Only UTF-8 text workspace files are supported.");
}

function readText(file: string) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) throw new WorkspaceError(400, "Expected a regular workspace file.");
    if (stat.size > maxFileBytes) throw new WorkspaceError(413, "Workspace files must be at most 512 KB.");
    const bytes = Buffer.allocUnsafe(maxFileBytes + 1);
    let size = 0;
    while (size < bytes.length) {
      const count = readSync(fd, bytes, size, bytes.length - size, null);
      if (!count) break;
      size += count;
    }
    if (size > maxFileBytes) throw new WorkspaceError(413, "Workspace files must be at most 512 KB.");
    let content: string;
    try { content = utf8.decode(bytes.subarray(0, size)); }
    catch { throw new WorkspaceError(415, "Only UTF-8 text workspace files are supported."); }
    validateText(content);
    return { content, size, stat };
  } finally {
    closeSync(fd);
  }
}

function fsError(error: unknown): never {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === "ENOENT" || code === "ENOTDIR") throw new WorkspaceError(404, "Workspace file or folder not found.");
  if (code === "EACCES" || code === "EPERM" || code === "EROFS") throw new WorkspaceError(403, "Cannot access this workspace path.");
  if (code === "ELOOP") throw new WorkspaceError(400, "Symbolic links are not supported in workspace file paths.");
  if (code === "ENAMETOOLONG") throw new WorkspaceError(400, "Workspace file path is too long.");
  throw error;
}

export async function listWorkspaceTree(dirPath: string): Promise<WorkspaceEntry[]> {
  const root = rootDirectory(dirPath);
  const entries: WorkspaceEntry[] = [];
  function walk(folder: string, prefix: string, depth: number): void {
    const children = readdirSync(folder, { withFileTypes: true })
      .filter((child) => safeComponent(child.name) && !ignored.has(child.name.toLowerCase()) &&
        (child.isDirectory() || child.isFile()))
      .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name, "en"));
    for (const child of children) {
      if (entries.length >= 250) return;
      const fullPath = join(folder, child.name);
      const info = lstatSync(fullPath, { throwIfNoEntry: false });
      if (!info || info.isSymbolicLink() || !contained(root, realpathSync(fullPath))) continue;
      const path = prefix + child.name;
      if (info.isDirectory()) {
        entries.push({ path, name: child.name, kind: "dir" });
        if (depth < 4 && entries.length < 250) walk(fullPath, path + "/", depth + 1);
      } else if (info.isFile() && info.nlink === 1) {
        entries.push({ path, name: child.name, kind: "file", size: info.size });
      }
    }
  }
  try {
    // Traversal is synchronous and does not yield between checking a path and using it.
    walk(root, "", 1);
    // Directories, then files, in stable path order even across subfolders.
    return entries.sort((a, b) => Number(b.kind === "dir") - Number(a.kind === "dir") || a.path.localeCompare(b.path, "en"));
  } catch (error) { fsError(error); }
}

/** Folders the assistant's file list and search skip when the folder is not a git repo. */
const agentIgnored = new Set([
  ...ignored, ".venv", "venv", "__pycache__", ".cache", "coverage", ".turbo", ".parcel-cache", ".svelte-kit", ".nuxt",
  ".gradle", "pods", "deriveddata", ".pytest_cache", ".mypy_cache", ".tox", ".expo", ".output",
]);
/** Most files one scan looks at. A bigger folder is listed in part. */
const maxScannedFiles = 20_000;
/** Deepest view the file list tries when the caller does not choose one. */
const maxListDepth = 12;

/** The error message when a folder was expected and the path is a file. */
export const NOT_A_FOLDER = "That path is a file, not a folder.";

export type WorkspaceListEntry ={ path: string; kind: "file" } | { path: string; kind: "dir"; files: number };

export interface WorkspaceFileListing {
  /** Files, and folders cut off at the depth limit (path ends in "/"), in path order. */
  entries: WorkspaceListEntry[];
  /** Entries before the limit was applied. */
  total: number;
  /** The depth used: files this many levels below the listed folder are shown, deeper ones are counted. */
  depth: number;
  /** "git" when the list honours .gitignore. */
  source: "git" | "walk";
  /** True when the scan stopped early, so the counts are a lower bound. */
  partial: boolean;
}

/**
 * The folder under the root that a relative path names: every part plain, no link on the way, and
 * a real folder at the end. An empty path is the root itself.
 */
function folderPath(root: string, path: string): string {
  const trimmed = path.replace(/^\.\/+/, "").replace(/\/+$/, "");
  if (!trimmed || trimmed === ".") return root;
  const parts = trimmed.split("/");
  if (!parts.every(safeComponent)) throw new WorkspaceError(400, "Use a relative folder path inside the workspace.");
  requireStableRoot(root);
  let current = root;
  for (const part of parts) {
    current = join(current, part);
    const info = lstatSync(current, { throwIfNoEntry: false });
    if (!info) throw new WorkspaceError(404, "Workspace folder not found.");
    if (info.isSymbolicLink() || !contained(root, realpathSync(current))) {
      throw new WorkspaceError(400, "Symbolic links are not supported in workspace file paths.");
    }
    if (!info.isDirectory()) throw new WorkspaceError(400, NOT_A_FOLDER);
  }
  return current;
}

/** Relative paths of plain files under `base`, skipping links, hard-linked files and ignored folders. */
function walkFiles(root: string, base: string): { files: string[]; partial: boolean } {
  const files: string[] = [];
  let partial = false;
  const walk = (folder: string, prefix: string, depth: number): void => {
    if (depth > maxListDepth + 4) return;
    let children;
    try {
      children = readdirSync(folder, { withFileTypes: true });
    } catch {
      return;
    }
    children.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const child of children) {
      if (files.length >= maxScannedFiles) { partial = true; return; }
      if (!safeComponent(child.name) || agentIgnored.has(child.name.toLowerCase())) continue;
      const full = join(folder, child.name);
      const info = lstatSync(full, { throwIfNoEntry: false });
      if (!info || info.isSymbolicLink()) continue;
      if (info.isDirectory()) walk(full, `${prefix}${child.name}/`, depth + 1);
      else if (info.isFile() && info.nlink === 1) files.push(`${prefix}${child.name}`);
    }
  };
  const prefix = base === root ? "" : `${relative(root, base).split(sep).join("/")}/`;
  walk(base, prefix, 1);
  return { files, partial };
}

/** Relative paths from `git ls-files` (tracked and new, not ignored) under `base`, or null when git cannot say. */
async function gitFiles(root: string, base: string): Promise<{ files: string[]; partial: boolean } | null> {
  const info = await gitInfo(root);
  if (!info.isGitRepo) return null;
  const scope = base === root ? "." : relative(root, base).split(sep).join("/");
  const out = await git(root, ["--literal-pathspecs", "ls-files", "-z", "-c", "-o", "--exclude-standard", "--", scope], 4 * 1024 * 1024, 5_000);
  if (out.code === null || (out.code !== 0 && !out.truncated)) return null;
  const raw = out.bytes.toString("utf8").split("\0");
  // The last item is either the empty text after the final NUL or, in a cut listing, half a path.
  raw.pop();
  const seen = new Set<string>();
  for (const file of raw) {
    if (!file || !file.split("/").every(safeComponent)) continue;
    seen.add(file);
    if (seen.size >= maxScannedFiles) break;
  }
  return { files: [...seen], partial: out.truncated || seen.size >= maxScannedFiles };
}

/** Files at most `depth` levels below the base, and deeper ones folded into their folder at that depth. */
function foldEntries(files: readonly string[], basePrefix: string, depth: number): WorkspaceListEntry[] {
  const folders = new Map<string, number>();
  const entries: WorkspaceListEntry[] = [];
  for (const file of files) {
    const parts = file.slice(basePrefix.length).split("/");
    if (parts.length <= depth) {
      entries.push({ path: file, kind: "file" });
    } else {
      const folder = `${basePrefix}${parts.slice(0, depth).join("/")}/`;
      folders.set(folder, (folders.get(folder) ?? 0) + 1);
    }
  }
  for (const [path, count] of folders) entries.push({ path, kind: "dir", files: count });
  return entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/**
 * The folder's files for the assistant. In a git repo it uses `git ls-files` (tracked and new
 * files, .gitignore honoured); otherwise it walks the folder and skips common build and package
 * folders. Without a depth, it shows the deepest view that fits in `limit` entries.
 */
/**
 * Relative paths of the plain files under a folder, sorted. In a git repo it uses `git ls-files`
 * (tracked and new files, .gitignore honoured); otherwise it walks the folder and skips common
 * build and package folders. Links and hard-linked files are left out.
 */
export async function listWorkspaceFilePaths(
  dirPath: string,
  options: { path?: string } = {},
): Promise<{ files: string[]; basePrefix: string; source: "git" | "walk"; partial: boolean }> {
  try {
    const root = rootDirectory(dirPath);
    const base = folderPath(root, options.path ?? "");
    const fromGit = await gitFiles(root, base);
    // Git can list nothing for a folder its parent repo ignores; the walk still sees the files.
    const scan = fromGit && fromGit.files.length ? fromGit : walkFiles(root, base);
    const source = scan === fromGit ? "git" : "walk";
    if (source === "git") requireStableRoot(root);
    // Check each parent once, without following symlinks even when they point inside the root.
    const plainDirs = new Map([[root, true]]);
    function isPlainDirectory(dir: string): boolean {
      const cached = plainDirs.get(dir);
      if (cached !== undefined) return cached;
      const plain = isPlainDirectory(dirname(dir)) &&
        lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() === true;
      plainDirs.set(dir, plain);
      return plain;
    }
    // Git lists tracked files that were deleted and files behind links; only plain files are kept.
    const files = (source === "git" ? scan.files.filter((file) => {
      const fullPath = join(root, ...file.split("/"));
      if (!isPlainDirectory(dirname(fullPath))) return false;
      const info = lstatSync(fullPath, { throwIfNoEntry: false });
      return Boolean(info?.isFile() && info.nlink === 1);
    }) : scan.files).sort();
    const basePrefix = base === root ? "" : `${relative(root, base).split(sep).join("/")}/`;
    return { files, basePrefix, source, partial: scan.partial };
  } catch (error) { fsError(error); }
}

/**
 * The folder's files for the assistant (see `listWorkspaceFilePaths`). Without a depth, it shows
 * the deepest view that fits in `limit` entries, folding deeper files into folder counts.
 */
export async function listWorkspaceFiles(
  dirPath: string,
  options: { path?: string; depth?: number; limit?: number } = {},
): Promise<WorkspaceFileListing> {
  const { files, basePrefix, source, partial } = await listWorkspaceFilePaths(dirPath, options);
  const limit = Math.max(1, Math.min(options.limit ?? 200, 1_000));
  let depth = options.depth === undefined ? maxListDepth : Math.max(1, Math.min(Math.floor(options.depth) || 1, maxListDepth));
  let entries = foldEntries(files, basePrefix, depth);
  if (options.depth === undefined) {
    while (entries.length > limit && depth > 1) entries = foldEntries(files, basePrefix, --depth);
  }
  return { entries: entries.slice(0, limit), total: entries.length, depth, source, partial };
}

export async function readWorkspaceFile(dirPath: string, relativePath: string) {
  return readWorkspaceText(dirPath, relativePath);
}

export function readWorkspaceText(dirPath: string, relativePath: string) {
  try {
    const { content, size } = readText(filePath(rootDirectory(dirPath), relativePath));
    return { path: relativePath, content, size };
  } catch (error) { fsError(error); }
}

type LineEdit = { op: " " | "+" | "-"; line: string };
const lines = (text: string) => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
const edits = (op: LineEdit["op"], values: string[]): LineEdit[] => values.map((line) => ({ op, line }));

function middleEdits(before: string[], after: string[]): LineEdit[] {
  // Bounded Myers search, followed by a replacement hunk for highly divergent files.
  const bound = Math.min(before.length + after.length, 384);
  const distance = new Int32Array(2 * bound + 3);
  const offset = bound + 1;
  const trace: Int32Array[] = [];
  for (let d = 0; d <= bound; d++) {
    trace.push(distance.slice());
    for (let k = -d; k <= d; k += 2) {
      const n = k + offset;
      let x = k === -d || (k !== d && distance[n - 1]! < distance[n + 1]!)
        ? distance[n + 1]! : distance[n - 1]! + 1;
      let y = x - k;
      while (x < before.length && y < after.length && before[x] === after[y]) { x++; y++; }
      distance[n] = x;
      if (x !== before.length || y !== after.length) continue;
      const output: LineEdit[] = [];
      for (let depth = d; depth >= 0; depth--) {
        const prev = trace[depth]!;
        const diagonal = x - y;
        const index = diagonal + offset;
        const prior = diagonal === -depth || (diagonal !== depth && prev[index - 1]! < prev[index + 1]!)
          ? diagonal + 1 : diagonal - 1;
        const px = prev[prior + offset]!;
        const py = px - prior;
        while (x > px && y > py) { output.push({ op: " ", line: before[--x]! }); y--; }
        if (!depth) break;
        if (x === px) output.push({ op: "+", line: after[--y]! });
        else output.push({ op: "-", line: before[--x]! });
      }
      return output.reverse();
    }
  }
  return [...edits("-", before), ...edits("+", after)];
}

/** A unified diff from `previous` (null for a new file) to `content`, with 3 lines of context. */
export function unifiedDiff(path: string, previous: string | null, content: string): string {
  if (previous === content) return "";
  const before = lines(previous ?? "");
  const after = lines(content);
  let prefix = 0;
  let suffix = 0;
  while (prefix < before.length && prefix < after.length && before[prefix] === after[prefix]) prefix++;
  while (suffix < before.length - prefix && suffix < after.length - prefix &&
    before[before.length - suffix - 1] === after[after.length - suffix - 1]) suffix++;
  const ops = [
    ...edits(" ", before.slice(Math.max(0, prefix - 3), prefix)),
    ...middleEdits(before.slice(prefix, before.length - suffix), after.slice(prefix, after.length - suffix)),
    ...edits(" ", before.slice(before.length - suffix, before.length - suffix + Math.min(3, suffix))),
  ];
  const out = ["--- " + (previous === null ? "/dev/null" : "a/" + path), "+++ b/" + path];
  const groups: Array<{ start: number; end: number }> = [];
  for (let i = 0; i < ops.length; i++) {
    if (ops[i]!.op === " ") continue;
    const start = Math.max(0, i - 3);
    const end = Math.min(ops.length, i + 4);
    const group = groups.at(-1);
    if (group && start <= group.end) group.end = end;
    else groups.push({ start, end });
  }
  let oldLine = Math.max(0, prefix - 3);
  let newLine = oldLine;
  let cursor = 0;
  const range = (offset: number, count: number) => (offset + Number(count > 0)) + (count === 1 ? "" : "," + count);
  for (const { start, end } of groups) {
    while (cursor < start) {
      const { op } = ops[cursor++]!;
      oldLine += Number(op !== "+");
      newLine += Number(op !== "-");
    }
    const hunk = ops.slice(start, end);
    const oldCount = hunk.filter(({ op }) => op !== "+").length;
    const newCount = hunk.filter(({ op }) => op !== "-").length;
    out.push("@@ -" + range(oldLine, oldCount) + " +" + range(newLine, newCount) + " @@");
    for (const { op, line } of hunk) {
      out.push(op + (line.endsWith("\n") ? line.slice(0, -1) : line + "\n\\ No newline at end of file"));
    }
    cursor = end;
    oldLine += oldCount;
    newLine += newCount;
  }
  return out.join("\n") + "\n";
}

export interface FileSnapshotStore {
  saveFileSnapshot(snapshot: {
    token: string;
    root: string;
    rootDev: number;
    rootIno: number;
    path: string;
    previous: string | null;
    mode: number;
    appliedHash: string;
  }): void;
  getFileSnapshot(token: string): {
    token: string;
    root: string;
    rootDev: number;
    rootIno: number;
    path: string;
    previous: string | null;
    mode: number;
    appliedHash: string;
  } | undefined;
  deleteFileSnapshot(token: string): void;
}

const snapshots = new Map<string, {
  root: string; rootDev: number; rootIno: number; path: string; previous: string | null; mode: number; appliedHash: string;
}>();
const digest = (content: string) => createHash("sha256").update(content).digest("hex");

function atomicWrite(
  root: string, path: string, file: string, content: string, original?: ReturnType<typeof fstatSync>, mode?: number,
): void {
  const temporary = join(dirname(file), ".cloudless-" + randomUUID() + ".tmp");
  function checkUnchanged() {
    filePath(root, path);
    const current = lstatSync(file, { throwIfNoEntry: false });
    if (original ? !current || current.dev !== original.dev || current.ino !== original.ino ||
      current.ctimeMs !== original.ctimeMs || current.mtimeMs !== original.mtimeMs : current) {
      throw new WorkspaceError(409, "The workspace file changed during the edit.");
    }
  }
  checkUnchanged();
  const fd = openSync(temporary, "wx", mode === undefined ? 0o666 : 0o600);
  try {
    try {
      if (mode !== undefined) fchmodSync(fd, mode);
      writeFileSync(fd, content, { flush: true });
    } finally { closeSync(fd); }
    checkUnchanged();
    renameSync(temporary, file);
  } finally {
    rmSync(temporary, { force: true });
  }
}

/**
 * Writes a workspace file. With `expectedPrevious`, the write happens only when the file still
 * holds exactly that text (null: the file must not exist yet), so a change the user approved is
 * never applied over something newer. A mismatch is a 409.
 */
export async function applyWorkspaceEdit(
  dirPath: string,
  relativePath: string,
  content: string,
  options: { expectedPrevious?: string | null; snapshotStore?: FileSnapshotStore } = {},
): Promise<WorkspaceApplyResult> {
  validateText(content);
  try {
    const root = rootDirectory(dirPath);
    const { dev: rootDev, ino: rootIno } = statSync(root);
    const checkFirst = options.expectedPrevious !== undefined;
    const changed = () => new WorkspaceError(409, "The file changed since this change was prepared. Read it again and retry.");
    if (checkFirst) {
      // Checked before any parent folder is created, so a refused write leaves nothing behind.
      let existing: string | null = null;
      try {
        const found = filePath(root, relativePath);
        existing = lstatSync(found, { throwIfNoEntry: false }) ? readText(found).content : null;
      } catch (error) {
        // A missing parent folder means the file does not exist yet.
        if (!(error instanceof WorkspaceError && error.status === 404)) throw error;
      }
      if (existing !== options.expectedPrevious) throw changed();
    }
    const file = filePath(root, relativePath, true);
    const original = lstatSync(file, { throwIfNoEntry: false }) ? readText(file) : null;
    if (checkFirst && (original?.content ?? null) !== options.expectedPrevious) throw changed();
    const previous = original?.content ?? null;
    const undoToken = randomUUID();
    const diff = unifiedDiff(relativePath, previous, content);
    const mode = original ? original.stat.mode & 0o777 : undefined;
    if (previous !== content) atomicWrite(root, relativePath, file, content, original?.stat, mode);
    const record = {
      root, rootDev, rootIno, path: relativePath, previous, mode: mode ?? 0o644, appliedHash: digest(content),
    };
    if (options.snapshotStore) {
      try {
        options.snapshotStore.saveFileSnapshot({ token: undoToken, ...record });
      } catch {
        // Fall back to in-memory snapshot if disk persistence fails.
      }
    }
    snapshots.set(undoToken, record);
    if (snapshots.size > 50) snapshots.delete(snapshots.keys().next().value!);
    return { path: relativePath, created: original === null, undoToken, diff };
  } catch (error) { fsError(error); }
}

export async function undoWorkspaceEdit(
  dirPath: string,
  undoToken: string,
  options: { snapshotStore?: FileSnapshotStore } = {},
): Promise<{ path: string; restored: boolean }> {
  try {
    const root = rootDirectory(dirPath);
    const { dev, ino } = statSync(root);
    const snapshot = snapshots.get(undoToken) ?? options.snapshotStore?.getFileSnapshot(undoToken);
    if (!snapshot || snapshot.root !== root || snapshot.rootDev !== dev || snapshot.rootIno !== ino) {
      throw new WorkspaceError(404, "Undo is no longer available for this workspace.");
    }
    const { path, previous, mode, appliedHash } = snapshot;
    const file = filePath(root, path);
    // Never replace newer edits, including changes made outside of Cloudless.
    const current = lstatSync(file, { throwIfNoEntry: false }) ? readText(file) : null;
    if (!current || digest(current.content) !== appliedHash) {
      return { path, restored: false };
    }
    if (previous === null) unlinkSync(file);
    else if (digest(previous) !== appliedHash) atomicWrite(root, path, file, previous, current.stat, mode);
    snapshots.delete(undoToken);
    try {
      options.snapshotStore?.deleteFileSnapshot(undoToken);
    } catch { /* ignore cleanup failure */ }
    return { path, restored: true };
  } catch (error) { fsError(error); }
}

/**
 * What Cloudless changed in a folder that has no Git to ask: each file as it was before the first
 * of these edits, against how it is now. `undoTokens` are a chat's own edits, oldest first. An edit
 * that was undone, or whose saved copy has aged out, has no record left and drops out.
 */
export function diffWorkspaceEdits(
  dirPath: string,
  undoTokens: readonly string[],
  options: { snapshotStore?: FileSnapshotStore } = {},
): Pick<WorkspaceGitStatus, "changedFiles" | "diff"> {
  try {
    const root = rootDirectory(dirPath);
    const { dev, ino } = statSync(root);
    const before = new Map<string, string | null>();
    for (const token of undoTokens) {
      const snapshot = snapshots.get(token) ?? options.snapshotStore?.getFileSnapshot(token);
      if (!snapshot || snapshot.root !== root || snapshot.rootDev !== dev || snapshot.rootIno !== ino) continue;
      if (!before.has(snapshot.path)) before.set(snapshot.path, snapshot.previous);
    }
    const changedFiles: WorkspaceGitStatus["changedFiles"] = [];
    let diff = "";
    for (const [path, previous] of before) {
      let now: string | null;
      try {
        const file = filePath(root, path);
        now = lstatSync(file, { throwIfNoEntry: false }) ? readText(file).content : null;
      } catch (error) {
        // A missing parent folder means the file is gone. Anything else cannot be shown as text.
        if (!(error instanceof WorkspaceError && error.status === 404)) continue;
        now = null;
      }
      if (now === previous) continue;
      changedFiles.push({ path, status: previous === null ? "A" : now === null ? "D" : "M" });
      const patch = now === null
        ? unifiedDiff(path, previous, "").replace("\n+++ b/" + path + "\n", "\n+++ /dev/null\n")
        : unifiedDiff(path, previous, now);
      // Past the limit a file keeps its place in the list, without its lines.
      if (Buffer.byteLength(diff) + Buffer.byteLength(patch) <= maxGitDiffBytes) diff += patch;
    }
    return { changedFiles, diff };
  } catch (error) { fsError(error); }
}

type GitOutput = { code: number | null; bytes: Buffer; truncated: boolean };

function git(cwd: string, args: string[], limit = 1024 * 1024, timeoutMs = 2_000): Promise<GitOutput> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^git_/i.test(key)));
  Object.assign(env, {
    GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_SYSTEM: devNull, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0",
    GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "",
  });
  return new Promise((resolve) => {
    const child = spawn("git", [
      "--no-pager", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=" + devNull,
      "-c", "core.untrackedCache=false", "-c", "core.quotePath=false", ...args,
    ], { cwd, env, stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    const chunks: Buffer[] = [];
    let size = 0;
    let truncated = false;
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, timeoutMs);
    timer.unref();
    child.stdout.on("data", (chunk: Buffer) => {
      if (truncated) return;
      const remaining = limit - size;
      chunks.push(chunk.subarray(0, remaining));
      size += Math.min(remaining, chunk.length);
      if (chunk.length > remaining) { truncated = true; child.kill("SIGKILL"); }
    });
    child.once("error", () => {}); // close still follows spawn errors.
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve({ code: timedOut ? null : code, bytes: Buffer.concat(chunks, size), truncated });
    });
  });
}

async function gitInfo(root: string): Promise<{ isGitRepo: boolean; branch: string | null; hasHead: boolean }> {
  const check = await git(root, ["rev-parse", "--is-inside-work-tree"]);
  if (check.code !== 0 || check.bytes.toString().trim() !== "true") return { isGitRepo: false, branch: null, hasHead: false };
  const head = await git(root, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const hasHead = head.code === 0;
  const branch = hasHead ? head : await git(root, ["symbolic-ref", "--short", "HEAD"]);
  const name = branch.code === 0 ? branch.bytes.toString().trim() : "";
  return { isGitRepo: true, branch: name && name !== "HEAD" ? name : null, hasHead };
}

/** Instruction files checked at the workspace root, highest priority first. */
export const WORKSPACE_INSTRUCTION_FILES = Object.freeze(["AGENTS.md", "CLAUDE.md", ".cursorrules"]);
/** Most UTF-8 bytes of an instruction file that are ever put into the prompt. */
export const MAX_INSTRUCTION_FILE_BYTES = 4096;
/**
 * Bytes read before redacting. Redaction runs on this larger window, and only then is the text
 * cut to MAX_INSTRUCTION_FILE_BYTES, so a secret straddling the 4 KB mark is still recognized.
 */
export const MAX_INSTRUCTION_READ_BYTES = 16_384;
const lenientUtf8 = new TextDecoder("utf-8", { fatal: false, ignoreBOM: false });

/** True when `expected.path` is still the pinned folder: a real directory, same canonical path, device and inode. */
function isSameRoot(expected: Pick<WorkspaceIdentity, "path" | "dev" | "ino">): boolean {
  try {
    const info = lstatSync(expected.path, { bigint: true });
    return !info.isSymbolicLink() && info.isDirectory() && realpathSync(expected.path) === expected.path &&
      info.dev.toString() === expected.dev && info.ino.toString() === expected.ino;
  } catch {
    return false;
  }
}

/** Removes replacement characters left at the end by a cut multi-byte sequence (no regex, so no rescans). */
function dropTrailingReplacementChars(text: string): string {
  let end = text.length;
  while (end > 0 && text.charCodeAt(end - 1) === 0xfffd) end--;
  return end === text.length ? text : text.slice(0, end);
}

/** Cuts redacted text to at most `maxBytes` UTF-8 bytes, dropping a split character and a split token. */
function cutRedactedToBytes(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= maxBytes) return text;
  return dropTrailingPartialToken(dropTrailingReplacementChars(lenientUtf8.decode(bytes.subarray(0, maxBytes))));
}

/** Reads the first MAX_INSTRUCTION_READ_BYTES of one root-level instruction file, never through a link. */
function readInstructionFile(file: string): string | null {
  let preStat: ReturnType<typeof lstatSync>;
  try {
    preStat = lstatSync(file, { bigint: true });
    if (!preStat.isFile() || preStat.nlink !== 1n) return null;
  } catch {
    return null;
  }
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return null;
  }
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n || stat.dev !== preStat.dev || stat.ino !== preStat.ino) return null;
    // One extra byte tells whether the read stopped short of the end of the file.
    const bytes = Buffer.alloc(MAX_INSTRUCTION_READ_BYTES + 1);
    let size = 0;
    while (size < bytes.length) {
      const count = readSync(fd, bytes, size, bytes.length - size, null);
      if (!count) break;
      size += count;
    }
    const cutByRead = size > MAX_INSTRUCTION_READ_BYTES;
    let text = dropTrailingReplacementChars(lenientUtf8.decode(bytes.subarray(0, Math.min(size, MAX_INSTRUCTION_READ_BYTES))));
    // A token cut by the read edge is too short for its secret pattern to match, so drop it.
    if (cutByRead) text = dropTrailingPartialToken(text);
    return text.replace(/\u0000/g, "");
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

/**
 * Finds the first instruction file (AGENTS.md, CLAUDE.md, .cursorrules) at the workspace root.
 * Only regular, singly linked files are read, never through a symlink. Up to 16 KB is read and
 * redacted as a whole, then cut to 4 KB (dropping any token split by a cut). NUL bytes are
 * stripped. Returns null when none is usable.
 *
 * With `identity`, the root must still be exactly that pinned folder (same canonical path, device
 * and inode) both before and after the read, so a folder swapped in meanwhile is never used.
 */
export function detectWorkspaceInstructionFile(
  dirPath: string,
  identity?: Pick<WorkspaceIdentity, "path" | "dev" | "ino">,
): { name: string; content: string } | null {
  let root: string;
  if (identity) {
    if (identity.path !== dirPath || !isSameRoot(identity)) return null;
    root = identity.path;
  } else {
    try { root = rootDirectory(dirPath); } catch { return null; }
  }
  // Hold a verified directory handle across the read so Linux opens via /proc/self/fd/<dirFd>/<name>
  // (openat semantics) and POSIX platforms verify the open handle's dev/ino matches the pinned root.
  let dirFd: number | null = null;
  if (process.platform !== "win32") {
    try {
      dirFd = openSync(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      const dirStat = fstatSync(dirFd, { bigint: true });
      if (identity && (String(dirStat.dev) !== identity.dev || String(dirStat.ino) !== identity.ino)) {
        closeSync(dirFd);
        return null;
      }
    } catch {
      if (dirFd !== null) closeSync(dirFd);
      return null;
    }
  }
  try {
    const baseDir = process.platform === "linux" && dirFd !== null ? `/proc/self/fd/${dirFd}` : root;
    for (const name of WORKSPACE_INSTRUCTION_FILES) {
      const raw = readInstructionFile(join(baseDir, name));
      if (raw === null) continue;
      if (identity && !isSameRoot(identity)) return null;
      const content = cutRedactedToBytes(redactSecrets(raw).text, MAX_INSTRUCTION_FILE_BYTES).trim();
      if (!content) continue;
      return { name, content };
    }
    return null;
  } finally {
    if (dirFd !== null) closeSync(dirFd);
  }
}

export async function inspectWorkspace(dirPath: string): Promise<WorkspaceInfo> {
  const path = rootDirectory(dirPath);
  const { isGitRepo, branch } = await gitInfo(path);
  return { path, name: basename(path) || path, isGitRepo, branch, instructionFile: detectWorkspaceInstructionFile(path)?.name ?? null };
}

export async function getWorkspaceGitStatus(dirPath: string): Promise<WorkspaceGitStatus> {
  const root = rootDirectory(dirPath);
  const { isGitRepo, branch, hasHead } = await gitInfo(root);
  if (!isGitRepo) return { isGitRepo, branch, changedFiles: [], diff: "" };
  // Workspace inspection must not invoke external filter commands from repo config.
  const filters = await git(root, ["config", "--null", "--name-only", "--get-regexp", "^filter\\."]);
  if ((filters.code !== 0 && filters.code !== 1) || filters.truncated) {
    throw new WorkspaceError(503, "Could not inspect this Git repository.");
  }
  const keys = new Set(filters.bytes.toString().split("\0").map((key) => /^(filter\..+)\.[^.]+$/s.exec(key)?.[1])
    .filter((key): key is string => Boolean(key)));
  const config = [...keys].flatMap((key) => ["-c", key + ".process=", "-c", key + ".clean=", "-c", key + ".required=false"]);
  const diffArgs = ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames",
    "--ignore-submodules=all", "--relative", "--src-prefix=a/", "--dst-prefix=b/"];
  const [status, diff, prefix, staged] = await Promise.all([
    git(root, [...config, "status", "--porcelain=v1", "-z", "--no-renames", "--ignore-submodules=all", "--", "."]),
    git(root, [...config, ...diffArgs, ...(hasHead ? ["HEAD"] : []), "--", "."], maxGitDiffBytes),
    git(root, ["rev-parse", "--show-prefix"]),
    hasHead ? undefined : git(root, [...config, ...diffArgs, "--cached", "--", "."], maxGitDiffBytes),
  ]);
  if ((status.code !== 0 && !status.truncated) || (diff.code !== 0 && !diff.truncated) ||
    (staged && staged.code !== 0 && !staged.truncated) || prefix.code !== 0) {
    throw new WorkspaceError(503, "Could not read Git status before the workspace deadline.");
  }
  const folderPrefix = prefix.bytes.toString().replace(/\r?\n$/, "");
  const changedFiles = status.bytes.toString().split("\0").slice(0, -1)
    .map((line) => ({ status: line.slice(0, 2).trim(), path: line.slice(3) }))
    .filter(({ path }) => path.startsWith(folderPrefix))
    .map((file) => ({ ...file, path: file.path.slice(folderPrefix.length) }));
  const bytes = staged ? Buffer.concat([staged.bytes, diff.bytes]) : diff.bytes;
  const truncated = diff.truncated || staged?.truncated || bytes.length > maxGitDiffBytes;
  const notice = "\n[Diff truncated at 200 KB]\n";
  const cap = bytes.subarray(0, maxGitDiffBytes - Buffer.byteLength(notice));
  const end = cap.lastIndexOf(10);
  const preview = truncated ? cap.subarray(0, end === -1 ? 0 : end + 1).toString() + notice : bytes.toString();
  return { isGitRepo, branch, changedFiles, diff: preview };
}
