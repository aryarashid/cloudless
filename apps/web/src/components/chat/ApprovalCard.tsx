import type { ToolApprovalRequest } from "@cloudless/shared";
import { FilePenLineIcon, TerminalIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "~/components/ui/button";
import { Spinner } from "~/components/ui/spinner";
import type { ApprovalDecision } from "~/lib/chatStore";
import { errorMessage } from "~/lib/utils";

const RISK_NOTE: Record<ToolApprovalRequest["risk"], string> = {
  command: "This runs on your computer.",
  write: "This changes a file in your folder.",
};

/**
 * A tool is waiting for the person's say-so. The reply is paused until they answer, so the card
 * shows exactly what would run and nothing else.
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
  const Icon = approval.risk === "command" ? TerminalIcon : FilePenLineIcon;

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
      className="w-full max-w-[34rem] animate-rise rounded-xl border bg-card"
    >
      <header className="flex items-center gap-2 px-3.5 pt-3">
        <Icon aria-hidden="true" className="size-3.5 shrink-0 text-primary" />
        <h3 className="min-w-0 truncate font-medium text-[0.8125rem] text-foreground">{approval.label}</h3>
        <span className="ms-auto shrink-0 text-secondary-label text-xs">Needs your OK</span>
      </header>

      {approval.detail.trim() && (
        <pre
          className="scroll-quiet mx-3.5 mt-2.5 max-h-40 select-text overflow-auto whitespace-pre-wrap rounded-lg border bg-inset px-3 py-2 font-mono text-[0.75rem] text-foreground leading-[1.55] outline-none [overflow-wrap:anywhere] [cursor:auto] focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
          // Reachable by keyboard so a long command can be read to its end.
          tabIndex={0}
        >
          {approval.detail}
        </pre>
      )}

      <div className="flex flex-wrap items-center gap-1.5 px-3.5 pt-3 pb-3">
        {choice("allow", "Allow once", "default")}
        {choice("allow_session", "Allow for this chat", "outline")}
        {choice("deny", "Deny", "ghost")}
        <p
          aria-live="polite"
          className={problem ? "ms-auto text-destructive-foreground text-xs" : "ms-auto text-secondary-label text-xs"}
        >
          {problem ?? RISK_NOTE[approval.risk]}
        </p>
      </div>
    </section>
  );
}
