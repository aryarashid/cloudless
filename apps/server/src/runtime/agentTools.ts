import { exec } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import { readFile } from "node:fs/promises";
import net from "node:net";
import { extname } from "node:path";
import vm from "node:vm";
import type { GeneratedImage } from "@cloudless/shared";
import type { IImageRuntime, ToolCallRecord, ToolDefinition } from "../engineTypes.js";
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

/* ------------------------------------------------------------------------ */
/* Capability Awareness & Tool Schemas                                      */
/* ------------------------------------------------------------------------ */

export interface AgentCapabilities {
  imageAvailable: boolean;
  webAccessEnabled: boolean;
  workspacePath: string | null;
}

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
            "Fetch a public web page and convert its main content to clean Markdown (local Firecrawl-style reader).",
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
      `- Connected Workspace: A local folder is connected (${caps.workspacePath}). Use workspace_list_files, workspace_read_file, workspace_write_file, and workspace_run_command to inspect, edit, and test real project files.`,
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

export type DnsLookupFn = (hostname: string) => Promise<Array<{ address: string }>>;

export async function assertPublicUrl(
  rawUrl: string,
  lookupFn: DnsLookupFn = (host) => lookup(host, { all: true }),
): Promise<URL> {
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
  if (net.isIP(host)) {
    if (isPrivateOrReservedIp(host)) {
      throw new Error("Private or reserved IP addresses cannot be fetched.");
    }
    return parsed;
  }
  const resolved = await lookupFn(host);
  if (!resolved.length) throw new Error("Hostname could not be resolved.");
  for (const record of resolved) {
    if (isPrivateOrReservedIp(record.address)) {
      throw new Error("Hostname resolves to a private or reserved IP address.");
    }
  }
  return parsed;
}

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

export function htmlToMarkdown(html: string, maxChars = 10_000): { title: string; markdown: string } {
  const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const title = titleMatch ? decodeHtmlEntities(titleMatch[1]!.replace(/\s+/g, " ").trim()) : "";

  // Prefer <main> or <article> when present for cleaner Firecrawl-like output.
  const mainMatch = /<(?:main|article)\b[^>]*>([\s\S]*?)<\/(?:main|article)>/i.exec(html);
  const bodyMatch = /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(html);
  let chunk = mainMatch?.[1] ?? bodyMatch?.[1] ?? html;

  // Strip non-content tags.
  chunk = chunk
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style|noscript|svg|iframe|canvas|template|nav|footer|aside)\b[^>]*>[\s\S]*?<\/\1>/gi, "\n");

  // Preserve code blocks, headings, links, list items, and paragraphs cleanly.
  chunk = chunk
    .replace(/<pre\b[^>]*>\s*(?:<code\b[^>]*>)?([\s\S]*?)(?:<\/code>)?\s*<\/pre>/gi, (_m, code: string) => {
      const plain = decodeHtmlEntities(code.replace(/<[^>]+>/g, ""));
      return `\n\n\`\`\`\n${plain.trim()}\n\`\`\`\n\n`;
    })
    .replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, level: string, inner: string) => {
      const text = decodeHtmlEntities(inner.replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();
      return text ? `\n\n${"#".repeat(Number(level))} ${text}\n\n` : "";
    })
    .replace(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_m, href: string, inner: string) => {
      const text = decodeHtmlEntities(inner.replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();
      if (!text) return "";
      return /^https?:\/\//i.test(href) ? `[${text}](${href})` : text;
    })
    .replace(/<li\b[^>]*>([\s\S]*?)<\/li>/gi, (_m, inner: string) => {
      const text = decodeHtmlEntities(inner.replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();
      return text ? `\n- ${text}` : "";
    })
    .replace(/<(?:br|hr)\s*\/?>/gi, "\n")
    .replace(/<\/(?:p|div|section|tr|blockquote)>/gi, "\n\n")
    .replace(/<t[dh]\b[^>]*>/gi, " | ")
    .replace(/<[^>]+>/g, "");

  let markdown = decodeHtmlEntities(chunk)
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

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

async function runWebFetch(
  rawUrl: string,
  maxChars = 10_000,
  signal?: AbortSignal,
): Promise<{ url: string; title: string; markdown: string; source: "firecrawl" | "builtin" }> {
  const target = await assertPublicUrl(rawUrl);

  // Optional local self-hosted Firecrawl support if the user runs it on loopback.
  const firecrawlBase = process.env.CLOUDLESS_FIRECRAWL_URL?.trim();
  if (firecrawlBase) {
    try {
      const fcUrl = new URL("/v1/scrape", firecrawlBase);
      if (fcUrl.hostname === "127.0.0.1" || fcUrl.hostname === "localhost" || fcUrl.hostname === "::1") {
        const timeout = AbortSignal.timeout(12_000);
        const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
        const fcRes = await fetch(fcUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ url: target.href, formats: ["markdown"] }),
          signal: combined,
        });
        if (fcRes.ok) {
          const payload = (await fcRes.json()) as { data?: { markdown?: string; metadata?: { title?: string } } };
          const md = payload.data?.markdown?.trim();
          if (md) {
            const limit = Math.min(Math.max(1000, maxChars), 20_000);
            return {
              url: target.href,
              title: payload.data?.metadata?.title ?? "",
              markdown: md.length > limit ? `${md.slice(0, limit).trimEnd()}\n\n[Truncated]` : md,
              source: "firecrawl",
            };
          }
        }
      }
    } catch {
      // Fall back cleanly to the built-in zero-setup Markdown extractor.
    }
  }

  let currentUrl = target;
  for (let redirects = 0; redirects < 4; redirects++) {
    const timeout = AbortSignal.timeout(12_000);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const response = await fetch(currentUrl, {
      redirect: "manual",
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; CloudlessLocalAI/1.0)",
        Accept: "text/html,text/plain,application/json;q=0.9,*/*;q=0.5",
      },
      signal: combined,
    });
    if (response.status >= 300 && response.status < 400) {
      const loc = response.headers.get("location");
      if (!loc) throw new Error("Redirect without Location header.");
      currentUrl = await assertPublicUrl(new URL(loc, currentUrl).href);
      continue;
    }
    if (!response.ok) throw new Error(`HTTP ${response.status} fetching ${currentUrl.href}.`);
    const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
    const reader = response.body?.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    const maxBytes = 2 * 1024 * 1024;
    if (reader) {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel();
          break;
        }
        chunks.push(value);
      }
    }
    const text = Buffer.concat(chunks).toString("utf8");
    if (contentType.includes("text/plain") || contentType.includes("application/json")) {
      const limit = Math.min(Math.max(1000, maxChars), 20_000);
      return {
        url: currentUrl.href,
        title: "",
        markdown: text.length > limit ? `${text.slice(0, limit)}\n\n[Truncated]` : text,
        source: "builtin",
      };
    }
    const { title, markdown } = htmlToMarkdown(text, maxChars);
    return { url: currentUrl.href, title, markdown, source: "builtin" };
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

/**
 * Replaces `/api/images/<id>` references in sandboxed HTML frames with inline `data:image/...;base64,...`
 * URIs so generated local images render cleanly inside strict `default-src 'none'; img-src data:` frames.
 */
export async function inlineLocalVisualImages(
  html: string,
  imageRuntime: IImageRuntime | undefined,
): Promise<string> {
  if (!imageRuntime || !html.includes("/api/images/")) return html;
  const refRe = /\/api\/images\/([a-zA-Z0-9_-]{4,120})/g;
  const ids = new Set<string>();
  let match: RegExpExecArray | null;
  while ((match = refRe.exec(html)) !== null) {
    if (match[1]) ids.add(match[1]);
  }
  if (ids.size === 0) return html;

  const replacements = new Map<string, string>();
  let totalBytes = 0;
  const maxTotalBytes = 12 * 1024 * 1024;
  for (const id of ids) {
    const filePath = imageRuntime.getImagePath(id);
    if (!filePath) continue;
    try {
      const buf = await readFile(filePath);
      if (totalBytes + buf.byteLength > maxTotalBytes) continue;
      totalBytes += buf.byteLength;
      const ext = extname(filePath).toLowerCase();
      const mime = ext === ".jpg" || ext === ".jpeg" ? "image/jpeg" : ext === ".webp" ? "image/webp" : "image/png";
      replacements.set(`/api/images/${id}`, `data:${mime};base64,${buf.toString("base64")}`);
    } catch {
      // Leave unresolvable image paths unchanged.
    }
  }
  if (replacements.size === 0) return html;
  return html.replace(refRe, (full) => replacements.get(full) ?? full);
}

/* ------------------------------------------------------------------------ */
/* Workspace Safe Command Runner & Tool Dispatcher                          */
/* ------------------------------------------------------------------------ */

const BLOCKED_COMMAND_PATTERNS = [
  /\bsudo\b/i,
  /\brm\s+-[a-z]*r[a-z]*f\s+\/(?:\s|$)/i,
  /\b(?:mkfs|dd\s+if=|shutdown|reboot|halt|diskutil\s+erase)\b/i,
];

function runWorkspaceCommand(
  cwd: string,
  command: string,
  signal?: AbortSignal,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const trimmed = command.trim();
  if (!trimmed) throw new Error("Command cannot be empty.");
  for (const pattern of BLOCKED_COMMAND_PATTERNS) {
    if (pattern.test(trimmed)) {
      throw new Error("That command is blocked for safety.");
    }
  }
  return new Promise((resolve) => {
    const child = exec(
      trimmed,
      { cwd, timeout: 30_000, maxBuffer: 256 * 1024, windowsHide: true },
      (error, stdout, stderr) => {
        const code = error && typeof error.code === "number" ? error.code : error ? 1 : 0;
        resolve({
          exitCode: code,
          stdout: String(stdout ?? "").slice(0, 8_000),
          stderr: String(stderr ?? "").slice(0, 4_000),
        });
      },
    );
    if (signal) {
      const onAbort = () => child.kill("SIGTERM");
      signal.addEventListener("abort", onAbort, { once: true });
      child.once("close", () => signal.removeEventListener("abort", onAbort));
    }
  });
}

export function describeToolCall(call: ToolCallRecord): { label: string; detail?: string } {
  let args: Record<string, unknown> = {};
  try {
    args = JSON.parse(call.arguments) as Record<string, unknown>;
  } catch {
    // Ignore malformed arguments; execution will report the parse error.
  }
  const str = (key: string) => (typeof args[key] === "string" ? args[key]!.trim() : "");
  switch (call.name) {
    case "generate_image":
      return { label: "Generating image", detail: str("prompt").slice(0, 80) || undefined };
    case "verify_html":
      return { label: "Checking HTML" };
    case "web_search":
      return { label: "Searching web", detail: str("query").slice(0, 80) || undefined };
    case "web_fetch":
      return { label: "Reading webpage", detail: str("url").slice(0, 80) || undefined };
    case "workspace_list_files":
      return { label: "Listing workspace files" };
    case "workspace_read_file":
      return { label: "Reading file", detail: str("path") || undefined };
    case "workspace_write_file":
      return { label: "Writing file", detail: str("path") || undefined };
    case "workspace_run_command":
      return { label: "Running command", detail: str("command").slice(0, 80) || undefined };
    default:
      return { label: call.name };
  }
}

export interface ToolExecutionContext {
  caps: AgentCapabilities;
  imageRuntime?: IImageRuntime;
  signal: AbortSignal;
  generatedImages: GeneratedImage[];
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
}

export async function executeAgentTool(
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

  try {
    switch (call.name) {
      case "generate_image": {
        if (!ctx.caps.imageAvailable || !ctx.imageRuntime) {
          throw new Error("Local image generation is not available on this computer.");
        }
        const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
        if (!prompt) throw new Error("prompt is required.");
        const width = typeof args.width === "number" && Number.isFinite(args.width)
          ? Math.min(1024, Math.max(512, Math.round(args.width / 64) * 64))
          : undefined;
        const height = typeof args.height === "number" && Number.isFinite(args.height)
          ? Math.min(1024, Math.max(512, Math.round(args.height / 64) * 64))
          : undefined;
        const image = await ctx.imageRuntime.generateImage({
          prompt,
          width,
          height,
          signal: ctx.signal,
          onStatus: ctx.onImageStatus,
        });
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
        const html = typeof args.html === "string" ? args.html : "";
        const report = verifyHtmlDocument(html, (id) => Boolean(ctx.imageRuntime?.getImagePath(id)));
        return {
          ok: report.ok,
          summary: report.summary,
          content: JSON.stringify(report),
        };
      }

      case "web_search": {
        if (!ctx.caps.webAccessEnabled) {
          throw new Error("Web access is turned off in Cloudless Settings.");
        }
        const query = typeof args.query === "string" ? args.query.trim() : "";
        if (!query) throw new Error("query is required.");
        const maxResults = typeof args.maxResults === "number" ? args.maxResults : 5;
        const results = await runWebSearch(query, maxResults, ctx.signal);
        return {
          ok: true,
          summary: `${results.length} result${results.length === 1 ? "" : "s"}`,
          content: JSON.stringify({ ok: true, query, results }),
        };
      }

      case "web_fetch": {
        if (!ctx.caps.webAccessEnabled) {
          throw new Error("Web access is turned off in Cloudless Settings.");
        }
        const url = typeof args.url === "string" ? args.url.trim() : "";
        if (!url) throw new Error("url is required.");
        const maxChars = typeof args.maxChars === "number" ? args.maxChars : 10_000;
        const page = await runWebFetch(url, maxChars, ctx.signal);
        return {
          ok: true,
          summary: page.title ? page.title.slice(0, 60) : "Page loaded",
          content: JSON.stringify({ ok: true, ...page }),
        };
      }

      case "workspace_list_files": {
        if (!ctx.caps.workspacePath) throw new Error("No workspace folder is connected.");
        const entries = await listWorkspaceTree(ctx.caps.workspacePath);
        return {
          ok: true,
          summary: `${entries.length} entries`,
          content: JSON.stringify({ ok: true, entries: entries.slice(0, 200) }),
        };
      }

      case "workspace_read_file": {
        if (!ctx.caps.workspacePath) throw new Error("No workspace folder is connected.");
        const rel = typeof args.path === "string" ? args.path.trim() : "";
        if (!rel) throw new Error("path is required.");
        const file = await readWorkspaceFile(ctx.caps.workspacePath, rel);
        return {
          ok: true,
          summary: `${file.path} (${file.size} B)`,
          content: JSON.stringify({ ok: true, ...file }),
        };
      }

      case "workspace_write_file": {
        if (!ctx.caps.workspacePath) throw new Error("No workspace folder is connected.");
        const rel = typeof args.path === "string" ? args.path.trim() : "";
        const content = typeof args.content === "string" ? args.content : null;
        if (!rel || content === null) throw new Error("path and content are required.");
        const result = await applyWorkspaceEdit(ctx.caps.workspacePath, rel, content);
        return {
          ok: true,
          summary: result.created ? `Created ${result.path}` : `Updated ${result.path}`,
          content: JSON.stringify({ ok: true, path: result.path, created: result.created }),
        };
      }

      case "workspace_run_command": {
        if (!ctx.caps.workspacePath) throw new Error("No workspace folder is connected.");
        const command = typeof args.command === "string" ? args.command : "";
        const res = await runWorkspaceCommand(ctx.caps.workspacePath, command, ctx.signal);
        return {
          ok: res.exitCode === 0,
          summary: `Exit ${res.exitCode}`,
          content: JSON.stringify({ ok: res.exitCode === 0, ...res }),
        };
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
