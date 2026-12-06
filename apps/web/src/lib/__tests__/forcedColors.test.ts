// @vitest-environment jsdom
import type { AppSettings, StorageSummary } from "@cloudless/shared";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { StorageTab } from "../../components/settings/SettingsModal";
import { ProgressBar, ProgressRing } from "../../components/ui/progress";
import { Segmented } from "../../components/ui/segmented";
import css from "../../index.css?raw";

describe("Windows High Contrast (forced-colors: active) stylesheet safeguards", () => {
  const forcedColorsIndex = css.indexOf("@media (forced-colors: active)");
  const forcedColorsBlock = forcedColorsIndex >= 0 ? css.slice(forcedColorsIndex) : "";

  it("defines a @media (forced-colors: active) block in index.css", () => {
    expect(forcedColorsIndex).toBeGreaterThan(-1);
  });

  it("restores visible focus outlines when box-shadow rings are stripped, with HighlightText contrast on Highlight-filled controls", () => {
    expect(forcedColorsBlock).toMatch(/:focus-visible[\s\S]*outline:/);
    expect(forcedColorsBlock).toContain('[role="tab"][aria-selected="true"]:focus-visible');
    expect(forcedColorsBlock).toContain('[data-slot="segmented"] [role="radio"][aria-checked="true"]:focus-visible');
    expect(forcedColorsBlock).toContain('button[aria-pressed="true"]:focus-visible');
    expect(forcedColorsBlock).toMatch(
      /button\[aria-pressed="true"\]:focus-visible\s*\{[^}]*outline:\s*2px solid HighlightText !important;/,
    );
    expect(forcedColorsBlock).toContain('[role="radiogroup"]:not([data-slot="segmented"]) [role="radio"]:focus-visible');
    expect(forcedColorsBlock).toContain('[role="treeitem"]:focus-visible > [data-tree-row]');
  });

  it("keeps Switch tracks and thumbs visibly bordered and distinguishes checked state", () => {
    expect(forcedColorsBlock).toContain('[data-slot="switch"]');
    expect(forcedColorsBlock).toContain('[data-slot="switch-thumb"]');
    expect(forcedColorsBlock).toContain('[data-slot="switch"][data-checked]');
  });

  it("marks Segmented controls with data-slot and highlights active radios, tabs, and pressed toggles", () => {
    const markup = renderToStaticMarkup(
      createElement(Segmented, {
        label: "Filter",
        onChange: () => undefined,
        options: [
          { value: "all", label: "All" },
          { value: "learned", label: "Learned" },
        ],
        value: "all",
      }),
    );
    expect(markup).toContain('data-slot="segmented"');
    expect(forcedColorsBlock).toContain('[data-slot="segmented"]');
    expect(forcedColorsBlock).toContain('[role="tab"][aria-selected="true"]');
    expect(forcedColorsBlock).toContain('[aria-pressed="true"]');
  });

  it("keeps ProgressBar, ProgressRing and Storage usage meters visible when background fills are stripped", () => {
    const barMarkup = renderToStaticMarkup(createElement(ProgressBar, { label: "Downloading", value: 0.45 }));
    expect(barMarkup).toContain('data-slot="progress-bar"');
    expect(barMarkup).toContain('data-slot="progress-fill"');

    const ringMarkup = renderToStaticMarkup(createElement(ProgressRing, { value: 0.45 }));
    expect(ringMarkup).toContain('data-slot="progress-ring"');
    expect(ringMarkup).toContain('data-slot="progress-ring-track"');
    expect(ringMarkup).toContain('data-slot="progress-ring-fill"');

    const storage: StorageSummary = {
      totalUsedBytes: 20_000_000_000,
      modelsBytes: 14_000_000_000,
      imageModelsBytes: 6_000_000_000,
      generatedImagesBytes: 0,
      enginesBytes: 0,
      cacheAndLogsBytes: 0,
      freeDiskBytes: 100_000_000_000,
      budgetBytes: 30 * 1024 ** 3,
      autoCleanupEnabled: true,
      reclaimableBytes: 0,
      lastCleanedAt: null,
      items: [],
    } as unknown as StorageSummary;
    const settings = { storageBudgetGB: 30, autoCleanupEnabled: true } as AppSettings;
    const storageMarkup = renderToStaticMarkup(
      createElement(StorageTab, {
        storage,
        settings,
        models: [],
        imageModels: [],
        onUpdate: () => undefined,
        onDeleteModel: () => undefined,
        onDeleteImageModel: () => undefined,
        onDownloadModel: () => undefined,
        onCleanup: async () => null,
        onRefresh: () => undefined,
      }),
    );
    expect(storageMarkup).toContain('data-slot="storage-bar"');
    expect(storageMarkup).toContain('data-slot="storage-segment"');
    expect(storageMarkup).toContain('data-slot="storage-swatch"');

    expect(forcedColorsBlock).toContain('[data-slot="progress-bar"]');
    expect(forcedColorsBlock).toContain('[data-slot="progress-fill"]');
    expect(forcedColorsBlock).toContain('[data-slot="progress-ring"]');
    expect(forcedColorsBlock).toContain('[data-slot="progress-ring-track"]');
    expect(forcedColorsBlock).toContain('[data-slot="progress-ring-fill"]');
    expect(forcedColorsBlock).toContain('[data-slot="storage-bar"]');
    expect(forcedColorsBlock).toContain('[data-slot="storage-segment"]');
    expect(forcedColorsBlock).toContain('[data-slot="storage-swatch"]');
  });

  it("preserves active conversation row, streaming dot, and highlighted menu items in forced colors", () => {
    expect(forcedColorsBlock).toContain('[data-conversation-row][aria-current="page"]');
    expect(forcedColorsBlock).toContain('[data-conversation-row][aria-current="page"] [role="status"]');
    expect(forcedColorsBlock).toContain('[data-conversation-row][aria-current="page"]:focus-visible');
    expect(forcedColorsBlock).toContain('[data-slot="menu-item"][data-highlighted]');
    expect(forcedColorsBlock).toContain('[data-slot="menu-radio-item"][data-highlighted]');
    expect(forcedColorsBlock).toContain('[data-slot="menu-checkbox-item"][data-highlighted]');
    expect(forcedColorsBlock).toContain('[data-slot="menu-sub-trigger"][data-highlighted]');
    expect(forcedColorsBlock).toContain('[data-slot="menu-item"][data-highlighted] [data-slot="progress-ring-fill"]');
  });
});
