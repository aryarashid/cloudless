/**
 * Line diffs: comparing two versions of a file, and reading the unified diffs Git writes. Both end
 * up as the same hunks, so one view draws either. DOM-free.
 */

export type DiffLineKind = "context" | "add" | "del";

export interface DiffLine {
  kind: DiffLineKind;
  text: string;
  /** Line number in the old file. Null for an added line. */
  oldNumber: number | null;
  /** Line number in the new file. Null for a removed line. */
  newNumber: number | null;
}

export interface DiffHunk {
  /** The `@@ -1,4 +1,6 @@` line, or a section name. */
  header: string;
  lines: DiffLine[];
}

export interface FileDiff {
  path: string;
  status: "modified" | "added" | "deleted";
  hunks: DiffHunk[];
  additions: number;
  deletions: number;
  /** Git could not show the content, for example for a binary file. */
  note?: string;
}

type Op = { kind: DiffLineKind; text: string };

/** Past this many differing lines the search stops and the middle is shown as replaced. */
const MAX_EDIT_DISTANCE = 1200;

/** The shortest edit script between two line lists (Myers), bounded so huge rewrites stay fast. */
function editScript(before: readonly string[], after: readonly string[]): Op[] {
  const n = before.length;
  const m = after.length;
  if (n === 0) return after.map((text) => ({ kind: "add", text }));
  if (m === 0) return before.map((text) => ({ kind: "del", text }));

  const bound = Math.min(n + m, MAX_EDIT_DISTANCE);
  const offset = bound + 1;
  let frontier = new Int32Array(2 * bound + 3);
  const trace: Int32Array[] = [];

  for (let distance = 0; distance <= bound; distance += 1) {
    trace.push(frontier.slice());
    for (let diagonal = -distance; diagonal <= distance; diagonal += 2) {
      const index = diagonal + offset;
      const down =
        diagonal === -distance ||
        (diagonal !== distance && (frontier[index - 1] ?? 0) < (frontier[index + 1] ?? 0));
      let x = down ? (frontier[index + 1] ?? 0) : (frontier[index - 1] ?? 0) + 1;
      let y = x - diagonal;
      while (x < n && y < m && before[x] === after[y]) {
        x += 1;
        y += 1;
      }
      frontier[index] = x;
      if (x < n || y < m) continue;

      // Walk back through the saved frontiers to recover the path.
      const ops: Op[] = [];
      for (let depth = distance; depth >= 0; depth -= 1) {
        const saved = trace[depth] as Int32Array;
        const k = x - y;
        const wentDown =
          k === -depth || (k !== depth && (saved[k - 1 + offset] ?? 0) < (saved[k + 1 + offset] ?? 0));
        const previousK = wentDown ? k + 1 : k - 1;
        const previousX = saved[previousK + offset] ?? 0;
        const previousY = previousX - previousK;
        while (x > previousX && y > previousY) {
          x -= 1;
          y -= 1;
          ops.push({ kind: "context", text: before[x] as string });
        }
        if (depth === 0) break;
        if (x === previousX) {
          y -= 1;
          ops.push({ kind: "add", text: after[y] as string });
        } else {
          x -= 1;
          ops.push({ kind: "del", text: before[x] as string });
        }
      }
      return ops.reverse();
    }
    frontier = frontier.slice();
  }

  return [
    ...before.map((text): Op => ({ kind: "del", text })),
    ...after.map((text): Op => ({ kind: "add", text })),
  ];
}

const splitLines = (text: string): string[] => (text === "" ? [] : text.replace(/\n$/, "").split("\n"));

/** Every line of both versions, in order, marked as kept, added or removed. */
export function diffLines(previous: string, next: string): DiffLine[] {
  const before = splitLines(previous);
  const after = splitLines(next);

  let prefix = 0;
  while (prefix < before.length && prefix < after.length && before[prefix] === after[prefix]) prefix += 1;
  let suffix = 0;
  while (
    suffix < before.length - prefix &&
    suffix < after.length - prefix &&
    before[before.length - 1 - suffix] === after[after.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const ops: Op[] = [
    ...before.slice(0, prefix).map((text): Op => ({ kind: "context", text })),
    ...editScript(before.slice(prefix, before.length - suffix), after.slice(prefix, after.length - suffix)),
    ...before.slice(before.length - suffix).map((text): Op => ({ kind: "context", text })),
  ];

  let oldNumber = 0;
  let newNumber = 0;
  return ops.map((op) => {
    if (op.kind !== "add") oldNumber += 1;
    if (op.kind !== "del") newNumber += 1;
    return {
      kind: op.kind,
      text: op.text,
      oldNumber: op.kind === "add" ? null : oldNumber,
      newNumber: op.kind === "del" ? null : newNumber,
    };
  });
}

/** Groups changed lines with a few unchanged ones around them, as a unified diff does. */
export function toHunks(lines: readonly DiffLine[], context = 3): DiffHunk[] {
  const ranges: { start: number; end: number }[] = [];
  lines.forEach((line, index) => {
    if (line.kind === "context") return;
    const start = Math.max(0, index - context);
    const end = Math.min(lines.length, index + context + 1);
    const last = ranges.at(-1);
    if (last && start <= last.end) last.end = Math.max(last.end, end);
    else ranges.push({ start, end });
  });

  return ranges.map(({ start, end }) => {
    const slice = lines.slice(start, end);
    const oldCount = slice.filter((line) => line.kind !== "add").length;
    const newCount = slice.filter((line) => line.kind !== "del").length;
    const oldStart = slice.find((line) => line.oldNumber !== null)?.oldNumber ?? 0;
    const newStart = slice.find((line) => line.newNumber !== null)?.newNumber ?? 0;
    return { header: `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`, lines: slice };
  });
}

export function countChanges(lines: readonly DiffLine[]): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  for (const line of lines) {
    if (line.kind === "add") additions += 1;
    else if (line.kind === "del") deletions += 1;
  }
  return { additions, deletions };
}

/** Compares two versions of one file. */
export function diffVersions(path: string, previous: string, next: string): FileDiff {
  const lines = diffLines(previous, next);
  return {
    path,
    status: previous === "" && next !== "" ? "added" : "modified",
    hunks: toHunks(lines),
    ...countChanges(lines),
  };
}

const stripPrefix = (path: string): string => path.replace(/^[ab]\//, "").replace(/\t.*$/, "");

/** Reads the text Git prints for `git diff`, one entry per file. */
export function parseUnifiedDiff(text: string): FileDiff[] {
  const files: FileDiff[] = [];
  let file: FileDiff | null = null;
  let hunk: DiffHunk | null = null;
  let oldNumber = 0;
  let newNumber = 0;
  // How many old and new lines the open hunk still holds, as its `@@` line said.
  let oldLeft = 0;
  let newLeft = 0;

  const begin = (path: string): FileDiff => {
    const next: FileDiff = { path, status: "modified", hunks: [], additions: 0, deletions: 0 };
    files.push(next);
    hunk = null;
    return next;
  };

  for (const line of text.split("\n")) {
    if (line.startsWith("diff --git ")) {
      const match = /^diff --git a\/(.*) b\/(.*)$/.exec(line);
      file = begin(match?.[2] ?? line.slice(11));
      continue;
    }
    // A removed "-- note" is written "--- note" and an added "++ i" is written "+++ i". While the
    // hunk still holds lines they are changes, not the start of another file.
    const inHunk = hunk !== null && (oldLeft > 0 || newLeft > 0) && /^[-+ ]/.test(line);
    if (!inHunk && line.startsWith("--- ")) {
      // A patch without a `diff --git` line starts a file here.
      if (!file || file.hunks.length > 0) file = begin(stripPrefix(line.slice(4)));
      if (line.slice(4).startsWith("/dev/null")) file.status = "added";
      continue;
    }
    if (!inHunk && line.startsWith("+++ ")) {
      if (!file) file = begin(stripPrefix(line.slice(4)));
      if (line.slice(4).startsWith("/dev/null")) file.status = "deleted";
      else file.path = stripPrefix(line.slice(4));
      continue;
    }
    if (!file) continue;
    if (line.startsWith("new file mode")) file.status = "added";
    else if (line.startsWith("deleted file mode")) file.status = "deleted";
    else if (line.startsWith("Binary files ")) file.note = "Binary file";
    else if (line.startsWith("[Diff truncated")) file.note = "The remaining changes were too long to show.";

    const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (header) {
      oldNumber = Number(header[1]);
      newNumber = Number(header[3]);
      // A count that is left out is one.
      oldLeft = header[2] === undefined ? 1 : Number(header[2]);
      newLeft = header[4] === undefined ? 1 : Number(header[4]);
      hunk = { header: line, lines: [] };
      file.hunks.push(hunk);
      continue;
    }
    if (!hunk) continue;

    const sign = line[0];
    if (sign === "+") {
      hunk.lines.push({ kind: "add", text: line.slice(1), oldNumber: null, newNumber });
      newNumber += 1;
      newLeft -= 1;
      file.additions += 1;
    } else if (sign === "-") {
      hunk.lines.push({ kind: "del", text: line.slice(1), oldNumber, newNumber: null });
      oldNumber += 1;
      oldLeft -= 1;
      file.deletions += 1;
    } else if (sign === " ") {
      hunk.lines.push({ kind: "context", text: line.slice(1), oldNumber, newNumber });
      oldNumber += 1;
      newNumber += 1;
      oldLeft -= 1;
      newLeft -= 1;
    } else if (line === "" && oldLeft > 0 && newLeft > 0) {
      // A blank unchanged line that lost its leading space on the way here. It is still one of the
      // hunk's lines, so the hunk ends where it should.
      oldLeft -= 1;
      newLeft -= 1;
    }
    // "\ No newline at end of file" and blank separators carry nothing to draw, and are not counted.
  }
  return files;
}

/** "+12 −3", for a toast or a badge. */
export function changeSummary(additions: number, deletions: number): string {
  if (additions === 0 && deletions === 0) return "No changes";
  return [additions > 0 ? `+${additions}` : null, deletions > 0 ? `−${deletions}` : null]
    .filter(Boolean)
    .join(" ");
}
