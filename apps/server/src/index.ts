import { once } from "node:events";
import type { SetupStatus } from "@cloudless/shared";
import { ensureCloudlessDirs, resolveCloudlessPaths } from "./paths.js";
import { detectHardware } from "./hardware/profiler.js";
import { ModelManager } from "./models/manager.js";
import { createApiServer } from "./routes/api.js";
import { LlamaRuntime } from "./runtime/llamaRuntime.js";
import { SetupOrchestrator } from "./runtime/setupOrchestrator.js";
import { CloudlessDatabase } from "./storage/database.js";

async function main(): Promise<void> {
  const host = "127.0.0.1";
  const port = Number(process.env.CLOUDLESS_PORT ?? process.env.PORT ?? 4317);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new Error("CLOUDLESS_PORT must be an integer from 0 to 65535.");
  }

  const paths = resolveCloudlessPaths();
  await ensureCloudlessDirs(paths);
  const hardware = await detectHardware(paths.dataDir);
  const db = new CloudlessDatabase(paths.dbPath);
  const modelManager = new ModelManager(paths, hardware);
  const runtime = new LlamaRuntime(paths, hardware);
  let server: ReturnType<typeof createApiServer> | undefined;
  let stopping = false;

  async function shutdown(): Promise<void> {
    if (stopping) return;
    stopping = true;
    const listenerClosed = new Promise<void>((resolve) => {
      if (server?.listening) server.close(() => resolve());
      else resolve();
    });
    const forceClose = setTimeout(() => server?.closeAllConnections(), 3_000);
    forceClose.unref();
    try {
      await Promise.allSettled([server?.closeAll(), runtime.stop(), listenerClosed]);
      await runtime.stop();
    } finally {
      clearTimeout(forceClose);
      db.close();
      // Stop background downloads without discarding their resumable partial files.
      process.exit(0);
    }
  }

  try {
    await modelManager.initialize();
    const initialSettings = db.getSettings();
    // A later launch can accept chats without rerunning the downloads or warming a model.
    const setup = new class extends SetupOrchestrator {
      override getStatus(): SetupStatus {
        const status = super.getStatus();
        if (status.phase !== "idle" && status.phase !== "ready") return status;
        const readyForChat = status.runtimeReady && modelManager.getInstalledModels().length > 0;
        if (readyForChat === status.readyForChat) return status;
        return readyForChat
          ? { ...status, phase: "ready", readyForChat, headline: "Ready", detail: "Everything runs privately on this computer." }
          : { ...status, phase: "idle", readyForChat, headline: "Download a model to start", detail: "" };
      }
    }(hardware, modelManager, runtime, () => {
      if (!stopping) db.updateSettings({ autoSetupCompleted: true });
    });
    await setup.refresh();

    server = createApiServer({
      db, hardware, modelManager, runtime, setup, paths,
      webDistDir: process.env.CLOUDLESS_WEB_DIST,
    });
    server.listen(port, host);
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Cloudless has no HTTP address.");

    process.on("SIGINT", () => void shutdown());
    process.on("SIGTERM", () => void shutdown());
    if (process.env.CLOUDLESS_PARENT_PIPE === "1") {
      process.stdin.once("end", () => void shutdown());
      process.stdin.once("error", () => void shutdown());
      process.stdin.resume();
    }
    server.on("error", (error) => {
      console.error("Cloudless HTTP server failed:", error.message);
      void shutdown();
    });
    console.log(`CLOUDLESS_SERVER_READY:http://${host}:${address.port}`);

    if (process.env.CLOUDLESS_DISABLE_AUTO_SETUP !== "1" &&
      (!initialSettings.autoSetupCompleted || modelManager.getInstalledModels().length === 0)) {
      void setup.startAutoSetup().catch((error: unknown) => console.error("Cloudless setup failed:", error));
    }
  } catch (error) {
    await runtime.stop().catch(() => {});
    db.close();
    if (server?.listening) server.close();
    throw error;
  }
}

void main().catch((error: unknown) => {
  console.error("Cloudless could not start:", error);
  process.exitCode = 1;
});
