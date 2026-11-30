import type { ChatMessage, ModelState } from "@cloudless/shared";
import {
  ArrowDownIcon,
  CodeXmlIcon,
  LightbulbIcon,
  PenLineIcon,
  RotateCwIcon,
  ShapesIcon,
  type LucideIcon,
} from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type Ref } from "react";

import { CloudlessMark } from "~/components/brand/CloudlessMark";
import { Button } from "~/components/ui/button";
import { Spinner } from "~/components/ui/spinner";
import type { ChatSession } from "~/lib/chatStore";
import { findModel, modelLabel } from "~/lib/models";
import { cn } from "~/lib/utils";

import { Composer, type ComposerHandle } from "./Composer";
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
    hint: "Draft a thank-you note that sounds like me",
    prompt:
      "Help me write a warm, short thank-you note to a colleague who stayed late to help me finish a project.",
    icon: PenLineIcon,
  },
  {
    title: "Explaining",
    hint: "How do noise-cancelling headphones work?",
    prompt: "Explain how noise-cancelling headphones work, in plain language with one everyday analogy.",
    icon: LightbulbIcon,
  },
  {
    title: "Brainstorming",
    hint: "Ideas for a weekend close to home",
    prompt: "Brainstorm ten unusual ideas for a relaxing weekend close to home, with a one-line reason for each.",
    icon: ShapesIcon,
  },
  {
    title: "Coding",
    hint: "Rename a folder of photos by date",
    prompt:
      "Write a Python script that renames every photo in a folder using the date it was taken, and explain how to run it.",
    icon: CodeXmlIcon,
  },
];

function EmptyState({ onPick, disabled }: { onPick: (prompt: string) => void; disabled: boolean }) {
  return (
    <div className="mx-auto flex w-full max-w-[40rem] flex-1 flex-col items-center justify-center px-6 py-10">
      <div className="flex w-full animate-rise flex-col items-center">
        <CloudlessMark className="rounded-[11px] shadow-elevated" size={46} />
        <h1 className="mt-5 text-balance text-center font-semibold text-[1.625rem] text-foreground leading-tight tracking-[-0.03em]">
          What would you like to explore?
        </h1>
        <ul className="mt-8 grid w-full grid-cols-1 gap-2.5 sm:grid-cols-2">
          {STARTERS.map((starter) => (
            <li key={starter.title}>
              <button
                className="group/card flex h-full w-full items-start gap-3 rounded-2xl border bg-card px-3.5 py-3 text-left outline-none transition-[border-color,background-color,scale] duration-150 hover:border-input active:scale-[0.985] focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-60 dark:hover:border-white/16"
                disabled={disabled}
                onClick={() => onPick(starter.prompt)}
                type="button"
              >
                <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg bg-primary-soft text-primary">
                  <starter.icon aria-hidden="true" className="size-4" />
                </span>
                <span className="min-w-0">
                  <span className="block font-medium text-foreground text-sm leading-5">{starter.title}</span>
                  <span className="mt-0.5 block text-pretty text-muted-foreground text-[0.8125rem] leading-[1.4]">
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
  onSend: (text: string) => Promise<boolean | void> | boolean | void;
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
  onSend,
  onRegenerate,
  onStop,
  onRetryLoad,
}: ChatViewProps) {
  const { messages, stream } = session;
  const { scroller, content, onScroll, toBottom, showJump } = useStickToBottom(conversationId);
  const streaming = stream !== null;
  const empty = messages.length === 0 && !streaming && !session.loading && !session.loadError;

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
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="relative min-h-0 flex-1">
        <div
          className="scroll-quiet scrollbar-gutter-stable h-full overflow-y-auto [overflow-anchor:none]"
          onScroll={onScroll}
          ref={scroller}
        >
          <div className="flex min-h-full flex-col" ref={content}>
          {empty ? (
            <EmptyState disabled={!selectedModel} onPick={(prompt) => void onSend(prompt)} />
          ) : (
            <div className="mx-auto w-full max-w-[46rem] px-6 pt-4 pb-10">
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

      <div className="mx-auto w-full max-w-[46rem] shrink-0 px-6 pb-3">
        <Composer
          canSend={Boolean(selectedModel)}
          modelSelector={modelSelector}
          onSend={onSend}
          onStop={onStop}
          placeholder={empty ? "Ask anything" : "Reply"}
          ref={composerRef}
          stopping={stream?.stopping}
          streaming={streaming}
          warmingLabel={warmingLabel}
        />
        <p className="mt-2 text-center text-[11px] text-secondary-label">
          Runs privately on this computer. Double-check anything important.
        </p>
      </div>
    </div>
  );
}
