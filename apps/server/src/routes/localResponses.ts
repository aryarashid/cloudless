import { randomUUID } from "node:crypto";
import { LocalChatError } from "./localChat.js";
import { embedText } from "../storage/library.js";

type Fields = Record<string, unknown>;
function object(value: unknown): Fields {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new LocalChatError("Expected an object.");
  return value as Fields;
}

export function embeddings(body: Fields) {
  if (body.model !== "potion-8m" || (body.dimensions != null && body.dimensions !== 256)) {
    throw new LocalChatError("Use potion-8m with 256 dimensions.");
  }
  const format = body.encoding_format ?? "float";
  if (format !== "float" && format !== "base64") throw new LocalChatError("Use float or base64 encoding.");
  const inputs = Array.isArray(body.input) ? body.input : [body.input];
  let chars = 0;
  if (!inputs.length || inputs.length > 64 || inputs.some(s => typeof s !== "string" || !s.trim() || (chars += s.length) > 32768)) {
    throw new LocalChatError("Send 1 to 64 non-empty strings totaling at most 32,768 characters.");
  }
  let tokens = 0;
  const data = inputs.map((text, index) => {
    const vector = embedText(text, n => { tokens += n; });
    return { object: "embedding", index,
      embedding: format === "base64" ? Buffer.from(vector.buffer).toString("base64") : Array.from(vector) };
  });
  return { object: "list", model: body.model, data, usage: { prompt_tokens: tokens, total_tokens: tokens } };
}

/** Convert only stateless text requests. Never silently discard a client's tools or previous turn. */
export function responseInput(body: Fields): Fields {
  if (body.previous_response_id != null || body.conversation != null || body.store || body.background ||
      body.prompt != null || body.truncation === "auto" || body.tool_choice && body.tool_choice !== "none" && body.tool_choice !== "auto" ||
      body.tools != null && (!Array.isArray(body.tools) || body.tools.length)) {
    throw new LocalChatError("Send the full text conversation with store disabled and no tools.");
  }
  const format = body.text == null ? undefined : object(body.text).format;
  const requested = format == null ? undefined : object(format);
  const messages: Fields[] = [];
  if (body.instructions != null) {
    if (typeof body.instructions !== "string") throw new LocalChatError("Expected text instructions.");
    messages.push({ role: "system", content: body.instructions });
  }
  const input = typeof body.input === "string" ? [{ role: "user", content: body.input }] : body.input;
  if (!Array.isArray(input) || !input.length || input.length > 512) throw new LocalChatError("Expected text or up to 512 input messages.");
  for (const item of input) {
    const { type, role, content } = object(item);
    if ((type != null && type !== "message") || !["user", "assistant", "system", "developer"].includes(String(role))) {
      throw new LocalChatError("Expected a text message.");
    }
    const value = Array.isArray(content) ? content.map(part => {
      const { type, text } = object(part);
      if ((type !== "input_text" && !(role === "assistant" && type === "output_text")) || typeof text !== "string") {
        throw new LocalChatError("Only text content is supported.");
      }
      return text;
    }).join("\n") : content;
    if (typeof value !== "string" || !value.trim()) throw new LocalChatError("Expected non-empty text.");
    messages.push({ role, content: value });
  }
  return { messages, max_completion_tokens: body.max_output_tokens ?? 4096,
    response_format: requested?.type === "json_schema" ? { type: "json_schema", json_schema: requested } : requested };
}

export function textResponse(model: string, send: (event: Fields) => void) {
  const id = "resp_" + randomUUID();
  const itemId = "msg_" + randomUUID();
  const base = { id, object: "response", model, created_at: Math.floor(Date.now() / 1000), store: false,
    error: null, incomplete_details: null, usage: null, tools: [], parallel_tool_calls: false, tool_choice: "none" };
  const item = { id: itemId, type: "message", role: "assistant" };
  const part = { type: "output_text", annotations: [], logprobs: [], text: "" };
  const position = { item_id: itemId, output_index: 0, content_index: 0 };
  let sequence = 0;
  const emit = (type: string, data: Fields) => send({ type, sequence_number: sequence++, ...data });
  return {
    start() {
      const response = { ...base, status: "in_progress", output: [] };
      emit("response.created", { response });
      emit("response.in_progress", { response });
      emit("response.output_item.added", { output_index: 0, item: { ...item, status: "in_progress", content: [] } });
      emit("response.content_part.added", { ...position, part });
    },
    delta(delta: string) { emit("response.output_text.delta", { ...position, delta, logprobs: [] }); },
    finish(text: string, truncated: boolean, stream: boolean) {
      const status = truncated ? "incomplete" : "completed";
      const done = { ...part, text };
      const message = { ...item, status, content: [done] };
      const response = { ...base, status, output: [message],
        incomplete_details: truncated ? { reason: "max_output_tokens" } : null };
      if (stream) {
        emit("response.output_text.done", { ...position, text, logprobs: [] });
        emit("response.content_part.done", { ...position, part: done });
        emit("response.output_item.done", { output_index: 0, item: message });
        emit("response." + status, { response });
      }
      return response;
    },
    fail(message: string) {
      emit("response.failed", { response: { ...base, status: "failed", output: [], error: { code: "server_error", message } } });
    },
  };
}

type Primitive = "string" | "number" | "integer" | "boolean";
type Shape = { type: "object"; properties: Record<string, { type: Primitive }>; required: string[]; additionalProperties: false };

/** Only forward a reconstructed, bounded schema. No external references or arbitrary grammar. */
export function outputFormat(value: unknown) {
  if (value == null) return;
  const format = object(value);
  if (format.type === "text") return;
  if (format.type === "json_object") return { type: "json_object" as const };
  if (format.type !== "json_schema") throw new LocalChatError("Expected text, json_object or json_schema.");
  const descriptor = object(format.json_schema);
  const schema = object(descriptor.schema);
  const entries = Object.entries(object(schema.properties));
  if (schema.type !== "object" || schema.additionalProperties !== false || !entries.length || entries.length > 32 ||
      Object.keys(schema).some(key => !["type", "properties", "required", "additionalProperties", "title", "description"].includes(key)) ||
      !Array.isArray(schema.required) || schema.required.length !== entries.length) {
    throw new LocalChatError("Use a flat object with 1 to 32 required fields and additionalProperties set to false.");
  }
  const required: unknown[] = schema.required;
  const properties = Object.fromEntries(entries.map(([key, field]) => {
    const spec = object(field);
    if (!/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(key) || !required.includes(key) ||
        Object.keys(spec).some(name => !["type", "description", "title"].includes(name)) ||
        typeof spec.type !== "string" || !["string", "number", "integer", "boolean"].includes(spec.type)) {
      throw new LocalChatError("Each required field must be a string, number, integer or boolean.");
    }
    return [key, { type: spec.type as Primitive }];
  }));
  const shape: Shape = { type: "object", properties, required: Object.keys(properties), additionalProperties: false };
  return { type: "json_schema" as const, json_schema: { name: "result", strict: true, schema: shape } };
}

export function matchesOutput(text: string, format: NonNullable<ReturnType<typeof outputFormat>>) {
  try {
    const value = object(JSON.parse(text));
    if (format.type === "json_object") return true;
    const { properties, required } = format.json_schema.schema;
    return Object.keys(value).length === required.length && required.every(key => {
      const type = properties[key]!.type;
      if (!Object.hasOwn(value, key)) return false;
      if (type === "integer") return Number.isSafeInteger(value[key]);
      if (type === "number") return Number.isFinite(value[key]);
      return typeof value[key] === type;
    });
  } catch { return false; }
}
