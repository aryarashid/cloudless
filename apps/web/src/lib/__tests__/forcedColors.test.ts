// @vitest-environment jsdom
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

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
    expect(forcedColorsBlock).toContain("outline: 2px solid HighlightText !important;");
    expect(forcedColorsBlock).toContain('[role="radiogroup"]:not([data-slot="segmented"]) [role="radio"]:focus-visible');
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
});
