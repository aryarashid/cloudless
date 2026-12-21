import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import type { WorkspaceGitStatus } from "@cloudless/shared";
import { formatBytes } from "@cloudless/shared";
import {
  ArrowLeftIcon,
  ChevronRightIcon,
  CodeXmlIcon,
  DownloadIcon,
  EllipsisIcon,
  EyeIcon,
  FileIcon,
  FileTextIcon,
  FolderIcon,
  FolderInputIcon,
  FolderOpenIcon,
  GitBranchIcon,
  GitCompareArrowsIcon,
  GlobeIcon,
  MonitorIcon,
  PanelRightCloseIcon,
  PaperclipIcon,
  RefreshCwIcon,
  RotateCwIcon,
  SmartphoneIcon,
  TabletSmartphoneIcon,
  UnplugIcon,
} from "lucide-react";
import { type KeyboardEvent, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { CodeSurface, CopyButton, HeaderAction, languageName, languageOfFile } from "~/components/chat/code";
import { downloadVisual } from "~/components/chat/InlineVisual";
import { VisualFrame } from "~/components/chat/VisualFrame";
import { Button } from "~/components/ui/button";
import { DialogBackdrop } from "~/components/ui/dialog";
import { IconButton } from "~/components/ui/icon-button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "~/components/ui/menu";
import { Segmented, type SegmentedOption } from "~/components/ui/segmented";
import { Spinner } from "~/components/ui/spinner";
import { api, isAbortError, type WorkspaceFile } from "~/lib/api";
import {
  artifactMimeType,
  composePreview,
  isPreviewable,
  isRevised,
  latestCode,
  lineCount,
  previewTarget,
  type Artifact,
} from "~/lib/artifacts";
import { changeSummary, diffVersions, parseUnifiedDiff } from "~/lib/diff";
import { saveFile, saveHtmlFile } from "~/lib/download";
import { tabKeyTarget } from "~/lib/radioKeys";
import { showError, showToast } from "~/lib/toast";
import { cn, desktopBridge, errorMessage, isMac } from "~/lib/utils";
import {
  benchTabs,
  flattenVisibleTree,
  gitStatusWord,
  QUIET_TABS,
  treeKeyAction,
  type ChangeTone,
  type ChangesSource,
  type QuietTab,
  type WorkbenchTab,
} from "~/lib/workbench";

import { BrowserTab } from "./BrowserTab";
import { DeviceTab } from "./DeviceTab";
import { ChangeCount, DiffView } from "./DiffView";
import { EmptyPane } from "./EmptyPane";
import { FolderTaskDialog } from "./FolderTaskDialog";
import { FolderContextDialog } from "./FolderContextDialog";
import { buildTree, folderName, useWorkspace, type TreeNode, type WorkspaceData } from "./useWorkspace";

export type { WorkbenchTab } from "~/lib/workbench";

export interface WorkbenchProps {
  open: boolean;
  /** Sits beside the chat on a wide window. Otherwise it slides over it as a sheet. */
  docked: boolean;
  /** Null for a chat that has not been sent yet. */
  conversationId: string | null;
  artifacts: readonly Artifact[];
  tab: WorkbenchTab;
  /**
   * The quiet tabs (Browser, Device) that have something to show or were used in this chat. They
   * join the row; the rest wait in a small menu. Left out, every tab is in the row.
   */
  quietTabs?: readonly QuietTab[];
  /** Which changes the Changes tab shows. Left out, the tab keeps its own choice. */
  changesSource?: ChangesSource;
  onChangesSourceChange?: (source: ChangesSource) => void;
  /** A reply opened a page that has not been looked at yet. Shown as a dot on the Browser tab. */
  browserFresh?: boolean;
  artifactId: string | null;
  /** The folder linked to this conversation, if any. */
  workspacePath: string | null;
  /** Changes when the folder's files may have changed, such as after a reply or an undo. The panel reads it again. */
  folderKey?: string;
  onTabChange: (tab: WorkbenchTab) => void;
  onSelectArtifact: (artifactId: string) => void;
  onClose: () => void;
  /** Links a folder to the conversation. Resolves to whether it worked. */
  onConnectFolder: (path: string) => Promise<boolean>;
  onDisconnectFolder: () => void;
  onSelectConversation?: (id: string) => void;
  /** Adds a file from the folder to the message being written. */
  onAttach: (file: File) => void;
  /** The person asked this chat to leave the folder's instruction file alone. Left out, the server's word stands. */
  ignoreInstructionFile?: boolean;
  /** Switches the folder's instruction file off or back on for this chat. */
  onIgnoreInstructionFile?: (ignore: boolean) => void;
}

// ─────────────────────────────────── Pieces ───────────────────────────────────

/** Moves focus and the chosen file along the row of file pills when an arrow, Home or End is pressed. */
export function onFilePillKey(
  event: Pick<KeyboardEvent<HTMLButtonElement>, "key" | "preventDefault" | "stopPropagation"> & {
    currentTarget: { parentElement: Pick<HTMLElement, "querySelectorAll"> | null };
  },
  index: number,
  artifacts: readonly Pick<Artifact, "id">[],
  selectedId: string | undefined,
  onSelect: (artifactId: string) => void,
) {
  const next = tabKeyTarget(event.key, index, artifacts.length);
  const target = next === null ? undefined : artifacts[next];
  if (next === null || !target) return;
  event.preventDefault();
  event.stopPropagation();
  event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
  if (target.id !== selectedId) onSelect(target.id);
}

/** The files the conversation has written, as a row of pills. The newest is last. */
function FilePills({
  artifacts,
  selectedId,
  onSelect,
}: {
  artifacts: readonly Artifact[];
  selectedId: string | undefined;
  onSelect: (artifactId: string) => void;
}) {
  const row = useRef<HTMLDivElement>(null);
  // The chosen file is kept in view, for example when "Open in Workbench" picks one off screen.
  useEffect(() => {
    row.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [selectedId]);

  // Like any tab list, the row is one Tab stop: the chosen file. Left, Right, Home and End then move
  // between files, choosing each one as focus lands on it.
  const chosen = artifacts.findIndex((artifact) => artifact.id === selectedId);
  const focusable = chosen < 0 ? 0 : chosen;

  return (
    <div
      aria-label="Files"
      className="scroll-quiet flex shrink-0 items-center gap-1 overflow-x-auto px-3 pb-2.5"
      ref={row}
      role="tablist"
    >
      {artifacts.map((artifact, index) => {
        const active = artifact.id === selectedId;
        return (
          <button
            aria-selected={active}
            className={cn(
              "flex h-7 shrink-0 items-center gap-1.5 rounded-full border px-2.5 text-xs outline-none transition-[background-color,border-color,color] duration-150 focus-visible:ring-2 focus-visible:ring-ring",
              active
                ? "border-primary/30 bg-primary-soft font-medium text-foreground"
                : "border-transparent text-muted-foreground hover:bg-accent hover:text-foreground",
            )}
            key={artifact.id}
            onClick={() => onSelect(artifact.id)}
            onKeyDown={(event) => onFilePillKey(event, index, artifacts, selectedId, onSelect)}
            role="tab"
            tabIndex={index === focusable ? 0 : -1}
            title={artifact.title}
            type="button"
          >
            <span className={cn("max-w-44 truncate", artifact.kind === "code" && "font-mono text-[0.71875rem]")}>
              {artifact.kind === "code" ? artifact.filename : artifact.title}
            </span>
            {isRevised(artifact) && (
              <span className="rounded-full bg-highlight-soft px-1.5 font-medium text-[10px] text-highlight-foreground tabular-nums">
                v{artifact.versions.length}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}

// ─────────────────────────────────── Code ───────────────────────────────────

/** Asks where in the folder a file should go, then writes it there. */
function ApplyBar({
  defaultPath,
  folder,
  busy,
  inputRef,
  onApply,
  onCancel,
}: {
  defaultPath: string;
  folder: string;
  busy: boolean;
  inputRef?: React.RefObject<HTMLInputElement | null>;
  onApply: (path: string) => void;
  onCancel: () => void;
}) {
  const [path, setPath] = useState(defaultPath);
  const localField = useRef<HTMLInputElement>(null);
  const field = inputRef ?? localField;
  useEffect(() => {
    field.current?.focus();
    field.current?.select();
  }, [field]);
  const clean = path.trim().replace(/^[/\\]+/, "");

  return (
    <form
      className="mx-3 mb-2.5 flex animate-fade flex-wrap items-center gap-1.5 rounded-xl border bg-card py-1.5 ps-3 pe-1.5 shadow-surface transition-[border-color,box-shadow] duration-150 focus-within:border-ring focus-within:ring-[3px] focus-within:ring-ring/20"
      data-apply-bar=""
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
        event.preventDefault();
        event.stopPropagation();
        onCancel();
      }}
      onSubmit={(event) => {
        event.preventDefault();
        if (clean && !busy) onApply(clean);
      }}
    >
      <label
        className="max-w-full shrink-0 truncate text-muted-foreground text-xs"
        htmlFor="workbench-apply-path"
        title={folder}
      >
        {folderName(folder)} /
      </label>
      <input
        aria-label="Path in the folder"
        autoCapitalize="off"
        autoComplete="off"
        className="min-w-[8rem] flex-1 bg-transparent font-mono text-[0.78125rem] text-foreground outline-none placeholder:text-placeholder"
        id="workbench-apply-path"
        onChange={(event) => setPath(event.target.value)}
        placeholder="src/file.ts"
        ref={field}
        spellCheck={false}
        value={path}
      />
      <div className="ms-auto flex shrink-0 items-center gap-1">
        <Button onClick={onCancel} size="xs" type="button" variant="ghost">
          Cancel
        </Button>
        <Button disabled={!clean || busy} size="xs" type="submit">
          {busy ? <Spinner size="xs" /> : null}
          Apply
        </Button>
      </div>
    </form>
  );
}

export function CodeTab({
  artifact,
  conversationId,
  workspacePath,
  onNeedFolder,
  onSeeChanges,
  onApplied,
}: {
  artifact: Artifact;
  conversationId: string | null;
  workspacePath: string | null;
  onNeedFolder: () => void;
  onSeeChanges: () => void;
  onApplied: () => void;
}) {
  const code = latestCode(artifact);
  const [applying, setApplying] = useState(false);
  const [busy, setBusy] = useState(false);
  const applyButton = useRef<HTMLButtonElement>(null);
  const applyInput = useRef<HTMLInputElement>(null);
  const restoreApplyFocus = useRef(false);
  const activeContext = useRef({ artifactId: artifact.id, workspacePath });
  useLayoutEffect(() => {
    activeContext.current = { artifactId: artifact.id, workspacePath };
  }, [artifact.id, workspacePath]);
  // The bar belongs to one file and folder. Choosing another or disconnecting puts it away.
  useEffect(() => {
    restoreApplyFocus.current = false;
    setApplying(false);
  }, [artifact.id, workspacePath]);

  useLayoutEffect(() => {
    if (applying || !restoreApplyFocus.current) return;
    restoreApplyFocus.current = false;
    applyButton.current?.focus({ preventScroll: true });
  }, [applying]);

  const closeApplyBar = () => {
    const active = document.activeElement;
    if (!active || active === document.body || active.closest("[data-apply-bar]") !== null) {
      restoreApplyFocus.current = true;
    }
    setApplying(false);
  };

  const apply = async (path: string) => {
    if (!conversationId) return;
    const startedArtifactId = artifact.id;
    const startedWorkspace = workspacePath;
    setBusy(true);
    try {
      const result = await api.applyWorkspaceFile(conversationId, path, code.endsWith("\n") ? code : `${code}\n`);
      const [change] = parseUnifiedDiff(result.diff ?? "");
      const stillHere =
        activeContext.current.artifactId === startedArtifactId &&
        activeContext.current.workspacePath === startedWorkspace;
      if (stillHere) closeApplyBar();
      onApplied();
      showToast(`${result.created ? "Created" : "Updated"} ${result.path}`, {
        tone: "success",
        detail: change ? changeSummary(change.additions, change.deletions) : undefined,
        action: {
          label: "Undo",
          onAction: () => {
            void api
              .undoWorkspaceApply(conversationId, result.undoToken)
              .then((undone) => {
                // The server leaves a file alone once it has changed again since the write.
                if (undone.restored === false) {
                  showError(`${result.path} changed after it was written, so it was left as it is.`);
                } else {
                  showToast(`${result.created ? "Removed" : "Restored"} ${result.path}`);
                }
                onApplied();
              })
              .catch((error: unknown) => showError(errorMessage(error, "That change couldn't be undone.")));
          },
        },
      });
    } catch (error) {
      showError(errorMessage(error, "That file couldn't be written to the folder."));
      // Submitting disabled the Apply button, which can drop focus to body; return it to the path input on failure.
      if (
        activeContext.current.artifactId === startedArtifactId &&
        activeContext.current.workspacePath === startedWorkspace &&
        (!document.activeElement || document.activeElement === document.body)
      ) {
        applyInput.current?.focus({ preventScroll: true });
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <div className="flex min-h-8 shrink-0 flex-wrap items-center gap-x-2 gap-y-1 ps-4 pe-2.5 pb-1.5">
        <p className="flex min-w-[min(100%,10rem)] flex-1 flex-wrap items-baseline gap-x-1.5 gap-y-0.5 text-muted-foreground text-xs tabular-nums">
          <span
            className="min-w-0 truncate font-mono text-[0.6875rem] text-foreground"
            title={`${artifact.filename} (${languageName(artifact.language)})`}
          >
            {artifact.filename}
          </span>
          <span className="shrink-0 font-mono text-[0.6875rem] text-secondary-label">
            {lineCount(code).toLocaleString()} lines
          </span>
          {isRevised(artifact) && (
            <button
              className="shrink-0 rounded-sm text-primary underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
              onClick={onSeeChanges}
              type="button"
            >
              See changes
            </button>
          )}
        </p>
        <div className="ms-auto flex shrink-0 items-center gap-1">
          <CopyButton text={code} />
          <HeaderAction
            iconOnly
            label="Download"
            onClick={() => {
              const name = artifact.filename.split("/").pop() || "file.txt";
              const type = artifactMimeType(artifact);
              // A saved page has no Cloudless to ask for its pictures, so they are packed into it first.
              if (type === "text/html") void saveHtmlFile(name, `${code}\n`);
              else saveFile(name, `${code}\n`, type);
            }}
          >
            <DownloadIcon aria-hidden="true" />
          </HeaderAction>
          <HeaderAction
            className={cn(applying && "bg-foreground/6 text-foreground")}
            expanded={workspacePath ? applying : undefined}
            label="Apply to folder"
            onClick={() => {
              if (!workspacePath) onNeedFolder();
              else setApplying((open) => !open);
            }}
            ref={applyButton}
          >
            <FolderInputIcon aria-hidden="true" />
          </HeaderAction>
        </div>
      </div>
      {applying && workspacePath && (
        <ApplyBar
          busy={busy}
          defaultPath={artifact.filename}
          folder={workspacePath}
          inputRef={applyInput}
          onApply={(path) => void apply(path)}
          onCancel={closeApplyBar}
        />
      )}
      <div className="mx-3 mb-3 flex min-h-0 flex-1 overflow-hidden rounded-xl border bg-code-surface">
        <CodeSurface
          className="min-h-0 flex-1"
          code={code}
          label={artifact.filename}
          language={artifact.language}
          lineNumbers
        />
      </div>
    </>
  );
}

// ─────────────────────────────────── Preview ───────────────────────────────────

type Viewport = "desktop" | "compact";

const VIEWPORTS: readonly SegmentedOption<Viewport>[] = [
  { value: "desktop", label: "Desktop", icon: <MonitorIcon aria-hidden="true" /> },
  { value: "compact", label: "Compact", icon: <SmartphoneIcon aria-hidden="true" /> },
];

function PreviewTab({ target, artifacts }: { target: Artifact; artifacts: readonly Artifact[] }) {
  const [viewport, setViewport] = useState<Viewport>("desktop");
  const [run, setRun] = useState(0);
  const page = useMemo(() => composePreview(target, artifacts), [target, artifacts]);
  const kind = target.kind === "code" ? "html" : target.kind;

  return (
    <>
      <div className="flex min-h-8 shrink-0 flex-wrap items-center gap-x-2 gap-y-1 ps-4 pe-2.5 pb-1.5">
        <p className="min-w-[min(100%,8rem)] flex-1 truncate text-muted-foreground text-xs" title={target.title}>
          {target.title}
        </p>
        <div className="ms-auto flex shrink-0 items-center gap-1">
          <Segmented label="Preview size" onChange={setViewport} options={VIEWPORTS} size="xs" value={viewport} />
          <HeaderAction iconOnly label="Reload" onClick={() => setRun((current) => current + 1)}>
            <RotateCwIcon aria-hidden="true" />
          </HeaderAction>
          <HeaderAction
            iconOnly
            label={kind === "svg" ? "Download SVG" : "Download HTML"}
            onClick={() => downloadVisual(page, kind, target.title)}
          >
            <DownloadIcon aria-hidden="true" />
          </HeaderAction>
        </div>
      </div>
      <div className="mx-3 mb-3 flex min-h-0 flex-1 justify-center overflow-hidden rounded-xl border bg-inset">
        <div
          className={cn(
            "h-full min-w-0 overflow-hidden bg-card transition-[width,border-radius,margin] duration-200 ease-snap",
            viewport === "compact"
              ? "my-3 h-[calc(100%-1.5rem)] w-[24.375rem] max-w-[calc(100%-1.5rem)] rounded-[1.5rem] border shadow-surface"
              : "w-full",
          )}
        >
          {/* Reload starts the page over from nothing. */}
          <VisualFrame code={page} fit="fill" key={`${target.id}:${run}`} kind={kind} title={target.title} />
        </div>
      </div>
    </>
  );
}

// ─────────────────────────────────── Diff ───────────────────────────────────

export function DiffTab({
  artifact,
  workspace,
  hasFolder,
  chosen,
  onChoose,
  onShowFolder,
}: {
  /** The file whose last two versions are compared. Undefined when nothing has been rewritten. */
  artifact: Artifact | undefined;
  workspace: WorkspaceData;
  hasFolder: boolean;
  /** Set by the owner, for example to show the folder's changes from a reply's receipt. */
  chosen?: ChangesSource;
  onChoose?: (source: ChangesSource) => void;
  /** Opens the folder's files, the way on from a folder whose changes cannot be listed. */
  onShowFolder?: () => void;
}) {
  const [ownChoice, setOwnChoice] = useState<ChangesSource | null>(null);
  const choice = chosen ?? ownChoice;
  const setChoice = (next: ChangesSource) => {
    setOwnChoice(next);
    onChoose?.(next);
  };
  const source: ChangesSource = !artifact ? "folder" : !hasFolder ? "reply" : (choice ?? "reply");

  const revision = useMemo(() => {
    if (!artifact || artifact.versions.length < 2) return null;
    const previous = artifact.versions.at(-2)?.code ?? "";
    return diffVersions(artifact.filename, previous, latestCode(artifact));
  }, [artifact]);
  const folderChanges = useMemo(() => parseUnifiedDiff(workspace.git?.diff ?? ""), [workspace.git]);
  const untracked = (workspace.git?.changedFiles ?? []).filter(
    (file) => !folderChanges.some((change) => change.path === file.path),
  );

  // What the header names. After a failed read, the branch and count from before are not current.
  const current = workspace.error ? null : workspace.git;
  // Nothing to show yet: the first read, or another try after one that failed.
  const waiting = !workspace.git && (workspace.loading || !(workspace.error || workspace.gitFailed));

  const options: SegmentedOption<ChangesSource>[] = [
    { value: "reply", label: "In this reply", icon: <GitCompareArrowsIcon aria-hidden="true" /> },
    { value: "folder", label: "In the folder", icon: <FolderIcon aria-hidden="true" /> },
  ];

  return (
    <>
      <div className="flex min-h-8 shrink-0 flex-wrap items-center gap-x-2 gap-y-1 ps-4 pe-2.5 pb-1.5">
        {source === "reply" && artifact && revision ? (
          <p className="flex min-w-[min(100%,10rem)] flex-1 flex-wrap items-center gap-x-2 gap-y-0.5 text-muted-foreground text-xs">
            <span className="min-w-0 truncate font-mono text-foreground">{artifact.filename}</span>
            <span className="shrink-0 tabular-nums">
              v{artifact.versions.length - 1} → v{artifact.versions.length}
            </span>
            <ChangeCount additions={revision.additions} deletions={revision.deletions} />
          </p>
        ) : (
          <p className="flex min-w-[min(100%,10rem)] flex-1 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-muted-foreground text-xs">
            {current?.branch && (
              <>
                <GitBranchIcon aria-hidden="true" className="size-3.5 shrink-0" />
                <span className="min-w-0 truncate font-mono text-foreground">{current.branch}</span>
              </>
            )}
            {current?.isGitRepo && <span className="shrink-0">{current.changedFiles.length} changed</span>}
            {current && !current.isGitRepo && current.changedFiles.length > 0 && (
              <span className="min-w-0">{current.changedFiles.length} changed by Cloudless in this chat</span>
            )}
          </p>
        )}
        <div className="ms-auto flex shrink-0 items-center gap-1">
          {artifact && hasFolder && (
            <Segmented label="Which changes" onChange={setChoice} options={options} size="xs" value={source} />
          )}
          {source === "folder" && (
            <HeaderAction iconOnly label="Refresh" onClick={workspace.refresh}>
              <RefreshCwIcon aria-hidden="true" />
            </HeaderAction>
          )}
        </div>
      </div>

      <div className="scroll-quiet min-h-0 flex-1 overflow-y-auto px-3 pb-3">
        {source === "reply" ? (
          revision && revision.hunks.length > 0 ? (
            <DiffView files={[revision]} showFileHeaders={false} />
          ) : (
            <EmptyPane icon={<GitCompareArrowsIcon aria-hidden="true" />} title="No changes between versions" />
          )
        ) : waiting ? (
          <div className="flex justify-center py-16">
            <Spinner size="lg" tone="muted" />
          </div>
        ) : workspace.error ? (
          <EmptyPane icon={<FolderIcon aria-hidden="true" />} title="This folder couldn't be read">
            <p>{workspace.error}</p>
            <Button className="mt-3" onClick={workspace.refresh} size="sm" variant="outline">
              <RotateCwIcon />
              Try again
            </Button>
          </EmptyPane>
        ) : workspace.gitFailed ? (
          <EmptyPane icon={<GitCompareArrowsIcon aria-hidden="true" />} title="These changes couldn't be read">
            <Button className="mt-2" onClick={workspace.refresh} size="sm" variant="outline">
              <RotateCwIcon />
              Try again
            </Button>
          </EmptyPane>
        ) : !workspace.git?.isGitRepo && folderChanges.length === 0 && untracked.length === 0 ? (
          // Without Git the server lists this chat's own edits, from the copies it keeps for Undo.
          <EmptyPane icon={<GitCompareArrowsIcon aria-hidden="true" />} title="No changes to show">
            <p>
              Cloudless lists here what its replies changed in this folder during this chat, for seven days. A change
              that was undone, or that a command made, is not listed. If a reply's changes can still be undone,
              “Undo these changes” is under that reply.
            </p>
            {onShowFolder && (
              <Button className="mt-3" onClick={onShowFolder} size="sm" variant="outline">
                <FolderIcon />
                Show the files
              </Button>
            )}
          </EmptyPane>
        ) : folderChanges.length === 0 && untracked.length === 0 ? (
          <EmptyPane icon={<GitBranchIcon aria-hidden="true" />} title="Nothing has changed">
            The folder matches its last commit.
          </EmptyPane>
        ) : (
          <>
            <DiffView files={folderChanges} />
            {untracked.length > 0 && (
              <ul className={cn("overflow-hidden rounded-xl border bg-card", folderChanges.length > 0 && "mt-3")}>
                {untracked.map((file) => (
                  <li className="flex h-8 items-center gap-2 border-b px-3 last:border-b-0" key={file.path}>
                    <GitBadge status={file.status} />
                    <span className="min-w-0 truncate font-mono text-[0.75rem] text-foreground">{file.path}</span>
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </div>
    </>
  );
}

// ─────────────────────────────────── Folder ───────────────────────────────────

const TONE_DOT: Record<ChangeTone, string> = {
  add: "bg-diff-add",
  del: "bg-diff-del",
  rename: "bg-primary",
  edit: "bg-highlight",
};

/** A coloured dot for how a file changed, with the word on hover and for screen readers. */
export function GitBadge({ status }: { status: string }) {
  const { word, tone } = gitStatusWord(status);
  return (
    <span className="flex size-4 shrink-0 items-center justify-center" title={word}>
      <span aria-hidden="true" className={cn("size-2 rounded-full", TONE_DOT[tone])} />
      <span className="sr-only">{word}</span>
    </span>
  );
}

function TreeRows({
  nodes,
  depth,
  expanded,
  changed,
  activePath,
  onFocusPath,
  onTreeKeyDown,
  onToggle,
  onOpen,
}: {
  nodes: readonly TreeNode[];
  depth: number;
  expanded: ReadonlySet<string>;
  changed: ReadonlyMap<string, string>;
  activePath: string | null;
  onFocusPath: (path: string) => void;
  onTreeKeyDown: (event: KeyboardEvent<HTMLLIElement>, path: string) => void;
  onToggle: (path: string) => void;
  onOpen: (path: string) => void;
}) {
  return (
    <>
      {nodes.map(({ entry, children }, index) => {
        const isFolder = entry.kind === "dir";
        const open = isFolder && expanded.has(entry.path);
        const status = changed.get(entry.path);
        const activate = () => (isFolder ? onToggle(entry.path) : onOpen(entry.path));
        return (
          <li
            aria-expanded={isFolder ? open : undefined}
            aria-level={depth + 1}
            aria-posinset={index + 1}
            aria-setsize={nodes.length}
            className="outline-none focus-visible:[&>[data-tree-row]]:ring-2 focus-visible:[&>[data-tree-row]]:ring-ring focus-visible:[&>[data-tree-row]]:ring-inset"
            data-tree-path={entry.path}
            key={entry.path}
            onFocus={(event) => {
              if (event.target === event.currentTarget) onFocusPath(entry.path);
            }}
            onKeyDown={(event) => {
              if (event.target !== event.currentTarget) return;
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                event.stopPropagation();
                activate();
                return;
              }
              onTreeKeyDown(event, entry.path);
            }}
            role="treeitem"
            tabIndex={entry.path === activePath ? 0 : -1}
          >
            <div
              className="group/row flex h-7 w-full cursor-pointer items-center gap-1.5 rounded-lg pe-2 text-left text-[0.8125rem] transition-colors duration-100 hover:bg-accent"
              data-tree-row=""
              onClick={activate}
              style={{ paddingInlineStart: 6 + depth * 14 }}
            >
              {isFolder ? (
                <ChevronRightIcon
                  aria-hidden="true"
                  className={cn(
                    "size-3.5 shrink-0 text-secondary-label transition-transform duration-150 ease-snap",
                    open && "rotate-90",
                  )}
                />
              ) : (
                <span className="w-3.5 shrink-0" />
              )}
              {isFolder ? (
                <FolderIcon aria-hidden="true" className="size-3.5 shrink-0 text-primary" />
              ) : (
                <FileIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
              )}
              <span className={cn("min-w-0 flex-1 truncate", status ? "text-foreground" : "text-foreground/90")}>
                {entry.name}
              </span>
              {status && <GitBadge status={status} />}
              {!isFolder && !status && typeof entry.size === "number" && (
                <span className="shrink-0 text-[11px] text-secondary-label tabular-nums opacity-0 transition-opacity duration-100 group-hover/row:opacity-100">
                  {formatBytes(entry.size)}
                </span>
              )}
            </div>
            {open && children.length > 0 && (
              <ul role="group">
                <TreeRows
                  activePath={activePath}
                  changed={changed}
                  depth={depth + 1}
                  expanded={expanded}
                  nodes={children}
                  onFocusPath={onFocusPath}
                  onOpen={onOpen}
                  onToggle={onToggle}
                  onTreeKeyDown={onTreeKeyDown}
                />
              </ul>
            )}
          </li>
        );
      })}
    </>
  );
}

/** Asks for a folder: the system picker in the desktop app, or a typed path anywhere. */
function ConnectFolder({ onConnect }: { onConnect: (path: string) => Promise<boolean> }) {
  const [path, setPath] = useState("");
  const [busy, setBusy] = useState(false);
  const pickFolder = desktopBridge()?.pickFolder;

  const connect = async (target: string) => {
    if (!target.trim() || busy) return;
    setBusy(true);
    try {
      await onConnect(target.trim());
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="scroll-quiet flex min-h-0 flex-1 flex-col items-center justify-center-safe gap-5 overflow-y-auto px-8 py-10 text-center narrow:px-4 narrow:py-6">
      <span className="flex size-12 items-center justify-center rounded-2xl bg-primary-soft text-primary">
        <FolderOpenIcon aria-hidden="true" className="size-5.5" />
      </span>
      <div className="max-w-[19rem]">
        <p className="font-semibold text-[1.0625rem] text-foreground leading-tight tracking-[-0.02em]">Work in a folder</p>
        <p className="mt-2 text-pretty text-muted-foreground text-[0.8125rem] leading-relaxed">
          Connect a project and Cloudless can read its files, attach them to your message, and apply code you
          approve. You can see every change and undo it. Files are read and edited locally on this computer.
        </p>
      </div>
      {pickFolder && (
        <Button
          disabled={busy}
          onClick={() => {
            void pickFolder()
              .then((chosen) => (chosen ? connect(chosen) : undefined))
              .catch(() => showError("The folder picker couldn't be opened."));
          }}
        >
          {busy ? <Spinner size="sm" /> : <FolderOpenIcon />}
          Choose a folder
        </Button>
      )}
      <form
        className="flex w-full max-w-[21rem] items-center gap-1.5 rounded-xl border bg-card py-1.5 ps-3 pe-1.5 transition-[border-color,box-shadow] duration-150 focus-within:border-ring focus-within:ring-[3px] focus-within:ring-ring/20"
        onSubmit={(event) => {
          event.preventDefault();
          void connect(path);
        }}
      >
        <input
          aria-label="Folder path"
          autoCapitalize="off"
          autoComplete="off"
          className="min-w-0 flex-1 bg-transparent font-mono text-[0.78125rem] text-foreground outline-none placeholder:text-placeholder"
          onChange={(event) => setPath(event.target.value)}
          placeholder={isMac ? "/Users/you/project" : "C:\\Users\\you\\project"}
          spellCheck={false}
          value={path}
        />
        <Button disabled={!path.trim() || busy} size="xs" type="submit" variant={pickFolder ? "outline" : "default"}>
          Connect
        </Button>
      </form>
    </div>
  );
}

/**
 * Says whether the folder's own instruction file is being followed, and switches that with a click.
 * It is only there when the folder has such a file.
 */
function InstructionFilePill({
  file,
  ignored,
  onToggle,
}: {
  file: string;
  ignored: boolean;
  onToggle?: (ignore: boolean) => void;
}) {
  const label = `${ignored ? "Ignoring" : "Using"} ${file}`;
  const className = cn(
    "flex h-5 min-w-0 shrink items-center gap-1 rounded-full border ps-1.5 pe-2 text-[11px] leading-none outline-none transition-[background-color,border-color,color] duration-150",
    ignored ? "border-dashed text-secondary-label" : "bg-background/70 text-muted-foreground",
  );
  const body = (
    <>
      <FileTextIcon aria-hidden="true" className="size-3 shrink-0" />
      <span className="min-w-0 truncate">
        {ignored ? "Ignoring " : "Using "}
        <span className="font-mono">{file}</span>
      </span>
    </>
  );
  if (!onToggle) {
    return (
      <span className={className} title={label}>
        {body}
      </span>
    );
  }
  return (
    <button
      aria-label={label}
      aria-pressed={!ignored}
      className={cn(className, "cursor-pointer hover:border-input hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring")}
      onClick={() => onToggle(!ignored)}
      title={
        ignored
          ? `Cloudless is not reading ${file} in this chat. Click to use it again.`
          : `Cloudless follows the instructions in ${file} for this chat. Click to ignore it.`
      }
      type="button"
    >
      {body}
    </button>
  );
}

interface OpenFile {
  path: string;
  file: WorkspaceFile | null;
  error: string | null;
}

export function FolderTab({
  conversationId,
  workspacePath,
  workspace,
  onConnect,
  onDisconnect,
  onSelectConversation,
  onAttach,
  ignoreInstructionFile,
  onIgnoreInstructionFile,
}: {
  conversationId: string | null;
  workspacePath: string | null;
  workspace: WorkspaceData;
  onConnect: (path: string) => Promise<boolean>;
  onDisconnect: () => void;
  onSelectConversation?: (id: string) => void;
  onAttach: (file: File) => void;
  ignoreInstructionFile?: boolean;
  onIgnoreInstructionFile?: (ignore: boolean) => void;
}) {
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [openFile, setOpenFile] = useState<OpenFile | null>(null);
  const [focusedPath, setFocusedPath] = useState<string | null>(null);
  const treeRef = useRef<HTMLUListElement>(null);
  const headerCardRef = useRef<HTMLDivElement>(null);
  const returnToTreePath = useRef<string | null>(null);
  const tree = useMemo(() => buildTree(workspace.entries), [workspace.entries]);
  const visibleItems = useMemo(() => flattenVisibleTree(tree, expanded), [tree, expanded]);
  const activeTreePath =
    focusedPath && visibleItems.some((item) => item.path === focusedPath)
      ? focusedPath
      : (visibleItems[0]?.path ?? null);
  const changed = useMemo(() => {
    const map = new Map<string, string>();
    for (const file of workspace.git?.changedFiles ?? []) map.set(file.path.replace(/\/$/, ""), file.status);
    return map;
  }, [workspace.git]);

  // Another folder, another view: nothing from the last one is kept.
  useEffect(() => {
    setExpanded(new Set());
    setOpenFile(null);
    setFocusedPath(null);
    returnToTreePath.current = null;
  }, [workspacePath]);

  const focusTreeRow = (path: string | null) => {
    const rows = [...(treeRef.current?.querySelectorAll<HTMLElement>('[role="treeitem"]') ?? [])];
    const target = (path ? rows.find((row) => row.dataset.treePath === path) : undefined) ?? rows[0];
    if (!target) return false;
    if (target.dataset.treePath) setFocusedPath(target.dataset.treePath);
    target.focus({ preventScroll: true });
    // Scroll the row itself rather than the whole <li>, which includes expanded descendants and may span the viewport.
    const visibleRow = target.querySelector<HTMLElement>(":scope > [data-tree-row]") ?? target;
    visibleRow.scrollIntoView?.({ block: "nearest" });
    return true;
  };

  useLayoutEffect(() => {
    if (openFile || !returnToTreePath.current) return;
    const path = returnToTreePath.current;
    returnToTreePath.current = null;
    if (!focusTreeRow(path)) {
      // If the tree is empty, loading, or errored on return, focus the Refresh button rather than dropping to body.
      headerCardRef.current?.querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')?.focus({ preventScroll: true });
    }
  }, [openFile]);

  const toggleFolder = (path: string) => {
    setExpanded((current) => {
      const next = new Set(current);
      if (!next.delete(path)) next.add(path);
      return next;
    });
  };

  const onTreeKeyDown = (event: KeyboardEvent<HTMLLIElement>, path: string) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const action = treeKeyAction(event.key, path, visibleItems);
    if (!action) return;
    event.preventDefault();
    event.stopPropagation();
    if (action.type === "toggle") {
      toggleFolder(action.path);
    } else {
      focusTreeRow(action.path);
    }
  };

  // The file being read. Leaving it, or opening another, drops the request.
  const openPath = openFile?.path;
  useEffect(() => {
    if (!openPath || !conversationId) return;
    const controller = new AbortController();
    api
      .getWorkspaceFile(conversationId, openPath, controller.signal)
      .then((file) => setOpenFile((current) => (current?.path === openPath ? { path: openPath, file, error: null } : current)))
      .catch((error: unknown) => {
        if (isAbortError(error)) return;
        setOpenFile((current) =>
          current?.path === openPath
            ? { path: openPath, file: null, error: errorMessage(error, "This file couldn't be read.") }
            : current,
        );
      });
    return () => controller.abort();
  }, [openPath, conversationId]);

  if (!workspacePath) return <ConnectFolder onConnect={onConnect} />;

  if (openFile) {
    const name = openFile.path.split("/").pop() ?? openFile.path;
    const status = changed.get(openFile.path);
    return (
      <>
        <div className="flex min-h-8 shrink-0 flex-wrap items-center gap-x-1 gap-y-1 ps-2 pe-2.5 pb-1.5">
          <HeaderAction
            iconOnly
            label="Back to files"
            onClick={() => {
              returnToTreePath.current = openFile.path;
              setOpenFile(null);
            }}
          >
            <ArrowLeftIcon aria-hidden="true" />
          </HeaderAction>
          <p className="flex min-w-[min(100%,10rem)] flex-1 items-center gap-2 text-xs" title={openFile.path}>
            <span className="min-w-0 truncate font-mono text-foreground">{openFile.path}</span>
            {status && <GitBadge status={status} />}
            {openFile.file && (
              <span className="shrink-0 text-secondary-label tabular-nums">{formatBytes(openFile.file.size)}</span>
            )}
          </p>
          {openFile.file && (
            <div className="ms-auto flex shrink-0 items-center gap-1">
              <CopyButton text={openFile.file.content} />
              <HeaderAction
                label="Attach to chat"
                onClick={() => {
                  if (!openFile.file) return;
                  onAttach(new File([openFile.file.content], name, { type: "text/plain" }));
                }}
              >
                <PaperclipIcon aria-hidden="true" />
              </HeaderAction>
            </div>
          )}
        </div>
        {openFile.error ? (
          <EmptyPane icon={<FileIcon aria-hidden="true" />} title="This file can't be shown">
            {openFile.error}
          </EmptyPane>
        ) : openFile.file ? (
          <div className="mx-3 mb-3 flex min-h-0 flex-1 overflow-hidden rounded-xl border bg-code-surface">
            <CodeSurface
              className="min-h-0 flex-1"
              code={openFile.file.content.replace(/\n$/, "")}
              label={openFile.path}
              language={languageOfFile(name)}
              lineNumbers
            />
          </div>
        ) : (
          <div className="flex flex-1 items-center justify-center">
            <Spinner size="lg" tone="muted" />
          </div>
        )}
      </>
    );
  }

  return (
    <>
      <div
        className="mx-3 mb-2.5 flex shrink-0 items-center gap-2.5 rounded-xl border bg-card py-2 ps-3 pe-1.5 shadow-surface"
        ref={headerCardRef}
      >
        <span className="flex size-8 shrink-0 items-center justify-center rounded-[0.625rem] bg-primary-soft text-primary">
          <FolderOpenIcon aria-hidden="true" className="size-4" />
        </span>
        <div className="min-w-0 flex-1">
          <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="min-w-0 truncate font-medium text-foreground text-sm">{folderName(workspacePath)}</span>
            <BranchBadge git={workspace.git} />
            {workspace.info?.instructionFile && (
              <InstructionFilePill
                file={workspace.info.instructionFile}
                // The chat's own setting is the newest word. Until it has one, the server's stands.
                ignored={ignoreInstructionFile ?? workspace.info.ignoreInstructionFile === true}
                onToggle={conversationId ? onIgnoreInstructionFile : undefined}
              />
            )}
          </p>
          <p className="truncate text-left text-[11px] text-secondary-label" dir="rtl" title={workspacePath}>
            {/* Right-to-left clipping keeps the end of a long path, which is the part that tells folders apart. */}
            <bdi>{workspacePath}</bdi>
          </p>
        </div>
        <IconButton label="Refresh" onClick={workspace.refresh} size="icon-xs" variant="ghost-muted">
          <RefreshCwIcon className={cn(workspace.loading && "motion-safe:animate-spin")} />
        </IconButton>
        <IconButton label="Disconnect folder" onClick={onDisconnect} size="icon-xs" variant="ghost-muted">
          <UnplugIcon />
        </IconButton>
      </div>

      {conversationId && !workspace.error && (
        <div className="mx-3 mb-2 flex shrink-0 gap-2" key={JSON.stringify([conversationId, workspacePath])}>
          <FolderContextDialog conversationId={conversationId} name={folderName(workspacePath)} onSelect={onSelectConversation} />
          <FolderTaskDialog conversationId={conversationId} name={folderName(workspacePath)} />
        </div>
      )}
      {workspace.error ? (
        <EmptyPane icon={<FolderIcon aria-hidden="true" />} title="This folder couldn't be read">
          <p>{workspace.error}</p>
          <Button className="mt-3" onClick={workspace.refresh} size="sm" variant="outline">
            <RotateCwIcon />
            Try again
          </Button>
        </EmptyPane>
      ) : workspace.loading && workspace.entries.length === 0 ? (
        <div className="flex flex-1 items-center justify-center">
          <Spinner size="lg" tone="muted" />
        </div>
      ) : tree.length === 0 ? (
        <EmptyPane icon={<FolderIcon aria-hidden="true" />} title="This folder is empty">
          Apply a file from the Code tab to start it off.
        </EmptyPane>
      ) : (
        <ul
          aria-label="Files in the folder"
          className="scroll-quiet min-h-0 flex-1 overflow-y-auto px-2 pb-3"
          ref={treeRef}
          role="tree"
        >
          <TreeRows
            activePath={activeTreePath}
            changed={changed}
            depth={0}
            expanded={expanded}
            nodes={tree}
            onFocusPath={setFocusedPath}
            onOpen={(path) => {
              setFocusedPath(path);
              setOpenFile({ path, file: null, error: null });
            }}
            onToggle={toggleFolder}
            onTreeKeyDown={onTreeKeyDown}
          />
        </ul>
      )}
    </>
  );
}

/** The folder's branch and how many files changed. Hidden when no branch is checked out. */
export function BranchBadge({ git }: { git: WorkspaceGitStatus | null }) {
  if (!git?.isGitRepo || !git.branch) return null;
  const count = git.changedFiles.length;
  return (
    <span className="flex shrink-0 items-center gap-1 rounded-full border bg-background/70 py-px ps-1.5 pe-2 text-[11px] text-muted-foreground">
      <GitBranchIcon aria-hidden="true" className="size-3" />
      <span className="max-w-28 truncate font-mono">{git.branch}</span>
      {count > 0 && (
        <span className="rounded-full bg-highlight-soft px-1.5 font-medium text-highlight-foreground tabular-nums">
          {count}
        </span>
      )}
    </span>
  );
}

// ─────────────────────────────────── Panel ───────────────────────────────────

function WorkbenchPanel({
  docked,
  conversationId,
  artifacts,
  tab,
  quietTabs = QUIET_TABS,
  changesSource,
  onChangesSourceChange,
  browserFresh = false,
  artifactId,
  workspacePath,
  folderKey,
  onTabChange,
  onSelectArtifact,
  onClose,
  onConnectFolder,
  onDisconnectFolder,
  onSelectConversation,
  onAttach,
  ignoreInstructionFile,
  onIgnoreInstructionFile,
}: Omit<WorkbenchProps, "open">) {
  const workspace = useWorkspace(conversationId, workspacePath, true, folderKey);
  const selected = artifacts.find((artifact) => artifact.id === artifactId) ?? artifacts.at(-1);
  const preview = previewTarget(selected, artifacts);
  const revised = selected && isRevised(selected) ? selected : artifacts.findLast(isRevised);

  // Only the tabs that have something to show are offered. Folder is always there to connect one.
  // The browser and devices join the row once they are in use, and wait in a small menu until then.
  const { tabs: available, more } = benchTabs({
    hasCode: artifacts.length > 0,
    hasPreview: Boolean(preview),
    hasChanges: Boolean(revised || workspacePath),
    tab,
    shown: quietTabs,
  });
  const active = available.includes(tab) ? tab : (available[0] ?? "folder");

  const changedCount = workspace.git?.changedFiles.length ?? 0;
  const tabs: SegmentedOption<WorkbenchTab>[] = available.map((value) => {
    if (value === "code") return { value, label: "Code", icon: <CodeXmlIcon aria-hidden="true" /> };
    if (value === "preview") return { value, label: "Preview", icon: <EyeIcon aria-hidden="true" /> };
    if (value === "diff") return { value, label: "Changes", icon: <GitCompareArrowsIcon aria-hidden="true" /> };
    if (value === "device") return { value, label: "Device", icon: <TabletSmartphoneIcon aria-hidden="true" /> };
    if (value === "browser") {
      return {
        value,
        label: "Browser",
        icon: <GlobeIcon aria-hidden="true" />,
        badge:
          browserFresh && active !== "browser" ? (
            <span className="size-1.5 rounded-full bg-primary">
              <span className="sr-only">New page</span>
            </span>
          ) : undefined,
      };
    }
    return {
      value,
      label: "Folder",
      icon: <FolderIcon aria-hidden="true" />,
      badge:
        changedCount > 0 ? (
          <span className="rounded-full bg-highlight-soft px-1 font-medium text-[10px] text-highlight-foreground tabular-nums">
            {changedCount}
          </span>
        ) : undefined,
    };
  });

  const showPills = (active === "code" || active === "preview" || (active === "diff" && revised)) && artifacts.length > 1;

  const tabsRow = useRef<HTMLDivElement>(null);
  /** Opens the folder's files from Changes. The button pressed goes away with its pane, so focus moves to the Folder tab. */
  const showFolder = () => {
    onTabChange("folder");
    requestAnimationFrame(() => tabsRow.current?.querySelector<HTMLElement>('[aria-checked="true"]')?.focus());
  };

  return (
    <>
      <header className={cn("flex h-12 shrink-0 items-center gap-2 ps-3 pe-2", docked && "app-drag")}>
        <div
          className="@container flex min-w-0 flex-1 items-center overflow-x-auto py-0.5 [scrollbar-width:none]"
          ref={tabsRow}
        >
          {/* There is not always room for every name, so in a narrow panel the quiet tabs show icons. */}
          <Segmented
            className="app-no-drag"
            collapse={
              tabs.length > 5
                ? "30rem"
                : tabs.length > 4
                  ? "25rem"
                  : tabs.length > 3
                    ? "22rem"
                    : tabs.length > 2
                      ? "20rem"
                      : false
            }
            label="What the panel shows"
            onChange={onTabChange}
            options={tabs}
            value={active}
          />
        </div>
        <div className="app-no-drag flex shrink-0 items-center gap-0.5">
          {more.length > 0 && (
            <Menu>
              <MenuTrigger render={<Button aria-label="More views" size="icon-sm" variant="ghost-muted" />}>
                <EllipsisIcon />
              </MenuTrigger>
              <MenuPopup align="end" className="min-w-40" side="bottom">
                {more.map((value) => (
                  <MenuItem key={value} onClick={() => onTabChange(value)}>
                    {value === "browser" ? <GlobeIcon /> : <TabletSmartphoneIcon />}
                    {value === "browser" ? "Browser" : "Device"}
                  </MenuItem>
                ))}
              </MenuPopup>
            </Menu>
          )}
          <IconButton label="Close panel" onClick={onClose} variant="ghost-muted">
            <PanelRightCloseIcon />
          </IconButton>
        </div>
      </header>

      {showPills && <FilePills artifacts={artifacts} onSelect={onSelectArtifact} selectedId={selected?.id} />}

      {active === "code" && selected && (
        <CodeTab
          artifact={selected}
          conversationId={conversationId}
          onApplied={workspace.refresh}
          onNeedFolder={() => {
            onTabChange("folder");
            showToast("Connect a folder first, then apply files to it.");
          }}
          onSeeChanges={() => onTabChange("diff")}
          workspacePath={workspacePath}
        />
      )}
      {active === "preview" && preview && <PreviewTab artifacts={artifacts} target={preview} />}
      {active === "diff" && (
        <DiffTab
          artifact={revised}
          chosen={changesSource}
          hasFolder={Boolean(workspacePath)}
          onChoose={onChangesSourceChange}
          onShowFolder={showFolder}
          workspace={workspace}
        />
      )}
      {active === "folder" && (
        <FolderTab
          conversationId={conversationId}
          ignoreInstructionFile={ignoreInstructionFile}
          onAttach={onAttach}
          onConnect={onConnectFolder}
          onIgnoreInstructionFile={onIgnoreInstructionFile}
          onDisconnect={onDisconnectFolder}
          onSelectConversation={onSelectConversation}
          workspace={workspace}
          workspacePath={workspacePath}
        />
      )}
      {active === "browser" && <BrowserTab />}
      {active === "device" && <DeviceTab />}
    </>
  );
}

/** How long the docked Workbench takes to step aside. Matches `drawer-out` in index.css. */
const DRAWER_EXIT_MS = 200;

/**
 * The Workbench: where the code and visuals from a conversation can be read, run, compared and put
 * into a real folder. There is no separate mode to switch into. It appears beside the chat when
 * there is something to work on, and steps aside again with one click.
 */
export function WorkbenchDrawer({ open, docked, onClose, ...panel }: WorkbenchProps) {
  // Beside the chat it glides in, and stays just long enough after closing to glide back out.
  // Only its position and opacity move, so the conversation is laid out once and not every frame.
  const [present, setPresent] = useState(open);
  if (open && !present) setPresent(true);
  // Moving to a chat whose Workbench is closed is not a close. It goes at once, with no glide,
  // so one chat's files are never seen sliding away over another.
  const [shownFor, setShownFor] = useState(panel.conversationId);
  if (shownFor !== panel.conversationId) {
    setShownFor(panel.conversationId);
    if (!open && present) setPresent(false);
  }
  useEffect(() => {
    if (open) return;
    const timer = window.setTimeout(() => setPresent(false), DRAWER_EXIT_MS);
    return () => window.clearTimeout(timer);
  }, [open]);

  if (docked) {
    if (!open && !present) return null;
    return (
      <aside
        aria-hidden={open ? undefined : true}
        aria-label="Side panel"
        className={cn(
          "flex w-[45%] min-w-[24rem] max-w-[48%] shrink-0 flex-col border-s bg-sidebar",
          open ? "animate-drawer" : "pointer-events-none animate-drawer-out",
        )}
      >
        <WorkbenchPanel docked onClose={onClose} {...panel} />
      </aside>
    );
  }

  return (
    <DialogPrimitive.Root
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      open={open}
    >
      <DialogPrimitive.Portal>
        <DialogBackdrop />
        <DialogPrimitive.Popup className="fixed inset-y-0 right-0 z-50 flex w-[min(100vw,36rem)] flex-col border-s bg-sidebar shadow-2xl outline-none transition-[translate,opacity] duration-300 ease-organic data-ending-style:translate-x-8 data-ending-style:duration-200 data-starting-style:translate-x-8 data-ending-style:opacity-0 data-starting-style:opacity-0 [-webkit-app-region:no-drag]">
          <DialogPrimitive.Title className="sr-only">Side panel</DialogPrimitive.Title>
          <WorkbenchPanel docked={false} onClose={onClose} {...panel} />
        </DialogPrimitive.Popup>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
