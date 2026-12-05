import type { AppSettings, MemoryCategory, MemoryEntry, MemorySnapshot } from "@cloudless/shared";
import { PencilIcon, PlusIcon, RotateCwIcon, Trash2Icon } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type MouseEvent } from "react";

import { Button } from "~/components/ui/button";
import { IconButton } from "~/components/ui/icon-button";
import { Segmented } from "~/components/ui/segmented";
import { Spinner } from "~/components/ui/spinner";
import { Switch } from "~/components/ui/switch";
import { ApiError, api, isAbortError } from "~/lib/api";
import { MEMORY_SECTIONS, memoryMeter } from "~/lib/memory";
import { showError, showToast } from "~/lib/toast";
import { cn, errorMessage } from "~/lib/utils";

import { Card } from "./pieces";

const DRAFT_MAX_HEIGHT = 160;
const ADD_BUTTON = "add";
const DRAFT_FIELD = "draft";
const entryFocusKey = (id: string) => `entry:${id}`;

/** The neighbour entry to focus after removing one, falling back to any remaining entry or Add. */
function focusAfterMemoryRemove(
  shown: readonly MemoryEntry[],
  all: readonly MemoryEntry[],
  entryId: string,
): string {
  const index = shown.findIndex((entry) => entry.id === entryId);
  const neighbour = index !== -1 ? (shown[index + 1] ?? shown[index - 1]) : undefined;
  if (neighbour) return entryFocusKey(neighbour.id);
  const remaining = all.find((entry) => entry.id !== entryId);
  return remaining ? entryFocusKey(remaining.id) : ADD_BUTTON;
}

/**
 * True when focus is still on the disappearing control (or fell to the page or dialog),
 * false when the person explicitly moved focus elsewhere while an async request ran.
 */
function needsMemoryFocusRecovery(origin: Element | null, container: Element | null): boolean {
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
  return false;
}

/** A small box for writing one memory. Return saves, Escape puts it away. */
function MemoryDraft({
  label,
  initial = "",
  placeholder,
  busy,
  over,
  disableSave = false,
  onChange,
  onSave,
  onCancel,
}: {
  label: string;
  initial?: string;
  placeholder?: string;
  busy: boolean;
  /** What is typed would not fit, so it cannot be saved yet. */
  over: boolean;
  /** True when a concurrent conflict requires an explicit resolution choice instead of plain Save. */
  disableSave?: boolean;
  /** Reports each keystroke, so the meter above can count along. */
  onChange: (value: string) => void;
  onSave: (value: string) => void;
  onCancel: () => void;
}) {
  const [value, setValue] = useState(initial);
  const field = useRef<HTMLTextAreaElement>(null);
  const text = value.trim();
  const canSave = text.length > 0 && text !== initial.trim() && !over && !busy && !disableSave;

  useEffect(() => {
    const element = field.current;
    if (!element) return;
    element.focus({ preventScroll: true });
    element.setSelectionRange(element.value.length, element.value.length);
  }, []);

  useLayoutEffect(() => {
    const element = field.current;
    if (!element) return;
    element.style.height = "auto";
    element.style.height = `${Math.min(element.scrollHeight, DRAFT_MAX_HEIGHT)}px`;
    element.style.overflowY = element.scrollHeight > DRAFT_MAX_HEIGHT ? "auto" : "hidden";
  }, [value]);

  return (
    <div className="px-3.5 py-2.5" data-memory-editor="">
      <textarea
        aria-invalid={over || undefined}
        aria-label={label}
        className={cn(
          "scroll-quiet block w-full resize-none rounded-lg border bg-background px-2.5 py-1.5 text-foreground text-sm leading-relaxed outline-none transition-[border-color,box-shadow] duration-150 placeholder:text-placeholder focus:ring-[3px]",
          over ? "border-destructive/50 focus:ring-destructive/16" : "focus:border-ring focus:ring-ring/20",
        )}
        disabled={busy}
        onChange={(event) => {
          setValue(event.target.value);
          onChange(event.target.value);
        }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === "Escape") {
            // Only this box closes. Settings stays open.
            event.preventDefault();
            event.stopPropagation();
            onCancel();
          } else if (event.key === "Enter" && !event.shiftKey) {
            event.preventDefault();
            if (canSave) onSave(text);
          }
        }}
        placeholder={placeholder}
        ref={field}
        rows={1}
        value={value}
      />
      <div className="mt-2 flex items-center justify-end gap-1.5">
        {over && <p className="me-auto text-destructive-foreground text-xs">That's more than fits here. Shorten it a little.</p>}
        <Button disabled={busy} onClick={onCancel} size="xs" variant="ghost">
          Cancel
        </Button>
        <Button disabled={!canSave} onClick={() => onSave(text)} size="xs">
          {busy && <Spinner size="xs" />}
          Save
        </Button>
      </div>
    </div>
  );
}

/**
 * What is open for writing in one list: a new entry, or one being reworded.
 * `baseUpdatedAt` and `baseContent` are pinned when editing starts so a refresh never silently
 * rebases the draft onto a concurrent edit from another turn or window.
 */
type Editing =
  | { kind: "new" }
  | { kind: "entry"; id: string; baseUpdatedAt: number; baseContent: string; conflict: boolean }
  | null;

/** Which entries a list shows: all of them, or only the ones Cloudless noted on its own. */
type MemoryFilter = "all" | "learned";

function MemoryList({
  category,
  title,
  hint,
  placeholder,
  snapshot,
  onChanged,
}: {
  category: MemoryCategory;
  title: string;
  hint: string;
  placeholder: string;
  snapshot: MemorySnapshot;
  /** Something was saved or removed, so the whole of memory is read again. */
  onChanged: () => Promise<void>;
}) {
  const entries = category === "preferences" ? snapshot.preferences : snapshot.notes;
  const [editing, setEditing] = useState<Editing>(null);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [filter, setFilter] = useState<MemoryFilter>("all");
  const section = useRef<HTMLElement>(null);
  /**
   * The control to focus after the next render. Closing the inline editor or removing an entry
   * unmounts the focused control, which would otherwise drop keyboard focus to the dialog or page.
   */
  const refocus = useRef<string | null>(null);

  useLayoutEffect(() => {
    const key = refocus.current;
    if (!key) return;
    refocus.current = null;
    if (key === DRAFT_FIELD) {
      const draftField = section.current?.querySelector<HTMLTextAreaElement>("[data-memory-editor] textarea");
      if (draftField && !draftField.disabled) {
        draftField.focus({ preventScroll: true });
        return;
      }
    }
    const targets = [...(section.current?.querySelectorAll<HTMLElement>("[data-memory-focus]") ?? [])].filter(
      (target) => !target.hasAttribute("disabled"),
    );
    const find = (wanted: string) => targets.find((target) => target.dataset.memoryFocus === wanted);
    (find(key) ?? find(ADD_BUTTON) ?? targets[0])?.focus();
  });

  // The filter is offered only while there is something learned to review. Once the last learned
  // entry is removed the list shows everything again, so the view is never left empty.
  const learnedCount = entries.reduce((count, entry) => count + (entry.source === "learned" ? 1 : 0), 0);
  const showing: MemoryFilter = learnedCount > 0 ? filter : "all";
  const edited = editing?.kind === "entry" ? entries.find((entry) => entry.id === editing.id) : undefined;
  const hasConflict = Boolean(
    editing?.kind === "entry" && (editing.conflict || !edited || edited.updatedAt !== editing.baseUpdatedAt),
  );
  const meter = memoryMeter(snapshot, category, editing ? draft : "", edited);
  // Only what is shown is narrowed. The count above and the entry being reworded use the whole list.
  const shown =
    showing === "all"
      ? entries
      : entries.filter(
          (entry) => entry.source === "learned" || (editing?.kind === "entry" && editing.id === entry.id),
        );

  const close = (focusKey?: string, restoreFocus = true) => {
    if (restoreFocus && focusKey) refocus.current = focusKey;
    setEditing(null);
    setDraft("");
  };

  const run = async (
    change: () => Promise<void>,
    failure: string,
    after?: (result: "ok" | "conflict" | "error") => string | null,
  ): Promise<"ok" | "conflict" | "error"> => {
    setBusy(true);
    let outcome: "ok" | "conflict" | "error" = "error";
    try {
      await change();
      await onChanged();
      outcome = "ok";
      return "ok";
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) {
        await onChanged().catch(() => {});
        showError(errorMessage(error, failure));
        outcome = "conflict";
        return "conflict";
      }
      showError(errorMessage(error, failure));
      outcome = "error";
      return "error";
    } finally {
      const nextFocus = after?.(outcome);
      if (nextFocus) refocus.current = nextFocus;
      setBusy(false);
    }
  };

  const save = async (text: string) => {
    const origin = document.activeElement;
    const editor = origin?.closest("[data-memory-editor]") ?? null;
    if (editing?.kind === "entry") {
      const targetId = editing.id;
      // Always send the revision pinned when editing started, never the refreshed entry's timestamp.
      const result = await run(
        () => api.updateMemory(targetId, text, editing.baseUpdatedAt),
        "That couldn't be saved. Try again.",
        (outcome) => (outcome === "error" && needsMemoryFocusRecovery(origin, editor) ? DRAFT_FIELD : null),
      );
      if (result === "ok") close(entryFocusKey(targetId), needsMemoryFocusRecovery(origin, editor));
      else if (result === "conflict") setEditing((current) => (current?.kind === "entry" ? { ...current, conflict: true } : current));
      return;
    }
    const result = await run(
      () => api.addMemory(category, text),
      "That couldn't be saved. Try again.",
      (outcome) => (outcome === "error" && needsMemoryFocusRecovery(origin, editor) ? DRAFT_FIELD : null),
    );
    if (result === "ok") close(ADD_BUTTON, needsMemoryFocusRecovery(origin, editor));
  };

  const overwriteWithMine = async () => {
    if (editing?.kind !== "entry" || !edited) return;
    const text = draft.trim();
    if (!text || meter.over) return;
    const origin = document.activeElement;
    const editor = origin?.closest("[data-memory-editor]") ?? null;
    const targetId = edited.id;
    const result = await run(
      () => api.updateMemory(targetId, text, edited.updatedAt),
      "That couldn't be saved. Try again.",
      (outcome) => (outcome === "error" && needsMemoryFocusRecovery(origin, editor) ? DRAFT_FIELD : null),
    );
    if (result === "ok") close(entryFocusKey(targetId), needsMemoryFocusRecovery(origin, editor));
    else if (result === "conflict") setEditing((current) => (current?.kind === "entry" ? { ...current, conflict: true } : current));
  };

  const saveConflictAsNew = async () => {
    const text = draft.trim();
    if (!text || meter.over) return;
    const origin = document.activeElement;
    const container = origin?.closest("[data-memory-conflict]") ?? null;
    const result = await run(() => api.addMemory(category, text), "That couldn't be saved. Try again.");
    if (result === "ok") close(ADD_BUTTON, needsMemoryFocusRecovery(origin, container));
  };

  const remove = async (entry: MemoryEntry, event: MouseEvent<HTMLButtonElement>) => {
    const button = event.currentTarget;
    const row = button.closest("[data-memory-row]");
    const hadFocus = Boolean(row?.contains(document.activeElement));
    const nextFocus = focusAfterMemoryRemove(shown, entries, entry.id);
    const result = await run(
      () => api.deleteMemory(entry.id, entry.updatedAt),
      "That couldn't be removed. Try again.",
      (outcome) => {
        if (!hadFocus || !needsMemoryFocusRecovery(button, row)) return null;
        return outcome === "ok" ? nextFocus : entryFocusKey(entry.id);
      },
    );
    if (result !== "ok") return;
    showToast("Removed from memory", {
      action: {
        label: "Undo",
        onAction: () =>
          void api
            .addMemory(entry.category, entry.content)
            .then(onChanged)
            .catch((error: unknown) => showError(errorMessage(error, "That couldn't be put back."))),
      },
    });
  };

  return (
    <section ref={section}>
      <div className="mb-2 flex items-baseline justify-between gap-3">
        <div className="min-w-0">
          <h3 className="font-semibold text-foreground text-sm">{title}</h3>
          <p className="text-muted-foreground text-xs leading-relaxed">{hint}</p>
        </div>
        <p
          aria-label={`${meter.used.toLocaleString("en-US")} of ${meter.limit.toLocaleString("en-US")} characters used`}
          aria-live="polite"
          className={cn(
            "shrink-0 font-mono text-[11px] tabular-nums transition-colors duration-150",
            meter.over ? "text-destructive-foreground" : meter.near ? "text-warning-foreground" : "text-secondary-label",
          )}
        >
          {meter.used.toLocaleString("en-US")} / {meter.limit.toLocaleString("en-US")}
        </p>
      </div>
      {learnedCount > 0 && (
        <Segmented
          className="mb-2"
          label={`Show in ${title}`}
          onChange={setFilter}
          options={[
            { value: "all", label: "All", badge: <span className="text-secondary-label tabular-nums">{entries.length}</span> },
            { value: "learned", label: "Learned", badge: <span className="text-secondary-label tabular-nums">{learnedCount}</span> },
          ]}
          size="xs"
          value={showing}
        />
      )}
      <Card className="divide-y">
        {shown.map((entry) =>
          editing?.kind === "entry" && editing.id === entry.id ? (
            <div data-memory-editor="" key={entry.id}>
              {hasConflict && (
                <div className="mx-3.5 mt-2.5 rounded-lg border border-warning/30 bg-warning/8 px-3 py-2 text-xs">
                  <p className="font-medium text-warning-foreground">Changed elsewhere since you started editing.</p>
                  <p className="mt-1 whitespace-pre-wrap text-muted-foreground [overflow-wrap:anywhere]">
                    Latest saved: {entry.content}
                  </p>
                  <div className="mt-2 flex flex-wrap items-center gap-1.5">
                    <Button
                      disabled={busy}
                      onClick={() => {
                        setEditing({
                          kind: "entry",
                          id: entry.id,
                          baseUpdatedAt: entry.updatedAt,
                          baseContent: entry.content,
                          conflict: false,
                        });
                        setDraft(entry.content);
                      }}
                      size="xs"
                      variant="secondary"
                    >
                      Use latest
                    </Button>
                    <Button
                      disabled={busy || !draft.trim() || meter.over}
                      onClick={() => void overwriteWithMine()}
                      size="xs"
                      variant="outline"
                    >
                      Replace with mine
                    </Button>
                  </div>
                </div>
              )}
              <MemoryDraft
                busy={busy}
                disableSave={hasConflict}
                initial={editing.baseContent}
                key={`${entry.id}:${editing.baseUpdatedAt}`}
                label={`Edit: ${editing.baseContent}`}
                onCancel={() => close(entryFocusKey(entry.id))}
                onChange={setDraft}
                onSave={(text) => void save(text)}
                over={meter.over}
              />
            </div>
          ) : (
            <div className="group/entry flex items-start gap-2 py-2 ps-3.5 pe-2" data-memory-row={entry.id} key={entry.id}>
              <div className="min-w-0 flex-1 py-0.5">
                <p className="select-text whitespace-pre-wrap text-foreground text-sm leading-relaxed [overflow-wrap:anywhere]">
                  {entry.content}
                </p>
                {entry.source === "learned" && (
                  <span className="mt-1 inline-flex items-center rounded-md bg-muted px-1.5 py-0.5 text-[11px] text-secondary-label">
                    Learned
                  </span>
                )}
              </div>
              <div className="flex shrink-0 items-center opacity-0 transition-opacity duration-150 focus-within:opacity-100 group-hover/entry:opacity-100 pointer-coarse:opacity-100">
                <IconButton
                  data-memory-focus={entryFocusKey(entry.id)}
                  disabled={busy}
                  label="Edit"
                  onClick={() => {
                    setEditing({
                      kind: "entry",
                      id: entry.id,
                      baseUpdatedAt: entry.updatedAt,
                      baseContent: entry.content,
                      conflict: false,
                    });
                    setDraft(entry.content);
                  }}
                  size="icon-xs"
                  variant="ghost-muted"
                >
                  <PencilIcon />
                </IconButton>
                <IconButton
                  disabled={busy}
                  label="Remove"
                  onClick={(event) => void remove(entry, event)}
                  size="icon-xs"
                  variant="ghost-destructive"
                >
                  <Trash2Icon />
                </IconButton>
              </div>
            </div>
          ),
        )}
        {editing?.kind === "entry" && !edited && (
          <div className="px-3.5 py-2.5 text-xs" data-memory-conflict="">
            <div className="rounded-lg border border-warning/30 bg-warning/8 px-3 py-2">
              <p className="font-medium text-warning-foreground">This memory was removed elsewhere.</p>
              <p className="mt-1 whitespace-pre-wrap text-muted-foreground [overflow-wrap:anywhere]">
                Your draft: {draft}
              </p>
              <div className="mt-2 flex flex-wrap items-center gap-1.5">
                <Button disabled={busy || !draft.trim() || meter.over} onClick={() => void saveConflictAsNew()} size="xs" variant="secondary">
                  Save as new
                </Button>
                <Button disabled={busy} onClick={() => close(ADD_BUTTON)} size="xs" variant="ghost">
                  Discard
                </Button>
              </div>
            </div>
          </div>
        )}
        {editing?.kind === "new" ? (
          <MemoryDraft
            busy={busy}
            label={`Add to ${title}`}
            onCancel={() => close(ADD_BUTTON)}
            onChange={setDraft}
            onSave={(text) => void save(text)}
            over={meter.over}
            placeholder={placeholder}
          />
        ) : (
          <button
            className="flex h-9 w-full items-center gap-2 px-3.5 text-left text-muted-foreground text-sm outline-none transition-colors duration-150 hover:bg-muted/60 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset disabled:pointer-events-none disabled:opacity-60"
            data-memory-focus={ADD_BUTTON}
            disabled={busy || meter.used >= meter.limit}
            onClick={() => {
              // What is added by hand is not a learned entry, so it would not appear under Learned.
              setFilter("all");
              setEditing({ kind: "new" });
              setDraft("");
            }}
            type="button"
          >
            <PlusIcon aria-hidden="true" className="size-3.5" />
            {meter.used >= meter.limit ? "Full. Remove something to add more." : entries.length === 0 ? "Add the first one" : "Add"}
          </button>
        )}
      </Card>
    </section>
  );
}

/** The line under the two lists: who adds to them, and when a change is felt. */
export const MEMORY_NOTE =
  "Cloudless adds to these as you chat and tells you each time, with a way to undo it. A change takes effect from your next message, in any chat.";

/**
 * What Cloudless remembers between chats, laid out to read and change in plain words: a switch for
 * the whole thing, then two short lists with a count of how full each one is.
 */
export function MemorySection({
  settings,
  onUpdate,
}: {
  settings: AppSettings;
  onUpdate: (patch: Partial<AppSettings>) => Promise<boolean | void> | void;
}) {
  const [snapshot, setSnapshot] = useState<MemorySnapshot | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const request = useRef<AbortController | null>(null);

  const load = useCallback(async () => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    try {
      const next = await api.getMemory(controller.signal);
      if (controller.signal.aborted) return;
      setSnapshot(next);
      setProblem(null);
    } catch (error) {
      if (isAbortError(error) || controller.signal.aborted) return;
      setProblem(errorMessage(error, "Memory couldn't be opened."));
    }
  }, []);

  useEffect(() => {
    void load();
    return () => request.current?.abort();
  }, [load]);

  // The setting is the switch itself. Until it has been set, what the server reports stands.
  const enabled = settings.memoryEnabled ?? snapshot?.enabled ?? true;
  const autoLearn = settings.autoLearnEnabled !== false;

  return (
    <div className="space-y-7">
      <Card className="divide-y">
        <label className="flex cursor-pointer items-center gap-3 px-3.5 py-3">
          <span className="min-w-0 flex-1">
            <span className="block text-foreground text-sm">Remember between chats</span>
            <span className="block text-pretty text-muted-foreground text-xs leading-relaxed">
              Cloudless keeps a few short notes about you and your work, so you don't have to repeat yourself.
              They never leave this computer.
            </span>
          </span>
          <Switch checked={enabled} onCheckedChange={(checked) => void onUpdate({ memoryEnabled: checked })} />
        </label>
        {enabled && (
          <label className="flex cursor-pointer items-center gap-3 px-3.5 py-3">
            <span className="min-w-0 flex-1">
              <span className="block text-foreground text-sm">Learn from finished tasks when idle</span>
              <span className="block text-pretty text-muted-foreground text-xs leading-relaxed">
                After a multi-step task finishes and Cloudless is idle, it can note short habits or project
                details on this computer.
              </span>
            </span>
            <Switch checked={autoLearn} onCheckedChange={(checked) => void onUpdate({ autoLearnEnabled: checked })} />
          </label>
        )}
      </Card>

      {snapshot ? (
        <>
          {!enabled && (
            <p className="-mt-3 px-0.5 text-muted-foreground text-xs leading-relaxed">
              Memory is off. Nothing below is used in your chats and nothing new is added, but it's kept for when
              you turn it back on.
            </p>
          )}
          {MEMORY_SECTIONS.map((section) => (
            <MemoryList key={section.category} onChanged={load} snapshot={snapshot} {...section} />
          ))}
          <p className="px-0.5 text-muted-foreground text-xs leading-relaxed">{MEMORY_NOTE}</p>
        </>
      ) : problem ? (
        <div className="flex flex-col items-center gap-3 pt-6 text-center">
          <p className="text-muted-foreground text-sm">{problem}</p>
          <Button onClick={() => void load()} size="sm" variant="outline">
            <RotateCwIcon />
            Try again
          </Button>
        </div>
      ) : (
        <div className="flex justify-center pt-8">
          <Spinner size="lg" tone="muted" />
        </div>
      )}
    </div>
  );
}
