import type { ToolApprovalRequest } from "@cloudless/shared";
import {
  BookmarkIcon,
  ChevronDownIcon,
  FilePenLineIcon,
  FolderIcon,
  GlobeIcon,
  ListChecksIcon,
  PlugIcon,
  SearchIcon,
  TerminalIcon,
  TriangleAlertIcon,
  type LucideIcon,
} from "lucide-react";
import { useId, useMemo, useState } from "react";

import { Button } from "~/components/ui/button";
import { Spinner } from "~/components/ui/spinner";
import { DiffView } from "~/components/workbench/DiffView";
import { approvalDecisions, foundWorkflowNote, highRiskNote, type ApprovalDecision } from "~/lib/chatStore";
import { CONNECTION_WORDS, connectionCardWords } from "~/lib/connections";
import { parseUnifiedDiff } from "~/lib/diff";
import { cn, errorMessage } from "~/lib/utils";

const RISK_NOTE: Record<ToolApprovalRequest["risk"], string> = {
  command: "This runs on your computer.",
  connection: CONNECTION_WORDS.cardNote,
  write: "This changes a file in your folder.",
};

/**
 * How a request is shown: its mark, what the hidden part is called, one plain line about it, and
 * whether its short look stays on show (memory and search) or waits behind the disclosure (a command).
 */
interface ApprovalKind {
  Icon: LucideIcon;
  /** Fills "Show ..." and "Hide ...". */
  whole: string;
  note: string;
  /**
   * "detail": the short look is always shown and the disclosure opens the whole of it.
   * "command": the command itself is what the disclosure opens.
   * "change": the short summary stays, the disclosure opens the change.
   */
  layout: "detail" | "command" | "change";
}

/** Requests that touch neither a file nor a command line, so they are described in their own words. */
const KIND_BY_TOOL: Record<string, ApprovalKind> = {
  remember: { Icon: BookmarkIcon, whole: "full note", note: "This changes what Cloudless remembers.", layout: "detail" },
  search_past_chats: { Icon: SearchIcon, whole: "full details", note: "This reads your earlier chats.", layout: "detail" },
  local_list_files: { Icon: FolderIcon, whole: "full path", note: "This lists files on your computer.", layout: "detail" },
  local_read_file: { Icon: FolderIcon, whole: "full path", note: "This reads a file on your computer.", layout: "detail" },
  web_search: { Icon: SearchIcon, whole: "full query", note: "This sends a search query to the web.", layout: "detail" },
  web_fetch: { Icon: SearchIcon, whole: "full address", note: "This fetches a page from the web.", layout: "detail" },
  browser_open: { Icon: GlobeIcon, whole: "full address", note: "This opens a page that can reach the internet.", layout: "detail" },
  device_open_url: { Icon: GlobeIcon, whole: "full address", note: "This opens a link on the device.", layout: "detail" },
};

function approvalKind(approval: ToolApprovalRequest): ApprovalKind {
  const known = Object.hasOwn(KIND_BY_TOOL, approval.toolName) ? KIND_BY_TOOL[approval.toolName] : undefined;
  if (known) return known;
  // A connection is a program another app set up. Its card says so in lines of its own.
  if (approval.risk === "connection") {
    return { Icon: PlugIcon, whole: "full details", note: RISK_NOTE.connection, layout: "detail" };
  }
  return approval.risk === "command"
    ? { Icon: TerminalIcon, whole: "command", note: RISK_NOTE.command, layout: "command" }
    : { Icon: FilePenLineIcon, whole: "changes", note: RISK_NOTE.write, layout: "change" };
}

const CODE_VIEW =
  "scroll-quiet mx-3.5 select-text overflow-auto rounded-lg border bg-inset px-3 py-2 font-mono text-[0.75rem] text-foreground leading-[1.55] outline-none [overflow-wrap:anywhere] [cursor:auto] focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset";

/** Lines in a piece of text, ignoring one trailing newline. */
function countLines(text: string): number {
  return text.replace(/\n$/, "").split("\n").length;
}

/** "1 line" or "240 lines", for the button that opens the whole change. */
function lineCount(text: string): string {
  const lines = countLines(text);
  return `${lines.toLocaleString("en-US")} ${lines === 1 ? "line" : "lines"}`;
}

/**
 * A tool is waiting for the person's say-so. The reply is paused until they answer, so the card
 * asks in plain words ("Run the tests?"), says why in one quiet line, and keeps the exact command
 * or change one click away. A risky request, or a command that comes with no plain title, shows
 * the command or change straight away: then it is the only explanation there is.
 */
export function ApprovalCard({
  approval,
  onDecide,
}: {
  approval: ToolApprovalRequest;
  /** Sends the answer. The card is taken away by its owner once the answer has landed. */
  onDecide: (approvalId: string, decision: ApprovalDecision) => Promise<void>;
}) {
  const [sending, setSending] = useState<ApprovalDecision | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const { Icon, whole, note, layout } = approvalKind(approval);
  const fullId = useId();
  const title = approval.title?.trim() || approval.label;
  const purpose = approval.purpose?.trim();
  const folder = approval.workspacePath?.trim();
  const detail = approval.detail.trim();
  const fullText = approval.fullContent ?? "";
  // Something that could do lasting damage says so, and is never offered for keeps.
  const warning = highRiskNote(approval);
  // Said when a workflow found on this computer is in use, so the request is read with that in mind.
  const workflowNote = foundWorkflowNote(approval);
  // A connection's card is written here from a few plain facts: who set it up, what it runs, whether a yes is kept.
  const connection = connectionCardWords(approval);
  // Allowing for the chat or for the folder is offered only where it is safe; the rest is asked each time.
  const offered = approvalDecisions(approval);

  // What the disclosure opens. For a command it is the command, or its fuller form when there is one.
  const hidden =
    layout === "command"
      ? fullText.trim() && fullText.trim() !== detail
        ? fullText
        : approval.detail
      : fullText.trim() && fullText.trim() !== detail
        ? fullText
        : "";
  const files = useMemo(
    () => (approval.contentKind === "diff" && hidden ? parseUnifiedDiff(hidden).filter((file) => file.hunks.length > 0 || file.note) : []),
    [approval.contentKind, hidden],
  );
  const hasHidden = hidden.trim().length > 0;
  // A command always starts on show. Its title and purpose are written from the assistant's own
  // words, so they can't stand in for what would run, and "Always allow in this folder" keeps
  // this exact text. The person can still fold it away.
  const [open, setOpen] = useState(() => Boolean(warning) || layout === "command");
  // The short look above the disclosure: a memory or search, or a file write's summary line.
  // A connection's card says the rest in its own lines, so only what one call would send is shown here.
  const summary = connection
    ? connection.sends
    : layout === "command"
      ? ""
      : detail && !(layout === "detail" && open && hasHidden)
        ? approval.detail
        : "";

  const decide = (decision: ApprovalDecision) => {
    if (sending) return;
    setSending(decision);
    setProblem(null);
    onDecide(approval.id, decision).catch((error: unknown) => {
      setSending(null);
      setProblem(errorMessage(error, "That answer didn't go through. Try again."));
    });
  };

  const choice = (
    decision: ApprovalDecision,
    label: string,
    variant: "default" | "outline" | "ghost",
    hint?: string,
  ) => (
    <Button disabled={sending !== null} onClick={() => decide(decision)} size="sm" title={hint} variant={variant}>
      {sending === decision && <Spinner size="xs" />}
      {label}
    </Button>
  );

  return (
    <section
      aria-label={`Permission needed: ${title}`}
      className={cn("w-full max-w-[34rem] animate-rise rounded-xl border bg-card", warning && "border-warning/40")}
    >
      <header className="flex items-center gap-2 px-3.5 pt-3">
        <Icon
          aria-hidden="true"
          className={cn("size-3.5 shrink-0", warning ? "text-warning-foreground" : "text-primary")}
        />
        <h3 className="min-w-0 truncate font-medium text-[0.8125rem] text-foreground" title={title}>
          {title}
        </h3>
        <span className="ms-auto shrink-0 text-secondary-label text-xs">Needs your OK</span>
      </header>

      {purpose && (
        <p className="mx-3.5 mt-1 select-text text-pretty text-secondary-label text-xs leading-[1.125rem] [overflow-wrap:anywhere]">
          {purpose}
        </p>
      )}

      {warning && (
        <p
          className="mx-3.5 mt-2.5 flex items-start gap-2 rounded-lg border border-warning/32 bg-warning-surface px-2.5 py-2 text-[0.8125rem] text-warning-foreground leading-[1.4]"
          role="note"
        >
          <TriangleAlertIcon aria-hidden="true" className="mt-[0.125rem] size-3.5 shrink-0" />
          <span className="min-w-0 select-text text-pretty [overflow-wrap:anywhere]">
            <span className="sr-only">Take care: </span>
            {warning}
          </span>
        </p>
      )}

      {connection && (
        <div className="mx-3.5 mt-2 space-y-1 text-[0.8125rem] leading-[1.4]" role="note">
          <p className="select-text text-pretty text-foreground [overflow-wrap:anywhere]">{connection.about}</p>
          <p className="select-text text-pretty text-secondary-label">{connection.program}</p>
          <p className="select-text text-pretty text-secondary-label">{connection.kept}</p>
        </div>
      )}

      {workflowNote && (
        <p className="mx-3.5 mt-2 flex min-w-0 items-start gap-1.5 text-xs leading-[1.125rem]" role="note">
          <ListChecksIcon aria-hidden="true" className="mt-[0.1875rem] size-3 shrink-0 text-muted-foreground" />
          <span className="min-w-0 select-text text-pretty text-secondary-label [overflow-wrap:anywhere]">
            {workflowNote}
          </span>
        </p>
      )}

      {folder && (
        <p className="mx-3.5 mt-2 flex min-w-0 items-start gap-1.5 text-xs leading-[1.125rem]">
          <FolderIcon aria-hidden="true" className="mt-[0.1875rem] size-3 shrink-0 text-muted-foreground" />
          <span className="shrink-0 text-secondary-label">In</span>
          {/* Shown whole, wrapped if it must be: where the change lands is the point of asking. */}
          <span className="min-w-0 select-text font-mono text-[0.71875rem] text-foreground [overflow-wrap:anywhere]">
            {folder}
          </span>
        </p>
      )}

      {summary && (
        <pre
          className={cn(CODE_VIEW, "mt-2.5 max-h-40 whitespace-pre-wrap")}
          // Reachable by keyboard so a long line can be read to its end.
          tabIndex={0}
        >
          {summary}
        </pre>
      )}

      {hasHidden && open && (
        <div className="mt-2.5 animate-fade" id={fullId}>
          {files.length > 0 ? (
            <div aria-label={`The ${whole}`} className="scroll-quiet mx-3.5 max-h-[min(60vh,28rem)] overflow-auto" role="group">
              <DiffView files={files} />
            </div>
          ) : (
            <pre
              aria-label={`The ${whole}`}
              className={cn(
                CODE_VIEW,
                layout === "command" ? "max-h-40 whitespace-pre-wrap" : "max-h-[min(60vh,28rem)] whitespace-pre",
              )}
              tabIndex={0}
            >
              {hidden}
            </pre>
          )}
        </div>
      )}

      {hasHidden && (
        <button
          aria-controls={open ? fullId : undefined}
          aria-expanded={open}
          className="mx-3.5 mt-1.5 flex h-6 items-center gap-1 rounded-md px-1.5 font-medium text-muted-foreground text-xs outline-none transition-colors duration-150 hover:bg-foreground/7 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
          onClick={() => setOpen((value) => !value)}
          type="button"
        >
          <ChevronDownIcon
            aria-hidden="true"
            className={cn("size-3.5 transition-transform duration-150", open && "rotate-180")}
          />
          {open ? `Hide ${whole}` : `Show ${whole}`}
          {!open && (layout !== "command" || countLines(hidden) > 1) && (
            <span className="font-normal text-secondary-label tabular-nums">({lineCount(hidden)})</span>
          )}
        </button>
      )}

      <div className="flex flex-wrap items-center gap-1.5 px-3.5 pt-3 pb-3">
        {choice("allow", "Allow", warning ? "outline" : "default")}
        {offered.includes("allow_always")
          ? choice(
              "allow_always",
              "Always allow in this folder",
              "outline",
              "Cloudless won't ask again before running this exact command in this folder.",
            )
          : offered.includes("allow_session") && choice("allow_session", "Allow for this chat", "outline")}
        {choice("deny", "Don't allow", "ghost")}
        <p
          aria-live="polite"
          className={problem ? "ms-auto text-destructive-foreground text-xs" : "ms-auto text-secondary-label text-xs"}
        >
          {problem ?? (warning ? "You'll be asked every time." : note)}
        </p>
      </div>
    </section>
  );
}
