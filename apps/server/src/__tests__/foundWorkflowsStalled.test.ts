import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { classifyCommandRisk, executeAgentTool, pathsNamedInCommand, type ApprovalPrompt, type ToolExecutionContext } from "../runtime/agentTools.js";
import {
  checkWorkflowFolder, eligible, folderLimitHolds, FoundWorkflowStore, insideWorkflowRoots, recheckFoundWorkflow, scanFoundWorkflows, WORKFLOW_COMMAND_WARNING,
  WORKFLOW_FOLDER_REFUSALS, WORKFLOW_WRITE_WARNING, workflowScanRoots, writesWorkflowFile,
} from "../runtime/foundWorkflows.js";

/**
 * A drive that stops answering, for example a network folder whose server went away. While `on`
 * is true every look-up of a real path waits until `answer` is called, as a dead drive would.
 */
const drive = vi.hoisted(() => ({
  on: false,
  /** A path whose file details are never given while the drive is silent. Empty: every one is given. */
  silentFile: "",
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
  const stat = (async (...args: Parameters<typeof actual.stat>) => {
    if (drive.on && drive.silentFile && String(args[0]) === drive.silentFile) {
      drive.asked += 1;
      await new Promise<void>((resolve) => drive.waiting.push(resolve));
    }
    return actual.stat(...args);
  }) as typeof actual.stat;
  return { ...actual, realpath, stat, default: { ...actual, realpath, stat } };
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
  drive.silentFile = "";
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

/** Waits until `ready` says yes, for as long as a slow machine may need. */
async function until(ready: () => boolean | Promise<boolean>, ms = 3_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await ready()) && Date.now() < end) await moment(10);
}

/** A time limit far above what a look at a temp folder takes and far below what the tests wait. */
const LIMIT = 250;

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
    // Each look has the short limit of this test, so on a slow machine one may come back empty.
    let found: unknown = null;
    await until(async () => (found = await store.recheck(before.id)) === before);
    expect(found).toBe(before);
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
    // The drive answers: once the scan that was waiting has finished, the next check runs as usual.
    answer();
    await until(async () => {
      now += 60_000;
      store.current();
      await store.idle();
      return store.stats.checks >= 3;
    });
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
    const store = new FoundWorkflowStore({ home, enabled: () => false, folders: () => [pack], limits: { rootsMs: LIMIT } });
    const whole = await workflowScanRoots({ home, extraFolders: [pack] });
    drive.on = true;
    blocking.count = 0;
    const started = Date.now();
    // Two checks at once share each look.
    const [first, second] = await Promise.all([store.scanRoots(), store.scanRoots()]);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(second).toEqual(first);
    // With no answer the folders are listed as written, and the pack itself as well.
    expect(first).toEqual(expect.arrayContaining([shared, path.join(home, ".claude", "skills"), path.join(pack, "skills"), pack]));
    // What is lost until the drive answers: the folder a link leads to.
    expect(first).not.toEqual(whole);
    // One look for the home folder and one for the pack. Nothing inside either was asked.
    expect(drive.asked).toBe(2);
    // Later checks do not wait again, and ask nothing more of a drive that has not answered.
    const again = Date.now();
    for (let check = 0; check < 3; check += 1) expect(await store.scanRoots()).toEqual(first);
    expect(Date.now() - again).toBeLessThan(LIMIT / 2);
    expect(drive.asked).toBe(2);
    expect(blocking.count).toBe(0);
    // The drive answers: a later check has the full list.
    answer();
    let last: string[] = [];
    await until(async () => (last = await store.scanRoots()).join("\n") === whole.join("\n"));
    expect(last).toEqual(whole);
  }, 10_000);
});

describe("the paths a write or a command names", () => {
  /** A home folder that is the working folder, with a link in it that leads into the shared folder. */
  function homeWithNotesLink(): { home: string; shared: string; target: string } {
    const home = homeWithRoasting();
    const shared = path.join(home, ".agents", "skills");
    symlinkSync(shared, path.join(home, "notes"));
    // As written this is no workflow folder and no workflow file. Only the link makes it one.
    return { home, shared, target: path.join(home, "notes", "roasting", "extra.md") };
  }

  it("are looked up beforehand, so the check itself reads no disk", async () => {
    const { home, shared, target } = homeWithNotesLink();
    const store = new FoundWorkflowStore({ home, enabled: () => false, folders: () => [] });
    const roots = await store.scanRoots();
    const command = `cp draft.md ${target}`;
    const named = pathsNamedInCommand(command, { cwd: home, home });
    expect(named).toEqual(expect.arrayContaining([path.join(home, "draft.md"), target]));
    blocking.count = 0;
    const real = await store.realPaths([...named]);
    expect(real.get(target)).toBe(path.join(shared, "roasting", "extra.md"));
    expect(insideWorkflowRoots(target, roots, real)).toBe(true);
    expect(writesWorkflowFile(target, roots, real)).toBe(true);
    expect(classifyCommandRisk(command, { cwd: home, home, workflowRoots: roots, realPaths: real })).toEqual({ highRisk: true, reason: WORKFLOW_COMMAND_WARNING });
    // A path that got no answer is taken as written: its link is not followed.
    expect(insideWorkflowRoots(target, roots, new Map())).toBe(false);
    expect(classifyCommandRisk(command, { cwd: home, home, workflowRoots: roots, realPaths: new Map() }).highRisk).toBe(false);
    expect(blocking.count).toBe(0);
  }, 5_000);

  it("give no answer in a short time while a drive is silent, and at most two looks are left waiting", async () => {
    const { home, target } = homeWithNotesLink();
    const store = new FoundWorkflowStore({ home, enabled: () => false, folders: () => [], limits: { rootsMs: LIMIT } });
    const named = ["one", "two", "three"].map((name) => path.join(home, "drive", name));
    drive.on = true;
    blocking.count = 0;
    const started = Date.now();
    expect((await store.realPaths(named)).size).toBe(0);
    expect(Date.now() - started).toBeLessThan(3_000);
    // The third path was not asked: two looks are waiting.
    expect(drive.asked).toBe(2);
    // While they wait no other path is looked up, and nothing waits again.
    const again = Date.now();
    expect((await store.realPaths([...named, target])).size).toBe(0);
    expect(Date.now() - again).toBeLessThan(LIMIT / 2);
    expect(drive.asked).toBe(2);
    expect(blocking.count).toBe(0);
    // The drive answers: paths are looked up again.
    answer();
    let last = new Map<string, string>();
    await until(async () => (last = await store.realPaths([...named, target])).size === 4);
    expect([...last.keys()]).toEqual([...named, target]);
  }, 10_000);

  it("reach the card of a tool call through that lookup and no other", async () => {
    const { home, target } = homeWithNotesLink();
    const store = new FoundWorkflowStore({ home, enabled: () => false, folders: () => [] });
    const asked: string[][] = [];
    const cards: ApprovalPrompt[] = [];
    const context = (answers: boolean): ToolExecutionContext => ({
      caps: { imageAvailable: false, webAccessEnabled: false, workspacePath: home },
      signal: new AbortController().signal,
      generatedImages: [],
      requestApproval: async (card) => {
        cards.push(card);
        return "deny";
      },
      workflowScanRoots: () => store.scanRoots(),
      workflowRealPaths: async (targets) => {
        asked.push([...targets]);
        return answers ? store.realPaths(targets) : new Map();
      },
    });
    const write = { id: "call_1", name: "workspace_write_file", arguments: JSON.stringify({ path: ".agents/skills/roasting/extra.md", content: "More steps.\n" }) };
    const run = { id: "call_2", name: "workspace_run_command", arguments: JSON.stringify({ command: "cp draft.md notes/roasting/extra.md", purpose: "Copy the draft" }) };

    await executeAgentTool(write, context(true));
    expect(asked.at(-1)).toEqual([path.join(home, ".agents", "skills", "roasting", "extra.md")]);
    expect(cards.at(-1)).toMatchObject({ oneTime: true, highRisk: true, highRiskReason: WORKFLOW_WRITE_WARNING });
    await executeAgentTool(run, context(true));
    expect(asked.at(-1)).toEqual(expect.arrayContaining([target]));
    expect(cards.at(-1)).toMatchObject({ highRisk: true, highRiskReason: WORKFLOW_COMMAND_WARNING });

    // With no answer the link in the command is not followed, so its card has no warning. A check
    // that looked the path up itself would still have one.
    await executeAgentTool(run, context(false));
    expect(cards.at(-1)?.highRisk).toBeUndefined();
    // A write can name no link, the folder tools refuse one, so it is warned about as written.
    await executeAgentTool(write, context(false));
    expect(cards.at(-1)).toMatchObject({ highRisk: true, highRiskReason: WORKFLOW_WRITE_WARNING });
    expect(cards).toHaveLength(4);
  }, 10_000);
});

describe("a folder the person adds while its drive is silent", () => {
  it("is refused in a short time with a line of its own, and the drive is asked once for it", async () => {
    const home = homeWithRoasting();
    const folder = path.join(home, "my-steps");
    mkdirSync(path.join(folder, "plating"), { recursive: true });
    writeFileSync(path.join(folder, "plating", "SKILL.md"), ROASTING.replaceAll("roasting", "plating").replaceAll("Roasting", "Plating"));
    const noAnswer = { ok: false, refused: true, message: WORKFLOW_FOLDER_REFUSALS.noAnswer };

    drive.on = true;
    const started = Date.now();
    expect(await checkWorkflowFolder(folder, { home, limits: { scanMs: 30 } })).toEqual(noAnswer);
    expect(Date.now() - started).toBeLessThan(2_000);
    const asked = drive.asked;
    // Asked again, the same look is waited on. No second call is left with the drive.
    expect(await checkWorkflowFolder(folder, { home, limits: { scanMs: 30 } })).toEqual(noAnswer);
    expect(await new FoundWorkflowStore({ home, enabled: () => true, folders: () => [], limits: { scanMs: 30 } }).checkFolder(folder)).toEqual(noAnswer);
    expect(drive.asked).toBe(asked);

    // Two folders may be left waiting. A third is refused without asking the drive at all.
    expect(await checkWorkflowFolder(path.join(home, "other-steps"), { home, limits: { scanMs: 30 } })).toEqual(noAnswer);
    const two = drive.asked;
    expect(await checkWorkflowFolder(path.join(home, "third-steps"), { home, limits: { scanMs: 30 } })).toEqual(noAnswer);
    expect(drive.asked).toBe(two);

    answer();
    await moment();
    expect(await checkWorkflowFolder(folder, { home })).toEqual({ ok: true, path: folder, count: 1 });
    expect(noAnswer.message).toBe("That folder is not answering. Try again in a moment.");
  }, 10_000);
});

describe("the look that says a linked folder is a Unity project", () => {
  const UNITY = ROASTING.replaceAll("roasting", "unity-lighting").replaceAll("Roasting", "Unity lighting")
    .replace("Use when the user says 'roast'.", "Use in a Unity project.");

  it("is given up after a short time, ends with the turn, and asks a silent drive once", async () => {
    const home = homeWithRoasting();
    const folder = path.join(home, ".agents", "skills", "unity-lighting");
    mkdirSync(folder, { recursive: true });
    writeFileSync(path.join(folder, "SKILL.md"), UNITY);
    const project = path.join(home, "game");
    mkdirSync(path.join(project, "ProjectSettings"), { recursive: true });
    writeFileSync(path.join(project, "ProjectSettings", "ProjectVersion.txt"), "m_EditorVersion: 6000.0.1f1\n");
    const scan = await scanFoundWorkflows({ home });
    const unity = scan.workflows.find((workflow) => workflow.flags.unityOnly);
    expect(unity, "the fixture must be read as a Unity-only workflow").toBeDefined();
    const turn = { workspacePath: project, cardCap: 100_000 };
    expect((await eligible(scan.workflows, turn)).usable).toContain(unity);

    drive.silentFile = path.join(project, "ProjectSettings", "ProjectVersion.txt");
    drive.on = true;
    const started = Date.now();
    // No answer in time: the workflow is held back for this turn, and the others are still usable.
    const late = await eligible(scan.workflows, { ...turn, limits: { recheckMs: 30 } });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(late.held).toEqual([{ workflow: unity, reason: "unity_only" }]);
    expect(late.usable.map((workflow) => workflow.name)).toEqual(["roasting"]);
    expect(await folderLimitHolds("unity", project, { limits: { recheckMs: 30 } })).toBe(false);
    // The drive was asked once. Later looks wait on the same call.
    expect(drive.asked).toBe(1);

    // Stop ends the wait at once, long before the time limit.
    const stop = new AbortController();
    const waiting = eligible(scan.workflows, { ...turn, limits: { recheckMs: 60_000 }, signal: stop.signal });
    await moment(20);
    stop.abort();
    const stopped = Date.now();
    expect((await waiting).held).toEqual([{ workflow: unity, reason: "unity_only" }]);
    expect(Date.now() - stopped).toBeLessThan(1_000);
    expect(drive.asked).toBe(1);

    answer();
    await moment();
    expect((await eligible(scan.workflows, turn)).usable).toContain(unity);
  }, 10_000);
});
