// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const dictation = vi.hoisted(() => ({
  support: "local" as const,
  setupDetail: "Downloads a 57 MB model on first use.",
  starting: false,
  listening: false,
  transcribing: true,
  start: vi.fn(),
  stop: vi.fn(),
  cancel: vi.fn(),
}));

vi.mock("../dictation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../dictation")>()),
  useDictation: () => dictation,
}));

import { Composer } from "../../components/chat/Composer";
import { TooltipProvider } from "../../components/ui/tooltip";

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

describe("dictation button while a recording is transcribing", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root.render(
        createElement(
          TooltipProvider,
          null,
          createElement(Composer, {
            conversationKey: "dictation-busy",
            onSend: vi.fn().mockResolvedValue(true),
            onStop: vi.fn(),
            streaming: false,
            canSend: true,
            modelSelector: null,
          }),
        ),
      );
    });
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it("reads as busy, ignores clicks, and keeps its tooltip", () => {
    const button = container.querySelector<HTMLButtonElement>('button[aria-label="Transcribing voice"]')!;
    expect(button).not.toBeNull();
    expect(button.getAttribute("aria-description")).toBe(dictation.setupDetail);
    expect(container.textContent).toContain("Preparing local dictation");
    expect(button.getAttribute("aria-disabled")).toBe("true");
    // Base UI drops the tooltip when the trigger gets `disabled`; it must stay on so the hint can show.
    expect(button.hasAttribute("data-trigger-disabled")).toBe(false);
    act(() => button.click());
    expect(dictation.start).not.toHaveBeenCalled();
    expect(dictation.stop).not.toHaveBeenCalled();
    expect(dictation.cancel).not.toHaveBeenCalled();
  });
});
