import type { AppSettings, FoundWorkflowSummary } from "@cloudless/shared";
import { ChevronRightIcon, FolderIcon, FolderPlusIcon, XIcon } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";

import { Button } from "~/components/ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "~/components/ui/collapsible";
import { IconButton } from "~/components/ui/icon-button";
import { Spinner } from "~/components/ui/spinner";
import { Switch } from "~/components/ui/switch";
import { api } from "~/lib/api";
import { createFoundSection, type FoundSection, type FoundSectionState } from "~/lib/foundSection";
import { folderRows, FOUND_WORDS, foundStatusLine, foundView, rowNote } from "~/lib/foundWorkflows";
import { showError } from "~/lib/toast";
import { cn, desktopBridge } from "~/lib/utils";

import { Card, SectionHeading } from "./pieces";

/**
 * Workflows that other AI apps keep on this computer: whether Cloudless uses them, how many it
 * found, the extra folders it looks in, and a switch for each one. It is drawn only when the
 * server shares the list with this session. When nothing was found it is one quiet line.
 */
export function FoundWorkflowsSection({
  settings,
  onUpdate,
}: {
  settings: AppSettings;
  onUpdate: (patch: Partial<AppSettings>) => Promise<boolean | void> | void;
}) {
  // The working part is made once and always saves through the newest onUpdate.
  const update = useRef(onUpdate);
  update.current = onUpdate;
  const [section] = useState(() =>
    createFoundSection({
      list: api.listFoundWorkflows,
      update: (patch) => update.current(patch),
      picker: () => desktopBridge()?.pickFolder,
      problem: showError,
    }),
  );
  const state = useSyncExternalStore(section.subscribe, section.state, section.state);

  useEffect(() => {
    void section.open();
    return section.close;
  }, [section]);

  return <FoundWorkflowsView section={section} settings={settings} state={state} />;
}

/** The section as drawn from what it holds. It keeps nothing itself, so each of its looks can be tested. */
export function FoundWorkflowsView({
  settings,
  state,
  section,
}: {
  settings: AppSettings;
  state: FoundSectionState;
  section: Pick<FoundSection, "look" | "add" | "remove" | "setOn" | "toggle" | "type" | "closeForm">;
}) {
  const { found, rows, said, typing, path, busy } = state;
  if (!found) return null;

  // The switch goes by the setting, which moves at once. The list catches up a moment later.
  const on = settings.foundWorkflowsEnabled !== false;
  const folders = folderRows(settings.workflowFolders, found);
  const saved = folders.map((folder) => folder.path);

  const folderList = folders.map((folder) => (
    <div className="flex items-start gap-2.5 py-2 ps-3.5 pe-2" key={folder.path}>
      <FolderIcon aria-hidden="true" className="mt-[0.1875rem] size-3.5 shrink-0 text-muted-foreground" />
      <div className="min-w-0 flex-1">
        <p className="truncate text-foreground text-sm">{folder.name}</p>
        {/* The folder the person chose, shown whole, so two with one name can be told apart. */}
        <p className="select-text font-mono text-[0.71875rem] text-muted-foreground leading-relaxed [overflow-wrap:anywhere]">
          {folder.path}
        </p>
        {folder.note && <p className="text-muted-foreground text-xs leading-relaxed">{folder.note}</p>}
      </div>
      <IconButton
        disabled={busy}
        label={`Remove ${folder.name}`}
        onClick={() => void section.remove(saved, folder.path)}
        size="icon-xs"
        variant="ghost-destructive"
      >
        <XIcon />
      </IconButton>
    </div>
  ));

  // The fallback where there is no folder picker, or it would not open.
  const form = typing && (
    <form
      className="flex items-center gap-1.5 py-1.5 ps-3.5 pe-1.5 focus-within:ring-2 focus-within:ring-ring focus-within:ring-inset"
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
        // Only the box closes. Settings stays open.
        event.preventDefault();
        event.stopPropagation();
        if (!busy) section.closeForm();
      }}
      onSubmit={(event) => {
        event.preventDefault();
        if (!busy) void section.add(saved, path);
      }}
    >
      <input
        aria-label={FOUND_WORDS.pathLabel}
        autoCapitalize="off"
        autoComplete="off"
        // The box opens because the person asked to type a folder.
        autoFocus
        className="min-w-0 flex-1 bg-transparent font-mono text-[0.78125rem] text-foreground outline-none placeholder:font-sans placeholder:text-placeholder"
        disabled={busy}
        onChange={(event) => section.type(event.target.value)}
        placeholder={FOUND_WORDS.pathHint}
        spellCheck={false}
        value={path}
      />
      <Button disabled={busy} onClick={() => section.closeForm()} size="xs" type="button" variant="ghost">
        Cancel
      </Button>
      <Button disabled={!path.trim() || busy} size="xs" type="submit" variant="outline">
        {busy && <Spinner size="xs" />}
        {FOUND_WORDS.addFolder}
      </Button>
    </form>
  );

  // Always in the page, so a screen reader hears the line when it arrives.
  const saidLine = (
    <p aria-live="polite" className={cn("px-0.5 text-pretty text-muted-foreground text-xs leading-relaxed", said && "mt-2")}>
      {said}
    </p>
  );

  if (foundView(found) === "quiet") {
    return (
      <section aria-label={FOUND_WORDS.heading}>
        <div className="flex items-center justify-between gap-3 narrow:flex-wrap">
          <p className="min-w-0 flex-1 text-pretty text-muted-foreground text-xs leading-relaxed narrow:basis-full">
            {FOUND_WORDS.nothingFound}
          </p>
          <Button disabled={busy} onClick={() => void section.look(saved)} size="xs" variant="outline">
            {FOUND_WORDS.chooseFolder}
          </Button>
        </div>
        {(folders.length > 0 || typing) && (
          <Card className="mt-2 divide-y">
            {folderList}
            {form}
          </Card>
        )}
        {saidLine}
      </section>
    );
  }

  return (
    // Set apart from the saved workflows above it, as a group with its own heading.
    <section aria-label={FOUND_WORDS.heading} className="pt-4">
      <SectionHeading description={FOUND_WORDS.copy} title={FOUND_WORDS.heading} />
      <Card className="divide-y">
        <label className="flex cursor-pointer items-center gap-3 px-3.5 py-3">
          <span className="min-w-0 flex-1">
            <span className="block text-foreground text-sm">{FOUND_WORDS.switchLabel}</span>
            <span className="block text-pretty text-muted-foreground text-xs leading-relaxed">
              {foundStatusLine(found, on)}
            </span>
          </span>
          <Switch checked={on} onCheckedChange={(checked) => void section.setOn(checked)} />
        </label>
        {folderList}
        {on &&
          (form || (
            <button
              className="flex h-9 w-full items-center gap-2 px-3.5 text-left text-muted-foreground text-sm outline-none transition-colors duration-150 hover:bg-muted/60 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset disabled:pointer-events-none disabled:opacity-64"
              disabled={busy}
              onClick={() => void section.look(saved)}
              type="button"
            >
              <FolderPlusIcon aria-hidden="true" className="size-3.5" />
              {FOUND_WORDS.lookInFolder}
            </button>
          ))}
      </Card>
      {saidLine}

      {rows.length > 0 && (
        <Collapsible className="mt-3">
          <CollapsibleTrigger className="group/found -ms-1 flex h-7 items-center gap-1 rounded-md ps-1 pe-2 font-medium text-muted-foreground text-sm outline-none transition-colors duration-150 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring">
            <ChevronRightIcon
              aria-hidden="true"
              className="size-3.5 transition-transform duration-200 ease-snap group-data-[panel-open]/found:rotate-90"
            />
            {FOUND_WORDS.list}
          </CollapsibleTrigger>
          <CollapsiblePanel>
            <FoundWorkflowRows
              onToggle={(row, enabled) => void section.toggle(settings.hiddenWorkflowIds ?? [], row, enabled)}
              rows={rows}
            />
          </CollapsiblePanel>
        </Collapsible>
      )}
    </section>
  );
}

/**
 * The list behind "See the list": each workflow's title and why it is set aside. A row has a switch
 * when the switch decides whether it is used: a ready row, or one the person turned off. A row set
 * aside for another reason has none, because turning it on would change nothing.
 */
export function FoundWorkflowRows({
  rows,
  onToggle,
}: {
  rows: readonly FoundWorkflowSummary[];
  onToggle: (row: FoundWorkflowSummary, enabled: boolean) => void;
}) {
  return (
    <Card className="mt-2 divide-y">
      {rows.map((row) => {
        const note = rowNote(row);
        const words = (
          <span className="min-w-0 flex-1">
            <span
              className={cn("block truncate text-sm", row.status === "ready" ? "text-foreground" : "text-muted-foreground")}
              title={row.title}
            >
              {row.title}
            </span>
            {note && <span className="block text-pretty text-muted-foreground text-xs leading-relaxed">{note}</span>}
          </span>
        );
        if (row.status !== "ready" && row.reason !== "turned_off") {
          return (
            <div className="flex items-center gap-3 px-3.5 py-2" key={row.id}>
              {words}
            </div>
          );
        }
        return (
          <label className="flex cursor-pointer items-center gap-3 px-3.5 py-2" key={row.id}>
            {words}
            <Switch checked={row.enabled} onCheckedChange={(checked) => onToggle(row, checked)} size="sm" />
          </label>
        );
      })}
    </Card>
  );
}
