import { beforeAll, beforeEach, expect, it, vi } from "vitest";

import { linkQuestion, OPEN_BUTTON } from "./externalLinks";

const appUrl = "http://localhost:5173";

/**
 * A stand-in for Electron, so the real main process file can run in a test. It keeps the handlers
 * main.ts installs and records the dialogs and links main.ts asks the system for.
 */
const electron = vi.hoisted(() => {
  type Listener = (...args: any[]) => unknown;
  const listeners = () => {
    const byName = new Map<string, Listener[]>();
    return {
      on: (name: string, listener: Listener) => { byName.set(name, [...(byName.get(name) ?? []), listener]); },
      emit: (name: string, ...args: unknown[]) => { for (const listener of byName.get(name) ?? []) listener(...args); },
    };
  };
  const handlers = new Map<string, Listener>();
  const contents = listeners();
  const windowOpen: { handler?: (details: { url: string }) => unknown } = {};
  const webContents = {
    session: {
      webRequest: { onBeforeSendHeaders: vi.fn(), onHeadersReceived: vi.fn() },
      setPermissionRequestHandler: vi.fn(),
      setPermissionCheckHandler: vi.fn(),
    },
    setWindowOpenHandler: (handler: (details: { url: string }) => unknown) => { windowOpen.handler = handler; },
    on: contents.on,
    send: vi.fn(),
    isDestroyed: () => false,
    getURL: () => "http://localhost:5173/",
  };
  const windows: BrowserWindow[] = [];
  class BrowserWindow {
    webContents = webContents;
    events = listeners();
    on = this.events.on;
    loadURL = vi.fn(async () => {});
    maximize = vi.fn();
    show = vi.fn();
    focus = vi.fn();
    restore = vi.fn();
    setBackgroundColor = vi.fn();
    isDestroyed = () => false;
    isMinimized = () => false;
    isVisible = () => true;
    isMaximized = () => false;
    getNormalBounds = () => ({ x: 0, y: 0, width: 1200, height: 800 });
    constructor() { windows.push(this); }
  }
  const dialog = { showOpenDialog: vi.fn(), showMessageBox: vi.fn(), showErrorBox: vi.fn() };
  const shell = { openExternal: vi.fn(async (_url: string) => {}), showItemInFolder: vi.fn() };
  const app = {
    isPackaged: false,
    getVersion: () => "0.0.0",
    getPath: (name: string) => name === "home" ? "/home/tester" : "/nonexistent/cloudless-test",
    getAppPath: () => "/nonexistent/cloudless-test/app",
    requestSingleInstanceLock: () => true,
    whenReady: () => Promise.resolve(),
    setName: vi.fn(), on: vi.fn(), quit: vi.fn(), show: vi.fn(), isHidden: () => false,
  };
  return {
    handlers, contents, windowOpen, webContents, windows, dialog, shell,
    module: {
      app, BrowserWindow, dialog, shell,
      autoUpdater: { on: vi.fn() },
      ipcMain: { handle: (channel: string, handler: Listener) => { handlers.set(channel, handler); } },
      Menu: { buildFromTemplate: (template: unknown) => template, setApplicationMenu: vi.fn() },
      nativeTheme: { shouldUseDarkColors: false, themeSource: "system", on: vi.fn() },
      powerSaveBlocker: { start: () => 1, stop: vi.fn(), isStarted: () => false },
      screen: { getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }) },
      systemPreferences: {},
    },
  };
});

vi.mock("electron", () => electron.module);
vi.mock("electron-updater", () => ({ autoUpdater: { on: vi.fn() } }));
vi.mock("./previewBridge", () => ({ startPreviewBridge: vi.fn() }));

/** A call from the app's own window, and two that are not. */
const fromApp = () => ({ sender: electron.webContents, senderFrame: { parent: null, url: `${appUrl}/` } });
const fromElsewhere = () => [
  { sender: {}, senderFrame: { parent: null, url: `${appUrl}/` } },
  { sender: electron.webContents, senderFrame: { parent: null, url: "https://example.com/" } },
  { sender: electron.webContents, senderFrame: { parent: {}, url: `${appUrl}/` } },
];

/** Calls a handler the way the window does. A handler that throws gives a rejected promise. */
async function call(channel: string, event: unknown, ...args: unknown[]): Promise<unknown> {
  return electron.handlers.get(channel)!(event, ...args);
}

beforeAll(async () => {
  // The development address keeps main.ts from starting its own server, and nothing here may use the network.
  vi.stubEnv("CLOUDLESS_DEV_URL", appUrl);
  vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("Tests do not use the network."); }));
  await import("./main");
  await vi.waitFor(() => expect(electron.windows[0]?.loadURL).toHaveBeenCalledWith(appUrl));
  expect(electron.dialog.showErrorBox).not.toHaveBeenCalled();
});

const CANCEL_BUTTON = 1;

/** What the window does when a page opens a new window, and when it starts to leave for another address. */
const newWindow = (url: string) => electron.windowOpen.handler!({ url });
function navigate(url: string): { preventDefault: ReturnType<typeof vi.fn> } {
  const event = { preventDefault: vi.fn() };
  electron.contents.emit("will-navigate", event, url);
  return event;
}
/** Lets the main process finish what a click started. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

beforeEach(async () => {
  electron.dialog.showOpenDialog.mockReset();
  electron.dialog.showOpenDialog.mockResolvedValue({ canceled: true, filePaths: [] });
  electron.dialog.showMessageBox.mockReset();
  electron.dialog.showMessageBox.mockResolvedValue({ response: CANCEL_BUTTON });
  electron.shell.openExternal.mockClear();
  if (electron.handlers.has("cloudless:set-confirm-external-links")) {
    await call("cloudless:set-confirm-external-links", fromApp(), false);
  }
});

it("opens the plain folder dialog for a call with no options and returns the folder picked", async () => {
  electron.dialog.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: ["/home/tester/project"] });
  await expect(call("cloudless:pick-folder", fromApp())).resolves.toBe("/home/tester/project");
  expect(electron.dialog.showOpenDialog.mock.calls).toEqual([
    [electron.windows[0], { properties: ["openDirectory"], title: "Choose a folder for Cloudless" }],
  ]);
});

it("returns nothing when the person closes the folder dialog", async () => {
  await expect(call("cloudless:pick-folder", fromApp(), { showHidden: true })).resolves.toBeNull();
});

it("opens the folder dialog at the home folder with hidden folders shown when Settings asks", async () => {
  await call("cloudless:pick-folder", fromApp(), { startAtHome: true, showHidden: true, title: "Choose a folder with workflows" });
  expect(electron.dialog.showOpenDialog.mock.calls).toEqual([[electron.windows[0], {
    properties: ["openDirectory", "showHiddenFiles"],
    title: "Choose a folder with workflows",
    message: "Choose a folder with workflows",
    defaultPath: "/home/tester",
  }]]);
});

it("does not open the folder dialog at a folder the window names", async () => {
  await call("cloudless:pick-folder", fromApp(), { defaultPath: "/etc", startAtHome: "/etc", properties: ["openFile"] });
  expect(electron.dialog.showOpenDialog.mock.calls).toEqual([
    [electron.windows[0], { properties: ["openDirectory"], title: "Choose a folder for Cloudless" }],
  ]);
});

it("refuses a folder pick that does not come from the app's own window", async () => {
  for (const event of fromElsewhere()) {
    await expect(call("cloudless:pick-folder", event, { startAtHome: true })).rejects.toThrow("Untrusted Cloudless renderer.");
  }
  expect(electron.dialog.showOpenDialog).not.toHaveBeenCalled();
});

it("opens a link the page sends without asking, as before", async () => {
  await call("cloudless:open-external", fromApp(), "https://example.com/a?b=1#c");
  await call("cloudless:open-external", fromApp(), "mailto:a@b.co", { confirmFirst: false });
  expect(electron.shell.openExternal.mock.calls).toEqual([["https://example.com/a?b=1#c"], ["mailto:a@b.co"]]);
  await expect(call("cloudless:open-external", fromApp(), "file:///etc/hosts"))
    .rejects.toThrow("Only web and email links can be opened.");
  expect(electron.shell.openExternal).toHaveBeenCalledTimes(2);
  expect(electron.dialog.showMessageBox).not.toHaveBeenCalled();
});

it("asks in the app window before it opens a link the page flags, and opens it only on Open", async () => {
  const address = "https://example.com/a?b=1#c";
  await expect(call("cloudless:open-external", fromApp(), address, { confirmFirst: true })).resolves.toBeUndefined();
  expect(electron.dialog.showMessageBox.mock.calls).toEqual([[electron.windows[0], linkQuestion(new URL(address))]]);
  expect(electron.shell.openExternal).not.toHaveBeenCalled();

  electron.dialog.showMessageBox.mockResolvedValue({ response: OPEN_BUTTON });
  await call("cloudless:open-external", fromApp(), address, { confirmFirst: true });
  expect(electron.shell.openExternal.mock.calls).toEqual([[address]]);

  await expect(call("cloudless:open-external", fromApp(), "file:///etc/hosts", { confirmFirst: true })).rejects.toThrow();
  expect(electron.dialog.showMessageBox).toHaveBeenCalledTimes(2);
  expect(electron.shell.openExternal).toHaveBeenCalledTimes(1);
});

it("opens a new window or a navigation away in the browser without asking, as before", async () => {
  expect(newWindow("https://example.com/new")).toEqual({ action: "deny" });
  expect(navigate("https://example.com/away").preventDefault).toHaveBeenCalledTimes(1);
  expect(newWindow("file:///etc/hosts")).toEqual({ action: "deny" });
  await settle();
  expect(electron.shell.openExternal.mock.calls).toEqual([["https://example.com/new"], ["https://example.com/away"]]);
  expect(electron.dialog.showMessageBox).not.toHaveBeenCalled();
});

it("leaves a navigation inside the app alone", async () => {
  await call("cloudless:set-confirm-external-links", fromApp(), true);
  expect(navigate(`${appUrl}/chat/1`).preventDefault).not.toHaveBeenCalled();
  await settle();
  expect(electron.shell.openExternal).not.toHaveBeenCalled();
  expect(electron.dialog.showMessageBox).not.toHaveBeenCalled();
});

it("asks about a new window and a navigation away while the page says the chat used a found workflow", async () => {
  await call("cloudless:set-confirm-external-links", fromApp(), true);

  expect(newWindow("https://example.com/new")).toEqual({ action: "deny" });
  await settle();
  expect(electron.dialog.showMessageBox.mock.calls).toEqual([
    [electron.windows[0], linkQuestion(new URL("https://example.com/new"))],
  ]);
  expect(navigate("https://example.com/away").preventDefault).toHaveBeenCalledTimes(1);
  await settle();
  expect(electron.dialog.showMessageBox).toHaveBeenLastCalledWith(
    electron.windows[0], linkQuestion(new URL("https://example.com/away")),
  );
  expect(electron.shell.openExternal).not.toHaveBeenCalled();

  electron.dialog.showMessageBox.mockResolvedValue({ response: OPEN_BUTTON });
  newWindow("https://example.com/new");
  await settle();
  navigate("https://example.com/away");
  await settle();
  expect(electron.shell.openExternal.mock.calls).toEqual([["https://example.com/new"], ["https://example.com/away"]]);

  // The page says the chat on screen is another one.
  await call("cloudless:set-confirm-external-links", fromApp(), false);
  newWindow("https://example.com/later");
  await settle();
  expect(electron.shell.openExternal).toHaveBeenLastCalledWith("https://example.com/later");
  expect(electron.dialog.showMessageBox).toHaveBeenCalledTimes(4);
});

it("does not let the setting for the window's own links change a link the page sends", async () => {
  await call("cloudless:set-confirm-external-links", fromApp(), true);
  await call("cloudless:open-external", fromApp(), "https://example.com/sent");
  expect(electron.shell.openExternal.mock.calls).toEqual([["https://example.com/sent"]]);
  expect(electron.dialog.showMessageBox).not.toHaveBeenCalled();
});

it("takes links and the ask-first setting only from the app's own window", async () => {
  for (const event of fromElsewhere()) {
    await expect(call("cloudless:set-confirm-external-links", event, true)).rejects.toThrow("Untrusted Cloudless renderer.");
    await expect(call("cloudless:open-external", event, "https://example.com/")).rejects.toThrow("Untrusted Cloudless renderer.");
    await expect(call("cloudless:open-external", event, "https://example.com/", { confirmFirst: true }))
      .rejects.toThrow("Untrusted Cloudless renderer.");
  }
  expect(electron.shell.openExternal).not.toHaveBeenCalled();
  expect(electron.dialog.showMessageBox).not.toHaveBeenCalled();

  // A page that is not the app cannot switch the asking off either.
  await call("cloudless:set-confirm-external-links", fromApp(), true);
  for (const event of fromElsewhere()) {
    await expect(call("cloudless:set-confirm-external-links", event, false)).rejects.toThrow();
  }
  newWindow("https://example.com/new");
  await settle();
  expect(electron.dialog.showMessageBox).toHaveBeenCalledTimes(1);
  expect(electron.shell.openExternal).not.toHaveBeenCalled();
});

it("stops asking when the window loads a new page or its page crashes, until the page says so again", async () => {
  for (const gone of ["did-navigate", "render-process-gone"]) {
    await call("cloudless:set-confirm-external-links", fromApp(), true);
    electron.contents.emit(gone);
    electron.shell.openExternal.mockClear();
    newWindow("https://example.com/new");
    await settle();
    expect(electron.shell.openExternal.mock.calls, gone).toEqual([["https://example.com/new"]]);
  }
  expect(electron.dialog.showMessageBox).not.toHaveBeenCalled();
});

// These run before the quit test: once the app is quitting, a crashed window is left alone.
it("reloads a window whose page crashed, a few times on its own, then asks before reloading again", async () => {
  const window = electron.windows[0]!;
  const crash = (reason = "crashed") => electron.contents.emit("render-process-gone", {}, { reason, exitCode: 1 });
  const loads = () => window.loadURL.mock.calls.length;
  const RELOAD_BUTTON = 0;
  electron.dialog.showMessageBox.mockResolvedValue({ response: RELOAD_BUTTON });

  // Let the reload from the earlier test's crash finish first.
  await new Promise((resolve) => setTimeout(resolve, 400));
  // A page that closed normally is not reloaded.
  const before = loads();
  crash("clean-exit");
  await new Promise((resolve) => setTimeout(resolve, 400));
  expect(loads()).toBe(before);

  // Crashes reload on their own until the limit for the minute is reached (an earlier test crashed once already).
  let reloads = 0;
  let beforeAsking = 0;
  for (let i = 0; i < 5 && !electron.dialog.showMessageBox.mock.calls.length; i++) {
    const start = loads();
    crash();
    if (electron.dialog.showMessageBox.mock.calls.length) {
      beforeAsking = start;
      break;
    }
    await vi.waitFor(() => expect(loads()).toBe(start + 1));
    expect(window.loadURL).toHaveBeenLastCalledWith(appUrl);
    reloads += 1;
  }
  expect(reloads).toBeGreaterThanOrEqual(2);
  expect(reloads).toBeLessThanOrEqual(3);

  // Then it asks. Choosing Reload loads the page again and starts the count over.
  expect(electron.dialog.showMessageBox).toHaveBeenCalledTimes(1);
  const [parent, options] = electron.dialog.showMessageBox.mock.calls[0]!;
  expect(parent).toBe(window);
  expect(options).toMatchObject({ buttons: ["Reload", "Quit Cloudless"], message: "The Cloudless window keeps stopping." });
  await vi.waitFor(() => expect(loads()).toBe(beforeAsking + 1));
  expect(window.loadURL).toHaveBeenLastCalledWith(appUrl);
  expect(electron.module.app.quit).not.toHaveBeenCalled();
});

it("quits when the person chooses Quit after the window keeps crashing", async () => {
  electron.dialog.showMessageBox.mockResolvedValue({ response: 1 });
  const crash = () => electron.contents.emit("render-process-gone", {}, { reason: "oom" });
  // The count started over after the last Reload: three reloads, then the question.
  for (let i = 0; i < 3; i++) crash();
  expect(electron.dialog.showMessageBox).not.toHaveBeenCalled();
  crash();
  crash(); // a second crash while the question is open does not ask twice
  expect(electron.dialog.showMessageBox).toHaveBeenCalledTimes(1);
  expect(electron.dialog.showMessageBox.mock.calls[0]![1]).toMatchObject({ detail: expect.stringContaining("ran out of memory") });
  await vi.waitFor(() => expect(electron.module.app.quit).toHaveBeenCalled());
  electron.module.app.quit.mockClear();
  await new Promise((resolve) => setTimeout(resolve, 400)); // let the automatic reloads finish
});

it("defers the second quit until Electron has finished cancelling the first", async () => {
  vi.useFakeTimers({ toFake: ["setImmediate"] });
  try {
    const beforeQuit = electron.module.app.on.mock.calls.find(([name]) => name === "before-quit")![1];
    const event = { preventDefault: vi.fn() };
    beforeQuit(event);
    expect(event.preventDefault).toHaveBeenCalledOnce();
    await settle();
    expect(electron.module.app.quit).not.toHaveBeenCalled();
    await vi.runAllTimersAsync();
    expect(electron.module.app.quit).toHaveBeenCalledOnce();
    const second = { preventDefault: vi.fn() };
    beforeQuit(second);
    expect(second.preventDefault).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

// Keep this one last: it closes the only window, and nothing can be sent from a closed window.
it("stops asking when the window closes", async () => {
  await call("cloudless:set-confirm-external-links", fromApp(), true);
  electron.windows[0]!.events.emit("closed");
  newWindow("https://example.com/new");
  await settle();
  expect(electron.shell.openExternal.mock.calls).toEqual([["https://example.com/new"]]);
  expect(electron.dialog.showMessageBox).not.toHaveBeenCalled();
});
