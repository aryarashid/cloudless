import { expect, it } from "vitest";

import { createKeepAwake, type PowerBlocker } from "./keepAwake";

/** A stand-in for Electron's powerSaveBlocker that records what it was asked to do. */
function fakeBlocker() {
  const started = new Set<number>();
  const calls: string[] = [];
  let next = 1;
  const blocker: PowerBlocker = {
    start: () => {
      const id = next++;
      started.add(id);
      calls.push(`start ${id}`);
      return id;
    },
    stop: (id) => {
      started.delete(id);
      calls.push(`stop ${id}`);
    },
    isStarted: (id) => started.has(id),
  };
  return { blocker, started, calls };
}

it("holds one blocker however often a reply asks, and lets it go once", () => {
  const { blocker, started, calls } = fakeBlocker();
  const keepAwake = createKeepAwake(blocker);
  keepAwake.set(true);
  keepAwake.set(true);
  expect(keepAwake.active).toBe(true);
  expect(started.size).toBe(1);

  keepAwake.set(false);
  keepAwake.set(false);
  expect(keepAwake.active).toBe(false);
  expect(started.size).toBe(0);
  expect(calls).toEqual(["start 1", "stop 1"]);
});

it("lets go when the window closes or the app quits, and starts afresh after", () => {
  const { blocker, started, calls } = fakeBlocker();
  const keepAwake = createKeepAwake(blocker);
  keepAwake.set(true);
  keepAwake.release();
  expect(started.size).toBe(0);
  keepAwake.release();
  expect(calls).toEqual(["start 1", "stop 1"]);

  keepAwake.set(true);
  expect(calls.at(-1)).toBe("start 2");
});

it("starts again if the system dropped the blocker on its own", () => {
  const { blocker, started, calls } = fakeBlocker();
  const keepAwake = createKeepAwake(blocker);
  keepAwake.set(true);
  started.clear();
  keepAwake.set(true);
  expect(calls).toEqual(["start 1", "start 2"]);
  keepAwake.set(false);
  expect(calls.at(-1)).toBe("stop 2");
});

it("takes only a real true as a request to stay awake", () => {
  const { blocker, started } = fakeBlocker();
  const keepAwake = createKeepAwake(blocker);
  for (const value of ["true", 1, {}, null, undefined]) {
    keepAwake.set(value);
    expect(started.size).toBe(0);
  }
});
