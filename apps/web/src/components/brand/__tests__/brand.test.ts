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
  expect(html).toContain('viewBox="38 -780 4203 794"');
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
  expect(minimum).toContain('viewBox="38 -780 4203 794"');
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
