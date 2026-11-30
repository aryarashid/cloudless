import { contextBridge, ipcRenderer } from "electron";
import type { DesktopBridge } from "@cloudless/shared";

const bridge: DesktopBridge = {
  platform: process.platform,
  isDesktop: true,
  version: process.argv.find((arg) => arg.startsWith("--cloudless-version="))?.slice("--cloudless-version=".length) ?? "1.0.0",
  getServerUrl: () => ipcRenderer.invoke("cloudless:get-server-url"),
  openExternal: (url) => ipcRenderer.invoke("cloudless:open-external", url),
  setTheme: (theme) => ipcRenderer.invoke("cloudless:set-theme", theme),
  showItemInFolder: (path) => ipcRenderer.invoke("cloudless:show-in-folder", path),
  getModelsDir: () => ipcRenderer.invoke("cloudless:get-models-dir"),
};

contextBridge.exposeInMainWorld("cloudless", bridge);
