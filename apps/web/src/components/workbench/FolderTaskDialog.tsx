import type { FolderTaskState, SavedWorkflow } from "@cloudless/shared";
import { CalendarClockIcon, PlayIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { Button } from "~/components/ui/button";
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "~/components/ui/dialog";
import { api } from "~/lib/api";
import { showToast } from "~/lib/toast";
import { errorMessage } from "~/lib/utils";

export function FolderTaskDialog({ conversationId, name }: { conversationId: string; name: string }) {
  const [open, setOpen] = useState(false);
  const [state, setState] = useState<FolderTaskState>();
  const [workflows, setWorkflows] = useState<SavedWorkflow[]>([]);
  const [workflowId, setWorkflowId] = useState("");
  const [daily, setDaily] = useState(false);
  const [time, setTime] = useState("09:00");
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [problem, setProblem] = useState("");
  const task = state?.task;
  const selected = workflows.find(item => item.id === workflowId);
  const dirty = workflowId !== task?.workflowId || (daily ? time : null) !== task.time;
  const locked = busy || state?.running;
  const field = "mt-1 block w-full rounded-lg border bg-background px-3 py-2 text-sm font-normal";

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    const { signal } = controller;
    Promise.all([api.folderTask(conversationId, undefined, signal), api.listWorkflows(signal)]).then(([data, items]) => {
      if (signal.aborted) return;
      setState(data);
      setWorkflows(items);
      setWorkflowId(data.task?.workflowId ?? items[0]?.id ?? "");
      setDaily(Boolean(data.task?.time));
      setTime(data.task?.time ?? "09:00");
    }).catch(error => {
      if (!signal.aborted) setProblem(errorMessage(error, "Couldn’t load the folder task."));
    });
    return () => controller.abort();
  }, [open, conversationId]);

  // Refresh a due report without replacing unsaved changes or polling idle tasks.
  useEffect(() => {
    if (!open || !state || busy || (!state.running && !task?.nextRun)) return;
    const controller = new AbortController();
    const delay = state.running ? 2000 : Math.min(86_400_000, Math.max(5000, (task?.nextRun ?? 0) - Date.now()));
    const timer = setTimeout(() => {
      api.folderTask(conversationId, undefined, controller.signal).then(data => {
        if (controller.signal.aborted) return;
        if (data.revision === state.revision) setState(data);
        else setProblem("The task changed. Reopen it to see the latest settings.");
      }).catch(error => {
        if (!controller.signal.aborted) setProblem(errorMessage(error, "Couldn’t refresh the report."));
      });
    }, delay);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [open, state, busy, conversationId, task?.nextRun]);

  async function act(action: "save" | "run" | "remove") {
    if (!state || locked) return;
    setProblem("");
    setBusy(true);
    try {
      const data = await api.folderTask(conversationId, { action, revision: state.revision, workflowId, time: daily ? time : null });
      setState(data);
      if (action === "remove") setOpen(false);
      if (action !== "run") showToast(action === "save" ? "Folder task saved" : "Folder task removed");
    } catch (error) {
      setProblem(errorMessage(error, "Couldn’t update the folder task."));
    } finally {
      setConfirm(false);
      setBusy(false);
    }
  }

  return <>
    <Button variant="outline" size="sm" onClick={() => {
      setOpen(true);
      setState(undefined);
      setConfirm(false);
      setProblem("");
    }}><CalendarClockIcon />Task</Button>
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogPopup className="max-w-[31rem]">
        <DialogHeader>
          <DialogTitle className="truncate">Folder task · {name}</DialogTitle>
          <DialogDescription>Run one saved workflow with this folder’s instructions and notes. The local model writes a text report without opening files, using tools or searching the web.</DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {!state && !problem && <p role="status">Loading…</p>}
          {state && !workflows.length && <p className="text-sm">Create a workflow in Settings → Workflows, then return here to choose it.</p>}
          {state && workflows.length > 0 && <>
            <label className="block text-sm font-medium">Saved workflow
              <select className={field} disabled={locked || confirm} value={workflowId} onChange={e => setWorkflowId(e.target.value)}>
                {workflows.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
              </select>
            </label>
            <p className="max-h-24 overflow-y-auto text-sm whitespace-pre-wrap break-words text-muted-foreground">{selected?.instructions}</p>
            <div className="flex items-center justify-between gap-3 text-sm">
              <label className="flex items-center gap-2"><input type="checkbox" checked={daily} disabled={locked || confirm}
                onChange={e => setDaily(e.target.checked)} />Run daily</label>
              {daily && <input aria-label="Local time" type="time" className="rounded-lg border bg-background px-2 py-1"
                disabled={locked || confirm} value={time} onChange={e => setTime(e.target.value)} />}
            </div>
            {daily && <p className="text-xs text-muted-foreground">Uses local time while Cloudless is open and the folder is linked. Missed runs are combined into one when available.</p>}
            {task && !dirty && <section className="space-y-2 border-t pt-3 text-sm">
              {task.nextRun && <p>Next run · {new Date(task.nextRun).toLocaleString()}</p>}
              {task.lastRun && <p className="text-xs text-muted-foreground">Last run · {new Date(task.lastRun).toLocaleString()}</p>}
              {task.error && <p role="alert">{task.error}</p>}
              {task.report && <p className="select-text whitespace-pre-wrap break-words">{task.report}</p>}
            </section>}
            {dirty && task && task.workflowId !== workflowId && <p className="text-sm">Changing workflows replaces the previous report.</p>}
          </>}
          {confirm && <p className="text-sm">Remove this task and its report? The saved workflow will remain.</p>}
          {problem && <p role="alert" className="text-sm text-destructive">{problem}</p>}
        </DialogPanel>
        <DialogFooter className="flex-wrap">
          {task && <Button className="mr-auto" variant="ghost" disabled={locked} onClick={() => setConfirm(!confirm)}>
            {confirm ? "Cancel" : "Remove"}
          </Button>}
          {confirm ? <Button disabled={locked} onClick={() => void act("remove")}>Remove task</Button>
            : state && selected && (dirty
              ? <Button disabled={locked || (daily && !time)} onClick={() => void act("save")}>Save task</Button>
              : <Button disabled={locked} onClick={() => void act("run")}><PlayIcon />{locked ? "Running…" : "Run now"}</Button>)}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  </>;
}
