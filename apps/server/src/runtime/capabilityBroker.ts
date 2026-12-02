import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { ModelState, ModelUse } from "@cloudless/shared";
import type { ILlamaRuntime } from "../engineTypes.js";
import { clampText, IMAGE_TOKEN_ESTIMATE } from "./agentOrchestrator.js";
import { isPromptInjectionMemory } from "./memoryGuard.js";

export const PICTURE_FAILED = "I couldn't look at that picture. Try again, or switch this chat to Auto.";
export const PICTURE_OFFLINE = "I can't look at pictures while web access is off. I need a one-time download first. Turn web access on in Settings and send the picture again.";

/** Follows the caller, not other turns waiting for the same queue. */
export const runtimeScope = new AsyncLocalStorage<{ slot: boolean; depth: number }>();

export interface PictureCall {
  model: ModelState;
  contextLength: number;
  content: string;
  images: string[];
  surface: "chat" | "make" | "project";
  signal: AbortSignal;
  useRuntime: <T>(run: () => Promise<T>, signal?: AbortSignal) => Promise<T>;
  getProjector: () => Promise<{ path: string; fetched: boolean }>;
  stream: ILlamaRuntime["streamChatCompletion"];
  onModelLoading?: () => void;
  onModelReady?: () => void;
}
interface PictureResult { text: string | null; use: ModelUse; error?: string }
const calls = new WeakMap<AbortSignal, Promise<PictureResult>>();
const INSTRUCTION = "Describe each picture for someone who cannot see it in at most 250 words, then answer the person's message below.";
const ANSWER_TOKENS = 1024;

/**
 * The person's message, cut to what the reader's window has left after the pictures, the answer
 * and the instruction. The reader's request is not trimmed anywhere else.
 */
export function questionFor(content: string, contextLength: number, images: number): string {
  return clampText(content, Math.max(128, contextLength - ANSWER_TOKENS - images * IMAGE_TOKEN_ESTIMATE - 64));
}

export function has(need: "see", models: readonly ModelState[]): boolean {
  return need === "see" && models.some((model) => model.status === "installed" && Boolean(model.definition.mmproj));
}

/** One host call per turn. Only the host supplies the pictures and chooses the reader. */
export function call(input: PictureCall): Promise<PictureResult> {
  const scope = runtimeScope.getStore();
  if (scope?.slot) throw new Error("A picture call cannot start while holding the runtime slot.");
  if (scope?.depth) throw new Error("A helper cannot start a picture call.");
  const previous = calls.get(input.signal);
  if (previous) return previous;
  const pending = (async (): Promise<PictureResult> => {
    const began = Date.now();
    const use: ModelUse = {
      id: randomUUID(), need: "see", origin: "recipe",
      modelId: input.model.definition.id, modelName: input.model.definition.displayName,
      outcome: "failed", loadMs: null, promptTokensPerSecond: null, tokensPerSecond: null,
      durationMs: 0, authorEngine: null, authorLoadMs: null,
    };
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const controller = new AbortController();
    let rejectInterrupted!: (reason: unknown) => void;
    const interrupted = new Promise<never>((_resolve, reject) => { rejectInterrupted = reject; });
    // Stop can arrive while a projector is still being fetched.
    void interrupted.catch(() => {});
    const stop = () => {
      controller.abort(input.signal.reason);
      rejectInterrupted(input.signal.reason);
    };
    input.signal.addEventListener("abort", stop, { once: true });
    try {
      input.signal.throwIfAborted();
      if (!has("see", [input.model]) || input.images.length === 0 || input.images.length > 5) throw new Error(PICTURE_FAILED);
      // Downloading has Stop, but does not spend the inference deadline.
      const projector = await Promise.race([input.getProjector(), interrupted]);
      if (projector.fetched) use.fetchedProjector = true;
      input.signal.throwIfAborted();
      const work = input.useRuntime(async () => {
        controller.signal.throwIfAborted();
        timer = setTimeout(() => {
          timedOut = true;
          controller.abort();
          rejectInterrupted(new Error(PICTURE_FAILED));
        }, input.surface === "project" ? 300_000 : 120_000);
        return runtimeScope.run({ slot: true, depth: 1 }, () => input.stream({
          modelId: input.model.definition.id, modelPath: input.model.localPath!,
          mmprojPath: projector.path, contextLength: input.contextLength,
          messages: [{ role: "user", content: [
            { type: "text", text: `${INSTRUCTION}\n\n${questionFor(input.content, input.contextLength, input.images.length)}` },
            ...input.images.map((url) => ({ type: "image_url" as const, image_url: { url } })),
          ] }],
          enableThinking: false, maxTokens: ANSWER_TOKENS, signal: controller.signal,
          onModelLoading: () => { if (!controller.signal.aborted) input.onModelLoading?.(); },
          onModelReady: () => { if (!controller.signal.aborted) input.onModelReady?.(); },
        }, () => {}));
      }, input.signal);
      // The caller can leave promptly. The queued work still owns its slot until the engine settles.
      const result = await Promise.race([work, interrupted]);
      use.loadMs = result.loadMs;
      use.promptTokensPerSecond = result.promptTokensPerSecond;
      use.tokensPerSecond = result.tokensPerSecond;
      if (input.signal.aborted || timedOut || result.aborted || !result.content.trim()) throw new Error(PICTURE_FAILED);
      use.outcome = "ok";
      if (isPromptInjectionMemory(result.content)) use.flagged = true;
      return { text: result.content.trim(), use };
    } catch (error) {
      use.outcome = input.signal.aborted ? "cancelled" : timedOut ? "timed_out"
        : error instanceof Error && error.message === PICTURE_OFFLINE ? "not_available" : "failed";
      return { text: null, use, error: use.outcome === "not_available" ? PICTURE_OFFLINE : PICTURE_FAILED };
    } finally {
      clearTimeout(timer);
      input.signal.removeEventListener("abort", stop);
      use.durationMs = Date.now() - began;
    }
  })();
  calls.set(input.signal, pending);
  return pending;
}
