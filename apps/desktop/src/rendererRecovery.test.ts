import path from "node:path";
import { expect, it } from "vitest";
import { databaseRecoveryNotice } from "./databaseNotice";
import { createRendererCrashPolicy, rendererCrashDialog } from "./rendererRecovery";

it("reloads up to the limit within a minute, then asks, and counts afresh once crashes age out", () => {
  let now = 0;
  const policy = createRendererCrashPolicy({ maxReloads: 3, windowMs: 60_000, now: () => now });
  expect([policy.onGone(), policy.onGone({ reason: "crashed" }), policy.onGone({ reason: "oom" })]).toEqual(["reload", "reload", "reload"]);
  expect(policy.onGone({ reason: "crashed" })).toBe("ask");
  expect(policy.onGone({ reason: "crashed" })).toBe("ask");

  // A page that loads and then crashes again a little later is still counted.
  now = 30_000;
  expect(policy.onGone({ reason: "crashed" })).toBe("ask");

  // Once earlier crashes are more than a minute old they no longer count.
  now = 200_000;
  expect(policy.onGone({ reason: "crashed" })).toBe("reload");
});

it("ignores a page that closed normally and starts over after the person reloads", () => {
  const policy = createRendererCrashPolicy({ maxReloads: 1, now: () => 0 });
  expect(policy.onGone({ reason: "clean-exit" })).toBe("ignore");
  expect(policy.onGone({ reason: "killed" })).toBe("reload");
  expect(policy.onGone({ reason: "killed" })).toBe("ask");
  policy.reset();
  expect(policy.onGone({ reason: "killed" })).toBe("reload");
});

it("offers Reload as the default and the Escape choice, and names memory when that was the cause", () => {
  expect(rendererCrashDialog({ reason: "crashed" })).toMatchObject({ buttons: ["Reload", "Quit Cloudless"], defaultId: 0, cancelId: 0 });
  expect(rendererCrashDialog({ reason: "oom" }).detail).toContain("It ran out of memory.");
  expect(rendererCrashDialog().detail).not.toContain("memory");
});

it("describes the kept file only when the server names a plain file in the data folder", () => {
  const dataDir = path.join(path.sep, "data", "Cloudless");
  const notice = databaseRecoveryNotice({ ok: true, databaseRecovered: { backupFile: "cloudless.db.corrupt-2026-12-07T10-00-00-000Z" } }, dataDir);
  expect(notice?.backupPath).toBe(path.join(dataDir, "cloudless.db.corrupt-2026-12-07T10-00-00-000Z"));
  expect(notice?.options.detail).toContain(notice!.backupPath);
  expect(notice?.options.buttons).toEqual(["OK", "Show File"]);

  expect(databaseRecoveryNotice({ ok: true }, dataDir)).toBeNull();
  expect(databaseRecoveryNotice(null, dataDir)).toBeNull();
  for (const backupFile of ["", "../outside", `..${path.sep}x`, path.join("sub", "file"), 42]) {
    expect(databaseRecoveryNotice({ databaseRecovered: { backupFile } }, dataDir), String(backupFile)).toBeNull();
  }
});
