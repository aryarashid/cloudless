import { useId } from "react";

import type { WorkflowDraft } from "~/lib/api";
import { WORKFLOW_LIMITS } from "~/lib/workflows";
import { cn } from "~/lib/utils";

const FIELD =
  "block w-full rounded-lg border bg-card px-3 text-foreground text-sm outline-none transition-[border-color,box-shadow] duration-150 placeholder:text-placeholder focus:border-ring focus:ring-[3px] focus:ring-ring/20 disabled:opacity-60";

/** The three things a workflow is made of. Used both in Settings and when saving one from a chat. */
export function WorkflowFields({
  draft,
  onChange,
  onSubmit,
  disabled = false,
  autoFocus = false,
  className,
}: {
  draft: WorkflowDraft;
  onChange: (draft: WorkflowDraft) => void;
  /** ⌘↵ from any of the fields. */
  onSubmit?: () => void;
  disabled?: boolean;
  autoFocus?: boolean;
  className?: string;
}) {
  const id = useId();
  const submitOnChord = (event: React.KeyboardEvent) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      onSubmit?.();
    }
  };

  return (
    <div className={cn("flex flex-col gap-3", className)}>
      <div>
        <label className="mb-1 block font-medium text-foreground text-xs" htmlFor={`${id}-name`}>
          Name
        </label>
        <input
          autoComplete="off"
          // Only ever asked for by a sheet the person has just opened to fill in.
          autoFocus={autoFocus}
          className={cn(FIELD, "h-8")}
          disabled={disabled}
          id={`${id}-name`}
          maxLength={WORKFLOW_LIMITS.name}
          onChange={(event) => onChange({ ...draft, name: event.target.value })}
          onKeyDown={submitOnChord}
          placeholder="Weekly report"
          type="text"
          value={draft.name}
        />
      </div>
      <div>
        <label className="mb-1 block font-medium text-foreground text-xs" htmlFor={`${id}-description`}>
          What it's for <span className="font-normal text-secondary-label">(optional)</span>
        </label>
        <input
          autoComplete="off"
          className={cn(FIELD, "h-8")}
          disabled={disabled}
          id={`${id}-description`}
          maxLength={WORKFLOW_LIMITS.description}
          onChange={(event) => onChange({ ...draft, description: event.target.value })}
          onKeyDown={submitOnChord}
          placeholder="One line, so it's easy to pick out later"
          type="text"
          value={draft.description}
        />
      </div>
      <div>
        <label className="mb-1 block font-medium text-foreground text-xs" htmlFor={`${id}-instructions`}>
          What Cloudless should do
        </label>
        <textarea
          className={cn(FIELD, "scroll-quiet min-h-32 resize-y py-2 leading-relaxed")}
          disabled={disabled}
          id={`${id}-instructions`}
          maxLength={WORKFLOW_LIMITS.instructions}
          onChange={(event) => onChange({ ...draft, instructions: event.target.value })}
          onKeyDown={submitOnChord}
          placeholder={"Write the steps in plain words. For example:\n1. Read this week's notes\n2. Sum them up in five bullets"}
          value={draft.instructions}
        />
      </div>
    </div>
  );
}
