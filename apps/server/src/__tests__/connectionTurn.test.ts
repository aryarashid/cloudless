import { describe, expect, it } from "vitest";
import { USE_CONNECTION_TOOL } from "@cloudless/shared";
import { mergeConnections, type FoundConnection } from "../runtime/connectionConfigs.js";
import { connectionToolBudget } from "../runtime/connectionPicker.js";
import type { ConnectionManager } from "../runtime/connectionRuntime.js";
import { ConnectionTurn } from "../runtime/connectionTurn.js";
import { estimateTokens } from "../runtime/agentOrchestrator.js";
import type { McpTool } from "../runtime/mcpClient.js";

/** A small model: the whole window is this many tokens. */
const SMALL_WINDOW = 4_096;

function connections(names: readonly string[]): FoundConnection[] {
  return mergeConnections([{
    source: { key: "cursor", app: "Cursor" },
    entries: names.map((name) => ({ name, kind: "stdio" as const, launch: { command: `${name}-server`, args: [], env: {}, expand: "none" as const } })),
  }]);
}

function tools(count: number): McpTool[] {
  return Array.from({ length: count }, (_, index) => ({
    name: `tool_${index}`, description: "", inputSchema: { type: "object", properties: { text: { type: "string" } } },
  }));
}

/** A turn over connections that are already allowed, each with `count` small tools, and nothing started for real. */
function turn(names: readonly string[], count = 40) {
  const found = connections(names);
  const calls: string[] = [];
  const manager = {
    tools: async () => ({ ok: true, tools: tools(count), message: "", heard: true }),
    call: async (connection: FoundConnection, tool: string) => {
      calls.push(`${connection.name}.${tool}`);
      return { ok: true, text: "done" };
    },
    knownTools: () => null,
  } as unknown as ConnectionManager;
  const made = new ConnectionTurn({
    found: () => found, manager, offReason: () => null, hiddenIds: () => [], hasGrant: () => true, addGrant: () => undefined,
    grantRevision: () => 0, isMarked: () => false, requestApproval: async () => "allow", contextLength: SMALL_WINDOW,
    baseToolReserve: () => 0, message: "", signal: new AbortController().signal, onToolsChanged: () => undefined, onOutput: () => undefined,
  });
  const use = async (name: string, tool?: string) => {
    const outcome = await made.use({ name, ...(tool ? { tool } : {}) });
    return { ok: outcome.ok, ...(JSON.parse(outcome.content) as { tools?: string[]; error?: string; putAway?: string }) };
  };
  const cost = () => made.toolDefinitions().reduce((sum, definition) => sum + estimateTokens(JSON.stringify(definition)), 0);
  const of = (name: string) => made.toolNames().filter((tool) => tool.startsWith(`mcp_${name}__`));
  return { turn: made, use, cost, of, calls, budget: connectionToolBudget(SMALL_WINDOW, 0) };
}

describe("several connections in one turn of a small model", () => {
  it("gives the first connection every tool that fits, and no more", async () => {
    const { use, cost, of, budget } = turn(["alpha"]);
    const first = await use("alpha");
    expect(first.ok).toBe(true);
    expect(of("alpha").length).toBeGreaterThan(4);
    expect(of("alpha").length).toBeLessThan(40);
    expect(cost()).toBeLessThanOrEqual(budget);
    expect(first.putAway).toBeUndefined();
  });

  it("makes room for a second connection by taking tools from the first", async () => {
    const { use, cost, of, budget } = turn(["alpha", "beta"]);
    await use("alpha");
    const before = of("alpha").length;

    const second = await use("beta", "tool_0");
    expect(second.error).toBeUndefined();
    expect(second.ok).toBe(true);
    expect(of("beta")).toContain("mcp_beta__tool_0");
    // The second gets about an even share, and the first keeps the rest.
    expect(of("beta").length).toBeGreaterThan(1);
    expect(of("alpha").length).toBeGreaterThan(1);
    expect(of("alpha").length).toBeLessThan(before);
    expect(cost()).toBeLessThanOrEqual(budget);
    // The model is told which tools left, and how to get one back.
    expect(second.putAway).toContain(`${before - of("alpha").length} tool`);
    expect(second.putAway).toContain("mcp_alpha__tool_");
    expect(second.putAway).toContain(USE_CONNECTION_TOOL);
  });

  it("gives a second connection room when it is asked for without a tool's name", async () => {
    const { use, cost, of, budget } = turn(["alpha", "beta"]);
    await use("alpha");
    const second = await use("beta");
    expect(second.ok).toBe(true);
    expect(of("beta").length).toBeGreaterThan(1);
    expect(cost()).toBeLessThanOrEqual(budget);
  });

  it("never takes a tool the model has called, or the last one it named", async () => {
    const { turn: made, use, cost, of, calls, budget } = turn(["alpha", "beta", "gamma"]);
    await use("alpha");
    // The last tools listed are the first to go, so these two are the ones at risk.
    const used = of("alpha").at(-1)!;
    expect((await made.call(used, {})).ok).toBe(true);
    expect(calls).toEqual([`alpha.${used.replace("mcp_alpha__", "")}`]);
    await use("alpha", "tool_39");
    expect(of("alpha")).toContain("mcp_alpha__tool_39");

    await use("beta");
    await use("gamma", "tool_7");
    expect(of("gamma")).toContain("mcp_gamma__tool_7");
    expect(of("alpha")).toContain(used);
    expect(of("alpha")).toContain("mcp_alpha__tool_39");
    expect(of("beta").length).toBeGreaterThan(0);
    expect(cost()).toBeLessThanOrEqual(budget);
  });

  it("says a tool that left is not there, and brings it back when asked", async () => {
    const { turn: made, use, of } = turn(["alpha", "beta"]);
    await use("alpha");
    const all = of("alpha");
    await use("beta");
    const gone = all.find((name) => !of("alpha").includes(name))!;
    expect(gone).toBeDefined();
    const refused = await made.call(gone, {});
    expect(refused.ok).toBe(false);
    expect(refused.content).toContain(USE_CONNECTION_TOOL);

    const back = await use("alpha", gone.replace("mcp_alpha__", ""));
    expect(back.ok).toBe(true);
    expect(of("alpha")).toContain(gone);
    expect((await made.call(gone, {})).ok).toBe(true);
  });

  it("gives a tool one name for the whole turn, and never hands that name to another connection", async () => {
    // Both names come out the same in a tool's name, so the second connection's tools get a suffix.
    const { turn: made, use, calls } = turn(["team.notes", "team_notes"]);
    const owners = new Map<string, string>();
    const check = () => {
      for (const name of made.toolNames()) {
        const owner = made.describe({ id: "call", name, arguments: "{}" })!.label;
        expect(owners.get(name) ?? owner).toBe(owner);
        owners.set(name, owner);
      }
    };
    await use("team.notes");
    check();
    const first = made.toolNames();
    expect(first).toContain("mcp_team_notes__tool_0");
    // Each step here moves tools in and out of the turn.
    for (const [name, tool] of [["team_notes"], ["team_notes"], ["team.notes"], ["team_notes", "tool_0"], ["team_notes"], ["team.notes", "tool_30"], ["team_notes"]] as const) {
      await use(name, tool);
      check();
    }
    expect(new Set(owners.values())).toEqual(new Set(["Using team.notes", "Using team_notes"]));
    // A name the first connection gave reaches the first connection, or nothing.
    for (const name of first) {
      const outcome = await made.call(name, {});
      if (outcome.ok) expect(calls.at(-1)).toBe(`team.notes.${name.replace("mcp_team_notes__", "")}`);
      else expect(outcome.content).toContain(USE_CONNECTION_TOOL);
    }
    expect(calls.every((call) => call.startsWith("team.notes."))).toBe(true);
  });

  it("settles: asking for each connection again moves nothing more", async () => {
    const { use, of } = turn(["alpha", "beta"]);
    await use("alpha");
    await use("beta");
    const settled = [of("alpha"), of("beta")];
    const again = await use("alpha");
    expect(again.putAway).toBeUndefined();
    await use("beta");
    expect([of("alpha"), of("beta")]).toEqual(settled);
  });
});
