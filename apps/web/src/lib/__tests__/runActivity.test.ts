import type { RunCheck, RunFileChange } from "@cloudless/shared";
import { expect, it } from "vitest";

import {
  checkLine,
  checkPassed,
  CONTINUE_PROMPT,
  changedFileCount,
  formatElapsed,
  interruptedLine,
  KEEP_GOING_PROMPT,
  liveToolText,
  pausedLine,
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
