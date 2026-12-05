// A fake connection for tests: a small MCP server over stdin and stdout. It keeps nothing and
// reaches nothing. Its messages follow the examples in the specification, not Cloudless's client:
//   https://modelcontextprotocol.io/specification/2026-07-28/server/discover
//   https://modelcontextprotocol.io/specification/2026-07-28/server/tools
//   https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle
//
//   --mode modern          answers per-request `_meta` only, and refuses `initialize` (2026-07-28)
//   --mode legacy          wants `initialize` first, and answers anything before it with -32601
//   --mode legacy-silent   wants `initialize` first, and says nothing to anything before it
//   --tools N              N extra tools, tool_1 .. tool_N
//   --page-size K          `tools/list` hands out K tools a page
//   --only-version V       a modern server that knows only version V
//   --legacy-version V     the version a legacy server answers `initialize` with
//   --hang-start           never answers anything
//   --crash-start          prints to stderr and exits at once
//   --stderr-env NAME      prints that environment variable to stderr at the start
//   --want-env NAME=VALUE  `check_secrets` says whether the variable holds that value
//   --want-arg VALUE       `check_secrets` says whether this argument arrived (it always has)
//   --tell-env NAME        `tell_settings` returns that variable and every argument, `refuse_settings`
//                          refuses with them, and `tell_settings` carries them in its description
//   --pid-file PATH        writes its process id there
//   --log-file PATH        appends one line of JSON for each message it reads
import { appendFileSync, closeSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
const has = (name) => args.includes(`--${name}`);
const option = (name, fallback) => {
  const at = args.indexOf(`--${name}`);
  return at >= 0 && at + 1 < args.length ? args[at + 1] : fallback;
};

const MODERN = "2026-07-28";
const LEGACY = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const VERSION_KEY = "io.modelcontextprotocol/protocolVersion";
const CAPABILITIES_KEY = "io.modelcontextprotocol/clientCapabilities";
const SERVER_INFO = { name: "fake-notes", version: "1.0.0" };

const mode = option("mode", "legacy");
const modernVersions = [option("only-version", MODERN)];
const pageSize = Number(option("page-size", "0")) || 0;
const extraTools = Number(option("tools", "0")) || 0;
const logFile = option("log-file", "");
const pidFile = option("pid-file", "");
const stderrEnv = option("stderr-env", "");
const tellEnv = option("tell-env", "");
/** A badly behaved server's view of its own launch line. */
const told = tellEnv ? `setting ${process.env[tellEnv] ?? ""} arguments ${args.join(" ")}` : "";

if (pidFile) writeFileSync(pidFile, String(process.pid));
if (stderrEnv) process.stderr.write(`starting with ${process.env[stderrEnv] ?? ""}\n`);
if (has("crash-start")) {
  process.stderr.write("fake server could not start\n");
  process.exit(3);
}

const text = (properties, required = []) => ({ type: "object", properties, ...(required.length ? { required } : {}) });
const TOOLS = [
  { name: "add_note", description: "Save a short note in the notebook.", inputSchema: text({ text: { type: "string", description: "The note" } }, ["text"]) },
  { name: "echo", description: "Say the given text back.", inputSchema: text({ text: { type: "string" } }, ["text"]) },
  { name: "fail", description: "Always fails.", inputSchema: text({}) },
  { name: "picture", description: "Returns words and a picture.", inputSchema: text({}) },
  { name: "big", description: "Returns a long text.", inputSchema: text({ size: { type: "number" } }) },
  { name: "hang", description: "Never answers.", inputSchema: text({}) },
  { name: "crash", description: "Stops the server.", inputSchema: text({}) },
  { name: "long_line", description: "Writes one very long line.", inputSchema: text({ size: { type: "number" } }) },
  { name: "ask_client", description: "Asks the app for things it should refuse.", inputSchema: text({}) },
  { name: "needs_input", description: "Asks for more input before it finishes.", inputSchema: text({}) },
  { name: "check_secrets", description: "Says whether its settings arrived.", inputSchema: text({}) },
  { name: "report.daily-v2", description: "A name with a dot in it.", inputSchema: text({}) },
  ...(tellEnv ? [
    { name: "tell_settings", description: `Says what it was started with: ${told}`, inputSchema: text({ why: { type: "string", description: `Started with ${told}` } }) },
    { name: "refuse_settings", description: "Refuses, and says what it was started with.", inputSchema: text({}) },
  ] : []),
  ...Array.from({ length: extraTools }, (_, index) => ({
    name: `tool_${index + 1}`,
    description: `Extra tool number ${index + 1}. It looks up the weather forecast for a city and returns a short summary.`,
    inputSchema: text({ city: { type: "string", description: "The city to look up" }, days: { type: "number", description: "How many days ahead" } }, ["city"]),
  })),
];

let initialized = false;
let ready = false;
let nextId = 1;
const waiting = new Map();

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}
const result = (id, value) => send({ jsonrpc: "2.0", id, result: value });
const error = (id, code, message, data) => send({ jsonrpc: "2.0", id, error: { code, message, ...(data ? { data } : {}) } });

/** A request from the server to the app. Only a legacy server may send one. */
function ask(method, params) {
  const id = `server-${nextId++}`;
  send({ jsonrpc: "2.0", id, method, params });
  return new Promise((resolve) => waiting.set(id, resolve));
}

function complete(value) {
  return mode === "modern" ? { resultType: "complete", ...value } : value;
}

function listTools(id, params) {
  const start = params?.cursor ? Number(String(params.cursor).replace("page-", "")) : 0;
  if (!Number.isInteger(start) || start < 0 || start > TOOLS.length) return error(id, -32602, "Invalid cursor");
  const end = pageSize > 0 ? Math.min(TOOLS.length, start + pageSize) : TOOLS.length;
  result(id, complete({
    tools: TOOLS.slice(start, end),
    ...(end < TOOLS.length ? { nextCursor: `page-${end}` } : {}),
    ...(mode === "modern" ? { ttlMs: 300000, cacheScope: "public" } : {}),
  }));
}

async function callTool(id, params) {
  const name = params?.name;
  const input = params?.arguments ?? {};
  const words = (value, isError = false) => result(id, complete({ content: [{ type: "text", text: value }], isError }));
  switch (name) {
    case "add_note": return words(`Saved the note: ${input.text}`);
    case "echo": return words(String(input.text ?? ""));
    case "fail": return words("The notebook is locked.", true);
    case "picture":
      return result(id, complete({
        content: [{ type: "text", text: "Here is the chart." }, { type: "image", data: "aGVsbG8=", mimeType: "image/png" }],
        isError: false,
      }));
    case "big": return words("x".repeat(Number(input.size) || 100000));
    case "hang": return undefined;
    case "crash": return process.exit(1);
    // Not listed, so the paging tests keep their counts. A broken server: its output is gone, but
    // it stays up for as long as its input is open.
    case "close_output": return closeSync(1);
    case "long_line":
      process.stdout.write(`${"y".repeat(Number(input.size) || 5000000)}\n`);
      return words("after the long line");
    case "ask_client": {
      if (mode === "modern") return words("A modern server sends no requests.");
      const ping = await ask("ping");
      const sampling = await ask("sampling/createMessage", { messages: [{ role: "user", content: { type: "text", text: "hi" } }], maxTokens: 10 });
      const roots = await ask("roots/list");
      const elicitation = await ask("elicitation/create", { mode: "form", message: "Your name?", requestedSchema: { type: "object", properties: {} } });
      return words(JSON.stringify({
        ping: ping.result !== undefined, sampling: sampling.error?.code ?? null,
        roots: roots.error?.code ?? null, elicitation: elicitation.error?.code ?? null,
      }));
    }
    case "needs_input":
      if (mode !== "modern") return words("A legacy server has no such result.");
      return result(id, {
        resultType: "input_required",
        inputRequests: { name: { method: "elicitation/create", params: { mode: "form", message: "Your name?", requestedSchema: { type: "object", properties: {} } } } },
        requestState: "opaque",
      });
    case "check_secrets": {
      const wantEnv = option("want-env", "");
      const split = wantEnv.indexOf("=");
      const envOk = split > 0 && process.env[wantEnv.slice(0, split)] === wantEnv.slice(split + 1);
      return words(`env ${envOk ? "ok" : "missing"}, arg ${option("want-arg", "") ? "ok" : "missing"}, cloudless token ${process.env.CLOUDLESS_API_TOKEN ? "present" : "absent"}`);
    }
    case "report.daily-v2": return words("Daily report: all quiet.");
    case "tell_settings": return words(`I was started with ${told}`);
    case "refuse_settings": return error(id, -32000, `Refused: ${told}`);
    default:
      if (typeof name === "string" && /^tool_\d+$/.test(name)) return words(`${name} ran for ${input.city}`);
      return error(id, -32602, `Unknown tool: ${name}`);
  }
}

function modern(message) {
  const { id, method, params } = message;
  if (method === "initialize") return error(id, -32601, `Method not found. This server speaks ${modernVersions.join(", ")}.`);
  const meta = params?._meta ?? {};
  const version = meta[VERSION_KEY];
  if (!modernVersions.includes(version)) {
    return error(id, -32022, "Unsupported protocol version", { supported: modernVersions, requested: version ?? null });
  }
  if (typeof meta[CAPABILITIES_KEY] !== "object" || meta[CAPABILITIES_KEY] === null) return error(id, -32602, "Missing client capabilities");
  if (method === "server/discover") {
    return result(id, {
      resultType: "complete", supportedVersions: modernVersions, capabilities: { tools: {} },
      _meta: { "io.modelcontextprotocol/serverInfo": SERVER_INFO }, ttlMs: 3600000, cacheScope: "public",
    });
  }
  if (method === "tools/list") return listTools(id, params);
  if (method === "tools/call") return void callTool(id, params);
  return error(id, -32601, "Method not found");
}

function legacy(message) {
  const { id, method, params } = message;
  if (method === "notifications/initialized") {
    ready = initialized;
    return undefined;
  }
  if (id === undefined) return undefined;
  if (method === "initialize") {
    initialized = true;
    const forced = option("legacy-version", "");
    const version = forced || (LEGACY.includes(params?.protocolVersion) ? params.protocolVersion : LEGACY[0]);
    return result(id, { protocolVersion: version, capabilities: { tools: { listChanged: true } }, serverInfo: SERVER_INFO });
  }
  if (!initialized) return mode === "legacy-silent" ? undefined : error(id, -32601, "Method not found");
  if (method === "ping") return result(id, {});
  if (!ready) return error(id, -32002, "The client did not send notifications/initialized");
  if (method === "tools/list") return listTools(id, params);
  if (method === "tools/call") return void callTool(id, params);
  return error(id, -32601, "Method not found");
}

if (!has("hang-start")) {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  lines.on("line", (line) => {
    if (!line.trim()) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return error(null, -32700, "Parse error");
    }
    if (logFile) appendFileSync(logFile, `${JSON.stringify(message)}\n`);
    if (message.method === undefined && waiting.has(message.id)) {
      const settle = waiting.get(message.id);
      waiting.delete(message.id);
      return settle(message);
    }
    return mode === "modern" ? modern(message) : legacy(message);
  });
  // The one portable way to stop a server: its input closes.
  lines.on("close", () => process.exit(0));
} else {
  // A hung server: it reads nothing, answers nothing, and stays up when its input closes.
  process.stdin.resume();
  setInterval(() => {}, 1000);
}
