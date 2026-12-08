import { randomUUID } from "node:crypto";
import type { StreamChunk, ToolCallRecord } from "../engineTypes.js";

/**
 * OpenAI's gpt-oss models write their replies in the Harmony format: each message opens with a
 * header such as `<|channel|>analysis` or `<|channel|>commentary to=functions.web_search` and
 * `<|message|>`, and closes with `<|end|>`, `<|call|>` or `<|return|>`. llama-server parses this
 * itself, but mlx_lm.server passes it through as plain text, so without this parser the model's
 * private reasoning shows up in the reply and its tool calls never run.
 */

/** Something that turns streamed model text into reasoning and content chunks. */
export interface ReplyChunkParser {
  push(text: string): StreamChunk[];
  flush(): StreamChunk[];
}

const HARMONY_OPENERS = ["<|channel|>", "<|start|>"] as const;
const SPECIAL_TOKEN = /<\|([a-z_]+)\|>/;

/** Length of a trailing piece that could be the start of a special token, held back until it is whole. */
function partialTokenLength(text: string): number {
  const at = text.lastIndexOf("<");
  if (at === -1) return 0;
  return /^<(?:\|(?:[a-z_]*(?:\|)?)?)?$/.test(text.slice(at)) ? text.length - at : 0;
}

/** Streams one Harmony reply: `analysis` becomes reasoning, `final` and plain `commentary` become content. */
export class HarmonyStreamParser implements ReplyChunkParser {
  private buffer = "";
  private inBody = false;
  private header = "";
  private channel = "final";
  private recipient: string | null = null;
  private args = "";
  /** Calls the model addressed to a tool, in order. */
  readonly toolCalls: ToolCallRecord[] = [];

  push(text: string): StreamChunk[] {
    const out: StreamChunk[] = [];
    let rest = this.buffer + text;
    this.buffer = "";
    for (let match = SPECIAL_TOKEN.exec(rest); match; match = SPECIAL_TOKEN.exec(rest)) {
      this.text(rest.slice(0, match.index), out);
      rest = rest.slice(match.index + match[0].length);
      this.token(match[1]!);
    }
    const hold = partialTokenLength(rest);
    this.text(rest.slice(0, rest.length - hold), out);
    this.buffer = rest.slice(rest.length - hold);
    return out;
  }

  flush(): StreamChunk[] {
    const out: StreamChunk[] = [];
    const rest = this.buffer;
    this.buffer = "";
    this.text(rest, out);
    // The engine stops on `<|call|>` and does not send it, so the last call ends here.
    this.endMessage();
    // Text after a closed message with no new header is still meant for the reader.
    const stray = this.header.replace(/^\s*assistant\b/, "").trim();
    if (!this.inBody && stray && !stray.includes("<|")) out.push({ type: "content", delta: stray });
    this.header = "";
    return out;
  }

  private text(text: string, out: StreamChunk[]): void {
    if (!text) return;
    if (!this.inBody) {
      this.header += text;
      return;
    }
    if (this.recipient) {
      this.args += text;
      return;
    }
    out.push({ type: this.channel === "analysis" ? "reasoning" : "content", delta: text });
  }

  private token(name: string): void {
    switch (name) {
      case "start":
        this.endMessage();
        this.header = "";
        return;
      case "channel":
        // A new header without the `<|end|>` of the message before it.
        if (this.inBody) this.endMessage();
        this.header += "<|channel|>";
        return;
      case "message":
        if (this.inBody) return;
        this.openMessage();
        return;
      case "end":
      case "return":
      case "call":
        this.endMessage();
        return;
      default:
        // `<|constrain|>` and anything else only describe the message; never shown.
        if (!this.inBody) this.header += " ";
    }
  }

  private openMessage(): void {
    const channel = /<\|channel\|>\s*([A-Za-z_]+)/.exec(this.header)?.[1]?.toLowerCase();
    const recipient = /\bto=([^\s<]+)/.exec(this.header)?.[1] ?? null;
    this.channel = channel ?? "final";
    this.recipient = recipient;
    this.args = "";
    this.header = "";
    this.inBody = true;
  }

  private endMessage(): void {
    if (this.inBody && this.recipient) {
      const name = this.recipient.replace(/^functions\./, "");
      const args = this.args.trim();
      // Unique across rounds: a turn sends every earlier call back, matched to its result by id.
      if (name) this.toolCalls.push({ id: `call_${randomUUID().slice(0, 12)}`, name, arguments: args || "{}" });
    }
    this.inBody = false;
    this.recipient = null;
    this.args = "";
    this.channel = "final";
  }
}

/**
 * Picks the parser from how the reply opens: Harmony when it starts with a Harmony header, else
 * the fallback (think tags). Deciding from the text, not the model id, also covers gpt-oss
 * variants added from Hugging Face.
 */
export class ReplyFormatParser implements ReplyChunkParser {
  private head = "";
  private chosen: ReplyChunkParser | null = null;
  private harmony: HarmonyStreamParser | null = null;

  constructor(private readonly fallback: ReplyChunkParser) {}

  /** Tool calls written in Harmony text, when the reply used it. */
  get toolCalls(): readonly ToolCallRecord[] {
    return this.harmony?.toolCalls ?? [];
  }

  push(text: string): StreamChunk[] {
    if (this.chosen) return this.chosen.push(text);
    this.head += text;
    const opening = this.head.trimStart();
    if (!opening) return [];
    if (HARMONY_OPENERS.some((opener) => opening.startsWith(opener))) {
      this.harmony = new HarmonyStreamParser();
      this.chosen = this.harmony;
    } else if (HARMONY_OPENERS.some((opener) => opener.startsWith(opening))) {
      return [];
    } else {
      this.chosen = this.fallback;
    }
    const head = this.head;
    this.head = "";
    return this.chosen.push(head);
  }

  flush(): StreamChunk[] {
    if (!this.chosen) {
      this.chosen = this.fallback;
      const head = this.head;
      this.head = "";
      return [...this.fallback.push(head), ...this.fallback.flush()];
    }
    return this.chosen.flush();
  }
}
