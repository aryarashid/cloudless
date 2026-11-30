import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { constants, createReadStream, existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { open } from "node:fs/promises";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { extname, isAbsolute, relative, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";
import { UNLIMITED_STORAGE_BUDGET_GB } from "@cloudless/shared";
import { effectiveContextLength } from "../hardware/profiler.js";
import type {
  AppSettings, ChatAttachment, ChatMessage, ChatStreamEvent, Conversation, GeneratedImage, HardwareProfile, ImageModelState,
  ModelState, ServerEvent, StorageCleanupResult, StorageSummary,
} from "@cloudless/shared";
import type {
  ChatCompletionInputMessage, CloudlessPaths, IImageRuntime, ILlamaRuntime, IModelManager, ISetupOrchestrator, IStorageManager,
  StreamCompletionResult,
} from "../engineTypes.js";
import {
  buildCapabilityGuidance,
  buildToolDefinitions,
  describeToolCall,
  executeAgentTool,
  inlineLocalVisualImages,
  type AgentCapabilities,
} from "../runtime/agentTools.js";
import type { AdaptiveInferenceRouter } from "../runtime/backendRouter.js";
import { routePrompt } from "../runtime/promptRouter.js";
import type { CloudlessDatabase } from "../storage/database.js";
import { applyWorkspaceEdit, getWorkspaceGitStatus, inspectWorkspace, listWorkspaceTree, readWorkspaceFile,
  undoWorkspaceEdit, WorkspaceError } from "./workspace.js";

interface ApiDeps {
  db: CloudlessDatabase;
  hardware: HardwareProfile;
  modelManager: IModelManager;
  runtime: ILlamaRuntime;
  setup: ISetupOrchestrator;
  paths: CloudlessPaths;
  imageRuntime?: IImageRuntime;
  storageManager?: IStorageManager & { deleteLegacyModelFile?: (id: string) => Promise<boolean> };
  webDistDir?: string;
  apiToken?: string;
}

const version = process.env.CLOUDLESS_APP_VERSION || "1.0.1";
const maxJsonBytes = 4 * 1024 * 1024;
const maxSseBufferBytes = 8 * 1024 * 1024;
const maxChatAttachments = 5;
const maxChatAttachmentBytes = 250_000;
const maxVisualFrames = 64;
const maxVisualFrameBytes = 2 * 1024 * 1024;
const visualFrameTtlMs = 30 * 60 * 1000;
const VISUAL_FRAME_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  "img-src data:",
  "font-src data:",
  "form-action 'none'",
  "base-uri 'none'",
  "frame-ancestors 'self'",
  "sandbox allow-scripts",
].join("; ");
const blockedStreams = new WeakSet<ServerResponse>();
const loopbackHost = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i;
const devOrigins = new Set(["http://localhost:5173", "http://127.0.0.1:5173"]);
const types: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".wasm": "application/wasm",
};

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

function json(res: ServerResponse, value: unknown, status = 200): void {
  if (res.destroyed || res.writableEnded) return;
  const body = JSON.stringify(value);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(body);
}

function startSse(res: ServerResponse): void {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    "X-Accel-Buffering": "no",
  });
  res.flushHeaders();
}

function sendSse(res: ServerResponse, value: unknown): void {
  if (res.destroyed || res.writableEnded) return;
  const frame = `data: ${JSON.stringify(value)}\n\n`;
  // Runtime delta callbacks are synchronous. Bound the pending output and
  // disconnect stalled clients instead of accumulating an unbounded queue.
  if (res.writableLength + Buffer.byteLength(frame) > maxSseBufferBytes) {
    res.destroy();
    return;
  }
  if (res.write(frame) || blockedStreams.has(res)) return;
  blockedStreams.add(res);
  const deadline = setTimeout(() => res.destroy(), 15_000);
  deadline.unref();
  const cleanup = () => {
    clearTimeout(deadline);
    blockedStreams.delete(res);
    res.off("drain", cleanup);
    res.off("close", cleanup);
  };
  res.once("drain", cleanup);
  res.once("close", cleanup);
}

type JsonObject = Record<string, unknown>;

function object(value: unknown): JsonObject {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new HttpError(400, "Expected a JSON object.");
  }
  return value as JsonObject;
}

async function readJson(req: IncomingMessage): Promise<JsonObject> {
  const type = req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase();
  if (type && type !== "application/json") throw new HttpError(415, "Use application/json.");
  if (Number(req.headers["content-length"]) > maxJsonBytes) {
    throw new HttpError(413, "Request body is too large.");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxJsonBytes) {
      throw new HttpError(413, "Request body is too large.");
    }
    chunks.push(chunk);
  }
  if (size === 0) return {};
  if (type !== "application/json") throw new HttpError(415, "Use application/json.");
  try {
    return object(JSON.parse(Buffer.concat(chunks).toString("utf8")));
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, "Malformed JSON.");
  }
}

function readAttachments(body: JsonObject): ChatAttachment[] | undefined {
  const { attachments } = body;
  if (attachments === undefined) return;
  if (!Array.isArray(attachments) || attachments.length > maxChatAttachments) {
    throw new HttpError(400, "attachments must be an array of up to five files.");
  }
  return attachments.map((item) => {
    const { name, content, size, mimeType } = object(item);
    if (typeof name !== "string" || !name.trim() || typeof content !== "string") {
      throw new HttpError(400, "Each attachment needs a name and text content.");
    }
    if (size !== undefined && (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0)) {
      throw new HttpError(400, "Attachment size must be a non-negative integer.");
    }
    const bytes = Buffer.byteLength(content);
    if (bytes > maxChatAttachmentBytes || (typeof size === "number" && size > maxChatAttachmentBytes)) {
      throw new HttpError(400, "Each attachment must be at most 250 KB.");
    }
    if (mimeType !== undefined && typeof mimeType !== "string") {
      throw new HttpError(400, "Attachment mimeType must be a string.");
    }
    return { name, content, size: size ?? bytes, ...(mimeType === undefined ? {} : { mimeType }) };
  });
}

function promptContent({ content, attachments, images }: ChatMessage): string {
  const parts: string[] = [];
  if (content) parts.push(content);
  if (images?.length) {
    parts.push(
      images
        .map((image) => `[Generated local image: /api/images/${image.id} (${image.width}x${image.height}) for prompt "${image.prompt}"]`)
        .join("\n"),
    );
  }
  if (attachments?.length) {
    const escapeText = (value: string) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
    parts.push(
      ...attachments.map((file) =>
        `<attached_file name="${escapeText(file.name).replaceAll('"', "&quot;")}">\n${escapeText(file.content)}\n</attached_file>`),
    );
  }
  return parts.join("\n\n");
}

function markdownInline(value: string): string {
  return value.replace(/\s+/g, " ").trim().replace(/[\\`*_\[\]<>#]/g, "\\$&");
}

function markdownFilename(title: string): string {
  const stem = title.normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/gi, "-").slice(0, 80).replace(/^-+|-+$/g, "") || "cloudless-chat";
  const reserved = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(stem);
  return `${reserved ? "_" : ""}${stem}.md`;
}

function markdownAttachment(file: ChatAttachment): string {
  let fenceSize = 3;
  for (const match of file.content.matchAll(/\x60+/g)) fenceSize = Math.max(fenceSize, match[0].length + 1);
  const fence = "`".repeat(fenceSize);
  return `**Attachment: ${markdownInline(file.name)}**\n\n${fence}\n${file.content}\n${fence}`;
}

function optionalString(body: JsonObject, key: string): string | undefined {
  const value = body[key];
  if (value === undefined) return;
  if (typeof value !== "string") throw new HttpError(400, `${key} must be a string.`);
  return value;
}

function optionalBoolean(body: JsonObject, key: string): boolean | undefined {
  const value = body[key];
  if (value === undefined) return;
  if (typeof value !== "boolean") throw new HttpError(400, `${key} must be a boolean.`);
  return value;
}

function applyCors(req: IncomingMessage, res: ServerResponse, allowDevOrigins: boolean): void {
  res.setHeader("X-Content-Type-Options", "nosniff");
  const host = req.headers.host;
  if (!host || !loopbackHost.test(host)) throw new HttpError(403, "Cloudless only accepts local requests.");
  res.setHeader("Vary", "Origin");
  const origin = req.headers.origin;
  if (origin === undefined) {
    if (req.headers["sec-fetch-site"] === "cross-site" && req.headers["sec-fetch-mode"] !== "navigate") {
      throw new HttpError(403, "This origin cannot access the local Cloudless server.");
    }
    return;
  }
  if (origin !== `http://${host.toLowerCase()}` && !(allowDevOrigins && devOrigins.has(origin))) {
    throw new HttpError(403, "This origin cannot access the local Cloudless server.");
  }
  res.setHeader("Access-Control-Allow-Origin", origin);
  res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, POST, PATCH, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Cloudless-Token");
  res.setHeader("Access-Control-Expose-Headers", "Content-Disposition");
}

function validApiToken(req: IncomingMessage, expectedToken: string): boolean {
  const header = req.headers["x-cloudless-token"];
  const provided = Array.isArray(header) ? header[0] : header;
  if (!provided) return false;
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expectedToken, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

function serveWeb(req: IncomingMessage, res: ServerResponse, root: string, route: string): boolean {
  if (req.method !== "GET" && req.method !== "HEAD") return false;
  const withinRoot = (path: string) => {
    const inside = relative(root, path);
    return !isAbsolute(inside) && inside !== ".." && !inside.startsWith(`..${sep}`);
  };
  const fileInRoot = (path: string): string | undefined => {
    if (!withinRoot(path)) return;
    try {
      const real = realpathSync(path);
      return withinRoot(real) && statSync(real).isFile() ? real : undefined;
    } catch {
      return;
    }
  };
  const target = resolve(root, `.${route}`);
  if (!withinRoot(target)) return false;
  const asset = fileInRoot(target);
  const file = asset ?? fileInRoot(resolve(root, "index.html"));
  if (!file) return false;
  // The Vite build uses relative asset URLs. Give deep links the same base as "/".
  if (!asset && route.slice(1).includes("/") && req.method === "GET") {
    const html = readFileSync(file, "utf8");
    const rebased = /<base\b/i.test(html) ? html : html.replace(/<head\b[^>]*>/i, '$&<base href="/">');
    res.writeHead(200, { "Content-Type": types[".html"]!, "Cache-Control": "no-cache" }).end(rebased);
    return true;
  }
  res.writeHead(200, {
    "Content-Type": types[extname(file).toLowerCase()] ?? "application/octet-stream",
    "Cache-Control": "no-cache",
  });
  if (req.method === "HEAD") res.end();
  else {
    const stream = createReadStream(file);
    res.once("close", () => stream.destroy());
    stream.once("error", (error) => res.destroy(error));
    stream.pipe(res);
  }
  return true;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "An unexpected error occurred.";
}

function estimateTokens(text: string): number {
  return Math.ceil(text.length / 3.5) + 8;
}

function clampToTokenBudget(text: string, maxTokens: number): string {
  const maxChars = Math.max(256, Math.floor(Math.max(1, maxTokens - 8) * 3.5));
  if (text.length <= maxChars) return text;
  const notice = "\n\n[Truncated to fit the local model context window]";
  return `${text.slice(0, Math.max(0, maxChars - notice.length)).trimEnd()}${notice}`;
}

function messageTokenCost(item: ChatCompletionInputMessage): number {
  const textLen = item.content?.length ?? 0;
  const toolsLen = item.tool_calls ? JSON.stringify(item.tool_calls).length : 0;
  return estimateTokens("x".repeat(textLen + toolsLen));
}

function trimMessagesToContext(
  messages: ChatCompletionInputMessage[],
  contextLength: number,
): ChatCompletionInputMessage[] {
  const budget = Math.max(1024, Math.floor(contextLength * 0.75));
  const system = messages[0]?.role === "system" ? messages[0] : undefined;
  const body = system ? messages.slice(1) : messages;

  let used = system ? messageTokenCost(system) : 0;
  const kept: ChatCompletionInputMessage[] = [];
  for (let i = body.length - 1; i >= 0; i--) {
    const item = body[i]!;
    const cost = messageTokenCost(item);
    if (kept.length && used + cost > budget) break;
    if (!kept.length && used + cost > budget) {
      // Even a single prompt with large attachments must stay within the active context cap.
      const remainingTokens = Math.max(256, budget - used);
      const trimmedContent = clampToTokenBudget(item.content ?? "", remainingTokens);
      kept.push({ ...item, content: trimmedContent });
      used += estimateTokens(trimmedContent);
      break;
    }
    kept.push(item);
    used += cost;
  }
  // Never start the kept slice with an orphaned tool result or bare assistant reply.
  while (kept.length > 0 && (kept.at(-1)?.role === "tool" || (kept.at(-1)?.role === "assistant" && !kept.at(-1)?.tool_calls?.length))) {
    kept.pop();
  }
  kept.reverse();
  return system ? [system, ...kept] : kept;
}

export function createApiServer({
  db, hardware, modelManager, runtime, setup, paths, webDistDir, imageRuntime, storageManager, apiToken,
}: ApiDeps): Server & {
  closeAll: () => Promise<void>;
  runStorageHygiene: (aggressive?: boolean) => Promise<StorageCleanupResult>;
} {
  const requiredApiToken = apiToken ?? (process.env.CLOUDLESS_API_TOKEN || undefined);
  const webRoot = webDistDir && existsSync(webDistDir) ? realpathSync(webDistDir) : undefined;
  const connections = new Set<ServerResponse>();
  const eventClients = new Set<ServerResponse>();
  const requests = new Set<Promise<void>>();
  const controllers = new Set<AbortController>();
  const conversationRuns = new Map<string, AbortController>();
  const visualFrames = new Map<string, { html: string; expiresAt: number }>();
  let closing = false;

  function pruneVisualFrames(now = Date.now()): void {
    for (const [id, entry] of visualFrames) {
      if (entry.expiresAt <= now) visualFrames.delete(id);
    }
    while (visualFrames.size > maxVisualFrames) {
      const oldest = visualFrames.keys().next().value;
      if (oldest === undefined) break;
      visualFrames.delete(oldest);
    }
  }

  async function readBody(req: IncomingMessage): Promise<JsonObject> {
    const body = await readJson(req);
    if (closing) throw new HttpError(503, "Cloudless is shutting down.");
    return body;
  }

  // The runtime loads one model at a time. A second API call must not unload it mid-stream.
  let runtimeTail: Promise<unknown> = Promise.resolve();
  function useRuntime<T>(run: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    let started = false;
    let onAbort: (() => void) | undefined;
    const job = runtimeTail.then(() => {
      started = true;
      if (onAbort) signal?.removeEventListener("abort", onAbort);
      signal?.throwIfAborted();
      if (closing) throw new HttpError(503, "Cloudless is shutting down.");
      return run();
    });
    runtimeTail = job.catch(() => {});
    if (!signal) return job;
    // Cancel queued work immediately. Once running, let the runtime return its partial output.
    return new Promise<T>((resolve, reject) => {
      onAbort = () => { if (!started) reject(signal.reason); };
      void job.then(resolve, reject);
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) onAbort();
    });
  }

  function trackStream(res: ServerResponse): void {
    connections.add(res);
    res.once("close", () => connections.delete(res));
  }

  function trackGeneration(res: ServerResponse): AbortController {
    const controller = new AbortController();
    controllers.add(controller);
    res.once("close", () => { if (!res.writableFinished) controller.abort(); });
    return controller;
  }

  function selectedModel(id?: string): ModelState | undefined {
    if (id !== undefined) {
      const model = modelManager.getModel(id);
      if (!model) throw new HttpError(404, "Model not found.");
      return model;
    }
    const defaults = db.getSettings().defaultModelId;
    const preferred = defaults ? modelManager.getModel(defaults) : undefined;
    const activeId = runtime.getActiveModelId();
    const active = activeId ? modelManager.getModel(activeId) : undefined;
    return (preferred?.status === "installed" ? preferred : undefined) ??
      (active?.status === "installed" ? active : undefined) ??
      modelManager.getInstalledModels()[0];
  }

  function requireInstalled(model: ModelState | undefined): ModelState & { localPath: string } {
    if (model?.status !== "installed" || !model.localPath) {
      throw new HttpError(409, model ? "Download this model before using it." : "Download a model before starting a chat.");
    }
    return { ...model, localPath: model.localPath };
  }

  function getConversation(id: string): Conversation {
    const conversation = db.getConversation(id);
    if (!conversation) throw new HttpError(404, "Conversation not found.");
    return conversation;
  }

  function storageSettings() {
    const { storageBudgetGB: budgetGB, autoCleanupEnabled } = db.getSettings();
    return { budgetGB, autoCleanupEnabled };
  }

  function setModelDismissed(id: string, dismissed: boolean): void {
    const ids = new Set(db.getSettings().dismissedModelIds);
    if (ids.has(id) === dismissed) return;
    if (dismissed) ids.add(id);
    else ids.delete(id);
    db.updateSettings({ dismissedModelIds: [...ids] });
  }

  function getStorageManager(): NonNullable<ApiDeps["storageManager"]> {
    if (!storageManager) throw new HttpError(503, "Local storage management is unavailable.");
    return storageManager;
  }

  function recordModelUsed(id: string): void {
    try { storageManager?.recordModelUsed(id); }
    catch { console.error("Cloudless could not record model usage."); }
  }

  function runStorageHygiene(aggressive = false): Promise<StorageCleanupResult> {
    return useRuntime(() => {
      const storage = getStorageManager();
      const protectedModelIds = new Set([runtime.getActiveModelId(), runtime.getLoadingModelId()]
        .filter((id): id is string => id !== null));
      for (const model of [...modelManager.getModels(), ...(imageRuntime?.getModels() ?? [])]) {
        if (model.status === "queued" || model.status === "downloading" || model.status === "verifying" ||
          ("isActive" in model && (model.isActive || model.isLoading))) {
          protectedModelIds.add(model.definition.id);
        }
      }
      return storage.runHygiene({
        ...storageSettings(), aggressive, protectedModelIds, referencedImageIds: db.listReferencedImageIds(),
      });
    });
  }

  let readyForChat = false;
  let heartbeat: NodeJS.Timeout | undefined;
  function broadcast(event: ServerEvent): void {
    for (const res of eventClients) {
      if (event.type !== "heartbeat" || !res.writableNeedDrain) sendSse(res, event);
    }
  }
  const onSetup = (status: ReturnType<ISetupOrchestrator["getStatus"]>) => {
    readyForChat = status.readyForChat;
    broadcast({ type: "setup_update", status });
  };
  const onModel = (model: ModelState) => {
    broadcast({ type: "model_update", model });
    const status = setup.getStatus();
    if (status.readyForChat !== readyForChat) onSetup(status);
  };
  const onModels = (models: ModelState[]) => broadcast({ type: "models_update", models });
  const onImageModels = (models: ImageModelState[]) => broadcast({ type: "image_models_update", models });
  let storageRevision = 0;
  const onStorage = (summary: StorageSummary) => {
    ++storageRevision;
    broadcast({ type: "storage_update", summary });
  };

  function publishStorageUsage(): void {
    if (storageManager && eventClients.size) {
      const revision = ++storageRevision;
      void storageManager.getSummary(storageSettings()).then(
        (summary) => { if (revision === storageRevision) onStorage(summary); },
        () => console.error("Cloudless could not read storage usage."),
      );
    }
  }

  function stopEventBroadcasts(): void {
    if (!heartbeat) return;
    clearInterval(heartbeat);
    heartbeat = undefined;
    setup.off("setup_update", onSetup);
    modelManager.off("model_update", onModel);
    modelManager.off("models_update", onModels);
    imageRuntime?.off("image_models_update", onImageModels);
    storageManager?.off("storage_update", onStorage);
  }

  function eventStream(res: ServerResponse): void {
    const status = setup.getStatus();
    startSse(res);
    trackStream(res);
    if (!eventClients.size) {
      readyForChat = status.readyForChat;
      setup.on("setup_update", onSetup);
      modelManager.on("model_update", onModel);
      modelManager.on("models_update", onModels);
      imageRuntime?.on("image_models_update", onImageModels);
      storageManager?.on("storage_update", onStorage);
      heartbeat = setInterval(() => broadcast({ type: "heartbeat", timestamp: Date.now() }), 25_000);
      heartbeat.unref();
    }
    eventClients.add(res);
    res.once("close", () => {
      eventClients.delete(res);
      if (!eventClients.size) stopEventBroadcasts();
    });
    sendSse(res, { type: "setup_update", status } satisfies ServerEvent);
    sendSse(res, { type: "models_update", models: modelManager.getModels() } satisfies ServerEvent);
    if (imageRuntime) sendSse(res, { type: "image_models_update", models: imageRuntime.getModels() } satisfies ServerEvent);
    publishStorageUsage();
  }

  async function conversationChat(req: IncomingMessage, res: ServerResponse, id: string): Promise<void> {
    const body = await readBody(req);
    const conversation = getConversation(id);
    if (conversationRuns.has(id)) throw new HttpError(409, "This conversation is already generating.");
    const regenerate = optionalBoolean(body, "regenerate") ?? false;
    const input = optionalString(body, "content") ?? "";
    const editMessageId = optionalString(body, "editMessageId");
    if (editMessageId !== undefined && (!editMessageId.trim() || regenerate)) {
      throw new HttpError(400, "editMessageId must identify a user message and cannot be combined with regenerate.");
    }
    const attachments = readAttachments(body);
    if (!regenerate && !input.trim() && !attachments?.length) throw new HttpError(400, "A message is required.");
    const requestedModel = optionalString(body, "modelId");
    const requestedThinking = optionalBoolean(body, "enableThinking");
    const mode = optionalString(body, "mode") ?? "auto";
    if (mode !== "auto" && mode !== "chat" && mode !== "image") throw new HttpError(400, "Invalid message mode.");
    const history = db.listMessages(id);
    const retryHistory = regenerate ? history : [];
    const anchorIndex = retryHistory.findLastIndex((message) => message.role === "user");
    const anchor = retryHistory[anchorIndex];
    if (regenerate && !anchor) throw new HttpError(400, "There is no user message to regenerate.");
    const editIndex = editMessageId !== undefined
      ? history.findIndex((message) => message.id === editMessageId && message.role === "user")
      : -1;
    if (editMessageId !== undefined && editIndex === -1) {
      throw new HttpError(404, "User message not found in this conversation.");
    }
    const promptInput = anchor?.content ?? input;
    const promptAttachments = anchor ? anchor.attachments : attachments;
    const retryImage = mode === "auto" && anchor
      ? retryHistory.slice(anchorIndex + 1).findLast((message) => message.role === "assistant")?.images?.[0] : undefined;
    const priorHistory = anchor
      ? history.slice(0, anchorIndex)
      : editIndex !== -1
        ? history.slice(0, editIndex)
        : history;
    const priorAssistant = priorHistory.findLast((message) => message.role === "assistant");
    const priorContent = priorAssistant?.content ?? "";
    const previousAssistantHadChart = /```(?:cloudless-chart|cloudless_chart|chart)\b/i.test(priorContent) ||
      /```json\b[^`]*?"type"\s*:\s*"(?:line|area|bar|donut|pie|comparison|kpi)"[^`]*?"(?:series|metrics|items|values|labels)"\s*:/i.test(priorContent) ||
      /```json\b[^`]*?"(?:series|metrics|items|values|labels)"\s*:[^`]*?"type"\s*:\s*"(?:line|area|bar|donut|pie|comparison|kpi)"/i.test(priorContent);
    const previousAssistantHadCode = !previousAssistantHadChart && (
      /```(?:html|css|scss|less|js|jsx|ts|tsx|javascript|typescript|python|py|rust|rs|go|swift|java|sql|bash|sh|zsh|shell|powershell|svelte|vue|c|cpp|cc|cxx|h|hpp|cs|csharp|ruby|rb|php|kotlin|kt|scala|dart|zig|lua|r|yaml|yml|toml|json|xml|dockerfile|makefile|graphql)\b/i.test(priorContent) ||
      /```\s*\n[\s\S]*?\b(?:function |const |let |def |class |import |#include|SELECT .+ FROM|return )\b/i.test(priorContent)
    );
    const selectedModelId = requestedModel ?? (conversation.modelId || "auto");
    const installedModels = modelManager.getInstalledModels();
    const routed = routePrompt({
      content: promptInput, hasAttachments: Boolean(promptAttachments?.length),
      hasWorkspace: Boolean(conversation.workspacePath),
      previousAssistantHadChart, previousAssistantHadCode,
      previousModelId: priorAssistant?.modelId ?? null,
      mode, installedModels, selectedModelId,
    });
    const imagePrompt = imageRuntime && mode !== "chat" && (routed.intent === "image" || retryImage)
      ? (routed.imagePrompt ?? retryImage?.prompt ?? promptInput).trim() : undefined;
    if (imagePrompt === "") throw new HttpError(400, "An image prompt is required.");
    if (mode === "image" && !imageRuntime) throw new HttpError(503, "Local image generation is unavailable.");
    const explicitRequest = requestedModel !== undefined && requestedModel !== "auto";
    const routedModel = installedModels.find((candidate) => candidate.definition.id === routed.resolvedModelId);
    const conversationModel = installedModels.find((candidate) => candidate.definition.id === selectedModelId);
    const model = imagePrompt === undefined
      ? explicitRequest
        ? requireInstalled(selectedModel(requestedModel))
        : requireInstalled(routedModel ?? conversationModel ?? selectedModel(undefined))
      : undefined;
    const modelId = model?.definition.id ?? null;
    let userMessage;
    if (anchor) {
      userMessage = anchor;
      db.deleteMessagesAfter(id, userMessage.id);
    } else if (editMessageId !== undefined) {
      userMessage = db.replaceMessageAndTruncateAfter(id, editMessageId, input, attachments);
      if (!userMessage) throw new HttpError(404, "User message not found in this conversation.");
    } else {
      userMessage = db.addMessage({ conversationId: id, content: input, attachments, role: "user", modelId });
    }
    const conversationModelId = selectedModelId === "auto" ? "auto" : modelId;
    if (model && conversationModelId && conversation.modelId !== conversationModelId) {
      db.updateConversation(id, { modelId: conversationModelId });
    }
    const savedMessages = db.listMessages(id);
    const firstExchange = !savedMessages.some((message) =>
      message.role === "assistant" && !message.aborted && Boolean(message.content.trim() || message.images?.length));

    const controller = trackGeneration(res);
    const { signal } = controller;
    conversationRuns.set(id, controller);
    const send = (event: ChatStreamEvent) => sendSse(res, event);
    let partialContent = "";
    let partialReasoning = "";
    let reasoningStart: number | undefined;
    let reasoningEnd: number | undefined;
    try {
      startSse(res);
      trackStream(res);
      send({ type: "user_message", message: userMessage });
      if (imagePrompt !== undefined && imageRuntime) {
        const result = await useRuntime(async () => {
          const image = await imageRuntime.generateImage({
            prompt: imagePrompt, signal, onStatus: (status) => send({ type: "image_status", ...status }),
          });
          try {
            if (signal.aborted || !db.hasMessage(id, userMessage.id)) {
              await imageRuntime.deleteImageFile(image.id);
              return;
            }
            const message = db.addMessage({ conversationId: id, role: "assistant", content: "", images: [image], modelId: image.modelId });
            return { image, message };
          } catch (error) {
            await imageRuntime.deleteImageFile(image.id).catch(() => {});
            throw error;
          }
        }, signal);
        if (!result || signal.aborted || !db.hasMessage(id, result.message.id)) return;
        send({ type: "image_generated", image: result.image });
        if (firstExchange && db.getConversation(id)?.title === "New chat") {
          const title = imagePrompt.replace(/\s+/g, " ").split(" ").slice(0, 8).join(" ").slice(0, 80).trim();
          if (title) {
            db.updateConversation(id, { title });
            send({ type: "title_updated", conversationId: id, title });
          }
        }
        send({ type: "done", message: result.message });
        publishStorageUsage();
        return;
      }
      if (!model || !modelId) throw new Error("No chat model was selected.");
      const contextLength = effectiveContextLength(model.definition.contextLength, hardware.tier);
      const enableThinking = requestedThinking ?? routed.enableThinking;
      const settings = db.getSettings();
      const caps: AgentCapabilities = {
        imageAvailable: Boolean(imageRuntime),
        webAccessEnabled: settings.webAccessEnabled !== false,
        workspacePath: conversation.workspacePath ?? null,
      };
      const tools = buildToolDefinitions(caps);
      const rawMessages: ChatCompletionInputMessage[] = savedMessages
        .filter((message) => !message.aborted || Boolean(message.content) || Boolean(message.images?.length))
        .map((message) => ({ role: message.role, content: promptContent(message) }));
      const systemPrompt = [routed.systemGuidance, buildCapabilityGuidance(caps), settings.systemPrompt]
        .map((s) => s.trim())
        .filter(Boolean)
        .join("\n\n");
      if (systemPrompt) rawMessages.unshift({ role: "system", content: systemPrompt });
      let loopMessages = trimMessagesToContext(rawMessages, contextLength);
      const generatedImages: GeneratedImage[] = [];
      const MAX_TOOL_ROUNDS = 6;
      let lastTps: number | null = null;
      let totalReasoningMs: number | null = null;
      let aborted = false;

      try {
        for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
          if (signal.aborted) {
            aborted = true;
            break;
          }
          const isFinalRound = round === MAX_TOOL_ROUNDS - 1;
          const roundTools = isFinalRound || tools.length === 0 ? undefined : tools;
          let roundContentPrefix = "";
          if (round > 0 && partialContent.trim().length > 0 && !partialContent.endsWith("\n\n")) {
            roundContentPrefix = partialContent.endsWith("\n") ? "\n" : "\n\n";
          }
          let emittedPrefix = false;
          const roundResult = await useRuntime(() => runtime.streamChatCompletion({
            modelId, modelPath: model.localPath, contextLength,
            messages: loopMessages,
            ...(roundTools ? { tools: roundTools } : {}),
            temperature: settings.temperature, enableThinking, signal,
            onModelLoading: () => send({ type: "model_loading", modelId, modelName: model.definition.displayName }),
            onModelReady: () => send({ type: "model_ready", modelId }),
          }, (chunk) => {
            if (chunk.type === "reasoning") {
              partialReasoning += chunk.delta;
              reasoningStart ??= Date.now();
              send({ type: "reasoning_delta", delta: chunk.delta });
            } else {
              if (!emittedPrefix && roundContentPrefix) {
                emittedPrefix = true;
                partialContent += roundContentPrefix;
                send({ type: "content_delta", delta: roundContentPrefix });
              }
              partialContent += chunk.delta;
              if (reasoningStart !== undefined) reasoningEnd ??= Date.now();
              send({ type: "content_delta", delta: chunk.delta });
            }
          }), signal);

          if (roundResult.tokensPerSecond !== null) lastTps = roundResult.tokensPerSecond;
          if (roundResult.reasoningDurationMs !== null) {
            totalReasoningMs = (totalReasoningMs ?? 0) + roundResult.reasoningDurationMs;
          }
          if (roundResult.aborted || signal.aborted) {
            aborted = true;
            break;
          }
          const toolCalls = roundResult.toolCalls ?? [];
          if (toolCalls.length === 0 || isFinalRound) {
            break;
          }

          loopMessages = [
            ...loopMessages,
            {
              role: "assistant",
              content: roundResult.content || null,
              tool_calls: toolCalls.map((tc) => ({
                id: tc.id,
                type: "function" as const,
                function: { name: tc.name, arguments: tc.arguments },
              })),
            },
          ];

          for (const call of toolCalls) {
            if (signal.aborted) {
              aborted = true;
              break;
            }
            const desc = describeToolCall(call);
            send({
              type: "tool_call",
              id: call.id,
              name: call.name,
              label: desc.label,
              ...(desc.detail ? { detail: desc.detail } : {}),
            });
            const outcome = await executeAgentTool(call, {
              caps,
              imageRuntime,
              signal,
              generatedImages,
              onImageStatus: (status) => send({ type: "image_status", ...status }),
              onImageGenerated: (image) => send({ type: "image_generated", image }),
            });
            send({
              type: "tool_result",
              id: call.id,
              name: call.name,
              label: desc.label,
              ok: outcome.ok,
              summary: outcome.summary,
            });
            loopMessages.push({
              role: "tool",
              tool_call_id: call.id,
              name: call.name,
              content: outcome.content,
            });
          }
          if (aborted) break;
          loopMessages = trimMessagesToContext(loopMessages, contextLength);
        }
      } catch (error) {
        if (!signal.aborted) throw error;
        aborted = true;
      }

      const result: StreamCompletionResult = {
        content: partialContent.trim(),
        reasoning: partialReasoning.trim() ? partialReasoning.trim() : null,
        reasoningDurationMs: totalReasoningMs ?? (reasoningStart === undefined ? null : (reasoningEnd ?? Date.now()) - reasoningStart),
        tokensPerSecond: aborted ? null : lastTps,
        aborted,
      };
      if (!db.hasMessage(id, userMessage.id)) {
        for (const img of generatedImages) await imageRuntime?.deleteImageFile(img.id).catch(() => {});
        return;
      }
      // Avoid persisting empty aborted rows when the user stops before the first token arrives.
      if (result.aborted && !result.content.trim() && !result.reasoning?.trim() && generatedImages.length === 0) {
        conversationRuns.delete(id);
        return;
      }
      const message = db.addMessage({
        ...result,
        ...(generatedImages.length > 0 ? { images: generatedImages } : {}),
        conversationId: id,
        role: "assistant",
        modelId,
      });
      if (!result.aborted) recordModelUsed(modelId);
      if (generatedImages.length > 0) publishStorageUsage();
      send({ type: "done", message });
      conversationRuns.delete(id);
      if (!signal.aborted && !result.aborted && result.content.trim() && firstExchange && conversation.title === "New chat") {
        // Never overwrite a title the user changed, including while inference was running.
        const prompt = userMessage.content.trim() || userMessage.attachments?.map((file) => file.name).join(", ") || "";
        let title: string | null = null;
        try {
          title = await useRuntime(
            () => db.hasMessage(id, message.id)
              ? runtime.generateQuickTitle(modelId, model.localPath, contextLength, prompt, result.content)
              : Promise.resolve(null),
            signal,
          );
        } catch {
          // A failed inference title should not leave a completed first chat unnamed.
        }
        const cleanTitle = (title?.trim() || prompt.trim().replace(/\s+/g, " ").split(" ").slice(0, 8).join(" "))
          .slice(0, 80).trim();
        if (!closing && cleanTitle && db.hasMessage(id, message.id) && db.getConversation(id)?.title === "New chat") {
          db.updateConversation(id, { title: cleanTitle });
          send({ type: "title_updated", conversationId: id, title: cleanTitle });
        }
      }
    } catch (error) {
      if (!res.headersSent) throw error;
      if (!signal.aborted) send({ type: "error", error: errorMessage(error) });
    } finally {
      controllers.delete(controller);
      if (conversationRuns.get(id) === controller) conversationRuns.delete(id);
      if (res.headersSent && !res.destroyed && !res.writableEnded) res.end();
    }
  }

  async function localCompletion(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readBody(req);
    const model = requireInstalled(selectedModel(optionalString(body, "model")));
    const stream = optionalBoolean(body, "stream") ?? false;
    if (!Array.isArray(body.messages) || !body.messages.length) throw new HttpError(400, "messages must be a non-empty array.");
    const messages = body.messages.map((input): ChatCompletionInputMessage => {
      const { role, content } = object(input);
      if ((role !== "system" && role !== "user" && role !== "assistant") || typeof content !== "string") {
        throw new HttpError(400, "Each message must have a system, user, or assistant role and string content.");
      }
      return { role, content };
    });
    const temperature = body.temperature ?? db.getSettings().temperature;
    if (typeof temperature !== "number" || !Number.isFinite(temperature) || temperature < 0 || temperature > 2) {
      throw new HttpError(400, "temperature must be between 0 and 2.");
    }
    const modelId = model.definition.id;
    const controller = trackGeneration(res);
    const { signal } = controller;
    const meta = { id: `chatcmpl-${randomUUID()}`, created: Math.floor(Date.now() / 1000), model: modelId };
    const sendChunk = (delta: Record<string, string>, finishReason: string | null = null) =>
      sendSse(res, { ...meta, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: finishReason }] });
    try {
      if (stream) {
        startSse(res);
        trackStream(res);
        sendChunk({ role: "assistant", content: "" });
      }
      const result = await useRuntime(() => runtime.streamChatCompletion({
        modelId, modelPath: model.localPath, contextLength: model.definition.contextLength, messages, temperature, signal,
      }, ({ type, delta }) => {
        if (stream) sendChunk(type === "content" ? { content: delta } : { reasoning_content: delta });
      }), signal);
      if (result.aborted && !signal.aborted) {
        // Upstream inference stream terminated prematurely without a clean finish signal.
        throw new HttpError(502, "The local model stream ended unexpectedly before finishing the reply.");
      }
      if (!result.aborted) recordModelUsed(modelId);
      const finishReason = result.finishReason || "stop";
      if (stream) {
        sendChunk({}, finishReason);
        if (!res.destroyed && !res.writableEnded) res.end("data: [DONE]\n\n");
      } else {
        json(res, {
          ...meta, object: "chat.completion", choices: [{
            index: 0, finish_reason: finishReason, message: {
              role: "assistant", content: result.content,
              ...(result.reasoning === null ? {} : { reasoning_content: result.reasoning }),
            },
          }],
        });
      }
    } catch (error) {
      if (!stream || !res.headersSent) throw error;
      sendSse(res, { error: { message: errorMessage(error), type: "server_error" } });
      if (!res.destroyed && !res.writableEnded) res.end();
    } finally {
      controllers.delete(controller);
    }
  }

  async function exportConversation(res: ServerResponse, id: string, origin: string): Promise<void> {
    const conversation = getConversation(id);
    const messages = db.listMessages(id);
    const modelNames = new Map(modelManager.getCatalog().map((model) => [model.id, model.displayName]));
    const filename = markdownFilename(conversation.title);

    function* markdown() {
      yield `# ${markdownInline(conversation.title)}\n`;
      for (const message of messages) {
        const modelId = message.modelId ?? conversation.modelId;
        const model = modelNames.get(modelId) ?? modelId;
        const label = message.role === "user" ? "You" : message.role === "system" ? "System" :
          model ? `Cloudless (${markdownInline(model)})` : "Cloudless";
        yield `\n**${label}**\n\n`;
        if (message.content) yield `${message.content}\n`;
        for (const image of message.images ?? []) {
          const localFile = requiredApiToken ? imageRuntime?.getImagePath(image.id) : null;
          const href = localFile
            ? pathToFileURL(localFile).href
            : `${origin}/api/images/${encodeURIComponent(image.id)}`;
          yield `[Generated image: ${markdownInline(image.prompt)}](${href})\n`;
        }
        for (const file of message.attachments ?? []) yield `\n${markdownAttachment(file)}\n`;
      }
    }

    res.writeHead(200, {
      "Content-Type": "text/markdown; charset=utf-8",
      "Content-Disposition": `attachment; filename="${filename}"`,
      "Cache-Control": "no-store",
    });
    await pipeline(markdown(), res);
  }

  async function workspaceRoute(
    req: IncomingMessage, res: ServerResponse, id: string, action: string | undefined, target: URL,
  ): Promise<void> {
    if (req.method === "POST" && action === undefined) {
      const { path } = await readBody(req);
      getConversation(id);
      if (path !== null && typeof path !== "string") throw new HttpError(400, "path must be a folder path or null.");
      const workspace = path === null ? null : await inspectWorkspace(path);
      if (closing) throw new HttpError(503, "Cloudless is shutting down.");
      getConversation(id);
      return json(res, { conversation: db.updateConversation(id, { workspacePath: workspace?.path ?? null }), workspace });
    }
    const read = req.method === "GET" && (action === "tree" || action === "file" || action === "git");
    const write = req.method === "POST" && (action === "apply" || action === "undo");
    if (!read && !write) throw new HttpError(404, "Not found.");
    const body = write ? await readBody(req) : {};
    const { workspacePath } = getConversation(id);
    if (!workspacePath) throw new HttpError(409, "Link a workspace folder first.");
    // Linked folders are already canonical. Never silently follow a replacement symlink.
    let canonical: string;
    try { canonical = realpathSync(workspacePath); }
    catch { throw new HttpError(404, "Workspace folder not found."); }
    if (canonical !== workspacePath) throw new HttpError(409, "The workspace folder has moved. Link it again.");
    if (action === "tree") {
      const entries = await listWorkspaceTree(workspacePath);
      const workspace = await inspectWorkspace(workspacePath);
      if (workspace.path !== workspacePath) throw new HttpError(409, "The workspace folder has moved. Link it again.");
      return json(res, { workspace, entries });
    }
    if (action === "git") return json(res, await getWorkspaceGitStatus(workspacePath));
    if (action === "undo") {
      const token = optionalString(body, "undoToken");
      if (!token) throw new HttpError(400, "undoToken is required.");
      return json(res, await undoWorkspaceEdit(workspacePath, token));
    }
    const path = action === "file" ? target.searchParams.get("path") : optionalString(body, "path");
    if (!path) throw new HttpError(400, "path is required.");
    if (action === "file") return json(res, await readWorkspaceFile(workspacePath, path));
    const content = optionalString(body, "content");
    if (content === undefined) throw new HttpError(400, "content is required.");
    return json(res, await applyWorkspaceEdit(workspacePath, path, content));
  }

  async function serveImage(res: ServerResponse, id: string, headOnly: boolean): Promise<void> {
    const path = imageRuntime?.getImagePath(id);
    if (!path) throw new HttpError(404, "Image not found.");
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "ENOTDIR" || error.code === "ELOOP") {
        throw new HttpError(404, "Image not found.");
      }
      throw error;
    });
    try {
      const info = await file.stat();
      if (!info.isFile()) throw new HttpError(404, "Image not found.");
      res.writeHead(200, {
        "Content-Type": "image/png", "Content-Length": info.size, "Cache-Control": "private, max-age=31536000, immutable",
      });
      if (headOnly) res.end();
      else await pipeline(file.createReadStream({ autoClose: false }), res);
    } finally {
      await file.close();
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    applyCors(req, res, !webDistDir);
    if (closing) throw new HttpError(503, "Cloudless is shutting down.");
    if (Number(req.headers["content-length"]) > maxJsonBytes) throw new HttpError(413, "Request body is too large.");
    if (req.method === "OPTIONS") {
      res.writeHead(204).end();
      return;
    }
    let target: URL;
    let route: string;
    try {
      target = new URL(req.url ?? "/", "http://127.0.0.1");
      route = decodeURIComponent(target.pathname);
    } catch {
      throw new HttpError(400, "Malformed URL.");
    }
    const method = req.method;
    if (requiredApiToken && (route === "/api" || route.startsWith("/api/"))) {
      if (!validApiToken(req, requiredApiToken)) {
        throw new HttpError(401, "Missing or invalid Cloudless session token.");
      }
    }
    if (route === "/api/visual-frame" && method === "POST") {
      const body = await readBody(req);
      const html = optionalString(body, "html");
      if (!html || !html.trim()) throw new HttpError(400, "html is required.");
      if (Buffer.byteLength(html, "utf8") > maxVisualFrameBytes) {
        throw new HttpError(413, "Visual frame HTML is too large.");
      }
      const now = Date.now();
      pruneVisualFrames(now);
      const id = randomBytes(16).toString("hex");
      const inlinedHtml = await inlineLocalVisualImages(html, imageRuntime);
      visualFrames.set(id, { html: inlinedHtml, expiresAt: now + visualFrameTtlMs });
      return json(res, { id, url: `/visual-frame/${id}` }, 201);
    }
    const visualFrameRoute = /^\/visual-frame\/([a-f0-9]{32})$/.exec(route);
    if (visualFrameRoute?.[1] && (method === "GET" || method === "HEAD")) {
      const now = Date.now();
      pruneVisualFrames(now);
      const entry = visualFrames.get(visualFrameRoute[1]);
      if (!entry) throw new HttpError(404, "Visual frame not found.");
      entry.expiresAt = now + visualFrameTtlMs;
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy": VISUAL_FRAME_CSP,
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        "Cache-Control": "no-store",
      });
      if (method === "HEAD") res.end();
      else res.end(entry.html);
      return;
    }
    if (route === "/api/health" && method === "GET") {
      return json(res, {
        ok: true, version, readyForChat: setup.getStatus().readyForChat, activeModelId: runtime.getActiveModelId(),
      });
    }
    if (route === "/api/system" && method === "GET") {
      const router = runtime as Partial<Pick<AdaptiveInferenceRouter, "getAccelerationInfo">>;
      return json(res, {
        hardware,
        paths: { dataDir: paths.dataDir, modelsDir: paths.modelsDir },
        runtime: runtime.getRuntimeInfo(),
        ...(router.getAccelerationInfo ? { acceleration: router.getAccelerationInfo() } : {}),
      });
    }
    if (route === "/api/system/engine" && method === "POST") {
      const router = runtime as Partial<Pick<AdaptiveInferenceRouter, "setPreference" | "getAccelerationInfo">>;
      const preference = optionalString(await readBody(req), "preference");
      if (preference !== "auto" && preference !== "mlx" && preference !== "llama") {
        throw new HttpError(400, "preference must be auto, mlx, or llama.");
      }
      const acceleration = await useRuntime(async () => {
        if (!router.setPreference || !router.getAccelerationInfo) throw new HttpError(503, "Engine selection is unavailable.");
        await router.setPreference(preference);
        return router.getAccelerationInfo();
      });
      return json(res, { ok: true, acceleration });
    }
    if (route === "/api/setup/status" && method === "GET") return json(res, setup.getStatus());
    if (route === "/api/setup/start" && method === "POST") {
      const force = optionalBoolean(await readBody(req), "force");
      if (force) db.updateSettings({ dismissedModelIds: [], autoSetupCompleted: false });
      void setup.startAutoSetup({ force }).catch((error) => console.error("Cloudless setup failed:", errorMessage(error)));
      return json(res, setup.getStatus());
    }
    if (route === "/api/setup/pause" && method === "POST") {
      setup.pauseBackgroundDownloads?.();
      return json(res, setup.getStatus());
    }
    if (route === "/api/setup/resume" && method === "POST") {
      setup.resumeBackgroundDownloads?.();
      return json(res, setup.getStatus());
    }
    if (route === "/api/events" && method === "GET") return eventStream(res);
    if (route === "/api/image-models" && method === "GET") return json(res, imageRuntime?.getModels() ?? []);
    const imageModelRoute = /^\/api\/image-models\/([^/]+)$/.exec(route);
    if (method === "DELETE" && imageModelRoute?.[1]) {
      const id = imageModelRoute[1];
      if (!imageRuntime?.getModels().some((model) => model.definition.id === id)) throw new HttpError(404, "Image model not found.");
      await useRuntime(() => imageRuntime.deleteModel(id));
      publishStorageUsage();
      return json(res, { ok: true });
    }
    const imageRoute = /^\/api\/images\/([^/]+)$/.exec(route);
    if (imageRoute?.[1] && (method === "GET" || method === "HEAD")) return serveImage(res, imageRoute[1], method === "HEAD");
    if (route === "/api/storage" && method === "GET") return json(res, await getStorageManager().getSummary(storageSettings()));
    if (route === "/api/storage/cleanup" && method === "POST") {
      const aggressive = optionalBoolean(await readBody(req), "aggressive") ?? false;
      return json(res, await runStorageHygiene(aggressive));
    }
    const legacyStorageItem = /^\/api\/storage\/item\/(legacy:[^/]+)$/.exec(route)?.[1];
    if (method === "DELETE" && legacyStorageItem) {
      if (!await getStorageManager().deleteLegacyModelFile?.(legacyStorageItem)) {
        throw new HttpError(404, "Legacy model file not found.");
      }
      publishStorageUsage();
      return json(res, { ok: true });
    }
    if (route === "/api/models" && method === "GET") return json(res, modelManager.getModels());
    const modelRoute = /^\/api\/models\/([^/]+)(?:\/(download|cancel|activate))?$/.exec(route);
    if (modelRoute?.[1]) {
      const id = modelRoute[1];
      const action = modelRoute[2];
      const model = selectedModel(id);
      if (method === "POST" && action === "download") {
        setModelDismissed(id, false);
        return json(res, await modelManager.startDownload(id));
      }
      if (method === "POST" && action === "cancel") {
        setModelDismissed(id, true);
        await modelManager.cancelDownload(id);
        return json(res, { ok: true });
      }
      if (method === "POST" && action === "activate") {
        await useRuntime(async () => {
          const installed = requireInstalled(selectedModel(id));
          await runtime.ensureModelLoaded(id, installed.localPath, installed.definition.contextLength);
        });
        return json(res, { ok: true, activeModelId: runtime.getActiveModelId() });
      }
      if (method === "DELETE" && action === undefined && model) {
        setModelDismissed(id, true);
        await useRuntime(async () => {
          if (id === runtime.getActiveModelId() || id === runtime.getLoadingModelId()) await runtime.stop();
          await modelManager.deleteModel(id);
        });
        return json(res, { ok: true });
      }
    }

    if (route === "/api/conversations") {
      if (method === "GET") return json(res, db.listConversations(target.searchParams.get("search") ?? undefined));
      if (method === "POST") {
        const body = await readBody(req);
        const requested = optionalString(body, "modelId");
        const model = requested === "auto" ? undefined :
          selectedModel(requested) ?? modelManager.getRecommendedModels()[0] ?? modelManager.getModels()[0];
        const title = optionalString(body, "title")?.trim();
        return json(res, db.createConversation(requested === "auto" ? requested : model?.definition.id ?? "", title || undefined), 201);
      }
    }
    const workspace = /^\/api\/conversations\/([^/]+)\/workspace(?:\/(tree|file|apply|undo|git))?$/.exec(route);
    if (workspace?.[1]) return workspaceRoute(req, res, workspace[1], workspace[2], target);
    const conversationRoute = /^\/api\/conversations\/([^/]+)(?:\/(messages|stop|export))?$/.exec(route);
    if (conversationRoute?.[1]) {
      const id = conversationRoute[1];
      const action = conversationRoute[2];
      if (method === "POST" && action === "messages") return conversationChat(req, res, id);
      if (method === "GET" && action === "export") return exportConversation(res, id, `http://${req.headers.host}`);
      if (method === "POST" && action === "stop") {
        getConversation(id);
        conversationRuns.get(id)?.abort();
        return json(res, { ok: true });
      }
      if (action === undefined) {
        if (method === "GET") return json(res, { conversation: getConversation(id), messages: db.listMessages(id) });
        if (method === "PATCH") {
          const body = await readBody(req);
          getConversation(id);
          const title = optionalString(body, "title")?.trim();
          const modelId = optionalString(body, "modelId");
          const pinned = optionalBoolean(body, "pinned");
          if (title === "") throw new HttpError(400, "A title is required.");
          if (modelId !== undefined && modelId !== "auto") selectedModel(modelId);
          return json(res, db.updateConversation(id, {
            ...(title === undefined ? {} : { title }),
            ...(modelId === undefined ? {} : { modelId }),
            ...(pinned === undefined ? {} : { pinned }),
          }));
        }
        if (method === "DELETE") {
          getConversation(id);
          conversationRuns.get(id)?.abort();
          const imageIds = imageRuntime
            ? new Set(db.listMessages(id).flatMap((message) => message.images?.map((image) => image.id) ?? []))
            : new Set<string>();
          db.deleteConversation(id);
          if (imageRuntime && imageIds.size) {
            const referenced = db.listReferencedImageIds();
            const results = await Promise.allSettled([...imageIds].filter((imageId) => !referenced.has(imageId))
              .map((imageId) => imageRuntime.deleteImageFile(imageId)));
            if (results.some((result) => result.status === "rejected")) {
              console.error("Cloudless could not remove all deleted conversation images. Storage cleanup will retry.");
            }
            publishStorageUsage();
          }
          return json(res, { ok: true });
        }
      }
    }
    if (route === "/api/settings") {
      if (method === "GET") return json(res, db.getSettings());
      if (method === "PATCH") {
        const body = await readBody(req);
        const patch: Partial<AppSettings> = {};
        const theme = optionalString(body, "theme");
        if (theme !== undefined) {
          if (theme !== "system" && theme !== "light" && theme !== "dark") throw new HttpError(400, "Invalid theme.");
          patch.theme = theme;
        }
        if (body.defaultModelId === null || body.defaultModelId === "auto") patch.defaultModelId = null;
        else if (body.defaultModelId !== undefined) {
          const id = optionalString(body, "defaultModelId")!;
          selectedModel(id);
          patch.defaultModelId = id;
        }
        const prompt = optionalString(body, "systemPrompt");
        if (prompt !== undefined) patch.systemPrompt = prompt;
        const autoSetupCompleted = optionalBoolean(body, "autoSetupCompleted");
        if (autoSetupCompleted !== undefined) patch.autoSetupCompleted = autoSetupCompleted;
        if (body.dismissedModelIds !== undefined) {
          const ids = body.dismissedModelIds;
          if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string" || !id.trim() || id !== id.trim())) {
            throw new HttpError(400, "dismissedModelIds must be an array of non-empty model IDs.");
          }
          patch.dismissedModelIds = [...new Set<string>(ids)];
        }
        const localApiEnabled = optionalBoolean(body, "localApiEnabled");
        if (localApiEnabled !== undefined) patch.localApiEnabled = localApiEnabled;
        const webAccessEnabled = optionalBoolean(body, "webAccessEnabled");
        if (webAccessEnabled !== undefined) patch.webAccessEnabled = webAccessEnabled;
        if (body.temperature !== undefined) {
          const temp = body.temperature;
          if (typeof temp !== "number" || !Number.isFinite(temp) || temp < 0 || temp > 2) {
            throw new HttpError(400, "temperature must be between 0 and 2.");
          }
          patch.temperature = temp;
        }
        if (body.storageBudgetGB !== undefined) {
          const budget = body.storageBudgetGB;
          if (typeof budget !== "number" || !Number.isFinite(budget) || budget < 0 || budget > UNLIMITED_STORAGE_BUDGET_GB) {
            throw new HttpError(400, "storageBudgetGB must be between 0 and 2000.");
          }
          patch.storageBudgetGB = budget;
        }
        const autoCleanupEnabled = optionalBoolean(body, "autoCleanupEnabled");
        if (autoCleanupEnabled !== undefined) patch.autoCleanupEnabled = autoCleanupEnabled;
        const updated = db.updateSettings(patch);
        if (patch.storageBudgetGB !== undefined || patch.autoCleanupEnabled !== undefined) publishStorageUsage();
        return json(res, updated);
      }
    }
    if (route === "/v1" || route.startsWith("/v1/")) {
      if (!db.getSettings().localApiEnabled) throw new HttpError(403, "Enable the Local API in Cloudless Settings first.");
      if (route === "/v1/models" && method === "GET") {
        return json(res, {
          object: "list", data: modelManager.getInstalledModels().map(({ definition }) => ({
            id: definition.id, object: "model", created: 0, owned_by: "cloudless",
          })),
        });
      }
      if (route === "/v1/chat/completions" && method === "POST") return localCompletion(req, res);
    } else if (route !== "/api" && !route.startsWith("/api/") && webRoot && serveWeb(req, res, webRoot, route)) {
      return;
    }
    throw new HttpError(404, "Not found.");
  }

  const server = createServer({ requestTimeout: 30_000, headersTimeout: 10_000, connectionsCheckingInterval: 5_000 }, (req, res) => {
    const task = handle(req, res).catch((error) => {
      const status = error instanceof HttpError || error instanceof WorkspaceError ? error.status : 500;
      if (status === 500 && !res.destroyed) console.error("Cloudless request failed:", errorMessage(error));
      if (res.destroyed || res.writableEnded) return;
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (!req.complete) {
        // Drain without buffering so a client still uploading can receive its
        // 413 instead of a connection reset. The request timeout bounds the drain.
        if (status === 413) req.resume();
        else res.setHeader("Connection", "close");
      }
      const message = status === 500 ? "Cloudless could not complete this request." : errorMessage(error);
      const localApi = /^\/v1(?:[/?]|$)/.test(req.url ?? "");
      json(res, localApi ? { error: { message, type: status === 500 ? "server_error" : "invalid_request_error" } } :
        { error: message }, status);
    }).finally(() => requests.delete(task));
    requests.add(task);
    void task.catch(() => res.destroy());
  });

  return Object.assign(server, {
    runStorageHygiene,
    async closeAll() {
      closing = true;
      stopEventBroadcasts();
      eventClients.clear();
      for (const controller of controllers) controller.abort();
      for (const res of connections) {
        if (!res.writableFinished && !res.destroyed) {
          // These sockets were still active when the HTTP listener began closing.
          res.once("finish", () => server.closeIdleConnections());
          if (!res.writableEnded) res.end();
        }
      }
      await Promise.allSettled([...requests]);
      server.closeIdleConnections();
    },
  });
}
