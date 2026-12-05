import { Children, createElement, isValidElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { Segmented, type SegmentedOption } from "../../components/ui/segmented";
import { radioKeyTarget } from "../radioKeys";

// The small pill pickers (chart or table, page size, storage limit, the panel tabs) say they are
// radio groups, so a keyboard or screen reader user expects one Tab stop and the arrow keys to move
// the choice. Before this, every option was its own Tab stop and the arrows did nothing.

describe("radioKeyTarget", () => {
  it("steps forward and back with the arrows, wrapping at the ends", () => {
    expect(radioKeyTarget("ArrowRight", 0, 3)).toBe(1);
    expect(radioKeyTarget("ArrowDown", 2, 3)).toBe(0);
    expect(radioKeyTarget("ArrowLeft", 1, 3)).toBe(0);
    expect(radioKeyTarget("ArrowUp", 0, 3)).toBe(2);
  });

  it("jumps to the first and last with Home and End", () => {
    expect(radioKeyTarget("Home", 2, 3)).toBe(0);
    expect(radioKeyTarget("End", 0, 3)).toBe(2);
  });

  it("leaves other keys and empty groups alone", () => {
    expect(radioKeyTarget("Tab", 0, 3)).toBeNull();
    expect(radioKeyTarget("Enter", 0, 3)).toBeNull();
    expect(radioKeyTarget(" ", 0, 3)).toBeNull();
    expect(radioKeyTarget("ArrowRight", 0, 0)).toBeNull();
  });
});

type View = "chart" | "table" | "data";
const options: SegmentedOption<View>[] = [
  { value: "chart", label: "Chart" },
  { value: "table", label: "Table" },
  { value: "data", label: "Data" },
];

const markup = (value: string) =>
  renderToStaticMarkup(createElement(Segmented<string>, { label: "Show", onChange: () => {}, options, value }));
const tabStops = (html: string) => [...html.matchAll(/<button[^>]*>/g)].map((tag) => tag[0]);

describe("Segmented", () => {
  it("is a single Tab stop on the chosen option", () => {
    const buttons = tabStops(markup("table"));
    expect(buttons).toHaveLength(3);
    expect(buttons.map((tag) => tag.includes('tabindex="0"'))).toEqual([false, true, false]);
    expect(buttons[1]).toContain('aria-checked="true"');
  });

  it("falls back to the first option when nothing matches, so the group stays reachable", () => {
    const buttons = tabStops(markup("missing"));
    expect(buttons.map((tag) => tag.includes('tabindex="0"'))).toEqual([true, false, false]);
  });

  /** Presses a key on one option and reports what the group did. */
  function press(key: string, from: number, value: View = options[from]?.value ?? "chart") {
    const onChange = vi.fn();
    const tree = Segmented<View>({ label: "Show", onChange, options, value });
    const buttons = Children.toArray(tree.props.children).filter(isValidElement) as ReactElement<{
      onKeyDown: (event: unknown) => void;
    }>[];
    const siblings = options.map(() => ({ focus: vi.fn() }));
    const event = {
      key,
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
      currentTarget: { parentElement: { querySelectorAll: () => siblings } },
    };
    buttons[from]?.props.onKeyDown(event);
    const focused = siblings.findIndex((sibling) => sibling.focus.mock.calls.length > 0);
    return { onChange, event, focused };
  }

  it("moves the choice and the focus with the arrow keys", () => {
    const right = press("ArrowRight", 0);
    expect(right.onChange).toHaveBeenCalledWith("table");
    expect(right.focused).toBe(1);
    expect(right.event.preventDefault).toHaveBeenCalled();

    const wrap = press("ArrowLeft", 0);
    expect(wrap.onChange).toHaveBeenCalledWith("data");
    expect(wrap.focused).toBe(2);
  });

  it("does not choose again when the key lands on the option already chosen", () => {
    const home = press("Home", 0);
    expect(home.onChange).not.toHaveBeenCalled();
    expect(home.focused).toBe(0);
  });

  it("lets Tab, Enter and Space through untouched", () => {
    for (const key of ["Tab", "Enter", " "]) {
      const other = press(key, 1);
      expect(other.onChange).not.toHaveBeenCalled();
      expect(other.focused).toBe(-1);
      expect(other.event.preventDefault).not.toHaveBeenCalled();
    }
  });
});
