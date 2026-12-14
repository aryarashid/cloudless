import { execFile, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { realpath } from "node:fs/promises";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { StoreBookmarks } from "./storeBookmarks";
import { createInterface } from "node:readline";
import { app, autoUpdater as nativeUpdater, BrowserWindow, dialog, ipcMain, Menu, nativeTheme, powerSaveBlocker, screen, shell, systemPreferences } from "electron";
import type { IpcMainInvokeEvent, MenuItemConstructorOptions, Rectangle } from "electron";
import { autoUpdater } from "electron-updater";
import type { DesktopMenuAction, ThemePreference, UpdateState } from "@cloudless/shared";
import { databaseRecoveryNotice } from "./databaseNotice";
import { createExternalLinks, isAppAddress } from "./externalLinks";
import { folderDialogOptions } from "./folderDialog";
import { createKeepAwake } from "./keepAwake";
import { startPreviewBridge } from "./previewBridge";
import { createRendererCrashPolicy, rendererCrashDialog, type RenderProcessGoneDetails } from "./rendererRecovery";
import { createOutputTail, describeServerExit } from "./serverFailure";
import { serverPortEnv } from "./serverPort";
import { resolveShellPath } from "./shellPath";

// Keeps the computer from sleeping while a reply works. The screen may still turn off.
const keepAwake = createKeepAwake({
  start: () => powerSaveBlocker.start("prevent-app-suspension"),
  stop: (id) => powerSaveBlocker.stop(id),
  isStarted: (id) => powerSaveBlocker.isStarted(id),
});

// Opens web and email links for the window. In a chat that has used a workflow found on this computer it asks first.
const externalLinks = createExternalLinks({
  ask: async (question) => {
    if (!window || window.isDestroyed()) throw new Error("There is no window to ask in.");
    return (await dialog.showMessageBox(window, question)).response;
  },
  open: (href) => shell.openExternal(href),
});

let previewBridge: ReturnType<typeof startPreviewBridge> | undefined;
const rendererCrashes = createRendererCrashPolicy();
let rendererCrashDialogOpen = false;
let closePreviewWindow: (() => void) | undefined;

const isMac = process.platform === "darwin";
const devUrl = !app.isPackaged ? process.env.CLOUDLESS_DEV_URL : undefined;
const appName = "Cloudless";
const apiToken = devUrl ? (process.env.CLOUDLESS_API_TOKEN || undefined) : randomBytes(32).toString("hex");
let sessionHooksInstalled = false;

let window: BrowserWindow | undefined;
let opening: Promise<BrowserWindow> | undefined;
let serverChild: ChildProcess | Worker | undefined;
let bookmarks: StoreBookmarks | undefined;
let skipLegacyImport = false;
let serverUrl: string | undefined;
let rendererUrl: string | undefined;
let shutdown: Promise<void> | undefined;
let mayQuit = false;
let updateState: UpdateState = { status: "idle" };
let updateCheck: Promise<UpdateState> | undefined;
let interactiveCheck = false;
let manualUpdate = false;
let installing = false;
const macStorePage = "https://apps.apple.com/app/id6840865350?platform=mac";
const releasePage = "https://github.com/aryarashid/cloudless/releases";

function publishUpdate(state: UpdateState): UpdateState {
  updateState = state;
  if (window && !window.isDestroyed() && !window.webContents.isDestroyed()) {
    window.webContents.send("cloudless:update-state", state);
  }
  return state;
}

function hasMacUpdateSignature(): Promise<boolean> {
  return new Promise((resolve) => {
    execFile("/usr/bin/codesign", ["-dv", "--verbose=2", process.execPath], { timeout: 3_000 },
      (error, _stdout, stderr) => resolve(!error && /^Authority=Developer ID Application:/m.test(stderr)));
  });
}

async function checkGitHubRelease(): Promise<UpdateState> {
  const response = await fetch("https://api.github.com/repos/aryarashid/cloudless/releases/latest", {
    headers: {
      Accept: "application/vnd.github+json",
      "User-Agent": `Cloudless/${app.getVersion()}`,
    },
    signal: AbortSignal.timeout(10_000),
    redirect: "error",
  });
  if (!response.ok) throw new Error(`GitHub returned HTTP ${response.status}.`);
  const { tag_name: tag, assets } = await response.json() as {
    tag_name?: unknown;
    assets?: Array<{ name?: unknown }>;
  };
  if (typeof tag !== "string") throw new Error("GitHub did not return a release version.");
  if (autoUpdater.currentVersion.compare(tag) >= 0) return { status: "up-to-date", version: app.getVersion() };
  const version = tag.replace(/^v/, "");
  const [platform, extension] = isMac ? ["mac", "dmg"] :
    process.platform === "win32" ? ["win", "exe"] : ["linux", "AppImage"];
  const arch = process.platform === "linux" && process.arch === "x64" ? "x86_64" : process.arch;
  const installer = `Cloudless-${version}-${platform}-${arch}.${extension}`;
  const hasInstaller = Array.isArray(assets) && assets.some((asset) => asset?.name === installer);
  const tagPath = encodeURIComponent(tag);
  manualUpdate = true;
  return {
    status: "available",
    version,
    releaseUrl: hasInstaller
      ? `${releasePage}/download/${tagPath}/${encodeURIComponent(installer)}`
      : `${releasePage}/tag/${tagPath}`,
    message: "Download the update from GitHub Releases.",
  };
}

function checkForUpdates(quiet = false): Promise<UpdateState> {
  if (process.mas) {
    if (!quiet) void shell.openExternal(macStorePage);
    return Promise.resolve(updateState);
  }
  if (updateState.status === "downloading" || updateState.status === "ready" || installing) return Promise.resolve(updateState);
  if (!quiet) {
    interactiveCheck = true;
    if (updateState.status !== "checking") publishUpdate({ status: "checking" });
  }
  if (updateCheck) return updateCheck;
  updateCheck = (async () => {
    manualUpdate = false;
    let state: UpdateState;
    try {
      if (!app.isPackaged) {
        state = { status: "up-to-date", version: app.getVersion(), message: "Updates are only available in packaged builds." };
      } else {
        let result: Awaited<ReturnType<typeof autoUpdater.checkForUpdates>> = null;
        if (!isMac || await hasMacUpdateSignature()) {
          try {
            result = await autoUpdater.checkForUpdates();
          } catch {
            // Missing update metadata or a signature problem should not hide releases.
          }
        }
        state = result
          ? result.isUpdateAvailable
            ? { status: "available", version: result.updateInfo.version, releaseUrl: releasePage }
            : { status: "up-to-date", version: app.getVersion() }
          : await checkGitHubRelease();
      }
    } catch {
      state = { status: "error", message: "Could not check for updates. Try again later.", releaseUrl: releasePage };
    }
    return interactiveCheck || state.status === "available" ? publishUpdate(state) : state;
  })().finally(() => {
    updateCheck = undefined;
    interactiveCheck = false;
  });
  return updateCheck;
}

function offerManualUpdate(): void {
  manualUpdate = true;
  installing = false;
  publishUpdate({
    status: "available", version: updateState.version,
    releaseUrl: updateState.releaseUrl ?? releasePage,
    message: "The automatic update couldn't finish. Download the update from GitHub Releases.",
  });
}

let recoveringInstall: Promise<void> | undefined;

function recoverAfterInstallFailure(): Promise<void> {
  recoveringInstall ??= (async () => {
    mayQuit = false;
    shutdown = undefined;
    try {
      if (!devUrl && (!serverChild || (!(serverChild instanceof Worker) && (serverChild.exitCode !== null || serverChild.signalCode !== null)))) {
        const nextUrl = await loadBundledServer();
        serverUrl = nextUrl;
        rendererUrl = nextUrl;
        if (window && !window.isDestroyed()) {
          await window.loadURL(rendererUrl);
        }
      }
      offerManualUpdate();
    } catch (error) {
      await fatal(error);
    } finally {
      recoveringInstall = undefined;
    }
  })();
  return recoveringInstall;
}

async function installUpdate(): Promise<void> {
  if (process.mas || !app.isPackaged || installing || updateCheck || shutdown || recoveringInstall) return;
  if (updateState.status === "available") {
    if (manualUpdate) {
      await shell.openExternal(updateState.releaseUrl ?? releasePage);
      return;
    }
    const { version, releaseUrl } = updateState;
    publishUpdate({ status: "downloading", version, releaseUrl, progress: 0 });
    try {
      await autoUpdater.downloadUpdate();
      publishUpdate({ status: "ready", version, releaseUrl, progress: 100 });
    } catch {
      offerManualUpdate();
    }
  } else if (updateState.status === "ready") {
    installing = true;
    try {
      mayQuit = true;
      await (shutdown ??= stopServer());
      autoUpdater.quitAndInstall();
    } catch {
      await recoverAfterInstallFailure();
    }
  }
}

function configureUpdater(): void {
  if (process.mas) return;
  if (!app.isPackaged) return;
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = false;
  autoUpdater.on("download-progress", ({ percent }) => {
    if (updateState.status === "downloading") publishUpdate({ ...updateState, progress: percent });
  });
  autoUpdater.on("error", () => {
    if (installing) void recoverAfterInstallFailure();
  });
  if (isMac) {
    nativeUpdater.on("before-quit-for-update", () => {
      // Squirrel owns this quit. Close the engine's input without reissuing app.quit().
      mayQuit = true;
      shutdown ??= stopServer();
    });
  }
}

function setMenu(): void {
  const command = (label: string, accelerator: string | undefined, action: DesktopMenuAction): MenuItemConstructorOptions => ({
    label, accelerator,
    click: () => {
      if (shutdown) return;
      void showWindow().then((target) => {
        if (shutdown || target.isDestroyed()) return;
        target.webContents.send("cloudless:menu-action", action);
        if (action === "check-updates") void checkForUpdates();
      }).catch(fatal);
    },
  });
  const settings = command("Settings…", "CmdOrCtrl+,", "open-settings");
  const updates = command("Check for Updates…", undefined, "check-updates");
  const menu: MenuItemConstructorOptions[] = [];
  if (isMac) {
    menu.push({
      label: appName,
      submenu: [
        { role: "about" }, updates, { type: "separator" }, settings, { type: "separator" }, { role: "services" },
        { type: "separator" }, { role: "hide" }, { role: "hideOthers" },
        { role: "unhide" }, { type: "separator" }, { role: "quit" },
      ],
    });
  }
  menu.push({
    label: "File",
    submenu: [
      command("New Chat", "CmdOrCtrl+N", "new-chat"),
      command("Export Chat…", "CmdOrCtrl+Shift+E", "export-chat"),
      { type: "separator" },
      ...(!isMac ? [settings, { type: "separator" as const }] : []),
      { role: isMac ? "close" : "quit" },
    ],
  }, {
    label: "Edit",
    submenu: [
      { role: "undo" }, { role: "redo" }, { type: "separator" },
      { role: "cut" }, { role: "copy" }, { role: "paste" },
      ...(isMac ? [{ role: "pasteAndMatchStyle" as const }] : []),
      { role: "delete" }, { role: "selectAll" },
    ],
  }, {
    label: "View",
    submenu: [
      command("Toggle Sidebar", "CmdOrCtrl+B", "toggle-sidebar"),
      { type: "separator" },
      ...(devUrl ? [{ role: "reload" as const }, { role: "toggleDevTools" as const }, { type: "separator" as const }] : []),
      { role: "resetZoom" }, { role: "zoomIn" }, { role: "zoomOut" },
      { type: "separator" }, { role: "togglefullscreen" },
    ],
  }, {
    label: "Window",
    submenu: isMac
      ? [{ role: "minimize" }, { role: "zoom" }, { type: "separator" }, { role: "front" }]
      : [{ role: "minimize" }, { role: "close" }],
  });
  if (!isMac) menu.push({ label: "Help", submenu: [updates] });
  Menu.setApplicationMenu(Menu.buildFromTemplate(menu));
}

interface SavedWindowState {
  bounds: Partial<Rectangle>;
  maximized: boolean;
}

const windowStatePath = () => path.join(app.getPath("userData"), "window-state.json");

function loadWindowState(): SavedWindowState {
  const defaults: SavedWindowState = { bounds: { width: 1200, height: 800 }, maximized: false };
  try {
    const raw = JSON.parse(readFileSync(windowStatePath(), "utf8")) as Partial<Rectangle> & { maximized?: unknown };
    if (![raw.x, raw.y, raw.width, raw.height].every(Number.isSafeInteger) ||
      (raw.width as number) < 520 || (raw.height as number) < 500) {
      return defaults;
    }
    const bounds = { x: raw.x as number, y: raw.y as number, width: raw.width as number, height: raw.height as number };
    const { workArea } = screen.getDisplayMatching(bounds);
    const width = Math.min(bounds.width, workArea.width);
    const height = Math.min(bounds.height, workArea.height);
    const x = Math.min(Math.max(bounds.x, workArea.x), workArea.x + workArea.width - width);
    const y = Math.min(Math.max(bounds.y, workArea.y), workArea.y + workArea.height - height);
    return { bounds: { x, y, width, height }, maximized: raw.maximized === true };
  } catch {
    return defaults;
  }
}

function saveBounds(target: BrowserWindow): void {
  const file = windowStatePath();
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    const payload = { ...target.getNormalBounds(), maximized: target.isMaximized() };
    writeFileSync(`${file}.tmp`, JSON.stringify(payload));
    renameSync(`${file}.tmp`, file);
  } catch (error) {
    console.warn("Could not save Cloudless window bounds:", error);
  }
}

let commandPath: Promise<string | undefined> | undefined;

// An app opened from Finder or the Dock gets a bare PATH, so commands run in a project could not
// find node, npm, cargo and the like. This asks the person's shell for their terminal PATH, once.
function shellPath(): Promise<string | undefined> {
  return commandPath ??= resolveShellPath({ platform: process.platform, env: process.env });
}

async function loadBundledServer(): Promise<string> {
  const [preview, terminalPath] = await Promise.all([previewBridge ??= startPreviewBridge(), process.mas ? undefined : shellPath()]);
  if (shutdown || mayQuit) throw new Error("Cloudless is shutting down.");
  closePreviewWindow = preview.closeWindow;
  const serverModule = app.isPackaged
    ? path.join(process.resourcesPath, "server.mjs")
    : path.join(app.getAppPath(), "../server/dist/server.mjs");
  const webDist = app.isPackaged
    ? path.join(process.resourcesPath, "web")
    : path.join(app.getAppPath(), "../web/dist");
  const resources = app.isPackaged ? process.resourcesPath : path.join(app.getAppPath(), "resources");
  const bundledRuntime = path.join(
    resources, "runtime",
    process.arch,
    process.platform === "win32" ? "llama-server.exe" : "llama-server",
  );
  // The voice dictation engine, built for every desktop by scripts/build-voice-engine.mjs.
  const bundledVoice = path.join(
    resources, "voice", process.arch, process.platform === "win32" ? "whisper-cli.exe" : "whisper-cli",
  );
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    // Set on the server itself, not on each command: it also checks this PATH before running a command unasked.
    ...(terminalPath ? { PATH: terminalPath } : {}),
    ELECTRON_RUN_AS_NODE: "1",
    ...serverPortEnv(),
    CLOUDLESS_PARENT_PIPE: "1",
    CLOUDLESS_PREVIEW_BRIDGE_URL: preview.url,
    CLOUDLESS_PREVIEW_BRIDGE_TOKEN: preview.token,
    CLOUDLESS_WEB_DIST: webDist,
    CLOUDLESS_APP_VERSION: app.getVersion(),
    // Tells the server it runs in a packaged app, so it ignores development-only settings.
    ...(app.isPackaged ? { CLOUDLESS_PACKAGED: "1" } : {}),
    ...(apiToken ? { CLOUDLESS_API_TOKEN: apiToken } : {}),
  };
  if (process.mas) {
    const helpers = path.join(process.resourcesPath, "..", "Helpers");
    const engine = (name: string, executable: string) => path.join(helpers, name + "-" + process.arch + ".app", "Contents", "MacOS", executable);
    env.CLOUDLESS_MAC_APP_STORE = "1";
    env.CLOUDLESS_DATA_DIR = path.join(app.getPath("userData"), "Local AI");
    if (!skipLegacyImport) env.CLOUDLESS_LEGACY_APPLE_DATA = path.join(app.getPath("appData"), "Cloudless");
    else delete env.CLOUDLESS_LEGACY_APPLE_DATA;
    env.CLOUDLESS_LLAMA_SERVER_PATH = engine("llama", "llama-server");
    env.CLOUDLESS_BUNDLED_WHISPER_CLI = engine("speech", "whisper-cli");
    env.CLOUDLESS_SD_CLI_PATH = engine("picture", "sd-cli");
    if (process.arch === "arm64") {
      env.CLOUDLESS_MLX_PYTHON = engine("mlx", "python3.12");
      // The Store app may not download code, so it carries the pinned long-context engine.
      env.CLOUDLESS_MLX_SERVE_PATH = engine("mlxserve", "mlx-serve");
    }
    // A direct install can run beside the Store app without taking its draft origin.
    env.CLOUDLESS_PORT = "24318";
  }
  // The direct-download bundled runtime is Apple Silicon only. Let the engine find its own runtime elsewhere.
  if (!process.mas && process.platform === "darwin" && process.arch === "arm64" && existsSync(bundledRuntime)) {
    env.CLOUDLESS_LLAMA_SERVER_PATH = bundledRuntime;
  }
  // With this, the mic button needs nothing installed. A source build without the engine leaves it
  // unset, and dictation looks for whisper-cli on the computer as before.
  if (!process.mas && existsSync(bundledVoice)) env.CLOUDLESS_BUNDLED_WHISPER_CLI = bundledVoice;
  // The Unix process group lets the forced-shutdown path also stop llama-server.
  const child = process.mas
    ? new Worker(serverModule, { env, stdin: true, stdout: true, stderr: true })
    : spawn(process.execPath, [serverModule], {
        env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, detached: process.platform !== "win32",
      });
  serverChild = child;
  child.stdin?.on("error", () => {});
  return new Promise((resolve, reject) => {
    const prefix = "CLOUDLESS_SERVER_READY:";
    const lines = createInterface({ input: child.stdout });
    let ready = false;
    const timeout = setTimeout(() => reject(new Error("The local server did not start within 30 seconds.")), 30_000);
    const errorOutput = createOutputTail();
    child.stderr.on("data", (data: Buffer) => {
      errorOutput.push(data);
      process.stderr.write(data);
    });
    lines.on("line", (line) => {
      if (process.mas && !ready && line === "CLOUDLESS_IMPORT_PROGRESS") timeout.refresh();
      if (!ready && line.startsWith(prefix)) {
        const url = line.slice(prefix.length).trim();
        if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(url)) {
          clearTimeout(timeout);
          reject(new Error("The local server reported an invalid address."));
          return;
        }
        ready = true;
        clearTimeout(timeout);
        resolve(url);
      } else {
        console.log(line);
      }
    });
    child.on("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    const closed = (code: number | null, signal: NodeJS.Signals | null) => {
      clearTimeout(timeout);
      lines.close();
      if (serverChild === child) serverChild = undefined;
      const failure = describeServerExit({
        wasReady: ready, code, signal, output: errorOutput.text(), secrets: [apiToken, preview.token],
      });
      const error = new Error(failure.message);
      if (!ready) reject(error);
      else if (!shutdown && !mayQuit) void fatal(error, failure.title);
    };
    if (child instanceof Worker) child.once("exit", code => closed(code, null));
    else child.once("close", closed);
  });
}

async function stopServer(): Promise<void> {
  const bridge = previewBridge;
  previewBridge = undefined;
  closePreviewWindow = undefined;
  if (bridge) await bridge.then(b => b.close(), () => {});
  const child = serverChild;
  if (child instanceof Worker) {
    await new Promise<void>(resolve => {
      const deadline = setTimeout(() => { void child.terminate(); }, 8_000);
      child.once("exit", () => { clearTimeout(deadline); resolve(); });
      child.stdin?.end();
    });
    return;
  }
  if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const termDelayMs = process.platform === "win32" ? 4_000 : 750;
    const term = setTimeout(() => child.kill("SIGTERM"), termDelayMs);
    const force = setTimeout(() => {
      if (process.platform !== "win32" && child.pid) {
        try {
          process.kill(-child.pid, "SIGKILL");
          return;
        } catch {
          // If the group has already exited, killing just the child is harmless.
        }
      }
      child.kill("SIGKILL");
    }, 7_000);
    const deadline = setTimeout(resolve, 8_000);
    child.once("close", () => {
      clearTimeout(term);
      clearTimeout(force);
      clearTimeout(deadline);
      resolve();
    });
    child.stdin?.end();
  });
}

function authorized(event: IpcMainInvokeEvent): void {
  const sender = event.senderFrame;
  if (!rendererUrl || !window || event.sender !== window.webContents || !sender || sender.parent !== null ||
    new URL(sender.url).origin !== new URL(rendererUrl).origin) {
    throw new Error("Untrusted Cloudless renderer.");
  }
}

async function fetchLocal(route: string): Promise<Response> {
  if (!serverUrl) throw new Error("The local server is not running.");
  const headers: Record<string, string> = apiToken ? { "X-Cloudless-Token": apiToken } : {};
  const response = await fetch(new URL(route, serverUrl), { headers, signal: AbortSignal.timeout(3_000) });
  if (!response.ok) throw new Error(`Cloudless HTTP ${response.status}`);
  return response;
}

async function systemPaths(): Promise<{ dataDir: string; modelsDir: string }> {
  const { paths } = await (await fetchLocal("/api/system")).json() as { paths: { dataDir: string; modelsDir: string } };
  return paths;
}

function installIpc(): void {
  ipcMain.handle("cloudless:get-update-state", (event) => {
    authorized(event);
    return updateState;
  });
  ipcMain.handle("cloudless:check-updates", (event) => {
    authorized(event);
    return checkForUpdates();
  });
  ipcMain.handle("cloudless:install-update", (event) => {
    authorized(event);
    return installUpdate();
  });
  ipcMain.handle("cloudless:get-server-url", (event) => {
    authorized(event);
    return serverUrl;
  });
  ipcMain.handle("cloudless:open-external", async (event, url: unknown, options: unknown) => {
    authorized(event);
    await externalLinks.openFromBridge(url, options);
  });
  ipcMain.handle("cloudless:set-confirm-external-links", (event, active: unknown) => {
    authorized(event);
    externalLinks.setConfirmWindowLinks(active === true);
  });
  ipcMain.handle("cloudless:set-theme", (event, theme: ThemePreference) => {
    authorized(event);
    if (theme !== "system" && theme !== "light" && theme !== "dark") throw new Error("Invalid theme.");
    nativeTheme.themeSource = theme;
    syncBackground();
  });
  ipcMain.handle("cloudless:show-in-folder", async (event, item: unknown) => {
    authorized(event);
    if (typeof item !== "string" || !path.isAbsolute(item)) throw new Error("Expected a local file path.");
    const { dataDir } = await systemPaths();
    const inside = (root: string, candidate: string) => {
      const local = path.relative(root, candidate);
      return !path.isAbsolute(local) && local !== ".." && !local.startsWith(`..${path.sep}`);
    };
    if (!inside(dataDir, item)) {
      throw new Error("Only Cloudless data can be revealed.");
    }
    const [root, target] = await Promise.all([realpath(dataDir), realpath(item)]);
    if (!inside(root, target)) throw new Error("Only Cloudless data can be revealed.");
    shell.showItemInFolder(target);
  });
  ipcMain.handle("cloudless:get-models-dir", async (event) => {
    authorized(event);
    return (await systemPaths()).modelsDir;
  });
  ipcMain.handle("cloudless:pick-folder", async (event, options: unknown) => {
    authorized(event);
    const result = await dialog.showOpenDialog(window!, { ...folderDialogOptions(options, app.getPath("home")), ...(process.mas ? { securityScopedBookmarks: true } : {}) });
    if (!result.canceled && bookmarks && result.filePaths[0]) {
      if (!result.bookmarks?.[0]) throw new Error("macOS did not grant access to this folder. Choose it again.");
      bookmarks.grant(result.filePaths[0], result.bookmarks[0], true);
    }
    return result.canceled ? null : result.filePaths[0] ?? null;
  });
  ipcMain.handle("cloudless:pick-model-file", async (event) => {
    authorized(event);
    const result = await dialog.showOpenDialog(window!, {
      title: "Choose a model file",
      ...(process.mas ? { securityScopedBookmarks: true } : {}),
      buttonLabel: "Choose",
      defaultPath: app.getPath("downloads"),
      properties: ["openFile"],
      filters: [{ name: "Model files", extensions: ["gguf", "safetensors"] }],
    });
    if (!result.canceled && bookmarks && result.filePaths[0]) {
      if (!result.bookmarks?.[0]) throw new Error("macOS did not grant access to this model. Choose it again.");
      bookmarks.grant(result.filePaths[0], result.bookmarks[0], false);
    }
    return result.canceled ? null : result.filePaths[0] ?? null;
  });
  ipcMain.handle("cloudless:set-keep-awake", (event, active: unknown) => {
    authorized(event);
    keepAwake.set(active === true);
  });
}

function background(): string {
  return nativeTheme.shouldUseDarkColors ? "#141416" : "#ffffff";
}

function syncBackground(): void {
  if (window && !window.isDestroyed()) window.setBackgroundColor(background());
}

async function createWindow(): Promise<BrowserWindow> {
  if (!rendererUrl) throw new Error("The Cloudless renderer is unavailable.");
  const origin = new URL(rendererUrl).origin;
  const savedState = loadWindowState();
  const target = new BrowserWindow({
    ...savedState.bounds,
    minWidth: 520,
    minHeight: 500,
    show: false,
    title: appName,
    ...(isMac ? { titleBarStyle: "hiddenInset", trafficLightPosition: { x: 14, y: 14 } } : {}),
    backgroundColor: background(),
    ...(devUrl ? { icon: path.join(app.getAppPath(), "resources", "icon.png") } : {}),
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      additionalArguments: [`--cloudless-version=${app.getVersion()}`],
    },
  });
  if (savedState.maximized) target.maximize();
  window = target;
  if (!sessionHooksInstalled) {
    sessionHooksInstalled = true;
    if (apiToken) {
      target.webContents.session.webRequest.onBeforeSendHeaders(
        { urls: ["http://127.0.0.1:*/api/*"] },
        (details, callback) => {
          const activeApiOrigin = serverUrl ? new URL(serverUrl).origin : rendererUrl ? new URL(rendererUrl).origin : "";
          const isTopLevelFrame = !details.frame || details.frame.parent === null;
          if (activeApiOrigin && details.url.startsWith(`${activeApiOrigin}/api/`) && isTopLevelFrame) {
            callback({
              requestHeaders: {
                ...details.requestHeaders,
                "X-Cloudless-Token": apiToken,
              },
            });
            return;
          }
          callback({ requestHeaders: details.requestHeaders });
        },
      );
    }
    if (!devUrl) {
      const csp = [
        "default-src 'self'",
        "script-src 'self'",
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data: blob:",
        "font-src 'self' data:",
        "connect-src 'self'",
        "frame-src 'self'",
        "object-src 'none'",
        "base-uri 'self'",
      ].join("; ");
      target.webContents.session.webRequest.onHeadersReceived(
        { urls: ["http://127.0.0.1:*/*"] },
        (details, callback) => {
          const activeOrigin = rendererUrl ? new URL(rendererUrl).origin : "";
          const responseHeaders = { ...details.responseHeaders };
          if (activeOrigin && details.url.startsWith(`${activeOrigin}/`) && details.resourceType === "mainFrame") {
            responseHeaders["Content-Security-Policy"] = [csp];
          }
          callback({ responseHeaders });
        },
      );
    }
  }
  const sameOrigin = (url: string): boolean => isAppAddress(url, rendererUrl ?? origin);
  const isAudioOnlyMedia = (details?: { mediaTypes?: string[]; mediaType?: string }): boolean => {
    if (Array.isArray(details?.mediaTypes)) {
      return details.mediaTypes.length > 0 && details.mediaTypes.every((kind) => kind === "audio");
    }
    if (typeof details?.mediaType === "string") return details.mediaType === "audio";
    return false;
  };
  // Allow audio-only microphone access strictly for Cloudless's own main frame (on-device dictation).
  // Iframes (including same-origin /api/visual-frame previews), camera, and the isolated preview partition remain denied.
  target.webContents.session.setPermissionRequestHandler((contents, permission, callback, details) => {
    const reqDetails = details as { isMainFrame?: boolean; requestingUrl?: string; mediaTypes?: string[] } | undefined;
    if (
      permission === "media" &&
      contents === target.webContents &&
      reqDetails?.isMainFrame === true &&
      sameOrigin(reqDetails.requestingUrl || contents.getURL()) &&
      isAudioOnlyMedia(reqDetails)
    ) {
      if (isMac && typeof systemPreferences.askForMediaAccess === "function") {
        void systemPreferences.askForMediaAccess("microphone").then(
          (granted) => callback(granted),
          () => callback(false),
        );
        return;
      }
      callback(true);
      return;
    }
    callback(false);
  });
  target.webContents.session.setPermissionCheckHandler((contents, permission, requestingOrigin, details) => {
    const checkDetails = details as { isMainFrame?: boolean; mediaType?: string } | undefined;
    if (
      permission === "media" &&
      contents === target.webContents &&
      checkDetails?.isMainFrame === true &&
      sameOrigin(requestingOrigin || contents?.getURL() || "") &&
      isAudioOnlyMedia(checkDetails)
    ) {
      return true;
    }
    return false;
  });
  target.webContents.setWindowOpenHandler(({ url }) => {
    externalLinks.openFromWindow(url);
    return { action: "deny" };
  });
  target.webContents.on("will-navigate", (event, url) => {
    if (!sameOrigin(url)) {
      event.preventDefault();
      externalLinks.openFromWindow(url);
    }
  });
  target.webContents.on("will-redirect", (event, url) => {
    if (!sameOrigin(url)) event.preventDefault();
  });
  // A window that reloads, crashes or closes can no longer say its reply finished, so it lets the computer sleep.
  // did-navigate fires only once the main frame has a new document, so a cancelled navigation keeps it.
  target.webContents.on("did-navigate", () => keepAwake.release());
  target.webContents.on("render-process-gone", () => keepAwake.release());
  // The same goes for asking before a link opens: a new page says so again once it shows such a chat.
  target.webContents.on("did-navigate", () => externalLinks.setConfirmWindowLinks(false));
  target.webContents.on("render-process-gone", () => externalLinks.setConfirmWindowLinks(false));
  // A crashed page leaves the window blank, so it is loaded again, a few times on its own and then on request.
  target.webContents.on("render-process-gone", (_event: unknown, details?: RenderProcessGoneDetails) => {
    recoverRenderer(target, details);
  });
  target.on("close", () => saveBounds(target));
  target.on("closed", () => {
    keepAwake.release();
    externalLinks.setConfirmWindowLinks(false);
    if (window === target) { window = undefined; closePreviewWindow?.(); }
  });
  await target.loadURL(rendererUrl);
  return target;
}

function reloadRenderer(target: BrowserWindow): void {
  if (shutdown || target.isDestroyed() || window !== target || !rendererUrl) return;
  void target.loadURL(rendererUrl).catch((error: unknown) => {
    console.error("Cloudless could not reload the window:", error instanceof Error ? error.message : error);
  });
}

function recoverRenderer(target: BrowserWindow, details?: RenderProcessGoneDetails): void {
  if (shutdown || target.isDestroyed() || window !== target) return;
  const action = rendererCrashes.onGone(details);
  if (action === "ignore") return;
  console.error(`Cloudless: the window's page stopped (${details?.reason ?? "unknown reason"}).`);
  if (action === "reload") {
    // Electron is still tearing the old page down while this event runs.
    setTimeout(() => reloadRenderer(target), 250);
    return;
  }
  if (rendererCrashDialogOpen) return;
  rendererCrashDialogOpen = true;
  void dialog.showMessageBox(target, rendererCrashDialog(details))
    .then(({ response }) => response === 1 ? "quit" : "reload", () => "reload" as const)
    .then((choice) => {
      rendererCrashDialogOpen = false;
      if (choice === "quit") {
        app.quit();
        return;
      }
      rendererCrashes.reset();
      reloadRenderer(target);
    });
}

/** Tells the person once when the server had to set damaged saved data aside at startup. */
async function noticeDatabaseRecovery(): Promise<void> {
  try {
    const health = await (await fetchLocal("/api/health")).json() as unknown;
    if (!(health as { databaseRecovered?: unknown } | null)?.databaseRecovered) return;
    const notice = databaseRecoveryNotice(health, (await systemPaths()).dataDir);
    if (!notice || shutdown) return;
    const parent = window && !window.isDestroyed() ? window : undefined;
    const { response } = parent
      ? await dialog.showMessageBox(parent, notice.options)
      : await dialog.showMessageBox(notice.options);
    if (response === 1) shell.showItemInFolder(notice.backupPath);
  } catch {
    // The notice is a courtesy; the app works without it.
  }
}

async function showWindow(): Promise<BrowserWindow> {
  const target = opening ? await opening : window && !window.isDestroyed() ? window :
    await (opening = createWindow().finally(() => { opening = undefined; }));
  if (!shutdown && !target.isDestroyed()) {
    if (isMac && app.isHidden()) app.show();
    if (target.isMinimized()) target.restore();
    if (!target.isVisible()) target.show();
    target.focus();
  }
  return target;
}

async function fatal(error: unknown, title = "Cloudless could not start"): Promise<void> {
  const message = error instanceof Error ? error.message : "The local server failed to start.";
  console.error("Cloudless:", message);
  if (!shutdown) dialog.showErrorBox(title, message);
  app.quit();
}

async function launch(): Promise<void> {
  if (process.mas) {
    bookmarks = new StoreBookmarks(path.join(app.getPath("userData"), "folder-bookmarks.json"),
      bookmark => app.startAccessingSecurityScopedResource(bookmark) as () => void);
  }
  installIpc();
  configureUpdater();
  if (devUrl) {
    serverUrl = process.env.CLOUDLESS_DEV_SERVER_URL ?? "http://127.0.0.1:4317";
    rendererUrl = devUrl;
  } else {
    try {
      serverUrl = await loadBundledServer();
    } catch (error) {
      if (!process.mas || !(error instanceof Error) || !error.message.includes("Could not import the earlier Cloudless chats")) throw error;
      const answer = await dialog.showMessageBox({
        type: "warning", message: "Cloudless could not import your earlier chats.",
        detail: "Your original chats and pictures are still in Application Support/Cloudless. Quit to recover them and retry, or open a new desktop library.",
        buttons: ["Quit and retry later", "Open a new library"], defaultId: 0, cancelId: 0,
      });
      if (answer.response === 0) { app.quit(); return; }
      skipLegacyImport = true;
      serverUrl = await loadBundledServer();
    }
    rendererUrl = serverUrl;
  }

  try {
    const settings = await (await fetchLocal("/api/settings")).json() as { theme?: ThemePreference };
    if (settings.theme === "dark" || settings.theme === "light") nativeTheme.themeSource = settings.theme;
  } catch {
    // A failed settings request should not prevent the window from opening.
  }
  if (shutdown) return;
  nativeTheme.on("updated", syncBackground);
  setMenu();
  await showWindow();
  void noticeDatabaseRecovery();
  if (app.isPackaged && !process.mas) {
    setTimeout(() => {
      if (!shutdown && updateState.status === "idle") void checkForUpdates(true);
    }, 15_000).unref();
  }
  app.on("activate", () => { if (!shutdown) void showWindow().catch(fatal); });
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.setName(appName);
  app.on("second-instance", () => {
    if (rendererUrl && !shutdown) void showWindow().catch(fatal);
  });
  app.on("window-all-closed", () => { if (!isMac) app.quit(); });
  app.on("before-quit", (event) => {
    if (mayQuit) return;
    event.preventDefault();
    shutdown ??= stopServer().finally(() => {
      mayQuit = true;
      // Let Electron finish the cancelled quit before requesting another one.
      setImmediate(() => app.quit());
    });
  });
  app.on("will-quit", () => {
    keepAwake.release();
    bookmarks?.close();
    if (serverChild instanceof Worker) void serverChild.terminate();
    else serverChild?.kill("SIGTERM");
  });
  // Started before the app is ready, so the lookup rarely holds up the window.
  if (!devUrl && !process.mas) void shellPath();
  void app.whenReady().then(launch).catch(fatal);
}
