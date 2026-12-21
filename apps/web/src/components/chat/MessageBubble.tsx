import { documentReport, matchingText } from "~/lib/documentEvidence";
import { saveFile } from "~/lib/download";
import { LIBRARY_MIME } from "@cloudless/shared";
import type { ChatAttachment, ChatMessage } from "@cloudless/shared";
import {
  CheckIcon,
  ChevronRightIcon,
  ChevronUpIcon,
  CopyIcon,
  FileTextIcon,
  ImageIcon,
  PencilIcon,
  RotateCwIcon,
} from "lucide-react";
import { memo, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";

import { SunriseMark } from "~/components/brand/SunriseMark";
import { Button } from "~/components/ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "~/components/ui/collapsible";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
  DialogTrigger,
} from "~/components/ui/dialog";
import { IconButton } from "~/components/ui/icon-button";
import { Kbd } from "~/components/ui/kbd";
import { attachmentPictureSrc, formatFileSize } from "~/lib/attachments";
import type { ApprovalDecision, MemoryEvent, RunUndoResult, StreamState, TurnNotes } from "~/lib/chatStore";
import { useElapsedSeconds } from "~/lib/hooks";
import { waitingOnModelText } from "~/lib/models";
import { collectSources, failedLine, stepTotal } from "~/lib/runActivity";
import { showError } from "~/lib/toast";
import { cn, copyText, isMac } from "~/lib/utils";

import { ApprovalCard } from "./ApprovalCard";
import { ImageCard, ImagePlaceholder } from "./GeneratedImages";
import { MarkdownRenderer, PassageContext } from "./MarkdownRenderer";
import {
  ActivityLine,
  CompactionPill,
  MemoryChips,
  PlanChecklist,
  RunReceipt,
  RunStatusLine,
  SourcesRow,
  SubagentCard,
} from "./TurnActivity";

// ─────────────────────────────────── Helpers ───────────────────────────────────

function formatDuration(milliseconds: number): string {
  const seconds = Math.max(1, Math.round(milliseconds / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest > 0 ? `${minutes}m ${rest}s` : `${minutes}m`;
}

function CopyAction({ text, label = "Copy" }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);

  return (
    <IconButton
      label={copied ? "Copied" : label}
      onClick={() => {
        void copyText(text).then((ok) => {
          if (!ok) {
            showError("Couldn't copy. Select the text and copy it manually.");
            return;
          }
          setCopied(true);
          window.clearTimeout(timer.current);
          timer.current = window.setTimeout(() => setCopied(false), 1600);
        });
      }}
      size="icon-xs"
      variant="ghost-muted"
    >
      {copied ? <CheckIcon className="text-success-foreground" strokeWidth={2.5} /> : <CopyIcon />}
    </IconButton>
  );
}

// ────────────────────────────────── Reasoning ──────────────────────────────────

function ReasoningBlock({
  reasoning,
  durationMs,
  live = false,
  startedAt = null,
}: {
  reasoning: string;
  durationMs: number | null;
  /** The model is thinking right now. */
  live?: boolean;
  startedAt?: number | null;
}) {
  // Open while thinking and closed once the answer starts, until the person decides otherwise.
  const [choice, setChoice] = useState<boolean | null>(null);
  const open = choice ?? live;
  const elapsed = useElapsedSeconds(startedAt, live);
  const scroller = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);

  // While thinking, the newest lines stay in view inside the inset.
  useEffect(() => {
    const element = scroller.current;
    if (live && element) element.scrollTop = element.scrollHeight;
  }, [live, reasoning]);

  let label = "Thought it through";
  if (live) label = elapsed >= 2 ? `Thinking for ${formatDuration(elapsed * 1000)}` : "Thinking";
  else if (durationMs !== null && durationMs > 0) label = `Thought for ${formatDuration(durationMs)}`;

  return (
    <Collapsible className="mb-3" onOpenChange={(next) => setChoice(next)} open={open}>
      <CollapsibleTrigger
        ref={trigger}
        className="group/think -ms-1.5 flex h-7 items-center gap-1 rounded-md ps-1 pe-2 text-muted-foreground text-sm outline-none transition-colors duration-150 hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring data-[panel-open]:text-foreground"
      >
        <ChevronRightIcon
          aria-hidden="true"
          className="size-3.5 transition-transform duration-200 ease-snap group-data-[panel-open]/think:rotate-90"
        />
        <span className={cn("tabular-nums", live && "animate-pulse")}>{label}</span>
      </CollapsibleTrigger>
      <CollapsiblePanel>
        {/* A tinted inset with its own scrolling, so long thinking never pushes the question away. */}
        <div className="mt-1.5 overflow-hidden rounded-xl border bg-inset">
          <div
            className="scroll-quiet max-h-72 select-text overflow-y-auto whitespace-pre-wrap px-3.5 py-3 text-[0.8125rem] text-muted-foreground leading-[1.6] outline-none [overflow-wrap:anywhere] [cursor:auto] focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
            ref={scroller}
            // Reachable by keyboard so the text can be scrolled without a mouse.
            tabIndex={0}
          >
            {reasoning.trim()}
          </div>
          {!live && (
            <div className="flex justify-end border-t px-1.5 py-1">
              <button
                className="flex h-6 items-center gap-1 rounded-md px-1.5 text-muted-foreground text-xs outline-none transition-colors duration-150 hover:bg-foreground/6 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                onClick={() => {
                  // Hide leaves with the panel, so focus goes back to the toggle that reopens it.
                  trigger.current?.focus({ preventScroll: true });
                  setChoice(false);
                }}
                type="button"
              >
                <ChevronUpIcon aria-hidden="true" className="size-3.5" />
                Hide
              </button>
            </div>
          )}
        </div>
      </CollapsiblePanel>
    </Collapsible>
  );
}

// ──────────────────────────────── User message ────────────────────────────────

function EvidenceText({ file, answer }: { file: ChatAttachment; answer: string }) {
  return matchingText(file.content, answer).map(({ text, match }, i) =>
    match ? <mark key={i} className="rounded-sm bg-amber-300/40 text-inherit">{text}</mark> : text);
}

function CompareEvidence({ files, answer }: { files: ChatAttachment[]; answer: string }) {
  return <Dialog>
    <DialogTrigger className="text-xs font-medium text-primary hover:underline">Compare sources</DialogTrigger>
    <DialogPopup className="max-w-4xl">
      <DialogHeader>
        <DialogTitle>Compare sources</DialogTitle>
        <DialogDescription>Highlighted words also appear in the answer. Check each claim against the saved text.</DialogDescription>
      </DialogHeader>
      <DialogPanel className="space-y-4">
        <p className="whitespace-pre-wrap break-words text-sm">{answer}</p>
        <div className="grid gap-3 sm:grid-cols-2">
          {files.map((file, i) => <section key={i} className="min-w-0 rounded-xl border p-4">
            <h3 className="mb-2 break-all text-xs font-medium text-primary">{file.name}</h3>
            <p className="whitespace-pre-wrap break-words text-sm leading-relaxed"><EvidenceText file={file} answer={answer} /></p>
          </section>)}
        </div>
        <Button variant="outline" size="sm" onClick={() => saveFile("Cloudless-comparison.txt", documentReport(answer, files))}>Export report</Button>
      </DialogPanel>
    </DialogPopup>
  </Dialog>;
}

function FilePill({ file, citation, answer }: { file: ChatAttachment; citation?: string; answer?: string }) {
  const text = useRef<HTMLPreElement>(null);
  const Icon = file.kind === "image" ? ImageIcon : FileTextIcon;
  const pill = "flex min-h-8 max-w-full items-center gap-1.5 rounded-lg border bg-card px-2 text-xs";
  const label = (
    <>
      <Icon aria-hidden="true" className="size-3.5 shrink-0 text-primary" />
      <span className="min-w-0 max-w-48 truncate font-medium text-foreground" title={file.name}>
        {file.name}
      </span>
      <span className="shrink-0 text-secondary-label tabular-nums">{formatFileSize(file.size)}</span>
    </>
  );
  if (file.kind === "image" || !file.content) return <span className={pill}>{label}</span>;
  return (
    <Dialog>
      <DialogTrigger
        aria-label={`View text of ${file.name}`}
        className={citation ? "text-primary underline underline-offset-2" : cn(pill, "hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring")}
      >
        {citation ?? label}
        {!citation && <ChevronRightIcon aria-hidden="true" className="size-3.5 shrink-0 text-secondary-label" />}
      </DialogTrigger>
      <DialogPopup className="max-w-2xl" initialFocus={text}>
        <DialogHeader className="pe-14">
          <DialogTitle className="line-clamp-2 [overflow-wrap:anywhere]" title={file.name}>{file.name}</DialogTitle>
          <div className="flex items-center gap-2">
            <DialogDescription>
              {answer ? "Saved excerpt. Highlights show words shared with the answer." : file.kind === "document" ? "Text extracted from this document" : "Text attached to this message"}
            </DialogDescription>
            <CopyAction label="Copy attachment text" text={file.content} />
          </div>
        </DialogHeader>
        <pre
          aria-label="Attachment text"
          className="mx-6 mb-6 max-h-[60dvh] min-h-0 select-text overflow-auto rounded-xl border bg-muted/50 p-4 font-mono text-sm leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere] focus-visible:ring-2 focus-visible:ring-ring"
          ref={text}
          role="region"
          tabIndex={0}
        >
          {answer ? <EvidenceText file={file} answer={answer} /> : file.content}
        </pre>
      </DialogPopup>
    </Dialog>
  );
}

function AttachmentPills({ files }: { files: readonly ChatAttachment[] }) {
  // A picture is shown as itself: from its own pixels when it was just sent, or from the copy this
  // app kept when the conversation is opened again. One with neither is listed by name instead.
  const [lost, setLost] = useState<readonly string[]>([]);
  const shown = files.map((file) => {
    const src = attachmentPictureSrc(file);
    return src && !lost.includes(src) ? src : null;
  });
  const pictures = files.flatMap((file, index) => (shown[index] ? [{ file, src: shown[index] }] : []));
  const rest = files.filter((_file, index) => !shown[index]);
  return (
    <>
      {pictures.length > 0 && (
        <ul
          aria-label="Attached pictures"
          className="mb-1.5 flex max-w-[min(85%,36rem)] flex-wrap justify-end gap-1.5"
        >
          {pictures.map(({ file, src }, index) => (
            <li className="min-w-0" key={`${index}:${file.name}`}>
              <img
                alt={file.name}
                className={cn(
                  "block max-w-full rounded-xl border bg-card object-cover",
                  pictures.length === 1 ? "max-h-56" : "h-28 max-w-44",
                )}
                decoding="async"
                draggable={false}
                // A kept copy can have been cleared away since. The file is then listed by name.
                onError={() => setLost((current) => (current.includes(src) ? current : [...current, src]))}
                src={src}
                title={file.name}
              />
            </li>
          ))}
        </ul>
      )}
      {rest.length > 0 && (
        <ul aria-label="Attached files" className="mb-1.5 flex max-w-[min(85%,36rem)] flex-wrap justify-end gap-1.5">
          {rest.map((file, index) => (
            <li className="min-w-0 max-w-full" key={`${index}:${file.name}`}>
              <FilePill file={file} />
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

const EDIT_MAX_HEIGHT = 320;

/** The question, opened for rewriting in place. */
function MessageEditor({
  initial,
  canBeEmpty,
  onSave,
  onCancel,
}: {
  initial: string;
  /** Attached files alone are enough to send. */
  canBeEmpty: boolean;
  onSave: (text: string) => void;
  onCancel: () => void;
}) {
  const [value, setValue] = useState(initial);
  const field = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const element = field.current;
    if (!element) return;
    element.focus();
    element.setSelectionRange(element.value.length, element.value.length);
  }, []);

  useLayoutEffect(() => {
    const element = field.current;
    if (!element) return;
    element.style.height = "auto";
    element.style.height = `${Math.min(element.scrollHeight, EDIT_MAX_HEIGHT)}px`;
    element.style.overflowY = element.scrollHeight > EDIT_MAX_HEIGHT ? "auto" : "hidden";
  }, [value]);

  const text = value.trim();
  const canSave = text.length > 0 || canBeEmpty;
  const save = () => {
    if (canSave) onSave(text);
  };

  return (
    <div className="w-full max-w-[36rem] animate-fade rounded-[1.25rem] border border-input bg-card shadow-elevated transition-[border-color,box-shadow] duration-150 focus-within:border-ring focus-within:ring-[3px] focus-within:ring-ring/20">
      <textarea
        aria-label="Edit message"
        className="scroll-quiet block w-full resize-none bg-transparent px-4 pt-3 pb-1 text-[0.9375rem] text-foreground leading-[1.55] outline-none"
        onChange={(event) => setValue(event.target.value)}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            onCancel();
          } else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            save();
          }
        }}
        ref={field}
        rows={1}
        value={value}
      />
      <div className="flex items-center justify-between gap-2 px-2 pt-1 pb-2">
        <p className="min-w-0 truncate ps-2 text-secondary-label text-xs">
          Replies after this message will be replaced.
        </p>
        <div className="flex shrink-0 items-center gap-1.5">
          <Button onClick={onCancel} size="sm" variant="ghost">
            Cancel
          </Button>
          <Button disabled={!canSave} onClick={save} size="sm">
            Save &amp; send
            <Kbd className="-me-1 h-4.5 min-w-0 bg-primary-foreground/16 px-1 text-[11px] text-current opacity-80">
              {isMac ? "⌘↵" : "Ctrl ↵"}
            </Kbd>
          </Button>
        </div>
      </div>
    </div>
  );
}

function UserMessage({
  message,
  onEdit,
}: {
  message: ChatMessage;
  onEdit?: (message: ChatMessage, text: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  const files = message.attachments ?? [];
  const editButton = useRef<HTMLButtonElement>(null);
  // Set when Cancel or Escape closes the editor, so focus goes back to the button that opened it.
  const refocusEdit = useRef(false);
  // A reply that starts while the editor is open closes it: the conversation has moved on. It stays
  // closed, so it cannot come back when the reply ends and take the focus from the message box.
  if (editing && !onEdit) setEditing(false);

  useLayoutEffect(() => {
    if (editing || !refocusEdit.current) return;
    refocusEdit.current = false;
    editButton.current?.focus({ preventScroll: true });
  }, [editing]);

  return (
    <div className="group/message flex flex-col items-end">
      {files.length > 0 && <AttachmentPills files={files} />}
      {editing ? (
        <MessageEditor
          canBeEmpty={files.length > 0}
          initial={message.content}
          onCancel={() => {
            refocusEdit.current = true;
            setEditing(false);
          }}
          onSave={(text) => {
            setEditing(false);
            onEdit?.(message, text);
          }}
        />
      ) : (
        <>
          {message.content && (
            <div className="max-w-[min(85%,36rem)] select-text whitespace-pre-wrap rounded-[1.25rem] rounded-br-md bg-user-bubble px-4 py-2.5 text-[0.9375rem] text-foreground leading-[1.55] [overflow-wrap:anywhere] [cursor:auto]">
              {message.content}
            </div>
          )}
          <div className="mt-1 flex h-6 items-center gap-0.5 opacity-0 transition-opacity duration-150 focus-within:opacity-100 group-hover/message:opacity-100">
            {onEdit && (
              <IconButton
                label="Edit message"
                onClick={() => setEditing(true)}
                ref={editButton}
                size="icon-xs"
                variant="ghost-muted"
              >
                <PencilIcon />
              </IconButton>
            )}
            {message.content && <CopyAction label="Copy message" text={message.content} />}
          </div>
        </>
      )}
    </div>
  );
}

// ────────────────────────────── Assistant message ──────────────────────────────

/** The reason is the server's sentence: it may be long, and it is worth being able to copy. */
const FAILED_LINE = "select-text text-pretty [overflow-wrap:anywhere]";

function AssistantMessage({
  previousFiles,
  message,
  modelName,
  isLast,
  onRegenerate,
  notes,
  onUndoMemory,
  onContinue,
  onOpenChanges,
  onUndoChanges,
  onAskToFix,
}: {
  previousFiles?: ChatAttachment[];
  message: ChatMessage;
  modelName: string | null;
  isLast: boolean;
  onRegenerate?: () => void;
  notes?: TurnNotes;
  onUndoMemory?: (event: MemoryEvent) => Promise<void>;
  onContinue?: (prompt: string) => void;
  onOpenChanges?: () => void;
  onUndoChanges?: (messageId: string) => Promise<RunUndoResult>;
  onAskToFix?: (prompt: string) => void;
}) {
  const speed =
    message.content.trim() && message.tokensPerSecond !== null && message.tokensPerSecond > 0
      ? `${message.tokensPerSecond >= 10 ? Math.round(message.tokensPerSecond) : message.tokensPerSecond.toFixed(1)} tok/s`
      : null;
  const images = message.images ?? [];
  const hasText = message.content.trim().length > 0;
  // The turn failed. That is said in its own line, so the reply is never called "Stopped", which is
  // what pressing Stop leaves behind.
  const failed = notes?.status === "failed";
  // A picture carries its own caption, so the row below it stays quiet.
  const details = [
    images.length > 0 && !hasText ? null : modelName,
    speed,
    message.aborted && !failed ? "Stopped" : null,
  ].filter(Boolean);
  const steps = notes?.tools ?? [];
  const stepCount = stepTotal(steps, notes?.toolCount);
  const sources = collectSources(steps);
  const files = notes?.files ?? [];
  const lastCheck = notes?.lastCheck ?? null;
  // A failed turn is not carried on from, even one that had also reached its step budget.
  const halted = failed
    ? null
    : notes?.status === "paused" || notes?.budgetReached
      ? "paused"
      : notes?.status === "interrupted"
        ? "interrupted"
        : null;
  const passages = previousFiles?.filter(file => file.mimeType === LIBRARY_MIME);
  const renderCitation = passages?.length ? (label: string) => {
    const file = passages.find(item => item.name.startsWith(label + " "));
    return file ? <FilePill file={file} answer={message.content} citation={label} /> : label;
  } : undefined;
  const undoChanges = onUndoChanges ? () => onUndoChanges(message.id) : undefined;

  return (
    <div className="group/message">
      {notes?.compaction && (
        <div>
          <CompactionPill compaction={notes.compaction} />
        </div>
      )}
      {message.reasoning?.trim() && (
        <ReasoningBlock durationMs={message.reasoningDurationMs} reasoning={message.reasoning} />
      )}
      {notes && notes.planSteps.length > 0 && <PlanChecklist steps={notes.planSteps} />}
      {notes && notes.subagents.length > 0 && <SubagentCard subagents={notes.subagents} />}
      {(steps.length > 0 || stepCount > 0) && <ActivityLine steps={steps} total={stepCount} />}
      {images.length > 0 && (
        <div className={cn("flex flex-col items-start gap-3", hasText && "mb-4")}>
          {images.map((image) => (
            <ImageCard image={image} key={image.id} onRegenerate={onRegenerate} />
          ))}
        </div>
      )}
      {hasText ? (
        <PassageContext value={renderCitation}>
          <MarkdownRenderer content={message.content} onAskToFix={onAskToFix} />
        </PassageContext>
      ) : (
        images.length === 0 && (
          <p className={cn("text-muted-foreground text-sm", failed && FAILED_LINE)}>
            {failed
              ? failedLine(false, notes?.error)
              : message.aborted
                ? "Stopped before anything was written."
                : "No reply was written."}
          </p>
        )
      )}
      {hasText && passages && passages.length > 0 && (
        <div className="mt-3 flex flex-wrap items-center gap-1.5" aria-label="Document sources">
          <span className="text-xs text-muted-foreground">Check excerpts</span>
          {passages.map(file => <FilePill key={file.name} file={file} answer={message.content} />)}
          {passages.length > 1 && <CompareEvidence files={passages} answer={message.content} />}
        </div>
      )}
      {hasText && sources.length > 0 && <SourcesRow sources={sources} />}
      {notes && notes.memoryEvents.length > 0 && (
        <MemoryChips className="mt-3" events={notes.memoryEvents} onUndo={onUndoMemory} />
      )}
      {(files.length > 0 || lastCheck) && (
        <RunReceipt
          files={files}
          lastCheck={lastCheck}
          onOpenChanges={onOpenChanges}
          onUndo={undoChanges}
          undone={notes?.filesUndone}
        />
      )}
      {failed && (hasText || images.length > 0) && (
        <p className={cn("mt-3 text-muted-foreground text-sm", FAILED_LINE)}>{failedLine(true, notes?.error)}</p>
      )}
      {halted && (
        // Carrying on is offered on the latest reply only, where it picks up the work in hand.
        <RunStatusLine onAction={isLast ? onContinue : undefined} status={halted} steps={stepCount || (notes?.planSteps.length ?? 0)} />
      )}
      <div
        className={cn(
          "-ms-1.5 mt-2 flex h-7 items-center gap-0.5 transition-opacity duration-150 focus-within:opacity-100 group-hover/message:opacity-100",
          !isLast && "opacity-0",
          // An image reply keeps its actions on the picture.
          images.length > 0 && !hasText && details.length === 0 && "hidden",
        )}
      >
        {hasText && <CopyAction text={message.content} />}
        {onRegenerate && (hasText || images.length === 0) && (
          <IconButton label="Try again" onClick={onRegenerate} size="icon-xs" variant="ghost-muted">
            <RotateCwIcon />
          </IconButton>
        )}
        {details.length > 0 && (
          <span className="ms-2 flex items-center gap-2.5 text-secondary-label text-xs tabular-nums">
            {details.map((item) => (
              <span
                className={
                  item === speed
                    ? // A detail, never default chrome: it shows with the actions on hover or focus.
                      "font-mono text-[11px] opacity-0 transition-opacity duration-150 group-focus-within/message:opacity-100 group-hover/message:opacity-100"
                    : undefined
                }
                key={item}
              >
                {item}
              </span>
            ))}
          </span>
        )}
      </div>
    </div>
  );
}

export interface MessageBubbleProps {
  previousFiles?: ChatAttachment[];
  message: ChatMessage;
  /** Friendly name of the model that wrote an assistant message. */
  modelName?: string | null;
  isLast?: boolean;
  /** Offered on the latest reply only. */
  onRegenerate?: () => void;
  /** Rewrites a question and answers it again. Absent while a reply is being written. */
  onEdit?: (message: ChatMessage, text: string) => void;
  /** Helpers and summaries behind an assistant message. Must keep its identity between renders. */
  notes?: TurnNotes;
  /** Takes back something the reply remembered. Must keep its identity between renders. */
  onUndoMemory?: (event: MemoryEvent) => Promise<void>;
  /**
   * Sends the message that carries on after a paused or interrupted turn ("Keep going." or
   * "Continue where you left off."). Shown on the latest reply only. Must keep its identity.
   */
  onContinue?: (prompt: string) => void;
  /** Shows the reply's file changes in the side panel. Must keep its identity between renders. */
  onOpenChanges?: () => void;
  /** Takes back the files a reply changed. Must keep its identity between renders. */
  onUndoChanges?: (messageId: string) => Promise<RunUndoResult>;
  /** Asks for a preview in this reply to be fixed or finished. Must keep its identity between renders. */
  onAskToFix?: (prompt: string) => void;
}

export const MessageBubble = memo(function MessageBubble({
  previousFiles,
  message,
  modelName = null,
  isLast = false,
  onRegenerate,
  onEdit,
  notes,
  onUndoMemory,
  onContinue,
  onOpenChanges,
  onUndoChanges,
  onAskToFix,
}: MessageBubbleProps) {
  if (message.role === "user") return <UserMessage message={message} onEdit={onEdit} />;
  return (
    <AssistantMessage
      previousFiles={previousFiles}
      isLast={isLast}
      message={message}
      modelName={modelName}
      notes={notes}
      onAskToFix={onAskToFix}
      onContinue={onContinue}
      onOpenChanges={onOpenChanges}
      onRegenerate={onRegenerate}
      onUndoChanges={onUndoChanges}
      onUndoMemory={onUndoMemory}
    />
  );
});

// ─────────────────────────────── Reply in progress ───────────────────────────────

/**
 * True when the streaming bubble has no other live indicator on screen and should show its own
 * waiting row (sunrise mark and optional status). Shared with ChatView so "Warming up" is never
 * shown twice at the same time.
 */
export function streamNeedsWaitingRow(stream: StreamState, hasQuestion = false): boolean {
  const hasContent = stream.content.length > 0;
  const thinking = stream.reasoning.trim().length > 0 && !hasContent;
  const painting =
    stream.image !== null ||
    ((stream.imageRequested || stream.phase === "imaging") && stream.images.length === 0 && !hasContent);
  const hasRunningTool = stream.toolEvents.some((step) => step.status === "running");
  const hasRunningHelper = stream.subagents.some((helper) => helper.status === "running");
  const hasRunningPlanStep = stream.planSteps.some((step) => step.status === "in_progress");
  const waitingOnUser = stream.pendingApprovals.length > 0 || hasQuestion;

  return (
    !hasContent &&
    !thinking &&
    !painting &&
    !hasRunningTool &&
    !hasRunningHelper &&
    !hasRunningPlanStep &&
    !waitingOnUser &&
    stream.images.length === 0
  );
}

/** The reply being written right now: live thinking, then prose with a writing cursor. */
export function StreamingBubble({
  stream,
  modelName,
  onDecideApproval,
  onUndoMemory,
  question,
  onAskToFix,
}: {
  stream: StreamState;
  modelName: string | null;
  /** Answers a tool that is waiting for permission. */
  onDecideApproval: (approvalId: string, decision: ApprovalDecision) => Promise<void>;
  /** Takes back something the reply remembered. */
  onUndoMemory?: (event: MemoryEvent) => Promise<void>;
  /** The card for a question the reply has stopped to ask, when there is one. */
  question?: ReactNode;
  /** Asks for a preview in this reply to be fixed or finished. Must keep its identity between renders. */
  onAskToFix?: (prompt: string) => void;
}) {
  const hasContent = stream.content.length > 0;
  const hasReasoning = stream.reasoning.trim().length > 0;
  const hasTools = stream.toolEvents.length > 0;
  const streamSources = collectSources(stream.toolEvents);
  const hasHelpers = stream.subagents.length > 0;
  const hasPlan = stream.planSteps.length > 0;
  const hasMemory = stream.memoryEvents.length > 0;
  const approvals = stream.pendingApprovals;
  const thinking = hasReasoning && !hasContent;
  // A picture is on its way: asked for outright, or the reply has turned to painting one.
  const painting =
    stream.image !== null ||
    ((stream.imageRequested || stream.phase === "imaging") && stream.images.length === 0 && !hasContent);

  let waiting: string | null = null;
  if (streamNeedsWaitingRow(stream, Boolean(question))) {
    if (stream.stopping) {
      waiting = "Stopping…";
    } else if (stream.phase === "loading_model") {
      waiting = waitingOnModelText(stream.loadingModelName || modelName, stream.loadingDownload);
    } else if (hasTools || hasHelpers || hasPlan || hasMemory) {
      waiting = "Working…";
    } else {
      waiting = "";
    }
  }

  return (
    <div aria-busy="true">
      {stream.compaction && (
        <div>
          <CompactionPill compaction={stream.compaction} />
        </div>
      )}
      {hasReasoning && (
        <ReasoningBlock
          durationMs={
            stream.reasoningStartedAt !== null && stream.reasoningEndedAt !== null
              ? stream.reasoningEndedAt - stream.reasoningStartedAt
              : null
          }
          live={thinking}
          reasoning={stream.reasoning}
          startedAt={stream.reasoningStartedAt}
        />
      )}
      {hasPlan && <PlanChecklist live steps={stream.planSteps} />}
      {hasHelpers && <SubagentCard live subagents={stream.subagents} />}
      {hasTools && <ActivityLine live steps={stream.toolEvents} />}
      {(stream.images.length > 0 || painting) && (
        <div className={cn("flex flex-col items-start gap-3", hasContent && "mb-4")}>
          {stream.images.map((image) => (
            <ImageCard image={image} key={image.id} />
          ))}
          {painting && <ImagePlaceholder progress={stream.image} />}
        </div>
      )}
      {hasContent && <MarkdownRenderer content={stream.content} onAskToFix={onAskToFix} streaming />}
      {hasContent && streamSources.length > 0 && <SourcesRow sources={streamSources} />}
      {hasMemory && (
        <MemoryChips className={cn(hasContent && "mt-3")} events={stream.memoryEvents} onUndo={onUndoMemory} />
      )}
      {(approvals.length > 0 || question) && (
        // Last in the reply, where the view is already resting, because the reply waits on it.
        <div className={cn("flex flex-col gap-2", (hasContent || hasMemory) && "mt-4")}>
          {approvals.map((approval) => (
            <ApprovalCard approval={approval} key={approval.id} onDecide={onDecideApproval} />
          ))}
          {question}
        </div>
      )}
      {waiting !== null && (
        <p className="flex h-[1.65em] items-center gap-2.5 text-[0.9375rem] text-muted-foreground">
          <SunriseMark mode="wait" size={24} />
          {waiting}
        </p>
      )}
      {/* Keeps the row the action bar will occupy, so nothing jumps when the reply finishes. */}
      <div aria-hidden="true" className="mt-2 h-7" />
    </div>
  );
}
