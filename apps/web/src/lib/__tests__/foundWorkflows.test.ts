import {
  FOUND_WORKFLOW_MESSAGES,
  FOUND_WORKFLOW_NOT_USED_BECAUSE,
  FOUND_WORKFLOW_REASONS,
  FOUND_WORKFLOW_SOURCES,
  MAX_HIDDEN_WORKFLOW_IDS,
  MAX_WORKFLOW_FOLDERS,
  type FoundWorkflowsResponse,
  type FoundWorkflowSummary,
} from "@cloudless/shared";
import { expect, it } from "vitest";

import {
  addFolder,
  folderCountLine,
  folderName,
  folderRows,
  FOUND_WORDS,
  foundMessage,
  foundStatusLine,
  foundView,
  keepOrder,
  notUsedLine,
  readFoundWorkflows,
  readWorkflowStep,
  reasonLabel,
  removeFolder,
  rowNote,
  setWorkflowEnabled,
  SHORTENED_NOTE,
  sortFound,
  sourceLabel,
  withRowEnabled,
} from "../foundWorkflows";

// Words a person never reads here, and the marks of a path, a code or a tool's name.
const NOT_PLAIN = /[_/\\\u2014`]|skill|mcp|index|frontmatter|token/i;

it("has a plain label for every reason a workflow is held back", () => {
  const labels = FOUND_WORKFLOW_REASONS.map((reason) => reasonLabel(reason));
  expect(new Set(labels).size).toBe(FOUND_WORKFLOW_REASONS.length);
  for (const [index, label] of labels.entries()) {
    expect(label, FOUND_WORKFLOW_REASONS[index]).toMatch(/^[A-Z][A-Za-z ]+$/);
    expect(label).not.toMatch(NOT_PLAIN);
    const line = notUsedLine("Desk research", FOUND_WORKFLOW_REASONS[index]!);
    expect(line).toMatch(/^Desk research was not used: [a-z][A-Za-z ]+$/);
    expect(line).not.toMatch(NOT_PLAIN);
    // The same words the server writes into the step, so the line cannot read two ways.
    expect(line).toBe(`Desk research was not used: ${FOUND_WORKFLOW_NOT_USED_BECAUSE[FOUND_WORKFLOW_REASONS[index]!]}`);
  }
  expect(reasonLabel("unreadable")).toBe("Could not be read");
  expect(reasonLabel("turned_off")).toBe("Turned off by you");
  expect(notUsedLine("Panel review", "other_app")).toBe("Panel review was not used: it asks for tools this app does not have");
  // A code this version does not know still reads as a sentence.
  expect(reasonLabel("brand_new" as never)).toBe("Set aside");
  expect(notUsedLine("Roasting", "brand_new" as never)).toBe("Roasting was not used: it was set aside");
});

it("says where a workflow came from without a path", () => {
  expect(FOUND_WORKFLOW_SOURCES.map((source) => sourceLabel(source))).toEqual([
    "From a folder your AI apps share",
    "From another AI app's folder",
    "From a folder you chose",
  ]);
  expect(sourceLabel(undefined)).toBe("");
  expect(sourceLabel("/home/sam/steps" as never)).toBe("");
  expect(SHORTENED_NOTE).toBe("Shortened to fit this computer");
});

it("reads the details of a workflow step with care", () => {
  expect(readWorkflowStep({ title: " Roasting ", kind: "found", source: "shared", shortened: true })).toEqual({
    title: "Roasting", kind: "found", source: "shared", shortened: true,
  });
  expect(readWorkflowStep({ title: "Weekly update", kind: "saved", shortened: false })).toEqual({
    title: "Weekly update", kind: "saved",
  });
  expect(readWorkflowStep({ title: "Panel review", kind: "found", source: "app", notUsed: "other_app" })).toEqual({
    title: "Panel review", kind: "found", source: "app", notUsed: "other_app",
  });
  // What it does not know is dropped, never passed on to the screen.
  expect(readWorkflowStep({ title: "Roasting", kind: "found", source: "/home/sam/steps", notUsed: "because", path: "/home/sam" }))
    .toEqual({ title: "Roasting", kind: "found" });
  // A title is one short line.
  expect(readWorkflowStep({ title: "Desk\n research", kind: "found" })?.title).toBe("Desk research");
  expect(readWorkflowStep({ title: "x".repeat(400), kind: "saved" })?.title).toHaveLength(120);
  for (const bad of [null, undefined, "Roasting", [], { title: "Roasting" }, { kind: "found" }, { title: 7, kind: "found" }, { title: "Roasting", kind: "borrowed" }]) {
    expect(readWorkflowStep(bad)).toBeUndefined();
  }
});

// ─────────────────────────────────── Settings ───────────────────────────────────

const row = (title: string, patch: Partial<FoundWorkflowSummary> = {}): FoundWorkflowSummary => ({
  id: title.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
  title,
  description: `What ${title} does.`,
  source: "shared",
  status: "ready",
  enabled: true,
  ...patch,
});
const aside = (title: string, reason: FoundWorkflowSummary["reason"] = "other_app", patch: Partial<FoundWorkflowSummary> = {}) =>
  row(title, { status: "set_aside", reason, ...patch });

const found = (patch: Partial<FoundWorkflowsResponse> = {}): FoundWorkflowsResponse => {
  const workflows = patch.workflows ?? [];
  const ready = workflows.filter((entry) => entry.status === "ready").length;
  return {
    enabled: true,
    counts: { ready, setAside: workflows.length - ready, folders: workflows.length > 0 ? 1 : 0 },
    folders: [],
    workflows,
    ...patch,
  };
};

it("says how many workflows were found in one short line", () => {
  const line = (ready: number, setAside: number, folders: number, enabled = true) =>
    foundStatusLine({ enabled, counts: { ready, setAside, folders } });
  expect(line(0, 0, 0)).toBe("None found on this computer.");
  expect(line(3, 0, 1)).toBe("3 ready, from 1 folder.");
  expect(line(1, 0, 2)).toBe("1 ready, from 2 folders.");
  expect(line(7, 4, 2)).toBe("7 ready, 4 set aside, from 2 folders.");
  expect(line(0, 2, 1)).toBe("None ready, 2 set aside, from 1 folder.");
  // A count of folders that did not arrive is left out, never shown as nothing.
  expect(line(3, 1, 0)).toBe("3 ready, 1 set aside.");
  expect(line(2, 0, Number.NaN)).toBe("2 ready.");
  // Switched off, nothing was looked for, so there is nothing to count.
  expect(line(0, 0, 0, false)).toBe("Off. Cloudless is not looking for workflows from other apps.");
  expect(line(7, 4, 2, false)).toBe("Off. Cloudless is not looking for workflows from other apps.");
  // The switch has just moved and the list has not caught up: the line goes by the switch.
  expect(foundStatusLine({ enabled: false, counts: { ready: 0, setAside: 0, folders: 0 } }, true)).toBe("Looking…");
  expect(foundStatusLine({ enabled: true, counts: { ready: 7, setAside: 4, folders: 2 } }, false))
    .toBe("Off. Cloudless is not looking for workflows from other apps.");
  expect(foundStatusLine({ enabled: true, counts: { ready: 7, setAside: 4, folders: 2 } }, true)).toBe("7 ready, 4 set aside, from 2 folders.");
});

it("shows the whole section, one quiet line, or nothing at all", () => {
  // Refused for this session: the section is not there.
  expect(foundView(null)).toBe("hidden");
  // Nothing found: one quiet line with the button, and no switch.
  expect(foundView(found())).toBe("quiet");
  expect(foundView(found({ folders: [{ path: "/home/sam/steps", count: 0 }] }))).toBe("quiet");
  expect(foundView(found({ workflows: [row("Roasting")] }))).toBe("full");
  expect(foundView(found({ workflows: [aside("Panel review")] }))).toBe("full");
  // Switched off the list is empty because nothing was looked for. The switch stays, to turn it back on.
  expect(foundView(found({ enabled: false }))).toBe("full");
});

it("uses one word for these, and says skill once", () => {
  const words = Object.values(FOUND_WORDS);
  expect(words.join(" ").match(/skill/gi)).toHaveLength(1);
  expect(FOUND_WORDS.copy).toContain("(sometimes called skills)");
  expect(FOUND_WORDS.copy).toContain(
    "Cloudless reads them on this computer and never changes them. Finding and choosing them uses no internet.",
  );
  expect(FOUND_WORDS.heading).toBe("Found on this computer");
  expect(FOUND_WORDS.switchLabel).toBe("Use workflows found on this computer");
  expect(FOUND_WORDS.nothingFound).toBe("Use another AI app? Choose the folder where it keeps its how-to files.");
  expect(FOUND_WORDS.lookInFolder).toBe("Look in another folder…");
  // With nothing found there is no first folder, so the button does not say "another".
  expect(FOUND_WORDS.chooseFolder).toBe("Choose a folder…");
  for (const text of words) {
    expect(text).not.toMatch(/[_/\\\u2014`]|mcp|index|frontmatter|token/i);
    expect(text.trim()).toBe(text);
  }
});

it("reads the list from the server with care", () => {
  const read = readFoundWorkflows({
    enabled: true,
    counts: { ready: 40, setAside: 40, folders: 2 },
    folders: [{ path: "/home/sam/steps", count: 1 }, { path: "", count: 3 }, { path: "/home/sam/more", count: -2 }, "nope"],
    workflows: [
      { ...aside("Panel review"), body: "MARKER step text", path: "/home/sam/steps/panel-review" },
      row("Roasting", { description: " Pick a plan\n apart. " }),
      { ...row("Roasting"), title: "Roasting again" },
      { ...row("Odd id"), id: "../etc" },
      { ...row("No title"), title: "  " },
      { ...row("Odd source"), source: "/home/sam" },
      { ...row("Odd status"), status: "maybe" },
      { ...aside("New reason"), reason: "brand_new" },
      { ...row("Long"), title: "x".repeat(400), description: "y".repeat(900) },
      { ...row("Off"), enabled: false },
      null,
    ],
    message: FOUND_WORKFLOW_MESSAGES.noneFound,
    extra: "/home/sam",
  })!;
  expect(read.workflows.map((entry) => entry.id)).toEqual(["panel-review", "roasting", "new-reason", "long", "off"]);
  // Only the fields known here are kept, each as one short line.
  expect(read.workflows[0]).toEqual(aside("Panel review"));
  expect(read.workflows[1]?.description).toBe("Pick a plan apart.");
  expect(read.workflows[2]).toEqual({ ...aside("New reason"), reason: undefined });
  expect(read.workflows[3]?.title).toHaveLength(120);
  expect(read.workflows[3]?.description).toHaveLength(200);
  expect(read.workflows[4]?.enabled).toBe(false);
  expect(JSON.stringify(read)).not.toContain("MARKER");
  // The counts are of the rows that are shown, so the line and the list always agree.
  expect(read.counts).toEqual({ ready: 3, setAside: 2, folders: 2 });
  expect(read.folders).toEqual([{ path: "/home/sam/steps", count: 1 }, { path: "/home/sam/more", count: 0 }]);
  expect(read.message).toBe("No workflows found in that folder");
  expect(Object.keys(read).sort()).toEqual(["counts", "enabled", "folders", "message", "workflows"]);

  // Only the two things Cloudless says about a folder are passed on.
  expect(readFoundWorkflows({ enabled: true, workflows: [], message: "Read /home/sam/notes" })?.message).toBeUndefined();
  expect(readFoundWorkflows({ enabled: false })).toEqual({
    enabled: false, counts: { ready: 0, setAside: 0, folders: 0 }, folders: [], workflows: [],
  });
  // On unless the server says off.
  expect(readFoundWorkflows({})?.enabled).toBe(true);
  for (const bad of [null, undefined, "list", 7, []]) expect(readFoundWorkflows(bad)).toBeNull();
});

it("sorts ready workflows first, then the ones set aside, each by title", () => {
  const rows = [aside("Panel review"), row("roasting"), aside("Desk research"), row("Renovate"), row("Db"), row("Deslop")];
  expect(sortFound(rows).map((entry) => entry.title)).toEqual([
    "Db", "Deslop", "Renovate", "roasting", "Desk research", "Panel review",
  ]);
  // The list it was given is left as it was.
  expect(rows[0]?.title).toBe("Panel review");
  // Two with one title keep a steady order.
  const twins = [row("Roasting", { id: "b" }), row("Roasting", { id: "a" })];
  expect(sortFound(twins).map((entry) => entry.id)).toEqual(["a", "b"]);
  expect(sortFound([...twins].reverse()).map((entry) => entry.id)).toEqual(["a", "b"]);
});

it("keeps rows where they are when one is switched, so the row does not move under the pointer", () => {
  const shown = sortFound([row("Db"), row("Roasting"), aside("Panel review")]);
  // The server now reports Db as set aside, which would sort it below Roasting.
  const next = [row("Roasting"), aside("Db", "turned_off", { enabled: false }), aside("Panel review"), row("Renovate"), row("Deslop")];
  const kept = keepOrder(shown, next);
  expect(kept.map((entry) => entry.title)).toEqual(["Db", "Roasting", "Panel review", "Deslop", "Renovate"]);
  expect(kept[0]).toMatchObject({ status: "set_aside", reason: "turned_off", enabled: false });
  // A row that is gone is dropped.
  expect(keepOrder(shown, [row("Roasting")]).map((entry) => entry.title)).toEqual(["Roasting"]);
  expect(keepOrder([], next).map((entry) => entry.title)).toEqual(sortFound(next).map((entry) => entry.title));
});

it("says one thing about a row: why it is set aside, or where it is used", () => {
  expect(rowNote(row("Roasting"))).toBe("");
  expect(rowNote(row("Fixing merge conflicts", { reason: "project_only" }))).toBe("Only in a chat with a connected folder");
  expect(rowNote(row("Deslop", { reason: "name_only" }))).toBe("Only when you ask for it by name");
  expect(rowNote(aside("Panel review"))).toBe("Needs features Cloudless does not have");
  expect(rowNote(aside("Db", "turned_off", { enabled: false }))).toBe("Turned off by you");
  // Set aside for a reason this version has no words for.
  expect(rowNote(row("Odd", { status: "set_aside" }))).toBe("Set aside");
});

it("switches one workflow off and on again", () => {
  const off = setWorkflowEnabled(["a"], "b", false);
  expect(off).toEqual({ ids: ["a", "b"] });
  expect(setWorkflowEnabled(["a", "b"], "b", false)).toEqual({ ids: ["a", "b"] });
  expect(setWorkflowEnabled(["a", "b", "a"], "a", true)).toEqual({ ids: ["b"] });
  expect(setWorkflowEnabled([], "a", true)).toEqual({ ids: [] });

  // Never more than the server keeps. A full list refuses, because dropping one would switch it back on unasked.
  const full = Array.from({ length: MAX_HIDDEN_WORKFLOW_IDS }, (_, index) => `w${index}`);
  const refused = setWorkflowEnabled(full, "one-more", false);
  expect(refused).toEqual({ problem: "That is as many as can be turned off. Turn one back on first." });
  expect(setWorkflowEnabled(full, "w3", false)).toEqual({ ids: full });
  const freed = setWorkflowEnabled(full, "w3", true);
  expect("ids" in freed && freed.ids).toHaveLength(MAX_HIDDEN_WORKFLOW_IDS - 1);
  const again = setWorkflowEnabled("ids" in freed ? freed.ids : [], "one-more", false);
  expect("ids" in again && again.ids).toHaveLength(MAX_HIDDEN_WORKFLOW_IDS);
  expect("ids" in again && again.ids.at(-1)).toBe("one-more");
});

it("shows a switched row as it will be before the server answers", () => {
  const rows = [row("Roasting"), row("Fixing merge conflicts", { reason: "project_only" }), aside("Panel review")];
  const off = withRowEnabled(rows, "roasting", false);
  expect(off[0]).toMatchObject({ enabled: false, status: "set_aside", reason: "turned_off" });
  expect(rowNote(off[0]!)).toBe("Turned off by you");
  expect(off.slice(1)).toEqual(rows.slice(1));
  expect(rows[0]?.enabled).toBe(true);
  // Back on, it is ready again. Where it is used comes with the next read.
  const on = withRowEnabled(off, "roasting", true)[0];
  expect(on).toEqual(rows[0]);
  expect(rowNote(on!)).toBe("");
  const limited = withRowEnabled(withRowEnabled(rows, "fixing-merge-conflicts", false), "fixing-merge-conflicts", true)[1];
  expect(limited).toMatchObject({ enabled: true, status: "ready" });
  expect(limited?.reason).toBeUndefined();
  // A row held back for another reason stays held back whichever way its switch points.
  expect(withRowEnabled(rows, "panel-review", false)[2]).toMatchObject({ enabled: false, status: "set_aside", reason: "other_app" });
  expect(withRowEnabled(rows, "panel-review", true)[2]).toEqual(rows[2]);
  expect(withRowEnabled(rows, "missing", false)).toEqual(rows);
});

it("adds a folder to look in, up to five, and removes one", () => {
  expect(addFolder([], " /home/sam/steps ")).toEqual({ folders: ["/home/sam/steps"] });
  expect(addFolder(["/home/sam/steps"], "/home/sam/more")).toEqual({ folders: ["/home/sam/steps", "/home/sam/more"] });
  // The same folder twice, however it is typed.
  for (const twin of ["/home/sam/steps", "/home/sam/steps/", "  /home/sam/steps//  "]) {
    expect(addFolder(["/home/sam/steps"], twin)).toEqual({ problem: "Cloudless already looks there" });
  }
  expect(addFolder(["C:\\steps"], "C:\\steps\\")).toEqual({ problem: FOUND_WORKFLOW_MESSAGES.alreadyLooksThere });
  expect(addFolder([], "   ")).toEqual({ problem: "Choose a folder first." });

  const five = Array.from({ length: MAX_WORKFLOW_FOLDERS }, (_, index) => `/home/sam/steps-${index}`);
  expect(MAX_WORKFLOW_FOLDERS).toBe(5);
  expect(addFolder(five, "/home/sam/sixth")).toEqual({ problem: "You can add up to 5 folders. Remove one to add another." });
  expect(addFolder(five.slice(1), "/home/sam/sixth")).toEqual({ folders: [...five.slice(1), "/home/sam/sixth"] });

  expect(removeFolder(five, "/home/sam/steps-2")).toEqual([five[0], five[1], five[3], five[4]]);
  expect(removeFolder(five, "/home/sam/elsewhere")).toEqual(five);
  expect(removeFolder(["/home/sam/steps"], "/home/sam/steps")).toEqual([]);
  expect(five).toHaveLength(5);
});

it("names a chosen folder by its last part and says what it holds", () => {
  expect(folderName("/home/sam/my-steps")).toBe("my-steps");
  expect(folderName("/home/sam/my-steps/")).toBe("my-steps");
  expect(folderName("C:\\Work\\steps")).toBe("steps");
  expect(folderName("/")).toBe("/");
  expect(folderCountLine(1)).toBe("1 workflow");
  expect(folderCountLine(3)).toBe("3 workflows");
  expect(folderCountLine(0)).toBe("No workflows here now");
});

it("lists the folders a person added, each with what it holds", () => {
  const list = found({ folders: [{ path: "/home/sam/steps", count: 2 }, { path: "/home/sam/more/", count: 0 }] });
  expect(folderRows(["/home/sam/steps", "/home/sam/more/"], list)).toEqual([
    { path: "/home/sam/steps", name: "steps", note: "2 workflows" },
    { path: "/home/sam/more/", name: "more", note: "No workflows here now" },
  ]);
  // A saved folder the list says nothing about still gets a row, so it can be removed.
  expect(folderRows(["/home/sam/old"], list)).toEqual([{ path: "/home/sam/old", name: "old", note: "" }]);
  // Settings from before folders were saved: the list's own copy stands in.
  expect(folderRows(undefined, list).map((entry) => entry.path)).toEqual(["/home/sam/steps", "/home/sam/more/"]);
  expect(folderRows([], list)).toEqual([]);
  // Switched off, nothing was looked for, so nothing is counted.
  expect(folderRows(["/home/sam/steps"], { ...list, enabled: false })).toEqual([
    { path: "/home/sam/steps", name: "steps", note: "" },
  ]);
});

it("passes on what Cloudless says about a folder only right after the person added one", () => {
  const said = found({ message: FOUND_WORKFLOW_MESSAGES.alreadyLooksThere });
  expect(foundMessage(said, "added")).toBe("Cloudless already looks there");
  expect(foundMessage(found({ message: FOUND_WORKFLOW_MESSAGES.noneFound }), "added")).toBe("No workflows found in that folder");
  // The server keeps the line until the next folder change, so every other read leaves it out.
  for (const why of ["opened", "removed", "switched"] as const) expect(foundMessage(said, why)).toBeNull();
  expect(foundMessage(found(), "added")).toBeNull();
  expect(foundMessage(null, "added")).toBeNull();
});
