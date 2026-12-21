// @vitest-environment jsdom
import type { AppSettings, ChatMessage, MemorySnapshot, ModelState } from "@cloudless/shared";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { FINISH_LABEL, finishPreviewPrompt } from "../../components/chat/InlineVisual";
import { MarkdownRenderer } from "../../components/chat/MarkdownRenderer";
import { ASK_TO_FIX_LABEL, fixPreviewPrompt, VisualFrame } from "../../components/chat/VisualFrame";
import { MemorySection } from "../../components/settings/MemorySection";
import { api } from "../api";
import type { ChatSession, StreamState } from "../chatStore";
import { FRAME_CHANNEL } from "../visualFrame";

const { ChatView } = await import("../../components/chat/ChatView");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// jsdom has no layout, and the chat view watches its own size to stay scrolled to the bottom.
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;
window.matchMedia ??= ((query: string) => ({
  matches: false,
  media: query,
  addEventListener() {},
  removeEventListener() {},
})) as unknown as typeof window.matchMedia;

// The same words the plain-copy checks refuse, plus the long dash.
const JARGON = /workbench|cloudless-chart|subagent|swarm|tool call|inference|llama\.cpp|gguf|\bmlx\b/i;
const LONG_DASH = String.fromCharCode(0x2014);

const settle = () => new Promise((resolve) => setTimeout(resolve, 25));

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  // Every preview registers its page first. Without an answer the frame would never be shown.
  let served = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      served += 1;
      return new Response(JSON.stringify({ url: `/visual-frame/test-${served}` }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }),
  );
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function render(element: Parameters<Root["render"]>[0]) {
  await act(async () => {
    root.render(element);
  });
  await act(async () => {
    await settle();
  });
}

/** Delivers a message the way a preview's own page does: from that frame's window. */
async function frameSays(frame: HTMLIFrameElement, data: Record<string, unknown>) {
  await act(async () => {
    const event = new MessageEvent("message", { data: { channel: FRAME_CHANNEL, ...data } });
    Object.defineProperty(event, "source", { value: frame.contentWindow });
    window.dispatchEvent(event);
  });
}

function buttonNamed(label: string): HTMLButtonElement | undefined {
  return [...container.querySelectorAll("button")].find((button) => button.textContent?.trim() === label);
}

describe("one-click preview recovery", () => {
  it("offers to fix a preview's script error and sends the exact error along", async () => {
    const onAskToFix = vi.fn();
    await render(
      createElement(VisualFrame, { code: "<p>Hi</p>", kind: "html", title: "Snake game", onAskToFix }),
    );
    const frame = container.querySelector("iframe");
    expect(frame).not.toBeNull();
    expect(buttonNamed(ASK_TO_FIX_LABEL)).toBeUndefined();

    await frameSays(frame!, { type: "error", message: "ReferenceError: score is not defined" });
    expect(container.textContent).toContain("Preview script error: ReferenceError: score is not defined");
    const fix = buttonNamed("Ask Cloudless to fix this");
    expect(fix).toBeDefined();

    await act(async () => {
      fix!.click();
    });
    expect(onAskToFix).toHaveBeenCalledTimes(1);
    const prompt = onAskToFix.mock.calls[0]![0] as string;
    expect(prompt).toContain("ReferenceError: score is not defined");
    expect(prompt).toContain('"Snake game"');
    // Asked once: the strip is put away, so a second click has nothing to press.
    expect(buttonNamed(ASK_TO_FIX_LABEL)).toBeUndefined();
    expect(container.textContent).not.toContain("Preview script error");
  });

  it("asks once for a page that keeps failing", async () => {
    const onAskToFix = vi.fn();
    await render(createElement(VisualFrame, { code: "<p>Hi</p>", kind: "html", title: "Snake game", onAskToFix }));
    const frame = container.querySelector("iframe")!;
    await frameSays(frame, { type: "error", message: "tick failed" });
    await act(async () => {
      buttonNamed(ASK_TO_FIX_LABEL)!.click();
    });
    // The game loop throws again on its next tick.
    await frameSays(frame, { type: "error", message: "tick failed" });
    expect(container.textContent).toContain("Preview script error: tick failed");
    expect(buttonNamed(ASK_TO_FIX_LABEL)).toBeUndefined();
    expect(buttonNamed("Dismiss")).toBeDefined();
    expect(onAskToFix).toHaveBeenCalledTimes(1);

    // A new page is a new chance to ask.
    await render(createElement(VisualFrame, { code: "<p>Fixed?</p>", kind: "html", title: "Snake game", onAskToFix }));
    await frameSays(container.querySelector("iframe")!, { type: "error", message: "still failing" });
    expect(buttonNamed(ASK_TO_FIX_LABEL)).toBeDefined();
  });

  it("does not quote the stand-in label of a preview with no name", async () => {
    const onAskToFix = vi.fn();
    const unnamed = "```html\n<div><canvas id='c'></canvas></div>\n```";
    await render(createElement(MarkdownRenderer, { content: unnamed, onAskToFix }));
    expect(container.textContent).toContain("Interactive visual");
    await frameSays(container.querySelector("iframe")!, { type: "error", message: "c is null" });
    await act(async () => {
      buttonNamed(ASK_TO_FIX_LABEL)!.click();
    });
    expect(onAskToFix.mock.calls[0]![0]).toBe(fixPreviewPrompt("c is null"));
    expect(onAskToFix.mock.calls[0]![0]).not.toContain("Interactive visual");
  });

  it("keeps the error strip to Dismiss alone when there is nowhere to send a request", async () => {
    await render(createElement(VisualFrame, { code: "<p>Hi</p>", kind: "html", title: "Snake game" }));
    await frameSays(container.querySelector("iframe")!, { type: "error", message: "Boom" });
    expect(container.textContent).toContain("Preview script error: Boom");
    expect(buttonNamed(ASK_TO_FIX_LABEL)).toBeUndefined();
    expect(buttonNamed("Dismiss")).toBeDefined();
  });

  it("ignores a message that did not come from the preview's own page", async () => {
    const onAskToFix = vi.fn();
    await render(createElement(VisualFrame, { code: "<p>Hi</p>", kind: "html", title: "Snake game", onAskToFix }));
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", { data: { channel: FRAME_CHANNEL, type: "error", message: "Not ours" } }),
      );
    });
    expect(container.textContent).not.toContain("Not ours");
  });

  it("offers to finish a preview that was cut off, once", async () => {
    const onAskToFix = vi.fn();
    const cutOff = "Here it is:\n\n```html title=\"Recipe page\"\n<!doctype html>\n<html><body><canvas id='c'></canvas><h1>Soup</h1>";
    await render(createElement(MarkdownRenderer, { content: cutOff, onAskToFix }));
    expect(container.textContent).toContain("This preview was cut off before it finished.");
    const finish = buttonNamed("Finish this");
    expect(finish).toBeDefined();

    await act(async () => {
      finish!.click();
    });
    expect(onAskToFix).toHaveBeenCalledTimes(1);
    expect(onAskToFix.mock.calls[0]![0]).toBe(finishPreviewPrompt("Recipe page"));
    expect(buttonNamed(FINISH_LABEL)).toBeUndefined();
    // The notice stays: the preview is still cut off until a new one arrives.
    expect(container.textContent).toContain("This preview was cut off before it finished.");
  });

  it("shows the cut-off notice without a button when no request can be sent", async () => {
    const cutOff = "```html\n<!doctype html>\n<html><body><canvas id='c'></canvas><h1>Soup</h1>";
    await render(createElement(MarkdownRenderer, { content: cutOff }));
    expect(container.textContent).toContain("This preview was cut off before it finished.");
    expect(buttonNamed(FINISH_LABEL)).toBeUndefined();
  });

  it("threads the request from a reply down to the preview inside it", async () => {
    const onAskToFix = vi.fn();
    const reply = "```html\n<!doctype html>\n<html><body><canvas id='c'></canvas><h1>Soup</h1></body></html>\n```";
    await render(createElement(MarkdownRenderer, { content: reply, onAskToFix }));
    await frameSays(container.querySelector("iframe")!, { type: "error", message: "x is null" });
    await act(async () => {
      buttonNamed(ASK_TO_FIX_LABEL)!.click();
    });
    expect(onAskToFix).toHaveBeenCalledTimes(1);
    expect(onAskToFix.mock.calls[0]![0]).toContain("x is null");
  });
});

describe("where a request to fix a preview goes", () => {
  const msg = (id: string, role: "user" | "assistant", content: string): ChatMessage => ({
    id, conversationId: "c", role, content, attachments: null, createdAt: 1,
    reasoning: null, reasoningDurationMs: null, modelId: "fast", tokensPerSecond: null, aborted: false,
  });
  const whole = "```html\n<!doctype html>\n<html><body><canvas id='c'></canvas><h1>Soup</h1></body></html>\n```";
  const live: StreamState = {
    phase: "writing", content: "Now the next part", reasoning: "", reasoningStartedAt: null, reasoningEndedAt: null,
    modelId: "fast", loadingModelName: null, image: null, images: [], toolEvents: [], imageRequested: false,
    pendingApprovals: [], subagents: [], compaction: null, planSteps: [], pendingClarify: null, memoryEvents: [],
    stopping: false,
  };
  const chat = (stream: StreamState | null, onSend: () => void, ready = true) => {
    const session: ChatSession = {
      messages: [msg("u1", "user", "Draw soup"), msg("a1", "assistant", whole)],
      loaded: true, loading: false, loadError: null, stream, error: null, failedEdit: null, failedImage: null,
      failedRunGuard: null, queued: null, preview: null, turnNotes: {}, strandedMemory: [], orphanRun: null,
      foundWorkflowUsed: false,
    };
    return createElement(ChatView, {
      conversationId: "c", session, models: [],
      selectedModel: ready ? ({ definition: { id: "fast" } } as ModelState) : undefined,
      warmingModel: undefined, modelSelector: null, onSend, onEditMessage: () => undefined,
      onRegenerate: () => undefined, onRetryFailed: () => undefined, onStop: () => undefined,
      onRetryLoad: () => undefined,
    });
  };

  it("skips rebuilding settled rows while only the next token changes", async () => {
    const { props } = chat(live, vi.fn());
    const map = vi.spyOn(props.session.messages, "map");
    await render(createElement(ChatView, props));
    expect(map).toHaveBeenCalled();
    map.mockClear();
    const session = { ...props.session, stream: { ...live, content: "Another token" } };
    await render(createElement(ChatView, { ...props, session, onRegenerate: vi.fn() }));
    expect(container.textContent).toContain("Another token");
    expect(map).not.toHaveBeenCalled();
  });

  it("is sent as an ordinary message when no reply is being written", async () => {
    const onSend = vi.fn();
    await render(chat(null, onSend));
    await frameSays(container.querySelector("iframe")!, { type: "error", message: "soup is not defined" });
    await act(async () => {
      buttonNamed(ASK_TO_FIX_LABEL)!.click();
    });
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend.mock.calls[0]).toEqual([fixPreviewPrompt("soup is not defined", "Soup"), [], undefined]);
  });

  it("guides the reply in place while one is being written", async () => {
    const onSend = vi.fn();
    await render(chat(live, onSend));
    await frameSays(container.querySelector("iframe")!, { type: "error", message: "soup is not defined" });
    await act(async () => {
      buttonNamed(ASK_TO_FIX_LABEL)!.click();
    });
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend.mock.calls[0]).toEqual([
      fixPreviewPrompt("soup is not defined", "Soup"),
      [],
      { delivery: "steer" },
    ]);
  });

  it("is not offered while no message could be sent", async () => {
    await render(chat(null, vi.fn(), false));
    await frameSays(container.querySelector("iframe")!, { type: "error", message: "soup is not defined" });
    expect(container.textContent).toContain("Preview script error: soup is not defined");
    expect(buttonNamed(ASK_TO_FIX_LABEL)).toBeUndefined();
  });
});

describe("streaming long replies", () => {
  const visual = "```html\n<!doctype html>\n<html><body><canvas id='c'></canvas><h1>Soup</h1></body></html>\n```";

  it.each([
    "1. First\n\n   continuation\n\n2. Second",
    "Lead.\n\n- A\n\n- B",
    "See [source][x].\n\n[x]: https://example.com",
    "A note[^1].\n\n[^1]: Details.",
    "    one\n\n    two",
  ])("preserves the settled structure of %s while streaming", async (content) => {
    await render(createElement(MarkdownRenderer, { content, streaming: true }));
    const streamed = container.firstElementChild?.innerHTML;
    await render(createElement(MarkdownRenderer, { content }));
    expect(streamed).toBe(container.firstElementChild?.innerHTML);
  });

  it("resolves a late reference and drops previously settled blocks after a reset", async () => {
    const before = "See [source][x].\n\nMore";
    await render(createElement(MarkdownRenderer, { content: before, streaming: true }));
    await render(createElement(MarkdownRenderer, { content: before + "\n\n[x]: https://example.com", streaming: true }));
    expect(container.querySelector("a")?.textContent).toBe("source");
    await render(createElement(MarkdownRenderer, { content: "New.\n\nTail", streaming: true }));
    expect(container.textContent).toBe("New.Tail");
  });

  it("keeps a finished preview in place while later words arrive", async () => {
    const before = `Intro.\n\n${visual}`;
    await render(createElement(MarkdownRenderer, { content: before, streaming: true }));
    const frame = container.querySelector("iframe");
    expect(frame).not.toBeNull();
    const loads = vi.mocked(fetch).mock.calls.length;

    // The block after it begins, so the preview stops being the growing tail.
    await render(createElement(MarkdownRenderer, { content: `${before}\n\nAnd then`, streaming: true }));
    await render(createElement(MarkdownRenderer, { content: `${before}\n\nAnd then some more.\n\nLast`, streaming: true }));

    // The very same frame, not a new one loaded in its place.
    expect(container.querySelector("iframe")).toBe(frame);
    expect(vi.mocked(fetch).mock.calls.length).toBe(loads);
    expect(container.textContent).toContain("And then some more.");
  });

  it("leaves earlier pieces untouched while the tail grows", async () => {
    const start = "First paragraph.\n\n```js\nconst a = 1;\n```\n\nTail";
    await render(createElement(MarkdownRenderer, { content: start, streaming: true }));
    const first = container.querySelector("p");
    const code = container.querySelector("pre");
    await render(createElement(MarkdownRenderer, { content: `${start} keeps going`, streaming: true }));
    expect(container.querySelector("p")).toBe(first);
    expect(container.querySelector("pre")).toBe(code);
    expect(container.textContent).toContain("Tail keeps going");
  });

  it("holds a preview back until its block is whole", async () => {
    const growing = "```html\n<!doctype html>\n<html><body><canvas id='c'></canvas><h1>Soup";
    await render(createElement(MarkdownRenderer, { content: growing, streaming: true }));
    expect(container.querySelector("iframe")).toBeNull();
    expect(container.textContent).toContain("Drawing a visual");
  });
});

describe("memory: reviewing what was learned", () => {
  const settings = { memoryEnabled: true } as unknown as AppSettings;
  const plain: MemorySnapshot = {
    preferences: [{ id: "p1", category: "preferences", content: "Likes short answers", createdAt: 1, updatedAt: 2 }],
    notes: [{ id: "n1", category: "notes", content: "Shop site uses Astro", createdAt: 3, updatedAt: 3 }],
    preferencesChars: 19,
    preferencesLimit: 1500,
    notesChars: 20,
    notesLimit: 2000,
    enabled: true,
  };
  const withLearned: MemorySnapshot = {
    ...plain,
    notes: [
      ...plain.notes,
      { id: "n2", category: "notes", content: "Runs the tests before sharing", createdAt: 4, updatedAt: 4, source: "learned" },
    ],
    notesChars: 49,
  };

  const radios = () => [...container.querySelectorAll<HTMLButtonElement>('[role="radio"]')];

  it("stays uncluttered when nothing was learned", async () => {
    vi.spyOn(api, "getMemory").mockResolvedValue(plain);
    await render(createElement(MemorySection, { settings, onUpdate: () => undefined }));
    expect(container.textContent).toContain("Likes short answers");
    expect(container.querySelector('[role="radiogroup"]')).toBeNull();
    expect(container.textContent).not.toContain("Learned");
  });

  it("marks learned entries and offers a filter only in the list that has them", async () => {
    vi.spyOn(api, "getMemory").mockResolvedValue(withLearned);
    await render(createElement(MemorySection, { settings, onUpdate: () => undefined }));

    // One filter, on the list with a learned entry. The other list is left as it was.
    expect(container.querySelectorAll('[role="radiogroup"]')).toHaveLength(1);
    expect(radios().map((radio) => radio.textContent)).toEqual(["All2", "Learned1"]);
    expect(radios()[0]!.getAttribute("aria-checked")).toBe("true");
    expect(container.textContent).toContain("Shop site uses Astro");
    expect(container.textContent).toContain("Runs the tests before sharing");

    await act(async () => {
      radios()[1]!.click();
    });
    expect(radios()[1]!.getAttribute("aria-checked")).toBe("true");
    expect(container.textContent).toContain("Runs the tests before sharing");
    expect(container.textContent).not.toContain("Shop site uses Astro");
    // The other list is not narrowed by this one's filter.
    expect(container.textContent).toContain("Likes short answers");
    // The count of what is stored still covers everything, shown or not.
    expect(container.textContent).toContain("49 / 2,000");

    await act(async () => {
      radios()[0]!.click();
    });
    expect(container.textContent).toContain("Shop site uses Astro");
  });

  it("goes back to everything once the last learned entry is gone", async () => {
    const read = vi.spyOn(api, "getMemory").mockResolvedValue(withLearned);
    vi.spyOn(api, "deleteMemory").mockResolvedValue(undefined as never);
    await render(createElement(MemorySection, { settings, onUpdate: () => undefined }));
    await act(async () => {
      radios()[1]!.click();
    });
    read.mockResolvedValue(plain);
    await act(async () => {
      [...container.querySelectorAll<HTMLButtonElement>('button[aria-label="Remove"]')].at(-1)!.click();
    });
    await act(async () => {
      await settle();
    });
    expect(container.querySelector('[role="radiogroup"]')).toBeNull();
    expect(container.textContent).toContain("Shop site uses Astro");
  });
});

describe("plain copy", () => {
  it("keeps the new labels and requests in plain words", () => {
    const copy = [
      ASK_TO_FIX_LABEL,
      FINISH_LABEL,
      fixPreviewPrompt("TypeError: x is null", "Snake game"),
      fixPreviewPrompt("TypeError: x is null"),
      finishPreviewPrompt("Recipe page"),
      finishPreviewPrompt(null),
    ];
    for (const line of copy) {
      expect(line).not.toMatch(JARGON);
      expect(line).not.toContain(LONG_DASH);
    }
    expect(ASK_TO_FIX_LABEL).toBe("Ask Cloudless to fix this");
    expect(FINISH_LABEL).toBe("Finish this");
  });

  it("quotes the error exactly, on one line, and never at unbounded length", () => {
    expect(fixPreviewPrompt("  TypeError:\n  x is null  ")).toContain("\n\nTypeError: x is null\n\n");
    const long = fixPreviewPrompt("e".repeat(5000), "Chart");
    expect(long.length).toBeLessThan(700);
    expect(long).toContain("...");
  });

  it("renders the memory filter and preview strips without banned words", async () => {
    vi.spyOn(api, "getMemory").mockResolvedValue({
      preferences: [],
      notes: [{ id: "n2", category: "notes", content: "Runs the tests", createdAt: 4, updatedAt: 4, source: "learned" }],
      preferencesChars: 0,
      preferencesLimit: 1500,
      notesChars: 14,
      notesLimit: 2000,
      enabled: true,
    });
    await render(
      createElement("div", null, [
        createElement(MemorySection, { key: "m", settings: {} as AppSettings, onUpdate: () => undefined }),
        createElement(MarkdownRenderer, {
          key: "r",
          content: "```html\n<!doctype html>\n<html><body><canvas id='c'></canvas><h1>Soup</h1>",
          onAskToFix: () => undefined,
        }),
      ]),
    );
    const text = container.textContent ?? "";
    expect(text).toContain("Learned");
    expect(text).toContain("Finish this");
    expect(text).not.toMatch(JARGON);
    expect(text).not.toContain(LONG_DASH);
  });
});

it("opens exact document citations, leaves unknown references and code alone", async () => {
  const { MessageBubble } = await import("../../components/chat/MessageBubble");
  const { passageFiles } = await import("../../components/chat/DocumentLibrary");
  const previousFiles = passageFiles([{ name: "Terms.pdf", text: "Renew each April.", page: 6, passage: 8 }]);
  const message = { id: "answer", role: "assistant", content: "Renew in April [1]. Missing [2]. Code `[1]`." } as ChatMessage;
  await render(createElement(MessageBubble, { message, previousFiles }));
  const inline = container.querySelector<HTMLButtonElement>("p button");
  expect(inline?.textContent).toBe("[1]");
  expect(container.querySelectorAll("p button")).toHaveLength(1);
  expect(inline?.getAttribute("aria-label")).toContain("Terms.pdf · p. 6, passage 8");
  await act(async () => { inline!.click(); });
  expect(document.querySelector('[aria-label="Attachment text"]')?.textContent).toBe("Renew each April.");
});
