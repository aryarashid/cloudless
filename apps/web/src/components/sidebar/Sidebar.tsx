import type { AccelerationInfo, Conversation, ModelState, SetupStatus, UpdateState } from "@cloudless/shared";
import {
  ArrowUpCircleIcon,
  EllipsisIcon,
  FileDownIcon,
  PanelLeftIcon,
  PauseIcon,
  PencilLineIcon,
  PinIcon,
  PinOffIcon,
  PlayIcon,
  SearchIcon,
  SettingsIcon,
  SquarePenIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import {
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Ref,
  type RefObject,
} from "react";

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
import {
  activeDownload,
  downloadFraction,
  isInProgress,
  isInstalled,
  modelLabel,
  percentLabel,
  recommendedModels,
} from "~/lib/models";
import { updatePill } from "~/lib/updates";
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
  /** `byKey` is true when Enter or Escape ended the rename, so the row should take focus back. */
  onCommit: (title: string, byKey: boolean) => void;
  onCancel: (byKey: boolean) => void;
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

  const commit = (byKey: boolean) => {
    if (settled.current) return;
    settled.current = true;
    const title = value.trim();
    if (title && title !== initial) onCommit(title, byKey);
    else onCancel(byKey);
  };

  const handleBlur = () => {
    // A closing menu hands focus back to its button just after this field appears. Take it back.
    if (performance.now() - mountedAt.current < 400) {
      requestAnimationFrame(() => ref.current?.focus());
      return;
    }
    commit(false);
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
          commit(true);
        } else if (event.key === "Escape") {
          event.preventDefault();
          settled.current = true;
          onCancel(true);
        }
      }}
      ref={ref}
      value={value}
    />
  );
}

/**
 * A row that had keyboard focus when React took it out. Pinning or renaming a chat can move it to
 * another date group, which rebuilds its row, so the rebuilt row takes focus back.
 */
interface FocusHandoff {
  conversationId: string;
  /** The options button, or its open menu, had focus rather than the row itself. */
  options: boolean;
}

function ConversationRow({
  conversation,
  active,
  busy,
  renaming,
  focusHandoff,
  onSelect,
  onStartRename,
  onRename,
  onCancelRename,
  onTogglePin,
  onExport,
  onRequestDelete,
}: {
  conversation: Conversation;
  active: boolean;
  busy: boolean;
  renaming: boolean;
  focusHandoff: RefObject<FocusHandoff | null>;
  onSelect: () => void;
  onStartRename: () => void;
  onRename: (title: string) => void;
  onCancelRename: () => void;
  onTogglePin: () => void;
  onExport: () => void;
  onRequestDelete: () => void;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const title = conversation.title?.trim() || "New chat";
  const item = useRef<HTMLLIElement>(null);
  const rowButton = useRef<HTMLButtonElement>(null);
  const optionsButton = useRef<HTMLButtonElement>(null);
  const menuOpenNow = useRef(menuOpen);
  menuOpenNow.current = menuOpen;
  // Set when Enter or Escape ends a rename, so focus goes from the closing field back to the row.
  const refocusAfterRename = useRef(false);

  useLayoutEffect(() => {
    const handoff = focusHandoff.current;
    if (handoff?.conversationId === conversation.id) {
      focusHandoff.current = null;
      (handoff.options ? optionsButton : rowButton).current?.focus({ preventScroll: true });
    } else if (!renaming && refocusAfterRename.current) {
      rowButton.current?.focus({ preventScroll: true });
    }
    refocusAfterRename.current = false;

    // The row, its rename field or its options button. The menu is in a portal, outside the row.
    const element = item.current;
    const options = optionsButton.current;
    return () => {
      const focused = document.activeElement;
      const inMenu = menuOpenNow.current && focused?.closest('[role="menu"]') != null;
      if (focused && (element?.contains(focused) || inMenu)) {
        focusHandoff.current = { conversationId: conversation.id, options: focused === options || inMenu };
      }
    };
  }, [conversation.id, focusHandoff, renaming]);

  if (renaming) {
    const finish = (byKey: boolean) => {
      refocusAfterRename.current = byKey;
    };
    return (
      <li className="px-0.5 py-px" ref={item}>
        <RenameField
          initial={title}
          onCancel={(byKey) => {
            finish(byKey);
            onCancelRename();
          }}
          onCommit={(next, byKey) => {
            finish(byKey);
            onRename(next);
          }}
        />
      </li>
    );
  }

  return (
    <li className="group/row relative" ref={item}>
      <button
        aria-current={active ? "page" : undefined}
        className={cn(
          "flex h-7 w-full items-center gap-2 rounded-[6px] ps-2.5 pe-7 text-left text-[0.8125rem] outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
          active
            ? "bg-foreground/[0.08] font-medium text-foreground"
            : "text-foreground/82 hover:bg-accent hover:text-foreground",
          menuOpen && !active && "bg-accent text-foreground",
        )}
        data-conversation-row={conversation.id}
        onClick={onSelect}
        onDoubleClick={onStartRename}
        ref={rowButton}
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
          ref={optionsButton}
          className={cn(
            "absolute end-1 top-1 flex size-6 items-center justify-center rounded-md text-muted-foreground outline-none transition-[opacity,background-color,color] duration-150 hover:bg-foreground/8 hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring group-hover/row:opacity-100",
            menuOpen ? "bg-foreground/8 text-foreground opacity-100" : "opacity-0",
          )}
        >
          <EllipsisIcon className="size-4" />
        </MenuTrigger>
        <MenuPopup align="start" className="min-w-44" side="bottom">
          <MenuItem onClick={onStartRename}>
            <PencilLineIcon />
            Rename
          </MenuItem>
          <MenuItem onClick={onTogglePin}>
            {conversation.pinned ? <PinOffIcon /> : <PinIcon />}
            {conversation.pinned ? "Unpin" : "Pin"}
          </MenuItem>
          <MenuItem onClick={onExport}>
            <FileDownIcon />
            Export as Markdown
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

const CARD_ACTION =
  "flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 font-medium text-xs outline-none transition-[background-color,color,scale] duration-150 active:scale-[0.96] focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-60";

/** The background-setup card: what is downloading, with a way to hold it and carry on later. */
function DownloadsCard({
  setup,
  models,
  onOpenModels,
  onPause,
  onResume,
}: {
  setup: SetupStatus;
  models: ModelState[];
  onOpenModels: () => void;
  onPause: () => Promise<void> | void;
  onResume: () => Promise<void> | void;
}) {
  const [working, setWorking] = useState(false);
  const paused = Boolean(setup.backgroundDownloadsPaused);
  const trio = recommendedModels(models, setup);
  const downloading =
    !paused && setup.backgroundDownloadsActive
      ? (activeDownload(trio) ?? activeDownload(models))
      : undefined;
  // While paused nothing is in progress, so show the model that will carry on first.
  // A model the person started by hand while paused is not waiting on Resume.
  const held = paused ? trio.filter((model) => !isInstalled(model) && !isInProgress(model)) : [];
  const waiting = held.find((model) => model.downloadedBytes > 0) ?? held[0];

  // Paused with nothing left to fetch means there is nothing to resume, so the card goes away.
  if (paused ? !waiting : !downloading) return null;

  const run = async (action: () => Promise<void> | void) => {
    setWorking(true);
    try {
      await action();
    } finally {
      setWorking(false);
    }
  };

  const model = downloading ?? waiting;
  const fraction = model ? downloadFraction(model) : 0;

  return (
    <div className="mx-2.5 mt-2.5 animate-fade rounded-xl border bg-card px-2.5 pt-2 pb-2.5">
      <div className="flex items-center gap-1.5">
        {paused ? (
          <span className="flex h-5 min-w-0 items-center gap-1 rounded-full bg-foreground/6 ps-1.5 pe-2 font-medium text-[11px] text-muted-foreground">
            <PauseIcon aria-hidden="true" className="size-3 shrink-0 fill-current" strokeWidth={0} />
            <span className="truncate">Downloads paused</span>
          </span>
        ) : (
          <button
            className="min-w-0 flex-1 truncate rounded-md text-left text-foreground text-xs outline-none transition-colors duration-150 hover:text-primary focus-visible:ring-2 focus-visible:ring-ring"
            onClick={onOpenModels}
            title="See your models"
            type="button"
          >
            Setting up <span className="font-medium">{model ? modelLabel(model) : "your models"}</span>
          </button>
        )}
        {paused ? (
          <button
            className={cn(CARD_ACTION, "ms-auto bg-primary-soft text-primary hover:bg-primary/14 dark:hover:bg-primary/20")}
            disabled={working}
            onClick={() => void run(onResume)}
            type="button"
          >
            <PlayIcon aria-hidden="true" className="size-3 fill-current" strokeWidth={0} />
            Resume
          </button>
        ) : (
          <button
            aria-label="Pause downloads"
            className={cn(CARD_ACTION, "text-muted-foreground hover:bg-accent hover:text-foreground")}
            disabled={working}
            onClick={() => void run(onPause)}
            type="button"
          >
            <PauseIcon aria-hidden="true" className="size-3 fill-current" strokeWidth={0} />
            Pause
          </button>
        )}
      </div>

      <div className="mt-2 flex items-center gap-2">
        <ProgressBar
          className={cn("h-1 flex-1", paused && "[&>div]:bg-foreground/30")}
          label={model ? `${paused ? "Paused" : "Setting up"} ${modelLabel(model)}` : "Downloads"}
          value={fraction}
        />
        <span className="shrink-0 text-[11px] text-muted-foreground tabular-nums">
          {!paused && model?.status === "queued" ? "Up next" : percentLabel(fraction)}
        </span>
      </div>
      {paused && (
        <p className="mt-1.5 text-[11px] text-secondary-label leading-snug">
          {model ? `${modelLabel(model)} will carry on from here.` : "Your progress is saved."}
        </p>
      )}
    </div>
  );
}

/** A quiet word that a newer Cloudless is waiting. It takes the place of the privacy line while it shows. */
function UpdatePill({ update, onInstall }: { update: UpdateState | null; onInstall: () => void }) {
  const pill = updatePill(update);
  if (!pill) return null;
  const downloading = update?.status === "downloading";
  return (
    <button
      className={cn(
        "flex h-6 min-w-0 animate-message items-center gap-1.5 rounded-full border border-primary/20 bg-primary-soft ps-1.5 pe-2.5 font-medium text-primary text-xs outline-none",
        "transition-[background-color,border-color,scale] duration-150 focus-visible:ring-2 focus-visible:ring-ring",
        pill.actionable ? "hover:border-primary/35 active:scale-[0.96]" : "cursor-default",
      )}
      disabled={!pill.actionable}
      onClick={onInstall}
      title={pill.detail}
      type="button"
    >
      {downloading ? (
        <span aria-hidden="true" className="ms-1 size-1.5 shrink-0 rounded-full bg-primary" />
      ) : (
        <ArrowUpCircleIcon aria-hidden="true" className="size-3.5 shrink-0" />
      )}
      <span className="truncate tabular-nums">{pill.label}</span>
    </button>
  );
}

/** The sidebar's one line about where replies are made. Engine names stay in Settings. */
export function footerLine(acceleration: AccelerationInfo | null): string {
  return acceleration?.mlxInstalling ? "Getting faster in the background…" : "Running on this computer";
}

function Footer({
  acceleration,
  update,
  onInstallUpdate,
  onOpenComputer,
  onOpenSettings,
}: {
  acceleration: AccelerationInfo | null;
  update: UpdateState | null;
  onInstallUpdate: () => void;
  onOpenComputer: () => void;
  onOpenSettings: () => void;
}) {
  const updating = updatePill(update) !== null;
  return (
    <div className="flex items-center gap-1.5 px-2.5 py-2">
      <span
        className={cn(
          "flex min-w-0 flex-1 items-center gap-1.5 text-muted-foreground text-xs",
          updating ? "ps-0.5" : "ps-1.5",
        )}
      >
        {updating ? (
          <UpdatePill onInstall={onInstallUpdate} update={update} />
        ) : (
          <button
            className="flex min-w-0 items-center gap-1.5 rounded-md py-0.5 text-left text-[0.75rem] text-secondary-label outline-none transition-colors duration-150 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
            onClick={onOpenComputer}
            title="See this computer's settings"
            type="button"
          >
            <span className="truncate">{footerLine(acceleration)}</span>
          </button>
        )}
      </span>
      <IconButton label="Settings" onClick={onOpenSettings} shortcut={shortcutLabel(",")} tooltipSide="top">
        <SettingsIcon />
      </IconButton>
    </div>
  );
}

// ──────────────────────────────── Sidebar ────────────────────────────────

/**
 * The × at the end of the search box. It goes away with the text it clears, so focus goes back to
 * the box first. Otherwise it falls to the page, and keyboard users start over from the top.
 */
export function ClearSearchButton({
  field,
  onClear,
}: {
  field: RefObject<HTMLInputElement | null>;
  onClear: () => void;
}) {
  return (
    <button
      aria-label="Clear search"
      className="absolute end-1 top-1 flex size-6 items-center justify-center rounded-md text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
      onClick={() => {
        field.current?.focus();
        onClear();
      }}
      type="button"
    >
      <XIcon aria-hidden="true" className="size-3.5" />
    </button>
  );
}

export interface SidebarHandle {
  focusSearch: () => void;
}

export interface SidebarProps {
  ref?: Ref<SidebarHandle>;
  open: boolean;
  /** The window is narrow, so the sidebar floats over the chat with a backdrop behind it. */
  overlay: boolean;
  conversations: Conversation[];
  activeId: string | null;
  streamingIds: ReadonlySet<string>;
  search: string;
  setup: SetupStatus;
  models: ModelState[];
  acceleration?: AccelerationInfo | null;
  /** What the desktop app last said about updates. Null in a browser. */
  update?: UpdateState | null;
  onInstallUpdate?: () => void;
  onSearchChange: (value: string) => void;
  onSelect: (conversationId: string) => void;
  onNewChat: () => void;
  onToggle: () => void;
  onRename: (conversationId: string, title: string) => void;
  onTogglePin: (conversationId: string, pinned: boolean) => void;
  onDelete: (conversationId: string) => Promise<unknown> | void;
  onExport: (conversation: Conversation) => void;
  onPauseDownloads: () => Promise<void> | void;
  onResumeDownloads: () => Promise<void> | void;
  onOpenSettings: () => void;
  onOpenComputer?: () => void;
  onOpenModels: () => void;
}

export function Sidebar({
  ref,
  open,
  overlay,
  conversations,
  activeId,
  streamingIds,
  search,
  setup,
  models,
  acceleration = null,
  update = null,
  onInstallUpdate,
  onSearchChange,
  onSelect,
  onNewChat,
  onToggle,
  onRename,
  onTogglePin,
  onDelete,
  onExport,
  onPauseDownloads,
  onResumeDownloads,
  onOpenSettings,
  onOpenComputer,
  onOpenModels,
}: SidebarProps) {
  const searchField = useRef<HTMLInputElement>(null);
  const drawer = useRef<HTMLElement>(null);
  // Floating over the chat, the sidebar is the only thing that can be used, so focus moves into it.
  // The panel itself takes it, not its first button, whose tooltip would swallow the first Escape.
  useEffect(() => {
    if (overlay && open) drawer.current?.focus({ preventScroll: true });
  }, [overlay, open]);
  useImperativeHandle(ref, () => ({
    focusSearch: () => {
      searchField.current?.focus();
      searchField.current?.select();
    },
  }));
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<Conversation | null>(null);
  const [deleting, setDeleting] = useState(false);
  const newChatButton = useRef<HTMLButtonElement>(null);
  const focusHandoff = useRef<FocusHandoff | null>(null);
  // Where focus goes once a confirmed delete closes its dialog: the chat after it, or before it.
  const afterDelete = useRef<{ deletedId: string; next: string[] } | null>(null);

  // Recomputed when the list changes, which is often enough for "Today" to stay right.
  const groups = useMemo(() => groupConversations(conversations, Date.now()), [conversations]);
  const searching = search.trim().length > 0;

  // Runs after the rows' own effects. A handoff no row took means the focused row has gone, for
  // example when a new name drops it out of the search results. Focus would be on nothing.
  useLayoutEffect(() => {
    if (!focusHandoff.current) return;
    focusHandoff.current = null;
    const focused = document.activeElement;
    if (!focused || focused === document.body) searchField.current?.focus({ preventScroll: true });
  });

  const rowButton = (conversationId: string) =>
    [...(drawer.current?.querySelectorAll<HTMLElement>("[data-conversation-row]") ?? [])].find(
      (element) => element.dataset.conversationRow === conversationId,
    );

  const focusAfterDelete = () => {
    const plan = afterDelete.current;
    afterDelete.current = null;
    // Cancelled, or the delete failed and the row is still there: back to its options button.
    if (!plan || rowButton(plan.deletedId)) return true;
    for (const conversationId of plan.next) {
      const target = rowButton(conversationId);
      if (target) return target;
    }
    return newChatButton.current ?? true;
  };

  const confirmDelete = async () => {
    if (!pendingDelete) return;
    // Deleting the open chat starts a new one, and the app puts focus in the message box.
    if (pendingDelete.id !== activeId) {
      const order = groups.flatMap((group) => group.conversations.map((conversation) => conversation.id));
      const index = order.indexOf(pendingDelete.id);
      afterDelete.current = {
        deletedId: pendingDelete.id,
        next: [...order.slice(index + 1), ...order.slice(0, Math.max(index, 0)).reverse()],
      };
    }
    setDeleting(true);
    try {
      await onDelete(pendingDelete.id);
    } finally {
      setDeleting(false);
      setPendingDelete(null);
    }
  };

  return (
    <>
      {overlay && (
        // Drag regions ignore stacking, so the backdrop opts out to stay clickable over the titlebar.
        <div
          aria-hidden="true"
          className={cn(
            "app-no-drag fixed inset-0 z-30 bg-[var(--overlay)] transition-opacity duration-200 ease-snap",
            open ? "opacity-100" : "pointer-events-none opacity-0",
          )}
          onClick={onToggle}
        />
      )}
    <aside
      aria-label="Conversations"
      className={cn(
        "h-full shrink-0 overflow-hidden outline-none ease-snap",
        overlay
          ? "fixed inset-y-0 start-0 z-40 transition-[translate,box-shadow] duration-200"
          : "transition-[width] duration-200",
        overlay && (open ? "translate-x-0 shadow-dialog" : "-translate-x-full"),
      )}
      inert={!open}
      ref={drawer}
      tabIndex={overlay && open ? -1 : undefined}
      style={{ width: overlay || open ? SIDEBAR_WIDTH : 0 }}
    >
      <div className="flex h-full flex-col border-r bg-sidebar" style={{ width: SIDEBAR_WIDTH }}>
        {/* Titlebar: drags the window, and leaves room for the macOS traffic lights. */}
        <div
          className="app-drag flex h-12 shrink-0 items-center justify-between gap-1 pe-2.5"
          style={{ paddingInlineStart: isMacDesktop ? TRAFFIC_LIGHT_INSET : 14 }}
        >
          {isMacDesktop ? <span /> : <CloudlessWordmark height={18} />}
          <div className="app-no-drag flex items-center gap-0.5">
            <IconButton label="Hide sidebar" onClick={onToggle} shortcut={shortcutLabel("B")}>
              <PanelLeftIcon />
            </IconButton>
            <IconButton label="New chat" onClick={onNewChat} shortcut={shortcutLabel("N")}>
              <SquarePenIcon />
            </IconButton>
          </div>
        </div>

        <div className="shrink-0 space-y-1.5 px-2.5 pt-1 pb-2">
          <button
            ref={newChatButton}
            className="group/new flex min-h-7 w-full items-center gap-2 rounded-[6px] px-2 py-1 font-medium text-[0.8125rem] text-foreground outline-none transition-[background-color,scale] duration-150 hover:bg-accent active:scale-[0.98] focus-visible:ring-2 focus-visible:ring-ring"
            onClick={onNewChat}
            type="button"
          >
            <SquarePenIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="min-w-0 flex-1 truncate text-left">New chat</span>
            <Kbd className="shrink-0 bg-transparent text-secondary-label">{shortcutLabel("N")}</Kbd>
          </button>

          <label className="relative block">
            <span className="sr-only">Search conversations</span>
            <SearchIcon
              aria-hidden="true"
              className="pointer-events-none absolute start-2 top-1.5 size-3.5 text-muted-foreground/70"
            />
            <input
              className="peer h-7 w-full rounded-[6px] bg-foreground/[0.05] ps-7 pe-7 text-[0.8125rem] text-foreground outline-none transition-[background-color,box-shadow] duration-150 placeholder:text-placeholder focus:bg-background focus:ring-2 focus:ring-ring/40 dark:bg-foreground/[0.06] dark:focus:bg-background/70"
              onChange={(event) => onSearchChange(event.target.value)}
              onKeyDown={(event) => {
                if (event.key !== "Escape") return;
                // The first press clears the search. The next one hands focus back to the page, or
                // closes the sidebar when it floats over the chat, since nothing behind it can take focus.
                event.preventDefault();
                if (search) onSearchChange("");
                else if (overlay) onToggle();
                else event.currentTarget.blur();
              }}
              placeholder="Search"
              ref={searchField}
              spellCheck={false}
              type="text"
              value={search}
            />
            {search && (
              <ClearSearchButton field={searchField} onClear={() => onSearchChange("")} />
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
                      focusHandoff={focusHandoff}
                      key={conversation.id}
                      onCancelRename={() => setRenamingId(null)}
                      onRename={(title) => {
                        setRenamingId(null);
                        onRename(conversation.id, title);
                      }}
                      onExport={() => onExport(conversation)}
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

        <div className="shrink-0 border-t">
          <DownloadsCard
            models={models}
            onOpenModels={onOpenModels}
            onPause={onPauseDownloads}
            onResume={onResumeDownloads}
            setup={setup}
          />
          <Footer
            acceleration={acceleration}
            onInstallUpdate={() => onInstallUpdate?.()}
            onOpenComputer={onOpenComputer ?? onOpenSettings}
            onOpenSettings={onOpenSettings}
            update={update}
          />
        </div>
      </div>

      <AlertDialog
        onOpenChange={(next) => {
          if (!next && !deleting) setPendingDelete(null);
        }}
        open={pendingDelete !== null}
      >
        <AlertDialogPopup className="max-w-sm" finalFocus={focusAfterDelete}>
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
    </>
  );
}
