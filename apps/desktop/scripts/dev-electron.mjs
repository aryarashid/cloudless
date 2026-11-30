import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import electron from "electron";

await import("../esbuild.config.mjs");

const cwd = fileURLToPath(new URL("..", import.meta.url));
const env = { ...process.env, CLOUDLESS_DEV_URL: process.env.CLOUDLESS_DEV_URL ?? "http://localhost:5173" };
delete env.ELECTRON_RUN_AS_NODE;
const child = spawn(electron, [cwd], { cwd, env, stdio: "inherit" });
child.on("error", (error) => {
  console.error("Could not start Electron:", error.message);
  process.exitCode = 1;
});
child.once("exit", (code, signal) => {
  process.exitCode = code ?? (signal === "SIGINT" ? 130 : 1);
});
process.on("SIGINT", () => child.kill("SIGINT"));
process.on("SIGTERM", () => child.kill("SIGTERM"));
