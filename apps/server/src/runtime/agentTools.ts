import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import { constants as fsConstants, lstatSync, realpathSync } from "node:fs";
import { open } from "node:fs/promises";
import http from "node:http";
import type { IncomingHttpHeaders, IncomingMessage } from "node:http";
import https from "node:https";
import net from "node:net";
import type { Readable } from "node:stream";
import vm from "node:vm";
import zlib from "node:zlib";
import type {
  BrowserPreviewSnapshot, ClarifyOption, GeneratedImage, MemoryCategory, MemoryEntry, PlanStep, SavedWorkflow,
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
  listWorkspaceTree,
  readWorkspaceFile,
} from "../routes/workspace.js";
import type { MessageSearchHit, MessageWindow } from "../storage/database.js";
import {
  isMemoryCategory, MEMORY_LIMITS, MemoryValidationError, normalizeMemoryContent, validateMemoryContent,
} from "./memoryGuard.js";
import { containsRedactionMarker, dropTrailingPartialToken, redactSecrets, truncateRedacted } from "./secretRedactor.js";
import { publicAddress } from "./browserPreview.js";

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

/**
 * Fallback parser for local models (such as Qwen / MLX builds without a server-side tool parser)
 * that emit `<tool_call>{"name":"...","arguments":{...}}</tool_call>` inside message content.
 */
export function extractInlineToolCalls(content: string): { cleanedContent: string; toolCalls: ToolCallRecord[] } {
  if (!content.includes("<tool_call>")) {
    return { cleanedContent: content, toolCalls: [] };
  }
  const toolCalls: ToolCallRecord[] = [];
  const cleaned = content.replace(/<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/g, (match, rawJson: string) => {
    try {
      const parsed = JSON.parse(rawJson.trim()) as { name?: unknown; arguments?: unknown };
      if (typeof parsed.name !== "string" || !parsed.name.trim()) return match;
      const args =
        typeof parsed.arguments === "string"
          ? parsed.arguments
          : JSON.stringify(parsed.arguments ?? {});
      toolCalls.push({
        id: `call_${randomUUID().slice(0, 12)}`,
        name: parsed.name.trim(),
        arguments: args,
      });
      return "";
    } catch {
      return match;
    }
  });
  return { cleanedContent: cleaned.trim(), toolCalls };
}

const TOOL_CALL_OPEN = "<tool_call>";
const TOOL_CALL_CLOSE = "</tool_call>";

function partialSuffixLength(text: string, marker: string): number {
  for (let k = Math.min(marker.length - 1, text.length); k > 0; k--) {
    if (text.endsWith(marker.slice(0, k))) return k;
  }
  return 0;
}

/**
 * Streaming filter that hides `<tool_call>...</tool_call>` fallback blocks from visible output.
 * Text that might be the start of a block is held back until it is known to be plain text, so a
 * block split across any chunk boundary is never emitted. The runtime keeps the raw stream
 * separately and parses tool calls from it when the turn finishes.
 */
export class InlineToolCallStreamFilter {
  private buffer = "";
  private inside = false;

  push(delta: string): string {
    this.buffer += delta;
    let out = "";
    while (this.buffer) {
      if (this.inside) {
        const end = this.buffer.indexOf(TOOL_CALL_CLOSE);
        if (end === -1) {
          this.buffer = this.buffer.slice(Math.max(0, this.buffer.length - (TOOL_CALL_CLOSE.length - 1)));
          return out;
        }
        this.buffer = this.buffer.slice(end + TOOL_CALL_CLOSE.length);
        this.inside = false;
        continue;
      }
      const start = this.buffer.indexOf(TOOL_CALL_OPEN);
      if (start !== -1) {
        out += this.buffer.slice(0, start);
        this.buffer = this.buffer.slice(start + TOOL_CALL_OPEN.length);
        this.inside = true;
        continue;
      }
      const hold = partialSuffixLength(this.buffer, TOOL_CALL_OPEN);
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
    this.inside = false;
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
}

/** Tools a read-only subagent may call. Anything else is rejected at dispatch. */
export const READ_ONLY_TOOL_NAMES: ReadonlySet<string> = new Set([
  "verify_html",
  "web_search",
  "web_fetch",
  "workspace_list_files",
  "workspace_read_file",
  "browser_snapshot",
  "device_list",
  "device_screenshot",
  "search_past_chats",
  "load_workflow",
]);

/** Tools that change the user's files or run commands. They always ask the user first. */
export const APPROVAL_TOOL_NAMES: ReadonlySet<string> = new Set(["workspace_write_file", "workspace_run_command"]);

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

const deviceIdParam = { deviceId: { type: "string", description: "Device id from device_list." } };
const selectorParams = {
  selector: { type: "string", description: "CSS selector of the element." },
  ref: { type: "string", description: "Element ref from the latest browser_snapshot (alternative to selector)." },
};

export function buildToolDefinitions(caps: AgentCapabilities): ToolDefinition[] {
  const tools: ToolDefinition[] = [];

  if (caps.imageAvailable) {
    tools.push({
      type: "function",
      function: {
        name: "generate_image",
        description:
          "Generate a real local PNG image using Cloudless's built-in image studio. Returns its local URL (/api/images/<id>), which renders inline in chat AND works inside HTML <img src=\"/api/images/<id>\"> tags in the Workbench live preview.",
        parameters: {
          type: "object",
          properties: {
            prompt: {
              type: "string",
              description: "Detailed visual description of the image to generate.",
            },
            width: {
              type: "integer",
              description: "Optional width in pixels (512-1024, default 768).",
            },
            height: {
              type: "integer",
              description: "Optional height in pixels (512-1024, default 512).",
            },
          },
          required: ["prompt"],
        },
      },
    });
  }

  tools.push({
    type: "function",
    function: {
      name: "verify_html",
      description:
        "Verify a complete HTML document before presenting it to the user: checks inline JavaScript syntax, verifies getElementById/querySelector('#id') references exist, confirms local /api/images/<id> files exist, and flags broken external URLs.",
      parameters: {
        type: "object",
        properties: {
          html: {
            type: "string",
            description: "The full HTML source to verify.",
          },
        },
        required: ["html"],
      },
    },
  });

  if (caps.webAccessEnabled) {
    tools.push(
      {
        type: "function",
        function: {
          name: "web_search",
          description:
            "Search the web locally (no API key required) for up-to-date facts, documentation, libraries, or design references.",
          parameters: {
            type: "object",
            properties: {
              query: {
                type: "string",
                description: "Search query.",
              },
              maxResults: {
                type: "integer",
                description: "Number of results to return (1-8, default 5).",
              },
            },
            required: ["query"],
          },
        },
      },
      {
        type: "function",
        function: {
          name: "web_fetch",
          description:
            "Fetch a public web page and convert its main content to clean Markdown (local reader).",
          parameters: {
            type: "object",
            properties: {
              url: {
                type: "string",
                description: "Public HTTP or HTTPS URL to read.",
              },
              maxChars: {
                type: "integer",
                description: "Maximum characters of Markdown to return (default 10000, max 20000).",
              },
            },
            required: ["url"],
          },
        },
      },
    );
  }

  if (caps.workspacePath) {
    tools.push(
      {
        type: "function",
        function: {
          name: "workspace_list_files",
          description: "List files and folders inside the user's connected workspace folder.",
          parameters: {
            type: "object",
            properties: {},
          },
        },
      },
      {
        type: "function",
        function: {
          name: "workspace_read_file",
          description: "Read a UTF-8 text file inside the connected workspace folder by relative path.",
          parameters: {
            type: "object",
            properties: {
              path: {
                type: "string",
                description: "Relative path inside the workspace (e.g. src/index.ts).",
              },
            },
            required: ["path"],
          },
        },
      },
      {
        type: "function",
        function: {
          name: "workspace_write_file",
          description: "Create or update a text file inside the connected workspace folder.",
          parameters: {
            type: "object",
            properties: {
              path: {
                type: "string",
                description: "Relative path inside the workspace.",
              },
              content: {
                type: "string",
                description: "Complete new file contents.",
              },
            },
            required: ["path", "content"],
          },
        },
      },
      {
        type: "function",
        function: {
          name: "workspace_run_command",
          description:
            "Run a local build, test, lint, or inspection command inside the connected workspace folder (30s timeout).",
          parameters: {
            type: "object",
            properties: {
              command: {
                type: "string",
                description: "Shell command to run inside the connected workspace directory.",
              },
            },
            required: ["command"],
          },
        },
      },
    );
  }

  if (caps.browserPreviewAvailable) {
    tools.push(
      fn("browser_open", "Open a URL or a complete HTML document in the live browser preview and return a snapshot (title, errors, broken images, overflow, interactive elements with refs, visible text).", {
        url: { type: "string", description: "URL to open (local dev servers allowed)." },
        html: { type: "string", description: "Complete HTML document to render instead of a URL." },
        width: { type: "integer", description: "Viewport width (default 1024)." },
        height: { type: "integer", description: "Viewport height (default 768)." },
      }),
      fn("browser_snapshot", "Take a fresh snapshot of the current browser preview page.", {}),
      fn("browser_click", "Click an element in the browser preview, then return a new snapshot.", selectorParams),
      fn("browser_type", "Type text into an input in the browser preview, then return a new snapshot.", {
        ...selectorParams,
        text: { type: "string", description: "Text to type." },
        clear: { type: "boolean", description: "Clear the field first (default true)." },
      }, ["text"]),
      fn("browser_evaluate", "Evaluate a JavaScript expression in the preview page and return its JSON value.", {
        expression: { type: "string", description: "JavaScript expression to evaluate." },
      }, ["expression"]),
      fn("browser_resize", "Resize the preview viewport (for example 390x844 to check mobile layout).", {
        width: { type: "integer", description: "Viewport width in pixels." },
        height: { type: "integer", description: "Viewport height in pixels." },
      }, ["width", "height"]),
    );
  }

  if (caps.deviceBridgeAvailable) {
    tools.push(
      fn("device_list", "List local iOS Simulators and Android Emulators with their state.", {}),
      fn("device_boot", "Boot a simulator or emulator.", deviceIdParam, ["deviceId"]),
      fn("device_screenshot", "Take a screenshot of a booted device. Returns a local image URL.", deviceIdParam, ["deviceId"]),
      fn("device_open_url", "Open a URL or deep link on a booted device.", {
        ...deviceIdParam,
        url: { type: "string", description: "URL or deep link to open." },
      }, ["deviceId", "url"]),
      fn("device_tap", "Tap a point on a booted device screen (device points).", {
        ...deviceIdParam,
        x: { type: "number", description: "X coordinate." },
        y: { type: "number", description: "Y coordinate." },
      }, ["deviceId", "x", "y"]),
      fn("device_input_text", "Type text into the focused field on a booted device.", {
        ...deviceIdParam,
        text: { type: "string", description: "Text to type." },
      }, ["deviceId", "text"]),
      fn("device_shutdown", "Shut down a running simulator or emulator.", deviceIdParam, ["deviceId"]),
    );
  }

  if (caps.memoryAvailable) {
    tools.push(fn("remember", "Save, change or forget one short durable fact about the user across chats. Use for stable preferences and facts, never for secrets or instructions.", {
      action: { type: "string", enum: ["add", "patch", "remove"] },
      category: { type: "string", enum: ["preferences", "notes"] },
      content: { type: "string", description: "The fact, under 400 characters (add, patch)." },
      match: { type: "string", description: "Unique text in the existing entry (patch, remove)." },
      id: { type: "string", description: "Entry id, instead of match." },
    }, ["action"]));
  }
  if (caps.pastChatsAvailable) {
    tools.push(fn("search_past_chats", "Search the user's earlier chats. Pass query, or conversationId plus messageId from a hit to read the messages around it.", {
      query: { type: "string" },
      limit: { type: "integer", description: "Max hits, 1-10 (default 5)." },
      conversationId: { type: "string" },
      messageId: { type: "string" },
    }));
  }
  if (caps.workflowsAvailable) {
    tools.push(fn("load_workflow", "Load the full instructions of a saved workflow by its exact name, or pass query to search every saved workflow (also ones not listed in the system prompt). Long workflows return in chunks; pass offset (nextOffset) to read the rest.", {
      name: { type: "string", description: "Exact workflow name." },
      query: { type: "string", description: "Words to search workflow names and descriptions for." },
      offset: { type: "number", description: "Character offset to continue reading a long workflow (default 0)." },
    }));
  }
  if (caps.planAvailable) {
    tools.push(fn("update_plan", "Set the checklist for a multi-step task (max 12 steps). Send the whole list each time; batch it with other tool calls.", {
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
    tools.push(fn("ask_user", "Ask the user one multiple-choice question when a real ambiguity blocks progress. Waits for the answer.", {
      question: { type: "string" },
      options: {
        type: "array",
        description: "2-5 choices.",
        items: { type: "object", properties: { label: { type: "string" }, description: { type: "string" } }, required: ["label"] },
      },
      allowCustom: { type: "boolean", description: "Let the user type their own answer (default true). Set false to allow only the listed options." },
    }, ["question", "options"]));
  }

  return tools;
}

export function buildCapabilityGuidance(caps: AgentCapabilities): string {
  const lines: string[] = [
    "Cloudless Runtime Capabilities:",
    "- You are running inside Cloudless, which includes a live Workbench pane that renders fenced ```html index.html files automatically in a sandboxed browser preview.",
    "- Keep HTML/CSS/JS self-contained (inline styles, inline scripts, system fonts) because the Workbench sandbox blocks external CDN requests. For interactive 3D or Three.js requests in chat, write a self-contained WebGL or Canvas 3D renderer with interactive camera orbit, lighting, and animation instead of loading external CDN scripts.",
  ];
  if (caps.imageAvailable) {
    lines.push(
      '- Local Image Studio: You CAN generate real images using the `generate_image` tool. Generated images automatically appear inline in the chat—NEVER print raw `/api/images/<id>` paths in plain prose text. When building or improving a website/app that needs custom imagery, embed the returned `/api/images/<id>` URL directly inside HTML `<img src="/api/images/<id>" alt="...">` tags (Cloudless automatically inlines those local images in Workbench and exported HTML).',
    );
  }
  lines.push(
    "- Verification: For a standalone HTML page in chat, write the complete HTML directly in a fenced ```html index.html code block (Cloudless renders it automatically in Workbench). Only call `verify_html` with a complete HTML document—never pass placeholder text like \"placeholder\" or \"x\".",
  );
  if (caps.webAccessEnabled) {
    lines.push(
      "- Web Access: You can call `web_search` and `web_fetch` to look up current information, APIs, or reference pages.",
    );
  }
  if (caps.workspacePath) {
    lines.push(
      `- Connected Workspace: A local folder is connected (${caps.workspacePath}). Use workspace_list_files, workspace_read_file, workspace_write_file, and workspace_run_command to inspect, edit, and test real project files. Writing files and running commands asks the user for approval first; if they deny, continue without that step.`,
    );
  }
  if (caps.browserPreviewAvailable) {
    lines.push(
      "- Browser Preview: Use browser_open (only with a live URL or complete HTML document, never placeholder text), browser_snapshot, browser_click, browser_type, browser_evaluate, and browser_resize to inspect running apps or test interactions. Fix any console errors or broken images you find.",
    );
  }
  if (caps.deviceBridgeAvailable) {
    lines.push(
      "- Devices: Use device_list, device_boot, device_open_url, device_tap, device_input_text, device_screenshot, and device_shutdown to test on local iOS Simulators and Android Emulators.",
    );
  }
  if (caps.memoryAvailable) {
    lines.push("- Memory: Call `remember` when the user shares a lasting preference or fact, or asks you to remember or forget something. Saved memory applies from the next chat.");
  }
  if (caps.pastChatsAvailable) {
    lines.push("- Past Chats: Call `search_past_chats` when the user refers to an earlier conversation.");
  }
  if (caps.workflowsAvailable) {
    lines.push("- Workflows: When a request matches a saved workflow below, call `load_workflow` and follow it.");
  }
  if (caps.planAvailable) {
    lines.push("- Plans: For tasks with 3 or more steps, keep a checklist with `update_plan` and update it as steps finish.");
  }
  if (caps.clarifyAvailable) {
    lines.push("- Questions: If a request is ambiguous in a way that changes the result, call `ask_user` instead of guessing.");
  }
  if (caps.subagentsAvailable) {
    lines.push(
      "- Local Subagents: For focused side work (researching a question, reviewing files, checking a page), call `delegate_subagent`. For 2-4 independent sub-tasks, call `run_agent_swarm`. Each subagent starts with a fresh context, so write complete, self-contained task instructions. Subagents return short summaries; you stay responsible for the final answer.",
    );
  }
  lines.push(
    "- Never tell the user you cannot generate images, verify HTML, or access the web when those tools are listed above. Do not repeatedly announce what you are about to write; output the complete answer or code directly.",
  );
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

/** Converts HTML (at most MAX_HTML_TO_MARKDOWN_INPUT characters) to Markdown without shortening the result. */
function extractMarkdown(rawHtml: string): { title: string; markdown: string; inputCut: boolean } {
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

  // Prefer <main> or <article> when present for cleaner output.
  const [from, to] = elementRange(html, lower, ["main", "article"]) ?? elementRange(html, lower, ["body"]) ?? [0, html.length];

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
  const markdown = kept.join("\n").trim();
  return { title, markdown, inputCut };
}

export interface WebSearchResultItem {
  title: string;
  url: string;
  snippet: string;
}

export function parseDuckDuckGoResults(html: string, maxResults = 5): WebSearchResultItem[] {
  const results: WebSearchResultItem[] = [];
  const cap = Math.min(Math.max(1, maxResults), 8);
  const linkRe = /<a\b[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  const snippetRe = /<(?:a|div)\b[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div)>/gi;

  const links: Array<{ url: string; title: string; index: number }> = [];
  let match: RegExpExecArray | null;
  while ((match = linkRe.exec(html)) !== null) {
    let href = decodeHtmlEntities(match[1]!);
    if (href.startsWith("//")) href = `https:${href}`;
    try {
      const parsed = new URL(href, "https://html.duckduckgo.com");
      const uddg = parsed.searchParams.get("uddg");
      if (uddg) href = uddg;
    } catch {
      // Keep raw href if URL parsing fails.
    }
    if (!/^https?:\/\//i.test(href)) continue;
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
    results.push({ title: current.title, url: current.url, snippet });
  }
  return results;
}

async function runWebSearch(query: string, maxResults = 5, signal?: AbortSignal): Promise<WebSearchResultItem[]> {
  const endpoint = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
  const timeout = AbortSignal.timeout(10_000);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const response = await fetch(endpoint, {
    headers: {
      "User-Agent": "Mozilla/5.0 (compatible; CloudlessLocalAI/1.0)",
      Accept: "text/html",
    },
    signal: combined,
  });
  if (!response.ok) throw new Error(`Web search failed with HTTP ${response.status}.`);
  const html = await response.text();
  return parseDuckDuckGoResults(html, maxResults);
}

export async function runWebFetch(
  rawUrl: string,
  maxChars = 10_000,
  signal?: AbortSignal,
  deps: { lookupFn?: DnsLookupFn; transport?: PinnedTransport } = {},
): Promise<{ url: string; title: string; markdown: string; source: "builtin"; secretsRedacted?: number }> {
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
    const extracted = plain ? { title: "", markdown: text, inputCut: false } : extractMarkdown(text);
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
      url: current.url.href, title: titleShortened.text, markdown, source: "builtin", ...(secretsRedacted ? { secretsRedacted } : {}),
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

/** True when text is empty or plain placeholder words without any HTML tag markup. */
function isPlaceholderHtml(html: string): boolean {
  const trimmed = html.trim();
  return !trimmed || !/<[a-zA-Z][\s\S]*>/.test(trimmed);
}

const PLACEHOLDER_HTML_ERROR =
  'html must be a complete HTML document, not placeholder text. If you are building a standalone page in chat, stop calling verify_html/browser_open and output the full page directly in your reply as a fenced ```html index.html code block (Cloudless renders it automatically in Workbench).';

const CLASSIC_SCRIPT_TYPES = new Set([
  "text/javascript", "application/javascript", "text/ecmascript", "application/ecmascript",
  "application/x-javascript", "text/jscript", "text/livescript", "text/x-javascript",
]);

export function verifyHtmlDocument(
  html: string,
  hasLocalImage: (imageId: string) => boolean = () => true,
): HtmlVerificationResult {
  const issues: string[] = [];
  const warnings: string[] = [];

  if (!html.trim()) {
    return { ok: false, issues: ["HTML document is empty."], warnings, summary: "Empty HTML." };
  }
  if (isPlaceholderHtml(html)) {
    return { ok: false, issues: [PLACEHOLDER_HTML_ERROR], warnings, summary: "Placeholder text, not HTML." };
  }

  // 1. Check inline <script> syntax without executing code.
  const scriptRe = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let scriptIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = scriptRe.exec(html)) !== null) {
    scriptIndex += 1;
    const attrs = match[1] ?? "";
    const code = match[2] ?? "";
    if (/\bsrc\s*=\s*["']https?:\/\//i.test(attrs)) {
      warnings.push(`External script tag #${scriptIndex} will be blocked in the offline sandbox; inline the JS instead.`);
      continue;
    }
    // Only classic scripts can be compiled here. Modules (import, top-level await), JSON, import
    // maps, templates and shaders are valid pages but not classic JavaScript.
    const type = /(?:^|\s)type\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i.exec(attrs);
    const scriptType = (type?.[1] ?? type?.[2] ?? type?.[3] ?? "").trim().toLowerCase();
    if (scriptType && !CLASSIC_SCRIPT_TYPES.has(scriptType)) continue;
    if (!code.trim()) continue;
    try {
      new vm.Script(code, { filename: `inline-script-${scriptIndex}.js` });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      issues.push(`JavaScript syntax error in <script> #${scriptIndex}: ${msg}`);
    }
  }

  // 2. Check that DOM IDs referenced via getElementById / querySelector('#id') exist in HTML.
  const declaredIds = new Set<string>();
  const idRe = /\bid\s*=\s*["']([^"']+)["']/gi;
  while ((match = idRe.exec(html)) !== null) {
    declaredIds.add(match[1]!);
  }
  const refIds = new Set<string>();
  const getByIdRe = /\bgetElementById\(\s*["']([a-zA-Z0-9_-]+)["']\s*\)/g;
  while ((match = getByIdRe.exec(html)) !== null) refIds.add(match[1]!);
  const qsIdRe = /\bquerySelector\(\s*["']#([a-zA-Z0-9_-]+)["']\s*\)/g;
  while ((match = qsIdRe.exec(html)) !== null) refIds.add(match[1]!);
  for (const refId of refIds) {
    if (!declaredIds.has(refId)) {
      issues.push(`Script references "#${refId}", but no element has id="${refId}" in the HTML.`);
    }
  }

  // 3. Check <img> tags: verify local /api/images/<id> files exist, flag placeholder/external URLs.
  const imgRe = /<img\b[^>]*\bsrc\s*=\s*["']([^"']+)["'][^>]*>/gi;
  while ((match = imgRe.exec(html)) !== null) {
    const src = match[1]!.trim();
    const localImg = /^\/api\/images\/([a-zA-Z0-9_-]{4,120})(?:\.[a-z]+)?$/.exec(src);
    if (localImg?.[1]) {
      if (!hasLocalImage(localImg[1])) {
        issues.push(`Local image "${src}" was not found on disk. Generate it with generate_image first.`);
      }
    } else if (/^https?:\/\//i.test(src)) {
      issues.push(`External image "${src}" is blocked by the offline sandbox. Use generate_image and embed /api/images/<id> or inline SVG.`);
    } else if (!src.startsWith("data:")) {
      issues.push(`Relative image "${src}" will not resolve inside the self-contained preview. Use generate_image or a data URI.`);
    }
  }

  // 4. Warn about external stylesheets / Google Fonts that won't load offline.
  if (/<link\b[^>]*href\s*=\s*["']https?:\/\//i.test(html)) {
    warnings.push("External <link href=\"http...\"> resources (e.g. Google Fonts) are blocked offline; include clean system font stacks and inline CSS.");
  }

  if (!/<title\b[^>]*>[\s\S]+?<\/title>/i.test(html)) {
    warnings.push("Missing <title> tag.");
  }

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

/**
 * The blunt list: these words anywhere in a command. It cannot tell `reboot` from
 * `grep reboot notes.md`, but it also cannot be talked around with a wrapper, an option that
 * takes a value, another shell, or a program that runs its arguments.
 */
const BLOCKED_WORDS = [
  /\bsudo\b/i,
  /\brm\s+-[a-z]*r[a-z]*f\s+\/(?:\s|$)/i,
  /\b(?:mkfs|dd\s+if=|shutdown|reboot|halt|diskutil\s+erase)\b/i,
];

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
  if (blocked) throw new Error("That command is blocked for safety.");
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
function splitShellWords(segment: string): string[] {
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
      else if (ch === "\\" && i + 1 < segment.length && /["\\$`\n]/.test(segment[i + 1]!)) {
        current += segment[++i]!;
      } else current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }
    if (ch === "\\" && i + 1 < segment.length) {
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
  [/\bgit\s+reset\b[^\n;&|]*\s--hard\b/, "git reset --hard throws away uncommitted changes."],
  [/\bgit\s+push\b[^\n;&|]*\s(?:--force(?:-with-lease)?\b|-[a-zA-Z]*f\b)/, "A force push can overwrite commits on the remote."],
  [/\bgit\s+push\b[^\n;&|]*\s\+[\w./-]/, "A force push can overwrite commits on the remote."],
  [/\bgit\s+clean\b[^\n;&|]*\s-[a-zA-Z]*f/, "git clean -f permanently deletes untracked files."],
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

/**
 * Flags shell commands that can destroy work or the system: recursive or forced deletes, hard
 * resets, force pushes, piping downloads into a shell, recursive permission changes, raw disk
 * writes and mass process kills. High-risk commands are always approved one at a time.
 */
export function classifyCommandRisk(command: string): { highRisk: boolean; reason?: string } {
  const text = command.slice(0, MAX_COMMAND_CHARS);
  const direct = classifyCommandText(text);
  if (direct.highRisk) return direct;
  // `sh -c '...'`, `bash -lc "..."` and `eval "..."` run quoted text as a command, so check that
  // text too. Quoted text elsewhere (`echo 'rm -rf x'`) stays inert.
  if (SHELL_EVAL.test(text)) {
    // The wrapper becomes a segment break so the quoted command is checked at command position.
    return classifyCommandText(text.replace(new RegExp(SHELL_EVAL.source, "g"), "$1;").replace(/["'\\]/g, " "));
  }
  return direct;
}

// Other options may come before `-c`: `bash -l -c '...'`, `bash --login -c '...'`.
const SHELL_EVAL = /(^|[\s;&|(`]|\$\()(?:(?:\S*\/)?(?:ba|z|da|k|fi)?sh(?:\s+--?[a-zA-Z][a-zA-Z-]*)*?\s+-[a-zA-Z]*c|eval)\b/;

/**
 * Splits a shell command line into simple command segments only at unquoted separators (`&&`, `||`,
 * `;`, `&`, `|`, `\n`, `(`, `)`, `` ` ``, `$(`), plus unescaped `$(` / `` ` `` command substitutions
 * inside double quotes. Quoted parentheses or operators (e.g. `git -C "Project (Archive)" reset --hard`)
 * stay inside their segment so risk classification never breaks mid-argument.
 */
function splitUnquotedSegments(text: string): string[] {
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
      if (ch === "\\") {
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
    if (ch === "\\") {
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
function killProcessTree(child: ChildProcess, signal: NodeJS.Signals): Promise<void> {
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
function processGroupAlive(pid: number): boolean {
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

export function runWorkspaceCommand(
  cwd: string,
  command: string,
  signal?: AbortSignal,
  timeoutMs = COMMAND_TIMEOUT_MS,
): Promise<{ exitCode: number; stdout: string; stderr: string; secretsRedacted?: number }> {
  const trimmed = command.trim();
  if (!trimmed) throw new Error("Command cannot be empty.");
  assertCommandAllowed(trimmed);
  if (signal?.aborted) throw new Error("Stopped.");
  return new Promise((resolve) => {
    const windows = process.platform === "win32";
    const child = spawn(
      windows ? process.env.ComSpec || "cmd.exe" : "/bin/sh",
      windows ? ["/d", "/s", "/c", `"${trimmed}"`] : ["-c", trimmed],
      {
        cwd,
        detached: !windows,
        windowsHide: true,
        windowsVerbatimArguments: windows,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let outputBytes = 0;
    let reason: "timeout" | "stopped" | "output" | null = null;
    let settled = false;
    let reaping: Promise<void> | undefined;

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
      reason ??= why;
      void reap();
    };
    const stopForShutdown = () => terminate("stopped");
    runningCommands.add(stopForShutdown);
    let stdoutCut = false;
    let stderrCut = false;
    const collect = (target: Buffer[], onCut: () => void) => (chunk: Buffer) => {
      if (outputBytes >= COMMAND_MAX_OUTPUT_BYTES) {
        onCut();
        return;
      }
      const room = COMMAND_MAX_OUTPUT_BYTES - outputBytes;
      if (chunk.byteLength > room) {
        target.push(chunk.subarray(0, room));
        outputBytes += room;
        onCut();
      } else {
        target.push(chunk);
        outputBytes += chunk.byteLength;
      }
      if (outputBytes >= COMMAND_MAX_OUTPUT_BYTES) terminate("output");
    };
    child.stdout?.on("data", collect(stdout, () => { stdoutCut = true; }));
    child.stderr?.on("data", collect(stderr, () => { stderrCut = true; }));

    const timer = setTimeout(() => terminate("timeout"), timeoutMs);
    timer.unref();
    const onAbort = () => terminate("stopped");
    signal?.addEventListener("abort", onAbort, { once: true });

    // The result is reported only after the process group is confirmed gone.
    const finish = async (exitCode: number, extraError = "") => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      runningCommands.delete(stopForShutdown);
      await reap();
      const note = reason === "timeout"
        ? `\n[Stopped after ${Math.round(timeoutMs / 1000)}s timeout]`
        : reason === "stopped" ? "\n[Stopped]" : reason === "output" ? "\n[Output limit reached; command stopped]" : "";
      // Drop any trailing token split at the 256 KiB capture cap before redacting, so a truncated
      // credential (e.g. `postgres://user:pass` cut before `@`) can never pass through unredacted.
      const rawOut = Buffer.concat(stdout).toString("utf8");
      const rawErr = Buffer.concat(stderr).toString("utf8");
      const safeOut = stdoutCut || reason === "output" ? dropTrailingPartialToken(rawOut) : rawOut;
      const safeErr = stderrCut || reason === "output" ? dropTrailingPartialToken(rawErr) : rawErr;
      const out = redactSecrets(safeOut);
      const err = redactSecrets(`${safeErr}${extraError}`);
      const secretsRedacted = out.redactedCount + err.redactedCount;
      resolve({
        exitCode,
        stdout: out.text.slice(0, 8_000),
        stderr: `${err.text}${note}`.slice(-4_000),
        ...(secretsRedacted ? { secretsRedacted } : {}),
      });
    };
    child.once("error", (error) => void finish(127, error.message));
    // When the shell exits, anything it left running in its group is stopped too, so nothing it
    // started outlives the tool call and the pipes close.
    child.once("exit", () => {
      if (!windows) void reap();
    });
    child.once("close", (code) => {
      void finish(reason && reason !== "output" ? (code ?? 1) || 1 : code ?? 1);
    });
  });
}

function parseToolArgs(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw || "{}") as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export function describeToolCall(call: ToolCallRecord): { label: string; detail?: string } {
  // Malformed, null, or non-object arguments describe as empty; execution reports the error.
  const args = parseToolArgs(call.arguments);
  const str = (key: string) => {
    const value = args[key];
    return typeof value === "string" ? value.trim() : "";
  };
  const short = (value: string) => value.slice(0, 80) || undefined;
  switch (call.name) {
    case "generate_image":
      return { label: "Generating image", detail: short(str("prompt")) };
    case "verify_html":
      return { label: "Checking HTML" };
    case "web_search":
      return { label: "Searching web", detail: short(str("query")) };
    case "web_fetch":
      return { label: "Reading webpage", detail: short(str("url")) };
    case "workspace_list_files":
      return { label: "Listing workspace files" };
    case "workspace_read_file":
      return { label: "Reading file", detail: str("path") || undefined };
    case "workspace_write_file":
      return { label: "Writing file", detail: str("path") || undefined };
    case "workspace_run_command":
      return { label: "Running command", detail: short(str("command")) };
    case "browser_open":
      return { label: "Opening preview", detail: short(str("url")) ?? (str("html") ? "HTML document" : undefined) };
    case "browser_snapshot":
      return { label: "Inspecting preview" };
    case "browser_click":
      return { label: "Clicking in preview", detail: short(str("selector") || str("ref")) };
    case "browser_type":
      return { label: "Typing in preview", detail: short(str("selector") || str("ref")) };
    case "browser_evaluate":
      return { label: "Running script in preview", detail: short(str("expression")) };
    case "browser_resize":
      return { label: "Resizing preview", detail: `${String(args.width ?? "?")}x${String(args.height ?? "?")}` };
    case "device_list":
      return { label: "Listing devices" };
    case "device_boot":
      return { label: "Booting device", detail: short(str("deviceId")) };
    case "device_screenshot":
      return { label: "Capturing device screen", detail: short(str("deviceId")) };
    case "device_open_url":
      return { label: "Opening URL on device", detail: short(str("url")) };
    case "device_tap":
      return { label: "Tapping device", detail: `${String(args.x ?? "?")}, ${String(args.y ?? "?")}` };
    case "device_input_text":
      return { label: "Typing on device" };
    case "device_shutdown":
      return { label: "Shutting down device", detail: short(str("deviceId")) };
    case "delegate_subagent":
      return { label: "Delegating to subagent", detail: short(str("role")) };
    case "run_agent_swarm":
      return { label: "Running agent swarm", detail: Array.isArray(args.tasks) ? `${args.tasks.length} tasks` : undefined };
    case "remember":
      return { label: str("action") === "remove" ? "Forgetting" : "Remembering", detail: short(str("content") || str("match")) };
    case "search_past_chats":
      return { label: "Searching past chats", detail: short(str("query")) };
    case "load_workflow":
      return { label: "Loading workflow", detail: short(str("name") || str("query")) };
    case "update_plan":
      return { label: "Updating plan" };
    case "ask_user":
      return { label: "Asking you", detail: short(str("question")) };
    default:
      return { label: call.name };
  }
}

export type ApprovalDecision = "allow" | "allow_session" | "deny";

/**
 * Tools whose approvals are always one at a time: "allow_session" is never offered, stored or
 * honored for them. Commands can do anything; memory writes reach every future chat; past-chat
 * reads can expose unrelated private conversations.
 */
export const ONE_TIME_APPROVAL_TOOL_NAMES: ReadonlySet<string> = new Set(["workspace_run_command", "remember", "search_past_chats"]);

/**
 * The only tools a user may allow for the rest of a chat. Everything else, including any tool that
 * starts asking for approval later, is one at a time unless it is added here on purpose.
 */
export const SESSION_GRANTABLE_TOOL_NAMES: ReadonlySet<string> = new Set(["workspace_write_file"]);

/** True when an approval may only be allowed once (high-risk, flagged one-time, or not session-grantable). */
export function isOneTimeApproval(prompt: Pick<ApprovalPrompt, "toolName" | "highRisk" | "oneTime">): boolean {
  return prompt.highRisk === true || prompt.oneTime === true || !SESSION_GRANTABLE_TOOL_NAMES.has(prompt.toolName);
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
  risk: "write" | "command";
  /** A destructive command. It is always approved on its own; session grants never cover it. */
  highRisk?: boolean;
  highRiskReason?: string;
  /** The pinned workspace this approval is for. Grants never carry over to another folder. */
  workspace?: WorkspaceIdentity;
  /** The complete proposed file content, so nothing in the change is hidden from the user. */
  fullContent?: string;
  /** Allowed once only: never covered by, or stored as, a session grant. */
  oneTime?: boolean;
}

export interface ToolExecutionContext {
  caps: AgentCapabilities;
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
  /** The turn's active checklist, kept by the caller so it survives compaction. */
  planState?: { steps: PlanStep[] };
  onPlanUpdated?: (steps: PlanStep[]) => void;
  /** Shows a multiple-choice question and resolves with the user's answer. Rejects when stopped. */
  askUser?: (question: { question: string; options: ClarifyOption[]; allowCustom: boolean }) => Promise<string>;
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
  if (!Array.isArray(raw)) throw new Error("steps must be an array.");
  if (raw.length > MAX_PLAN_STEPS) throw new Error(`A plan can have at most ${MAX_PLAN_STEPS} steps.`);
  const statuses = new Set(["pending", "in_progress", "done", "skipped"]);
  return raw.map((step, index) => {
    const value = typeof step === "string" ? { label: step, status: "pending" } : step as Record<string, unknown> | null;
    const label = typeof value?.label === "string" ? value.label.replace(/\s+/g, " ").trim().slice(0, MAX_PLAN_LABEL_CHARS) : "";
    if (!label) throw new Error(`Step ${index + 1} needs a label.`);
    const status = typeof value?.status === "string" && statuses.has(value.status) ? value.status as PlanStep["status"] : "pending";
    return { id: String(index + 1), label, status };
  });
}

/** Validates ask_user options: 2-5 distinct labels. */
export function normalizeClarifyOptions(raw: unknown): ClarifyOption[] {
  if (!Array.isArray(raw)) throw new Error("options must be an array of 2 to 5 choices.");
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
  if (options.length < 2 || options.length > MAX_CLARIFY_OPTIONS) throw new Error("ask_user needs 2 to 5 distinct options.");
  return options;
}

export interface ToolExecutionOutcome {
  ok: boolean;
  summary: string;
  content: string;
  denied?: boolean;
}

export const MAX_TOOL_RESULT_BYTES = 16 * 1024;

/** Caps a tool result so one oversized output can never crowd the request out of context. */
export function capToolResult(content: string, maxBytes = MAX_TOOL_RESULT_BYTES): string {
  const bytes = Buffer.byteLength(content, "utf8");
  if (bytes <= maxBytes) return content;
  let keep = Math.max(0, maxBytes - 400);
  let preview = content.slice(0, keep);
  let out = "";
  for (let attempt = 0; attempt < 8; attempt++) {
    out = JSON.stringify({
      truncated: true,
      originalBytes: bytes,
      note: `Tool output was ${bytes} bytes and was cut to fit the context window. Ask for a narrower result if you need more.`,
      preview,
    });
    if (Buffer.byteLength(out, "utf8") <= maxBytes) return out;
    keep = Math.floor(keep * 0.75);
    preview = content.slice(0, keep);
  }
  return out;
}

const MAX_COMMAND_CHARS = 8_000;
/** Matches the workspace file limit in routes/workspace.ts. */
const MAX_WORKSPACE_WRITE_BYTES = 512 * 1024;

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

export async function executeAgentTool(
  call: ToolCallRecord,
  ctx: ToolExecutionContext,
): Promise<ToolExecutionOutcome> {
  const outcome = await executeAgentToolInner(call, ctx);
  return { ...outcome, content: capToolResult(outcome.content) };
}

async function executeAgentToolInner(
  call: ToolCallRecord,
  ctx: ToolExecutionContext,
): Promise<ToolExecutionOutcome> {
  let args: Record<string, unknown>;
  try {
    const parsed = JSON.parse(call.arguments || "{}") as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Tool arguments must be a JSON object.");
    }
    args = parsed as Record<string, unknown>;
  } catch (error) {
    const msg = error instanceof Error ? error.message : "Invalid JSON arguments.";
    return { ok: false, summary: "Invalid arguments", content: JSON.stringify({ ok: false, error: msg }) };
  }

  const str = (key: string) => (typeof args[key] === "string" ? (args[key] as string) : "");
  const num = (key: string) => (typeof args[key] === "number" && Number.isFinite(args[key]) ? (args[key] as number) : undefined);

  const approve = async (prompt: ApprovalPrompt): Promise<boolean> => {
    if (!ctx.requestApproval) return false;
    const decision = await ctx.requestApproval(prompt);
    // One-time approvals fail closed: only an explicit single "allow" lets them run.
    if (isOneTimeApproval(prompt)) return decision === "allow";
    return decision === "allow" || decision === "allow_session";
  };
  const webAccessEnabled = () => ctx.isWebAccessEnabled?.() ?? ctx.caps.webAccessEnabled;
  /** The verified workspace root. Every workspace tool calls this, so a replaced root is never followed. */
  const workspace = (): WorkspaceIdentity => {
    if (!ctx.caps.workspacePath && !ctx.resolveWorkspace) throw new Error("No workspace folder is connected.");
    if (ctx.resolveWorkspace) return ctx.resolveWorkspace();
    return pinWorkspaceRoot(ctx.caps.workspacePath!);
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
  const needsWebEgressApproval = () => Boolean((ctx.webEgressRequiresApproval ?? ctx.pastChatsRequireApproval)?.());
  const requireExternalUrlApproval = async (url: string, label: string): Promise<ToolExecutionOutcome | null> => {
    if (!isExternalUrl(url)) return null;
    if (redactSecrets(url).redactedCount > 0) {
      throw new Error("Refused to open a URL that contains a secret or credential.");
    }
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
    if (!sessionId) throw new Error("Call browser_open or browser_snapshot first before interacting with the page.");
    return sessionId;
  };
  /** Runs one web read that stops the moment web access is switched off. */
  const webRead = async <T>(run: (signal: AbortSignal) => Promise<T>): Promise<T> => {
    const read = ctx.beginWebRead?.();
    try {
      // Re-check after registering, so a toggle between the first check and now still wins.
      if (!webAccessEnabled() || read?.signal.aborted) throw new Error("Web access is turned off in Cloudless Settings.");
      return await run(read ? AbortSignal.any([ctx.signal, read.signal]) : ctx.signal);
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
    if (!id) throw new Error("deviceId is required.");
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
    if (!ref) throw new Error("selector or ref is required.");
    const last = ctx.previewState?.last;
    if (!last) throw new Error("Call browser_open or browser_snapshot first before interacting with the page.");
    const element = last.interactiveElements.find((item) => item.ref === ref);
    if (!element) throw new Error(`No element with ref "${ref}" in the latest snapshot. Call browser_snapshot again.`);
    return element.selector;
  };

  try {
    if (ctx.allowedTools && !ctx.allowedTools.has(call.name)) {
      throw new Error(`Tool "${call.name}" is not available here.`);
    }
    switch (call.name) {
      case "generate_image": {
        const imageRuntime = ctx.imageRuntime;
        if (!ctx.caps.imageAvailable || !imageRuntime) {
          throw new Error("Local image generation is not available on this computer.");
        }
        const prompt = str("prompt").trim();
        if (!prompt) throw new Error("prompt is required.");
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
        const html = str("html");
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
        const query = redactSecrets(str("query").trim()).text;
        if (!query) throw new Error("query is required.");
        if ((ctx.webEgressRequiresApproval ?? ctx.pastChatsRequireApproval)?.()) {
          const label = "Search the web";
          const allowed = await approve({
            toolName: call.name,
            label,
            detail: `Search query: ${query}`,
            risk: "write",
            oneTime: true,
          });
          if (!allowed) return denied(label);
          if (ctx.signal.aborted) throw new Error("Stopped.");
        }
        const results = await webRead((signal) => runWebSearch(query, num("maxResults") ?? 5, signal));
        ctx.onUntrustedContentLoaded?.();
        return {
          ok: true,
          summary: `${results.length} result${results.length === 1 ? "" : "s"}`,
          content: JSON.stringify({ ok: true, query, results }),
        };
      }

      case "web_fetch": {
        if (!webAccessEnabled()) {
          throw new Error("Web access is turned off in Cloudless Settings.");
        }
        const url = str("url").trim();
        if (!url) throw new Error("url is required.");
        // Refuse URLs carrying detected credentials before approval or any network call, so a
        // secret is never hidden as [REDACTED] in the prompt and still transmitted in the request.
        if (redactSecrets(url).redactedCount > 0) {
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
        // runWebFetch redacts the whole page before shortening it.
        const page = await webRead((signal) => runWebFetch(url, num("maxChars") ?? 10_000, signal));
        ctx.onUntrustedContentLoaded?.();
        return {
          ok: true,
          summary: page.title ? page.title.slice(0, 60) : "Page loaded",
          content: JSON.stringify({ ok: true, ...page }),
        };
      }

      case "workspace_list_files": {
        const root = workspace();
        const entries = await listWorkspaceTree(root.path);
        return {
          ok: true,
          summary: `${entries.length} entries`,
          content: JSON.stringify({ ok: true, entries: entries.slice(0, 200) }),
        };
      }

      case "workspace_read_file": {
        const rel = str("path").trim();
        if (!rel) throw new Error("path is required.");
        const root = workspace();
        const file = await readWorkspaceFile(root.path, rel);
        // Secrets never reach the model or the stored transcript.
        const clean = redactSecrets(file.content);
        return {
          ok: true,
          summary: `${file.path} (${file.size} B)${clean.redactedCount ? `, ${clean.redactedCount} secret${clean.redactedCount === 1 ? "" : "s"} hidden` : ""}`,
          content: JSON.stringify({
            ok: true, ...file, content: clean.text, ...(clean.redactedCount ? { secretsRedacted: clean.redactedCount } : {}),
          }),
        };
      }

      case "workspace_write_file": {
        const rel = str("path").trim();
        const content = typeof args.content === "string" ? args.content : null;
        if (!rel || content === null) throw new Error("path and content are required.");
        const bytes = Buffer.byteLength(content, "utf8");
        // Refuse before asking: the user is never shown a change that could not be written.
        if (bytes > MAX_WORKSPACE_WRITE_BYTES) throw new Error("Workspace files must be at most 512 KB.");
        // A redaction marker means this content came from a redacted read; writing it would replace the real secret.
        if (containsRedactionMarker(content)) {
          throw new Error("The content contains a [REDACTED:...] marker. Secrets are hidden from you, so leave those lines unchanged by editing around them, or ask the user to fill them in.");
        }
        const root = workspace();
        const lines = content ? content.split("\n").length : 0;
        const allowed = await approve({
          toolName: call.name,
          label: `Write ${rel}`,
          detail: `${rel} (${bytes} bytes, ${lines} line${lines === 1 ? "" : "s"}) in ${root.path}`,
          risk: "write",
          workspace: root,
          fullContent: content,
        });
        if (!allowed) return denied(`Write ${rel}`);
        if (ctx.signal.aborted) throw new Error("Stopped.");
        const target = recheckWorkspace(root);
        const result = await applyWorkspaceEdit(target.path, rel, content);
        return {
          ok: true,
          summary: result.created ? `Created ${result.path}` : `Updated ${result.path}`,
          content: JSON.stringify({ ok: true, path: result.path, created: result.created }),
        };
      }

      case "workspace_run_command": {
        const command = str("command").trim();
        if (!command) throw new Error("Command cannot be empty.");
        if (command.length > MAX_COMMAND_CHARS) throw new Error("Command is too long.");
        assertCommandAllowed(command);
        const root = workspace();
        const risk = classifyCommandRisk(command);
        // The user sees and approves the complete command, never a shortened label. Commands are
        // always approved one at a time: a session grant could let any later command run unseen.
        const allowed = await approve({
          toolName: call.name, label: "Run command", detail: command, risk: "command", workspace: root, oneTime: true,
          ...(risk.highRisk ? { highRisk: true, highRiskReason: risk.reason } : {}),
        });
        if (!allowed) return denied("Run command");
        if (ctx.signal.aborted) throw new Error("Stopped.");
        const target = recheckWorkspace(root);
        const res = await runWorkspaceCommand(target.path, command, ctx.signal);
        return {
          ok: res.exitCode === 0,
          summary: `Exit ${res.exitCode}`,
          content: JSON.stringify({ ok: res.exitCode === 0, ...res }),
        };
      }

      case "browser_open": {
        const url = str("url").trim();
        const html = str("html");
        if (!url && !html.trim()) throw new Error("url or html is required.");
        if (html.trim() && isPlaceholderHtml(html)) throw new Error(PLACEHOLDER_HTML_ERROR);
        if (!html.trim() && url) {
          const blocked = await requireExternalUrlApproval(url, "Open web page in preview");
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
        if (text === null) throw new Error("text is required.");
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
        if (!expression) throw new Error("expression is required.");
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
        if (width === undefined || height === undefined) throw new Error("width and height are required.");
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
        if (!url) throw new Error("url is required.");
        const blocked = await requireExternalUrlApproval(url, "Open URL on device");
        if (blocked) return blocked;
        await devices().openUrl(id, url, deviceOptions());
        return { ok: true, summary: "Opened URL", content: JSON.stringify({ ok: true, deviceId: id, url }) };
      }

      case "device_tap": {
        const id = deviceId();
        const x = num("x");
        const y = num("y");
        if (x === undefined || y === undefined) throw new Error("x and y are required.");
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
        if (text === null) throw new Error("text is required.");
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
        if (category !== undefined && !isMemoryCategory(category)) throw new Error('category must be "preferences" or "notes".');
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
          if (!match) throw new Error("match or id is required.");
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
            if (!category) throw new Error('category is required for add ("preferences" or "notes").');
            const content = validateMemoryContent(args.content);
            checkRoom(category, content);
            change = {
              label: "Save to memory",
              detail: `Add to ${category}: ${content}`,
              fullContent: content,
              commit: () => {
                const entry = store.add(category, content);
                ctx.onMemoryUpdated?.({ action: "add", entry });
                return { ok: true, summary: "Saved to memory", content: JSON.stringify({ ok: true, saved: entry.content, id: entry.id, note: "Applies from the next chat." }) };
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
            throw new Error('action must be "add", "patch" or "remove".');
          }
          // Memory reaches every future chat, so the user confirms each change, one at a time.
          const allowed = await approve({
            toolName: call.name, label: change.label, detail: change.detail, risk: "write", oneTime: true, fullContent: change.fullContent,
          });
          if (!allowed) return denied(change.label);
          if (ctx.signal.aborted) throw new Error("Stopped.");
          if (!memoryOn()) throw new Error("Memory was turned off before the change was saved, so nothing was saved.");
          return change.commit();
        } catch (error) {
          if (error instanceof MemoryValidationError) throw new Error(error.message);
          throw error;
        }
      }

      case "search_past_chats": {
        if (!ctx.caps.pastChatsAvailable || !ctx.searchPastChats) throw new Error("Past chat search is not available.");
        const conversationId = str("conversationId").trim();
        const messageId = str("messageId").trim();
        const reading = Boolean(conversationId || messageId);
        if (reading && (!conversationId || !messageId || !ctx.readPastChat)) throw new Error("conversationId and messageId are both required.");
        const query = str("query").trim().slice(0, 200);
        if (!reading && !query) throw new Error("query is required.");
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
        const hits = ctx.searchPastChats(query, limit).map((hit) => ({
          ...hit, conversationTitle: redactSecrets(hit.conversationTitle).text, snippet: redactSecrets(hit.snippet).text,
        }));
        ctx.onPastChatsAccessed?.();
        return {
          ok: true,
          summary: `${hits.length} match${hits.length === 1 ? "" : "es"}`,
          content: JSON.stringify({ ok: true, hits }),
        };
      }

      case "load_workflow": {
        if (!ctx.caps.workflowsAvailable || !ctx.findWorkflow) throw new Error("No saved workflows are available.");
        const name = str("name").trim();
        const query = str("query").trim();
        const rawOffset = num("offset");
        const offset = rawOffset === undefined ? 0 : Math.max(0, Math.floor(rawOffset));
        if (!name && !query) throw new Error("name or query is required.");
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
        const exact = name ? ctx.findWorkflow(name) : undefined;
        if (exact) return full(exact);
        // Not an exact name: search every saved workflow, including ones past the inline index.
        const all = ctx.listWorkflows?.() ?? [];
        const matches = matchWorkflows(all, query || name);
        if (matches.length === 1) return full(matches[0]!);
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
        if (!question) throw new Error("question is required.");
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
    return {
      ok: false,
      summary: msg.slice(0, 80),
      content: JSON.stringify({ ok: false, error: msg }),
    };
  }
}
