import type { ClarifyQuestionRequest } from "@cloudless/shared";
import { ArrowUpIcon, MessageCircleQuestionIcon } from "lucide-react";
import { useId, useState } from "react";

import { Spinner } from "~/components/ui/spinner";
import { cn, errorMessage } from "~/lib/utils";

/**
 * The reply has stopped to ask something before it goes on. The card shows the question and the
 * answers it suggests. A place to say something else is shown only when the question allows it,
 * because the server takes a typed answer on no other terms. One click, or one line and Return,
 * sends the answer and lets the reply carry on.
 */
export function ClarifyCard({
  request,
  onAnswer,
}: {
  request: ClarifyQuestionRequest;
  /** Sends the answer. The card is taken away by its owner once the answer has landed. */
  onAnswer: (requestId: string, answer: string) => Promise<void>;
}) {
  const [sending, setSending] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [custom, setCustom] = useState("");
  const questionId = useId();
  const options = request.options.filter((option) => option.label.trim());
  // Asked for outright. Left out or false, only the offered answers can be sent.
  const allowCustom = request.allowCustom === true;
  const answerable = allowCustom || options.length > 0;
  const typed = custom.trim();
  const busy = sending !== null;

  const answer = (text: string) => {
    if (busy || !text) return;
    setSending(text);
    setProblem(null);
    onAnswer(request.id, text).catch((error: unknown) => {
      setSending(null);
      setProblem(errorMessage(error, "That answer didn't go through. Try again."));
    });
  };

  return (
    <section
      aria-labelledby={questionId}
      className="w-full max-w-[34rem] animate-rise rounded-xl border bg-card"
    >
      <header className="flex items-center gap-2 px-3.5 pt-3">
        <MessageCircleQuestionIcon aria-hidden="true" className="size-3.5 shrink-0 text-primary" />
        <h3 className="min-w-0 truncate font-medium text-[0.8125rem] text-foreground">A quick question</h3>
        <span className="ms-auto shrink-0 text-secondary-label text-xs">Needs your answer</span>
      </header>

      <p
        className="mx-3.5 mt-2 select-text text-pretty text-[0.9375rem] text-foreground leading-[1.5] [overflow-wrap:anywhere] [cursor:auto]"
        id={questionId}
      >
        {request.question}
      </p>

      {options.length > 0 && (
        <ul aria-labelledby={questionId} className="mx-2 mt-2.5 flex flex-col gap-px">
          {options.map((option, index) => {
            const label = option.label.trim();
            const chosen = sending === label;
            return (
              // Two options can read the same, so the position keeps the keys apart.
              <li key={`${index}:${label}`}>
                <button
                  className={cn(
                    "group/option flex w-full items-center gap-3 rounded-lg px-1.5 py-1.5 text-left outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none",
                    chosen ? "bg-accent" : "hover:bg-accent",
                    busy && !chosen && "opacity-50",
                  )}
                  disabled={busy}
                  onClick={() => answer(label)}
                  type="button"
                >
                  <span
                    aria-hidden="true"
                    className={cn(
                      "flex size-5 shrink-0 items-center justify-center rounded-md border font-medium text-[11px] tabular-nums transition-colors duration-150",
                      chosen
                        ? "border-primary/40 bg-primary-soft text-primary"
                        : "bg-background/70 text-secondary-label group-hover/option:border-input group-hover/option:text-foreground",
                    )}
                  >
                    {chosen ? <Spinner size="xs" /> : index + 1}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block font-medium text-[0.8125rem] text-foreground leading-[1.35] [overflow-wrap:anywhere]">
                      {label}
                    </span>
                    {option.description?.trim() && (
                      <span className="block truncate text-muted-foreground text-xs leading-[1.4]">
                        {option.description.trim()}
                      </span>
                    )}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      )}

      {allowCustom && (
        <form
          className="mx-3.5 mt-2 flex h-8 items-center gap-1 rounded-lg border bg-inset ps-2.5 pe-1 transition-[border-color,box-shadow] duration-150 focus-within:border-ring focus-within:ring-[3px] focus-within:ring-ring/20"
          onSubmit={(event) => {
            event.preventDefault();
            answer(typed);
          }}
        >
          <input
            aria-label={options.length > 0 ? "Something else" : "Your answer"}
            autoComplete="off"
            className="h-full min-w-0 flex-1 bg-transparent text-[0.8125rem] text-foreground outline-none placeholder:text-placeholder disabled:opacity-60"
            disabled={busy}
            maxLength={2000}
            onChange={(event) => setCustom(event.target.value)}
            placeholder={options.length > 0 ? "Something else…" : "Type your answer…"}
            type="text"
            value={custom}
          />
          <button
            aria-label="Send answer"
            className={cn(
              "flex size-6 shrink-0 items-center justify-center rounded-md outline-none transition-[background-color,color,opacity] duration-150 focus-visible:ring-2 focus-visible:ring-ring",
              typed ? "bg-primary text-primary-foreground hover:bg-primary/90" : "text-secondary-label opacity-0",
            )}
            disabled={busy || !typed}
            tabIndex={typed ? 0 : -1}
            type="submit"
          >
            {sending !== null && sending === typed ? <Spinner size="xs" /> : <ArrowUpIcon aria-hidden="true" className="size-3.5" />}
          </button>
        </form>
      )}

      <p
        aria-live="polite"
        className={cn(
          "px-3.5 pt-2 pb-3 text-xs",
          problem ? "text-destructive-foreground" : "text-secondary-label",
        )}
      >
        {problem ??
          (answerable ? "The reply carries on as soon as you answer." : "There's nothing to choose here. Stop the reply to move on.")}
      </p>
    </section>
  );
}
