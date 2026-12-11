// @vitest-environment jsdom
import type { ModelState, SetupStatus } from "@cloudless/shared";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { EmptyState } from "../../components/chat/ChatView";
import { ModelSelector } from "../../components/chat/ModelSelector";
import { friendlySetupError, isAwaitingModelChoice, SetupView } from "../../components/setup/SetupView";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const JARGON = /workbench|cloudless-chart|subagent|swarm|tool call|inference|llama\.cpp|gguf|\bmlx\b/i;
const LONG_DASH = String.fromCharCode(0x2014);

function makeModel(patch: Partial<ModelState> & { id: string; role?: "fast" | "balanced" | "smart"; shortName?: string; sizeBytes?: number }): ModelState {
  const role = patch.role ?? "fast";
  return {
    definition: {
      id: patch.id,
      role,
      displayName: patch.shortName ?? patch.id,
      shortName: patch.shortName ?? patch.id,
      tagline: "Helpful local model",
      sizeBytes: patch.sizeBytes ?? 1_200_000_000,
    },
    recommended: true,
    recommendedRole: role,
    status: "not_installed",
    progress: 0,
    downloadedBytes: 0,
    totalBytes: patch.sizeBytes ?? 1_200_000_000,
    speedBytesPerSec: 0,
    etaSeconds: null,
    isActive: false,
    isLoading: false,
    error: null,
    ...patch,
  } as unknown as ModelState;
}

const BASE_SETUP = {
  phase: "idle",
  readyForChat: false,
  runtimeReady: true,
  runtimeSource: "bundled",
  runtimePath: "/bin/llama-server",
  runtimeProgress: 0,
  recommendedModelIds: ["qwen-swift", "gemma-everyday"],
  backgroundDownloadsActive: false,
  backgroundDownloadsPaused: false,
  activeModelId: null,
  loadingModelId: null,
  headline: "Getting things ready",
  detail: "",
  error: null,
  hardware: {
    summary: "MacBook Pro, 16 GB unified memory",
    totalMemoryGB: 16,
  },
} as unknown as SetupStatus;

describe("SetupView activation & recovery", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
  });

  it("uses a main landmark and shows model names and download sizes during setup", () => {
    const models = [
      makeModel({ id: "qwen-swift", role: "fast", shortName: "Qwen 3.5 Swift", status: "downloading", downloadedBytes: 600_000_000, totalBytes: 1_200_000_000, progress: 0.5 }),
      makeModel({ id: "gemma-everyday", role: "balanced", shortName: "Gemma 4 Everyday", status: "not_installed", sizeBytes: 4_800_000_000 }),
    ];
    const setup: SetupStatus = { ...BASE_SETUP, phase: "downloading_first" };
    const html = renderToStaticMarkup(createElement(SetupView, { setup, models, onRetry: () => undefined }));

    expect(html).toMatch(/^<main\b/);
    expect(html).toContain("Qwen 3.5 Swift");
    expect(html).toContain("Gemma 4 Everyday");
    expect(html).toContain("4.5 GB");
    expect(html).toContain("Later");
  });

  it("shows live percentage during first-run engine preparation", () => {
    const setup: SetupStatus = {
      ...BASE_SETUP,
      phase: "preparing_runtime",
      runtimeReady: false,
      runtimeProgress: 0.42,
      detail: "Downloading the AI engine (42%)",
    };
    const html = renderToStaticMarkup(createElement(SetupView, { setup, models: [], onRetry: () => undefined }));
    expect(html).toContain("42% · This only happens once.");
    expect(html).toContain('role="progressbar"');
    expect(html).not.toMatch(JARGON);
    expect(html).not.toContain(LONG_DASH);
  });

  it("renders an actionable recovery view instead of an infinite spinner when all recommended models were dismissed", async () => {
    const setup: SetupStatus = {
      ...BASE_SETUP,
      phase: "idle",
      readyForChat: false,
      headline: "Download a model to start",
      detail: "",
      error: null,
    };
    expect(isAwaitingModelChoice(setup)).toBe(true);

    const onRetry = vi.fn();
    const onOpenModels = vi.fn();
    const models = [makeModel({ id: "qwen-swift", role: "fast", shortName: "Qwen 3.5 Swift" })];

    await act(async () => {
      root.render(createElement(SetupView, { setup, models, onRetry, onOpenModels }));
    });

    expect(host.textContent).toContain("Download a model to start");
    expect(host.textContent).not.toContain("Getting to know your computer");
    const buttons = [...host.querySelectorAll("button")];
    const downloadBtn = buttons.find((b) => b.textContent?.includes("Download starter model"));
    const settingsBtn = buttons.find((b) => b.textContent?.includes("Choose in Settings"));
    expect(downloadBtn).toBeDefined();
    expect(settingsBtn).toBeDefined();

    await act(async () => {
      downloadBtn!.click();
    });
    expect(onRetry).toHaveBeenCalledTimes(1);

    await act(async () => {
      settingsBtn!.click();
    });
    expect(onOpenModels).toHaveBeenCalledTimes(1);
  });

  it("lets the first download finish while pausing additional models", async () => {
    const onBackgroundDownloads = vi.fn(async () => {});
    const models = [
      makeModel({ id: "starter", role: "fast", status: "downloading", shortName: "Starter" }),
      makeModel({ id: "balanced", role: "balanced", shortName: "Balanced", sizeBytes: 4_294_967_296 }),
      makeModel({ id: "smart", role: "smart", shortName: "Smart", sizeBytes: 8_589_934_592 }),
    ];
    const setup: SetupStatus = { ...BASE_SETUP, phase: "downloading_first", recommendedModelIds: models.map((m) => m.definition.id) };
    await act(async () => { root.render(createElement(SetupView, { setup, models, onRetry: () => {}, onOpenModels: () => {}, onBackgroundDownloads, dismissedModelIds: ["smart"] })); });
    const toggle = host.querySelector<HTMLInputElement>('input[type="checkbox"]');
    expect(toggle?.checked).toBe(true);
    expect(host.textContent).toContain("Download 1 more model after chat opens (4.0 GB remaining)");
    await act(async () => { toggle!.click(); });
    expect(onBackgroundDownloads).toHaveBeenCalledWith(false);
  });

  it("offers a way to stop or change the first download, which nothing else reaches before chat is ready", async () => {
    const onOpenModels = vi.fn();
    const models = [
      makeModel({ id: "qwen-swift", role: "fast", shortName: "Qwen 3.5 Swift", status: "downloading", downloadedBytes: 600_000_000, totalBytes: 1_200_000_000, progress: 0.5 }),
    ];
    const downloading: SetupStatus = { ...BASE_SETUP, phase: "downloading_first" };

    await act(async () => {
      root.render(createElement(SetupView, { setup: downloading, models, onRetry: () => undefined, onOpenModels }));
    });
    const manage = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("Manage models"));
    expect(manage).toBeDefined();
    await act(async () => {
      manage!.click();
    });
    expect(onOpenModels).toHaveBeenCalledTimes(1);

    // Without a way to open Settings, no button is drawn that does nothing.
    const withoutSettings = renderToStaticMarkup(createElement(SetupView, { setup: downloading, models, onRetry: () => undefined }));
    expect(withoutSettings).not.toContain("Manage models");

    // The engine download and the warm-up have nothing in the model list to stop.
    for (const phase of ["preparing_runtime", "warming_up"] as const) {
      const html = renderToStaticMarkup(
        createElement(SetupView, { setup: { ...BASE_SETUP, phase }, models, onRetry: () => undefined, onOpenModels }),
      );
      expect(html).not.toContain("Manage models");
    }
  });

  it("does not promise to pick a stopped download up where it left off, since stopping deletes it", () => {
    // What the server reports after the first download is cancelled from the model list.
    const message = "The download was stopped. Choose Try again to start it.";
    const stopped = friendlySetupError(message, message);
    expect(stopped.title).toBe("Download stopped");
    expect(stopped.actionLabel).toBe("Start again");
    expect(stopped.suggestSettings).toBe(true);
    expect(stopped.body).not.toContain("where it left off");
    expect(stopped.body).not.toMatch(JARGON);
    expect(stopped.body).not.toContain(LONG_DASH);

    // A pause keeps the partial file, so resuming is still the honest offer.
    const paused = "The download was paused. Choose Try again to pick up where it left off.";
    expect(friendlySetupError(paused, paused).actionLabel).toBe("Resume download");
  });

  it("maps specific setup failures into actionable plain-language recovery copy", () => {
    const cases: Array<[string, string, string, string]> = [
      ["The download was paused.", "", "Download paused", "Resume download"],
      ["The download was stopped.", "", "Download stopped", "Start again"],
      ["No model fits this computer.", "This computer does not have enough memory for a supported model.", "Not enough memory for built-in models", "Try again"],
      ["Not enough room in your storage limit", "", "Storage limit reached", "Try again"],
      ["SHA-256 mismatch: file is incomplete", "", "Setup needs another try", "Try again"],
      ["ENOSPC: no space left on device", "", "Setup needs another try", "Try again"],
      ["fetch failed: ECONNRESET", "", "Setup needs another try", "Try again"],
      ["Model file missing", "", "Setup needs another try", "Try again"],
    ];

    for (const [err, detail, expectedTitle, expectedAction] of cases) {
      const result = friendlySetupError(err, detail);
      expect(result.title).toBe(expectedTitle);
      expect(result.actionLabel).toBe(expectedAction);
      expect(result.body).not.toMatch(JARGON);
      expect(result.body).not.toContain(LONG_DASH);
    }

    expect(friendlySetupError("No model fits this computer.").suggestSettings).toBe(true);
    expect(friendlySetupError("storage limit exceeded").suggestSettings).toBe(true);
    expect(friendlySetupError("SHA-256 mismatch").body).toContain("incomplete");
    expect(friendlySetupError("Model file missing").body).toContain("couldn't start");
  });

  it("tells a first run that is short on disk to free up space, not that trying again usually fixes it", () => {
    // The exact text storageManager.ensureSpaceForDownload returns, which setup passes through as the model error.
    const message =
      "This download needs 2.1 GB plus 4 GB kept free for your system, but only 3.2 GB is available. Remove a model in Storage or free up some disk space.";
    const result = friendlySetupError(message, message);
    expect(result.body).toContain("enough free space");
    expect(result.body).not.toContain("usually fixes it");
    expect(result.suggestSettings).toBe(true);
  });

  it("shows live download progress when a user starts a manual model download during setup recovery", () => {
    const manualModel = makeModel({
      id: "custom-small",
      role: "fast",
      shortName: "Qwen 3.5 Mini",
      recommended: false,
      recommendedRole: undefined,
      status: "downloading",
      downloadedBytes: 300_000_000,
      totalBytes: 600_000_000,
      progress: 0.5,
    });
    const awaitingSetup: SetupStatus = {
      ...BASE_SETUP,
      phase: "idle",
      readyForChat: false,
      headline: "Download a model to start",
      detail: "",
      error: null,
    };
    const awaitingHtml = renderToStaticMarkup(
      createElement(SetupView, {
        setup: awaitingSetup,
        models: [makeModel({ id: "qwen-swift", role: "fast", shortName: "Qwen 3.5 Swift" }), manualModel],
        onRetry: () => undefined,
        onOpenModels: () => undefined,
      }),
    );
    expect(awaitingHtml).toContain("Getting Qwen 3.5 Mini ready so you can start chatting");
    expect(awaitingHtml).toContain('role="progressbar"');
    expect(awaitingHtml).toContain("Manage models");
    expect(awaitingHtml).not.toContain("Download starter model");

    const erroredSetup: SetupStatus = {
      ...BASE_SETUP,
      phase: "error",
      readyForChat: false,
      error: "Not enough room in your storage limit",
    };
    const erroredHtml = renderToStaticMarkup(
      createElement(SetupView, {
        setup: erroredSetup,
        models: [manualModel],
        onRetry: () => undefined,
        onOpenModels: () => undefined,
      }),
    );
    expect(erroredHtml).toContain("Getting Qwen 3.5 Mini ready so you can start chatting");
    expect(erroredHtml).not.toContain("Storage limit reached");
  });
});

describe("EmptyState & ModelSelector when zero models are installed", () => {
  it("guides the user to download a model in EmptyState when no models are installed and none are downloading", () => {
    const html = renderToStaticMarkup(
      createElement(EmptyState, {
        onPick: () => undefined,
        disabled: true,
        imageAvailable: false,
        imageReady: false,
        installedCount: 0,
        onOpenModels: () => undefined,
      }),
    );
    expect(html).toContain("Download a model to start chatting");
    expect(html).toContain("Choose a model");
    expect(html).not.toMatch(JARGON);
    expect(html).not.toContain(LONG_DASH);
  });

  it("shows download progress in EmptyState when the first model is downloading", () => {
    const downloading = makeModel({
      id: "qwen-swift",
      role: "fast",
      shortName: "Qwen 3.5 Swift",
      status: "downloading",
      downloadedBytes: 480_000_000,
      totalBytes: 1_200_000_000,
      progress: 0.4,
    });
    const html = renderToStaticMarkup(
      createElement(EmptyState, {
        onPick: () => undefined,
        disabled: true,
        imageAvailable: false,
        imageReady: false,
        installedCount: 0,
        downloadingModel: downloading,
        onOpenModels: () => undefined,
      }),
    );
    expect(html).toContain("Downloading Fast (40%)");
    expect(html).toContain("Manage models");
  });

  it("shows honest pill labels in ModelSelector when zero models are installed", () => {
    const noop = () => undefined;
    const emptyModels = [makeModel({ id: "qwen-swift", status: "not_installed" })];
    const emptyHtml = renderToStaticMarkup(
      createElement(ModelSelector, {
        models: emptyModels,
        setup: BASE_SETUP,
        auto: true,
        selectedId: null,
        onSelectAuto: noop,
        onSelect: noop,
        onDownload: noop,
        onManage: noop,
      }),
    );
    expect(emptyHtml).toContain("Download a model");
    expect(emptyHtml).toContain('aria-label="No model installed. Download a model"');

    const downloadingModels = [
      makeModel({
        id: "qwen-swift",
        status: "downloading",
        downloadedBytes: 480_000_000,
        totalBytes: 1_200_000_000,
        progress: 0.4,
      }),
    ];
    const downloadingHtml = renderToStaticMarkup(
      createElement(ModelSelector, {
        models: downloadingModels,
        setup: BASE_SETUP,
        auto: true,
        selectedId: null,
        onSelectAuto: noop,
        onSelect: noop,
        onDownload: noop,
        onManage: noop,
      }),
    );
    expect(downloadingHtml).toContain("Downloading 40%");

    const installedModels = [makeModel({ id: "qwen-swift", status: "installed" })];
    const readyHtml = renderToStaticMarkup(
      createElement(ModelSelector, {
        models: installedModels,
        setup: { ...BASE_SETUP, readyForChat: true },
        auto: true,
        selectedId: null,
        onSelectAuto: noop,
        onSelect: noop,
        onDownload: noop,
        onManage: noop,
      }),
    );
    expect(readyHtml).toContain('aria-label="Model: Auto. Change model"');
  });
});
