import type { PlanStep, RunCheck, RunFileChange, SubagentUpdate, WebSource } from "@cloudless/shared";
import {
  AlertCircleIcon,
  BookmarkIcon,
  CheckIcon,
  ChevronRightIcon,
  CircleIcon,
  FoldVerticalIcon,
  GlobeIcon,
  MinusIcon,
} from "lucide-react";
import { use, useEffect, useRef, useState } from "react";

import { Button } from "~/components/ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "~/components/ui/collapsible";
import { Spinner } from "~/components/ui/spinner";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import type { ContextCompaction, MemoryEvent, RunUndoResult } from "~/lib/chatStore";
import { ConfirmLinksContext, replyLinkHandlers } from "~/lib/externalLinks";
import { memorySnippet } from "~/lib/memory";
import { ROLE_LABEL } from "~/lib/models";
import {
  type ActivityStep,
  changedFileCount,
  checkLine,
  checkPassed,
  CONTINUE_PROMPT,
  failedLine,
  formatElapsed,
  interruptedLine,
  isWorkflowLine,
  KEEP_GOING_PROMPT,
  liveToolText,
  pausedLine,
  stepNote,
  toolSummary,
  undoReport,
  workflowNotUsed,
} from "~/lib/runActivity";
import { showError, showToast } from "~/lib/toast";
import { cn, errorMessage, isDesktop } from "~/lib/utils";

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

// ─────────────────────────────────── Steps ───────────────────────────────────

/** A step as the line needs it: live (with a status) or saved (with `ok`). */
export type StepItem = ActivityStep & { id: string; summary?: string; elapsedMs?: number };

/** Long commands show their time from this point on. */
const ELAPSED_FROM_MS = 3000;

function stepState(step: StepItem, live: boolean): "running" | "done" | "error" {
  if (step.status === "error" || step.ok === false) return "error";
  if (step.status === "running" || (step.status === undefined && step.ok === undefined)) return live ? "running" : "done";
  return "done";
}

/**
 * What a reply did, in one line that updates in place: the step under way while it works ("Reading
 * app.ts"), a short summary once it is done ("Read 6 files, ran 2 commands"). Opens into every step.
 * Saved steps read the same after a reload as live ones did.
 */
export function ActivityLine({
  steps,
  total,
  live = false,
}: {
  steps: readonly StepItem[];
  /** Every step the reply took, when the record lists only the newest. */
  total?: number;
  /** The reply is still being written. */
  live?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const running = live ? steps.findLast((step) => stepState(step, true) === "running") : undefined;
  const text = running ? liveToolText(running) : toolSummary(steps, total);
  if (!text) return null;
  const elapsed =
    running && typeof running.elapsedMs === "number" && running.elapsedMs >= ELAPSED_FROM_MS
      ? formatElapsed(running.elapsedMs)
      : null;

  return (
    <Collapsible className="mb-3" onOpenChange={(next) => setOpen(next)} open={open}>
      <CollapsibleTrigger className="group/steps -ms-1.5 flex h-7 max-w-full items-center gap-1 rounded-md ps-1 pe-2 text-muted-foreground text-sm outline-none transition-colors duration-150 hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring data-[panel-open]:text-foreground">
        <ChevronRightIcon
          aria-hidden="true"
          className="size-3.5 shrink-0 transition-transform duration-200 ease-snap group-data-[panel-open]/steps:rotate-90"
        />
        {running && <Spinner className="me-0.5 shrink-0 text-muted-foreground" size="xs" />}
        <span className="min-w-0 truncate">{text}</span>
        {elapsed && (
          <span className="ms-1 shrink-0 font-mono text-[11px] text-secondary-label tabular-nums">{elapsed}</span>
        )}
      </CollapsibleTrigger>
      <CollapsiblePanel>
        {/* Drawn only while open, so a long run never builds a hidden list. */}
        {open && (
          <ol aria-label="Steps" className="ms-[0.3125rem] mt-1 flex flex-col gap-1 border-s ps-3.5 pt-0.5 pb-1">
            {steps.map((step) => {
              const state = stepState(step, live);
              const note = stepNote(step);
              const stepText = liveToolText(step);
              // A workflow that was not used is neither done nor failed. Its reason is the whole
              // point of the line, so it wraps where another step would be cut short.
              const notUsed = workflowNotUsed(step);
              return (
                <li
                  className={cn("flex min-w-0 gap-2 text-xs leading-5", notUsed ? "items-start" : "items-center")}
                  key={step.id}
                >
                  {notUsed ? (
                    <MinusIcon aria-label="Not used" className="mt-[0.1875rem] size-3.5 shrink-0 text-muted-foreground" />
                  ) : state === "running" ? (
                    <Spinner className="shrink-0 text-muted-foreground" size="xs" />
                  ) : state === "error" ? (
                    <AlertCircleIcon aria-label="Didn't work" className="size-3.5 shrink-0 text-warning-foreground" />
                  ) : (
                    <CheckIcon aria-label="Done" className="size-3.5 shrink-0 text-success-foreground" strokeWidth={2.25} />
                  )}
                  <span
                    className={cn("min-w-0 text-foreground/85", notUsed ? "[overflow-wrap:anywhere]" : "shrink truncate")}
                    // A workflow's line never shows the step's own detail, which is not written for the screen.
                    title={isWorkflowLine(step) ? stepText : step.detail}
                  >
                    {stepText}
                  </span>
                  {note && (
                    <span className="min-w-0 flex-1 truncate text-secondary-label" title={note}>
                      {note}
                    </span>
                  )}
                </li>
              );
            })}
          </ol>
        )}
      </CollapsiblePanel>
    </Collapsible>
  );
}

// ─────────────────────────────────── Receipt ───────────────────────────────────

const receiptAction =
  "rounded-sm text-muted-foreground underline decoration-border underline-offset-[3px] outline-none transition-colors duration-150 hover:text-foreground hover:decoration-foreground/40 focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-60";

/**
 * A short receipt under a finished reply that changed files or ran a check: how many files, how the
 * last check went, and a way to undo the changes while that is still possible.
 */
export function RunReceipt({
  files,
  lastCheck,
  undone = false,
  onOpenChanges,
  onUndo,
}: {
  files: readonly RunFileChange[];
  lastCheck: RunCheck | null;
  /** The changes were already taken back. */
  undone?: boolean;
  /** Shows the changes in the side panel. */
  onOpenChanges?: () => void;
  /** Takes the changes back. Offered only while the reply holds undo handles. */
  onUndo?: () => Promise<RunUndoResult>;
}) {
  const [undoing, setUndoing] = useState(false);
  const [report, setReport] = useState<string | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    // Set on every mount: in development React mounts, unmounts and mounts again.
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const count = changedFileCount(files);
  if (count === 0 && !lastCheck) return null;
  const canUndo = Boolean(onUndo) && !undone && !report && files.some((file) => file.undoToken);

  const undo = () => {
    if (!onUndo || undoing) return;
    setUndoing(true);
    onUndo()
      .then((result) => {
        const said = undoReport(result);
        if (said.tone === "error") showError(said.text);
        else if (mounted.current) setReport(said.text);
        else showToast(said.text, said.tone === "success" ? "success" : "neutral");
      })
      .catch((error: unknown) => showError(errorMessage(error, "Those changes couldn't be undone. Try again.")))
      .finally(() => {
        if (mounted.current) setUndoing(false);
      });
  };

  const changed = `${plural(count, "file")} changed`;
  return (
    <div className="mt-3 flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1 text-secondary-label text-xs leading-5">
      {count > 0 &&
        (onOpenChanges ? (
          <button className={receiptAction} onClick={onOpenChanges} type="button">
            {changed}
          </button>
        ) : (
          <span>{changed}</span>
        ))}
      {lastCheck && (
        <span className="inline-flex min-w-0 items-center gap-1.5" title={lastCheck.command}>
          <span
            aria-hidden="true"
            className={cn(
              "size-1.5 shrink-0 rounded-full",
              checkPassed(lastCheck) ? "bg-success-foreground" : "bg-warning-foreground",
            )}
          />
          {checkLine(lastCheck)}
        </span>
      )}
      {canUndo && (
        <button className={cn(receiptAction, "inline-flex items-center gap-1")} disabled={undoing} onClick={undo} type="button">
          {undoing && <Spinner size="xs" />}
          Undo these changes
        </button>
      )}
      {report && <span role="status">{report}</span>}
    </div>
  );
}

// ──────────────────────────────── Paused or stopped ────────────────────────────────

/**
 * One line for a turn that stopped before it was done: paused at its step budget, or cut off when
 * the app or window closed. The button carries on from where it stopped. A picture that was cut off
 * is never carried on in words: it offers to paint again, or nothing. A turn that failed with
 * nothing saved has nothing to carry on from: it says why, and offers to ask again.
 */
export function RunStatusLine({
  status,
  steps,
  onAction,
  image = false,
  onRetryImage,
  reason,
  onRetry,
  disabled = false,
}: {
  status: "paused" | "interrupted" | "failed";
  /** Steps taken so far. */
  steps: number;
  /** Sends the message that carries on. Absent where carrying on is not offered. */
  onAction?: (prompt: string) => void;
  /** The turn was a picture request. */
  image?: boolean;
  /** Asks for the same picture again. Absent where that is not offered. */
  onRetryImage?: () => void;
  /** Why a failed turn failed, when a reason was saved. */
  reason?: string | null;
  /** Asks a failed turn's question again. Absent where that is not offered. */
  onRetry?: () => void;
  disabled?: boolean;
}) {
  if (status === "failed") {
    return (
      <div className="mt-3 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5 text-muted-foreground text-sm">
        {/* The reason is the server's sentence, so it can be long, and it can be selected to copy. */}
        <span className="min-w-0 select-text text-pretty [overflow-wrap:anywhere]">{failedLine(false, reason)}</span>
        {onRetry && (
          <Button disabled={disabled} onClick={onRetry} size="sm" variant="outline">
            Try again
          </Button>
        )}
      </div>
    );
  }
  const paused = status === "paused";
  if (image && !paused) {
    return (
      <div className="mt-3 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5 text-muted-foreground text-sm">
        <span>{interruptedLine(isDesktop)}</span>
        {onRetryImage && (
          <Button disabled={disabled} onClick={onRetryImage} size="sm" variant="outline">
            Try again
          </Button>
        )}
      </div>
    );
  }
  return (
    <div className="mt-3 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5 text-muted-foreground text-sm">
      <span>{paused ? pausedLine(steps) : interruptedLine(isDesktop)}</span>
      {onAction && (
        <Button
          disabled={disabled}
          onClick={() => onAction(paused ? KEEP_GOING_PROMPT : CONTINUE_PROMPT)}
          size="sm"
          variant="outline"
        >
          {paused ? "Keep going" : "Continue"}
        </Button>
      )}
    </div>
  );
}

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

// ─────────────────────────────────── Plan ───────────────────────────────────

const STEP_STATUS_LABEL: Record<PlanStep["status"], string> = {
  done: "Done",
  in_progress: "In progress",
  pending: "Not started",
  skipped: "Skipped",
};

function StepMark({ status, live }: { status: PlanStep["status"]; live: boolean }) {
  if (status === "done") {
    return <CheckIcon aria-hidden="true" className="size-3.5 shrink-0 text-success-foreground" strokeWidth={2.25} />;
  }
  if (status === "skipped") return <MinusIcon aria-hidden="true" className="size-3.5 shrink-0 text-secondary-label" />;
  // A step still under way when the reply ended is not left spinning.
  if (status === "in_progress" && live) return <Spinner className="shrink-0 text-primary" size="xs" />;
  return (
    <span aria-hidden="true" className="flex size-3.5 shrink-0 items-center justify-center">
      <CircleIcon className="size-[0.6875rem] text-secondary-label/70" strokeWidth={2} />
    </span>
  );
}

/**
 * The steps a reply set out for itself. One quiet line that says how far along it is, opening
 * into a checklist that ticks off as the work is done.
 */
export function PlanChecklist({
  steps,
  live = false,
}: {
  steps: readonly PlanStep[];
  /** The reply is still being written, so steps may still be under way. */
  live?: boolean;
}) {
  // Open while the work is going on and closed once it is over, until the person decides otherwise.
  const [choice, setChoice] = useState<boolean | null>(null);
  const open = choice ?? live;
  const done = steps.filter((step) => step.status === "done").length;
  const skipped = steps.filter((step) => step.status === "skipped").length;
  const counted = steps.length - skipped;
  const current = live ? steps.find((step) => step.status === "in_progress") : undefined;

  let label = `${done} of ${plural(counted, "step")} done`;
  if (counted === 0) label = plural(steps.length, "step");
  else if (done === counted) label = counted === 1 ? "Finished 1 step" : `Finished all ${counted} steps`;

  return (
    <Collapsible className="mb-3" onOpenChange={(next) => setChoice(next)} open={open}>
      <CollapsibleTrigger className="group/plan -ms-1.5 flex h-7 max-w-full items-center gap-1 rounded-md ps-1 pe-2 text-muted-foreground text-sm outline-none transition-colors duration-150 hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring data-[panel-open]:text-foreground">
        <ChevronRightIcon
          aria-hidden="true"
          className="size-3.5 shrink-0 transition-transform duration-200 ease-snap group-data-[panel-open]/plan:rotate-90"
        />
        <span className="shrink-0 tabular-nums">{label}</span>
        {/* While closed, the step in hand is named beside the count. Open, the list says it. */}
        {current && (
          <span className="ms-1 min-w-0 truncate text-secondary-label group-data-[panel-open]/plan:hidden">
            {current.label}
          </span>
        )}
      </CollapsibleTrigger>
      <CollapsiblePanel>
        <ol aria-label="Plan" className="ms-[0.3125rem] mt-1 flex flex-col gap-1 border-s ps-3.5 pt-0.5 pb-1">
          {steps.map((step) => {
            const active = step.status === "in_progress" && live;
            return (
              <li className="flex min-w-0 items-start gap-2 text-[0.8125rem] leading-5" key={step.id}>
                <span className="flex h-5 items-center">
                  <StepMark live={live} status={step.status} />
                </span>
                <span
                  className={cn(
                    "min-w-0 select-text text-pretty [overflow-wrap:anywhere]",
                    active
                      ? "text-foreground"
                      : step.status === "skipped"
                        ? "text-secondary-label line-through decoration-secondary-label/50"
                        : step.status === "done"
                          ? "text-muted-foreground"
                          : "text-foreground/80",
                  )}
                >
                  {step.label}
                  <span className="sr-only">
                    {" "}
                    ({step.status === "in_progress" && !live ? "Not finished" : STEP_STATUS_LABEL[step.status]})
                  </span>
                </span>
              </li>
            );
          })}
        </ol>
      </CollapsiblePanel>
    </Collapsible>
  );
}

// ─────────────────────────────────── Memory ───────────────────────────────────

const MEMORY_VERB: Record<MemoryEvent["action"], string> = {
  add: "Remembered",
  patch: "Updated memory",
  remove: "Forgot",
};

function MemoryChip({ event, onUndo }: { event: MemoryEvent; onUndo?: (event: MemoryEvent) => Promise<void> }) {
  const [undoing, setUndoing] = useState(false);
  const snippet = memorySnippet(event.entry.content);
  // A change to an entry can only be put back when what it said before is known, and only while
  // the entry is still as this change left it.
  const canUndo =
    Boolean(onUndo) && !event.conflict && (event.action !== "patch" || typeof event.previousContent === "string");

  const undo = () => {
    if (!onUndo || undoing) return;
    setUndoing(true);
    onUndo(event)
      .catch((error: unknown) => showError(errorMessage(error, "That couldn't be undone. Try again.")))
      .finally(() => setUndoing(false));
  };

  return (
    <li
      className={cn(
        "flex h-6 max-w-full animate-fade items-center gap-1.5 rounded-full border ps-2 text-[11px] text-secondary-label leading-none",
        event.undone || !canUndo ? "pe-2" : "pe-0.5",
      )}
    >
      <BookmarkIcon aria-hidden="true" className="size-3 shrink-0" />
      {event.undone ? (
        <span>
          Undone
          <span className="sr-only">: {snippet}</span>
        </span>
      ) : (
        <>
          <span className="min-w-0 truncate" title={event.entry.content}>
            {MEMORY_VERB[event.action]}: <span className="text-muted-foreground">{snippet}</span>
          </span>
          {canUndo && (
            <button
              aria-label={`Undo: ${MEMORY_VERB[event.action].toLowerCase()} ${snippet}`}
              className="flex h-5 shrink-0 items-center gap-1 rounded-full px-1.5 font-medium text-muted-foreground outline-none transition-colors duration-150 hover:bg-foreground/7 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none"
              disabled={undoing}
              onClick={undo}
              type="button"
            >
              {undoing && <Spinner size="xs" />}
              Undo
            </button>
          )}
          {event.conflict && (
            <span
              className="shrink-0 text-muted-foreground"
              title="This memory was changed after this reply, so it was left as it is."
            >
              Already changed
            </span>
          )}
        </>
      )}
    </li>
  );
}

/** What a reply chose to remember, as small notes under it. Each can be taken back with one click. */
export function MemoryChips({
  events,
  onUndo,
  label = "Memory",
  className,
}: {
  events: readonly MemoryEvent[];
  /** What the list is called for someone who cannot see where it sits. */
  label?: string;
  /** Takes one change back. Resolves once it has landed. */
  onUndo?: (event: MemoryEvent) => Promise<void>;
  className?: string;
}) {
  return (
    <ul aria-label={label} className={cn("flex flex-wrap items-center gap-1.5", className)}>
      {events.map((event) => (
        // Each change has its own name, so a chip keeps its state when the list around it changes.
        <MemoryChip event={event} key={event.eventId} onUndo={onUndo} />
      ))}
    </ul>
  );
}

/** Web sources consulted for a reply, shown as quiet clickable chips that open in the person's browser. */
export function SourcesRow({
  sources,
  className,
}: {
  sources: readonly WebSource[];
  className?: string;
}) {
  const confirmFirst = use(ConfirmLinksContext);
  if (sources.length === 0) return null;

  return (
    <div className={cn("mt-3 flex flex-wrap items-center gap-1.5", className)}>
      <span className="me-0.5 text-[11px] font-medium text-secondary-label">Sources</span>
      <ul aria-label="Sources" className="flex flex-wrap items-center gap-1.5">
        {sources.map((source) => {
          const tooltip = source.publishedAt
            ? `${source.title} (${source.publishedAt}) - ${source.url}`
            : `${source.title} - ${source.url}`;
          return (
            <li className="min-w-0 max-w-full" key={source.url}>
              <a
                className="flex h-6 max-w-52 items-center gap-1.5 rounded-full border px-2 text-[11px] text-secondary-label leading-none outline-none transition-colors duration-150 hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                href={source.url}
                {...replyLinkHandlers(source.url, true, confirmFirst)}
                rel="noreferrer noopener"
                target="_blank"
                title={tooltip}
              >
                <GlobeIcon aria-hidden="true" className="size-3 shrink-0 opacity-75" />
                <span className="min-w-0 truncate">{source.domain}</span>
              </a>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
