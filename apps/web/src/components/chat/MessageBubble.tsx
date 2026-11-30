import type { ChatMessage } from "@cloudless/shared";
import { CheckIcon, ChevronRightIcon, CopyIcon, RotateCwIcon } from "lucide-react";
import { memo, useEffect, useRef, useState } from "react";

import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "~/components/ui/collapsible";
import { IconButton } from "~/components/ui/icon-button";
import type { StreamState } from "~/lib/chatStore";
import { cn, copyText } from "~/lib/utils";

import { MarkdownRenderer } from "./MarkdownRenderer";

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
          if (!ok) return;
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

/** Counts whole seconds since `since`, ticking once a second while `running`. */
function useElapsedSeconds(since: number | null, running: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [running]);
  return since === null ? 0 : Math.max(0, Math.floor((now - since) / 1000));
}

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
  const liveScroller = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const element = liveScroller.current;
    if (live && element) element.scrollTop = element.scrollHeight;
  }, [live, reasoning]);

  let label = "Thought it through";
  if (live) label = elapsed >= 2 ? `Thinking for ${formatDuration(elapsed * 1000)}` : "Thinking";
  else if (durationMs !== null && durationMs > 0) label = `Thought for ${formatDuration(durationMs)}`;

  return (
    <Collapsible className="mb-3" onOpenChange={(next) => setChoice(next)} open={open}>
      <CollapsibleTrigger className="group/think -ms-1.5 flex h-7 items-center gap-1 rounded-md ps-1 pe-2 text-muted-foreground text-sm outline-none transition-colors duration-150 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring">
        <ChevronRightIcon
          aria-hidden="true"
          className="size-3.5 transition-transform duration-200 ease-snap group-data-[panel-open]/think:rotate-90"
        />
        <span className="tabular-nums">{label}</span>
      </CollapsibleTrigger>
      <CollapsiblePanel>
        <div
          className={cn(
            "scroll-quiet mt-1 ms-[5px] select-text whitespace-pre-wrap border-s-2 ps-3.5 text-[0.8125rem] text-muted-foreground leading-[1.6] [overflow-wrap:anywhere]",
            // While thinking, the newest lines stay in view inside a short window.
            live ? "max-h-40 overflow-y-auto" : "max-h-96 overflow-y-auto",
          )}
          ref={liveScroller}
        >
          {reasoning.trim()}
        </div>
      </CollapsiblePanel>
    </Collapsible>
  );
}

// ──────────────────────────────── User message ────────────────────────────────

function UserMessage({ message }: { message: ChatMessage }) {
  return (
    <div className="group/message flex flex-col items-end">
      <div className="max-w-[min(85%,36rem)] select-text whitespace-pre-wrap rounded-[1.25rem] rounded-br-md bg-user-bubble px-4 py-2.5 text-[0.9375rem] text-foreground leading-[1.55] [overflow-wrap:anywhere] [cursor:auto]">
        {message.content}
      </div>
      <div className="mt-1 flex h-6 items-center opacity-0 transition-opacity duration-150 focus-within:opacity-100 group-hover/message:opacity-100">
        <CopyAction label="Copy message" text={message.content} />
      </div>
    </div>
  );
}

// ────────────────────────────── Assistant message ──────────────────────────────

function AssistantMessage({
  message,
  modelName,
  isLast,
  onRegenerate,
}: {
  message: ChatMessage;
  modelName: string | null;
  isLast: boolean;
  onRegenerate?: () => void;
}) {
  const speed =
    message.content.trim() && message.tokensPerSecond !== null && message.tokensPerSecond > 0
      ? `${message.tokensPerSecond >= 10 ? Math.round(message.tokensPerSecond) : message.tokensPerSecond.toFixed(1)} tok/s`
      : null;
  const details = [modelName, speed, message.aborted ? "Stopped" : null].filter(Boolean);

  return (
    <div className="group/message">
      {message.reasoning?.trim() && (
        <ReasoningBlock durationMs={message.reasoningDurationMs} reasoning={message.reasoning} />
      )}
      {message.content.trim() ? (
        <MarkdownRenderer content={message.content} />
      ) : (
        <p className="text-muted-foreground text-sm">
          {message.aborted ? "Stopped before anything was written." : "No reply was written."}
        </p>
      )}
      <div
        className={cn(
          "-ms-1.5 mt-2 flex h-7 items-center gap-0.5 transition-opacity duration-150 focus-within:opacity-100 group-hover/message:opacity-100",
          !isLast && "opacity-0",
        )}
      >
        {message.content.trim() && <CopyAction text={message.content} />}
        {onRegenerate && (
          <IconButton label="Try again" onClick={onRegenerate} size="icon-xs" variant="ghost-muted">
            <RotateCwIcon />
          </IconButton>
        )}
        {details.length > 0 && (
          <span className="ms-1.5 text-secondary-label text-xs tabular-nums">{details.join(" · ")}</span>
        )}
      </div>
    </div>
  );
}

export interface MessageBubbleProps {
  message: ChatMessage;
  /** Friendly name of the model that wrote an assistant message. */
  modelName?: string | null;
  isLast?: boolean;
  /** Offered on the latest reply only. */
  onRegenerate?: () => void;
}

export const MessageBubble = memo(function MessageBubble({
  message,
  modelName = null,
  isLast = false,
  onRegenerate,
}: MessageBubbleProps) {
  if (message.role === "user") return <UserMessage message={message} />;
  return (
    <AssistantMessage
      isLast={isLast}
      message={message}
      modelName={modelName}
      onRegenerate={onRegenerate}
    />
  );
});

// ─────────────────────────────── Reply in progress ───────────────────────────────

/** The reply being written right now: live thinking, then prose with a writing cursor. */
export function StreamingBubble({
  stream,
  modelName,
}: {
  stream: StreamState;
  modelName: string | null;
}) {
  const hasContent = stream.content.length > 0;
  const hasReasoning = stream.reasoning.trim().length > 0;
  const thinking = hasReasoning && !hasContent;

  let waiting: string | null = null;
  if (!hasContent && !hasReasoning) {
    waiting =
      stream.phase === "loading_model"
        ? `Warming up ${stream.loadingModelName || modelName || "the model"}`
        : "";
  }

  return (
    <div aria-busy="true" aria-live="polite">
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
      {hasContent && <MarkdownRenderer content={stream.content} streaming />}
      {waiting !== null && (
        <p className="flex h-[1.65em] items-center gap-2.5 text-[0.9375rem] text-muted-foreground">
          <span aria-hidden="true" className="caret-dot" />
          {waiting}
          {!waiting && <span className="sr-only">Writing a reply</span>}
        </p>
      )}
      {/* Keeps the row the action bar will occupy, so nothing jumps when the reply finishes. */}
      <div aria-hidden="true" className="mt-2 h-7" />
    </div>
  );
}
