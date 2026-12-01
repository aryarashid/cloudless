import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";

/**
 * An app opened from Finder or the Dock gets a bare PATH (/usr/bin:/bin:/usr/sbin:/sbin), so
 * commands run in a project cannot find node, npm, pnpm, cargo or go. This asks the person's own
 * shell for the PATH they have in a terminal. macOS and Linux only.
 */

/** Where Homebrew and hand-installed tools live. Added when the shell cannot be asked. */
const usualToolFolders = ["/opt/homebrew/bin", "/usr/local/bin"];

/** Startup files can print a lot. Only the end can hold the markers. */
const outputLimit = 200_000;

/** Prints the PATH between two markers, so it can be told apart from what startup files print. */
export function shellPathScript(marker: string): string {
  return `printf '%s' '${marker}'; printf '%s' "$PATH"; printf '%s' '${marker}'`;
}

/** The text between the last two markers, or nothing when there are not two. */
function betweenMarkers(output: string, marker: string): string | undefined {
  const end = output.lastIndexOf(marker);
  const start = end >= marker.length ? output.lastIndexOf(marker, end - marker.length) : -1;
  return start < 0 ? undefined : output.slice(start + marker.length, end);
}

/**
 * The folders the shell reported. Only full paths count: an empty or relative entry means "the
 * folder the command runs in", which would let a linked project stand in for a system program.
 */
export function shellPathEntries(output: string, marker: string): string[] {
  const value = betweenMarkers(output, marker);
  if (value === undefined || /[\n\r\0]/.test(value)) return [];
  return value.split(":").filter((entry) => entry.startsWith("/"));
}

/**
 * The PATH for commands. The shell's folders come first, in its order, then any folder the app
 * already had that the shell did not list. Without a usable answer from the shell it is the app's
 * own PATH plus the usual tool folders. Nothing is returned when there is no PATH to add to.
 */
export function commandPath(current: string | undefined, output: string | undefined, marker: string): string | undefined {
  const own = current ? current.split(":") : [];
  const found = output === undefined ? [] : shellPathEntries(output, marker);
  const entries = found.length ? [...found, ...own] : own.length ? [...own, ...usualToolFolders] : [];
  return entries.length ? [...new Set(entries)].join(":") : undefined;
}

/** Calls `stop` when the app's own process ends. Returns a function that undoes it. Replaced in tests. */
export type OnAppExit = (stop: () => void) => () => void;

const onProcessExit: OnAppExit = (stop) => {
  process.once("exit", stop);
  return () => { process.removeListener("exit", stop); };
};

/**
 * Runs the shell as a login, interactive shell so it reads the same startup files as a terminal,
 * and returns what it printed. Returns nothing when it cannot start or takes too long. Never rejects.
 */
export function askShell(
  shell: string, script: string, marker: string, env: NodeJS.ProcessEnv, timeoutMs = 3_000,
  onAppExit: OnAppExit = onProcessExit,
): Promise<string | undefined> {
  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      // Its own session, so an interactive shell cannot take over the terminal the app was started from.
      child = spawn(shell, ["-ilc", script], { env, stdio: ["ignore", "pipe", "ignore"], detached: true });
    } catch {
      resolve(undefined);
      return;
    }
    let output = "";
    let settled = false;
    let exited = false;
    const finish = (result: string | undefined) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    // Stops the shell and whatever shares its group. zsh and bash both keep a command from a
    // startup file in the shell's group, so one that hangs stops too. Only a command that has
    // moved to a group or session of its own, such as a daemon, is left to end by itself.
    const stopShell = () => {
      if (exited) return;
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    };
    // The time limit ends with the app. Without this, a shell that hangs would outlive an app that quits first.
    const forgetAppExit = onAppExit(stopShell);
    child.on("error", () => {
      exited = true;
      forgetAppExit();
      finish(undefined);
    });
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      if (settled) return;
      output = (output + chunk).slice(-outputLimit);
      // Do not wait for the shell to end: a startup file may leave something running.
      if (betweenMarkers(output, marker) !== undefined) finish(output);
    });
    child.once("close", () => finish(output));
    child.once("exit", () => {
      exited = true;
      forgetAppExit();
      // The last output can arrive just after the exit. Something left running may keep it open for good.
      setTimeout(() => finish(output), 250);
    });
    setTimeout(() => {
      finish(undefined);
      forgetAppExit();
      stopShell();
    }, timeoutMs);
  });
}

export interface ShellPathOptions {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  /** Runs the shell and returns what it printed. Replaced in tests. */
  ask?: (shell: string, script: string, marker: string) => Promise<string | undefined> | string | undefined;
}

/**
 * The PATH the bundled server should run commands with, or nothing when PATH should be left as
 * it is (always on Windows). Never throws.
 */
export async function resolveShellPath({ platform, env, ask }: ShellPathOptions): Promise<string | undefined> {
  if (platform !== "darwin" && platform !== "linux") return undefined;
  const marker = `CLOUDLESS_PATH_${randomBytes(8).toString("hex")}_END`;
  const shell = env.SHELL?.startsWith("/") ? env.SHELL : platform === "darwin" ? "/bin/zsh" : "/bin/bash";
  let output: string | undefined;
  try {
    output = ask
      ? await ask(shell, shellPathScript(marker), marker)
      // These keep Oh My Zsh from stopping to ask about an update or starting tmux.
      : await askShell(shell, shellPathScript(marker), marker, {
        ...env, DISABLE_AUTO_UPDATE: "true", ZSH_TMUX_AUTOSTARTED: "true", ZSH_TMUX_AUTOSTART: "false",
      });
  } catch {
    output = undefined;
  }
  return commandPath(env.PATH, typeof output === "string" ? output : undefined, marker);
}
