import type { ToolApprovalRequest } from "@cloudless/shared";
import {
  BookmarkIcon,
  ChevronDownIcon,
  FilePenLineIcon,
  FolderIcon,
  SearchIcon,
  TerminalIcon,
  TriangleAlertIcon,
  type LucideIcon,
} from "lucide-react";
import { useId, useState } from "react";

import { Button } from "~/components/ui/button";
import { Spinner } from "~/components/ui/spinner";
import { approvalDecisions, highRiskNote, type ApprovalDecision } from "~/lib/chatStore";
import { cn, errorMessage } from "~/lib/utils";

const RISK_NOTE: Record<ToolApprovalRequest["risk"], string> = {
  command: "This runs on your computer.",
  write: "This changes a file in your folder.",
};

/** How a request is shown: its mark, what the whole of it is called, and one plain line about it. */
interface ApprovalKind {
  Icon: LucideIcon;
  whole: string;
  note: string;
}

/** Requests that touch neither a file nor a command line, so they are described in their own words. */
const KIND_BY_TOOL: Record<string, ApprovalKind> = {
  remember: { Icon: BookmarkIcon, whole: "full note", note: "This changes what Cloudless remembers." },
  search_past_chats: { Icon: SearchIcon, whole: "full details", note: "This reads your earlier chats." },
  web_search: { Icon: SearchIcon, whole: "full query", note: "This sends a search query to the web." },
  web_fetch: { Icon: SearchIcon, whole: "full address", note: "This fetches a page from the web." },
};

function approvalKind(approval: ToolApprovalRequest): ApprovalKind {
  const known = Object.hasOwn(KIND_BY_TOOL, approval.toolName) ? KIND_BY_TOOL[approval.toolName] : undefined;
  if (known) return known;
  return approval.risk === "command"
    ? { Icon: TerminalIcon, whole: "full details", note: RISK_NOTE.command }
    : { Icon: FilePenLineIcon, whole: "full file", note: RISK_NOTE.write };
}

const CODE_VIEW =
  "scroll-quiet mx-3.5 select-text overflow-auto rounded-lg border bg-inset px-3 py-2 font-mono text-[0.75rem] text-foreground leading-[1.55] outline-none [overflow-wrap:anywhere] [cursor:auto] focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset";

/** "1 line" or "240 lines", for the button that opens the whole change. */
function lineCount(text: string): string {
  const lines = text.replace(/\n$/, "").split("\n").length;
  return `${lines.toLocaleString("en-US")} ${lines === 1 ? "line" : "lines"}`;
}

/**
 * A tool is waiting for the person's say-so. The reply is paused until they answer, so the card
 * shows exactly what would run and where: the folder it would touch, a short look at the change,
 * and the whole of it one click away.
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
  const { Icon, whole, note } = approvalKind(approval);
  const [showFull, setShowFull] = useState(false);
  const fullId = useId();
  const folder = approval.workspacePath?.trim();
  const full = approval.fullContent ?? "";
  // Nothing more to open when the short look already is the whole change.
  const hasFull = full.trim().length > 0 && full.trim() !== approval.detail.trim();
  // Something that could do lasting damage says so, and can only be allowed this one time.
  const warning = highRiskNote(approval);
  // Only writing a file can be allowed for the whole chat. Everything else is asked each time.
  const offered = approvalDecisions(approval);

  const decide = (decision: ApprovalDecision) => {
    if (sending) return;
    setSending(decision);
    setProblem(null);
    onDecide(approval.id, decision).catch((error: unknown) => {
      setSending(null);
      setProblem(errorMessage(error, "That answer didn't go through. Try again."));
    });
  };

  const choice = (decision: ApprovalDecision, label: string, variant: "default" | "outline" | "ghost") => (
    <Button disabled={sending !== null} onClick={() => decide(decision)} size="sm" variant={variant}>
      {sending === decision && <Spinner size="xs" />}
      {label}
    </Button>
  );

  return (
    <section
      aria-label={`Permission needed: ${approval.label}`}
      className={cn("w-full max-w-[34rem] animate-rise rounded-xl border bg-card", warning && "border-warning/40")}
    >
      <header className="flex items-center gap-2 px-3.5 pt-3">
        <Icon
          aria-hidden="true"
          className={cn("size-3.5 shrink-0", warning ? "text-warning-foreground" : "text-primary")}
        />
        <h3 className="min-w-0 truncate font-medium text-[0.8125rem] text-foreground">{approval.label}</h3>
        <span className="ms-auto shrink-0 text-secondary-label text-xs">Needs your OK</span>
      </header>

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

      {approval.detail.trim() && !(showFull && hasFull) && (
        <pre
          className={cn(CODE_VIEW, "mt-2.5 max-h-40 whitespace-pre-wrap")}
          // Reachable by keyboard so a long command can be read to its end.
          tabIndex={0}
        >
          {approval.detail}
        </pre>
      )}

      {hasFull && showFull && (
        <pre
          aria-label={`The ${whole}`}
          className={cn(CODE_VIEW, "mt-2.5 max-h-[min(60vh,28rem)] animate-fade whitespace-pre")}
          id={fullId}
          tabIndex={0}
        >
          {full}
        </pre>
      )}

      {hasFull && (
        <button
          aria-controls={showFull ? fullId : undefined}
          aria-expanded={showFull}
          className="mx-3.5 mt-1.5 flex h-6 items-center gap-1 rounded-md px-1.5 font-medium text-muted-foreground text-xs outline-none transition-colors duration-150 hover:bg-foreground/7 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
          onClick={() => setShowFull((open) => !open)}
          type="button"
        >
          <ChevronDownIcon
            aria-hidden="true"
            className={cn("size-3.5 transition-transform duration-150", showFull && "rotate-180")}
          />
          {showFull ? `Hide ${whole}` : `Show ${whole}`}
          {!showFull && <span className="font-normal text-secondary-label tabular-nums">({lineCount(full)})</span>}
        </button>
      )}

      <div className="flex flex-wrap items-center gap-1.5 px-3.5 pt-3 pb-3">
        {choice("allow", "Allow once", warning ? "outline" : "default")}
        {offered.includes("allow_session") && choice("allow_session", "Allow for this chat", "outline")}
        {choice("deny", "Deny", "ghost")}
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
