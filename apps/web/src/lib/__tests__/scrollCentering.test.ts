import { describe, expect, it } from "vitest";

// A column that scrolls and centres its content with plain `justify-center` pushes the top of tall
// content above the scroll area, where no scrolling can reach it. The setup screen did this: in a
// 520x500 window its logo sat 32px above the top even when scrolled all the way up.
// `justify-center-safe` centres while the content fits and starts at the top when it does not.

const sources = import.meta.glob("../../components/**/*.tsx", {
  eager: true,
  import: "default",
  query: "?raw",
}) as Record<string, string>;

const SCROLLS = /(?:^|\s)overflow(?:-y)?-(?:auto|scroll)(?:\s|$)/;
const COLUMN = /(?:^|\s)flex-col(?:\s|$)/;
const UNSAFE_CENTER = /(?:^|\s)justify-center(?:\s|$)/;

function classStrings(source: string): string[] {
  return [...source.matchAll(/className="([^"]*)"/g)].map((match) => match[1] ?? "");
}

describe("scrolling columns keep their top reachable", () => {
  it("finds the component sources", () => {
    expect(Object.keys(sources).some((file) => file.endsWith("setup/SetupView.tsx"))).toBe(true);
  });

  it("never centres a scrolling column with plain justify-center", () => {
    const offenders = Object.entries(sources).flatMap(([file, source]) =>
      classStrings(source)
        .filter((cls) => SCROLLS.test(cls) && COLUMN.test(cls) && UNSAFE_CENTER.test(cls))
        .map((cls) => `${file}: ${cls}`),
    );
    expect(offenders).toEqual([]);
  });

  it("centres the setup screen safely", () => {
    const setup = sources["../../components/setup/SetupView.tsx"] ?? "";
    const root = classStrings(setup).find((cls) => SCROLLS.test(cls) && COLUMN.test(cls));
    expect(root).toContain("justify-center-safe");
  });
});
