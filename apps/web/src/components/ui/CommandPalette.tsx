import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import type { Conversation } from "@cloudless/shared";
import { MessageSquareIcon, PinIcon, SearchIcon, type LucideIcon } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";

import { Kbd } from "~/components/ui/kbd";
import { api } from "~/lib/api";
import { rankMatches } from "~/lib/paletteSearch";
import { timeAgo } from "~/lib/storage";
import { cn } from "~/lib/utils";

export interface PaletteAction {
  id: string;
  label: string;
  icon: LucideIcon;
  /** Other words that should find this action. */
  keywords?: string;
  /** The key chord that does the same thing, for example "⌘N". */
  shortcut?: string;
  /** A quiet note at the end of the row, for example why the action has nothing to do yet. */
  note?: string;
  run: () => void;
  /** Where the cursor goes afterwards: back where it was, or into the message box. */
  focus?: "restore" | "composer";
  /** Run only once the palette has gone, for actions that open a window of their own. */
  afterClose?: boolean;
}

export interface CommandPaletteProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  actions: readonly PaletteAction[];
  /** The conversations already on hand, shown until the full list arrives. */
  conversations: readonly Conversation[];
  activeId: string | null;
  onSelectConversation: (conversationId: string) => void;
}

/** How many recent chats are offered before anything is typed. */
const RECENT_COUNT = 7;
/** The most chats listed for one search. Typing more narrows it further. */
const MAX_CHATS = 40;
/** How long to wait after a keystroke before asking the app to look inside messages too. */
const DEEP_SEARCH_DELAY_MS = 140;

type Row =
  | { key: string; kind: "action"; action: PaletteAction }
  | { key: string; kind: "chat"; conversation: Conversation; inMessages: boolean };

const chatTitle = (conversation: Conversation) => conversation.title?.trim() || "New chat";

/**
 * One box for getting anywhere: type to find a chat or an action, arrow to it, press Return.
 * Titles are matched as you type. Chats that only mention the words inside their messages follow
 * a moment later.
 */
export function CommandPalette({
  open,
  onOpenChange,
  actions,
  conversations,
  activeId,
  onSelectConversation,
}: CommandPaletteProps) {
  const [query, setQuery] = useState("");
  const [cursor, setCursor] = useState(0);
  const [everyChat, setEveryChat] = useState<readonly Conversation[] | null>(null);
  const [deep, setDeep] = useState<{ query: string; found: readonly Conversation[] } | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const listId = useId();
  const afterFocus = useRef<"restore" | "composer">("restore");
  const afterClose = useRef<(() => void) | null>(null);

  // Each opening starts clean, with the whole list of chats rather than whatever the sidebar is showing.
  useEffect(() => {
    if (!open) return;
    setQuery("");
    setCursor(0);
    setDeep(null);
    afterFocus.current = "restore";
    const request = new AbortController();
    void api
      .listConversations(undefined, request.signal)
      .then(setEveryChat)
      .catch(() => undefined);
    return () => request.abort();
  }, [open]);

  const trimmed = query.trim();
  useEffect(() => {
    if (!open || trimmed.length < 2) return;
    const request = new AbortController();
    const timer = window.setTimeout(() => {
      void api
        .listConversations(trimmed, request.signal)
        .then((found) => setDeep({ query: trimmed, found }))
        .catch(() => undefined);
    }, DEEP_SEARCH_DELAY_MS);
    return () => {
      window.clearTimeout(timer);
      request.abort();
    };
  }, [open, trimmed]);

  const chats = everyChat ?? conversations;
  const rows = useMemo<Row[]>(() => {
    const actionRows: Row[] = rankMatches(trimmed, actions, (action) => ({
      title: action.label,
      supporting: action.keywords,
    })).map((action) => ({ key: `action:${action.id}`, kind: "action", action }));

    const newestFirst = [...chats].sort((a, b) => b.updatedAt - a.updatedAt);
    if (!trimmed) {
      return [
        ...actionRows,
        ...newestFirst
          .slice(0, RECENT_COUNT)
          .map((conversation): Row => ({ key: conversation.id, kind: "chat", conversation, inMessages: false })),
      ];
    }
    const byTitle = rankMatches(trimmed, newestFirst, (conversation) => ({
      title: chatTitle(conversation),
      supporting: conversation.lastMessagePreview,
    }));
    const listed = new Set(byTitle.map((conversation) => conversation.id));
    const byMessages = deep?.query === trimmed ? deep.found.filter((conversation) => !listed.has(conversation.id)) : [];
    return [
      ...actionRows,
      ...byTitle.map((conversation): Row => ({ key: conversation.id, kind: "chat", conversation, inMessages: false })),
      ...byMessages.map((conversation): Row => ({ key: conversation.id, kind: "chat", conversation, inMessages: true })),
    ].slice(0, actionRows.length + MAX_CHATS);
  }, [trimmed, actions, chats, deep]);

  const active = Math.min(cursor, Math.max(0, rows.length - 1));
  const optionId = (index: number) => `${listId}-option-${index}`;

  // The highlighted row stays in view as the arrow keys move through a long list.
  useEffect(() => {
    if (!open) return;
    list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [open, active, rows]);

  const choose = (row: Row | undefined) => {
    if (!row) return;
    if (row.kind === "chat") {
      afterFocus.current = "composer";
      onSelectConversation(row.conversation.id);
    } else {
      afterFocus.current = row.action.focus ?? "restore";
      if (row.action.afterClose) afterClose.current = row.action.run;
      else row.action.run();
    }
    onOpenChange(false);
  };

  const move = (to: number) => {
    if (rows.length === 0) return;
    setCursor(((to % rows.length) + rows.length) % rows.length);
  };

  const firstChat = rows.findIndex((row) => row.kind === "chat");
  const now = Date.now();

  const renderRow = (row: Row, index: number) => {
    const selected = index === active;
    const common = {
      "aria-selected": selected,
      className: cn(
        "flex h-9 cursor-default items-center gap-2.5 rounded-lg px-2.5 text-[0.8125rem] text-foreground outline-none",
        selected && "bg-accent",
      ),
      id: optionId(index),
      onClick: () => choose(row),
      // Only a real movement of the pointer moves the highlight, never the list scrolling under it.
      onMouseMove: () => {
        if (index !== active) setCursor(index);
      },
      role: "option" as const,
    };
    if (row.kind === "action") {
      const Icon = row.action.icon;
      return (
        <div {...common}>
          <Icon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate">{row.action.label}</span>
          {row.action.note && <span className="shrink-0 text-secondary-label text-xs">{row.action.note}</span>}
          {row.action.shortcut && (
            <Kbd className="h-5 shrink-0 bg-transparent text-[11px] text-secondary-label">{row.action.shortcut}</Kbd>
          )}
        </div>
      );
    }
    const { conversation } = row;
    const Icon = conversation.pinned ? PinIcon : MessageSquareIcon;
    const note =
      conversation.id === activeId ? "Open now" : row.inMessages ? "In messages" : timeAgo(conversation.updatedAt, now);
    return (
      <div {...common}>
        <Icon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate">{chatTitle(conversation)}</span>
        {note && <span className="shrink-0 text-secondary-label text-xs tabular-nums">{note}</span>}
      </div>
    );
  };

  const heading = (label: string) => (
    <div aria-hidden="true" className="px-2.5 pt-2 pb-1 font-medium text-[11px] text-secondary-label">
      {label}
    </div>
  );

  return (
    <DialogPrimitive.Root
      onOpenChange={onOpenChange}
      onOpenChangeComplete={(nowOpen) => {
        if (nowOpen) return;
        const run = afterClose.current;
        afterClose.current = null;
        run?.();
      }}
      open={open}
    >
      <DialogPrimitive.Portal>
        <DialogPrimitive.Backdrop className="fixed inset-0 z-50 bg-black/15 transition-opacity duration-150 data-ending-style:opacity-0 data-starting-style:opacity-0 dark:bg-black/40" />
        <DialogPrimitive.Viewport className="fixed inset-0 z-50 flex justify-center px-4 pt-[min(16vh,8.5rem)] pb-4 [-webkit-app-region:no-drag]">
          <DialogPrimitive.Popup
            aria-label="Go to a chat or run an action"
            className="dialog-glass flex max-h-[min(27rem,100%)] w-full max-w-[36rem] origin-top flex-col self-start overflow-hidden rounded-2xl border text-popover-foreground outline-none transition-[scale,opacity] duration-150 ease-snap data-ending-style:scale-[0.985] data-starting-style:scale-[0.985] data-ending-style:opacity-0 data-starting-style:opacity-0"
            finalFocus={() =>
              afterFocus.current === "composer" ? (document.getElementById("composer-field") ?? true) : true
            }
            initialFocus={input}
          >
            <div className="flex h-12 shrink-0 items-center gap-2.5 border-b px-4">
              <SearchIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
              <input
                aria-activedescendant={rows.length > 0 ? optionId(active) : undefined}
                aria-autocomplete="list"
                aria-controls={listId}
                aria-expanded="true"
                aria-label="Search chats and actions"
                autoCapitalize="off"
                autoComplete="off"
                autoCorrect="off"
                className="h-full min-w-0 flex-1 bg-transparent text-[0.9375rem] text-foreground outline-none placeholder:text-placeholder"
                onChange={(event) => {
                  setQuery(event.target.value);
                  setCursor(0);
                }}
                onKeyDown={(event) => {
                  // Keys belong to the input method while it is composing a character.
                  if (event.nativeEvent.isComposing) return;
                  if (event.key === "ArrowDown") move(active + 1);
                  else if (event.key === "ArrowUp") move(active - 1);
                  else if (event.key === "Home" && rows.length > 0) setCursor(0);
                  else if (event.key === "End" && rows.length > 0) setCursor(rows.length - 1);
                  else if (event.key === "Enter") choose(rows[active]);
                  else return;
                  event.preventDefault();
                }}
                placeholder="Search chats and actions"
                ref={input}
                role="combobox"
                spellCheck={false}
                type="text"
                value={query}
              />
              <Kbd className="h-5 shrink-0 bg-transparent text-[11px] text-secondary-label">esc</Kbd>
            </div>

            <div
              aria-label="Results"
              className="scroll-quiet min-h-0 flex-1 overflow-y-auto p-1.5"
              id={listId}
              ref={list}
              role="listbox"
            >
              {rows.length === 0 ? (
                <p className="px-2.5 py-6 text-center text-muted-foreground text-sm">
                  Nothing matches “{trimmed}”.
                </p>
              ) : (
                rows.map((row, index) => (
                  <div key={row.key} role="presentation">
                    {index === 0 && row.kind === "action" && heading("Actions")}
                    {index === firstChat && heading(trimmed ? "Chats" : "Recent chats")}
                    {renderRow(row, index)}
                  </div>
                ))
              )}
            </div>
          </DialogPrimitive.Popup>
        </DialogPrimitive.Viewport>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
