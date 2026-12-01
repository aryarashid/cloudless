import type { ChatMessage } from "@cloudless/shared";
import { useEffect, useState } from "react";

import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { Spinner } from "~/components/ui/spinner";
import { api, type WorkflowDraft } from "~/lib/api";
import { showToast } from "~/lib/toast";
import { errorMessage } from "~/lib/utils";
import { checkWorkflow, suggestWorkflow } from "~/lib/workflows";

import { WorkflowFields } from "./WorkflowFields";

/** The toast after saving: what was saved, and how to use it. */
export function workflowSavedToast(name: string): { title: string; detail: string } {
  return { title: `Saved “${name}”`, detail: `Say “${name}” in any chat to use it.` };
}

/**
 * Saves what a conversation did as a workflow to use again. It opens already filled in from what
 * the person asked for in that conversation, so most of the time it only needs a glance and Save.
 */
export function SaveWorkflowModal({
  open,
  onOpenChange,
  title,
  messages,
  onSaved,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The conversation's title, used to suggest a name. */
  title: string | null | undefined;
  messages: readonly ChatMessage[];
  /** Offered in the confirmation, as a way to see where the workflow went. */
  onSaved?: () => void;
}) {
  const [draft, setDraft] = useState<WorkflowDraft>(() => suggestWorkflow(title, messages));
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  // Each opening starts from the conversation as it stands now. Typing is never overwritten midway.
  useEffect(() => {
    if (!open) return;
    setDraft(suggestWorkflow(title, messages));
    setProblem(null);
    setSaving(false);
    // Read once on opening. A reply arriving while the sheet is open must not reset the fields.
  }, [open]);

  const save = () => {
    if (saving) return;
    const checked = checkWorkflow(draft);
    if (checked.problem) {
      setProblem(checked.problem);
      return;
    }
    setSaving(true);
    setProblem(null);
    api
      .createWorkflow(checked.draft)
      .then(() => {
        onOpenChange(false);
        const toast = workflowSavedToast(checked.draft.name);
        showToast(toast.title, {
          tone: "success",
          detail: toast.detail,
          action: onSaved ? { label: "Show", onAction: onSaved } : undefined,
        });
      })
      .catch((error: unknown) => {
        setSaving(false);
        setProblem(errorMessage(error, "The workflow couldn't be saved. Try again."));
      });
  };

  return (
    <Dialog
      onOpenChange={(next) => {
        if (!saving) onOpenChange(next);
      }}
      open={open}
    >
      <DialogPopup className="max-w-[30rem]" closeButtonSize="icon-sm">
        <DialogHeader className="gap-1 pb-3">
          <DialogTitle className="text-[0.9375rem] tracking-[-0.015em]">Save as workflow</DialogTitle>
          <DialogDescription className="text-pretty text-[0.8125rem] leading-relaxed">
            Keep what you asked for here, so Cloudless can do it the same way again. Change anything you like.
          </DialogDescription>
        </DialogHeader>
        <div className="scroll-quiet min-h-0 overflow-y-auto px-6 pb-1">
          <WorkflowFields autoFocus disabled={saving} draft={draft} onChange={setDraft} onSubmit={save} />
        </div>
        <DialogFooter className="items-center" variant="bare">
          <p aria-live="polite" className="me-auto min-w-0 text-destructive-foreground text-xs">
            {problem}
          </p>
          <Button disabled={saving} onClick={() => onOpenChange(false)} size="sm" variant="ghost">
            Cancel
          </Button>
          <Button disabled={saving} onClick={save} size="sm">
            {saving && <Spinner size="xs" />}
            Save workflow
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
