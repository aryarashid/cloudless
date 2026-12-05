// @vitest-environment jsdom
import type { PendingSteer, QueuedFollowUp } from "@cloudless/shared";
import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { Composer } from "../../components/chat/Composer";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

const steer = (id: string, content: string): PendingSteer => ({
  id,
  content,
  createdAt: 1,
  status: "pending",
});

const queuedItem = (id: string, content: string, position: number): QueuedFollowUp => ({
  id,
  conversationId: "c1",
  content,
  clientMessageId: `cm-${id}`,
  position,
  status: "queued",
  createdAt: 1,
  updatedAt: 1,
});

const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
  });

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
});

function mountComposer(props: {
  initialSteers?: PendingSteer[];
  initialQueue?: QueuedFollowUp[];
  asyncPromote?: () => Promise<void>;
}) {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  function Harness() {
    const [steers, setSteers] = useState<PendingSteer[]>(props.initialSteers ?? []);
    const [queue, setQueue] = useState<QueuedFollowUp[]>(props.initialQueue ?? []);
    return createElement(Composer, {
      canSend: true,
      conversationKey: "c1",
      imageAvailable: true,
      modelSelector: createElement("button", { type: "button" }, "Fast"),
      onCancelSteer: (id: string) => setSteers((list) => list.filter((item) => item.id !== id)),
      onPromoteServerQueued: (id: string) => {
        if (props.asyncPromote) {
          void props.asyncPromote().then(() => {
            setQueue((list) => list.filter((item) => item.id !== id));
          });
          return;
        }
        setQueue((list) => list.filter((item) => item.id !== id));
      },
      onRemoveServerQueued: (id: string) => setQueue((list) => list.filter((item) => item.id !== id)),
      onSend: vi.fn(),
      onStop: vi.fn(),
      pendingSteers: steers,
      serverQueue: queue,
      streaming: true,
    });
  }

  return act(async () => {
    root.render(createElement(Harness));
  });
}

describe("Composer steer and queue keyboard focus restoration", () => {
  it("moves focus to the next pending steer when cancelling one, then to the message box when none remain", async () => {
    await mountComposer({
      initialSteers: [steer("s1", "First guidance"), steer("s2", "Second guidance")],
    });

    const steerGroups = () => [...container.querySelectorAll<HTMLElement>('[aria-label="Guiding next step"]')];
    const firstCancel = steerGroups()[0]!.querySelector<HTMLButtonElement>("button")!;
    firstCancel.focus();
    await act(async () => firstCancel.click());
    await settle();

    // Focus moves to the remaining steer's Cancel button instead of falling to <body>.
    expect(steerGroups()).toHaveLength(1);
    expect(document.activeElement).toBe(steerGroups()[0]!.querySelector("button"));

    const lastCancel = steerGroups()[0]!.querySelector<HTMLButtonElement>("button")!;
    await act(async () => lastCancel.click());
    await settle();

    // Once the last steer is gone, focus returns to the message box.
    expect(document.activeElement).toBe(container.querySelector("#composer-field"));
  });

  it("moves focus to the next queued follow-up on Cancel and to the message box when the last one is cancelled", async () => {
    await mountComposer({
      initialQueue: [queuedItem("q1", "First follow-up", 0), queuedItem("q2", "Second follow-up", 1)],
    });

    const rows = () => [...container.querySelectorAll<HTMLElement>('[aria-label="Queued follow-up"]')];
    const cancelOf = (row: HTMLElement) =>
      [...row.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === "Cancel")!;

    const firstCancel = cancelOf(rows()[0]!);
    firstCancel.focus();
    await act(async () => firstCancel.click());
    await settle();

    expect(rows()).toHaveLength(1);
    expect(document.activeElement).toBe(cancelOf(rows()[0]!));

    await act(async () => cancelOf(rows()[0]!).click());
    await settle();

    expect(document.activeElement).toBe(container.querySelector("#composer-field"));
  });

  it("returns focus to the message box after promoting a queued follow-up", async () => {
    let finishPromote!: () => void;
    await mountComposer({
      initialQueue: [queuedItem("q1", "Guide with this", 0)],
      asyncPromote: () =>
        new Promise<void>((resolve) => {
          finishPromote = resolve;
        }),
    });

    const guideBtn = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => b.textContent?.trim() === "Guide now",
    )!;
    guideBtn.focus();
    await act(async () => guideBtn.click());
    await act(async () => finishPromote());
    await settle();

    expect(document.activeElement).toBe(container.querySelector("#composer-field"));
  });

  it("does not steal focus if the user moved elsewhere before an async promote finishes", async () => {
    let finishPromote!: () => void;
    await mountComposer({
      initialQueue: [queuedItem("q1", "Guide with this", 0)],
      asyncPromote: () =>
        new Promise<void>((resolve) => {
          finishPromote = resolve;
        }),
    });

    const guideBtn = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => b.textContent?.trim() === "Guide now",
    )!;
    const modelBtn = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => b.textContent?.trim() === "Fast",
    )!;
    guideBtn.focus();
    await act(async () => guideBtn.click());

    modelBtn.focus();
    expect(document.activeElement).toBe(modelBtn);

    await act(async () => finishPromote());
    await settle();

    expect(document.activeElement).toBe(modelBtn);
  });

  it("does not steal focus from the message box on a non-focusing mouse click on Cancel", async () => {
    await mountComposer({
      initialQueue: [queuedItem("q1", "First", 0), queuedItem("q2", "Second", 1)],
    });

    const field = container.querySelector<HTMLTextAreaElement>("#composer-field")!;
    field.focus();
    expect(document.activeElement).toBe(field);

    const firstCancel = [
      ...container.querySelectorAll<HTMLButtonElement>('[aria-label="Queued follow-up"] button'),
    ].find((b) => b.textContent?.trim() === "Cancel")!;
    // Simulate a click that does not move focus to the button (e.g., WebKit/Safari).
    await act(async () => firstCancel.click());
    await settle();

    expect(document.activeElement).toBe(field);
  });
});

describe("Composer responsive narrow layout", () => {
  it("wraps the composer toolbar on narrow viewports while keeping desktop single-row truncation, and wraps steer/queue rows", async () => {
    await mountComposer({
      initialSteers: [steer("s1", "Keep it concise")],
      initialQueue: [queuedItem("q1", "Write release notes", 0)],
    });

    const toolbar = container.querySelector('[data-slot="composer-toolbar"]')!;
    expect(toolbar.className).toContain("narrow:flex-wrap");
    expect(toolbar.className.split(/\s+/)).not.toContain("flex-wrap");

    const steerRow = container.querySelector('[aria-label="Guiding next step"] > div')!;
    const queueRow = container.querySelector('[aria-label="Queued follow-up"] > div')!;
    expect(steerRow.className).toContain("flex-wrap");
    expect(queueRow.className).toContain("flex-wrap");
  });
});
