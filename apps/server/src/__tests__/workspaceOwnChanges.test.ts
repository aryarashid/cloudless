import { mkdir, mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { applyWorkspaceEdit, diffWorkspaceEdits, undoWorkspaceEdit } from "../routes/workspace.js";

/** The lines a patch adds and removes, without its headers. */
const changedLines = (diff: string) =>
  diff.split("\n").filter((line) => /^[-+](?![-+]{2} )/.test(line));

describe("what Cloudless changed in a folder without Git", () => {
  let folder: string;
  beforeEach(async () => { folder = await mkdtemp(join(tmpdir(), "cloudless-own-changes-")); });
  afterEach(async () => { await rm(folder, { recursive: true, force: true }); });

  it("shows each file from before its first edit to how it is now", async () => {
    await writeFile(join(folder, "notes.txt"), "one\ntwo\n");
    const first = await applyWorkspaceEdit(folder, "notes.txt", "one\ntwo\nthree\n");
    const second = await applyWorkspaceEdit(folder, "notes.txt", "one\n2\nthree\n");
    const created = await applyWorkspaceEdit(folder, "new/list.txt", "milk\n");

    const result = diffWorkspaceEdits(folder, [first.undoToken, second.undoToken, created.undoToken]);

    expect(result.changedFiles).toEqual([
      { path: "notes.txt", status: "M" },
      { path: "new/list.txt", status: "A" },
    ]);
    // One patch per file, from the oldest copy: the step in between does not show.
    expect(result.diff.match(/^--- /gm)).toHaveLength(2);
    expect(result.diff).toContain("--- a/notes.txt\n+++ b/notes.txt\n");
    expect(result.diff).toContain("--- /dev/null\n+++ b/new/list.txt\n");
    expect(changedLines(result.diff)).toEqual(["-two", "+2", "+three", "+milk"]);
  });

  it("leaves out an edit that was undone and a file put back by hand", async () => {
    await writeFile(join(folder, "a.txt"), "a\n");
    await writeFile(join(folder, "b.txt"), "b\n");
    const undone = await applyWorkspaceEdit(folder, "a.txt", "changed\n");
    const reverted = await applyWorkspaceEdit(folder, "b.txt", "changed\n");
    expect(await undoWorkspaceEdit(folder, undone.undoToken)).toEqual({ path: "a.txt", restored: true });
    await writeFile(join(folder, "b.txt"), "b\n");

    expect(diffWorkspaceEdits(folder, [undone.undoToken, reverted.undoToken])).toEqual({ changedFiles: [], diff: "" });
  });

  it("marks a file that has since been deleted, even when its folder went with it", async () => {
    await mkdir(join(folder, "docs"));
    await writeFile(join(folder, "docs/plan.txt"), "first\n");
    await writeFile(join(folder, "top.txt"), "top\n");
    const nested = await applyWorkspaceEdit(folder, "docs/plan.txt", "second\n");
    const top = await applyWorkspaceEdit(folder, "top.txt", "changed\n");
    await rm(join(folder, "docs"), { recursive: true });
    await unlink(join(folder, "top.txt"));

    const result = diffWorkspaceEdits(folder, [nested.undoToken, top.undoToken]);

    expect(result.changedFiles).toEqual([
      { path: "docs/plan.txt", status: "D" },
      { path: "top.txt", status: "D" },
    ]);
    expect(result.diff).toContain("--- a/docs/plan.txt\n+++ /dev/null\n");
    expect(result.diff).toContain("--- a/top.txt\n+++ /dev/null\n");
    expect(changedLines(result.diff)).toEqual(["-first", "-top"]);
  });

  it("ignores edits made in another folder and handles that are not known", async () => {
    const other = await mkdtemp(join(tmpdir(), "cloudless-own-changes-other-"));
    try {
      const elsewhere = await applyWorkspaceEdit(other, "notes.txt", "from another folder\n");
      expect(diffWorkspaceEdits(folder, [elsewhere.undoToken, "not-a-handle"])).toEqual({ changedFiles: [], diff: "" });
    } finally {
      await rm(other, { recursive: true, force: true });
    }
  });
});
