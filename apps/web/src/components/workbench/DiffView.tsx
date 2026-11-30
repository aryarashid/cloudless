import { memo } from "react";

import { changeSummary, type DiffLine, type FileDiff } from "~/lib/diff";
import { cn } from "~/lib/utils";

/** Past this many lines a file's diff is cut short, so a huge change never stalls the window. */
const MAX_LINES_PER_FILE = 1500;

const SIGN: Record<DiffLine["kind"], string> = { add: "+", del: "−", context: " " };

const STATUS_LABEL: Record<FileDiff["status"], string> = {
  added: "New",
  deleted: "Deleted",
  modified: "Changed",
};

/** "+12 −3" with each half in its own colour. */
export function ChangeCount({
  additions,
  deletions,
  className,
}: {
  additions: number;
  deletions: number;
  className?: string;
}) {
  if (additions === 0 && deletions === 0) return null;
  return (
    <span
      aria-label={changeSummary(additions, deletions)}
      className={cn("flex shrink-0 items-center gap-1.5 font-mono text-[11px] tabular-nums", className)}
    >
      {additions > 0 && <span className="text-diff-add">+{additions}</span>}
      {deletions > 0 && <span className="text-diff-del">−{deletions}</span>}
    </span>
  );
}

function Line({ line }: { line: DiffLine }) {
  return (
    <div
      className={cn(
        "flex min-w-full",
        line.kind === "add" && "bg-diff-add-surface",
        line.kind === "del" && "bg-diff-del-surface",
      )}
    >
      {/* The gutter stays put while long lines scroll. Its solid base keeps text from showing through. */}
      <span aria-hidden="true" className="sticky left-0 z-[1] flex shrink-0 select-none bg-code-surface">
        <span
          className={cn(
            "flex text-secondary-label/85 tabular-nums",
            line.kind === "add" && "bg-diff-add-gutter text-diff-add",
            line.kind === "del" && "bg-diff-del-gutter text-diff-del",
          )}
        >
          <span className="w-10 pe-1.5 text-end">{line.oldNumber ?? ""}</span>
          <span className="w-10 pe-1.5 text-end">{line.newNumber ?? ""}</span>
          <span className="w-4 text-center font-medium">{SIGN[line.kind]}</span>
        </span>
      </span>
      <span className="select-text whitespace-pre pe-4 ps-2.5">{line.text || " "}</span>
    </div>
  );
}

const FileBlock = memo(function FileBlock({ file, showHeader }: { file: FileDiff; showHeader: boolean }) {
  let shown = 0;
  let hidden = 0;

  return (
    <section className="overflow-hidden rounded-xl border bg-code-surface">
      {showHeader && (
        <header className="flex h-9 items-center gap-2 border-b bg-code-header px-3">
          <span className="min-w-0 flex-1 truncate font-medium font-mono text-[0.75rem] text-foreground" title={file.path}>
            {file.path}
          </span>
          {file.status !== "modified" && (
            <span
              className={cn(
                "shrink-0 rounded-md px-1.5 py-px font-medium text-[10.5px]",
                file.status === "added" ? "bg-diff-add-surface text-diff-add" : "bg-diff-del-surface text-diff-del",
              )}
            >
              {STATUS_LABEL[file.status]}
            </span>
          )}
          <ChangeCount additions={file.additions} deletions={file.deletions} />
        </header>
      )}
      {file.hunks.length === 0 ? (
        <p className="px-3 py-3 text-muted-foreground text-xs">{file.note ?? "No text changes to show."}</p>
      ) : (
        <div
          className="scroll-quiet overflow-x-auto font-mono text-[0.78125rem] text-foreground leading-[1.6] outline-none [tab-size:2] focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
          tabIndex={0}
        >
          <div className="w-max min-w-full">
            {file.hunks.map((hunk, index) => {
              const room = Math.max(0, MAX_LINES_PER_FILE - shown);
              const lines = hunk.lines.slice(0, room);
              shown += lines.length;
              hidden += hunk.lines.length - lines.length;
              if (lines.length === 0) return null;
              return (
                <div key={`${index}:${hunk.header}`}>
                  <div
                    className={cn(
                      "sticky left-0 w-full select-none bg-primary-soft px-3 py-0.5 text-[11px] text-muted-foreground",
                      index > 0 && "border-t",
                    )}
                  >
                    {hunk.header}
                  </div>
                  {lines.map((line, row) => (
                    <Line key={row} line={line} />
                  ))}
                </div>
              );
            })}
          </div>
          {(hidden > 0 || file.note) && (
            <p className="sticky left-0 border-t px-3 py-2 font-sans text-muted-foreground text-xs">
              {hidden > 0 ? `${hidden.toLocaleString()} more lines are not shown.` : file.note}
            </p>
          )}
        </div>
      )}
    </section>
  );
});

/** Changes drawn line by line: what was removed in red, what was added in green. */
export function DiffView({
  files,
  showFileHeaders = true,
  className,
}: {
  files: readonly FileDiff[];
  /** Off when the surrounding panel already names the single file being compared. */
  showFileHeaders?: boolean;
  className?: string;
}) {
  return (
    <div className={cn("flex flex-col gap-3", className)}>
      {files.map((file) => (
        <FileBlock file={file} key={`${file.status}:${file.path}`} showHeader={showFileHeaders} />
      ))}
    </div>
  );
}
