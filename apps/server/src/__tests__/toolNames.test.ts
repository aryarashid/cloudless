import { describe, expect, it } from "vitest";
import {
  executeAgentTool,
  resolveOfferedToolName,
  resolveToolCallName,
  unknownToolMessage,
  type AgentCapabilities,
  type ToolExecutionContext,
} from "../runtime/agentTools.js";

const offered = new Set(["workspace_read_file", "workspace_edit_file", "workspace_run_command", "local_read_file", "web_search", "ask_user"]);

describe("tool names a small model mangled", () => {
  it("maps prefix, case, camelCase and separator noise to the offered tool", () => {
    expect(resolveOfferedToolName("functions.workspace_read_file", offered)).toBe("workspace_read_file");
    expect(resolveOfferedToolName("tools:web_search", offered)).toBe("web_search");
    expect(resolveOfferedToolName("Workspace-Read-File", offered)).toBe("workspace_read_file");
    expect(resolveOfferedToolName("workspaceReadFile", offered)).toBe("workspace_read_file");
    expect(resolveOfferedToolName(" web search ", offered)).toBe("web_search");
  });

  it("never guesses a different word or a tool that is not offered", () => {
    expect(resolveOfferedToolName("bash", offered)).toBe("bash");
    expect(resolveOfferedToolName("read_file", offered)).toBe("read_file");
    expect(resolveOfferedToolName("functions.browser_open", offered)).toBe("functions.browser_open");
    expect(resolveOfferedToolName("", offered)).toBe("");
  });

  it("leaves a name alone when two offered tools share its spelling key", () => {
    expect(resolveOfferedToolName("Web-Search", new Set(["web_search", "web-search"]))).toBe("Web-Search");
  });

  it("returns the same call object when nothing changes", () => {
    const call = { id: "1", name: "web_search", arguments: "{}" };
    expect(resolveToolCallName(call, offered)).toBe(call);
    expect(resolveToolCallName({ ...call, name: "functions.web_search" }, offered)).toEqual(call);
  });

  it("suggests close offered tools, and lists the offered ones when none is close", () => {
    expect(unknownToolMessage("read_file", offered)).toBe(
      'Tool "read_file" is not available here. Did you mean local_read_file or workspace_read_file?',
    );
    expect(unknownToolMessage("workspace_run_comand", offered)).toContain("Did you mean workspace_run_command?");
    const listed = unknownToolMessage("bash", offered);
    expect(listed).toContain("Tools you can call: ask_user, local_read_file, web_search, workspace_edit_file");
  });

  it("never names a tool that was not offered", () => {
    const message = unknownToolMessage("browser_open", new Set(["web_search"]));
    expect(message).toBe('Tool "browser_open" is not available here. Tools you can call: web_search.');
  });

  it("tells the model which tools exist when it calls one that does not", async () => {
    const caps = { workspacePath: null } as unknown as AgentCapabilities;
    const outcome = await executeAgentTool(
      { id: "c1", name: "read_file", arguments: "{}" },
      { caps, allowedTools: offered } as unknown as ToolExecutionContext,
    );
    expect(outcome.ok).toBe(false);
    expect(JSON.parse(outcome.content).error).toContain("Did you mean local_read_file or workspace_read_file?");
  });
});
