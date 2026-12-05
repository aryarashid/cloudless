import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";

import { ClearSearchButton, Sidebar, type SidebarProps } from "../../components/sidebar/Sidebar";
import { TooltipProvider } from "../../components/ui/tooltip";

// The × in the sidebar search box goes away with the text it clears. Before this, a keyboard user
// who pressed it was left with focus on nothing: the next Tab started again from the top of the
// window, and in a narrow window it left the sidebar altogether.

type ButtonProps = { onClick: () => void; "aria-label": string; type: string };

const press = (field: { current: HTMLInputElement | null }, onClear: () => void) => {
  const button = ClearSearchButton({ field, onClear }) as ReactElement<ButtonProps>;
  button.props.onClick();
};

it("clears the search and puts focus back in the search box", () => {
  const order: string[] = [];
  const focus = vi.fn(() => order.push("focus"));
  const onClear = vi.fn(() => order.push("clear"));
  press({ current: { focus } as unknown as HTMLInputElement }, onClear);
  expect(onClear).toHaveBeenCalledOnce();
  expect(focus).toHaveBeenCalledOnce();
  // Focus moves while the button still exists, so it never drops to the page in between.
  expect(order).toEqual(["focus", "clear"]);
});

it("still clears when the search box is not there", () => {
  const onClear = vi.fn();
  press({ current: null }, onClear);
  expect(onClear).toHaveBeenCalledOnce();
});

it("is a labelled button with a silent icon", () => {
  const html = renderToStaticMarkup(createElement(ClearSearchButton, { field: { current: null }, onClear: () => undefined }));
  expect(html).toMatch(/^<button[^>]*aria-label="Clear search"[^>]*type="button"/);
  expect(html).toMatch(/<svg[^>]*aria-hidden="true"/);
});

const noop = () => undefined;
const sidebar = (search: string) =>
  renderToStaticMarkup(
    createElement(
      TooltipProvider,
      null,
      createElement(Sidebar, {
        open: true, overlay: false, conversations: [], activeId: null, streamingIds: new Set<string>(), search,
        setup: { phase: "ready", readyForChat: true } as SidebarProps["setup"], models: [],
        onSearchChange: noop, onSelect: noop, onNewChat: noop, onToggle: noop, onRename: noop, onTogglePin: noop,
        onDelete: noop, onExport: noop, onPauseDownloads: noop, onResumeDownloads: noop, onOpenSettings: noop,
        onOpenModels: noop,
      }),
    ),
  );

it("shows the sidebar's clear button only while there is something to clear", () => {
  expect(sidebar("plan")).toContain('aria-label="Clear search"');
  expect(sidebar("")).not.toContain('aria-label="Clear search"');
});
