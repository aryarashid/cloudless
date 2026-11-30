import type { Conversation, ModelState, SetupStatus } from "@cloudless/shared";
import {
  EllipsisIcon,
  LockIcon,
  PanelLeftIcon,
  PencilLineIcon,
  PinIcon,
  PinOffIcon,
  SearchIcon,
  SettingsIcon,
  SquarePenIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import { CloudlessWordmark } from "~/components/brand/CloudlessMark";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "~/components/ui/alert-dialog";
import { Button } from "~/components/ui/button";
import { IconButton } from "~/components/ui/icon-button";
import { Kbd } from "~/components/ui/kbd";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "~/components/ui/menu";
import { ProgressBar } from "~/components/ui/progress";
import { activeDownload, downloadFraction, modelLabel, percentLabel, recommendedModels } from "~/lib/models";
import { cn, isMacDesktop, shortcutLabel, TRAFFIC_LIGHT_INSET } from "~/lib/utils";

export const SIDEBAR_WIDTH = 268;

// ─────────────────────────────── Date grouping ───────────────────────────────

const DAY_MS = 86_400_000;

/** Accepts timestamps in seconds or milliseconds. */
function toMillis(timestamp: number): number {
  return timestamp < 1e12 ? timestamp * 1000 : timestamp;
}

interface ConversationGroup {
  label: string;
  conversations: Conversation[];
}

function groupConversations(conversations: Conversation[], now: number): ConversationGroup[] {
  const startOfToday = new Date(now).setHours(0, 0, 0, 0);
  const groups: ConversationGroup[] = [
    { label: "Pinned", conversations: [] },
    { label: "Today", conversations: [] },
    { label: "Yesterday", conversations: [] },
    { label: "Previous 7 Days", conversations: [] },
    { label: "Older", conversations: [] },
  ];
  const sorted = [...conversations].sort((a, b) => toMillis(b.updatedAt) - toMillis(a.updatedAt));
  for (const conversation of sorted) {
    const updated = toMillis(conversation.updatedAt);
    let index = 4;
    if (conversation.pinned) index = 0;
    else if (updated >= startOfToday) index = 1;
    else if (updated >= startOfToday - DAY_MS) index = 2;
    else if (updated >= startOfToday - 7 * DAY_MS) index = 3;
    groups[index]?.conversations.push(conversation);
  }
  return groups.filter((group) => group.conversations.length > 0);
}

// ───────────────────────────────── Rows ─────────────────────────────────

function RenameField({
  initial,
  onCommit,
  onCancel,
}: {
  initial: string;
  onCommit: (title: string) => void;
  onCancel: () => void;
}) {
  const [value, setValue] = useState(initial);
  const settled = useRef(false);
  const ref = useRef<HTMLInputElement>(null);

  const mountedAt = useRef(0);

  useEffect(() => {
    mountedAt.current = performance.now();
    ref.current?.focus();
    ref.current?.select();
  }, []);

  const commit = () => {
    if (settled.current) return;
    settled.current = true;
    const title = value.trim();
    if (title && title !== initial) onCommit(title);
    else onCancel();
  };

  const handleBlur = () => {
    // A closing menu hands focus back to its button just after this field appears. Take it back.
    if (performance.now() - mountedAt.current < 400) {
      requestAnimationFrame(() => ref.current?.focus());
      return;
    }
    commit();
  };

  return (
    <input
      aria-label="Conversation name"
      className="h-8 w-full rounded-lg border border-ring bg-background px-2 text-foreground text-sm outline-none ring-[3px] ring-ring/20"
      maxLength={120}
      onBlur={handleBlur}
      onChange={(event) => setValue(event.target.value)}
      onKeyDown={(event) => {
        if (event.key === "Enter") {
          event.preventDefault();
          commit();
        } else if (event.key === "Escape") {
          event.preventDefault();
          settled.current = true;
          onCancel();
        }
      }}
      ref={ref}
      value={value}
    />
  );
}

function ConversationRow({
  conversation,
  active,
  busy,
  renaming,
  onSelect,
  onStartRename,
  onRename,
  onCancelRename,
  onTogglePin,
  onRequestDelete,
}: {
  conversation: Conversation;
  active: boolean;
  busy: boolean;
  renaming: boolean;
  onSelect: () => void;
  onStartRename: () => void;
  onRename: (title: string) => void;
  onCancelRename: () => void;
  onTogglePin: () => void;
  onRequestDelete: () => void;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const title = conversation.title?.trim() || "New chat";

  if (renaming) {
    return (
      <li className="px-0.5 py-px">
        <RenameField initial={title} onCancel={onCancelRename} onCommit={onRename} />
      </li>
    );
  }

  return (
    <li className="group/row relative">
      <button
        aria-current={active ? "page" : undefined}
        className={cn(
          "flex h-8 w-full items-center gap-2 rounded-lg ps-2.5 pe-8 text-left text-sm outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
          active
            ? "bg-foreground/[0.07] font-medium text-foreground dark:bg-white/[0.08]"
            : "text-foreground/80 hover:bg-accent hover:text-foreground",
          menuOpen && !active && "bg-accent text-foreground",
        )}
        onClick={onSelect}
        onDoubleClick={onStartRename}
        title={title}
        type="button"
      >
        <span className="min-w-0 flex-1 truncate">{title}</span>
        {busy && (
          <span aria-label="Writing a reply" className="size-1.5 shrink-0 rounded-full bg-primary" role="status" />
        )}
      </button>

      <Menu onOpenChange={setMenuOpen} open={menuOpen}>
        <MenuTrigger
          aria-label={`Options for ${title}`}
          className={cn(
            "absolute end-1 top-1 flex size-6 items-center justify-center rounded-md text-muted-foreground outline-none transition-[opacity,background-color,color] duration-150 hover:bg-foreground/8 hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring group-hover/row:opacity-100",
            menuOpen ? "bg-foreground/8 text-foreground opacity-100" : "opacity-0",
          )}
        >
          <EllipsisIcon className="size-4" />
        </MenuTrigger>
        <MenuPopup align="start" className="min-w-40" side="bottom">
          <MenuItem onClick={onStartRename}>
            <PencilLineIcon />
            Rename
          </MenuItem>
          <MenuItem onClick={onTogglePin}>
            {conversation.pinned ? <PinOffIcon /> : <PinIcon />}
            {conversation.pinned ? "Unpin" : "Pin"}
          </MenuItem>
          <MenuSeparator />
          <MenuItem onClick={onRequestDelete} variant="destructive">
            <Trash2Icon />
            Delete
          </MenuItem>
        </MenuPopup>
      </Menu>
    </li>
  );
}

// ──────────────────────────────── Footer ────────────────────────────────

function Footer({
  setup,
  models,
  onOpenSettings,
  onOpenModels,
}: {
  setup: SetupStatus;
  models: ModelState[];
  onOpenSettings: () => void;
  onOpenModels: () => void;
}) {
  const downloading = setup.backgroundDownloadsActive
    ? (activeDownload(recommendedModels(models, setup)) ?? activeDownload(models))
    : undefined;

  return (
    <div className="flex items-center gap-1.5 border-t px-2.5 py-2.5">
      {downloading ? (
        <button
          className="min-w-0 flex-1 rounded-lg border bg-card px-2.5 py-2 text-left outline-none transition-colors duration-150 hover:border-input focus-visible:ring-2 focus-visible:ring-ring"
          onClick={onOpenModels}
          title="See your models"
          type="button"
        >
          <span className="flex items-baseline justify-between gap-2 text-xs">
            <span className="truncate text-foreground">
              Setting up <span className="font-medium">{modelLabel(downloading)}</span>
            </span>
            <span className="shrink-0 text-muted-foreground tabular-nums">
              {downloading.status === "queued"
                ? "Up next"
                : percentLabel(downloadFraction(downloading))}
            </span>
          </span>
          <ProgressBar
            className="mt-2 h-1"
            label={`Setting up ${modelLabel(downloading)}`}
            value={downloadFraction(downloading)}
          />
        </button>
      ) : (
        <span className="flex min-w-0 flex-1 items-center gap-1.5 ps-1.5 text-muted-foreground text-xs">
          <LockIcon aria-hidden="true" className="size-3 shrink-0" />
          <span className="truncate">Private · On this device</span>
        </span>
      )}
      <IconButton label="Settings" onClick={onOpenSettings} shortcut={shortcutLabel(",")} tooltipSide="top">
        <SettingsIcon />
      </IconButton>
    </div>
  );
}

// ──────────────────────────────── Sidebar ────────────────────────────────

export interface SidebarProps {
  open: boolean;
  conversations: Conversation[];
  activeId: string | null;
  streamingIds: ReadonlySet<string>;
  search: string;
  setup: SetupStatus;
  models: ModelState[];
  onSearchChange: (value: string) => void;
  onSelect: (conversationId: string) => void;
  onNewChat: () => void;
  onToggle: () => void;
  onRename: (conversationId: string, title: string) => void;
  onTogglePin: (conversationId: string, pinned: boolean) => void;
  onDelete: (conversationId: string) => Promise<unknown> | void;
  onOpenSettings: () => void;
  onOpenModels: () => void;
}

export function Sidebar({
  open,
  conversations,
  activeId,
  streamingIds,
  search,
  setup,
  models,
  onSearchChange,
  onSelect,
  onNewChat,
  onToggle,
  onRename,
  onTogglePin,
  onDelete,
  onOpenSettings,
  onOpenModels,
}: SidebarProps) {
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<Conversation | null>(null);
  const [deleting, setDeleting] = useState(false);

  // Recomputed when the list changes, which is often enough for "Today" to stay right.
  const groups = useMemo(() => groupConversations(conversations, Date.now()), [conversations]);
  const searching = search.trim().length > 0;

  const confirmDelete = async () => {
    if (!pendingDelete) return;
    setDeleting(true);
    try {
      await onDelete(pendingDelete.id);
    } finally {
      setDeleting(false);
      setPendingDelete(null);
    }
  };

  return (
    <aside
      aria-label="Conversations"
      className="h-full shrink-0 overflow-hidden transition-[width] duration-200 ease-snap"
      inert={!open}
      style={{ width: open ? SIDEBAR_WIDTH : 0 }}
    >
      <div className="flex h-full flex-col border-r bg-sidebar" style={{ width: SIDEBAR_WIDTH }}>
        {/* Titlebar: drags the window, and leaves room for the macOS traffic lights. */}
        <div
          className="app-drag flex h-12 shrink-0 items-center justify-between gap-1 pe-2.5"
          style={{ paddingInlineStart: isMacDesktop ? TRAFFIC_LIGHT_INSET : 14 }}
        >
          {isMacDesktop ? <span /> : <CloudlessWordmark size={20} />}
          <div className="app-no-drag flex items-center gap-0.5">
            <IconButton label="Hide sidebar" onClick={onToggle} shortcut={shortcutLabel("B")}>
              <PanelLeftIcon />
            </IconButton>
            <IconButton label="New chat" onClick={onNewChat} shortcut={shortcutLabel("N")}>
              <SquarePenIcon />
            </IconButton>
          </div>
        </div>

        <div className="shrink-0 space-y-2 px-2.5 pt-1 pb-2">
          <button
            className="group/new flex h-9 w-full items-center gap-2 rounded-lg border bg-card px-2.5 font-medium text-foreground text-sm shadow-xs/5 outline-none transition-[border-color,background-color,scale] duration-150 hover:border-input active:scale-[0.99] focus-visible:ring-2 focus-visible:ring-ring"
            onClick={onNewChat}
            type="button"
          >
            <SquarePenIcon aria-hidden="true" className="size-4 text-muted-foreground" />
            <span className="flex-1 text-left">New chat</span>
            <Kbd className="bg-transparent text-secondary-label">{shortcutLabel("N")}</Kbd>
          </button>

          <label className="relative block">
            <span className="sr-only">Search conversations</span>
            <SearchIcon
              aria-hidden="true"
              className="pointer-events-none absolute start-2.5 top-2 size-4 text-muted-foreground/70"
            />
            <input
              className="h-8 w-full rounded-lg bg-foreground/[0.045] ps-8 pe-7 text-foreground text-sm outline-none transition-[background-color,box-shadow] duration-150 placeholder:text-placeholder focus:bg-background focus:ring-2 focus:ring-ring/40 dark:bg-white/[0.05] dark:focus:bg-black/20"
              onChange={(event) => onSearchChange(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape" && search) {
                  event.preventDefault();
                  onSearchChange("");
                }
              }}
              placeholder="Search"
              spellCheck={false}
              type="text"
              value={search}
            />
            {search && (
              <button
                aria-label="Clear search"
                className="absolute end-1 top-1 flex size-6 items-center justify-center rounded-md text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                onClick={() => onSearchChange("")}
                type="button"
              >
                <XIcon className="size-3.5" />
              </button>
            )}
          </label>
        </div>

        <nav aria-label="Conversation history" className="scroll-quiet min-h-0 flex-1 overflow-y-auto px-2.5 pb-3">
          {groups.length === 0 ? (
            <p className="px-2.5 pt-6 text-center text-muted-foreground text-xs leading-relaxed">
              {searching ? (
                <>
                  Nothing matches <span className="text-foreground">“{search.trim()}”</span>
                </>
              ) : (
                "Your conversations will appear here."
              )}
            </p>
          ) : (
            groups.map((group) => (
              <section className="pt-3 first:pt-1.5" key={group.label}>
                <h2 className="px-2.5 pb-1 font-medium text-[11px] text-secondary-label tracking-[0.02em]">
                  {group.label}
                </h2>
                <ul className="space-y-px">
                  {group.conversations.map((conversation) => (
                    <ConversationRow
                      active={conversation.id === activeId}
                      busy={streamingIds.has(conversation.id)}
                      conversation={conversation}
                      key={conversation.id}
                      onCancelRename={() => setRenamingId(null)}
                      onRename={(title) => {
                        setRenamingId(null);
                        onRename(conversation.id, title);
                      }}
                      onRequestDelete={() => setPendingDelete(conversation)}
                      onSelect={() => onSelect(conversation.id)}
                      onStartRename={() => setRenamingId(conversation.id)}
                      onTogglePin={() => onTogglePin(conversation.id, !conversation.pinned)}
                      renaming={renamingId === conversation.id}
                    />
                  ))}
                </ul>
              </section>
            ))
          )}
        </nav>

        <Footer
          models={models}
          onOpenModels={onOpenModels}
          onOpenSettings={onOpenSettings}
          setup={setup}
        />
      </div>

      <AlertDialog
        onOpenChange={(next) => {
          if (!next && !deleting) setPendingDelete(null);
        }}
        open={pendingDelete !== null}
      >
        <AlertDialogPopup className="max-w-sm">
          <AlertDialogHeader>
            <AlertDialogTitle className="text-lg">Delete this conversation?</AlertDialogTitle>
            <AlertDialogDescription>
              “{pendingDelete?.title?.trim() || "New chat"}” will be removed from this computer. This
              can't be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>Cancel</AlertDialogClose>
            <Button disabled={deleting} onClick={() => void confirmDelete()} variant="destructive">
              Delete
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </aside>
  );
}
