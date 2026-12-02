import { FOUND_WORKFLOW_MESSAGES, MAX_HIDDEN_WORKFLOW_IDS } from "@cloudless/shared";
import type { AppSettings, FolderPickOptions, FoundWorkflowsResponse, FoundWorkflowSummary } from "@cloudless/shared";
import { expect, it } from "vitest";

import { createFoundSection } from "../foundSection";
import { FOUND_WORDS } from "../foundWorkflows";

// What the "Found on this computer" part of Settings does when its switches and buttons are used,
// tried against a pretend server and a pretend folder picker.

type Picker = (options?: FolderPickOptions) => Promise<string | null>;

const row = (id: string, title: string, patch: Partial<FoundWorkflowSummary> = {}): FoundWorkflowSummary => ({
  id, title, description: "", source: "shared", status: "ready", enabled: true, ...patch,
});
const cast = [
  row("roasting", "Roasting"),
  row("panel-review", "Panel review", { status: "set_aside", reason: "needs_helpers" }),
  row("deslop", "Deslop"),
];
const listOf = (workflows: FoundWorkflowSummary[], patch: Partial<FoundWorkflowsResponse> = {}): FoundWorkflowsResponse => ({
  enabled: true,
  counts: {
    ready: workflows.filter((entry) => entry.status === "ready").length,
    setAside: workflows.filter((entry) => entry.status !== "ready").length,
    folders: 1,
  },
  folders: [],
  workflows,
  ...patch,
});

/** A promise that waits to be settled by the test. */
function held<T>() {
  let settle!: (value: T) => void;
  const promise = new Promise<T>((resolve) => (settle = resolve));
  return { promise, settle };
}

/** The section wired to a pretend server that remembers what was saved and how often it was read. */
function setUp(start: { found?: FoundWorkflowsResponse | null; pick?: Picker } = {}) {
  const server = {
    found: start.found === undefined ? listOf(cast) : start.found,
    saves: true,
    reads: 0,
    /** Set to make the next saves wait. */
    gate: null as Promise<void> | null,
  };
  const writes: Partial<AppSettings>[] = [];
  const problems: string[] = [];
  const section = createFoundSection({
    list: async () => {
      server.reads += 1;
      return server.found;
    },
    update: async (patch) => {
      writes.push(patch);
      if (server.gate) await server.gate;
      if (!server.saves) return false;
      // Like the real one, the list says a switched-off workflow is set aside.
      const off = patch.hiddenWorkflowIds;
      if (off && server.found) {
        server.found = listOf(
          cast.map((entry) => (off.includes(entry.id) ? { ...entry, enabled: false, status: "set_aside", reason: "turned_off" } : entry)),
          { message: server.found.message },
        );
      }
      return true;
    },
    picker: () => start.pick,
    problem: (text) => problems.push(text),
  });
  return { section, server, writes, problems };
}
const titles = (section: ReturnType<typeof createFoundSection>) => section.state().rows.map((entry) => entry.title);

it("reads the list when Settings opens, and puts the ready workflows first", async () => {
  const { section, server } = setUp();
  expect(section.state()).toEqual({ found: null, rows: [], said: null, typing: false, path: "", busy: false });

  await section.open();
  expect(server.reads).toBe(1);
  expect(section.state().found?.counts).toEqual({ ready: 2, setAside: 1, folders: 1 });
  expect(titles(section)).toEqual(["Deslop", "Roasting", "Panel review"]);
});

it("stays away when the server will not share the list, or cannot be reached", async () => {
  const refused = setUp({ found: null });
  await refused.section.open();
  expect(refused.section.state().found).toBeNull();
  expect(refused.section.state().rows).toEqual([]);

  const down = createFoundSection({
    list: () => Promise.reject(new Error("offline")),
    update: async () => true,
    picker: () => undefined,
    problem: () => undefined,
  });
  await down.open();
  expect(down.state().found).toBeNull();
});

it("drops a read that Settings closed on", async () => {
  const answer = held<FoundWorkflowsResponse | null>();
  const section = createFoundSection({ list: () => answer.promise, update: async () => true, picker: () => undefined, problem: () => undefined });
  const opening = section.open();
  section.close();
  answer.settle(listOf(cast));
  await opening;
  expect(section.state().found).toBeNull();
});

it("tells whoever is watching when something changes, until they stop watching", async () => {
  const { section } = setUp();
  let changes = 0;
  const stop = section.subscribe(() => (changes += 1));
  await section.open();
  expect(changes).toBe(1);
  // What is shown is the same object until the next change, so nothing is drawn twice.
  expect(section.state()).toBe(section.state());
  stop();
  section.type("/home/sam/steps");
  expect(changes).toBe(1);
  expect(section.state().path).toBe("/home/sam/steps");
});

it("writes the workflows switched off when a row's switch moves, each change building on the last", async () => {
  const { section, writes, problems } = setUp();
  await section.open();
  const find = (id: string) => section.state().rows.find((entry) => entry.id === id)!;

  const first = section.toggle([], find("roasting"), false);
  // The row shows the change at once, before the server answers.
  expect(find("roasting")).toMatchObject({ enabled: false, status: "set_aside", reason: "turned_off" });
  await first;
  // The settings on screen may not have caught up, so the next change is handed the same saved list.
  await section.toggle([], find("deslop"), false);
  await section.toggle([], find("roasting"), true);

  expect(writes).toEqual([
    { hiddenWorkflowIds: ["roasting"] },
    { hiddenWorkflowIds: ["roasting", "deslop"] },
    { hiddenWorkflowIds: ["deslop"] },
  ]);
  expect(problems).toEqual([]);
  expect(find("deslop").enabled).toBe(false);
  expect(find("roasting")).toMatchObject({ enabled: true, status: "ready" });
  // Every row is where it was: one that is switched off does not drop down the list.
  expect(titles(section)).toEqual(["Deslop", "Roasting", "Panel review"]);
});

it("starts again from what is saved when a switch could not be saved", async () => {
  const { section, server, writes } = setUp();
  await section.open();
  const find = (id: string) => section.state().rows.find((entry) => entry.id === id)!;

  server.saves = false;
  await section.toggle(["deslop"], find("roasting"), false);
  // The list is read again, so the row goes back to what the server holds.
  expect(find("roasting").enabled).toBe(true);
  expect(server.reads).toBe(2);

  server.saves = true;
  await section.toggle(["deslop"], find("panel-review"), false);
  // The change that failed is not sent again along with the new one.
  expect(writes).toEqual([{ hiddenWorkflowIds: ["deslop", "roasting"] }, { hiddenWorkflowIds: ["deslop", "panel-review"] }]);
});

it("says so and writes nothing when no more workflows can be switched off", async () => {
  const { section, writes, problems } = setUp();
  await section.open();
  const full = Array.from({ length: MAX_HIDDEN_WORKFLOW_IDS }, (_, index) => `w${index}`);
  const before = section.state();

  await section.toggle(full, before.rows[0]!, false);
  expect(writes).toEqual([]);
  expect(problems).toEqual(["That is as many as can be turned off. Turn one back on first."]);
  expect(section.state()).toBe(before);
});

it("switches the whole thing off and on, and reads the list again each time", async () => {
  const { section, server, writes } = setUp();
  await section.open();

  await section.setOn(false);
  await section.setOn(true);
  expect(writes).toEqual([{ foundWorkflowsEnabled: false }, { foundWorkflowsEnabled: true }]);
  expect(server.reads).toBe(3);

  // Not saved: the person was told, and there is nothing new to read.
  server.saves = false;
  await section.setOn(false);
  expect(server.reads).toBe(3);
});

it("sends changes one at a time, in the order they were made", async () => {
  const { section, server, writes } = setUp();
  await section.open();
  const gate = held<void>();
  server.gate = gate.promise;

  const off = section.setOn(false);
  const on = section.setOn(true);
  await Promise.resolve();
  await Promise.resolve();
  // The second change waits for the first to land.
  expect(writes).toEqual([{ foundWorkflowsEnabled: false }]);

  gate.settle();
  await Promise.all([off, on]);
  expect(writes).toEqual([{ foundWorkflowsEnabled: false }, { foundWorkflowsEnabled: true }]);
});

it("adds the folder picked in the desktop app, and passes on what Cloudless says about it", async () => {
  const asked: (FolderPickOptions | undefined)[] = [];
  const { section, server, writes } = setUp({
    pick: async (options) => {
      asked.push(options);
      return "/home/sam/steps";
    },
  });
  await section.open();
  server.found = listOf(cast, { message: FOUND_WORKFLOW_MESSAGES.noneFound });

  const looking = section.look(["/home/sam/other"]);
  // Nothing else can be picked or removed while the picker is open.
  expect(section.state().busy).toBe(true);
  await looking;

  // The picker starts at the home folder with hidden folders on show, so a dot folder can be clicked.
  expect(asked).toEqual([{ startAtHome: true, showHidden: true, title: "Choose a folder with workflows" }]);
  expect(writes).toEqual([{ workflowFolders: ["/home/sam/other", "/home/sam/steps"] }]);
  expect(section.state()).toMatchObject({ said: "No workflows found in that folder", busy: false, typing: false });

  // The server keeps that line until the next folder change. It is not said again after a removal.
  await section.remove(["/home/sam/other", "/home/sam/steps"], "/home/sam/other");
  expect(writes[1]).toEqual({ workflowFolders: ["/home/sam/steps"] });
  expect(section.state()).toMatchObject({ said: null, busy: false });
});

it("writes nothing for a folder that is already there, or for a sixth one", async () => {
  const { section, writes, server } = setUp();
  await section.open();

  await section.add(["/home/sam/steps"], "/home/sam/steps/");
  expect(section.state().said).toBe("Cloudless already looks there");

  const five = ["a", "b", "c", "d", "e"].map((name) => `/home/sam/${name}`);
  await section.add(five, "/home/sam/f");
  expect(section.state().said).toBe("You can add up to 5 folders. Remove one to add another.");

  await section.add([], "   ");
  expect(section.state().said).toBe("Choose a folder first.");
  expect(writes).toEqual([]);
  expect(server.reads).toBe(1);
});

it("opens a box to type the folder when there is no picker, or the picker will not open", async () => {
  const tab = setUp();
  await tab.section.open();
  await tab.section.look([]);
  expect(tab.section.state()).toMatchObject({ typing: true, said: null, busy: false });
  expect(tab.writes).toEqual([]);

  const broken = setUp({ pick: () => Promise.reject(new Error("no window")) });
  await broken.section.open();
  await broken.section.look([]);
  expect(broken.section.state()).toMatchObject({ typing: true, said: FOUND_WORDS.pickerFailed, busy: false });
  expect(broken.writes).toEqual([]);

  // Closing the picker without choosing changes nothing.
  const closed = setUp({ pick: async () => null });
  await closed.section.open();
  const before = { ...closed.section.state() };
  await closed.section.look([]);
  expect(closed.section.state()).toEqual(before);
  expect(closed.writes).toEqual([]);
});

it("adds a typed folder, closing the box when it worked and keeping it when it did not", async () => {
  const { section, server, writes } = setUp();
  await section.open();
  await section.look([]);
  section.type("  /home/sam/steps ");

  // The server found nothing there: the box stays, with the folder still in it, to be put right.
  server.found = listOf(cast, { message: FOUND_WORKFLOW_MESSAGES.noneFound });
  await section.add([], section.state().path);
  expect(writes).toEqual([{ workflowFolders: ["/home/sam/steps"] }]);
  expect(section.state()).toMatchObject({ typing: true, path: "  /home/sam/steps ", said: "No workflows found in that folder" });

  server.found = listOf(cast);
  section.type("/home/sam/more");
  await section.add(["/home/sam/steps"], section.state().path);
  expect(section.state()).toMatchObject({ typing: false, path: "", said: null, busy: false });

  // A save that failed leaves the box as it was, with nothing new read.
  await section.look([]);
  section.type("/home/sam/last");
  server.saves = false;
  const reads = server.reads;
  await section.add([], section.state().path);
  expect(section.state()).toMatchObject({ typing: true, path: "/home/sam/last", said: null, busy: false });
  expect(server.reads).toBe(reads);

  // Cancel empties the box and takes away what was said.
  section.closeForm();
  expect(section.state()).toMatchObject({ typing: false, path: "", said: null });
});
