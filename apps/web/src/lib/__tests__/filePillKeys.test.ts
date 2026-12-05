import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { onFilePillKey, WorkbenchDrawer } from "../../components/workbench/WorkbenchDrawer";
import type { Artifact } from "../artifacts";
import { tabKeyTarget } from "../radioKeys";

// The Workbench shows the files a chat has written as a row of pills that says it is a tab list.
// A keyboard or screen reader user expects one Tab stop for the row and the arrow keys to move
// between files. Before this, every file was its own Tab stop and the arrows did nothing.

const file = (id: string, filename: string): Artifact => ({
  id,
  kind: "code",
  language: "ts",
  filename,
  named: true,
  title: filename,
  versions: [{ messageId: "m1", code: "export const x = 1;\n", createdAt: 1 }],
});
const files = [file("a", "one.ts"), file("b", "two.ts"), file("c", "three.ts")];

const noop = () => undefined;
const drawer = (artifactId: string | null) =>
  renderToStaticMarkup(
    createElement(WorkbenchDrawer, {
      open: true, docked: true, conversationId: "c1", artifacts: files, tab: "code", artifactId,
      workspacePath: null, onTabChange: noop, onSelectArtifact: noop, onClose: noop,
      onConnectFolder: () => Promise.resolve(true), onDisconnectFolder: noop, onAttach: noop,
    }),
  );
const fileTabs = (html: string) => [...html.matchAll(/<button[^>]*role="tab"[^>]*>/g)].map((tag) => tag[0]);

describe("tabKeyTarget", () => {
  it("steps with Left and Right, wrapping, and jumps with Home and End", () => {
    expect(tabKeyTarget("ArrowRight", 0, 3)).toBe(1);
    expect(tabKeyTarget("ArrowRight", 2, 3)).toBe(0);
    expect(tabKeyTarget("ArrowLeft", 0, 3)).toBe(2);
    expect(tabKeyTarget("Home", 2, 3)).toBe(0);
    expect(tabKeyTarget("End", 0, 3)).toBe(2);
  });

  it("leaves Up, Down and other keys to the page", () => {
    for (const key of ["ArrowUp", "ArrowDown", "Tab", "Enter", " "]) expect(tabKeyTarget(key, 1, 3)).toBeNull();
    expect(tabKeyTarget("ArrowRight", 0, 0)).toBeNull();
  });
});

describe("Workbench file pills", () => {
  it("are a single Tab stop on the chosen file", () => {
    const tabs = fileTabs(drawer("b"));
    expect(tabs).toHaveLength(3);
    expect(tabs.map((tag) => tag.includes('tabindex="0"'))).toEqual([false, true, false]);
    expect(tabs.every((tag) => /tabindex="(0|-1)"/.test(tag))).toBe(true);
    expect(tabs[1]).toContain('aria-selected="true"');
  });

  it("keep the newest file reachable when none is chosen", () => {
    const tabs = fileTabs(drawer(null));
    expect(tabs.map((tag) => tag.includes('tabindex="0"'))).toEqual([false, false, true]);
  });

  /** Presses a key on one pill and reports what the row did. */
  function press(key: string, from: number, selectedId = files[from]?.id) {
    const onSelect = vi.fn();
    const siblings = files.map(() => ({ focus: vi.fn() }));
    const event = {
      key,
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
      currentTarget: { parentElement: { querySelectorAll: () => siblings } },
    };
    onFilePillKey(event as unknown as Parameters<typeof onFilePillKey>[0], from, files, selectedId, onSelect);
    const focused = siblings.findIndex((sibling) => sibling.focus.mock.calls.length > 0);
    return { onSelect, event, focused };
  }

  it("move focus and the chosen file with the arrow keys", () => {
    const right = press("ArrowRight", 0);
    expect(right.onSelect).toHaveBeenCalledWith("b");
    expect(right.focused).toBe(1);
    expect(right.event.preventDefault).toHaveBeenCalled();

    const wrap = press("ArrowLeft", 0);
    expect(wrap.onSelect).toHaveBeenCalledWith("c");
    expect(wrap.focused).toBe(2);

    const end = press("End", 0);
    expect(end.onSelect).toHaveBeenCalledWith("c");
  });

  it("do not choose again when the key lands on the file already chosen", () => {
    const home = press("Home", 0);
    expect(home.onSelect).not.toHaveBeenCalled();
    expect(home.focused).toBe(0);
  });

  it("let Up, Down, Tab, Enter and Space through untouched", () => {
    for (const key of ["ArrowUp", "ArrowDown", "Tab", "Enter", " "]) {
      const other = press(key, 1);
      expect(other.onSelect).not.toHaveBeenCalled();
      expect(other.focused).toBe(-1);
      expect(other.event.preventDefault).not.toHaveBeenCalled();
    }
  });
});
