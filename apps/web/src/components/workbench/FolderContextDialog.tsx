import type { FolderContext } from "@cloudless/shared";
import { NotebookPenIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { Button } from "~/components/ui/button";
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "~/components/ui/dialog";
import { Textarea } from "~/components/ui/textarea";
import { api } from "~/lib/api";
import { showToast } from "~/lib/toast";
import { errorMessage } from "~/lib/utils";

export function FolderContextDialog({ conversationId, name, onSelect }: {
  conversationId: string;
  name: string;
  onSelect?: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [saved, setSaved] = useState<FolderContext>();
  const [instructions, setInstructions] = useState("");
  const [memory, setMemory] = useState("");
  const [problem, setProblem] = useState("");
  const [saving, setSaving] = useState(false);
  const dirty = saved && (saved.instructions !== instructions || saved.memory !== memory);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    api.getFolderContext(conversationId, controller.signal).then((value) => {
      if (controller.signal.aborted) return;
      setSaved(value);
      setInstructions(value.instructions);
      setMemory(value.memory);
    }).catch((error) => {
      if (!controller.signal.aborted) setProblem(errorMessage(error, "Couldn’t load folder context."));
    });
    return () => controller.abort();
  }, [open, conversationId]);

  async function save() {
    if (!saved || !dirty || saving) return;
    setSaving(true);
    try {
      await api.saveFolderContext(conversationId, { revision: saved.revision, instructions, memory });
      setOpen(false);
      showToast("Folder context saved", { detail: "Changes apply on the next message." });
    } catch (error) {
      setProblem(errorMessage(error, "Couldn’t save folder context."));
    } finally {
      setSaving(false);
    }
  }

  return <>
    <Button className="mx-3 mb-2 shrink-0" size="sm" variant="outline" onClick={() => {
      setSaved(undefined);
      setProblem("");
      setOpen(true);
    }}><NotebookPenIcon />Folder context</Button>
    <Dialog open={open} onOpenChange={(next) => { if (!saving) setOpen(next); }}>
      <DialogPopup className="max-w-[31rem]">
        <DialogHeader>
          <DialogTitle className="truncate">Folder context · {name}</DialogTitle>
          <DialogDescription>Saved on this computer and used in every chat linked to this folder. Clear both fields and save to remove the context. Earlier replies stay in chat history.</DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {!saved && !problem && <p role="status">Loading…</p>}
          {saved && <>
            <label className="block space-y-1.5 text-sm font-medium">Instructions
              <Textarea rows={3} value={instructions} onChange={e => setInstructions(e.target.value)} disabled={saving}
                maxLength={1000} placeholder="Use metric units and include a materials list." />
            </label>
            <label className="block space-y-1.5 text-sm font-medium">Folder notes
              <Textarea rows={3} value={memory} onChange={e => setMemory(e.target.value)} disabled={saving}
                maxLength={1500} placeholder="The desk is cedar. The opening is 120 cm wide." />
            </label>
            {onSelect && saved.chats.length > 0 && <section className="border-t pt-3">
              <h3 className="mb-1 text-sm font-medium">Recent chats in this folder</h3>
              {saved.chats.map(chat => <button type="button" key={chat.conversationId}
                disabled={saving || Boolean(dirty)} onClick={() => { setOpen(false); onSelect(chat.conversationId); }}
                className="block w-full rounded-lg px-2 py-1.5 text-left text-sm hover:bg-muted disabled:opacity-50">
                <span className="block truncate">{chat.title}</span>
                <span className="block truncate text-xs text-muted-foreground">{chat.preview}</span>
              </button>)}
            </section>}
          </>}
          {problem && <p role="alert" className="text-sm text-destructive">{problem}</p>}
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" disabled={saving} onClick={() => setOpen(false)}>Cancel</Button>
          <Button disabled={!dirty || saving} onClick={() => void save()}>{saving ? "Saving…" : "Save"}</Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  </>;
}
