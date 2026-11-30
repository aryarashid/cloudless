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

export async function readWorkspaceFile(dirPath: string, relativePath: string): Promise<{ path: string; content: string; size: number }> {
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

function unifiedDiff(path: string, previous: string | null, content: string): string {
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

export async function applyWorkspaceEdit(dirPath: string, relativePath: string, content: string): Promise<WorkspaceApplyResult> {
  validateText(content);
  try {
    const root = rootDirectory(dirPath);
    const { dev: rootDev, ino: rootIno } = statSync(root);
    const file = filePath(root, relativePath, true);
    const original = lstatSync(file, { throwIfNoEntry: false }) ? readText(file) : null;
    const previous = original?.content ?? null;
    const undoToken = randomUUID();
    const diff = unifiedDiff(relativePath, previous, content);
    const mode = original ? original.stat.mode & 0o777 : undefined;
    if (previous !== content) atomicWrite(root, relativePath, file, content, original?.stat, mode);
    snapshots.set(undoToken, {
      root, rootDev, rootIno, path: relativePath, previous, mode: mode ?? 0o644, appliedHash: digest(content),
    });
    if (snapshots.size > 50) snapshots.delete(snapshots.keys().next().value!);
    return { path: relativePath, created: original === null, undoToken, diff };
  } catch (error) { fsError(error); }
}

export async function undoWorkspaceEdit(dirPath: string, undoToken: string): Promise<{ path: string; restored: boolean }> {
  try {
    const root = rootDirectory(dirPath);
    const { dev, ino } = statSync(root);
    const snapshot = snapshots.get(undoToken);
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
    return { path, restored: true };
  } catch (error) { fsError(error); }
}

type GitOutput = { code: number | null; bytes: Buffer; truncated: boolean };

function git(cwd: string, args: string[], limit = 1024 * 1024): Promise<GitOutput> {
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
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, 2_000);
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
