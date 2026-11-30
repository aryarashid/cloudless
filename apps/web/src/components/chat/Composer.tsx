import type { ChatAttachment } from "@cloudless/shared";
import {
  ArrowUpIcon,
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
  type ReactNode,
  type Ref,
} from "react";

import { IconButton } from "~/components/ui/icon-button";
import { Spinner } from "~/components/ui/spinner";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import {
  ATTACHMENT_ACCEPT,
  createPastedTextAttachment,
  formatFileSize,
  isDocumentFile,
  isImageAttachment,
  MAX_ATTACHMENTS,
  readAttachments,
} from "~/lib/attachments";
import type { QueuedMessage } from "~/lib/chatStore";
import { joinDictation, useDictation } from "~/lib/dictation";
import {
  clearDraft,
  loadDraftAttachments,
  loadDraftText,
  NEW_CHAT_DRAFT_KEY,
  saveDraftAttachments,
  saveDraftText,
} from "~/lib/draftStore";
import { showToast } from "~/lib/toast";
import { cn, isDesktop } from "~/lib/utils";

const MAX_HEIGHT = 224;

export interface ComposerHandle {
  focus: () => void;
  /** Attaches files that were dropped onto the window. */
  addFiles: (files: readonly File[]) => void;
}

/** What kind of turn to send. Left out for an ordinary message. */
export interface SendOptions {
  /** Paint a picture from the text instead of answering it. */
  mode?: "image";
}

export interface ComposerProps {
  ref?: Ref<ComposerHandle>;
  /** Identifies the open conversation so unsent drafts stay isolated per chat. */
  conversationKey?: string;
  /** Sends the message. Return false to keep the draft, for example when the send could not start. */
  onSend: (
    text: string,
    attachments: ChatAttachment[],
    options?: SendOptions,
  ) => Promise<boolean | void> | boolean | void;
  onStop: () => void;
  /** A reply is being written. Stop is offered, and anything sent now waits for the reply to finish. */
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
  /** A message written during a reply, waiting for that reply to finish. */
  queued?: QueuedMessage | null;
  /** Sends the waiting message now. Offered once the reply has ended without sending it. */
  onSendQueued?: () => void;
  /** Takes the waiting message out of the queue and hands it back, to be edited or dropped. */
  onTakeQueued?: () => QueuedMessage | null;
}

const CHIP_REMOVE =
  "flex shrink-0 items-center justify-center outline-none transition-[background-color,color,opacity] duration-150 focus-visible:ring-2 focus-visible:ring-ring";

/** A picture the model will look at, shown as itself. */
function PictureChip({ file, onRemove }: { file: ChatAttachment; onRemove: () => void }) {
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
  return (
    <div
      aria-label="Queued message"
      className="mb-1.5 flex h-8 animate-rise items-center gap-1.5 rounded-[0.625rem] border bg-card/75 ps-3 pe-1 text-xs"
      role="group"
    >
      <p className="flex min-w-0 flex-1 items-baseline gap-1.5">
        <span className="shrink-0 text-secondary-label">Queued:</span>
        <span className="min-w-0 truncate text-foreground" title={text || fileNote}>
          {text || fileNote}
        </span>
        {text && files > 0 && <span className="shrink-0 text-secondary-label tabular-nums">+ {fileNote}</span>}
        {queued.options.mode === "image" && <span className="shrink-0 text-secondary-label">as an image</span>}
      </p>
      <span aria-live="polite" className="sr-only">
        {held
          ? "Your queued message was not sent. Send it when you are ready."
          : "Your message is queued. It sends when this reply finishes."}
      </span>
      {held && (
        <button className={cn(PILL_ACTION, "text-primary")} disabled={!canSend} onClick={onSend} type="button">
          Send
        </button>
      )}
      <button className={cn(PILL_ACTION, "text-muted-foreground hover:text-foreground")} onClick={onEdit} type="button">
        Edit
      </button>
      <button className={cn(PILL_ACTION, "text-muted-foreground hover:text-foreground")} onClick={onCancel} type="button">
        Cancel
      </button>
    </div>
  );
}

/** The message box: grows with the text, Enter sends, Shift+Enter adds a line. */
export function Composer({
  ref,
  conversationKey = NEW_CHAT_DRAFT_KEY,
  onSend,
  onStop,
  streaming,
  stopping = false,
  canSend,
  warmingLabel,
  placeholder = "Ask anything",
  modelSelector,
  imageAvailable = false,
  queued = null,
  onSendQueued,
  onTakeQueued,
}: ComposerProps) {
  const [value, setValue] = useState(() => loadDraftText(conversationKey));
  // On for one message: the next one is an ordinary reply again unless it is switched back on.
  const [imageChoice, setImageChoice] = useState(false);
  const imageMode = imageChoice && imageAvailable;
  const [attachments, setAttachments] = useState<ChatAttachment[]>(() => loadDraftAttachments(conversationKey));
  const [sending, setSending] = useState(false);
  // PDF, Word and Excel files still being read, counted per conversation.
  const [reading, setReading] = useState<Readonly<Record<string, number>>>({});
  const field = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const draftKeyRef = useRef(conversationKey);
  draftKeyRef.current = conversationKey;
  // Read by `addFiles`, which can run again before the first batch has been read.
  const attached = useRef(attachments);
  attached.current = attachments;

  // Swap drafts cleanly when switching conversations so unsent text and files never bleed across chats.
  const loadedKey = useRef(conversationKey);
  useEffect(() => {
    if (loadedKey.current === conversationKey) return;
    loadedKey.current = conversationKey;
    setValue(loadDraftText(conversationKey));
    setAttachments(loadDraftAttachments(conversationKey));
    setImageChoice(false);
  }, [conversationKey]);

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

  const addFiles = (files: readonly File[]) => {
    if (files.length === 0) return;
    const targetKey = draftKeyRef.current;
    const documents = files.filter(isDocumentFile).length;
    const countReading = (change: number) => {
      if (documents === 0) return;
      setReading((all) => ({ ...all, [targetKey]: Math.max(0, (all[targetKey] ?? 0) + change) }));
    };
    countReading(documents);
    void readAttachments(files, attached.current)
      .then(({ attachments: added, problems }) => {
        for (const problem of problems) showToast(problem);
        if (added.length === 0) return;
        const base = targetKey === draftKeyRef.current ? attached.current : loadDraftAttachments(targetKey);
        const names = new Set(base.map((file) => `${file.name}:${file.size}`));
        const fresh = added.filter((file) => !names.has(`${file.name}:${file.size}`));
        const next = [...base, ...fresh].slice(0, MAX_ATTACHMENTS);
        saveDraftAttachments(targetKey, next);
        if (targetKey === draftKeyRef.current) {
          setAttachments(next);
          field.current?.focus();
        }
      })
      .finally(() => countReading(-documents));
  };

  useImperativeHandle(ref, () => ({ focus: () => field.current?.focus(), addFiles }));

  // Fit the field to its text, up to a limit, after which it scrolls.
  useLayoutEffect(() => {
    const element = field.current;
    if (!element) return;
    element.style.height = "auto";
    const next = Math.min(element.scrollHeight, MAX_HEIGHT);
    element.style.height = `${next}px`;
    element.style.overflowY = element.scrollHeight > MAX_HEIGHT ? "auto" : "hidden";
  }, [value]);

  useEffect(() => {
    field.current?.focus();
  }, []);

  const hasDraft = value.trim().length > 0 || attachments.length > 0;
  const readingCount = reading[conversationKey] ?? 0;
  // During a reply the message is queued instead, so the box never has to wait for the answer.
  const ready = hasDraft && canSend && !sending && readingCount === 0;
  const full = attachments.length >= MAX_ATTACHMENTS;

  const removeFile = (file: ChatAttachment) => {
    setAttachments((current) => {
      const next = current.filter((entry) => entry !== file);
      saveDraftAttachments(draftKeyRef.current, next);
      return next;
    });
    field.current?.focus();
  };

  /** Brings the waiting message back into the box, ahead of anything typed since. */
  const editQueued = () => {
    const taken = onTakeQueued?.();
    if (!taken) return;
    dictation.cancel();
    const names = new Set(taken.attachments.map((file) => `${file.name}:${file.size}`));
    const files = [...taken.attachments, ...attachments.filter((file) => !names.has(`${file.name}:${file.size}`))];
    if (files.length > MAX_ATTACHMENTS) showToast(`A message carries up to ${MAX_ATTACHMENTS} files, so the newest were left off.`);
    const next = files.slice(0, MAX_ATTACHMENTS);
    updateValue([taken.content, value].filter((part) => part.trim()).join("\n\n"));
    saveDraftAttachments(draftKeyRef.current, next);
    setAttachments(next);
    if (taken.options.mode === "image") setImageChoice(true);
    window.requestAnimationFrame(() => {
      const element = field.current;
      if (!element) return;
      element.focus();
      element.setSelectionRange(element.value.length, element.value.length);
    });
  };

  const toggleDictation = () => {
    if (dictation.listening) dictation.stop();
    else {
      spokenAfter.current = value;
      dictation.start();
    }
    field.current?.focus();
  };

  const submit = async () => {
    if (!ready) return;
    dictation.cancel();
    const submitKey = draftKeyRef.current;
    const text = value.trim();
    const files = attachments;
    const asImage = imageMode;
    clearDraft(submitKey);
    setValue("");
    setAttachments([]);
    setImageChoice(false);
    setSending(true);
    try {
      const accepted = await onSend(text, files, asImage ? { mode: "image" } : undefined);
      // Put everything back if nothing was sent, unless the person has started a new draft.
      if (accepted === false) {
        if (!loadDraftText(submitKey)) saveDraftText(submitKey, text);
        if (loadDraftAttachments(submitKey).length === 0) saveDraftAttachments(submitKey, files);
        if (draftKeyRef.current === submitKey) {
          setValue((current) => current || text);
          setAttachments((current) => (current.length > 0 ? current : files));
          setImageChoice(asImage);
        }
      }
    } finally {
      setSending(false);
      field.current?.focus();
    }
  };

  const sendButton = (
    <button
      aria-label={streaming ? "Send when this reply finishes" : "Send"}
      className={cn(
        "flex size-7 shrink-0 items-center justify-center rounded-[6px] outline-none transition-[background-color,color,scale] duration-150 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-card",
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

  return (
    <div className="app-no-drag">
      {queued && (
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
      {(attachments.length > 0 || readingCount > 0) && (
        <ul aria-label="Attached files" className="flex flex-wrap items-end gap-1.5 px-3 pt-3">
          {attachments.map((file) =>
            isImageAttachment(file) ? (
              <PictureChip file={file} key={`${file.name}:${file.size}`} onRemove={() => removeFile(file)} />
            ) : (
              <FileChip file={file} key={`${file.name}:${file.size}`} onRemove={() => removeFile(file)} />
            ),
          )}
          {readingCount > 0 && (
            <li
              aria-live="polite"
              className="flex h-7 animate-fade items-center gap-1.5 rounded-lg border border-dashed bg-background px-2 text-muted-foreground text-xs"
            >
              <Spinner size="xs" />
              {readingCount === 1 ? "Reading document" : `Reading ${readingCount} documents`}…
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
          // Typing takes over from dictation, so spoken words never overwrite typed ones.
          if (dictation.listening) dictation.cancel();
          updateValue(event.target.value);
        }}
        onKeyDown={(event) => {
          // Enter confirms a suggestion while composing in an input method, so leave it alone then.
          if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
          event.preventDefault();
          void submit();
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
          const pastedFile = createPastedTextAttachment(pastedText, attached.current);
          if (!pastedFile) return;
          event.preventDefault();
          setAttachments((current) => {
            const next = [...current, pastedFile].slice(0, MAX_ATTACHMENTS);
            saveDraftAttachments(draftKeyRef.current, next);
            return next;
          });
          showToast(`Long paste attached as ${pastedFile.name}`);
        }}
        placeholder={imageMode ? "Describe the image you'd like" : placeholder}
        ref={field}
        rows={1}
        value={value}
      />

      <input
        accept={ATTACHMENT_ACCEPT}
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

      <div className="flex items-center justify-between gap-2 px-2 pt-1 pb-2">
        <div className="flex min-w-0 items-center gap-0.5">
          <IconButton
            className="rounded-[6px] before:rounded-[6px] active:scale-[0.96]"
            disabled={full}
            label={full ? `Up to ${MAX_ATTACHMENTS} files per message` : "Attach files or pictures"}
            onClick={() => picker.current?.click()}
            size="icon"
            tooltipSide="top"
            variant="ghost-muted"
          >
            <PaperclipIcon />
          </IconButton>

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
                {imageMode ? "Your next message will be painted" : "Paint a picture on this computer"}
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

        <div className="flex shrink-0 items-center gap-1">
          {dictation.support !== "none" && (
            <Tooltip>
              <TooltipTrigger
                aria-label={dictation.listening ? "Stop dictating" : "Dictate"}
                aria-pressed={dictation.listening}
                className={cn(
                  "relative flex size-7 shrink-0 items-center justify-center rounded-[6px] outline-none transition-[background-color,color,scale] duration-150 active:scale-[0.96] focus-visible:ring-2 focus-visible:ring-ring",
                  dictation.listening
                    ? "bg-highlight-soft text-highlight-foreground"
                    : "text-muted-foreground hover:bg-accent hover:text-foreground",
                )}
                onClick={toggleDictation}
              >
                {dictation.listening && (
                  <span
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-0 animate-pulse rounded-[6px] ring-2 ring-highlight/45"
                  />
                )}
                <MicIcon aria-hidden="true" className="size-3.5" />
              </TooltipTrigger>
              <TooltipPopup side="top">
                {dictation.listening
                  ? "Listening. Click to stop"
                  : dictation.support === "local"
                    ? "Dictate"
                    : "Dictate with your browser's speech service"}
              </TooltipPopup>
            </Tooltip>
          )}
        {streaming && (
          <Tooltip>
            <TooltipTrigger
              aria-label="Stop"
              className="flex size-7 shrink-0 items-center justify-center rounded-[6px] bg-foreground text-background outline-none transition-[scale,opacity] duration-150 hover:opacity-85 active:scale-[0.96] focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-card disabled:opacity-50"
              disabled={stopping}
              onClick={onStop}
            >
              <SquareIcon aria-hidden="true" className="size-3 fill-current" strokeWidth={0} />
            </TooltipTrigger>
            <TooltipPopup side="top">
              <span className="flex items-center gap-2">
                Stop
                <kbd className="-me-1 font-medium font-sans text-[11px] text-muted-foreground">Esc</kbd>
              </span>
            </TooltipPopup>
          </Tooltip>
        )}
        {/* During a reply, Send appears beside Stop only once there is something to queue. */}
        {!streaming ? (
          sendButton
        ) : (
          hasDraft && (
            <Tooltip>
              <TooltipTrigger render={sendButton} />
              <TooltipPopup side="top">Send when this reply finishes</TooltipPopup>
            </Tooltip>
          )
        )}
        </div>
      </div>
    </div>
    </div>
  );
}
