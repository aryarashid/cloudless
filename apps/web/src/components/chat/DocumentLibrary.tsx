import { LIBRARY_MIME, type ChatAttachment, type LibraryHit, type LibraryResult } from "@cloudless/shared";
import { LinkIcon, FolderPlusIcon, LibraryIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { useRef, useState } from "react";
import { Button } from "~/components/ui/button";
import { Dialog, DialogPopup, DialogHeader, DialogTitle, DialogDescription, DialogPanel } from "~/components/ui/dialog";
import { IconButton } from "~/components/ui/icon-button";
import { Input } from "~/components/ui/input";
import { api } from "~/lib/api";
import { MAX_DOCUMENT_BYTES, readAttachments } from "~/lib/attachments";

const formats = ".txt,.md,.markdown,.csv,.tsv,.pdf,.docx,.xlsx,.png,.jpg,.jpeg,.webp";

export function passageFiles(hits: LibraryHit[]): ChatAttachment[] {
  return hits.map(({ name, page, passage, text }, index) => ({
    name: `[${index + 1}] ${name} · ${page ? "p. " + page + ", " : ""}passage ${passage}`,
    kind: "document",
    mimeType: LIBRARY_MIME,
    size: new TextEncoder().encode(text).length,
    content: text,
  }));
}

function reason(error: unknown) {
  return error instanceof Error ? error.message : "Could not read this document.";
}

export function DocumentLibrary({ draft, disabled, onUse, workspace }: {
  workspace?: { conversationId: string; path: string } | null;
  draft: string;
  disabled: boolean;
  onUse: (question: string, files: ChatAttachment[]) => void;
}) {
  const [choices, setChoices] = useState<{ root: string; names: string[] }>();
  const [open, setOpen] = useState(false);
  const [collection, setCollection] = useState("Documents");
  const [files, setFiles] = useState<LibraryResult["files"]>([]);
  const [hits, setHits] = useState<LibraryHit[] | null>(null);
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const [remove, setRemove] = useState("");
  const picker = useRef<HTMLInputElement>(null);
  const folder = useRef<HTMLInputElement>(null);
  const current = collection.trim();
  const members = files.filter(f => f.collection === current);
  const groups = [...new Set(files.map(f => f.collection))];

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setHits(null);
    setStatus("");
    setRemove("");
    try { await action(); }
    catch (error) { setStatus(reason(error)); }
    finally { setBusy(false); }
  }

  async function add(chosen: File[]) {
    const warnings: string[] = [];
    const supported = chosen.filter(file => formats.split(",").some(ext => file.name.toLowerCase().endsWith(ext))
      && !file.webkitRelativePath.split("/").some(segment => segment.startsWith(".")));
    if (supported.length > 100) throw new Error("Select up to 100 supported files at a time.");
    if (supported.length < chosen.length) warnings.push(`Skipped ${chosen.length - supported.length} hidden or unsupported files.`);
    let added = 0;
    for (const file of supported) {
      const name = file.webkitRelativePath || file.name;
      setStatus(`Indexing ${name}…`);
      try {
        let content: string;
        if (file.size > MAX_DOCUMENT_BYTES) throw new Error("Choose a file under 10 MB.");
        if (/\.pdf$/i.test(name)) {
          const pdf = await (await import("~/lib/scannedPdf")).readLibraryPdf(file, (page, total) =>
            setStatus(`Reading ${name} offline · page ${page} of ${total}`));
          content = pdf.content;
          if (pdf.unreadable) warnings.push(`${name} · Skipped ${pdf.unreadable} pages without readable text.`);
        } else if (/\.(png|jpe?g|webp)$/i.test(name)) {
          content = await (await import("~/lib/scannedPdf")).readImageText(file);
        } else {
          const result = await readAttachments([file], [], { visionAvailable: false });
          if (result.problems.length || !result.attachments[0]) throw new Error(result.problems.join(" ") || "No readable text.");
          content = result.attachments[0].content;
          if (content.includes("[Truncated: document was longer")) throw new Error("Split this long document before importing.");
        }
        setFiles((await api.library({ action: "add", collection: current, name, content })).files);
        added++;
      } catch (error) { warnings.push(name + " · " + reason(error)); }
    }
    setStatus([`Added ${added} of ${chosen.length}.`, ...warnings].join("\n"));
  }

  function search() {
    if (busy || !query.trim()) return;
    void run(async () => {
      const result = await api.library({ action: "search", collection: current, query });
      setFiles(result.files);
      setHits(result.hits);
    });
  }

  return <>
    <IconButton size="icon" variant="ghost-muted" label="Document library" tooltipSide="top" onClick={() => {
      setChoices(undefined);
      setOpen(true);
      setQuery(draft);
      if (!busy) void run(async () => {
        const result = await api.library({ action: "list" });
        setFiles(result.files);
        if (!result.files.some(f => f.collection === current)) setCollection(result.files[0]?.collection ?? "Documents");
      });
    }}><LibraryIcon /></IconButton>
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogPopup className="max-w-xl">
        <DialogHeader>
          <DialogTitle>Document library</DialogTitle>
          <DialogDescription>Search saved text on this computer. Only the excerpts you attach go into chat.</DialogDescription>
        </DialogHeader>
        <DialogPanel className="space-y-4">
          <fieldset disabled={busy} className="min-w-0 space-y-3">
            <label className="block space-y-1 text-sm font-medium">Collection
              <Input value={collection} maxLength={60} onChange={e => {
                setCollection(e.target.value); setHits(null); setStatus(""); setRemove("");
              }} placeholder="Name a new collection" />
            </label>
            {(groups.length > 1 || (groups.length === 1 && !members.length)) && <div className="flex flex-wrap gap-1">
              {groups.map(group => <Button key={group} size="sm" variant={group === current ? "secondary" : "ghost"}
                className="max-w-full" onClick={() => { setCollection(group); setHits(null); setStatus(""); setRemove(""); }}>
                <span className="truncate">{group}</span></Button>)}
            </div>}
            <div className="flex flex-wrap gap-2">
              <Button size="sm" variant="outline" disabled={!current || busy} onClick={() => picker.current?.click()}><PlusIcon />Add files</Button>
              <Button size="sm" variant="outline" disabled={!current || busy} onClick={() => folder.current?.click()}><FolderPlusIcon />Add folder</Button>
              {workspace && <Button size="sm" variant="outline" disabled={!current || busy} onClick={() => {
                if (choices?.root === workspace.path) { setChoices(undefined); return; }
                void run(async () => {
                  const tree = await api.getWorkspace(workspace.conversationId);
                  if (tree.info?.path !== workspace.path) throw new Error("The connected folder changed. Reopen the library.");
                  const names = tree.entries.filter(e => e.kind === "file" && /\.(txt|md|markdown|csv|tsv)$/i.test(e.path)).map(e => e.path);
                  if (!names.length) throw new Error("No text, Markdown, CSV or TSV files found in the connected folder.");
                  setChoices({ root: workspace.path, names });
                });
              }}><LinkIcon />Link a file</Button>}
              {[picker, folder].map((ref, index) => <input key={index} ref={ref} type="file" multiple hidden accept={formats}
                {...(index ? { webkitdirectory: "" } : {})} onChange={event => {
                  const chosen = Array.from(event.target.files ?? []);
                  event.target.value = "";
                  if (chosen.length) void run(() => add(chosen));
                }} />)}
            </div>
            {workspace && choices?.root === workspace.path && <div className="space-y-2">
              <p className="text-xs text-muted-foreground">Choose a file from this chat’s folder. Its text will be saved in this collection and refreshed before each search.</p>
              <div className="max-h-36 overflow-y-auto rounded-lg border p-1">
                {choices.names.map(name => <button key={name} type="button" disabled={!current || members.some(f => f.name === name)}
                  className="block w-full rounded px-2 py-1 text-left text-sm break-all hover:bg-muted disabled:opacity-50"
                  onClick={() => void run(async () => {
                    const result = await api.library({ action: "link", conversationId: workspace.conversationId, root: workspace.path, collection: current, name });
                    setFiles(result.files);
                    setChoices(undefined);
                    setStatus(`Linked ${name}. Search to refresh its text.`);
                  })}>{name}</button>)}
              </div>
            </div>}
            <p className="text-xs text-muted-foreground">Text, Markdown, CSV, TSV, Word, Excel and PDF. English scans in PDFs (up to 25 scanned pages) and pictures are read offline. Check recognized text for mistakes. Imports are saved copies.</p>
            {members.length > 0 && <>
              <details className="text-sm">
                <summary className="cursor-pointer">{members.length === 1 ? "1 document" : members.length + " documents"} in this collection</summary>
                {members.map(file => <div className="flex items-center gap-2 border-b py-1" key={file.id}>
                  <span className="min-w-0 flex-1 break-all">{file.name}{file.linked && <span className="text-xs text-muted-foreground"> · Linked</span>}</span>
                  {remove === file.id ? <>
                    <Button size="sm" variant="outline" onClick={() => setRemove("")}>Cancel</Button>
                    <Button size="sm" onClick={() => void run(async () => {
                      setFiles((await api.library({ action: "remove", id: file.id })).files);
                      setStatus("Removed the saved copy. Excerpts already attached to chats stay there.");
                    })}>Remove copy</Button>
                  </> : <IconButton label={"Remove " + file.name} size="icon" variant="ghost-muted" onClick={() => setRemove(file.id)}><Trash2Icon /></IconButton>}
                </div>)}
              </details>
              <div className="flex items-center gap-2">
                <Input aria-label="Question for documents" placeholder="Compare the cancellation terms" value={query} maxLength={2000}
                  onChange={e => { setQuery(e.target.value); setHits(null); setStatus(""); }}
                  onKeyDown={e => { if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                    e.preventDefault(); e.stopPropagation(); search();
                  } }} />
                <Button disabled={busy || !query.trim()} onClick={search}>Search</Button>
              </div>
            </>}
          </fieldset>
          {status && <p role="status" className="whitespace-pre-line break-words text-xs text-muted-foreground">{status}</p>}
          {hits && (!hits.length ? <p role="status" className="text-sm">No matching passages found. Try another phrase or collection.</p> : <>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-sm font-medium">Matching passages</span>
              <Button size="sm" disabled={disabled} onClick={() => { onUse(draft.trim() && draft !== query ? draft + "\n\n" + query : query, passageFiles(hits)); setOpen(false); }}>Use in chat</Button>
            </div>
            {disabled && <p className="text-xs">Finish the current reply or remove other attachments before using these passages.</p>}
            {passageFiles(hits).map(file => <details key={file.name} className="border-t pt-2 text-sm">
              <summary className="cursor-pointer break-all font-medium">{file.name}</summary>
              <p className="mt-2 whitespace-pre-wrap break-words text-muted-foreground">{file.content}</p>
            </details>)}
          </>)}
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  </>;
}
