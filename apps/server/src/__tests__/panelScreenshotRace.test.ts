import type * as FsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const hooks = vi.hoisted(() => ({
  beforeStat: null as null | ((target: string) => Promise<void>),
  beforeUnlink: null as null | ((target: string) => Promise<void>),
  failWriteOnce: null as null | Error,
  failUnlinkTarget: null as null | ((target: string) => boolean),
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  return {
    ...actual,
    stat: (async (target: Parameters<typeof actual.stat>[0], options?: Parameters<typeof actual.stat>[1]) => {
      if (typeof target === "string" && hooks.beforeStat) {
        await hooks.beforeStat(target);
      }
      return actual.stat(target, options as never);
    }) as typeof actual.stat,
    unlink: (async (target: Parameters<typeof actual.unlink>[0]) => {
      if (typeof target === "string" && hooks.beforeUnlink) {
        await hooks.beforeUnlink(target);
      }
      if (typeof target === "string" && hooks.failUnlinkTarget?.(target)) {
        const err = Object.assign(new Error(`ENOENT: no such file or directory, unlink '${target}'`), {
          code: "ENOENT",
        });
        throw err;
      }
      return actual.unlink(target);
    }) as typeof actual.unlink,
    open: (async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args);
      if (!hooks.failWriteOnce) return handle;
      const writeError = hooks.failWriteOnce;
      hooks.failWriteOnce = null;
      return Object.assign(handle, {
        writeFile: async () => {
          throw writeError;
        },
      });
    }) as typeof actual.open,
  };
});

import { mkdtemp, readFile, readdir, rm, unlink, utimes, writeFile } from "node:fs/promises";
import { savePanelScreenshot } from "../runtime/browserPreview.js";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j/OcAAAAASUVORK5CYII=",
  "base64",
);
const cleanups: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  hooks.beforeStat = null;
  hooks.beforeUnlink = null;
  hooks.failWriteOnce = null;
  hooks.failUnlinkTarget = null;
  await Promise.all(cleanups.splice(0).map((fn) => fn()));
});

async function tempDir() {
  const dir = await mkdtemp(path.join(tmpdir(), "cloudless-screenshot-race-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

describe("savePanelScreenshot concurrent cleanup resilience", () => {
  it("keeps the newly saved screenshot when an older capture is deleted before pruning", async () => {
    const dir = await tempDir();
    const baseTime = Date.UTC(2030, 0, 1);
    const oldestName = "preview_00000000000000000000000000000000.png";
    for (let i = 0; i < 24; i++) {
      const name = `preview_${i.toString(16).padStart(32, "0")}.png`;
      const full = path.join(dir, name);
      await writeFile(full, png);
      const t = new Date(baseTime + i * 1_000);
      await utimes(full, t, t);
    }

    // Simulate StorageManager hygiene deleting the oldest preview file right before pruning runs.
    let removedConcurrently = false;
    hooks.beforeUnlink = async (target) => {
      if (!removedConcurrently && path.basename(target) === oldestName) {
        removedConcurrently = true;
        hooks.beforeUnlink = null;
        await unlink(target);
      }
    };

    const url = await savePanelScreenshot(dir, "preview", png);
    expect(url).toMatch(/^\/api\/images\/preview_[0-9a-f]{32}$/);
    const savedPath = path.join(dir, path.basename(url) + ".png");
    expect(await readFile(savedPath)).toEqual(png);
    const remaining = await readdir(dir);
    expect(remaining).toContain(path.basename(url) + ".png");
    expect(remaining).not.toContain(oldestName);
    expect(remaining.length).toBe(24);
  });

  it("succeeds when an older capture disappears between directory scan and stat", async () => {
    const dir = await tempDir();
    const vanished = path.join(dir, "device_00000000000000000000000000000001.png");
    await writeFile(vanished, png);

    let deletedBeforeStat = false;
    hooks.beforeStat = async (target) => {
      if (!deletedBeforeStat && target === vanished) {
        deletedBeforeStat = true;
        hooks.beforeStat = null;
        await unlink(target);
      }
    };

    const url = await savePanelScreenshot(dir, "device", png);
    expect(url).toMatch(/^\/api\/images\/device_[0-9a-f]{32}$/);
    expect(await readFile(path.join(dir, path.basename(url) + ".png"))).toEqual(png);
  });

  it("succeeds when an older capture is delete-pending (EPERM) during stat", async () => {
    const dir = await tempDir();
    const pendingDelete = path.join(dir, "preview_00000000000000000000000000000002.png");
    await writeFile(pendingDelete, png);

    hooks.beforeStat = async (target) => {
      if (target === pendingDelete) {
        throw Object.assign(new Error(`EPERM: operation not permitted, stat '${target}'`), { code: "EPERM" });
      }
    };

    const url = await savePanelScreenshot(dir, "preview", png);
    expect(url).toMatch(/^\/api\/images\/preview_[0-9a-f]{32}$/);
    expect(await readFile(path.join(dir, path.basename(url) + ".png"))).toEqual(png);
  });

  it("preserves the original write failure when cleanup unlink of the partial file also fails", async () => {
    const dir = await tempDir();
    hooks.failWriteOnce = Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
    hooks.failUnlinkTarget = (target) => path.dirname(target) === dir;

    await expect(savePanelScreenshot(dir, "preview", png)).rejects.toThrow("ENOSPC");
  });
});
