import type { SubagentUpdate } from "@cloudless/shared";
import { AlertCircleIcon, CheckIcon, ChevronRightIcon, FoldVerticalIcon } from "lucide-react";
import { useState } from "react";

import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "~/components/ui/collapsible";
import { Spinner } from "~/components/ui/spinner";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import type { ContextCompaction } from "~/lib/chatStore";
import { ROLE_LABEL } from "~/lib/models";

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

function seconds(milliseconds: number): string {
  const total = Math.max(1, Math.round(milliseconds / 1000));
  return total < 60 ? `${total}s` : `${Math.floor(total / 60)}m ${total % 60}s`;
}

/**
 * The helpers a reply handed work to. One quiet line that opens into a short timeline: who did
 * what, on which model, and how it ended.
 */
export function SubagentCard({
  subagents,
  live = false,
}: {
  subagents: readonly SubagentUpdate[];
  /** The reply is still being written, so helpers may still be working. */
  live?: boolean;
}) {
  // Open while helpers work and closed once they finish, until the person decides otherwise.
  const [choice, setChoice] = useState<boolean | null>(null);
  const running = live ? subagents.filter((entry) => entry.status === "running").length : 0;
  const failed = subagents.filter((entry) => entry.status === "error").length;
  const open = choice ?? running > 0;

  let label = `Worked with ${plural(subagents.length, "helper")}`;
  if (running > 0) label = `Working with ${plural(subagents.length, "helper")}`;
  else if (failed > 0) label += failed === subagents.length ? ", none finished" : `, ${failed} didn't finish`;

  return (
    <Collapsible className="mb-3" onOpenChange={(next) => setChoice(next)} open={open}>
      <CollapsibleTrigger className="group/helpers -ms-1.5 flex h-7 items-center gap-1 rounded-md ps-1 pe-2 text-muted-foreground text-sm outline-none transition-colors duration-150 hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring data-[panel-open]:text-foreground">
        <ChevronRightIcon
          aria-hidden="true"
          className="size-3.5 transition-transform duration-200 ease-snap group-data-[panel-open]/helpers:rotate-90"
        />
        <span className={running > 0 ? "animate-pulse" : undefined}>{label}</span>
      </CollapsibleTrigger>
      <CollapsiblePanel>
        <ol className="ms-[0.3125rem] mt-1 flex flex-col gap-1.5 border-s ps-3.5 pt-0.5 pb-1">
          {subagents.map((helper) => {
            const note = helper.summary?.trim() || helper.task.trim();
            return (
              <li className="flex min-w-0 items-center gap-2 text-xs leading-5" key={helper.id}>
                {helper.status === "running" && live ? (
                  <Spinner className="shrink-0 text-muted-foreground" size="xs" />
                ) : helper.status === "error" ? (
                  <AlertCircleIcon aria-label="Didn't finish" className="size-3.5 shrink-0 text-warning-foreground" />
                ) : (
                  <CheckIcon aria-label="Finished" className="size-3.5 shrink-0 text-success-foreground" strokeWidth={2.25} />
                )}
                <span className="shrink-0 font-medium text-foreground/85">{helper.role}</span>
                <span
                  className="shrink-0 rounded-full border px-1.5 font-medium text-[10.5px] text-secondary-label leading-4"
                  title={helper.modelName}
                >
                  {ROLE_LABEL[helper.tier] ?? helper.modelName}
                </span>
                {note && (
                  <span className="min-w-0 flex-1 truncate text-secondary-label" title={note}>
                    {note}
                  </span>
                )}
                {typeof helper.durationMs === "number" && helper.durationMs > 0 && (
                  <span className="ms-auto shrink-0 ps-1 font-mono text-[11px] text-secondary-label tabular-nums">
                    {seconds(helper.durationMs)}
                  </span>
                )}
              </li>
            );
          })}
        </ol>
      </CollapsiblePanel>
    </Collapsible>
  );
}

/** A small note that older messages were condensed to keep the conversation within reach. */
export function CompactionPill({ compaction }: { compaction: ContextCompaction }) {
  const preview = compaction.summaryPreview.trim();
  return (
    <Tooltip>
      <TooltipTrigger
        render={<span tabIndex={0} />}
        className="mb-3 inline-flex h-6 w-fit animate-fade cursor-default items-center gap-1.5 rounded-full border px-2 text-[11px] text-secondary-label leading-none outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <FoldVerticalIcon aria-hidden="true" className="size-3" />
        Summarized {plural(compaction.summarizedMessages, "earlier message")}
      </TooltipTrigger>
      <TooltipPopup className="max-w-72 text-pretty" side="top">
        {preview
          ? preview.length > 220
            ? `${preview.slice(0, 220).trimEnd()}…`
            : preview
          : "Older messages were condensed so the whole conversation still fits."}
      </TooltipPopup>
    </Tooltip>
  );
}
