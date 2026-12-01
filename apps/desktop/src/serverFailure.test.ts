import { expect, it } from "vitest";

import { createOutputTail, describeServerExit } from "./serverFailure";

const apiToken = "a1".repeat(32);
const bridgeToken = "b2".repeat(32);

/** What the server really prints when its data folder cannot be made (CLOUDLESS_DATA_DIR=/etc/hosts/x). */
const dataFolderError = [
  "Cloudless could not start: Error: ENOTDIR: not a directory, mkdir '/etc/hosts/x'",
  "    at async mkdir (node:internal/fs/promises:858:10)",
  "    at async Promise.all (index 0)",
  "    at async ensureCloudlessDirs (file:///Applications/Cloudless.app/Contents/Resources/server.mjs:24:3)",
  "    at async main (file:///Applications/Cloudless.app/Contents/Resources/server.mjs:20162:3) {",
  "  errno: -20,",
  "  code: 'ENOTDIR',",
  "  syscall: 'mkdir',",
  "  path: '/etc/hosts/x'",
  "}",
  "",
].join("\n");

function exit(overrides: Partial<Parameters<typeof describeServerExit>[0]> = {}) {
  return describeServerExit({
    wasReady: false, code: 1, signal: null, output: "", secrets: [apiToken, bridgeToken], ...overrides,
  });
}

it("shows the server's own reason when it cannot start", () => {
  const failure = exit({ output: dataFolderError });
  expect(failure.title).toBe("Cloudless could not start");
  expect(failure.message).toBe([
    "The local server exited (1).",
    "",
    "Last message from the server:",
    "Cloudless could not start: Error: ENOTDIR: not a directory, mkdir '/etc/hosts/x'",
  ].join("\n"));
});

it("uses a title that fits when the server stops during a session", () => {
  const failure = exit({ wasReady: true, code: null, signal: "SIGKILL" });
  expect(failure.title).toBe("Cloudless stopped working");
  expect(failure.message).toBe("The local server exited (SIGKILL).");
});

it("says only how the server exited when it printed nothing useful", () => {
  expect(exit().message).toBe("The local server exited (1).");
  expect(exit({ output: "\n\n   \n" }).message).toBe("The local server exited (1).");
  expect(exit({ output: "    at main (server.mjs:1:1)\n}\n" }).message).toBe("The local server exited (1).");
  expect(exit({ code: null }).message).toBe("The local server exited (unknown status).");
});

it("shows the last two lines, without stack traces, colour codes or Node's own footer", () => {
  const output = [
    "Cloudless setup failed: Error: first",
    "    at one (server.mjs:1:1)",
    "\u001b[31mCloudless HTTP server failed:\u001b[39m listen EACCES\r",
    "file:///Applications/Cloudless.app/Contents/Resources/server.mjs:412",
    "    throw new Error(\"The database is damaged.\");",
    "          ^",
    "",
    "Error: The database is damaged.",
    "    at open (server.mjs:412:11)",
    "",
    "Node.js v22.14.0",
    "",
  ].join("\n");
  expect(exit({ output }).message).toBe([
    "The local server exited (1).",
    "",
    "Last message from the server:",
    "Cloudless HTTP server failed: listen EACCES",
    "Error: The database is damaged.",
  ].join("\n"));
});

it("leaves out the warnings Node prints about itself", () => {
  // What the server really prints when its port is taken and it cannot use another.
  const output = [
    "(node:50418) ExperimentalWarning: SQLite is an experimental feature and might change at any time",
    "(Use `node --trace-warnings ...` to show where the warning was created)",
    "Cloudless could not start: Error: listen EADDRINUSE: address already in use 127.0.0.1:24317",
    "    at Server.setupListenHandle [as _listen2] (node:net:1941:16)",
    "    at process.processTicksAndRejections (node:internal/process/task_queues:89:21) {",
    "  code: 'EADDRINUSE',",
    "  port: 24317",
    "}",
    "",
  ].join("\n");
  expect(exit({ output }).message).toBe([
    "The local server exited (1).",
    "",
    "Last message from the server:",
    "Cloudless could not start: Error: listen EADDRINUSE: address already in use 127.0.0.1:24317",
  ].join("\n"));
  const onlyWarnings = [
    "(electron:612) [DEP0040] DeprecationWarning: The `punycode` module is deprecated.",
    "(Use `Cloudless --trace-deprecation ...` to show where the warning was created)",
    "",
  ].join("\n");
  expect(exit({ wasReady: true, code: null, signal: "SIGKILL", output: onlyWarnings }).message).toBe("The local server exited (SIGKILL).");
});

it("never shows the tokens the server was started with", () => {
  const output = `Request failed: X-Cloudless-Token ${apiToken} was refused\nBridge ${bridgeToken}${bridgeToken} is gone\n`;
  const { message } = exit({ output });
  expect(message).not.toContain(apiToken);
  expect(message).not.toContain(bridgeToken);
  expect(message).toContain("Request failed: X-Cloudless-Token [hidden] was refused");
  expect(message).toContain("Bridge [hidden][hidden] is gone");
});

it("ignores missing or empty tokens", () => {
  const { message } = exit({ output: "Cloudless could not start: disk full\n", secrets: [undefined, ""] });
  expect(message).toContain("Cloudless could not start: disk full");
  expect(message).not.toContain("[hidden]");
});

it("cuts a very long line short", () => {
  const { message } = exit({ output: `Cloudless could not start: ${"x".repeat(5_000)}\n` });
  expect(message.length).toBeLessThan(500);
  expect(message.endsWith("…")).toBe(true);
});

it("keeps only the end of the output", () => {
  const tail = createOutputTail(100);
  for (let line = 0; line < 50; line += 1) tail.push(Buffer.from(`line ${line}\n`));
  const text = tail.text();
  expect(text.length).toBeLessThanOrEqual(100);
  expect(text.endsWith("line 48\nline 49\n")).toBe(true);
  expect(text.split("\n").filter(Boolean).every((line) => /^line \d+$/.test(line))).toBe(true);
});

it("drops a first line that was cut, so half a token is never shown", () => {
  const tail = createOutputTail(80);
  tail.push(`token ${apiToken} was refused\nCloudless could not start: disk full\n`);
  expect(tail.text()).toBe("Cloudless could not start: disk full\n");
  expect(exit({ output: tail.text() }).message).not.toContain(apiToken.slice(-8));

  const oneLongLine = createOutputTail(20);
  oneLongLine.push(`token ${apiToken} was refused`);
  expect(oneLongLine.text()).toBe("");
});

it("keeps short output whole and joins characters split between chunks", () => {
  const tail = createOutputTail();
  const bytes = Buffer.from("Dossier introuvable: données\n");
  const split = bytes.indexOf(0xc3) + 1;
  tail.push(bytes.subarray(0, split));
  tail.push(bytes.subarray(split));
  expect(tail.text()).toBe("Dossier introuvable: données\n");
});
