import type { WorkspaceEntry, WorkspaceGitStatus, WorkspaceInfo } from "@cloudless/shared";
import { useCallback, useEffect, useState } from "react";

import { api, isAbortError } from "~/lib/api";
import { errorMessage } from "~/lib/utils";

export interface WorkspaceData {
  /** Every file and folder Cloudless may show, as a flat list of paths. */
  entries: WorkspaceEntry[];
  git: WorkspaceGitStatus | null;
  /** The folder was read but its changes were not. A folder without Git is not a failure. */
  gitFailed: boolean;
  /** What the server knows about the folder itself, such as an instruction file at its top. */
  info: WorkspaceInfo | null;
  loading: boolean;
  error: string | null;
  /** Reads the folder again, for example after a file was applied to it. */
  refresh: () => void;
}

const EMPTY: WorkspaceEntry[] = [];

/**
 * The files and Git state of the folder linked to a conversation. Idle while none is linked.
 * A new `readKey` reads the folder again, for example after a reply changed files in it.
 */
export function useWorkspace(
  conversationId: string | null,
  path: string | null,
  active: boolean,
  readKey = "",
): WorkspaceData {
  const [entries, setEntries] = useState<WorkspaceEntry[]>(EMPTY);
  const [git, setGit] = useState<WorkspaceGitStatus | null>(null);
  const [gitFailed, setGitFailed] = useState(false);
  const [info, setInfo] = useState<WorkspaceInfo | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [version, setVersion] = useState(0);
  const refresh = useCallback(() => setVersion((current) => current + 1), []);

  // A different folder starts from nothing, so one folder's files never show under another's name.
  useEffect(() => {
    setEntries(EMPTY);
    setGit(null);
    setGitFailed(false);
    setInfo(null);
    setError(null);
  }, [conversationId, path]);

  useEffect(() => {
    if (!conversationId || !path || !active) return;
    const controller = new AbortController();
    setLoading(true);
    void Promise.all([
      api.getWorkspace(conversationId, controller.signal),
      // The files are still listed when only the changes can't be read.
      api.getWorkspaceGit(conversationId, controller.signal).catch((cause: unknown) => {
        if (isAbortError(cause)) throw cause;
        return null;
      }),
    ])
      .then(([folder, status]) => {
        setEntries(folder.entries);
        setInfo(folder.info);
        setGit(status);
        setGitFailed(status === null);
        setError(null);
      })
      .catch((cause: unknown) => {
        if (isAbortError(cause)) return;
        setError(errorMessage(cause, "This folder couldn't be read."));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [conversationId, path, active, version, readKey]);

  return { entries, git, gitFailed, info, loading, error, refresh };
}

/** The last part of a path, on either kind of separator. */
export function folderName(path: string): string {
  const parts = path.split(/[\\/]+/).filter(Boolean);
  return parts.at(-1) ?? path;
}

export interface TreeNode {
  entry: WorkspaceEntry;
  children: TreeNode[];
}

/** Turns the flat list of paths into folders holding their files, keeping the server's order. */
export function buildTree(entries: readonly WorkspaceEntry[]): TreeNode[] {
  const roots: TreeNode[] = [];
  const folders = new Map<string, TreeNode>();
  for (const entry of entries) {
    const node: TreeNode = { entry, children: [] };
    if (entry.kind === "dir") folders.set(entry.path, node);
    const slash = entry.path.lastIndexOf("/");
    const parent = slash === -1 ? undefined : folders.get(entry.path.slice(0, slash));
    (parent ? parent.children : roots).push(node);
  }
  return roots;
}
