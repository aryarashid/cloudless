// @vitest-environment jsdom
import type { AppSettings, SavedWorkflow } from "@cloudless/shared";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// In Settings → Workflows, closing the inline editor or deleting a workflow took the focused control
// off the page. Keyboard users were sent back to the top of the Settings dialog and lost their place.
// These tests drive the real section and check where focus lands afterwards.

let saved: SavedWorkflow[] = [];
let nextId = 1;

vi.mock("~/lib/api", () => ({
  isAbortError: () => false,
  api: {
    listWorkflows: vi.fn(async () => saved.map((workflow) => ({ ...workflow }))),
    createWorkflow: vi.fn(async (draft: Omit<SavedWorkflow, "id">) => {
      const workflow = { ...draft, id: `w${nextId++}` } as SavedWorkflow;
      saved = [...saved, workflow];
      return workflow;
    }),
    updateWorkflow: vi.fn(async (id: string, patch: Partial<SavedWorkflow>) => {
      saved = saved.map((workflow) => (workflow.id === id ? { ...workflow, ...patch } : workflow));
      return saved.find((workflow) => workflow.id === id) ?? null;
    }),
    deleteWorkflow: vi.fn(async (id: string) => {
      saved = saved.filter((workflow) => workflow.id !== id);
    }),
  },
}));
vi.mock("~/lib/toast", () => ({ showToast: vi.fn(), showError: vi.fn() }));
vi.mock("~/components/settings/FoundWorkflowsSection", () => ({ FoundWorkflowsSection: () => null }));
vi.mock("~/components/settings/ConnectionsSection", () => ({ ConnectionsSettings: () => null }));

const { WorkflowsSection } = await import("../../components/settings/WorkflowsSection");
const { Dialog, DialogPopup } = await import("../../components/ui/dialog");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

const workflow = (id: string, name: string) =>
  ({ id, name, description: "", instructions: `Do ${name}` }) as unknown as SavedWorkflow;

// Long enough for Base UI's focus manager to react to a lost focus, not just for promises to settle.
const settle = () => act(async () => {
  await new Promise((resolve) => setTimeout(resolve, 20));
});

/** `inDialog` puts the section inside the same dialog Settings uses, as it is in the app. */
async function mount(list: SavedWorkflow[], inDialog = false) {
  saved = list;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    const section = createElement(WorkflowsSection, { settings: {} as AppSettings, onUpdate: () => undefined });
    root.render(inDialog ? createElement(Dialog, { open: true }, createElement(DialogPopup, null, section)) : section);
  });
  await settle();
}

// The dialog renders into a portal, so look through the whole page.
const buttons = () => [...document.body.querySelectorAll<HTMLButtonElement>("button")];
const button = (text: string) => {
  const found = buttons().find((candidate) => candidate.textContent?.trim() === text);
  if (!found) throw new Error(`No button “${text}”`);
  return found;
};
const row = (name: string) => {
  const found = buttons().find((candidate) => candidate.hasAttribute("aria-expanded") && candidate.textContent === name);
  if (!found) throw new Error(`No row “${name}”`);
  return found;
};
const press = async (target: HTMLButtonElement) => {
  target.focus();
  await act(async () => target.click());
  await settle();
};
const nameField = () => document.body.querySelector<HTMLInputElement>('input[type="text"]')!;
const type = async (field: HTMLInputElement | HTMLTextAreaElement, value: string) => {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!;
  await act(async () => {
    setter.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
const typeName = (value: string) => type(nameField(), value);
const typeSteps = (value: string) => type(document.body.querySelector("textarea")!, value);
const openEditorFor = async (name: string) => {
  await press(row(name));
  await press(button("Edit"));
};

beforeEach(() => {
  nextId = 10;
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

it("returns focus to the workflow's row after cancelling an edit", async () => {
  await mount([workflow("a", "Alpha"), workflow("b", "Beta")]);
  await openEditorFor("Beta");
  await press(button("Cancel"));
  expect(document.activeElement).toBe(row("Beta"));
});

it("returns focus to the workflow's row after Escape closes the editor", async () => {
  await mount([workflow("a", "Alpha"), workflow("b", "Beta")]);
  await openEditorFor("Alpha");
  await act(async () => {
    nameField().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
  await settle();
  expect(document.activeElement).toBe(row("Alpha"));
});

it("returns focus to the workflow's row after saving changes", async () => {
  await mount([workflow("a", "Alpha"), workflow("b", "Beta")]);
  await openEditorFor("Alpha");
  await typeName("Alpha two");
  await press(button("Save changes"));
  expect(document.activeElement).toBe(row("Alpha two"));
});

it("returns focus to the New workflow button after cancelling a new one", async () => {
  await mount([workflow("a", "Alpha")]);
  await press(button("New workflow"));
  await press(button("Cancel"));
  expect(document.activeElement).toBe(button("New workflow"));
});

it("moves focus to the new workflow's row after saving it", async () => {
  await mount([workflow("a", "Alpha")]);
  await press(button("New workflow"));
  await typeName("Gamma");
  await typeSteps("Do Gamma");
  await press(button("Save workflow"));
  expect(document.activeElement).toBe(row("Gamma"));
});

it("moves focus to the next row after deleting a workflow", async () => {
  await mount([workflow("a", "Alpha"), workflow("b", "Beta"), workflow("c", "Gamma")]);
  await press(row("Beta"));
  await press(button("Delete"));
  expect(document.activeElement).toBe(row("Gamma"));
});

it("moves focus to the previous row after deleting the last workflow", async () => {
  await mount([workflow("a", "Alpha"), workflow("b", "Beta")]);
  await press(row("Beta"));
  await press(button("Delete"));
  expect(document.activeElement).toBe(row("Alpha"));
});

it("moves focus to the New workflow button after deleting the only workflow", async () => {
  await mount([workflow("a", "Alpha")]);
  await press(row("Alpha"));
  await press(button("Delete"));
  expect(document.activeElement).toBe(button("New workflow"));
});

it("keeps focus on the workflow's row when deleting it fails", async () => {
  const { api } = await import("~/lib/api");
  vi.mocked(api.deleteWorkflow).mockRejectedValueOnce(new Error("offline"));
  await mount([workflow("a", "Alpha"), workflow("b", "Beta")]);
  await press(row("Alpha"));
  await press(button("Delete"));
  expect(document.activeElement).toBe(row("Alpha"));
});

it("keeps focus on the row inside the Settings dialog after cancelling an edit", async () => {
  await mount([workflow("a", "Alpha"), workflow("b", "Beta")], true);
  await openEditorFor("Beta");
  await press(button("Cancel"));
  expect(document.activeElement).toBe(row("Beta"));
});

it("keeps focus on the next row inside the Settings dialog after deleting a workflow", async () => {
  await mount([workflow("a", "Alpha"), workflow("b", "Beta")], true);
  await press(row("Alpha"));
  await press(button("Delete"));
  expect(document.activeElement).toBe(row("Beta"));
});

it("keeps focus in the new workflow editor if the user starts one while a delete is still running", async () => {
  const { api } = await import("~/lib/api");
  let finishDelete!: () => void;
  vi.mocked(api.deleteWorkflow).mockImplementationOnce(
    (id: string) =>
      new Promise<void>((resolve) => {
        finishDelete = () => {
          saved = saved.filter((item) => item.id !== id);
          resolve();
        };
      }),
  );

  await mount([workflow("a", "Alpha"), workflow("b", "Beta")], true);
  await press(row("Alpha"));
  const deleteButton = button("Delete");
  deleteButton.focus();
  await act(async () => deleteButton.click());

  await press(button("New workflow"));
  const input = nameField();
  input.focus();
  await typeName("Gamma");
  expect(document.activeElement).toBe(input);

  await act(async () => finishDelete());
  await settle();
  expect(document.activeElement).toBe(input);
});

it("keeps focus on another row if the user moves on while saving a workflow", async () => {
  const { api } = await import("~/lib/api");
  let finishUpdate!: () => void;
  vi.mocked(api.updateWorkflow).mockImplementationOnce(
    (id: string, patch: Partial<SavedWorkflow>) =>
      new Promise((resolve) => {
        finishUpdate = () => {
          saved = saved.map((item) => (item.id === id ? { ...item, ...patch } : item));
          resolve(saved.find((item) => item.id === id) ?? null);
        };
      }),
  );

  await mount([workflow("a", "Alpha"), workflow("b", "Beta")], true);
  await openEditorFor("Alpha");
  await typeName("Alpha two");
  const saveButton = button("Save changes");
  saveButton.focus();
  await act(async () => saveButton.click());

  const betaRow = row("Beta");
  await press(betaRow);
  expect(document.activeElement).toBe(betaRow);

  await act(async () => finishUpdate());
  await settle();
  expect(document.activeElement).toBe(betaRow);
});
