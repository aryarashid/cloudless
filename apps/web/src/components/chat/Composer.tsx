import { ArrowUpIcon, SquareIcon } from "lucide-react";
import {
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type Ref,
} from "react";

import { Spinner } from "~/components/ui/spinner";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { cn } from "~/lib/utils";

const MAX_HEIGHT = 224;

export interface ComposerHandle {
  focus: () => void;
}

export interface ComposerProps {
  ref?: Ref<ComposerHandle>;
  /** Sends the text. Return false to keep the draft, for example when the send could not start. */
  onSend: (text: string) => Promise<boolean | void> | boolean | void;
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
}: ComposerProps) {
  const [value, setValue] = useState("");
  const [sending, setSending] = useState(false);
  const field = useRef<HTMLTextAreaElement>(null);

  useImperativeHandle(ref, () => ({ focus: () => field.current?.focus() }), []);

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

  const ready = value.trim().length > 0 && canSend && !streaming && !sending;

  const submit = async () => {
    if (!ready) return;
    const text = value.trim();
    setValue("");
    setSending(true);
    try {
      const accepted = await onSend(text);
      // Put the words back if nothing was sent, unless the person has started typing again.
      if (accepted === false) setValue((current) => current || text);
    } finally {
      setSending(false);
      field.current?.focus();
    }
  };

  return (
    <div
      className="app-no-drag relative rounded-[1.375rem] border bg-card shadow-elevated transition-[border-color,box-shadow] duration-150 focus-within:border-input dark:focus-within:border-white/16"
      onClick={(event) => {
        // A click on the card's padding lands in the field, as it would in a native text box.
        if (event.target === event.currentTarget) field.current?.focus();
      }}
    >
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
        placeholder={placeholder}
        ref={field}
        rows={1}
        value={value}
      />

      <div className="flex items-center justify-between gap-2 px-2 pt-1 pb-2">
        <div className="flex min-w-0 items-center gap-1">
          {modelSelector}
          {warmingLabel && (
            <span
              aria-live="polite"
              className="flex min-w-0 animate-fade items-center gap-1.5 text-muted-foreground text-xs"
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
            <TooltipPopup side="top">Stop</TooltipPopup>
          </Tooltip>
        ) : (
          <button
            aria-label="Send"
            className={cn(
              "flex size-8 shrink-0 items-center justify-center rounded-full outline-none transition-[background-color,color,scale] duration-150 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-card",
              ready
                ? "bg-primary text-primary-foreground hover:bg-primary-hover active:scale-[0.94]"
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
