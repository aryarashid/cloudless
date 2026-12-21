import type { ChatAttachment, ChatMessage, ModelState } from "@cloudless/shared";
import {
  ArrowDownIcon,
  FilePlus2Icon,
  FileTextIcon,
  FolderOpenIcon,
  PaletteIcon,
  RotateCwIcon,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type Ref,
} from "react";

import { SunriseMark } from "~/components/brand/SunriseMark";
import { Button } from "~/components/ui/button";
import { Spinner } from "~/components/ui/spinner";
import { dragHasFiles, MAX_ATTACHMENTS } from "~/lib/attachments";
import type { ApprovalDecision, ChatSession, MemoryEvent, RunUndoResult } from "~/lib/chatStore";
import {
  answerClarification,
  cancelPendingSteer,
  canRetryImageRun,
  deleteServerFollowUp,
  failureReason,
  isLocalMessage,
  promoteServerFollowUp,
  resolveApproval,
  sendQueued,
  takeQueued,
  undoMemoryUpdate,
  undoRunChanges,
} from "~/lib/chatStore";
import { lastDocumentTurn } from "~/lib/documentEvidence";
import { NEW_CHAT_DRAFT_KEY } from "~/lib/draftStore";
import { answerPendingLink, ConfirmLinksContext, confirmWindowLinks } from "~/lib/externalLinks";
import { activeDownload, downloadFraction, findModel, isAutoModel, modelLabel, percentLabel, waitingOnModelText } from "~/lib/models";
import { stepTotal } from "~/lib/runActivity";
import { showToast } from "~/lib/toast";
import { cn } from "~/lib/utils";

import { ClarifyCard } from "./ClarifyCard";
import { Composer, type ComposerHandle, type SendOptions } from "./Composer";
import { LinkConfirmDialog } from "./LinkConfirmDialog";
import { MessageBubble, StreamingBubble, streamNeedsWaitingRow } from "./MessageBubble";
import { MemoryChips, RunStatusLine } from "./TurnActivity";

// ───────────────────────────────── Empty state ─────────────────────────────────

interface Starter {
  label: string;
  detail: string;
  prompt: string;
  examples?: ChatAttachment[];
  /** Sent to the image studio when this computer has one. */
  image?: { prompt: string };
}

export const STARTERS: readonly Starter[] = [
  {
    label: "Chart quarterly output",
    detail: "A line chart from a year of numbers",
    prompt:
      "Plot these quarterly figures as a line chart with a short title and a one-line takeaway: Solar (GW added): Q1 82, Q2 104, Q3 118, Q4 146; Wind (GW added): Q1 24, Q2 29, Q3 31, Q4 38.",
  },
  {
    label: "Build a focus timer",
    detail: "A small app you can try right here",
    prompt:
      "Build a focus timer app in a single HTML file: a 25 minute countdown with start, pause and reset, a progress ring, and a short break mode. Keep it clean and keyboard friendly.",
  },
  {
    label: "Compare two proposals",
    detail: "Try it with two sample documents",
    prompt: "Compare only the attached proposals. Give the price and finish date for each. Copy the values exactly.",
    examples: [
      { name: "Garden proposal A.txt", content: "Garden proposal A. Price: $450. Finish date: May 12." },
      { name: "Garden proposal B.txt", content: "Garden proposal B. Price: $380. Finish date: May 20." },
    ].map(({ name, content }) => ({ name, content, size: content.length, mimeType: "text/plain" })),
  },
  {
    label: "Illustrate a coastal lighthouse",
    detail: "A drawing made on this computer",
    // Without an image studio the same idea is drawn as an illustration instead.
    prompt:
      "Draw an SVG illustration of a sunlit coastal lighthouse on a cliff at golden hour, with a calm sea and a clear sky.",
    image: {
      prompt:
        "A sunlit coastal lighthouse on a cliff at golden hour, calm sea, clear sky, warm light, painterly detail",
    },
  },
];

const starterActionClass =
  "min-w-0 flex-1 flex-col gap-1 px-1.5 py-2 text-center text-sm text-balance leading-tight [overflow-wrap:anywhere] @min-[29rem]:flex-row @min-[29rem]:gap-2";

export function EmptyState({
  onPick,
  onDocument,
  onPicture,
  onChooseFolder,
  disabled,
  imageAvailable,
  imageReady,
  webAccess,
  installedCount,
  downloadingModel,
  onOpenModels,
}: {
  onPick: (prompt: string, options?: SendOptions, examples?: ChatAttachment[]) => void;
  onDocument?: () => void;
  onPicture?: () => void;
  onChooseFolder?: () => void;
  disabled: boolean;
  imageAvailable: boolean;
  imageReady: boolean;
  webAccess?: boolean;
  installedCount: number;
  downloadingModel?: ModelState;
  onOpenModels?: () => void;
}) {
  const needsModel = disabled && installedCount === 0;
  return (
    <div className="relative mx-auto flex w-full max-w-[38rem] flex-1 flex-col justify-center-safe px-6 py-10 narrow:px-4 narrow:py-6">
      <div className="relative isolate flex w-full flex-col">
        <div aria-hidden="true" className="sun-glow" />
        <SunriseMark className="relative mb-6" mode="rise" size={96} />
        <h1 className="text-display text-[1.375rem] text-foreground leading-[1.2]">
          New conversation
        </h1>
        <p className="mt-1.5 text-[0.8125rem] text-muted-foreground leading-5">Models run locally.{webAccess !== undefined && ` Web search is ${webAccess ? "on" : "off"}.`}</p>

        {needsModel && (
          <div
            className="mt-5 flex flex-wrap items-center justify-between gap-3 rounded-xl border bg-card px-3.5 py-3 shadow-surface"
            role="status"
          >
            <div className="flex min-w-0 flex-1 items-start gap-2.5">
              {downloadingModel && <Spinner className="mt-0.5 shrink-0" size="sm" tone="muted" />}
              <div className="min-w-0">
                <p className="font-medium text-foreground text-sm leading-snug">
                  {downloadingModel
                    ? `Downloading ${modelLabel(downloadingModel)} (${percentLabel(downloadFraction(downloadingModel))})`
                    : "Download a model to start chatting"}
                </p>
                <p className="mt-0.5 text-pretty text-muted-foreground text-xs leading-relaxed">
                  {downloadingModel
                    ? "You can start chatting as soon as it finishes."
                    : "No model is on this computer right now. Pick one in Settings to enable replies."}
                </p>
              </div>
            </div>
            {onOpenModels && (
              <Button
                className="shrink-0"
                onClick={onOpenModels}
                size="sm"
                variant={downloadingModel ? "outline" : "default"}
              >
                {downloadingModel ? "Manage models" : "Choose a model"}
              </Button>
            )}
          </div>
        )}

        {!disabled && onDocument && (
          <div className="@container mt-5 flex gap-2">
            <Button className={starterActionClass} onClick={onDocument} size="multiline" variant="outline">
              <FileTextIcon aria-hidden="true" />
              Read a document
            </Button>
            {imageAvailable && onPicture && (
              <Button className={starterActionClass} onClick={onPicture} size="multiline" variant="outline">
                <PaletteIcon aria-hidden="true" />
                Make a picture
              </Button>
            )}
            {onChooseFolder && (
              <Button className={starterActionClass} onClick={onChooseFolder} size="multiline" variant="outline">
                <FolderOpenIcon aria-hidden="true" />
                Work in a folder
              </Button>
            )}
          </div>
        )}

        <ul
          aria-label="Example prompts"
          className="mt-5 divide-y divide-border/70 border-border/70 border-y"
        >
          {STARTERS.map((starter) => {
            const detail =
              starter.image
                ? imageAvailable && imageReady ? "Painted by your local picture model" : "An SVG drawing by your chat model"
                : starter.detail;
            return (
              <li className="min-w-0" key={starter.label}>
                <button
                  className="group/row flex w-full flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5 rounded-[5px] narrow:flex-col narrow:flex-nowrap narrow:items-start px-2 py-2.5 text-left outline-none transition-colors duration-150 hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-60"
                  disabled={disabled}
                  onClick={() => {
                    if (starter.image && imageReady) onPick(starter.image.prompt, { mode: "image" });
                    else if (starter.examples) onPick(starter.prompt, undefined, starter.examples);
                    else onPick(starter.prompt);
                  }}
                  type="button"
                >
                  <span className="font-medium text-[0.8125rem] text-foreground leading-[1.35]">
                    {starter.label}
                  </span>
                  <span className="text-[0.75rem] text-muted-foreground leading-[1.35] transition-colors duration-150 group-hover/row:text-foreground/80">
                    {detail}
                  </span>
                </button>
              </li>
            );
          })}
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

function DropOverlay({ visible, visionAvailable }: { visible: boolean; visionAvailable: boolean }) {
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
          <p className="font-medium text-[0.9375rem] text-foreground">Drop files to attach</p>
          <p className="mt-0.5 text-muted-foreground text-xs">
            {visionAvailable ? "Text, code, pictures, PDF, Word and Excel." : "Text, code, PDF, Word and Excel."} Up
            to {MAX_ATTACHMENTS} files.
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

/** What the view measures at one moment: where it is, how tall it is, and how tall its content is. */
export interface ScrollState {
  top: number;
  height: number;
  contentHeight: number;
}

function measureScroll(element: HTMLElement): ScrollState {
  return { top: element.scrollTop, height: element.clientHeight, contentHeight: element.scrollHeight };
}

/**
 * Whether the view still follows the reply after a scroll. `now` is what the view measures now
 * and `last` what it measured the time before.
 */
export function followsAfterScroll(following: boolean, now: ScrollState, last: ScrollState): boolean {
  // Only the person scrolls upward: the view itself only ever moves down. The one exception is
  // the browser pulling the view up when the view gets taller or its content shorter, as when
  // the message box loses a line. The browser never pulls further than that change. The reply
  // can grow before this runs, so the distance from the end says nothing about who moved it.
  const pulled = Math.max(0, now.height - last.height) + Math.max(0, last.contentHeight - now.contentHeight);
  if (last.top - now.top > pulled + 1) return false;
  if (now.contentHeight - now.top - now.height <= FOLLOW_THRESHOLD) return true;
  return following;
}

/**
 * Keeps the newest text in view while a reply is written, and lets go the moment the person
 * scrolls up. Following resumes when they return to the bottom.
 */
function useStickToBottom(resetKey: string | null, loaded: boolean, empty: boolean) {
  const scroller = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const emptyRef = useRef(empty);
  useLayoutEffect(() => {
    emptyRef.current = empty;
  }, [empty]);
  const last = useRef<ScrollState>({ top: 0, height: 0, contentHeight: 0 });
  const [showJump, setShowJump] = useState(false);

  const toBottom = useCallback(() => {
    const element = scroller.current;
    if (!element) return;
    following.current = true;
    element.scrollTop = element.scrollHeight;
    last.current = measureScroll(element);
    setShowJump(false);
  }, []);

  const toTop = useCallback(() => {
    const element = scroller.current;
    if (!element) return;
    following.current = true;
    element.scrollTop = 0;
    last.current = measureScroll(element);
    setShowJump(false);
  }, []);

  const onScroll = useCallback(() => {
    const element = scroller.current;
    if (!element) return;
    if (emptyRef.current) {
      last.current = measureScroll(element);
      setShowJump(false);
      return;
    }
    const now = measureScroll(element);
    following.current = followsAfterScroll(following.current, now, last.current);
    last.current = now;
    // Shown only once the person has really gone back up, not while they sit just above the end.
    setShowJump(!following.current && now.contentHeight - now.top - now.height > JUMP_DISTANCE);
  }, []);

  // An empty chat starts at its greeting (so short windows and 200% text scaling never open scrolled past it).
  // Opening a conversation with messages starts at its latest message, including once async history arrives.
  useLayoutEffect(() => {
    if (empty) toTop();
    else toBottom();
  }, [resetKey, loaded, empty, toBottom, toTop]);

  // Any change in size, from new words to a code block reflowing or the window resizing, keeps the
  // bottom in view while following.
  useEffect(() => {
    const view = scroller.current;
    const inner = content.current;
    if (!view || !inner) return;
    const observer = new ResizeObserver(() => {
      if (!emptyRef.current && following.current) view.scrollTop = view.scrollHeight;
      // Kept up to date even when not following, so the next scroll is compared with this size.
      last.current = measureScroll(view);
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
  workspacePath?: string | null;
  session: ChatSession;
  models: ModelState[];
  selectedModel: ModelState | undefined;
  /** A model is loading in the background, for example after switching. */
  warmingModel: ModelState | undefined;
  modelSelector: ReactNode;
  composerRef?: Ref<ComposerHandle>;
  /** This computer can paint pictures. */
  imageAvailable?: boolean;
  /** At least one local image model is installed on disk. */
  imageReady?: boolean;
  pictureDownload?: string;
  webAccess?: boolean;
  /** The model in use can look at pictures. */
  visionAvailable?: boolean;
  onSend: (
    text: string,
    attachments: ChatAttachment[],
    options?: SendOptions,
  ) => Promise<boolean | void> | boolean | void;
  /** Rewrites an earlier question and answers it again. Must keep its identity between renders. */
  onEditMessage: (message: ChatMessage, text: string) => void;
  onRegenerate: () => void;
  /** Runs the turn that just failed again. */
  onRetryFailed: () => void;
  onStop: () => void;
  onRetryLoad: () => void;
  /** Shows the folder's changes in the side panel, from the receipt under a reply. */
  onOpenChanges?: () => void;
  /** Offered on a new chat until a folder is linked. */
  onChooseFolder?: () => void;
  /** Opens Settings on the Models tab when no model is installed yet. */
  onOpenModels?: () => void;
}

export function ChatView({
  conversationId,
  workspacePath,
  session,
  models,
  selectedModel,
  warmingModel,
  modelSelector,
  composerRef,
  imageAvailable = false,
  imageReady = false,
  pictureDownload,
  webAccess,
  visionAvailable = false,
  onSend,
  onEditMessage,
  onRegenerate,
  onRetryFailed,
  onStop,
  onRetryLoad,
  onOpenChanges,
  onChooseFolder,
  onOpenModels,
}: ChatViewProps) {
  const { messages, stream } = session;
  const composer = useRef<ComposerHandle>(null);
  useImperativeHandle(composerRef, () => ({
    focus: () => composer.current?.focus(),
    addFiles: (files) => composer.current?.addFiles(files),
    chooseScannedPdf: () => composer.current?.chooseScannedPdf(),
    chooseDocument: () => composer.current?.chooseDocument(),
    composePicture: () => composer.current?.composePicture(),
  }));
  const dragging = useFileDrop((files) => composer.current?.addFiles(files));
  const streaming = stream !== null;
  const historyReady = !conversationId || session.loaded;
  const empty = historyReady && messages.length === 0 && !streaming && !session.loading && !session.loadError;
  const { scroller, content, onScroll, toBottom, showJump } = useStickToBottom(conversationId, session.loaded, empty);

  // Sending always brings the view back to the newest message.
  useLayoutEffect(() => {
    if (streaming) toBottom();
  }, [streaming, toBottom]);

  // Said aloud, never shown: that a reply has started, and that it is ready. The words of the
  // reply itself are not read as they arrive, which would talk over the person the whole time.
  const [spokenStatus, setSpokenStatus] = useState("");
  const spokenFor = useRef({ conversationId, streaming: false });
  const failed = Boolean(session.error);
  useEffect(() => {
    const before = spokenFor.current;
    spokenFor.current = { conversationId, streaming };
    if (streaming) setSpokenStatus("Writing a reply");
    // Another chat was opened: what happened in the last one is not said here.
    else if (before.conversationId !== conversationId) setSpokenStatus("");
    // A failure is announced by its own alert.
    else if (before.streaming) setSpokenStatus(failed ? "" : "Reply ready");
  }, [conversationId, streaming, failed]);

  // A chat that has used a workflow found on this computer asks before it opens a link. The desktop
  // window is told as well, so a link it would open by itself asks too, and told again on the way out.
  const asksFirst = session.foundWorkflowUsed;
  useEffect(() => {
    confirmWindowLinks(asksFirst);
    return () => {
      if (asksFirst) confirmWindowLinks(false);
    };
  }, [asksFirst]);
  // A question about a link belongs to the chat it was asked in.
  useEffect(() => () => answerPendingLink(false), [conversationId]);

  const decideApproval = useCallback(
    (approvalId: string, decision: ApprovalDecision): Promise<void> =>
      conversationId ? resolveApproval(conversationId, approvalId, decision) : Promise.resolve(),
    [conversationId],
  );

  const answerQuestion = useCallback(
    (requestId: string, answer: string): Promise<void> =>
      conversationId ? answerClarification(conversationId, requestId, answer) : Promise.resolve(),
    [conversationId],
  );

  // Stable, so the finished replies it is handed to stay memoised while a new one streams in.
  const undoMemory = useCallback(
    (event: MemoryEvent): Promise<void> =>
      conversationId
        ? undoMemoryUpdate(conversationId, event.eventId).then((result) => {
            // Nothing was overwritten. The chip is marked too; this says why Undo went away.
            if (result === "conflict") showToast("That memory has changed since, so it was left as it is.");
          })
        : Promise.resolve(),
    [conversationId],
  );

  // Stable, so the finished replies stay memoised. Reads the newest `onSend` through a ref.
  const sendRef = useRef(onSend);
  useLayoutEffect(() => {
    sendRef.current = onSend;
  });
  const carryOn = useCallback((prompt: string) => {
    void sendRef.current(prompt, []);
  }, []);

  // Asks for a preview to be fixed or finished. While a reply is being written the request guides
  // that reply in place. Otherwise it is sent as an ordinary message. Stable for the same reason.
  const streamingRef = useRef(streaming);
  useLayoutEffect(() => {
    streamingRef.current = streaming;
  });
  const askToFix = useCallback((prompt: string) => {
    // The button that was pressed goes away, so the focus moves to the message box first.
    composer.current?.focus();
    void sendRef.current(prompt, [], streamingRef.current ? { delivery: "steer" } : undefined);
  }, []);
  const canAskToFix = historyReady && Boolean(selectedModel);

  // Saving an edit closes the editor that has the focus, and a reply starts. The focus goes to the
  // message box first, as it does after any other send, instead of falling to the page.
  const editMessage = useCallback(
    (message: ChatMessage, text: string) => {
      composer.current?.focus();
      onEditMessage(message, text);
    },
    [onEditMessage],
  );

  const undoChanges = useCallback(
    (messageId: string): Promise<RunUndoResult> =>
      conversationId
        ? undoRunChanges(conversationId, messageId)
        : Promise.resolve({ restored: 0, unavailable: 0, failed: 0 }),
    [conversationId],
  );

  // A message the person sends is shown at once under a temporary id, then swapped for the saved
  // one. Keep aliases in state updated in a layout effect (never mutating refs during render) and
  // reset when switching conversations.
  const [keyAliases, setKeyAliases] = useState<ReadonlyMap<string, string>>(() => new Map());
  const prevMessagesRef = useRef<readonly ChatMessage[]>([]);
  const prevConversationRef = useRef<string | null>(conversationId);
  useLayoutEffect(() => {
    if (prevConversationRef.current !== conversationId) {
      prevConversationRef.current = conversationId;
      prevMessagesRef.current = messages;
      setKeyAliases((current) => (current.size === 0 ? current : new Map()));
      return;
    }
    const previous = prevMessagesRef.current;
    prevMessagesRef.current = messages;
    if (previous === messages) return;
    const additions: Array<[string, string]> = [];
    messages.forEach((message, index) => {
      const before = previous[index];
      if (before && before.id !== message.id && isLocalMessage(before) && message.role === "user" && !isLocalMessage(message)) {
        additions.push([message.id, keyAliases.get(before.id) ?? before.id]);
      }
    });
    if (additions.length > 0) {
      setKeyAliases((current) => {
        const next = new Map(current);
        for (const [savedId, localKey] of additions) next.set(savedId, localKey);
        return next;
      });
    }
  }, [conversationId, messages, keyAliases]);
  const installedCount = models.filter((model) => model.status === "installed").length;
  const downloadingModel = installedCount === 0 ? activeDownload(models) : undefined;
  // Only the streaming row changes on most tokens. Keep the full settled
  // history in the DOM for selection, find, and stable scroll positions.
  const regenerate = streaming ? undefined : onRegenerate;
  const turnNotes = session.turnNotes;
  const historyRows = useMemo(() => {
    const now = Date.now();
    const nameFor = (message: ChatMessage): string | null => {
      const model = findModel(models, message.modelId);
      return model ? modelLabel(model) : null;
    };

    const lastMessage = messages.at(-1);
    const keyOf = (message: ChatMessage): string => keyAliases.get(message.id) ?? message.id;
    return messages.map((message, index) => (
      <li
        className={cn(message.role === "user" && now - message.createdAt < FRESH_MS && "animate-message")}
        key={keyOf(message)}
      >
        <MessageBubble
          isLast={message === lastMessage && !streaming}
          message={message}
          previousFiles={message.role === "assistant" && messages[index - 1]?.role === "user" ? messages[index - 1]?.attachments ?? undefined : undefined}
          modelName={message.role === "assistant" ? nameFor(message) : null}
          notes={message.role === "assistant" ? turnNotes[message.id] : undefined}
          onAskToFix={message.role === "assistant" && canAskToFix ? askToFix : undefined}
          onEdit={message.role === "user" && !streaming ? editMessage : undefined}
          onRegenerate={
            message === lastMessage && message.role === "assistant" && !streaming
              ? regenerate
              : undefined
          }
          onUndoMemory={message.role === "assistant" ? undoMemory : undefined}
          onContinue={
            message === lastMessage && message.role === "assistant" && !streaming && historyReady
              ? carryOn
              : undefined
          }
          onOpenChanges={message.role === "assistant" ? onOpenChanges : undefined}
          onUndoChanges={message.role === "assistant" ? undoChanges : undefined}
        />
      </li>
    ));
  }, [messages, models, turnNotes, keyAliases, streaming, historyReady, canAskToFix,
    askToFix, editMessage, regenerate, undoMemory, carryOn, onOpenChanges, undoChanges]);
  // Under Auto the model is not known until the app has picked one, so none is named before then.
  const streamModel = findModel(models, stream?.modelId) ?? (isAutoModel(stream?.modelId) ? undefined : selectedModel);

  // Show the composer warm-up line when warming in the background, or when a model loads mid-reply
  // while the streaming bubble is busy with other live work and not already saying "Warming up".
  const bubbleShowsWarming =
    stream?.phase === "loading_model" && !stream.stopping && streamNeedsWaitingRow(stream, Boolean(stream.pendingClarify));
  let warmingLabel: string | null = null;
  if (stream?.phase === "loading_model" && !bubbleShowsWarming) {
    warmingLabel = waitingOnModelText(stream.loadingModelName || (streamModel ? modelLabel(streamModel) : null), stream.loadingDownload, true);
  } else if (warmingModel && !streaming) {
    warmingLabel = `Warming up ${modelLabel(warmingModel)}`;
  }

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <DropOverlay visible={dragging} visionAvailable={visionAvailable} />
      <div className="relative min-h-0 flex-1">
        {empty && <div aria-hidden="true" className="sky-wash" />}
        <div
          className="scroll-quiet scrollbar-gutter-stable relative h-full overflow-y-auto [overflow-anchor:none]"
          onScroll={onScroll}
          ref={scroller}
        >
          <div className="flex min-h-full flex-col" ref={content}>
          {empty ? (
            <EmptyState
              disabled={!selectedModel}
              downloadingModel={downloadingModel}
              imageAvailable={imageAvailable}
              imageReady={imageReady}
              webAccess={webAccess}
              installedCount={installedCount}
              onOpenModels={onOpenModels}
              onDocument={() => composer.current?.chooseDocument()}
              onPicture={() => composer.current?.composePicture()}
              onChooseFolder={onChooseFolder}
              onPick={(prompt, options, examples) => void onSend(prompt, examples ?? [], options)}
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

              <ConfirmLinksContext value={asksFirst}>
              <ol className="flex flex-col gap-6">
                {historyRows}
                {/* The latest turn ended with nothing saved, so it is told under the last question. */}
                {session.orphanRun && !stream && (
                  <li className="animate-fade">
                    <RunStatusLine
                      image={session.orphanRun.kind === "image"}
                      onAction={historyReady && selectedModel ? carryOn : undefined}
                      // A failed turn is asked again the way its banner's Try again asked before the reload.
                      onRetry={historyReady && selectedModel ? onRetryFailed : undefined}
                      // A cut-off picture is painted again from the same question, never carried on in words.
                      onRetryImage={
                        historyReady && selectedModel && imageAvailable && canRetryImageRun(session)
                          ? onRegenerate
                          : undefined
                      }
                      reason={failureReason(session.orphanRun)}
                      status={
                        session.orphanRun.status === "paused" || session.orphanRun.status === "failed"
                          ? session.orphanRun.status
                          : "interrupted"
                      }
                      steps={stepTotal(session.orphanRun.tools, session.orphanRun.toolCount)}
                    />
                  </li>
                )}
                {stream && (
                  <li className="animate-message [animation-delay:70ms]">
                    <StreamingBubble
                      modelName={streamModel ? modelLabel(streamModel) : null}
                      onAskToFix={canAskToFix ? askToFix : undefined}
                      onDecideApproval={decideApproval}
                      onUndoMemory={undoMemory}
                      question={
                        stream.pendingClarify && (
                          // A new question starts clean: nothing typed for the last one carries over.
                          <ClarifyCard
                            key={stream.pendingClarify.id}
                            onAnswer={answerQuestion}
                            request={stream.pendingClarify}
                          />
                        )
                      }
                      stream={stream}
                    />
                  </li>
                )}
              </ol>
              </ConfirmLinksContext>

              {/* What a stopped, failed or replaced reply remembered is still saved, so it can still be undone. */}
              {session.strandedMemory.length > 0 && (
                <div className="mt-5 animate-fade">
                  <p className="mb-1.5 text-secondary-label text-xs">Memory changes from a reply that stopped or was replaced</p>
                  <MemoryChips
                    events={session.strandedMemory}
                    label="Memory changes from a reply that stopped or was replaced"
                    onUndo={undoMemory}
                  />
                </div>
              )}

              {session.error && !streaming && (
                <div
                  className="mt-5 flex animate-fade items-center justify-between gap-3 rounded-xl border border-destructive/24 bg-destructive/4 py-2 ps-3.5 pe-2 dark:bg-destructive/8"
                  role="alert"
                >
                  <p className="select-text text-foreground text-sm">{session.error}</p>
                  <Button className="shrink-0" onClick={onRetryFailed} size="sm" variant="outline">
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
              "flex size-8 items-center justify-center rounded-full border border-input bg-card text-muted-foreground shadow-surface outline-none transition-[color,scale] duration-150 hover:text-foreground active:scale-[0.96] focus-visible:ring-2 focus-visible:ring-ring",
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

      <p aria-live="polite" className="sr-only">
        {spokenStatus}
      </p>

      <LinkConfirmDialog />

      <div className={cn("mx-auto w-full max-w-[46rem] shrink-0 px-6 pb-4 narrow:px-3", !empty && "pt-2")}>
        <Composer
          canSend={historyReady && Boolean(selectedModel)}
          conversationKey={conversationId ?? NEW_CHAT_DRAFT_KEY}
          workspacePath={workspacePath ?? null}
          documentTurn={lastDocumentTurn(messages, conversationId)}
          imageAvailable={imageAvailable}
          pictureDownload={pictureDownload}
          modelSelector={modelSelector}
          onCancelSteer={(steerId) =>
            conversationId ? cancelPendingSteer(conversationId, steerId) : false
          }
          onPromoteServerQueued={(queueId) =>
            conversationId ? promoteServerFollowUp(conversationId, queueId) : false
          }
          onRemoveServerQueued={(queueId) =>
            conversationId ? deleteServerFollowUp(conversationId, queueId) : false
          }
          onSend={onSend}
          onSendQueued={() => {
            if (conversationId) sendQueued(conversationId);
          }}
          onStop={onStop}
          onTakeQueued={() => (conversationId ? takeQueued(conversationId) : null)}
          pendingSteers={stream?.pendingSteers}
          placeholder={empty ? "Ask anything" : streaming ? "Guide this reply" : "Reply"}
          queued={session.queued}
          ref={composer}
          serverQueue={session.serverQueue}
          stopping={stream?.stopping}
          streaming={streaming}
          visionAvailable={visionAvailable}
          warmingLabel={warmingLabel}
        />
      </div>
    </div>
  );
}
