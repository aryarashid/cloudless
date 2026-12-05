// @vitest-environment jsdom
import type { Conversation } from "@cloudless/shared";
import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import { Sidebar, type SidebarProps } from "../../components/sidebar/Sidebar";
import { TooltipProvider } from "../../components/ui/tooltip";

// Renaming, pinning or deleting a chat from the sidebar took the focused control off the page.
// Rename swaps the row for a text field and back, and pin and rename can move the row to another
// date group, which rebuilds it. Keyboard users were left on nothing, so the next Tab started over
// at the top of the window. These tests drive the real sidebar and check where focus lands.

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const DAY = 86_400_000;
const now = Date.now();

const chat = (id: string, title: string, updatedAt = now, pinned = false): Conversation => ({
  id, title, updatedAt, pinned, createdAt: updatedAt, modelId: "fast", messageCount: 1, lastMessagePreview: "",
});

let container: HTMLDivElement;
let root: Root;
const onSelect = vi.fn();

interface HarnessOptions {
  activeId?: string | null;
  /** When false, deleting leaves the chat in the list, as when the server refuses. */
  deleteSucceeds?: boolean;
}

function Harness({ initial, activeId = null, deleteSucceeds = true }: { initial: Conversation[] } & HarnessOptions) {
  const [conversations, setConversations] = useState(initial);
  const patch = (id: string, change: Partial<Conversation>) =>
    setConversations((all) => all.map((entry) => (entry.id === id ? { ...entry, ...change } : entry)));
  const noop = () => undefined;
  const props: SidebarProps = {
    open: true, overlay: false, conversations, activeId, streamingIds: new Set<string>(), search: "",
    setup: { phase: "ready", readyForChat: true } as SidebarProps["setup"], models: [],
    onSearchChange: noop, onSelect, onNewChat: noop, onToggle: noop, onExport: noop,
    onPauseDownloads: noop, onResumeDownloads: noop, onOpenSettings: noop, onOpenModels: noop,
    // Like the app: saving a title also marks the chat as just changed, which can move it to Today.
    onRename: (id, title) => patch(id, { title, updatedAt: Date.now() }),
    onTogglePin: (id, pinned) => patch(id, { pinned }),
    onDelete: async (id) => {
      await Promise.resolve();
      if (deleteSucceeds) setConversations((all) => all.filter((entry) => entry.id !== id));
    },
  };
  return createElement(TooltipProvider, null, createElement(Sidebar, props));
}

// Long enough for Base UI's menus and dialogs to open, close and move focus.
const settle = () => act(async () => {
  await new Promise((resolve) => setTimeout(resolve, 30));
});

async function mount(initial: Conversation[], options: HarnessOptions = {}) {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root.render(createElement(Harness, { initial, ...options })));
  await settle();
}

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  onSelect.mockClear();
});

// Menus and dialogs render into portals, so look through the whole page.
const buttons = () => [...document.body.querySelectorAll<HTMLButtonElement>("button")];
const row = (title: string) => {
  const found = buttons().find((candidate) => candidate.getAttribute("title") === title);
  if (!found) throw new Error(`No row “${title}”`);
  return found;
};
const options = (title: string) => {
  const found = buttons().find((candidate) => candidate.getAttribute("aria-label") === `Options for ${title}`);
  if (!found) throw new Error(`No options button for “${title}”`);
  return found;
};
const newChatButton = () => buttons().find((candidate) => candidate.textContent?.startsWith("New chat"))!;
const renameField = () => document.body.querySelector<HTMLInputElement>('input[aria-label="Conversation name"]')!;
const searchField = () => document.body.querySelector<HTMLInputElement>('input[placeholder="Search"]')!;

/** Opens a row's menu from its options button and picks an item, as a keyboard user would. */
async function choose(title: string, item: string) {
  const trigger = options(title);
  trigger.focus();
  await act(async () => trigger.click());
  await settle();
  const menuItem = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
    (candidate) => candidate.textContent?.trim() === item,
  );
  if (!menuItem) throw new Error(`No menu item “${item}”`);
  menuItem.focus();
  await act(async () => menuItem.click());
  await settle();
}

const typeInto = async (field: HTMLInputElement, value: string) => {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    setter.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
const key = async (field: HTMLElement, name: string) => {
  await act(async () => {
    field.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true }));
  });
  await settle();
};

async function confirmDelete(title: string) {
  await choose(title, "Delete");
  const confirm = [...document.body.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button')].find(
    (candidate) => candidate.textContent?.trim() === "Delete",
  );
  if (!confirm) throw new Error("No Delete button in the dialog");
  confirm.focus();
  await act(async () => confirm.click());
  await settle();
  await settle();
}

it("puts focus back on the row after a rename is saved with Enter", async () => {
  await mount([chat("a", "Alpha"), chat("b", "Beta", now - 1000)]);
  await choose("Beta", "Rename");
  expect(document.activeElement).toBe(renameField());
  await typeInto(renameField(), "Beta two");
  await key(renameField(), "Enter");
  expect(document.activeElement).toBe(row("Beta two"));
  // Saving the name does not also open the chat.
  expect(onSelect).not.toHaveBeenCalled();
});

it("puts focus back on the row after Escape cancels a rename", async () => {
  await mount([chat("a", "Alpha"), chat("b", "Beta", now - 1000)]);
  await choose("Alpha", "Rename");
  await key(renameField(), "Escape");
  expect(document.activeElement).toBe(row("Alpha"));
});

it("keeps focus on a renamed row that moves to another day's group", async () => {
  // Beta was last changed two days ago. The new name makes it today's, so its row is rebuilt.
  await mount([chat("a", "Alpha"), chat("b", "Beta", now - 2 * DAY)]);
  await choose("Beta", "Rename");
  await typeInto(renameField(), "Beta two");
  await key(renameField(), "Enter");
  expect(row("Beta two").closest("section")?.querySelector("h2")?.textContent).toBe("Today");
  expect(document.activeElement).toBe(row("Beta two"));
});

it("leaves focus where the person clicked when a rename ends by clicking away", async () => {
  await mount([chat("a", "Alpha")]);
  await choose("Alpha", "Rename");
  await typeInto(renameField(), "Alpha two");
  // The field ignores a blur in its first moments, while the menu is still closing.
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 450));
  });
  await act(async () => searchField().focus());
  await settle();
  expect(row("Alpha two")).toBeTruthy();
  expect(document.activeElement).toBe(searchField());
});

it("keeps focus on the chat's options button after pinning or unpinning it", async () => {
  await mount([chat("a", "Alpha"), chat("b", "Beta", now - 1000)]);
  await choose("Beta", "Pin");
  expect(row("Beta").closest("section")?.querySelector("h2")?.textContent).toBe("Pinned");
  expect(document.activeElement).toBe(options("Beta"));
  await choose("Beta", "Unpin");
  expect(row("Beta").closest("section")?.querySelector("h2")?.textContent).toBe("Today");
  expect(document.activeElement).toBe(options("Beta"));
});

it("moves focus to the next chat after one is deleted", async () => {
  await mount([chat("a", "Alpha"), chat("b", "Beta", now - 1000), chat("c", "Gamma", now - 2000)]);
  await confirmDelete("Beta");
  expect(buttons().some((candidate) => candidate.getAttribute("title") === "Beta")).toBe(false);
  expect(document.activeElement).toBe(row("Gamma"));
});

it("moves focus to the previous chat after the last one in the list is deleted", async () => {
  await mount([chat("a", "Alpha"), chat("b", "Beta", now - 1000)]);
  await confirmDelete("Beta");
  expect(document.activeElement).toBe(row("Alpha"));
});

it("moves focus to New chat after the only chat is deleted", async () => {
  await mount([chat("a", "Alpha")]);
  await confirmDelete("Alpha");
  expect(document.activeElement).toBe(newChatButton());
});

it("puts focus back on the chat's options button when deleting it fails", async () => {
  await mount([chat("a", "Alpha"), chat("b", "Beta", now - 1000)], { deleteSucceeds: false });
  await confirmDelete("Alpha");
  expect(document.activeElement).toBe(options("Alpha"));
});

it("leaves focus to the app when the open chat is deleted", async () => {
  // The app starts a new chat and puts focus in the message box, so the sidebar stays out of it.
  await mount([chat("a", "Alpha"), chat("b", "Beta", now - 1000)], { activeId: "a" });
  await confirmDelete("Alpha");
  expect(document.activeElement).not.toBe(row("Beta"));
});
