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
import type { BrowserPreviewSnapshot, GeneratedImage } from "@cloudless/shared";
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

  return tools;
}

export function buildCapabilityGuidance(caps: AgentCapabilities): string {
  const lines: string[] = [
    "Cloudless Runtime Capabilities:",
    "- You are running inside Cloudless, which includes a live Workbench pane that renders fenced ```html index.html files automatically in a sandboxed browser preview.",
    "- Keep HTML/CSS/JS self-contained (inline styles, inline scripts, system fonts) because the Workbench sandbox blocks external CDN requests.",
  ];
  if (caps.imageAvailable) {
    lines.push(
      '- Local Image Studio: You CAN generate real images using the `generate_image` tool. When building or improving a website/app that needs custom imagery, call `generate_image` for each image and embed the returned `/api/images/<id>` URL directly in `<img src="/api/images/<id>" alt="...">`. Cloudless automatically embeds those local images inside the Workbench preview and exported HTML.',
    );
  }
  lines.push(
    "- Verification: Call `verify_html` to check your HTML/JS for syntax errors, missing element IDs, and broken image URLs, and fix any issues before finishing.",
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
      "- Browser Preview: Use browser_open, browser_snapshot, browser_click, browser_type, browser_evaluate, and browser_resize to load pages, test interactions, and check layout at different widths. Fix any console errors or broken images you find.",
    );
  }
  if (caps.deviceBridgeAvailable) {
    lines.push(
      "- Devices: Use device_list, device_boot, device_open_url, device_tap, device_input_text, device_screenshot, and device_shutdown to test on local iOS Simulators and Android Emulators.",
    );
  }
  if (caps.subagentsAvailable) {
    lines.push(
      "- Local Subagents: For focused side work (researching a question, reviewing files, checking a page), call `delegate_subagent`. For 2-4 independent sub-tasks, call `run_agent_swarm`. Each subagent starts with a fresh context, so write complete, self-contained task instructions. Subagents return short summaries; you stay responsible for the final answer.",
    );
  }
  lines.push(
    "- Never tell the user you cannot generate images, verify HTML, or access the web when those tools are listed above. Use the tools directly and iterate until the work is genuinely complete.",
  );
  return lines.join("\n");
}

/* ------------------------------------------------------------------------ */
/* SSRF Guard, Web Search, and Local HTML-to-Markdown Reader                */
/* ------------------------------------------------------------------------ */

export function isPrivateOrReservedIp(ip: string): boolean {
  const clean = ip.trim().toLowerCase();
  if (clean.startsWith("::ffff:")) {
    const mapped = clean.slice(7);
    if (net.isIPv4(mapped)) return isPrivateOrReservedIp(mapped);
  }
  if (net.isIPv4(clean)) {
    const parts = clean.split(".").map((part) => Number.parseInt(part, 10));
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
    const [a, b] = parts as [number, number, number, number];
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a >= 224) return true; // Multicast / reserved
    return false;
  }
  if (net.isIPv6(clean)) {
    if (clean === "::" || clean === "::1") return true;
    const firstHextet = clean.split(":")[0] || "";
    const value = Number.parseInt(firstHextet, 16);
    if (!Number.isFinite(value)) return true;
    if ((value & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
    if ((value & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((value & 0xff00) === 0xff00) return true; // multicast
    return false;
  }
  return true;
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
  const html = rawHtml.length > MAX_HTML_TO_MARKDOWN_INPUT ? rawHtml.slice(0, MAX_HTML_TO_MARKDOWN_INPUT) : rawHtml;
  // ASCII-only fold: String#toLowerCase can change length (e.g. "İ"), which would break offsets.
  const lower = asciiLowerCase(html);

  let title = "";
  const titleRange = elementRange(html, lower, ["title"]);
  if (titleRange) {
    title = decodeHtmlEntities(collapseWhitespace(html.slice(titleRange[0], Math.min(titleRange[1], titleRange[0] + 4_096))).trim());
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
  let markdown = kept.join("\n").trim();

  const limit = Math.min(Math.max(1000, maxChars), 20_000);
  if (markdown.length > limit) {
    markdown = `${markdown.slice(0, limit).trimEnd()}\n\n[Truncated to ${limit} characters]`;
  }
  return { title, markdown };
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
): Promise<{ url: string; title: string; markdown: string; source: "builtin" }> {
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
    if (contentType.includes("text/plain") || contentType.includes("application/json")) {
      return {
        url: current.url.href,
        title: "",
        markdown: text.length > limit ? `${text.slice(0, limit)}\n\n[Truncated]` : text,
        source: "builtin",
      };
    }
    const { title, markdown } = htmlToMarkdown(text, maxChars);
    return { url: current.url.href, title, markdown, source: "builtin" };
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

export function verifyHtmlDocument(
  html: string,
  hasLocalImage: (imageId: string) => boolean = () => true,
): HtmlVerificationResult {
  const issues: string[] = [];
  const warnings: string[] = [];

  if (!html.trim()) {
    return { ok: false, issues: ["HTML document is empty."], warnings, summary: "Empty HTML." };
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
    if (/\btype\s*=\s*["'](?:application\/(?:ld\+)?json|importmap)["']/i.test(attrs)) continue;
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

const BLOCKED_COMMAND_PATTERNS = [
  /\bsudo\b/i,
  /\brm\s+-[a-z]*r[a-z]*f\s+\/(?:\s|$)/i,
  /\b(?:mkfs|dd\s+if=|shutdown|reboot|halt|diskutil\s+erase)\b/i,
];

function assertCommandAllowed(command: string): void {
  for (const pattern of BLOCKED_COMMAND_PATTERNS) {
    if (pattern.test(command)) {
      throw new Error("That command is blocked for safety.");
    }
  }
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
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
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
    const collect = (target: Buffer[]) => (chunk: Buffer) => {
      if (outputBytes >= COMMAND_MAX_OUTPUT_BYTES) return;
      const room = COMMAND_MAX_OUTPUT_BYTES - outputBytes;
      target.push(chunk.byteLength > room ? chunk.subarray(0, room) : chunk);
      outputBytes += Math.min(chunk.byteLength, room);
      if (outputBytes >= COMMAND_MAX_OUTPUT_BYTES) terminate("output");
    };
    child.stdout?.on("data", collect(stdout));
    child.stderr?.on("data", collect(stderr));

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
      resolve({
        exitCode,
        stdout: Buffer.concat(stdout).toString("utf8").slice(0, 8_000),
        stderr: `${Buffer.concat(stderr).toString("utf8")}${extraError}${note}`.slice(-4_000),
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
    default:
      return { label: call.name };
  }
}

export type ApprovalDecision = "allow" | "allow_session" | "deny";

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
  /** The pinned workspace this approval is for. Grants never carry over to another folder. */
  workspace?: WorkspaceIdentity;
  /** The complete proposed file content, so nothing in the change is hidden from the user. */
  fullContent?: string;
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

function compactSnapshot(snapshot: BrowserPreviewSnapshot): Record<string, unknown> {
  return {
    url: snapshot.url,
    title: snapshot.title,
    width: snapshot.width,
    height: snapshot.height,
    mode: snapshot.mode,
    consoleErrors: snapshot.consoleErrors.slice(0, 10),
    pageErrors: snapshot.pageErrors.slice(0, 10),
    failedRequests: snapshot.failedRequests.slice(0, 10),
    brokenImages: snapshot.brokenImages,
    overflowX: snapshot.overflowX,
    interactiveElements: snapshot.interactiveElements.slice(0, 40),
    textPreview: snapshot.textPreview.slice(0, 2_000),
    ...(snapshot.screenshotUrl ? { screenshotUrl: snapshot.screenshotUrl } : {}),
  };
}

function snapshotSummary(snapshot: BrowserPreviewSnapshot): string {
  const errors = snapshot.consoleErrors.length + snapshot.pageErrors.length;
  const parts = [snapshot.title || snapshot.url || "Preview"];
  if (errors) parts.push(`${errors} error${errors === 1 ? "" : "s"}`);
  if (snapshot.brokenImages) parts.push(`${snapshot.brokenImages} broken image${snapshot.brokenImages === 1 ? "" : "s"}`);
  return parts.join(" · ").slice(0, 80);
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
        const query = str("query").trim();
        if (!query) throw new Error("query is required.");
        const results = await webRead((signal) => runWebSearch(query, num("maxResults") ?? 5, signal));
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
        const page = await webRead((signal) => runWebFetch(url, num("maxChars") ?? 10_000, signal));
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
        return {
          ok: true,
          summary: `${file.path} (${file.size} B)`,
          content: JSON.stringify({ ok: true, ...file }),
        };
      }

      case "workspace_write_file": {
        const rel = str("path").trim();
        const content = typeof args.content === "string" ? args.content : null;
        if (!rel || content === null) throw new Error("path and content are required.");
        const bytes = Buffer.byteLength(content, "utf8");
        // Refuse before asking: the user is never shown a change that could not be written.
        if (bytes > MAX_WORKSPACE_WRITE_BYTES) throw new Error("Workspace files must be at most 512 KB.");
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
        // The user sees and approves the complete command, never a shortened label.
        const allowed = await approve({ toolName: call.name, label: "Run command", detail: command, risk: "command", workspace: root });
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
        const { controller, options } = await browser();
        const snapshot = await controller.open({
          ...(html.trim() ? { html } : { url }),
          width: num("width"),
          height: num("height"),
          // Agents never get the user's direct-navigation privileges.
          userInitiated: false,
          ...options,
        });
        return previewOutcome(snapshot);
      }

      case "browser_snapshot": {
        const { controller, options } = await browser();
        return previewOutcome(await controller.snapshot(options));
      }

      case "browser_click": {
        const expectedSessionId = requireSessionId();
        const selector = await resolveSelector();
        const { controller, options } = await browser();
        return previewOutcome(await controller.click(selector, { expectedSessionId, ...options }));
      }

      case "browser_type": {
        const text = typeof args.text === "string" ? args.text : null;
        if (text === null) throw new Error("text is required.");
        const expectedSessionId = requireSessionId();
        const selector = await resolveSelector();
        const { controller, options } = await browser();
        return previewOutcome(await controller.type(selector, text, typeof args.clear === "boolean" ? args.clear : true, {
          expectedSessionId,
          ...options,
        }));
      }

      case "browser_evaluate": {
        const expression = str("expression").trim();
        if (!expression) throw new Error("expression is required.");
        const expectedSessionId = requireSessionId();
        const { controller, options } = await browser();
        const { value } = await controller.evaluate(expression, { expectedSessionId, ...options });
        let rendered: string;
        try {
          rendered = JSON.stringify(value) ?? "undefined";
        } catch {
          rendered = String(value);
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
        await devices().openUrl(id, url, deviceOptions());
        return { ok: true, summary: "Opened URL", content: JSON.stringify({ ok: true, deviceId: id, url }) };
      }

      case "device_tap": {
        const id = deviceId();
        const x = num("x");
        const y = num("y");
        if (x === undefined || y === undefined) throw new Error("x and y are required.");
        await devices().tap(id, x, y, deviceOptions());
        return { ok: true, summary: `Tapped ${Math.round(x)}, ${Math.round(y)}`, content: JSON.stringify({ ok: true }) };
      }

      case "device_input_text": {
        const id = deviceId();
        const text = typeof args.text === "string" ? args.text : null;
        if (text === null) throw new Error("text is required.");
        await devices().inputText(id, text, deviceOptions());
        return { ok: true, summary: "Typed text", content: JSON.stringify({ ok: true }) };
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
