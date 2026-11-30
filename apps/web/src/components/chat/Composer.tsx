import type { ChatAttachment } from "@cloudless/shared";
import { ArrowUpIcon, BrainIcon, FileTextIcon, ImageIcon, PaperclipIcon, SquareIcon, XIcon } from "lucide-react";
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
import { ATTACHMENT_ACCEPT, formatFileSize, MAX_ATTACHMENTS, readAttachments } from "~/lib/attachments";
import { showToast } from "~/lib/toast";
import { cn } from "~/lib/utils";

const MAX_HEIGHT = 224;

export interface ComposerHandle {
  focus: () => void;
  /** Attaches files that were dropped onto the window. */
  addFiles: (files: readonly File[]) => void;
}

export interface ThinkControl {
  enabled: boolean;
  onToggle: () => void;
}

/** What kind of turn to send. Left out for an ordinary message. */
export interface SendOptions {
  /** Paint a picture from the text instead of answering it. */
  mode?: "image";
}

export interface ComposerProps {
  ref?: Ref<ComposerHandle>;
  /** Sends the message. Return false to keep the draft, for example when the send could not start. */
  onSend: (
    text: string,
    attachments: ChatAttachment[],
    options?: SendOptions,
  ) => Promise<boolean | void> | boolean | void;
  onStop: () => void;
  /** A reply is being written. The send button becomes Stop. */
  streaming: boolean;
  stopping?: boolean;
  /** No model is ready to answer yet. Typing still works. */
  canSend: boolean;
  /** Shown beside the model pill while a model loads, for example "Warming up Balanced". */
  warmingLabel?: string | null;
  placeholder?: string;
  /** The model pill, bottom-left. */
  modelSelector: ReactNode;
  /** Present when the chosen model can think before it answers. */
  think?: ThinkControl | null;
  /** This computer can paint pictures, so the Image switch is offered. */
  imageAvailable?: boolean;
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
        className="flex size-5.5 shrink-0 items-center justify-center rounded-md text-muted-foreground outline-none transition-colors duration-150 hover:bg-foreground/8 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        onClick={onRemove}
        type="button"
      >
        <XIcon aria-hidden="true" className="size-3" strokeWidth={2.25} />
      </button>
    </li>
  );
}

/** The message box: grows with the text, Enter sends, Shift+Enter adds a line. */
export function Composer({
  ref,
  onSend,
  onStop,
  streaming,
  stopping = false,
  canSend,
  warmingLabel,
  placeholder = "Ask anything",
  modelSelector,
  think,
  imageAvailable = false,
}: ComposerProps) {
  const [value, setValue] = useState("");
  // On for one message: the next one is an ordinary reply again unless it is switched back on.
  const [imageChoice, setImageChoice] = useState(false);
  const imageMode = imageChoice && imageAvailable;
  const [attachments, setAttachments] = useState<ChatAttachment[]>([]);
  const [sending, setSending] = useState(false);
  const field = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  // Read by `addFiles`, which can run again before the first batch has been read.
  const attached = useRef(attachments);
  attached.current = attachments;

  const addFiles = (files: readonly File[]) => {
    if (files.length === 0) return;
    void readAttachments(files, attached.current).then(({ attachments: added, problems }) => {
      for (const problem of problems) showToast(problem);
      if (added.length === 0) return;
      setAttachments((current) => {
        const names = new Set(current.map((file) => `${file.name}:${file.size}`));
        const fresh = added.filter((file) => !names.has(`${file.name}:${file.size}`));
        return [...current, ...fresh].slice(0, MAX_ATTACHMENTS);
      });
      field.current?.focus();
    });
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
  const ready = hasDraft && canSend && !streaming && !sending;
  const full = attachments.length >= MAX_ATTACHMENTS;

  const submit = async () => {
    if (!ready) return;
    const text = value.trim();
    const files = attachments;
    const asImage = imageMode;
    setValue("");
    setAttachments([]);
    setImageChoice(false);
    setSending(true);
    try {
      const accepted = await onSend(text, files, asImage ? { mode: "image" } : undefined);
      // Put everything back if nothing was sent, unless the person has started a new draft.
      if (accepted === false) {
        setValue((current) => current || text);
        setAttachments((current) => (current.length > 0 ? current : files));
        setImageChoice(asImage);
      }
    } finally {
      setSending(false);
      field.current?.focus();
    }
  };

  return (
    <div
      className="composer-surface app-no-drag relative"
      onClick={(event) => {
        // A click on the card's padding lands in the field, as it would in a native text box.
        if (event.target === event.currentTarget) field.current?.focus();
      }}
    >
      {attachments.length > 0 && (
        <ul aria-label="Attached files" className="flex flex-wrap gap-1.5 px-3 pt-3">
          {attachments.map((file) => (
            <FileChip
              file={file}
              key={`${file.name}:${file.size}`}
              onRemove={() => {
                setAttachments((current) => current.filter((entry) => entry !== file));
                field.current?.focus();
              }}
            />
          ))}
        </ul>
      )}

      <label className="sr-only" htmlFor="composer-field">
        Message
      </label>
      <textarea
        className="scroll-quiet block max-h-56 min-h-[3.25rem] w-full resize-none bg-transparent px-4 pt-3.5 pb-1 text-[0.9375rem] text-foreground leading-[1.55] outline-none placeholder:text-placeholder"
        id="composer-field"
        onChange={(event) => setValue(event.target.value)}
        onKeyDown={(event) => {
          // Enter confirms a suggestion while composing in an input method, so leave it alone then.
          if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
          event.preventDefault();
          void submit();
        }}
        onPaste={(event) => {
          // A file copied in Finder or Explorer attaches. Pasted text goes into the field as usual.
          const files = Array.from(event.clipboardData.files);
          if (files.length === 0) return;
          event.preventDefault();
          addFiles(files);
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
            className="rounded-full before:rounded-full"
            disabled={full}
            label={full ? `Up to ${MAX_ATTACHMENTS} files per message` : "Attach text or code files"}
            onClick={() => picker.current?.click()}
            size="icon"
            tooltipSide="top"
            variant="ghost-muted"
          >
            <PaperclipIcon />
          </IconButton>

          {modelSelector}

          {think && (
            <Tooltip>
              <TooltipTrigger
                aria-label="Think before replying"
                aria-pressed={think.enabled}
                className={cn(
                  "flex h-8 shrink-0 animate-fade items-center gap-1.5 rounded-full ps-2 pe-2.5 font-medium text-sm outline-none transition-[background-color,color,scale] duration-150 active:scale-[0.97] focus-visible:ring-2 focus-visible:ring-ring",
                  think.enabled
                    ? "bg-primary-soft text-primary hover:bg-primary/14 dark:hover:bg-primary/18"
                    : "text-muted-foreground hover:bg-accent hover:text-foreground",
                )}
                onClick={think.onToggle}
              >
                <BrainIcon aria-hidden="true" className="size-4" />
                Think
              </TooltipTrigger>
              <TooltipPopup side="top">
                Spend a moment thinking before replying
              </TooltipPopup>
            </Tooltip>
          )}

          {imageAvailable && (
            <Tooltip>
              <TooltipTrigger
                aria-label="Create an image"
                aria-pressed={imageMode}
                className={cn(
                  "flex h-8 shrink-0 animate-fade items-center gap-1.5 rounded-full ps-2 pe-2.5 font-medium text-sm outline-none transition-[background-color,color,scale] duration-150 active:scale-[0.97] focus-visible:ring-2 focus-visible:ring-ring",
                  imageMode
                    ? "bg-highlight-soft text-highlight-foreground hover:bg-highlight/18"
                    : "text-muted-foreground hover:bg-accent hover:text-foreground",
                )}
                onClick={() => {
                  setImageChoice((on) => !on);
                  field.current?.focus();
                }}
              >
                <ImageIcon aria-hidden="true" className="size-4" />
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

        {streaming ? (
          <Tooltip>
            <TooltipTrigger
              aria-label="Stop"
              className="flex size-8 shrink-0 items-center justify-center rounded-full bg-foreground text-background outline-none transition-[scale,opacity] duration-150 hover:opacity-85 active:scale-[0.94] focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-card disabled:opacity-50"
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
        ) : (
          <button
            aria-label="Send"
            className={cn(
              "flex size-8 shrink-0 items-center justify-center rounded-full outline-none transition-[background-color,color,scale] duration-150 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-card",
              ready
                ? "bg-primary text-primary-foreground shadow-[inset_0_1px_0_rgb(255_255_255/0.18)] hover:bg-primary-hover active:scale-[0.94]"
                : "bg-foreground/8 text-muted-foreground/70",
            )}
            disabled={!ready}
            onClick={() => void submit()}
            type="button"
          >
            <ArrowUpIcon aria-hidden="true" className="size-4" strokeWidth={2.5} />
          </button>
        )}
      </div>
    </div>
  );
}
