import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { classifyCommandRisk, pathsNamedInCommand } from "../runtime/agentTools.js";
import { insideWorkflowRoots, WORKFLOW_COMMAND_WARNING } from "../runtime/foundWorkflows.js";

// Exercise Windows path semantics on every host, without touching a Windows disk.
vi.mock("node:path", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:path")>();
  const windows = { ...actual.win32, resolve: (...paths: string[]) => actual.win32.resolve("C:/Users/x/project", ...paths) };
  return { ...windows, default: windows };
});

beforeAll(() => {
  vi.stubGlobal("process", Object.create(process, { platform: { value: "win32" } }));
});
afterAll(() => vi.unstubAllGlobals());

const home = "C:/Users/x";
const root = `${home}/.agents/skills`;
const context = { home, cwd: `${home}/project`, workflowRoots: [root], realPaths: new Map<string, string>() };
const warning = { highRisk: true, reason: WORKFLOW_COMMAND_WARNING };

describe("workflow folder commands on Windows", () => {
  it.each([
    String.raw`type C:\Users\x\.agents\skills\notes.md`,
    String.raw`type "C:\Users\x\.agents\skills\notes.md"`,
    "type C:/Users/x/.agents/skills/notes.md",
    String.raw`type C:\Users/x\.agents/skills\notes.md`,
    String.raw`dir c:\users\X\.AGENTS\SKILLS`,
    String.raw`dir C:\Users\x\.agents\skills` + "\\",
    String.raw`dir "C:\Users\x\.agents\skills\"`,
    String.raw`type ..\.agents\skills\notes.md`,
    String.raw`type C:\Users\x\project\..\.agents\skills\notes.md`,
    String.raw`echo notes >C:\Users\x\.agents\skills\notes.md`,
    String.raw`tool --dest=C:\Users\x\.agents\skills\notes.md`,
  ])("warns for %s", (command) => {
    expect(classifyCommandRisk(command, context)).toEqual(warning);
  });

  it.each([
    String.raw`dir C:\Users\x\.agents\skills-old`,
    String.raw`dir C:\Users\x\.agents\skills\..\other`,
    "dir C:/Users/x/.agents/skills/../../project",
    "dir D:/Users/x/.agents/skills",
    "dir C:/Users/x/.agents",
    "type notes.md",
  ])("does not warn for a path outside the folder: %s", (command) => {
    expect(classifyCommandRisk(command, context)).toEqual({ highRisk: false });
  });

  it.each([
    String.raw`dir \\server\share\skills`,
    String.raw`type "\\SERVER\SHARE\SKILLS\notes.md"`,
    String.raw`dir \\server\share\skills` + "\\",
    String.raw`type //server/share/skills\notes.md`,
  ])("warns for a UNC workflow folder: %s", (command) => {
    expect(classifyCommandRisk(command, { ...context, workflowRoots: [String.raw`\\server\share\skills` + "\\"] })).toEqual(warning);
  });

  it.each([
    String.raw`dir \\server\other\skills`,
    String.raw`dir \\other\share\skills`,
    String.raw`dir \\server\share\skills-old`,
    String.raw`dir \\server\share\skills\..\other`,
  ])("does not warn for an unrelated UNC path: %s", (command) => {
    expect(classifyCommandRisk(command, { ...context, workflowRoots: [String.raw`\\server\share\skills`] })).toEqual({ highRisk: false });
  });

  it("preserves a path for the real-path lookup before classification", () => {
    const command = String.raw`type C:\Users\x\project\linked\notes.md`;
    const target = String.raw`C:\Users\x\project\linked\notes.md`;
    expect(pathsNamedInCommand(command, context)).toContain(target);
    const realPaths = new Map([[target, String.raw`C:\Users\x\.agents\skills\notes.md`]]);
    expect(classifyCommandRisk(command, { ...context, realPaths })).toEqual(warning);
  });

  it.each([
    [String.raw`c:\USERS\X\.AGENTS\SKILLS` + "\\", true],
    [String.raw`C:\Users\x\.agents\skills\child\..\notes.md`, true],
    [String.raw`C:\Users\x\.agents\skills\..\notes.md`, false],
    [String.raw`D:\Users\x\.agents\skills`, false],
  ])("checks normalized containment for %s", (target, expected) => {
    expect(insideWorkflowRoots(target, [`${root}/`], new Map())).toBe(expected);
  });
});
