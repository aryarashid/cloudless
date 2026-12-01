import type { AccelerationInfo } from "@cloudless/shared";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";

import { EmptyState, STARTERS } from "../../components/chat/ChatView";
import { languageName } from "../../components/chat/code";
import { footerLine } from "../../components/sidebar/Sidebar";

const JARGON = /workbench|cloudless-chart|subagent|swarm|tool call|inference|llama\.cpp|gguf|\bmlx\b/i;

it("greets a new chat with what matters, not a model count", () => {
  const html = renderToStaticMarkup(
    createElement(EmptyState, { onPick: () => undefined, disabled: false, imageAvailable: false, imageReady: false, installedCount: 3 }),
  );
  expect(html).toContain("Everything stays on this computer.");
  expect(html).not.toMatch(/local models? ready/);
});

it("starts from prompts a person would type themselves", () => {
  for (const starter of STARTERS) {
    expect(starter.prompt).not.toMatch(JARGON);
    expect(starter.detail).not.toMatch(JARGON);
    expect(starter.label).not.toMatch(JARGON);
  }
  // The chart still reads as a chart request.
  expect(STARTERS[0]?.prompt).toMatch(/line chart/);
});

it("labels a block of changes in words", () => {
  expect(languageName("diff")).toBe("Changes");
});

it("says where the work runs in the sidebar, without naming engines", () => {
  const info = (patch: Partial<AccelerationInfo>) => ({ ...patch }) as AccelerationInfo;
  expect(footerLine(null)).toBe("Running on this computer");
  expect(footerLine(info({ activeEngine: "mlx", label: "Apple MLX" }))).toBe("Running on this computer");
  expect(footerLine(info({ activeEngine: "llama.cpp", label: "llama.cpp (Metal)" }))).toBe("Running on this computer");
  expect(footerLine(info({ mlxInstalling: true }))).toBe("Getting faster in the background…");
});
