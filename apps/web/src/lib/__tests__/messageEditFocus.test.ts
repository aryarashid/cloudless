// @vitest-environment jsdom
import type { ChatMessage, ModelState } from "@cloudless/shared";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import type { ChatSession, StreamState } from "../chatStore";

// Editing a sent message swaps it for a text field. Cancel, Escape and Save & send took that field
// away along with the keyboard focus, so the next Tab started over from the top of the window.
// These tests drive the real chat view and check where focus lands afterwards.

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

const msg = (id: string, role: "user" | "assistant", content: string): ChatMessage => ({
  id, conversationId: "c", role, content, attachments: null, createdAt: 1,
  reasoning: null, reasoningDurationMs: null, modelId: "fast", tokensPerSecond: null, aborted: false,
});

const stream: StreamState = {
  phase: "writing", content: "Working on it", reasoning: "", reasoningStartedAt: null, reasoningEndedAt: null,
  modelId: "fast", loadingModelName: null, image: null, images: [], toolEvents: [], imageRequested: false,
  pendingApprovals: [], subagents: [], compaction: null, planSteps: [], pendingClarify: null, memoryEvents: [],
  stopping: false,
};

const session = (streaming = false): ChatSession => ({
  messages: [msg("u1", "user", "Plan my week"), msg("a1", "assistant", "Here is a plan.")],
  loaded: true, loading: false, loadError: null, stream: streaming ? stream : null, error: null, failedEdit: null,
  failedImage: null, failedRunGuard: null, queued: null, preview: null, turnNotes: {}, strandedMemory: [],
  orphanRun: null, foundWorkflowUsed: false,
});

let container: HTMLDivElement | undefined;
let root: Root | undefined;
const onEditMessage = vi.fn();

const render = (streaming = false) =>
  act(async () => {
    root!.render(
      createElement(ChatView, {
        conversationId: "c", session: session(streaming), models: [],
        selectedModel: { definition: { id: "fast" } } as ModelState, warmingModel: undefined, modelSelector: null,
        onSend: () => undefined, onEditMessage, onRegenerate: () => undefined, onRetryFailed: () => undefined,
        onStop: () => undefined, onRetryLoad: () => undefined,
      }),
    );
  });

async function mount() {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await render();
}

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  container = undefined;
  root = undefined;
  onEditMessage.mockClear();
});

const editButton = () => document.querySelector<HTMLButtonElement>('button[aria-label="Edit message"]');
const editField = () => document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Edit message"]');
const composerField = () => document.getElementById("composer-field");
const button = (text: string) => {
  const found = [...document.querySelectorAll<HTMLButtonElement>("button")].find((candidate) =>
    candidate.textContent?.startsWith(text),
  );
  if (!found) throw new Error(`No button “${text}”`);
  return found;
};

async function openEditor() {
  const edit = editButton()!;
  edit.focus();
  await act(async () => edit.click());
  expect(document.activeElement).toBe(editField());
}

async function typeInEditor(text: string) {
  const field = editField()!;
  await act(async () => {
    // React tracks the field's value itself, so set it the way the browser would.
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, text);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const key = (target: Element, init: KeyboardEventInit) =>
  act(async () => {
    target.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }));
  });

it("puts focus back on Edit message after Escape", async () => {
  await mount();
  await openEditor();
  await key(editField()!, { key: "Escape" });
  expect(editField()).toBeNull();
  expect(document.activeElement).toBe(editButton());
});

it("puts focus back on Edit message after Cancel", async () => {
  await mount();
  await openEditor();
  const cancel = button("Cancel");
  cancel.focus();
  await act(async () => cancel.click());
  expect(editField()).toBeNull();
  expect(document.activeElement).toBe(editButton());
});

it("moves focus to the message box after Save & send", async () => {
  await mount();
  await openEditor();
  await typeInEditor("Plan my month");
  const save = button("Save & send");
  save.focus();
  await act(async () => save.click());
  expect(onEditMessage).toHaveBeenCalledWith(expect.objectContaining({ id: "u1" }), "Plan my month");
  expect(editField()).toBeNull();
  expect(document.activeElement).toBe(composerField());
});

it("moves focus to the message box after sending the edit from the keyboard", async () => {
  await mount();
  await openEditor();
  await typeInEditor("Plan my month");
  await key(editField()!, { key: "Enter", ctrlKey: true, metaKey: true });
  expect(onEditMessage).toHaveBeenCalledWith(expect.objectContaining({ id: "u1" }), "Plan my month");
  expect(editField()).toBeNull();
  expect(document.activeElement).toBe(composerField());
});

it("keeps the editor closed, and focus in the message box, after a reply that started while it was open", async () => {
  await mount();
  await openEditor();
  // The person moves on: they type in the message box and send, so a reply starts.
  composerField()!.focus();
  await render(true);
  expect(editField()).toBeNull();
  // The reply finishes. The old editor must not come back and take the focus.
  await render(false);
  expect(editField()).toBeNull();
  expect(document.activeElement).toBe(composerField());
});
