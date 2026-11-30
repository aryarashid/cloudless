import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";

const cwd = fileURLToPath(new URL("..", import.meta.url));
const windows = process.platform === "win32";
const children = new Set();
let stopping = false;
let deadline;

function terminate(child, force = false) {
  if (!child.pid) return;
  if (windows) {
    const args = ["/PID", String(child.pid), "/T", ...(force ? ["/F"] : [])];
    spawn("taskkill.exe", args, { stdio: "ignore", windowsHide: true }).on("error", () => child.kill());
    return;
  }
  try {
    process.kill(-child.pid, force ? "SIGKILL" : "SIGTERM");
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }
}

function stop(exitCode) {
  if (stopping) return;
  stopping = true;
  process.exitCode = exitCode;
  for (const child of children) terminate(child);
  if (children.size) {
    deadline = setTimeout(() => {
      for (const child of children) terminate(child, true);
    }, 5_000);
    deadline.unref();
  }
}

function launch(args, env) {
  const child = spawn(
    windows ? `pnpm ${args.join(" ")}` : "pnpm", windows ? [] : args,
    { cwd, env: { ...process.env, ...env }, stdio: "inherit", detached: !windows, shell: windows },
  );
  children.add(child);
  return child;
}

function start(id, args, env) {
  const child = launch(args, env);
  child.on("error", (error) => {
    console.error(`Could not start ${id}:`, error.message);
    stop(1);
  });
  child.once("close", (code, signal) => {
    if (!stopping) {
      if (code !== 0) console.error(`${id} exited (${signal ?? code}).`);
      // A watcher may leave descendants behind when its package runner exits.
      terminate(child);
    }
    children.delete(child);
    stop(code ?? 1);
    if (!children.size) clearTimeout(deadline);
  });
}

process.on("SIGINT", () => stop(130));
process.on("SIGTERM", () => stop(143));
const shared = launch(["--filter", "@cloudless/shared", "build"], {});
try {
  const [code] = await once(shared, "close");
  children.delete(shared);
  if (!stopping && code === 0) {
    start("server", ["--filter", "@cloudless/server", "dev"], { CLOUDLESS_PORT: "4317" });
    start("web", ["--filter", "@cloudless/web", "dev", "--port", "5173", "--strictPort"], {});
  } else {
    stop(code ?? 1);
  }
} catch (error) {
  children.delete(shared);
  console.error("Could not build @cloudless/shared:", error.message);
  stop(1);
}
