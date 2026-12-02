import type { AppSettings, FoundWorkflowsResponse, FoundWorkflowSummary } from "@cloudless/shared";
import { createElement, isValidElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";

import {
  FoundWorkflowRows,
  FoundWorkflowsSection,
  FoundWorkflowsView,
} from "../../components/settings/FoundWorkflowsSection";
import { Button } from "../../components/ui/button";
import { Switch } from "../../components/ui/switch";
import type { FoundSectionState } from "../foundSection";
import { FOUND_WORDS, rowNote, withRowEnabled } from "../foundWorkflows";

// What Settings > Workflows draws under "Found on this computer", and what each switch and button does.

const row = (id: string, title: string, patch: Partial<FoundWorkflowSummary> = {}): FoundWorkflowSummary => ({
  id, title, description: "", source: "shared", status: "ready", enabled: true, ...patch,
});
const cast = [
  row("deslop", "Deslop"),
  row("roasting", "Roasting"),
  row("panel-review", "Panel review", { status: "set_aside", reason: "needs_helpers" }),
  row("renovate", "Renovate", { status: "set_aside", reason: "turned_off", enabled: false }),
];
const steps = "/home/sam/steps";
const listOf = (workflows: FoundWorkflowSummary[], patch: Partial<FoundWorkflowsResponse> = {}): FoundWorkflowsResponse => ({
  enabled: true,
  counts: {
    ready: workflows.filter((entry) => entry.status === "ready").length,
    setAside: workflows.filter((entry) => entry.status !== "ready").length,
    folders: workflows.length ? 1 : 0,
  },
  folders: [],
  workflows,
  ...patch,
});
const found = listOf(cast, { folders: [{ path: steps, count: 2 }] });
const saved = { foundWorkflowsEnabled: true, workflowFolders: [steps], hiddenWorkflowIds: ["renovate"] } as AppSettings;

/** Stands in for the part that saves, and remembers what it was asked to do. */
function watched() {
  const calls: unknown[][] = [];
  const note = (name: string) => (...args: unknown[]) => {
    calls.push([name, ...args]);
    return Promise.resolve();
  };
  const section = {
    look: note("look"), add: note("add"), remove: note("remove"), setOn: note("setOn"),
    toggle: note("toggle"), type: note("type"), closeForm: note("closeForm"),
  };
  return { calls, section };
}
const shown = (state: Partial<FoundSectionState>): FoundSectionState => ({
  found: null, rows: [], said: null, typing: false, path: "", busy: false, ...state,
});
const page = (state: Partial<FoundSectionState>, settings: Partial<AppSettings> = saved) =>
  renderToStaticMarkup(
    createElement(FoundWorkflowsView, { section: watched().section, settings: settings as AppSettings, state: shown(state) }),
  );

/** Everything a person can read or have read to them: the text, and the labels, tips and hints. */
const words = (html: string) =>
  [html.replace(/<[^>]*>/g, " "), ...[...html.matchAll(/(?:aria-label|title|placeholder)="([^"]*)"/g)].map((match) => match[1])]
    .join(" ")
    .replaceAll("&#x27;", "'")
    .replaceAll("&amp;", "&")
    .replace(/\s+/g, " ")
    .trim();
/** Each switch on the page, as on or off. */
const switches = (html: string) =>
  [...html.matchAll(/<[a-z]+[^>]*role="switch"[^>]*>/g)].map((match) => /aria-checked="true"/.test(match[0]));
/** The button that holds this text, as its opening tag. */
const button = (html: string, text: string) =>
  [...html.matchAll(/(<button[^>]*>)(?:<svg[\s\S]*?<\/svg>)?([^<]*)<\/button>/g)].find((match) => match[2] === text)?.[1];

type Part = ReactElement<Record<string, unknown>>;
/** Every element the view hands to React, so a switch or button can be used without a browser. */
function parts(node: unknown, out: Part[] = []): Part[] {
  if (Array.isArray(node)) for (const child of node) parts(child, out);
  else if (isValidElement(node)) {
    out.push(node as Part);
    parts((node.props as { children?: unknown }).children, out);
  }
  return out;
}
const holds = (part: Part, text: string) => [part.props.children].flat().includes(text);
function use(part: Part | undefined, handler: string, ...args: unknown[]) {
  expect(part, handler).toBeDefined();
  (part!.props[handler] as (...values: unknown[]) => void)(...args);
}

it("draws nothing until the list is read, and nothing when the server will not share it", () => {
  expect(page({ found: null })).toBe("");
  // As Settings first puts it on the page, before anything is read.
  expect(
    renderToStaticMarkup(createElement(FoundWorkflowsSection, { settings: saved, onUpdate: () => undefined })),
  ).toBe("");
});

it("shows one quiet line with the button when nothing is found, and no switch", () => {
  const html = page({ found: listOf([]) }, {});
  expect(words(html)).toContain("Use another AI app? Choose the folder where it keeps its how-to files.");
  expect(button(html, "Choose a folder…")).toBeDefined();
  expect(button(html, "Look in another folder…")).toBeUndefined();
  expect(switches(html)).toEqual([]);
  expect(html).not.toContain("<h3");
  expect(html).not.toContain(FOUND_WORDS.copy);
  expect(html).not.toContain("See the list");
  expect(html).not.toContain("None found");

  // A folder the person added stays on show, so it can be taken away again.
  const added = page({ found: listOf([], { folders: [{ path: steps, count: 0 }] }) }, { workflowFolders: [steps] });
  expect(words(added)).toContain("No workflows here now");
  expect(added).toContain('aria-label="Remove steps"');
  expect(switches(added)).toEqual([]);
});

it("shows the heading, what this is, the switch and the count when workflows are found", () => {
  const html = page({ found, rows: cast });
  expect(html).toContain(">Found on this computer</h3>");
  expect(words(html)).toContain(
    "Cloudless can use workflows that other AI apps keep on this computer (sometimes called skills). It uses one when it fits what you ask.",
  );
  expect(words(html)).toContain(
    "Cloudless reads them on this computer and never changes them. Finding and choosing them uses no internet.",
  );
  expect(words(html)).toContain("Use workflows found on this computer");
  expect(switches(html)).toEqual([true]);
  expect(words(html)).toContain("2 ready, 2 set aside, from 1 folder.");
  expect(button(html, "Look in another folder…")).toBeDefined();
  // The rows wait behind this until it is opened.
  expect(button(html, "See the list")).toBeDefined();
  expect(html).not.toContain("Panel review");
  expect(html).not.toContain(FOUND_WORDS.nothingFound);
});

it("shows each added folder as a row that can be removed", () => {
  const html = page({ found, rows: cast });
  expect(html).toContain(">steps</p>");
  expect(html).toContain(`>${steps}</p>`);
  expect(html).toContain(">2 workflows</p>");
  expect(html).toContain('aria-label="Remove steps"');
  // With none added there is no row, only the way to add one.
  const none = page({ found: listOf(cast), rows: cast }, { workflowFolders: [] });
  expect(none).not.toContain("Remove ");
  expect(button(none, "Look in another folder…")).toBeDefined();
});

it("says it is off, keeps the added folders, and takes the add button away when switched off", () => {
  const off = listOf([], { enabled: false, folders: [{ path: steps, count: 0 }] });
  const html = page({ found: off }, { ...saved, foundWorkflowsEnabled: false });
  expect(switches(html)).toEqual([false]);
  expect(words(html)).toContain("Off. Cloudless is not looking for workflows from other apps.");
  expect(button(html, "Look in another folder…")).toBeUndefined();
  expect(html).toContain('aria-label="Remove steps"');
  expect(html).not.toContain("No workflows here now");
  expect(html).not.toContain("See the list");

  // Switched back on, the switch moves at once and the line waits for the list.
  const waking = page({ found: off }, saved);
  expect(switches(waking)).toEqual([true]);
  expect(words(waking)).toContain("Looking…");
});

it("opens a box to type the folder in, and says what Cloudless made of it", () => {
  const html = page({ found, rows: cast, typing: true, path: "/home/sam/more", said: "No workflows found in that folder" });
  expect(html).toMatch(/<input[^>]*aria-label="Folder path"/);
  expect(html).toMatch(/<input[^>]*value="\/home\/sam\/more"/);
  expect(html).toMatch(/<input[^>]*placeholder="Paste or type the folder(&#x27;|')s path"/);
  expect(button(html, "Cancel")).toBeDefined();
  expect(button(html, "Add")).toMatch(/type="submit"/);
  expect(html).toContain(">No workflows found in that folder</p>");
  // The box takes the place of the button that opened it.
  expect(button(html, "Look in another folder…")).toBeUndefined();

  // Nothing typed yet: there is nothing to add.
  expect(button(page({ found, rows: cast, typing: true }), "Add")).toMatch(/disabled=""/);
  // The line is there even when empty, so a screen reader hears it arrive.
  expect(page({ found, rows: cast })).toMatch(/<p aria-live="polite"[^>]*><\/p>/);
});

it("holds the folder buttons still while a folder is being added or removed", () => {
  const html = page({ found, rows: cast, busy: true });
  expect(button(html, "Look in another folder…")).toMatch(/disabled=""/);
  expect(html).toMatch(/<button[^>]*aria-label="Remove steps"[^>]*disabled=""|<button[^>]*disabled=""[^>]*aria-label="Remove steps"/);
  expect(button(page({ found, rows: cast }), "Look in another folder…")).not.toMatch(/disabled=""/);
});

it("lists each workflow with its title and why it is set aside, with a switch where the switch decides", () => {
  const one = (row: FoundWorkflowSummary) => renderToStaticMarkup(createElement(FoundWorkflowRows, { rows: [row], onToggle: () => undefined }));
  expect(cast.map((row) => words(one(row)))).toEqual([
    "Deslop Deslop",
    "Roasting Roasting",
    `Panel review ${rowNote(cast[2]!)} Panel review`,
    `Renovate ${rowNote(cast[3]!)} Renovate`,
  ]);
  expect(rowNote(cast[2]!)).not.toBe("");
  // A ready row and a row the person turned off have a switch. A row set aside for another reason
  // has none: a switch that is on beside a workflow that is never used would say the wrong thing.
  expect(cast.map((row) => switches(one(row)))).toEqual([[true], [true], [], [false]]);
  // Only a row with a switch is a label, so a click on a row without one does nothing.
  expect(cast.map((row) => /<label/.test(one(row)))).toEqual([true, true, false, true]);
  // A row that is off for another reason too keeps no switch, whatever its own switch last said.
  const both = row("old", "Old", { status: "set_aside", reason: "other_app", enabled: false });
  expect(switches(one(both))).toEqual([]);
});

it("says workflow, says skill once, and shows no path but the folder the person added", () => {
  const full = words(page({ found, rows: cast, typing: true, said: "Cloudless already looks there" }));
  const quiet = words(page({ found: listOf([]) }, {}));
  const rows = words(renderToStaticMarkup(createElement(FoundWorkflowRows, { rows: cast, onToggle: () => undefined })));

  expect(full.match(/skill/gi)).toHaveLength(1);
  expect(full).toContain("(sometimes called skills)");
  for (const text of [quiet, rows]) expect(text).not.toMatch(/skill/i);
  for (const text of [full, quiet, rows]) {
    expect(text).not.toMatch(/\bMCP\b|index|frontmatter|token|\u2014/i);
    expect(text.replaceAll(steps, "")).not.toMatch(/[\\/]/);
  }
  expect(full).toContain("workflows");
});

it("hands each switch and button to the part that saves", () => {
  const { calls, section } = watched();
  const view = parts(FoundWorkflowsView({ section, settings: saved, state: shown({ found, rows: cast }) }));

  use(view.find((part) => part.type === Switch), "onCheckedChange", false);
  use(view.find((part) => part.props.label === "Remove steps"), "onClick");
  use(view.find((part) => part.type === "button" && holds(part, FOUND_WORDS.lookInFolder)), "onClick");
  // A row's switch is handed the ids already switched off in the saved settings.
  use(view.find((part) => part.type === FoundWorkflowRows), "onToggle", cast[1], false);
  expect(calls).toEqual([
    ["setOn", false],
    ["remove", [steps], steps],
    ["look", [steps]],
    ["toggle", ["renovate"], cast[1], false],
  ]);

  calls.length = 0;
  const typing = parts(
    FoundWorkflowsView({ section, settings: saved, state: shown({ found, rows: cast, typing: true, path: "/home/sam/more" }) }),
  );
  use(typing.find((part) => part.type === "input"), "onChange", { target: { value: "/home/sam/m" } });
  use(typing.find((part) => part.type === "form"), "onSubmit", { preventDefault: () => undefined });
  use(typing.find((part) => part.type === Button && holds(part, "Cancel")), "onClick");
  expect(calls).toEqual([["type", "/home/sam/m"], ["add", [steps], "/home/sam/more"], ["closeForm"]]);

  // When nothing is found the one button still opens the folder picker.
  calls.length = 0;
  const quiet = parts(FoundWorkflowsView({ section, settings: {} as AppSettings, state: shown({ found: listOf([]) }) }));
  use(quiet.find((part) => part.type === Button && holds(part, FOUND_WORDS.chooseFolder)), "onClick");
  expect(calls).toEqual([["look", []]]);
});

it("keeps a row's switch in place while the switch moves, before the server answers", () => {
  const drawn = (rows: readonly FoundWorkflowSummary[]) =>
    switches(renderToStaticMarkup(createElement(FoundWorkflowRows, { rows, onToggle: () => undefined })));
  expect(drawn(cast)).toEqual([true, true, false]);
  // A ready row turned off, and the turned-off row turned back on: each keeps its switch, in its new place.
  expect(drawn(withRowEnabled(cast, "roasting", false))).toEqual([true, false, false]);
  expect(drawn(withRowEnabled(cast, "renovate", true))).toEqual([true, true, true]);
  // Off and on again leaves the list as it was.
  expect(drawn(withRowEnabled(withRowEnabled(cast, "roasting", false), "roasting", true))).toEqual([true, true, false]);
});

it("passes a row's switch on with the row it belongs to", () => {
  const moved: unknown[][] = [];
  const list = parts(FoundWorkflowRows({ rows: cast, onToggle: (...args) => moved.push(args) }));
  const each = list.filter((part) => part.type === Switch);
  // Three of the four rows: the one set aside for needing helper files has no switch.
  expect(each).toHaveLength(3);
  use(each[1], "onCheckedChange", false);
  use(each[2], "onCheckedChange", true);
  expect(moved).toEqual([[cast[1], false], [cast[3], true]]);
});
