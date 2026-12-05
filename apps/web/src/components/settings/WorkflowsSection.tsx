import type { AppSettings, SavedWorkflow } from "@cloudless/shared";
import { ChevronRightIcon, PencilIcon, PlusIcon, RotateCwIcon, Trash2Icon } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

import { Button } from "~/components/ui/button";
import { Spinner } from "~/components/ui/spinner";
import { WorkflowFields } from "~/components/workflows/WorkflowFields";
import { api, isAbortError, type WorkflowDraft } from "~/lib/api";
import { showError, showToast } from "~/lib/toast";
import { cn, errorMessage } from "~/lib/utils";
import { checkWorkflow } from "~/lib/workflows";

import { ConnectionsSettings } from "./ConnectionsSection";
import { FoundWorkflowsSection } from "./FoundWorkflowsSection";
import { Card } from "./pieces";

const BLANK: WorkflowDraft = { name: "", description: "", instructions: "" };

/** Where focus goes once the editor closes or a workflow is deleted: a workflow's row, or the New button. */
const NEW_BUTTON = "new";
const rowKey = (workflowId: string) => `row:${workflowId}`;

/** The row after the one being deleted, else the one before, else the New button. */
function focusAfterDelete(workflows: SavedWorkflow[], workflowId: string): string {
  const index = workflows.findIndex((workflow) => workflow.id === workflowId);
  const neighbour = workflows[index + 1] ?? workflows[index - 1];
  return neighbour && index !== -1 ? rowKey(neighbour.id) : NEW_BUTTON;
}

/**
 * True when focus is still on the disappearing control (or has fallen to the page or dialog),
 * false when the person explicitly moved focus to another control while an async request ran.
 */
function needsFocusRecovery(
  origin: Element | null,
  container: Element | null,
  workflowId?: string,
): boolean {
  const active = document.activeElement;
  if (!active || active === document.body || active === document.documentElement) return true;
  if (active === origin) return true;
  if (container?.contains(active)) return true;
  if (
    active.getAttribute("role") === "dialog" ||
    active.getAttribute("data-slot") === "dialog-popup" ||
    active.hasAttribute("data-base-ui-focus-guard")
  ) {
    return true;
  }
  if (workflowId) {
    if (document.getElementById(`workflow-${workflowId}`)?.contains(active)) return true;
    if (active instanceof HTMLElement && active.dataset.workflowFocus === rowKey(workflowId)) return true;
  }
  return false;
}

/** The form for a new workflow or one being changed, with its own Save and Cancel. */
function WorkflowEditor({
  initial,
  saveLabel,
  onSave,
  onCancel,
}: {
  initial: WorkflowDraft;
  saveLabel: string;
  /** Resolves once the workflow is saved. Rejects with a message that is safe to show. */
  onSave: (draft: WorkflowDraft) => Promise<void>;
  onCancel: () => void;
}) {
  const [draft, setDraft] = useState(initial);
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const save = () => {
    if (saving) return;
    const checked = checkWorkflow(draft);
    if (checked.problem) {
      setProblem(checked.problem);
      return;
    }
    setSaving(true);
    setProblem(null);
    onSave(checked.draft).catch((error: unknown) => {
      setSaving(false);
      setProblem(errorMessage(error, "The workflow couldn't be saved. Try again."));
    });
  };

  return (
    <div
      className="px-3.5 py-3"
      data-workflow-editor=""
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
        // Only the form closes. Settings stays open.
        event.preventDefault();
        event.stopPropagation();
        if (!saving) onCancel();
      }}
    >
      <WorkflowFields autoFocus disabled={saving} draft={draft} onChange={setDraft} onSubmit={save} />
      <div className="mt-3 flex items-center justify-end gap-1.5">
        <p aria-live="polite" className="me-auto min-w-0 text-destructive-foreground text-xs">
          {problem}
        </p>
        <Button disabled={saving} onClick={onCancel} size="sm" variant="ghost">
          Cancel
        </Button>
        <Button disabled={saving} onClick={save} size="sm">
          {saving && <Spinner size="xs" />}
          {saveLabel}
        </Button>
      </div>
    </div>
  );
}

/**
 * The workflows the person has saved: a name and a line about each, opening to show what it does,
 * with a way to change it, remove it, or write a new one. Under them, the workflows other AI apps
 * keep on this computer.
 */
export function WorkflowsSection({
  settings,
  onUpdate,
}: {
  settings: AppSettings;
  onUpdate: (patch: Partial<AppSettings>) => Promise<boolean | void> | void;
}) {
  const [workflows, setWorkflows] = useState<SavedWorkflow[] | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  /** The id of the workflow being changed, or "new" while one is being written. */
  const [editing, setEditing] = useState<string | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const request = useRef<AbortController | null>(null);
  const section = useRef<HTMLDivElement>(null);
  /**
   * The control to focus after the next render. Closing the editor or deleting a workflow removes the
   * control that had focus, which would send a keyboard user back to the top of Settings.
   */
  const refocus = useRef<string | null>(null);

  useLayoutEffect(() => {
    const key = refocus.current;
    if (!key) return;
    refocus.current = null;
    const targets = [...(section.current?.querySelectorAll<HTMLElement>("[data-workflow-focus]") ?? [])];
    const find = (wanted: string) => targets.find((target) => target.dataset.workflowFocus === wanted);
    (find(key) ?? find(NEW_BUTTON))?.focus();
  });

  /** Closes the editor and puts focus back where it came from unless the person moved on. */
  const closeEditor = (focusKey: string, restoreFocus = true) => {
    if (restoreFocus) refocus.current = focusKey;
    setEditing(null);
  };

  const load = useCallback(async () => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    try {
      const next = await api.listWorkflows(controller.signal);
      if (controller.signal.aborted) return;
      setWorkflows(next);
      setProblem(null);
    } catch (error) {
      if (isAbortError(error) || controller.signal.aborted) return;
      setProblem(errorMessage(error, "Your workflows couldn't be opened."));
    }
  }, []);

  useEffect(() => {
    void load();
    return () => request.current?.abort();
  }, [load]);

  const create = async (draft: WorkflowDraft) => {
    const origin = document.activeElement;
    const editor = origin?.closest("[data-workflow-editor]") ?? null;
    const created = await api.createWorkflow(draft);
    await load();
    closeEditor(created ? rowKey(created.id) : NEW_BUTTON, needsFocusRecovery(origin, editor));
  };

  const update = async (workflow: SavedWorkflow, draft: WorkflowDraft) => {
    const origin = document.activeElement;
    const editor = origin?.closest("[data-workflow-editor]") ?? null;
    await api.updateWorkflow(workflow.id, draft);
    await load();
    closeEditor(rowKey(workflow.id), needsFocusRecovery(origin, editor));
  };

  const remove = async (workflow: SavedWorkflow) => {
    const origin = document.activeElement;
    setRemoving(workflow.id);
    // The Delete button disables itself while it works, so focus has to be put back either way.
    let focusKey = rowKey(workflow.id);
    try {
      const after = focusAfterDelete(workflows ?? [], workflow.id);
      await api.deleteWorkflow(workflow.id);
      await load();
      focusKey = after;
      const { name, description, instructions } = workflow;
      showToast(`Deleted “${name}”`, {
        action: {
          label: "Undo",
          onAction: () =>
            void api
              .createWorkflow({ name, description, instructions })
              .then(load)
              .catch((error: unknown) => showError(errorMessage(error, "That couldn't be put back."))),
        },
      });
    } catch (error) {
      showError(errorMessage(error, "That workflow couldn't be deleted. Try again."));
    } finally {
      if (needsFocusRecovery(origin, null, workflow.id)) {
        refocus.current = focusKey;
      }
      setRemoving(null);
    }
  };

  if (!workflows) {
    return problem ? (
      <div className="flex flex-col items-center gap-3 pt-10 text-center">
        <p className="text-muted-foreground text-sm">{problem}</p>
        <Button onClick={() => void load()} size="sm" variant="outline">
          <RotateCwIcon />
          Try again
        </Button>
      </div>
    ) : (
      <div className="flex justify-center pt-10">
        <Spinner size="lg" tone="muted" />
      </div>
    );
  }

  return (
    <div className="space-y-3" ref={section}>
      <p className="text-pretty text-muted-foreground text-[0.8125rem] leading-relaxed">
        Things you ask for often, saved so Cloudless can do them the same way again. Save one from any chat
        with “Save as workflow”, or write one here.
      </p>

      <Card className="divide-y">
        {workflows.length === 0 && editing !== "new" && (
          <p className="px-3.5 py-6 text-center text-muted-foreground text-sm">No workflows saved yet.</p>
        )}

        {workflows.map((workflow) => {
          if (editing === workflow.id) {
            return (
              <WorkflowEditor
                initial={workflow}
                key={workflow.id}
                onCancel={() => closeEditor(rowKey(workflow.id))}
                onSave={(draft) => update(workflow, draft)}
                saveLabel="Save changes"
              />
            );
          }
          const open = openId === workflow.id;
          const panelId = `workflow-${workflow.id}`;
          return (
            <div key={workflow.id}>
              <button
                aria-controls={open ? panelId : undefined}
                aria-expanded={open}
                className="flex w-full items-center gap-2.5 px-3 py-2.5 text-left outline-none transition-colors duration-150 hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                data-workflow-focus={rowKey(workflow.id)}
                onClick={() => setOpenId(open ? null : workflow.id)}
                type="button"
              >
                <ChevronRightIcon
                  aria-hidden="true"
                  className={cn(
                    "size-3.5 shrink-0 text-muted-foreground transition-transform duration-200 ease-snap",
                    open && "rotate-90",
                  )}
                />
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium text-foreground text-sm">{workflow.name}</span>
                  {workflow.description && (
                    <span className="block truncate text-muted-foreground text-xs leading-relaxed">
                      {workflow.description}
                    </span>
                  )}
                </span>
              </button>
              {open && (
                <div className="animate-fade px-3.5 pb-3 ps-[2.375rem]" id={panelId}>
                  <p className="scroll-quiet max-h-56 select-text overflow-y-auto whitespace-pre-wrap rounded-lg border bg-inset px-3 py-2 text-[0.8125rem] text-foreground leading-relaxed [overflow-wrap:anywhere] [cursor:auto]">
                    {workflow.instructions || "No steps written yet."}
                  </p>
                  <div className="mt-2 flex items-center gap-1.5">
                    <Button
                      disabled={removing !== null}
                      onClick={() => setEditing(workflow.id)}
                      size="xs"
                      variant="outline"
                    >
                      <PencilIcon />
                      Edit
                    </Button>
                    <Button
                      disabled={removing !== null}
                      onClick={() => void remove(workflow)}
                      size="xs"
                      variant="ghost-destructive"
                    >
                      {removing === workflow.id ? <Spinner size="xs" /> : <Trash2Icon />}
                      Delete
                    </Button>
                  </div>
                </div>
              )}
            </div>
          );
        })}

        {editing === "new" ? (
          <WorkflowEditor
            initial={BLANK}
            onCancel={() => closeEditor(NEW_BUTTON)}
            onSave={create}
            saveLabel="Save workflow"
          />
        ) : (
          <button
            className="flex h-9 w-full items-center gap-2 px-3.5 text-left text-muted-foreground text-sm outline-none transition-colors duration-150 hover:bg-muted/60 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
            data-workflow-focus={NEW_BUTTON}
            onClick={() => setEditing("new")}
            type="button"
          >
            <PlusIcon aria-hidden="true" className="size-3.5" />
            New workflow
          </button>
        )}
      </Card>

      <FoundWorkflowsSection onUpdate={onUpdate} settings={settings} />
      <ConnectionsSettings onUpdate={onUpdate} settings={settings} />
    </div>
  );
}
