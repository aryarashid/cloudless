import type { ChatAttachment, ChatMessage, ModelState } from "@cloudless/shared";
import {
  ArrowDownIcon,
  ArrowUpRightIcon,
  ChartSplineIcon,
  CodeXmlIcon,
  FilePlus2Icon,
  PenLineIcon,
  RotateCwIcon,
  SunriseIcon,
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
import { isLocalMessage } from "~/lib/chatStore";
import { findModel, isAutoModel, modelLabel } from "~/lib/models";
import { cn } from "~/lib/utils";

import { Composer, type ComposerHandle, type SendOptions } from "./Composer";
import { MessageBubble, StreamingBubble } from "./MessageBubble";

// ───────────────────────────────── Empty state ─────────────────────────────────

interface Starter {
  title: string;
  hint: string;
  prompt: string;
  icon: LucideIcon;
  /** Which of the two brand colours the icon wears: sky or sun. */
  tone: "sky" | "sun";
  /** Sent to the image studio when this computer has one. */
  image?: { prompt: string };
}

const STARTERS: readonly Starter[] = [
  {
    title: "Visualize",
    hint: "Chart renewable energy growth",
    prompt:
      "Chart how solar, wind and hydro power capacity grew worldwide from 2010 to 2024. Make it a cloudless-chart line chart in gigawatts, with one series each and rounded figures for every second year. Give it a short title and a one-line takeaway.",
    icon: ChartSplineIcon,
    tone: "sky",
  },
  {
    title: "Imagine",
    hint: "A sunlit coastal lighthouse",
    // Without an image studio the same idea is drawn as an illustration instead.
    prompt:
      "Draw an SVG illustration of a sunlit coastal lighthouse on a cliff at golden hour, with a calm sea and a clear sky.",
    image: {
      prompt:
        "A sunlit coastal lighthouse on a cliff at golden hour, calm sea, clear sky, warm light, painterly detail",
    },
    icon: SunriseIcon,
    tone: "sun",
  },
  {
    title: "Coding",
    hint: "Build a focus timer app",
    prompt:
      "Build a focus timer app in a single HTML file: a 25 minute countdown with start, pause and reset, a progress ring, and a short break mode. Keep it clean and keyboard friendly.",
    icon: CodeXmlIcon,
    tone: "sky",
  },
  {
    title: "Writing",
    hint: "A warm thank-you note",
    prompt:
      "Help me write a warm, short thank-you note to a colleague who stayed late to help me finish a project.",
    icon: PenLineIcon,
    tone: "sun",
  },
];

function EmptyState({
  onPick,
  disabled,
  imageAvailable,
}: {
  onPick: (prompt: string, options?: SendOptions) => void;
  disabled: boolean;
  imageAvailable: boolean;
}) {
  return (
    <div className="relative mx-auto flex w-full max-w-[41rem] flex-1 flex-col items-center justify-center px-6 py-10 narrow:px-4">
      <div className="flex w-full animate-rise flex-col items-center">
        <CloudlessMark className="rounded-[13px] shadow-elevated" size={52} />
        <h1 className="text-display mt-6 text-balance text-center text-[2.375rem] text-foreground leading-[1.08] narrow:text-[2rem]">
          Clear sky, <em className="text-primary">clear mind.</em>
        </h1>
        <p className="mt-2.5 text-pretty text-center text-[0.9375rem] text-muted-foreground">
          Ask, draw, build and write. Everything stays on this computer.
        </p>
        {/* Equal rows and full-height cards, so all four are the same size whatever their text. */}
        <ul className="mt-9 grid w-full auto-rows-fr grid-cols-1 gap-2.5 sm:grid-cols-2">
          {STARTERS.map((starter, index) => (
            // The cards arrive one after another, a beat behind the greeting.
            <li
              className="flex min-w-0 animate-card"
              key={starter.title}
              style={{ animationDelay: `${90 + index * 60}ms` }}
            >
              <button
                className="surface-raised group/card flex h-full min-h-[4.5rem] w-full items-center gap-3 rounded-[1.125rem] px-3.5 py-3 text-left outline-none transition-[border-color,box-shadow,translate,scale] duration-150 ease-snap hover:-translate-y-px hover:border-input hover:shadow-surface active:translate-y-0 active:scale-[0.985] focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-60"
                disabled={disabled}
                onClick={() => {
                  if (starter.image && imageAvailable) onPick(starter.image.prompt, { mode: "image" });
                  else onPick(starter.prompt);
                }}
                type="button"
              >
                <span
                  className={cn(
                    "flex size-9 shrink-0 items-center justify-center rounded-xl transition-colors duration-150",
                    starter.tone === "sky"
                      ? "bg-primary-soft text-primary group-hover/card:bg-primary/14"
                      : "bg-highlight-soft text-highlight group-hover/card:bg-highlight/18",
                  )}
                >
                  <starter.icon aria-hidden="true" className="size-[1.125rem]" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block font-medium text-foreground text-sm leading-5">{starter.title}</span>
                  <span className="mt-px line-clamp-2 text-pretty text-muted-foreground text-[0.8125rem] leading-[1.4]">
                    {starter.hint}
                  </span>
                </span>
                <ArrowUpRightIcon
                  aria-hidden="true"
                  className="size-4 shrink-0 text-secondary-label opacity-0 transition-[opacity,translate] duration-150 ease-snap group-hover/card:translate-x-0.5 group-hover/card:-translate-y-0.5 group-hover/card:opacity-100"
                />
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
/** How far up the person has to be before "Jump to latest" is offered. */
const JUMP_DISTANCE = 120;
/** A message this new is one the person has just sent, so it rises into place. */
const FRESH_MS = 1500;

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
    // Shown only once the person has really gone back up, not while they sit just above the end.
    setShowJump(!following.current && distance > JUMP_DISTANCE);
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
  /** This computer can paint pictures. */
  imageAvailable?: boolean;
  onSend: (
    text: string,
    attachments: ChatAttachment[],
    options?: SendOptions,
  ) => Promise<boolean | void> | boolean | void;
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
  imageAvailable = false,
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

  // A message the person sends is shown at once under a temporary id, then swapped for the saved
  // one. The row keeps its first key through that swap, so it is not rebuilt halfway into arriving.
  const keyAliases = useRef(new Map<string, string>());
  const keyedMessages = useRef<readonly ChatMessage[]>([]);
  if (keyedMessages.current !== messages) {
    messages.forEach((message, index) => {
      const before = keyedMessages.current[index];
      if (before && before.id !== message.id && isLocalMessage(before) && message.role === "user" && !isLocalMessage(message)) {
        keyAliases.current.set(message.id, keyAliases.current.get(before.id) ?? before.id);
      }
    });
    keyedMessages.current = messages;
  }
  const keyOf = (message: ChatMessage): string => keyAliases.current.get(message.id) ?? message.id;
  const now = Date.now();
  // Under Auto the model is not known until the app has picked one, so none is named before then.
  const streamModel = findModel(models, stream?.modelId) ?? (isAutoModel(stream?.modelId) ? undefined : selectedModel);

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
        {empty && <div aria-hidden="true" className="horizon-glow animate-fade" />}
        <div
          className="scroll-quiet scrollbar-gutter-stable relative h-full overflow-y-auto [overflow-anchor:none]"
          onScroll={onScroll}
          ref={scroller}
        >
          <div className="flex min-h-full flex-col" ref={content}>
          {empty ? (
            <EmptyState
              disabled={!selectedModel}
              imageAvailable={imageAvailable}
              onPick={(prompt, options) => void onSend(prompt, [], options)}
            />
          ) : (
            // The room at the bottom is taller than the "Jump to latest" button, so the button
            // floats over empty space and never over the last line.
            <div className="mx-auto w-full max-w-[46rem] px-6 pt-4 pb-14 narrow:px-4">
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
                  <li
                    className={cn(message.role === "user" && now - message.createdAt < FRESH_MS && "animate-message")}
                    key={keyOf(message)}
                  >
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
                  <li className="animate-message [animation-delay:70ms]">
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
            "pointer-events-none absolute inset-x-0 bottom-2.5 z-[3] flex justify-center transition-[opacity,translate,scale] duration-300 ease-organic",
            showJump ? "translate-y-0 scale-100 opacity-100" : "translate-y-1.5 scale-95 opacity-0",
          )}
        >
          <button
            aria-label="Jump to latest"
            className={cn(
              "flex size-8 items-center justify-center rounded-full border border-input bg-card text-muted-foreground shadow-surface outline-none transition-[color,scale] duration-150 hover:text-foreground active:scale-[0.94] focus-visible:ring-2 focus-visible:ring-ring",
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
          imageAvailable={imageAvailable}
          modelSelector={modelSelector}
          onSend={onSend}
          onStop={onStop}
          placeholder={empty ? "Ask anything" : "Reply"}
          ref={composer}
          stopping={stream?.stopping}
          streaming={streaming}
          warmingLabel={warmingLabel}
        />
        <p className="mt-2 truncate text-center text-[11px] text-secondary-label">
          Runs privately on this computer, with no cloud. Double-check anything important.
        </p>
      </div>
    </div>
  );
}
