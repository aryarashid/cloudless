import { afterEach, beforeEach, expect, it } from "vitest";

import {
  BENCH_CLOSED,
  benchTabs,
  folderReadKey,
  forgetSavedBench,
  gitStatusWord,
  patchBenchState,
  readSavedBench,
  saveBench,
  surfaceHints,
  type BenchState,
} from "../workbench";

const STORE_KEY = "cloudless:panels:v1";
let store: Map<string, string>;
let broken = false;

beforeEach(() => {
  store = new Map();
  broken = false;
  const storage = {
    getItem: (key: string) => {
      if (broken) throw new Error("blocked");
      return store.get(key) ?? null;
    },
    setItem: (key: string, value: string) => {
      if (broken) throw new Error("blocked");
      store.set(key, String(value));
    },
    removeItem: (key: string) => {
      store.delete(key);
    },
  };
  Object.defineProperty(globalThis, "window", { configurable: true, value: { localStorage: storage } });
});

afterEach(() => {
  Reflect.deleteProperty(globalThis, "window");
});

// ─────────────────────────────── Which tabs show ───────────────────────────────

it("keeps Browser and Device in the overflow until they have something or were used", () => {
  const quiet = benchTabs({ hasCode: true, hasPreview: true, hasChanges: true, tab: "code", shown: [] });
  expect(quiet.tabs).toEqual(["code", "preview", "diff", "folder"]);
  expect(quiet.more).toEqual(["browser", "device"]);

  const browsing = benchTabs({ hasCode: false, hasPreview: false, hasChanges: false, tab: "folder", shown: ["browser"] });
  expect(browsing.tabs).toEqual(["folder", "browser"]);
  expect(browsing.more).toEqual(["device"]);

  // The tab on show is always in the row, even before it counts as used.
  const device = benchTabs({ hasCode: false, hasPreview: false, hasChanges: false, tab: "device", shown: [] });
  expect(device.tabs).toEqual(["folder", "device"]);
  expect(device.more).toEqual(["browser"]);
});

// ──────────────────────────────── Used tabs and hints ────────────────────────────────

it("counts a quiet tab as used once the person has it open, and hints it to the next reply", () => {
  // A page offered while the panel is closed is not the person opening it.
  const offered = patchBenchState(BENCH_CLOSED, { tab: "browser", fresh: true });
  expect(surfaceHints(offered)).toEqual([]);

  const opened = patchBenchState(offered, { open: true });
  expect(opened.used).toEqual(["browser"]);
  expect(surfaceHints(opened)).toEqual(["browser"]);

  const both = patchBenchState(opened, { tab: "device" });
  expect(surfaceHints(both)).toEqual(["browser", "device"]);
  // Moving on keeps them, and opening one again does not list it twice.
  const back = patchBenchState(patchBenchState(both, { tab: "code" }), { tab: "browser" });
  expect(surfaceHints(back)).toEqual(["browser", "device"]);
  expect(surfaceHints(BENCH_CLOSED)).toEqual([]);
});

// ──────────────────────────────── Status words ────────────────────────────────

it("names each change in words instead of a Git letter", () => {
  expect(gitStatusWord(" M").word).toBe("Edited");
  expect(gitStatusWord("D ").word).toBe("Removed");
  expect(gitStatusWord("R").word).toBe("Renamed");
  expect(gitStatusWord("A ").word).toBe("Added");
  expect(gitStatusWord("??").word).toBe("New");
  expect(gitStatusWord("").word).toBe("Edited");
});

// ──────────────────────────────── Remembered per chat ────────────────────────────────

it("remembers each chat's panel, and opens it again only in a wide window", () => {
  const state: BenchState = { ...BENCH_CLOSED, open: true, tab: "browser", used: ["browser"], artifactId: "a1", fresh: true };
  saveBench("c1", state);
  expect(readSavedBench("c1", { wide: true })).toEqual({ ...BENCH_CLOSED, open: true, tab: "browser", used: ["browser"] });
  // A narrow window would cover the chat with it, so it waits closed.
  expect(readSavedBench("c1", { wide: false })?.open).toBe(false);
  expect(readSavedBench("c2", { wide: true })).toBeNull();

  // Closed by hand is remembered too, so it does not open by itself after a restart.
  saveBench("c3", { ...BENCH_CLOSED, dismissed: true });
  expect(readSavedBench("c3", { wide: true })?.dismissed).toBe(true);

  // Nothing worth keeping takes no room.
  saveBench("c1", BENCH_CLOSED);
  expect(readSavedBench("c1", { wide: true })).toBeNull();
  expect(JSON.parse(store.get(STORE_KEY) ?? "{}")).not.toHaveProperty("c1");

  forgetSavedBench("c3");
  expect(readSavedBench("c3", { wide: true })).toBeNull();
});

it("never trusts what it reads back, and never lets storage break the panel", () => {
  store.set(
    STORE_KEY,
    JSON.stringify({
      bad: { open: "yes", tab: "nowhere", used: ["browser", "files", 3] },
      device: { open: true, tab: "device", dismissed: false },
    }),
  );
  expect(readSavedBench("bad", { wide: true })).toEqual({ ...BENCH_CLOSED, used: ["browser"] });
  // A quiet tab nobody opened is not brought back.
  expect(readSavedBench("device", { wide: true })?.tab).toBe("code");

  store.set(STORE_KEY, "{not json");
  expect(readSavedBench("bad", { wide: true })).toBeNull();
  expect(() => saveBench("c1", { ...BENCH_CLOSED, open: true })).not.toThrow();

  broken = true;
  expect(readSavedBench("c1", { wide: true })).toBeNull();
  expect(() => saveBench("c1", { ...BENCH_CLOSED, open: true })).not.toThrow();
  expect(() => forgetSavedBench("c1")).not.toThrow();
});

it("keeps only the most recent chats", () => {
  for (let index = 0; index < 205; index += 1) saveBench(`c${index}`, { ...BENCH_CLOSED, dismissed: true });
  const saved = JSON.parse(store.get(STORE_KEY) ?? "{}") as Record<string, unknown>;
  expect(Object.keys(saved)).toHaveLength(200);
  expect(saved).not.toHaveProperty("c0");
  expect(saved).toHaveProperty("c204");
});

it("reads the folder again after a reply, a followed receipt or an undo", () => {
  const notes = { m1: {}, m2: { filesUndone: false } };
  const before = folderReadKey(0, notes);
  expect(folderReadKey(0, { ...notes })).toBe(before);
  // A reply finished, or "N files changed" was followed.
  expect(folderReadKey(1, notes)).not.toBe(before);
  // A reply's changes were undone.
  const undone = folderReadKey(0, { ...notes, m2: { filesUndone: true } });
  expect(undone).not.toBe(before);
  expect(folderReadKey(0, { ...notes, m1: { filesUndone: true }, m2: { filesUndone: true } })).not.toBe(undone);
});
