import { FOUND_WORKFLOW_REASONS, type RunCheck, type RunFileChange, type UseWorkflowStep } from "@cloudless/shared";
import { expect, it } from "vitest";

import {
  checkLine,
  checkPassed,
  CONTINUE_PROMPT,
  changedFileCount,
  countSteps,
  formatElapsed,
  interruptedLine,
  KEEP_GOING_PROMPT,
  liveToolText,
  pausedLine,
  stepNote,
  stepTotal,
  toolSummary,
  undoReport,
  undoTokensNewestFirst,
} from "../runActivity";

const tool = (name: string, detail?: string, ok?: boolean) => ({ id: `${name}-${detail ?? ""}`, name, label: name, detail, ok });

it("sums up what a reply did in a few plain words", () => {
  const tools = [
    tool("workspace_read_file", "src/app.ts"),
    tool("workspace_read_file", "src/app.ts"),
    tool("workspace_read_file", "src/util.ts"),
    tool("workspace_run_command", "pnpm test"),
    tool("workspace_edit_file", "src/app.ts"),
    tool("workspace_write_file", "README.md"),
    tool("workspace_run_command", "pnpm build"),
  ];
  // The same file read twice is one file. Commands are counted each time they ran.
  expect(toolSummary(tools)).toBe("Read 2 files, ran 2 commands, changed 2 files");
  expect(toolSummary([tool("workspace_run_command", "ls")])).toBe("Ran 1 command");
  expect(toolSummary([tool("web_search", "a"), tool("web_search", "b"), tool("web_fetch", "https://x.dev")]))
    .toBe("Searched the web 2 times, read 1 webpage");
});

it("keeps tool names and jargon out of the summary", () => {
  const summary = toolSummary([
    tool("browser_open", "http://localhost:3000"),
    tool("browser_click", "#go"),
    tool("device_tap"),
    tool("workspace_list_files"),
    tool("workspace_search", "TODO"),
    tool("mystery_tool"),
  ]);
  expect(summary).toBe("Used the preview, used the device, looked through the folder, 1 other step");
  expect(summary).not.toMatch(/tool|browser_|device_|workspace_/);
});

it("leaves out steps that show up elsewhere, and counts steps the record dropped", () => {
  // Memory, plans, helpers and questions have their own place under the reply.
  expect(toolSummary([tool("remember"), tool("update_plan"), tool("delegate_subagent"), tool("ask_user")])).toBe("");
  // The record keeps the newest steps only. The rest are still counted.
  expect(toolSummary([tool("workspace_run_command", "ls")], 5)).toBe("Ran 1 command, 4 more steps");
  expect(toolSummary([tool("workspace_run_command", "ls", false), tool("workspace_read_file", "a.ts", true)]))
    .toBe("Ran 1 command, read 1 file, 1 step didn't work");
});

it("does not say a file changed when the edit did not work", () => {
  // An edit that failed changed nothing, so it is only a step that did not work.
  expect(toolSummary([
    tool("workspace_read_file", "index.html", true),
    tool("workspace_read_file", "styles.css", true),
    tool("workspace_edit_file", "index.html", false),
    tool("workspace_edit_file", "index.html", false),
  ])).toBe("Read 2 files, 2 steps didn't work");
  // The same file counts once it is changed, whatever failed before.
  expect(toolSummary([tool("workspace_edit_file", "a.ts", false), tool("workspace_edit_file", "a.ts", true)]))
    .toBe("Changed 1 file, 1 step didn't work");
  // With nothing else to say, the line still opens onto the steps.
  expect(toolSummary([tool("workspace_write_file", "a.ts", false)])).toBe("1 step didn't work");
  expect(toolSummary([tool("generate_image", "a cat", false)])).toBe("1 step didn't work");
});

it("names the step under way the way a person would say it", () => {
  expect(liveToolText(tool("workspace_read_file", "src/components/app.ts"))).toBe("Reading app.ts");
  expect(liveToolText(tool("workspace_edit_file", "C:\\work\\main.py"))).toBe("Editing main.py");
  expect(liveToolText(tool("workspace_write_file", "notes.md"))).toBe("Writing notes.md");
  expect(liveToolText(tool("workspace_run_command", "pnpm test"))).toBe("Running pnpm test");
  expect(liveToolText(tool("workspace_list_files"))).toBe("Looking through the folder");
  expect(liveToolText(tool("web_search", "solar output"))).toBe("Searching the web for solar output");
  // Anything else keeps the server's own plain label.
  expect(liveToolText({ name: "browser_snapshot", label: "Inspecting preview" })).toBe("Inspecting preview");
});

const check = (kind: RunCheck["kind"], outcome: RunCheck["outcome"]): RunCheck => ({
  command: "x", kind, outcome, exitCode: outcome === "exit_ok" ? 0 : 1, durationMs: 10, tail: "", at: 1,
});

it("says how the last check went only from its real outcome and kind", () => {
  expect(checkLine(check("test", "exit_ok"))).toBe("Tests pass");
  expect(checkLine(check("test", "exit_error"))).toBe("Tests failed");
  expect(checkLine(check("build", "exit_ok"))).toBe("Build works");
  expect(checkLine(check("build", "exit_error"))).toBe("Build failed");
  expect(checkLine(check("other", "exit_ok"))).toBe("Command finished");
  expect(checkLine(check("other", "exit_error"))).toBe("Command failed");
  // A test run that timed out never passed, whatever kind it was.
  expect(checkLine(check("test", "timed_out"))).toBe("Timed out");
  expect(checkLine(check("build", "stopped"))).toBe("Command stopped");
  expect(checkLine(check("test", "output_limit"))).toBe("Stopped, too much output");
  expect(checkLine(check("other", "spawn_error"))).toBe("Command couldn't start");
  expect(checkLine(check("typecheck", "exit_ok"))).toBe("Type check passes");
  expect(checkLine(check("lint", "exit_error"))).toBe("Lint failed");
  expect(checkPassed(check("test", "exit_ok"))).toBe(true);
  expect(checkPassed(check("test", "timed_out"))).toBe(false);
});

it("counts changed files once each, and undoes the newest change first", () => {
  const files: RunFileChange[] = [
    { path: "a.ts", action: "edited", undoToken: "t1" },
    { path: "b.ts", action: "created" },
    { path: "a.ts", action: "edited", undoToken: "t3" },
    { path: "c.ts", action: "created", undoToken: "t4" },
  ];
  expect(changedFileCount(files)).toBe(3);
  expect(undoTokensNewestFirst(files)).toEqual(["t4", "t3", "t1"]);
});

it("words a paused or interrupted turn plainly", () => {
  expect(pausedLine(12)).toBe("Paused to check in. 12 steps so far.");
  expect(pausedLine(1)).toBe("Paused to check in. 1 step so far.");
  expect(interruptedLine(true)).toBe("Stopped when the app closed.");
  expect(interruptedLine(false)).toBe("Stopped when the window closed.");
  expect(KEEP_GOING_PROMPT).toBe("Keep going.");
  expect(CONTINUE_PROMPT).toBe("Continue where you left off.");
});

it("reports an undo in plain words, including when it is no longer possible", () => {
  expect(undoReport({ restored: 3, unavailable: 0, failed: 0 })).toEqual({ tone: "success", text: "Changes undone." });
  expect(undoReport({ restored: 0, unavailable: 2, failed: 0 })).toEqual({
    tone: "info",
    text: "Undo is no longer available. The files changed since, or Cloudless restarted.",
  });
  expect(undoReport({ restored: 2, unavailable: 1, failed: 0 })).toEqual({
    tone: "info",
    text: "Undid 2 changes. 1 change was left as it is, because the file changed since.",
  });
  expect(undoReport({ restored: 1, unavailable: 0, failed: 1 }).tone).toBe("error");
  expect(undoReport({ restored: 0, unavailable: 0, failed: 0 })).toEqual({ tone: "info", text: "There's nothing to undo." });
});

it("shows elapsed time in short steady units", () => {
  expect(formatElapsed(800)).toBe("0s");
  expect(formatElapsed(12_400)).toBe("12s");
  expect(formatElapsed(65_000)).toBe("1m 05s");
  expect(formatElapsed(3_600_000)).toBe("60m 00s");
});

// ─────────────────────────────────── Workflows ───────────────────────────────────

const weekly: UseWorkflowStep = { title: "Weekly update", kind: "saved" };
const roasting: UseWorkflowStep = { title: "Roasting", kind: "found", source: "shared" };
const panel: UseWorkflowStep = { title: "Panel review", kind: "found", source: "app", notUsed: "other_app" };
/** The step the app adds when a workflow is in use. `detail` and `summary` stand for anything the server might add. */
const following = (workflow?: UseWorkflowStep, label = "", extra: { detail?: string; summary?: string } = {}) => ({
  id: "w1", name: "use_workflow", label, ok: true, workflow, ...extra,
});

it("names the workflow a reply followed in the closed line", () => {
  expect(toolSummary([following(weekly)])).toBe("Used your steps: Weekly update");
  expect(toolSummary([following(roasting)])).toBe("Used steps from this computer: Roasting");
  expect(toolSummary([following(weekly), tool("workspace_read_file", "a.md"), tool("workspace_read_file", "b.md")]))
    .toBe("Used your steps: Weekly update, read 2 files");
  // It keeps its place in the order things happened, and is never "1 other step".
  expect(toolSummary([tool("web_search", "beans"), following(roasting), tool("mystery_tool")]))
    .toBe("Searched the web, used steps from this computer: Roasting, 1 other step");
});

it("says a workflow once when the reply also opened it itself", () => {
  expect(toolSummary([following(weekly), tool("load_workflow", "Weekly update")])).toBe("Used your steps: Weekly update");
  expect(toolSummary([tool("load_workflow", "Weekly update"), following(weekly)])).toBe("Used your steps: Weekly update");
  // A step that arrived without its details still leaves one plain line.
  expect(toolSummary([following(), tool("load_workflow")])).toBe("Used a workflow");
  expect(toolSummary([following()])).toBe("Used a workflow");
  expect(toolSummary([following({ title: "  ", kind: "found" })])).toBe("Used a workflow");
  expect(toolSummary([tool("load_workflow")])).toBe("Used a workflow");
});

it("says in plain words why a workflow the message named was not used", () => {
  const line = "Panel review was not used: it asks for tools this app does not have";
  expect(toolSummary([following(panel)])).toBe(line);
  expect(liveToolText(following(panel, "use_workflow"))).toBe(line);
  expect(toolSummary([following(panel), tool("workspace_read_file", "a.md")])).toBe(`${line}, read 1 file`);
  // Nothing was attached, so it is not a failed step either.
  expect(toolSummary([{ ...following(panel), ok: false }])).toBe(line);
  for (const reason of FOUND_WORKFLOW_REASONS) {
    const text = toolSummary([following({ title: "Desk research", kind: "found", notUsed: reason })]);
    expect(text.startsWith("Desk research was not used: ")).toBe(true);
    expect(text).not.toMatch(/[_/\\\u2014]|skill|mcp|index|frontmatter|token/i);
  }
});

it("opens the workflow step to where it came from, and never to a path", () => {
  expect(liveToolText(following(roasting, "Following a workflow found on this computer: Roasting")))
    .toBe("Following a workflow found on this computer: Roasting");
  // Without the server's label the step still reads the same.
  expect(liveToolText(following(roasting))).toBe("Following a workflow found on this computer: Roasting");
  expect(liveToolText(following(weekly))).toBe("Following your saved steps: Weekly update");
  expect(liveToolText(following())).toBe("Following a workflow");

  expect(stepNote(following(roasting))).toBe("From a folder your AI apps share");
  expect(stepNote(following({ ...roasting, source: "app" }))).toBe("From another AI app's folder");
  expect(stepNote(following({ ...roasting, source: "chosen", shortened: true })))
    .toBe("From a folder you chose. Shortened to fit this computer.");
  expect(stepNote(following({ ...weekly, shortened: true }))).toBe("Shortened to fit this computer");
  expect(stepNote(following(weekly))).toBe("");
  // Whatever else the step carries, the note is built from the source alone.
  const loud = following(roasting, "", { detail: "/home/sam/steps/roasting/SKILL.md", summary: "/home/sam/steps/roasting" });
  expect(stepNote(loud)).toBe("From a folder your AI apps share");
  expect(stepNote(following(undefined, "", { summary: "/home/sam/steps" }))).toBe("");
  // Every other step keeps its own note.
  expect(stepNote({ ...tool("web_search", "beans"), summary: " 3 results " })).toBe("3 results");
});

it("counts a reply's steps without the workflow line", () => {
  const steps = [following(weekly), tool("workspace_read_file", "a.md"), tool("workspace_run_command", "ls")];
  expect(countSteps(steps)).toBe(2);
  expect(countSteps([following(roasting)])).toBe(0);
  // The record's own count wins when it holds more than the list still shows.
  expect(stepTotal(steps, 2)).toBe(2);
  expect(stepTotal(steps, 9)).toBe(9);
  expect(stepTotal(steps)).toBe(2);
  expect(stepTotal([following(roasting)], 0)).toBe(0);
  expect(pausedLine(stepTotal(steps, 2))).toBe("Paused to check in. 2 steps so far.");
  expect(pausedLine(stepTotal([following(weekly), tool("web_search", "beans")]))).toBe("Paused to check in. 1 step so far.");
  // Steps the record dropped are still counted, and the workflow line is not one of them.
  expect(toolSummary(steps)).toBe("Used your steps: Weekly update, read 1 file, ran 1 command");
  expect(toolSummary(steps, stepTotal(steps, 6))).toBe("Used your steps: Weekly update, read 1 file, ran 1 command, 4 more steps");
});

it("summarizes local computer steps cleanly without tool names", () => {
  const steps = [
    { name: "local_list_files", label: "Scanning for local repositories", detail: "~" },
    { name: "local_read_file", detail: "~/Builds/cloudless/README.md" },
    { name: "local_read_file", detail: "~/Builds/pulsar/README.md" },
    { name: "local_run_command", detail: "git status" },
  ];
  expect(liveToolText(steps[0]!)).toBe("Scanning for local repositories");
  expect(liveToolText(steps[1]!)).toBe("Reading README.md");
  expect(liveToolText(steps[3]!)).toBe("Running git status");
  expect(toolSummary(steps)).toBe("Looked through your files, read 2 files, ran 1 command");
});
