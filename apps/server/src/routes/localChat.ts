import type {
  ChatCompletionInputMessage, ChatContentPart, StreamCompletionOptions, ToolCallRecord, ToolDefinition,
} from "../engineTypes.js";

export class LocalChatError extends Error {
  readonly status = 400;
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new LocalChatError("Expected a JSON object.");
  return value as Record<string, unknown>;
}

function functionName(value: unknown): string {
  if (typeof value !== "string" || !/^[\w.-]{1,128}$/.test(value)) throw new LocalChatError("Invalid function name.");
  return value;
}

function toolDefinitions(tools: unknown): ToolDefinition[] {
  if (tools == null) return [];
  if (!Array.isArray(tools) || tools.length > 128) throw new LocalChatError("Expected up to 128 function tools.");
  const names = new Set<string>();
  return tools.map(item => {
    const tool = object(item);
    if (tool.type !== "function") throw new LocalChatError("Only function tools are supported.");
    const fn = object(tool.function);
    const name = functionName(fn.name);
    if (names.has(name)) throw new LocalChatError("Function names must be unique.");
    names.add(name);
    const description = fn.description ?? "";
    if (typeof description !== "string") throw new LocalChatError("Expected a text function description.");
    const parameters = object(fn.parameters ?? { type: "object", properties: {} });
    if (parameters.type != null && parameters.type !== "object") throw new LocalChatError("Function parameters must describe an object.");
    return { type: "function", function: { name, description, parameters } };
  });
}

function toolChoice(choice: unknown, tools: ToolDefinition[]): StreamCompletionOptions["toolChoice"] {
  if (choice == null || choice === "auto" || choice === "none") return choice ?? undefined;
  if (!tools.length) throw new LocalChatError("A tool choice requires tools.");
  if (choice === "required") return choice;
  const named = object(choice);
  const name = functionName(object(named.function).name);
  if (named.type !== "function" || !tools.some(tool => tool.function.name === name)) {
    throw new LocalChatError("The selected function must be in tools.");
  }
  return { type: "function", function: { name } };
}

function messagesFrom(input: unknown, images: string[]): ChatCompletionInputMessage[] {
  if (!Array.isArray(input) || !input.length) throw new LocalChatError("messages must be a non-empty array.");
  const pending = new Map<string, string>();
  const messages = input.map((item): ChatCompletionInputMessage => {
    const message = object(item);
    const role = message.role === "developer" ? "system" : message.role;
    if (role !== "user" && role !== "system" && role !== "assistant" && role !== "tool") {
      throw new LocalChatError("Unsupported message role.");
    }
    if (pending.size && role !== "tool") throw new LocalChatError("Each tool call needs a result before the next turn.");
    const result: ChatCompletionInputMessage = { role, content: null };
    if (role === "tool") {
      const id = message.tool_call_id;
      const name = typeof id === "string" && pending.get(id);
      if (!name || typeof id !== "string") throw new LocalChatError("Expected a matching tool_call_id.");
      result.tool_call_id = id;
      result.name = name;
      pending.delete(id);
    }

    if (message.tool_calls != null) {
      if (role !== "assistant" || !Array.isArray(message.tool_calls) || message.tool_calls.length > 128) {
        throw new LocalChatError("Expected up to 128 assistant tool calls.");
      }
      if (message.tool_calls.length) result.tool_calls = message.tool_calls.map(raw => {
        const { id, type, function: fn } = object(raw);
        const { name, arguments: args } = object(fn);
        if (type !== "function" || typeof id !== "string" || !id.trim() || pending.has(id) || typeof args !== "string") {
          throw new LocalChatError("Expected unique function call ids and string arguments.");
        }
        const validName = functionName(name);
        pending.set(id, validName);
        return { id, type, function: { name: validName, arguments: args } };
      });
    }

    const content = message.content;
    if (typeof content === "string") result.content = content;
    else if (Array.isArray(content) && content.length) {
      const before = images.length;
      const parts = content.map((raw): ChatContentPart => {
        const part = object(raw);
        if (part.type === "text" && typeof part.text === "string") return { type: "text", text: part.text };
        if (part.type === "image_url" && role === "user") {
          const url = object(part.image_url).url;
          if (typeof url !== "string") throw new LocalChatError("Expected an image data URL.");
          images.push(url);
          return { type: "image_url", image_url: { url } };
        }
        throw new LocalChatError("Expected text parts or user image_url parts.");
      });
      result.content = before === images.length ? parts.map(p => p.type === "text" ? p.text : "").join("") : parts;
    } else if (content != null || !result.tool_calls) throw new LocalChatError("Missing or invalid message content.");
    return result;
  });
  if (pending.size) throw new LocalChatError("Each tool call needs a result.");
  return messages;
}

/** Only client-supplied tools are exposed. Cloudless does not execute them. */
export function localChatInput(body: Record<string, unknown>) {
  const images: string[] = [];
  const messages = messagesFrom(body.messages, images);
  const tools = toolDefinitions(body.tools);
  const choice = toolChoice(body.tool_choice, tools);
  const parallel = body.parallel_tool_calls;
  if (parallel != null && typeof parallel !== "boolean") throw new LocalChatError("parallel_tool_calls must be boolean.");
  const maxTokens = body.max_completion_tokens ?? body.max_tokens;
  if (maxTokens != null && (typeof maxTokens !== "number" || !Number.isSafeInteger(maxTokens) || maxTokens <= 0 || maxTokens > 2_147_483_647)) {
    throw new LocalChatError("Expected a positive integer token limit.");
  }
  if (body.n != null && body.n !== 1) throw new LocalChatError("Only one completion per request is supported.");
  return {
    images, messages,
    ...(tools.length ? { tools } : {}),
    ...(choice ? { toolChoice: choice } : {}),
    ...(typeof parallel === "boolean" ? { parallelToolCalls: parallel } : {}),
    ...(typeof maxTokens === "number" ? { maxTokens } : {}),
  };
}

export function clientToolCalls(
  input: Pick<StreamCompletionOptions, "tools" | "toolChoice" | "parallelToolCalls">,
  calls: ToolCallRecord[] = [],
): ChatCompletionInputMessage["tool_calls"] {
  if (!input.tools?.length || input.toolChoice === "none") return;
  const choice = input.toolChoice;
  if (!calls.length && (choice === "required" || typeof choice === "object")) throw new Error("The model did not call the requested function.");
  if (!calls.length) return;
  if (input.parallelToolCalls === false && calls.length > 1) throw new Error("The model returned multiple function calls.");
  const ids = new Set<string>();
  return calls.map(({ id, name, arguments: args }) => {
    if (!input.tools?.some(t => t.function.name === name) || (typeof choice === "object" && choice.function.name !== name)) {
      throw new Error("The model returned an unexpected function.");
    }
    if (!id.trim() || ids.has(id)) throw new Error("The model returned invalid call ids.");
    ids.add(id);
    try { object(JSON.parse(args)); }
    catch { throw new Error("The model returned invalid function arguments."); }
    return { id, type: "function", function: { name, arguments: args } };
  });
}
