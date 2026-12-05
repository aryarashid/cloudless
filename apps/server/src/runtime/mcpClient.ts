import type { Readable, Writable } from "node:stream";

/**
 * A small client for a connection that talks over its standard input and output: one JSON-RPC 2.0
 * message per line (https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/stdio).
 * It lists tools and calls them. It offers the program nothing else: no sampling, no questions to
 * the person, no folders.
 *
 * Two generations of programs exist, and this client speaks to both:
 *
 * - The 2026-07-28 revision has no handshake. Every request carries the version and what the
 *   client can do in `params._meta`, and `server/discover` says which versions the program knows
 *   (https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning and
 *   https://modelcontextprotocol.io/specification/2026-07-28/server/discover).
 * - Earlier revisions start with `initialize` and `notifications/initialized`
 *   (https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle).
 *
 * The start follows the rule in the versioning page: ask `server/discover` first. A discover
 * result means the new generation. Any other error, or no answer after a short wait, means the
 * old one, and the client sends `initialize`.
 *
 * Nothing here logs, and no error it throws holds what the program wrote, except the message of
 * an error the program itself returned for a call.
 */

export const MCP_MODERN_VERSION = "2026-07-28";
/** Handshake revisions this client can speak, newest first. */
export const MCP_LEGACY_VERSIONS: readonly string[] = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

const VERSION_KEY = "io.modelcontextprotocol/protocolVersion";
const CAPABILITIES_KEY = "io.modelcontextprotocol/clientCapabilities";
const CLIENT_INFO_KEY = "io.modelcontextprotocol/clientInfo";
/** "Unsupported protocol version" in the 2026-07-28 revision. Its `data.supported` lists what the program knows. */
const UNSUPPORTED_VERSION = -32022;
const METHOD_NOT_FOUND = -32601;

export const MCP_LIMITS = Object.freeze({
  /** A longer line from the program is thrown away unread. */
  lineBytes: 4 * 1024 * 1024,
  /** Tools kept from one program. */
  tools: 200,
  /** Pages of `tools/list` followed. */
  pages: 25,
  toolNameChars: 128,
  descriptionChars: 2_000,
  /** A tool whose description of its input is larger than this is left out. */
  schemaChars: 20_000,
  /** Characters kept of an error message the program returned. */
  errorChars: 400,
});

export interface McpTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface McpToolList {
  tools: McpTool[];
  /** Tools the program listed that were left out: over a limit, or malformed. */
  skipped: number;
}

export interface McpCallResult {
  /** The text items, joined. */
  text: string;
  /** The program said the call failed. */
  isError: boolean;
  /** Items that were not text (pictures, sound, links) and were left out, by kind. */
  dropped: Record<string, number>;
}

export type McpFailure =
  /** No answer in time. */
  | "timeout"
  /** The caller's signal fired. */
  | "aborted"
  /** The program's output ended, or the client was closed. */
  | "closed"
  /** The program answered with something the protocol does not allow. */
  | "protocol"
  /** The program speaks no version this client does. */
  | "version"
  /** The program wants something from the person or the app before it finishes. */
  | "input"
  /** One answer was larger than the client reads. */
  | "too_large"
  /** The program returned a JSON-RPC error. `message` is the program's own. */
  | "rpc";

export class McpError extends Error {
  constructor(readonly failure: McpFailure, message: string, readonly code?: number, readonly data?: unknown) {
    super(message);
    this.name = "McpError";
  }
}

export interface McpClientOptions {
  /** The program's standard output. */
  input: Readable;
  /** The program's standard input. */
  output: Writable;
  clientInfo: { name: string; version: string };
  /** How long to wait for `server/discover` before also sending `initialize`. */
  probeMs: number;
  maxLineBytes?: number;
  /** Called for a notification the program sent, e.g. `notifications/tools/list_changed`. */
  onNotification?: (method: string) => void;
  /** Called once, when the client closes: the program's output ended, a pipe failed, or `close` was called. */
  onClose?: () => void;
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: McpError) => void;
  /** Stops waiting without settling and without telling the program. */
  drop: () => void;
}

interface RequestOptions {
  timeoutMs: number;
  signal?: AbortSignal;
  /** False for `initialize`, which the older revisions say must not be cancelled. */
  cancellable?: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Text the program wrote, made safe to show on one line. */
function plain(text: unknown, max: number): string {
  // eslint-disable-next-line no-control-regex
  return (typeof text === "string" ? text : "").replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, max);
}

export class McpClient {
  /** Which generation the program turned out to be. Null until `start` finished. */
  era: "modern" | "legacy" | null = null;
  /** The version in use. */
  version = "";
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private closed: McpError | null = null;
  private chunks: Buffer[] = [];
  private buffered = 0;
  /** True while the rest of an over-long line is being thrown away. */
  private skipping = false;
  private readonly maxLineBytes: number;
  private readonly onData = (chunk: Buffer) => this.read(chunk);
  private readonly onEnd = () => this.close();
  private readonly onStreamError = () => this.close();

  constructor(private readonly options: McpClientOptions) {
    this.maxLineBytes = options.maxLineBytes ?? MCP_LIMITS.lineBytes;
    options.input.on("data", this.onData);
    options.input.once("end", this.onEnd);
    options.input.once("close", this.onEnd);
    options.input.on("error", this.onStreamError);
    options.output.on("error", this.onStreamError);
  }

  /** Finds out which generation the program is and gets it ready. Rejects with an `McpError`. */
  async start(timeoutMs: number, signal?: AbortSignal): Promise<void> {
    const started = Date.now();
    type Outcome = { from: "discover" | "initialize"; value?: unknown; error?: McpError };
    const sent: number[] = [];
    const ask = (from: Outcome["from"], method: string, params: Record<string, unknown>, cancellable: boolean): Promise<Outcome> => {
      const { id, promise } = this.send(method, params, { timeoutMs: Math.max(1, timeoutMs - (Date.now() - started)), signal, cancellable });
      sent.push(id);
      return promise.then((value) => ({ from, value }), (error: McpError) => ({ from, error }));
    };
    const discover = ask("discover", "server/discover", this.modernParams({}, MCP_MODERN_VERSION), true);
    let initialize: Promise<Outcome> | null = null;
    // `initialize` is sent once at most. The older revisions say it must not be cancelled.
    const sendInitialize = (version: string) => initialize ??= ask("initialize", "initialize", {
      protocolVersion: version, capabilities: {}, clientInfo: this.options.clientInfo,
    }, false);

    let probeTimer: NodeJS.Timeout | undefined;
    const quiet = new Promise<null>((resolve) => {
      probeTimer = setTimeout(() => resolve(null), Math.min(this.options.probeMs, timeoutMs));
      probeTimer.unref();
    });
    try {
      let discoverDone = false;
      // No answer after a short wait: an older program may be ignoring everything until `initialize`.
      let next: Outcome = await Promise.race([discover, quiet]) ?? await Promise.race([discover, sendInitialize(MCP_LEGACY_VERSIONS[0]!)]);
      for (;;) {
        if (next.from === "discover") {
          discoverDone = true;
          const versions = this.versionsFromDiscover(next);
          if (versions.modern) {
            this.era = "modern";
            this.version = MCP_MODERN_VERSION;
            return;
          }
          // The pipe closed, time ran out or the turn was stopped. Only an error the program sent means "older program".
          if (next.error && next.error.failure !== "rpc") throw next.error;
          if (versions.listed && !versions.legacy) throw new McpError("version", "The program speaks no version this client does.");
          next = await sendInitialize(versions.legacy ?? MCP_LEGACY_VERSIONS[0]!);
          continue;
        }
        if (next.error) {
          // `initialize` was refused. A slow program of the new generation may still answer the first question.
          if (!discoverDone && next.error.failure === "rpc") {
            next = await discover;
            continue;
          }
          throw next.error;
        }
        const version = isRecord(next.value) && typeof next.value.protocolVersion === "string" ? next.value.protocolVersion : "";
        if (!MCP_LEGACY_VERSIONS.includes(version)) throw new McpError("version", "The program speaks no version this client does.");
        this.era = "legacy";
        this.version = version;
        this.notify("notifications/initialized");
        return;
      }
    } finally {
      clearTimeout(probeTimer);
      // Whichever question was not needed is no longer waited for, and the program is not told.
      for (const id of sent) this.pending.get(id)?.drop();
    }
  }

  /** Every tool the program offers, following its pages, up to the limits. */
  async listTools(timeoutMs: number, signal?: AbortSignal): Promise<McpToolList> {
    const tools: McpTool[] = [];
    const seen = new Set<string>();
    let skipped = 0;
    let cursor: string | undefined;
    const started = Date.now();
    for (let page = 0; page < MCP_LIMITS.pages; page += 1) {
      const result = await this.call("tools/list", cursor === undefined ? {} : { cursor }, {
        timeoutMs: Math.max(1, timeoutMs - (Date.now() - started)), signal,
      });
      if (!isRecord(result) || !Array.isArray(result.tools)) throw new McpError("protocol", "The program did not list its tools.");
      for (const raw of result.tools) {
        const tool = readTool(raw);
        if (!tool || seen.has(tool.name) || tools.length >= MCP_LIMITS.tools) {
          skipped += 1;
          continue;
        }
        seen.add(tool.name);
        tools.push(tool);
      }
      const next = result.nextCursor;
      if (typeof next !== "string" || !next || next === cursor) return { tools, skipped };
      cursor = next;
    }
    // More pages than this client follows. What it has is still usable.
    return { tools, skipped };
  }

  /** Runs one tool. A failure the program reports comes back as `isError`. Anything else rejects with an `McpError`. */
  async callTool(name: string, args: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal): Promise<McpCallResult> {
    const result = await this.call("tools/call", { name, arguments: args }, { timeoutMs, signal });
    if (!isRecord(result)) throw new McpError("protocol", "The program's answer was not a result.");
    return readCallResult(result);
  }

  /** Stops listening and fails every request still waiting. Safe to call twice. */
  close(error: McpError = new McpError("closed", "The program stopped.")): void {
    if (this.closed) return;
    this.closed = error;
    this.options.input.off("data", this.onData);
    this.chunks = [];
    this.buffered = 0;
    const waiting = [...this.pending.values()];
    this.pending.clear();
    for (const entry of waiting) entry.reject(error);
    this.options.onClose?.();
  }

  private modernParams(params: Record<string, unknown>, version: string): Record<string, unknown> {
    return {
      ...params,
      _meta: { [VERSION_KEY]: version, [CAPABILITIES_KEY]: {}, [CLIENT_INFO_KEY]: this.options.clientInfo },
    };
  }

  /** What an answer to `server/discover` says about versions. */
  private versionsFromDiscover(outcome: { value?: unknown; error?: McpError }): { modern: boolean; legacy?: string; listed: boolean } {
    let listed: unknown;
    if (outcome.error) {
      if (outcome.error.code !== UNSUPPORTED_VERSION) return { modern: false, listed: false };
      listed = isRecord(outcome.error.data) ? outcome.error.data.supported : undefined;
    } else if (isRecord(outcome.value)) {
      listed = outcome.value.supportedVersions;
    }
    const versions = Array.isArray(listed) ? listed.filter((item): item is string => typeof item === "string") : [];
    return {
      modern: !outcome.error && versions.includes(MCP_MODERN_VERSION),
      legacy: MCP_LEGACY_VERSIONS.find((version) => versions.includes(version)),
      listed: Array.isArray(listed),
    };
  }

  /** A request after the start, in the shape the program's generation wants. */
  private async call(method: string, params: Record<string, unknown>, options: RequestOptions): Promise<unknown> {
    if (this.era === null) throw new McpError("closed", "The program is not ready.");
    if (this.era === "legacy") return this.request(method, params, options);
    const result = await this.request(method, this.modernParams(params, this.version), options);
    // Every result of the new generation says whether it is the whole answer. Absent means it is.
    const type = isRecord(result) ? result.resultType : undefined;
    if (type === "input_required") throw new McpError("input", "The program asked for more input.");
    if (type !== undefined && type !== "complete") throw new McpError("protocol", "The program's answer was of a kind this client does not know.");
    return result;
  }

  private request(method: string, params: Record<string, unknown>, options: RequestOptions): Promise<unknown> {
    return this.send(method, params, options).promise;
  }

  private send(method: string, params: Record<string, unknown>, options: RequestOptions): { id: number; promise: Promise<unknown> } {
    const id = this.nextId++;
    if (this.closed) return { id, promise: Promise.reject(this.closed) };
    if (options.signal?.aborted) return { id, promise: Promise.reject(new McpError("aborted", "Stopped.")) };
    const promise = new Promise<unknown>((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;
      const done = () => {
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
        this.pending.delete(id);
      };
      const giveUp = (error: McpError) => {
        if (!this.pending.has(id)) return;
        done();
        // Tell the program nobody is waiting, so it can stop the work.
        if (options.cancellable !== false) this.notify("notifications/cancelled", { requestId: id, reason: error.failure });
        reject(error);
      };
      const onAbort = () => giveUp(new McpError("aborted", "Stopped."));
      this.pending.set(id, {
        resolve: (value) => { done(); resolve(value); },
        reject: (error) => { done(); reject(error); },
        drop: done,
      });
      timer = setTimeout(() => giveUp(new McpError("timeout", "The program did not answer in time.")), options.timeoutMs);
      timer.unref();
      options.signal?.addEventListener("abort", onAbort, { once: true });
      this.write({ jsonrpc: "2.0", id, method, params });
    });
    return { id, promise };
  }

  private notify(method: string, params?: Record<string, unknown>): void {
    if (this.era === "modern" && params) this.write({ jsonrpc: "2.0", method, params: this.modernParams(params, this.version) });
    else this.write({ jsonrpc: "2.0", method, ...(params ? { params } : {}) });
  }

  private write(message: unknown): void {
    if (this.closed) return;
    try {
      // JSON.stringify never puts a raw line break inside a message.
      this.options.output.write(`${JSON.stringify(message)}\n`);
    } catch {
      this.close();
    }
  }

  private read(chunk: Buffer): void {
    let from = 0;
    while (from < chunk.length && !this.closed) {
      const end = chunk.indexOf(10, from);
      const piece = chunk.subarray(from, end < 0 ? chunk.length : end);
      from = end < 0 ? chunk.length : end + 1;
      if (!this.skipping) {
        if (this.buffered + piece.length > this.maxLineBytes) {
          this.overflow(Buffer.concat([...this.chunks, piece]));
          this.skipping = true;
          this.chunks = [];
          this.buffered = 0;
        } else if (piece.length) {
          this.chunks.push(piece);
          this.buffered += piece.length;
        }
      }
      if (end < 0) return;
      if (this.skipping) {
        this.skipping = false;
        continue;
      }
      const line = this.chunks.length === 1 ? this.chunks[0]! : Buffer.concat(this.chunks);
      this.chunks = [];
      this.buffered = 0;
      this.handle(line.toString("utf8"));
    }
  }

  /**
   * A line went over the limit. When its start shows it is the answer to a request, that request
   * fails at once instead of waiting for its time to run out. Any other long line is dropped.
   */
  private overflow(start: Buffer): void {
    const match = /^\s*\{\s*"jsonrpc"\s*:\s*"2\.0"\s*,\s*"id"\s*:\s*(\d{1,15})\s*,\s*"(?:result|error)"/.exec(start.subarray(0, 256).toString("latin1"));
    const entry = match ? this.pending.get(Number(match[1])) : undefined;
    entry?.reject(new McpError("too_large", "The program's answer was larger than this client reads."));
  }

  private handle(line: string): void {
    if (!line.trim()) return;
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      // Not a message. Some programs print a log line here by mistake.
      return;
    }
    if (!isRecord(message)) return;
    if (typeof message.method === "string") {
      if (message.id === undefined || message.id === null) {
        try {
          this.options.onNotification?.(message.method);
        } catch {
          // A listener's mistake is not the program's.
        }
        return;
      }
      // A request from the program. `ping` is answered. Everything else (sampling, questions to
      // the person, folders) is something this client never offered.
      if (message.method === "ping") this.write({ jsonrpc: "2.0", id: message.id, result: {} });
      else this.write({ jsonrpc: "2.0", id: message.id, error: { code: METHOD_NOT_FOUND, message: "Method not found" } });
      return;
    }
    if (typeof message.id !== "number") return;
    const entry = this.pending.get(message.id);
    if (!entry) return;
    if (isRecord(message.error)) {
      const code = typeof message.error.code === "number" ? message.error.code : undefined;
      entry.reject(new McpError("rpc", plain(message.error.message, MCP_LIMITS.errorChars) || "The program returned an error.", code, message.error.data));
    } else if ("result" in message) entry.resolve(message.result);
    else entry.reject(new McpError("protocol", "The program's answer was neither a result nor an error."));
  }
}

function readTool(raw: unknown): McpTool | null {
  if (!isRecord(raw)) return null;
  const name = typeof raw.name === "string" ? raw.name : "";
  // eslint-disable-next-line no-control-regex
  if (!name || name.length > MCP_LIMITS.toolNameChars || /[\u0000-\u001f\u007f]/.test(name)) return null;
  const inputSchema = isRecord(raw.inputSchema) ? raw.inputSchema : { type: "object", properties: {} };
  let size = 0;
  try {
    size = JSON.stringify(inputSchema).length;
  } catch {
    return null;
  }
  if (size > MCP_LIMITS.schemaChars) return null;
  return { name, description: plain(raw.description, MCP_LIMITS.descriptionChars), inputSchema };
}

function readCallResult(result: Record<string, unknown>): McpCallResult {
  const parts: string[] = [];
  const dropped: Record<string, number> = {};
  for (const item of Array.isArray(result.content) ? result.content : []) {
    if (!isRecord(item)) continue;
    if (item.type === "text" && typeof item.text === "string") parts.push(item.text);
    // A file the program attached as text is text too.
    else if (item.type === "resource" && isRecord(item.resource) && typeof item.resource.text === "string") parts.push(item.resource.text);
    else {
      const kind = typeof item.type === "string" && /^[a-z_]{1,32}$/.test(item.type) ? item.type : "other";
      dropped[kind] = (dropped[kind] ?? 0) + 1;
    }
  }
  // A program may answer with data only. Older clients are meant to get it as text as well, so this is the fallback.
  if (!parts.length && result.structuredContent !== undefined) {
    try {
      parts.push(JSON.stringify(result.structuredContent));
    } catch {
      // Not something that can be shown.
    }
  }
  return { text: parts.join("\n"), isError: result.isError === true, dropped };
}
