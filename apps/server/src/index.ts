import { PictureImports } from "./models/pictureImports.js";
import { UserModelService } from "./models/userModels.js";
import { once } from "node:events";
import { homedir } from "node:os";
import type { SetupStatus } from "@cloudless/shared";
import type { ISetupOrchestrator } from "./engineTypes.js";
import { ensureCloudlessDirs, resolveCloudlessPaths } from "./paths.js";
import { installProcessGuards } from "./processGuards.js";
import { applyContextWindowSetting, detectAvailableMemoryBytes, detectHardware } from "./hardware/profiler.js";
import { CatalogSyncService } from "./models/catalogSync.js";
import { ModelManager } from "./models/manager.js";
import { createApiServer, createRuntimeScheduler } from "./routes/api.js";
import { stopActiveCommands } from "./runtime/agentTools.js";
import { BrowserPreviewService } from "./runtime/browserPreview.js";
import { ConnectionManager } from "./runtime/connectionRuntime.js";
import { ConnectionStore, connectionSearch } from "./runtime/connections.js";
import { DeviceBridgeService } from "./runtime/deviceBridge.js";
import { FoundWorkflowStore } from "./runtime/foundWorkflows.js";
import { ImageRuntime } from "./runtime/imageRuntime.js";
import { AdaptiveInferenceRouter } from "./runtime/backendRouter.js";
import { SetupOrchestrator } from "./runtime/setupOrchestrator.js";
import { SpeechRuntime } from "./runtime/speechRuntime.js";
import { migrateAppleProfile } from "./storage/appleProfile.js";
import { CloudlessDatabase } from "./storage/database.js";
import { StorageManager } from "./storage/storageManager.js";

const hygieneIntervalMs = 6 * 60 * 60 * 1000;

async function main(): Promise<void> {
  const host = "127.0.0.1";
  const port = Number(process.env.CLOUDLESS_PORT ?? process.env.PORT ?? 4317);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new Error("CLOUDLESS_PORT must be an integer from 0 to 65535.");
  }

  const paths = resolveCloudlessPaths();
  if (process.env.CLOUDLESS_MAC_APP_STORE === "1" && process.env.CLOUDLESS_LEGACY_APPLE_DATA) {
    try {
      await migrateAppleProfile(process.env.CLOUDLESS_LEGACY_APPLE_DATA, paths.dataDir);
    } catch (error) {
      throw new Error("Could not import the earlier Cloudless chats.", { cause: error });
    }
  }
  await ensureCloudlessDirs(paths);
  const hardware = await detectHardware(paths.dataDir);
  const db = new CloudlessDatabase(paths.dbPath);
  // The context window chosen in the advanced model controls, if any, before any model loads.
  applyContextWindowSetting(db.getSettings());
  const savedEnginePreference = db.getSettings().inferenceEngine ?? "auto";
  let syncCatalogModels = () => {};
  const catalogSync = new CatalogSyncService({
    dataDir: paths.dataDir,
    isNetworkAllowed: () => db.getSettings().webAccessEnabled !== false,
    onCatalogChanged: () => syncCatalogModels(),
  });
  await catalogSync.initialize();
  // Models the person added join the catalog before the manager scans the models folder and before
  // the first cleanup, so their files are never mistaken for leftovers.
  await UserModelService.loadIntoCatalog(paths.dataDir);
  const modelManager = new ModelManager(paths, hardware, () => db.getSettings().storageBudgetGB ?? 0);
  const runtime = new AdaptiveInferenceRouter(paths, hardware, {
    preference: savedEnginePreference,
    hasVisionModel: () => modelManager.getInstalledModels().some((model) => Boolean(model.definition.mmproj)),
    isNetworkAllowed: () => db.getSettings().webAccessEnabled !== false,
  });
  const networkAllowed = () => db.getSettings().webAccessEnabled !== false;
  const imageRuntime = new ImageRuntime(paths, hardware, { llamaRuntime: runtime, networkAllowed });
  const speechRuntime = new SpeechRuntime(paths, hardware);
  let boundPort = port;
  const browserPreview = new BrowserPreviewService({
    imagesDir: paths.imagesDir,
    serverOriginFn: () => `http://${host}:${boundPort}`,
    imageRuntime,
  });
  const deviceBridge = new DeviceBridgeService({ imagesDir: paths.imagesDir });
  const storageManager = new class extends StorageManager {
    override ensureSpaceForDownload(
      requiredBytes: number, options?: Parameters<StorageManager["ensureSpaceForDownload"]>[1],
    ) {
      return super.ensureSpaceForDownload(requiredBytes, {
        // Unknown (a damaged message) leaves every picture in place rather than failing the download.
        referencedImageIds: db.listReferencedImageIds() ?? undefined, ...options,
      });
    }
  }(paths, hardware, {
    modelManager, imageRuntime, checkpointWal: () => db.checkpointWal(),
    getSettings: () => {
      const { storageBudgetGB: budgetGB, autoCleanupEnabled } = db.getSettings();
      return { budgetGB, autoCleanupEnabled };
    },
  });
  imageRuntime.setStorageManager(storageManager);
  const pictureImports = new PictureImports(paths, hardware.totalMemoryGB, imageRuntime,
    networkAllowed, storageManager);
  await pictureImports.restore();
  // A saved choice that no longer fits this computer falls back to the automatic pick.
  imageRuntime.setChosenModel(db.getSettings().imageModelId ?? null);
  runtime.mlx.setStorageManager?.(storageManager);
  modelManager.setUsageSource(storageManager);
  modelManager.setStorageManager(storageManager);
  modelManager.setCatalogRefresher(() => catalogSync.refresh());
  let server: ReturnType<typeof createApiServer> | undefined;
  let connectionManager: ConnectionManager | undefined;
  let setup: ISetupOrchestrator | undefined;
  const userModels = new UserModelService({
    dataDir: paths.dataDir,
    modelsDir: paths.modelsDir,
    hardware,
    manager: modelManager,
    pictureImports,
    storageManager,
    isNetworkAllowed: () => db.getSettings().webAccessEnabled !== false,
  });
  syncCatalogModels = () => {
    void modelManager.syncCatalog().then(() => setup?.refresh()).catch(() => undefined);
  };
  let hygieneTimer: NodeJS.Timeout | undefined;
  let hygiene: Promise<void> | undefined;
  let stopping = false;

  function runHygiene(): void {
    if (stopping || !server || hygiene) return;
    hygiene = server.runStorageHygiene()
      .then(() => {}, () => { if (!stopping) console.error("Cloudless storage cleanup failed."); })
      .finally(() => { hygiene = undefined; });
  }

  async function shutdown(exitCode = 0): Promise<void> {
    if (stopping) return;
    stopping = true;
    clearInterval(hygieneTimer);
    catalogSync.stop();
    // Keep this deadline inside the desktop parent's hard-kill window.
    const deadline = setTimeout(() => process.exit(exitCode || 1), 5_500);
    const listenerClosed = new Promise<void>((resolve) => {
      if (server?.listening) server.close(() => resolve());
      else resolve();
    });
    const forceClose = setTimeout(() => server?.closeAllConnections(), 2_500);
    forceClose.unref();
    try {
      const requestsClosed = server?.closeAll();
      setup?.pauseBackgroundDownloads?.();
      for (const model of modelManager.getModels()) {
        if (model.status === "downloading" || model.status === "queued" || model.status === "verifying") {
          modelManager.pauseDownload?.(model.definition.id);
        }
      }
      await Promise.allSettled([
        requestsClosed, browserPreview.close(), runtime.stop(), imageRuntime.stop(), listenerClosed, hygiene,
        // No workspace command (or anything it started) may outlive Cloudless.
        stopActiveCommands(),
        // Nor may a connection: every program one started goes with the app.
        connectionManager?.stopAll(),
        // Nor may an engine probe (`--help`, the MLX check) that startup did not wait for.
        runtime.stopProbes(),
      ]);
      // A model startup may already have passed its first async boundary.
      await Promise.all([runtime.stop(), imageRuntime.stop(), storageManager.stop()]);
    } catch (error) {
      console.error("Cloudless shutdown failed:", error);
      exitCode = 1;
    }
    try {
      db.close();
    } catch (error) {
      console.error("Cloudless database could not close:", error);
      exitCode = 1;
    }
    clearTimeout(forceClose);
    clearTimeout(deadline);
    // Stop remaining downloads without discarding their resumable partial files.
    process.exit(exitCode);
  }

  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
  if (process.env.CLOUDLESS_PARENT_PIPE === "1") {
    process.stdin.once("end", () => void shutdown());
    process.stdin.once("error", () => void shutdown());
    process.stdin.resume();
  }

  try {
    await Promise.all([modelManager.initialize(), storageManager.initialize(), imageRuntime.initialize()]);
    if (stopping) return;
    const initialSettings = db.getSettings();
    if (initialSettings.defaultModelId && !modelManager.getModel(initialSettings.defaultModelId)) {
      db.updateSettings({ defaultModelId: null });
    }
    const hadInstalledModels = modelManager.getInstalledModels().length > 0;
    // A later launch can accept chats without rerunning the downloads or warming a model.
    // One model queue for setup warm-up and every API request that loads or uses a model.
    const runtimeScheduler = createRuntimeScheduler({
      totalBytes: hardware.totalMemoryBytes,
      availableBytes: () => detectAvailableMemoryBytes(hardware.totalMemoryBytes),
      activeModel: () => stopping ? null : runtime.getActiveModelId(),
      release: () => runtime.stop(),
    });
    setup = new class extends SetupOrchestrator {
      override getStatus(): SetupStatus {
        const status = super.getStatus();
        const readyForChat = status.runtimeReady && modelManager.getInstalledModels().length > 0;
        // Resuming setup with a usable model is background work, not onboarding.
        if (readyForChat && hadInstalledModels && status.phase === "detecting") {
          return { ...status, phase: "ready", readyForChat, headline: "Ready", detail: "Everything runs privately on this computer." };
        }
        if ((status.phase !== "idle" && status.phase !== "ready") || readyForChat === status.readyForChat) return status;
        return readyForChat
          ? { ...status, phase: "ready", readyForChat, headline: "Ready", detail: "Everything runs privately on this computer." }
          : { ...status, phase: "idle", readyForChat, headline: "Download a model to start", detail: "" };
      }
    }(hardware, modelManager, runtime, () => {
      if (!stopping) db.updateSettings({ autoSetupCompleted: true, additionalModelsRequested: false });
    }, () => new Set(db.getSettings().dismissedModelIds ?? []), runtimeScheduler, {
      requested: initialSettings.additionalModelsRequested === true && !initialSettings.autoSetupCompleted,
      save: (requested) => {
        if (!stopping) db.updateSettings({ additionalModelsRequested: requested, autoSetupCompleted: false });
      },
    });
    // Pausing background downloads also holds back a bigger speech model.
    const setupForSpeech = setup;
    speechRuntime.setDownloadsPaused(() => setupForSpeech.getStatus().backgroundDownloadsPaused === true);
    await setup.refresh();
    if (stopping) return;

    // The workflows other AI apps keep on this computer. Only the desktop app's own session looks for
    // them, and only while the switch in Settings is on.
    const foundWorkflows = new FoundWorkflowStore({
      enabled: () => Boolean(process.env.CLOUDLESS_API_TOKEN) && db.getSettings().foundWorkflowsEnabled !== false,
      folders: () => db.getSettings().workflowFolders ?? [],
    });
    // The connections other AI apps set up on this computer (they call them MCP servers). As with
    // found workflows, only the desktop app's own session looks for them, and only while the switch
    // in Settings is on. Where it looks, and what CLOUDLESS_CONNECTIONS_HOME changes: see `connectionSearch`.
    const connections = new ConnectionStore({
      ...connectionSearch(process.env, homedir()),
      enabled: () => Boolean(process.env.CLOUDLESS_API_TOKEN) && db.getSettings().connectionsEnabled !== false,
    });
    connectionManager = new ConnectionManager();
    server = createApiServer({
      db, hardware, modelManager, runtime, setup, paths, imageRuntime, storageManager, catalogSync,
      browserPreview, deviceBridge, speechRuntime, runtimeScheduler, foundWorkflows, connections, connectionManager, userModels,
      webDistDir: process.env.CLOUDLESS_WEB_DIST,
    });
    server.listen(port, host);
    try {
      await once(server, "listening");
    } catch (error) {
      // The desktop app asks for a fixed port so its saved drafts and layout survive a restart.
      // If another program holds that port, take any free one instead of failing to start.
      const busy = (error as NodeJS.ErrnoException).code === "EADDRINUSE";
      if (!busy || port === 0 || process.env.CLOUDLESS_PORT_FALLBACK !== "1" || stopping) throw error;
      // Standard output: this is not a failure, and the desktop app shows the end of the error output when one happens.
      console.log(`Cloudless port ${port} is in use. Using another port.`);
      server.listen(0, host);
      await once(server, "listening");
    }
    if (stopping) return;
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Cloudless has no HTTP address.");
    boundPort = address.port;

    server.on("error", (error) => {
      console.error("Cloudless HTTP server failed:", error.message);
      void shutdown(1);
    });
    console.log(`CLOUDLESS_SERVER_READY:http://${host}:${address.port}`);
    // The first look runs in the background, so the first message does not wait for it.
    foundWorkflows.start();
    connections.start();

    runHygiene();
    hygieneTimer = setInterval(runHygiene, hygieneIntervalMs);
    hygieneTimer.unref();

    if (process.env.CLOUDLESS_DISABLE_AUTO_SETUP !== "1" &&
      (!initialSettings.autoSetupCompleted || !hadInstalledModels)) {
      void setup.startAutoSetup().catch((error: unknown) => console.error("Cloudless setup failed:", error));
    }
    if (
      process.env.CLOUDLESS_DISABLE_AUTO_SETUP !== "1" &&
      initialSettings.webAccessEnabled !== false &&
      savedEnginePreference !== "llama"
    ) {
      void runtime.autoOptimizeMlx().catch(() => undefined);
    }
    if (process.env.CLOUDLESS_DISABLE_AUTO_SETUP !== "1") {
      catalogSync.startBackgroundSync();
    }
  } catch (error) {
    if (stopping) return;
    clearInterval(hygieneTimer);
    catalogSync.stop();
    await Promise.allSettled([browserPreview.close(), runtime.stop(), runtime.stopProbes(), imageRuntime.stop(), hygiene]);
    await storageManager.stop();
    db.close();
    if (server?.listening) server.close();
    process.stdin.pause();
    throw error;
  }
}

installProcessGuards();
void main().catch((error: unknown) => {
  console.error("Cloudless could not start:", error);
  process.exitCode = 1;
});
