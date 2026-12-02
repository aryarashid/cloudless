import { MAX_HIDDEN_CONNECTION_IDS } from "@cloudless/shared";
import type { AppSettings, ConnectionsResponse, ConnectionSummary, ToolApprovalRequest } from "@cloudless/shared";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";

import { ApprovalCard } from "../../components/chat/ApprovalCard";
import { ConnectionsSettings, ConnectionsView } from "../../components/settings/ConnectionsSection";
import { approvalDecisions } from "../chatStore";
import {
  CONNECTION_WORDS,
  connectionCardWords,
  connectionRowNote,
  connectionStateLabel,
  connectionsStatusLine,
  joinNames,
  readConnectionCard,
  readConnections,
  setConnectionEnabled,
  setUpBy,
  sortConnections,
  withConnectionEnabled,
} from "../connections";
import type { ConnectionsSectionState } from "../connectionsSection";
import { liveToolText, toolSummary } from "../runActivity";

// What a person reads about a connection: the card that asks, the section in Settings, and the
// line under a reply. Every name here is made up.

const ID = (n: number) => `c${n.toString(16).padStart(23, "0")}`;
const row = (n: number, name: string, patch: Partial<ConnectionSummary> = {}): ConnectionSummary => ({
  id: ID(n), name, sources: ["Cursor"], program: "node", state: "ask", enabled: true, ...patch,
});
const cast = [
  row(1, "notes"),
  row(2, "calendar", { state: "allowed", sources: ["Claude", "Cursor"], program: "npx example-calendar" }),
  row(3, "tracker", { state: "off", enabled: false }),
  row(4, "remote board", { state: "unsupported", enabled: false, program: "" }),
];
const listOf = (connections: ConnectionSummary[], patch: Partial<ConnectionsResponse> = {}): ConnectionsResponse => ({
  enabled: true, webAccess: true, connections, ...patch,
});

/** Everything a person can read or have read to them: the text, and the labels, tips and hints. */
const words = (html: string) =>
  [html.replace(/<[^>]*>/g, " "), ...[...html.matchAll(/(?:aria-label|title|placeholder)="([^"]*)"/g)].map((match) => match[1])]
    .join(" ")
    .replaceAll("&#x27;", "'")
    .replaceAll("&quot;", '"')
    .replaceAll("&amp;", "&")
    .replace(/\s+/g, " ")
    .trim();

// ─────────────────────────────────── Words ───────────────────────────────────

it("says 'connection', and names what other apps call it only once", () => {
  const all = Object.values(CONNECTION_WORDS).join(" ");
  expect(all.match(/MCP/g)).toHaveLength(1);
  expect(CONNECTION_WORDS.copy).toContain("MCP servers");
  // Plain words: no long dashes, no shouting, nothing a person would have to look up.
  expect(all).not.toMatch(/[—–]|!|stdio|server process|JSON|protocol|schema/);
  for (const state of ["allowed", "ask", "off", "unsupported"] as const) expect(connectionStateLabel(state)).not.toMatch(/MCP/);
});

it("puts each state in plain words", () => {
  expect(connectionStateLabel("allowed")).toBe("Allowed");
  expect(connectionStateLabel("ask")).toBe("Will ask first");
  expect(connectionStateLabel("off")).toBe("Off");
  expect(connectionStateLabel("unsupported")).toBe("Not supported yet");
  // A state from a newer server reads as the careful one.
  expect(connectionStateLabel("trusted" as never)).toBe("Will ask first");
  expect(connectionStateLabel("constructor" as never)).toBe("Will ask first");
});

it("says which app set a connection up", () => {
  expect(joinNames([])).toBe("");
  expect(joinNames(["Cursor"])).toBe("Cursor");
  expect(joinNames(["Cursor", "Claude"])).toBe("Cursor and Claude");
  expect(joinNames(["Cursor", "Claude", "Zed"])).toBe("Cursor, Claude and Zed");
  expect(setUpBy(["Cursor"])).toBe("Set up by Cursor.");
  expect(setUpBy([])).toBe("Set up by another app.");
  expect(connectionRowNote(cast[1]!)).toBe("Set up by Claude and Cursor. Runs npx example-calendar.");
  expect(connectionRowNote(row(9, "bare", { program: "" }))).toBe("Set up by Cursor.");
  expect(connectionRowNote(cast[3]!)).toBe("Set up by Cursor. It runs somewhere else, which Cloudless cannot use yet.");
});

// ─────────────────────────────────── Readers ───────────────────────────────────

it("reads the list with care and lets nothing else through", () => {
  expect(readConnections(null)).toBeNull();
  expect(readConnections("nope")).toBeNull();
  expect(readConnections([])).toBeNull();
  expect(readConnections({ enabled: true })).toBeNull();

  const read = readConnections({
    enabled: true,
    webAccess: false,
    connections: [
      { id: ID(1), name: "  notes\n\nfor me ", sources: ["Cursor", 7, "", "Claude"], program: "node", state: "allowed", enabled: true,
        command: "/somewhere/secret", args: ["--token", "planted"], env: { KEY: "planted" }, configHash: "abc" },
      { id: ID(1), name: "twice", sources: [], program: "", state: "ask" },
      { id: "not-an-id", name: "bad id", state: "ask" },
      { id: ID(2), name: "", state: "ask" },
      { id: ID(3), name: "new state", sources: "Cursor", program: 5, state: "trusted", enabled: true },
      { id: ID(4), name: "off one", state: "off", enabled: true },
      "junk",
      null,
    ],
  });
  expect(read).toEqual({
    enabled: true,
    webAccess: false,
    connections: [
      { id: ID(1), name: "notes for me", sources: ["Cursor", "Claude"], program: "node", state: "allowed", enabled: true },
      { id: ID(3), name: "new state", sources: [], program: "", state: "ask", enabled: true },
      // Whether a row is on follows from its state, whatever else the answer says.
      { id: ID(4), name: "off one", sources: [], program: "", state: "off", enabled: false },
    ],
  });
  // Nothing of a connection's settings is kept, even when a server sends it.
  expect(JSON.stringify(read)).not.toMatch(/planted|secret|configHash|args|env/);
});

it("cuts long names and long lists", () => {
  const read = readConnections({
    connections: [
      { id: ID(1), name: "n".repeat(500), sources: Array.from({ length: 40 }, (_, i) => `App ${i} ${"x".repeat(100)}`), program: "p".repeat(500), state: "ask" },
      ...Array.from({ length: 400 }, (_, i) => ({ id: ID(i + 2), name: `c${i}`, state: "ask" })),
    ],
  })!;
  expect(read.connections).toHaveLength(200);
  expect(read.connections[0]!.name).toHaveLength(80);
  expect(read.connections[0]!.program).toHaveLength(120);
  expect(read.connections[0]!.sources).toHaveLength(12);
  expect(read.connections[0]!.sources[0]!.length).toBeLessThanOrEqual(40);
  // Missing switches read as on, which is how the server starts.
  expect(read.enabled).toBe(true);
  expect(read.webAccess).toBe(true);
});

it("reads what a card says about its connection", () => {
  expect(readConnectionCard(undefined)).toBeNull();
  expect(readConnectionCard({ name: "" })).toBeNull();
  expect(readConnectionCard({ name: "notes", sources: ["Cursor"], program: "node", remembered: true, env: { KEY: "planted" } })).toEqual({
    name: "notes", sources: ["Cursor"], program: "node", remembered: true,
  });
  // Only a plain true counts as a yes that is kept.
  expect(readConnectionCard({ name: "notes", tool: "add_note", remembered: "yes" })).toEqual({
    name: "notes", sources: [], program: "", tool: "add_note", remembered: false,
  });
});

// ─────────────────────────────────── Settings ───────────────────────────────────

it("says in one line how things stand", () => {
  expect(connectionsStatusLine(listOf(cast))).toBe("3 found, 1 allowed.");
  expect(connectionsStatusLine(listOf([cast[0]!]))).toBe("1 found.");
  expect(connectionsStatusLine(listOf([]))).toBe(CONNECTION_WORDS.noneFound);
  // Only ones that run somewhere else: it does not say "0 found".
  expect(connectionsStatusLine(listOf([cast[3]!]))).toBe("None that Cloudless can use yet.");
  expect(connectionsStatusLine(listOf(cast, { enabled: false }))).toBe(CONNECTION_WORDS.off);
  // Web access off is said with its reason, in one sentence.
  expect(connectionsStatusLine(listOf(cast, { webAccess: false }))).toBe(
    "Connections are off while web access is off, because a connection can reach the internet.",
  );
  // The line goes by the switch the moment it moves, before the list has caught up.
  expect(connectionsStatusLine(listOf(cast), false)).toBe(CONNECTION_WORDS.off);
  expect(connectionsStatusLine(listOf([], { enabled: false }), true)).toBe(CONNECTION_WORDS.looking);
  expect(connectionsStatusLine(listOf(cast), true, false)).toBe(CONNECTION_WORDS.needsWeb);
});

it("lists connections by name, with the ones it cannot use last", () => {
  expect(sortConnections([cast[3]!, cast[0]!, cast[2]!, cast[1]!]).map((entry) => entry.name)).toEqual([
    "calendar", "notes", "tracker", "remote board",
  ]);
});

it("works out the list of switched-off connections", () => {
  expect(setConnectionEnabled([], ID(1), false)).toEqual({ ids: [ID(1)] });
  expect(setConnectionEnabled([ID(1)], ID(1), false)).toEqual({ ids: [ID(1)] });
  expect(setConnectionEnabled([ID(1), ID(2)], ID(1), true)).toEqual({ ids: [ID(2)] });
  // Anything in the saved list that is not an id is dropped on the way.
  expect(setConnectionEnabled(["junk", ID(2)], ID(1), false)).toEqual({ ids: [ID(2), ID(1)] });

  const full = Array.from({ length: MAX_HIDDEN_CONNECTION_IDS }, (_, i) => ID(i + 10));
  expect(setConnectionEnabled(full, ID(1), false)).toEqual({ problem: CONNECTION_WORDS.tooMany });
  // One already in a full list can still be switched back on.
  expect(setConnectionEnabled(full, full[0]!, true)).toEqual({ ids: full.slice(1) });
});

it("shows a switch's new position at once", () => {
  const off = withConnectionEnabled(cast, ID(2), false);
  expect(off[1]).toMatchObject({ state: "off", enabled: false });
  const on = withConnectionEnabled(cast, ID(3), true);
  // Switched back on, it asks first until the list says otherwise.
  expect(on[2]).toMatchObject({ state: "ask", enabled: true });
  // One Cloudless cannot use stays as it is.
  expect(withConnectionEnabled(cast, ID(4), true)[3]).toEqual(cast[3]);
});

const shown = (state: Partial<ConnectionsSectionState>): ConnectionsSectionState => ({ found: null, rows: [], forgetting: null, ...state });
const quiet = { setOn: async () => undefined, toggle: async () => undefined, forget: async () => undefined };
const page = (state: Partial<ConnectionsSectionState>, settings: Partial<AppSettings> = {}) =>
  renderToStaticMarkup(createElement(ConnectionsView, { section: quiet, settings: settings as AppSettings, state: shown(state) }));

it("draws nothing until the server shares the list", () => {
  expect(page({ found: null })).toBe("");
  expect(renderToStaticMarkup(createElement(ConnectionsSettings, { settings: {} as AppSettings, onUpdate: () => undefined }))).toBe("");
});

it("draws each connection with who set it up, its state, a switch and a way to forget it", () => {
  const html = page({ found: listOf(cast), rows: sortConnections(cast) });
  const text = words(html);
  expect(text).toContain("Connections");
  expect(text).toContain("they call them MCP servers");
  expect(text).toContain("3 found, 1 allowed.");
  expect(text).toContain("Set up by Claude and Cursor. Runs npx example-calendar.");
  for (const label of ["Allowed", "Will ask first", "Off", "Not supported yet"]) expect(text).toContain(label);
  // One switch for the section, one for each connection Cloudless can use.
  expect(html.match(/role="switch"/g)).toHaveLength(4);
  expect(text).toContain("Use calendar");
  expect(text).not.toContain("Use remote board");
  // Only one that was allowed can be forgotten.
  expect(html.match(/>Forget</g)).toHaveLength(1);
  expect(text).toContain("Cloudless will ask again before it uses this connection.");
  // No form to add one: nothing to type into, and no button that adds.
  expect(html).not.toMatch(/type="text"|<textarea|placeholder=|Add a/);
});

it("is one quiet line when nothing was found, and keeps the switch when it is off", () => {
  const none = page({ found: listOf([]), rows: [] });
  expect(words(none)).toContain(CONNECTION_WORDS.noneFound);
  expect(none.match(/role="switch"/g)).toHaveLength(1);

  const off = page({ found: listOf(cast), rows: sortConnections(cast) }, { connectionsEnabled: false });
  expect(words(off)).toContain(CONNECTION_WORDS.off);
  expect(off.match(/role="switch"/g)).toHaveLength(1);
  expect(off).not.toContain("calendar");
});

it("says why connections are off while web access is off", () => {
  const html = page({ found: listOf(cast, { webAccess: false }), rows: sortConnections(cast) }, { webAccessEnabled: false });
  expect(words(html)).toContain("Connections are off while web access is off, because a connection can reach the internet.");
});

// ─────────────────────────────────── The card ───────────────────────────────────

const approval = (patch: Partial<ToolApprovalRequest> = {}): ToolApprovalRequest => ({
  id: "ap1", conversationId: "c", toolName: "use_connection", label: 'Use the connection "notes"',
  title: 'Use the connection "notes"?', detail: "Set up by Cursor. It runs node.", risk: "connection",
  connection: { name: "notes", sources: ["Cursor"], program: "node", remembered: true },
  ...patch,
});
const card = (request: ToolApprovalRequest) =>
  renderToStaticMarkup(createElement(ApprovalCard, { approval: request, onDecide: () => Promise.resolve() }));
const buttons = (html: string) =>
  [...html.matchAll(/<button[^>]*>(?:<svg[\s\S]*?<\/svg>)?([^<]*)<\/button>/g)].map((match) =>
    match[1]?.replaceAll("&#x27;", "'").trim(),
  );

it("asks about a connection in plain words, with Allow and Don't allow and nothing wider", () => {
  const html = card(approval());
  const text = words(html);
  expect(text).toContain('Use the connection "notes"?');
  expect(text).toContain("Set up by Cursor. It runs node on this computer.");
  expect(text).toContain("Cloudless does not control what this program does. It may use the internet.");
  expect(text).toContain("If you allow it, Cloudless will not ask again for this connection.");
  expect(text).toContain("This runs a program on your computer.");
  expect(text).not.toMatch(/MCP|server/i);
  expect(buttons(html)).toEqual(["Allow", "Don't allow"]);
  // The server's own detail line is not repeated in a box.
  expect(html).not.toContain("<pre");
});

it("offers a connection a plain yes or no, whatever else the request claims", () => {
  expect(approvalDecisions(approval())).toEqual(["allow", "deny"]);
  expect(approvalDecisions(approval({ canAlwaysAllow: true }))).toEqual(["allow", "deny"]);
  expect(approvalDecisions({ ...approval(), grantKey: "workspace_files" })).toEqual(["allow", "deny"]);
  expect(approvalDecisions(approval({ toolName: "workspace_write_file" }))).toEqual(["allow", "deny"]);
  expect(buttons(card(approval({ canAlwaysAllow: true, toolName: "workspace_write_file" })))).toEqual(["Allow", "Don't allow"]);
});

it("says a yes is not kept in a chat that holds outside content, and shows what one call would send", () => {
  const request = approval({
    toolName: "mcp_notes__add_note",
    title: 'Let "notes" run add_note?',
    detail: 'It would send: {"text":"milk"}',
    connection: { name: "notes", sources: ["Cursor", "Claude"], program: "node", tool: "add_note", remembered: false },
  });
  const html = card(request);
  const text = words(html);
  expect(text).toContain('Let "notes" run add_note?');
  expect(text).toContain("Set up by Cursor and Claude. It runs node on this computer.");
  expect(text).toContain("This chat has read outside content or earlier chats, so Cloudless asks each time here.");
  expect(text).not.toContain("will not ask again");
  expect(text).toContain('It would send: {"text":"milk"}');
  expect(html).toContain("<pre");
  expect(buttons(html)).toEqual(["Allow", "Don't allow"]);
});

it("builds the card's lines only from the few facts it was sent", () => {
  expect(connectionCardWords(approval({ risk: "command" }))).toBeNull();
  expect(connectionCardWords(approval({ connection: undefined }))).toBeNull();
  expect(connectionCardWords(approval({ connection: { name: "notes", sources: [], program: "", remembered: false } }))).toEqual({
    about: "Set up by another app. It runs a program on this computer.",
    program: CONNECTION_WORDS.cardProgram,
    kept: CONNECTION_WORDS.cardEachTime,
    sends: "",
  });
  // A card with no facts about its connection still shows what the server said, and still asks yes or no.
  const bare = card(approval({ connection: undefined }));
  expect(words(bare)).toContain("Set up by Cursor. It runs node.");
  expect(buttons(bare)).toEqual(["Allow", "Don't allow"]);
});

// ─────────────────────────────────── Under a reply ───────────────────────────────────

it("says a connection was used without a tool name", () => {
  const steps = [
    { name: "use_connection", label: "Turning on a connection", detail: "notes", ok: true },
    { name: "mcp_notes__add_note", label: "Using a connection", ok: true },
    { name: "mcp_notes__echo", label: "Using a connection", ok: true },
  ];
  const summary = toolSummary(steps);
  expect(summary.toLowerCase()).toContain("used a connection");
  expect(summary).not.toMatch(/mcp_|add_note|use_connection/);
  expect(liveToolText(steps[0]!)).toBe("Turning on a connection");
  expect(liveToolText(steps[1]!)).toBe("Using a connection");
  expect(liveToolText({ name: "mcp_notes__add_note" })).toBe("Working");
});
