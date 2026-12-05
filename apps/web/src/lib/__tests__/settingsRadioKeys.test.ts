// @vitest-environment jsdom
import type { AppSettings, ImageModelState, SetupStatus } from "@cloudless/shared";
import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AppearanceTab, ModelsTab } from "../../components/settings/SettingsModal";
import { Dialog, DialogPopup } from "../../components/ui/dialog";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
  });

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
});

const imageModels: ImageModelState[] = [
  {
    definition: {
      id: "flux-schnell",
      displayName: "FLUX.1 schnell",
      tagline: "Fast local illustrations",
      sizeBytes: 4_000_000_000,
    },
    status: "installed",
    recommended: true,
    fitsThisComputer: true,
    totalBytes: 4_000_000_000,
  } as ImageModelState,
  {
    definition: {
      id: "sdxl-turbo",
      displayName: "SDXL Turbo",
      tagline: "Painterly scenes",
      sizeBytes: 3_000_000_000,
    },
    status: "not_installed",
    recommended: false,
    fitsThisComputer: true,
    totalBytes: 3_000_000_000,
  } as ImageModelState,
];

describe("Settings radio groups follow WAI-ARIA roving tabindex and arrow-key navigation", () => {
  it("supports roving tabindex and Arrow/Home/End keys on the Appearance theme radio group", async () => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    function Harness() {
      const [theme, setTheme] = useState<AppSettings["theme"]>("light");
      return createElement(AppearanceTab, {
        settings: { theme } as AppSettings,
        onUpdate: (patch) => {
          if (patch.theme) setTheme(patch.theme);
        },
      });
    }

    await act(async () => {
      root.render(createElement(Harness));
    });

    const radios = () => [...container.querySelectorAll<HTMLButtonElement>('[role="radiogroup"][aria-label="Theme"] [role="radio"]')];
    expect(radios().map((r) => r.tabIndex)).toEqual([0, -1, -1]);

    radios()[0]!.focus();
    await act(async () => {
      radios()[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    expect(document.activeElement).toBe(radios()[1]);
    expect(radios()[1]!.getAttribute("aria-checked")).toBe("true");
    expect(radios().map((r) => r.tabIndex)).toEqual([-1, 0, -1]);

    await act(async () => {
      radios()[1]!.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
    });
    expect(document.activeElement).toBe(radios()[2]);
    expect(radios()[2]!.getAttribute("aria-checked")).toBe("true");

    await act(async () => {
      radios()[2]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    expect(document.activeElement).toBe(radios()[0]);
    expect(radios()[0]!.getAttribute("aria-checked")).toBe("true");

    // Modifier-key shortcuts like Alt+ArrowLeft are left alone.
    await act(async () => {
      radios()[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", altKey: true, bubbles: true }));
    });
    expect(document.activeElement).toBe(radios()[0]);
    expect(radios()[0]!.getAttribute("aria-checked")).toBe("true");
  });

  it("supports roving tabindex, Arrow/Home/End keys, role=none list items, and async save focus recovery inside Dialog on Picture models", async () => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    let finishSave: (() => void) | null = null;
    function Harness() {
      const [chosen, setChosen] = useState<string | null>(null);
      return createElement(
        Dialog,
        { open: true },
        createElement(
          DialogPopup,
          null,
          createElement(ModelsTab, {
            acceleration: null,
            imageModelId: chosen,
            imageModels,
            models: [],
            onCancel: vi.fn(),
            onChooseImageModel: (id) =>
              new Promise<void>((resolve) => {
                finishSave = () => {
                  setChosen(id);
                  resolve();
                };
              }),
            onDelete: vi.fn(),
            onDownload: vi.fn(),
            onOpenComputer: vi.fn(),
            onOpenStorage: vi.fn(),
            onPauseDownloads: vi.fn(),
            onRerunSetup: vi.fn(),
            onResumeDownloads: vi.fn(),
            setup: { hardware: { totalMemoryGB: 32 } } as SetupStatus,
          }),
        ),
      );
    }

    await act(async () => {
      root.render(createElement(Harness));
    });
    await settle();

    const group = document.body.querySelector<HTMLElement>('[role="radiogroup"][aria-label="Picture model"]')!;
    expect([...group.querySelectorAll("li")].every((li) => li.getAttribute("role") === "none")).toBe(true);

    const radios = () => [...group.querySelectorAll<HTMLButtonElement>('[role="radio"]')];
    expect(radios()).toHaveLength(3);
    expect(radios().map((r) => r.tabIndex)).toEqual([0, -1, -1]);

    radios()[0]!.focus();
    await act(async () => {
      radios()[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    });
    // Saving disables the radios temporarily; once it settles, focus returns to the newly checked radio.
    expect(radios()[1]!.disabled).toBe(true);
    await act(async () => finishSave?.());
    await settle();
    expect(document.activeElement).toBe(radios()[1]);
    expect(radios()[1]!.getAttribute("aria-checked")).toBe("true");
    expect(radios().map((r) => r.tabIndex)).toEqual([-1, 0, -1]);

    await act(async () => {
      radios()[1]!.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
    });
    await act(async () => finishSave?.());
    await settle();
    expect(document.activeElement).toBe(radios()[2]);
    expect(radios()[2]!.getAttribute("aria-checked")).toBe("true");
  });
});
