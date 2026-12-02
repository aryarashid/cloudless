import { USE_CONNECTION_TOOL, type AgentSurface, type PromptIntent, type SurfaceState, type ToolGroup } from "@cloudless/shared";
import type { AgentCapabilities } from "./agentTools.js";

/**
 * Surfaces decide which tools a turn sees. Small local models do better with a short tool list,
 * so plain chat gets only the light tools, "make" adds the page tools, and "project" (a linked
 * folder) adds the coding tools. Extra groups (browser, device, research) switch on from client
 * hints or the message text and then stay on for the rest of the conversation.
 */

/** Groups in the order they are stored and shown. */
const GROUP_ORDER: readonly ToolGroup[] = ["browser", "device", "research"];

export const WORKSPACE_TOOL_NAMES: readonly string[] = [
  "workspace_list_files", "workspace_read_file", "workspace_search", "workspace_edit_file", "workspace_write_file",
  "workspace_run_command", "read_output",
];
export const BROWSER_TOOL_NAMES: readonly string[] = [
  "browser_open", "browser_snapshot", "browser_click", "browser_type", "browser_evaluate", "browser_resize",
];
export const DEVICE_TOOL_NAMES: readonly string[] = [
  "device_list", "device_boot", "device_screenshot", "device_open_url", "device_tap", "device_input_text", "device_shutdown",
];

/** Text about the preview pane, a browser, a local dev server, or clicking something on a page. */
const BROWSER_TEXT: readonly RegExp[] = [
  /\blocalhost\b/i,
  /\b127\.0\.0\.1\b/,
  /\b(?:the|in|open|use)\s+browser\b/i,
  /\b(?:live|browser|page|workbench)\s+preview\b/i,
  /\bpreview\s+(?:pane|panel|window|tab)\b/i,
  /\bclick(?:s|ed|ing)?\s+(?:on\s+)?(?:the|a|this|that)\s+(?:[\w'-]+\s+){0,3}?(?:button|link|tab|menu|checkbox|icon)s?\b/i,
];

/** Text about a simulator, an emulator, or a phone or tablet app. */
const DEVICE_TEXT: readonly RegExp[] = [
  /\b(?:simulator|emulator)s?\b/i,
  /\b(?:iphone|ipad|ios|android)\s+(?:app|apps|build)\b/i,
];

/** Text asking for research across sources rather than one quick answer. */
const RESEARCH_TEXT: readonly RegExp[] = [
  /\bresearch(?:es|ed|ing)?\b/i,
  /\binvestigat(?:e|es|ed|ing|ion)\b/i,
  /\blook(?:s|ed|ing)?\s+into\b/i,
  /\bcompar(?:e|es|ed|ing|ison|isons)\b/i,
  /\b(?:several|multiple|many|different)\s+sources\b/i,
  /\bdeep[\s-]+dive\b/i,
];

function isToolGroup(value: unknown): value is ToolGroup {
  return typeof value === "string" && (GROUP_ORDER as readonly string[]).includes(value);
}

export function decideSurfaceState(input: {
  /** Stored per conversation by the caller. */
  previous: SurfaceState | null;
  /** A folder is linked and usable this turn. */
  hasWorkspace: boolean;
  /** Routed intent of this message. */
  intent: PromptIntent;
  /** This user message. */
  content: string;
  previousAssistantHadCode: boolean;
  /** Client hints: "browser" or "device" when that Workbench tab is in use. Anything else is ignored. */
  hints?: readonly string[];
}): SurfaceState {
  const previousSurface = input.previous?.surface ?? null;
  let surface: AgentSurface;
  if (input.hasWorkspace) surface = "project";
  // A thread never moves down from make, and an unlinked project keeps its make tools.
  else if (input.intent === "coding" || previousSurface === "make" || previousSurface === "project" || input.previousAssistantHadCode) surface = "make";
  else surface = "chat";

  const groups = new Set<ToolGroup>((input.previous?.groups ?? []).filter(isToolGroup));
  for (const hint of input.hints ?? []) {
    if (hint === "browser" || hint === "device") groups.add(hint);
  }
  const text = typeof input.content === "string" ? input.content : "";
  if (BROWSER_TEXT.some((pattern) => pattern.test(text))) groups.add("browser");
  if (DEVICE_TEXT.some((pattern) => pattern.test(text))) groups.add("device");
  if (input.intent === "reasoning" || RESEARCH_TEXT.some((pattern) => pattern.test(text))) groups.add("research");
  return { surface, groups: GROUP_ORDER.filter((group) => groups.has(group)) };
}

/**
 * Every tool name a turn on this surface may use, including the orchestrator tools
 * `delegate_subagent` and `run_agent_swarm`. A tool is listed only when its capability is on.
 */
export function toolNamesForSurface(caps: AgentCapabilities, state: SurfaceState): Set<string> {
  const { surface } = state;
  const groups = new Set(state.groups);
  const names = new Set<string>();
  const add = (...list: readonly string[]) => list.forEach((name) => names.add(name));

  if (caps.imageAvailable && surface !== "project") add("generate_image");
  if (surface === "make") add("verify_html");
  if (caps.webAccessEnabled) add("web_search", "web_fetch");
  if (caps.workspacePath && surface === "project") add(...WORKSPACE_TOOL_NAMES);
  if (caps.browserPreviewAvailable && (surface === "make" || groups.has("browser"))) add(...BROWSER_TOOL_NAMES);
  if (caps.deviceBridgeAvailable && groups.has("device")) add(...DEVICE_TOOL_NAMES);
  if (caps.memoryAvailable) add("remember");
  if (caps.pastChatsAvailable) add("search_past_chats");
  if (caps.clarifyAvailable) add("ask_user");
  if (caps.workflowsAvailable) add("load_workflow");
  if (caps.connectionNames?.length) add(USE_CONNECTION_TOOL);
  if (caps.planAvailable && (surface !== "chat" || groups.has("research"))) add("update_plan");
  if (caps.subagentsAvailable && (surface === "project" || groups.has("research"))) add("delegate_subagent");
  if (caps.subagentsAvailable && groups.has("research")) add("run_agent_swarm");
  return names;
}
