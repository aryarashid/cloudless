import { StringDecoder } from "node:string_decoder";

/** Keeps the end of what the server wrote to its error output, so a failure can say why. */
export interface OutputTail {
  push(chunk: Buffer | string): void;
  /** Whole lines only. When the start was cut away, the first line is left out: it may be half a line. */
  text(): string;
}

export function createOutputTail(limit = 8_000): OutputTail {
  const decoder = new StringDecoder("utf8");
  let kept = "";
  let cut = false;
  return {
    push(chunk) {
      kept += typeof chunk === "string" ? chunk : decoder.write(chunk);
      if (kept.length > limit) {
        kept = kept.slice(-limit);
        cut = true;
      }
    },
    text() {
      if (!cut) return kept;
      const firstBreak = kept.indexOf("\n");
      return firstBreak < 0 ? "" : kept.slice(firstBreak + 1);
    },
  };
}

export interface ServerExit {
  /** True when the server had started and the app was in use when it stopped. */
  wasReady: boolean;
  code: number | null;
  signal: NodeJS.Signals | null;
  /** The end of the server's error output. */
  output: string;
  /** Values that must never be shown: the tokens the server was started with. */
  secrets: readonly (string | undefined)[];
}

export interface ServerFailure {
  title: string;
  message: string;
}

const shownLines = 2;
const shownLineLength = 300;

/** Lines that never say why the server stopped. */
const noise = [
  /^\s/, // a stack trace, or the fields Node prints under an error
  /^[\])}]+[,;]?$/, // the bracket that closes those fields
  /^\S+:\d+$/, // the file and line Node prints above an uncaught error
  /^Node\.js v\d/, // Node's version, printed after an uncaught error
  /^\([\w .-]+:\d+\) /, // a warning from Node itself, such as "(node:123) ExperimentalWarning: ..."
  /^\(Use `.+ --trace-/, // the hint Node prints under such a warning
];

/**
 * The last lines of the server's error output that say something on their own. Stack traces, the
 * details Node prints under an error, colour codes and the tokens are left out.
 */
function lastMessageLines(output: string, secrets: readonly (string | undefined)[]): string[] {
  let text = output.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "");
  for (const secret of secrets) {
    if (secret) text = text.replaceAll(secret, "[hidden]");
  }
  return text.split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line && !noise.some((pattern) => pattern.test(line)))
    .slice(-shownLines)
    .map((line) => line.length > shownLineLength ? `${line.slice(0, shownLineLength)}…` : line);
}

/** The title and text of the dialog shown when the bundled server exits on its own. */
export function describeServerExit(exit: ServerExit): ServerFailure {
  const lines = lastMessageLines(exit.output, exit.secrets);
  const exited = `The local server exited (${exit.signal ?? exit.code ?? "unknown status"}).`;
  return {
    title: exit.wasReady ? "Cloudless stopped working" : "Cloudless could not start",
    // After a long session the last message may be older than the exit, so it is labelled as what it is.
    message: lines.length ? `${exited}\n\nLast message from the server:\n${lines.join("\n")}` : exited,
  };
}
