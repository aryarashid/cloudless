import { describe, expect, it } from "vitest";

import {
  buildFrameDocument,
  clampFrameHeight,
  FALLBACK_THEMES,
  FRAME_CHANNEL,
  FRAME_CSP,
  readFrameMessage,
  splitDocument,
  themeCss,
} from "../visualFrame";

const theme = FALLBACK_THEMES.light;

describe("buildFrameDocument", () => {
  it("keeps clock digits together without applying prose word breaking to the entire artifact", () => {
    const page = buildFrameDocument('<time role="timer">24:57</time>', { kind: "html", theme });
    expect(page).not.toMatch(/body\{[^}]*overflow-wrap:anywhere/);
    expect(page).toContain(':where(time,[role="timer"]){white-space:nowrap');
  });

  it("puts the policy before anything that could load or run", () => {
    const page = buildFrameDocument("<p>Hi</p>", { kind: "viz", theme });
    const policy = page.indexOf("Content-Security-Policy");
    expect(policy).toBeGreaterThan(-1);
    expect(policy).toBeLessThan(page.indexOf("<script"));
    expect(policy).toBeLessThan(page.indexOf("<style"));
    expect(page.startsWith("<!doctype html>")).toBe(true);
  });

  it("allows inline scripts, styles and data images, and nothing from the network", () => {
    expect(FRAME_CSP).toContain("default-src 'none'");
    expect(FRAME_CSP).toContain("script-src 'unsafe-inline'");
    expect(FRAME_CSP).toContain("style-src 'unsafe-inline'");
    expect(FRAME_CSP).toContain("img-src data:");
    expect(FRAME_CSP).not.toMatch(/https?:|\*|connect-src|unsafe-eval/);
  });

  it("offers every theme token and marks the dark theme", () => {
    const page = buildFrameDocument("<p>Hi</p>", { kind: "viz", theme: FALLBACK_THEMES.dark });
    for (const token of ["--bg", "--surface", "--fg", "--muted", "--border", "--accent", "--chart-1", "--chart-6", "--font-sans", "--font-mono"]) {
      expect(page).toContain(`${token}:`);
    }
    expect(page).toContain('class="dark"');
    expect(page).toContain("color-scheme:dark");
  });

  it("drops a policy or base the page brings and keeps its own head and body", () => {
    const page = buildFrameDocument(
      '<!DOCTYPE html><html><head><meta http-equiv="Content-Security-Policy" content="default-src *">' +
        '<base href="https://evil.example/"><style>.x{}</style></head><body class="app"><div id="root"></div></body></html>',
      { kind: "html", theme, fit: "fill" },
    );
    expect(page.match(/Content-Security-Policy/g)).toHaveLength(1);
    expect(page).not.toContain("evil.example");
    expect(page).not.toContain("<base");
    expect(page).toContain("<style>.x{}</style>");
    expect(page).toContain('<body class="app">');
    expect(page).toContain('FIT="fill"');
  });

  it("escapes the title", () => {
    expect(buildFrameDocument("", { kind: "svg", theme, title: "</title><script>x" })).toContain(
      "<title>&lt;/title&gt;&lt;script&gt;x</title>",
    );
  });
});

describe("helpers", () => {
  it("treats a fragment as body", () => {
    expect(splitDocument("<svg></svg>")).toEqual({ head: "", body: "<svg></svg>", bodyAttributes: "" });
  });

  it("keeps theme values from closing the rule", () => {
    const css = themeCss({ dark: false, tokens: { ...theme.tokens, "--bg": "red;}</style><script>" } });
    expect(css).toContain("--bg:red/stylescript;");
    expect(css.match(/[{}]/g)).toHaveLength(2);
  });

  it("clamps heights to the allowed range", () => {
    expect(clampFrameHeight(10)).toBe(120);
    expect(clampFrameHeight(300.2)).toBe(301);
    expect(clampFrameHeight(5000)).toBe(620);
    expect(clampFrameHeight(Number.NaN)).toBe(120);
  });

  it("reads only its own messages", () => {
    expect(readFrameMessage({ channel: FRAME_CHANNEL, type: "height", height: 240 })).toEqual({ type: "height", height: 240 });
    expect(readFrameMessage({ type: "height", height: 240 })).toBeNull();
    expect(readFrameMessage({ channel: FRAME_CHANNEL, type: "height", height: "240" })).toBeNull();
    expect(readFrameMessage("height")).toBeNull();
  });
});
