import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FoundWorkflowReason, SavedWorkflow } from "@cloudless/shared";
import { FOUND_WORKFLOW_LIMITS, eligible, scanFoundWorkflows, type FoundWorkflow, type HeldWorkflow } from "../runtime/foundWorkflows.js";
import { WORKFLOW_COMMON_WORDS, WORKFLOW_FUNCTION_WORDS } from "../runtime/workflowCommonWords.js";
import {
  WORKFLOW_PICKER_LIMITS, pickWorkflow, type HeldBackWorkflow, type PickableFoundWorkflow, type PickableSavedWorkflow,
} from "../runtime/workflowPicker.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RUNTIME = path.join(HERE, "..", "runtime");

/* ------------------------------------------------------------------------ */
/* The fixture                                                              */
/* ------------------------------------------------------------------------ */

interface FixtureFound {
  name: string;
  description: string;
  body: string;
  nameOnly?: boolean;
  projectOnly?: boolean;
  unityOnly?: boolean;
  setAside?: FoundWorkflowReason;
}

type Chat = "plain" | "project";

interface FixtureLine {
  text: string;
  chat?: Chat;
  expect?: string;
  kind?: "saved";
  heldBack?: FoundWorkflowReason;
  knownMiss?: string;
  note?: string;
}

interface Fixture {
  saved: { name: string; description: string; instructions: string }[];
  found: FixtureFound[];
  mustAttach: FixtureLine[];
  mustNotAttachPlain: FixtureLine[];
  mustNotAttachProject: FixtureLine[];
}

const fixture = JSON.parse(readFileSync(path.join(HERE, "fixtures", "workflow-picker.json"), "utf8")) as Fixture;

/** The card cap the fixture runs with. Every body in it is far shorter. */
const CARD_CAP = 2_000;

function workflowFile(entry: FixtureFound): string {
  return [
    "---", `name: ${entry.name}`, `description: ${entry.description}`,
    ...(entry.nameOnly ? ["disable-model-invocation: true"] : []), "---", "", entry.body, "",
  ].join("\n");
}

/** What a pick comes to, as one word a failing test can print. */
function outcome(result: {
  pick: { kind: string; workflow: { name: string } } | null;
  notUsed: { workflow: { name: string }; reason: string } | null;
}): string {
  if (result.pick && result.notUsed) return "both a pick and a reason";
  if (result.pick) return `${result.pick.kind}:${result.pick.workflow.name}`;
  if (result.notUsed) return `held:${result.notUsed.workflow.name}:${result.notUsed.reason}`;
  return "nothing";
}

const wanted = (line: FixtureLine): string =>
  line.heldBack ? `held:${line.expect}:${line.heldBack}` : `${line.kind ?? "found"}:${line.expect}`;

/**
 * Whether a sentence holds a workflow's name, judged without the picker's own word rules: the
 * first four letters of any part of the name, or a shorter part as a whole word.
 */
function holdsName(text: string, name: string): boolean {
  const lower = text.toLowerCase();
  return name.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).some((part) =>
    part.length >= 4 ? lower.includes(part.slice(0, 4)) : new RegExp(`(^|[^a-z0-9])${part}([^a-z0-9]|$)`).test(lower));
}

const quotedTriggers = (description: string): string[] =>
  [...description.matchAll(/'([^']+)'/g)].map((match) => (match[1] ?? "").toLowerCase());

describe("the picker's fixture", () => {
  let base = "";
  let scanned: FoundWorkflow[] = [];
  const pools: Record<Chat, { usable: FoundWorkflow[]; held: HeldWorkflow[] }> = {
    plain: { usable: [], held: [] }, project: { usable: [], held: [] },
  };
  const saved: SavedWorkflow[] = fixture.saved.map((workflow, index) => ({
    id: `saved-${index + 1}`, ...workflow, createdAt: 1, updatedAt: 1,
  }));

  beforeAll(async () => {
    base = realpathSync(mkdtempSync(path.join(os.tmpdir(), "cloudless-picker-")));
    const home = path.join(base, "home");
    const project = path.join(base, "project");
    mkdirSync(project, { recursive: true });
    for (const entry of fixture.found) {
      const folder = path.join(home, ".agents", "skills", entry.name);
      mkdirSync(folder, { recursive: true });
      writeFileSync(path.join(folder, "SKILL.md"), workflowFile(entry));
    }
    scanned = (await scanFoundWorkflows({ home })).workflows;
    pools.plain = await eligible(scanned, { workspacePath: null, cardCap: CARD_CAP });
    pools.project = await eligible(scanned, { workspacePath: project, cardCap: CARD_CAP });
  });

  afterAll(() => {
    if (base) rmSync(base, { recursive: true, force: true });
  });

  const run = (line: FixtureLine, chat: Chat): string => outcome(pickWorkflow({
    text: line.text, marked: chat === "project", saved, found: pools[chat].usable, held: pools[chat].held,
  }));

  /**
   * The lines the rule gets wrong that are not marked, and the marked lines it now gets right.
   * Both lists must be empty: a miss needs its mark, and a mark that no longer holds must go.
   */
  function grade(lines: FixtureLine[], chatOf: (line: FixtureLine) => Chat, want: (line: FixtureLine) => string): string[] {
    const wrong: string[] = [];
    for (const line of lines) {
      const got = run(line, chatOf(line));
      const passes = got === want(line);
      const short = line.text.length > 90 ? `${line.text.slice(0, 90)}...` : line.text;
      if (!passes && !line.knownMiss) wrong.push(`[${chatOf(line)}] "${short}" gave ${got}, wanted ${want(line)}`);
      if (passes && line.knownMiss) wrong.push(`[${chatOf(line)}] "${short}" passes now, so its knownMiss mark must go`);
    }
    return wrong;
  }

  it("the scanner gives every invented workflow the limits the fixture lists", () => {
    expect(scanned.map((workflow) => workflow.name).sort()).toEqual(fixture.found.map((entry) => entry.name).sort());
    for (const entry of fixture.found) {
      const workflow = scanned.find((item) => item.name === entry.name);
      expect(workflow, entry.name).toBeDefined();
      expect({
        description: workflow?.description, flags: workflow?.flags, status: workflow?.status, reason: workflow?.reason,
      }, entry.name).toEqual({
        description: entry.description,
        flags: { nameOnly: Boolean(entry.nameOnly), projectOnly: Boolean(entry.projectOnly), unityOnly: Boolean(entry.unityOnly) },
        status: entry.setAside ? "set_aside" : "ready",
        reason: entry.setAside,
      });
    }
  });

  it("holds the sentences the decisions ask for", () => {
    const attach = (text: string, chat: Chat) => fixture.mustAttach.find((line) => line.text === text && line.chat === chat);
    expect(attach("I have a merge conflict after rebasing, resolve it", "project")?.expect).toBe("fixing-merge-conflicts");
    expect(attach("Roast my plan to move the team to a four-day week", "plain")?.expect).toBe("roasting");
    expect(fixture.mustAttach.some((line) =>
      line.chat === "plain" && line.expect === "deslop" && /^Can you deslop this paragraph:\n.{200,}/s.test(line.text))).toBe(true);
    expect(attach("/db", "plain")?.expect).toBe("db");
    expect(fixture.mustAttach.some((line) => line.text.startsWith("$db") && line.expect === "db")).toBe(true);
    expect(attach("use the db workflow", "plain")?.expect).toBe("db");
    expect(attach("use the desk-research skill", "plain")).toMatchObject({ expect: "desk-research", heldBack: "other_app" });
    expect(attach("Plan a schema change for the orders table", "project")?.expect).toBe("db");
    expect(fixture.mustAttach.some((line) => line.kind === "saved" && line.expect === "Weekly update")).toBe(true);

    const plain = fixture.mustNotAttachPlain.map((line) => line.text);
    expect(plain).toContain("How long should I roast a chicken?");
    expect(plain).toContain("I want to renovate my kitchen, where do I start?");
    expect(plain.some((text) => /^Summarize this email: .*\broast the vendor on pricing\b/.test(text))).toBe(true);
    // An everyday use of every trigger a description quotes.
    const triggers = fixture.found.flatMap((entry) => quotedTriggers(entry.description));
    expect(triggers.length).toBeGreaterThanOrEqual(6);
    for (const trigger of triggers) {
      expect(plain.some((text) => text.toLowerCase().includes(trigger)), trigger).toBe(true);
    }
    // An everyday use of a one-word name.
    expect(fixture.found.some((entry) => entry.name === "porter" && !entry.setAside && !entry.projectOnly)).toBe(true);
    expect(plain).toContain("the porter at the hotel was rude");
    // A long paste with the words of one name far apart.
    const paste = plain.find((text) => text.length >= 2_000);
    expect(paste).toBeDefined();
    const words = (paste ?? "").toLowerCase().split(/[^a-z0-9]+/);
    const places = ["fixing", "merge", "conflict"].map((word) => words.indexOf(word));
    expect(Math.min(...places)).toBeGreaterThanOrEqual(0);
    const sorted = [...places].sort((a, b) => a - b);
    expect((sorted[1] ?? 0) - (sorted[0] ?? 0)).toBeGreaterThan(40);
    expect((sorted[2] ?? 0) - (sorted[1] ?? 0)).toBeGreaterThan(40);
  });

  it("at least half of the must-attach lines do not hold the workflow's name", () => {
    expect(fixture.mustAttach.length).toBeGreaterThanOrEqual(80);
    const nameless = fixture.mustAttach.filter((line) => !holdsName(line.text, line.expect ?? ""));
    expect(nameless.length * 2).toBeGreaterThanOrEqual(fixture.mustAttach.length);
    // The fixture names only workflows it defines, and says which chat each line is typed in.
    const names = new Set([...fixture.found.map((entry) => entry.name), ...fixture.saved.map((entry) => entry.name)]);
    for (const line of fixture.mustAttach) {
      expect(names.has(line.expect ?? ""), line.text).toBe(true);
      expect(["plain", "project"], line.text).toContain(line.chat);
    }
  });

  it("every must-attach line picks its workflow, or gives the reason it is held back", () => {
    expect(grade(fixture.mustAttach, (line) => line.chat ?? "plain", wanted)).toEqual([]);
  });

  it("reports coverage separately for lines with and without name words", () => {
    const counts = (name: boolean) => {
      const lines = fixture.mustAttach.filter((line) => holdsName(line.text, line.expect ?? "") === name);
      return { passing: lines.filter((line) => run(line, line.chat ?? "plain") === wanted(line)).length, total: lines.length };
    };
    expect({ withName: counts(true), withoutName: counts(false) }).toEqual({
      withName: { passing: 42, total: 44 }, withoutName: { passing: 24, total: 49 },
    });
  });

  it("no must-not line attaches anything in a plain chat", () => {
    expect(grade(fixture.mustNotAttachPlain, () => "plain", () => "nothing")).toEqual([]);
  });

  it("no must-not line attaches anything in a project chat", () => {
    expect(grade(fixture.mustNotAttachProject, () => "project", () => "nothing")).toEqual([]);
  });

  it("a must-attach line picks the same workflow when it is the only one found", () => {
    // Scores do not depend on what else is installed, so a later turn can ask "does this message
    // still match the attached workflow" by passing that one workflow.
    const wrong: string[] = [];
    for (const line of fixture.mustAttach) {
      if (line.knownMiss || line.kind === "saved" || line.heldBack) continue;
      const chat = line.chat ?? "plain";
      const only = pools[chat].usable.filter((workflow) => workflow.name === line.expect);
      const got = outcome(pickWorkflow({ text: line.text, marked: chat === "project", saved: [], found: only }));
      if (got !== wanted(line)) wrong.push(`"${line.text}" gave ${got} alone`);
    }
    expect(wrong).toEqual([]);
  });

  it("every known miss says why, and their number is the one reported", () => {
    const all = [...fixture.mustAttach, ...fixture.mustNotAttachPlain, ...fixture.mustNotAttachProject];
    for (const line of all) {
      if (line.knownMiss !== undefined) expect(line.knownMiss.length, line.text).toBeGreaterThan(20);
    }
    const marked = (lines: FixtureLine[]) => lines.filter((line) => line.knownMiss !== undefined).length;
    expect({
      mustAttach: marked(fixture.mustAttach),
      mustNotAttachPlain: marked(fixture.mustNotAttachPlain),
      mustNotAttachProject: marked(fixture.mustNotAttachProject),
    }).toEqual({ mustAttach: 27, mustNotAttachPlain: 0, mustNotAttachProject: 0 });
    // Every miss attaches nothing. None of them attaches the wrong workflow.
    for (const line of fixture.mustAttach) {
      if (line.knownMiss !== undefined) expect(run(line, line.chat ?? "plain"), line.text).toBe("nothing");
    }
  });
});

/* ------------------------------------------------------------------------ */
/* Each rule on its own, with the workflow put in the list by hand          */
/* ------------------------------------------------------------------------ */

const found = (name: string, description: string, nameOnly = false): PickableFoundWorkflow =>
  ({ id: `found-${name}`, name, description, flags: { nameOnly } });
const savedNamed = (name: string): PickableSavedWorkflow => ({ id: `saved-${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`, name });
const heldBack = (workflow: PickableFoundWorkflow, reason: FoundWorkflowReason): HeldBackWorkflow<PickableFoundWorkflow> =>
  ({ workflow, reason });

interface Pool {
  saved?: PickableSavedWorkflow[];
  found?: PickableFoundWorkflow[];
  held?: HeldBackWorkflow<PickableFoundWorkflow>[];
}

const pickIn = (marked: boolean, text: string, pool: Pool) =>
  pickWorkflow({ text, marked, saved: pool.saved ?? [], found: pool.found ?? [], held: pool.held });
/** A chat with nothing untrusted in it. */
const plain = (text: string, pool: Pool): string => outcome(pickIn(false, text, pool));
/** A chat with a linked folder. */
const linked = (text: string, pool: Pool): string => outcome(pickIn(true, text, pool));

const ROASTING = found("roasting", "Pick a plan apart to find its weak points. Use when the user says 'roast'.");
const DESLOP = found("deslop", "Rewrite text so it no longer reads as machine-written.", true);
const RECAP = found(
  "context-recap",
  "Gather what changed while the user was away and tell it in a few lines. Use when the user says 'bring me up to speed'.",
);
const DB = found(
  "db",
  "Database work: schema, migrations and slow queries. Use when planning a schema change, writing a db migration or reading a slow query plan.",
);
const SQL = found("sql-tuning", "Make a slow SQL query faster. Use when reading a query plan, choosing an index or rewriting a join.");
const MERGE = found("fixing-merge-conflicts", "Use when a git merge or rebase stops on conflicts.");
const COVER = found("cover-letter", "Write a cover letter matched to a job advert and a CV. Use when applying for a job.");
const PORTER = found(
  "porter", "Move code from one language or framework to another, one module at a time. Use when porting or migrating a codebase.",
);
const DESK = found("desk-research", "Run a long, sourced investigation of a question and write up the findings.");
const WEEKLY = savedNamed("Weekly update");

/** Exactly `length` characters of two-letter words, ending in a space. Words that short never count. */
const pad = (length: number): string => `${"ab ".repeat(length).slice(0, length - 1)} `;

describe("trust comes before score (S5)", () => {
  it("a saved workflow named in the message beats a found one, whatever sign the found one has", () => {
    expect(plain("Roast my weekly update", { found: [ROASTING] })).toBe("found:roasting");
    expect(plain("Roast my weekly update", { saved: [WEEKLY], found: [ROASTING] })).toBe("saved:Weekly update");
    expect(plain("/roasting my weekly update", { saved: [WEEKLY], found: [ROASTING] })).toBe("saved:Weekly update");
    expect(linked("Use the roasting workflow on my weekly update", { saved: [WEEKLY], found: [ROASTING] })).toBe("saved:Weekly update");
    // Inside pasted text the person's own name is something they are showing, not asking for.
    expect(linked("Use the roasting workflow:\n\nMy weekly update", { saved: [WEEKLY], found: [ROASTING] })).toBe("found:roasting");
    expect(linked("Use the roasting workflow on this:\n\nA plan for the coast.\n\nUse my weekly update workflow", {
      saved: [WEEKLY], found: [ROASTING],
    })).toBe("saved:Weekly update");
  });

  it("leaves out a saved workflow the message turns down by name", () => {
    for (const text of [
      "Do not use the Weekly update workflow. Make it shorter.",
      "Skip the weekly update workflow and just answer",
      "Answer without the weekly update",
      "Make it shorter, the weekly update workflow is not needed",
    ]) {
      expect(plain(text, { saved: [WEEKLY] }), text).toBe("nothing");
      expect(linked(text, { saved: [WEEKLY] }), text).toBe("nothing");
    }
    // Still an ask: a no somewhere else, a no in an earlier sentence, and a no that asks.
    for (const text of [
      "I don't know how to start my weekly update",
      "No weekly update yet. Write the weekly update for this week.",
      "Don't forget to use the weekly update workflow",
      "Why not use the weekly update workflow here",
    ]) {
      expect(plain(text, { saved: [WEEKLY] }), text).toBe("saved:Weekly update");
    }
    // A found workflow with the same name stays hidden, so turning the saved one down brings in no twin.
    const twin = found("weekly-updates", "Write a weekly status update from a list of finished tasks.");
    expect(linked("Do not use the weekly updates workflow", { saved: [WEEKLY], found: [twin] })).toBe("nothing");
  });

  it("hides a found workflow whose name is a saved one's", () => {
    const twin = found("weekly-updates", "Write a weekly status update from a list of finished tasks.");
    for (const text of ["use the weekly-updates workflow", "/weekly-updates", "Write the weekly updates from this list of finished tasks"]) {
      expect(linked(text, { found: [twin] }), text).toBe("found:weekly-updates");
      expect(linked(text, { saved: [WEEKLY], found: [twin] }), text).toBe("nothing");
    }
    // Held back and hidden: no line about it either.
    expect(plain("/weekly-updates", { held: [heldBack(twin, "other_app")] })).toBe("held:weekly-updates:other_app");
    expect(plain("/weekly-updates", { saved: [WEEKLY], held: [heldBack(twin, "other_app")] })).toBe("nothing");
  });

  it("a description adds at most 2 points, so a stuffed one cannot win on length", () => {
    const stuffed = found("harbour-maps-offline", "Tide tables, port charts, compass, anchor alarm and route planning for sailors.");
    const honest = found("anchor-watch-night", "Sets a drift alarm while the boat is at anchor.");
    const text = "On the harbour approach the tide was odd, the compass spun, the port side dragged and my anchor held through the night while the alarm stayed quiet";
    // One word of the stuffed name and five of its description, against two words of the honest name and one of its description.
    expect(linked(text, { found: [stuffed] })).toBe("found:harbour-maps-offline");
    expect(linked(text, { found: [stuffed, honest] })).toBe("found:anchor-watch-night");
  });

  it("words that add up must sit within 30 words of each other", () => {
    expect(WORKFLOW_PICKER_LIMITS.countWindowWords).toBe(30);
    const maps = found("harbour-maps-offline", "Tide tables for sailors.");
    const spread = (between: number) => ["harbour", ...Array<string>(between).fill("zz"), "tide", "zz", "sailors"].join(" ");
    // The last of the three words is the 30th word, then the 31st.
    expect(linked(spread(26), { found: [maps] })).toBe("found:harbour-maps-offline");
    expect(linked(spread(27), { found: [maps] })).toBe("nothing");
  });

  it("enough shared words pick a found workflow only in a chat with a linked folder, and never a saved one", () => {
    const maps = found("harbour-maps-offline", "Tide tables for sailors.");
    const text = "Is the harbour tide safe for sailors tonight?";
    expect(linked(text, { found: [maps] })).toBe("found:harbour-maps-offline");
    expect(pickIn(true, text, { found: [maps] }).pick?.sign).toBe("count");
    expect(plain(text, { found: [maps] })).toBe("nothing");
    // The person's own workflow needs its full name, in either chat (D5).
    const own = savedNamed("Harbour maps offline");
    expect(plain(text, { saved: [own] })).toBe("nothing");
    expect(linked(text, { saved: [own] })).toBe("nothing");
  });

  it("reads single words from the first 400 characters of a description", () => {
    expect(WORKFLOW_PICKER_LIMITS.descriptionChars).toBe(400);
    const filler = "Does many things for many people in many places. ".repeat(9);
    expect(filler.length).toBeGreaterThan(400);
    const early = found("gadget-quokka", "Feeds the zebra. Feeds the giraffe.");
    const late = found("gadget-quokka", `${filler}Feeds the zebra. Feeds the giraffe.`);
    const text = "Send the gadget to the giraffe house, not the zebra house";
    expect(linked(text, { found: [early] })).toBe("found:gadget-quokka");
    expect(linked(text, { found: [late] })).toBe("nothing");
  });

  it("only the first 4 words of a name count", () => {
    const long = found("tide-port-chart-compass-anchor-alarm-drift", "Helps sailors.");
    expect(linked("Check the tide at the port on the chart", { found: [long] })).toBe("found:tide-port-chart-compass-anchor-alarm-drift");
    expect(linked("The anchor alarm said we drift", { found: [long] })).toBe("nothing");
  });
});

describe("where the picker reads (S6)", () => {
  it("reads only the instruction part in a chat with nothing untrusted in it", () => {
    for (const text of ["Summarize this note: use the roasting workflow on it", "Summarize this note\nuse the roasting workflow on it"]) {
      expect(plain(text, { found: [ROASTING] }), text).toBe("nothing");
      expect(linked(text, { found: [ROASTING] }), text).toBe("found:roasting");
    }
    // A colon inside a time or an address is not the end of the instruction.
    expect(plain("At 10:30 use the roasting workflow", { found: [ROASTING] })).toBe("found:roasting");
  });

  it("reads at most 300 characters of the instruction part", () => {
    const ask = "use the roasting workflow";
    const limit = WORKFLOW_PICKER_LIMITS.instructionChars;
    expect(limit).toBe(300);
    expect(plain(pad(limit - ask.length) + ask, { found: [ROASTING] })).toBe("found:roasting");
    // One character later the last word is cut off, and a cut word is not read.
    expect(plain(pad(limit - ask.length + 1) + ask, { found: [ROASTING] })).toBe("nothing");
    expect(plain(pad(limit) + ask, { found: [ROASTING] })).toBe("nothing");
    expect(linked(pad(limit) + ask, { found: [ROASTING] })).toBe("found:roasting");
  });

  it("reads at most 4,000 characters in a chat with a linked folder", () => {
    const ask = "use the roasting workflow";
    const limit = WORKFLOW_PICKER_LIMITS.markedChars;
    expect(limit).toBe(4_000);
    expect(linked(pad(limit - ask.length) + ask, { found: [ROASTING] })).toBe("found:roasting");
    expect(linked(pad(limit - ask.length + 1) + ask, { found: [ROASTING] })).toBe("nothing");
    expect(linked(pad(limit) + ask, { found: [ROASTING] })).toBe("nothing");
  });

  it("stops reading at a new line that opens with a quote mark or a list marker", () => {
    const pool = { found: [ROASTING, COVER], held: [heldBack(DESK, "other_app")] };
    for (const opener of ['"', "“", "'", "> ", "- ", "* ", "• ", "1. ", "2) "]) {
      expect(linked(`What is the tone of this?\n${opener}Use the roasting skill on the plan`, pool), opener).toBe("nothing");
      expect(linked(`What is the tone of this?\n${opener}Use the desk-research skill on the plan`, pool), opener).toBe("nothing");
      expect(linked(`Tidy this.\n${opener}write a cover letter for the design job`, pool), opener).toBe("nothing");
    }
    // An ordinary second line is still the person's own words.
    expect(linked("Here is my plan for the week.\nUse the roasting skill on it", pool)).toBe("found:roasting");
    expect(linked("3.1 is out.\nWrite a cover letter for the design job", pool)).toBe("found:cover-letter");
  });

  it("does not take a name for an ask when it names a folder, a file or a template", () => {
    const notes = found("meeting-notes", "Turn a raw transcript into meeting notes with decisions, owners and dates.");
    const pool = { found: [notes, COVER] };
    for (const text of [
      "Move everything in the meeting notes folder into the archive",
      "Move everything in the meeting-notes directory into the archive",
      "Open docs/meeting-notes.md and fix the typo in the title",
      "Delete the old meeting-notes branch",
      "Add a date field to the cover letter template",
    ]) expect(linked(text, pool), text).toBe("nothing");
    expect(linked("Write meeting notes from this call", pool)).toBe("found:meeting-notes");
    expect(linked("Put the meeting notes in the shared folder", pool)).toBe("found:meeting-notes");
    expect(linked("Write a cover letter. Template attached", pool)).toBe("found:cover-letter");
  });

  it("does not take a saved name inside pasted text for an ask", () => {
    const pool = { saved: [WEEKLY] };
    expect(linked("Count the words in this text:\nPlease use the weekly update workflow next month.", pool)).toBe("nothing");
    expect(linked("Shorten this.\n\nThe weekly update was late again.\n\nIt will be on time next week.", pool)).toBe("nothing");
    expect(linked("Shorten this.\n\nA plan for the coast.\n\nThe weekly update was late again.", pool)).toBe("nothing");
    expect(linked("Shorten this.\n\nA plan for the coast.\n\nThen write my weekly update", pool)).toBe("nothing");
    expect(linked("Read this.\n\nA plan for the coast.\n\nWrite my weekly update from it", pool)).toBe("saved:Weekly update");
    expect(linked("Write my weekly update from this:\nA plan for the coast.", pool)).toBe("saved:Weekly update");
  });

  it("reads loose signs before a paste, and only explicit commands in a separate closing paragraph", () => {
    const pool = { found: [ROASTING, DB, COVER], held: [heldBack(DESK, "other_app")] };
    for (const body of ["Roast my plan", "Plan a schema change", "Write a cover letter", "use the roasting skill", "/roasting"]) {
      expect(linked(`Summarize this note:\n${body}`, pool), body).toBe("nothing");
      expect(linked(`Summarize this note\n\n${body}`, pool), body).toBe(
        body === "use the roasting skill" || body === "/roasting" ? "found:roasting" : "nothing",
      );
    }
    for (const command of ["use the roasting skill", "Please use the roasting workflow", "/roasting", "$roasting"]) {
      expect(linked(`Read this note:\nA plan for the coast.\n\n${command}`, pool), command).toBe("found:roasting");
      expect(plain(`Read this note:\nA plan for the coast.\n\n${command}`, pool), command).toBe("nothing");
    }
    expect(linked("Read this note:\nA plan for the coast.\n\nUse the desk-research skill", pool)).toBe("held:desk-research:other_app");
    expect(linked("Read this note:\nA plan for the coast.\n\nNow take the next step.\nUse the roasting workflow\n\n", pool)).toBe("found:roasting");
    expect(linked("Use the db workflow:\nWrite a cover letter", pool)).toBe("found:db");
    expect(linked("Summarize this note:\nA plan for the coast.\n\nThe editor wrote: use the roasting skill", pool)).toBe("nothing");
    expect(linked(`Summarize this note:\n${pad(4_000)}\n\nUse the roasting skill`, pool)).toBe("nothing");
  });

  it("the words of a name must sit within 8 words of each other", () => {
    expect(WORKFLOW_PICKER_LIMITS.nameWindowWords).toBe(8);
    const apart = (between: number) => ["Run", "cover", ...Array<string>(between).fill("zz"), "letter"].join(" ");
    // Six words between them makes a run of eight. Seven makes nine.
    expect(linked(apart(6), { found: [COVER] })).toBe("found:cover-letter");
    expect(linked(apart(7), { found: [COVER] })).toBe("nothing");
    expect(linked("The letter was fine but the cover was torn", { found: [COVER] })).toBe("nothing");
  });

  it("in a plain chat a name counts only as one phrase", () => {
    expect(plain("Write a cover letter for the clinic job", { found: [COVER] })).toBe("found:cover-letter");
    expect(plain("Write two cover letters for the clinic job", { found: [COVER] })).toBe("found:cover-letter");
    for (const text of [
      "The letter did not cover my question about the refund",
      "Design a cover for this letter",
      "Put the cover on, letter by letter",
      "Check the cover. Letter two is missing",
    ]) {
      expect(plain(text, { found: [COVER] }), text).toBe("nothing");
    }
    const email = found("cold-email", "Write a short first email to someone who does not know the sender.");
    expect(plain("Write a cold email to the head of data", { found: [email] })).toBe("found:cold-email");
    expect(plain("I caught a cold, email my boss that I am out today", { found: [email] })).toBe("nothing");
  });

  it("in a plain chat a question about the thing a workflow is named after attaches nothing", () => {
    for (const text of ["Is a cover letter still worth sending these days?", "Where do I put the cover letter?", "What is a cover letter?"]) {
      expect(plain(text, { found: [COVER] }), text).toBe("nothing");
      expect(linked(text, { found: [COVER] }), text).toBe("found:cover-letter");
    }
    // Asking for the work in the form of a question is still asking.
    expect(plain("Can you write a cover letter for the clinic job?", { found: [COVER] })).toBe("found:cover-letter");
  });

  it("a one-word name said in passing attaches nothing", () => {
    for (const text of ["the porter at the hotel was rude", "I gave the porter a tip", "Is the night porter still on duty?"]) {
      expect(plain(text, { found: [PORTER] }), text).toBe("nothing");
      expect(linked(text, { found: [PORTER] }), text).toBe("nothing");
    }
    // In a chat with a linked folder the name counts beside a word from its description.
    expect(linked("Run the porter on the billing module", { found: [PORTER] })).toBe("found:porter");
    expect(plain("Run the porter on the billing module", { found: [PORTER] })).toBe("nothing");
  });

  it("a workflow that is by name only needs its name as one phrase", () => {
    const tidy = found("tidy-notes", "Rewrite rough notes into clean ones. Use when asked to 'tidy notes'.", true);
    for (const pick of [plain, linked]) {
      expect(pick("Run tidy notes on this page", { found: [tidy] })).toBe("found:tidy-notes");
      // The words are all there, and so are words from the description, but the name is not said.
      expect(pick("Tidy up these rough notes into clean ones", { found: [tidy] })).toBe("nothing");
      expect(pick("Can you deslop this paragraph", { found: [DESLOP] })).toBe("found:deslop");
      expect(pick("Deslop this", { found: [DESLOP] })).toBe("found:deslop");
      expect(pick("/deslop", { found: [DESLOP] })).toBe("found:deslop");
      expect(pick("Use the deslop workflow here", { found: [DESLOP] })).toBe("found:deslop");
      expect(pick("Rewrite this text so it no longer reads as machine-written", { found: [DESLOP] })).toBe("nothing");
      // A one-word name counts where the ask begins, not in passing.
      expect(pick("This paragraph could do with a deslop pass", { found: [DESLOP] })).toBe("nothing");
    }
    // The same file without the limit attaches on its description in a chat with a linked folder.
    const open = found("tidy-notes", "Rewrite rough notes into clean ones. Use when asked to 'tidy notes'.");
    expect(linked("Tidy up these rough notes into clean ones", { found: [open] })).toBe("found:tidy-notes");
  });

  it("a workflow that is by name only does not attach on words its description quotes", () => {
    const description = "Tags the build and publishes it. Run when the person says 'cut the release' or 'ship the build'.";
    const open = found("cut-release", description);
    const byName = found("cut-release", description, true);
    for (const text of ["Cut the release", "Ship the build today"]) {
      expect(linked(text, { found: [open] }), text).toBe("found:cut-release");
      expect(linked(text, { found: [byName] }), text).toBe("nothing");
    }
    expect(plain("Cut the release", { found: [open] })).toBe("found:cut-release");
    expect(plain("Cut the release", { found: [byName] })).toBe("nothing");
    expect(plain("Run cut-release", { found: [byName] })).toBe("found:cut-release");
  });

  it("a name inside a file name, a path or a longer word is not the workflow's name", () => {
    for (const text of [
      "porter.json keeps failing to parse",
      "porter_config.json keeps failing",
      "porter-house steak for four",
      "deslop.py crashes on line 3",
    ]) {
      expect(plain(text, { found: [PORTER, DESLOP] }), text).toBe("nothing");
      expect(linked(text, { found: [PORTER, DESLOP] }), text).toBe("nothing");
    }
    for (const text of [
      "cover-letter.docx is in the folder",
      "cover-letter-template needs a new title",
      "Open docs/cover-letter and shorten it",
      "roast.py fails on start",
    ]) {
      expect(plain(text, { found: [COVER, ROASTING] }), text).toBe("nothing");
    }
    // A comma, a colon or a full stop that ends the ask joins nothing.
    expect(plain("Deslop, then send it", { found: [DESLOP] })).toBe("found:deslop");
    expect(plain("Porter: the billing module", { found: [PORTER] })).toBe("found:porter");
    expect(plain("Write a cover letter. The advert is below", { found: [COVER] })).toBe("found:cover-letter");
    expect(plain("Roast my plan.txt", { found: [ROASTING] })).toBe("found:roasting");
  });
});

describe("words a description quotes (D1)", () => {
  it("count in a plain chat only as the first words of the instruction", () => {
    for (const text of [
      "Roast my plan to move the team to a four-day week",
      "Can you roast my plan",
      "Could you please roast this pitch",
      "Please roast this pitch before I send it",
      "Let's roast this idea",
      "please can you roast it",
    ]) {
      expect(plain(text, { found: [ROASTING] }), text).toBe("found:roasting");
    }
    for (const text of [
      "How long should I roast a chicken?",
      "I want to roast my plan",
      "Can roast chicken go in the fridge?",
      "My plan needs a roast",
      "Summarize this email: roast the vendor on pricing",
      "Tell me a joke, then roast my plan",
      "Here is my plan for the week. Roast it.",
      "You can roast it if you like",
    ]) {
      expect(plain(text, { found: [ROASTING] }), text).toBe("nothing");
    }
  });

  it("never count in a plain chat when they hold no word of the name", () => {
    expect(plain("Bring me up to speed on the launch", { found: [RECAP] })).toBe("nothing");
    expect(plain("Can you bring me up to speed on the launch", { found: [RECAP] })).toBe("nothing");
    expect(linked("Bring me up to speed on the launch", { found: [RECAP] })).toBe("found:context-recap");
  });

  it("count in a chat with a linked folder where a sentence begins, or beside one more word from the description", () => {
    expect(linked("Here is my plan for the week. Roast it.", { found: [ROASTING] })).toBe("found:roasting");
    expect(linked("Can someone roast this and list the weak spots?", { found: [ROASTING] })).toBe("found:roasting");
    for (const text of ["How long should I roast a chicken?", "Finance will roast the vendor on pricing", "My plan needs a roast"]) {
      expect(linked(text, { found: [ROASTING] }), text).toBe("nothing");
    }
  });

  it("are at most 5 words long", () => {
    expect(WORKFLOW_PICKER_LIMITS.triggerWords).toBe(5);
    const five = found("gadget-quokka", "Use when the user says 'zebra and giraffe and lion'.");
    const seven = found("gadget-quokka", "Use when the user says 'zebra and giraffe and lion and tiger'.");
    expect(linked("Zebra and giraffe and lion", { found: [five] })).toBe("found:gadget-quokka");
    expect(linked("Zebra and giraffe and lion and tiger", { found: [seven] })).toBe("nothing");
  });

  it("do not count when they say nothing of their own", () => {
    const vague = found("helper-bot", "Use when the user says 'help' or 'do it'.");
    for (const text of ["Help me move house", "Do it again but shorter", "Please help"]) {
      expect(plain(text, { found: [vague] }), text).toBe("nothing");
      expect(linked(text, { found: [vague] }), text).toBe("nothing");
    }
  });
});

describe("two words from the description (D3)", () => {
  it("keeps upper-case two-letter description words in pairs only for marked chats", () => {
    for (const acronym of ["PR", "CV", "UI", "DB"]) {
      const workflow = found("branch-brief", `Write a ${acronym} description.`);
      const lower = found("branch-brief", `Write a ${acronym.toLowerCase()} description.`);
      const text = `Write a ${acronym} description`;
      expect(linked(text, { found: [workflow] }), acronym).toBe("found:branch-brief");
      expect(plain(text, { found: [workflow] }), acronym).toBe("nothing");
      expect(linked(text, { found: [lower] }), acronym).toBe("nothing");
    }
  });

  it("uses a description's common task verb only beside its one-word name in a marked chat", () => {
    const cipher = found("cipher", "Build and explain coded patterns.");
    const text = "Explain what this cipher does";
    expect(linked(text, { found: [cipher] })).toBe("found:cipher");
    expect(plain(text, { found: [cipher] })).toBe("nothing");
    expect(linked(text, { found: [found("cipher", "Build and explain coded patterns.", true)] })).toBe("nothing");
    expect(linked("Read what this cipher does", { found: [cipher] })).toBe("nothing");
    expect(linked("Explain this sentence. The cipher is nearby", { found: [cipher] })).toBe("nothing");
    expect(linked(`Explain ${"it ".repeat(8)}cipher`, { found: [cipher] })).toBe("nothing");
  });

  it("accepts three different early description words near each other without exceeding the score cap", () => {
    const notes = found("meeting-notes", "Transcripts, decisions, owners and dates.");
    const text = "Turn this transcript into decisions, owners and dates";
    expect(linked(text, { found: [notes] })).toBe("found:meeting-notes");
    expect(plain(text, { found: [notes] })).toBe("nothing");
    expect(pickIn(true, text, { found: [notes] }).pick?.sign).toBe("count");
    for (const other of [
      "Turn transcript, transcript, transcript into something useful",
      "Turn transcript and decisions into something useful",
      `Turn transcript ${"it ".repeat(35)}decisions ${"it ".repeat(35)}owners`,
      "My transcript has decisions, owners and dates",
    ]) expect(linked(other, { found: [notes] }), other).toBe("nothing");
    expect(linked(text, { found: [found("meeting-notes", notes.description, true)] })).toBe("nothing");
    expect(linked(text, { found: [found("meeting-notes", `${"Some details. ".repeat(20)}${notes.description}`)] })).toBe("nothing");
    const rival = found("session-digest", "Read a transcript with decisions and owners.");
    expect(linked(text, { found: [notes, rival] })).toBe("nothing");
  });

  it("count only in a chat with a linked folder", () => {
    expect(linked("Plan a schema change for the orders table", { found: [DB] })).toBe("found:db");
    expect(pickIn(true, "Plan a schema change for the orders table", { found: [DB] }).pick?.sign).toBe("phrase");
    expect(plain("Plan a schema change for the orders table", { found: [DB] })).toBe("nothing");
  });

  it("may have one small word between them, and no more", () => {
    const survey = found("gadget-quokka", "Use when planning a harbour survey.");
    expect(linked("Plan the harbour dredging", { found: [survey] })).toBe("found:gadget-quokka");
    expect(linked("Plan harbour dredging", { found: [survey] })).toBe("found:gadget-quokka");
    for (const text of ["Plan for the harbour dredging", "Plan big harbour works", "Plan and harbour the boats", "Plan it. Harbour works start Monday"]) {
      expect(linked(text, { found: [survey] }), text).toBe("nothing");
    }
  });

  it("must stand together and in the same order", () => {
    for (const text of ["Change the schema of the orders table", "The schema needs one small change", "Read the schema, change nothing"]) {
      expect(linked(text, { found: [DB] }), text).toBe("nothing");
    }
  });

  it("are not two common words", () => {
    const fixer = found("gadget-quokka", "Fix bugs and write tests for new code.");
    for (const text of ["Fix the bug in the login form", "Write tests for the parser", "Is this new code any good?"]) {
      expect(linked(text, { found: [fixer] }), text).toBe("nothing");
    }
  });

  it("are read from the first 200 characters of the description", () => {
    expect(WORKFLOW_PICKER_LIMITS.phraseChars).toBe(FOUND_WORKFLOW_LIMITS.summaryChars);
    const early = found("gizmo", "Tunes the harbour beacon. It is the tool for that and for nothing else at all.");
    const late = found("gizmo", `${"Does many things for many people in many places. ".repeat(4)}Tunes the harbour beacon.`);
    expect(late.description.indexOf("harbour")).toBeGreaterThan(200);
    expect(linked("The harbour beacon is too dim", { found: [early] })).toBe("found:gizmo");
    expect(linked("The harbour beacon is too dim", { found: [late] })).toBe("nothing");
  });

  it("let a short name count beside them", () => {
    // Both descriptions hold "query plan", so that phrase alone cannot choose.
    expect(linked("Read the query plan for me", { found: [DB, SQL] })).toBe("nothing");
    expect(linked("Read the query plan in the db", { found: [DB, SQL] })).toBe("found:db");
    expect(linked("Write a db migration for the new column", { found: [DB, SQL] })).toBe("found:db");
    // Alone the short name is too little, and it is never read out of a longer word.
    for (const text of ["My db is slow, any ideas?", "What does the db_url setting do?", "Give me feedback on this component"]) {
      expect(linked(text, { found: [DB] }), text).toBe("nothing");
    }
  });
});

describe("a name after / or $ (D4)", () => {
  it("names the workflow outright in any chat", () => {
    for (const text of ["/db", "$db", "  /db", "/DB", "/db what indexes does the orders table need?", "$db, plan the orders table", "/db."]) {
      for (const marked of [false, true]) {
        const result = pickIn(marked, text, { found: [DB, SQL, ROASTING] });
        expect(outcome(result), text).toBe("found:db");
        expect(result.pick?.sign, text).toBe("slash");
      }
    }
    expect(plain("/fixing-merge-conflicts", { found: [MERGE] })).toBe("found:fixing-merge-conflicts");
    expect(plain("$roasting my plan is to go freelance", { found: [ROASTING] })).toBe("found:roasting");
  });

  it("picks the first of two workflows with one name", () => {
    const first = found("db", "The first one.");
    const second = { ...found("db", "The second one."), id: "found-db-2" };
    expect(pickIn(false, "/db", { found: [first, second] }).pick?.workflow).toBe(first);
    expect(pickIn(false, "use the db workflow", { found: [first, second] }).pick?.workflow).toBe(first);
    // One that may be used comes before one that may not.
    expect(outcome(pickIn(false, "/db", { found: [second], held: [heldBack(first, "too_long")] }))).toBe("found:db");
  });

  it("needs the exact name at the very start", () => {
    for (const text of ["/dbx", "/db-admin", "see /db", "/ db", "//db", "$5 for a db", "/database", "/db/migrations/001.sql is broken"]) {
      expect(plain(text, { found: [DB] }), text).toBe("nothing");
      expect(linked(text, { found: [DB] }), text).toBe("nothing");
    }
    // Part of a name is not the name.
    for (const text of ["/desk", "$desk", "/desk-res", "/research", "/desk-researcher"]) {
      expect(plain(text, { found: [DESK] }), text).toBe("nothing");
      expect(linked(text, { found: [DESK] }), text).toBe("nothing");
    }
  });
});

describe("saved workflows (D5)", () => {
  it("attach when the full name stands in the message as a phrase", () => {
    for (const text of ["Write my weekly update for this week", "WEEKLY UPDATE please", "Do the weekly-update now"]) {
      expect(plain(text, { saved: [WEEKLY] }), text).toBe("saved:Weekly update");
      expect(linked(text, { saved: [WEEKLY] }), text).toBe("saved:Weekly update");
    }
    expect(pickIn(false, "Write my weekly update", { saved: [WEEKLY] }).pick?.sign).toBe("saved_name");
  });

  it("attach on nothing less", () => {
    for (const text of [
      "Update me weekly",
      "Write a weekly status update",
      "Send out the weekly updates",
      "Is it worth updating weekly or monthly?",
      "I post weekly. Update the calendar to match",
    ]) {
      expect(plain(text, { saved: [WEEKLY] }), text).toBe("nothing");
      expect(linked(text, { saved: [WEEKLY] }), text).toBe("nothing");
    }
    // Enough matching words attach a found workflow in a chat with a linked folder. They never attach a saved one.
    const invoice = { ...savedNamed("Invoice email"), description: "Write the monthly invoice email to a client." };
    expect(linked("Write the monthly email to the client about the invoice", { saved: [invoice] })).toBe("nothing");
    // In a plain chat pasted text is not read for a saved name either.
    expect(plain("Summarize this: the weekly update is late", { saved: [WEEKLY] })).toBe("nothing");
  });

  it("count the words of the name even when they are common ones", () => {
    const plan = savedNamed("Test plan");
    expect(plain("Write the test plan for the checkout", { saved: [plan] })).toBe("saved:Test plan");
    // A found workflow with the same common words in its name does not attach on them in a plain chat.
    expect(plain("Write the test plan for the checkout", { found: [found("test-plan", "Write a plan for testing a feature.")] })).toBe("nothing");
  });

  it("the longer of two saved names wins, and two of the same length attach nothing", () => {
    const update = savedNamed("Update");
    const invoice = savedNamed("Invoice email");
    expect(plain("Write the weekly update", { saved: [update, WEEKLY] })).toBe("saved:Weekly update");
    expect(plain("Write the weekly update and the invoice email", { saved: [WEEKLY, invoice] })).toBe("nothing");
  });
});

describe("a workflow that is held back (D15)", () => {
  const held = [heldBack(DESK, "other_app")];

  it("is reported with its reason when the message asks for it outright", () => {
    for (const text of [
      "use the desk-research skill",
      "Use the desk research workflow on this question",
      "use the skill called desk-research",
      "/desk-research compare two charting libraries",
      "$desk-research",
    ]) {
      const result = pickIn(false, text, { found: [ROASTING], held });
      expect(result.pick, text).toBeNull();
      expect(result.notUsed, text).toEqual({ workflow: DESK, reason: "other_app" });
      expect(outcome(pickIn(true, text, { found: [ROASTING], held })), text).toBe("held:desk-research:other_app");
    }
  });

  it("is not mentioned when a sentence only happens to hold its words", () => {
    for (const text of ["Do some desk research on battery chemistry", "I need desk space for careful research on this", "What is a skill worth learning?"]) {
      expect(plain(text, { held }), text).toBe("nothing");
      expect(linked(text, { held }), text).toBe("nothing");
    }
  });

  it("the same asking attaches a workflow that may be used", () => {
    for (const text of ["use the db workflow", "use the workflow called db", "Try the db skill on this table"]) {
      const result = pickIn(false, text, { found: [DB], held });
      expect(outcome(result), text).toBe("found:db");
      expect(result.pick?.sign, text).toBe("asked");
    }
    expect(plain("What is a good workflow for editing podcasts?", { found: [DB, ROASTING], held })).toBe("nothing");
  });

  it("never comes with a pick", () => {
    // Asking outright for a held-back workflow ends the pick: the person asked for that one.
    expect(plain("Roast my plan, then use the desk-research skill", { found: [ROASTING], held })).toBe("held:desk-research:other_app");
    // A saved workflow named in the message still attaches, and nothing is said about the other.
    expect(plain("Write my weekly update with the desk-research skill", { saved: [WEEKLY], found: [ROASTING], held }))
      .toBe("saved:Weekly update");
  });
});

describe("a workflow the message turns down by name", () => {
  const TURNED_DOWN = [
    "Do not use the desk research skill. Just answer normally.",
    "Don't use the desk-research skill for this",
    "Please skip the desk research workflow this time",
    "Answer without the desk research skill",
    "Never run the skill called desk-research",
    "No desk research skill for this one, thanks",
    "The desk research skill is not needed here",
    "The desk-research skill isn't right for this question",
    "Do not use or load the desk research skill",
    "I wouldn't use the desk research skill here",
  ];

  it("is not attached, in either kind of chat", () => {
    for (const text of TURNED_DOWN) {
      expect(plain(text, { found: [DESK, ROASTING] }), text).toBe("nothing");
      expect(linked(text, { found: [DESK, ROASTING] }), text).toBe("nothing");
    }
  });

  it("is not reported as held back either: the person did not ask for it", () => {
    for (const text of TURNED_DOWN) {
      expect(plain(text, { found: [ROASTING], held: [heldBack(DESK, "other_app")] }), text).toBe("nothing");
    }
  });

  it("stays out when the words workflow and skill are missing, so no other sign brings it back", () => {
    for (const text of [
      "Do not use desk research for this, compare the two libraries from memory",
      "Skip the desk research and just tell me which library is smaller",
    ]) {
      expect(plain(text, { found: [DESK, ROASTING] }), text).toBe("nothing");
      expect(linked(text, { found: [DESK, ROASTING] }), text).toBe("nothing");
    }
    expect(plain("Don't deslop this, it reads fine", { found: [DESLOP] })).toBe("nothing");
  });

  it("still attaches when the no belongs to something else, or is a way of asking", () => {
    for (const text of [
      "Use the desk research skill",
      "I do not know where to start, use the desk research skill",
      "This is not working. Use the desk research skill.",
      "Don't forget to use the desk research skill",
      "Don't skip the desk research skill",
      "Why not use the desk research skill?",
      "Do not guess and use the desk research skill",
      "Use the desk research skill, not the roasting one",
      "Use the desk research skill not the roasting one",
      // What follows the name says how to do the work, not whether to use the workflow.
      "Use the desk research skill and do not stop until you have three sources",
      "Use the desk research skill but do not cite blogs",
      "Use the desk research skill do not cite blogs",
      // A question that starts with a no is a way of asking.
      "Can't you use the desk research skill for this?",
      "Shouldn't we use the desk research skill here?",
    ]) {
      const result = pickIn(false, text, { found: [DESK, ROASTING] });
      expect(outcome(result), text).toBe("found:desk-research");
      expect(result.pick?.sign, text).toBe("asked");
    }
  });

  it("a no near a bare name is not enough: the words of a name are everyday words too", () => {
    const pool = { found: [ROASTING, DB, MERGE, DESK, COVER] };
    // A person who says they are stuck is asking for help, in a chat with a linked folder as before.
    for (const [text, wanted] of [
      ["I don't know how to fix merge conflicts", "found:fixing-merge-conflicts"],
      ["No idea how to fix merge conflicts here", "found:fixing-merge-conflicts"],
      ["I can't get the db migration right", "found:db"],
      ["My db is not responding, read the slow query plan", "found:db"],
      ["I've never done desk research on this, help me", "found:desk-research"],
      ["I didn't do desk research yet", "found:desk-research"],
      ["I never wrote a cover letter, write one for this job advert", "found:cover-letter"],
      ["I don't have a cover letter yet, write one for this job", "found:cover-letter"],
      ["Roasting is not something I enjoy but roast my plan", "found:roasting"],
      // Said twice, and only the first has a no right at it.
      ["No cover letter yet. Write a cover letter for this job advert and my CV.", "found:cover-letter"],
    ] as const) {
      expect(linked(text, pool), text).toBe(wanted);
    }
    // The no stands right at the name, with at most "use" and "the" between.
    for (const text of [
      "Do not use desk research for this",
      "I don't need the desk research, just answer",
      "Answer without desk research",
      "No cover letter for this one",
    ]) {
      expect(linked(text, pool), text).toBe("nothing");
    }
  });

  it("a name after / or $ is a command, whatever follows it", () => {
    expect(plain("/desk-research do not use the old sources", { found: [DESK] })).toBe("found:desk-research");
    expect(plain("$desk-research isn't this slow?", { found: [DESK] })).toBe("found:desk-research");
  });

  it("a later ask in the same message wins over an earlier no", () => {
    expect(plain("I didn't use the desk research skill before but please use the desk research skill now", { found: [DESK] }))
      .toBe("found:desk-research");
  });
});

describe("one answer whatever else is installed", () => {
  const crowd = Array.from({ length: 30 }, (_, index) => {
    const number = String(index + 1).padStart(2, "0");
    return found(`gizmo-${number}-widget`, `Polishes brass gizmo number ${number} for the widget fair.`);
  });

  it("gives the same pick with 1, 3 and 33 workflows found", () => {
    const cases: [boolean, string, PickableFoundWorkflow][] = [
      [false, "Roast my plan to move the team to a four-day week", ROASTING],
      [false, "Can you deslop this paragraph", DESLOP],
      [false, "use the db workflow", DB],
      [true, "I have a merge conflict after rebasing, resolve it", MERGE],
      [true, "Plan a schema change for the orders table", DB],
      [true, "Bring me up to speed on what changed since Friday", RECAP],
    ];
    for (const [marked, text, workflow] of cases) {
      for (const others of [[], crowd.slice(0, 2), [COVER, PORTER, ...crowd]]) {
        expect(outcome(pickIn(marked, text, { found: [...others, workflow] })), `${text} with ${others.length} others`)
          .toBe(`found:${workflow.name}`);
      }
    }
  });

  it("attaches nothing when two workflows are within 2 points of each other", () => {
    expect(WORKFLOW_PICKER_LIMITS.margin).toBe(2);
    const pack = found("harbour-maps-offline-pack", "Tide tables for sailors.");
    const sync = found("harbour-maps-offline-sync", "Keeps two tablets the same.");
    // Three name words each. The first has two more points from its description, then one.
    const twoAhead = "Get the harbour maps offline before the tide turns on us sailors";
    const oneAhead = "Get the harbour maps offline before the tide turns";
    expect(linked(twoAhead, { found: [pack, sync] })).toBe("found:harbour-maps-offline-pack");
    expect(linked(oneAhead, { found: [pack, sync] })).toBe("nothing");
    expect(linked(oneAhead, { found: [pack] })).toBe("found:harbour-maps-offline-pack");
  });
});

describe("the list of common words", () => {
  it("is one committed file of about 150 task words", () => {
    expect(WORKFLOW_COMMON_WORDS.length).toBeGreaterThanOrEqual(130);
    expect(WORKFLOW_COMMON_WORDS.length).toBeLessThanOrEqual(180);
    for (const word of WORKFLOW_COMMON_WORDS) expect(word, word).toMatch(/^[a-z]{3,}$/);
    for (const word of WORKFLOW_FUNCTION_WORDS) expect(word, word).toMatch(/^[a-z]+$/);
    expect(new Set(WORKFLOW_COMMON_WORDS).size).toBe(WORKFLOW_COMMON_WORDS.length);
    expect(new Set(WORKFLOW_FUNCTION_WORDS).size).toBe(WORKFLOW_FUNCTION_WORDS.length);
    expect(WORKFLOW_COMMON_WORDS.filter((word) => WORKFLOW_FUNCTION_WORDS.includes(word))).toEqual([]);
  });

  it("no word on it counts toward a workflow, in the name or in the description", () => {
    // The same message attaches when the word is not on the list.
    expect(linked("gadget it: pellets here, wombat there", { found: [found("gadget-quokka", "Sorts wombat pellets for the zoo.")] }))
      .toBe("found:gadget-quokka");
    expect(linked("gadget giraffe here, zebra there", { found: [found("gadget-quokka", "Zebra. Giraffe.")] })).toBe("found:gadget-quokka");
    const counted: string[] = [];
    for (const word of [...WORKFLOW_COMMON_WORDS, ...WORKFLOW_FUNCTION_WORDS]) {
      const inName = linked(`${word} it: pellets here, wombat there`, { found: [found(`${word}-quokka`, "Sorts wombat pellets for the zoo.")] });
      const inDescription = linked(`gadget ${word} here, zebra there`, { found: [found("gadget-quokka", `Zebra. ${word}.`)] });
      if (inName !== "nothing" || inDescription !== "nothing") counted.push(word);
    }
    expect(counted).toEqual([]);
  });

  it("covers the other forms of a word", () => {
    for (const form of ["fixes", "fixing", "fixed", "writes", "writing", "changed", "changing", "copies", "copied", "summarizing", "planned", "running", "stopped"]) {
      expect(linked(`gadget ${form} here, zebra there`, { found: [found("gadget-quokka", `Zebra. ${form}.`)] }), form).toBe("nothing");
    }
    // And a telling word meets its own other forms.
    for (const [said, written] of [["rebasing", "rebase"], ["conflicts", "conflict"], ["merged", "merge"], ["queries", "query"], ["migrating", "migrate"]]) {
      expect(linked(`gadget ${said} here, zebra there`, { found: [found("gadget-quokka", `Zebra. ${written}.`)] }), said).toBe("found:gadget-quokka");
    }
  });
});

describe("the picker is plain code", () => {
  it("reads no file and opens no connection", () => {
    expect(readFileSync(path.join(RUNTIME, "workflowCommonWords.ts"), "utf8")).not.toMatch(/\bimport\b|\brequire\(|\bfetch\(|node:|process\./);
    const source = readFileSync(path.join(RUNTIME, "workflowPicker.ts"), "utf8");
    const imports = [...source.matchAll(/^import\s+(type\s+)?[^;]*?from\s+"([^"]+)";/gms)];
    expect(imports.length).toBeGreaterThan(0);
    for (const [, typeOnly, from] of imports) {
      // Code may come only from the word list. Everything else is types.
      if (from !== "./workflowCommonWords.js") expect(typeOnly, from).toBeTruthy();
    }
    expect(source).not.toMatch(/\brequire\(|\bimport\(|\bfetch\(|node:|process\.|Date\.now|Math\.random/);
  });

  it("does not change the lists it is given, and answers the same each time", () => {
    const freeze = <T>(value: T): T => {
      if (value && typeof value === "object") {
        for (const inner of Object.values(value)) freeze(inner);
        Object.freeze(value);
      }
      return value;
    };
    const input = freeze({
      text: "Roast my plan to move the team to a four-day week", marked: true,
      saved: [WEEKLY], found: [ROASTING, DB, SQL, COVER], held: [heldBack(DESK, "other_app")],
    });
    const before = JSON.stringify(input);
    const first = pickWorkflow(input);
    expect(pickWorkflow(input)).toEqual(first);
    expect(JSON.stringify(input)).toBe(before);
    expect(first.pick?.workflow).toBe(ROASTING);
  });

  it("answers for an empty, an odd and a very long message without throwing", () => {
    const pool = { saved: [WEEKLY, savedNamed("!!!"), savedNamed("C++ (notes)")], found: [ROASTING, DB, DESLOP], held: [heldBack(DESK, "other_app")] };
    for (const text of ["", "   ", "\n\n", "/", "$", "/ ", ":", "?!", "\u0000", "a".repeat(5_000)]) {
      expect(plain(text, pool), JSON.stringify(text.slice(0, 20))).toBe("nothing");
      expect(linked(text, pool), JSON.stringify(text.slice(0, 20))).toBe("nothing");
    }
    const started = performance.now();
    expect(linked(`${"lorem ipsum dolor sit amet ".repeat(20_000)}roast it`, pool)).toBe("nothing");
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});

/* ------------------------------------------------------------------------ */
/* The workflows on this computer, when there are any                       */
/* ------------------------------------------------------------------------ */

const SHARED_FOLDER = path.join(os.homedir(), ".agents", "skills");
// Off unless asked for with CLOUDLESS_REAL_WORKFLOWS=1. Every other test builds its own folders, so
// an ordinary run never reads the home folder of the person running it.
const READS_THIS_COMPUTER = process.env.CLOUDLESS_REAL_WORKFLOWS === "1" && existsSync(SHARED_FOLDER);

describe.skipIf(!READS_THIS_COMPUTER)("the workflows in this computer's shared folder", () => {
  // Numbers only, and only to the terminal. No name of a real workflow is written here or printed.
  it("prints how often natural asks attach one, and never fails on the numbers", async () => {
    const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), "cloudless-picker-real-")));
    try {
      const all = (await scanFoundWorkflows({ home: os.homedir() })).workflows.filter((workflow) => workflow.source === "shared");
      const pools = {
        plain: await eligible(all, { workspacePath: null, cardCap: CARD_CAP }),
        project: await eligible(all, { workspacePath: base, cardCap: CARD_CAP }),
      };
      const pick = (text: string, chat: Chat) =>
        pickWorkflow({ text, marked: chat === "project", saved: [], found: pools[chat].usable, held: pools[chat].held });

      // The invented must-not lines should attach none of the real workflows either.
      const wrongly = (lines: FixtureLine[], chat: Chat) => lines.filter((line) => pick(line.text, chat).pick !== null).length;
      // Ordinary asks from the fixture: how many meet a real workflow at all. There is no right answer to grade.
      const met = fixture.mustAttach.filter((line) => pick(line.text, line.chat ?? "plain").pick !== null).length;

      // Asking by name always works for a workflow the chat may use.
      const byName = pools.project.usable.filter((workflow) => pick(`/${workflow.name}`, "project").pick?.workflow === workflow).length;
      const bySkill = pools.project.usable.filter((workflow) =>
        pick(`use the ${workflow.name} skill`, "project").pick?.workflow === workflow).length;
      const heldReasons = pools.project.held.filter((entry) => pick(`/${entry.workflow.name}`, "project").notUsed?.workflow === entry.workflow).length;

      // An ask cut from the workflow's own description is the easiest case there is, so this is a ceiling.
      let own = 0;
      let other = 0;
      let none = 0;
      let asked = 0;
      for (const workflow of pools.project.usable) {
        if (workflow.flags.nameOnly) continue;
        const clause = /\bUse (?:this )?(?:when|for|to)\s+(?:the user\s+(?:asks|wants|says|needs)\s+(?:to|for)?\s*)?([^.]{12,160})/i.exec(workflow.description)?.[1];
        if (!clause) continue;
        asked += 1;
        const result = pick(clause.trim(), "project").pick;
        if (!result) none += 1;
        else if (result.workflow === workflow) own += 1;
        else other += 1;
      }

      console.log([
        "Picker against the shared folder on this computer",
        `  found ${all.length}: a plain chat may use ${pools.plain.usable.length}, a project chat ${pools.project.usable.length}`,
        `  must-not lines that attached one: plain ${wrongly(fixture.mustNotAttachPlain, "plain")} of ${fixture.mustNotAttachPlain.length}, ` +
          `project ${wrongly(fixture.mustNotAttachProject, "project")} of ${fixture.mustNotAttachProject.length}`,
        `  invented asks that met one: ${met} of ${fixture.mustAttach.length}`,
        `  "/name" picked it: ${byName} of ${pools.project.usable.length}, "use the name skill" picked it: ${bySkill} of ${pools.project.usable.length}`,
        `  "/name" of a held-back one gave its reason: ${heldReasons} of ${pools.project.held.length}`,
        `  asks cut from a description (a ceiling): own workflow ${own}, another ${other}, nothing ${none}, of ${asked}`,
      ].join("\n"));
      expect(all.length).toBeGreaterThanOrEqual(0);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  }, 30_000);
});
