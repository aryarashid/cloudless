import { randomUUID } from "node:crypto";
import { createReadStream, existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { extname, isAbsolute, relative, resolve, sep } from "node:path";
import type {
  AppSettings, ChatStreamEvent, Conversation, HardwareProfile, ModelState, ServerEvent,
} from "@cloudless/shared";
import type {
  ChatCompletionInputMessage, CloudlessPaths, ILlamaRuntime, IModelManager, ISetupOrchestrator,
  StreamCompletionResult,
} from "../engineTypes.js";
import type { CloudlessDatabase } from "../storage/database.js";

interface ApiDeps {
  db: CloudlessDatabase;
  hardware: HardwareProfile;
  modelManager: IModelManager;
  runtime: ILlamaRuntime;
  setup: ISetupOrchestrator;
  paths: CloudlessPaths;
  webDistDir?: string;
}

const version = "1.0.0";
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
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(value));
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
  if (!res.destroyed && !res.writableEnded) {
    if (res.writableLength > 4 * 1024 * 1024) res.destroy();
    else res.write(`data: ${JSON.stringify(value)}\n\n`);
  }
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
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > 2 * 1024 * 1024) {
      req.resume();
      throw new HttpError(413, "Request body is too large.");
    }
    chunks.push(chunk);
  }
  if (size === 0) return {};
  try {
    return object(JSON.parse(Buffer.concat(chunks).toString("utf8")));
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, "Malformed JSON.");
  }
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

function applyCors(req: IncomingMessage, res: ServerResponse): void {
  const host = req.headers.host;
  if (!host || !loopbackHost.test(host)) throw new HttpError(403, "Cloudless only accepts local requests.");
  res.setHeader("Vary", "Origin");
  res.setHeader("X-Content-Type-Options", "nosniff");
  const origin = req.headers.origin;
  if (origin === undefined) return;
  if (origin !== `http://${host}` && !devOrigins.has(origin)) {
    throw new HttpError(403, "This origin cannot access the local Cloudless server.");
  }
  res.setHeader("Access-Control-Allow-Origin", origin);
  res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, POST, PATCH, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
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

function trimMessagesToContext(
  messages: ChatCompletionInputMessage[],
  contextLength: number,
): ChatCompletionInputMessage[] {
  const budget = Math.max(1024, Math.floor(contextLength * 0.75));
  const system = messages[0]?.role === "system" ? messages[0] : undefined;
  const body = system ? messages.slice(1) : messages;
  if (body.length <= 1) return messages;
  let used = system ? estimateTokens(system.content) : 0;
  const kept: ChatCompletionInputMessage[] = [];
  for (let i = body.length - 1; i >= 0; i--) {
    const item = body[i]!;
    const cost = estimateTokens(item.content);
    if (kept.length > 0 && used + cost > budget) break;
    kept.push(item);
    used += cost;
  }
  kept.reverse();
  return system ? [system, ...kept] : kept;
}

export function createApiServer({ db, hardware, modelManager, runtime, setup, paths, webDistDir }: ApiDeps):
  Server & { closeAll: () => Promise<void> } {
  const webRoot = webDistDir && existsSync(webDistDir) ? realpathSync(webDistDir) : undefined;
  const connections = new Set<ServerResponse>();
  const requests = new Set<Promise<void>>();
  const controllers = new Set<AbortController>();
  const conversationRuns = new Map<string, AbortController>();
  let closing = false;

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
    res.once("close", () => controller.abort());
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

  function eventStream(res: ServerResponse): void {
    startSse(res);
    trackStream(res);
    const send = (event: ServerEvent) => sendSse(res, event);
    let readyForChat = setup.getStatus().readyForChat;
    const onSetup = (status: ReturnType<ISetupOrchestrator["getStatus"]>) => {
      readyForChat = status.readyForChat;
      send({ type: "setup_update", status });
    };
    const onModel = (model: ModelState) => {
      send({ type: "model_update", model });
      const status = setup.getStatus();
      if (status.readyForChat !== readyForChat) onSetup(status);
    };
    const onModels = (models: ModelState[]) => send({ type: "models_update", models });
    const heartbeat = setInterval(() => send({ type: "heartbeat", timestamp: Date.now() }), 25_000);
    res.once("close", () => {
      clearInterval(heartbeat);
      setup.off("setup_update", onSetup);
      modelManager.off("model_update", onModel);
      modelManager.off("models_update", onModels);
    });
    setup.on("setup_update", onSetup);
    modelManager.on("model_update", onModel);
    modelManager.on("models_update", onModels);
    onSetup(setup.getStatus());
    onModels(modelManager.getModels());
  }

  async function conversationChat(req: IncomingMessage, res: ServerResponse, id: string): Promise<void> {
    const body = await readJson(req);
    const conversation = getConversation(id);
    if (conversationRuns.has(id)) throw new HttpError(409, "This conversation is already generating.");
    const regenerate = optionalBoolean(body, "regenerate") ?? false;
    const input = optionalString(body, "content");
    const requestedModel = optionalString(body, "modelId");
    const model = requireInstalled(selectedModel(requestedModel ?? (conversation.modelId || undefined)));
    const modelId = model.definition.id;
    const contextLength = model.definition.contextLength;
    const history = db.listMessages(id);
    let userMessage;
    if (regenerate) {
      userMessage = history.findLast((message) => message.role === "user");
      if (!userMessage) throw new HttpError(400, "There is no user message to regenerate.");
      db.deleteMessagesAfter(id, userMessage.id);
    } else {
      if (!input?.trim()) throw new HttpError(400, "A message is required.");
      userMessage = db.addMessage({ conversationId: id, content: input, role: "user", modelId });
    }
    if (conversation.modelId !== modelId) db.updateConversation(id, { modelId });
    const settings = db.getSettings();
    const savedMessages = db.listMessages(id);
    const firstExchange = !savedMessages.some((message) =>
      message.role === "assistant" && !message.aborted && Boolean(message.content.trim()));
    const rawMessages: ChatCompletionInputMessage[] = savedMessages
      .filter((message) => !message.aborted || Boolean(message.content))
      .map(({ role, content }) => ({ role, content }));
    if (settings.systemPrompt.trim()) rawMessages.unshift({ role: "system", content: settings.systemPrompt });
    const messages = trimMessagesToContext(rawMessages, contextLength);

    const controller = trackGeneration(res);
    const { signal } = controller;
    conversationRuns.set(id, controller);
    startSse(res);
    trackStream(res);
    const send = (event: ChatStreamEvent) => sendSse(res, event);
    send({ type: "user_message", message: userMessage });
    let partialContent = "";
    let partialReasoning = "";
    let reasoningStart: number | undefined;
    let reasoningEnd: number | undefined;
    try {
      let result: StreamCompletionResult;
      try {
        result = await useRuntime(() => runtime.streamChatCompletion({
          modelId, modelPath: model.localPath, contextLength,
          messages, temperature: settings.temperature, signal,
          onModelLoading: () => send({ type: "model_loading", modelId, modelName: model.definition.displayName }),
          onModelReady: () => send({ type: "model_ready", modelId }),
        }, (chunk) => {
          if (chunk.type === "reasoning") {
            partialReasoning += chunk.delta;
            reasoningStart ??= Date.now();
          } else {
            partialContent += chunk.delta;
            if (reasoningStart !== undefined) reasoningEnd ??= Date.now();
          }
          send({ type: chunk.type === "reasoning" ? "reasoning_delta" : "content_delta", delta: chunk.delta });
        }), signal);
      } catch (error) {
        if (!signal.aborted) throw error;
        result = {
          content: partialContent, reasoning: partialReasoning || null,
          reasoningDurationMs: reasoningStart === undefined ? null : (reasoningEnd ?? Date.now()) - reasoningStart,
          tokensPerSecond: null, aborted: true,
        };
      }
      if (!db.getConversation(id)) return;
      const message = db.addMessage({ ...result, conversationId: id, role: "assistant", modelId });
      send({ type: "done", message });
      conversationRuns.delete(id);
      if (!signal.aborted && !result.aborted && result.content.trim() && firstExchange && conversation.title === "New chat") {
        // Never overwrite a title the user changed, including while inference was running.
        const prompt = userMessage.content;
        let title: string | null = null;
        try {
          title = await useRuntime(
            () => runtime.generateQuickTitle(modelId, model.localPath, contextLength, prompt, result.content),
          );
        } catch {
          // A failed inference title should not leave a completed first chat unnamed.
        }
        const cleanTitle = (title?.trim() || prompt.trim().replace(/\s+/g, " ").split(" ").slice(0, 8).join(" "))
          .slice(0, 80).trim();
        if (!closing && cleanTitle && db.getConversation(id)?.title === "New chat") {
          db.updateConversation(id, { title: cleanTitle });
          send({ type: "title_updated", conversationId: id, title: cleanTitle });
        }
      }
    } catch (error) {
      send({ type: "error", error: errorMessage(error) });
    } finally {
      controllers.delete(controller);
      if (conversationRuns.get(id) === controller) conversationRuns.delete(id);
      res.end();
    }
  }

  async function localCompletion(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readJson(req);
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
    if (stream) {
      startSse(res);
      trackStream(res);
      sendChunk({ role: "assistant", content: "" });
    }
    try {
      const result = await useRuntime(() => runtime.streamChatCompletion({
        modelId, modelPath: model.localPath, contextLength: model.definition.contextLength, messages, temperature, signal,
      }, ({ type, delta }) => {
        if (stream) sendChunk(type === "content" ? { content: delta } : { reasoning_content: delta });
      }), signal);
      if (stream) {
        sendChunk({}, "stop");
        if (!res.destroyed && !res.writableEnded) res.end("data: [DONE]\n\n");
      } else {
        json(res, {
          ...meta, object: "chat.completion", choices: [{
            index: 0, finish_reason: "stop", message: {
              role: "assistant", content: result.content,
              ...(result.reasoning === null ? {} : { reasoning_content: result.reasoning }),
            },
          }],
        });
      }
    } catch (error) {
      if (!stream) throw error;
      sendSse(res, { error: { message: errorMessage(error), type: "server_error" } });
      res.end();
    } finally {
      controllers.delete(controller);
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    applyCors(req, res);
    if (closing) throw new HttpError(503, "Cloudless is shutting down.");
    if (req.method === "OPTIONS") {
      res.writeHead(204).end();
      return;
    }
    const target = new URL(req.url ?? "/", "http://127.0.0.1");
    let route: string;
    try {
      route = decodeURIComponent(target.pathname);
    } catch {
      throw new HttpError(400, "Malformed URL.");
    }
    const method = req.method;
    if (route === "/api/health" && method === "GET") {
      return json(res, {
        ok: true, version, readyForChat: setup.getStatus().readyForChat, activeModelId: runtime.getActiveModelId(),
      });
    }
    if (route === "/api/system" && method === "GET") {
      return json(res, { hardware, paths: { dataDir: paths.dataDir, modelsDir: paths.modelsDir }, runtime: runtime.getRuntimeInfo() });
    }
    if (route === "/api/setup/status" && method === "GET") return json(res, setup.getStatus());
    if (route === "/api/setup/start" && method === "POST") {
      const force = optionalBoolean(await readJson(req), "force");
      void setup.startAutoSetup({ force }).catch((error) => console.error("Cloudless setup failed:", errorMessage(error)));
      return json(res, setup.getStatus());
    }
    if (route === "/api/events" && method === "GET") return eventStream(res);
    if (route === "/api/models" && method === "GET") return json(res, modelManager.getModels());
    const modelRoute = /^\/api\/models\/([^/]+)(?:\/(download|cancel|activate))?$/.exec(route);
    if (modelRoute?.[1]) {
      const id = modelRoute[1];
      const action = modelRoute[2];
      const model = selectedModel(id);
      if (method === "POST" && action === "download") return json(res, await modelManager.startDownload(id));
      if (method === "POST" && action === "cancel") {
        modelManager.cancelDownload(id);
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
        const body = await readJson(req);
        const requested = optionalString(body, "modelId");
        const model = selectedModel(requested) ?? modelManager.getRecommendedModels()[0] ?? modelManager.getModels()[0];
        const title = optionalString(body, "title")?.trim();
        return json(res, db.createConversation(model?.definition.id ?? "", title || undefined), 201);
      }
    }
    const conversationRoute = /^\/api\/conversations\/([^/]+)(?:\/(messages|stop))?$/.exec(route);
    if (conversationRoute?.[1]) {
      const id = conversationRoute[1];
      const action = conversationRoute[2];
      if (method === "POST" && action === "messages") return conversationChat(req, res, id);
      if (method === "POST" && action === "stop") {
        getConversation(id);
        conversationRuns.get(id)?.abort();
        return json(res, { ok: true });
      }
      if (action === undefined) {
        if (method === "GET") return json(res, { conversation: getConversation(id), messages: db.listMessages(id) });
        if (method === "PATCH") {
          const body = await readJson(req);
          getConversation(id);
          const title = optionalString(body, "title")?.trim();
          const modelId = optionalString(body, "modelId");
          const pinned = optionalBoolean(body, "pinned");
          if (title === "") throw new HttpError(400, "A title is required.");
          if (modelId !== undefined) selectedModel(modelId);
          return json(res, db.updateConversation(id, {
            ...(title === undefined ? {} : { title }),
            ...(modelId === undefined ? {} : { modelId }),
            ...(pinned === undefined ? {} : { pinned }),
          }));
        }
        if (method === "DELETE") {
          getConversation(id);
          conversationRuns.get(id)?.abort();
          db.deleteConversation(id);
          return json(res, { ok: true });
        }
      }
    }
    if (route === "/api/settings") {
      if (method === "GET") return json(res, db.getSettings());
      if (method === "PATCH") {
        const body = await readJson(req);
        const patch: Partial<AppSettings> = {};
        const theme = optionalString(body, "theme");
        if (theme !== undefined) {
          if (theme !== "system" && theme !== "light" && theme !== "dark") throw new HttpError(400, "Invalid theme.");
          patch.theme = theme;
        }
        if (body.defaultModelId === null) patch.defaultModelId = null;
        else if (body.defaultModelId !== undefined) {
          const id = optionalString(body, "defaultModelId")!;
          selectedModel(id);
          patch.defaultModelId = id;
        }
        const prompt = optionalString(body, "systemPrompt");
        if (prompt !== undefined) patch.systemPrompt = prompt;
        const autoSetupCompleted = optionalBoolean(body, "autoSetupCompleted");
        if (autoSetupCompleted !== undefined) patch.autoSetupCompleted = autoSetupCompleted;
        const localApiEnabled = optionalBoolean(body, "localApiEnabled");
        if (localApiEnabled !== undefined) patch.localApiEnabled = localApiEnabled;
        if (body.temperature !== undefined) {
          const temp = body.temperature;
          if (typeof temp !== "number" || !Number.isFinite(temp) || temp < 0 || temp > 2) {
            throw new HttpError(400, "temperature must be between 0 and 2.");
          }
          patch.temperature = temp;
        }
        return json(res, db.updateSettings(patch));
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

  const server = createServer((req, res) => {
    const task = handle(req, res).catch((error) => {
      const status = error instanceof HttpError ? error.status : 500;
      if (status === 500 && !res.destroyed) console.error("Cloudless request failed:", errorMessage(error));
      if (res.headersSent) {
        res.end();
        return;
      }
      const message = status === 500 ? "Cloudless could not complete this request." : errorMessage(error);
      const localApi = /^\/v1(?:[/?]|$)/.test(req.url ?? "");
      json(res, localApi ? { error: { message, type: status === 500 ? "server_error" : "invalid_request_error" } } :
        { error: message }, status);
    });
    requests.add(task);
    void task.finally(() => requests.delete(task));
  });

  return Object.assign(server, {
    async closeAll() {
      closing = true;
      for (const controller of controllers) controller.abort();
      for (const res of connections) {
        if (!res.writableEnded) res.end();
      }
      await Promise.allSettled([...requests]);
    },
  });
}
