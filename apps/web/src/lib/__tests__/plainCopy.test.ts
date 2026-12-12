import type { AccelerationInfo, AppSettings, ImageModelState, ModelState, SetupStatus } from "@cloudless/shared";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";

import { EmptyState, STARTERS } from "../../components/chat/ChatView";
import { languageName } from "../../components/chat/code";
import { MEMORY_NOTE } from "../../components/settings/MemorySection";
import {
  AppearanceTab,
  ComputerTab,
  MemoryTab,
  ModelsTab,
  speedSummary,
  VoiceModel,
} from "../../components/settings/SettingsModal";
import { SetupView } from "../../components/setup/SetupView";
import { footerLine } from "../../components/sidebar/Sidebar";
import { workflowSavedToast } from "../../components/workflows/SaveWorkflowModal";
import { parseUnifiedDiff } from "../diff";
import { ImagePlaceholder } from "../../components/chat/GeneratedImages";
import { downloadDetail, pictureSetupLabel } from "../models";

const JARGON = /workbench|cloudless-chart|subagent|swarm|tool call|inference|llama\.cpp|gguf|\bmlx\b/i;

it.each([[true, "on"], [false, "off"]] as const)("shows the effective web search setting on a new chat", (webAccess, label) => {
  const html = renderToStaticMarkup(
    createElement(EmptyState, { onPick: () => undefined, disabled: false, imageAvailable: false, imageReady: false, webAccess, installedCount: 3 }),
  );
  expect(html).toContain(`Models run locally. Web search is ${label}.`);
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
  const cut = parseUnifiedDiff("--- a/x.txt\n+++ b/x.txt\n@@ -1 +1 @@\n-a\n+b\n\n[Diff truncated at 200 KB]\n");
  expect(cut[0]?.note).toBe("The remaining changes were too long to show.");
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

it("says a memory change reaches open chats, not only new ones", () => {
  expect(MEMORY_NOTE).not.toMatch(/next new chat/i);
  expect(MEMORY_NOTE).toMatch(/from your next message, in any chat\.$/);
});

it("says how to use a saved workflow rather than where it is filed", () => {
  expect(workflowSavedToast("Weekly report")).toEqual({
    title: "Saved “Weekly report”",
    detail: "Say “Weekly report” in any chat to use it.",
  });
});

const MAC = {
  phase: "ready",
  activeModelId: null,
  recommendedModelIds: [],
  hardware: {
    platform: "darwin",
    arch: "arm64",
    cpuModel: "Apple M2",
    cpuCores: 8,
    totalMemoryGB: 16,
    freeDiskBytes: 100e9,
    gpuAcceleration: "metal",
    gpuName: "Apple M2",
    isAppleSilicon: true,
    tierLabel: "Good for everyday chats",
    summary: "MacBook Air",
  },
} as unknown as SetupStatus;

const ENGINE: AccelerationInfo = {
  activeEngine: "mlx",
  backend: "mlx",
  label: "Apple MLX",
  detail: "Native Apple silicon inference with MLX, 4-bit weights.",
  mlxAvailable: true,
  canInstallMlx: false,
  preference: "auto",
};
const CAN_INSTALL: AccelerationInfo = {
  ...ENGINE,
  activeEngine: "llama.cpp",
  backend: "metal",
  label: "llama.cpp (Metal)",
  detail: "llama.cpp on the Apple GPU with Metal.",
  mlxAvailable: false,
  canInstallMlx: true,
};
const INSTALLING: AccelerationInfo = { ...CAN_INSTALL, mlxInstalling: true, mlxInstallProgress: 0.4, mlxInstallDetail: "Installing Apple MLX" };

const noop = () => undefined;
const computer = (acceleration: AccelerationInfo, settings: Partial<AppSettings> = {}) =>
  renderToStaticMarkup(
    createElement(ComputerTab, {
      setup: MAC,
      settings: { localApiEnabled: false, ...settings } as AppSettings,
      acceleration,
      update: null,
      onInstallUpdate: noop,
      onSetInferenceEngine: noop,
      onInstallMlx: noop,
      onUpdate: noop,
    }),
  );
const SWIFT = {
  definition: {
    id: "sd-turbo",
    displayName: "Swift Studio",
    tagline: "Fast local illustrations & concepts",
    sizeBytes: 5.2e9,
    license: { name: "Stability AI Community License", url: "https://example.com/licence", notice: "Powered by Stability AI" },
  },
  status: "installed",
  totalBytes: 5.2e9,
} as unknown as ImageModelState;
const models = (acceleration: AccelerationInfo, imageModels: ImageModelState[] = []) =>
  renderToStaticMarkup(
    createElement(ModelsTab, {
      setup: MAC,
      models: [],
      imageModels,
      acceleration,
      onDownload: noop,
      onCancel: noop,
      onDelete: noop,
      onRerunSetup: noop,
      onPauseDownloads: noop,
      onResumeDownloads: noop,
      onOpenStorage: noop,
      onOpenComputer: noop,
    }),
  );

it("keeps engine names out of the default settings views", () => {
  for (const acceleration of [ENGINE, CAN_INSTALL, INSTALLING]) {
    expect(models(acceleration)).not.toMatch(JARGON);
    expect(computer(acceleration)).not.toMatch(JARGON);
  }
  expect(speedSummary(ENGINE)).toBe("Uses this computer's graphics to reply faster");
  expect(speedSummary({ ...CAN_INSTALL, canInstallMlx: false, backend: "cpu" })).toBe("Uses the processor only");
  expect(speedSummary(null)).toBeNull();
});

it("still offers the faster setup in plain words, and keeps the engine choice under Advanced", () => {
  expect(speedSummary(CAN_INSTALL)).toBe("Replies can get faster on this Mac");
  expect(computer(CAN_INSTALL)).toContain("Make replies faster");
  expect(speedSummary(INSTALLING)).toBe("Getting faster in the background…");
  expect(computer(INSTALLING)).toContain("Getting faster in the background…");
  expect(models(INSTALLING)).toContain("Getting faster in the background…");
  // Advanced opens by itself when the local API is on, and the engine names live there.
  const advanced = computer(ENGINE, { localApiEnabled: true });
  expect(advanced).toContain("Apple MLX");
  expect(advanced).toContain("Engine preference");
});

it("indicates when pictures are ready or need a download before generating", () => {
  expect(pictureSetupLabel(undefined)).toBeUndefined();
  expect(pictureSetupLabel(SWIFT)).toBe("Swift Studio · Ready on this computer");
  const partial = { ...SWIFT, totalBytes: 2 ** 30, downloadedBytes: 2 ** 29 };
  expect(pictureSetupLabel({ ...partial, status: "not_installed" })).toContain("resume downloading Swift Studio (512 MB left)");
  expect(pictureSetupLabel({ ...partial, status: "error" })).toContain("Send to retry (512 MB left)");
  expect(pictureSetupLabel({ ...partial, status: "downloading" })).toContain("512 MB of 1.0 GB");
});

it("shows elapsed time without claiming zero percent while picture progress is unknown", () => {
  const progress = {
    stage: "downloading_model" as const,
    modelName: "Swift Studio",
    startedAt: Date.now() - 65_000,
    detail: "Preparing the download",
    progress: null,
  };
  const html = renderToStaticMarkup(createElement(ImagePlaceholder, { progress }));
  expect(html).toContain("Downloading picture model");
  expect(html).toContain("1m 05s elapsed");
  expect(html).not.toContain('role="progressbar"');
  const measured = renderToStaticMarkup(createElement(ImagePlaceholder, { progress: { ...progress, progress: 0.4 } }));
  expect(measured).toContain('role="progressbar"');
  expect(measured).toContain("40%");
});

it("lists picture models with their licence as a link and the line the licence asks for", () => {
  expect(models(ENGINE)).not.toContain("Pictures");
  const page = models(ENGINE, [SWIFT]);
  expect(page).toContain("Swift Studio");
  expect(page).toContain('href="https://example.com/licence"');
  expect(page).toContain("Stability AI Community License");
  expect(page).toContain("Powered by Stability AI");
  expect(page).not.toMatch(JARGON);
});

it("names the voice model and links its licence, and says when a better one is on its way", () => {
  const speech = (upgrading: boolean, modelReady = true) =>
    renderToStaticMarkup(
      createElement(VoiceModel, {
        speech: {
          available: true,
          canInstall: false,
          engine: "whisper-cli",
          modelReady,
          installing: false,
          detail: "",
          upgrading,
          model: { id: "whisper-base", displayName: "Whisper Base", license: { name: "MIT", url: "https://example.com/mit" } },
        },
      }),
    );
  expect(speech(false)).toContain("Whisper Base");
  expect(speech(false)).toContain('href="https://example.com/mit"');
  expect(speech(false)).toContain("On this computer");
  expect(speech(true)).toContain("A more accurate model is downloading. Dictation works meanwhile.");
  expect(speech(false, false)).toContain("Downloads the first time you dictate");
  expect(speech(true)).not.toMatch(JARGON);
  expect(renderToStaticMarkup(createElement(VoiceModel, { speech: null }))).toBe("");
});

it("offers the automatic picture model first and only the ones that fit this computer", () => {
  const studio = (id: string, displayName: string, fits: boolean, recommended = false) =>
    ({
      ...SWIFT,
      definition: { ...SWIFT.definition, id, displayName, tagline: "Lifelike photos and clear lettering" },
      status: "not_installed",
      recommended,
      fitsThisComputer: fits,
    }) as unknown as ImageModelState;
  const page = models(ENGINE, [SWIFT, studio("z-image-turbo", "Z-Image Studio", true, true), studio("qwen-image-plus", "Qwen Image Studio Plus", false)]);
  expect(page).toContain("Automatic");
  expect(page).toContain("Cloudless uses Z-Image Studio, the best fit for this computer");
  expect(page).not.toContain("Qwen Image Studio Plus");
  expect(page).toContain("need more memory than this computer has");
  expect(page.match(/role="radio"/g)).toHaveLength(3);
  const words = page.replace(/<[^>]*>/g, " ");
  expect(words).not.toMatch(/\bQ\d|quant|safetensors|--[a-z]|diffusion|text encoder|\bvae\b/i);
});

it("says where the work runs in the sidebar, without naming engines", () => {
  const info = (patch: Partial<AccelerationInfo>) => ({ ...patch }) as AccelerationInfo;
  expect(footerLine(null)).toBe("Running on this computer");
  expect(footerLine(info({ activeEngine: "mlx", label: "Apple MLX" }))).toBe("Running on this computer");
  expect(footerLine(info({ activeEngine: "llama.cpp", label: "llama.cpp (Metal)" }))).toBe("Running on this computer");
  expect(footerLine(info({ mlxInstalling: true }))).toBe("Getting faster in the background…");
});

it("announces the setup stage once, not every tick of the download", () => {
  const model = {
    definition: { id: "fast", role: "fast", displayName: "Fast model", shortName: "Fast", tagline: "Quick replies", sizeBytes: 4.1e9 },
    recommended: true,
    recommendedRole: "fast",
    status: "downloading",
    progress: 0.29,
    downloadedBytes: 1.2e9,
    totalBytes: 4.1e9,
    speedBytesPerSec: 24e6,
    etaSeconds: 120,
  } as unknown as ModelState;
  const setup = { ...MAC, phase: "downloading_first", recommendedModelIds: ["fast"], runtimeProgress: 0 } as unknown as SetupStatus;
  const html = renderToStaticMarkup(createElement(SetupView, { setup, models: [model], onRetry: noop }));

  // The numbers that change many times a second are on screen, and in the progress bar.
  const detail = downloadDetail(model);
  expect(detail).toMatch(/ of .+\/s/);
  expect(html).toContain(detail);
  expect(html).toContain('role="progressbar"');

  // Only the headline is a live region, so only a new stage is read aloud.
  expect(html).not.toContain('<div aria-live="polite">');
  const live = [...html.matchAll(/<(\w+)[^>]*aria-live="polite"[^>]*>([^<]*)</g)];
  expect(live.map((match) => [match[1], match[2]])).toEqual([
    ["p", "Getting Fast ready first so you can start chatting right away"],
  ]);
});
