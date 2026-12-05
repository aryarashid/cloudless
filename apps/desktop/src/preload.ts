import { contextBridge, ipcRenderer } from "electron";
import type { DesktopBridge, DesktopMenuAction, UpdateState } from "@cloudless/shared";

const menuListeners = new Set<(action: DesktopMenuAction) => void>();
const pendingMenuActions: DesktopMenuAction[] = [];
ipcRenderer.on("cloudless:menu-action", (_event, action: unknown) => {
  if (action !== "new-chat" && action !== "open-settings" &&
    action !== "toggle-sidebar" && action !== "export-chat" && action !== "check-updates") return;
  if (menuListeners.size === 0) {
    // A newly reopened window may still be mounting its renderer.
    if (pendingMenuActions.length === 16) pendingMenuActions.shift();
    pendingMenuActions.push(action);
  } else {
    for (const listener of menuListeners) listener(action);
  }
});

const bridge: DesktopBridge = {
  platform: process.platform,
  isDesktop: true,
  version: process.argv.find((arg) => arg.startsWith("--cloudless-version="))?.slice("--cloudless-version=".length) ?? "1.0.0",
  getServerUrl: () => ipcRenderer.invoke("cloudless:get-server-url"),
  // Without the flag the call is the one it always was.
  openExternal: (url, options) => options?.confirmFirst === true
    ? ipcRenderer.invoke("cloudless:open-external", url, { confirmFirst: true })
    : ipcRenderer.invoke("cloudless:open-external", url),
  setConfirmExternalLinks: (active) => ipcRenderer.invoke("cloudless:set-confirm-external-links", active === true),
  setTheme: (theme) => ipcRenderer.invoke("cloudless:set-theme", theme),
  showItemInFolder: (path) => ipcRenderer.invoke("cloudless:show-in-folder", path),
  getModelsDir: () => ipcRenderer.invoke("cloudless:get-models-dir"),
  // Only the known options are sent, as plain data: anything else could not cross to the main process.
  pickFolder: (options) => options === undefined
    ? ipcRenderer.invoke("cloudless:pick-folder")
    : ipcRenderer.invoke("cloudless:pick-folder", {
      startAtHome: options?.startAtHome === true,
      showHidden: options?.showHidden === true,
      ...(typeof options?.title === "string" ? { title: options.title } : {}),
    }),
  pickModelFile: () => ipcRenderer.invoke("cloudless:pick-model-file"),
  setKeepAwake: (active) => ipcRenderer.invoke("cloudless:set-keep-awake", active === true),
  checkForUpdates: () => ipcRenderer.invoke("cloudless:check-updates"),
  installUpdate: () => ipcRenderer.invoke("cloudless:install-update"),
  onUpdateState: (listener) => {
    let active = true;
    let received = false;
    const receive = (_event: unknown, state: UpdateState) => {
      received = true;
      listener(state);
    };
    ipcRenderer.on("cloudless:update-state", receive);
    // A reopened renderer should still see an update found while its window was closed.
    void ipcRenderer.invoke("cloudless:get-update-state").then((state: UpdateState) => {
      if (active && !received) listener(state);
    }).catch(() => {});
    return () => {
      active = false;
      ipcRenderer.removeListener("cloudless:update-state", receive);
    };
  },
  onMenuAction: (listener) => {
    menuListeners.add(listener);
    for (const action of pendingMenuActions.splice(0)) listener(action);
    return () => { menuListeners.delete(listener); };
  },
};

contextBridge.exposeInMainWorld("cloudless", bridge);
