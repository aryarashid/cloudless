import { DocumentLibrary } from "./DocumentLibrary";
import type { ChatAttachment, ChatMessage, PendingSteer, QueuedFollowUp } from "@cloudless/shared";
import {
  ArrowUpIcon,
  ClockIcon,
  FileTextIcon,
  MicIcon,
  PaletteIcon,
  PaperclipIcon,
  SquareIcon,
  XIcon,
} from "lucide-react";
import {
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
  type Ref,
} from "react";

import { IconButton } from "~/components/ui/icon-button";
import { Spinner } from "~/components/ui/spinner";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { resolveApiUrl } from "~/lib/api";
import {
  attachmentAccept,
  createPastedTextAttachment,
  formatFileSize,
  isDocumentFile,
  isImageAttachment,
  MAX_ATTACHMENTS,
  mergeAttachments,
  readAttachments,
  VISION_UNAVAILABLE_NOTICE,
} from "~/lib/attachments";
import type { QueuedMessage } from "~/lib/chatStore";
import { joinDictation, useDictation } from "~/lib/dictation";
import {
  addDraftAttachments,
  beginDraftRead,
  clearDraft,
  draftDocumentsInFlight,
  draftReadsInFlight,
  loadDraftAttachments,
  loadDraftText,
  NEW_CHAT_DRAFT_KEY,
  saveDraftText,
  updateDraftAttachments,
} from "~/lib/draftStore";
import { showToast } from "~/lib/toast";
import { cn, isDesktop, isMac } from "~/lib/utils";

const MAX_HEIGHT = 224;

/** Fits the field to its text, up to a limit, after which it scrolls. */
export function fitField(element: HTMLTextAreaElement): void {
  // Measuring lets the field fall back to one line for a moment. The card around it keeps its
  // height meanwhile. Otherwise the conversation above would grow and shrink back within one
  // keystroke, and lose its place at the bottom on the way.
  const card = element.parentElement;
  if (card) card.style.minHeight = `${card.offsetHeight}px`;
  element.style.height = "auto";
  const next = Math.min(element.scrollHeight, MAX_HEIGHT);
  element.style.height = `${next}px`;
  element.style.overflowY = element.scrollHeight > MAX_HEIGHT ? "auto" : "hidden";
  if (card) card.style.minHeight = "";
}

export interface ComposerHandle {
  focus: () => void;
  /** Attaches files that were dropped onto the window. */
  addFiles: (files: readonly File[]) => void;
  chooseScannedPdf: () => void;
  chooseDocument: () => void;
  composePicture: () => void;
}

/** What kind of turn to send. Left out for an ordinary message. */
export interface SendOptions {
  /** Paint a picture from the text instead of answering it. */
  mode?: "image";
  /** While a reply is running: guide it in place (default) or queue it for after. */
  delivery?: "steer" | "queue";
}

export interface ComposerProps {
  ref?: Ref<ComposerHandle>;
  /** Identifies the open conversation so unsent drafts stay isolated per chat. */
  conversationKey?: string;
  workspacePath?: string | null;
  documentTurn?: ChatMessage | undefined;
  /** Sends the message. Return false to keep the draft, for example when the send could not start. */
  onSend: (
    text: string,
    attachments: ChatAttachment[],
    options?: SendOptions,
  ) => Promise<boolean | void> | boolean | void;
  onStop: () => void;
  /** A reply is being written. Stop is offered, and sending steers the reply by default. */
  streaming: boolean;
  stopping?: boolean;
  /** No model is ready to answer yet. Typing still works. */
  canSend: boolean;
  /** Shown beside the model pill while a model loads, for example "Warming up Balanced". */
  warmingLabel?: string | null;
  placeholder?: string;
  /** The model pill, bottom-left. */
  modelSelector: ReactNode;
  /** This computer can paint pictures, so the Image switch is offered. */
  imageAvailable?: boolean;
  pictureDownload?: string;
  /** The model in use can look at pictures. Until the server says so, only readable files are offered. */
  visionAvailable?: boolean;
  /** A message written during a reply, waiting for that reply to finish. */
  queued?: QueuedMessage | null;
  /** Sends the waiting message now. Offered once the reply has ended without sending it. */
  onSendQueued?: () => void;
  /** Takes the waiting message out of the queue and hands it back, to be edited or dropped. */
  onTakeQueued?: () => QueuedMessage | null;
  /** Mid-turn steering notes waiting for the active step to finish before pivoting. */
  pendingSteers?: readonly PendingSteer[];
  /** Cancels a pending mid-turn steering note before it is applied. */
  onCancelSteer?: (steerId: string) => Promise<boolean | void> | boolean | void;
  /** Durable server-side follow-ups queued to send after the current reply finishes. */
  serverQueue?: readonly QueuedFollowUp[];
  /** Promotes a queued follow-up to guide the active reply right now (or send now if idle). */
  onPromoteServerQueued?: (queueId: string) => Promise<boolean | void> | boolean | void;
  /** Removes a queued follow-up from the server queue. */
  onRemoveServerQueued?: (queueId: string) => Promise<boolean | void> | boolean | void;
}

const CHIP_REMOVE =
  "flex shrink-0 items-center justify-center outline-none transition-[background-color,color,opacity] duration-150 focus-visible:ring-2 focus-visible:ring-ring";

/** A picture the model will look at, shown as itself. */
function PictureChip({
  file,
  onRemove,
  onReadText,
}: {
  file: ChatAttachment;
  onRemove: () => void;
  onReadText?: () => void;
}) {
  return (
    <li className="group/picture relative size-14 shrink-0 animate-fade overflow-hidden rounded-lg border bg-background">
      <img
        alt={file.name}
        className="size-full object-cover"
        decoding="async"
        draggable={false}
        src={file.dataUrl}
        title={`${file.name}, ${formatFileSize(file.size)}`}
      />
      {onReadText && (
        <button
          aria-label={`Read text from ${file.name}`}
          className={cn(
            CHIP_REMOVE,
            "absolute bottom-0.5 left-0.5 size-5 rounded-full bg-black/55 text-white opacity-0 hover:bg-black/75 focus-visible:opacity-100 group-hover/picture:opacity-100 pointer-coarse:opacity-100",
          )}
          onClick={onReadText}
          title="Read English text offline"
          type="button"
        >
          <FileTextIcon aria-hidden="true" className="size-3" strokeWidth={2.25} />
        </button>
      )}
      <button
        aria-label={`Remove ${file.name}`}
        className={cn(
          CHIP_REMOVE,
          "absolute top-0.5 right-0.5 size-5 rounded-full bg-black/55 text-white opacity-0 hover:bg-black/75 focus-visible:opacity-100 group-hover/picture:opacity-100 pointer-coarse:opacity-100",
        )}
        onClick={onRemove}
        type="button"
      >
        <XIcon aria-hidden="true" className="size-3" strokeWidth={2.5} />
      </button>
    </li>
  );
}

function FileChip({ file, onRemove }: { file: ChatAttachment; onRemove: () => void }) {
  return (
    <li className="flex h-7 max-w-full animate-fade items-center gap-1.5 rounded-lg border bg-background ps-2 pe-0.5 text-xs">
      <FileTextIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
      <span className="min-w-0 max-w-44 truncate font-medium text-foreground" title={file.name}>
        {file.name}
      </span>
      <span className="shrink-0 text-secondary-label tabular-nums">{formatFileSize(file.size)}</span>
      <button
        aria-label={`Remove ${file.name}`}
        className={cn(CHIP_REMOVE, "size-5.5 rounded-md text-muted-foreground hover:bg-foreground/8 hover:text-foreground")}
        onClick={onRemove}
        type="button"
      >
        <XIcon aria-hidden="true" className="size-3" strokeWidth={2.25} />
      </button>
    </li>
  );
}

/** A server's reason does not always end like a sentence, and another one follows it here. */
const asSentence = (text: string) => (/[.!?…]$/.test(text.trim()) ? text.trim() : `${text.trim()}.`);

const PILL_ACTION =
  "flex h-6 shrink-0 items-center rounded-md px-1.5 font-medium outline-none transition-colors duration-150 hover:bg-foreground/7 focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50";

/** The message that is waiting its turn, resting just above the message box. */
function QueuedPill({
  queued,
  held,
  canSend,
  onSend,
  onEdit,
  onCancel,
}: {
  queued: QueuedMessage;
  /** The reply ended without sending it, for example after Stop. It now waits for the person. */
  held: boolean;
  canSend: boolean;
  onSend: () => void;
  onEdit: () => void;
  onCancel: () => void;
}) {
  const text = queued.content.replace(/\s+/g, " ").trim();
  const files = queued.attachments.length;
  const fileNote = files === 1 ? (queued.attachments[0]?.name ?? "1 file") : `${files} files`;
  // The last try never reached the server. The message is still here, with the reason under it.
  const failed = held && Boolean(queued.error);
  return (
    <div aria-label="Queued message" className="mb-1.5 animate-rise" role="group">
      <div className="flex min-h-8 flex-wrap items-center gap-x-1.5 gap-y-1 rounded-[0.625rem] border bg-card/75 py-1 ps-3 pe-1 text-xs">
        <p className="flex min-w-[min(10rem,100%)] flex-1 items-baseline gap-1.5">
          <span className="shrink-0 text-secondary-label">{failed ? "Not sent:" : "Queued:"}</span>
          <span className="min-w-0 truncate text-foreground" title={text || fileNote}>
            {text || fileNote}
          </span>
          {text && files > 0 && <span className="shrink-0 text-secondary-label tabular-nums">+ {fileNote}</span>}
          {queued.options.mode === "image" && <span className="shrink-0 text-secondary-label">as an image</span>}
        </p>
        {!failed && (
          <span aria-live="polite" className="sr-only">
            {held
              ? "Your queued message was not sent. Send it when you are ready."
              : "Your message is queued. It sends when this reply finishes."}
          </span>
        )}
        <div className="ms-auto flex shrink-0 items-center gap-0.5">
          {held && (
            <button className={cn(PILL_ACTION, "text-primary")} disabled={!canSend} onClick={onSend} type="button">
              {failed ? "Try again" : "Send"}
            </button>
          )}
          <button className={cn(PILL_ACTION, "text-muted-foreground hover:text-foreground")} onClick={onEdit} type="button">
            Edit
          </button>
          <button className={cn(PILL_ACTION, "text-muted-foreground hover:text-foreground")} onClick={onCancel} type="button">
            Cancel
          </button>
        </div>
      </div>
      {failed && (
        <p aria-live="polite" className="mt-1 px-3 text-[11px] leading-4">
          <span className="text-destructive-foreground">{asSentence(queued.error ?? "")}</span>{" "}
          <span className="text-secondary-label">Your message is kept here.</span>
        </p>
      )}
    </div>
  );
}

/** A steering note waiting for the active step to finish before pivoting the reply. */
function PendingSteerPill({
  steer,
  onCancel,
}: {
  steer: PendingSteer;
  onCancel?: (event: MouseEvent<HTMLButtonElement>) => void;
}) {
  const text = steer.content.replace(/\s+/g, " ").trim();
  const files = steer.attachments?.length ?? 0;
  const fileNote = files === 1 ? (steer.attachments?.[0]?.name ?? "1 file") : `${files} files`;
  return (
    <div aria-label="Guiding next step" className="mb-1.5 animate-rise" role="group">
      <div className="flex min-h-8 flex-wrap items-center gap-x-1.5 gap-y-1 rounded-[0.625rem] border border-primary/25 bg-primary-soft/55 py-1 ps-3 pe-1 text-xs">
        <p className="flex min-w-[min(10rem,100%)] flex-1 items-baseline gap-1.5">
          <span className="shrink-0 font-medium text-primary">Guiding next step:</span>
          <span className="min-w-0 truncate text-foreground" title={text || fileNote}>
            {text || fileNote}
          </span>
          {text && files > 0 && <span className="shrink-0 text-secondary-label tabular-nums">+ {fileNote}</span>}
        </p>
        {onCancel && (
          <div className="ms-auto flex shrink-0 items-center gap-0.5">
            <button
              className={cn(PILL_ACTION, "text-muted-foreground hover:text-foreground")}
              data-steer-cancel={steer.id}
              onClick={onCancel}
              type="button"
            >
              Cancel
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

/** One durable follow-up waiting in the server queue. */
function ServerQueuedRow({
  item,
  streaming,
  canSend,
  onPromote,
  onEdit,
  onCancel,
}: {
  item: QueuedFollowUp;
  streaming: boolean;
  canSend: boolean;
  onPromote?: (event: MouseEvent<HTMLButtonElement>) => void;
  onEdit: () => void;
  onCancel?: (event: MouseEvent<HTMLButtonElement>) => void;
}) {
  const text = item.content.replace(/\s+/g, " ").trim();
  const files = item.attachments?.length ?? 0;
  const fileNote = files === 1 ? (item.attachments?.[0]?.name ?? "1 file") : `${files} files`;
  const held = item.status === "held" || !streaming;
  return (
    <div aria-label="Queued follow-up" className="mb-1.5 animate-rise" role="group">
      <div className="flex min-h-8 flex-wrap items-center gap-x-1.5 gap-y-1 rounded-[0.625rem] border bg-card/75 py-1 ps-3 pe-1 text-xs">
        <p className="flex min-w-[min(10rem,100%)] flex-1 items-baseline gap-1.5">
          <span className="shrink-0 text-secondary-label">{held ? "Held:" : "Up next:"}</span>
          <span className="min-w-0 truncate text-foreground" title={text || fileNote}>
            {text || fileNote}
          </span>
          {text && files > 0 && <span className="shrink-0 text-secondary-label tabular-nums">+ {fileNote}</span>}
          {item.mode === "image" && <span className="shrink-0 text-secondary-label">as an image</span>}
        </p>
        <div className="ms-auto flex shrink-0 items-center gap-0.5">
          {onPromote && (streaming ? item.mode !== "image" : true) && (
            <button
              className={cn(PILL_ACTION, "text-primary")}
              disabled={!canSend}
              onClick={onPromote}
              type="button"
            >
              {streaming ? "Guide now" : "Send"}
            </button>
          )}
          <button className={cn(PILL_ACTION, "text-muted-foreground hover:text-foreground")} onClick={onEdit} type="button">
            Edit
          </button>
          {onCancel && (
            <button
              className={cn(PILL_ACTION, "text-muted-foreground hover:text-foreground")}
              data-queue-cancel={item.id}
              onClick={onCancel}
              type="button"
            >
              Cancel
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

/** True when focus is still on the disappearing pill or fell to the page, false if the user moved on. */
function needsComposerFocusRecovery(origin: Element | null, row: Element | null): boolean {
  const active = document.activeElement;
  if (!active || active === document.body || active === document.documentElement) return true;
  if (active === origin) return true;
  if (row?.contains(active)) return true;
  return false;
}

type PendingQueueFocus = {
  kind: "steer-cancel" | "queue-cancel" | "queue-promote";
  id: string;
  fallbackId: string | null;
  origin: Element | null;
  row: Element | null;
};

/** The message box: grows with the text, Enter sends (or guides during a reply), Shift+Enter adds a line. */
export function Composer({
  ref,
  conversationKey = NEW_CHAT_DRAFT_KEY,
  documentTurn,
  workspacePath,
  onSend,
  onStop,
  streaming,
  stopping = false,
  canSend,
  warmingLabel,
  placeholder = "Ask anything",
  modelSelector,
  imageAvailable = false,
  pictureDownload,
  visionAvailable = false,
  queued = null,
  onSendQueued,
  onTakeQueued,
  pendingSteers = [],
  onCancelSteer,
  serverQueue = [],
  onPromoteServerQueued,
  onRemoveServerQueued,
}: ComposerProps) {
  const [value, setValue] = useState(() => loadDraftText(conversationKey));
  // On for one message: the next one is an ordinary reply again unless it is switched back on.
  const [imageChoice, setImageChoice] = useState(false);
  const imageMode = imageChoice && imageAvailable;
  const [attachments, setAttachments] = useState<ChatAttachment[]>(() => loadDraftAttachments(conversationKey));
  const [sending, setSending] = useState(false);
  // Files still being read are counted in the draft store, where Enter can see the count before
  // the next render and where it follows a draft that moves to another chat. This only asks for a
  // fresh render when a read begins or ends.
  const [, readsChanged] = useState(0);
  const root = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const documentPicker = useRef<HTMLInputElement>(null);
  const scanPicker = useRef<HTMLInputElement>(null);
  const [scanProgress, setScanProgress] = useState<{ draft: string; label: string } | null>(null);
  const activeScan = useRef<AbortController | null>(null);
  useEffect(() => () => activeScan.current?.abort(), []);
  const pendingQueueFocus = useRef<PendingQueueFocus | null>(null);
  const draftKeyRef = useRef(conversationKey);
  draftKeyRef.current = conversationKey;
  const visionRef = useRef(visionAvailable);
  visionRef.current = visionAvailable;

  /**
   * Every change to the attached files goes through here. The draft store is the one list that
   * counts: it is read and written in a single step, so two batches of files that finish reading
   * at the same moment each add to the other instead of replacing it. The chips follow from it.
   */
  const commitFiles = (key: string, update: (current: ChatAttachment[]) => ChatAttachment[]) => {
    const next = updateDraftAttachments(key, update);
    if (key === draftKeyRef.current) setAttachments(next);
    return next;
  };

  /** Adds files to a draft, and says so when the message has no room for some of them. */
  const attach = (key: string, added: readonly ChatAttachment[], first = false) => {
    const { attachments: next, problems } = addDraftAttachments(key, added, { first });
    if (key === draftKeyRef.current) setAttachments(next);
    for (const problem of problems) showToast(problem);
  };

  // Swap drafts cleanly when switching conversations so unsent text and files never bleed across chats.
  const loadedKey = useRef(conversationKey);
  useEffect(() => {
    if (loadedKey.current === conversationKey) return;
    loadedKey.current = conversationKey;
    pendingQueueFocus.current = null;
    setValue(loadDraftText(conversationKey));
    setAttachments(loadDraftAttachments(conversationKey));
    setImageChoice(false);
  }, [conversationKey]);

  // Clear any armed queue/steer focus recovery as soon as focus intentionally moves outside that pill.
  useEffect(() => {
    const onFocusIn = (event: FocusEvent) => {
      const pending = pendingQueueFocus.current;
      if (!pending) return;
      const target = event.target instanceof Element ? event.target : null;
      if (!target || target === pending.origin || pending.row?.contains(target)) return;
      pendingQueueFocus.current = null;
    };
    document.addEventListener("focusin", onFocusIn);
    return () => document.removeEventListener("focusin", onFocusIn);
  }, []);

  /** Arms focus recovery when the clicked pill itself holds focus, and disarms if the action rejects/returns false. */
  const runQueueRowAction = (
    event: MouseEvent<HTMLButtonElement>,
    kind: PendingQueueFocus["kind"],
    id: string,
    fallbackId: string | null,
    action: () => Promise<boolean | void> | boolean | void,
  ) => {
    const button = event.currentTarget;
    const row = button.closest('[role="group"]');
    const hadFocus = Boolean(row?.contains(document.activeElement));
    if (hadFocus) {
      pendingQueueFocus.current = { kind, id, fallbackId, origin: button, row };
    }
    const clearIfStillArmed = () => {
      if (pendingQueueFocus.current?.id === id && pendingQueueFocus.current.kind === kind) {
        pendingQueueFocus.current = null;
      }
    };
    try {
      const result = action();
      if (result === false) {
        clearIfStillArmed();
      } else if (result && typeof (result as Promise<boolean | void>).then === "function") {
        void (result as Promise<boolean | void>).then(
          (ok) => {
            if (ok === false) clearIfStillArmed();
          },
          clearIfStillArmed,
        );
      }
    } catch (error) {
      clearIfStillArmed();
      throw error;
    }
  };

  // Cancelling or promoting a steering note or queued follow-up removes the focused button.
  // Restore focus to the neighbouring pill or the message box once that row is gone, unless
  // the person moved focus elsewhere while an async request was running.
  useLayoutEffect(() => {
    const pending = pendingQueueFocus.current;
    if (!pending) return;
    const stillPresent =
      pending.kind === "steer-cancel"
        ? pendingSteers.some((item) => item.id === pending.id)
        : serverQueue.some((item) => item.id === pending.id);
    if (stillPresent) {
      if (!needsComposerFocusRecovery(pending.origin, pending.row)) {
        pendingQueueFocus.current = null;
      }
      return;
    }
    pendingQueueFocus.current = null;
    if (!needsComposerFocusRecovery(pending.origin, pending.row)) return;
    if (pending.kind === "steer-cancel" && pending.fallbackId) {
      const target = [...(root.current?.querySelectorAll<HTMLButtonElement>("[data-steer-cancel]") ?? [])].find(
        (button) => button.dataset.steerCancel === pending.fallbackId,
      );
      if (target) {
        target.focus();
        return;
      }
    } else if (pending.kind === "queue-cancel" && pending.fallbackId) {
      const target = [...(root.current?.querySelectorAll<HTMLButtonElement>("[data-queue-cancel]") ?? [])].find(
        (button) => button.dataset.queueCancel === pending.fallbackId,
      );
      if (target) {
        target.focus();
        return;
      }
    }
    field.current?.focus();
  }, [pendingSteers, serverQueue]);

  const updateValue = (next: string) => {
    setValue(next);
    saveDraftText(draftKeyRef.current, next);
  };

  // Dictated words land after whatever was in the box when listening began.
  const spokenAfter = useRef("");
  const dictation = useDictation({
    insideDesktopApp: isDesktop,
    onText: (spoken) => updateValue(joinDictation(spokenAfter.current, spoken)),
    onProblem: showToast,
  });
  const stopListening = dictation.cancel;
  // The microphone never follows the person into another conversation.
  useEffect(() => stopListening, [conversationKey, stopListening]);

  const addFiles = (files: readonly File[], scan = false, draft = draftKeyRef.current) => {
    if (scan && activeScan.current) { showToast("Finish reading the current scan first."); return; }

    if (files.length === 0) return;
    const scanningPicture = scan && files.some((file) => !isDocumentFile(file));
    const controller = scan ? new AbortController() : null;
    if (controller) {
      activeScan.current = controller;
      setScanProgress({ draft, label: scanningPicture ? "Reading text from picture" : "Opening scanned PDF" });
    }
    // The read knows which draft its files belong to, even if that draft moves to a new chat
    // before the files are ready.
    const read = beginDraftRead(draft, files.length, files.filter((file) => scan || isDocumentFile(file)).length);
    readsChanged((count) => count + 1);
    // The files attached right now only help the read skip what is plainly a repeat. Whether each
    // new file fits is decided afresh below, against whatever is attached when the read is done.
    void readAttachments(files, loadDraftAttachments(read.key), {
      visionAvailable: visionRef.current,
      offerScan: (file) => showToast(`“${file.name}” appears to be a scanned PDF.`, {
        detail: "Read English text privately on this computer.",
        durationMs: 30_000,
        action: { label: "Read scanned pages", onAction: () => {
          if (read.key === draftKeyRef.current) addFiles([file], true, read.key);
          else showToast("Return to the original chat and attach the scan again.");
        } },
      }),
      offerImageOcr: (file) => showToast(`“${file.name}” can't be viewed by the active model.`, {
        detail: "Read English text privately on this computer, or switch to a vision model.",
        durationMs: 30_000,
        action: { label: "Read text offline", onAction: () => {
          if (read.key === draftKeyRef.current) addFiles([file], true, read.key);
          else showToast("Return to the original chat and attach the picture again.");
        } },
      }),
      scanPdf: scan ? async (file) => {
        const { readScannedPdf } = await import("~/lib/scannedPdf");
        return readScannedPdf(file, (page, total) => setScanProgress({ draft: read.key, label: `Reading scan · page ${page} of ${total}` }), controller?.signal);
      } : undefined,
      scanImage: scan ? async (file) => {
        const { readImageText } = await import("~/lib/scannedPdf");
        setScanProgress({ draft: read.key, label: `Reading text · ${file.name}` });
        return readImageText(file, controller?.signal);
      } : undefined,
    })
      .then(({ attachments: added, problems }) => {
        for (const problem of problems) showToast(problem);
        if (added.length === 0) return;
        attach(read.key, added);
        if (read.key === draftKeyRef.current) field.current?.focus();
      })
      .catch(() => showToast("Those files couldn't be read. Try attaching them again."))
      .finally(() => {
        if (scan) { activeScan.current = null; setScanProgress(null); }
        read();
        readsChanged((count) => count + 1);
      });
  };

  useImperativeHandle(ref, () => ({
    focus: () => field.current?.focus(),
    addFiles,
    chooseScannedPdf: () => scanPicker.current?.click(),
    chooseDocument: () => {
      if (attachments.length >= MAX_ATTACHMENTS) {
        showToast(`Up to ${MAX_ATTACHMENTS} files per message`);
        return;
      }
      documentPicker.current?.click();
    },
    composePicture: () => {
      setImageChoice(true);
      field.current?.focus();
    },
  }));

  useLayoutEffect(() => {
    if (field.current) fitField(field.current);
  }, [value]);

  useEffect(() => {
    field.current?.focus();
  }, []);

  const [detachedTurn, setDetachedTurn] = useState<string>();
  const followUp = documentTurn && documentTurn.id !== detachedTurn && !streaming && !imageMode
    ? documentTurn.attachments : undefined;
  const hasDraft = value.trim().length > 0 || attachments.length > 0;
  const filesInFlight = draftReadsInFlight(conversationKey);
  const readingCount = draftDocumentsInFlight(conversationKey);
  // During a reply the message is queued instead, so the box never has to wait for the answer.
  // A file still being read holds the message back, so it never leaves without one it was given.
  const ready = hasDraft && canSend && !sending && filesInFlight === 0;
  const full = attachments.length >= MAX_ATTACHMENTS;

  const removeFile = (file: ChatAttachment) => {
    commitFiles(draftKeyRef.current, (current) => current.filter((entry) => entry !== file));
    field.current?.focus();
  };

  const readPictureText = async (file: ChatAttachment) => {
    if (!file.dataUrl || activeScan.current) {
      if (activeScan.current) showToast("Finish reading the current scan first.");
      return;
    }
    const draft = draftKeyRef.current;
    try {
      const response = await fetch(file.dataUrl);
      const blob = await response.blob();
      const imageFile = new File([blob], file.name, { type: file.mimeType || blob.type || "image/png" });
      addFiles([imageFile], true, draft);
    } catch {
      showToast(`“${file.name}” couldn't be read.`);
    }
  };

  /** Brings the waiting message back into the box, ahead of anything typed since. */
  const editQueued = () => {
    const taken = onTakeQueued?.();
    if (!taken) return;
    dictation.cancel();
    updateValue([taken.content, value].filter((part) => part.trim()).join("\n\n"));
    // The waiting message's files come first, as they would have been sent.
    attach(draftKeyRef.current, taken.attachments, true);
    if (taken.options.mode === "image") setImageChoice(true);
    window.requestAnimationFrame(() => {
      const element = field.current;
      if (!element) return;
      element.focus();
      element.setSelectionRange(element.value.length, element.value.length);
    });
  };

  const editServerQueued = async (item: QueuedFollowUp) => {
    const originKey = draftKeyRef.current;
    const removeQueued = onRemoveServerQueued;
    // Hydrate persisted queued images into data URLs before removing the queued item from the server,
    // so editing a follow-up with a picture keeps the image bytes intact and resubmits cleanly.
    let restoredAttachments = item.attachments ?? [];
    if (restoredAttachments.some((file) => file.kind === "image" && !file.dataUrl)) {
      try {
        restoredAttachments = await Promise.all(
          restoredAttachments.map(async (file) => {
            if (file.kind !== "image" || file.dataUrl) return file;
            if (!file.imageUrl) throw new Error("Missing image payload");
            const response = await fetch(resolveApiUrl(file.imageUrl));
            if (!response.ok) throw new Error(`Could not load queued image (${response.status})`);
            const blob = await response.blob();
            const dataUrl = await new Promise<string>((resolve, reject) => {
              const reader = new FileReader();
              reader.onload = () => (typeof reader.result === "string" ? resolve(reader.result) : reject(new Error("Unreadable image")));
              reader.onerror = () => reject(reader.error ?? new Error("Unreadable image"));
              reader.readAsDataURL(blob);
            });
            return { ...file, dataUrl };
          }),
        );
      } catch {
        showToast("Could not restore the attached picture for editing.", { detail: "Try again." });
        return;
      }
    }
    removeQueued?.(item.id);
    const mergedText = [item.content, loadDraftText(originKey)].filter((part) => part.trim()).join("\n\n");
    saveDraftText(originKey, mergedText);
    if (restoredAttachments.length) attach(originKey, restoredAttachments, true);
    if (draftKeyRef.current !== originKey) return;
    dictation.cancel();
    setValue(mergedText);
    if (item.mode === "image") setImageChoice(true);
    window.requestAnimationFrame(() => {
      if (draftKeyRef.current !== originKey) return;
      const element = field.current;
      if (!element) return;
      element.focus();
      element.setSelectionRange(element.value.length, element.value.length);
    });
  };

  const toggleDictation = () => {
    if (dictation.listening) dictation.stop();
    else if (dictation.starting) dictation.cancel();
    else {
      spokenAfter.current = value;
      dictation.start();
    }
    field.current?.focus();
  };

  const submit = async (requestedDelivery?: "steer" | "queue") => {
    const submitKey = draftKeyRef.current;
    // Asked of the count itself, not of the last render: Enter can follow a drop within one frame.
    if (!ready || draftReadsInFlight(submitKey) > 0) return;
    const text = value.trim();
    // The list that counts, which already holds anything a read finished adding a moment ago.
    const draftFiles = loadDraftAttachments(submitKey);
    const files = !draftFiles.length && followUp?.length && text ? followUp : draftFiles;
    if (!text && files.length === 0) return;
    // A picture attached while another model was in use is not sent to one that cannot see it.
    if (!visionRef.current && files.some(isImageAttachment)) {
      showToast(VISION_UNAVAILABLE_NOTICE, { detail: "Remove the picture to send this message." });
      return;
    }
    dictation.cancel();
    const asImage = imageMode;
    const delivery: "steer" | "queue" | undefined = streaming
      ? asImage
        ? "queue"
        : (requestedDelivery ?? "steer")
      : undefined;
    clearDraft(submitKey);
    setValue("");
    setAttachments([]);
    setImageChoice(false);
    setSending(true);
    try {
      const sendOptions: SendOptions | undefined =
        asImage || delivery
          ? {
              ...(asImage ? { mode: "image" as const } : {}),
              ...(delivery ? { delivery } : {}),
            }
          : undefined;
      const accepted = await onSend(text, files, sendOptions);
      // Put everything back if nothing was sent, unless the person has started a new draft.
      if (accepted === false) {
        if (!loadDraftText(submitKey)) saveDraftText(submitKey, text);
        commitFiles(submitKey, (current) => (current.length > 0 ? current : draftFiles));
        if (draftKeyRef.current === submitKey) {
          setValue((current) => current || text);
          setImageChoice(asImage);
        }
      }
    } finally {
      setSending(false);
      field.current?.focus();
    }
  };

  const primaryStreamingLabel = imageMode ? "Paint when this reply finishes" : "Guide this reply";
  const sendButton = (
    <button
      aria-label={streaming ? primaryStreamingLabel : "Send"}
      className={cn(
        "flex size-7 shrink-0 items-center justify-center rounded-[6px] border border-transparent outline-none transition-[background-color,color,scale] duration-150 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-card",
        ready
          ? "bg-primary text-primary-foreground hover:bg-primary-hover active:scale-[0.96]"
          : "bg-foreground/7 text-muted-foreground/65",
      )}
      disabled={!ready}
      onClick={() => void submit()}
      type="button"
    >
      <ArrowUpIcon aria-hidden="true" className="size-3.5" strokeWidth={2.25} />
    </button>
  );

  const queueAfterButton = (
    <button
      aria-label="Send when this reply finishes"
      className={cn(
        "flex size-7 shrink-0 items-center justify-center rounded-[6px] border border-transparent outline-none transition-[background-color,color,scale] duration-150 focus-visible:ring-2 focus-visible:ring-ring",
        ready
          ? "text-muted-foreground hover:bg-accent hover:text-foreground active:scale-[0.96]"
          : "text-muted-foreground/45",
      )}
      disabled={!ready}
      onClick={() => void submit("queue")}
      type="button"
    >
      <ClockIcon aria-hidden="true" className="size-3.5" />
    </button>
  );

  const stopButton = (
    <button
      aria-label={stopping ? "Stopping" : "Stop"}
      className="flex size-7 shrink-0 items-center justify-center rounded-[6px] border border-transparent bg-foreground text-background outline-none transition-[scale,opacity] duration-150 hover:opacity-85 active:scale-[0.96] focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-card disabled:opacity-65"
      disabled={stopping}
      onClick={onStop}
      type="button"
    >
      {stopping ? (
        <Spinner aria-hidden="true" size="xs" />
      ) : (
        <SquareIcon aria-hidden="true" className="size-3 fill-current" strokeWidth={0} />
      )}
    </button>
  );

  return (
    <div className="app-no-drag" ref={root}>
      {pendingSteers.map((steer, index) => (
        <PendingSteerPill
          key={steer.id}
          onCancel={
            onCancelSteer
              ? (event) =>
                  runQueueRowAction(
                    event,
                    "steer-cancel",
                    steer.id,
                    pendingSteers[index + 1]?.id ?? pendingSteers[index - 1]?.id ?? null,
                    () => onCancelSteer(steer.id),
                  )
              : undefined
          }
          steer={steer}
        />
      ))}
      {serverQueue.map((item, index) => (
        <ServerQueuedRow
          canSend={canSend}
          item={item}
          key={item.id}
          onCancel={
            onRemoveServerQueued
              ? (event) =>
                  runQueueRowAction(
                    event,
                    "queue-cancel",
                    item.id,
                    serverQueue[index + 1]?.id ?? serverQueue[index - 1]?.id ?? null,
                    () => onRemoveServerQueued(item.id),
                  )
              : undefined
          }
          onEdit={() => editServerQueued(item)}
          onPromote={
            onPromoteServerQueued
              ? (event) =>
                  runQueueRowAction(event, "queue-promote", item.id, null, () => onPromoteServerQueued(item.id))
              : undefined
          }
          streaming={streaming}
        />
      ))}
      {/* A message on its way is already shown in the conversation, so it is not listed twice. */}
      {queued && !queued.sending && (
        <QueuedPill
          canSend={canSend}
          held={!streaming}
          onCancel={() => {
            onTakeQueued?.();
            field.current?.focus();
          }}
          onEdit={editQueued}
          onSend={() => onSendQueued?.()}
          queued={queued}
        />
      )}
    <div
      className="composer-surface relative"
      onClick={(event) => {
        // A click on the card's padding lands in the field, as it would in a native text box.
        if (event.target === event.currentTarget) field.current?.focus();
      }}
    >
      {followUp?.length && !attachments.length && documentTurn ? (
        <div className="flex items-center justify-between gap-2 px-3 pt-2 text-xs text-muted-foreground">
          <span title={followUp.map(f => f.name).join("\n")}>Using {followUp.length} saved {followUp.length === 1 ? "excerpt" : "excerpts"} for this reply</span>
          <button type="button" className="shrink-0 text-primary hover:underline" onClick={() => setDetachedTurn(documentTurn.id)}>Stop using excerpts</button>
        </div>
      ) : null}
      {imageMode && pictureDownload && <p role="status" className="px-3 pt-2 text-xs text-muted-foreground">{pictureDownload}</p>}
      {dictation.setupDetail && (dictation.starting || dictation.listening || dictation.transcribing) && (
        <p className="px-3 pt-2 text-xs text-muted-foreground" role="status">
          {dictation.transcribing ? "Preparing local dictation…" : dictation.setupDetail}
        </p>
      )}
      {(attachments.length > 0 || readingCount > 0) && (
        <ul aria-label="Attached files" className="flex flex-wrap items-end gap-1.5 px-3 pt-3">
          {attachments.map((file, index) =>
            // Two different files can share a name and a size, so the position keeps the keys apart.
            isImageAttachment(file) ? (
              <PictureChip
                file={file}
                key={`${index}:${file.name}:${file.size}`}
                onReadText={attachments.length < MAX_ATTACHMENTS ? () => void readPictureText(file) : undefined}
                onRemove={() => removeFile(file)}
              />
            ) : (
              <FileChip file={file} key={`${index}:${file.name}:${file.size}`} onRemove={() => removeFile(file)} />
            ),
          )}
          {readingCount > 0 && (
            <li
              aria-live="polite"
              className="flex h-7 animate-fade items-center gap-1.5 rounded-lg border border-dashed bg-background px-2 text-muted-foreground text-xs"
            >
              <Spinner size="xs" />
              {scanProgress?.draft === conversationKey ? scanProgress.label : readingCount === 1 ? "Reading document" : `Reading ${readingCount} documents`}…
              {scanProgress?.draft === conversationKey && <button aria-label="Stop reading scan" className="rounded p-0.5 hover:bg-muted focus-visible:ring-2" onClick={() => activeScan.current?.abort()} type="button"><XIcon className="size-3" /></button>}
            </li>
          )}
        </ul>
      )}

      <label className="sr-only" htmlFor="composer-field">
        Message
      </label>
      <textarea
        className="scroll-quiet block max-h-56 min-h-[3.25rem] w-full resize-none bg-transparent px-4 pt-3.5 pb-1 text-[0.9375rem] text-foreground leading-[1.55] outline-none placeholder:text-placeholder"
        id="composer-field"
        onChange={(event) => {
          // Typing takes over from dictation, so spoken words (including in-flight local transcription)
          // never overwrite manual edits.
          if (dictation.starting || dictation.listening || dictation.transcribing) dictation.cancel();
          updateValue(event.target.value);
        }}
        onKeyDown={(event) => {
          // Enter confirms a suggestion while composing in an input method, so leave it alone then.
          if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
          event.preventDefault();
          void submit(streaming && event.altKey ? "queue" : undefined);
        }}
        onPaste={(event) => {
          // A file copied in Finder or Explorer attaches. Very long text pastes become a tidy file chip.
          const files = Array.from(event.clipboardData.files);
          if (files.length > 0) {
            event.preventDefault();
            addFiles(files);
            return;
          }
          const pastedText = event.clipboardData.getData("text/plain");
          const pastedFile = createPastedTextAttachment(pastedText, loadDraftAttachments(draftKeyRef.current));
          if (!pastedFile) return;
          event.preventDefault();
          const next = commitFiles(draftKeyRef.current, (current) => mergeAttachments(current, [pastedFile]).attachments);
          if (next.includes(pastedFile)) showToast(`Long paste attached as ${pastedFile.name}`);
        }}
        placeholder={imageMode ? "Describe the image you'd like" : placeholder}
        ref={field}
        rows={1}
        value={value}
      />

      <input aria-hidden="true" className="hidden" ref={scanPicker} type="file" accept=".pdf,application/pdf" tabIndex={-1}
        onChange={(event) => { addFiles(Array.from(event.target.files ?? []), true); event.target.value = ""; }} />
      <input
        accept={attachmentAccept(false)}
        aria-hidden="true"
        className="hidden"
        multiple
        onChange={(event) => {
          const files = Array.from(event.target.files ?? []);
          if (files.length > 0) {
            setImageChoice(false);
            addFiles(files);
            field.current?.focus();
          }
          event.target.value = "";
        }}
        ref={documentPicker}
        tabIndex={-1}
        type="file"
      />
      <input
        accept={attachmentAccept(visionAvailable)}
        aria-hidden="true"
        className="hidden"
        multiple
        onChange={(event) => {
          addFiles(Array.from(event.target.files ?? []));
          // Cleared so choosing the same file again still counts as a change.
          event.target.value = "";
        }}
        ref={picker}
        tabIndex={-1}
        type="file"
      />

      <div
        className="flex items-center justify-between gap-2 px-2 pt-1 pb-2 narrow:flex-wrap narrow:gap-y-1.5"
        data-slot="composer-toolbar"
      >
        <div className="flex min-w-0 items-center gap-0.5 narrow:max-w-full narrow:flex-wrap">
          <IconButton
            className="rounded-[6px] before:rounded-[6px] active:scale-[0.96]"
            disabled={full}
            label={
              full
                ? `Up to ${MAX_ATTACHMENTS} files per message`
                : visionAvailable
                  ? "Attach files or pictures"
                  : "Attach files"
            }
            onClick={() => picker.current?.click()}
            size="icon"
            tooltipSide="top"
            variant="ghost-muted"
          >
            <PaperclipIcon />
          </IconButton>

          <DocumentLibrary key={conversationKey} draft={value}
            workspace={workspacePath ? { conversationId: conversationKey, path: workspacePath } : null} disabled={streaming || sending || attachments.length > 0 || filesInFlight > 0}
            onUse={(query, files) => {
              updateValue(query);
              setImageChoice(false);
              attach(draftKeyRef.current, files);
            }} />
          {modelSelector}

          {imageAvailable && (
            <Tooltip>
              <TooltipTrigger
                aria-label="Create an image"
                aria-pressed={imageMode}
                className={cn(
                  "flex h-7 shrink-0 animate-fade items-center gap-1.5 rounded-[6px] px-2 font-medium text-[0.8125rem] outline-none transition-[background-color,color,scale] duration-150 active:scale-[0.96] focus-visible:ring-2 focus-visible:ring-ring",
                  imageMode
                    ? "bg-highlight-soft text-highlight-foreground hover:bg-highlight/18"
                    : "text-muted-foreground hover:bg-accent hover:text-foreground",
                )}
                onClick={() => {
                  setImageChoice((on) => !on);
                  field.current?.focus();
                }}
              >
                <PaletteIcon aria-hidden="true" className="size-3.5" />
                Image
              </TooltipTrigger>
              <TooltipPopup side="top">
                {imageMode ? "Your next message will be painted" : pictureDownload ?? "Paint a picture on this computer"}
              </TooltipPopup>
            </Tooltip>
          )}

          {warmingLabel && (
            <span
              aria-live="polite"
              className="ms-1.5 flex min-w-0 animate-fade items-center gap-1.5 text-muted-foreground text-xs"
            >
              <Spinner size="xs" />
              <span className="truncate">{warmingLabel}…</span>
            </span>
          )}
        </div>

        <div className="ms-auto flex shrink-0 items-center gap-1">
          {dictation.support !== "none" && (
            <Tooltip>
              <TooltipTrigger
                aria-label={
                  dictation.transcribing
                    ? "Transcribing voice"
                    : dictation.listening
                      ? "Stop dictating"
                      : dictation.starting
                        ? "Cancel dictation"
                        : "Dictate"
                }
                aria-description={dictation.setupDetail ?? undefined}
                aria-pressed={dictation.listening || dictation.starting}
                className={cn(
                  "relative flex size-7 shrink-0 items-center justify-center rounded-[6px] outline-none transition-[background-color,color,scale] duration-150 active:scale-[0.96] focus-visible:ring-2 focus-visible:ring-ring aria-disabled:cursor-default aria-disabled:opacity-60",
                  dictation.listening || dictation.starting
                    ? "bg-highlight-soft text-highlight-foreground"
                    : "text-muted-foreground hover:bg-accent hover:text-foreground",
                )}
                // On a Base UI trigger, `disabled` hides the tooltip and leaves the button live, so mark it busy instead.
                aria-disabled={dictation.transcribing || undefined}
                onClick={() => {
                  if (!dictation.transcribing) toggleDictation();
                }}
              >
                {dictation.listening && (
                  <span
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-0 animate-pulse rounded-[6px] ring-2 ring-highlight/45"
                  />
                )}
                {dictation.transcribing ? (
                  <Spinner size="xs" />
                ) : (
                  <MicIcon aria-hidden="true" className="size-3.5" />
                )}
              </TooltipTrigger>
              <TooltipPopup side="top">
                {dictation.transcribing
                  ? "Transcribing locally…"
                  : dictation.listening
                    ? "Listening. Click to stop"
                    : dictation.starting
                      ? "Waiting for the microphone. Click to cancel"
                    : dictation.support === "local"
                      ? dictation.setupDetail ?? "Dictate privately on this computer"
                      : "Dictate with your browser's speech service"}
              </TooltipPopup>
            </Tooltip>
          )}
        {/* During a reply, Send guides this reply by default, with a quiet option to queue for after.
            Draft actions appear to the left of Stop so Stop stays anchored at the right corner. */}
        {!streaming ? (
          sendButton
        ) : (
          <>
            {hasDraft && (
              <>
                {!imageMode && (
                  <Tooltip>
                    <TooltipTrigger render={queueAfterButton} />
                    <TooltipPopup side="top">
                      <span className="flex items-center gap-2">
                        Send after this reply
                        <kbd className="-me-1 font-medium font-sans text-[11px] text-muted-foreground">
                          {isMac ? "⌥Enter" : "Alt+Enter"}
                        </kbd>
                      </span>
                    </TooltipPopup>
                  </Tooltip>
                )}
                <Tooltip>
                  <TooltipTrigger render={sendButton} />
                  <TooltipPopup side="top">
                    <span className="flex items-center gap-2">
                      {primaryStreamingLabel}
                      <kbd className="-me-1 font-medium font-sans text-[11px] text-muted-foreground">Enter</kbd>
                    </span>
                  </TooltipPopup>
                </Tooltip>
              </>
            )}
            <Tooltip>
              <TooltipTrigger render={stopButton} />
              <TooltipPopup side="top">
                {stopping ? (
                  "Stopping…"
                ) : (
                  <span className="flex items-center gap-2">
                    Stop
                    <kbd className="-me-1 font-medium font-sans text-[11px] text-muted-foreground">Esc</kbd>
                  </span>
                )}
              </TooltipPopup>
            </Tooltip>
          </>
        )}
        </div>
      </div>
    </div>
    </div>
  );
}
