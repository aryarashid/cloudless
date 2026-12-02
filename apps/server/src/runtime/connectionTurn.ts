import { USE_CONNECTION_TOOL, type ConnectionCardInfo } from "@cloudless/shared";
import type { ToolCallRecord, ToolDefinition } from "../engineTypes.js";
import type { ApprovalDecision, ApprovalPrompt, ConnectionToolHost, ToolExecutionOutcome } from "./agentTools.js";
import type { FoundConnection } from "./connectionConfigs.js";
import {
  chooseConnectionTools, connectionToolBudget, pickConnection, type ChosenConnectionTool, type ConnectionSign,
} from "./connectionPicker.js";
import type { ConnectionManager } from "./connectionRuntime.js";
import type { McpTool } from "./mcpClient.js";
import { redactSecrets } from "./secretRedactor.js";

/**
 * The connections of one turn of one chat.
 *
 * A connection's tools cost the model memory, so none of them is in the turn until the connection
 * is turned on: by the picker, when the message asks for it, or by the model calling
 * `use_connection`. Then as many of its tools as fit a fixed budget join the turn's tool list for
 * the rounds that follow.
 *
 * When the person is asked:
 * - The first time a connection is turned on, a card asks. "Allow" is kept for that exact launch
 *   line, so after it the connection runs with no card, in this chat and every other.
 * - A chat that holds content from outside (a linked folder, a file, a web page, a found workflow)
 *   is the exception. That content could be steering the model, so there each call of a
 *   connection's tool asks, one time, and an "Allow" given there is not kept.
 *
 * Nothing here reads a connection's launch line except to hand it to the manager that starts it.
 */

/** How many connections `use_connection` names in its description. */
export const CONNECTION_NAME_CAP = 12;
/** How many left-out tools a result names. */
const LEFT_OUT_NAMES = 12;
/** Characters of a call's arguments shown on a card. */
const ARGUMENT_DETAIL_CHARS = 600;

export const CONNECTIONS_OFF_MESSAGE = "Connections are switched off in Settings.";
export const CONNECTIONS_NEED_WEB_MESSAGE = "Connections are off while web access is off, because a connection can reach the internet.";

export interface ConnectionTurnOptions {
  /** The connections found now. Read on every use, so a list that changed mid-turn is followed. */
  found: () => readonly FoundConnection[];
  manager: ConnectionManager;
  /** Why connections may not be used right now, as a sentence for the model, or null when they may. Read on every use. */
  offReason: () => string | null;
  /** Ids of connections switched off in Settings. Read on every use. */
  hiddenIds: () => readonly string[];
  hasGrant: (configHash: string) => boolean;
  addGrant: (configHash: string) => void;
  /**
   * How many times the stored yes for this launch line was taken back. A yes given earlier in the
   * turn holds only while this number is the one it was given under. Read on every use.
   */
  grantRevision: (configHash: string) => number;
  /** True when the chat holds content from outside. Read on every use, since a turn can load some. */
  isMarked: () => boolean;
  requestApproval: (prompt: ApprovalPrompt) => Promise<ApprovalDecision>;
  contextLength: number;
  /** Tokens the turn's other tools take. Read when a connection is turned on. */
  baseToolReserve: () => number;
  /** The person's message, for ranking tools. */
  message: string;
  signal: AbortSignal;
  /** Called when tools join or leave the turn. */
  onToolsChanged: () => void;
  /** Called before anything a connection returned reaches the model. */
  onOutput: () => void;
}

interface InUse {
  /** The connection as it was when the card was shown. This, and not a later read, is what runs. */
  connection: FoundConnection;
  tools: McpTool[];
  chosen: ChosenConnectionTool[];
  leftOut: string[];
  /** Tools the model asked for by name. They keep their place when the list is chosen again. */
  wanted: string[];
  /** Tools the model has called in this turn, by their name in the chat. They stay in the turn. */
  called: Set<string>;
}

function fail(summary: string, error: string): ToolExecutionOutcome {
  return { ok: false, summary: summary.slice(0, 80), content: JSON.stringify({ ok: false, error }) };
}

function declined(what: string): ToolExecutionOutcome {
  return {
    ok: false, denied: true, summary: "Denied by user",
    content: JSON.stringify({ ok: false, denied: true, error: `The user declined ${what}. Do not retry it. Continue without it, or explain what you would need.` }),
  };
}

export class ConnectionTurn implements ConnectionToolHost {
  private readonly inUse = new Map<string, InUse>();
  private readonly byToolName = new Map<string, { entry: InUse; tool: McpTool }>();
  /**
   * Launch lines the person said yes to in this turn, each with the grant revision it was given
   * under. It covers a chat where a yes is not kept, and a yes that could not be saved. "Forget"
   * in Settings raises the revision, so it takes this yes back as well as the stored one.
   */
  private readonly allowedThisTurn = new Map<string, number>();
  /**
   * Every chat name a connection's tool was given in this turn, by connection id and the tool's
   * own name. A name is never given to another tool, also after its tool left the turn, so a call
   * under an old name is refused and never reaches a different connection.
   */
  private readonly givenNames = new Map<string, Map<string, string>>();

  constructor(private readonly options: ConnectionTurnOptions) {}

  /** The connections this turn may turn on: found, of a kind Cloudless can start, and not switched off. */
  offered(): FoundConnection[] {
    if (this.options.offReason() !== null) return [];
    const hidden = new Set(this.options.hiddenIds());
    return this.options.found().filter((connection) => connection.kind === "stdio" && connection.launch && !hidden.has(connection.id));
  }

  /** The names `use_connection` lists: the ones already allowed first, then the rest, each group by name. */
  names(): string[] {
    const offered = this.offered();
    const allowed = offered.filter((connection) => this.options.hasGrant(connection.configHash));
    const others = offered.filter((connection) => !allowed.includes(connection));
    return [...allowed, ...others].slice(0, CONNECTION_NAME_CAP).map((connection) => connection.name);
  }

  /** The connection the person's message asks for, if any: see `pickConnection`. */
  pick(): { connection: FoundConnection; sign: ConnectionSign } | null {
    const picked = pickConnection({
      text: this.options.message,
      marked: this.options.isMarked(),
      connections: this.offered().map((connection) => ({
        name: connection.name,
        allowed: this.options.hasGrant(connection.configHash),
        toolNames: this.options.manager.knownTools(connection)?.map((tool) => tool.name),
        connection,
      })),
    });
    return picked ? { connection: picked.connection.connection, sign: picked.sign } : null;
  }

  /** The definitions of every connection tool in the turn now. */
  toolDefinitions(): ToolDefinition[] {
    return [...this.inUse.values()].flatMap((entry) => entry.chosen.map((tool) => tool.definition));
  }

  /** The names of every connection tool in the turn now. */
  toolNames(): string[] {
    return [...this.byToolName.keys()];
  }

  describe(call: ToolCallRecord): { label: string; detail?: string } | null {
    const known = this.byToolName.get(call.name);
    if (!known) return null;
    return { label: `Using ${known.entry.connection.name}`, detail: redactSecrets(known.tool.name).text.slice(0, 80) };
  }

  async use(args: Record<string, unknown>): Promise<ToolExecutionOutcome> {
    const off = this.options.offReason();
    if (off) return fail("Connections are off", off);
    const asked = typeof args.name === "string" ? args.name.trim() : "";
    const offered = this.offered();
    const connection = this.find(asked, offered);
    if (!connection) {
      const names = offered.slice(0, CONNECTION_NAME_CAP).map((item) => item.name);
      return fail("No such connection", names.length
        ? `There is no connection named "${asked.slice(0, 60)}". The connections are: ${names.join(", ")}.`
        : "There are no connections to use.");
    }
    // The same launch line as before keeps the tools it already has. A changed one starts over, and asks again.
    const existing = this.inUse.get(connection.id);
    const entry = existing && existing.connection.configHash === connection.configHash ? existing : null;
    const snapshot = entry?.connection ?? connection;
    const hash = snapshot.configHash;

    if (!this.allowed(hash)) {
      const kept = !this.options.isMarked();
      const allowed = await this.ask(snapshot, {
        toolName: USE_CONNECTION_TOOL,
        title: `Use the connection "${snapshot.name}"?`,
        label: `Use the connection "${snapshot.name}"`,
        detail: `Set up by ${snapshot.sources.join(", ")}. It runs ${snapshot.program}.`,
      }, { remembered: kept });
      if (!allowed) return declined(`the connection "${snapshot.name}"`);
      if (kept) {
        try {
          this.options.addGrant(hash);
        } catch {
          // The yes could not be saved. It still holds for this turn.
        }
      }
      this.allowedThisTurn.set(hash, this.options.grantRevision(hash));
      // Things can change while a card is open.
      const offNow = this.options.offReason();
      if (offNow) return fail("Connections are off", offNow);
      if (this.options.hiddenIds().includes(snapshot.id)) return fail("Switched off", `The connection "${snapshot.name}" is switched off in Settings.`);
    }
    if (this.options.signal.aborted) return fail("Stopped", "Stopped.");

    let tools = entry?.tools;
    if (!tools) {
      const listed = await this.options.manager.tools(snapshot, this.options.signal);
      // A tool's name and description are the program's own words, and so is its refusal. The
      // model reads them from here on, so the chat is marked now and not at the first call.
      if (listed.heard) this.options.onOutput();
      if (!listed.ok) return fail("Could not connect", redactSecrets(listed.message).text);
      tools = listed.tools;
    }
    const wantedTool = typeof args.tool === "string" ? args.tool.trim() : "";
    const current: InUse = entry ?? { connection: snapshot, tools, chosen: [], leftOut: [], wanted: [], called: new Set() };
    if (wantedTool) {
      // Asked for again, it counts as the newest, which is the one that gets room first.
      current.wanted = current.wanted.filter((name) => name !== wantedTool);
      current.wanted.push(wantedTool);
    }
    const putAway = this.choose(current);
    this.inUse.set(snapshot.id, current);
    this.reindex();
    this.options.onToolsChanged();

    const name = snapshot.name;
    if (!tools.length) return fail("No tools", `The connection "${name}" is on, but it has no tools.`);
    if (!current.chosen.length) {
      return fail("No room for its tools", `The connection "${name}" is on, but none of its ${tools.length} tools fit in this model's memory. Tell the user a model with more memory can use this connection.`);
    }
    const added = current.chosen.map((tool) => tool.name);
    const leftOut = current.leftOut;
    const note = leftOut.length
      ? `${leftOut.length} more of its tools did not fit in this model's memory: ${leftOut.slice(0, LEFT_OUT_NAMES).join(", ")}${leftOut.length > LEFT_OUT_NAMES ? ` and ${leftOut.length - LEFT_OUT_NAMES} more` : ""}. To use one of them, call ${USE_CONNECTION_TOOL} again with this name and "tool" set to the one you need.`
      : undefined;
    if (wantedTool && !current.chosen.some((tool) => tool.tool.name.toLowerCase() === wantedTool.toLowerCase() || tool.name === wantedTool)) {
      return fail("No such tool", tools.some((tool) => tool.name.toLowerCase() === wantedTool.toLowerCase())
        ? `The tool "${wantedTool.slice(0, 80)}" of "${name}" does not fit in this model's memory.`
        : `The connection "${name}" has no tool named "${wantedTool.slice(0, 80)}".`);
    }
    return {
      ok: true,
      summary: `${added.length} tool${added.length === 1 ? "" : "s"} ready`,
      content: JSON.stringify({
        ok: true, connection: name, tools: added, ...(leftOut.length ? { leftOut: leftOut.length, note } : {}),
        ...(putAway.length ? {
          putAway: `To make room, ${putAway.length} tool${putAway.length === 1 ? "" : "s"} of other connections left this chat: ${putAway.slice(0, LEFT_OUT_NAMES).join(", ")}${putAway.length > LEFT_OUT_NAMES ? ` and ${putAway.length - LEFT_OUT_NAMES} more` : ""}. To get one back, call ${USE_CONNECTION_TOOL} with its connection's name and "tool".`,
        } : {}),
        next: "Call one of these tools now.",
      }),
    };
  }

  async call(toolName: string, args: Record<string, unknown>): Promise<ToolExecutionOutcome> {
    const known = this.byToolName.get(toolName);
    if (!known) return fail("Not available here", `"${toolName.slice(0, 80)}" is not a tool of a connection that is on. Call ${USE_CONNECTION_TOOL} first.`);
    const { entry, tool } = known;
    const connection = entry.connection;
    const off = this.blocked(connection);
    if (off) return fail("Connections are off", off);

    // In a chat with outside content every call asks. So does a call whose yes was taken back mid-turn.
    const marked = this.options.isMarked();
    const hash = connection.configHash;
    if (marked || !this.allowed(hash)) {
      let shownArgs = "";
      try {
        shownArgs = redactSecrets(JSON.stringify(args)).text;
      } catch {
        // Nothing to show.
      }
      if (shownArgs.length > ARGUMENT_DETAIL_CHARS) shownArgs = `${shownArgs.slice(0, ARGUMENT_DETAIL_CHARS - 1)}…`;
      const allowed = await this.ask(connection, {
        toolName,
        title: `Let "${connection.name}" run ${tool.name}?`,
        label: `Run ${tool.name} with "${connection.name}"`,
        detail: shownArgs && shownArgs !== "{}" ? `It would send: ${shownArgs}` : "It would send nothing.",
      }, { remembered: !marked, tool: tool.name });
      if (!allowed) return declined(`running ${tool.name} with "${connection.name}"`);
      if (!marked) {
        try {
          this.options.addGrant(hash);
        } catch {
          // The yes could not be saved. It still holds for this turn.
        }
        this.allowedThisTurn.set(hash, this.options.grantRevision(hash));
      }
      const offNow = this.blocked(connection);
      if (offNow) return fail("Connections are off", offNow);
    }
    if (this.options.signal.aborted) return fail("Stopped", "Stopped.");

    entry.called.add(toolName);
    const result = await this.options.manager.call(connection, tool.name, args, this.options.signal);
    this.options.onOutput();
    // What a connection returns is somebody else's text. Anything in it that looks like a key is taken out.
    const text = redactSecrets(result.text).text;
    if (!result.ok) return { ok: false, summary: "The connection reported a problem", content: JSON.stringify({ ok: false, error: text }) };
    return { ok: true, summary: `${connection.name} answered`, content: JSON.stringify({ ok: true, result: text }) };
  }

  /** Whether this launch line may run without a card: a stored yes, or one given in this turn and not taken back since. */
  private allowed(configHash: string): boolean {
    if (this.options.hasGrant(configHash)) return true;
    const given = this.allowedThisTurn.get(configHash);
    return given !== undefined && given === this.options.grantRevision(configHash);
  }

  /** Why this connection may not run right now, or null. */
  private blocked(connection: FoundConnection): string | null {
    const off = this.options.offReason();
    if (off) return off;
    if (this.options.hiddenIds().includes(connection.id)) return `The connection "${connection.name}" is switched off in Settings.`;
    return null;
  }

  private find(asked: string, offered: readonly FoundConnection[]): FoundConnection | null {
    if (!asked) return null;
    const lower = asked.toLowerCase();
    const words = (text: string) => (text.toLowerCase().match(/[a-z0-9]+/g) ?? []).join(" ");
    return offered.find((connection) => connection.name.toLowerCase() === lower)
      ?? offered.find((connection) => words(connection.name) === words(asked) && words(asked) !== "")
      ?? null;
  }

  private async ask(
    connection: FoundConnection,
    prompt: Pick<ApprovalPrompt, "toolName" | "title" | "label" | "detail">,
    card: Pick<ConnectionCardInfo, "remembered" | "tool">,
  ): Promise<boolean> {
    const decision = await this.options.requestApproval({
      ...prompt,
      risk: "connection",
      // Each card is answered on its own. What "Allow" keeps is the stored yes, never a grant for the chat.
      oneTime: true,
      connection: {
        name: connection.name, sources: [...connection.sources], program: connection.program,
        ...(card.tool ? { tool: card.tool } : {}), remembered: card.remembered,
      },
    });
    return decision === "allow" || decision === "allow_always";
  }

  /** A tool that stays in the turn whatever else is asked for: one the model has called, or the last one it named. */
  private stays(entry: InUse, tool: ChosenConnectionTool): boolean {
    if (entry.called.has(tool.name)) return true;
    const last = entry.wanted[entry.wanted.length - 1];
    return last !== undefined && (last === tool.name || last.toLowerCase() === tool.tool.name.toLowerCase());
  }

  /**
   * Picks this connection's tools again. Every connection in the turn shares one budget, and the
   * one asked for now is the one that matters now. So it gets what is free, and at least an even
   * share, and a tool the model named gets all the room it needs. Whatever that takes comes out of
   * the other connections' tools, the least fitting first. A tool that `stays` is never taken.
   * Returns the chat names of the tools that left the turn.
   */
  private choose(entry: InUse): string[] {
    const budget = connectionToolBudget(this.options.contextLength, this.options.baseToolReserve());
    const others = [...this.inUse.values()].filter((other) => other !== entry && other.connection.id !== entry.connection.id);
    let held = 0;
    let fixed = 0;
    for (const other of others) {
      for (const tool of other.chosen) {
        held += tool.cost;
        if (this.stays(other, tool)) fixed += tool.cost;
      }
    }
    const given = this.givenNames.get(entry.connection.id) ?? new Map<string, string>();
    this.givenNames.set(entry.connection.id, given);
    const taken = new Set([...this.givenNames.values()].flatMap((names) => [...names.values()]));
    const share = Math.floor(budget / (others.length + 1));
    const choice = chooseConnectionTools({
      connectionName: entry.connection.name, tools: entry.tools, message: this.options.message,
      budgetTokens: Math.min(budget - fixed, Math.max(budget - held, share)), namedBudgetTokens: budget - fixed, taken, given,
      // What the model has used stays ahead of what only fits the message, and behind what it names.
      wanted: [...[...entry.called].filter((name) => !entry.wanted.includes(name)), ...entry.wanted],
    });
    entry.chosen = choice.chosen;
    entry.leftOut = choice.leftOut;
    for (const tool of choice.chosen) given.set(tool.tool.name, tool.name);

    let over = held + choice.chosen.reduce((sum, tool) => sum + tool.cost, 0) - budget;
    const putAway: string[] = [];
    while (over > 0) {
      // From the connection with the most to give, its tool that fits the message least.
      let from: InUse | null = null;
      let most = 0;
      for (const other of others) {
        const loose = other.chosen.reduce((sum, tool) => sum + (this.stays(other, tool) ? 0 : tool.cost), 0);
        if (loose > most) {
          most = loose;
          from = other;
        }
      }
      if (!from) break;
      const source: InUse = from;
      let at = -1;
      source.chosen.forEach((tool, index) => {
        if (!this.stays(source, tool) && (at < 0 || tool.rank > source.chosen[at]!.rank)) at = index;
      });
      const [gone] = source.chosen.splice(at, 1);
      source.leftOut.unshift(gone!.tool.name);
      over -= gone!.cost;
      putAway.push(gone!.name);
    }
    return putAway;
  }

  private reindex(): void {
    this.byToolName.clear();
    for (const entry of this.inUse.values()) {
      for (const tool of entry.chosen) this.byToolName.set(tool.name, { entry, tool: tool.tool });
    }
  }
}
