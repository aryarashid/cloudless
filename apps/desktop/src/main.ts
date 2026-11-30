import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { realpath } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import { app, BrowserWindow, dialog, ipcMain, Menu, nativeTheme, screen, shell } from "electron";
import type { IpcMainInvokeEvent, MenuItemConstructorOptions, Rectangle } from "electron";
import type { DesktopMenuAction, ThemePreference } from "@cloudless/shared";

const isMac = process.platform === "darwin";
const devUrl = !app.isPackaged ? process.env.CLOUDLESS_DEV_URL : undefined;
const appName = "Cloudless";

let window: BrowserWindow | undefined;
let opening: Promise<BrowserWindow> | undefined;
let serverChild: ChildProcess | undefined;
let serverUrl: string | undefined;
let rendererUrl: string | undefined;
let shutdown: Promise<void> | undefined;
let mayQuit = false;

function setMenu(): void {
  const command = (label: string, accelerator: string, action: DesktopMenuAction): MenuItemConstructorOptions => ({
    label, accelerator,
    click: () => {
      if (shutdown) return;
      void showWindow().then((target) => {
        if (!shutdown && !target.isDestroyed()) target.webContents.send("cloudless:menu-action", action);
      }).catch(fatal);
    },
  });
  const settings = command("Settings…", "CmdOrCtrl+,", "open-settings");
  const menu: MenuItemConstructorOptions[] = [];
  if (isMac) {
    menu.push({
      label: appName,
      submenu: [
        { role: "about" }, { type: "separator" }, settings, { type: "separator" }, { role: "services" },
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
  Menu.setApplicationMenu(Menu.buildFromTemplate(menu));
}

const windowStatePath = () => path.join(app.getPath("userData"), "window-state.json");

function loadBounds(): Partial<Rectangle> {
  const defaults = { width: 1200, height: 800 };
  try {
    const bounds = JSON.parse(readFileSync(windowStatePath(), "utf8")) as Rectangle;
    if (![bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isSafeInteger) ||
      bounds.width < 520 || bounds.height < 500) return defaults;
    const { workArea } = screen.getDisplayMatching(bounds);
    if (bounds.x >= workArea.x && bounds.y >= workArea.y &&
      bounds.x + bounds.width <= workArea.x + workArea.width &&
      bounds.y + bounds.height <= workArea.y + workArea.height) return bounds;
    return { width: Math.min(bounds.width, workArea.width), height: Math.min(bounds.height, workArea.height) };
  } catch {
    return defaults;
  }
}

function saveBounds(target: BrowserWindow): void {
  const file = windowStatePath();
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(`${file}.tmp`, JSON.stringify(target.getNormalBounds()));
    renameSync(`${file}.tmp`, file);
  } catch (error) {
    console.warn("Could not save Cloudless window bounds:", error);
  }
}

function loadBundledServer(): Promise<string> {
  const serverModule = app.isPackaged
    ? path.join(process.resourcesPath, "server.mjs")
    : path.join(app.getAppPath(), "../server/dist/server.mjs");
  const webDist = app.isPackaged
    ? path.join(process.resourcesPath, "web")
    : path.join(app.getAppPath(), "../web/dist");
  const bundledRuntime = path.join(
    app.isPackaged ? process.resourcesPath : path.join(app.getAppPath(), "resources"), "runtime",
    process.arch,
    process.platform === "win32" ? "llama-server.exe" : "llama-server",
  );
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ELECTRON_RUN_AS_NODE: "1",
    CLOUDLESS_PORT: "0",
    CLOUDLESS_PARENT_PIPE: "1",
    CLOUDLESS_WEB_DIST: webDist,
  };
  // The packaged runtime is Apple Silicon only. Let the engine find its own runtime elsewhere.
  if (process.platform === "darwin" && process.arch === "arm64" && existsSync(bundledRuntime)) {
    env.CLOUDLESS_LLAMA_SERVER_PATH = bundledRuntime;
  }
  // The Unix process group lets the forced-shutdown path also stop llama-server.
  const child = spawn(process.execPath, [serverModule], {
    env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, detached: process.platform !== "win32",
  });
  serverChild = child;
  child.stdin.on("error", () => {});
  return new Promise((resolve, reject) => {
    const prefix = "CLOUDLESS_SERVER_READY:";
    const lines = createInterface({ input: child.stdout });
    let ready = false;
    const timeout = setTimeout(() => reject(new Error("The local server did not start within 30 seconds.")), 30_000);
    child.stderr.on("data", (data: Buffer) => process.stderr.write(data));
    lines.on("line", (line) => {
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
    child.once("close", (code, signal) => {
      clearTimeout(timeout);
      lines.close();
      if (serverChild === child) serverChild = undefined;
      const error = new Error(`The local server exited (${signal ?? code ?? "unknown status"}).`);
      if (!ready) reject(error);
      else if (!shutdown && !mayQuit) void fatal(error);
    });
  });
}

function stopServer(): Promise<void> {
  const child = serverChild;
  if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const term = setTimeout(() => child.kill("SIGTERM"), 750);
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

function externalUrl(value: unknown): URL {
  if (typeof value !== "string") throw new Error("Expected a URL.");
  const url = new URL(value);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw new Error("Only HTTP or HTTPS links can be opened.");
  }
  return url;
}

async function fetchLocal(route: string): Promise<Response> {
  if (!serverUrl) throw new Error("The local server is not running.");
  const response = await fetch(new URL(route, serverUrl), { signal: AbortSignal.timeout(3_000) });
  if (!response.ok) throw new Error(`Cloudless HTTP ${response.status}`);
  return response;
}

async function systemPaths(): Promise<{ dataDir: string; modelsDir: string }> {
  const { paths } = await (await fetchLocal("/api/system")).json() as { paths: { dataDir: string; modelsDir: string } };
  return paths;
}

function installIpc(): void {
  ipcMain.handle("cloudless:get-server-url", (event) => {
    authorized(event);
    return serverUrl;
  });
  ipcMain.handle("cloudless:open-external", async (event, url: unknown) => {
    authorized(event);
    await shell.openExternal(externalUrl(url).href);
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
  ipcMain.handle("cloudless:pick-folder", async (event) => {
    authorized(event);
    const result = await dialog.showOpenDialog(window!, {
      properties: ["openDirectory"],
      title: "Choose a folder for Cloudless",
    });
    return result.canceled ? null : result.filePaths[0] ?? null;
  });
}

function background(): string {
  return nativeTheme.shouldUseDarkColors ? "#0a0e17" : "#faf7f2";
}

function syncBackground(): void {
  if (window && !window.isDestroyed()) window.setBackgroundColor(background());
}

async function createWindow(): Promise<BrowserWindow> {
  if (!rendererUrl) throw new Error("The Cloudless renderer is unavailable.");
  const origin = new URL(rendererUrl).origin;
  const target = new BrowserWindow({
    ...loadBounds(),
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
  window = target;
  target.webContents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  target.webContents.session.setPermissionCheckHandler(() => false);
  const openExternal = (url: string) => {
    try {
      void shell.openExternal(externalUrl(url).href).catch(() => {});
    } catch {
      // Ignore non-web links.
    }
  };
  target.webContents.setWindowOpenHandler(({ url }) => {
    openExternal(url);
    return { action: "deny" };
  });
  target.webContents.on("will-navigate", (event, url) => {
    if (new URL(url).origin !== origin) {
      event.preventDefault();
      openExternal(url);
    }
  });
  target.webContents.on("will-redirect", (event, url) => {
    if (new URL(url).origin !== origin) event.preventDefault();
  });
  target.on("close", () => saveBounds(target));
  target.on("closed", () => { if (window === target) window = undefined; });
  await target.loadURL(rendererUrl);
  return target;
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

async function fatal(error: unknown): Promise<void> {
  const message = error instanceof Error ? error.message : "The local server failed to start.";
  console.error("Cloudless:", message);
  if (!shutdown) dialog.showErrorBox("Cloudless could not start", message);
  app.quit();
}

async function launch(): Promise<void> {
  installIpc();
  if (devUrl) {
    serverUrl = process.env.CLOUDLESS_DEV_SERVER_URL ?? "http://127.0.0.1:4317";
    rendererUrl = devUrl;
  } else {
    serverUrl = await loadBundledServer();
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
      app.quit();
    });
  });
  app.on("will-quit", () => { serverChild?.kill("SIGTERM"); });
  void app.whenReady().then(launch).catch(fatal);
}
