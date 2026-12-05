import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";

import { Sidebar, type SidebarProps } from "../../components/sidebar/Sidebar";
import { TooltipProvider } from "../../components/ui/tooltip";
import { focusAfterDrawerCloses, type FocusableLike } from "../sidebarDrawer";

// The sidebar floats over the chat in a narrow window. Focus has to go into it when it opens and
// come back out when it closes, or keyboard users end up on the page behind it. The browser run in
// the pull request covers the wiring; these cover the decisions.

const control = (isConnected = true): FocusableLike => ({ isConnected, focus: () => undefined });

it("gives focus back to what opened the drawer, if it is still there", () => {
  const body = control();
  const showSidebar = control();
  expect(focusAfterDrawerCloses(showSidebar, body)).toBe(showSidebar);
  // Nothing had focus, or the button has gone: the caller falls back to the message box.
  expect(focusAfterDrawerCloses(null, body)).toBeNull();
  expect(focusAfterDrawerCloses(body, body)).toBeNull();
  expect(focusAfterDrawerCloses(control(false), body)).toBeNull();
});

const noop = () => undefined;
const sidebar = (patch: Partial<SidebarProps>) =>
  renderToStaticMarkup(
    createElement(
      TooltipProvider,
      null,
      createElement(Sidebar, {
        open: true, overlay: true, conversations: [], activeId: null, streamingIds: new Set<string>(), search: "",
        setup: { phase: "ready", readyForChat: true } as SidebarProps["setup"], models: [],
        onSearchChange: noop, onSelect: noop, onNewChat: noop, onToggle: noop, onRename: noop, onTogglePin: noop,
        onDelete: noop, onExport: noop, onPauseDownloads: noop, onResumeDownloads: noop, onOpenSettings: noop,
        onOpenModels: noop, ...patch,
      }),
    ),
  );

/** The opening `<aside>` tag. */
const asideTag = (html: string) => /<aside[^>]*>/.exec(html)?.[0] ?? "";

it("lets the floating drawer itself take focus, so the first Escape closes it", () => {
  // Focus lands on the panel, not on "Hide sidebar", whose tooltip would take the first Escape.
  expect(asideTag(sidebar({}))).toContain('tabindex="-1"');
  expect(asideTag(sidebar({}))).not.toContain("inert");
  // Beside the chat it is an ordinary region, and closed it is out of reach entirely.
  expect(asideTag(sidebar({ overlay: false }))).not.toContain("tabindex");
  expect(asideTag(sidebar({ open: false }))).toContain('inert=""');
  expect(asideTag(sidebar({ open: false }))).not.toContain("tabindex");
});
