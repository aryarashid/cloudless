// @vitest-environment jsdom
import type { AccelerationInfo, ChatMessage, AppSettings, ModelState, SetupStatus, StorageSummary } from "@cloudless/shared";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MessageBubble } from "../../components/chat/MessageBubble";
import { ChatView, EmptyState } from "../../components/chat/ChatView";
import { AppearanceTab, ComputerTab, ModelsTab, StorageTab } from "../../components/settings/SettingsModal";
import { SetupView } from "../../components/setup/SetupView";
import { Sidebar } from "../../components/sidebar/Sidebar";
import { TooltipProvider } from "../../components/ui/tooltip";
import type { ChatSession } from "../chatStore";

const parseDom = (html: string): Document => new DOMParser().parseFromString(html, "text/html");

describe("responsive reflow, 200% text scaling, and empty-chat top-scroll regressions", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    if (typeof window.matchMedia !== "function") {
      Object.defineProperty(window, "matchMedia", {
        writable: true,
        value: (query: string) => ({
          matches: false,
          media: query,
          addEventListener: () => undefined,
          removeEventListener: () => undefined,
        }),
      });
    }
    if (typeof globalThis.ResizeObserver === "undefined") {
      globalThis.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
      };
    }
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
  });

  it("opens new-chat tools without sending a prompt or starting a picture download", async () => {
    const onPick = vi.fn();
    const onDocument = vi.fn();
    const onPicture = vi.fn();
    const onChooseFolder = vi.fn();
    const props = {
      onPick, onDocument, onPicture, onChooseFolder,
      disabled: false, imageAvailable: true, imageReady: false, installedCount: 1,
    };
    await act(async () => root.render(createElement(EmptyState, props)));
    for (const label of ["Read a document", "Make a picture", "Work in a folder"]) {
      const button = Array.from(host.querySelectorAll("button")).find((item) => item.textContent === label)!;
      await act(async () => button.click());
    }
    expect(onDocument).toHaveBeenCalledOnce();
    expect(onPicture).toHaveBeenCalledOnce();
    expect(onChooseFolder).toHaveBeenCalledOnce();
    expect(onPick).not.toHaveBeenCalled();
    await act(async () => root.render(createElement(EmptyState, { ...props, imageAvailable: false, onChooseFolder: undefined })));
    expect(host.textContent).not.toContain("Make a picture");
    expect(host.textContent).not.toContain("Work in a folder");
    expect(host.textContent).toContain("Read a document");
  });

  it("sends both example files with the proposal comparison", async () => {
    const onPick = vi.fn();
    await act(async () => root.render(createElement(EmptyState, {
      onPick, disabled: false, imageAvailable: false, imageReady: false, installedCount: 1,
    })));
    const starter = Array.from(host.querySelectorAll("button")).find((el) => el.textContent?.includes("Compare two proposals"));
    await act(async () => starter!.click());
    expect(onPick).toHaveBeenCalledWith(expect.stringContaining("Compare only the attached proposals."), undefined, [
      expect.objectContaining({ name: "Garden proposal A.txt", content: expect.stringContaining("$450") }),
      expect.objectContaining({ name: "Garden proposal B.txt", content: expect.stringContaining("$380") }),
    ]);
  });

  it("opens a sent document as plain text and keeps missing contents noninteractive", async () => {
    const content = "First line\n<b>This is part of the file</b>";
    const message = {
      role: "user",
      content: "Summarize this",
      attachments: [
        { name: "invoice.pdf", kind: "document", content, size: 256 },
        { name: "empty.txt", kind: "text", content: "", size: 0 },
      ],
    } as ChatMessage;
    await act(async () => {
      root.render(createElement(TooltipProvider, null, createElement(MessageBubble, { message })));
    });
    const trigger = host.querySelector<HTMLButtonElement>('button[aria-label="View text of invoice.pdf"]')!;
    expect(trigger).toBeTruthy();
    expect(host.querySelector('[aria-label="View text of empty.txt"]')).toBeNull();
    expect(host.textContent).not.toContain(content);
    await act(async () => trigger.click());
    const preview = document.querySelector('[aria-label="Attachment text"]')!;
    expect(preview.textContent).toBe(content);
    expect(preview.querySelector("b")).toBeNull();
    expect(document.querySelector('button[aria-label="Copy attachment text"]')).toBeTruthy();
  });

  it("keeps EmptyState safely top-aligned and starts an empty ChatView at scrollTop 0 instead of scrolling past the greeting", async () => {
    const html = renderToStaticMarkup(
      createElement(EmptyState, {
        onPick: () => undefined,
        disabled: false,
        imageAvailable: false,
        imageReady: false,
        installedCount: 1,
      }),
    );
    expect(html).toContain("justify-center-safe");
    expect(html).not.toMatch(/(?:^|\s)justify-center(?:\s|")/);

    const emptySession: ChatSession = {
      messages: [],
      loaded: true,
      loading: false,
      loadError: null,
      stream: null,
      error: null,
      failedEdit: null,
      failedImage: null,
      failedRunGuard: null,
      queued: null,
      serverQueue: [],
      turnNotes: {},
      strandedMemory: [],
      orphanRun: null,
      preview: null,
      foundWorkflowUsed: false,
    };
    const noop = () => undefined;
    await act(async () => {
      root.render(
        createElement(
          TooltipProvider,
          null,
          createElement(ChatView, {
            conversationId: null,
            session: emptySession,
            models: [],
            selectedModel: undefined,
            warmingModel: undefined,
            modelSelector: null,
            onSend: noop,
            onEditMessage: noop,
            onRegenerate: noop,
            onRetryFailed: noop,
            onStop: noop,
            onRetryLoad: noop,
          }),
        ),
      );
    });

    const scroller = host.querySelector<HTMLDivElement>(".overflow-y-auto")!;
    expect(scroller).toBeTruthy();
    Object.defineProperty(scroller, "scrollHeight", { value: 900, configurable: true });
    Object.defineProperty(scroller, "clientHeight", { value: 400, configurable: true });
    scroller.scrollTop = 500;

    // Switching to another empty chat resets scrollTop to 0 (greeting visible), not 900 (bottom).
    await act(async () => {
      root.render(
        createElement(
          TooltipProvider,
          null,
          createElement(ChatView, {
            conversationId: "empty-2",
            session: emptySession,
            models: [],
            selectedModel: undefined,
            warmingModel: undefined,
            modelSelector: null,
            onSend: noop,
            onEditMessage: noop,
            onRegenerate: noop,
            onRetryFailed: noop,
            onStop: noop,
            onRetryLoad: noop,
          }),
        ),
      );
    });
    expect(scroller.scrollTop).toBe(0);

    // Once messages exist, ChatView scrolls to the bottom as expected.
    await act(async () => {
      root.render(
        createElement(
          TooltipProvider,
          null,
          createElement(ChatView, {
            conversationId: "conv-with-msg",
            session: {
              ...emptySession,
              messages: [
                {
                  id: "m1",
                  conversationId: "conv-with-msg",
                  role: "user",
                  content: "Hello",
                  reasoning: null,
                  reasoningDurationMs: null,
                  modelId: null,
                  tokensPerSecond: null,
                  aborted: false,
                  createdAt: 1,
                },
              ],
            },
            models: [],
            selectedModel: undefined,
            warmingModel: undefined,
            modelSelector: null,
            onSend: noop,
            onEditMessage: noop,
            onRegenerate: noop,
            onRetryFailed: noop,
            onStop: noop,
            onRetryLoad: noop,
          }),
        ),
      );
    });
    expect(scroller.scrollTop).toBe(900);
  });

  it("allows Settings Storage limit, Engine preference, Appearance theme cards, and Model badges to reflow at 320px", () => {
    const settings = {
      theme: "light",
      storageBudgetGB: 30,
      autoCleanupEnabled: true,
      localApiEnabled: true,
    } as AppSettings;
    const storage = {
      totalUsedBytes: 10_000_000_000,
      modelsBytes: 10_000_000_000,
      imageModelsBytes: 0,
      generatedImagesBytes: 0,
      enginesBytes: 0,
      cacheAndLogsBytes: 0,
      freeDiskBytes: 50_000_000_000,
      budgetBytes: 30 * 1024 ** 3,
      autoCleanupEnabled: true,
      reclaimableBytes: 0,
      lastCleanedAt: null,
      items: [],
    } as unknown as StorageSummary;

    // Assert directly on the Storage limit radiogroup element (not a loose substring across the whole tab).
    const storageDoc = parseDom(
      renderToStaticMarkup(
        createElement(StorageTab, {
          storage,
          settings,
          models: [],
          imageModels: [],
          onUpdate: () => undefined,
          onDeleteModel: () => undefined,
          onDeleteImageModel: () => undefined,
          onDownloadModel: () => undefined,
          onCleanup: async () => null,
          onRefresh: () => undefined,
        }),
      ),
    );
    const limitGroup = storageDoc.querySelector('[role="radiogroup"][aria-label="Storage limit"]')!;
    expect(limitGroup).toBeTruthy();
    expect(limitGroup.className).toContain("flex-wrap");
    expect(limitGroup.className).toContain("[&>button]:whitespace-nowrap");

    // Assert directly on the Engine preference radiogroup in ComputerTab.
    const setup = {
      phase: "ready",
      readyForChat: true,
      hardware: { totalMemoryGB: 32, isAppleSilicon: true, gpuAcceleration: "metal", freeDiskBytes: 50_000_000_000 },
    } as SetupStatus;
    const acceleration = {
      backend: "mlx",
      label: "Apple MLX",
      preference: "auto",
      mlxAvailable: true,
      canInstallMlx: false,
      mlxInstalling: false,
    } as AccelerationInfo;
    const computerDoc = parseDom(
      renderToStaticMarkup(
        createElement(ComputerTab, {
          setup,
          settings,
          acceleration,
          update: null,
          onInstallUpdate: vi.fn(),
          onSetInferenceEngine: vi.fn(),
          onUpdate: vi.fn(),
        }),
      ),
    );
    const engineGroup = computerDoc.querySelector('[role="radiogroup"][aria-label="Engine preference"]')!;
    expect(engineGroup).toBeTruthy();
    expect(engineGroup.className).toContain("flex-wrap");

    // Assert directly on the Appearance Theme radiogroup and its icons.
    const appearanceDoc = parseDom(
      renderToStaticMarkup(createElement(AppearanceTab, { settings, onUpdate: () => undefined })),
    );
    const themeGroup = appearanceDoc.querySelector('[role="radiogroup"][aria-label="Theme"]')!;
    expect(themeGroup.className).toContain("grid-cols-[repeat(auto-fit,minmax(min(100%,7.25rem),1fr))]");
    expect(themeGroup.className).not.toContain("grid-cols-3");
    const themeIcons = [...themeGroup.querySelectorAll("svg")];
    expect(themeIcons.length).toBeGreaterThanOrEqual(3);
    for (const icon of themeIcons) expect(icon.getAttribute("class")).toContain("shrink-0");

    // Assert ModelRow "In use" badge never wraps vertically.
    const activeModel = {
      definition: {
        id: "fast",
        displayName: "Qwen 4 8B Fast",
        shortName: "Qwen 4 8B",
        role: "fast",
        tier: "fast",
        sizeBytes: 4_000_000_000,
        minRamGB: 8,
        mmproj: "mmproj.gguf",
      },
      status: "installed",
      recommended: true,
      isActive: true,
      isLoading: false,
      downloadedBytes: 4_000_000_000,
      totalBytes: 4_000_000_000,
    } as unknown as ModelState;
    const modelsDoc = parseDom(
      renderToStaticMarkup(
        createElement(ModelsTab, {
          setup,
          models: [activeModel],
          imageModels: [],
          acceleration: null,
          onDownload: () => undefined,
          onCancel: () => undefined,
          onDelete: () => undefined,
          onRerunSetup: () => undefined,
          onPauseDownloads: () => undefined,
          onResumeDownloads: () => undefined,
          onOpenStorage: () => undefined,
          onOpenComputer: () => undefined,
        }),
      ),
    );
    const inUse = [...modelsDoc.querySelectorAll("span")].find((el) => el.textContent?.trim() === "In use")!;
    expect(inUse).toBeTruthy();
    expect(inUse.className).toContain("whitespace-nowrap");
    expect(inUse.className).toContain("shrink-0");
  });

  it("wraps SetupView hardware summary as a single inline phrase and keeps Sidebar New chat row flexible at 200% text scaling", () => {
    const setup = {
      phase: "downloading_first",
      readyForChat: false,
      runtimeProgress: 1,
      hardware: { summary: "Apple M3 Max, 64 GB unified memory" },
    } as SetupStatus;
    const setupDoc = parseDom(
      renderToStaticMarkup(createElement(SetupView, { setup, models: [], onRetry: () => undefined })),
    );
    const hardwarePill = [...setupDoc.querySelectorAll("p")].find((el) => el.textContent?.includes("Tailored for your"))!;
    expect(hardwarePill).toBeTruthy();
    expect(hardwarePill.className).toContain("inline-block");
    expect(hardwarePill.className).not.toContain("inline-flex");

    const noop = () => undefined;
    const sidebarDoc = parseDom(
      renderToStaticMarkup(
        createElement(
          TooltipProvider,
          null,
          createElement(Sidebar, {
            open: true,
            overlay: false,
            conversations: [],
            activeId: null,
            streamingIds: new Set<string>(),
            search: "",
            setup: { phase: "ready", readyForChat: true } as SetupStatus,
            models: [],
            onSearchChange: noop,
            onSelect: noop,
            onNewChat: noop,
            onToggle: noop,
            onRename: noop,
            onTogglePin: noop,
            onDelete: noop,
            onExport: noop,
            onPauseDownloads: noop,
            onResumeDownloads: noop,
            onOpenSettings: noop,
            onOpenModels: noop,
          }),
        ),
      ),
    );
    const newChatBtn = [...sidebarDoc.querySelectorAll("button")].find((b) => b.textContent?.includes("New chat"))!;
    expect(newChatBtn).toBeTruthy();
    expect(newChatBtn.className).toContain("min-h-7");
  });
});
