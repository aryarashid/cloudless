import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import { constants as fsConstants, lstatSync, realpathSync } from "node:fs";
import { open } from "node:fs/promises";
import http from "node:http";
import type { IncomingHttpHeaders, IncomingMessage } from "node:http";
import https from "node:https";
import net from "node:net";
import { homedir } from "node:os";
import nodePath from "node:path";
import type { Readable } from "node:stream";
import vm from "node:vm";
import zlib from "node:zlib";
import { isConnectionToolName, USE_CONNECTION_TOOL } from "@cloudless/shared";
import type {
  BrowserPreviewSnapshot, ClarifyOption, CommandOutcome, ConnectionCardInfo, GeneratedImage, MemoryCategory, MemoryEntry, PlanStep, RunCheck,
  RunFileChange, SavedWorkflow, SurfaceState, WebSource,
} from "@cloudless/shared";
import type {
  ChatCompletionInputMessage,
  IBrowserPreviewController,
  IDeviceBridgeController,
  IImageRuntime,
  ToolCallRecord,
  ToolDefinition,
} from "../engineTypes.js";
import {
  applyWorkspaceEdit,
  type FileSnapshotStore,
  listWorkspaceFilePaths,
  listWorkspaceFiles,
  NOT_A_FOLDER,
  readWorkspaceFile,
  unifiedDiff,
  WorkspaceError,
} from "../routes/workspace.js";
import type { MessageSearchHit, MessageWindow } from "../storage/database.js";
import {
  isMemoryCategory, MEMORY_LIMITS, MemoryValidationError, normalizeMemoryContent, validateMemoryContent,
} from "./memoryGuard.js";
import { containsRedactionMarker, dropTrailingPartialToken, dropUnfinishedLine, redactSecrets, truncateRedacted } from "./secretRedactor.js";
import { insideWorkflowRoots, WORKFLOW_COMMAND_WARNING, WORKFLOW_WRITE_WARNING, writesWorkflowFile, type RealPaths } from "./foundWorkflows.js";
import { publicAddress } from "./browserPreview.js";
import {
  autoAllowedPathArguments, BLOCKED_WORDS, classifyCheckKind, isAutoAllowedReadOnlyCommand,
} from "./commandPolicy.js";
import {
  DEFAULT_READ_LINES, MAX_READ_LINES, READ_BUDGET_BYTES, sliceNumberedLines, splitLines, type OutputStore,
} from "./outputStore.js";
import { listLocalFiles, readLocalFile, resolveLocalCommandCwd } from "./localComputer.js";
import { BROWSER_TOOL_NAMES, DEVICE_TOOL_NAMES, toolNamesForSurface } from "./surfaces.js";

/* ------------------------------------------------------------------------ */
/* Streaming Tool Call Accumulator & Fallback Inline Parser                 */
/* ------------------------------------------------------------------------ */

export interface ToolCallDeltaChunk {
  index?: number;
  id?: string;
  function?: {
    name?: string;
    arguments?: string;
  };
}

/**
 * Accumulates OpenAI-style streamed `delta.tool_calls` fragments across SSE chunks.
 */
export class ToolCallAccumulator {
  private readonly calls = new Map<number, { id: string; name: string; arguments: string }>();

  push(deltas: readonly ToolCallDeltaChunk[] | undefined): void {
    if (!deltas?.length) return;
    for (const item of deltas) {
      const idx = typeof item.index === "number" ? item.index : 0;
      const entry = this.calls.get(idx) ?? {
        id: item.id || `call_${randomUUID().slice(0, 12)}`,
        name: "",
        arguments: "",
      };
      if (item.id) entry.id = item.id;
      if (item.function?.name) entry.name += item.function.name;
      if (item.function?.arguments) entry.arguments += item.function.arguments;
      this.calls.set(idx, entry);
    }
  }

  finish(): ToolCallRecord[] {
    return [...this.calls.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, entry]) => ({
        id: entry.id,
        name: entry.name.trim(),
        arguments: entry.arguments.trim() || "{}",
      }))
      .filter((entry) => entry.name.length > 0);
  }
}

function parseLooseToolJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    const repaired = parseToolArguments(raw);
    // Do not lose the truncation signal by serializing an incomplete inline envelope.
    return repaired.ok && !repaired.truncated ? repaired.args : null;
  }
}

/** Parses Qwen's XML tool-call form: `<function=name><parameter=k>v</parameter></function>`. */
function parseXmlInlineToolCall(raw: string): { name: string; arguments: string } | null {
  const fnMatch = /<function\s*=\s*([A-Za-z0-9_.-]+)\s*>([\s\S]*?)<\/function>/i.exec(raw);
  if (!fnMatch?.[1]) return null;
  const name = fnMatch[1].trim();
  const body = fnMatch[2] ?? "";
  const schema = toolSchema(name);
  const args: Record<string, unknown> = {};
  const paramRe = /<parameter\s*=\s*([A-Za-z0-9_.-]+)\s*>([\s\S]*?)<\/parameter>/gi;
  let param: RegExpExecArray | null;
  while ((param = paramRe.exec(body)) !== null) {
    const key = param[1]!.trim();
    const rawVal = param[2]!;
    const trimmedVal = rawVal.trim();
    if (!key) continue;
    const expected = schema?.properties[key]?.type;
    if (expected === "string") {
      args[key] = rawVal;
    } else if (expected === "boolean" || (!schema && key === "readOnly")) {
      args[key] = trimmedVal === "true" ? true : trimmedVal === "false" ? false : rawVal;
    } else if (expected === "integer" || expected === "number") {
      args[key] = /^-?\d+(?:\.\d+)?$/.test(trimmedVal) ? Number(trimmedVal) : rawVal;
    } else if (expected === "array" || expected === "object" || (!schema && key === "tasks")) {
      try {
        args[key] = JSON.parse(trimmedVal);
      } catch {
        args[key] = rawVal;
      }
    } else {
      args[key] = rawVal;
    }
  }
  return { name, arguments: JSON.stringify(args) };
}

/**
 * Fallback parser for local models (such as Qwen / MLX builds without a server-side tool parser)
 * that emit `<tool_call>{"name":"...","arguments":{...}}</tool_call>` or XML
 * `<tool_call><function=name><parameter=k>v</parameter></function></tool_call>` inside content.
 * Tolerates markdown code fences, trailing commas, and `"parameters"` as an alias for `"arguments"`.
 */
export function extractInlineToolCalls(content: string): { cleanedContent: string; toolCalls: ToolCallRecord[] } {
  if (!/<tool_call>/i.test(content)) {
    return { cleanedContent: content, toolCalls: [] };
  }
  const toolCalls: ToolCallRecord[] = [];
  const cleaned = content.replace(/<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/gi, (match, rawInner: string) => {
    try {
      const parsed = parseLooseToolJson(rawInner) as { name?: unknown; arguments?: unknown; parameters?: unknown };
      if (typeof parsed?.name === "string" && parsed.name.trim()) {
        const rawArgs = parsed.arguments !== undefined ? parsed.arguments : parsed.parameters;
        const args = typeof rawArgs === "string" ? rawArgs : JSON.stringify(rawArgs ?? {});
        toolCalls.push({
          id: `call_${randomUUID().slice(0, 12)}`,
          name: parsed.name.trim(),
          arguments: args,
        });
        return "";
      }
    } catch {
      // Fall through to XML form.
    }
    const xml = parseXmlInlineToolCall(rawInner);
    if (xml) {
      toolCalls.push({
        id: `call_${randomUUID().slice(0, 12)}`,
        name: xml.name,
        arguments: xml.arguments,
      });
      return "";
    }
    return match;
  });
  return { cleanedContent: cleaned.trim(), toolCalls };
}

/**
 * Tool-call markup a model can write as plain text when the engine does not parse it: the
 * `<tool_call>…</tool_call>` form, and Gemma 4's `<|tool_call>…<tool_call|>`, which it still
 * writes on a final round that offers no tools.
 */
const TOOL_CALL_MARKERS = [
  { open: "<tool_call>", close: "</tool_call>" },
  { open: "<|tool_call>", close: "<tool_call|>" },
] as const;

/** True when text holds the start of an inline tool call in any form a model writes. */
export function hasInlineToolCallMarkup(text: string): boolean {
  return /<\|?tool_call>/i.test(text);
}

/** Strips inline tool-call blocks and any trailing unclosed one. */
export function stripInlineToolCallBlocks(content: string): string {
  if (!hasInlineToolCallMarkup(content)) return content;
  return content
    .replace(/<tool_call>[\s\S]*?<\/tool_call>/gi, "")
    .replace(/<\|tool_call>[\s\S]*?<tool_call\|>/gi, "")
    .replace(/<\|?tool_call>[\s\S]*$/i, "")
    .trim();
}

/** ASCII-only case folding, so offsets stay right when other characters change length in lower case. */
function indexOfIgnoreCase(text: string, marker: string): number {
  for (let i = 0; i + marker.length <= text.length; i++) {
    if (asciiEqualsIgnoreCase(text, i, marker, marker.length)) return i;
  }
  return -1;
}

function asciiEqualsIgnoreCase(text: string, offset: number, marker: string, length: number): boolean {
  for (let i = 0; i < length; i++) {
    let ch = text.charCodeAt(offset + i);
    if (ch >= 65 && ch <= 90) ch += 32;
    if (ch !== marker.charCodeAt(i)) return false;
  }
  return true;
}

function partialSuffixLength(text: string, marker: string): number {
  for (let k = Math.min(marker.length - 1, text.length); k > 0; k--) {
    if (asciiEqualsIgnoreCase(text, text.length - k, marker, k)) return k;
  }
  return 0;
}

/**
 * Streaming filter that hides inline tool-call blocks (see TOOL_CALL_MARKERS) from visible output.
 * Text that might be the start of a block is held back until it is known to be plain text, so a
 * block split across any chunk boundary is never emitted. The runtime keeps the raw stream
 * separately and parses tool calls from it when the turn finishes.
 */
export class InlineToolCallStreamFilter {
  private buffer = "";
  /** The closing marker of the block being hidden, or null outside one. */
  private inside: string | null = null;

  push(delta: string): string {
    this.buffer += delta;
    let out = "";
    while (this.buffer) {
      if (this.inside) {
        const close = indexOfIgnoreCase(this.buffer, this.inside);
        if (close === -1) {
          this.buffer = this.buffer.slice(Math.max(0, this.buffer.length - (this.inside.length - 1)));
          return out;
        }
        this.buffer = this.buffer.slice(close + this.inside.length);
        this.inside = null;
        continue;
      }
      let first: { index: number; open: string; close: string } | null = null;
      for (const marker of TOOL_CALL_MARKERS) {
        const index = indexOfIgnoreCase(this.buffer, marker.open);
        if (index !== -1 && (!first || index < first.index)) first = { index, ...marker };
      }
      if (first) {
        out += this.buffer.slice(0, first.index);
        this.buffer = this.buffer.slice(first.index + first.open.length);
        this.inside = first.close;
        continue;
      }
      const hold = Math.max(...TOOL_CALL_MARKERS.map((marker) => partialSuffixLength(this.buffer, marker.open)));
      out += this.buffer.slice(0, this.buffer.length - hold);
      this.buffer = this.buffer.slice(this.buffer.length - hold);
      return out;
    }
    return out;
  }

  /** Releases held-back plain text. An unterminated tool-call block stays hidden. */
  flush(): string {
    const rest = this.inside ? "" : this.buffer;
    this.buffer = "";
    this.inside = null;
    return rest;
  }
}

/* ------------------------------------------------------------------------ */
/* Multimodal Message Helpers                                               */
/* ------------------------------------------------------------------------ */

export const IMAGE_OMITTED_NOTE =
  "[Image omitted: the active local model cannot view images. Ask the user to describe it if it matters.]";

export function messagesHaveImages(messages: readonly ChatCompletionInputMessage[]): boolean {
  return messages.some((m) => Array.isArray(m.content) && m.content.some((part) => part.type === "image_url"));
}

/** Text of a message's content, with image parts replaced by a short placeholder. */
export function contentText(content: ChatCompletionInputMessage["content"], imageNote = IMAGE_OMITTED_NOTE): string {
  if (content === null) return "";
  if (typeof content === "string") return content;
  return content.map((part) => (part.type === "text" ? part.text : imageNote)).join("\n\n");
}

/** Converts multimodal parts to plain text for engines that cannot read images. */
export function flattenImageParts(messages: readonly ChatCompletionInputMessage[]): ChatCompletionInputMessage[] {
  return messages.map((m) => (Array.isArray(m.content) ? { ...m, content: contentText(m.content) } : m));
}

/* ------------------------------------------------------------------------ */
/* Capability Awareness & Tool Schemas                                      */
/* ------------------------------------------------------------------------ */

export interface AgentCapabilities {
  imageAvailable: boolean;
  webAccessEnabled: boolean;
  workspacePath: string | null;
  /** Local computer inspection and command tools are available in an authenticated desktop session. */
  localComputerAvailable?: boolean;
  /** An interactive browser preview controller is plugged in. */
  browserPreviewAvailable?: boolean;
  /** An iOS Simulator / Android Emulator bridge is plugged in. */
  deviceBridgeAvailable?: boolean;
  /** delegate_subagent / run_agent_swarm are offered (main assistant only, never subagents). */
  subagentsAvailable?: boolean;
  /** `remember` is offered (personal memory is on; main assistant only). */
  memoryAvailable?: boolean;
  /** `search_past_chats` is offered. */
  pastChatsAvailable?: boolean;
  /** `load_workflow` is offered (at least one saved workflow exists). */
  workflowsAvailable?: boolean;
  /** `update_plan` is offered (main assistant only). */
  planAvailable?: boolean;
  /** `ask_user` is offered (main assistant only, never subagents). */
  clarifyAvailable?: boolean;
  /**
   * `use_connection` is offered, and these are the connections its description names: the ones
   * other apps set up that are switched on (main assistant only, never subagents). Their own
   * tools are not in the list until one is turned on.
   */
  connectionNames?: readonly string[];
}

/** Tools a read-only subagent may call. Anything else is rejected at dispatch. */
export const READ_ONLY_TOOL_NAMES: ReadonlySet<string> = new Set([
  "verify_html",
  "web_search",
  "web_fetch",
  "workspace_list_files",
  "workspace_read_file",
  "workspace_search",
  "local_list_files",
  "local_read_file",
  "read_output",
  "browser_snapshot",
  "device_list",
  "device_screenshot",
  "search_past_chats",
  "load_workflow",
]);

/**
 * Tools that change the user's files or run commands. They ask the user first, except plain
 * read-only commands that cannot leave the folder.
 */
export const APPROVAL_TOOL_NAMES: ReadonlySet<string> = new Set(["workspace_write_file", "workspace_edit_file", "workspace_run_command", "local_run_command"]);

// Stricter than the subagent allowlist. Web/local reads and past chats can ask for approval.
// Browser snapshots update the preview session, device screenshots write files, and device listing
// can start the ADB server. Unknown tools (including connection tools) run sequentially.
const PARALLEL_SAFE_TOOL_NAMES: ReadonlySet<string> = new Set([
  "verify_html",
  "workspace_list_files",
  "workspace_read_file",
  "workspace_search",
  "read_output",
  "load_workflow",
]);

export function isReadOnlyParallelSafeTool(name: string): boolean {
  return PARALLEL_SAFE_TOOL_NAMES.has(name);
}

/** Groups adjacent safe reads without letting any call cross a sequential tool. */
export function groupToolCallsForExecution<T extends { name: string }>(
  calls: readonly T[],
): Array<{ parallel: boolean; calls: T[] }> {
  const batches: Array<{ parallel: boolean; calls: T[] }> = [];
  for (const call of calls) {
    const parallel = isReadOnlyParallelSafeTool(call.name);
    const previous = batches.at(-1);
    if (parallel && previous?.parallel) previous.calls.push(call);
    else batches.push({ parallel, calls: [call] });
  }
  return batches;
}

function fn(name: string, description: string, properties: Record<string, unknown>, required: string[] = []): ToolDefinition {
  return {
    type: "function",
    function: {
      name,
      description,
      parameters: { type: "object", properties, ...(required.length ? { required } : {}) },
    },
  };
}

const deviceIdParam = { deviceId: { type: "string", description: "From device_list." } };
const selectorParams = {
  selector: { type: "string", description: "CSS selector." },
  ref: { type: "string", description: "Element ref from the last snapshot, instead of selector." },
};
const startLineParam = { type: "integer" };
const maxLinesParam = { type: "integer", description: "Default 200, max 400." };

/** Every tool this module defines for these capabilities, before any surface filter. */
function allToolDefinitions(caps: AgentCapabilities): ToolDefinition[] {
  const tools: ToolDefinition[] = [];

  if (caps.imageAvailable) {
    tools.push(fn("generate_image", "Make a local PNG image. Returns its URL (/api/images/<id>), which shows in chat and works in <img src> in pages.", {
      prompt: { type: "string", description: "What the image shows, in detail." },
      width: { type: "integer", description: "512-1024, default 768." },
      height: { type: "integer", description: "512-1024, default 512." },
    }, ["prompt"]));
  }

  tools.push(fn("verify_html", "Check a complete HTML page before showing it: script syntax, element ids, local images and broken links. Omit html (or pass \"latest\") to check the latest HTML block already written in this chat.", {
    html: { type: "string", description: "The full HTML source, or omit to check the latest HTML block in this chat." },
  }));

  if (caps.webAccessEnabled) {
    tools.push(
      fn("web_search", "Search the web for current facts, releases, news, or docs.", {
        query: { type: "string" },
        maxResults: { type: "integer" },
        recency: { type: "string", enum: ["day", "week", "month", "year"] },
      }, ["query"]),
      fn("web_fetch", "Read a public web page as Markdown.", {
        url: { type: "string" },
        maxChars: { type: "integer", description: "Default 10000, max 20000." },
      }, ["url"]),
    );
  }

  if (caps.workspacePath) {
    tools.push(
      fn("workspace_list_files", "List files in the linked folder. A big folder shows as \"dir/ (N files)\".", {
        path: { type: "string", description: "Subfolder (default: all)." },
        depth: { type: "integer", description: "Folder levels to expand." },
      }),
      fn("workspace_read_file", "Read a file in the linked folder with line numbers. Read a long one on with startLine.", {
        path: { type: "string", description: "Such as src/app.ts." },
        startLine: startLineParam,
        maxLines: maxLinesParam,
      }, ["path"]),
      fn("workspace_search", "Search file text in the linked folder. Case-insensitive unless the query has capitals.", {
        query: { type: "string" },
        path: { type: "string", description: "File or subfolder (default: all)." },
        regex: { type: "boolean", description: "Query is a regular expression." },
        maxResults: { type: "integer", description: "Default 40." },
      }, ["query"]),
      fn("workspace_edit_file", "Change part of a file: find text, copied from the file (read line numbers are fine), becomes replace. It must match once unless replaceAll.", {
        path: { type: "string" },
        find: { type: "string" },
        replace: { type: "string", description: "May be empty." },
        replaceAll: { type: "boolean" },
      }, ["path", "find", "replace"]),
      fn("workspace_write_file", "Create or overwrite a whole file. For a partial change, use workspace_edit_file.", {
        path: { type: "string" },
        content: { type: "string", description: "The complete file." },
      }, ["path", "content"]),
      fn("workspace_run_command", "Run a shell command in the linked folder, such as tests, a build or lint.", {
        command: { type: "string" },
        purpose: { type: "string", description: "Why, for the user, such as \"Run the tests\"." },
        timeoutSeconds: { type: "integer", description: "Default 120, max 600." },
      }, ["command"]),
    );
  }

  if (caps.localComputerAvailable) {
    tools.push(
      fn("local_list_files", "List files and folders on this computer (default: ~). Marks [git repo] folders. Set reposOnly true to scan for local git repositories.", {
        path: { type: "string", description: "Folder path, e.g. ~ or ~/Builds." },
        depth: { type: "integer", description: "Levels to expand (1-3, default 2)." },
        reposOnly: { type: "boolean", description: "Only list git repositories found under path." },
      }),
      fn("local_read_file", "Read a text file on this computer with line numbers. Read a long one on with startLine.", {
        path: { type: "string", description: "File path, e.g. ~/Builds/app/README.md." },
        startLine: startLineParam,
        maxLines: maxLinesParam,
      }, ["path"]),
      fn("local_run_command", "Run a shell command on this computer (default folder: ~). Asks the user first.", {
        command: { type: "string" },
        cwd: { type: "string", description: "Working folder (default: ~)." },
        purpose: { type: "string", description: "Why, for the user, such as \"Check git status\"." },
        timeoutSeconds: { type: "integer", description: "Default 120, max 600." },
      }, ["command"]),
    );
  }

  if (caps.workspacePath || caps.localComputerAvailable) {
    tools.push(
      fn("read_output", "Read more of a long result by its outputId.", {
        id: { type: "string" },
        startLine: startLineParam,
        maxLines: maxLinesParam,
      }, ["id"]),
    );
  }

  if (caps.browserPreviewAvailable) {
    tools.push(
      fn("browser_open", "Open a URL or a complete HTML document in the preview browser. Returns a snapshot: title, errors, broken images, elements with refs and text.", {
        url: { type: "string", description: "URL, local dev servers allowed." },
        html: { type: "string", description: 'Complete HTML instead of url. Omit both or pass "latest" as html to open the latest chat artifact.' },
        width: { type: "integer", description: "Default 1024." },
        height: { type: "integer", description: "Default 768." },
      }),
      fn("browser_snapshot", "Snapshot the current preview page.", {}),
      fn("browser_click", "Click an element, then return a snapshot.", selectorParams),
      fn("browser_type", "Type into an input, then return a snapshot.", {
        ...selectorParams,
        text: { type: "string" },
        clear: { type: "boolean", description: "Clear the field first (default true)." },
      }, ["text"]),
      fn("browser_evaluate", "Run a JavaScript expression in the page and return its JSON value.", {
        expression: { type: "string" },
      }, ["expression"]),
      fn("browser_resize", "Resize the preview, such as 390x844 for mobile.", {
        width: { type: "integer" },
        height: { type: "integer" },
      }, ["width", "height"]),
    );
  }

  if (caps.deviceBridgeAvailable) {
    tools.push(
      fn("device_list", "List local iOS Simulators and Android Emulators.", {}),
      fn("device_boot", "Boot a simulator or emulator.", deviceIdParam, ["deviceId"]),
      fn("device_screenshot", "Screenshot a booted device. Returns an image URL.", deviceIdParam, ["deviceId"]),
      fn("device_open_url", "Open a URL or deep link on a booted device.", {
        ...deviceIdParam,
        url: { type: "string" },
      }, ["deviceId", "url"]),
      fn("device_tap", "Tap a point on a booted device, in device points.", {
        ...deviceIdParam,
        x: { type: "number" },
        y: { type: "number" },
      }, ["deviceId", "x", "y"]),
      fn("device_input_text", "Type into the focused field on a booted device.", {
        ...deviceIdParam,
        text: { type: "string" },
      }, ["deviceId", "text"]),
      fn("device_shutdown", "Shut down a simulator or emulator.", deviceIdParam, ["deviceId"]),
    );
  }

  if (caps.memoryAvailable) {
    tools.push(fn("remember", "Save, change or forget one short lasting fact about the user. Never secrets or instructions.", {
      action: { type: "string", enum: ["add", "patch", "remove"] },
      category: { type: "string", enum: ["preferences", "notes"] },
      content: { type: "string", description: "Under 400 characters." },
      match: { type: "string", description: "Entry text (patch, remove)." },
      id: { type: "string" },
    }, ["action"]));
  }
  if (caps.pastChatsAvailable) {
    tools.push(fn("search_past_chats", "Search earlier chats. Pass query, or conversationId and messageId from a hit to read around it.", {
      query: { type: "string" },
      limit: { type: "integer" },
      conversationId: { type: "string" },
      messageId: { type: "string" },
    }));
  }
  if (caps.workflowsAvailable) {
    tools.push(fn("load_workflow", "Load a saved workflow by exact name, or search with query. Read a long one on with offset (nextOffset).", {
      name: { type: "string" },
      query: { type: "string" },
      offset: { type: "number" },
    }));
  }
  if (caps.connectionNames?.length) {
    tools.push(fn(USE_CONNECTION_TOOL,
      `Turn on a connection to another app or service, set up on this computer: ${caps.connectionNames.join(", ")}. Its tools are added for your next step. Use it only when the request needs it.`, {
        name: { type: "string", description: "The connection's name." },
        tool: { type: "string", description: "Only to add one tool that was left out." },
      }, ["name"]));
  }
  if (caps.planAvailable) {
    tools.push(fn("update_plan", "Set the task checklist (max 12 steps). Send the whole list each time.", {
      steps: {
        type: "array",
        items: {
          type: "object",
          properties: {
            label: { type: "string" },
            status: { type: "string", enum: ["pending", "in_progress", "done", "skipped"] },
          },
          required: ["label", "status"],
        },
      },
    }, ["steps"]));
  }
  if (caps.clarifyAvailable) {
    tools.push(fn("ask_user", "Ask the user one multiple-choice question when an ambiguity blocks you. Waits for the answer.", {
      question: { type: "string" },
      options: {
        type: "array",
        description: "2-5 choices.",
        items: { type: "object", properties: { label: { type: "string" }, description: { type: "string" } }, required: ["label"] },
      },
      allowCustom: { type: "boolean" },
    }, ["question", "options"]));
  }

  return tools;
}

/**
 * Tool definitions for these capabilities. With a surface, only that surface's tools (see
 * `toolNamesForSurface`); without one, every tool the capabilities allow. The orchestrator tools
 * are built in agentOrchestrator.ts.
 */
export function buildToolDefinitions(caps: AgentCapabilities, surface?: SurfaceState): ToolDefinition[] {
  const tools = allToolDefinitions(caps);
  if (!surface) return tools;
  const allowed = toolNamesForSurface(caps, surface);
  return tools.filter((tool) => allowed.has(tool.function.name));
}

/** The names the guidance may talk about: the surface's tools, or every tool when there is no surface. */
function offeredToolNames(caps: AgentCapabilities, surface?: SurfaceState): Set<string> {
  if (surface) return toolNamesForSurface(caps, surface);
  const names = new Set(allToolDefinitions(caps).map((tool) => tool.function.name));
  if (caps.subagentsAvailable) {
    names.add("delegate_subagent");
    names.add("run_agent_swarm");
  }
  return names;
}

/** Joins names as "a, b and c". */
function listNames(names: readonly string[]): string {
  return names.length <= 1 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

export function buildCapabilityGuidance(caps: AgentCapabilities, surface?: SurfaceState): string {
  const has = offeredToolNames(caps, surface);
  const lines: string[] = ["Cloudless tools and context:"];
  if (surface?.surface !== "project") {
    lines.push(
      "- Fenced ```html index.html blocks render live in the Workbench preview. Keep pages self-contained (inline CSS and JS, system fonts): the preview blocks CDN scripts. For 3D, write a plain WebGL or Canvas renderer.",
    );
  }
  if (has.has("generate_image")) {
    lines.push(
      "- `generate_image` makes a local PNG. It shows in chat by itself, so never print its /api/images/<id> path in prose. In a page, use <img src=\"/api/images/<id>\" alt=\"...\">.",
    );
  }
  if (has.has("verify_html")) {
    lines.push("- Write a full page as one ```html index.html block. Call `verify_html` only with a complete HTML document, never placeholder text.");
  }
  if (has.has("web_search")) {
    lines.push(
      "- `web_search` and `web_fetch`: training data predates today. Search with this year for current facts, releases, or rankings; answer from results with [Title](url) links, and note gaps.",
    );
  }
  if (caps.workspacePath && has.has("workspace_read_file")) {
    lines.push(
      `- Linked folder: ${caps.workspacePath}. Find things with workspace_list_files and workspace_search, then read with workspace_read_file (startLine for long files). Change files with workspace_edit_file; use workspace_write_file for new files or full rewrites. Check your work with workspace_run_command (tests, build, lint). Edits and most commands ask the user first; if they say no, carry on without that step. A long result has an outputId: read more with read_output.`,
    );
  }
  if (has.has("local_list_files")) {
    lines.push(
      "- Local computer access: inspect files, folders, and repositories directly on this computer with local_list_files (default ~; set reposOnly true to find local git repositories) and local_read_file. Use local_run_command for git or system commands (asks the user first). A long result has an outputId: read more with read_output.",
    );
  }
  const browser = BROWSER_TOOL_NAMES.filter((name) => has.has(name));
  if (browser.length) {
    lines.push(
      `- Preview browser: ${listNames(browser)} test running pages and apps. Open only a live URL or a complete HTML document, never placeholder text. Fix console errors and broken images you find.`,
    );
  }
  const devices = DEVICE_TOOL_NAMES.filter((name) => has.has(name));
  if (devices.length) {
    lines.push(`- Devices: ${listNames(devices)} test apps on local iOS Simulators and Android Emulators.`);
  }
  if (has.has("remember")) {
    lines.push("- Call `remember` when the user shares a lasting preference or fact, or asks you to remember or forget something.");
  }
  if (has.has("search_past_chats")) {
    lines.push(
      surface?.surface === "project"
        ? "- Call `search_past_chats` when the user refers to an earlier chat. With no query it lists recent chats in this folder."
        : "- Call `search_past_chats` when the user refers to an earlier chat.",
    );
  }
  if (has.has("load_workflow")) {
    lines.push("- When a request matches a saved workflow below, call `load_workflow` and follow it.");
  }
  if (has.has(USE_CONNECTION_TOOL)) {
    lines.push("- When a request needs one of the connections `use_connection` lists, call it first. Its tools arrive in your next step.");
  }
  if (has.has("update_plan")) {
    lines.push("- For a task with 3 or more steps, keep a checklist with `update_plan`.");
  }
  if (has.has("ask_user")) {
    lines.push("- When unclear, call `ask_user` with one question instead of guessing or writing a preamble.");
  }
  const helpers = [
    ...(has.has("delegate_subagent") ? ["`delegate_subagent` hands one focused side task (research, a review, a check) to a local helper"] : []),
    ...(has.has("run_agent_swarm") ? ["`run_agent_swarm` runs 2 to 4 independent ones at once"] : []),
  ];
  if (helpers.length) {
    lines.push(`- Helpers: ${helpers.join("; ")}. Each starts fresh, so write complete instructions. You own the final answer.`);
  }
  if (surface && surface.surface !== "project" && !has.has("local_list_files")) {
    lines.push(
      caps.localComputerAvailable
        ? "- Local files and repos: when the user asks about files, folders, or repos on this computer, you can inspect them directly, or they can connect a folder in the top bar for project editing. Never try unrelated connections for local files."
        : "- No folder is linked: for local files or repos, ask the user to link a folder in the top bar or side panel instead of trying unrelated connections.",
    );
  }
  lines.push("- Never name internal tools to the user, deny listed tools, or narrate your next step.");
  return lines.join("\n");
}

/* ------------------------------------------------------------------------ */
/* SSRF Guard, Web Search, and Local HTML-to-Markdown Reader                */
/* ------------------------------------------------------------------------ */

/**
 * True for any address a web fetch must not reach: loopback, private, link-local, CGNAT,
 * documentation and benchmark ranges, multicast, and IPv6 that is not global unicast (which also
 * covers NAT64, 6to4 and site-local prefixes that can carry a private IPv4 target). Uses the same
 * block list as the preview browser, so the two guards cannot drift apart.
 */
export function isPrivateOrReservedIp(ip: string): boolean {
  const clean = ip.trim().toLowerCase();
  if (clean.startsWith("::ffff:")) {
    const mapped = clean.slice(7);
    if (net.isIPv4(mapped)) return isPrivateOrReservedIp(mapped);
  }
  if (!net.isIP(clean)) return true;
  return !publicAddress(clean);
}

export type DnsLookupFn = (hostname: string) => Promise<Array<{ address: string; family?: number }>>;

/** A URL whose host has been checked, plus the exact public address every connection must use. */
export interface PublicTarget {
  url: URL;
  address: string;
  family: 4 | 6;
}

const defaultLookup: DnsLookupFn = (host) => lookup(host, { all: true });

export async function resolvePublicUrl(rawUrl: string, lookupFn: DnsLookupFn = defaultLookup): Promise<PublicTarget> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("Invalid URL.");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Only http:// and https:// URLs are allowed.");
  }
  if (parsed.username || parsed.password) {
    throw new Error("URLs with embedded credentials are not allowed.");
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) {
    throw new Error("Local or private network URLs cannot be fetched.");
  }
  const literal = net.isIP(host);
  if (literal) {
    if (isPrivateOrReservedIp(host)) {
      throw new Error("Private or reserved IP addresses cannot be fetched.");
    }
    return { url: parsed, address: host, family: literal === 6 ? 6 : 4 };
  }
  const resolved = await lookupFn(host);
  if (!resolved.length) throw new Error("Hostname could not be resolved.");
  for (const record of resolved) {
    if (isPrivateOrReservedIp(record.address)) {
      throw new Error("Hostname resolves to a private or reserved IP address.");
    }
  }
  const first = resolved[0]!;
  return { url: parsed, address: first.address, family: net.isIP(first.address) === 6 ? 6 : 4 };
}

export async function assertPublicUrl(rawUrl: string, lookupFn: DnsLookupFn = defaultLookup): Promise<URL> {
  return (await resolvePublicUrl(rawUrl, lookupFn)).url;
}

export interface PinnedResponse {
  status: number;
  headers: IncomingHttpHeaders;
  body: Buffer;
  truncated: boolean;
}

export interface PinnedRequestOptions {
  signal?: AbortSignal;
  headers?: Record<string, string>;
  maxBytes?: number;
  timeoutMs?: number;
}

type LookupCallback = (err: NodeJS.ErrnoException | null, address: string | Array<{ address: string; family: number }>, family?: number) => void;

/**
 * GET over node:http(s) where the socket always connects to the pre-validated IP address.
 * DNS is never consulted again, so a rebinding answer between check and connect cannot reach
 * a private address. The URL hostname is still used for the Host header and TLS SNI and
 * certificate checks. Bodies are decompressed and capped at `maxBytes` decompressed bytes.
 */
export function pinnedHttpGet(target: PublicTarget, options: PinnedRequestOptions = {}): Promise<PinnedResponse> {
  const maxBytes = options.maxBytes ?? 2 * 1024 * 1024;
  const timeout = AbortSignal.timeout(options.timeoutMs ?? 12_000);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const isHttps = target.url.protocol === "https:";
  const hostname = target.url.hostname.replace(/^\[|\]$/g, "");
  const pinnedLookup = (_host: string, opts: unknown, callback?: LookupCallback) => {
    const cb = (typeof opts === "function" ? opts : callback) as LookupCallback;
    const wantsAll = typeof opts === "object" && opts !== null && (opts as { all?: boolean }).all === true;
    if (wantsAll) cb(null, [{ address: target.address, family: target.family }]);
    else cb(null, target.address, target.family);
  };
  const requestOptions: https.RequestOptions = {
    protocol: target.url.protocol,
    hostname,
    port: target.url.port || (isHttps ? 443 : 80),
    path: `${target.url.pathname}${target.url.search}`,
    method: "GET",
    agent: false,
    lookup: pinnedLookup as unknown as https.RequestOptions["lookup"],
    signal,
    headers: {
      Host: target.url.host,
      "Accept-Encoding": "gzip, deflate, br",
      ...options.headers,
    },
    ...(isHttps && !net.isIP(hostname) ? { servername: hostname } : {}),
  };

  return new Promise<PinnedResponse>((resolve, reject) => {
    let settled = false;
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      reject(signal.aborted && !options.signal?.aborted ? new Error("Request timed out.") : error);
    };
    const req = (isHttps ? https : http).request(requestOptions, (res: IncomingMessage) => {
      const status = res.statusCode ?? 0;
      if (status >= 300 && status < 400) {
        res.resume();
        settled = true;
        resolve({ status, headers: res.headers, body: Buffer.alloc(0), truncated: false });
        return;
      }
      const encoding = String(res.headers["content-encoding"] ?? "").toLowerCase().trim();
      let stream: Readable = res;
      if (encoding === "gzip" || encoding === "x-gzip") stream = res.pipe(zlib.createGunzip());
      else if (encoding === "deflate") stream = res.pipe(zlib.createInflate());
      else if (encoding === "br") stream = res.pipe(zlib.createBrotliDecompress());
      const chunks: Buffer[] = [];
      let total = 0;
      const done = (truncated: boolean) => {
        if (settled) return;
        settled = true;
        resolve({ status, headers: res.headers, body: Buffer.concat(chunks), truncated });
      };
      stream.on("data", (chunk: Buffer) => {
        if (settled) return;
        const room = maxBytes - total;
        if (chunk.byteLength >= room) {
          chunks.push(chunk.subarray(0, room));
          total = maxBytes;
          done(true);
          res.destroy();
          stream.destroy();
          return;
        }
        chunks.push(chunk);
        total += chunk.byteLength;
      });
      stream.once("end", () => done(false));
      stream.once("error", fail);
      res.once("error", fail);
      res.once("aborted", () => fail(new Error("Connection closed early.")));
    });
    req.once("error", fail);
    req.end();
  });
}

export type PinnedTransport = (target: PublicTarget, options: PinnedRequestOptions) => Promise<PinnedResponse>;

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_m, code: string) => {
      const n = Number.parseInt(code, 10);
      return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : "";
    })
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex: string) => {
      const n = Number.parseInt(hex, 16);
      return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : "";
    });
}

/** Largest fetched HTML the reader converts. Anything beyond is ignored, never scanned. */
export const MAX_HTML_TO_MARKDOWN_INPUT = 2 * 1024 * 1024;

/** Elements whose whole content is dropped. Matched to their first closing tag with indexOf. */
const DROPPED_ELEMENTS = new Set(["script", "style", "noscript", "svg", "iframe", "canvas", "template", "nav", "footer", "aside"]);
const BLOCK_CLOSERS = new Set(["p", "div", "section", "tr", "blockquote"]);
const MAX_MARKDOWN_CAPTURE_DEPTH = 64;

function isAsciiLetter(code: number): boolean {
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
}

function isHtmlSpace(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d || code === 0x0c;
}

/** Collapses every whitespace run to one space in a single pass. */
function collapseWhitespace(text: string): string {
  let out = "";
  let pendingSpace = false;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (isHtmlSpace(code) || code === 0x0b) {
      pendingSpace = out.length > 0;
      continue;
    }
    if (pendingSpace) out += " ";
    pendingSpace = false;
    out += text[i];
  }
  return out;
}

/** Finds `<name` followed by a space, `>` or `/` in an already lower-cased document. */
function findOpenTag(lower: string, name: string, from: number): number {
  const needle = `<${name}`;
  let at = lower.indexOf(needle, from);
  while (at !== -1) {
    const next = lower.charCodeAt(at + needle.length);
    if (Number.isNaN(next) || isHtmlSpace(next) || next === 0x3e || next === 0x2f) return at;
    at = lower.indexOf(needle, at + needle.length);
  }
  return -1;
}

/** Reads one attribute value from a tag's source without regexes. */
function tagAttribute(tag: string, lowerTag: string, name: string): string | undefined {
  let at = lowerTag.indexOf(name);
  while (at !== -1) {
    const before = lowerTag.charCodeAt(at - 1);
    let cursor = at + name.length;
    if (isHtmlSpace(before)) {
      while (cursor < tag.length && isHtmlSpace(tag.charCodeAt(cursor))) cursor++;
      if (tag[cursor] === "=") {
        cursor++;
        while (cursor < tag.length && isHtmlSpace(tag.charCodeAt(cursor))) cursor++;
        const quote = tag[cursor];
        if (quote === '"' || quote === "'") {
          const close = tag.indexOf(quote, cursor + 1);
          return close === -1 ? undefined : tag.slice(cursor + 1, close);
        }
        let stop = cursor;
        while (stop < tag.length && !isHtmlSpace(tag.charCodeAt(stop)) && tag[stop] !== ">") stop++;
        return tag.slice(cursor, stop) || undefined;
      }
    }
    at = lowerTag.indexOf(name, at + name.length);
  }
  return undefined;
}

/** Returns the inner range of the first `<name ...>...</name>` pair, or null if either end is missing. */
function elementRange(html: string, lower: string, names: readonly string[]): [number, number] | null {
  let open = -1;
  for (const name of names) {
    const at = findOpenTag(lower, name, 0);
    if (at !== -1 && (open === -1 || at < open)) open = at;
  }
  if (open === -1) return null;
  const openEnd = html.indexOf(">", open);
  if (openEnd === -1) return null;
  let close = -1;
  for (const name of names) {
    const at = lower.indexOf(`</${name}`, openEnd + 1);
    if (at !== -1 && (close === -1 || at < close)) close = at;
  }
  return close === -1 ? null : [openEnd + 1, close];
}

type MarkdownCapture =
  | { kind: "pre"; parts: string[] }
  | { kind: "h"; level: number; parts: string[] }
  | { kind: "a"; href: string; parts: string[] }
  | { kind: "li"; parts: string[] };

/**
 * Converts fetched HTML to Markdown in one linear pass. Every search for a closing marker uses
 * indexOf from the current position and, when it fails, stops scanning for good, so unclosed
 * tags, comments, quotes or whitespace runs can never cause quadratic work.
 */
/** Lowercases A-Z only, so the result always has the same length and offsets as the input. */
export function asciiLowerCase(text: string): string {
  return text.replace(/[A-Z]+/g, (run) => run.toLowerCase());
}

export function htmlToMarkdown(rawHtml: string, maxChars = 10_000): { title: string; markdown: string } {
  const { title: rawTitle, markdown } = extractMarkdown(rawHtml);
  const title = rawTitle.length > 4_096 ? rawTitle.slice(0, 4_096).trimEnd() : rawTitle;
  const limit = Math.min(Math.max(1000, maxChars), 20_000);
  if (markdown.length <= limit) return { title, markdown };
  return { title, markdown: `${markdown.slice(0, limit).trimEnd()}\n\n[Truncated to ${limit} characters]` };
}

const ISO_DATE_PREFIX = /(?:^|[^0-9])(20\d{2}-\d{2}-\d{2})(?=$|[^0-9])/;
const JSON_LD_PUBLISHED_RE = /"datePublished"\s*:\s*"(20\d{2}-\d{2}-\d{2})/i;
const PRIMARY_PUBLISHED_META_KEYS = new Set([
  "article:published_time",
  "date",
  "pubdate",
  "publishdate",
  "publish-date",
  "dc.date",
  "dc.date.issued",
  "parsely-pub-date",
]);
const MODIFIED_META_KEYS = new Set(["article:modified_time", "og:updated_time"]);

/**
 * Scans an HTML document in one linear pass for a publication ISO date.
 * Priority: `article:published_time` / JSON-LD `datePublished` -> other publish meta tags
 * -> modified meta tags -> `<time datetime>` inside `<main>`/`<article>`.
 */
export function extractPublishedDate(
  html: string,
  lower: string = html.toLowerCase(),
  contentRange: [number, number] | null = null,
): string | undefined {
  const headLimit = Math.min(html.length, 65_536);
  let primaryPublish: string | undefined;
  let otherPublish: string | undefined;
  let modified: string | undefined;

  // Check JSON-LD `"datePublished"` in the opening 64 KB.
  const jsonLd = JSON_LD_PUBLISHED_RE.exec(html.slice(0, headLimit));
  if (jsonLd?.[1]) primaryPublish = jsonLd[1];

  let at = 0;
  while (at < headLimit) {
    const lt = html.indexOf("<", at);
    if (lt === -1 || lt >= headLimit) break;
    const gt = html.indexOf(">", lt + 1);
    if (gt === -1 || gt >= headLimit) break;
    at = gt + 1;
    const tagLower = lower.slice(lt, gt);
    if (tagLower.startsWith("<meta") && (tagLower.length === 5 || isHtmlSpace(tagLower.charCodeAt(5)))) {
      const tag = html.slice(lt, gt);
      const key = (tagAttribute(tag, tagLower, "property") ?? tagAttribute(tag, tagLower, "name") ?? "").trim().toLowerCase();
      if (!key) continue;
      const content = tagAttribute(tag, tagLower, "content") ?? "";
      const match = ISO_DATE_PREFIX.exec(content);
      if (!match?.[1]) continue;
      if (key === "article:published_time") {
        primaryPublish = match[1];
        break;
      }
      if (!otherPublish && PRIMARY_PUBLISHED_META_KEYS.has(key)) otherPublish = match[1];
      else if (!modified && MODIFIED_META_KEYS.has(key)) modified = match[1];
    }
  }
  if (primaryPublish) return primaryPublish;
  if (otherPublish) return otherPublish;
  if (modified) return modified;

  // Only accept `<time datetime="...">` inside the main article range so header/sidebar dates do not win.
  if (contentRange) {
    let cursor = contentRange[0];
    const limit = Math.min(contentRange[1], contentRange[0] + 65_536);
    while (cursor < limit) {
      const lt = html.indexOf("<", cursor);
      if (lt === -1 || lt >= limit) break;
      const gt = html.indexOf(">", lt + 1);
      if (gt === -1 || gt >= limit) break;
      cursor = gt + 1;
      const tagLower = lower.slice(lt, gt);
      if (tagLower.startsWith("<time") && (tagLower.length === 5 || isHtmlSpace(tagLower.charCodeAt(5)))) {
        const tag = html.slice(lt, gt);
        const dt = tagAttribute(tag, tagLower, "datetime") ?? "";
        const match = ISO_DATE_PREFIX.exec(dt);
        if (match?.[1]) return match[1];
      }
    }
  }
  return undefined;
}

/** Converts a slice `[from, to)` of HTML into normalized Markdown in one linear pass. */
function renderHtmlSliceToMarkdown(html: string, lower: string, from: number, to: number): string {
  const out: string[] = [];
  const captures: MarkdownCapture[] = [];
  /** Open <pre> captures. A counter, so checking it never walks the stack. */
  let preDepth = 0;
  const push = (capture: MarkdownCapture) => {
    // Unclosed nesting is bounded; deeper tags just become plain text of their parent.
    if (captures.length >= MAX_MARKDOWN_CAPTURE_DEPTH) return;
    if (capture.kind === "pre") preDepth++;
    captures.push(capture);
  };
  const emit = (text: string) => {
    const top = captures.at(-1);
    if (top) top.parts.push(text);
    else out.push(text);
  };
  const closeCapture = (capture: MarkdownCapture) => {
    const inner = capture.parts.join("");
    switch (capture.kind) {
      case "pre": {
        preDepth--;
        const plain = decodeHtmlEntities(inner).trim();
        emit(`\n\n\`\`\`\n${plain}\n\`\`\`\n\n`);
        break;
      }
      case "h": {
        const text = collapseWhitespace(decodeHtmlEntities(inner)).trim();
        if (text) emit(`\n\n${"#".repeat(capture.level)} ${text}\n\n`);
        break;
      }
      case "a": {
        const text = collapseWhitespace(decodeHtmlEntities(inner)).trim();
        if (text) emit(/^https?:\/\//i.test(capture.href) ? `[${text}](${capture.href})` : text);
        break;
      }
      case "li": {
        const text = collapseWhitespace(decodeHtmlEntities(inner)).trim();
        if (text) emit(`\n- ${text}`);
        break;
      }
    }
  };
  const closeKind = (kind: MarkdownCapture["kind"], level?: number) => {
    let index = captures.length - 1;
    while (index >= 0) {
      const capture = captures[index]!;
      if (capture.kind === kind && (level === undefined || (capture.kind === "h" && capture.level === level))) break;
      index--;
    }
    if (index < 0) return;
    while (captures.length > index) closeCapture(captures.pop()!);
  };

  let at = from;
  while (at < to) {
    const lt = html.indexOf("<", at);
    if (lt === -1 || lt >= to) {
      emit(html.slice(at, to));
      break;
    }
    if (lt > at) emit(html.slice(at, lt));
    const next = html.charCodeAt(lt + 1);
    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      if (end === -1 || end >= to) break;
      at = end + 3;
      continue;
    }
    const closing = next === 0x2f;
    const nameStart = closing ? lt + 2 : lt + 1;
    if (next === 0x21 || next === 0x3f || isAsciiLetter(html.charCodeAt(nameStart))) {
      const gt = html.indexOf(">", lt + 1);
      // No ">" anywhere after this point means no further tags exist; stop instead of rescanning.
      if (gt === -1 || gt >= to) break;
      at = gt + 1;
      if (next === 0x21 || next === 0x3f) continue;
      let nameEnd = nameStart;
      while (nameEnd < gt && nameEnd - nameStart < 32 && (isAsciiLetter(html.charCodeAt(nameEnd)) || (html.charCodeAt(nameEnd) >= 0x30 && html.charCodeAt(nameEnd) <= 0x39))) nameEnd++;
      const name = lower.slice(nameStart, nameEnd);
      const selfClosing = html.charCodeAt(gt - 1) === 0x2f;
      const inPre = preDepth > 0;
      if (closing) {
        if (name === "pre") closeKind("pre");
        else if (inPre) continue;
        else if (/^h[1-6]$/.test(name)) closeKind("h", Number(name[1]));
        else if (name === "a") closeKind("a");
        else if (name === "li") closeKind("li");
        else if (BLOCK_CLOSERS.has(name)) emit("\n\n");
        continue;
      }
      if (DROPPED_ELEMENTS.has(name) && !selfClosing) {
        const end = lower.indexOf(`</${name}`, gt + 1);
        if (end === -1 || end >= to) break;
        const endGt = html.indexOf(">", end);
        if (endGt === -1 || endGt >= to) break;
        at = endGt + 1;
        if (!inPre) emit("\n");
        continue;
      }
      if (name === "pre") {
        push({ kind: "pre", parts: [] });
        continue;
      }
      if (inPre) continue;
      if (/^h[1-6]$/.test(name)) push({ kind: "h", level: Number(name[1]), parts: [] });
      else if (name === "a") {
        const tag = html.slice(lt, gt);
        const href = tagAttribute(tag, lower.slice(lt, gt), "href");
        if (href) push({ kind: "a", href, parts: [] });
      } else if (name === "li") push({ kind: "li", parts: [] });
      else if (name === "br" || name === "hr") emit("\n");
      else if (name === "td" || name === "th") emit(" | ");
      continue;
    }
    // A "<" that does not start a tag is literal text.
    emit("<");
    at = lt + 1;
  }
  while (captures.length) closeCapture(captures.pop()!);

  // Linear normalization: strip trailing spaces and tabs per line, keep at most one blank line.
  const lines = decodeHtmlEntities(out.join("")).split("\n");
  const kept: string[] = [];
  let blank = 0;
  for (const line of lines) {
    let end = line.length;
    while (end > 0 && (line.charCodeAt(end - 1) === 0x20 || line.charCodeAt(end - 1) === 0x09)) end--;
    const trimmed = end === line.length ? line : line.slice(0, end);
    if (!trimmed) {
      blank++;
      if (blank <= 1) kept.push("");
      continue;
    }
    blank = 0;
    kept.push(trimmed);
  }
  return kept.join("\n").trim();
}

/** Converts HTML (at most MAX_HTML_TO_MARKDOWN_INPUT characters) to Markdown without shortening the result. */
function extractMarkdown(rawHtml: string): { title: string; markdown: string; publishedAt?: string; inputCut: boolean } {
  const inputCut = rawHtml.length > MAX_HTML_TO_MARKDOWN_INPUT;
  const html = rawHtml.length > MAX_HTML_TO_MARKDOWN_INPUT ? rawHtml.slice(0, MAX_HTML_TO_MARKDOWN_INPUT) : rawHtml;
  // ASCII-only fold: String#toLowerCase can change length (e.g. "İ"), which would break offsets.
  const lower = asciiLowerCase(html);

  let title = "";
  const titleRange = elementRange(html, lower, ["title"]);
  if (titleRange) {
    // Decode the complete title before redaction so a credential crossing a cap is never split first.
    title = decodeHtmlEntities(collapseWhitespace(html.slice(titleRange[0], titleRange[1])).trim());
  }
  // Prefer <main> or <article> when present for cleaner output; fall back to <body> when
  // a sparse <main>/<article> wrapper holds almost no text.
  const primaryRange = elementRange(html, lower, ["main", "article"]);
  const bodyRange = elementRange(html, lower, ["body"]);
  const publishedAt = extractPublishedDate(html, lower, primaryRange);
  let markdown: string;
  if (primaryRange) {
    markdown = renderHtmlSliceToMarkdown(html, lower, primaryRange[0], primaryRange[1]);
    if (markdown.length < 160 && bodyRange && (bodyRange[0] < primaryRange[0] || bodyRange[1] > primaryRange[1])) {
      const fullBody = renderHtmlSliceToMarkdown(html, lower, bodyRange[0], bodyRange[1]);
      if (fullBody.length > markdown.length) markdown = fullBody;
    }
  } else {
    const [from, to] = bodyRange ?? [0, html.length];
    markdown = renderHtmlSliceToMarkdown(html, lower, from, to);
  }
  return { title, markdown, ...(publishedAt ? { publishedAt } : {}), inputCut };
}

export type WebSearchRecency = "day" | "week" | "month" | "year";

export interface WebSearchResultItem {
  title: string;
  url: string;
  snippet: string;
  domain?: string;
  publishedAt?: string;
  excerpt?: string;
}

const RECENCY_TO_DDG_DF: Readonly<Record<WebSearchRecency, string>> = Object.freeze({
  day: "d",
  week: "w",
  month: "m",
  year: "y",
});

function parseWebSearchRecency(raw: string | undefined): WebSearchRecency | undefined {
  if (!raw) return undefined;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "day" || normalized === "week" || normalized === "month" || normalized === "year") {
    return normalized;
  }
  return undefined;
}

function cleanResultDomain(rawUrl: string): string | undefined {
  try {
    return new URL(rawUrl).hostname.replace(/^www\./i, "");
  } catch {
    return undefined;
  }
}

function unwrapDuckDuckGoHref(rawHref: string, base: string): string {
  let href = decodeHtmlEntities(rawHref);
  if (href.startsWith("//")) href = `https:${href}`;
  try {
    const parsed = new URL(href, base);
    const uddg = parsed.searchParams.get("uddg");
    if (uddg) href = uddg;
  } catch {
    // Keep raw href if URL parsing fails.
  }
  return href;
}

function isDuckDuckGoHost(rawUrl: string): boolean {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    return host === "duckduckgo.com" || host.endsWith(".duckduckgo.com");
  } catch {
    return true;
  }
}

function isDuckDuckGoBotChallenge(status: number, html: string): boolean {
  if (status === 202 || status === 403 || status === 429) return true;
  return /anomaly-modal|challenge-form|bots use duckduckgo/i.test(html);
}

/** Strips sponsored ad result blocks before parsing organic results. */
function stripDuckDuckGoAds(html: string): string {
  // DuckDuckGo HTML marks ad rows with class="result ... result--ad ...".
  return html.replace(/<div\b[^>]*class="[^"]*\bresult--ad\b[^"]*"[^>]*>[\s\S]*?(?=<div\b[^>]*class="[^"]*\bresult\b|$)/gi, "");
}

export function parseDuckDuckGoResults(html: string, maxResults = 6): WebSearchResultItem[] {
  const results: WebSearchResultItem[] = [];
  const cap = Math.min(Math.max(1, maxResults), 10);
  const cleaned = stripDuckDuckGoAds(html);
  const linkRe = /<a\b[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  const snippetRe = /<(?:a|div)\b[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div)>/gi;

  const links: Array<{ url: string; title: string; index: number }> = [];
  let match: RegExpExecArray | null;
  while ((match = linkRe.exec(cleaned)) !== null) {
    const href = unwrapDuckDuckGoHref(match[1]!, "https://html.duckduckgo.com");
    if (!/^https?:\/\//i.test(href) || isDuckDuckGoHost(href)) continue;
    const title = decodeHtmlEntities(match[2]!.replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();
    if (!title) continue;
    links.push({ url: href, title, index: match.index });
  }

  const snippets: Array<{ text: string; index: number }> = [];
  while ((match = snippetRe.exec(cleaned)) !== null) {
    const text = decodeHtmlEntities(match[1]!.replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();
    snippets.push({ text, index: match.index });
  }

  for (let i = 0; i < links.length && results.length < cap; i++) {
    const current = links[i]!;
    const nextIdx = links[i + 1]?.index ?? Number.POSITIVE_INFINITY;
    const snippet = snippets.find((s) => s.index > current.index && s.index < nextIdx)?.text ?? "";
    const domain = cleanResultDomain(current.url);
    results.push({ title: current.title, url: current.url, snippet, ...(domain ? { domain } : {}) });
  }
  return results;
}

/** Parser for DuckDuckGo Lite (`https://lite.duckduckgo.com/lite/`), used as a fallback if HTML endpoint throttles. */
export function parseDuckDuckGoLiteResults(html: string, maxResults = 6): WebSearchResultItem[] {
  const results: WebSearchResultItem[] = [];
  const cap = Math.min(Math.max(1, maxResults), 10);
  const anchorRe = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  const snippetRe = /<td\b[^>]*class=['"][^'"]*result-snippet[^'"]*['"][^>]*>([\s\S]*?)<\/td>/gi;

  const links: Array<{ url: string; title: string; index: number }> = [];
  let match: RegExpExecArray | null;
  while ((match = anchorRe.exec(html)) !== null) {
    const attrs = match[1] ?? "";
    if (!/\bclass\s*=\s*(?:"[^"]*\bresult-link\b[^"]*"|'[^']*\bresult-link\b[^']*')/i.test(attrs)) continue;
    const hrefMatch = /\bhref\s*=\s*(?:"([^"]+)"|'([^']+)')/i.exec(attrs);
    const rawHref = hrefMatch?.[1] ?? hrefMatch?.[2] ?? "";
    if (!rawHref) continue;
    const href = unwrapDuckDuckGoHref(rawHref, "https://lite.duckduckgo.com");
    if (!/^https?:\/\//i.test(href) || isDuckDuckGoHost(href)) continue;
    const title = decodeHtmlEntities(match[2]!.replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();
    if (!title) continue;
    links.push({ url: href, title, index: match.index });
  }

  const snippets: Array<{ text: string; index: number }> = [];
  while ((match = snippetRe.exec(html)) !== null) {
    const text = decodeHtmlEntities(match[1]!.replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();
    snippets.push({ text, index: match.index });
  }

  for (let i = 0; i < links.length && results.length < cap; i++) {
    const current = links[i]!;
    const nextIdx = links[i + 1]?.index ?? Number.POSITIVE_INFINITY;
    const snippet = snippets.find((s) => s.index > current.index && s.index < nextIdx)?.text ?? "";
    const domain = cleanResultDomain(current.url);
    results.push({ title: current.title, url: current.url, snippet, ...(domain ? { domain } : {}) });
  }
  return results;
}

const WEB_SEARCH_HEADERS = {
  "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9",
};

const MAX_SEARCH_HTML_BYTES = 2 * 1024 * 1024;

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return (await response.text()).slice(0, maxBytes);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      const room = maxBytes - total;
      if (value.byteLength >= room) {
        chunks.push(value.subarray(0, room));
        await reader.cancel().catch(() => undefined);
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function fetchDuckDuckGoSearch(
  endpoint: string,
  parser: (html: string, cap: number) => WebSearchResultItem[],
  maxResults: number,
  signal?: AbortSignal,
): Promise<{ results: WebSearchResultItem[]; challenged: boolean }> {
  const timeout = AbortSignal.timeout(8_000);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const response = await fetch(endpoint, { headers: WEB_SEARCH_HEADERS, signal: combined });
  if (response.status === 202 || response.status === 403 || response.status === 429) {
    const html = await readBoundedText(response, MAX_SEARCH_HTML_BYTES).catch(() => "");
    const results = parser(html, maxResults);
    return { results, challenged: results.length === 0 };
  }
  if (!response.ok) {
    throw new Error(`Web search failed with HTTP ${response.status}.`);
  }
  const html = await readBoundedText(response, MAX_SEARCH_HTML_BYTES);
  const results = parser(html, maxResults);
  const challenged = results.length === 0 && isDuckDuckGoBotChallenge(response.status, html);
  return { results, challenged };
}

async function runWebSearch(
  query: string,
  maxResults = 6,
  signal?: AbortSignal,
  recency?: WebSearchRecency,
): Promise<{ results: WebSearchResultItem[]; recencyUsed?: WebSearchRecency; recencyRelaxed?: boolean }> {
  const df = recency ? RECENCY_TO_DDG_DF[recency] : undefined;
  const htmlUrl = (withDf?: string) =>
    `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}${withDf ? `&df=${withDf}` : ""}`;
  const liteUrl = (withDf?: string) =>
    `https://lite.duckduckgo.com/lite/?q=${encodeURIComponent(query)}${withDf ? `&df=${withDf}` : ""}`;

  let primary = await fetchDuckDuckGoSearch(htmlUrl(df), parseDuckDuckGoResults, maxResults, signal);
  if (primary.results.length > 0) {
    return { results: primary.results, ...(recency ? { recencyUsed: recency } : {}) };
  }

  // If a narrow recency window returned 0 results (not challenged), broaden once without df.
  if (df && !primary.challenged) {
    const broader = await fetchDuckDuckGoSearch(htmlUrl(undefined), parseDuckDuckGoResults, maxResults, signal);
    if (broader.results.length > 0) return { results: broader.results, recencyRelaxed: true };
    primary = broader;
  }

  // Fallback to DuckDuckGo Lite if the HTML endpoint returned a challenge / 403 / 429 page.
  if (primary.challenged) {
    const lite = await fetchDuckDuckGoSearch(liteUrl(df), parseDuckDuckGoLiteResults, maxResults, signal).catch(
      () => ({ results: [] as WebSearchResultItem[], challenged: true }),
    );
    if (lite.results.length > 0) {
      return { results: lite.results, ...(recency ? { recencyUsed: recency } : {}) };
    }
    throw new Error("Web search was temporarily rate-limited by the search provider. Try again in a moment.");
  }
  return { results: [], ...(recency ? { recencyUsed: recency } : {}) };
}

const SKIP_AUTO_FETCH_EXT = /\.(?:pdf|zip|gz|tar|dmg|exe|pkg|png|jpe?g|gif|webp|svg|mp4|mov|mp3|wav|woff2?)$/i;
const RESERVED_TEST_HOST = /(?:^|\.)(?:example\.(?:com|org|net)|example|test|invalid|localhost)$/i;
const SKIP_AUTO_FETCH_HOSTS = new Set([
  "youtube.com",
  "youtu.be",
  "reddit.com",
  "x.com",
  "twitter.com",
  "facebook.com",
  "instagram.com",
  "tiktok.com",
  "pinterest.com",
  "linkedin.com",
]);

function isSkippedEnrichHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^www\./, "");
  if (SKIP_AUTO_FETCH_HOSTS.has(lower)) return true;
  for (const blocked of SKIP_AUTO_FETCH_HOSTS) {
    if (lower.endsWith(`.${blocked}`)) return true;
  }
  return false;
}

function canAutoEnrichUrl(rawUrl: string): boolean {
  if (urlCarriesSecret(rawUrl)) return false;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    if (RESERVED_TEST_HOST.test(parsed.hostname)) return false;
    if (isDuckDuckGoHost(rawUrl) || isSkippedEnrichHost(parsed.hostname)) return false;
    if (SKIP_AUTO_FETCH_EXT.test(parsed.pathname)) return false;
    return true;
  } catch {
    return false;
  }
}

const STOP_WORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "what", "which", "best", "most", "into", "about", "your", "are", "how",
]);

/**
 * Selects the highest-signal paragraphs from a fetched Markdown page for `query` (up to `maxChars`),
 * preserving original page order so tables, rankings, and recent facts beat navigation boilerplate.
 */
export function selectRelevantExcerpt(markdown: string, query: string, maxChars: number, currentYear: number): string {
  const trimmed = markdown.trim();
  if (trimmed.length <= maxChars) return trimmed;
  const paragraphs = trimmed
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter((p) => p.length >= 25);
  if (paragraphs.length <= 2) return trimmed.slice(0, maxChars).trimEnd();

  const terms = [...new Set(
    query
      .toLowerCase()
      .split(/[^a-z0-9.+_-]+/)
      .filter((t) => t.length >= 2 && !STOP_WORDS.has(t)),
  )];
  const yearStr = String(currentYear);

  const scored = paragraphs.map((text, index) => {
    const lower = text.toLowerCase();
    let score = 0;
    for (const term of terms) {
      if (lower.includes(term)) score += 3;
    }
    if (lower.includes(yearStr)) score += 2.5;
    if (/\d+(?:\.\d+)?%|\b\d+\s*(?:gb|gib|tb|b|m|ms|tok\/s|t\/s)\b/i.test(text)) score += 2;
    if (text.includes(" | ")) score += 1.5;
    if (text.startsWith("#")) score += 0.5;
    // Slight preference for earlier content when scores tie.
    score += Math.max(0, 1 - index * 0.03);
    return { index, text, score };
  });

  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  const chosen: Array<{ index: number; text: string }> = [];
  let used = 0;
  for (const item of scored) {
    const extra = item.text.length + (chosen.length > 0 ? 2 : 0);
    if (used + extra > maxChars) {
      if (chosen.length === 0) {
        const truncated = item.text.slice(0, maxChars).trimEnd();
        chosen.push({ index: item.index, text: truncated });
        used += truncated.length;
        break;
      }
      continue;
    }
    chosen.push({ index: item.index, text: item.text });
    used += extra;
    if (used >= maxChars * 0.9) break;
  }
  chosen.sort((a, b) => a.index - b.index);
  return chosen.map((c) => c.text).join("\n\n");
}

/** Excerpt budget scaled by active model context length so 4K/8K models never lose prompt budget. */
export function searchEnrichmentBudget(contextLength?: number): { maxPages: number; maxCharsPerPage: number } {
  if (typeof contextLength === "number" && Number.isFinite(contextLength) && contextLength > 0) {
    if (contextLength < 6_000) return { maxPages: 0, maxCharsPerPage: 0 };
    if (contextLength < 12_000) return { maxPages: 2, maxCharsPerPage: 1_000 };
  }
  return { maxPages: 3, maxCharsPerPage: 2_000 };
}

/**
 * Trims UTF-8 excerpts across `results` so the serialized `web_search` payload stays safely below
 * `MAX_TOOL_RESULT_BYTES` (even on 3-byte CJK pages) and never wraps into broken JSON fragments.
 */
function fitExcerptsToByteBudget(results: WebSearchResultItem[], maxPayloadBytes = 12_000): void {
  const withExcerpts = results.filter((item) => typeof item.excerpt === "string" && item.excerpt.length > 0);
  if (withExcerpts.length === 0) return;
  const currentBytes = Buffer.byteLength(JSON.stringify(results), "utf8");
  if (currentBytes <= maxPayloadBytes) return;

  const baseBytes = Buffer.byteLength(
    JSON.stringify(results.map(({ excerpt: _ignored, ...rest }) => rest)),
    "utf8",
  );
  const available = Math.max(0, maxPayloadBytes - baseBytes - 512);
  const perItemBytes = Math.floor(available / withExcerpts.length);
  for (const item of withExcerpts) {
    if (perItemBytes < 120) {
      delete item.excerpt;
      continue;
    }
    let text = item.excerpt!;
    while (Buffer.byteLength(text, "utf8") > perItemBytes && text.length > 60) {
      text = text.slice(0, Math.floor(text.length * 0.85)).trimEnd();
    }
    item.excerpt = `${text} …`;
  }
}

/**
 * Fetches concise, SSRF-guarded, secret-redacted, query-relevant Markdown excerpts from top
 * distinct-domain search results in parallel (clean chats only) scaled to the model's context size.
 */
async function enrichSearchResultsWithExcerpts(
  results: WebSearchResultItem[],
  query: string,
  currentYear: number,
  contextLength: number | undefined,
  signal?: AbortSignal,
): Promise<number> {
  const { maxPages, maxCharsPerPage } = searchEnrichmentBudget(contextLength);
  if (maxPages <= 0 || maxCharsPerPage <= 0) return 0;

  const picks: WebSearchResultItem[] = [];
  const seenDomains = new Set<string>();
  for (const item of results) {
    if (picks.length >= maxPages) break;
    if (!canAutoEnrichUrl(item.url)) continue;
    const key = item.domain ?? item.url;
    if (seenDomains.has(key)) continue;
    seenDomains.add(key);
    picks.push(item);
  }
  if (picks.length === 0) return 0;

  const budget = AbortSignal.timeout(4_500);
  const fetchSignal = signal ? AbortSignal.any([signal, budget]) : budget;
  let readCount = 0;
  await Promise.allSettled(
    picks.map(async (item) => {
      try {
        const page = await runWebFetch(item.url, 12_000, fetchSignal);
        const excerpt = selectRelevantExcerpt(page.markdown, query, maxCharsPerPage, currentYear);
        if (excerpt.length >= 80) {
          item.excerpt = excerpt;
          if (page.publishedAt && !item.publishedAt) item.publishedAt = page.publishedAt;
          readCount += 1;
        }
      } catch {
        // Ignore individual page failures; search snippets remain intact.
      }
    }),
  );
  fitExcerptsToByteBudget(results);
  return readCount;
}

const FRESHNESS_QUERY_WORD = /\b(?:latest|newest|recent|current|today|now)\b/i;

/** Detects queries that ask for present-time freshness while naming only older years than today's year. */
export function detectStaleYearsInQuery(query: string, currentYear: number): number[] {
  if (!FRESHNESS_QUERY_WORD.test(query)) return [];
  const matches = query.match(/\b(20\d{2})\b/g);
  if (!matches?.length) return [];
  const years = [...new Set(matches.map(Number))];
  if (years.some((y) => y >= currentYear)) return [];
  return years.filter((y) => y < currentYear);
}

function localIsoDate(now: Date = new Date()): string {
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export async function runWebFetch(
  rawUrl: string,
  maxChars = 10_000,
  signal?: AbortSignal,
  deps: { lookupFn?: DnsLookupFn; transport?: PinnedTransport } = {},
): Promise<{ url: string; title: string; markdown: string; publishedAt?: string; source: "builtin"; secretsRedacted?: number }> {
  const lookupFn = deps.lookupFn ?? defaultLookup;
  const transport = deps.transport ?? pinnedHttpGet;
  let current = await resolvePublicUrl(rawUrl, lookupFn);
  const limit = Math.min(Math.max(1000, maxChars), 20_000);

  // Every request goes through the DNS-pinned reader; there is no second, unpinned HTTP client.
  for (let redirects = 0; redirects <= 4; redirects++) {
    const response = await transport(current, {
      signal,
      maxBytes: 2 * 1024 * 1024,
      timeoutMs: 12_000,
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; CloudlessLocalAI/1.0)",
        Accept: "text/html,text/plain,application/json;q=0.9,*/*;q=0.5",
      },
    });
    if (response.status >= 300 && response.status < 400) {
      const loc = response.headers.location;
      if (!loc) throw new Error("Redirect without Location header.");
      // Every hop is validated and pinned again.
      current = await resolvePublicUrl(new URL(loc, current.url).href, lookupFn);
      continue;
    }
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`HTTP ${response.status} fetching ${current.url.href}.`);
    }
    const contentType = String(response.headers["content-type"] ?? "").toLowerCase();
    const text = response.body.toString("utf8");
    // Redact the whole extracted page first and only then shorten it, so a secret straddling the
    // cut is still recognized. A token split by the download cap is dropped, not shown.
    const plain = contentType.includes("text/plain") || contentType.includes("application/json");
    const extracted = plain ? { title: "", markdown: text, publishedAt: undefined, inputCut: false } : extractMarkdown(text);
    const cutAtSource = response.truncated || extracted.inputCut;
    // elementRange only returns a title when </title> closed before the input cap, so a non-empty
    // title is complete and must not lose its last word when only the body was cut at the cap.
    const titleRedacted = redactSecrets(extracted.title);
    const titleShortened = truncateRedacted(titleRedacted.text, 512);
    const body = redactSecrets(cutAtSource ? dropTrailingPartialToken(extracted.markdown) : extracted.markdown);
    const shortened = truncateRedacted(body.text, limit);
    const markdown = shortened.truncated
      ? `${shortened.text}\n\n${plain ? "[Truncated]" : `[Truncated to ${limit} characters]`}`
      : shortened.text;
    const secretsRedacted = titleRedacted.redactedCount + body.redactedCount;
    return {
      url: current.url.href,
      title: titleShortened.text,
      markdown,
      ...(extracted.publishedAt ? { publishedAt: extracted.publishedAt } : {}),
      source: "builtin",
      ...(secretsRedacted ? { secretsRedacted } : {}),
    };
  }
  throw new Error("Too many redirects.");
}

/* ------------------------------------------------------------------------ */
/* Local HTML Verification & Image Inlining for Sandboxed Previews          */
/* ------------------------------------------------------------------------ */

export interface HtmlVerificationResult {
  ok: boolean;
  issues: string[];
  warnings: string[];
  summary: string;
}

/** Unwraps an accidental markdown code fence around HTML passed as a tool argument. */
function stripHtmlFence(html: string): string {
  const match = /^\s*```(?:(?:html|htm|svg)(?:[ \t]+[^\r\n]+)?)?[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?[ \t]*```\s*$/i.exec(html);
  return match ? match[1] ?? "" : html;
}

/** True when text is empty or plain placeholder words without any HTML tag markup. */
function isPlaceholderHtml(html: string): boolean {
  const trimmed = html.trim();
  return !trimmed || !/<[a-zA-Z][\s\S]*>/.test(trimmed);
}

const PLACEHOLDER_HTML_ERROR =
  'html must be a complete HTML document, not placeholder text. Cloudless also renders a full page shared as a fenced ```html index.html code block.';
const LATEST_HTML_HINT = 'Omit html or pass "latest" to use the latest HTML artifact in this chat. If none exists, pass a complete HTML document in html.';

function htmlToolSource(rawHtml: string, getLatest?: () => string | null | undefined): string {
  const html = stripHtmlFence(rawHtml);
  return !html.trim() || /^latest$/i.test(html.trim()) ? stripHtmlFence(getLatest?.() ?? "") : html;
}

const CLASSIC_SCRIPT_TYPES = new Set([
  "text/javascript", "application/javascript", "text/ecmascript", "application/ecmascript",
  "application/x-javascript", "text/jscript", "text/livescript", "text/x-javascript",
]);

const INLINE_EVENT_ATTRIBUTES = new Set(["onclick", "onsubmit", "onchange"]);
const HANDLER_GLOBAL_NAMES = new Set([
  "window", "document", "alert", "console", "location", "history", "this", "event", "self", "globalThis",
  "confirm", "prompt", "fetch", "setTimeout", "clearTimeout", "setInterval", "clearInterval",
  "requestAnimationFrame", "cancelAnimationFrame", "queueMicrotask", "structuredClone",
  "parseInt", "parseFloat", "isNaN", "isFinite", "encodeURI", "decodeURI", "encodeURIComponent", "decodeURIComponent",
  "atob", "btoa", "Number", "String", "Boolean", "BigInt", "Symbol", "Object", "Array", "Date", "RegExp",
  "Error", "TypeError", "Promise", "Map", "Set", "URL", "URLSearchParams", "FormData", "Event", "CustomEvent",
  "click", "focus", "blur", "submit", "requestSubmit", "reset", "reportValidity", "checkValidity",
  "if", "else", "while", "for", "switch", "catch", "return", "throw", "typeof", "void", "delete", "function",
]);
const RAW_HTML_ELEMENTS = new Set(["script", "style", "textarea", "title", "xmp", "iframe", "noembed", "noframes"]);
const JS_NAME = String.raw`[$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*`;

// Keep offsets so the DOM checks can match literal id arguments against the original source.
function maskJsLiterals(code: string): string {
  return code.replace(/\/\*[\s\S]*?(?:\*\/|$)|\/\/[^\r\n]*|"(?:\\[\s\S]|[^"\\])*(?:"|\\?$)|'(?:\\[\s\S]|[^'\\])*(?:'|\\?$)|`(?:\\[\s\S]|[^`\\])*(?:`|\\?$)/g,
    (literal) => literal.replace(/[^\r\n]/g, " "));
}

function htmlTagAttributes(source: string): Map<string, string> {
  const attributes = new Map<string, string>();
  const attr = /([^\s/="'<>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>]+)))?/g;
  for (const [, name, double, single, unquoted] of source.matchAll(attr)) {
    const key = name!.toLowerCase();
    // HTML uses the first value if the same attribute is repeated on one tag.
    if (!attributes.has(key)) {
      const value = (double ?? single ?? unquoted ?? "").replace(
        /&(?:#\d+|#x[0-9a-f]+|[a-z]+);/gi,
        (entity) => entity.toLowerCase() === "&nbsp;" ? "\u00a0" : decodeHtmlEntities(entity),
      );
      attributes.set(key, value);
    }
  }
  return attributes;
}

function collectScriptNames(code: string, names: Set<string>): void {
  const declaration = new RegExp(String.raw`\b(?:(?:function\s*\*?\s*|class\s+)(${JS_NAME})|(?:window|self|globalThis)\s*\.\s*(${JS_NAME})\s*=(?!=|>))`, "gu");
  for (const match of code.matchAll(declaration)) names.add(match[1] ?? match[2]!);

  // Collect every binding in `const`/`let`/`var` lists, including comma-separated declarators
  // (e.g. `let count = 0, decrement = () => {}`) and simple destructuring patterns.
  const varKeyword = /\b(?:const|let|var)\b/g;
  const identAt = new RegExp(String.raw`^(${JS_NAME})`, "u");
  const bindingInPattern = new RegExp(String.raw`(?:^|[,{\[]|:\s*)\s*(?:\.\.\.\s*)?(${JS_NAME})(?=\s*(?:[,}\]=]|$))`, "gu");
  for (const kw of code.matchAll(varKeyword)) {
    let i = (kw.index ?? 0) + kw[0].length;
    let depthParen = 0;
    let depthBrace = 0;
    let depthBracket = 0;
    let expectingBinding = true;
    while (i < code.length) {
      const ch = code[i]!;
      if (ch === ";") {
        if (depthParen === 0 && depthBrace === 0 && depthBracket === 0) break;
        i++;
        continue;
      }
      if (ch === "\n" && depthParen === 0 && depthBrace === 0 && depthBracket === 0 && !expectingBinding) {
        // Check if the next non-whitespace token continues with `,` or an operator; otherwise end of statement.
        const rest = code.slice(i + 1).trimStart();
        if (!rest.startsWith(",") && !rest.startsWith(".") && !rest.startsWith("?")) break;
      }
      if (expectingBinding && depthParen === 0 && depthBrace === 0 && depthBracket === 0) {
        while (i < code.length && /\s/.test(code[i]!)) i++;
        if (i >= code.length) break;
        const startCh = code[i]!;
        if (startCh === "{" || startCh === "[") {
          const open = startCh;
          const close = open === "{" ? "}" : "]";
          let d = 1;
          const startIdx = i;
          i++;
          while (i < code.length && d > 0) {
            if (code[i] === open) d++;
            else if (code[i] === close) d--;
            i++;
          }
          const pattern = code.slice(startIdx, i);
          for (const m of pattern.matchAll(bindingInPattern)) names.add(m[1]!);
          expectingBinding = false;
          continue;
        }
        const m = identAt.exec(code.slice(i));
        if (m) {
          names.add(m[1]!);
          i += m[1]!.length;
          expectingBinding = false;
          continue;
        }
        break;
      }
      if (ch === "(") depthParen++;
      else if (ch === ")") depthParen = Math.max(0, depthParen - 1);
      else if (ch === "{") depthBrace++;
      else if (ch === "}") {
        if (depthBrace === 0) break;
        depthBrace--;
      } else if (ch === "[") depthBracket++;
      else if (ch === "]") depthBracket = Math.max(0, depthBracket - 1);
      else if (ch === "," && depthParen === 0 && depthBrace === 0 && depthBracket === 0) {
        expectingBinding = true;
      }
      i++;
    }
  }
}

export function verifyHtmlDocument(
  rawHtml: string,
  hasLocalImage: (imageId: string) => boolean = () => true,
): HtmlVerificationResult {
  const html = stripHtmlFence(rawHtml);
  const issues: string[] = [];
  const warnings: string[] = [];

  if (!html.trim()) {
    return { ok: false, issues: [`HTML document is empty. ${LATEST_HTML_HINT}`], warnings, summary: "Empty HTML." };
  }
  if (isPlaceholderHtml(html)) {
    return { ok: false, issues: [`${PLACEHOLDER_HTML_ERROR} ${LATEST_HTML_HINT}`], warnings, summary: "Placeholder text, not HTML." };
  }

  const declaredIds = new Map<string, number>();
  const refIds = new Set<string>();
  const scriptNames = new Set<string>();
  const handlers: Array<{ attribute: string; code: string; line: number }> = [];
  const tags = /<!--[\s\S]*?(?:-->|$)|<(\/?)([a-z][\w:-]*)(?=[\s/>])((?:[^<>"']|"[^"]*"|'[^']*')*)>/gi;
  let scriptIndex = 0;
  let hasTitle = false;
  // The scan only moves forward, so line lookups cost one pass through the line breaks.
  let line = 1;
  const lineBreaks = /\r\n?|\n/g;
  let nextBreak = lineBreaks.exec(html);
  const lineAt = (offset: number) => {
    while (nextBreak && nextBreak.index + nextBreak[0].length <= offset) {
      line++;
      nextBreak = lineBreaks.exec(html);
    }
    return line;
  };

  let tag: RegExpExecArray | null;
  while ((tag = tags.exec(html)) !== null) {
    if (!tag[2]) continue; // HTML comment.
    const name = tag[2].toLowerCase();
    if (tag[1]) {
      if (name === "script" || name === "style") {
        issues.push(`Unexpected </${name}> at HTML line ${lineAt(tag.index)} with no matching <${name}>.`);
      }
      continue;
    }

    const tagLine = lineAt(tag.index);
    const attrs = htmlTagAttributes(tag[3]!);
    const id = attrs.get("id");
    if (id) {
      const firstLine = declaredIds.get(id);
      if (firstLine !== undefined) {
        issues.push(`Duplicate id="${clipToolDetail(id, 120) ?? "[id omitted]"}" at HTML line ${tagLine} (first used at line ${firstLine}).`);
      } else {
        declaredIds.set(id, tagLine);
      }
    }
    for (const [attribute, code] of attrs) {
      if (INLINE_EVENT_ATTRIBUTES.has(attribute)) handlers.push({ attribute, code, line: tagLine });
    }

    if (name === "img") {
      const src = attrs.get("src")?.trim();
      const localImg = src && /^\/api\/images\/([a-zA-Z0-9_-]{4,120})(?:\.[a-z]+)?$/.exec(src);
      if (localImg) {
        if (!hasLocalImage(localImg[1]!)) {
          issues.push(`Local image "${src}" was not found on disk. Generate it with generate_image first.`);
        }
      } else if (src && /^(?:https?:)?\/\//i.test(src)) {
        issues.push(`External image "${src}" is blocked by the offline sandbox. Use generate_image and embed /api/images/<id> or inline SVG.`);
      } else if (src && !src.startsWith("data:")) {
        issues.push(`Relative image "${src}" will not resolve inside the self-contained preview. Use generate_image or a data URI.`);
      }
    } else if (name === "link" && /^(?:https?:)?\/\//i.test(attrs.get("href")?.trim() ?? "")) {
      warnings.push('External <link href="http..."> resources (e.g. Google Fonts) are blocked offline; include clean system font stacks and inline CSS.');
    }

    if (!RAW_HTML_ELEMENTS.has(name)) continue;
    // Markup inside a raw text tag isn't parsed as HTML, even if it looks like a tag.
    const closeTag = new RegExp(`</${name}\\s*>`, "gi");
    const bodyStart = tags.lastIndex;
    closeTag.lastIndex = bodyStart;
    const close = closeTag.exec(html);
    if (!close && (name === "script" || name === "style")) {
      issues.push(`HTML appears truncated: <${name}> at HTML line ${tagLine} has no matching </${name}> closing tag.`);
    }
    tags.lastIndex = close ? closeTag.lastIndex : html.length;
    const code = html.slice(bodyStart, close?.index ?? html.length);
    if (name === "title" && close && code.trim()) hasTitle = true;
    if (name !== "script") continue;

    scriptIndex++;
    const src = attrs.get("src");
    if (src !== undefined) {
      if (/^(?:https?:)?\/\//i.test(src.trim())) {
        warnings.push(`External script tag #${scriptIndex} will be blocked in the offline sandbox; inline the JS instead.`);
      }
      continue;
    }
    const scriptType = (attrs.get("type") ?? "").trim().toLowerCase();
    const classic = !scriptType || CLASSIC_SCRIPT_TYPES.has(scriptType);
    if (!classic && scriptType !== "module") continue;
    if (!code.trim()) continue;

    const masked = maskJsLiterals(code);
    collectScriptNames(masked, scriptNames);
    const refs = /\b(?:getElementById\(\s*(["'])([\w-]+)\1|querySelector\(\s*(["'])#([\w-]+)\3)\s*\)/g;
    for (const ref of code.matchAll(refs)) {
      if (masked[ref.index] !== " ") refIds.add(ref[2] ?? ref[4]!);
    }
    // Compile classic scripts only. A module (import, top-level await) needs a different parser.
    if (classic && close) {
      const filename = `inline-script-${scriptIndex}.js`;
      const bodyLine = lineAt(bodyStart);
      try {
        new vm.Script(code, { filename, lineOffset: bodyLine - 1 });
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        const at = error instanceof Error && error.stack?.startsWith(filename + ":")
          ? /^.+?:(\d+)/.exec(error.stack)?.[1] ?? bodyLine
          : bodyLine;
        issues.push(`JavaScript syntax error in <script> #${scriptIndex} at HTML line ${at}: ${msg}`);
      }
    }
  }

  for (const refId of refIds) {
    if (!declaredIds.has(refId)) {
      issues.push(`Script references "#${refId}", but no element has id="${refId}" in the HTML.`);
    }
  }

  // Member calls cannot be resolved by looking for a top-level name.
  const call = new RegExp(String.raw`(?<![$\p{ID_Continue}])(${JS_NAME})\s*\(`, "gu");
  for (const { attribute, code, line } of handlers) {
    const masked = maskJsLiterals(code);
    const localNames = new Set<string>();
    collectScriptNames(masked, localNames);
    for (const match of masked.matchAll(call)) {
      const name = match[1]!;
      let prior = match.index - 1;
      while (prior >= 0 && /\s/.test(masked[prior]!)) prior--;
      if (masked[prior] === "." || HANDLER_GLOBAL_NAMES.has(name) || scriptNames.has(name) || localNames.has(name)) continue;
      issues.push(`${attribute} at HTML line ${line} calls "${name}", but it is not defined in any <script> block.`);
      localNames.add(name); // Report each missing name once per handler.
    }
  }

  if (!hasTitle) warnings.push("Missing <title> tag.");
  const ok = issues.length === 0;
  const summary = ok
    ? warnings.length > 0
      ? `HTML passed (${warnings.length} minor warning${warnings.length === 1 ? "" : "s"}).`
      : "HTML passed all checks."
    : `Found ${issues.length} issue${issues.length === 1 ? "" : "s"} to fix.`;
  return { ok, issues, warnings, summary };
}

/** MIME type from an image's magic bytes, or null when it is not PNG, JPEG or WebP. */
export function imageMimeFromMagic(bytes: Uint8Array): "image/png" | "image/jpeg" | "image/webp" | null {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
    bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return "image/webp";
  return null;
}

/** Largest HTML an inlined visual frame may grow to once its images are embedded. */
export const MAX_INLINED_VISUAL_FRAME_BYTES = 4 * 1024 * 1024;
/** Largest single image file read for inlining. Its base64 form still has to fit the frame cap. */
const MAX_INLINE_IMAGE_BYTES = 3 * 1024 * 1024;

/**
 * A complete image URL as it appears in `src="..."`, `src='...'`, unquoted attributes or CSS
 * `url(...)`: an optional origin (`http://`, `https://` or protocol-relative `//`), the
 * /api/images/<id> path, an optional extension, query string and fragment. The whole URL is
 * replaced, so no origin, `?v=1` or `#frag` is ever left glued to a data URI. It must start at a
 * URL boundary (a quote, `(`, whitespace or an unquoted `attr=`), so a path inside some other
 * URL's query string never matches. Only same-origin paths and
 * loopback origins are inlined; another host's URL is left alone.
 */
const LOCAL_IMAGE_REF =
  /(?<=^|[\s"'(]|\s[A-Za-z_:][-A-Za-z0-9_:.]{0,40}=)((?:https?:)?\/\/[^\s"'<>()\/\\?#]{1,255})?\/api\/images\/([A-Za-z0-9_-]{4,120})(?:\.(?:png|jpe?g|webp))?(?:\?[^\s"'<>()#]*)?(?:#[^\s"'<>()]*)?(?![A-Za-z0-9_-])/g;
const LOOPBACK_ORIGIN = /^(?:https?:)?\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/i;

/** Reads one generated image without following symlinks, refusing non-files and oversize files before reading. */
async function readInlineImage(filePath: string, maxBytes: number): Promise<Buffer | null> {
  let file;
  try {
    file = await open(filePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  } catch {
    return null;
  }
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size <= 0 || info.size > maxBytes) return null;
    const buffer = Buffer.allocUnsafe(info.size);
    let filled = 0;
    while (filled < buffer.length) {
      const { bytesRead } = await file.read(buffer, filled, buffer.length - filled, filled);
      if (!bytesRead) break;
      filled += bytesRead;
    }
    return buffer.subarray(0, filled);
  } catch {
    return null;
  } finally {
    await file.close().catch(() => {});
  }
}

/**
 * Replaces local image references (`/api/images/<id>`, with or without a loopback origin or
 * extension) in sandboxed HTML frames with inline `data:image/...;base64,...` URIs so generated
 * images render inside strict `default-src 'none'; img-src data:` frames. The expanded size is
 * tracked across every substitution, including repeats of the same image; once the next one
 * would push the document past `maxOutputBytes`, it and later references stay as they were.
 */
export async function inlineLocalVisualImages(
  html: string,
  imageRuntime: IImageRuntime | undefined,
  maxOutputBytes = MAX_INLINED_VISUAL_FRAME_BYTES,
): Promise<string> {
  if (!imageRuntime || !html.includes("/api/images/")) return html;
  const dataUris = new Map<string, string | null>();
  let size = Buffer.byteLength(html, "utf8");
  const pieces: string[] = [];
  let last = 0;
  let full = false;
  for (const match of html.matchAll(LOCAL_IMAGE_REF)) {
    if (full) break;
    if (match[1] !== undefined && !LOOPBACK_ORIGIN.test(match[1])) continue;
    const id = match[2]!;
    let uri = dataUris.get(id);
    if (uri === undefined) {
      uri = null;
      const filePath = imageRuntime.getImagePath(id);
      // Only read a file whose encoded form could still fit in what is left of the budget.
      const room = maxOutputBytes - size + match[0].length;
      const maxRaw = Math.min(MAX_INLINE_IMAGE_BYTES, Math.floor(Math.max(0, room - 32) * 3 / 4));
      const bytes = filePath && maxRaw > 0 ? await readInlineImage(filePath, maxRaw) : null;
      const mime = bytes ? imageMimeFromMagic(bytes) : null;
      if (bytes && mime) uri = `data:${mime};base64,${bytes.toString("base64")}`;
      dataUris.set(id, uri);
    }
    if (!uri) continue;
    const growth = uri.length - match[0].length;
    if (size + growth > maxOutputBytes) {
      full = true;
      break;
    }
    size += growth;
    pieces.push(html.slice(last, match.index), uri);
    last = match.index + match[0].length;
  }
  if (last === 0) return html;
  pieces.push(html.slice(last));
  return pieces.join("");
}

/* ------------------------------------------------------------------------ */
/* Workspace Safe Command Runner & Tool Dispatcher                          */
/* ------------------------------------------------------------------------ */

/** Programs that run the next word as a command, so `sudo rm -rf x` is still an rm. */
const COMMAND_WRAPPERS = new Set(["sudo", "doas", "command", "exec", "nohup", "env", "time", "timeout", "nice", "xargs", "builtin"]);
/** Shell words that can sit in front of a command: `then rm -rf x`, `{ rm -rf x; }`, `! rm -rf x`. */
const SHELL_KEYWORDS = new Set(["if", "then", "elif", "else", "do", "while", "until", "{", "(", "!"]);
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

const baseName = (word: string) => word.slice(word.lastIndexOf("/") + 1);

/**
 * Index of the program word of one simple command: the first word after shell keywords, `VAR=`
 * assignments, wrapper programs and the wrappers' own options (`nice -n 10`, `xargs -0 -I{}`,
 * `env -i`). Returns `tokens.length` when there is none.
 */
function programIndex(tokens: readonly string[]): number {
  let wrapped = false;
  let i = 0;
  for (; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (SHELL_KEYWORDS.has(token) || ASSIGNMENT.test(token)) continue;
    if (COMMAND_WRAPPERS.has(baseName(token))) {
      wrapped = true;
      continue;
    }
    if (wrapped && (token.startsWith("-") || token === "{}" || /^\d+(?:\.\d+)?[smhd]?$/.test(token))) continue;
    break;
  }
  return i;
}

/**
 * True when one simple command must never run, even with approval: anything under `sudo`, a
 * shutdown or reboot, formatting or erasing a disk, a raw `dd` copy, or a forced delete of `/`.
 * Only the program word counts, so `grep -rn shutdown src` or `cat docs/reboot.md` is fine.
 */
function isBlockedSegment(segment: string): boolean {
  const tokens = splitShellWords(segment);
  const at = programIndex(tokens);
  if (tokens.slice(0, at).some((token) => baseName(token).toLowerCase() === "sudo")) return true;
  const program = baseName(tokens[at] ?? "").toLowerCase();
  if (!program) return false;
  const args = tokens.slice(at + 1);
  if (program === "shutdown" || program === "reboot" || program === "halt" || program.startsWith("mkfs")) return true;
  if (program === "dd") return args.some((arg) => /^if=/i.test(arg));
  if (program === "diskutil") return args.some((arg) => /^erase/i.test(arg));
  if (program === "rm") return isForcefulRm(segment) && args.some((arg) => /^\/+\*?$/.test(arg));
  return false;
}

// BLOCKED_WORDS (in commandPolicy.ts) is the blunt list: these words anywhere in a command. It
// cannot tell `reboot` from `grep reboot notes.md`, but it also cannot be talked around with a
// wrapper, an option that takes a value, another shell, or a program that runs its arguments.

/** Programs that only read or print what they are given, and never run it. */
const INERT_PROGRAMS = new Set(["grep", "egrep", "fgrep", "rg", "cat", "ls", "echo", "printf", "head", "tail", "wc"]);
const INERT_GIT_SUBCOMMANDS = new Set(["log", "show", "diff", "status", "blame"]);

/**
 * True when one simple command plainly cannot run its own arguments: a reader such as `grep`,
 * `cat` or `ls`, a read-only `git` subcommand, or `npm run <script>` with nothing else. The
 * program must be the very first word, so a variable in front (`GIT_PAGER=... git log`) or any
 * wrapper does not count, and neither does an option that names a program to run.
 */
function isInertSegment(segment: string): boolean {
  const tokens = splitShellWords(segment);
  const program = tokens[0];
  if (!program) return true;
  if (INERT_PROGRAMS.has(program)) return !(program === "rg" && tokens.some((token) => /^--(?:pre|hostname-bin)/.test(token)));
  if (program === "git") return INERT_GIT_SUBCOMMANDS.has(tokens[1] ?? "");
  if (program === "npm" || program === "pnpm" || program === "yarn") {
    return tokens.length === 3 && tokens[1] === "run" && /^[\w:.-]+$/.test(tokens[2]!) && !tokens[2]!.startsWith("-");
  }
  return false;
}

/** The words a refusal may name. Only ever these, never text taken from the command, which may hold a secret. */
const BLOCKED_WORD_LABELS: readonly string[] = ["sudo", "shutdown", "reboot", "halt", "mkfs", "dd if=", "diskutil erase", "rm -rf /"];
const BLOCKED_WORD_LIST = `${BLOCKED_WORD_LABELS.slice(0, -1).join(", ")} or ${BLOCKED_WORD_LABELS.at(-1)}`;

/** The word for the program that makes a simple command blocked (see isBlockedSegment). */
function blockedProgramWord(segment: string): string {
  const tokens = splitShellWords(segment);
  const at = programIndex(tokens);
  if (tokens.slice(0, at).some((token) => baseName(token).toLowerCase() === "sudo")) return "sudo";
  const program = baseName(tokens[at] ?? "").toLowerCase();
  if (program.startsWith("mkfs")) return "mkfs";
  if (program === "dd") return "dd if=";
  if (program === "diskutil") return "diskutil erase";
  if (program === "rm") return "rm -rf /";
  return program === "reboot" || program === "halt" ? program : "shutdown";
}

/** Why a command was refused, for the model: the blocked word, and that only the user can run it. */
function blockedCommandMessage(command: string, texts: readonly string[]): string {
  const segment = texts.flatMap((text) => splitUnquotedSegments(text)).find(isBlockedSegment);
  if (segment !== undefined) {
    return `That command is blocked for safety because it runs "${blockedProgramWord(segment)}". `
      + `Cloudless never runs ${BLOCKED_WORD_LIST}, even with approval. Only the user can run it, in their own terminal.`;
  }
  // The patterns match these words with any spacing and case, so the match is tidied before it is looked up.
  const found = (BLOCKED_WORDS.map((pattern) => pattern.exec(command)?.[0]).find((match) => match !== undefined) ?? "")
    .toLowerCase().replace(/\s+/g, " ").trim();
  const word = BLOCKED_WORD_LABELS.find((label) => label === (found.startsWith("rm ") ? "rm -rf /" : found));
  return `That command is blocked for safety${word ? ` because it contains "${word}"` : ""}. `
    + `A command that mentions ${BLOCKED_WORD_LIST} only runs when every part is a plain reader such as grep or cat. `
    + "Ask the user to run it in their own terminal.";
}

function assertCommandAllowed(command: string): void {
  const texts = [command];
  // `sh -c '...'` and `eval "..."` run their quoted text as a command, so check that text too.
  if (SHELL_EVAL.test(command)) {
    texts.push(command.replace(new RegExp(SHELL_EVAL.source, "g"), "$1;").replace(/["'\\]/g, " "));
  }
  let blocked = texts.some((text) => splitUnquotedSegments(text).some(isBlockedSegment));
  // A blocked word that is not in command position is let through to the approval prompt only
  // when every part of the command is a plain reader. Anything else keeps the old refusal.
  if (!blocked && BLOCKED_WORDS.some((pattern) => pattern.test(command))) {
    // A substitution runs its own command list, even inside double quotes, so a reader that
    // contains one is no longer inert. The segment split does not look inside them.
    blocked = /\$\(|`|[<>]\(/.test(command) || !splitUnquotedSegments(command).every(isInertSegment);
  }
  if (blocked) throw new Error(blockedCommandMessage(command, texts));
}

/** True when one simple command (no separators) is an `rm` with a recursive or force flag. */
function isForcefulRm(segment: string): boolean {
  const tokens = splitShellWords(segment);
  const isRm = (token: string | undefined) => Boolean(token) && /(?:^|\/)rm$/i.test(token!);
  let i = programIndex(tokens);
  if (!isRm(tokens[i])) {
    // A wrapper option can take a value (`timeout -s KILL 5 rm -rf x`, `env -C dir rm -rf x`),
    // which hides the program. Behind a wrapper, any later `rm` word is treated as the program.
    if (!tokens.slice(0, i).some((token) => COMMAND_WRAPPERS.has(baseName(token)))) return false;
    i = tokens.findIndex((token, at) => at > i && isRm(token));
    if (i < 0) return false;
  }
  for (const token of tokens.slice(i + 1)) {
    if (token === "--") break;
    if (token === "--recursive" || token === "--force") return true;
    if (/^-[a-zA-Z]*[rRf][a-zA-Z]*$/.test(token)) return true;
  }
  return false;
}

/** Git options before the subcommand that take the next word as their value. */
const GIT_VALUE_OPTIONS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--super-prefix", "--config-env"]);

/** Splits a simple shell command into words respecting single/double quotes and backslash escapes. */
function splitShellWords(segment: string, backslashEscapes = true): string[] {
  const words: string[] = [];
  let current = "";
  let inToken = false;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      else current += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      else if (backslashEscapes && ch === "\\" && i + 1 < segment.length && /["\\$`\n]/.test(segment[i + 1]!)) {
        current += segment[++i]!;
      } else current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }
    if (backslashEscapes && ch === "\\" && i + 1 < segment.length) {
      current += segment[++i]!;
      inToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        words.push(current);
        current = "";
        inToken = false;
      }
      continue;
    }
    current += ch;
    inToken = true;
  }
  if (inToken) words.push(current);
  return words;
}

/**
 * Rewrites one simple command like `git -C "my dir" -c a=b --no-pager reset --hard` to
 * `git reset --hard`, so global options (including quoted arguments with spaces) can never hide
 * the subcommand from the risk rules. Returns null when the segment is not a git command with global options.
 */
function normalizeGitSegment(segment: string): string | null {
  const tokens = splitShellWords(segment);
  let i = 0;
  while (i < tokens.length && (COMMAND_WRAPPERS.has(tokens[i]!) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i]!))) i++;
  const program = tokens[i];
  if (!program || !/(?:^|\/)git$/.test(program)) return null;
  let next = i + 1;
  while (next < tokens.length && tokens[next]!.startsWith("-")) {
    next += GIT_VALUE_OPTIONS.has(tokens[next]!) ? 2 : 1;
  }
  if (next === i + 1) return null;
  return ["git", ...tokens.slice(next)].join(" ");
}

/** Start of a command: the beginning of the text or right after a separator. */
const AT_COMMAND = String.raw`(?:^|[;&|(\n]\s*)`;
const HIGH_RISK_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  // git accepts any unique start of a long option, so `--h`, `--ha` and `--har` mean `--hard`.
  [/\bgit\s+reset\b[^\n;&|]*\s--h(?:a|ar|ard)?\b/, "git reset --hard throws away uncommitted changes."],
  // Only branch creation is left out. Every other checkout may name a path and overwrite its changes.
  [/\bgit\s+checkout\b(?!\s+-[bB]\s)/, "git checkout can throw away uncommitted changes to files."],
  // A forced checkout or switch throws changes away even when it only creates or changes branch.
  [/\bgit\s+(?:checkout|switch)\b[^\n;&|]*\s(?:-[a-zA-Z]*f|--f(?:o(?:r(?:ce?)?)?)?\b|--di)/, "A forced checkout or switch throws away uncommitted changes."],
  [/\bgit\s+restore\b/, "git restore throws away uncommitted changes to those files."],
  [/\bgit\s+push\b[^\n;&|]*\s(?:--force(?:-with-lease)?\b|-[a-zA-Z]*f\b)/, "A force push can overwrite commits on the remote."],
  [/\bgit\s+push\b[^\n;&|]*\s\+[\w./-]/, "A force push can overwrite commits on the remote."],
  // Every git clean counts: `--force`, its prefixes and `-c clean.requireForce=false` all delete.
  [/\bgit\s+clean\b/, "git clean permanently deletes untracked files."],
  [/\bfind\b[^\n;&|]*\s-(?:delete\b|exec(?:dir)?\s+(?:\S*\/)?rm\b)/, "find with -delete or -exec rm deletes every match permanently."],
  [/\b(?:curl|wget)\b[^\n;&]*\|\s*(?:sudo\s+)?(?:ba|z|da|k)?sh\b/, "This downloads a script and runs it without showing it first."],
  [/\|\s*(?:sudo\s+)?(?:bash|zsh|sh)\b/, "This pipes output straight into a shell."],
  [/\b(?:chmod|chown)\b[^\n;&|]*\s-[a-zA-Z]*R/, "This changes permissions or ownership on a whole folder tree."],
  [/\bdd\b[^\n;&|]*\bif=/, "dd writes raw bytes and can overwrite disks or files."],
  [/\bmkfs(?:\.\w+)?\b/, "mkfs erases a disk by creating a new file system."],
  [new RegExp(`${AT_COMMAND}format\\s`, "i"), "format erases a disk."],
  [/>\s*\/dev\/(?!null\b|stdout\b|stderr\b|tty\b|fd\/)/, "This writes directly to a device file."],
  [new RegExp(`${AT_COMMAND}killall\\b`), "killall stops every process with that name."],
  [/\bpkill\b[^\n;&|]*\s-(?:9|KILL|SIGKILL)\b/, "pkill -9 force-kills processes without letting them clean up."],
  [/(?:^|[\s;&|(])sudo\s/, "sudo runs the command with administrator rights."],
];

/** Where a command runs, for the rule on folders that hold workflow files. */
export interface CommandRiskContext {
  /** The folder the command runs in. A relative path in the command is read from here. */
  cwd?: string;
  /** What `~` and `$HOME` stand for. The server's own home folder when left out. */
  home?: string;
  /** The folders other chats load workflows from: `workflowScanRoots`. With none, the rule is off. */
  workflowRoots?: readonly string[];
  /**
   * Where the paths of `pathsNamedInCommand` really lead, looked up beforehand so the rule waits
   * for no disk. A path it does not hold is taken as written. Without it the rule looks each
   * path up itself.
   */
  realPaths?: RealPaths;
}

/** What follows a redirect is a path too: `>file`, `2>>file`, `<file`. */
const REDIRECT_PREFIX = /^\d*[<>]+[&|]?/;

/**
 * Every path a word of the command may name, made whole. It reads the text only: a path built by
 * a script the command runs is not seen.
 */
export function pathsNamedInCommand(command: string, context: Pick<CommandRiskContext, "cwd" | "home"> = {}): string[] {
  const home = context.home ?? homedir();
  const paths = new Set<string>();
  // cmd.exe keeps backslashes in paths, including before a closing quote.
  const backslashEscapes = process.platform !== "win32";
  for (const segment of splitUnquotedSegments(command.slice(0, MAX_COMMAND_CHARS), backslashEscapes)) {
    for (const [index, word] of splitShellWords(segment, backslashEscapes).entries()) {
      for (const piece of alwaysAllowPathCandidates(word.replace(REDIRECT_PREFIX, ""), !backslashEscapes)) {
        let named = piece.replace(/^~(?=\/|$)/, home).replace(/^\$(?:HOME\b|\{HOME\})/, home);
        if (!nodePath.isAbsolute(named)) {
          // The program's own name is looked up on the PATH, not in the folder.
          if (!context.cwd || /^[~$]/.test(named) || (index === 0 && !named.includes("/") && (backslashEscapes || !named.includes("\\")))) continue;
          named = nodePath.resolve(context.cwd, named);
        }
        paths.add(named);
      }
    }
  }
  return [...paths];
}

/** True when a word of the command is one of the folders workflows are loaded from, or a path inside one. */
function namesWorkflowRoot(text: string, context: CommandRiskContext): boolean {
  const roots = context.workflowRoots ?? [];
  if (!roots.length) return false;
  return pathsNamedInCommand(text, context).some((named) => insideWorkflowRoots(named, roots, context.realPaths));
}

/**
 * Flags shell commands that can destroy work or the system: recursive or forced deletes, hard
 * resets, git checkout, restore and clean, force pushes, piping downloads into a shell, recursive
 * permission changes, raw disk writes and mass process kills. With `context.workflowRoots` it
 * also flags a command that names a folder other chats load workflows from. High-risk commands
 * are always approved one at a time.
 */
export function classifyCommandRisk(command: string, context: CommandRiskContext = {}): { highRisk: boolean; reason?: string } {
  const text = command.slice(0, MAX_COMMAND_CHARS);
  const classify = (candidate: string): { highRisk: boolean; reason?: string } => {
    const direct = classifyCommandText(candidate);
    if (direct.highRisk) return direct;
    // `sh -c '...'`, `bash -lc "..."` and `eval "..."` run quoted text as a command, so check that
    // text too. Quoted text elsewhere (`echo 'rm -rf x'`) stays inert.
    if (SHELL_EVAL.test(candidate)) {
      // The wrapper becomes a segment break so the quoted command is checked at command position.
      return classifyCommandText(candidate.replace(new RegExp(SHELL_EVAL.source, "g"), "$1;").replace(/["'\\]/g, " "));
    }
    return direct;
  };
  const risk = classify(text);
  if (risk.highRisk) return risk;
  // The shell drops quotes, backslashes and line continuations inside a word, so
  // `git reset "--hard"`, `--ha\rd` and `$'--hard'` all run `git reset --hard`. Check a copy
  // without them too. This can flag a harmless command, which only means it is approved with a warning.
  const unquoted = classify(text.replace(/\\\n/g, "").replace(/\$(?=['"])/g, "").replace(/["'\\]/g, ""));
  if (unquoted.highRisk) return unquoted;
  return namesWorkflowRoot(text, context) ? { highRisk: true, reason: WORKFLOW_COMMAND_WARNING } : unquoted;
}

// Other options may come before `-c`: `bash -l -c '...'`, `bash --login -c '...'`.
const SHELL_EVAL = /(^|[\s;&|(`]|\$\()(?:(?:\S*\/)?(?:ba|z|da|k|fi)?sh(?:\s+--?[a-zA-Z][a-zA-Z-]*)*?\s+-[a-zA-Z]*c|eval)\b/;

/**
 * Splits a shell command line into simple command segments only at unquoted separators (`&&`, `||`,
 * `;`, `&`, `|`, `\n`, `(`, `)`, `` ` ``, `$(`), plus unescaped `$(` / `` ` `` command substitutions
 * inside double quotes. Quoted parentheses or operators (e.g. `git -C "Project (Archive)" reset --hard`)
 * stay inside their segment so risk classification never breaks mid-argument.
 */
function splitUnquotedSegments(text: string, backslashEscapes = true): string[] {
  const segments: string[] = [];
  let start = 0;
  let quote: "'" | '"' | null = null;
  const push = (end: number) => {
    const piece = text.slice(start, end);
    if (piece.trim()) segments.push(piece);
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (backslashEscapes && ch === "\\") {
        i++;
        continue;
      }
      if (ch === '"') {
        quote = null;
        continue;
      }
      // Double-quoted `$(...)` and `` `...` `` still execute commands in POSIX shells.
      if (ch === "$" && text[i + 1] === "(") {
        push(i);
        i++;
        start = i + 1;
        continue;
      }
      if (ch === "`") {
        push(i);
        start = i + 1;
      }
      continue;
    }
    if (backslashEscapes && ch === "\\") {
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if ((ch === "&" && text[i + 1] === "&") || (ch === "|" && text[i + 1] === "|") || (ch === "$" && text[i + 1] === "(")) {
      push(i);
      i++;
      start = i + 1;
      continue;
    }
    if (ch === ";" || ch === "&" || ch === "|" || ch === "\n" || ch === "(" || ch === ")" || ch === "`") {
      push(i);
      start = i + 1;
    }
  }
  push(text.length);
  return segments;
}

function classifyCommandText(text: string): { highRisk: boolean; reason?: string } {
  const segments = splitUnquotedSegments(text);
  for (const segment of segments) {
    if (isForcefulRm(segment)) return { highRisk: true, reason: "rm with -r or -f deletes files permanently, without the Trash." };
  }
  // Git commands with global options (-C, -c, --git-dir, ...) are also checked without them.
  const gitCommands = segments.map(normalizeGitSegment).filter((segment): segment is string => segment !== null);
  for (const [pattern, reason] of HIGH_RISK_RULES) {
    if (pattern.test(text) || gitCommands.some((command) => pattern.test(command))) return { highRisk: true, reason };
  }
  return { highRisk: false };
}

const COMMAND_TIMEOUT_MS = 30_000;
const COMMAND_MAX_OUTPUT_BYTES = 256 * 1024;
const COMMAND_KILL_GRACE_MS = 2_000;

/**
 * Terminates a command and everything it started. On POSIX the command leads its own process
 * group (spawned detached), so a negative pid signals the whole group: build tools, test
 * runners and servers the shell launched all stop. On Windows, taskkill /t walks the tree;
 * the returned promise settles when taskkill exits.
 */
export function killProcessTree(child: ChildProcess, signal: NodeJS.Signals): Promise<void> {
  const pid = child.pid;
  if (pid === undefined) return Promise.resolve();
  if (process.platform === "win32") {
    return new Promise((resolve) => {
      try {
        const killer = spawn("taskkill", ["/pid", String(pid), "/t", "/f"], { windowsHide: true, stdio: "ignore" });
        killer.once("error", () => resolve());
        killer.once("exit", () => resolve());
      } catch {
        resolve();
      }
    });
  }
  try {
    process.kill(-pid, signal);
  } catch {
    try { child.kill(signal); } catch { /* already gone */ }
  }
  return Promise.resolve();
}

/** True while any process in the command's group still exists. */
export function processGroupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Group cleanups still in progress. Shutdown waits for all of them. */
const activeCommandCleanups = new Set<Promise<void>>();

/**
 * Resolves once every workspace command's process group is confirmed gone (or has been sent
 * SIGKILL). The server awaits this on shutdown so no command outlives Cloudless.
 */
export async function waitForActiveCommands(): Promise<void> {
  while (activeCommandCleanups.size > 0) await Promise.allSettled([...activeCommandCleanups]);
}

/** Commands still running, so shutdown can stop them. */
const runningCommands = new Set<() => void>();

/** Stops every running workspace command (used on shutdown), then waits for their groups to go. */
export async function stopActiveCommands(): Promise<void> {
  for (const stop of [...runningCommands]) stop();
  await waitForActiveCommands();
}

/** How often a running command reports progress, unless the caller asks otherwise. */
const COMMAND_PROGRESS_INTERVAL_MS = 15_000;
/** Characters of recent output sent with each progress report. */
const COMMAND_PROGRESS_TAIL_CHARS = 1_500;

export interface CommandProgress {
  elapsedMs: number;
  /** The end of the output so far, redacted. */
  tail?: string;
}

export interface WorkspaceCommandResult {
  /**
   * The process exit code when the command ended by itself. For a command that was stopped, cut
   * or timed out it is never 0, so older callers never read a cut command as a success.
   */
  exitCode: number;
  stdout: string;
  stderr: string;
  secretsRedacted?: number;
  /** How the command ended. */
  outcome: CommandOutcome;
  /** The code the process exited with by itself, or null when it was stopped or never started. */
  processExitCode: number | null;
  durationMs: number;
  /** Standard output and standard error in the order they arrived, redacted. */
  output: string;
}

/** Calls a progress or result hook, so a broken listener never fails the command it reports on. */
function safeNotify<T>(hook: ((value: T) => void) | undefined, value: T): void {
  if (!hook) return;
  try {
    hook(value);
  } catch {
    /* A listener error is not the command's error. */
  }
}

type CommandStream = "stdout" | "stderr";

/** Text one stream wrote, decoded as it arrived. Pieces of both streams are kept in arrival order. */
interface CommandOutputPiece {
  stream: CommandStream;
  text: string;
}

/** Everything one stream wrote. */
function commandStreamText(pieces: readonly CommandOutputPiece[], stream: CommandStream): string {
  let text = "";
  for (const piece of pieces) if (piece.stream === stream) text += piece.text;
  return text;
}

/**
 * Colour and terminal codes: CSI (`ESC [ ... final byte`) and OSC (`ESC ] ...` ended by BEL or
 * `ESC \`). An OSC never spans a line break here, so removing codes keeps every "\n".
 */
const ANSI_ESCAPE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b\n]*(?:\x07|\x1b\\)/g;

/** Removes colour and terminal codes, so a key with colour codes inside it still matches its pattern. */
function stripAnsi(text: string): string {
  return text.includes("\x1b") ? text.replace(ANSI_ESCAPE, "") : text;
}

/**
 * The pieces each stream wrote before its cut point (its length in characters when the run decided
 * to cut). A piece that crosses the cut point is cut there. Without a cut point, all of them.
 */
function piecesBeforeCut(
  pieces: readonly CommandOutputPiece[],
  cutAt: Record<CommandStream, number> | null,
): readonly CommandOutputPiece[] {
  if (!cutAt) return pieces;
  const seen: Record<CommandStream, number> = { stdout: 0, stderr: 0 };
  const kept: CommandOutputPiece[] = [];
  for (const piece of pieces) {
    const room = cutAt[piece.stream] - seen[piece.stream];
    seen[piece.stream] += piece.text.length;
    if (room <= 0) continue;
    kept.push(room >= piece.text.length ? piece : { stream: piece.stream, text: piece.text.slice(0, room) });
  }
  return kept;
}

/**
 * Both streams in arrival order, built only from each stream's own redacted text, so the combined
 * output never holds anything that redacting one stream removed. A key or header split by the other
 * stream's output is redacted within its own stream first. When `trim` says a stream may have been
 * cut off, its unfinished last line is dropped before redacting (see dropUnfinishedLine). Each line
 * break a piece wrote brings in that stream's next redacted line, up to the line breaks its kept text
 * has. Each stream's unfinished last line that is kept comes at the end, in the order the streams
 * last wrote, on a line of its own, so words from the two streams never run together.
 */
function combinedCommandOutput(pieces: readonly CommandOutputPiece[], trim: Record<CommandStream, boolean>): string {
  const streams = {} as Record<CommandStream, { lines: string[]; breaks: number; used: number; lastAt: number }>;
  for (const stream of ["stdout", "stderr"] as const) {
    // Colour codes are removed first; they never hold a line break, so the lines still line up.
    const text = stripAnsi(commandStreamText(pieces, stream));
    const safe = trim[stream] ? dropUnfinishedLine(text) : text;
    // Line breaks are kept, so the redacted lines line up with the line breaks the stream wrote.
    const lines = redactSecrets(safe, { keepLineBreaks: true }).text.split("\n");
    streams[stream] = { lines, breaks: safe.split("\n").length - 1, used: 0, lastAt: -1 };
  }
  let joined = "";
  pieces.forEach(({ stream, text }, index) => {
    const state = streams[stream];
    state.lastAt = index;
    for (let at = text.indexOf("\n"); at !== -1 && state.used < state.breaks; at = text.indexOf("\n", at + 1)) {
      joined += `${state.lines[state.used] ?? ""}\n`;
      state.used++;
    }
  });
  const ends = (["stdout", "stderr"] as const)
    .map((stream) => ({ text: streams[stream].lines.slice(streams[stream].breaks).join("\n"), at: streams[stream].lastAt }))
    .filter((end) => end.text)
    .sort((a, b) => a.at - b.at);
  return joined + ends.map((end) => end.text).join("\n");
}

/** Cloudless's own launch settings and tokens. A command the user or the model chose never gets them. */
const PRIVATE_ENV_NAMES: ReadonlySet<string> = new Set([
  "ELECTRON_RUN_AS_NODE", "CLOUDLESS_API_TOKEN", "CLOUDLESS_PREVIEW_BRIDGE_TOKEN", "CLOUDLESS_PREVIEW_BRIDGE_URL", "CLOUDLESS_PARENT_PIPE",
]);

/**
 * The environment a workspace command runs with: the server's own, without the variables the
 * desktop app sets to start the server. ELECTRON_RUN_AS_NODE would make any Electron app the
 * command starts run as plain Node, and the tokens are not the command's to read. Git is told not
 * to open an editor or ask for a password: nobody can answer either, so the command would wait
 * until its time ran out. Everything else, the PATH included, is passed through unchanged. Read
 * for each command, since it can change.
 */
export function commandEnvironment(): NodeJS.ProcessEnv {
  return {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !PRIVATE_ENV_NAMES.has(name.toUpperCase()))),
    GIT_EDITOR: "true",
    GIT_TERMINAL_PROMPT: "0",
  };
}

export function runWorkspaceCommand(
  cwd: string,
  command: string,
  signal?: AbortSignal,
  timeoutMs = COMMAND_TIMEOUT_MS,
  options: { onProgress?: (progress: CommandProgress) => void; progressIntervalMs?: number } = {},
): Promise<WorkspaceCommandResult> {
  const trimmed = command.trim();
  if (!trimmed) throw new Error("Command cannot be empty.");
  assertCommandAllowed(trimmed);
  if (signal?.aborted) throw new Error("Stopped.");
  const startedAt = Date.now();
  return new Promise((resolve) => {
    const windows = process.platform === "win32";
    const child = spawn(
      windows ? process.env.ComSpec || "cmd.exe" : "/bin/sh",
      windows ? ["/d", "/s", "/c", `"${trimmed}"`] : ["-c", trimmed],
      {
        cwd,
        env: commandEnvironment(),
        detached: !windows,
        windowsHide: true,
        windowsVerbatimArguments: windows,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    // Both streams in arrival order, each piece tagged with its stream, for the results and progress.
    // Each stream is decoded as it arrives, so a character split across reads stays whole.
    const pieces: CommandOutputPiece[] = [];
    const decoders: Record<CommandStream, TextDecoder> = {
      stdout: new TextDecoder("utf-8", { ignoreBOM: true }),
      stderr: new TextDecoder("utf-8", { ignoreBOM: true }),
    };
    let outputBytes = 0;
    let reason: "timeout" | "stopped" | "output" | null = null;
    let settled = false;
    let reaping: Promise<void> | undefined;
    let pipesHeld = false;
    // Something the shell started was still in its group when the shell exited, so the cleanup
    // stopped it and it may have been mid-write.
    let leftInGroup = false;
    let drain: NodeJS.Timeout | undefined;
    // Characters each stream has written so far, and those counts at the moment the run decided to
    // cut the output (stop, timeout, output limit, cleanup after the shell exited, a signal, the
    // drain). Text written after that point, such as a TERM trap that ends the cut line, is not shown.
    const written: Record<CommandStream, number> = { stdout: 0, stderr: 0 };
    let cutAt: Record<CommandStream, number> | null = null;
    const markCut = () => {
      cutAt ??= { ...written };
    };

    /**
     * Stops the whole group and resolves only when it is confirmed gone (kill(-pid, 0) reports
     * ESRCH) or SIGKILL has been sent after the grace period. Runs at most once per command.
     */
    const reap = (): Promise<void> => {
      if (reaping) return reaping;
      const pid = child.pid;
      reaping = (async () => {
        if (pid === undefined) return;
        if (windows) {
          if (child.exitCode === null && child.signalCode === null) await killProcessTree(child, "SIGKILL");
          return;
        }
        if (!processGroupAlive(pid)) return;
        await killProcessTree(child, "SIGTERM");
        const deadline = Date.now() + COMMAND_KILL_GRACE_MS;
        while (processGroupAlive(pid)) {
          if (Date.now() >= deadline) {
            await killProcessTree(child, "SIGKILL");
            // SIGKILL cannot be ignored; give the kernel a moment to clear the group.
            for (let i = 0; i < 20 && processGroupAlive(pid); i++) await new Promise((r) => setTimeout(r, 25));
            return;
          }
          await new Promise((r) => setTimeout(r, 25));
        }
      })();
      activeCommandCleanups.add(reaping);
      void reaping.finally(() => activeCommandCleanups.delete(reaping!));
      return reaping;
    };
    const terminate = (why: "timeout" | "stopped" | "output") => {
      // Marked before the group is signalled, so nothing it writes in reply counts.
      markCut();
      reason ??= why;
      void reap();
    };
    const stopForShutdown = () => terminate("stopped");
    runningCommands.add(stopForShutdown);
    let stdoutCut = false;
    let stderrCut = false;
    const collect = (stream: CommandStream, onCut: () => void) => (chunk: Buffer) => {
      if (outputBytes >= COMMAND_MAX_OUTPUT_BYTES) {
        onCut();
        return;
      }
      const room = COMMAND_MAX_OUTPUT_BYTES - outputBytes;
      const kept = chunk.byteLength > room ? chunk.subarray(0, room) : chunk;
      outputBytes += kept.byteLength;
      const text = decoders[stream].decode(kept, { stream: true });
      if (text) {
        pieces.push({ stream, text });
        written[stream] += text.length;
      }
      if (kept !== chunk) onCut();
      if (outputBytes >= COMMAND_MAX_OUTPUT_BYTES) terminate("output");
    };
    child.stdout?.on("data", collect("stdout", () => { stdoutCut = true; }));
    child.stderr?.on("data", collect("stderr", () => { stderrCut = true; }));

    const timer = setTimeout(() => terminate("timeout"), timeoutMs);
    timer.unref();
    const onAbort = () => terminate("stopped");
    signal?.addEventListener("abort", onAbort, { once: true });

    // Progress carries only redacted text. The last line of each stream may still be arriving, even
    // when the other stream wrote after it, so both streams are treated as cut off and their
    // unfinished lines are left out: half a key would not match its pattern. After a cut, text
    // written past the cut point is left out too.
    const progressTimer = options.onProgress
      ? setInterval(() => {
        const sofar = combinedCommandOutput(piecesBeforeCut(pieces, cutAt), { stdout: true, stderr: true });
        const tail = tailChars(redactSecrets(sofar).text, COMMAND_PROGRESS_TAIL_CHARS);
        safeNotify(options.onProgress, { elapsedMs: Date.now() - startedAt, ...(tail ? { tail } : {}) });
      }, Math.max(10, options.progressIntervalMs ?? COMMAND_PROGRESS_INTERVAL_MS))
      : undefined;
    progressTimer?.unref();

    // The result is reported only after the process group is confirmed gone.
    const finish = async (exitCode: number | null, extraError = "", spawnFailed = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(drain);
      if (progressTimer) clearInterval(progressTimer);
      signal?.removeEventListener("abort", onAbort);
      runningCommands.delete(stopForShutdown);
      // A shell killed by a signal may have ended mid-write (also marked on exit, but close can come first).
      if (child.signalCode !== null) markCut();
      await reap();
      const note = reason === "timeout"
        ? `\n[Stopped after ${Math.round(timeoutMs / 1000)}s timeout]`
        : reason === "stopped" ? "\n[Stopped]" : reason === "output" ? "\n[Output limit reached; command stopped]" : "";
      // Drop the unfinished last line of a stream split at the 256 KiB capture cap, or by stopping
      // the command, before redacting, so a truncated credential (e.g. `postgres://user:pass` cut
      // before `@`, or a password with a `;` in it) can never pass through unredacted.
      for (const stream of ["stdout", "stderr"] as const) {
        const rest = decoders[stream].decode();
        if (rest) pieces.push({ stream, text: rest });
      }
      // A command stopped for any reason, killed by a signal, whose held pipes were closed, or that
      // left something running in its group when the shell exited, may end mid-word. Each stream is
      // first cut back to where it was when the cut was decided.
      const cutShort = cutAt !== null;
      const kept = piecesBeforeCut(pieces, cutAt);
      const rawOut = stripAnsi(commandStreamText(kept, "stdout"));
      const rawErr = stripAnsi(commandStreamText(kept, "stderr"));
      const trim: Record<CommandStream, boolean> = { stdout: stdoutCut || cutShort, stderr: stderrCut || cutShort };
      const safeOut = trim.stdout ? dropUnfinishedLine(rawOut) : rawOut;
      const safeErr = trim.stderr ? dropUnfinishedLine(rawErr) : rawErr;
      // A note starts on a new line; text that already ends with a line break does not get a blank one.
      const append = (text: string, more: string) => (text.endsWith("\n") && more.startsWith("\n") ? text + more.slice(1) : text + more);
      const out = redactSecrets(safeOut);
      const err = redactSecrets(append(safeErr, extraError));
      // The combined text is built from each stream's redacted text, with each cut-off line already
      // removed, so a fragment or a key split by the other stream's output never shows. The second
      // pass below also covers the error text added after it.
      const safeCombined = combinedCommandOutput(kept, trim);
      const output = redactSecrets(append(safeCombined, extraError)).text;
      const secretsRedacted = out.redactedCount + err.redactedCount;
      const outcome: CommandOutcome = spawnFailed
        ? "spawn_error"
        : reason === "timeout" ? "timed_out"
          : reason === "stopped" ? "stopped"
            : reason === "output" ? "output_limit"
              : exitCode === 0 ? "exit_ok" : "exit_error";
      resolve({
        // A command that did not finish by itself never reports 0, even if the shell exited cleanly.
        exitCode: outcome === "exit_ok" ? 0 : spawnFailed ? 127 : exitCode || 1,
        stdout: out.text.slice(0, 8_000),
        stderr: append(err.text, note).slice(-4_000),
        ...(secretsRedacted ? { secretsRedacted } : {}),
        outcome,
        processExitCode: spawnFailed || reason ? null : exitCode,
        durationMs: Date.now() - startedAt,
        output,
      });
    };
    child.once("error", (error) => void finish(null, error.message, true));
    // When the shell exits, anything it left running in its group is stopped too, so nothing it
    // started outlives the tool call and the pipes close.
    child.once("exit", (_code, exitSignal) => {
      // The shell ended by itself, so its exit code is the result and the deadline no longer
      // applies. It is cleared before the cleanup below, which can run past the deadline when
      // something left in the group ignores SIGTERM. The grace period and the drain bound the wait.
      if (!reason) clearTimeout(timer);
      void (async () => {
        // One turn of the event loop first, so what the shell wrote just before it exited is read.
        await new Promise((resolve) => setImmediate(resolve));
        // Checked before the cleanup stops it: something still in the group may have been mid-write
        // (a background job half way through a key), and so may a shell killed by a signal. The
        // output is cut here, so a TERM trap that prints in reply never finishes the cut line. This
        // does not change the outcome or the exit code.
        if (!windows && child.pid !== undefined && processGroupAlive(child.pid)) leftInGroup = true;
        if (leftInGroup || exitSignal !== null) markCut();
        if (!windows) await reap();
        if (settled) return;
        // Whatever still holds the pipes left the group (setsid, a daemon) and cannot be stopped
        // from here. Keep what arrived, then stop waiting so the run can end.
        drain = setTimeout(() => {
          if (settled) return;
          markCut();
          pipesHeld = true;
          child.stdout?.destroy();
          child.stderr?.destroy();
        }, COMMAND_KILL_GRACE_MS);
        drain.unref();
      })();
    });
    child.once("close", (code) => {
      void finish(code, pipesHeld ? "\n[A process the command started left its group and kept the output open; it may still be running]" : "");
    });
  });
}

/** Drops each comma that comes right before a closing } or ], outside strings. */
export type ParsedToolArguments =
  | { ok: true; args: Record<string, unknown>; truncated?: true }
  | { ok: false; error: string };

function toolArgumentObject(value: unknown): ParsedToolArguments {
  return value && typeof value === "object" && !Array.isArray(value)
    ? { ok: true, args: value as Record<string, unknown> }
    : { ok: false, error: "The arguments must be a JSON object." };
}

/**
 * Repair quote/escape mistakes only inside strings, and literal/comma mistakes only outside.
 * At EOF, add missing delimiters but never invent a key or value. Native JSON.parse still
 * validates the resulting grammar, including incomplete numbers, bare keys and missing colons.
 */
function repairLocalModelJson(text: string, wrapped: boolean): ParsedToolArguments | null {
  const closers: string[] = [];
  let out = "";
  let quote = "";
  let canEndValue = false;
  let trailingComma = -1;
  let end = text.length;
  const token = /[A-Za-z]+|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      if (ch === quote) {
        out += '"';
        quote = "";
        canEndValue = true;
      } else if (ch === "\\") {
        const next = text[i + 1];
        if (next === "'" && quote === "'") {
          out += "'";
          i++;
        } else if (next && /^["\\/bfnrt]$/.test(next)) {
          out += ch + next;
          i++;
        } else if (next === "u" && /^[0-9a-f]{4}$/i.test(text.slice(i + 2, i + 6))) {
          out += text.slice(i, i + 6);
          i += 5;
        } else {
          // Preserve invalid JSON escapes used by embedded code, e.g. \s or \d in a JS regex.
          out += "\\\\";
        }
      } else if (ch === '"') {
        out += '\\"';
      } else {
        out += ch.charCodeAt(0) < 0x20 ? JSON.stringify(ch).slice(1, -1) : ch;
      }
      continue;
    }
    if (/^[ \r\n\t]$/.test(ch)) {
      out += ch;
      continue;
    }
    if (ch === "}" || ch === "]") {
      if (closers.pop() !== ch) return null;
      if (trailingComma !== -1) out = out.slice(0, trailingComma);
      trailingComma = -1;
      out += ch;
      canEndValue = true;
      if (!closers.length) {
        end = i + 1;
        break;
      }
      continue;
    }
    trailingComma = ch === "," && canEndValue ? out.length : -1;
    canEndValue = false;
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += '"';
    } else if (ch === "{" || ch === "[") {
      closers.push(ch === "{" ? "}" : "]");
      out += ch;
    } else if (ch === ":" || ch === ",") {
      out += ch;
    } else {
      token.lastIndex = i;
      const word = token.exec(text)?.[0];
      if (!word) return null;
      out += word === "True" ? "true" : word === "False" ? "false" : word === "None" ? "null" : word;
      i = token.lastIndex - 1;
      canEndValue = true;
    }
  }
  const suffix = text.slice(end).trim();
  if (suffix && suffix !== '```' && (!wrapped || /[{}\[\]]/.test(suffix))) return null;
  const truncated = closers.length > 0;
  if (truncated) {
    if (quote) out += '"';
    if (trailingComma !== -1) out = out.slice(0, trailingComma);
    while (closers.length) out += closers.pop();
  }
  try {
    const parsed = toolArgumentObject(JSON.parse(out));
    return parsed.ok && truncated ? { ...parsed, truncated: true } : parsed;
  } catch {
    return null;
  }
}

const ARGUMENT_FENCE_OPEN = /^```(?:[a-z][\w-]*)?[ \t]*(?:\r?\n|(?=[{"]|$))/i;

function repairToolArguments(raw: string, allowStringWrapper: boolean): ParsedToolArguments {
  let text = raw.trimStart();
  if (!text) return { ok: true, args: {} };
  const fence = ARGUMENT_FENCE_OPEN.exec(text);
  if (fence) text = text.slice(fence[0].length).replace(/(?:\r?\n[ \t]*)?```\s*$/, "").trimStart();
  if (allowStringWrapper && text.startsWith('"')) {
    try {
      const inner: unknown = JSON.parse(text);
      if (typeof inner === "string" && inner.trim()) return parseToolArgumentsInner(inner, false);
    } catch {
      // An invalid outer string has no trustworthy object boundary.
    }
  }
  // Accept an object embedded in prose, but don't turn a malformed array or string into a call.
  const wrapped = !text.startsWith("{") && /^[\p{L}]/u.test(text);
  if (wrapped) {
    const start = text.indexOf("{");
    if (start !== -1) text = text.slice(start);
  }
  if (text.startsWith("{")) {
    const repaired = repairLocalModelJson(text, wrapped);
    if (repaired) return repaired;
  }
  return { ok: false, error: "The arguments are not valid JSON." };
}

function parseToolArgumentsInner(raw: string, allowStringWrapper: boolean): ParsedToolArguments {
  let value: unknown;
  try {
    value = JSON.parse(raw || (allowStringWrapper ? "{}" : '""'));
  } catch {
    return repairToolArguments(raw, allowStringWrapper);
  }
  if (allowStringWrapper && typeof value === "string" && value.trim()) {
    return parseToolArgumentsInner(value, false);
  }
  return toolArgumentObject(value);
}

/** Try native JSON first. Only malformed arguments go through the repair scanner. */
export function parseToolArguments(raw: string): ParsedToolArguments {
  return parseToolArgumentsInner(raw, true);
}

/** Common parameter name aliases emitted by local models mapped to canonical schema keys. */
const ARGUMENT_ALIAS_GROUPS: readonly (readonly [canonical: string, aliases: readonly string[]])[] = [
  ["html", ["code", "content", "document", "html_content", "source", "markup"]],
  ["path", ["file_path", "filepath", "filePath", "file", "target_path"]],
  ["command", ["cmd", "shell_command"]],
  ["query", ["q", "search_query", "pattern"]],
  ["url", ["href", "link", "uri"]],
  ["oldText", ["old_text", "old_string", "search", "find"]],
  ["newText", ["new_text", "new_string", "replace", "replacement"]],
];

/**
 * Normalizes common parameter aliases when the canonical key is in the tool's schema and absent
 * from `args`, and the alias itself is not a distinct schema property for that tool.
 */
function normalizeArgumentAliases(args: Record<string, unknown>, schema: ToolSchemaSummary | null): void {
  if (!schema) return;
  const props = schema.properties;
  for (const [canonical, aliases] of ARGUMENT_ALIAS_GROUPS) {
    if (!(canonical in props)) continue;
    if (args[canonical] !== undefined && args[canonical] !== null) continue;
    for (const alias of aliases) {
      if (alias in props) continue;
      if (args[alias] !== undefined && args[alias] !== null) {
        args[canonical] = args[alias];
        delete args[alias];
        break;
      }
    }
  }
}

/** Canonicalizes tool-call arguments into valid JSON before replaying to strict backends like mlx-lm. */
export function canonicalToolArguments(raw: string): string {
  const parsed = parseToolArguments(raw);
  return parsed.ok ? JSON.stringify(parsed.args) : "{}";
}

interface ToolSchemaSummary {
  properties: Record<string, { type?: unknown }>;
  required: string[];
}
let toolSchemas: Map<string, ToolSchemaSummary> | null = null;

/** The parameters of a tool this module defines, or null for any other name. */
function toolSchema(name: string): ToolSchemaSummary | null {
  if (!toolSchemas) {
    toolSchemas = new Map();
    const every: AgentCapabilities = {
      imageAvailable: true, webAccessEnabled: true, workspacePath: "/", localComputerAvailable: true, browserPreviewAvailable: true, deviceBridgeAvailable: true,
      memoryAvailable: true, pastChatsAvailable: true, workflowsAvailable: true, planAvailable: true, clarifyAvailable: true,
      connectionNames: ["any"],
    };
    for (const tool of allToolDefinitions(every)) {
      const parameters = tool.function.parameters as { properties?: Record<string, { type?: unknown }>; required?: string[] };
      toolSchemas.set(tool.function.name, { properties: parameters.properties ?? {}, required: parameters.required ?? [] });
    }
  }
  return toolSchemas.get(name) ?? null;
}

/**
 * Local models often send a number or a boolean as text ("120", "true"). Where the tool's own
 * schema types a property as integer, number or boolean, such text becomes the value it spells,
 * and blank text or "null" counts as left out. A property typed string is never touched. Returns an error
 * naming the first field whose text cannot be read that way (never the text itself), or null.
 */
function coerceTypedArguments(args: Record<string, unknown>, schema: ToolSchemaSummary | null): string | null {
  for (const [key, property] of Object.entries(schema?.properties ?? {})) {
    const value = args[key];
    const type = property.type;
    if (value === undefined || value === null) continue;
    if (type === "string" && typeof value !== "string") return `${key} must be a string.`;
    if (type === "array" && !Array.isArray(value)) return `${key} must be an array.`;
    if (type !== "integer" && type !== "number" && type !== "boolean") continue;
    const text = typeof value === "string" ? value.trim() : undefined;
    if (text !== undefined && (!text || /^(null|none|undefined)$/i.test(text))) {
      delete args[key];
      continue;
    }
    if (type === "boolean") {
      if (typeof value === "boolean") continue;
      const lower = text?.toLowerCase();
      if (lower !== "true" && lower !== "false") return `${key} must be true or false.`;
      args[key] = lower === "true";
      continue;
    }
    if (typeof value === "number" && Number.isFinite(value)) continue;
    if (text === undefined || !/^-?\d+(\.\d+)?$/.test(text) || !Number.isFinite(Number(text))) {
      return `${key} must be a ${type === "integer" ? "whole number" : "number"}, such as 5.`;
    }
    args[key] = Number(text);
  }
  return null;
}

/** "edit_file takes: path (string, required), replaceAll (boolean)." so the model can call again. */
function describeParameters(name: string): string {
  const schema = toolSchema(name);
  if (!schema) return "";
  const parts = Object.entries(schema.properties).map(([key, value]) => {
    const type = typeof value.type === "string" ? value.type : "value";
    return `${key} (${type}${schema.required.includes(key) ? ", required" : ""})`;
  });
  return parts.length ? `${name} takes: ${parts.join(", ")}.` : `${name} takes no arguments.`;
}

class ToolArgumentError extends Error {}
const BROWSER_SESSION_REQUIRED = "Call browser_open or browser_snapshot first before interacting with the page.";

function toolArgumentRecovery(name: string, ctx: ToolExecutionContext): string {
  const { allowedTools } = ctx;
  switch (name) {
    case "verify_html":
      return LATEST_HTML_HINT;
    case "browser_open":
      return `Pass url for a page, or leave url out and use html. ${LATEST_HTML_HINT}`;
    case "browser_click":
    case "browser_type":
      return ctx.previewState?.last?.sessionId
        ? "Use a CSS selector or a ref from the latest browser snapshot."
        : BROWSER_SESSION_REQUIRED;
    case "browser_resize":
    case "browser_evaluate":
      return ctx.previewState?.last?.sessionId ? "" : BROWSER_SESSION_REQUIRED;
    case "workspace_read_file":
    case "workspace_edit_file":
    case "workspace_list_files":
    case "workspace_search":
      return allowedTools && !allowedTools.has("workspace_list_files")
        ? "Retry with the exact path relative to the linked folder."
        : "Use workspace_list_files to check the exact path relative to the linked folder, then retry.";
    case "local_read_file":
    case "local_list_files":
      return allowedTools && !allowedTools.has("local_list_files")
        ? "Retry with the exact path."
        : "Use local_list_files to check the exact path, then retry.";
    case "read_output":
      return "Pass the outputId from a tool result as id.";
    default:
      return "";
  }
}

/** True when the file exists in the folder, false when it does not, null when that cannot be told. */
function fileExistsInFolder(root: string | null | undefined, rel: string): boolean | null {
  if (!root || nodePath.isAbsolute(rel)) return null;
  const parts = rel.replace(/\\/g, "/").split("/").filter((part) => part && part !== ".");
  if (!parts.length || parts.some((part) => part === "..")) return null;
  try {
    lstatSync(nodePath.join(root, ...parts));
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? false : null;
  }
}

/** Keeps a leading byte order mark as a character instead of dropping it. Invalid bytes become U+FFFD. */
const UTF8_DECODER = new TextDecoder("utf-8", { ignoreBOM: true });

/** How many bytes the UTF-8 sequence that starts with `lead` has, or 0 when `lead` cannot start one. */
function utf8SequenceLength(lead: number): number {
  if (lead < 0x80) return 1;
  if (lead >= 0xc2 && lead <= 0xdf) return 2;
  if (lead >= 0xe0 && lead <= 0xef) return 3;
  if (lead >= 0xf0 && lead <= 0xf4) return 4;
  return 0;
}

/** Decodes one run of `%XX` triplets as UTF-8. Bytes that do not form a valid character keep their `%XX` text. */
function decodePercentRun(run: string): string {
  const bytes = new Uint8Array(run.length / 3);
  for (let i = 0; i < bytes.length; i++) bytes[i] = Number.parseInt(run.slice(i * 3 + 1, i * 3 + 3), 16);
  const whole = UTF8_DECODER.decode(bytes);
  if (!whole.includes("�")) return whole;
  let out = "";
  for (let i = 0; i < bytes.length;) {
    const length = utf8SequenceLength(bytes[i]!);
    if (length && i + length <= bytes.length) {
      const piece = UTF8_DECODER.decode(bytes.subarray(i, i + length));
      if (!piece.includes("�")) {
        out += piece;
        i += length;
        continue;
      }
    }
    out += run.slice(i * 3, i * 3 + 3);
    i += 1;
  }
  return out;
}

/**
 * Percent-decodes `text` once. Every valid `%XX` run is decoded; a broken one (`%A`, a lone `%`,
 * bytes that are not valid UTF-8) is left as written. Never throws.
 */
export function percentDecodeTolerant(text: string): string {
  return text.includes("%") ? text.replace(/(?:%[0-9A-Fa-f]{2})+/g, decodePercentRun) : text;
}

/** Most rounds of percent-decoding the secret checks try. Text encoded more often than this is left as it is. */
const MAX_PERCENT_DECODE_ROUNDS = 10;

/** The text without ASCII tabs, carriage returns and line feeds, which a browser drops from an address. */
const withoutTabsAndBreaks = (text: string): string => text.replace(/[\t\r\n]/g, "");

/**
 * Every form the secret checks look at: the text as written and without tabs and line breaks,
 * each percent-decoded again and again until it stops changing (at most 10 rounds), and every
 * decoded form without tabs and line breaks too. A third chain drops tabs and line breaks before
 * every round, so an encoded tab inside an escape (`%5%09F`) is dropped and the escape decoded
 * on the next round. Each chain does at most 10 rounds.
 */
function percentDecodedForms(text: string): string[] {
  const forms = new Set<string>();
  const decodeChain = (start: string, step: (form: string) => string) => {
    let current = start;
    for (let round = 0; ; round++) {
      forms.add(current);
      forms.add(withoutTabsAndBreaks(current));
      if (round === MAX_PERCENT_DECODE_ROUNDS) break;
      const next = step(current);
      if (next === current) break;
      current = next;
    }
  };
  const stripped = withoutTabsAndBreaks(text);
  decodeChain(text, percentDecodeTolerant);
  decodeChain(stripped, percentDecodeTolerant);
  decodeChain(stripped, (form) => withoutTabsAndBreaks(percentDecodeTolerant(form)));
  return [...forms];
}

/**
 * Key prefixes distinctive enough to look for anywhere in a URL or a tool activity text, not only
 * at a word boundary, so a key glued to other letters (`key_ghp_...`, `xghp_...`) is still found.
 * Plain `sk-` stays with the word-boundary pattern: found anywhere it matches words such as
 * `task-20231201-...`. The `sk-ant-`, `sk-proj-` style and `sk_live_` style prefixes also end
 * ordinary words (`kiosk-admin-...`, `task_test_...`, `network_test_...`), so they count only
 * after a character that is not a letter or digit. Tool output redaction does not use these.
 */
const GLUED_KEY_PATTERNS: readonly RegExp[] = [
  /gh[pousr]_[A-Za-z0-9]{20,}/,
  /github_pat_[A-Za-z0-9_]{20,}/,
  /(?<![A-Za-z0-9])sk-ant-[A-Za-z0-9_-]{20,}/,
  /(?<![A-Za-z0-9])sk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{20,}/,
  /xox[baprs]-[A-Za-z0-9-]{10,}/,
  /AIza[0-9A-Za-z_-]{35}/,
  /npm_[A-Za-z0-9]{36}/,
  /(?<![A-Za-z0-9])[sr]k_(?:live|test)_[A-Za-z0-9]{16,}/,
  /(?:AKIA|ASIA)[0-9A-Z]{16}/,
];

/**
 * An AWS key id in any case that is a whole DNS label (or a whole part of a scheme), bounded by
 * the start, the end, `.` or `-`. The URL parser lowercases hosts and schemes on the way out.
 * Longer words such as `asiapacificfoundation2024` do not count.
 */
const AWS_KEY_ID_LABEL = /(?:^|[.-])(?:akia|asia)[0-9a-z]{16}(?:$|[.-])/i;

const formCarriesSecret = (form: string): boolean =>
  GLUED_KEY_PATTERNS.some((pattern) => pattern.test(form)) || redactSecrets(form).redactedCount > 0;

/**
 * True when any text carries a detected secret: as written, without tabs and line breaks, or
 * percent-decoded up to 10 times, found by the redactor or by a key prefix glued to other letters.
 */
export function textCarriesSecret(text: string): boolean {
  return percentDecodedForms(text).some(formCarriesSecret);
}

/**
 * True when an address carries a detected secret or a credential: anywhere textCarriesSecret finds
 * one, as the browser will load it (parsing drops tabs and line breaks and lowercases the host), in
 * any search param name or value (where `+` reads as a space), in the decoded path, hash or user
 * name, as an AWS key id in any case that is a whole label of the host or of the scheme
 * (`akiaiosfodnn7example://open`), or as any password at all (`http://user:pass@host`).
 */
export function urlCarriesSecret(raw: string): boolean {
  if (textCarriesSecret(raw)) return true;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.password) return true;
  if (AWS_KEY_ID_LABEL.test(parsed.hostname)) return true;
  if (AWS_KEY_ID_LABEL.test(parsed.protocol.slice(0, -1))) return true;
  if (textCarriesSecret(parsed.href)) return true;
  for (const [name, value] of parsed.searchParams) {
    if (textCarriesSecret(name) || textCarriesSecret(value)) return true;
  }
  return [parsed.pathname, parsed.hash, parsed.username].some(textCarriesSecret);
}

/** How long a tool activity detail may be. Short ones (commands, queries, links) stop at 80. */
const TOOL_DETAIL_MAX_CHARS = 200;
const TOOL_DETAIL_SHORT_CHARS = 80;

/** Redacts first, then cuts without leaving part of a token. Empty text gives undefined. */
function clipToolDetail(value: string, maxChars: number): string | undefined {
  return truncateRedacted(redactSecrets(value).text, maxChars).text || undefined;
}

/**
 * The scheme and host of an address, or only the scheme when the host carries a secret too.
 * Nothing when the scheme is an AWS key id, which the parser has lowercased.
 */
function secretFreeOrigin(raw: string): string | undefined {
  try {
    const parsed = new URL(raw);
    if (AWS_KEY_ID_LABEL.test(parsed.protocol.slice(0, -1))) return undefined;
    const candidates = parsed.host ? [`${parsed.protocol}//${parsed.host}`, parsed.protocol] : [parsed.protocol];
    return candidates.find((candidate) => candidate.length <= TOOL_DETAIL_SHORT_CHARS && !urlCarriesSecret(candidate));
  } catch {
    return undefined;
  }
}

/**
 * The activity detail for an address. One that carries a secret shows only its scheme and host.
 * A long one that cannot be cut cleanly shows its scheme and host too.
 */
function urlToolDetail(url: string): string | undefined {
  if (!url) return undefined;
  if (urlCarriesSecret(url)) return secretFreeOrigin(url);
  return clipToolDetail(url, TOOL_DETAIL_SHORT_CHARS) ?? secretFreeOrigin(url);
}

/**
 * A plain label for a tool call, such as "Reading app.ts" or "Running the tests". With the linked
 * folder's path, a write says "Creating" for a new file and "Editing" for an existing one.
 *
 * It is sent as tool activity before the tool runs and kept in the run record, so nothing shown
 * may carry a secret in any form textCarriesSecret checks (encoded or glued to other letters too).
 * An argument that carries one is left out: the label falls back to the tool's plain label, and
 * the detail is dropped. An address with a secret shows only its scheme and host, or only its
 * scheme, or nothing. Every other detail is redacted and then cut.
 */
export function describeToolCall(
  call: ToolCallRecord,
  options: { workspacePath?: string | null } = {},
): { label: string; detail?: string } {
  const described = describeToolCallUnredacted(call, options);
  // The arguments were checked one by one above. This checks the finished text again, which also
  // covers details built from other values (device_tap, browser_resize).
  let label = described.label;
  if (textCarriesSecret(label)) {
    const plain = describeToolCallUnredacted({ ...call, arguments: "{}" }, {}).label;
    label = textCarriesSecret(plain) ? "Using a tool" : plain;
  }
  const raw = described.detail;
  const clipped = raw === undefined || textCarriesSecret(raw) ? undefined : clipToolDetail(raw, TOOL_DETAIL_MAX_CHARS);
  const detail = clipped && !textCarriesSecret(clipped) ? clipped : undefined;
  return detail ? { label, detail } : { label };
}

function describeToolCallUnredacted(
  call: ToolCallRecord,
  options: { workspacePath?: string | null },
): { label: string; detail?: string } {
  // Malformed, null, or non-object arguments describe as empty; execution reports the error.
  const parsed = parseToolArguments(call.arguments);
  const args = parsed.ok ? parsed.args : {};
  const str = (key: string) => {
    const value = args[key];
    return typeof value === "string" ? value.trim() : "";
  };
  // What a label or detail shows. An argument that carries a secret in any form is left out.
  const shown = (key: string) => {
    const value = str(key);
    return value && !textCarriesSecret(value) ? value : "";
  };
  const short = (value: string) => (value && !textCarriesSecret(value) ? clipToolDetail(value, TOOL_DETAIL_SHORT_CHARS) : undefined);
  const fileName = (rel: string) => cleanPurpose(rel.split(/[\\/]/).filter(Boolean).at(-1) ?? "", 60);
  const path = shown("path");
  switch (call.name) {
    case "generate_image":
      return { label: "Making an image", detail: short(str("prompt")) };
    case "verify_html":
      return { label: "Checking the page" };
    case "web_search":
      return { label: "Searching the web", detail: short(str("query")) };
    case "web_fetch":
      return { label: "Reading a web page", detail: urlToolDetail(str("url")) };
    case "workspace_list_files":
      return { label: "Looking through the folder", detail: short(path) };
    case "workspace_read_file":
      return { label: path ? `Reading ${fileName(path)}` : "Reading a file", detail: path || undefined };
    case "workspace_search": {
      const query = cleanPurpose(shown("query"), 60);
      return { label: query ? `Searching for "${query}"` : "Searching the folder", detail: short(path) };
    }
    case "workspace_edit_file":
      return { label: path ? `Editing ${fileName(path)}` : "Editing a file", detail: path || undefined };
    case "workspace_write_file": {
      if (!path) return { label: "Writing a file" };
      const exists = fileExistsInFolder(options.workspacePath, path);
      return { label: `${exists === null ? "Writing" : exists ? "Editing" : "Creating"} ${fileName(path)}`, detail: path };
    }
    case "workspace_run_command":
      return { label: cleanPurpose(shown("purpose"), 80) || "Running a command", detail: short(str("command")) };
    case "local_list_files":
      return { label: args.reposOnly === true ? "Scanning for local repositories" : "Looking through your files", detail: short(path || "~") };
    case "local_read_file":
      return { label: path ? `Reading ${fileName(path)}` : "Reading a file", detail: path || undefined };
    case "local_run_command":
      return { label: cleanPurpose(shown("purpose"), 80) || "Running a command", detail: short(str("command")) };
    case "read_output":
      return { label: "Reading more output" };
    case "browser_open":
      return { label: "Checking the page", detail: str("url") ? urlToolDetail(str("url")) : str("html") ? "HTML document" : undefined };
    case "browser_snapshot":
      return { label: "Checking the page" };
    case "browser_click":
      return { label: "Clicking on the page", detail: short(str("selector") || str("ref")) };
    case "browser_type":
      return { label: "Typing on the page", detail: short(str("selector") || str("ref")) };
    case "browser_evaluate":
      return { label: "Running a script on the page", detail: short(str("expression")) };
    case "browser_resize":
      return { label: "Resizing the page", detail: `${String(args.width ?? "?")}x${String(args.height ?? "?")}` };
    case "device_list":
      return { label: "Looking for devices" };
    case "device_boot":
      return { label: "Starting a device", detail: short(str("deviceId")) };
    case "device_screenshot":
      return { label: "Taking a screenshot", detail: short(str("deviceId")) };
    case "device_open_url":
      return { label: "Opening a link on the device", detail: urlToolDetail(str("url")) };
    case "device_tap":
      return { label: "Tapping the screen", detail: `${String(args.x ?? "?")}, ${String(args.y ?? "?")}` };
    case "device_input_text":
      return { label: "Typing on the device" };
    case "device_shutdown":
      return { label: "Shutting down a device", detail: short(str("deviceId")) };
    case "delegate_subagent":
      return { label: "Asking a helper", detail: short(str("role")) };
    case "run_agent_swarm": {
      const count = Array.isArray(args.tasks) ? args.tasks.length : 0;
      return { label: count ? `Working with ${count} helper${count === 1 ? "" : "s"}` : "Working with helpers" };
    }
    case "remember":
      return { label: str("action") === "remove" ? "Forgetting" : "Remembering", detail: short(str("content") || str("match")) };
    case "search_past_chats":
      return {
        label: str("query") ? "Searching past chats" : str("conversationId") ? "Reading a past chat" : "Looking at recent chats",
        detail: short(str("query")),
      };
    case "load_workflow":
      return { label: "Following your saved steps", detail: short(str("name") || str("query")) };
    case "update_plan":
      return { label: "Updating the plan" };
    case "ask_user":
      return { label: "Asking you", detail: short(str("question")) };
    case USE_CONNECTION_TOOL:
      return { label: "Turning on a connection", detail: short(str("name")) };
    default:
      // The turn that holds the connection gives a better line: see `ConnectionToolHost.describe`.
      if (isConnectionToolName(call.name)) return { label: "Using a connection" };
      return { label: (!textCarriesSecret(call.name) && cleanPurpose(call.name, 80)) || "Using a tool" };
  }
}

/**
 * How the user answered. "allow_always" allows this call (also a one-time one); the caller stores
 * the grant for that exact command in that folder.
 */
export type ApprovalDecision = "allow" | "allow_session" | "allow_always" | "deny";

/**
 * Tools whose approvals are always one at a time: "allow_session" is never offered, stored or
 * honored for them. Commands can do anything; memory writes reach every future chat; past-chat
 * reads can expose unrelated private conversations.
 */
export const ONE_TIME_APPROVAL_TOOL_NAMES: ReadonlySet<string> = new Set(["workspace_run_command", "local_run_command", "remember", "search_past_chats"]);

/**
 * The only tools a user may allow for the rest of a chat. Everything else, including any tool that
 * starts asking for approval later, is one at a time unless it is added here on purpose.
 */
export const SESSION_GRANTABLE_TOOL_NAMES: ReadonlySet<string> = new Set(["workspace_write_file", "workspace_edit_file"]);

/**
 * Grant keys a user may allow for the rest of a chat, for tools that are otherwise asked each time.
 * Opening local pages with internet access is one card per chat; other browser cards stay one-time.
 */
export const SESSION_GRANTABLE_GRANT_KEYS: ReadonlySet<string> = new Set(["local_preview_online"]);

/** True when an approval may only be allowed once (high-risk, flagged one-time, or not session-grantable). */
export function isOneTimeApproval(prompt: Pick<ApprovalPrompt, "toolName" | "highRisk" | "oneTime" | "grantKey">): boolean {
  if (prompt.highRisk === true || prompt.oneTime === true) return true;
  if (SESSION_GRANTABLE_TOOL_NAMES.has(prompt.toolName)) return false;
  return !(typeof prompt.grantKey === "string" && SESSION_GRANTABLE_GRANT_KEYS.has(prompt.grantKey));
}

/** Longest command that may be offered "Always allow in this folder". */
const ALWAYS_ALLOW_MAX_CHARS = 300;

/** A word "Always allow" accepts: letters, digits and `_ . / : @ % + = , -`, nothing the shell reads. */
const ALWAYS_ALLOW_WORD = /^[A-Za-z0-9_./:@%+=,-]+$/;

/** A word that sets a variable in any form: `NODE_OPTIONS=x`, `X+=1`, `SHELL:=x`, `X::=x`, `X?=x`, `X!=x`. */
const VARIABLE_ASSIGNMENT_WORD = /^[A-Za-z_][A-Za-z0-9_]*(?:\+|::?|\?|!)?=/;

/**
 * Whether a word names a place outside this folder: an absolute path or a `..` path part, as the
 * whole word, after `=`, `,` or `:`, or attached to a short option (`-C/tmp`, `-C../x`).
 */
function namesOutsideFolder(word: string): boolean {
  const value = word.replace(/^-[A-Za-z]+(?=[/.@+])/, "");
  // A leading `@` reads arguments from a file (`pytest @../args.txt`); a leading `+` is a git refspec.
  return value.split(/[=,:]/).map((part) => part.replace(/^[@+]+/, ""))
    .some((part) => part.startsWith("/") || part.split("/").includes(".."));
}

/**
 * Folders that hold other people's code: installed packages and Python environments. Their
 * programs include runners such as cross-env, pip and versioned interpreters, so a script there
 * is not a project check.
 */
const DEPENDENCY_FOLDERS: ReadonlySet<string> = new Set([
  "node_modules", ".venv", "venv", ".tox", ".nox", "site-packages", "vendor", ".bundle", "bower_components",
  "jspm_packages", "pods", "carthage", ".pnpm-store", ".yarn",
]);

/** Whether a word names a path through one of the dependency folders, in any case. */
const namesDependencyFolder = (word: string): boolean =>
  word.split(/[=,:]/).some((part) => part.split("/").some((piece) => DEPENDENCY_FOLDERS.has(piece.replace(/^[@+]+/, "").toLowerCase())));

/**
 * Command words that are never offered "Always allow": shell keywords, programs that run another
 * command, and shell builtins that set variables, aliases or functions or change which program a
 * name runs (`printf -v PATH`, `hash -p`). Compared in lower case, because the Mac file system
 * finds `ENV` as `env`. A folder script with one of these names is refused too.
 */
const ALWAYS_ALLOW_REFUSED_COMMANDS: ReadonlySet<string> = new Set([
  "env", "export", "alias", "unalias", "time", "xargs", "exec", "eval", "command", "builtin", "nohup", "sudo", "doas", "su",
  "sh", "bash", "zsh", "fish", "dash", "ksh", "source", ".", "function", "if", "then", "else", "elif", "fi", "for", "while",
  "until", "do", "done", "case", "esac", "select", "in", "coproc", "set", "unset", "declare", "typeset", "local", "readonly",
  "trap", "nice", "ionice", "timeout", "watch", "strace", "chroot", "printf", "read", "getopts", "mapfile", "readarray",
  "hash", "enable", "fc", "let", "shopt",
  "caffeinate", "arch", "script", "perl", "ruby", "node", "php", "compgen", "man", "kill", "npx", "bunx", "pnpx", "open",
  "osascript",
  // Installers and runners that also turn up as scripts in a folder.
  "pip", "pipx", "pypy", "uvx", "conda", "mamba", "virtualenv", "tsx", "ts-node", "cross-env", "dotenv", "env-cmd", "nodemon",
  "concurrently", "npm-run-all", "run-s", "run-p", "zx", "corepack", "mise", "asdf", "direnv",
]);

/**
 * Options that load code or settings from elsewhere or run another program, named without their
 * dashes, so `-exec` and `--exec` match alike. Refused for every program, with or without a
 * value. The last three are extra: go vet runs `-vettool`, pytest deletes the `--basetemp`
 * folder, pylint runs `--init-hook` code.
 */
const REFUSED_OPTION_NAMES: readonly string[] = [
  "node-options", "script-shell", "userconfig", "globalconfig", "require", "import", "loader", "experimental-loader",
  "upload-pack", "receive-pack", "exec", "toolexec", "extcmd", "eval", "vettool", "basetemp", "init-hook",
];

/** The name of an option word without its dashes or value, in lower case with `_` read as `-`. */
const optionName = (word: string): string => word.replace(/^-+/, "").split("=")[0]!.toLowerCase().replace(/_/g, "-");

/** Whether an option word's name, or a part of it after a `.` (`--config.node-options`), starts with one of `names`. */
function optionStartsWith(word: string, names: readonly string[]): boolean {
  if (!word.startsWith("-")) return false;
  const name = optionName(word);
  const parts = [name, ...name.split(".").slice(1)];
  return parts.some((part) => names.some((option) => part.startsWith(option)));
}

/**
 * Whether a long option word shortens one of `names` (`--upload` for `--upload-pack`). git, npm,
 * make and Python's argparse accept a shortened long option, so their rules check this too.
 */
function optionShortens(word: string, names: readonly string[]): boolean {
  if (!word.startsWith("--")) return false;
  const name = optionName(word);
  return name.length > 0 && names.some((option) => option.startsWith(name));
}

/** An option word that names one of `names` in full, with a value, or shortened. */
const optionIn = (word: string, names: readonly string[]): boolean => optionStartsWith(word, names) || optionShortens(word, names);

/** A word any part of an "Always allow" command may hold: plain, sets no variable, stays in this folder, loads nothing else. */
const isAlwaysAllowWord = (word: string): boolean =>
  ALWAYS_ALLOW_WORD.test(word) && !VARIABLE_ASSIGNMENT_WORD.test(word) && !namesOutsideFolder(word) &&
  !optionStartsWith(word, REFUSED_OPTION_NAMES);

/** The last part of a path, in lower case: `/usr/bin/env` and `ENV` both give `env`. */
const commandName = (word: string): string => word.slice(word.lastIndexOf("/") + 1).toLowerCase();

/** A program name without a version at its end: `python3.12` gives `python`, `pip3` gives `pip`. */
const unversioned = (name: string): string => name.replace(/(?<=[a-z])[0-9][0-9.]*$/, "");

/** A script in this folder: a relative path, with no `..` part and not in a dependency folder. */
function isFolderScript(word: string): boolean {
  if (!word.includes("/") || word.startsWith("/") || word.startsWith("~")) return false;
  return !word.split("/").includes("..") && !namesDependencyFolder(word);
}

/** The rule for one program's arguments. `nested` is true inside `uv run` or `poetry run`. */
type CheckRule = (args: readonly string[], nested: boolean) => boolean;

const NO_VALUE_OPTIONS: ReadonlySet<string> = new Set();

/** Index of the first word that does not start with `-`, skipping the value word of `valueOptions`; -1 if none. */
function operandIndex(args: readonly string[], valueOptions: ReadonlySet<string> = NO_VALUE_OPTIONS): number {
  for (let i = 0; i < args.length; i++) {
    if (!args[i]!.startsWith("-")) return i;
    if (valueOptions.has(args[i]!)) i++;
  }
  return -1;
}

/** The subcommand (first word that is not an option) is one of `names`. */
function subcommandIn(names: readonly string[], valueOptions?: ReadonlySet<string>): CheckRule {
  const allowed = new Set(names);
  return (args) => allowed.has(args[operandIndex(args, valueOptions)] ?? "");
}

const anyArguments: CheckRule = () => true;

const PACKAGE_MANAGER_VALUE_OPTIONS: ReadonlySet<string> = new Set(["--filter", "-F", "--workspace", "-w", "--prefix", "--dir", "-C"]);
const PACKAGE_MANAGER_CHECKS = ["test", "t", "build", "lint", "typecheck", "check", "format", "fmt", "dev", "start"];

/** npm settings that load code or run a program, which npm also takes shortened (`--node-opt`). */
const PACKAGE_MANAGER_REFUSED_SETTINGS = ["node-options", "script-shell", "userconfig", "globalconfig"];

/** Flags a package manager may take in an "Always allow" command. Any other option is refused before `--`. */
const PACKAGE_MANAGER_FLAGS: ReadonlySet<string> = new Set([
  "-r", "--recursive", "-s", "--silent", "--if-present", "--parallel", "--stream", "--workspaces", "--include-workspace-root",
  "--frozen-lockfile", "--immutable", "--prefer-offline", "--offline", "--no-audit", "--no-fund", "--ignore-scripts", "--bail",
  "--no-bail",
]);

/**
 * Whether every option before `--` is a known flag, or a known option with its value (`--filter web`,
 * `--filter=web`). npm reads most settings as an option that takes the next word, so an unknown
 * option could swallow the check name and leave another subcommand in its place
 * (`npm --cache test exec ...`). Words after `--` go to the project's script.
 */
function packageManagerOptionsKnown(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const word = args[i]!;
    if (word === "--") return true;
    if (!word.startsWith("-") || PACKAGE_MANAGER_FLAGS.has(word)) continue;
    if (!PACKAGE_MANAGER_VALUE_OPTIONS.has(word.split("=")[0]!)) return false;
    if (word.includes("=")) continue;
    const value = args[i + 1];
    if (value === undefined || value.startsWith("-")) return false;
    i++;
  }
  return true;
}

/**
 * npm, pnpm, yarn, bun: a check script, `run <script>`, or a plain install. Never exec, dlx, add
 * or publish, and never a shortened setting that loads code. npm and pnpm `run` only runs scripts.
 * yarn and bun `run` also runs a program from node_modules or PATH (`bun run rm -rf src`), and an
 * option can take the next word as its value (`bun run --cwd test rm`), so for them (`scriptsOnly`
 * false) the subcommand must be the first word and `run` must be followed at once by a check name.
 * The options the package manager reads itself must be known ones: npm reads every option before
 * `--`; pnpm, yarn and bun pass options after the script name on to the script.
 */
const packageManagerRule = (manager: "npm" | "pnpm" | "yarn" | "bun"): CheckRule => (args) => {
  const scriptsOnly = manager === "npm" || manager === "pnpm";
  if (args.some((word) => optionShortens(word, PACKAGE_MANAGER_REFUSED_SETTINGS))) return false;
  const at = scriptsOnly ? operandIndex(args, PACKAGE_MANAGER_VALUE_OPTIONS) : 0;
  const subcommand = args[at] ?? "";
  const rest = args.slice(at + 1);
  /** The options before the script at `scriptAt` (every option for npm) are known ones. */
  const ownOptionsKnown = (scriptAt: number) => packageManagerOptionsKnown(manager === "npm" ? args : args.slice(0, scriptAt));
  if (PACKAGE_MANAGER_CHECKS.includes(subcommand)) return ownOptionsKnown(at);
  if (!scriptsOnly && subcommand === "run") return PACKAGE_MANAGER_CHECKS.includes(rest[0] ?? "") && ownOptionsKnown(at + 1);
  if (scriptsOnly && (subcommand === "run" || subcommand === "run-script")) {
    const scriptAt = operandIndex(rest, PACKAGE_MANAGER_VALUE_OPTIONS);
    const script = rest[scriptAt];
    return script !== undefined && !script.includes("/") && ownOptionsKnown(at + 1 + scriptAt);
  }
  if (["install", "i", "ci"].includes(subcommand)) return rest.every((word) => word.startsWith("-")) && packageManagerOptionsKnown(args);
  return false;
};

/** git: everyday read and commit commands, without options that load settings, run programs or write elsewhere. */
const GIT_REFUSED_LONG_OPTIONS = [
  "bare", "git-dir", "work-tree", "config-env", "exec-path", "ext-diff", "output", "open-files-in-pager", "upload-pack",
  "receive-pack", "exec",
];
const GIT_SUBCOMMANDS = [
  "status", "diff", "log", "show", "add", "commit", "stash", "fetch", "pull", "branch", "switch", "rev-parse", "ls-files", "blame", "grep",
];

/**
 * Forms of those git commands that throw work away, which the risk check does not flag: dropping
 * stashes, deleting, moving or forcing a branch, and a switch that discards changes or resets a branch.
 */
function isDestructiveGitForm(subcommand: string, rest: readonly string[]): boolean {
  if (subcommand === "stash") return ["drop", "clear"].includes(rest[operandIndex(rest)] ?? "");
  if (subcommand === "branch") {
    return rest.some((word) => /^-[^-]*[dDmMfC]/.test(word) || optionIn(word, ["delete", "move", "force", "copy"]));
  }
  if (subcommand === "switch") {
    return rest.some((word) => /^-[^-]*[fC]/.test(word) || optionIn(word, ["force", "discard-changes"]));
  }
  // A forced fetch or pull (`-f`, `--force`, or a `+src:dst` refspec) can move a branch off its commits.
  if (subcommand === "fetch" || subcommand === "pull") {
    return rest.some((word) => word.startsWith("+") || /^-[^-]*f/.test(word) || optionIn(word, ["force"]));
  }
  return false;
}

/** The only options git may take before its subcommand: the folder to run in, and pager or lock settings. */
const GIT_LEADING_FLAGS: ReadonlySet<string> = new Set(["--no-pager", "-P", "--no-optional-locks"]);

const gitRule: CheckRule = (args) => {
  // -c sets config, -O (also in a group such as -rO) opens a pager program. Both are case-sensitive.
  if (args.some((word) => /^-c/.test(word) || /^-[^-]*O/.test(word) || optionIn(word, GIT_REFUSED_LONG_OPTIONS))) return false;
  const at = operandIndex(args, new Set(["-C"]));
  for (let i = 0; i < at; i++) {
    if (args[i] === "-C") i++;
    else if (!GIT_LEADING_FLAGS.has(args[i]!)) return false;
  }
  const subcommand = args[at] ?? "";
  return GIT_SUBCOMMANDS.includes(subcommand) && !isDestructiveGitForm(subcommand, args.slice(at + 1));
};

/** make, without another makefile (`-f`), `--eval` (`-E`) or a variable set on the command line (`V=1`, `a.b=x`). */
const makeRule: CheckRule = (args) => args.every((word) => word.startsWith("-")
  ? !/^-[^-]*[fE]/.test(word) && !optionIn(word, ["file", "makefile", "eval"])
  : !word.includes("="));

/** cargo: a check subcommand, never `--config` or `-Z`. */
const cargoSubcommand = subcommandIn(["test", "build", "check", "clippy", "fmt"]);
const cargoRule: CheckRule = (args, nested) =>
  cargoSubcommand(args, nested) && !args.some((word) => /^-[^-]*Z/.test(word) || optionIn(word, ["config"]));

/** MSBuild switches that set properties, by name without dashes or value, in lower case. */
const DOTNET_PROPERTY_SWITCHES = ["p", "property", "rp", "restoreproperty"];
const dotnetSubcommand = subcommandIn(["test", "build", "format"]);

/**
 * dotnet: test, build or format, without an MSBuild property. A property can make a build run any
 * command (`-p:PreBuildEvent=...`, also `-P:`, `--property:`, `-rp:`), and options that dotnet
 * passes on as properties take a second one after a comma (`-c Debug,PreBuildEvent=...`), so no
 * word may hold `=`. A response file (`@x.rsp`) can hold a property too.
 */
const dotnetRule: CheckRule = (args, nested) => dotnetSubcommand(args, nested) && !args.some((word) =>
  word.includes("=") || word.startsWith("@") ||
  (word.startsWith("-") && DOTNET_PROPERTY_SWITCHES.includes(word.replace(/^-+/, "").split(":")[0]!.toLowerCase())));

/** A Python tool that reads options with argparse, which also takes them shortened (`--basete` for `--basetemp`). */
const argparseRule = (refused: readonly string[]): CheckRule => (args) => !args.some((word) => optionShortens(word, refused));

/** mvn: only lifecycle phases, so no plugin goal such as `exec:exec`. */
const MAVEN_PHASES = ["validate", "compile", "test", "package", "verify", "install", "clean"];
const mavenRule: CheckRule = (args) => args.every((word) => word.startsWith("-") || MAVEN_PHASES.includes(word));

/** python, python3: only `-m` with a test, lint or format module, whose own rule then applies. */
const PYTHON_CHECK_MODULES = ["pytest", "unittest", "mypy", "ruff", "black", "flake8", "pylint", "isort", "compileall"];
const pythonRule: CheckRule = (args, nested) => args[0] === "-m" && PYTHON_CHECK_MODULES.includes(args[1] ?? "") &&
  (CHECK_PROGRAM_RULES.get(args[1]!) ?? anyArguments)(args.slice(2), nested);

/** uv run, poetry run: a program from the table, one level deep. */
const runnerRule: CheckRule = (args, nested) =>
  !nested && args[0] === "run" && args.length > 1 && !args[1]!.startsWith("-") && isCheckSegment(args.slice(1), true);

/** rake: the test or spec task, with no options (rake runs Ruby code given with -e, -E or -p). */
const rakeRule: CheckRule = (args) => (args[0] === "test" || args[0] === "spec") && !args.some((word) => word.startsWith("-"));

/** bundle exec rspec, or bundle exec rake with the rake rule. */
const bundleRule: CheckRule = (args, nested) =>
  args[0] === "exec" && (args[1] === "rspec" || (args[1] === "rake" && rakeRule(args.slice(2), nested)));

/** Programs that may be offered "Always allow" and the rule for their arguments, by lower-case name. */
const CHECK_PROGRAM_RULES: ReadonlyMap<string, CheckRule> = new Map<string, CheckRule>([
  ["npm", packageManagerRule("npm")], ["pnpm", packageManagerRule("pnpm")],
  ["yarn", packageManagerRule("yarn")], ["bun", packageManagerRule("bun")],
  ["go", subcommandIn(["test", "build", "vet", "fmt"])],
  ["cargo", cargoRule],
  ["swift", subcommandIn(["test", "build"])],
  ["dotnet", dotnetRule],
  ["deno", subcommandIn(["test", "lint", "fmt", "check"])],
  ["flutter", subcommandIn(["test", "analyze"])],
  ["dart", subcommandIn(["test", "analyze", "format"])],
  ["mix", subcommandIn(["test", "format", "compile"])],
  ["python", pythonRule], ["python3", pythonRule],
  ["uv", runnerRule], ["poetry", runnerRule],
  ["bundle", bundleRule], ["rake", rakeRule],
  ["composer", subcommandIn(["test"])],
  ["xcrun", (args) => args[0] === "simctl" && args[1] === "list"],
  ["make", makeRule], ["mvn", mavenRule], ["git", gitRule],
  ["pytest", argparseRule(["basetemp"])], ["pylint", argparseRule(["init-hook"])],
  ...[
    "tox", "ruff", "black", "mypy", "flake8", "isort", "tsc", "eslint", "prettier", "vitest", "jest", "biome",
    "oxlint", "stylelint", "swiftlint", "swift-format", "gofmt", "golangci-lint", "rustfmt", "ktlint", "rspec", "phpunit",
    "gradle", "xcodebuild",
  ].map((name): [string, CheckRule] => [name, anyArguments]),
]);

/**
 * Whether one `&&` part of a command is a check: `cd <folder>`, a program from the table with
 * arguments its rule accepts (`bin/git` is judged as git), or a script in this folder with any
 * plain arguments. Inside `uv run` or `poetry run` (`nested`) only a program from the table counts.
 */
function isCheckSegment(words: readonly string[], nested = false): boolean {
  const [first, ...args] = words;
  if (!first || first.includes("=")) return false;
  // Nothing may reach into a dependency folder: `cd node_modules/.bin`, `npm --prefix vendor/x run y`.
  if (args.some(namesDependencyFolder)) return false;
  if (!nested && first === "cd") return args.length === 1 && !args[0]!.startsWith("-");
  const exact = commandName(first);
  const name = CHECK_PROGRAM_RULES.has(exact) ? exact : unversioned(exact);
  if (!name || ALWAYS_ALLOW_REFUSED_COMMANDS.has(exact) || ALWAYS_ALLOW_REFUSED_COMMANDS.has(name)) return false;
  // A program from the table is judged by its rule wherever it lives (`vendor/bin/phpunit`, `.venv/bin/python3.12`).
  const rule = CHECK_PROGRAM_RULES.get(name);
  if (rule) return rule(args, nested);
  return !nested && isFolderScript(first);
}

/**
 * Whether a command may be offered "Always allow in this folder". The grant is for a project's
 * checks, as exact text, so a command qualifies only when every part of it plainly is one:
 * - one line of at most 300 characters, made of parts joined by `&&`, each a list of plain words
 *   (no quotes, variables, globs, redirects, pipes, `;`, brackets or other shell syntax);
 * - no word sets a variable (`NAME=x`, `NAME:=x` and the like), names a place outside this
 *   folder (`/x`, `..`), or passes an option that loads code or runs another program (`--exec`,
 *   `--node-options`, `--upload-pack`);
 * - each part is `cd <folder>`, a program from the check table with arguments its rule accepts
 *   (`npm test`, `go test ./...`, `git status`, `make test`), or a script in this folder
 *   (`./gradlew test`, `bin/test`).
 * Programs that run other programs by design (`env`, `npx`, `node`, `caffeinate`, `pnpm exec`,
 * `bun run <any program>`, a dotnet build with `-p:PreBuildEvent=...`) are never offered. They
 * can still be allowed once.
 */
export function mayAlwaysAllow(command: string): boolean {
  if (command.length > ALWAYS_ALLOW_MAX_CHARS || /[\r\n]/.test(command)) return false;
  return command.split(/[ \t]*&&[ \t]*/).every((segment) => {
    const words = segment.split(/[ \t]+/).filter(Boolean);
    return words.length > 0 && words.every(isAlwaysAllowWord) && isCheckSegment(words);
  });
}

/**
 * The name a session grant is stored and looked up under: the prompt's `grantKey`, else its tool.
 * File edits and writes share "workspace_files", so one "allow for this chat" covers both.
 */
export function approvalGrantKey(prompt: Pick<ApprovalPrompt, "toolName" | "grantKey">): string {
  return prompt.grantKey ?? prompt.toolName;
}

/**
 * A linked workspace root pinned by canonical path and filesystem identity. A folder that is
 * replaced (renamed away and recreated, or swapped for a symlink) gets a different identity, so
 * approvals and tool calls made for the old one never apply to the new one.
 */
export interface WorkspaceIdentity {
  path: string;
  dev: string;
  ino: string;
  /** Stable key for maps: canonical path plus dev:ino. */
  key: string;
}

export class WorkspaceChangedError extends Error {}

/** Pins a workspace root: it must be a real directory (not a symlink) at its canonical path. */
export function pinWorkspaceRoot(path: string): WorkspaceIdentity {
  let info;
  try {
    info = lstatSync(path, { bigint: true });
  } catch {
    throw new WorkspaceChangedError("The linked workspace folder is no longer available. Link it again.");
  }
  if (info.isSymbolicLink()) throw new WorkspaceChangedError("The workspace folder was replaced by a link. Link it again.");
  if (!info.isDirectory()) throw new WorkspaceChangedError("The linked workspace is no longer a folder. Link it again.");
  let real: string;
  try {
    real = realpathSync(path);
  } catch {
    throw new WorkspaceChangedError("The linked workspace folder is no longer available. Link it again.");
  }
  if (real !== path) throw new WorkspaceChangedError("The workspace folder has moved. Link it again.");
  const dev = info.dev.toString();
  const ino = info.ino.toString();
  return { path, dev, ino, key: `${path}\0${dev}:${ino}` };
}

/** Re-pins the root and throws unless it is still exactly the folder that was pinned. */
export function verifyWorkspaceRoot(expected: WorkspaceIdentity): WorkspaceIdentity {
  const current = pinWorkspaceRoot(expected.path);
  if (current.key !== expected.key) {
    throw new WorkspaceChangedError("The workspace folder was replaced since it was linked. Link it again.");
  }
  return current;
}

export interface ApprovalPrompt {
  toolName: string;
  label: string;
  /** Concise summary the user approves: the complete command, or the path, size and line count. */
  detail: string;
  risk: "write" | "command" | "connection";
  /** For a `connection` approval: what the card says about it. Nothing from its launch line but the program's name. */
  connection?: ConnectionCardInfo;
  /**
   * A destructive command, or a write other chats could load as a workflow. It is always approved
   * on its own; session grants never cover it.
   */
  highRisk?: boolean;
  highRiskReason?: string;
  /** The pinned workspace this approval is for. Grants never carry over to another folder. */
  workspace?: WorkspaceIdentity;
  /** Optional display folder path for approvals outside a pinned workspace (e.g. `local_run_command`). */
  folderPath?: string;
  /** The complete proposed file content, so nothing in the change is hidden from the user. */
  fullContent?: string;
  /** Allowed once only: never covered by, or stored as, a session grant. */
  oneTime?: boolean;
  /** The decision in plain words, e.g. "Run the tests?" or "Change 3 lines in app.ts?". */
  title?: string;
  /** Why the assistant wants to do this, in its own short words. */
  purpose?: string;
  /** What `fullContent` holds: the whole new file, or a unified diff of the change. */
  contentKind?: "file" | "diff";
  /** The exact command text, for a command approval. */
  command?: string;
  /** Offer "Always allow in this folder" for this exact command. Never set for high-risk commands. */
  canAlwaysAllow?: boolean;
  /**
   * The session grant this approval belongs to. Edits and writes share "workspace_files", so one
   * "allow for this chat" covers both. See `approvalGrantKey`.
   */
  grantKey?: string;
}

/**
 * The connections of one turn: what `use_connection` and the tools of a connection in use run
 * through. The turn owns the rules (which connections are on, when a card is shown, how many
 * tools fit). Every outcome comes back as text that is safe to show the model.
 */
export interface ConnectionToolHost {
  /** `use_connection`: turns a connection on for this turn, asking the person first when needed. */
  use(args: Record<string, unknown>): Promise<ToolExecutionOutcome>;
  /** Runs a tool of a connection that is on in this turn. `toolName` is the name in the chat. */
  call(toolName: string, args: Record<string, unknown>): Promise<ToolExecutionOutcome>;
  /** The activity line for a call, or null when this is not a call the turn knows. */
  describe(call: ToolCallRecord): { label: string; detail?: string } | null;
}

export interface ToolExecutionContext {
  caps: AgentCapabilities;
  /** Active model context length, used to size web excerpts so small models never overflow. */
  contextLength?: number;
  /** Set for the main assistant's turn when connections are on. Never set for a subagent. */
  connections?: ConnectionToolHost;
  imageRuntime?: IImageRuntime;
  browserPreview?: IBrowserPreviewController;
  deviceBridge?: IDeviceBridgeController;
  signal: AbortSignal;
  generatedImages: GeneratedImage[];
  /**
   * Asks the user before a write or command runs. Without it those tools are denied.
   */
  requestApproval?: (prompt: ApprovalPrompt) => Promise<ApprovalDecision>;
  /**
   * Live, verified workspace for this conversation, re-read from storage on every call. Throws
   * when the folder was unlinked, relinked, moved or replaced. Without it, tools pin
   * `caps.workspacePath` themselves.
   */
  resolveWorkspace?: () => WorkspaceIdentity;
  /** Live web-access setting. Strict offline mode can switch on mid-run; `caps` is a turn-start snapshot. */
  isWebAccessEnabled?: () => boolean;
  /** The server's offline-policy revision, bumped on every web-access toggle. Sent with every preview call. */
  webPolicyRevision?: () => number;
  /**
   * Registers one web read (search or fetch). Its signal aborts the moment web access is switched
   * off. Call `done` when the read finishes.
   */
  beginWebRead?: () => { signal: AbortSignal; done: () => void };
  /** Runs work that needs the inference slot (image generation) through the shared runtime queue. */
  runExclusive?: <T>(run: () => Promise<T>) => Promise<T>;
  /**
   * The folders other chats and other apps load workflows from, looked up as each write or
   * command is checked: `workflowScanRoots`. The check waits for the answer, so it must come
   * within a time limit. Without it, only a file's name marks a write as a workflow.
   */
  workflowScanRoots?: () => readonly string[] | Promise<readonly string[]>;
  /**
   * Where paths really lead, looked up with a time limit so an approval check never waits on a
   * drive that stopped answering: `FoundWorkflowStore.realPaths`. A path left out got no answer.
   * Without it a check looks each path up itself and waits for the disk.
   */
  workflowRealPaths?: (targets: readonly string[]) => RealPaths | Promise<RealPaths>;
  /** When set, only these tools may run (enforced at dispatch, not just in the schema). */
  allowedTools?: ReadonlySet<string>;
  /** Latest preview snapshot, used to resolve element refs. */
  previewState?: { last?: BrowserPreviewSnapshot };
  onPreviewUpdated?: (snapshot: BrowserPreviewSnapshot) => void;
  onImageStatus?: (status: {
    stage: "preparing_engine" | "downloading_model" | "generating";
    modelName: string;
    progress?: number;
    detail: string;
  }) => void;
  onImageGenerated?: (image: GeneratedImage) => void;
  /** Durable store for pre-edit file snapshots so undo survives restarts. */
  snapshotStore?: FileSnapshotStore;
  /** Returns the latest HTML code block written in this turn or conversation, if any. */
  getLatestHtmlArtifact?: () => string | null;
  /** Personal memory store. Writes go to storage at once; the running chat keeps its frozen snapshot. */
  memory?: MemoryToolStore;
  /** Live memory setting. Checked when `remember` runs and again right before it writes. */
  isMemoryEnabled?: () => boolean;
  /**
   * True when past-chat search needs the user's one-time approval first: the conversation has
   * untrusted context (linked folder/instructions, attachments, or fetched web/browser content).
   */
  pastChatsRequireApproval?: () => boolean;
  /**
   * True when outbound web requests (`web_fetch`, `web_search`) need the user's one-time approval
   * first (defaults to `pastChatsRequireApproval`, plus any conversation that has read past chats).
   */
  webEgressRequiresApproval?: () => boolean;
  /** Records that untrusted external web or browser content entered this conversation. */
  onUntrustedContentLoaded?: () => void;
  /** Records that cross-chat history was searched or read into this conversation. */
  onPastChatsAccessed?: () => void;
  onMemoryUpdated?: (event: { action: "add" | "patch" | "remove"; entry: MemoryEntry; previousContent?: string }) => void;
  /** Searches other conversations (the current one is excluded by the caller). */
  searchPastChats?: (query: string, limit: number) => MessageSearchHit[];
  /** Messages around one search hit. */
  readPastChat?: (conversationId: string, messageId: string) => MessageWindow | undefined;
  /** Saved workflow lookup by name (case-insensitive). */
  findWorkflow?: (name: string) => SavedWorkflow | undefined;
  listWorkflowNames?: () => string[];
  /** Every saved workflow, for load_workflow searches beyond the inline index. */
  listWorkflows?: () => SavedWorkflow[];
  /**
   * The name of the saved workflow whose whole text is already in this turn's prompt. Leave it unset
   * when nothing is attached or the text there was cut. load_workflow then answers with a short note
   * instead of sending the same steps a second time.
   */
  attachedSavedWorkflow?: string;
  /** The turn's active checklist, kept by the caller so it survives compaction. */
  planState?: { steps: PlanStep[] };
  onPlanUpdated?: (steps: PlanStep[]) => void;
  /** Shows a multiple-choice question and resolves with the user's answer. Rejects when stopped. */
  askUser?: (question: { question: string; options: ClarifyOption[]; allowCustom: boolean }) => Promise<string>;
  /** Keeps long results so the model can read them by line with `read_output`. */
  outputStore?: OutputStore;
  /** The conversation the store keys its outputs by. Spilling needs both this and `outputStore`. */
  conversationId?: string;
  /** Called after every successful write or edit. */
  onFileChanged?: (change: RunFileChange) => void;
  /** Called after every command that started, with how it really ended. */
  onCommandFinished?: (check: RunCheck) => void;
  /** Called about every 15 seconds while a command runs. `tail` is redacted. */
  onCommandProgress?: (progress: { elapsedMs: number; tail?: string }) => void;
  /** False means `remember` saves at once without a card (the memory chip offers Undo). */
  memoryWritesNeedApproval?: () => boolean;
  /** Override home directory for local computer tools (defaults to `os.homedir()`). */
  homeDir?: string;
  /** True when reading local files outside a linked folder needs one-time approval (external untrusted context in chat). */
  localReadRequiresApproval?: () => boolean;
  /** Records that local files or command output were read into this conversation. */
  onLocalFileRead?: () => void;
  /** Recent chats linked to the same folder, newest first, for `search_past_chats` with no query. */
  listRecentChatsHere?: (limit: number) => Array<{ conversationId: string; title: string; updatedAt: number; preview: string }>;
}

export interface MemoryToolStore {
  list(): MemoryEntry[];
  add(category: MemoryCategory, content: string): MemoryEntry;
  /** With `expectedUpdatedAt`, refuses (throws) when the entry was edited since that revision. */
  update(id: string, content: string, expectedUpdatedAt?: number): { entry: MemoryEntry; previousContent: string } | undefined;
  remove(id: string, expectedUpdatedAt?: number): MemoryEntry | undefined;
}

/**
 * Saved workflows matching a free-text query, best first: every query word found in the name
 * counts double, in the description once. Workflows matching no word are left out.
 */
export function matchWorkflows(workflows: readonly SavedWorkflow[], query: string): SavedWorkflow[] {
  const terms = query.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu)?.slice(0, 12) ?? [];
  if (!terms.length) return [];
  return workflows
    .map((workflow, index) => {
      const name = workflow.name.toLowerCase();
      const description = workflow.description.toLowerCase();
      const score = terms.reduce((sum, term) => sum + (name.includes(term) ? 2 : 0) + (description.includes(term) ? 1 : 0), 0);
      return { workflow, index, score };
    })
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map((item) => item.workflow);
}

export const MAX_PLAN_STEPS = 12;
const MAX_PLAN_LABEL_CHARS = 160;
const MAX_CLARIFY_OPTIONS = 5;

/** Validates update_plan steps. Ids are stable positions ("1", "2", ...). */
export function normalizePlanSteps(raw: unknown): PlanStep[] {
  if (!Array.isArray(raw)) throw new ToolArgumentError("steps must be an array.");
  if (raw.length > MAX_PLAN_STEPS) throw new ToolArgumentError(`A plan can have at most ${MAX_PLAN_STEPS} steps.`);
  const statuses = new Set(["pending", "in_progress", "done", "skipped"]);
  return raw.map((step, index) => {
    const value = typeof step === "string" ? { label: step, status: "pending" } : step as Record<string, unknown> | null;
    const label = typeof value?.label === "string" ? value.label.replace(/\s+/g, " ").trim().slice(0, MAX_PLAN_LABEL_CHARS) : "";
    if (!label) throw new ToolArgumentError(`Step ${index + 1} needs a label.`);
    const status = typeof value?.status === "string" && statuses.has(value.status) ? value.status as PlanStep["status"] : "pending";
    return { id: String(index + 1), label, status };
  });
}

/** Validates ask_user options: 2-5 distinct labels. */
export function normalizeClarifyOptions(raw: unknown): ClarifyOption[] {
  if (!Array.isArray(raw)) throw new ToolArgumentError("options must be an array of 2 to 5 choices.");
  const seen = new Set<string>();
  const options: ClarifyOption[] = [];
  for (const item of raw) {
    const value = typeof item === "string" ? { label: item } : item as Record<string, unknown> | null;
    const label = typeof value?.label === "string" ? value.label.replace(/\s+/g, " ").trim().slice(0, 120).trim() : "";
    if (!label || seen.has(label.toLowerCase())) continue;
    seen.add(label.toLowerCase());
    const description = typeof value?.description === "string" ? value.description.replace(/\s+/g, " ").trim().slice(0, 240).trim() : "";
    options.push(description ? { label, description } : { label });
  }
  if (options.length < 2 || options.length > MAX_CLARIFY_OPTIONS) throw new ToolArgumentError("ask_user needs 2 to 5 distinct options.");
  return options;
}

export interface ToolExecutionOutcome {
  ok: boolean;
  summary: string;
  content: string;
  denied?: boolean;
  /** Web sources surfaced or read by `web_search` / `web_fetch` for the chat Sources row. */
  sources?: WebSource[];
  /** Number of pages whose body was read during `web_search` enrichment. */
  pagesRead?: number;
}

export const MAX_TOOL_RESULT_BYTES = 16 * 1024;

/** The first `chars` characters, never ending in the first half of a surrogate pair. */
function headChars(text: string, chars: number): string {
  let end = Math.max(0, Math.min(text.length, chars));
  const code = text.charCodeAt(end - 1);
  if (end > 0 && code >= 0xd800 && code <= 0xdbff) end -= 1;
  return text.slice(0, end);
}

/** The last `chars` characters, never starting in the second half of a surrogate pair. */
function tailChars(text: string, chars: number): string {
  let start = Math.max(0, text.length - Math.max(0, chars));
  const code = text.charCodeAt(start);
  if (start < text.length && code >= 0xdc00 && code <= 0xdfff) start += 1;
  return text.slice(start);
}

/**
 * Caps a tool result so one oversized output can never crowd the request out of context. The
 * start and the end are kept, since errors and totals often sit at the end. Content is already
 * redacted, so the cut can only shorten it.
 */
export function capToolResult(content: string, maxBytes = MAX_TOOL_RESULT_BYTES): string {
  const bytes = Buffer.byteLength(content, "utf8");
  if (bytes <= maxBytes) return content;
  const note = `Tool output was ${bytes} bytes. Only its start and end are shown. Ask for a narrower result if you need the middle.`;
  let keep = Math.max(0, maxBytes - 300);
  for (let attempt = 0; attempt < 12; attempt++) {
    const headSize = Math.ceil(keep * 0.6);
    const out = JSON.stringify({
      truncated: true, originalBytes: bytes, note, head: headChars(content, headSize), tail: tailChars(content, keep - headSize),
    });
    if (Buffer.byteLength(out, "utf8") <= maxBytes) return out;
    keep = Math.floor(keep * 0.7);
  }
  const bare = JSON.stringify({ truncated: true, originalBytes: bytes, head: "", tail: "" });
  return Buffer.byteLength(bare, "utf8") <= maxBytes ? bare : JSON.stringify({ truncated: true });
}

const MAX_COMMAND_CHARS = 8_000;
/** Matches the workspace file limit in routes/workspace.ts. */
const MAX_WORKSPACE_WRITE_BYTES = 512 * 1024;

/** Command timeout the model gets unless it asks for another, and the longest it may ask for. */
const TOOL_COMMAND_DEFAULT_TIMEOUT_S = 120;
const TOOL_COMMAND_MAX_TIMEOUT_S = 600;
/** Characters of command output shown from the start and from the end. */
const COMMAND_RESULT_HEAD_CHARS = 1_500;
const COMMAND_RESULT_TAIL_CHARS = 3_000;
/** Characters of output kept with a finished check. */
const RUN_CHECK_TAIL_CHARS = 1_500;
/** Results longer than this go to the output store when one is available. */
export const SPILL_THRESHOLD_BYTES = 6 * 1024;
/** Numbered bytes a whole-file read may use. It stays under the 16 KB tool result cap. */
const WHOLE_FILE_READ_BYTES = 14 * 1024;
/** The session grant shared by file edits and writes. */
export const WORKSPACE_FILES_GRANT = "workspace_files";
/** Recent chats listed by search_past_chats with no query. */
const RECENT_CHATS_LIMIT = 8;

/** True when `child` is `parent` or inside it. Both must be absolute. */
function isInsideFolder(parent: string, child: string): boolean {
  const rel = nodePath.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !nodePath.isAbsolute(rel));
}

/**
 * True when the PATH cannot pick up a program from the linked folder: every entry is absolute
 * (an empty entry means the current folder) and none of them is inside the folder.
 */
function pathEntriesStayOutside(root: string): boolean {
  const entries = (process.env.PATH ?? "").split(nodePath.delimiter);
  return entries.every((entry) => {
    if (!entry || !nodePath.isAbsolute(entry)) return false;
    if (isInsideFolder(root, nodePath.resolve(entry))) return false;
    try {
      return !isInsideFolder(root, realpathSync(entry));
    } catch {
      return true;
    }
  });
}

/**
 * True when every path a plain reader command names is safe to read without asking. Each part of
 * the path is checked without following links: no symlink anywhere along the way, no file with
 * another hard link (it may be a file from outside the folder), and nothing but plain files and
 * folders. A path that does not exist is fine: the command only fails.
 */
function readerPathsStayInside(root: string, command: string): boolean {
  for (const arg of autoAllowedPathArguments(command)) {
    let current = root;
    for (const part of arg.split("/")) {
      if (!part || part === ".") continue;
      current = nodePath.join(current, part);
      let info;
      try {
        info = lstatSync(current);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "ENOTDIR") break;
        return false;
      }
      if (info.isSymbolicLink()) return false;
      if (info.isDirectory()) continue;
      if (!info.isFile() || info.nlink > 1) return false;
    }
  }
  return true;
}

/** Most folders alwaysAllowPathsStayInside walks one part of a command from. */
const ALWAYS_ALLOW_MAX_PATH_STARTS = 32;

/**
 * The texts in one command word that may name a path, for alwaysAllowPathsStayInside: a plain
 * word, the value of `--name=value`, and for a short option every text after one of its letters
 * (`-Clinked`, `-kC./linked`, `-Dx=y`). Each is also split on `=`, `,` and `:`, and each piece is
 * taken with and without a leading `@` or `+`. A plain option word (`-v`, `--watch`) gives nothing.
 */
function alwaysAllowPathCandidates(word: string, windowsPaths = false): string[] {
  const values: string[] = [];
  if (word.startsWith("--")) {
    const at = word.indexOf("=");
    if (at !== -1) values.push(word.slice(at + 1));
  } else if (word.startsWith("-")) {
    const letters = /^-[A-Za-z]*/.exec(word)![0].length;
    for (let i = 2; i <= letters && i < word.length; i++) values.push(word.slice(i));
  } else {
    values.push(word);
  }
  const candidates = new Set<string>();
  for (const value of values) {
    // Do not turn a Windows drive path into a second path on the current drive.
    const pieces = value.split(windowsPaths ? /[=,]|:(?![\\/])/ : /[=,:]/);
    for (const piece of [value, ...pieces]) {
      candidates.add(piece);
      candidates.add(piece.replace(/^[@+]+/, ""));
    }
  }
  candidates.delete("");
  return [...candidates];
}

/**
 * Walks a relative path from `from`, following links. Gives where it ends, or null when a link
 * leads outside `rootReal`, a link is dangling, or the file system gives an unexpected error.
 * A part that does not exist ends the walk, and the rest of the path is joined on as written.
 * An absolute path or a `..` part is refused (mayAlwaysAllow refuses those already).
 */
function walkInsideFolder(rootReal: string, from: string, path: string): string | null {
  if (path.startsWith("/")) return null;
  const parts = path.split("/");
  if (parts.includes("..")) return null;
  let current = from;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    if (!part || part === ".") continue;
    const next = nodePath.join(current, part);
    let info;
    try {
      info = lstatSync(next);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") return nodePath.join(next, ...parts.slice(i + 1));
      return null;
    }
    if (!info.isSymbolicLink()) {
      current = next;
      continue;
    }
    let real: string;
    try {
      real = realpathSync(next);
    } catch {
      return null;
    }
    if (!isInsideFolder(rootReal, real)) return null;
    current = real;
  }
  return current;
}

/**
 * Whether every path an "Always allow" command names stays in this folder when links are
 * followed. mayAlwaysAllow reads only the text, so `cd linked && git add x`, `make -C linked test`
 * or `./linked/bin/test` would run in another folder when `linked` links there. The `&&` parts
 * are walked in order from the folder the command is in at that point (`cd X` moves it to X).
 * Every word that may hold a path is checked, command words too: each link along it must lead
 * inside the folder. A missing part is fine. A dangling link or an unexpected error refuses.
 * `-C dir` moves the folder within one part, also one after another (`make -C packages -C linked`),
 * so each existing folder a word names is also a start for the words after it in that part.
 */
function alwaysAllowPathsStayInside(root: string, command: string): boolean {
  let rootReal: string;
  try {
    rootReal = realpathSync(root);
  } catch {
    return false;
  }
  const isFolder = (path: string): boolean => {
    try {
      return lstatSync(path).isDirectory();
    } catch {
      return false;
    }
  };
  let current = rootReal;
  for (const segment of command.split(/[ \t]*&&[ \t]*/)) {
    const words = segment.split(/[ \t]+/).filter(Boolean);
    const starts = new Set([current]);
    for (const word of words) {
      const ends: string[] = [];
      for (const candidate of alwaysAllowPathCandidates(word)) {
        for (const start of starts) {
          const end = walkInsideFolder(rootReal, start, candidate);
          if (end === null) return false;
          ends.push(end);
        }
      }
      for (const end of ends) if (isFolder(end)) starts.add(end);
      // Bounded, and refused past the bound.
      if (starts.size > ALWAYS_ALLOW_MAX_PATH_STARTS) return false;
    }
    if (words[0] === "cd" && words.length === 2) {
      const moved = walkInsideFolder(rootReal, current, words[1]!);
      if (moved === null) return false;
      current = moved;
    }
  }
  return true;
}

/** A model-written purpose as one short plain line, redacted. */
function cleanPurpose(raw: string, maxChars = 160): string {
  const line = raw.replace(/[\x00-\x1f\x7f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim();
  return truncateRedacted(redactSecrets(line).text, maxChars).text;
}

/** The approval title for a command: the purpose as a question, or a plain default. */
function commandTitle(purpose: string): string {
  if (!purpose) return "Run a command?";
  const stem = purpose.replace(/[.?!:;,\s]+$/, "");
  return stem ? `${stem}?` : "Run a command?";
}

/** The start and the end of a long text, each cut at a line break where one is close. */
function headAndTail(text: string, headSize: number, tailSize: number): { head: string; tail: string; omitted: number } {
  if (text.length <= headSize + tailSize) return { head: text, tail: "", omitted: 0 };
  let head = headChars(text, headSize);
  const headBreak = head.lastIndexOf("\n");
  if (headBreak >= headSize * 0.6) head = head.slice(0, headBreak + 1);
  let tail = tailChars(text, tailSize);
  const tailBreak = tail.indexOf("\n");
  if (tailBreak !== -1 && tailBreak <= tailSize * 0.4) tail = tail.slice(tailBreak + 1);
  return { head, tail, omitted: text.length - head.length - tail.length };
}

/* ------------------------------------------------------------------------ */
/* Line-preserving redaction                                                */
/* ------------------------------------------------------------------------ */

const PEM_HEADER_LINE = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----/;

/** True when the line holds "-----END " with "PRIVATE KEY-----" close after it, from `from` on. */
function hasPemEnd(line: string, from = 0): boolean {
  let at = line.indexOf("-----END ", from);
  while (at !== -1) {
    const close = line.indexOf("PRIVATE KEY-----", at);
    if (close !== -1 && close - at <= 60) return true;
    at = line.indexOf("-----END ", at + 9);
  }
  return false;
}

export interface RedactedLines {
  /** One entry per line of the text (a final newline does not start a line). A trailing CR is kept. */
  lines: string[];
  /** True for each line that redaction changed. */
  changed: boolean[];
  redactedCount: number;
}

/**
 * Redacts secrets without changing the number of lines, so line numbers in reads, search hits and
 * edits stay true. Each line of a private key block becomes its own marker (an unterminated block
 * runs to the end, like `redactSecrets`). The rest of the text is redacted whole; if that still
 * changes the line count, each line is redacted on its own.
 */
export function redactLines(text: string): RedactedLines {
  const raw = splitLines(text);
  const prepared = raw.slice();
  let keyBlocks = 0;
  for (let i = 0; i < prepared.length; i++) {
    const header = PEM_HEADER_LINE.exec(prepared[i]!);
    if (!header) continue;
    keyBlocks++;
    let end = i;
    if (!hasPemEnd(prepared[i]!, header.index + header[0].length)) {
      end = i + 1;
      while (end < prepared.length && !hasPemEnd(prepared[end]!)) end++;
      end = Math.min(end, prepared.length - 1);
    }
    for (let k = i; k <= end; k++) prepared[k] = "[REDACTED:private_key]";
    i = end;
  }
  // keepLineBreaks keeps one output line per input line, so a secret over several lines (a
  // wrapped base64 key) is redacted whole instead of line by line.
  const whole = redactSecrets(prepared.join("\n"), { keepLineBreaks: true });
  let lines = whole.text.split("\n");
  let count = whole.redactedCount;
  if (lines.length !== prepared.length) {
    count = 0;
    lines = prepared.map((line) => {
      const result = redactSecrets(line);
      count += result.redactedCount;
      return result.text;
    });
  }
  return { lines, changed: lines.map((line, i) => line !== raw[i]), redactedCount: keyBlocks + count };
}

/** A line as the model sees it: no trailing CR. */
function displayLine(line: string): string {
  return line.endsWith("\r") ? line.slice(0, -1) : line;
}

/** Text with secrets hidden line by line, for diffs shown in approvals. */
function redactForDiff(text: string): string {
  const { lines } = redactLines(text);
  return lines.length ? `${lines.join("\n")}${text.endsWith("\n") ? "\n" : ""}` : "";
}

/** Lines removed and added between two texts, counted outside their common start and end. */
function changedLineCount(before: string, after: string): number {
  const a = splitLines(before);
  const b = splitLines(after);
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < a.length - prefix && suffix < b.length - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++;
  return Math.max(1, a.length - prefix - suffix, b.length - prefix - suffix);
}

/** The first and last changed line (0-based) in `after`, or null when nothing changed. */
function changedRegion(before: string, after: string): { first: number; last: number } | null {
  if (before === after) return null;
  const a = splitLines(before);
  const b = splitLines(after);
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < a.length - prefix && suffix < b.length - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++;
  return { first: prefix, last: Math.max(prefix, b.length - suffix - 1) };
}

function linesWord(count: number): string {
  return `${count} line${count === 1 ? "" : "s"}`;
}

/* ------------------------------------------------------------------------ */
/* Find and replace for workspace_edit_file                                 */
/* ------------------------------------------------------------------------ */

/** Matches `  12| ` style prefixes copied from a ranged read. */
const LINE_NUMBER_PREFIX = /^\s*\d+\| ?/;
/** The exact prefix a read writes: the number, a pipe, then a space (or nothing on a blank line). */
const READ_LINE_PREFIX = /^\s*\d+\|(?: |$)/;

/** Removes line-number prefixes, only when every line carries one. A final newline may follow the last line. */
function stripLineNumbers(text: string): string | null {
  const lines = text.split("\n");
  const numbered = lines.length > 1 && lines.at(-1) === "" ? lines.slice(0, -1) : lines;
  if (!numbered.every((line) => LINE_NUMBER_PREFIX.test(line))) return null;
  return lines.map((line) => line.replace(LINE_NUMBER_PREFIX, "")).join("\n");
}

function leadingSpace(line: string): string {
  return /^[ \t]*/.exec(line)![0];
}

/**
 * True when a replacement repeats the find's read numbers, with or without the space after the pipe:
 * every line with text has a number, no further in than the find's, rising, starting on one of the find's own.
 * False when a line the find names starts with digits and a pipe in the file: there "1|Alice" is the text.
 */
function repeatsReadNumbers(findInput: string, strippedFind: string, replaceInput: string): boolean {
  if (strippedFind.split("\n").some((line) => LINE_NUMBER_PREFIX.test(line))) return false;
  const first = Number(/\d+/.exec(findInput)?.[0]);
  const pad = Math.max(...findInput.split("\n").map((line) => leadingSpace(line).length));
  const last = first + findInput.split("\n").filter((line) => line).length - 1;
  const lines = replaceInput.split("\n").filter((line) => line.trim());
  let previous = first - 1;
  return lines.length > 0 && lines.every((line, i) => {
    // A read pads its numbers with spaces, never a tab.
    const m = /^( *)(\d+)\|/.exec(line);
    if (m === null || m[1]!.length > pad) return false;
    const number = Number(m[2]);
    if (number <= previous || (i === 0 && number > last)) return false;
    previous = number;
    return true;
  });
}

interface EditPlan {
  content: string;
  /** 1-based line of each match in the original file. */
  matchLines: number[];
}

/**
 * Plans a find-and-replace on a file as the model saw it (secrets hidden, no CR at line ends).
 * Matching runs on that view: exact first, then with line-number prefixes removed, then line by
 * line ignoring indentation and trailing spaces. A match may not touch a line with a hidden secret.
 * The change is made on the real file, keeping its line endings and its final newline (or lack).
 */
function planEdit(raw: string, findInput: string, replaceInput: string, replaceAll: boolean): EditPlan {
  const redacted = redactLines(raw);
  const view = redacted.lines.map(displayLine);
  const rawLines = splitLines(raw);
  const endsWithNewline = raw.endsWith("\n");
  const n = rawLines.length;
  // Each line's start in the raw file and in the joined view.
  const rawStart: number[] = [];
  const viewStart: number[] = [];
  let rawAt = 0;
  let viewAt = 0;
  for (let i = 0; i < n; i++) {
    rawStart.push(rawAt);
    viewStart.push(viewAt);
    rawAt += rawLines[i]!.length + (i < n - 1 || endsWithNewline ? 1 : 0);
    viewAt += view[i]!.length + 1;
  }
  rawStart.push(raw.length);
  const viewText = view.join("\n") + (n && endsWithNewline ? "\n" : "");
  viewStart.push(viewText.length);
  const hasEol = (line: number) => line < n - 1 || (line === n - 1 && endsWithNewline);
  const crlf = rawLines.filter((line, i) => hasEol(i) && line.endsWith("\r")).length;
  const lf = rawLines.filter((line, i) => hasEol(i) && !line.endsWith("\r")).length;
  const fileEol = crlf > lf ? "\r\n" : "\n";
  /** The line ending new lines get: the one on the line where the change starts, else the file's usual one. */
  const newlineFor = (line: number) => (hasEol(line) ? (rawLines[line]!.endsWith("\r") ? "\r\n" : "\n") : fileEol);

  /** The line holding a view position. */
  const lineOf = (pos: number): number => {
    let lo = 0;
    let hi = n;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (viewStart[mid]! <= pos) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  };
  /** A raw offset for a view position on a line without hidden secrets (same text there). */
  const rawOffset = (pos: number): number => {
    const line = lineOf(pos);
    return rawStart[line]! + (pos - viewStart[line]!);
  };
  const touchesSecret = (fromLine: number, toLine: number): boolean => {
    for (let line = fromLine; line <= Math.min(toLine, n - 1); line++) if (redacted.changed[line]) return true;
    return false;
  };
  const withEol = (text: string, line: number) => text.split("\n").join(newlineFor(line));

  type Match = { start: number; end: number; firstLine: number; lastLine: number; replacement: string };
  const exactMatches = (find: string, replace: string): Match[] => {
    // An empty find would match at the same place forever.
    if (!find) return [];
    const found: Match[] = [];
    let from = 0;
    for (;;) {
      const at = viewText.indexOf(find, from);
      if (at === -1) break;
      const firstLine = lineOf(at);
      found.push({ start: at, end: at + find.length, firstLine, lastLine: lineOf(at + find.length - 1), replacement: replace });
      from = at + find.length;
    }
    return found;
  };
  const looseMatches = (find: string, replace: string, blankTail = false): Match[] => {
    const findLines = find.split("\n");
    let replaceText = replace;
    if (!blankTail && findLines.length > 1 && findLines.at(-1) === "") {
      findLines.pop();
      if (replaceText.endsWith("\n")) replaceText = replaceText.slice(0, -1);
    }
    if (!findLines.some((line) => line.trim())) return [];
    const wanted = findLines.map((line) => line.trim());
    const found: Match[] = [];
    for (let i = 0; i + wanted.length <= n; i++) {
      if (!wanted.every((line, j) => view[i + j]!.trim() === line)) continue;
      const last = i + wanted.length - 1;
      // Indent the replacement like the file when the copied text was indented differently.
      // A blank first line has no indentation of its own, so read it from the first line with text.
      const lead = findLines.findIndex((line) => line.trim());
      const fileIndent = leadingSpace(view[i + lead]!);
      const findIndent = leadingSpace(findLines[lead]!);
      const replacement = fileIndent === findIndent
        ? replaceText
        : replaceText.split("\n").map((line) => (line.trim() && line.startsWith(findIndent) ? fileIndent + line.slice(findIndent.length) : line)).join("\n");
      found.push({ start: viewStart[i]!, end: viewStart[last]! + view[last]!.length, firstLine: i, lastLine: last, replacement });
      // A match that ends on a numbered blank line can share that line with the next place, so look again from it.
      i = blankTail ? last - 1 : last;
    }
    return found;
  };

  let matches = exactMatches(findInput, replaceInput);
  const strippedFind = matches.length ? null : stripLineNumbers(findInput);
  if (!matches.length && strippedFind !== null && !strippedFind.trim()) {
    throw new Error("The find text is only line numbers on blank lines. Copy a nearby line with text too, so the place is clear.");
  }
  if (!matches.length && strippedFind !== null) {
    // The find only matches without its line numbers, so a number on any replacement line was
    // copied from a read too. Each line loses its own; a line without one is kept as it is.
    // A read writes "N| text", so when the find has that shape a typed line such as "1|2) echo" is not a number.
    // Unless the replacement repeats the find's own numbers without the space: then "2|B" is line 2 again.
    const readShaped = findInput.split("\n").every((line) => !line || READ_LINE_PREFIX.test(line));
    const prefix = readShaped && !repeatsReadNumbers(findInput, strippedFind, replaceInput) ? READ_LINE_PREFIX : LINE_NUMBER_PREFIX;
    let strippedReplace = replaceInput.split("\n").map((line) => line.replace(prefix, "")).join("\n");
    // A numbered find is whole lines. One that ends in a newline takes the line break with it, so put it back.
    // Test the text as sent: a numbered blank last line strips to nothing and leaves a newline that only looks final.
    if (findInput.endsWith("\n") && replaceInput && !replaceInput.endsWith("\n")) strippedReplace += "\n";
    // A find that ends on a numbered blank line names that line too: it must be blank in the file, and it goes with the match.
    const blankTail = strippedFind.endsWith("\n") && !findInput.endsWith("\n");
    const exact = exactMatches(strippedFind, strippedReplace);
    matches = exact;
    if (blankTail) {
      matches = matches.flatMap((match) => {
        const tail = lineOf(match.end);
        return tail < n && !view[tail]!.trim() ? [{ ...match, end: viewStart[tail]! + view[tail]!.length, lastLine: tail }] : [];
      });
    }
    // The same for a numbered blank first line: the match starts on a blank line, not at the end of a line with text.
    if (strippedFind.startsWith("\n")) {
      matches = matches.flatMap((match) => (view[match.firstLine]!.trim() ? [] : [{ ...match, start: viewStart[match.firstLine]! }]));
    }
    // The line the find numbers, for telling the place it means from another place that holds the same text.
    const numbered = Number(/\d+/.exec(findInput)?.[0]);
    // A final newline on the find cannot match a last line that has none, or a line whose trailing spaces the copy lost.
    // So when the one exact place is not the line the find numbers, count the places that match line by line as well.
    if (matches.length === 1 && !replaceAll && findInput.endsWith("\n") && matches[0]!.firstLine + 1 !== numbered) {
      const only = matches[0]!.firstLine;
      matches = [...matches, ...looseMatches(strippedFind, strippedReplace).filter((match) => match.firstLine !== only)].sort((a, b) => a.start - b.start);
    }
    if (!matches.length) matches = looseMatches(strippedFind, strippedReplace, blankTail);
    // Several places hold the text and the blank line left one that is not the line the find numbers: report them all, as before.
    if (exact.length > 1 && matches.length === 1 && !replaceAll && matches[0]!.firstLine + 1 !== numbered) matches = exact;
    // Two places can share the blank line between them. When both replacements put text on that line, keep the two on separate lines.
    if (blankTail) {
      matches = matches.map((match, k) => {
        const before = matches[k - 1];
        const joins = before !== undefined && match.firstLine === before.lastLine && before.replacement.split("\n").at(-1) !== "" && match.replacement.split("\n")[0] !== "";
        return joins ? { ...match, replacement: "\n" + match.replacement } : match;
      });
    }
  }
  if (!matches.length) matches = looseMatches(findInput, replaceInput);
  if (!matches.length) {
    throw new Error("The find text was not found in the file. Read the file again and copy the lines exactly, or use fewer lines.");
  }
  const matchLines = matches.map((match) => match.firstLine + 1);
  if (matches.length > 1 && !replaceAll) {
    const shown = matchLines.slice(0, 10).join(", ");
    throw new Error(
      `The find text matches ${matches.length} places (lines ${shown}${matches.length > 10 ? ", ..." : ""}). Add nearby lines to make it unique, or set replaceAll to change every one.`,
    );
  }
  if (matches.some((match) => touchesSecret(match.firstLine, match.lastLine))) {
    throw new Error("That text touches a line with a hidden secret. Edit around that line and leave it unchanged, or ask the user to change it.");
  }
  let out = "";
  let cursor = 0;
  for (const match of matches) {
    const start = rawOffset(match.start);
    const end = match.end >= viewText.length ? raw.length : rawOffset(match.end);
    out += raw.slice(cursor, start) + withEol(match.replacement, match.firstLine);
    cursor = end;
  }
  out += raw.slice(cursor);
  return { content: out, matchLines };
}

/* ------------------------------------------------------------------------ */
/* workspace_search                                                         */
/* ------------------------------------------------------------------------ */

const SEARCH_BUDGET_MS = 4_000;
const SEARCH_LINE_CHARS = 200;
const MAX_SEARCH_QUERY_CHARS = 300;

class SearchTooSlowError extends Error {}

interface TextMatcher {
  /** True when the text may hold a match (checked on the raw file before redacting it). */
  test(text: string): boolean;
  /** Indexes of the lines that match. */
  lines(lines: readonly string[]): number[];
}

/**
 * Literal search by default. Case-insensitive unless the query has a capital letter. A regular
 * expression runs in a separate context with a time limit, so a pattern that backtracks forever
 * stops the search instead of the server.
 */
function buildMatcher(query: string, regex: boolean, deadline: number): TextMatcher {
  // In a pattern, the capital in an escape such as \S, \W, \D, \B or \x2F is not a capital the person typed.
  const typed = regex
    ? query.replace(/\\(?:x[\da-fA-F]{2}|u[\da-fA-F]{4}|c[a-zA-Z]|[pP]\{[^}]*\}|[\s\S])/g, "")
    : query;
  const insensitive = !/\p{Lu}/u.test(typed);
  if (!regex) {
    const needle = insensitive ? query.toLowerCase() : query;
    const has = (text: string) => (insensitive ? text.toLowerCase() : text).includes(needle);
    return {
      test: has,
      lines: (lines) => lines.flatMap((line, index) => (has(line) ? [index] : [])),
    };
  }
  const flags = `m${insensitive ? "i" : ""}`;
  try {
    new RegExp(query, flags);
  } catch (error) {
    throw new Error(`The pattern is not a valid regular expression: ${error instanceof Error ? error.message : "unknown error"}.`);
  }
  const context = vm.createContext({});
  vm.runInContext(
    `var re = new RegExp(${JSON.stringify(query)}, ${JSON.stringify(flags)});`
      + "function scan(t) { return re.test(t); }"
      + "function each(ls) { var out = []; for (var i = 0; i < ls.length; i++) { if (re.test(ls[i])) out.push(i); } return out; }",
    context,
  );
  const run = <T>(code: string, input: unknown): T => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new SearchTooSlowError();
    (context as { input?: unknown }).input = input;
    try {
      return vm.runInContext(code, context, { timeout: Math.max(1, Math.ceil(remaining)) }) as T;
    } catch (error) {
      if ((error as { code?: string }).code === "ERR_SCRIPT_EXECUTION_TIMEOUT") {
        throw new Error("The search pattern took too long. Use a simpler pattern or a literal search.");
      }
      throw error;
    } finally {
      (context as { input?: unknown }).input = undefined;
    }
  };
  return {
    test: (text) => run<boolean>("scan(input)", text),
    lines: (lines) => [...run<number[]>("each(input)", lines)],
  };
}

/** The plain summary for how a command ended. */
function commandSummary(outcome: CommandOutcome, exitCode: number | null, timeoutSeconds: number): string {
  switch (outcome) {
    case "exit_ok": return "Finished";
    case "exit_error": return exitCode === null ? "Failed" : `Failed (exit ${exitCode})`;
    case "timed_out": return `Timed out after ${timeoutSeconds}s`;
    case "stopped": return "Stopped";
    case "output_limit": return "Too much output, stopped";
    case "spawn_error": return "Could not start";
  }
}

/** Redacts every string inside a small JSON-like value (page text can carry keys and tokens). */
function redactDeep<T>(value: T): T {
  if (typeof value === "string") return redactSecrets(value).text as T;
  if (Array.isArray(value)) return value.map((item) => redactDeep(item)) as T;
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactDeep(item)])) as T;
  }
  return value;
}

/**
 * The part of a page snapshot the model sees. Page text, console output and request URLs come
 * from whatever the page loaded, so they are redacted like every other tool result. Each field is
 * redacted whole before it is shortened: a secret cut in half would no longer match its pattern.
 */
function compactSnapshot(snapshot: BrowserPreviewSnapshot): Record<string, unknown> {
  const lines = (items: readonly string[]) => items.slice(0, 10).map((item) => redactSecrets(item).text);
  return {
    url: redactSecrets(snapshot.url).text,
    title: redactSecrets(snapshot.title).text,
    width: snapshot.width,
    height: snapshot.height,
    mode: snapshot.mode,
    consoleErrors: lines(snapshot.consoleErrors),
    pageErrors: lines(snapshot.pageErrors),
    failedRequests: lines(snapshot.failedRequests),
    brokenImages: snapshot.brokenImages,
    overflowX: snapshot.overflowX,
    interactiveElements: redactDeep(snapshot.interactiveElements.slice(0, 40)),
    textPreview: redactSecrets(snapshot.textPreview).text.slice(0, 2_000),
    ...(snapshot.screenshotUrl ? { screenshotUrl: snapshot.screenshotUrl } : {}),
  };
}

function snapshotSummary(snapshot: BrowserPreviewSnapshot): string {
  const errors = snapshot.consoleErrors.length + snapshot.pageErrors.length;
  const parts = [redactSecrets(snapshot.title || snapshot.url || "Preview").text];
  if (errors) parts.push(`${errors} error${errors === 1 ? "" : "s"}`);
  if (snapshot.brokenImages) parts.push(`${snapshot.brokenImages} broken image${snapshot.brokenImages === 1 ? "" : "s"}`);
  return parts.join(", ").slice(0, 80);
}

function denied(label: string): ToolExecutionOutcome {
  return {
    ok: false,
    denied: true,
    summary: "Denied by user",
    content: JSON.stringify({
      ok: false,
      denied: true,
      error: `The user declined "${label}". Do not retry it. Continue without it, or explain what you would need.`,
    }),
  };
}

/**
 * A path argument as the workspace routes expect it: no leading `./`, no doubled slash and no
 * trailing slash. Nothing else changes, so `..`, `.git`, backslashes and absolute paths are still
 * refused by the routes.
 */
function cleanRelPath(value: string): string {
  return value.trim().replace(/^(?:\.\/+)+/, "").replace(/\/{2,}/g, "/").replace(/\/+$/, "");
}

export async function executeAgentTool(
  call: ToolCallRecord,
  ctx: ToolExecutionContext,
): Promise<ToolExecutionOutcome> {
  const outcome = await executeAgentToolInner(call, ctx);
  return { ...outcome, content: capToolResult(spillLongResult(call.name, outcome.content, ctx)) };
}

/**
 * Tools that already page their own output (or keep it short), so their results are never moved
 * to the output store.
 */
const NO_SPILL_TOOL_NAMES: ReadonlySet<string> = new Set([
  "workspace_read_file", "read_output", "workspace_run_command", "workspace_search", "workspace_list_files",
  "local_list_files", "local_read_file", "local_run_command",
  // Verification stays read-only, even for long diagnostics, so it cannot evict a saved output
  // while a read_output call is in the same parallel batch.
  "load_workflow", "search_past_chats", "verify_html",
]);
const SPILL_HEAD_CHARS = 2_000;
const SPILL_TAIL_CHARS = 1_500;
const SPILL_LINE_CHARS = 1_000;

/**
 * True when a long result may go to the output store: there is a store and a conversation to key
 * it by, and the model can call read_output here (in the allowed set, or a folder is linked).
 */
function canReadOutput(ctx: ToolExecutionContext): boolean {
  return Boolean(ctx.outputStore && ctx.conversationId)
    && (ctx.allowedTools ? ctx.allowedTools.has("read_output") : Boolean(ctx.caps.workspacePath || ctx.caps.localComputerAvailable || ctx.resolveWorkspace));
}

/**
 * A JSON tool result as plain lines for `read_output`: one line per field, long text on its own
 * lines, and no line longer than SPILL_LINE_CHARS.
 */
function renderForReading(content: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    parsed = content;
  }
  const lines: string[] = [];
  const add = (text: string) => {
    for (const line of text.split("\n")) {
      for (let at = 0; at < line.length || at === 0; at += SPILL_LINE_CHARS) {
        lines.push(line.slice(at, at + SPILL_LINE_CHARS));
        if (line.length <= SPILL_LINE_CHARS) break;
      }
    }
  };
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === "string" && (value.includes("\n") || value.length > 200)) {
        lines.push(`${key}:`);
        add(value);
      } else {
        add(`${key}: ${typeof value === "string" ? value : JSON.stringify(value, null, 1)}`);
      }
    }
  } else {
    add(typeof parsed === "string" ? parsed : JSON.stringify(parsed, null, 1));
  }
  return lines.join("\n");
}

/**
 * Moves a result over about 6 KB to the output store when the model can read it back: the model
 * gets the start, the end and an id for `read_output`. Results are already redacted.
 */
export function spillLongResult(name: string, content: string, ctx: ToolExecutionContext): string {
  const bytes = Buffer.byteLength(content, "utf8");
  if (bytes <= SPILL_THRESHOLD_BYTES || NO_SPILL_TOOL_NAMES.has(name) || !canReadOutput(ctx)) return content;
  let ok = true;
  try {
    const parsed = JSON.parse(content) as { ok?: unknown };
    if (parsed && typeof parsed === "object" && parsed.ok === false) ok = false;
  } catch {
    /* Not JSON: stored as text. */
  }
  const text = renderForReading(content);
  const id = ctx.outputStore!.put(ctx.conversationId!, text);
  const shown = headAndTail(text, SPILL_HEAD_CHARS, SPILL_TAIL_CHARS);
  return JSON.stringify({
    ok,
    spilled: true,
    outputId: id,
    totalLines: splitLines(text).length,
    note: `This result was ${bytes} bytes, so only its start and end are shown. Read the rest with read_output using id ${id}.`,
    head: shown.head,
    tail: shown.tail,
  });
}

/**
 * A tool name with the spelling noise local models add taken out: a `functions.` or `tools.`
 * prefix, camelCase, other case, and dashes, dots or spaces where the schema has underscores.
 */
function toolNameKey(name: string): string {
  return name
    .trim()
    .replace(/^(?:functions?|tools?|default_api)[.:/]+(?=\S)/i, "")
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .replace(/[\s.:/-]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_|_$/g, "");
}

/**
 * The offered tool a call plainly means when the model spelled its name differently, for example
 * `functions.workspace_read_file` or `Workspace-Read-File`. The name comes back unchanged when it
 * is already offered, or when no offered tool, or more than one, has the same spelling key. Only
 * spelling is forgiven: a different word (`bash` for a command tool) is never guessed.
 */
export function resolveOfferedToolName(name: string, offered: ReadonlySet<string>): string {
  if (offered.has(name)) return name;
  const key = toolNameKey(name);
  if (!key) return name;
  let match: string | null = null;
  for (const candidate of offered) {
    if (toolNameKey(candidate) !== key) continue;
    if (match !== null) return name;
    match = candidate;
  }
  return match ?? name;
}

/** The same call with its name resolved by `resolveOfferedToolName`. */
export function resolveToolCallName<T extends ToolCallRecord>(call: T, offered: ReadonlySet<string>): T {
  const name = resolveOfferedToolName(call.name, offered);
  return name === call.name ? call : { ...call, name };
}

function editDistance(a: string, b: string): number {
  let previous = Uint16Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    const current = new Uint16Array(b.length + 1);
    current[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      current[j] = Math.min(previous[j]! + 1, current[j - 1]! + 1, previous[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    previous = current;
  }
  return previous[b.length]!;
}

const MAX_LISTED_TOOL_NAMES = 30;

/**
 * What to tell a model that called a tool it was not offered: the offered tools whose names are
 * close to the one it wrote, or else the names it can call. Only offered names are ever listed.
 */
export function unknownToolMessage(name: string, offered: ReadonlySet<string>): string {
  const shown = name.slice(0, 80);
  const head = `Tool "${shown}" is not available here.`;
  if (!offered.size) return head;
  const key = toolNameKey(shown);
  const words = new Set(key.split("_").filter((word) => word.length > 2));
  const close = [...offered]
    .map((candidate) => {
      const candidateKey = toolNameKey(candidate);
      const shared = candidateKey.split("_").filter((word) => words.has(word)).length;
      return { candidate, distance: editDistance(key, candidateKey), shared, length: candidateKey.length };
    })
    .filter(({ distance, shared, length }) => shared >= Math.min(2, words.size) && shared > 0
      || distance <= Math.max(2, Math.floor(Math.min(key.length, length) / 4)))
    .sort((a, b) => b.shared - a.shared || a.distance - b.distance || a.candidate.localeCompare(b.candidate))
    .slice(0, 3)
    .map(({ candidate }) => candidate);
  if (close.length) return `${head} Did you mean ${close.join(" or ")}?`;
  const names = [...offered].sort();
  const listed = names.slice(0, MAX_LISTED_TOOL_NAMES);
  const more = names.length > listed.length ? ` and ${names.length - listed.length} more` : "";
  return `${head} Tools you can call: ${listed.join(", ")}${more}.`;
}

async function executeAgentToolInner(
  call: ToolCallRecord,
  ctx: ToolExecutionContext,
): Promise<ToolExecutionOutcome> {
  const failed = (summary: string, error: string): ToolExecutionOutcome => ({
    ok: false, summary, content: JSON.stringify({ ok: false, error }),
  });
  const invalid = (summary: string, problem: string): ToolExecutionOutcome => failed(
    summary,
    [problem, describeParameters(call.name), toolArgumentRecovery(call.name, ctx)].filter(Boolean).join(" "),
  );
  // Checked first, so a hidden tool is never described to the model.
  if (ctx.allowedTools && !ctx.allowedTools.has(call.name)) {
    return failed(`Tool "${call.name.slice(0, 60)}" is not available here.`.slice(0, 80), unknownToolMessage(call.name, ctx.allowedTools));
  }
  const parsedArgs = parseToolArguments(call.arguments);
  if (!parsedArgs.ok) return invalid("Invalid arguments", parsedArgs.error);
  // A missing suffix can change a command, destination, file body, or approval scope. Only
  // non-approval reads may act on a prefix the model did not finish writing.
  if (parsedArgs.truncated && !isReadOnlyParallelSafeTool(call.name)) {
    return invalid("Truncated arguments", "The arguments were cut off. Resend the complete JSON object.");
  }
  const args = parsedArgs.args;
  // A connection's tool has its own schema, which the connection checks. It is not one of the tools below.
  if (isConnectionToolName(call.name)) {
    if (!ctx.connections) return failed("Not available here", `Tool "${call.name}" is not available here.`);
    return ctx.connections.call(call.name, args);
  }
  const schema = toolSchema(call.name);
  normalizeArgumentAliases(args, schema);
  const mistyped = coerceTypedArguments(args, schema);
  if (mistyped) return invalid("Invalid arguments", mistyped);
  const missing = (schema?.required ?? []).filter((key) => args[key] === undefined || args[key] === null);
  if (missing.length) {
    return invalid("Missing arguments", `Missing: ${missing.join(", ")}.`);
  }

  const str = (key: string) => (typeof args[key] === "string" ? (args[key] as string) : "");
  const num = (key: string) => (typeof args[key] === "number" && Number.isFinite(args[key]) ? (args[key] as number) : undefined);

  const approve = async (prompt: ApprovalPrompt): Promise<boolean> => {
    if (!ctx.requestApproval) return false;
    const decision = await ctx.requestApproval(prompt);
    // One-time approvals fail closed: only an explicit "allow" or "allow_always" lets them run.
    // "allow_always" is still one explicit yes to this exact call.
    if (decision === "allow" || decision === "allow_always") return true;
    if (isOneTimeApproval(prompt)) return false;
    return decision === "allow_session";
  };
  const webAccessEnabled = () => ctx.isWebAccessEnabled?.() ?? ctx.caps.webAccessEnabled;
  /** The verified workspace root. Every workspace tool calls this, so a replaced root is never followed. */
  const workspace = (): WorkspaceIdentity => {
    if (!ctx.caps.workspacePath && !ctx.resolveWorkspace) throw new Error("No workspace folder is connected.");
    if (ctx.resolveWorkspace) return ctx.resolveWorkspace();
    return pinWorkspaceRoot(ctx.caps.workspacePath!);
  };
  const workflowRoots = async (): Promise<readonly string[]> => {
    try {
      return (await ctx.workflowScanRoots?.()) ?? [];
    } catch {
      return [];
    }
  };
  /**
   * What a write adds to its card when another chat could load the file as a workflow: it is
   * asked on its own every time, with the reason, whatever was allowed for this chat.
   */
  /** Where `targets` really lead, or undefined when the check is to look them up itself. */
  const realPathsOf = async (targets: readonly string[]): Promise<RealPaths | undefined> => {
    if (!ctx.workflowRealPaths) return undefined;
    try {
      return await ctx.workflowRealPaths(targets);
    } catch {
      return new Map();
    }
  };
  const workflowWriteGuard = async (root: WorkspaceIdentity, rel: string): Promise<Pick<ApprovalPrompt, "oneTime" | "highRisk" | "highRiskReason">> => {
    const target = nodePath.join(root.path, rel);
    return writesWorkflowFile(target, await workflowRoots(), await realPathsOf([target]))
      ? { oneTime: true, highRisk: true, highRiskReason: WORKFLOW_WRITE_WARNING }
      : {};
  };
  /** Runs after approval and right before the change: the folder must still be the approved one. */
  const recheckWorkspace = (approved: WorkspaceIdentity): WorkspaceIdentity => {
    const current = workspace();
    if (current.key !== approved.key) {
      throw new WorkspaceChangedError("The workspace folder changed after approval, so nothing was changed. Ask again.");
    }
    return verifyWorkspaceRoot(approved);
  };

  const isExternalUrl = (raw: string): boolean => {
    try {
      const host = new URL(raw).hostname.toLowerCase();
      return host !== "localhost" && host !== "127.0.0.1" && host !== "[::1]" && host !== "::1";
    } catch {
      return true;
    }
  };
  /**
   * A web page on this computer: http or https on a loopback host. Another scheme with a loopback
   * host (myapp://localhost/x) can launch an app on a device, so it is not a local page.
   */
  const isLoopbackWebUrl = (raw: string): boolean => {
    try {
      const parsed = new URL(raw);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
      const host = parsed.hostname.toLowerCase();
      return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1";
    } catch {
      return false;
    }
  };
  /**
   * Every address the agent opens is checked for secrets (as written, as the browser will load it,
   * and percent-decoded, see urlCarriesSecret) before any approval decision, for local and external
   * addresses, whether or not the chat needs approval for web requests.
   */
  const refuseSecretUrl = (url: string): void => {
    if (urlCarriesSecret(url)) {
      throw new Error("Refused to open a URL that contains a secret or credential.");
    }
  };
  const needsWebEgressApproval = () => Boolean((ctx.webEgressRequiresApproval ?? ctx.pastChatsRequireApproval)?.());
  /** Any address that is not a local web page gets a one-time card when web requests need approval. */
  const requireExternalUrlApproval = async (url: string, label: string): Promise<ToolExecutionOutcome | null> => {
    refuseSecretUrl(url);
    if (isLoopbackWebUrl(url)) return null;
    if (!needsWebEgressApproval()) return null;
    const allowed = await approve({
      toolName: call.name,
      label,
      detail: url,
      risk: "write",
      oneTime: true,
    });
    if (!allowed) return denied(label);
    if (ctx.signal.aborted) throw new Error("Stopped.");
    return null;
  };
  /**
   * A local page opened with internet access can send data to another site, for example when its
   * login route redirects with a return address. When web requests need approval, ask first. The
   * user can allow it for the rest of the chat.
   */
  const requireLocalOnlineApproval = async (url: string, onDevice = false): Promise<ToolExecutionOutcome | null> => {
    refuseSecretUrl(url);
    // A device or simulator has its own internet access, whatever Cloudless allows.
    if (!isLoopbackWebUrl(url) || (!onDevice && !webAccessEnabled()) || !needsWebEgressApproval()) return null;
    // Show the address as the browser will load it: parsing drops tabs and line breaks.
    const parsed = new URL(url);
    const label = onDevice ? "Open local page on the device" : "Open local page with internet access";
    const allowed = await approve({
      toolName: call.name,
      label,
      title: onDevice ? `Open ${parsed.host} on the device?` : `Open ${parsed.host} with internet access?`,
      detail: `${parsed.href}\nThe page can reach the internet, so it could send data to other sites.`,
      risk: "write",
      // One session grant for local pages online, separate from any other browser card.
      grantKey: "local_preview_online",
    });
    if (!allowed) return denied(label);
    if (ctx.signal.aborted) throw new Error("Stopped.");
    return null;
  };
  const preview = () => {
    if (!ctx.caps.browserPreviewAvailable || !ctx.browserPreview) {
      throw new Error("The interactive browser preview is not available.");
    }
    return ctx.browserPreview;
  };
  /**
   * Browser tools follow the live offline setting and the server's policy revision; in strict
   * offline mode external pages are closed first. `options` goes on every bridge call.
   */
  const browser = async () => {
    const controller = preview();
    const allowExternalNetwork = webAccessEnabled();
    const policyRevision = ctx.webPolicyRevision?.();
    const revision = policyRevision === undefined ? {} : { policyRevision };
    if (!allowExternalNetwork) await controller.closeIfExternal?.({ ...revision, signal: ctx.signal });
    return { controller, allowExternalNetwork, options: { allowExternalNetwork, ...revision, signal: ctx.signal } };
  };
  /** Page actions need a page this turn has already opened or inspected. */
  const requireSessionId = (): string => {
    const sessionId = ctx.previewState?.last?.sessionId;
    if (!sessionId) throw new Error(BROWSER_SESSION_REQUIRED);
    return sessionId;
  };
  /** Runs one web read that stops the moment web access is switched off. */
  const webRead = async <T>(run: (signal: AbortSignal) => Promise<T>): Promise<T> => {
    const read = ctx.beginWebRead?.();
    try {
      // Re-check after registering, so a toggle between the first check and now still wins.
      if (!webAccessEnabled() || read?.signal.aborted) throw new Error("Web access is turned off in Cloudless Settings.");
      const value = await run(read ? AbortSignal.any([ctx.signal, read.signal]) : ctx.signal);
      if (read?.signal.aborted || !webAccessEnabled()) throw new Error("Web access was turned off, so the read was stopped.");
      return value;
    } catch (error) {
      if (read?.signal.aborted) throw new Error("Web access was turned off, so the read was stopped.");
      throw error;
    } finally {
      read?.done();
    }
  };
  const deviceOptions = () => ({ signal: ctx.signal });
  const devices = () => {
    if (!ctx.caps.deviceBridgeAvailable || !ctx.deviceBridge) {
      throw new Error("No simulator or emulator bridge is available on this computer.");
    }
    return ctx.deviceBridge;
  };
  const deviceId = () => {
    const id = str("deviceId").trim();
    if (!id) throw new ToolArgumentError("deviceId is required.");
    return id;
  };
  const previewOutcome = (snapshot: BrowserPreviewSnapshot): ToolExecutionOutcome => {
    if (ctx.previewState) ctx.previewState.last = snapshot;
    ctx.onPreviewUpdated?.(snapshot);
    return { ok: true, summary: snapshotSummary(snapshot), content: JSON.stringify({ ok: true, ...compactSnapshot(snapshot) }) };
  };
  const resolveSelector = async (): Promise<string> => {
    const selector = str("selector").trim();
    if (selector) return selector;
    const ref = str("ref").trim();
    if (!ref) throw new ToolArgumentError("selector or ref is required.");
    const last = ctx.previewState?.last;
    if (!last) throw new Error("Call browser_open or browser_snapshot first before interacting with the page.");
    const element = last.interactiveElements.find((item) => item.ref === ref);
    if (!element) throw new Error(`No element with ref "${ref}" in the latest snapshot. Call browser_snapshot again.`);
    return element.selector;
  };

  try {
    switch (call.name) {
      case "generate_image": {
        const imageRuntime = ctx.imageRuntime;
        if (!ctx.caps.imageAvailable || !imageRuntime) {
          throw new Error("Local image generation is not available on this computer.");
        }
        const prompt = str("prompt").trim();
        if (!prompt) throw new ToolArgumentError("prompt is required.");
        const w = num("width");
        const h = num("height");
        const width = w === undefined ? undefined : Math.min(1024, Math.max(512, Math.round(w / 64) * 64));
        const height = h === undefined ? undefined : Math.min(1024, Math.max(512, Math.round(h / 64) * 64));
        // Image generation may unload the chat model on smaller machines, so it waits its turn in
        // the shared runtime queue instead of racing another conversation's inference.
        const run = () => imageRuntime.generateImage({
          prompt,
          width,
          height,
          signal: ctx.signal,
          onStatus: ctx.onImageStatus,
        });
        const image = ctx.runExclusive ? await ctx.runExclusive(run) : await run();
        ctx.generatedImages.push(image);
        ctx.onImageGenerated?.(image);
        return {
          ok: true,
          summary: `Created ${image.width}x${image.height} image`,
          content: JSON.stringify({
            ok: true,
            id: image.id,
            url: `/api/images/${image.id}`,
            width: image.width,
            height: image.height,
            prompt: image.prompt,
          }),
        };
      }

      case "verify_html": {
        const html = htmlToolSource(str("html"), ctx.getLatestHtmlArtifact);
        const report = verifyHtmlDocument(html, (id) => Boolean(ctx.imageRuntime?.getImagePath(id)));
        return {
          ok: report.ok,
          summary: report.summary,
          content: JSON.stringify(report),
        };
      }

      case "web_search": {
        if (!webAccessEnabled()) {
          throw new Error("Web access is turned off in Cloudless Settings.");
        }
        // Never send a credential to the search engine, whatever steered the model to include one.
        const primaryQuery = redactSecrets(str("query").trim()).text;
        const extraQueries = Array.isArray(args.queries)
          ? args.queries
              .filter((item): item is string => typeof item === "string")
              .map((q) => redactSecrets(q.trim()).text)
              .filter(Boolean)
          : [];
        const queryList = [...new Set([primaryQuery, ...extraQueries].filter(Boolean))].slice(0, 3);
        const query = queryList[0] ?? "";
        if (!query) throw new ToolArgumentError("query is required.");

        const currentDate = localIsoDate();
        const currentYear = Number(currentDate.slice(0, 4));
        const requestedRecency = parseWebSearchRecency(str("recency"));
        const staleYears = detectStaleYearsInQuery(queryList.join(" "), currentYear);
        // Only apply a search-engine recency filter when the caller explicitly asked for one;
        // inferring `df=y` from an older year in the query can exclude valid historical sources.
        const effectiveRecency = requestedRecency;

        const requiresEgressApproval = Boolean((ctx.webEgressRequiresApproval ?? ctx.pastChatsRequireApproval)?.());
        if (requiresEgressApproval) {
          const label = "Search the web";
          const allowed = await approve({
            toolName: call.name,
            label,
            detail: queryList.length > 1 ? `Search queries: ${queryList.join("; ")}` : `Search query: ${query}`,
            risk: "write",
            oneTime: true,
          });
          if (!allowed) return denied(label);
          if (ctx.signal.aborted) throw new Error("Stopped.");
        }
        const maxResults = num("maxResults") ?? 6;
        const { results, recencyUsed, recencyRelaxed, pagesRead } = await webRead(async (signal) => {
          const sharedDeadline = AbortSignal.timeout(15_000);
          const searchSignal = AbortSignal.any([signal, sharedDeadline]);
          const perQueryCap = queryList.length > 1 ? Math.max(4, Math.ceil(maxResults / queryList.length) + 1) : maxResults;
          const settled = await Promise.allSettled(
            queryList.map((q) => runWebSearch(q, perQueryCap, searchSignal, effectiveRecency)),
          );
          const merged: WebSearchResultItem[] = [];
          const seenUrls = new Set<string>();
          let anyRecencyUsed: WebSearchRecency | undefined;
          let anyRecencyRelaxed = false;
          let firstError: unknown;
          for (const entry of settled) {
            if (entry.status === "rejected") {
              firstError ??= entry.reason;
              continue;
            }
            if (entry.value.recencyUsed) anyRecencyUsed = entry.value.recencyUsed;
            if (entry.value.recencyRelaxed) anyRecencyRelaxed = true;
            for (const item of entry.value.results) {
              if (seenUrls.has(item.url) || merged.length >= Math.min(10, Math.max(1, maxResults))) continue;
              seenUrls.add(item.url);
              merged.push(item);
            }
          }
          if (merged.length === 0 && firstError) throw firstError;
          // In clean chats (no private folder/attachments/past-chat context and no approval scope to
          // widen), read concise SSRF-guarded excerpts from top public results scaled to context size.
          const read =
            !requiresEgressApproval && merged.length > 0
              ? await enrichSearchResultsWithExcerpts(
                  merged,
                  queryList.join(" "),
                  currentYear,
                  ctx.contextLength,
                  searchSignal,
                )
              : 0;
          return {
            results: merged,
            recencyUsed: anyRecencyUsed,
            recencyRelaxed: anyRecencyRelaxed,
            pagesRead: read,
          };
        });
        ctx.onUntrustedContentLoaded?.();
        const summaryParts = [`${results.length} result${results.length === 1 ? "" : "s"}`];
        if (pagesRead > 0) summaryParts.push(`read ${pagesRead} page${pagesRead === 1 ? "" : "s"}`);
        const noteParts = [`Today is ${currentDate}.`];
        if (staleYears.length > 0) {
          noteParts.push(
            `Your query named ${staleYears.join(" and ")}, but today is ${currentDate}. If you meant current information, search again with ${currentYear}.`,
          );
        }
        if (recencyRelaxed && effectiveRecency) {
          noteParts.push(`Nothing matched within the past ${effectiveRecency}, so these results are from any time.`);
        }
        if (results.length > 0) {
          noteParts.push("Base your answer on these live web results rather than older training memory. Cite sources with markdown links [Title](url).");
        } else {
          noteParts.push("No results matched this query. Try a broader or differently phrased search query.");
        }
        const sources: WebSource[] = results.map((item) => ({
          title: item.title,
          url: item.url,
          domain: item.domain ?? cleanResultDomain(item.url) ?? item.url,
          ...(item.publishedAt ? { publishedAt: item.publishedAt } : {}),
          ...(item.excerpt ? { read: true } : {}),
        }));
        return {
          ok: true,
          summary: summaryParts.join(", "),
          ...(sources.length > 0 ? { sources } : {}),
          ...(pagesRead > 0 ? { pagesRead } : {}),
          content: JSON.stringify({
            ok: true,
            currentDate,
            query,
            ...(queryList.length > 1 ? { queries: queryList } : {}),
            ...(recencyUsed ? { recency: recencyUsed } : {}),
            ...(recencyRelaxed ? { recencyRelaxed: true } : {}),
            results,
            note: noteParts.join(" "),
          }),
        };
      }

      case "web_fetch": {
        if (!webAccessEnabled()) {
          throw new Error("Web access is turned off in Cloudless Settings.");
        }
        const url = str("url").trim();
        if (!url) throw new ToolArgumentError("url is required.");
        // Refuse URLs carrying detected credentials before approval or any network call, so a
        // secret is never hidden as [REDACTED] in the prompt and still transmitted in the request.
        // Same check as browser_open and device_open_url (encoded, glued and password forms too).
        if (urlCarriesSecret(url)) {
          throw new Error("Refused to fetch a URL that contains a secret or credential.");
        }
        if ((ctx.webEgressRequiresApproval ?? ctx.pastChatsRequireApproval)?.()) {
          const label = "Fetch web page";
          const allowed = await approve({
            toolName: call.name,
            label,
            detail: url,
            risk: "write",
            oneTime: true,
          });
          if (!allowed) return denied(label);
          if (ctx.signal.aborted) throw new Error("Stopped.");
        }
        const defaultMaxChars =
          typeof ctx.contextLength === "number" && ctx.contextLength > 0 && ctx.contextLength < 6_000
            ? 4_000
            : 10_000;
        // runWebFetch redacts the whole page before shortening it.
        const page = await webRead((signal) => runWebFetch(url, num("maxChars") ?? defaultMaxChars, signal));
        ctx.onUntrustedContentLoaded?.();
        const currentDate = localIsoDate();
        const domain = cleanResultDomain(page.url) ?? page.url;
        const source: WebSource = {
          title: page.title || domain,
          url: page.url,
          domain,
          ...(page.publishedAt ? { publishedAt: page.publishedAt } : {}),
          read: true,
        };
        return {
          ok: true,
          summary: page.title ? page.title.slice(0, 60) : "Page loaded",
          sources: [source],
          content: JSON.stringify({
            ok: true,
            currentDate,
            ...page,
            note: `Today is ${currentDate}. Base your answer on the facts from this page rather than older training memory and cite it with a markdown link to its url.`,
          }),
        };
      }

      case "workspace_list_files": {
        const root = workspace();
        const sub = cleanRelPath(str("path"));
        const depth = num("depth");
        const listing = await listWorkspaceFiles(root.path, {
          ...(sub && sub !== "." ? { path: sub } : {}),
          ...(depth !== undefined ? { depth } : {}),
        });
        const entries = listing.entries.map((entry) => (entry.kind === "file" ? entry.path : `${entry.path} (${entry.files} file${entry.files === 1 ? "" : "s"})`));
        const more = listing.total - listing.entries.length;
        const notes = [
          ...(listing.entries.some((entry) => entry.kind === "dir") ? ["Entries ending in / are folders with more files inside. List one with path to see them."] : []),
          ...(more > 0 ? [`${more} more entries are not shown. List a subfolder or use a smaller depth.`] : []),
          ...(listing.partial ? ["The folder is very large, so this list is not complete."] : []),
        ];
        return {
          ok: true,
          summary: `${listing.total} entr${listing.total === 1 ? "y" : "ies"}`,
          content: JSON.stringify({
            ok: true,
            ...(sub && sub !== "." ? { path: sub } : {}),
            entries,
            total: listing.total,
            ...(more > 0 ? { more } : {}),
            ...(notes.length ? { note: notes.join(" ") } : {}),
          }),
        };
      }

      case "workspace_read_file": {
        const rel = cleanRelPath(str("path"));
        if (!rel) throw new ToolArgumentError("path is required.");
        const root = workspace();
        const file = await readWorkspaceFile(root.path, rel);
        // Secrets never reach the model or the stored transcript. They are hidden on the whole
        // file first, one line for one line, so the line numbers stay true.
        const clean = redactLines(file.content);
        const view = clean.lines.map(displayLine);
        const startArg = num("startLine");
        const maxArg = num("maxLines");
        if (startArg !== undefined && view.length && Math.floor(startArg) > view.length) {
          throw new ToolArgumentError(`startLine is past the end: ${file.path} has ${linesWord(view.length)}.`);
        }
        const whole = startArg === undefined && maxArg === undefined && view.length <= MAX_READ_LINES
          ? sliceNumberedLines(view, 1, MAX_READ_LINES, WHOLE_FILE_READ_BYTES)
          : null;
        const slice = whole && whole.nextStartLine === undefined
          ? whole
          : sliceNumberedLines(view, startArg ?? 1, Math.min(maxArg ?? DEFAULT_READ_LINES, MAX_READ_LINES));
        const hidden = clean.redactedCount;
        const partial = slice.nextStartLine !== undefined || slice.startLine > 1;
        return {
          ok: true,
          summary: `${file.path}${partial ? `, lines ${slice.startLine} to ${slice.endLine} of ${view.length}` : ""}${hidden ? `, ${hidden} secret${hidden === 1 ? "" : "s"} hidden` : ""}`,
          content: JSON.stringify({
            ok: true,
            path: file.path,
            totalLines: view.length,
            startLine: slice.startLine,
            endLine: slice.endLine,
            ...(slice.nextStartLine !== undefined
              ? { nextStartLine: slice.nextStartLine, note: `More lines follow. Read on with startLine ${slice.nextStartLine}.` }
              : {}),
            content: slice.content,
            ...(hidden ? { secretsRedacted: hidden } : {}),
          }),
        };
      }

      case "workspace_search": {
        const query = str("query");
        if (!query.trim()) throw new ToolArgumentError("query is required.");
        if (query.length > MAX_SEARCH_QUERY_CHARS) throw new ToolArgumentError(`query must be at most ${MAX_SEARCH_QUERY_CHARS} characters.`);
        const maxResults = Math.min(200, Math.max(1, Math.floor(num("maxResults") ?? 40)));
        const scope = cleanRelPath(str("path"));
        const root = workspace();
        const deadline = Date.now() + SEARCH_BUDGET_MS;
        const matcher = buildMatcher(query, args.regex === true, deadline);
        let files: string[];
        let partial = false;
        try {
          const listing = await listWorkspaceFilePaths(root.path, scope && scope !== "." ? { path: scope } : {});
          files = listing.files;
          partial = listing.partial;
        } catch (error) {
          if (!(error instanceof WorkspaceError && error.message === NOT_A_FOLDER)) throw error;
          files = [scope];
        }
        const matches: string[] = [];
        // The matches shown stop at a byte budget, like a file read, so the result stays under the
        // tool result cap and is always a list. The rest are counted in `more`.
        let matchBytes = 0;
        let matchesFull = false;
        let total = 0;
        let searched = 0;
        // Files in scope that could not be searched. The ones that are too large are named (up to three).
        let skipped = 0;
        let tooLarge = 0;
        const tooLargeNames: string[] = [];
        try {
          for (const [index, file] of files.entries()) {
            if (Date.now() > deadline) { partial = true; break; }
            if (ctx.signal.aborted) throw new Error("Stopped.");
            // Let other requests run during a long search.
            if (index && index % 50 === 0) await new Promise((resolve) => setImmediate(resolve));
            let content: string;
            try {
              content = (await readWorkspaceFile(root.path, file)).content;
            } catch (error) {
              // Binary, too large, a link, or gone.
              skipped++;
              if (error instanceof WorkspaceError && error.status === 413) {
                tooLarge++;
                if (tooLargeNames.length < 3) tooLargeNames.push(file);
              }
              continue;
            }
            searched++;
            if (!matcher.test(content)) continue;
            // Hits come from the redacted lines, so a search can never be used to spell out a secret.
            const lines = redactLines(content).lines.map(displayLine);
            for (const line of matcher.lines(lines)) {
              total++;
              if (matches.length >= maxResults || matchesFull) continue;
              const text = lines[line]!.trim();
              const match = `${file}:${line + 1}: ${text.length > SEARCH_LINE_CHARS ? `${headChars(text, SEARCH_LINE_CHARS)}...` : text}`;
              // Counted as it is sent: quotes, backslashes and control characters grow in JSON.
              const cost = Buffer.byteLength(JSON.stringify(match), "utf8") + 1;
              if (matches.length && matchBytes + cost > READ_BUDGET_BYTES) {
                matchesFull = true;
                continue;
              }
              matches.push(match);
              matchBytes += cost;
            }
          }
        } catch (error) {
          if (!(error instanceof SearchTooSlowError)) throw error;
          partial = true;
        }
        const more = total - matches.length;
        const unreadable = skipped - tooLarge;
        const notSearched = (count: number) => `${count} file${count === 1 ? " was" : "s were"} not searched because ${count === 1 ? "it is" : "they are"}`;
        const notes = [
          ...(more > 0 ? [`${more} more matches are not shown. Narrow the query or the path.`] : []),
          ...(partial ? ["The search stopped early, so there may be more matches."] : []),
          // "No matches." is only said when every file in scope was searched.
          ...(!total && !partial && !skipped ? ["No matches."] : []),
          ...(!total && !partial && skipped && searched ? [`No matches in the ${searched} file${searched === 1 ? "" : "s"} searched.`] : []),
          ...(tooLarge
            ? [`${notSearched(tooLarge)} over 512 KB: ${tooLargeNames.join(", ")}${tooLarge > tooLargeNames.length ? ` and ${tooLarge - tooLargeNames.length} more` : ""}.`]
            : []),
          // Images and other non-text files are in most folders, so they are only mentioned when nothing was found.
          ...(unreadable > 0 && !total ? [`${notSearched(unreadable)} not plain text or could not be read.`] : []),
        ];
        return {
          ok: true,
          summary: `${total} match${total === 1 ? "" : "es"}${partial ? " (stopped early)" : ""}`,
          content: JSON.stringify({
            ok: true,
            matches,
            total,
            ...(more > 0 ? { more } : {}),
            filesSearched: searched,
            ...(skipped ? { skipped } : {}),
            ...(notes.length ? { note: notes.join(" ") } : {}),
          }),
        };
      }

      case "workspace_edit_file": {
        const rel = cleanRelPath(str("path"));
        const find = typeof args.find === "string" ? args.find.replace(/\r\n/g, "\n") : "";
        const replace = typeof args.replace === "string" ? args.replace.replace(/\r\n/g, "\n") : null;
        if (!rel) throw new ToolArgumentError("path is required.");
        if (!find) throw new ToolArgumentError("find is required: the exact text to change, copied from the file.");
        if (replace === null) throw new ToolArgumentError("replace is required: the new text (it may be empty).");
        if (find === replace) throw new ToolArgumentError("find and replace are the same, so there is nothing to change.");
        if (find.includes("[REDACTED:") || replace.includes("[REDACTED:")) {
          throw new Error("find or replace contains a [REDACTED:...] marker. Secrets are hidden from you, so edit around those lines and leave them unchanged.");
        }
        const root = workspace();
        const before = (await readWorkspaceFile(root.path, rel)).content;
        const plan = planEdit(before, find, replace, args.replaceAll === true);
        if (Buffer.byteLength(plan.content, "utf8") > MAX_WORKSPACE_WRITE_BYTES) throw new Error("Workspace files must be at most 512 KB.");
        const count = changedLineCount(before, plan.content);
        const allowed = await approve({
          toolName: call.name,
          label: `Edit ${rel}`,
          detail: `${rel} (${linesWord(count)} changed${plan.matchLines.length > 1 ? ` in ${plan.matchLines.length} places` : ""}) in ${root.path}`,
          risk: "write",
          workspace: root,
          fullContent: unifiedDiff(rel, redactForDiff(before), redactForDiff(plan.content)),
          contentKind: "diff",
          title: `Change ${linesWord(count)} in ${rel}?`,
          grantKey: WORKSPACE_FILES_GRANT,
          ...(await workflowWriteGuard(root, rel)),
        });
        if (!allowed) return denied(`Edit ${rel}`);
        if (ctx.signal.aborted) throw new Error("Stopped.");
        const target = recheckWorkspace(root);
        // Applied only if the file still holds what the user saw in the diff.
        const result = await applyWorkspaceEdit(target.path, rel, plan.content, { expectedPrevious: before, snapshotStore: ctx.snapshotStore });
        safeNotify(ctx.onFileChanged, { path: result.path, action: "edited" as const, ...(result.undoToken ? { undoToken: result.undoToken } : {}) });
        const region = changedRegion(before, plan.content);
        const after = redactLines(plan.content).lines.map(displayLine);
        const from = Math.max(0, (region?.first ?? 0) - 3);
        const to = Math.min(after.length - 1, (region?.last ?? 0) + 3);
        const shown = after.length ? sliceNumberedLines(after, from + 1, Math.min(60, to - from + 1)) : null;
        return {
          ok: true,
          summary: `Edited ${result.path}`,
          content: JSON.stringify({
            ok: true,
            path: result.path,
            replaced: plan.matchLines.length,
            totalLines: after.length,
            ...(shown ? { startLine: shown.startLine, endLine: shown.endLine, content: shown.content } : {}),
          }),
        };
      }

      case "workspace_write_file": {
        const rel = cleanRelPath(str("path"));
        const content = typeof args.content === "string" ? args.content : null;
        if (!rel || content === null) throw new ToolArgumentError("path and content are required.");
        // "assets/" means a folder. Writing it would leave a file named assets, and nothing could go inside it.
        if (/\/\s*$/.test(str("path"))) {
          throw new ToolArgumentError("path names a folder. Give a file path, such as assets/logo.svg. A folder is made when a file is written in it.");
        }
        const bytes = Buffer.byteLength(content, "utf8");
        // Refuse before asking: the user is never shown a change that could not be written.
        if (bytes > MAX_WORKSPACE_WRITE_BYTES) throw new Error("Workspace files must be at most 512 KB.");
        // A redaction marker means this content came from a redacted read; writing it would replace the real secret.
        if (containsRedactionMarker(content)) {
          throw new Error("The content contains a [REDACTED:...] marker. Secrets are hidden from you, so leave those lines unchanged by editing around them, or ask the user to fill them in.");
        }
        const root = workspace();
        let previous: string | null = null;
        try {
          previous = (await readWorkspaceFile(root.path, rel)).content;
        } catch (error) {
          if (!(error instanceof WorkspaceError && error.status === 404)) throw error;
        }
        const lines = content ? content.split("\n").length : 0;
        const count = previous === null ? 0 : changedLineCount(previous, content);
        const allowed = await approve({
          toolName: call.name,
          label: `Write ${rel}`,
          detail: `${rel} (${bytes} bytes, ${lines} line${lines === 1 ? "" : "s"}) in ${root.path}`,
          risk: "write",
          workspace: root,
          grantKey: WORKSPACE_FILES_GRANT,
          // A new file shows its whole content; a change to an existing one shows the diff, with
          // secrets in the old text hidden.
          ...(previous === null
            ? { fullContent: content, contentKind: "file" as const, title: `Create ${rel}?` }
            : {
              fullContent: unifiedDiff(rel, redactForDiff(previous), redactForDiff(content)),
              contentKind: "diff" as const,
              title: `Change ${linesWord(count)} in ${rel}?`,
            }),
          ...(await workflowWriteGuard(root, rel)),
        });
        if (!allowed) return denied(`Write ${rel}`);
        if (ctx.signal.aborted) throw new Error("Stopped.");
        const target = recheckWorkspace(root);
        const result = await applyWorkspaceEdit(target.path, rel, content, { expectedPrevious: previous, snapshotStore: ctx.snapshotStore });
        safeNotify(ctx.onFileChanged, {
          path: result.path, action: result.created ? "created" as const : "edited" as const,
          ...(result.undoToken ? { undoToken: result.undoToken } : {}),
        });
        return {
          ok: true,
          summary: result.created ? `Created ${result.path}` : `Updated ${result.path}`,
          content: JSON.stringify({ ok: true, path: result.path, created: result.created }),
        };
      }

      case "workspace_run_command": {
        const command = str("command").trim();
        if (!command) throw new ToolArgumentError("Command cannot be empty.");
        if (command.length > MAX_COMMAND_CHARS) throw new ToolArgumentError("Command is too long.");
        try {
          assertCommandAllowed(command);
        } catch (error) {
          // The model gets the whole reason. The activity row shows its first sentence, not a cut one.
          const reason = error instanceof Error ? error.message : "That command is blocked for safety.";
          return failed(reason.includes(". ") ? reason.slice(0, reason.indexOf(". ") + 1) : reason, reason);
        }
        const purpose = cleanPurpose(str("purpose"));
        const timeoutSeconds = Math.min(
          TOOL_COMMAND_MAX_TIMEOUT_S,
          Math.max(1, Math.round(num("timeoutSeconds") ?? TOOL_COMMAND_DEFAULT_TIMEOUT_S)),
        );
        const root = workspace();
        const scanRoots = await workflowRoots();
        const namedPaths = scanRoots.length ? await realPathsOf(pathsNamedInCommand(command, { cwd: root.path })) : undefined;
        const risk = classifyCommandRisk(command, { cwd: root.path, workflowRoots: scanRoots, ...(namedPaths ? { realPaths: namedPaths } : {}) });
        // A plain reader that cannot leave the folder runs without asking. Only where the user
        // could have been asked at all: with no approver, nothing runs. Windows is left out because
        // its shell finds programs in the current folder before the PATH.
        const runsUnasked = !risk.highRisk
          && Boolean(ctx.requestApproval)
          && process.platform !== "win32"
          && isAutoAllowedReadOnlyCommand(command)
          && pathEntriesStayOutside(root.path)
          && readerPathsStayInside(root.path, command);
        if (!runsUnasked) {
          // The user sees and approves the complete command, never a shortened label. Commands are
          // always approved one at a time: a session grant could let any later command run unseen.
          // "Always allow" is offered only for plain commands whose text shows what runs (see
          // mayAlwaysAllow) and whose paths stay in the folder through links, never for a high-risk
          // one. A stored grant is honoured only while this holds.
          const canAlwaysAllow = !risk.highRisk && mayAlwaysAllow(command) && alwaysAllowPathsStayInside(root.path, command);
          const allowed = await approve({
            toolName: call.name, label: "Run command", detail: command, risk: "command", workspace: root, oneTime: true,
            command, title: commandTitle(purpose), canAlwaysAllow,
            ...(purpose ? { purpose } : {}),
            ...(risk.highRisk ? { highRisk: true, highRiskReason: risk.reason } : {}),
          });
          if (!allowed) return denied("Run command");
        }
        if (ctx.signal.aborted) throw new Error("Stopped.");
        const target = recheckWorkspace(root);
        if (runsUnasked && !readerPathsStayInside(target.path, command)) {
          throw new Error("A file in the command changed while it was being checked, so it did not run. Try again.");
        }
        const res = await runWorkspaceCommand(target.path, command, ctx.signal, timeoutSeconds * 1000, {
          ...(ctx.onCommandProgress ? { onProgress: ctx.onCommandProgress } : {}),
        });
        safeNotify(ctx.onCommandFinished, {
          command: redactSecrets(command).text,
          kind: classifyCheckKind(command),
          outcome: res.outcome,
          exitCode: res.processExitCode,
          durationMs: res.durationMs,
          tail: tailChars(res.output, RUN_CHECK_TAIL_CHARS),
          at: Date.now(),
        });
        const shown = headAndTail(res.output, COMMAND_RESULT_HEAD_CHARS, COMMAND_RESULT_TAIL_CHARS);
        const outputId = shown.omitted > 0 && canReadOutput(ctx) ? ctx.outputStore!.put(ctx.conversationId!, res.output) : undefined;
        const ok = res.outcome === "exit_ok";
        return {
          ok,
          summary: commandSummary(res.outcome, res.processExitCode, timeoutSeconds),
          content: JSON.stringify({
            ok,
            outcome: res.outcome,
            exitCode: res.processExitCode,
            durationMs: res.durationMs,
            outputHead: shown.head,
            outputTail: shown.tail,
            ...(shown.omitted
              ? { note: `${shown.omitted} characters in the middle are not shown.${outputId ? " Read them with read_output." : ""}` }
              : {}),
            ...(outputId ? { outputId } : {}),
            ...(res.secretsRedacted ? { secretsRedacted: res.secretsRedacted } : {}),
          }),
        };
      }

      case "local_list_files": {
        if (!ctx.caps.localComputerAvailable) throw new Error("Local file access needs an authenticated Cloudless desktop session.");
        const targetPath = str("path").trim() || "~";
        const reposOnly = args.reposOnly === true;
        const depth = num("depth");
        if (ctx.localReadRequiresApproval?.()) {
          const allowed = await approve({
            toolName: call.name,
            label: reposOnly ? "Scan for local repositories" : "List local files",
            detail: targetPath,
            risk: "write",
            oneTime: true,
            title: reposOnly ? `Scan ${targetPath} for repositories?` : `List files in ${targetPath}?`,
          });
          if (!allowed) return denied("List local files");
        }
        if (ctx.signal.aborted) throw new Error("Stopped.");
        const listing = listLocalFiles({
          path: targetPath,
          ...(depth !== undefined ? { depth } : {}),
          reposOnly,
          ...(ctx.homeDir ? { homeDir: ctx.homeDir } : {}),
        });
        ctx.onLocalFileRead?.();
        if (reposOnly) {
          const repos = (listing.repos ?? []).map((repo) => ({
            path: redactSecrets(repo.path).text,
            files: repo.files.map((file) => redactSecrets(file).text),
          }));
          const notes = [
            ...(repos.length === 0 ? ["No git repositories were found in this folder."] : []),
            ...(listing.more > 0 ? [`${listing.more} more repositories are not shown. Pass a subfolder path to see them.`] : []),
            ...(listing.partial ? ["The scan stopped early because the folder tree is large. Pass a subfolder such as ~/Builds or ~/Projects to see more."] : []),
          ];
          return {
            ok: true,
            summary: `${listing.total} repositor${listing.total === 1 ? "y" : "ies"}`,
            content: JSON.stringify({
              ok: true,
              path: listing.path,
              repos,
              total: listing.total,
              ...(listing.more > 0 ? { more: listing.more } : {}),
              ...(notes.length ? { note: notes.join(" ") } : {}),
            }),
          };
        }
        const entries = (listing.entries ?? []).map((entry) => redactSecrets(entry).text);
        const notes = [
          ...(entries.some((entry) => entry.endsWith("/") || entry.endsWith("[git repo]"))
            ? ["Entries ending in / are folders. Call local_list_files with a subfolder path to look inside."]
            : []),
          ...(listing.more > 0 ? [`${listing.more} more entries are not shown. List a subfolder or use a smaller depth.`] : []),
          ...(listing.partial ? ["The folder is very large, so this list is not complete."] : []),
        ];
        return {
          ok: true,
          summary: `${listing.total} entr${listing.total === 1 ? "y" : "ies"}`,
          content: JSON.stringify({
            ok: true,
            path: listing.path,
            entries,
            total: listing.total,
            ...(listing.more > 0 ? { more: listing.more } : {}),
            ...(notes.length ? { note: notes.join(" ") } : {}),
          }),
        };
      }

      case "local_read_file": {
        if (!ctx.caps.localComputerAvailable) throw new Error("Local file access needs an authenticated Cloudless desktop session.");
        const targetPath = str("path").trim();
        if (!targetPath) throw new ToolArgumentError("path is required.");
        if (ctx.localReadRequiresApproval?.()) {
          const allowed = await approve({
            toolName: call.name,
            label: `Read ${targetPath}`,
            detail: targetPath,
            risk: "write",
            oneTime: true,
            title: `Read ${targetPath}?`,
          });
          if (!allowed) return denied(`Read ${targetPath}`);
        }
        if (ctx.signal.aborted) throw new Error("Stopped.");
        const file = readLocalFile(targetPath, ctx.homeDir);
        ctx.onLocalFileRead?.();
        const clean = redactLines(file.content);
        const view = clean.lines.map(displayLine);
        const startArg = num("startLine");
        const maxArg = num("maxLines");
        if (startArg !== undefined && view.length && Math.floor(startArg) > view.length) {
          throw new ToolArgumentError(`startLine is past the end: ${file.displayPath} has ${linesWord(view.length)}.`);
        }
        const whole = startArg === undefined && maxArg === undefined && view.length <= MAX_READ_LINES
          ? sliceNumberedLines(view, 1, MAX_READ_LINES, WHOLE_FILE_READ_BYTES)
          : null;
        const slice = whole && whole.nextStartLine === undefined
          ? whole
          : sliceNumberedLines(view, startArg ?? 1, Math.min(maxArg ?? DEFAULT_READ_LINES, MAX_READ_LINES));
        const hidden = clean.redactedCount;
        const partial = slice.nextStartLine !== undefined || slice.startLine > 1;
        return {
          ok: true,
          summary: `${file.displayPath}${partial ? `, lines ${slice.startLine} to ${slice.endLine} of ${view.length}` : ""}${hidden ? `, ${hidden} secret${hidden === 1 ? "" : "s"} hidden` : ""}`,
          content: JSON.stringify({
            ok: true,
            path: file.displayPath,
            totalLines: view.length,
            startLine: slice.startLine,
            endLine: slice.endLine,
            ...(slice.nextStartLine !== undefined
              ? { nextStartLine: slice.nextStartLine, note: `More lines follow. Read on with startLine ${slice.nextStartLine}.` }
              : {}),
            content: slice.content,
            ...(hidden ? { secretsRedacted: hidden } : {}),
          }),
        };
      }

      case "local_run_command": {
        if (!ctx.caps.localComputerAvailable) throw new Error("Local commands need an authenticated Cloudless desktop session.");
        const command = str("command").trim();
        if (!command) throw new ToolArgumentError("Command cannot be empty.");
        if (command.length > MAX_COMMAND_CHARS) throw new ToolArgumentError("Command is too long.");
        try {
          assertCommandAllowed(command);
        } catch (error) {
          const reason = error instanceof Error ? error.message : "That command is blocked for safety.";
          return failed(reason.includes(". ") ? reason.slice(0, reason.indexOf(". ") + 1) : reason, reason);
        }
        const purpose = cleanPurpose(str("purpose"));
        const timeoutSeconds = Math.min(
          TOOL_COMMAND_MAX_TIMEOUT_S,
          Math.max(1, Math.round(num("timeoutSeconds") ?? TOOL_COMMAND_DEFAULT_TIMEOUT_S)),
        );
        const cwd = resolveLocalCommandCwd(str("cwd") || undefined, ctx.homeDir);
        const pinnedCwd = pinWorkspaceRoot(cwd.path);
        const scanRoots = await workflowRoots();
        const namedPaths = scanRoots.length ? await realPathsOf(pathsNamedInCommand(command, { cwd: pinnedCwd.path })) : undefined;
        const risk = classifyCommandRisk(command, { cwd: pinnedCwd.path, workflowRoots: scanRoots, ...(namedPaths ? { realPaths: namedPaths } : {}) });
        const allowed = await approve({
          toolName: call.name,
          label: "Run command",
          detail: command,
          risk: "command",
          folderPath: cwd.display,
          oneTime: true,
          command,
          title: commandTitle(purpose),
          canAlwaysAllow: false,
          ...(purpose ? { purpose } : {}),
          ...(risk.highRisk ? { highRisk: true, highRiskReason: risk.reason } : {}),
        });
        if (!allowed) return denied("Run command");
        if (ctx.signal.aborted) throw new Error("Stopped.");
        const verifiedCwd = verifyWorkspaceRoot(pinnedCwd);
        const res = await runWorkspaceCommand(verifiedCwd.path, command, ctx.signal, timeoutSeconds * 1000, {
          ...(ctx.onCommandProgress ? { onProgress: ctx.onCommandProgress } : {}),
        });
        ctx.onLocalFileRead?.();
        safeNotify(ctx.onCommandFinished, {
          command: redactSecrets(command).text,
          kind: classifyCheckKind(command),
          outcome: res.outcome,
          exitCode: res.processExitCode,
          durationMs: res.durationMs,
          tail: tailChars(res.output, RUN_CHECK_TAIL_CHARS),
          at: Date.now(),
        });
        const shown = headAndTail(res.output, COMMAND_RESULT_HEAD_CHARS, COMMAND_RESULT_TAIL_CHARS);
        const outputId = shown.omitted > 0 && canReadOutput(ctx) ? ctx.outputStore!.put(ctx.conversationId!, res.output) : undefined;
        const ok = res.outcome === "exit_ok";
        return {
          ok,
          summary: commandSummary(res.outcome, res.processExitCode, timeoutSeconds),
          content: JSON.stringify({
            ok,
            outcome: res.outcome,
            exitCode: res.processExitCode,
            durationMs: res.durationMs,
            cwd: cwd.display,
            outputHead: shown.head,
            outputTail: shown.tail,
            ...(shown.omitted
              ? { note: `${shown.omitted} characters in the middle are not shown.${outputId ? " Read them with read_output." : ""}` }
              : {}),
            ...(outputId ? { outputId } : {}),
            ...(res.secretsRedacted ? { secretsRedacted: res.secretsRedacted } : {}),
          }),
        };
      }

      case "read_output": {
        const id = str("id").trim();
        if (!id) throw new ToolArgumentError("id is required.");
        if (!ctx.outputStore || !ctx.conversationId) throw new Error("No saved output is available in this chat.");
        const slice = ctx.outputStore.read(
          ctx.conversationId,
          id,
          num("startLine") ?? 1,
          Math.min(num("maxLines") ?? DEFAULT_READ_LINES, MAX_READ_LINES),
        );
        if (!slice) throw new ToolArgumentError(`No saved output has the id "${id.slice(0, 40)}". Only this chat's 30 newest outputs are kept.`);
        return {
          ok: true,
          summary: slice.endLine ? `Lines ${slice.startLine} to ${slice.endLine} of ${slice.totalLines}` : "No lines",
          content: JSON.stringify({ ok: true, ...slice }),
        };
      }

      case "browser_open": {
        const url = str("url").trim();
        const html = url ? stripHtmlFence(str("html")) : htmlToolSource(str("html"), ctx.getLatestHtmlArtifact);
        if (!url && !html.trim()) throw new ToolArgumentError("No HTML artifact is available and no url was supplied.");
        if (html.trim() && isPlaceholderHtml(html)) throw new ToolArgumentError(PLACEHOLDER_HTML_ERROR);
        if (!html.trim() && url) {
          const blocked = (await requireExternalUrlApproval(url, "Open web page in preview")) ?? (await requireLocalOnlineApproval(url));
          if (blocked) return blocked;
        }
        const { controller, options } = await browser();
        const snapshot = await controller.open({
          ...(html.trim() ? { html } : { url }),
          width: num("width"),
          height: num("height"),
          // Agents never get the user's direct-navigation privileges.
          userInitiated: false,
          ...options,
          // Keep model-authored HTML offline when egress approval is active so inline tags/fetch cannot exfiltrate.
          ...(html.trim() && needsWebEgressApproval() ? { allowExternalNetwork: false } : {}),
        });
        if ((!html.trim() && url && isExternalUrl(url)) || (snapshot.url && isExternalUrl(snapshot.url))) {
          ctx.onUntrustedContentLoaded?.();
        }
        return previewOutcome(snapshot);
      }

      case "browser_snapshot": {
        const { controller, options } = await browser();
        const snapshot = await controller.snapshot(options);
        if (snapshot.url && isExternalUrl(snapshot.url)) ctx.onUntrustedContentLoaded?.();
        return previewOutcome(snapshot);
      }

      case "browser_click": {
        const expectedSessionId = requireSessionId();
        const selector = await resolveSelector();
        const { controller, allowExternalNetwork, options } = await browser();
        if (allowExternalNetwork && needsWebEgressApproval()) {
          const label = "Click in online preview";
          const allowed = await approve({
            toolName: call.name,
            label,
            detail: selector,
            risk: "write",
            oneTime: true,
          });
          if (!allowed) return denied(label);
          if (ctx.signal.aborted) throw new Error("Stopped.");
        }
        const snapshot = await controller.click(selector, { expectedSessionId, ...options });
        if (snapshot.url && isExternalUrl(snapshot.url)) ctx.onUntrustedContentLoaded?.();
        return previewOutcome(snapshot);
      }

      case "browser_type": {
        const text = typeof args.text === "string" ? args.text : null;
        if (text === null) throw new ToolArgumentError("text is required.");
        const expectedSessionId = requireSessionId();
        const selector = await resolveSelector();
        const { controller, allowExternalNetwork, options } = await browser();
        if (allowExternalNetwork && needsWebEgressApproval()) {
          if (redactSecrets(text).redactedCount > 0) {
            throw new Error("Refused to type a detected secret or credential into an online preview.");
          }
          const label = "Type into online preview";
          const allowed = await approve({
            toolName: call.name,
            label,
            detail: `${selector}: ${text.slice(0, 300)}`,
            risk: "write",
            oneTime: true,
          });
          if (!allowed) return denied(label);
          if (ctx.signal.aborted) throw new Error("Stopped.");
        }
        const snapshot = await controller.type(selector, text, typeof args.clear === "boolean" ? args.clear : true, {
          expectedSessionId,
          ...options,
        });
        if (snapshot.url && isExternalUrl(snapshot.url)) ctx.onUntrustedContentLoaded?.();
        return previewOutcome(snapshot);
      }

      case "browser_evaluate": {
        const expression = str("expression").trim();
        if (!expression) throw new ToolArgumentError("expression is required.");
        const expectedSessionId = requireSessionId();
        const { controller, allowExternalNetwork, options } = await browser();
        if (allowExternalNetwork && needsWebEgressApproval()) {
          const label = "Run script in online preview";
          const allowed = await approve({
            toolName: call.name,
            label,
            detail: expression.slice(0, 400),
            risk: "write",
            oneTime: true,
          });
          if (!allowed) return denied(label);
          if (ctx.signal.aborted) throw new Error("Stopped.");
        }
        const { value } = await controller.evaluate(expression, { expectedSessionId, ...options });
        const currentUrl = ctx.previewState?.last?.url;
        if (currentUrl && isExternalUrl(currentUrl)) ctx.onUntrustedContentLoaded?.();
        let rendered: string;
        try {
          rendered = JSON.stringify(redactDeep(value)) ?? "undefined";
        } catch {
          rendered = redactSecrets(String(value)).text;
        }
        return {
          ok: true,
          summary: rendered.slice(0, 60),
          content: JSON.stringify({ ok: true, value: rendered.length > 8_000 ? `${rendered.slice(0, 8_000)}…` : rendered }),
        };
      }

      case "browser_resize": {
        const width = num("width");
        const height = num("height");
        if (width === undefined || height === undefined) throw new ToolArgumentError("width and height are required.");
        const expectedSessionId = requireSessionId();
        const { controller, options } = await browser();
        return previewOutcome(await controller.resize(Math.round(width), Math.round(height), { ...options, expectedSessionId }));
      }

      case "device_list": {
        const list = await devices().listDevices();
        return {
          ok: true,
          summary: `${list.length} device${list.length === 1 ? "" : "s"}`,
          content: JSON.stringify({ ok: true, devices: list.slice(0, 50) }),
        };
      }

      case "device_boot": {
        const id = deviceId();
        const device = await devices().boot(id, deviceOptions());
        return { ok: true, summary: `Booted ${device?.name ?? id}`, content: JSON.stringify({ ok: true, device: device ?? { id } }) };
      }

      case "device_shutdown": {
        const id = deviceId();
        await devices().shutdown(id, deviceOptions());
        return { ok: true, summary: "Shut down", content: JSON.stringify({ ok: true, deviceId: id }) };
      }

      case "device_screenshot": {
        const shot = await devices().screenshot(deviceId(), deviceOptions());
        return { ok: true, summary: "Screenshot captured", content: JSON.stringify({ ok: true, ...shot }) };
      }

      case "device_open_url": {
        const id = deviceId();
        const url = str("url").trim();
        if (!url) throw new ToolArgumentError("url is required.");
        if (!webAccessEnabled() && isExternalUrl(url)) {
          throw new Error("Offline mode is on. Turn web access back on to open external URLs on a device.");
        }
        const blocked = (await requireExternalUrlApproval(url, "Open URL on device")) ?? (await requireLocalOnlineApproval(url, true));
        if (blocked) return blocked;
        await devices().openUrl(id, url, deviceOptions());
        return { ok: true, summary: "Opened URL", content: JSON.stringify({ ok: true, deviceId: id, url }) };
      }

      case "device_tap": {
        const id = deviceId();
        const x = num("x");
        const y = num("y");
        if (x === undefined || y === undefined) throw new ToolArgumentError("x and y are required.");
        if (needsWebEgressApproval()) {
          const label = "Tap on device";
          const allowed = await approve({
            toolName: call.name,
            label,
            detail: `${id} (${Math.round(x)}, ${Math.round(y)})`,
            risk: "write",
            oneTime: true,
          });
          if (!allowed) return denied(label);
          if (ctx.signal.aborted) throw new Error("Stopped.");
        }
        await devices().tap(id, x, y, deviceOptions());
        return { ok: true, summary: `Tapped ${Math.round(x)}, ${Math.round(y)}`, content: JSON.stringify({ ok: true }) };
      }

      case "device_input_text": {
        const id = deviceId();
        const text = typeof args.text === "string" ? args.text : null;
        if (text === null) throw new ToolArgumentError("text is required.");
        if (needsWebEgressApproval()) {
          if (redactSecrets(text).redactedCount > 0) {
            throw new Error("Refused to type a detected secret or credential onto a device.");
          }
          const label = "Type on device";
          const allowed = await approve({
            toolName: call.name,
            label,
            detail: text.slice(0, 300),
            risk: "write",
            oneTime: true,
          });
          if (!allowed) return denied(label);
          if (ctx.signal.aborted) throw new Error("Stopped.");
        }
        await devices().inputText(id, text, deviceOptions());
        return { ok: true, summary: "Typed text", content: JSON.stringify({ ok: true }) };
      }

      case "remember": {
        const store = ctx.memory;
        /** Memory can be switched off mid-turn; the live setting wins over the turn-start caps. */
        const memoryOn = () => ctx.caps.memoryAvailable && Boolean(store) && ctx.isMemoryEnabled?.() !== false;
        if (!memoryOn() || !store) throw new Error("Memory is turned off.");
        const action = str("action");
        const category = args.category === undefined ? undefined : args.category;
        if (category !== undefined && !isMemoryCategory(category)) throw new ToolArgumentError('category must be "preferences" or "notes".');
        /** Finds the one entry an id or match text names. */
        const target = (): MemoryEntry => {
          const entries = store.list().filter((entry) => !category || entry.category === category);
          const id = str("id").trim();
          if (id) {
            const found = entries.find((entry) => entry.id === id);
            if (!found) throw new Error("No memory with that id.");
            return found;
          }
          const match = normalizeMemoryContent(str("match")).toLowerCase();
          if (!match) throw new ToolArgumentError("match or id is required.");
          const hits = entries.filter((entry) => entry.content.toLowerCase().includes(match));
          if (hits.length === 1) return hits[0]!;
          if (!hits.length) throw new Error("No memory contains that text.");
          throw new Error(`That text matches ${hits.length} memories; use a longer match or one of these ids: ${hits.map((hit) => hit.id).join(", ")}.`);
        };
        /** Duplicate and capacity checks before asking, so the user never approves a write that cannot land. */
        const checkRoom = (memoryCategory: MemoryCategory, content: string, replacingId?: string) => {
          const others = store.list().filter((entry) => entry.category === memoryCategory && entry.id !== replacingId);
          if (others.some((entry) => entry.content.toLowerCase() === content.toLowerCase())) throw new Error("That is already remembered.");
          const used = others.reduce((sum, entry) => sum + entry.content.length, 0);
          if (used + content.length > MEMORY_LIMITS[memoryCategory]) {
            throw new Error(`Memory ${memoryCategory} are full (${used}/${MEMORY_LIMITS[memoryCategory]} characters). Remove or shorten an entry first.`);
          }
        };
        try {
          // The injection filter runs first, so the user is never asked to approve a refused entry.
          let change: { label: string; detail: string; fullContent: string; commit: () => ToolExecutionOutcome };
          if (action === "add") {
            if (!category) throw new ToolArgumentError('category is required for add ("preferences" or "notes").');
            const content = validateMemoryContent(args.content);
            checkRoom(category, content);
            change = {
              label: "Save to memory",
              detail: `Add to ${category}: ${content}`,
              fullContent: content,
              commit: () => {
                const entry = store.add(category, content);
                ctx.onMemoryUpdated?.({ action: "add", entry });
                return { ok: true, summary: "Saved to memory", content: JSON.stringify({ ok: true, saved: entry.content, id: entry.id }) };
              },
            };
          } else if (action === "patch") {
            const current = target();
            const content = validateMemoryContent(args.content);
            checkRoom(current.category, content, current.id);
            change = {
              label: "Update memory",
              detail: `Change ${current.category} memory "${current.content}" to: ${content}`,
              fullContent: `Before:\n${current.content}\n\nAfter:\n${content}`,
              commit: () => {
                // Refuses if the entry was edited while the user was deciding.
                const updated = store.update(current.id, content, current.updatedAt);
                if (!updated) throw new Error("No memory with that id.");
                ctx.onMemoryUpdated?.({ action: "patch", entry: updated.entry, previousContent: updated.previousContent });
                return { ok: true, summary: "Memory updated", content: JSON.stringify({ ok: true, saved: updated.entry.content, id: updated.entry.id }) };
              },
            };
          } else if (action === "remove") {
            const current = target();
            change = {
              label: "Forget memory",
              detail: `Forget ${current.category} memory: ${current.content}`,
              fullContent: current.content,
              commit: () => {
                const removed = store.remove(current.id, current.updatedAt);
                if (!removed) throw new Error("No memory with that id.");
                ctx.onMemoryUpdated?.({ action: "remove", entry: removed, previousContent: removed.content });
                return { ok: true, summary: "Forgot memory", content: JSON.stringify({ ok: true, removed: removed.content }) };
              },
            };
          } else {
            throw new ToolArgumentError('action must be "add", "patch" or "remove".');
          }
          // Memory reaches every future chat, so the user confirms each change, one at a time,
          // unless the caller says this chat may save at once (the memory chip then offers Undo).
          if (ctx.memoryWritesNeedApproval?.() !== false) {
            const allowed = await approve({
              toolName: call.name, label: change.label, detail: change.detail, risk: "write", oneTime: true, fullContent: change.fullContent,
            });
            if (!allowed) return denied(change.label);
          }
          if (ctx.signal.aborted) throw new Error("Stopped.");
          if (!memoryOn()) throw new Error("Memory was turned off before the change was saved, so nothing was saved.");
          return change.commit();
        } catch (error) {
          if (error instanceof MemoryValidationError) throw new Error(error.message);
          throw error;
        }
      }

      case "search_past_chats": {
        if (!ctx.caps.pastChatsAvailable || (!ctx.searchPastChats && !ctx.listRecentChatsHere)) {
          throw new Error("Past chat search is not available.");
        }
        const conversationId = str("conversationId").trim();
        const messageId = str("messageId").trim();
        const reading = Boolean(conversationId || messageId);
        if (reading && (!conversationId || !messageId || !ctx.readPastChat)) throw new ToolArgumentError("conversationId and messageId are both required.");
        const query = str("query").trim().slice(0, 200);
        if (!reading && !query) {
          if (!ctx.listRecentChatsHere) throw new ToolArgumentError("query is required.");
          // Recent chats in this folder. A chat with untrusted content still asks first, like
          // every other read of other conversations.
          if (ctx.pastChatsRequireApproval?.()) {
            const label = "List recent chats";
            const allowed = await approve({
              toolName: call.name, label, detail: "List your recent chats about this folder", risk: "write", oneTime: true,
            });
            if (!allowed) return denied(label);
            if (ctx.signal.aborted) throw new Error("Stopped.");
          }
          const recentChats = ctx.listRecentChatsHere(RECENT_CHATS_LIMIT).slice(0, RECENT_CHATS_LIMIT).map((chat) => ({
            conversationId: chat.conversationId,
            title: truncateRedacted(redactSecrets(chat.title).text, 120).text,
            updated: new Date(chat.updatedAt).toISOString().slice(0, 10),
            preview: truncateRedacted(redactSecrets(chat.preview).text, 200).text,
          }));
          ctx.onPastChatsAccessed?.();
          return {
            ok: true,
            summary: `${recentChats.length} recent chat${recentChats.length === 1 ? "" : "s"}`,
            content: JSON.stringify({ ok: true, recentChats, ...(recentChats.length ? {} : { note: "No other chats about this folder yet." }) }),
          };
        }
        if (!reading && !ctx.searchPastChats) throw new Error("Past chat search is not available.");
        // With a linked folder, an untrusted instruction file could be steering this call, so the
        // user approves each search or read of other conversations, once.
        if (ctx.pastChatsRequireApproval?.()) {
          const label = "Search past chats";
          const allowed = await approve({
            toolName: call.name,
            label,
            detail: reading ? "Read messages from one of your other chats" : `Search your other chats for: ${redactSecrets(query).text}`,
            risk: "write",
            oneTime: true,
          });
          if (!allowed) return denied(label);
          if (ctx.signal.aborted) throw new Error("Stopped.");
        }
        if (reading) {
          const window = ctx.readPastChat!(conversationId, messageId);
          if (!window) throw new Error("That message was not found.");
          // Budget the entire JSON response to <= 12 KiB (under the 16 KiB tool cap), reserving
          // space for the requested anchor message first before adding neighboring context.
          const PAST_CHAT_WINDOW_MAX_BYTES = 12 * 1024;
          const title = truncateRedacted(redactSecrets(window.title).text, 200).text;
          const baseBytes = Buffer.byteLength(JSON.stringify({ ok: true, title, messages: [] }), "utf8");
          let remainingBytes = Math.max(256, PAST_CHAT_WINDOW_MAX_BYTES - baseBytes);
          const fitEntry = (
            message: { id: string; role: string; createdAt: number; content: string },
            budgetBytes: number,
          ) => {
            const redacted = redactSecrets(message.content).text;
            const build = (charLimit: number) => {
              const cut = truncateRedacted(redacted, charLimit);
              return {
                id: message.id,
                role: message.role,
                createdAt: message.createdAt,
                content: cut.truncated ? `${cut.text}…` : cut.text,
              };
            };
            let hi = Math.min(redacted.length, 3_000);
            let candidate = build(hi);
            const sizeOf = (entry: ReturnType<typeof build>) => Buffer.byteLength(JSON.stringify(entry), "utf8") + 1;
            if (sizeOf(candidate) <= budgetBytes) return { entry: candidate, bytes: sizeOf(candidate) };
            let lo = 0;
            let best = build(0);
            let bestBytes = sizeOf(best);
            if (bestBytes > budgetBytes) return null;
            hi = Math.max(0, hi - 1);
            while (lo <= hi) {
              const mid = Math.floor((lo + hi) / 2);
              const next = build(mid);
              const bytes = sizeOf(next);
              if (bytes <= budgetBytes) {
                best = next;
                bestBytes = bytes;
                lo = mid + 1;
              } else {
                hi = mid - 1;
              }
            }
            return { entry: best, bytes: bestBytes };
          };
          const anchorIndex = Math.max(0, window.messages.findIndex((m) => m.id === messageId));
          const order: number[] = [anchorIndex];
          for (let delta = 1; delta < window.messages.length; delta++) {
            if (anchorIndex - delta >= 0) order.push(anchorIndex - delta);
            if (anchorIndex + delta < window.messages.length) order.push(anchorIndex + delta);
          }
          const picked: Array<{ index: number; entry: { id: string; role: string; createdAt: number; content: string } }> = [];
          for (let step = 0; step < order.length; step++) {
            const idx = order[step]!;
            const isAnchor = step === 0;
            // Give the anchor up to 6 KiB first; share remaining budget across neighbors.
            const cap = isAnchor ? Math.min(6 * 1024, remainingBytes) : remainingBytes;
            if (!isAnchor && cap < 160) break;
            const fitted = fitEntry(window.messages[idx]!, cap);
            if (!fitted) {
              if (isAnchor) {
                const minimal = { id: window.messages[idx]!.id, role: window.messages[idx]!.role, createdAt: window.messages[idx]!.createdAt, content: "" };
                picked.push({ index: idx, entry: minimal });
              }
              break;
            }
            picked.push({ index: idx, entry: fitted.entry });
            remainingBytes -= fitted.bytes;
          }
          picked.sort((a, b) => a.index - b.index);
          const messages = picked.map((item) => item.entry);
          ctx.onPastChatsAccessed?.();
          return { ok: true, summary: title.slice(0, 60), content: JSON.stringify({ ok: true, title, messages }) };
        }
        const limit = Math.min(Math.max(1, Math.floor(num("limit") ?? 5)), 10);
        // Excerpts and titles come back already redacted; redacting again is a harmless safety net.
        const hits = ctx.searchPastChats!(query, limit).map((hit) => ({
          ...hit, conversationTitle: redactSecrets(hit.conversationTitle).text, snippet: redactSecrets(hit.snippet).text,
        }));
        ctx.onPastChatsAccessed?.();
        return {
          ok: true,
          summary: `${hits.length} match${hits.length === 1 ? "" : "es"}`,
          content: JSON.stringify({ ok: true, hits }),
        };
      }

      case USE_CONNECTION_TOOL: {
        if (!ctx.connections) throw new Error("Connections are not available here.");
        return await ctx.connections.use(args);
      }

      case "load_workflow": {
        if (!ctx.caps.workflowsAvailable || !ctx.findWorkflow) throw new Error("No saved workflows are available.");
        const name = str("name").trim();
        const query = str("query").trim();
        const rawOffset = num("offset");
        const offset = rawOffset === undefined ? 0 : Math.max(0, Math.floor(rawOffset));
        if (!name && !query) throw new ToolArgumentError("name or query is required.");
        // Size each chunk by serialized JSON UTF-8 byte length (<= 12 KiB) so even workflows full
        // of multi-byte scripts or JSON-escaped control chars (\u0001 = 6 bytes) stay safely under
        // the 16 KiB tool-result cap and paginate cleanly without truncation.
        const WORKFLOW_CHUNK_CHARS = 3_000;
        const WORKFLOW_MAX_PAYLOAD_BYTES = 12 * 1024;
        const full = (workflow: SavedWorkflow): ToolExecutionOutcome => {
          const totalChars = workflow.instructions.length;
          const start = Math.min(offset, totalChars);
          const serialize = (len: number): string => {
            const chunk = workflow.instructions.slice(start, start + len);
            const nextOffset = start + chunk.length;
            const hasMore = nextOffset < totalChars;
            return JSON.stringify({
              ok: true,
              name: workflow.name,
              description: workflow.description,
              instructions: chunk,
              ...(hasMore || start > 0
                ? { offset: start, totalChars, hasMore, ...(hasMore ? { nextOffset } : {}) }
                : {}),
            });
          };
          let len = Math.min(WORKFLOW_CHUNK_CHARS, totalChars - start);
          let content = serialize(len);
          if (len > 1 && Buffer.byteLength(content, "utf8") > WORKFLOW_MAX_PAYLOAD_BYTES) {
            let lo = 1;
            let hi = len - 1;
            let best = 1;
            while (lo <= hi) {
              const mid = Math.floor((lo + hi) / 2);
              if (Buffer.byteLength(serialize(mid), "utf8") <= WORKFLOW_MAX_PAYLOAD_BYTES) {
                best = mid;
                lo = mid + 1;
              } else {
                hi = mid - 1;
              }
            }
            // Do not split a UTF-16 surrogate pair across chunk boundaries.
            if (best > 1) {
              const lastCode = workflow.instructions.charCodeAt(start + best - 1);
              if (lastCode >= 0xd800 && lastCode <= 0xdbff) best -= 1;
            }
            len = best;
            content = serialize(len);
          }
          const nextOffset = start + len;
          const hasMore = nextOffset < totalChars;
          return {
            ok: true,
            summary: hasMore ? `${workflow.name} (${start}–${nextOffset}/${totalChars})` : workflow.name,
            content,
          };
        };
        // A workflow whose steps are already in the prompt is not sent again. An offset still reads on.
        const attachedName = ctx.attachedSavedWorkflow?.trim().toLowerCase();
        const give = (workflow: SavedWorkflow): ToolExecutionOutcome => {
          if (!attachedName || offset > 0 || workflow.name.toLowerCase() !== attachedName) return full(workflow);
          return {
            ok: true,
            summary: workflow.name,
            content: JSON.stringify({
              ok: true,
              name: workflow.name,
              note: `These steps are already loaded above, under [Your saved steps: ${workflow.name}]. Follow them from there. Do not load them again.`,
            }),
          };
        };
        const exact = name ? ctx.findWorkflow(name) : undefined;
        if (exact) return give(exact);
        // Not an exact name: search every saved workflow, including ones past the inline index.
        const all = ctx.listWorkflows?.() ?? [];
        const matches = matchWorkflows(all, query || name);
        if (matches.length === 1) return give(matches[0]!);
        if (matches.length > 1) {
          return {
            ok: true,
            summary: `${matches.length} workflows match`,
            content: JSON.stringify({
              ok: true,
              note: "Several workflows match. Call load_workflow again with the exact name of the one to use.",
              matches: matches.slice(0, 10).map((workflow) => ({ name: workflow.name, description: workflow.description })),
            }),
          };
        }
        const names = all.length ? all.map((workflow) => workflow.name) : ctx.listWorkflowNames?.() ?? [];
        const shown = names.slice(0, 30);
        const more = names.length > shown.length ? ` and ${names.length - shown.length} more` : "";
        throw new Error(`No workflow matches "${(name || query).slice(0, 60)}".${shown.length ? ` Saved workflows: ${shown.join(", ")}${more}.` : ""}`);
      }

      case "update_plan": {
        if (!ctx.caps.planAvailable || !ctx.planState) throw new Error("Plans are not available here.");
        const steps = normalizePlanSteps(args.steps);
        ctx.planState.steps = steps;
        ctx.onPlanUpdated?.(steps.map((step) => ({ ...step })));
        const done = steps.filter((step) => step.status === "done" || step.status === "skipped").length;
        return { ok: true, summary: `${done}/${steps.length} done`, content: JSON.stringify({ ok: true, steps: steps.length, done }) };
      }

      case "ask_user": {
        if (!ctx.caps.clarifyAvailable || !ctx.askUser) throw new Error("ask_user is not available here.");
        const question = str("question").replace(/\s+/g, " ").trim().slice(0, 500);
        if (!question) throw new ToolArgumentError("question is required.");
        const options = normalizeClarifyOptions(args.options);
        // Typing a custom answer is allowed unless the model explicitly turns it off.
        const answer = await ctx.askUser({ question, options, allowCustom: args.allowCustom !== false });
        return { ok: true, summary: answer.slice(0, 80), content: JSON.stringify({ ok: true, answer }) };
      }

      default:
        throw new Error(`Unknown tool "${call.name}".`);
    }
  } catch (error) {
    const msg = error instanceof Error ? error.message : "Tool execution failed.";
    const summary = msg.slice(0, 80);
    const workspacePathError = error instanceof WorkspaceError
      && (error.status === 404 || (error.status === 400 && /\b(?:file|path)\b/i.test(msg)));
    const localPathError = /^(local_read_file|local_list_files)$/.test(call.name) && /^(File|Path) not found:/.test(msg);
    const browserInputError = call.name === "browser_open" &&
      /^(Invalid URL|Preview requires loopback HTTP|Expected HTML up to|Supply one of url or html)/.test(msg);
    if (error instanceof ToolArgumentError || workspacePathError || localPathError || browserInputError) {
      return invalid(summary, msg);
    }
    return failed(summary, msg);
  }
}
