import { describe, expect, it } from "vitest";

import { changeSummary, countChanges, diffLines, diffVersions, parseUnifiedDiff, toHunks } from "../diff";

const rebuild = (lines: ReturnType<typeof diffLines>, side: "old" | "new") =>
  lines
    .filter((line) => (side === "old" ? line.kind !== "add" : line.kind !== "del"))
    .map((line) => line.text)
    .join("\n");

describe("diffLines", () => {
  it("marks kept, added and removed lines with their numbers", () => {
    const lines = diffLines("a\nb\nc\nd", "a\nc\nd\ne");
    expect(lines.map((line) => `${line.kind[0]}${line.text}`)).toEqual(["ca", "db", "cc", "cd", "ae"]);
    expect(lines[1]).toMatchObject({ oldNumber: 2, newNumber: null });
    expect(lines[4]).toMatchObject({ oldNumber: null, newNumber: 4 });
    expect(countChanges(lines)).toEqual({ additions: 1, deletions: 1 });
  });

  it("always rebuilds both versions exactly", () => {
    const before = Array.from({ length: 300 }, (_v, i) => `row ${i % 7} ${i}`);
    const after = before.filter((_v, i) => i % 9 !== 0).map((line, i) => (i % 13 === 0 ? `${line}!` : line));
    after.splice(40, 0, "new block", "more", "lines");
    const lines = diffLines(before.join("\n"), after.join("\n"));
    expect(rebuild(lines, "old")).toBe(before.join("\n"));
    expect(rebuild(lines, "new")).toBe(after.join("\n"));
  });

  it("handles empty sides and identical text", () => {
    expect(diffLines("", "a\nb").map((line) => line.kind)).toEqual(["add", "add"]);
    expect(diffLines("a\nb", "").map((line) => line.kind)).toEqual(["del", "del"]);
    expect(toHunks(diffLines("same\ntext", "same\ntext"))).toEqual([]);
  });

  it("falls back to a whole replacement when two texts share nothing", () => {
    const before = Array.from({ length: 900 }, (_v, i) => `old ${i}`).join("\n");
    const after = Array.from({ length: 900 }, (_v, i) => `new ${i}`).join("\n");
    const lines = diffLines(before, after);
    expect(countChanges(lines)).toEqual({ additions: 900, deletions: 900 });
    expect(rebuild(lines, "new")).toBe(after);
  });
});

describe("hunks", () => {
  it("keeps three lines of context and merges nearby changes", () => {
    const before = Array.from({ length: 40 }, (_v, i) => `l${i}`);
    const after = [...before];
    after[5] = "changed 5";
    after[8] = "changed 8";
    after[30] = "changed 30";
    const file = diffVersions("a.ts", before.join("\n"), after.join("\n"));
    expect(file.hunks).toHaveLength(2);
    expect(file.hunks[0]?.header).toBe("@@ -3,10 +3,10 @@");
    expect(file).toMatchObject({ additions: 3, deletions: 3, status: "modified" });
  });
});

describe("parseUnifiedDiff", () => {
  const text = [
    "diff --git a/src/app.ts b/src/app.ts",
    "index 1111111..2222222 100644",
    "--- a/src/app.ts",
    "+++ b/src/app.ts",
    "@@ -1,3 +1,4 @@",
    " import a from 'a';",
    "-const x = 1;",
    "+const x = 2;",
    "+const y = 3;",
    " export { x };",
    "\\ No newline at end of file",
    "diff --git a/notes.md b/notes.md",
    "new file mode 100644",
    "--- /dev/null",
    "+++ b/notes.md",
    "@@ -0,0 +1,2 @@",
    "+# Notes",
    "+Hello",
    "diff --git a/logo.png b/logo.png",
    "Binary files a/logo.png and b/logo.png differ",
  ].join("\n");

  it("reads every file with its counts and line numbers", () => {
    const files = parseUnifiedDiff(text);
    expect(files.map((file) => [file.path, file.status, file.additions, file.deletions])).toEqual([
      ["src/app.ts", "modified", 2, 1],
      ["notes.md", "added", 2, 0],
      ["logo.png", "modified", 0, 0],
    ]);
    expect(files[0]?.hunks[0]?.lines.at(-1)).toMatchObject({ kind: "context", oldNumber: 3, newNumber: 4 });
    expect(files[2]?.note).toBe("Binary file");
  });

  it("reads a bare patch and returns nothing for empty text", () => {
    const files = parseUnifiedDiff("--- a/x.txt\n+++ b/x.txt\n@@ -1 +1 @@\n-a\n+b\n");
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({ path: "x.txt", additions: 1, deletions: 1 });
    expect(parseUnifiedDiff("")).toEqual([]);
  });
});

describe("changeSummary", () => {
  it("writes a short count", () => {
    expect(changeSummary(12, 3)).toBe("+12 −3");
    expect(changeSummary(0, 4)).toBe("−4");
    expect(changeSummary(0, 0)).toBe("No changes");
  });
});
