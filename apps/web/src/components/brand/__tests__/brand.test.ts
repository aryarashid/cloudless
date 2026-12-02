import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";

import { CloudlessWordmark } from "../CloudlessMark";
import { StreamingBubble } from "../../chat/MessageBubble";
import type { StreamState } from "../../../lib/chatStore";

const { motion } = vi.hoisted(() => ({ motion: { reduced: false } }));
vi.mock("../../../lib/hooks", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../../lib/hooks")>(),
  useMediaQuery: () => motion.reduced,
}));
afterEach(() => { motion.reduced = false; });

it("names the outlined word-mark and reserves its requested height", () => {
  const html = renderToStaticMarkup(createElement(CloudlessWordmark, { height: 20, title: "Cloudless home" }));
  expect(html).toContain('role="img"');
  expect(html).toContain('aria-label="Cloudless"');
  expect(html).toContain('height="20"');
  expect(html).toContain('<title>Cloudless home</title>');
  expect(html).toContain('viewBox="56 -780 4167 794"');
  expect(html).toContain('fill="currentColor"');
  expect(html).toContain('fill="var(--highlight)"');
  expect(html.match(/<path /g)).toHaveLength(1);
});

it("uses the glyph below 14 pixels, and outlines at 14 pixels", () => {
  const small = renderToStaticMarkup(createElement(CloudlessWordmark, { height: 13 }));
  expect(small).toContain('viewBox="0 0 32 32"');
  expect(small).toContain('height="13"');
  expect(small).toContain('aria-label="Cloudless"');
  expect(small).not.toContain('<span');
  const minimum = renderToStaticMarkup(createElement(CloudlessWordmark, { height: 14 }));
  expect(minimum).toContain('viewBox="56 -780 4167 794"');
});

it("raises the sun into the o on the launch word-mark, behind the baseline", () => {
  const html = renderToStaticMarkup(createElement(CloudlessWordmark, { height: 40, rise: true }));
  expect(html).toContain("wordmark-rise");
  // The clip ends at the foot of the sun, two units above the baseline.
  expect(html).toMatch(/<clipPath id="[^"]+"><rect x="56" y="-780" width="4167" height="778"/);
  expect(html).toContain('cy="-230" r="228"');
  expect(html).toMatch(/<g clip-path="url\(#[^)]+\)"><circle class="wordmark-sun"/);
  expect(html).toContain('class="wordmark-letters"');
  // The plain word-mark has no clip and no motion classes.
  const plain = renderToStaticMarkup(createElement(CloudlessWordmark, { height: 40 }));
  expect(plain).not.toContain("wordmark-rise");
  expect(plain).not.toContain("clipPath");
});

it("draws the tile as the app icon: a dawn sky over dark ground", async () => {
  const { CloudlessMark } = await import("../CloudlessMark");
  const html = renderToStaticMarkup(createElement(CloudlessMark, { variant: "tile", size: 64, title: "Cloudless" }));
  expect(html).toContain('stop-color="#101736"');
  expect(html).toContain('stop-color="#E5843F"');
  expect(html).toContain('fill="#F2CA7A"');
  expect(html).not.toContain('fill="#16181C"');
  const glyph = renderToStaticMarkup(createElement(CloudlessMark, { size: 32 }));
  expect(glyph).not.toContain("linearGradient");
});

for (const mode of ["rise", "wait", "still"] as const) {
  it(`renders ${mode} in its still state under reduced motion`, async () => {
    motion.reduced = true;
    const { SunriseMark } = await import("../SunriseMark");
    const html = renderToStaticMarkup(createElement(SunriseMark, { mode, size: 64 }));
    expect(html).toContain('data-mode="still"');
    expect(html).toContain('height="64"');
    expect(html).toContain('width="64"');
    expect(html).toContain('aria-hidden="true"');
  });
}

const stream: StreamState = {
  phase: "loading_model", content: "", reasoning: "", reasoningStartedAt: null, reasoningEndedAt: null,
  modelId: null, loadingModelName: "Test model", image: null, images: [], toolEvents: [], imageRequested: false,
  pendingApprovals: [], subagents: [], compaction: null, planSteps: [], pendingClarify: null,
  memoryEvents: [], stopping: false,
};
const waiting = (patch: Partial<StreamState> = {}) => renderToStaticMarkup(createElement(StreamingBubble, {
  stream: { ...stream, ...patch }, modelName: null, onDecideApproval: async () => {},
}));

it("keeps the waiting label and busy semantics while showing the sunrise", () => {
  const html = waiting();
  expect(html).toContain('aria-busy="true"');
  expect(html).toContain('Warming up Test model');
  expect(html).toContain('data-mode="wait"');
  expect(html).toMatch(/<svg aria-hidden="true"/);
});

it("removes the waiting mark as soon as content or reasoning streams", () => {
  expect(waiting({ content: "A reply" })).not.toContain('data-mode="wait"');
  expect(waiting({ reasoning: "Considering the question" })).not.toContain('data-mode="wait"');
});
