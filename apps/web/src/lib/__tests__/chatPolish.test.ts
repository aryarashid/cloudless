// @vitest-environment jsdom
import type { ChatMessage, ModelState } from "@cloudless/shared";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ChatView } from "../../components/chat/ChatView";
import { Composer, type ComposerProps } from "../../components/chat/Composer";
import { MessageBubble, StreamingBubble } from "../../components/chat/MessageBubble";
import { ModelSelector } from "../../components/chat/ModelSelector";
import { TooltipProvider } from "../../components/ui/tooltip";
import type { ChatSession, StreamState } from "../chatStore";
import { AUTO_TAGLINE } from "../models";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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

const baseStream: StreamState = {
  phase: "sending",
  content: "",
  reasoning: "",
  reasoningStartedAt: null,
  reasoningEndedAt: null,
  modelId: "smart",
  loadingModelName: null,
  image: null,
  images: [],
  toolEvents: [],
  imageRequested: false,
  pendingApprovals: [],
  subagents: [],
  compaction: null,
  planSteps: [],
  pendingClarify: null,
  memoryEvents: [],
  stopping: false,
};

describe("streaming waiting, stopping, and warm-up clarity", () => {
  it("shows a live waiting indicator after finished tools while waiting for the reply text", () => {
    const html = renderToStaticMarkup(
      createElement(StreamingBubble, {
        stream: {
          ...baseStream,
          phase: "tooling",
          toolEvents: [
            { id: "t1", name: "web_search", label: "Searching the web", detail: "solar 2026", status: "done" },
          ],
        },
        modelName: "Smart",
        onDecideApproval: async () => undefined,
      }),
    );
    expect(html).toContain("Searched the web");
    expect(html).toContain("Working…");
    expect(html).toContain('data-mode="wait"');
  });

  it("hides the waiting row while a tool is actively running", () => {
    const html = renderToStaticMarkup(
      createElement(StreamingBubble, {
        stream: {
          ...baseStream,
          phase: "tooling",
          toolEvents: [
            { id: "t1", name: "web_search", label: "Searching the web", detail: "solar 2026", status: "running" },
          ],
        },
        modelName: "Smart",
        onDecideApproval: async () => undefined,
      }),
    );
    expect(html).toContain("Searching the web");
    expect(html).not.toContain("Working…");
    expect(html).not.toContain('data-mode="wait"');
  });

  it("shows Stopping… in the waiting row while winding down a stopped reply", () => {
    const html = renderToStaticMarkup(
      createElement(StreamingBubble, {
        stream: {
          ...baseStream,
          stopping: true,
          toolEvents: [
            { id: "t1", name: "web_search", label: "Searching the web", detail: "solar 2026", status: "done" },
          ],
        },
        modelName: "Smart",
        onDecideApproval: async () => undefined,
      }),
    );
    expect(html).toContain("Stopping…");
    expect(html).not.toContain("Working…");
  });

  it("does not duplicate Warming up in the composer when the streaming bubble already displays it", () => {
    const smart = {
      definition: { id: "smart", role: "smart", displayName: "Smart model", shortName: "Smart", tagline: "", sizeBytes: 1e9 },
      recommended: true,
      recommendedRole: "smart",
      status: "installed",
      isLoading: true,
    } as unknown as ModelState;

    const streamingSession: ChatSession = {
      messages: [],
      loaded: true,
      loading: false,
      loadError: null,
      stream: { ...baseStream, phase: "loading_model", loadingModelName: "Smart" },
      error: null,
      failedEdit: null,
      failedImage: null,
      failedRunGuard: null,
      queued: null,
      preview: null,
      turnNotes: {},
      strandedMemory: [],
      orphanRun: null,
      foundWorkflowUsed: false,
    };

    const streamingHtml = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(ChatView, {
          conversationId: "c1",
          session: streamingSession,
          models: [smart],
          selectedModel: smart,
          warmingModel: smart,
          modelSelector: null,
          onSend: () => undefined,
          onEditMessage: () => undefined,
          onRegenerate: () => undefined,
          onRetryFailed: () => undefined,
          onStop: () => undefined,
          onRetryLoad: () => undefined,
        }),
      ),
    );
    expect(streamingHtml.match(/Warming up Smart/g)).toHaveLength(1);

    // When not streaming, background warm-up still appears in the composer toolbar.
    const idleHtml = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(ChatView, {
          conversationId: "c1",
          session: { ...streamingSession, stream: null },
          models: [smart],
          selectedModel: smart,
          warmingModel: smart,
          modelSelector: null,
          onSend: () => undefined,
          onEditMessage: () => undefined,
          onRegenerate: () => undefined,
          onRetryFailed: () => undefined,
          onStop: () => undefined,
          onRetryLoad: () => undefined,
        }),
      ),
    );
    expect(idleHtml.match(/Warming up Smart/g)).toHaveLength(1);
  });
});

describe("composer anchored Stop button and stopping state", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  function renderComposer(overrides: Partial<ComposerProps> = {}) {
    const props: ComposerProps = {
      conversationKey: "stop-anchor-chat",
      onSend: vi.fn().mockResolvedValue(true),
      onStop: vi.fn(),
      streaming: true,
      canSend: true,
      modelSelector: null,
      ...overrides,
    };
    act(() => {
      root.render(createElement(TooltipProvider, null, createElement(Composer, props)));
    });
  }

  it("keeps Stop as the rightmost toolbar button when typing a draft while streaming", () => {
    renderComposer({ streaming: true });
    const textarea = container.querySelector("textarea")!;
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
      setter.call(textarea, "Keep it brief");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });

    const buttons = [...container.querySelectorAll<HTMLButtonElement>('[data-slot="composer-toolbar"] button')];
    const labels = buttons.map((button) => button.getAttribute("aria-label"));
    const queueIndex = labels.indexOf("Send when this reply finishes");
    const guideIndex = labels.indexOf("Guide this reply");
    const stopIndex = labels.indexOf("Stop");

    expect(queueIndex).toBeGreaterThan(-1);
    expect(guideIndex).toBeGreaterThan(queueIndex);
    expect(stopIndex).toBe(labels.length - 1);
  });

  it("shows a disabled Stopping button while the reply is winding down", () => {
    renderComposer({ streaming: true, stopping: true });
    const stoppingBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Stopping"]');
    expect(stoppingBtn).not.toBeNull();
    expect(stoppingBtn?.disabled).toBe(true);
  });
});

describe("ModelSelector readable descriptions", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it("allows model taglines to wrap instead of truncating mid-word", async () => {
    const fast = {
      definition: { id: "fast", role: "fast", displayName: "Swift", shortName: "Swift", tagline: "Quick answers for everyday questions", sizeBytes: 1.2e9 },
      recommended: true,
      recommendedRole: "fast",
      status: "not_installed",
      downloadedBytes: 0,
      totalBytes: 1.2e9,
      progress: 0,
    } as unknown as ModelState;
    const smart = {
      definition: { id: "smart", role: "smart", displayName: "Qwen", shortName: "Qwen", tagline: "Takes its time on harder problems", sizeBytes: 4e9 },
      recommended: true,
      recommendedRole: "smart",
      status: "installed",
      downloadedBytes: 4e9,
      totalBytes: 4e9,
      progress: 1,
    } as unknown as ModelState;

    await act(async () => {
      root.render(
        createElement(ModelSelector, {
          models: [fast, smart],
          setup: null,
          auto: true,
          selectedId: null,
          onSelectAuto: () => undefined,
          onSelect: () => undefined,
          onDownload: () => undefined,
          onManage: () => undefined,
        }),
      );
    });

    const trigger = container.querySelector<HTMLButtonElement>('button[aria-label*="Change model"]');
    expect(trigger).not.toBeNull();
    await act(async () => {
      trigger!.click();
    });

    const spans = [...document.body.querySelectorAll("span")];
    const autoDesc = spans.find((span) => span.textContent === AUTO_TAGLINE);
    const fastDesc = spans.find((span) => span.textContent === "Quick answers for everyday questions");
    expect(autoDesc).toBeDefined();
    expect(fastDesc).toBeDefined();
    expect(autoDesc?.className).not.toContain("truncate");
    expect(fastDesc?.className).not.toContain("truncate");
    expect(autoDesc?.className).toContain("whitespace-normal");
    expect(fastDesc?.className).toContain("whitespace-normal");
  });
});
