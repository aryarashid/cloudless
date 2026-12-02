import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FoundWorkflowStore, recheckFoundWorkflow, scanFoundWorkflows, workflowScanRoots } from "../runtime/foundWorkflows.js";

/**
 * A drive that stops answering, for example a network folder whose server went away. While `on`
 * is true every look-up of a real path waits until `answer` is called, as a dead drive would.
 */
const drive = vi.hoisted(() => ({
  on: false,
  asked: 0,
  waiting: [] as Array<() => void>,
}));

/** Looks at the disk that hold the whole server until they answer. `count` is how many were made. */
const blocking = vi.hoisted(() => ({ count: 0 }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const realpathSync = Object.assign(
    ((...args: Parameters<typeof actual.realpathSync>) => {
      blocking.count += 1;
      return actual.realpathSync(...args);
    }) as typeof actual.realpathSync,
    { native: actual.realpathSync.native },
  );
  const statSync = ((...args: Parameters<typeof actual.statSync>) => {
    blocking.count += 1;
    return actual.statSync(...args);
  }) as typeof actual.statSync;
  return { ...actual, realpathSync, statSync, default: { ...actual, realpathSync, statSync } };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const realpath = (async (...args: Parameters<typeof actual.realpath>) => {
    if (drive.on) {
      drive.asked += 1;
      await new Promise<void>((resolve) => drive.waiting.push(resolve));
    }
    return actual.realpath(...args);
  }) as typeof actual.realpath;
  return { ...actual, realpath, default: { ...actual, realpath } };
});

/** The drive answers again: every look-up that was waiting goes on. */
function answer(): void {
  drive.on = false;
  for (const go of drive.waiting.splice(0)) go();
}

const made: string[] = [];

afterEach(() => {
  answer();
  drive.asked = 0;
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const ROASTING = [
  "---", "name: roasting", "description: Pick a plan apart to find its weak points. Use when the user says 'roast'.", "---", "",
  "# Roasting", "", "1. Restate the plan in one line.", "2. List the three weakest points.", "",
].join("\n");

/** A home folder with one workflow in the folder AI apps share. */
function homeWithRoasting(): string {
  const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), "cloudless-stalled-")));
  made.push(base);
  const home = path.join(base, "home");
  const folder = path.join(home, ".agents", "skills", "roasting");
  mkdirSync(folder, { recursive: true });
  writeFileSync(path.join(folder, "SKILL.md"), ROASTING);
  return home;
}

/** Long enough for a timer of a few milliseconds to fire, and for a look that was let go to finish. */
const moment = (ms = 60) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe("a picked workflow whose drive stops answering", () => {
  it("gives up after a short time, uses no workflow, and leaves the list as it was", async () => {
    const scan = await scanFoundWorkflows({ home: homeWithRoasting() });
    const before = scan.workflows[0]!;
    drive.on = true;
    const started = Date.now();
    expect(await recheckFoundWorkflow(scan, before.id, { limits: { recheckMs: 30 } })).toEqual({ workflow: null, changed: false });
    expect(Date.now() - started).toBeLessThan(2_000);
    // Nobody knows the file is gone, so it stays in the list. The next scan decides.
    expect(scan.workflows).toEqual([before]);
  }, 5_000);

  it("asks the drive once while it is silent, however many turns pick the workflow", async () => {
    const scan = await scanFoundWorkflows({ home: homeWithRoasting() });
    const before = scan.workflows[0]!;
    drive.on = true;
    for (let turn = 0; turn < 3; turn += 1) {
      expect((await recheckFoundWorkflow(scan, before.id, { limits: { recheckMs: 20 } })).workflow).toBeNull();
    }
    expect(drive.asked).toBe(1);
    // The drive comes back: the look that was waiting finishes, and the workflow is used again.
    answer();
    await moment();
    expect(await recheckFoundWorkflow(scan, before.id)).toEqual({ workflow: before, changed: false });
  }, 5_000);

  it("stops waiting as soon as the turn is stopped", async () => {
    const scan = await scanFoundWorkflows({ home: homeWithRoasting() });
    const before = scan.workflows[0]!;
    drive.on = true;
    const turn = new AbortController();
    const started = Date.now();
    const looking = recheckFoundWorkflow(scan, before.id, { limits: { recheckMs: 60_000 }, signal: turn.signal });
    await moment(20);
    turn.abort();
    expect(await looking).toEqual({ workflow: null, changed: false });
    expect(Date.now() - started).toBeLessThan(2_000);
    // A turn that was stopped before the look began asks the drive nothing.
    const asked = drive.asked;
    expect(await recheckFoundWorkflow(scan, before.id, { signal: turn.signal })).toEqual({ workflow: null, changed: false });
    expect(drive.asked).toBe(asked);
  }, 5_000);

  it("does the same through the list kept in memory", async () => {
    const store = new FoundWorkflowStore({ home: homeWithRoasting(), enabled: () => true, folders: () => [], limits: { recheckMs: 30 } });
    const before = (await store.fresh()).workflows[0]!;
    drive.on = true;
    expect(await store.recheck(before.id)).toBeNull();
    const turn = new AbortController();
    turn.abort();
    expect(await store.recheck(before.id, turn.signal)).toBeNull();
    answer();
    await moment();
    expect(await store.recheck(before.id)).toBe(before);
  }, 5_000);
});

describe("the check for changed files while a drive is silent", () => {
  it("starts no second scan until the first one has answered", async () => {
    let now = 1_000;
    const store = new FoundWorkflowStore({
      home: homeWithRoasting(), enabled: () => true, folders: () => [], now: () => now, limits: { scanMs: 20, refreshMs: 1_000 },
    });
    const before = (await store.fresh()).workflows;
    expect(before).toHaveLength(1);
    drive.on = true;
    for (let minute = 0; minute < 4; minute += 1) {
      now += 60_000;
      store.current();
      await store.idle();
    }
    // One scan is waiting on the drive. The others did not start, so they hold nothing.
    expect(drive.asked).toBe(1);
    expect(store.current().workflows).toEqual(before);
    // The drive answers: the next check runs as usual.
    answer();
    await moment();
    now += 60_000;
    store.current();
    await store.idle();
    expect(store.stats.checks).toBe(3);
    expect(store.current().workflows).toEqual(before);
  }, 5_000);
});

describe("the folders an approval card checks a write against", () => {
  /** A home folder with a workflow, a link out of it, and a pack that is read only in its `skills` folder. */
  function homeWithLinksAndPack(): { home: string; shared: string; elsewhere: string; pack: string } {
    const home = homeWithRoasting();
    const shared = path.join(home, ".agents", "skills");
    // One app's folder is a link to the shared one, and another leads outside the home folder.
    mkdirSync(path.join(home, ".claude"));
    symlinkSync(shared, path.join(home, ".claude", "skills"));
    const elsewhere = path.join(path.dirname(home), "elsewhere");
    mkdirSync(elsewhere);
    mkdirSync(path.join(home, ".codex"));
    symlinkSync(elsewhere, path.join(home, ".codex", "skills"));
    const pack = path.join(home, "packs", "steps");
    mkdirSync(path.join(pack, "skills"), { recursive: true });
    return { home, shared, elsewhere, pack };
  }

  it("are looked up with no look that holds the server", async () => {
    const { home, shared, elsewhere, pack } = homeWithLinksAndPack();
    const store = new FoundWorkflowStore({ home, enabled: () => false, folders: () => [pack] });
    blocking.count = 0;
    const roots = await store.scanRoots();
    expect(blocking.count).toBe(0);
    // As written and with links followed. The pack itself is not listed: only its `skills` folder is read.
    expect(roots).toEqual(expect.arrayContaining([shared, path.join(home, ".claude", "skills"), elsewhere, path.join(pack, "skills")]));
    expect(roots).not.toContain(pack);
    // The time limit changes nothing while the disk answers.
    expect(roots).toEqual(await workflowScanRoots({ home, extraFolders: [pack] }));
    expect(store.stats).toEqual({ checks: 0, scans: 0 });
  }, 5_000);

  it("still come in a short time while a drive is silent, and the drive is asked once for each folder", async () => {
    const { home, shared, pack } = homeWithLinksAndPack();
    const store = new FoundWorkflowStore({ home, enabled: () => false, folders: () => [pack], limits: { rootsMs: 30 } });
    drive.on = true;
    blocking.count = 0;
    const started = Date.now();
    // Two checks at once share each look.
    const [first, second] = await Promise.all([store.scanRoots(), store.scanRoots()]);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(second).toEqual(first);
    // With no answer the folders are listed as written, and the pack itself as well: it may say more, never a folder less.
    expect(first).toEqual(expect.arrayContaining([shared, path.join(home, ".claude", "skills"), path.join(pack, "skills"), pack]));
    // One look for the home folder and one for the pack. Nothing inside either was asked.
    expect(drive.asked).toBe(2);
    // Later checks do not wait again, and ask nothing more of a drive that has not answered.
    const again = Date.now();
    for (let check = 0; check < 3; check += 1) expect(await store.scanRoots()).toEqual(first);
    expect(Date.now() - again).toBeLessThan(25);
    await moment();
    expect(drive.asked).toBe(2);
    expect(blocking.count).toBe(0);
    // The drive answers: the next check has the full list.
    answer();
    await moment();
    expect(await store.scanRoots()).toEqual(await workflowScanRoots({ home, extraFolders: [pack] }));
  }, 5_000);
});
