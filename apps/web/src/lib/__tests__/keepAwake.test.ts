import { expect, it, vi } from "vitest";

import { anyDownloadActive, createKeepAwakeSync } from "../keepAwake";

it("tells the desktop app only when a reply starts or the last one ends", () => {
  const setKeepAwake = vi.fn(() => Promise.resolve());
  const sync = createKeepAwakeSync(() => ({ setKeepAwake }));

  // Nothing was asked for yet, so there is nothing to let go of.
  sync(false);
  expect(setKeepAwake).not.toHaveBeenCalled();

  sync(true);
  sync(true);
  sync(false);
  sync(false);
  expect(setKeepAwake.mock.calls).toEqual([[true], [false]]);
});

it("does nothing in a browser or an older desktop app", () => {
  expect(() => createKeepAwakeSync(() => undefined)(true)).not.toThrow();
  expect(() => createKeepAwakeSync(() => ({}))(true)).not.toThrow();
});

it("never lets a failed request break the chat, and tries again next time", async () => {
  const setKeepAwake = vi
    .fn<(active: boolean) => Promise<void>>()
    .mockRejectedValueOnce(new Error("Untrusted Cloudless renderer."))
    .mockResolvedValue(undefined);
  const sync = createKeepAwakeSync(() => ({ setKeepAwake }));
  sync(true);
  await Promise.resolve();
  await Promise.resolve();
  // The first ask did not land, so the next reply asks again.
  sync(true);
  expect(setKeepAwake.mock.calls).toEqual([[true], [true]]);

  const throwing = createKeepAwakeSync(() => ({
    setKeepAwake: () => {
      throw new Error("gone");
    },
  }));
  expect(() => throwing(true)).not.toThrow();
});

it("counts a model download as work that keeps the computer awake", () => {
  expect(anyDownloadActive([{ status: "installed" }], [{ status: "not_installed" }])).toBe(false);
  expect(anyDownloadActive([{ status: "installed" }, { status: "downloading" }], [])).toBe(true);
  expect(anyDownloadActive([], [{ status: "verifying" }])).toBe(true);
  expect(anyDownloadActive([{ status: "queued" }])).toBe(true);
  expect(anyDownloadActive([{ status: "error" }])).toBe(false);
});
