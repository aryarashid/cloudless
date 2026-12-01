import type { AccelerationInfo, AppSettings } from "@cloudless/shared";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";

import { EmptyState, STARTERS } from "../../components/chat/ChatView";
import { languageName } from "../../components/chat/code";
import { AppearanceTab, MemoryTab } from "../../components/settings/SettingsModal";
import { footerLine } from "../../components/sidebar/Sidebar";
import { workflowSavedToast } from "../../components/workflows/SaveWorkflowModal";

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

it("keeps custom instructions with memory, not with the theme", () => {
  const settings = { theme: "system", systemPrompt: "Keep it short." } as unknown as AppSettings;
  const onUpdate = () => undefined;
  const look = renderToStaticMarkup(createElement(AppearanceTab, { settings, onUpdate }));
  expect(look).toContain("Theme");
  expect(look).not.toContain("Custom instructions");
  const memory = renderToStaticMarkup(createElement(MemoryTab, { settings, onUpdate }));
  expect(memory).toContain("Custom instructions");
  expect(memory).toContain("Keep it short.");
});

it("says how to use a saved workflow rather than where it is filed", () => {
  expect(workflowSavedToast("Weekly report")).toEqual({
    title: "Saved “Weekly report”",
    detail: "Say “Weekly report” in any chat to use it.",
  });
});

it("says where the work runs in the sidebar, without naming engines", () => {
  const info = (patch: Partial<AccelerationInfo>) => ({ ...patch }) as AccelerationInfo;
  expect(footerLine(null)).toBe("Running on this computer");
  expect(footerLine(info({ activeEngine: "mlx", label: "Apple MLX" }))).toBe("Running on this computer");
  expect(footerLine(info({ activeEngine: "llama.cpp", label: "llama.cpp (Metal)" }))).toBe("Running on this computer");
  expect(footerLine(info({ mlxInstalling: true }))).toBe("Getting faster in the background…");
});
