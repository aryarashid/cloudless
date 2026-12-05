import { describe, expect, it } from "vitest";

import css from "../../index.css?raw";

// Hint text in an empty field ("Search", "Ask anything", the memory examples) is the only label
// some fields have, so it has to meet the 4.5:1 text minimum. The old grey measured 2.56:1 in the
// sidebar search well. These checks read the real stylesheet so a later tweak cannot slip back.

type Rgb = readonly [number, number, number];

function block(selector: string): string {
  const start = css.indexOf(`${selector} {`);
  if (start < 0) throw new Error(`No ${selector} block in index.css`);
  return css.slice(start, css.indexOf("\n}", start));
}

function token(scope: string, name: string): Rgb {
  const match = new RegExp(`--${name}:\\s*(#[0-9a-f]{6});`, "i").exec(block(scope));
  if (!match) throw new Error(`--${name} is not a six-digit hex colour in ${scope}`);
  const hex = match[1] ?? "";
  const channel = (i: number) => Number.parseInt(hex.slice(i, i + 2), 16);
  return [channel(1), channel(3), channel(5)];
}

const mix = ([r, g, b]: Rgb, [r2, g2, b2]: Rgb, alpha: number): Rgb => [
  r + (r2 - r) * alpha,
  g + (g2 - g) * alpha,
  b + (b2 - b) * alpha,
];

function luminance([r, g, b]: Rgb): number {
  const channel = (v: number) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

function contrast(a: Rgb, b: Rgb): number {
  const [la, lb] = [luminance(a), luminance(b)];
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

// The sidebar search field tints the sidebar with the text colour: 5% in light, 6% in dark.
const themes = [
  { name: "light", scope: ":root", searchTint: 0.05 },
  { name: "dark", scope: ".dark", searchTint: 0.06 },
] as const;

describe.each(themes)("placeholder text in the $name theme", ({ scope, searchTint }) => {
  const placeholder = token(scope, "placeholder");
  const surfaces = ["background", "card", "popover", "sidebar", "muted", "secondary"] as const;

  it.each(surfaces)("reads at 4.5:1 or better on --%s", (surface) => {
    expect(contrast(placeholder, token(scope, surface))).toBeGreaterThanOrEqual(4.5);
  });

  it("reads at 4.5:1 or better in the sidebar search field", () => {
    const well = mix(token(scope, "sidebar"), token(scope, "foreground"), searchTint);
    expect(contrast(placeholder, well)).toBeGreaterThanOrEqual(4.5);
  });

  it("still looks different from typed text", () => {
    expect(contrast(placeholder, token(scope, "foreground"))).toBeGreaterThanOrEqual(2.5);
  });
});
