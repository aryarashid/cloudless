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

  const marks = (file: ReturnType<typeof parseUnifiedDiff>[number] | undefined) =>
    file?.hunks.flatMap((hunk) => hunk.lines.map((line) => `${line.kind[0]}${line.text}`));

  it("keeps a removed line that starts with two dashes, such as an SQL comment", () => {
    const files = parseUnifiedDiff(
      [
        "--- a/db/schema.sql",
        "+++ b/db/schema.sql",
        "@@ -1,5 +1,5 @@",
        " CREATE TABLE users (",
        "   id INTEGER PRIMARY KEY,",
        "--- legacy column, remove later",
        "+-- kept for the importer",
        "-  age INTEGER",
        "+  age INTEGER NOT NULL",
        " );",
      ].join("\n"),
    );
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({ path: "db/schema.sql", status: "modified", additions: 2, deletions: 2 });
    expect(files[0]?.hunks).toHaveLength(1);
    expect(marks(files[0])).toEqual([
      "cCREATE TABLE users (",
      "c  id INTEGER PRIMARY KEY,",
      "d-- legacy column, remove later",
      "a-- kept for the importer",
      "d  age INTEGER",
      "a  age INTEGER NOT NULL",
      "c);",
    ]);
    expect(files[0]?.hunks[0]?.lines[2]).toMatchObject({ kind: "del", oldNumber: 3, newNumber: null });
    expect(files[0]?.hunks[0]?.lines.at(-1)).toMatchObject({ kind: "context", oldNumber: 5, newNumber: 5 });
  });

  it("keeps an added line that starts with two plus signs", () => {
    const files = parseUnifiedDiff(
      [
        "diff --git a/src/loop.c b/src/loop.c",
        "index 1111111..2222222 100644",
        "--- a/src/loop.c",
        "+++ b/src/loop.c",
        "@@ -1,3 +1,4 @@",
        " while (i < n) {",
        "+++ i;",
        "--- n;",
        "+++ total;",
        " }",
      ].join("\n"),
    );
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({ path: "src/loop.c", status: "modified", additions: 2, deletions: 1 });
    expect(marks(files[0])).toEqual(["cwhile (i < n) {", "a++ i;", "d-- n;", "a++ total;", "c}"]);
  });

  it("reads hunk headers that leave out a count of one", () => {
    const files = parseUnifiedDiff("--- a/sig.txt\n+++ b/sig.txt\n@@ -1 +1 @@\n--- \n+++ \n");
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({ path: "sig.txt", additions: 1, deletions: 1 });
    expect(marks(files[0])).toEqual(["d-- ", "a++ "]);

    const grown = parseUnifiedDiff("--- a/list.md\n+++ b/list.md\n@@ -2 +2,2 @@\n--- old\n+++ new\n+++ newer\n");
    expect(grown).toHaveLength(1);
    expect(grown[0]).toMatchObject({ path: "list.md", additions: 2, deletions: 1 });
    expect(marks(grown[0])).toEqual(["d-- old", "a++ new", "a++ newer"]);
  });

  it("still starts the next file of a bare patch after a hunk with such lines", () => {
    const files = parseUnifiedDiff(
      [
        "--- a/one.lua",
        "+++ b/one.lua",
        "@@ -1,2 +1,2 @@",
        " local x = 1",
        "--- old note",
        "\\ No newline at end of file",
        "+-- new note",
        "\\ No newline at end of file",
        "--- a/two.lua",
        "+++ b/two.lua",
        "@@ -4,2 +4,3 @@",
        " return x",
        "+++ y",
        "--- done",
        "+-- finished",
        "--- /dev/null",
        "+++ b/three.lua",
        "@@ -0,0 +1 @@",
        "+-- new file",
      ].join("\n"),
    );
    expect(files.map((file) => [file.path, file.status, file.additions, file.deletions])).toEqual([
      ["one.lua", "modified", 1, 1],
      ["two.lua", "modified", 2, 1],
      ["three.lua", "added", 1, 0],
    ]);
    expect(marks(files[0])).toEqual(["clocal x = 1", "d-- old note", "a-- new note"]);
    expect(marks(files[1])).toEqual(["creturn x", "a++ y", "d-- done", "a-- finished"]);
    expect(files[1]?.hunks[0]?.lines.at(-1)).toMatchObject({ kind: "add", newNumber: 6 });
  });

  it("still ends a hunk in the right place when a blank unchanged line lost its leading space", () => {
    const files = parseUnifiedDiff(
      [
        "--- a/one.sql",
        "+++ b/one.sql",
        "@@ -1,3 +1,3 @@",
        " SELECT 1;",
        "",
        "--- old",
        "+-- new",
        "--- a/two.sql",
        "+++ b/two.sql",
        "@@ -1 +1 @@",
        "--- before",
        "+-- after",
      ].join("\n"),
    );
    expect(files.map((file) => [file.path, file.hunks.length, file.additions, file.deletions])).toEqual([
      ["one.sql", 1, 1, 1],
      ["two.sql", 1, 1, 1],
    ]);
    expect(marks(files[0])).toEqual(["cSELECT 1;", "d-- old", "a-- new"]);
    expect(marks(files[1])).toEqual(["d-- before", "a-- after"]);
  });

  it("keeps such lines in every hunk and file of what Git prints", () => {
    const files = parseUnifiedDiff(
      [
        "diff --git a/a.sql b/a.sql",
        "index 1111111..2222222 100644",
        "--- a/a.sql",
        "+++ b/a.sql",
        "@@ -1,2 +1 @@",
        "--- drop me",
        " SELECT 1;",
        "@@ -10,2 +9,2 @@ SELECT 2;",
        " SELECT 3;",
        "--- and me",
        "+-- kept",
        "diff --git a/b.sql b/b.sql",
        "index 3333333..4444444 100644",
        "--- a/b.sql",
        "+++ b/b.sql",
        "@@ -1 +1 @@",
        "--- before",
        "+-- after",
      ].join("\n"),
    );
    expect(files.map((file) => [file.path, file.hunks.length, file.additions, file.deletions])).toEqual([
      ["a.sql", 2, 1, 2],
      ["b.sql", 1, 1, 1],
    ]);
    expect(marks(files[0])).toEqual(["d-- drop me", "cSELECT 1;", "cSELECT 3;", "d-- and me", "a-- kept"]);
    expect(marks(files[1])).toEqual(["d-- before", "a-- after"]);
  });

  it("reads back every line of a change whose lines look like parts of a diff", () => {
    const awkward = [
      "-- note",
      "++ i;",
      "--- a/x.txt",
      "+++ b/x.txt",
      "--- /dev/null",
      "@@ -1,2 +1,2 @@",
      "diff --git a/x.txt b/x.txt",
      "\\ No newline at end of file",
      "new file mode 100644",
      "",
      "plain",
    ];
    const before = Array.from({ length: 80 }, (_v, i) => `${awkward[i % awkward.length]}${i % 3 === 0 ? "" : ` ${i}`}`);
    const after = before
      .filter((_v, i) => i % 7 !== 0)
      .map((line, i) => (i % 5 === 0 ? `${awkward[(i + 3) % awkward.length]}` : line));
    after.splice(30, 0, "++ added", "-- added", "--- a/added", "+++ b/added");
    const written = diffVersions("x.txt", before.join("\n"), after.join("\n"));
    const sign = { add: "+", del: "-", context: " " } as const;
    const patch = [
      "--- a/x.txt",
      "+++ b/x.txt",
      ...written.hunks.flatMap((hunk) => [hunk.header, ...hunk.lines.map((line) => `${sign[line.kind]}${line.text}`)]),
    ].join("\n");

    expect(written.deletions).toBeGreaterThan(10);
    expect(written.additions).toBeGreaterThan(10);
    expect(parseUnifiedDiff(patch)).toEqual([written]);
    expect(parseUnifiedDiff(`${patch}\n`)).toEqual([written]);
  });

  it("still notes a diff that was cut off part-way through a hunk", () => {
    const files = parseUnifiedDiff(
      "--- a/x.sql\n+++ b/x.sql\n@@ -1,6 +1,6 @@\n SELECT 1;\n--- gone\n\n[Diff truncated at 200 KB]\n",
    );
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({ path: "x.sql", deletions: 1, note: "The remaining changes were too long to show." });
    expect(marks(files[0])).toEqual(["cSELECT 1;", "d-- gone"]);
  });
});

describe("changeSummary", () => {
  it("writes a short count", () => {
    expect(changeSummary(12, 3)).toBe("+12 −3");
    expect(changeSummary(0, 4)).toBe("−4");
    expect(changeSummary(0, 0)).toBe("No changes");
  });
});
