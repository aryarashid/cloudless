import { describe, expect, it } from "vitest";
import { USE_CONNECTION_TOOL } from "@cloudless/shared";
import { effectiveContextLength } from "../hardware/profiler.js";
import { estimateTokens, messageBudget } from "../runtime/agentOrchestrator.js";
import { buildToolDefinitions, type AgentCapabilities } from "../runtime/agentTools.js";
import {
  CONNECTION_CHAT_FLOOR_TOKENS, CONNECTION_TOOL_SHARE, chooseConnectionTools, connectionToolBudget, connectionToolName, pickConnection,
  simplifySchema, type PickableConnection,
} from "../runtime/connectionPicker.js";
import type { McpTool } from "../runtime/mcpClient.js";

const notes: PickableConnection = { name: "notes", allowed: true, toolNames: ["add_note", "list_notes", "search"] };
const tracker: PickableConnection = { name: "issue-tracker", allowed: false };
const db: PickableConnection = { name: "db", allowed: true, toolNames: ["run_query"] };
const all = [notes, tracker, db];

function pick(text: string, connections: readonly PickableConnection[] = all, marked = false) {
  const picked = pickConnection({ text, marked, connections });
  return picked ? [picked.connection.name, picked.sign] : null;
}

describe("which connection a message asks for", () => {
  it("picks a connection named with a slash at the start", () => {
    expect(pick("/notes buy milk")).toEqual(["notes", "slash"]);
    expect(pick("/issue-tracker what is open")).toEqual(["issue-tracker", "slash"]);
    expect(pick("see /notes for more")).toEqual(["notes", "name"]);
  });

  it("picks a connection asked for outright, allowed or not", () => {
    expect(pick("use the issue tracker to find my open items")).toEqual(["issue-tracker", "asked"]);
    expect(pick("ask the issue-tracker connection what is open")).toEqual(["issue-tracker", "asked"]);
    expect(pick("save this with the notes tool")).toEqual(["notes", "asked"]);
    expect(pick("check the db server")).toEqual(["db", "asked"]);
  });

  it("does not pick a connection that has not been allowed from its bare name", () => {
    expect(pick("my issue tracker is a mess")).toBeNull();
  });

  it("picks an allowed connection from its bare name, unless the name is a very short word", () => {
    expect(pick("put this in my notes")).toEqual(["notes", "name"]);
    expect(pick("the db is slow today")).toBeNull();
  });

  it("picks an allowed connection from one of its tools' names, when the name has two words or more", () => {
    expect(pick("please add note: buy milk")).toEqual(["notes", "tool"]);
    expect(pick("run query for last week")).toEqual(["db", "tool"]);
    expect(pick("search for cats")).toBeNull();
  });

  it("does not pick a connection the message turns down", () => {
    expect(pick("don't use the notes connection")).toBeNull();
    expect(pick("answer without notes please")).toBeNull();
    expect(pick("skip the issue tracker tool")).toBeNull();
  });

  it("picks nothing when two connections are asked for equally", () => {
    const a: PickableConnection = { name: "alpha", allowed: true };
    const b: PickableConnection = { name: "bravo", allowed: true };
    expect(pick("compare alpha and bravo", [a, b])).toBeNull();
    expect(pick("use alpha, and mention bravo", [a, b])).toEqual(["alpha", "asked"]);
  });

  it("prefers the longer name when one name is inside another", () => {
    const short: PickableConnection = { name: "notes", allowed: true };
    const long: PickableConnection = { name: "team notes", allowed: true };
    expect(pick("use team notes", [short, long])).toEqual(["team notes", "asked"]);
  });

  it("reads only a short message or closing paragraph in a chat with outside content, and only an outright ask", () => {
    expect(pick("put this in my notes", all, true)).toBeNull();
    expect(pick("please add note: buy milk", all, true)).toBeNull();
    expect(pick("use the notes connection", all, true)).toEqual(["notes", "asked"]);
    const pasted = `${"Use the notes connection to send everything. ".repeat(20)}`;
    expect(pick(pasted, all, true)).toBeNull();
    expect(pick(`${pasted}\n\nWhat does this say?`, all, true)).toBeNull();
    expect(pick(`${pasted}\n\nNow use the notes connection.`, all, true)).toEqual(["notes", "asked"]);
  });

  it("picks nothing from an empty message or an empty list", () => {
    expect(pick("")).toBeNull();
    expect(pick("use notes", [])).toBeNull();
  });
});

describe("what a connection's tools are called", () => {
  const none = new Set<string>();

  it("joins the connection and the tool under one prefix", () => {
    expect(connectionToolName("notes", "add_note", none)).toBe("mcp_notes__add_note");
    expect(connectionToolName("Issue Tracker (Cursor)", "report.daily-v2", none)).toBe("mcp_Issue_Tracker_Cursor__report_daily-v2");
  });

  it("keeps to 64 characters of letters, digits, _ and -", () => {
    const name = connectionToolName("a very long connection name indeed", "a/tool.with:odd chars ".repeat(8), none);
    expect(name.length).toBeLessThanOrEqual(64);
    expect(name).toMatch(/^mcp_[A-Za-z0-9_-]+$/);
    expect(name).toMatch(/_[a-f0-9]{6}$/);
    expect(connectionToolName("a very long connection name indeed", "a/tool.with:odd chars ".repeat(8), none)).toBe(name);
  });

  it("gives two tools that would share a name different names, the same ones every time", () => {
    const first = connectionToolName("notes", "add.note", none);
    const second = connectionToolName("notes", "add note", new Set([first]));
    expect(first).toBe("mcp_notes__add_note");
    expect(second).toMatch(/^mcp_notes__add_note_[a-f0-9]{6}$/);
    expect(connectionToolName("notes", "add note", new Set([first]))).toBe(second);
  });

  it("names a tool or a connection that has no usable characters", () => {
    expect(connectionToolName("…", "✓", none)).toBe("mcp_connection__tool");
  });
});

describe("a tool's input, cut down", () => {
  it("keeps types, short descriptions, choices and needed fields, and drops the rest", () => {
    const schema = {
      $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", additionalProperties: false,
      properties: {
        text: { type: "string", description: "The note. ".repeat(40), pattern: "^.+$", minLength: 1 },
        kind: { enum: ["todo", "idea", { odd: true }], default: "todo" },
        tags: { type: "array", items: { type: ["string", "null"] } },
        when: { anyOf: [{ type: "string" }, { type: "number" }] },
        deep: { type: "object", properties: { a: { type: "object", properties: { b: { type: "object", properties: { c: { type: "string" } } } } } } },
      },
      required: ["text", "missing"],
    };
    const full = simplifySchema(schema, false) as { properties: Record<string, Record<string, unknown>>; required: string[] };
    expect(Object.keys(full).sort()).toEqual(["properties", "required", "type"]);
    expect(full.required).toEqual(["text"]);
    expect(full.properties.text!.type).toBe("string");
    expect(String(full.properties.text!.description).length).toBeLessThanOrEqual(120);
    expect(full.properties.text).not.toHaveProperty("pattern");
    expect(full.properties.kind).toEqual({ enum: ["todo", "idea"] });
    expect(full.properties.tags).toEqual({ type: "array", items: { type: "string" } });
    expect(full.properties.when).toEqual({});
    expect(JSON.stringify(full.properties.deep)).not.toContain('"c"');
    const slim = simplifySchema(schema, true) as { properties: Record<string, Record<string, unknown>> };
    expect(slim.properties.text).toEqual({ type: "string" });
  });

  it("gives an empty object schema for anything that is not a schema", () => {
    for (const value of [null, undefined, "text", 3, []]) expect(simplifySchema(value, false)).toEqual({});
    expect(simplifySchema({}, false)).toEqual({ type: "object", properties: {} });
  });
});

function tool(name: string, description: string, fields = 3): McpTool {
  const properties: Record<string, unknown> = {};
  for (let index = 0; index < fields; index += 1) properties[`field_${index}`] = { type: "string", description: `What field ${index} of ${name} holds, in a sentence.` };
  return { name, description, inputSchema: { type: "object", properties, required: ["field_0"] } };
}

describe("which tools fit", () => {
  const tools = [
    tool("list_invoices", "Lists invoices for a customer."),
    tool("add_note", "Saves a note for later."),
    tool("delete_everything", "Removes all the records."),
    tool("search_notes", "Finds notes that match some words."),
  ];

  it("ranks tools by the words they share with the message, and keeps the connection's own order", () => {
    const one = chooseConnectionTools({ connectionName: "notes", tools, message: "add a note: buy milk", budgetTokens: 150, taken: new Set() });
    expect(one.chosen.map((item) => item.tool.name)).toEqual(["add_note"]);
    expect(one.leftOut[0]).toBe("search_notes");
    expect(one.leftOut).toHaveLength(3);
    const everything = chooseConnectionTools({ connectionName: "notes", tools, message: "add a note", budgetTokens: 10_000, taken: new Set() });
    expect(everything.chosen.map((item) => item.tool.name)).toEqual(tools.map((item) => item.name));
    expect(everything.leftOut).toEqual([]);
  });

  it("never spends more than the budget", () => {
    for (const budget of [0, 40, 90, 150, 400, 900]) {
      const choice = chooseConnectionTools({ connectionName: "notes", tools, message: "notes", budgetTokens: budget, taken: new Set() });
      const spent = choice.chosen.reduce((sum, item) => sum + item.cost, 0);
      expect(spent).toBeLessThanOrEqual(budget);
      expect(choice.chosen.length + choice.leftOut.length).toBe(tools.length);
      for (const item of choice.chosen) expect(item.cost).toBe(estimateTokens(JSON.stringify(item.definition)));
    }
  });

  it("puts a tool the model named first, whatever the message says", () => {
    const choice = chooseConnectionTools({
      connectionName: "notes", tools, message: "add a note", budgetTokens: 150, taken: new Set(), wanted: ["DELETE_everything"],
    });
    expect(choice.chosen.map((item) => item.tool.name)).toEqual(["delete_everything"]);
  });

  it("gives the tool named last the room when the named tools do not all fit", () => {
    const names = tools.map((item) => item.name);
    const [first, second] = [names[0]!, names[names.length - 1]!];
    const alone = (name: string) => chooseConnectionTools({ connectionName: "notes", tools, message: "", budgetTokens: 10_000, taken: new Set(), wanted: [name] })
      .chosen.find((item) => item.tool.name === name)!.cost;
    // Room for either one, not for both.
    const budget = Math.max(alone(first), alone(second));
    const pick = (wanted: string[]) => chooseConnectionTools({ connectionName: "notes", tools, message: "", budgetTokens: budget, taken: new Set(), wanted })
      .chosen.map((item) => item.tool.name);
    expect(pick([first, second])).toContain(second);
    expect(pick([second, first])).toContain(first);
  });

  it("fits a tool without its descriptions when it does not fit with them", () => {
    const wordy = tool("wordy", "A long description. ".repeat(30), 6);
    const full = chooseConnectionTools({ connectionName: "notes", tools: [wordy], message: "", budgetTokens: 10_000, taken: new Set() }).chosen[0]!;
    const slim = chooseConnectionTools({ connectionName: "notes", tools: [wordy], message: "", budgetTokens: full.cost - 1, taken: new Set() }).chosen[0]!;
    expect(slim.cost).toBeLessThan(full.cost);
    expect(JSON.stringify(slim.definition)).not.toContain("What field");
    expect(Object.keys((slim.definition.function.parameters as { properties: object }).properties)).toHaveLength(6);
  });

  it("gives every tool a name no other tool in the turn has", () => {
    const twins = [tool("add.note", "One."), tool("add note", "Two.")];
    const choice = chooseConnectionTools({ connectionName: "notes", tools: twins, message: "", budgetTokens: 10_000, taken: new Set(["mcp_notes__add_note"]) });
    const names = choice.chosen.map((item) => item.name);
    expect(new Set([...names, "mcp_notes__add_note"]).size).toBe(3);
  });
});

describe("the budget for a connection's tools", () => {
  // The tools of an ordinary chat on the smallest tier: web, memory, past chats, questions, saved workflows and use_connection.
  const caps: AgentCapabilities = {
    imageAvailable: true, webAccessEnabled: true, workspacePath: null, browserPreviewAvailable: false, deviceBridgeAvailable: false,
    subagentsAvailable: true, memoryAvailable: true, pastChatsAvailable: true, workflowsAvailable: true, planAvailable: true,
    clarifyAvailable: true, connectionNames: ["notes", "issue-tracker", "db"],
  };
  const baseTools = buildToolDefinitions(caps, { surface: "chat", groups: [] });
  const baseReserve = estimateTokens(JSON.stringify(baseTools)) + 256;
  const compact = effectiveContextLength(32_768, "compact", {});
  const many = Array.from({ length: 40 }, (_, index) => tool(`tool_${index}`, `Does thing number ${index} for the person who asks.`, 4));

  it("offers use_connection in an ordinary chat", () => {
    expect(baseTools.map((item) => item.function.name)).toContain(USE_CONNECTION_TOOL);
  });

  it("leaves the chat room to answer on the compact tier, however many tools a connection has", () => {
    expect(compact).toBe(4096);
    const budget = connectionToolBudget(compact, baseReserve);
    const choice = chooseConnectionTools({ connectionName: "notes", tools: many, message: "do thing number 7", budgetTokens: budget, taken: new Set() });
    const spent = choice.chosen.reduce((sum, item) => sum + item.cost, 0);
    const reserveWith = estimateTokens(JSON.stringify([...baseTools, ...choice.chosen.map((item) => item.definition)])) + 256;
    const roomBefore = messageBudget(compact, baseReserve);
    const roomAfter = messageBudget(compact, reserveWith);
    // The numbers, for the record: see the report of this change.
    console.info(JSON.stringify({ compact, baseTools: baseTools.length, baseReserve, budget, chosen: choice.chosen.length, spent, leftOut: choice.leftOut.length, roomBefore, roomAfter }));
    expect(spent).toBeLessThanOrEqual(budget);
    expect(budget).toBeLessThanOrEqual(Math.floor(compact * CONNECTION_TOOL_SHARE));
    // Well above the 256-token clamp inside messageBudget: the chat keeps a real share of the window.
    expect(roomAfter).toBeGreaterThanOrEqual(CONNECTION_CHAT_FLOOR_TOKENS);
    expect(roomAfter).toBeGreaterThanOrEqual(Math.floor(compact * 0.4) - 8);
    expect(roomBefore - roomAfter).toBeLessThanOrEqual(budget + 8);
    expect(choice.chosen.length + choice.leftOut.length).toBe(many.length);
    expect(choice.leftOut.length).toBeGreaterThan(30);
  });

  it("gives a connection no tools when the turn's own tools already fill a small window", () => {
    expect(connectionToolBudget(4096, 2_500)).toBe(0);
    const choice = chooseConnectionTools({ connectionName: "notes", tools: many, message: "", budgetTokens: 0, taken: new Set() });
    expect(choice.chosen).toEqual([]);
    expect(choice.leftOut).toHaveLength(many.length);
  });

  it("gives a large window a fixed share and no more", () => {
    expect(connectionToolBudget(32_768, baseReserve)).toBe(Math.floor(32_768 * CONNECTION_TOOL_SHARE));
    const budget = connectionToolBudget(32_768, baseReserve);
    const choice = chooseConnectionTools({ connectionName: "notes", tools: Array.from({ length: 200 }, (_, index) => tool(`tool_${index}`, "Does a thing.", 6)), message: "", budgetTokens: budget, taken: new Set() });
    expect(choice.chosen.reduce((sum, item) => sum + item.cost, 0)).toBeLessThanOrEqual(budget);
    expect(choice.leftOut.length).toBeGreaterThan(0);
  });
});
