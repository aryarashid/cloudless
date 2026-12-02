import { readFileSync } from "node:fs";

import type { DesktopBridge } from "@cloudless/shared";
import { beforeAll, beforeEach, expect, it, vi } from "vitest";

/** A stand-in for the two parts of Electron the preload script uses. It records what was sent to the main process. */
const electron = vi.hoisted(() => ({
  invoke: vi.fn(async (..._args: unknown[]): Promise<unknown> => undefined),
  exposed: new Map<string, unknown>(),
}));

vi.mock("electron", () => ({
  contextBridge: { exposeInMainWorld: (name: string, value: unknown) => { electron.exposed.set(name, value); } },
  ipcRenderer: { invoke: electron.invoke, on: vi.fn(), removeListener: vi.fn() },
}));

let bridge: DesktopBridge;

beforeAll(async () => {
  await import("./preload");
  bridge = electron.exposed.get("cloudless") as DesktopBridge;
});

beforeEach(() => {
  electron.invoke.mockReset();
  electron.invoke.mockResolvedValue(undefined);
});

it("asks for the plain folder dialog when the window gives no options, as before", async () => {
  electron.invoke.mockResolvedValue("/home/tester/project");
  await expect(bridge.pickFolder!()).resolves.toBe("/home/tester/project");
  expect(electron.invoke.mock.calls).toEqual([["cloudless:pick-folder"]]);
});

it("sends the folder dialog options the window asks for", async () => {
  await bridge.pickFolder!({ startAtHome: true, showHidden: true, title: "Choose a folder with workflows" });
  expect(electron.invoke.mock.calls).toEqual([
    ["cloudless:pick-folder", { startAtHome: true, showHidden: true, title: "Choose a folder with workflows" }],
  ]);
});

it("sends only the three known folder dialog options, as plain data", async () => {
  // A click event handed over by mistake holds functions, which cannot cross to the main process.
  const clickEvent = { type: "click", preventDefault() {}, target: { focus() {} } };
  await bridge.pickFolder!(clickEvent as never);
  const extras = { showHidden: true, defaultPath: "/etc", properties: ["openFile"], startAtHome: "/etc", title: 7 };
  await bridge.pickFolder!(extras as never);
  expect(electron.invoke.mock.calls).toEqual([
    ["cloudless:pick-folder", { startAtHome: false, showHidden: false }],
    ["cloudless:pick-folder", { startAtHome: false, showHidden: true }],
  ]);
  for (const [, sent] of electron.invoke.mock.calls) expect(structuredClone(sent)).toEqual(sent);
});

it("opens a link the same way as before when the page does not ask to confirm first", async () => {
  await bridge.openExternal("https://example.com/a");
  for (const options of [undefined, {}, { confirmFirst: false }, { confirmFirst: "yes" }, { confirmFirst: 1 }, null]) {
    await bridge.openExternal("https://example.com/a", options as never);
  }
  expect(electron.invoke.mock.calls).toEqual(Array(7).fill(["cloudless:open-external", "https://example.com/a"]));
});

it("tells the main process to ask first when the page says confirmFirst", async () => {
  await bridge.openExternal("https://example.com/a", { confirmFirst: true });
  await bridge.openExternal("https://example.com/b", { confirmFirst: true, other: () => {} } as never);
  expect(electron.invoke.mock.calls).toEqual([
    ["cloudless:open-external", "https://example.com/a", { confirmFirst: true }],
    ["cloudless:open-external", "https://example.com/b", { confirmFirst: true }],
  ]);
});

it("says whether links the window opens by itself should ask first", async () => {
  await bridge.setConfirmExternalLinks!(true);
  await bridge.setConfirmExternalLinks!(false);
  for (const notTrue of [undefined, null, "yes", 1, {}]) await bridge.setConfirmExternalLinks!(notTrue as never);
  expect(electron.invoke.mock.calls).toEqual([
    ["cloudless:set-confirm-external-links", true],
    ...Array(6).fill(["cloudless:set-confirm-external-links", false]),
  ]);
});

it("only calls the main process on channels it answers", () => {
  const channels = (file: string, call: string): string[] => {
    const source = readFileSync(new URL(file, import.meta.url), "utf8");
    return [...source.matchAll(new RegExp(`${call}\\("(cloudless:[a-z-]+)"`, "g"))].map((match) => match[1]!);
  };
  const called = channels("./preload.ts", "ipcRenderer\\.invoke");
  const answered = channels("./main.ts", "ipcMain\\.handle");
  for (const channel of ["cloudless:pick-folder", "cloudless:open-external", "cloudless:set-confirm-external-links"]) {
    expect(called).toContain(channel);
  }
  expect(called.filter((channel) => !answered.includes(channel))).toEqual([]);
});
