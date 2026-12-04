import { lstat, readdir, readFile, readlink, realpath, rm, stat } from "node:fs/promises";
import path from "node:path";

/** Grace window for unreferenced shared blobs without a `.refs` file, so an active download is never touched. */
export const DEFAULT_SHARED_BLOB_GRACE_MS = 10 * 60 * 1000;

function isMissingPathError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

function isInside(dir: string, target: string): boolean {
  const root = path.resolve(dir) + path.sep;
  return path.resolve(target).startsWith(root);
}

/**
 * Walks symlink targets inside `repoDir` (specifically `blobs/` and `snapshots/`)
 * and adds every resolved real-path target inside `realSharedBlobsDir` to `out`.
 * Sets `ambiguous` if any symlink targeting the shared blobs folder cannot be resolved
 * via `realpath`, so callers can fail closed rather than risking an in-use weight file.
 */
async function collectReferencedSharedBlobsInRepo(
  repoDir: string,
  lexicalSharedBlobsDir: string,
  realSharedBlobsDir: string,
  out: Set<string>,
): Promise<{ ambiguous: boolean }> {
  let ambiguous = false;
  const visit = async (dir: string, depth: number): Promise<void> => {
    if (depth < 0) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (!isMissingPathError(error)) ambiguous = true;
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await visit(full, depth - 1);
      } else if (entry.isSymbolicLink()) {
        try {
          const linkTarget = await readlink(full);
          const lexicalResolved = path.resolve(path.dirname(full), linkTarget);
          const realTarget = await realpath(full).catch(() => null);
          if (realTarget) {
            if (isInside(realSharedBlobsDir, realTarget) || isInside(lexicalSharedBlobsDir, realTarget)) {
              out.add(realTarget);
            }
          } else if (isInside(lexicalSharedBlobsDir, lexicalResolved) || isInside(realSharedBlobsDir, lexicalResolved)) {
            // Link points into shared blobs but realpath failed (e.g. broken or transient FS error).
            // Only treat as dangling when lstat confirms ENOENT/ENOTDIR; any other error fails closed.
            const uncertain = await lstat(lexicalResolved).then(() => true, (err) => !isMissingPathError(err));
            if (uncertain) ambiguous = true;
          }
        } catch {
          ambiguous = true;
        }
      }
    }
  };
  await visit(path.join(repoDir, "blobs"), 2);
  await visit(path.join(repoDir, "snapshots"), 5);
  return { ambiguous };
}

/**
 * Lists every `models--*` repo directory under `mlxHubDir` and maps each to the
 * shared blob real paths it references inside `mlxHubDir/blobs/`.
 */
async function collectRepoSharedBlobRefs(
  mlxHubDir: string,
  lexicalSharedBlobsDir: string,
  realSharedBlobsDir: string,
): Promise<{ repoNames: Set<string>; byRepo: Map<string, Set<string>>; ambiguous: boolean }> {
  const repoNames = new Set<string>();
  const byRepo = new Map<string, Set<string>>();
  let ambiguous = false;
  let entries;
  try {
    entries = await readdir(mlxHubDir, { withFileTypes: true });
  } catch (error) {
    if (!isMissingPathError(error)) ambiguous = true;
    return { repoNames, byRepo, ambiguous };
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith("models--")) continue;
    repoNames.add(entry.name);
    const refs = new Set<string>();
    const res = await collectReferencedSharedBlobsInRepo(
      path.join(mlxHubDir, entry.name),
      lexicalSharedBlobsDir,
      realSharedBlobsDir,
      refs,
    );
    if (res.ambiguous) ambiguous = true;
    byRepo.set(entry.name, refs);
  }
  return { repoNames, byRepo, ambiguous };
}

/**
 * Parses a Hugging Face shared-blob `.refs` sidecar and returns the `models--*`
 * directory names it references. Returns `null` when no `.refs` file exists or
 * it could not be read.
 */
async function readSharedBlobRefRepos(refsPath: string): Promise<Set<string> | null> {
  let raw: string;
  try {
    raw = await readFile(refsPath, "utf8");
  } catch {
    return null;
  }
  const repos = new Set<string>();
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const firstSegment = trimmed.split(/[\\/]/)[0];
    if (firstSegment && firstSegment.startsWith("models--")) repos.add(firstSegment);
  }
  return repos;
}

interface OrphanedBlobCandidate {
  blobPath: string;
  refsPath: string;
  lockPath: string;
  bucketDir: string;
  bytes: number;
}

async function findOrphanedSharedBlobs(
  mlxHubDir: string,
  options: { minAgeMs?: number; deletedRepoDirNames?: ReadonlySet<string> } = {},
): Promise<OrphanedBlobCandidate[]> {
  const lexicalSharedBlobsDir = path.resolve(mlxHubDir, "blobs");
  const realSharedBlobsDir = await realpath(lexicalSharedBlobsDir).catch(() => null);
  if (!realSharedBlobsDir) return [];
  let buckets;
  try {
    buckets = await readdir(realSharedBlobsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const { repoNames, byRepo, ambiguous } = await collectRepoSharedBlobRefs(
    mlxHubDir,
    lexicalSharedBlobsDir,
    realSharedBlobsDir,
  );
  // Fail closed: if any repo's symlinks could not be reliably resolved, skip pruning this pass.
  if (ambiguous) return [];

  const liveTargets = new Set<string>();
  for (const refs of byRepo.values()) {
    for (const target of refs) liveTargets.add(target);
  }

  const now = Date.now();
  const minAgeMs = options.minAgeMs ?? DEFAULT_SHARED_BLOB_GRACE_MS;
  const deletedRepos = options.deletedRepoDirNames;
  const orphans: OrphanedBlobCandidate[] = [];

  for (const bucket of buckets) {
    if (!bucket.isDirectory()) continue;
    const bucketDir = path.join(realSharedBlobsDir, bucket.name);
    if (!isInside(realSharedBlobsDir, bucketDir)) continue;
    let items;
    try {
      items = await readdir(bucketDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const item of items) {
      if (!item.isFile()) continue;
      if (
        item.name.startsWith(".") ||
        item.name.endsWith(".refs") ||
        item.name.endsWith(".lock") ||
        item.name.endsWith(".incomplete")
      ) {
        continue;
      }
      const blobPath = await realpath(path.join(bucketDir, item.name)).catch(() => null);
      if (!blobPath || !isInside(realSharedBlobsDir, blobPath)) continue;
      if (liveTargets.has(blobPath)) continue;

      const refsPath = `${blobPath}.refs`;
      const lockPath = `${blobPath}.lock`;
      const refRepos = await readSharedBlobRefRepos(refsPath);
      if (refRepos && refRepos.size > 0) {
        // If any repo listed in `.refs` still exists on disk (and wasn't just deleted), keep the blob.
        let stillReferenced = false;
        for (const repo of refRepos) {
          if (repoNames.has(repo) && !deletedRepos?.has(repo)) {
            stillReferenced = true;
            break;
          }
        }
        if (stillReferenced) continue;
      } else {
        // Without `.refs`, wait out the grace window so an in-flight download that hasn't linked yet is safe.
        try {
          const info = await lstat(blobPath);
          if (now - info.mtimeMs < minAgeMs) continue;
        } catch {
          continue;
        }
      }

      try {
        const info = await lstat(blobPath);
        if (!info.isFile()) continue;
        orphans.push({ blobPath, refsPath, lockPath, bucketDir, bytes: info.size });
      } catch {
        // vanished concurrently
      }
    }
  }
  return orphans;
}

/**
 * Deletes shared blobs in `mlx-cache/hub/blobs/` that are no longer referenced by
 * any existing `models--*` repository directory. Uses `realpath` on both sides and
 * fails closed if any repo symlink cannot be resolved.
 */
export async function pruneOrphanedMlxSharedBlobs(
  mlxHubDir: string,
  options: { minAgeMs?: number; deletedRepoDirNames?: ReadonlySet<string> } = {},
): Promise<{ freedBytes: number; removedFiles: number }> {
  const realSharedBlobsDir = await realpath(path.resolve(mlxHubDir, "blobs")).catch(() => null);
  if (!realSharedBlobsDir) return { freedBytes: 0, removedFiles: 0 };
  const candidates = await findOrphanedSharedBlobs(mlxHubDir, options);
  let freedBytes = 0;
  let removedFiles = 0;
  const touchedBuckets = new Set<string>();

  for (const item of candidates) {
    if (!isInside(realSharedBlobsDir, item.blobPath)) continue;
    try {
      await rm(item.blobPath, { force: true });
      freedBytes += item.bytes;
      removedFiles += 1;
      await rm(item.refsPath, { force: true }).catch(() => undefined);
      await rm(item.lockPath, { force: true }).catch(() => undefined);
      touchedBuckets.add(item.bucketDir);
    } catch {
      // keep going
    }
  }

  for (const bucketDir of touchedBuckets) {
    if (!isInside(realSharedBlobsDir, bucketDir)) continue;
    try {
      const remaining = await readdir(bucketDir);
      if (remaining.length === 0) await rm(bucketDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }

  return { freedBytes, removedFiles };
}

/** Read-only byte count of orphaned MLX shared blobs that hygiene can reclaim. */
export async function measureOrphanedMlxSharedBlobs(
  mlxHubDir: string,
  options: { minAgeMs?: number } = {},
): Promise<number> {
  const candidates = await findOrphanedSharedBlobs(mlxHubDir, options);
  return candidates.reduce((total, item) => total + item.bytes, 0);
}

/**
 * Measures the real disk bytes freed if `repoDirName` (`models--<org>--<repo>`) is
 * removed: both regular files inside `models--<repo>` and any shared blobs in
 * `mlx-cache/hub/blobs/` referenced exclusively by `repoDirName`.
 */
export async function mlxRepoEffectiveBytes(mlxHubDir: string, repoDirName: string): Promise<number> {
  const repoDir = path.resolve(mlxHubDir, repoDirName);
  if (!isInside(mlxHubDir, repoDir)) return 0;

  let localBytes = 0;
  const walkLocal = async (dir: string, depth: number): Promise<void> => {
    if (depth < 0) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walkLocal(full, depth - 1);
      } else if (entry.isFile()) {
        try {
          const info = await lstat(full);
          localBytes += info.size;
        } catch {
          // vanished
        }
      }
    }
  };
  await walkLocal(repoDir, 8);

  const lexicalSharedBlobsDir = path.resolve(mlxHubDir, "blobs");
  const realSharedBlobsDir = await realpath(lexicalSharedBlobsDir).catch(() => lexicalSharedBlobsDir);
  const { byRepo } = await collectRepoSharedBlobRefs(mlxHubDir, lexicalSharedBlobsDir, realSharedBlobsDir);
  const mine = byRepo.get(repoDirName);
  if (!mine || mine.size === 0) return localBytes;

  const otherTargets = new Set<string>();
  for (const [otherRepo, refs] of byRepo) {
    if (otherRepo === repoDirName) continue;
    for (const target of refs) otherTargets.add(target);
  }

  let exclusiveSharedBytes = 0;
  for (const blobPath of mine) {
    if (otherTargets.has(blobPath)) continue;
    try {
      const info = await stat(blobPath);
      if (info.isFile()) exclusiveSharedBytes += info.size;
    } catch {
      // vanished
    }
  }
  return localBytes + exclusiveSharedBytes;
}
