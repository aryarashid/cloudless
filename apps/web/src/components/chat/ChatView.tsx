import type { ChatAttachment, ChatMessage, ModelState } from "@cloudless/shared";
import {
  ArrowDownIcon,
  CodeXmlIcon,
  FilePlus2Icon,
  LightbulbIcon,
  PenLineIcon,
  RotateCwIcon,
  ShapesIcon,
  type LucideIcon,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type Ref,
} from "react";

import { CloudlessMark } from "~/components/brand/CloudlessMark";
import { Button } from "~/components/ui/button";
import { Spinner } from "~/components/ui/spinner";
import { dragHasFiles, MAX_ATTACHMENTS } from "~/lib/attachments";
import type { ChatSession } from "~/lib/chatStore";
import { findModel, modelLabel } from "~/lib/models";
import { cn } from "~/lib/utils";

import { Composer, type ComposerHandle, type ThinkControl } from "./Composer";
import { MessageBubble, StreamingBubble } from "./MessageBubble";

// ───────────────────────────────── Empty state ─────────────────────────────────

interface Starter {
  title: string;
  hint: string;
  prompt: string;
  icon: LucideIcon;
}

const STARTERS: readonly Starter[] = [
  {
    title: "Writing",
    hint: "A warm thank-you note",
    prompt:
      "Help me write a warm, short thank-you note to a colleague who stayed late to help me finish a project.",
    icon: PenLineIcon,
  },
  {
    title: "Explaining",
    hint: "How noise cancelling works",
    prompt: "Explain how noise-cancelling headphones work, in plain language with one everyday analogy.",
    icon: LightbulbIcon,
  },
  {
    title: "Brainstorming",
    hint: "A weekend close to home",
    prompt: "Brainstorm ten unusual ideas for a relaxing weekend close to home, with a one-line reason for each.",
    icon: ShapesIcon,
  },
  {
    title: "Coding",
    hint: "Rename photos by date",
    prompt:
      "Write a Python script that renames every photo in a folder using the date it was taken, and explain how to run it.",
    icon: CodeXmlIcon,
  },
];

function EmptyState({ onPick, disabled }: { onPick: (prompt: string) => void; disabled: boolean }) {
  return (
    <div className="mx-auto flex w-full max-w-[40rem] flex-1 flex-col items-center justify-center px-6 py-10 narrow:px-4">
      <div className="flex w-full animate-rise flex-col items-center">
        <CloudlessMark className="rounded-[11px] shadow-elevated" size={46} />
        <h1 className="mt-5 text-balance text-center font-semibold text-[1.625rem] text-foreground leading-tight tracking-[-0.03em]">
          What would you like to explore?
        </h1>
        {/* Equal rows and full-height cards, so all four are the same size whatever their text. */}
        <ul className="mt-8 grid w-full auto-rows-fr grid-cols-1 gap-2.5 sm:grid-cols-2">
          {STARTERS.map((starter) => (
            <li className="flex min-w-0" key={starter.title}>
              <button
                className="group/card flex h-full min-h-[4.25rem] w-full items-center gap-3 rounded-2xl border bg-card px-3.5 py-3 text-left outline-none transition-[border-color,box-shadow,translate,scale] duration-150 hover:-translate-y-px hover:border-input hover:shadow-elevated active:translate-y-0 active:scale-[0.985] focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-60 dark:hover:border-white/16"
                disabled={disabled}
                onClick={() => onPick(starter.prompt)}
                type="button"
              >
                <span className="flex size-8 shrink-0 items-center justify-center rounded-[0.625rem] bg-primary-soft text-primary transition-colors duration-150 group-hover/card:bg-primary/12 dark:group-hover/card:bg-primary/18">
                  <starter.icon aria-hidden="true" className="size-4" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block font-medium text-foreground text-sm leading-5">{starter.title}</span>
                  <span className="mt-px line-clamp-2 text-pretty text-muted-foreground text-[0.8125rem] leading-[1.4]">
                    {starter.hint}
                  </span>
                </span>
              </button>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

// ───────────────────────────────── Dropping files ─────────────────────────────────

const MODAL_OPEN = '[role="dialog"], [role="alertdialog"]';

/**
 * Lets files be dropped anywhere on the window. Reports whether a drag is over it right now, and
 * always claims the drop so the window never navigates to the file.
 */
function useFileDrop(onFiles: (files: File[]) => void): boolean {
  const [dragging, setDragging] = useState(false);
  const latest = useRef(onFiles);
  latest.current = onFiles;

  useEffect(() => {
    // Enter and leave fire for every element crossed, so only the balance says where the drag is.
    let depth = 0;
    const blocked = () => document.querySelector(MODAL_OPEN) !== null;

    const onEnter = (event: DragEvent) => {
      if (!dragHasFiles(event)) return;
      depth += 1;
      if (!blocked()) setDragging(true);
    };
    const onLeave = (event: DragEvent) => {
      if (!dragHasFiles(event)) return;
      depth = Math.max(0, depth - 1);
      if (depth === 0) setDragging(false);
    };
    const onOver = (event: DragEvent) => {
      if (!dragHasFiles(event)) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = blocked() ? "none" : "copy";
    };
    const onDrop = (event: DragEvent) => {
      if (!dragHasFiles(event)) return;
      event.preventDefault();
      depth = 0;
      setDragging(false);
      if (blocked()) return;
      latest.current(Array.from(event.dataTransfer?.files ?? []));
    };
    const reset = () => {
      depth = 0;
      setDragging(false);
    };

    window.addEventListener("dragenter", onEnter);
    window.addEventListener("dragleave", onLeave);
    window.addEventListener("dragover", onOver);
    window.addEventListener("drop", onDrop);
    window.addEventListener("blur", reset);
    return () => {
      window.removeEventListener("dragenter", onEnter);
      window.removeEventListener("dragleave", onLeave);
      window.removeEventListener("dragover", onOver);
      window.removeEventListener("drop", onDrop);
      window.removeEventListener("blur", reset);
    };
  }, []);

  return dragging;
}

function DropOverlay({ visible }: { visible: boolean }) {
  return (
    <div
      aria-hidden="true"
      className={cn(
        "pointer-events-none absolute inset-0 z-20 p-3 transition-opacity duration-150",
        visible ? "opacity-100" : "opacity-0",
      )}
    >
      <div className="flex h-full flex-col items-center justify-center gap-3 rounded-2xl border-2 border-primary/50 border-dashed bg-background/92 text-center">
        <span
          className={cn(
            "flex size-12 items-center justify-center rounded-2xl bg-primary-soft text-primary transition-[scale] duration-200 ease-snap",
            visible ? "scale-100" : "scale-90",
          )}
        >
          <FilePlus2Icon className="size-5.5" />
        </span>
        <div>
          <p className="font-medium text-[0.9375rem] text-foreground">Drop text or code files to attach</p>
          <p className="mt-0.5 text-muted-foreground text-xs">
            Up to {MAX_ATTACHMENTS} files, 250 KB each
          </p>
        </div>
      </div>
    </div>
  );
}

// ───────────────────────────────── Stick to bottom ─────────────────────────────────

/** Distance from the bottom, in pixels, within which the view counts as following the reply. */
const FOLLOW_THRESHOLD = 24;

/**
 * Keeps the newest text in view while a reply is written, and lets go the moment the person
 * scrolls up. Following resumes when they return to the bottom.
 */
function useStickToBottom(resetKey: string | null) {
  const scroller = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const lastTop = useRef(0);
  const [showJump, setShowJump] = useState(false);

  const toBottom = useCallback(() => {
    const element = scroller.current;
    if (!element) return;
    following.current = true;
    element.scrollTop = element.scrollHeight;
    lastTop.current = element.scrollTop;
    setShowJump(false);
  }, []);

  const onScroll = useCallback(() => {
    const element = scroller.current;
    if (!element) return;
    const distance = element.scrollHeight - element.scrollTop - element.clientHeight;
    // Only the person scrolls upward: the view itself only ever moves down.
    if (element.scrollTop < lastTop.current - 1) following.current = false;
    else if (distance <= FOLLOW_THRESHOLD) following.current = true;
    lastTop.current = element.scrollTop;
    setShowJump(!following.current && distance > 200);
  }, []);

  // Opening a conversation starts at its latest message.
  useLayoutEffect(() => {
    toBottom();
  }, [resetKey, toBottom]);

  // Any change in size, from new words to a code block reflowing or the window resizing, keeps the
  // bottom in view while following.
  useEffect(() => {
    const view = scroller.current;
    const inner = content.current;
    if (!view || !inner) return;
    const observer = new ResizeObserver(() => {
      if (!following.current) return;
      view.scrollTop = view.scrollHeight;
      lastTop.current = view.scrollTop;
    });
    observer.observe(inner);
    observer.observe(view);
    return () => observer.disconnect();
  }, []);

  return { scroller, content, onScroll, toBottom, showJump };
}

// ─────────────────────────────────── Chat view ───────────────────────────────────

export interface ChatViewProps {
  /** Null for a new chat that has not been sent yet. */
  conversationId: string | null;
  session: ChatSession;
  models: ModelState[];
  selectedModel: ModelState | undefined;
  /** A model is loading in the background, for example after switching. */
  warmingModel: ModelState | undefined;
  modelSelector: ReactNode;
  composerRef?: Ref<ComposerHandle>;
  /** Present when the chosen model can think before it answers. */
  think?: ThinkControl | null;
  onSend: (text: string, attachments: ChatAttachment[]) => Promise<boolean | void> | boolean | void;
  /** Rewrites an earlier question and answers it again. Must keep its identity between renders. */
  onEditMessage: (message: ChatMessage, text: string) => void;
  onRegenerate: () => void;
  onStop: () => void;
  onRetryLoad: () => void;
}

export function ChatView({
  conversationId,
  session,
  models,
  selectedModel,
  warmingModel,
  modelSelector,
  composerRef,
  think,
  onSend,
  onEditMessage,
  onRegenerate,
  onStop,
  onRetryLoad,
}: ChatViewProps) {
  const { messages, stream } = session;
  const composer = useRef<ComposerHandle>(null);
  useImperativeHandle(composerRef, () => ({
    focus: () => composer.current?.focus(),
    addFiles: (files) => composer.current?.addFiles(files),
  }));
  const dragging = useFileDrop((files) => composer.current?.addFiles(files));
  const { scroller, content, onScroll, toBottom, showJump } = useStickToBottom(conversationId);
  const streaming = stream !== null;
  const historyReady = !conversationId || session.loaded;
  const empty = historyReady && messages.length === 0 && !streaming && !session.loading && !session.loadError;

  // Sending always brings the view back to the newest message.
  useLayoutEffect(() => {
    if (streaming) toBottom();
  }, [streaming, toBottom]);

  const nameFor = (message: ChatMessage): string | null => {
    const model = findModel(models, message.modelId);
    return model ? modelLabel(model) : null;
  };

  const lastMessage = messages.at(-1);
  const streamModel = findModel(models, stream?.modelId) ?? selectedModel;

  let warmingLabel: string | null = null;
  if (stream?.phase === "loading_model") {
    warmingLabel = `Warming up ${stream.loadingModelName || (streamModel ? modelLabel(streamModel) : "the model")}`;
  } else if (warmingModel && !streaming) {
    warmingLabel = `Warming up ${modelLabel(warmingModel)}`;
  }

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <DropOverlay visible={dragging} />
      <div className="relative min-h-0 flex-1">
        <div
          className="scroll-quiet scrollbar-gutter-stable h-full overflow-y-auto [overflow-anchor:none]"
          onScroll={onScroll}
          ref={scroller}
        >
          <div className="flex min-h-full flex-col" ref={content}>
          {empty ? (
            <EmptyState disabled={!selectedModel} onPick={(prompt) => void onSend(prompt, [])} />
          ) : (
            <div className="mx-auto w-full max-w-[46rem] px-6 pt-4 pb-10 narrow:px-4">
              {session.loading && messages.length === 0 && (
                <div className="flex justify-center pt-24">
                  <Spinner size="lg" tone="muted" />
                </div>
              )}

              {session.loadError && messages.length === 0 && (
                <div className="flex flex-col items-center gap-3 pt-24 text-center">
                  <p className="text-muted-foreground text-sm">{session.loadError}</p>
                  <Button onClick={onRetryLoad} size="sm" variant="outline">
                    <RotateCwIcon />
                    Try again
                  </Button>
                </div>
              )}

              <ol className="flex flex-col gap-6">
                {messages.map((message) => (
                  <li key={message.id}>
                    <MessageBubble
                      isLast={message === lastMessage && !streaming}
                      message={message}
                      modelName={message.role === "assistant" ? nameFor(message) : null}
                      onEdit={message.role === "user" && !streaming ? onEditMessage : undefined}
                      onRegenerate={
                        message === lastMessage && message.role === "assistant" && !streaming
                          ? onRegenerate
                          : undefined
                      }
                    />
                  </li>
                ))}
                {stream && (
                  <li>
                    <StreamingBubble
                      modelName={streamModel ? modelLabel(streamModel) : null}
                      stream={stream}
                    />
                  </li>
                )}
              </ol>

              {session.error && !streaming && (
                <div
                  className="mt-5 flex animate-fade items-center justify-between gap-3 rounded-xl border border-destructive/24 bg-destructive/4 py-2 ps-3.5 pe-2 dark:bg-destructive/8"
                  role="alert"
                >
                  <p className="select-text text-foreground text-sm">{session.error}</p>
                  <Button className="shrink-0" onClick={onRegenerate} size="sm" variant="outline">
                    <RotateCwIcon />
                    Try again
                  </Button>
                </div>
              )}
            </div>
          )}
          </div>
        </div>

        <div
          className={cn(
            "pointer-events-none absolute inset-x-0 bottom-3 flex justify-center transition-[opacity,translate] duration-200 ease-snap",
            showJump ? "translate-y-0 opacity-100" : "translate-y-1 opacity-0",
          )}
        >
          <button
            aria-label="Jump to latest"
            className={cn(
              "flex size-8 items-center justify-center rounded-full border bg-card text-muted-foreground shadow-elevated outline-none transition-colors duration-150 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring",
              showJump && "pointer-events-auto",
            )}
            onClick={toBottom}
            tabIndex={showJump ? 0 : -1}
            type="button"
          >
            <ArrowDownIcon aria-hidden="true" className="size-4" />
          </button>
        </div>
      </div>

      <div className="mx-auto w-full max-w-[46rem] shrink-0 px-6 pb-3 narrow:px-3">
        <Composer
          canSend={historyReady && Boolean(selectedModel)}
          modelSelector={modelSelector}
          onSend={onSend}
          onStop={onStop}
          placeholder={empty ? "Ask anything" : "Reply"}
          ref={composer}
          stopping={stream?.stopping}
          streaming={streaming}
          think={think}
          warmingLabel={warmingLabel}
        />
        <p className="mt-2 truncate text-center text-[11px] text-secondary-label">
          Runs privately on this computer. Double-check anything important.
        </p>
      </div>
    </div>
  );
}
