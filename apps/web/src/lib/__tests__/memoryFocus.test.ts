// @vitest-environment jsdom
import type { AppSettings, MemoryCategory, MemoryEntry, MemorySnapshot } from "@cloudless/shared";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let snapshot: MemorySnapshot;
let nextId = 1;

vi.mock("~/lib/api", () => ({
  ApiError: class ApiError extends Error {
    status: number;
    constructor(message: string, status: number) {
      super(message);
      this.status = status;
    }
  },
  MEMORY_LIMITS: { preferences: 2000, notes: 4000 },
  isAbortError: () => false,
  api: {
    getMemory: vi.fn(async () => ({
      ...snapshot,
      preferences: snapshot.preferences.map((e) => ({ ...e })),
      notes: snapshot.notes.map((e) => ({ ...e })),
    })),
    addMemory: vi.fn(async (category: MemoryCategory, content: string) => {
      const entry: MemoryEntry = {
        id: `m${nextId++}`,
        category,
        content,
        source: "user",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      snapshot = {
        ...snapshot,
        [category]: [...snapshot[category], entry],
      };
    }),
    updateMemory: vi.fn(async (id: string, content: string) => {
      const update = (list: MemoryEntry[]) =>
        list.map((entry) => (entry.id === id ? { ...entry, content, updatedAt: entry.updatedAt + 1 } : entry));
      snapshot = {
        ...snapshot,
        preferences: update(snapshot.preferences),
        notes: update(snapshot.notes),
      };
    }),
    deleteMemory: vi.fn(async (id: string) => {
      snapshot = {
        ...snapshot,
        preferences: snapshot.preferences.filter((entry) => entry.id !== id),
        notes: snapshot.notes.filter((entry) => entry.id !== id),
      };
    }),
  },
}));
vi.mock("~/lib/toast", () => ({ showToast: vi.fn(), showError: vi.fn() }));

const { MemorySection } = await import("../../components/settings/MemorySection");
const { Dialog, DialogPopup } = await import("../../components/ui/dialog");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

const makeEntry = (
  id: string,
  category: MemoryCategory,
  content: string,
  source: MemoryEntry["source"] = "user",
): MemoryEntry => ({
  id,
  category,
  content,
  source,
  createdAt: 100,
  updatedAt: 100,
});

const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

async function mount(initial: Partial<MemorySnapshot>, inDialog = false) {
  snapshot = {
    enabled: true,
    preferences: [],
    notes: [],
    preferencesChars: 0,
    preferencesLimit: 2000,
    notesChars: 0,
    notesLimit: 4000,
    ...initial,
  };
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    const section = createElement(MemorySection, {
      settings: { memoryEnabled: true, autoLearnEnabled: true } as AppSettings,
      onUpdate: () => undefined,
    });
    root.render(inDialog ? createElement(Dialog, { open: true }, createElement(DialogPopup, null, section)) : section);
  });
  await settle();
}

const sections = () => [...document.body.querySelectorAll<HTMLElement>("section")];
const sectionNamed = (title: string) => {
  const found = sections().find((s) => s.querySelector("h3")?.textContent?.trim() === title);
  if (!found) throw new Error(`No section ${title}`);
  return found;
};
const editButtonsIn = (section: HTMLElement) =>
  [...section.querySelectorAll<HTMLButtonElement>('button[aria-label="Edit"]')];
const removeButtonsIn = (section: HTMLElement) =>
  [...section.querySelectorAll<HTMLButtonElement>('button[aria-label="Remove"]')];
const addButtonIn = (section: HTMLElement) =>
  [...section.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
    /^(Add|Add the first one|Full\.)/.test(b.textContent?.trim() ?? ""),
  )!;
const buttonIn = (section: HTMLElement, text: string) =>
  [...section.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === text)!;
const press = async (target: HTMLButtonElement) => {
  target.focus();
  await act(async () => target.click());
  await settle();
};
const typeIn = async (field: HTMLTextAreaElement, value: string) => {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!;
  await act(async () => {
    setter.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
};

beforeEach(() => {
  nextId = 10;
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("MemorySection keyboard focus restoration and touch controls", () => {
  it("returns focus to the entry's Edit button after cancelling an edit with Escape or Cancel inside a Dialog", async () => {
    await mount(
      {
        preferences: [
          makeEntry("p1", "preferences", "First preference"),
          makeEntry("p2", "preferences", "Second preference"),
        ],
      },
      true,
    );

    const about = sectionNamed("About you");
    await press(editButtonsIn(about)[1]!);
    const field = about.querySelector<HTMLTextAreaElement>("textarea")!;
    expect(document.activeElement).toBe(field);

    await act(async () => {
      field.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    await settle();
    expect(document.activeElement).toBe(editButtonsIn(about)[1]);

    await press(editButtonsIn(about)[0]!);
    await press(buttonIn(about, "Cancel"));
    expect(document.activeElement).toBe(editButtonsIn(about)[0]);
  });

  it("returns focus to the entry's Edit button after saving an edit", async () => {
    await mount(
      {
        preferences: [makeEntry("p1", "preferences", "Short answers")],
      },
      true,
    );

    const about = sectionNamed("About you");
    await press(editButtonsIn(about)[0]!);
    const field = about.querySelector<HTMLTextAreaElement>("textarea")!;
    await typeIn(field, "Very short answers");
    await press(buttonIn(about, "Save"));

    expect(document.activeElement).toBe(editButtonsIn(about)[0]);
  });

  it("returns focus to the Add button after cancelling or saving a new memory", async () => {
    await mount(
      {
        preferences: [makeEntry("p1", "preferences", "Short answers")],
      },
      true,
    );

    const about = sectionNamed("About you");
    await press(addButtonIn(about));
    const field = about.querySelector<HTMLTextAreaElement>("textarea")!;
    await act(async () => {
      field.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    await settle();
    expect(document.activeElement).toBe(addButtonIn(about));

    await press(addButtonIn(about));
    const addField = about.querySelector<HTMLTextAreaElement>("textarea")!;
    await typeIn(addField, "Use metric units");
    await press(buttonIn(about, "Save"));
    expect(document.activeElement).toBe(addButtonIn(about));
  });

  it("moves focus to the next entry, previous entry, or Add button when removing memories", async () => {
    await mount(
      {
        preferences: [
          makeEntry("p1", "preferences", "One"),
          makeEntry("p2", "preferences", "Two"),
          makeEntry("p3", "preferences", "Three"),
        ],
      },
      true,
    );

    const about = sectionNamed("About you");
    await press(removeButtonsIn(about)[1]!);
    // Removed "Two", so focus lands on "Three"'s Edit button (index 1 now).
    expect(document.activeElement).toBe(editButtonsIn(about)[1]);

    // Remove "Three" (last item) -> focus moves to "One" (index 0).
    await press(removeButtonsIn(about)[1]!);
    expect(document.activeElement).toBe(editButtonsIn(about)[0]);

    // Remove "One" (only item) -> focus moves to Add button.
    await press(removeButtonsIn(about)[0]!);
    expect(document.activeElement).toBe(addButtonIn(about));
  });

  it("restores focus cleanly when removing the last learned entry while filtered to Learned", async () => {
    await mount(
      {
        preferences: [
          makeEntry("p1", "preferences", "Manual pref", "user"),
          makeEntry("p2", "preferences", "Learned pref", "learned"),
        ],
      },
      true,
    );

    const about = sectionNamed("About you");
    const learnedRadio = [...about.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find((r) =>
      r.textContent?.includes("Learned"),
    )!;
    await press(learnedRadio);

    await press(removeButtonsIn(about)[0]!);
    // Filter disappears and manual entry returns; focus lands on the remaining manual entry's Edit button.
    expect(about.querySelector('[role="radiogroup"]')).toBeNull();
    expect(document.activeElement).toBe(editButtonsIn(about)[0]);
  });

  it("restores focus to the editor textarea if saving an edit fails", async () => {
    const { api } = await import("~/lib/api");
    vi.mocked(api.updateMemory).mockRejectedValueOnce(new Error("offline"));
    await mount(
      {
        preferences: [makeEntry("p1", "preferences", "Short answers")],
      },
      true,
    );

    const about = sectionNamed("About you");
    await press(editButtonsIn(about)[0]!);
    const field = about.querySelector<HTMLTextAreaElement>("textarea")!;
    await typeIn(field, "Very short answers");
    await press(buttonIn(about, "Save"));

    expect(document.activeElement).toBe(about.querySelector<HTMLTextAreaElement>("textarea"));
  });

  it("keeps row actions visible on coarse-pointer (touch) devices", async () => {
    await mount({
      preferences: [makeEntry("p1", "preferences", "Touch test")],
    });
    const about = sectionNamed("About you");
    const actionsWrapper = editButtonsIn(about)[0]!.parentElement!;
    expect(actionsWrapper.className).toContain("pointer-coarse:opacity-100");
  });
});
