import { MAX_HIDDEN_CONNECTION_IDS } from "@cloudless/shared";
import type { AppSettings, ConnectionsResponse, ConnectionSummary } from "@cloudless/shared";
import { expect, it } from "vitest";

import { CONNECTION_WORDS } from "../connections";
import { createConnectionsSection } from "../connectionsSection";

// What the "Connections" part of Settings does when its switches and its Forget button are used,
// tried against a pretend server. Every name here is made up.

const ID = (n: number) => `c${n.toString(16).padStart(23, "0")}`;
const row = (n: number, name: string, patch: Partial<ConnectionSummary> = {}): ConnectionSummary => ({
  id: ID(n), name, sources: ["Cursor"], program: "node", state: "ask", enabled: true, ...patch,
});
const cast = [row(1, "notes"), row(2, "calendar", { state: "allowed" }), row(3, "tracker")];
const listOf = (connections: ConnectionSummary[], patch: Partial<ConnectionsResponse> = {}): ConnectionsResponse => ({
  enabled: true, webAccess: true, connections, ...patch,
});

/** A promise that waits to be settled by the test. */
function held<T>() {
  let settle!: (value: T) => void;
  const promise = new Promise<T>((resolve) => (settle = resolve));
  return { promise, settle };
}

/** The section wired to a pretend server that remembers what was saved and how often it was read. */
function setUp(start: { found?: ConnectionsResponse | null } = {}) {
  const server = {
    found: start.found === undefined ? listOf(cast) : start.found,
    saves: true,
    forgets: true,
    reads: 0,
    /** Set to make the next saves wait. */
    gate: null as Promise<void> | null,
  };
  const writes: Partial<AppSettings>[] = [];
  const forgotten: string[] = [];
  const problems: string[] = [];
  const restate = (change: (entry: ConnectionSummary) => ConnectionSummary) => {
    if (server.found) server.found = { ...server.found, connections: server.found.connections.map(change) };
  };
  const section = createConnectionsSection({
    list: async () => {
      server.reads += 1;
      return server.found;
    },
    update: async (patch) => {
      writes.push(patch);
      if (server.gate) await server.gate;
      if (!server.saves) return false;
      // Like the real one, the list says a switched-off connection is off, and one switched back on asks first.
      const hidden = patch.hiddenConnectionIds;
      if (hidden) {
        restate((entry) =>
          hidden.includes(entry.id)
            ? { ...entry, state: "off", enabled: false }
            : entry.state === "off" ? { ...entry, state: "ask", enabled: true } : entry,
        );
      }
      if (patch.connectionsEnabled !== undefined && server.found) {
        server.found = { ...server.found, enabled: patch.connectionsEnabled };
      }
      return true;
    },
    forget: async (id) => {
      forgotten.push(id);
      if (!server.forgets) throw new Error("no");
      restate((entry) => (entry.id === id ? { ...entry, state: "ask" } : entry));
      return server.found;
    },
    problem: (text) => problems.push(text),
  });
  return { server, section, writes, forgotten, problems };
}

const names = (section: ReturnType<typeof setUp>["section"]) => section.state().rows.map((entry) => entry.name);

it("reads the list as Settings opens, and shows it by name", async () => {
  const { section, server } = setUp();
  expect(section.state()).toEqual({ found: null, rows: [], forgetting: null });
  let told = 0;
  const stop = section.subscribe(() => (told += 1));
  await section.open();
  expect(server.reads).toBe(1);
  expect(names(section)).toEqual(["calendar", "notes", "tracker"]);
  expect(told).toBeGreaterThan(0);
  stop();
  const before = told;
  await section.open();
  expect(told).toBe(before);
});

it("stays away when the server will not share the list, or cannot be read", async () => {
  const hidden = setUp({ found: null });
  await hidden.section.open();
  expect(hidden.section.state().found).toBeNull();

  const broken = createConnectionsSection({
    list: async () => {
      throw new Error("down");
    },
    update: async () => true,
    forget: async () => null,
    problem: () => undefined,
  });
  await broken.open();
  expect(broken.state()).toEqual({ found: null, rows: [], forgetting: null });
});

it("drops a read that Settings closed on", async () => {
  const gate = held<ConnectionsResponse | null>();
  const section = createConnectionsSection({
    list: (signal) => gate.promise.then((value) => (signal.aborted ? value : value)),
    update: async () => true,
    forget: async () => null,
    problem: () => undefined,
  });
  const opening = section.open();
  section.close();
  gate.settle(listOf(cast));
  await opening;
  expect(section.state().found).toBeNull();
});

it("saves the switch for the whole section and reads the list again", async () => {
  const { section, server, writes } = setUp();
  await section.open();
  await section.setOn(false);
  expect(writes).toEqual([{ connectionsEnabled: false }]);
  expect(server.reads).toBe(2);
  expect(section.state().found?.enabled).toBe(false);

  // Not saved: nothing is read again.
  server.saves = false;
  await section.setOn(true);
  expect(server.reads).toBe(2);
});

it("switches one connection off at once, saves it, and keeps the rows where they are", async () => {
  const { section, server, writes } = setUp();
  await section.open();
  const gate = held<void>();
  server.gate = gate.promise;

  const saving = section.toggle([], section.state().rows[1]!, false);
  // The switch has moved before the server answered.
  expect(section.state().rows[1]).toMatchObject({ name: "notes", state: "off", enabled: false });
  gate.settle();
  await saving;
  expect(writes).toEqual([{ hiddenConnectionIds: [ID(1)] }]);
  expect(names(section)).toEqual(["calendar", "notes", "tracker"]);
  expect(section.state().rows[1]).toMatchObject({ state: "off", enabled: false });
});

it("adds each switch to the last list it asked for, not to a stale saved one", async () => {
  const { section, writes } = setUp();
  await section.open();
  // Two switches moved before the settings on the page caught up: the saved list is still empty for both.
  const first = section.toggle([], section.state().rows[1]!, false);
  const second = section.toggle([], section.state().rows[2]!, false);
  await Promise.all([first, second]);
  expect(writes).toEqual([{ hiddenConnectionIds: [ID(1)] }, { hiddenConnectionIds: [ID(1), ID(3)] }]);

  await section.toggle([ID(1), ID(3)], section.state().rows[1]!, true);
  expect(writes.at(-1)).toEqual({ hiddenConnectionIds: [ID(3)] });
  expect(section.state().rows[1]).toMatchObject({ name: "notes", state: "ask", enabled: true });
});

it("puts a switch back when the change was not saved", async () => {
  const { section, server, writes } = setUp();
  await section.open();
  server.saves = false;
  await section.toggle([], section.state().rows[1]!, false);
  expect(writes).toHaveLength(1);
  // The list was read again and still says the connection is on.
  expect(section.state().rows[1]).toMatchObject({ name: "notes", state: "ask", enabled: true });

  // The next change starts again from what is saved.
  server.saves = true;
  await section.toggle([], section.state().rows[2]!, false);
  expect(writes.at(-1)).toEqual({ hiddenConnectionIds: [ID(3)] });
});

it("says so when too many connections are switched off, and saves nothing", async () => {
  const { section, writes, problems } = setUp();
  await section.open();
  const full = Array.from({ length: MAX_HIDDEN_CONNECTION_IDS }, (_, i) => ID(i + 100));
  await section.toggle(full, section.state().rows[1]!, false);
  expect(problems).toEqual([CONNECTION_WORDS.tooMany]);
  expect(writes).toEqual([]);
  expect(section.state().rows[1]).toMatchObject({ enabled: true });
});

it("forgets that a connection was allowed, so it will ask first again", async () => {
  const { section, server, forgotten } = setUp();
  await section.open();
  const calendar = section.state().rows[0]!;
  expect(calendar.state).toBe("allowed");

  const seen: (string | null)[] = [];
  section.subscribe(() => seen.push(section.state().forgetting));
  await section.forget(calendar);
  expect(forgotten).toEqual([ID(2)]);
  // The button waited while it was sent, and is free again.
  expect(seen).toContain(ID(2));
  expect(section.state().forgetting).toBeNull();
  expect(section.state().rows[0]).toMatchObject({ name: "calendar", state: "ask" });
  // The answer carried the new list, so it was not read again.
  expect(server.reads).toBe(1);
});

it("reads the list again when forgetting sends no list back", async () => {
  const { server } = setUp();
  const reads = { count: 0 };
  const section = createConnectionsSection({
    list: async () => {
      reads.count += 1;
      return server.found;
    },
    update: async () => true,
    forget: async () => null,
    problem: () => undefined,
  });
  await section.open();
  await section.forget(section.state().rows[0]!);
  expect(reads.count).toBe(2);
});

it("says so when a connection could not be forgotten, and leaves it as it was", async () => {
  const { section, server, problems } = setUp();
  await section.open();
  server.forgets = false;
  await section.forget(section.state().rows[0]!);
  expect(problems).toEqual([CONNECTION_WORDS.forgetFailed]);
  expect(section.state().forgetting).toBeNull();
  expect(section.state().rows[0]).toMatchObject({ name: "calendar", state: "allowed" });
});

it("sends changes one at a time, in the order they were made", async () => {
  const { section, server, writes, forgotten } = setUp();
  await section.open();
  const gate = held<void>();
  server.gate = gate.promise;
  const order: string[] = [];
  const a = section.toggle([], section.state().rows[1]!, false).then(() => order.push("toggle"));
  const b = section.forget(section.state().rows[0]!).then(() => order.push("forget"));
  await Promise.resolve();
  // The second waits for the first.
  expect(writes).toHaveLength(1);
  expect(forgotten).toEqual([]);
  gate.settle();
  await Promise.all([a, b]);
  expect(order).toEqual(["toggle", "forget"]);
  expect(forgotten).toEqual([ID(2)]);
});
