import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, expect, it, vi } from "vitest";

import { askShell, commandPath, resolveShellPath, shellPathEntries, shellPathScript } from "./shellPath";

const marker = "CLOUDLESS_PATH_test_END";
const between = (value: string) => `${marker}${value}${marker}`;
/** What an app opened from Finder or the Dock gets on a Mac. */
const barePath = "/usr/bin:/bin:/usr/sbin:/sbin";

it("reads the PATH between the markers and ignores what startup files print around it", () => {
  const output = [
    "Welcome back!", "PATH=/not/this:/nor/this", `${between("/opt/homebrew/bin:/usr/bin")}`, "[process exited]", "/after:/noise",
  ].join("\n");
  expect(shellPathEntries(output, marker)).toEqual(["/opt/homebrew/bin", "/usr/bin"]);
  expect(commandPath("/usr/bin", output, marker)).toBe("/opt/homebrew/bin:/usr/bin");
});

it("puts the shell's folders first, keeps every folder the app already had, and lists each once", () => {
  const shell = "/Users/me/.local/bin:/Users/me/.nvm/versions/node/v22/bin:/Users/me/.local/bin:/opt/homebrew/bin:/usr/bin:/bin";
  const current = `${barePath}:/Users/me/.cargo/bin`;
  expect(commandPath(current, between(shell), marker)).toBe(
    "/Users/me/.local/bin:/Users/me/.nvm/versions/node/v22/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin:/Users/me/.cargo/bin",
  );
});

it("falls back to the app's PATH plus the usual tool folders when the shell gives nothing usable", () => {
  for (const output of [
    undefined, "", "zsh: command not found: printf", marker, between(""), between("\n"), between("not a path"),
    between("bin:./node_modules/.bin"), between("/usr/bin\n/opt/homebrew/bin"), `${marker}/opt/homebrew/bin`,
  ]) {
    expect(commandPath(barePath, output, marker), String(output)).toBe(`${barePath}:/opt/homebrew/bin:/usr/local/bin`);
  }
  expect(commandPath("/usr/local/bin:/usr/bin", undefined, marker)).toBe("/usr/local/bin:/usr/bin:/opt/homebrew/bin");
  expect(commandPath("/opt/homebrew/bin:/usr/local/bin:/usr/bin", undefined, marker)).toBe("/opt/homebrew/bin:/usr/local/bin:/usr/bin");
});

it("takes only full folder paths from the shell and leaves the app's own entries as they were", () => {
  const shell = ":/opt/homebrew/bin:.:node_modules/.bin::/usr/bin:";
  expect(shellPathEntries(between(shell), marker)).toEqual(["/opt/homebrew/bin", "/usr/bin"]);
  expect(commandPath(".:/usr/bin", between(shell), marker)).toBe("/opt/homebrew/bin:/usr/bin:.");
});

it("leaves PATH alone when there is none to add to", () => {
  expect(commandPath(undefined, undefined, marker)).toBeUndefined();
  expect(commandPath("", "", marker)).toBeUndefined();
  expect(commandPath(undefined, between("/opt/homebrew/bin:/usr/bin"), marker)).toBe("/opt/homebrew/bin:/usr/bin");
});

it("asks the person's own shell and merges what it says into the app's PATH", async () => {
  const asked: Array<{ shell: string; script: string; marker: string }> = [];
  const ask = async (shell: string, script: string, mark: string) => {
    asked.push({ shell, script, marker: mark });
    return `Last login: today\n${mark}/opt/homebrew/bin:/Users/me/.nvm/versions/node/v22/bin:/usr/bin${mark}\n`;
  };
  expect(await resolveShellPath({ platform: "darwin", env: { SHELL: "/opt/homebrew/bin/fish", PATH: barePath }, ask }))
    .toBe("/opt/homebrew/bin:/Users/me/.nvm/versions/node/v22/bin:/usr/bin:/bin:/usr/sbin:/sbin");
  await resolveShellPath({ platform: "darwin", env: { PATH: barePath }, ask });
  await resolveShellPath({ platform: "linux", env: { PATH: barePath, SHELL: "fish" }, ask });
  expect(asked.map((call) => call.shell)).toEqual(["/opt/homebrew/bin/fish", "/bin/zsh", "/bin/bash"]);
  for (const call of asked) {
    expect(call.script).toBe(shellPathScript(call.marker));
    expect(call.script).toContain("\"$PATH\"");
    expect(call.script.split(call.marker)).toHaveLength(3);
  }
  expect(new Set(asked.map((call) => call.marker)).size).toBe(3);
});

it("never throws: a shell that fails or takes too long gives the fallback", async () => {
  const fallback = `${barePath}:/opt/homebrew/bin:/usr/local/bin`;
  const env = { SHELL: "/bin/zsh", PATH: barePath };
  expect(await resolveShellPath({ platform: "darwin", env, ask: async () => { throw new Error("spawn failed"); } })).toBe(fallback);
  expect(await resolveShellPath({ platform: "darwin", env, ask: () => { throw new Error("spawn failed"); } })).toBe(fallback);
  expect(await resolveShellPath({ platform: "linux", env, ask: async () => undefined })).toBe(fallback);
  expect(await resolveShellPath({ platform: "linux", env, ask: async () => "garbage" })).toBe(fallback);
});

it("does nothing on Windows", async () => {
  const ask = vi.fn(async () => "unused");
  expect(await resolveShellPath({ platform: "win32", env: { Path: "C:\\Windows\\System32", SHELL: "/bin/bash" }, ask })).toBeUndefined();
  expect(ask).not.toHaveBeenCalled();
});

// The tests below start a real shell. Its home is an empty folder, so no personal startup file runs.
const realShell = "/bin/bash";
const hasRealShell = process.platform !== "win32" && existsSync(realShell);
const home = mkdtempSync(path.join(os.tmpdir(), "cloudless-shell-path-"));
const shellEnv = { PATH: process.env.PATH, HOME: home };
afterAll(() => rmSync(home, { recursive: true, force: true }));

it.skipIf(!hasRealShell)("returns as soon as the closing marker arrives, without waiting for the shell to finish", async () => {
  const output = await askShell(realShell, `printf '%s' 'noise ${between("/one:/two")}'; exec sleep 3`, marker, shellEnv, 2_500);
  expect(output).toBeDefined();
  expect(shellPathEntries(output!, marker)).toEqual(["/one", "/two"]);
});

it.skipIf(!hasRealShell)("returns what the shell printed when it ends without the markers", async () => {
  expect(await askShell(realShell, "printf '%s' 'no markers here'", marker, shellEnv, 4_000)).toContain("no markers here");
});

it.skipIf(!hasRealShell)("gives up on a shell that hangs and stops it", async () => {
  const pidFile = path.join(home, "pid");
  // Long enough for a slow machine to start the shell and write the file before it is stopped.
  expect(await askShell(realShell, `printf '%s' "$$" > '${pidFile}'; exec sleep 30`, marker, shellEnv, 1_500)).toBeUndefined();
  const pid = Number(readFileSync(pidFile, "utf8"));
  expect(Number.isInteger(pid) && pid > 1).toBe(true);
  await vi.waitFor(() => {
    expect(() => process.kill(pid, 0)).toThrow();
  }, { timeout: 2_000 });
});

it.skipIf(!hasRealShell)("stops a shell that is still starting when the app quits first", async () => {
  const pidFile = path.join(home, "quit-pid");
  let appQuits: (() => void) | undefined;
  let forgotten = 0;
  // The time limit is far away: only the app quitting can stop this shell.
  const asked = askShell(realShell, `printf '%s' "$$" > '${pidFile}'; exec sleep 30`, marker, shellEnv, 20_000, (stop) => {
    appQuits = stop;
    return () => { forgotten++; };
  });
  await vi.waitFor(() => {
    expect(readFileSync(pidFile, "utf8")).toMatch(/^\d+$/);
  }, { timeout: 5_000 });
  const pid = Number(readFileSync(pidFile, "utf8"));
  expect(appQuits).toBeTypeOf("function");
  expect(forgotten).toBe(0);
  appQuits!();
  await vi.waitFor(() => {
    expect(() => process.kill(pid, 0)).toThrow();
  }, { timeout: 2_000 });
  expect(await asked).toBe("");
  // Once the shell is gone there is nothing left to stop.
  expect(forgotten).toBeGreaterThan(0);
});

it.skipIf(!hasRealShell)("stops watching for the app to quit once the shell has ended", async () => {
  // Told apart one by one, not counted: an earlier test's shell may still be watched, and stop being watched at any moment.
  const before = process.listeners("exit");
  const added = () => process.listeners("exit").filter((listener) => !before.includes(listener));
  const asked = askShell(realShell, `printf '%s' '${between("/one")}'`, marker, shellEnv, 4_000);
  expect(added()).toHaveLength(1);
  expect(await asked).toContain("/one");
  await vi.waitFor(() => {
    expect(added()).toHaveLength(0);
  }, { timeout: 2_000 });
  expect(await askShell(path.join(home, "no-such-shell"), "true", marker, shellEnv, 1_000)).toBeUndefined();
  expect(added()).toHaveLength(0);
});

it("gives nothing when the shell cannot be started", async () => {
  expect(await askShell(path.join(home, "no-such-shell"), "true", marker, shellEnv, 1_000)).toBeUndefined();
});
