import type {
  ChatAttachment,
  ChatMessage,
  Conversation,
  DesktopMenuAction,
  ModelState,
  UpdateState,
} from "@cloudless/shared";
import { FileDownIcon, PanelLeftIcon, PanelRightIcon, SquarePenIcon } from "lucide-react";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { CloudlessMark } from "~/components/brand/CloudlessMark";
import { ChatView } from "~/components/chat/ChatView";
import type { ComposerHandle, SendOptions as ComposerSendOptions } from "~/components/chat/Composer";
import { ModelSelector } from "~/components/chat/ModelSelector";
import type { SettingsTab } from "~/components/settings/SettingsModal";
import { SetupView, WindowDragStrip } from "~/components/setup/SetupView";
import { Sidebar, type SidebarHandle } from "~/components/sidebar/Sidebar";
import { IconButton } from "~/components/ui/icon-button";
import { Spinner } from "~/components/ui/spinner";
import { Toaster } from "~/components/ui/toaster";
import { TooltipProvider } from "~/components/ui/tooltip";
import { OpenInWorkbenchContext } from "~/components/workbench/context";
import { folderName } from "~/components/workbench/useWorkspace";
import type { WorkbenchTab } from "~/components/workbench/WorkbenchDrawer";

const SettingsModal = lazy(() =>
  import("~/components/settings/SettingsModal").then((m) => ({ default: m.SettingsModal })),
);
const WorkbenchDrawer = lazy(() =>
  import("~/components/workbench/WorkbenchDrawer").then((m) => ({ default: m.WorkbenchDrawer })),
);
import { api } from "~/lib/api";
import {
  artifactsFromMessage,
  extractArtifacts,
  findArtifactByCode,
  isPreviewable,
  isSubstantial,
} from "~/lib/artifacts";
import {
  forgetConversation,
  isLocalMessage,
  loadConversation,
  primeConversation,
  sendMessage,
  stopGeneration,
  useChatSession,
  useStreamingConversationIds,
  type SendHooks,
} from "~/lib/chatStore";
import { clearDraft } from "~/lib/draftStore";
import { exportConversation } from "~/lib/exportChat";
import { useIsNarrow, useMediaQuery, useStableCallback } from "~/lib/hooks";
import { AUTO_MODEL_ID, findModel, isAutoModel, isInstalled, resolveSelectedModel } from "~/lib/models";
import { storedTheme, useTheme } from "~/lib/theme";
import { showError, showToast } from "~/lib/toast";
import { applyUpdate, updateStatusLine, useUpdateState } from "~/lib/updates";
import { useCloudless } from "~/lib/useCloudless";
import {
  cn,
  desktopBridge,
  errorMessage,
  isMac,
  isMacDesktop,
  isModKey,
  readStored,
  shortcutLabel,
  TRAFFIC_LIGHT_INSET,
  writeStored,
} from "~/lib/utils";

const SIDEBAR_KEY = "cloudless:sidebar";
/** Anything open that Escape should close before it is allowed to stop a reply. */
const POPUP_OPEN = '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]';
/** A native menu item and its key chord can both arrive for one press. The second is dropped. */
const MENU_ECHO_MS = 400;

/** From this width the Workbench sits beside the chat. Below it, it slides over as a sheet. */
const WIDE_QUERY = "(min-width: 1080px)";
/** A chat that has not been sent yet has no id, so its Workbench is kept under this name. */
const NEW_CHAT = "new";

/** How the Workbench stands for one conversation. Each chat keeps its own. */
interface BenchState {
  open: boolean;
  tab: WorkbenchTab;
  artifactId: string | null;
  /** The person closed it themselves, so it does not open on its own again in this chat. */
  dismissed: boolean;
  /** Something new was written while it was closed. Shown as a dot on the pill. */
  fresh: boolean;
}

const BENCH_CLOSED: BenchState = { open: false, tab: "code", artifactId: null, dismissed: false, fresh: false };

/** A reply that is a picture and nothing else, so asking again means painting again. */
const isImageReply = (message: ChatMessage | undefined): boolean =>
  message?.role === "assistant" && (message.images?.length ?? 0) > 0 && !message.content.trim();

/** Setup is asked to start at most this often, so a server that stays idle is not flooded. */
const AUTO_START_INTERVAL_MS = 15_000;

/** Shown while the app waits for its server, which takes a moment after launch. */
function ConnectingView() {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setSlow(true), 8000);
    return () => window.clearTimeout(timer);
  }, []);

  return (
    <div className="relative flex h-full flex-col items-center justify-center gap-5 bg-background px-6">
      <div aria-hidden="true" className="horizon-glow" />
      <WindowDragStrip />
      <CloudlessMark className="relative rounded-[15px] shadow-elevated" size={64} title="Cloudless" />
      <div aria-live="polite" className="relative flex flex-col items-center gap-2 text-center">
        <p className="flex items-center gap-2 text-muted-foreground text-sm">
          <Spinner size="sm" />
          Starting Cloudless
        </p>
        <p
          className={cn(
            "max-w-xs text-pretty text-secondary-label text-xs leading-relaxed transition-opacity duration-200",
            slow ? "opacity-100" : "opacity-0",
          )}
        >
          This is taking longer than usual. Cloudless is still trying, so there's nothing you need to do.
        </p>
      </div>
    </div>
  );
}

export function App() {
  const data = useCloudless();
  const { setup, models, settings, conversations, connection, imageModels } = data;
  useTheme(settings?.theme ?? storedTheme());

  const [activeId, setActiveId] = useState<string | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(() => readStored(SIDEBAR_KEY) !== "closed");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTab>("models");
  const [chosenModelId, setChosenModelId] = useState<string | null>(null);
  const composer = useRef<ComposerHandle>(null);
  const sidebar = useRef<SidebarHandle>(null);

  // In a narrow window the sidebar floats over the chat and starts out of the way.
  const narrow = useIsNarrow();
  const [overlayOpen, setOverlayOpen] = useState(false);
  useEffect(() => {
    if (!narrow) setOverlayOpen(false);
  }, [narrow]);
  const sidebarVisible = narrow ? overlayOpen : sidebarOpen;

  const session = useChatSession(activeId);
  const streamingIds = useStreamingConversationIds();
  const ready = Boolean(setup?.readyForChat);
  /** This computer has an image studio, so pictures can be asked for. */
  const imageAvailable = imageModels.length > 0;
  /** At least one local image model is already downloaded on disk. */
  const imageReady = imageModels.some((model) => model.status === "installed");

  const activeConversation = data.findConversation(activeId);
  // Auto is the default: the app picks a model for each message, and decides for itself when a
  // question deserves time to think. A model is used for every message only when it was pinned.
  const preferredModelId =
    activeConversation?.modelId || chosenModelId || settings?.defaultModelId || AUTO_MODEL_ID;
  const pinnedCandidate = isAutoModel(preferredModelId) ? undefined : findModel(models, preferredModelId);
  const pinnedModel = pinnedCandidate && isInstalled(pinnedCandidate) ? pinnedCandidate : undefined;
  const autoModel = !pinnedModel;
  /** The pinned model, or under Auto the one most likely to answer. Undefined when nothing is installed. */
  const selectedModel = pinnedModel ?? resolveSelectedModel(models, setup, null);
  /** What is sent as the model. Null while there is nothing to answer with yet. */
  const selectedModelId = pinnedModel ? pinnedModel.definition.id : selectedModel ? AUTO_MODEL_ID : null;
  const warmingModel =
    models.find((model) => model.isLoading) ?? findModel(models, setup?.loadingModelId);

  // ───────────────────────────────── Setup ─────────────────────────────────

  // Setup starts by itself only on a true first run: nothing installed and nothing under way. A
  // refresh on a computer that already has a model must never start downloading again. The models
  // arrive just after the setup status, so the list has to be there before "none installed" counts.
  const { startSetup } = data;
  const lastAutoStart = useRef(0);
  const modelsKnown = models.length > 0;
  const installedCount = models.filter(isInstalled).length;
  useEffect(() => {
    if (!setup || !modelsKnown) return;
    if (setup.phase !== "idle" || setup.readyForChat || installedCount > 0) return;
    const now = Date.now();
    if (now - lastAutoStart.current < AUTO_START_INTERVAL_MS) return;
    lastAutoStart.current = now;
    void startSetup(false);
  }, [setup, modelsKnown, installedCount, startSetup]);

  // ─────────────────────────────── Conversations ───────────────────────────────

  useEffect(() => {
    if (activeId) void loadConversation(activeId);
  }, [activeId]);

  const focusComposer = useCallback(() => {
    // After the click or shortcut that triggered this has finished moving focus.
    window.requestAnimationFrame(() => composer.current?.focus());
  }, []);

  const newChat = useCallback(() => {
    setActiveId(null);
    setSettingsOpen(false);
    setOverlayOpen(false);
    focusComposer();
  }, [focusComposer]);

  const toggleSidebar = useCallback(() => {
    if (narrow) {
      setOverlayOpen((open) => !open);
      return;
    }
    setSidebarOpen((open) => {
      writeStored(SIDEBAR_KEY, open ? "closed" : "open");
      return !open;
    });
  }, [narrow]);

  /** Shows the sidebar if it is hidden and puts the cursor in its search field. */
  const openSearch = useCallback(() => {
    if (narrow) setOverlayOpen(true);
    else {
      setSidebarOpen(true);
      writeStored(SIDEBAR_KEY, "open");
    }
    // The sidebar ignores focus until it has re-rendered as visible.
    window.requestAnimationFrame(() => sidebar.current?.focusSearch());
  }, [narrow]);

  const openSettings = useCallback((tab?: SettingsTab) => {
    if (tab) setSettingsTab(tab);
    setSettingsOpen(true);
  }, []);

  const { patchConversation, refreshConversations } = data;
  const sendHooks = useCallback(
    (): SendHooks => ({
      onTitle: (conversationId, title) => patchConversation(conversationId, { title }),
      onSettled: () => void refreshConversations(),
    }),
    [patchConversation, refreshConversations],
  );

  /** The open chat, or a new one made on the spot when there is none yet. Null if that fails. */
  const ensureConversation = async (): Promise<string | null> => {
    if (activeId) return activeId;
    if (!selectedModelId) {
      showToast("A model is still getting ready. You can do this in a moment.");
      return null;
    }
    try {
      const conversation = await api.createConversation({ modelId: selectedModelId });
      primeConversation(conversation.id);
      data.addConversation(conversation);
      setActiveId(conversation.id);
      // Whatever the Workbench was showing for the unsent chat now belongs to this one.
      setBenches((all) =>
        all[NEW_CHAT] ? { ...all, [conversation.id]: all[NEW_CHAT], [NEW_CHAT]: BENCH_CLOSED } : all,
      );
      return conversation.id;
    } catch (error) {
      showError(errorMessage(error, "A new chat couldn't be started. Please try again."));
      return null;
    }
  };

  const send = async (
    text: string,
    attachments: ChatAttachment[] = [],
    options?: ComposerSendOptions,
  ): Promise<boolean> => {
    if (!selectedModelId) {
      showToast("A model is still getting ready. You can send this in a moment.");
      return false;
    }
    const conversationId = await ensureConversation();
    if (!conversationId) return false;
    void sendMessage(conversationId, text, {
      modelId: selectedModelId,
      attachments,
      mode: options?.mode === "image" && imageAvailable ? "image" : undefined,
      hooks: sendHooks(),
    });
    return true;
  };

  const regenerate = () => {
    if (!activeId || !selectedModelId || session.stream) return;
    const lastQuestion = session.messages.findLast((message) => message.role === "user");
    if (!lastQuestion) return;
    void sendMessage(activeId, lastQuestion.content, {
      modelId: selectedModelId,
      // A question that never reached the server is simply sent again, files and all.
      regenerate: !isLocalMessage(lastQuestion),
      attachments: lastQuestion.attachments ?? undefined,
      // A picture is painted again, not answered in words.
      mode: imageAvailable && isImageReply(session.messages.at(-1)) ? "image" : undefined,
      hooks: sendHooks(),
    });
  };

  // Stable, so the message rows it is handed to stay memoised while a reply streams in.
  const editMessage = useStableCallback((message: ChatMessage, text: string) => {
    if (!activeId || session.stream) return;
    if (!selectedModelId) {
      showToast("A model is still getting ready. You can send this in a moment.");
      return;
    }
    void sendMessage(activeId, text, {
      modelId: selectedModelId,
      editMessageId: message.id,
      // The server replaces the message whole, so its files go along again.
      attachments: message.attachments ?? undefined,
      mode:
        imageAvailable && isImageReply(session.messages[session.messages.indexOf(message) + 1])
          ? "image"
          : undefined,
      hooks: sendHooks(),
    });
  });

  // ─────────────────────────────── Workbench ───────────────────────────────

  const wide = useMediaQuery(WIDE_QUERY);
  const [benches, setBenches] = useState<Record<string, BenchState>>({});
  const benchKey = activeId ?? NEW_CHAT;
  const bench = benches[benchKey] ?? BENCH_CLOSED;
  const patchBench = useCallback((key: string, patch: Partial<BenchState>) => {
    setBenches((all) => ({ ...all, [key]: { ...(all[key] ?? BENCH_CLOSED), ...patch } }));
  }, []);

  // Read from the saved messages only, so nothing half-written is ever offered as a file.
  const artifacts = useMemo(() => extractArtifacts(session.messages), [session.messages]);
  const workspacePath = activeConversation?.workspacePath ?? null;

  // When a reply finishes with real work in it, the Workbench opens beside the chat. Only at that
  // moment: never when a chat is opened or switched to, and never again after it was closed by hand.
  const streamWatch = useRef({ id: activeId, streaming: false });
  useEffect(() => {
    const previous = streamWatch.current;
    const streaming = session.stream !== null;
    streamWatch.current = { id: activeId, streaming };
    if (!activeId || previous.id !== activeId || !previous.streaming || streaming) return;
    const reply = session.messages.at(-1);
    if (!reply || reply.role !== "assistant") return;
    const made = artifactsFromMessage(artifacts, reply.id);
    const focus = made.findLast(isSubstantial) ?? made.at(-1);
    if (!focus) return;
    const substantial = isSubstantial(focus);
    setBenches((all) => {
      const current = all[activeId] ?? BENCH_CLOSED;
      let next: BenchState;
      if (current.open) next = { ...current, artifactId: focus.id };
      else if (substantial && wide && !current.dismissed) {
        next = { ...current, open: true, fresh: false, artifactId: focus.id, tab: focus.kind === "html" ? "preview" : "code" };
      } else next = { ...current, fresh: true, artifactId: focus.id };
      return { ...all, [activeId]: next };
    });
  }, [activeId, session.stream, session.messages, artifacts, wide]);

  const toggleBench = () => {
    if (bench.open) patchBench(benchKey, { open: false, dismissed: true });
    else {
      patchBench(benchKey, {
        open: true,
        fresh: false,
        tab: artifacts.length === 0 ? "folder" : bench.tab,
      });
    }
  };

  // Stable, so the code blocks and visuals it is handed to stay memoised while a reply streams in.
  const openInWorkbench = useStableCallback((code: string) => {
    const artifact = findArtifactByCode(artifacts, code);
    patchBench(benchKey, {
      open: true,
      fresh: false,
      artifactId: artifact?.id ?? bench.artifactId,
      tab: artifact && isPreviewable(artifact) ? "preview" : "code",
    });
  });

  const connectFolder = async (path: string): Promise<boolean> => {
    const conversationId = await ensureConversation();
    if (!conversationId) return false;
    try {
      const linked = await api.setWorkspace(conversationId, path);
      patchConversation(conversationId, { workspacePath: linked });
      patchBench(conversationId, { open: true, fresh: false, tab: "folder" });
      showToast(`Connected ${folderName(linked ?? path)}`, "success");
      return true;
    } catch (error) {
      showError(errorMessage(error, "That folder couldn't be connected."));
      return false;
    }
  };

  const disconnectFolder = () => {
    if (!activeId) return;
    const conversationId = activeId;
    void api
      .setWorkspace(conversationId, null)
      .then(() => {
        patchConversation(conversationId, { workspacePath: null });
        showToast("Folder disconnected. Its files were left as they are.");
      })
      .catch((error: unknown) => showError(errorMessage(error, "That folder couldn't be disconnected.")));
  };

  const attachFromFolder = (file: File) => {
    composer.current?.addFiles([file]);
    // In a narrow window the Workbench covers the message box, so step aside to show the file there.
    if (!wide) patchBench(benchKey, { open: false });
    focusComposer();
  };

  const exportChat = (conversation: Conversation | undefined) => {
    if (!conversation) {
      showToast("Open a chat first, then export it.");
      return;
    }
    void exportConversation(conversation.id, conversation.title);
  };
  const canExport = Boolean(activeConversation) && session.messages.length > 0;
  const exportActiveChat = () => {
    if (canExport) exportChat(activeConversation);
    else showToast("There's nothing to export in this chat yet.");
  };

  const deleteConversation = async (conversationId: string) => {
    const removed = await data.removeConversation(conversationId);
    if (!removed) return;
    forgetConversation(conversationId);
    clearDraft(conversationId);
    if (conversationId === activeId) newChat();
  };

  // ───────────────────────────────── Models ─────────────────────────────────

  const selectModel = (model: ModelState) => {
    const modelId = model.definition.id;
    setChosenModelId(modelId);
    focusComposer();
    if (!autoModel && modelId === selectedModelId) return;
    void data.updateSettings({ defaultModelId: modelId });
    // Loading a model interrupts whichever one is answering, so warm it up only when all is quiet.
    if (streamingIds.size === 0) void data.activateModel(modelId);
    if (activeId) void data.updateConversation(activeId, { modelId });
  };

  /** Back to letting the app pick. Settings keep no model, which is what Auto means there. */
  const selectAuto = () => {
    setChosenModelId(AUTO_MODEL_ID);
    focusComposer();
    if (settings?.defaultModelId) void data.updateSettings({ defaultModelId: null });
    if (activeId && !isAutoModel(activeConversation?.modelId)) {
      void data.updateConversation(activeId, { modelId: AUTO_MODEL_ID });
    }
  };

  // ─────────────────────────────── Updates ───────────────────────────────

  const update = useUpdateState();
  const installUpdate = useCallback(() => {
    void applyUpdate(update).catch(() => showError("The update couldn't be started. Try again in a moment."));
  }, [update]);

  /** "Check for Updates…" was chosen in the menu, so the answer is said out loud once it arrives. */
  const awaitingUpdateAnswer = useRef(false);
  const announceUpdate = useStableCallback((state: UpdateState) => {
    if (state.status === "available") {
      showToast("Update available", {
        detail: updateStatusLine(state, desktopBridge()?.version),
        action: { label: state.message ? "Get it" : "Install", onAction: installUpdate },
      });
    } else if (state.status === "error") {
      showError(updateStatusLine(state, desktopBridge()?.version));
    } else {
      showToast(updateStatusLine(state, desktopBridge()?.version), state.status === "up-to-date" ? "success" : "neutral");
    }
  });
  const announceUpdateCheck = useStableCallback(() => {
    // The desktop app runs the check itself. A download already under way has nothing new to report.
    if (update?.status === "downloading" || update?.status === "ready") announceUpdate(update);
    else awaitingUpdateAnswer.current = true;
  });
  useEffect(() => {
    if (!awaitingUpdateAnswer.current || !update) return;
    if (update.status === "checking" || update.status === "idle") return;
    awaitingUpdateAnswer.current = false;
    announceUpdate(update);
  }, [update, announceUpdate]);

  // ─────────────────────────────── Shortcuts ───────────────────────────────

  /** The last action a key chord ran, so the native menu's copy of the same press can be dropped. */
  const lastShortcut = useRef<{ action: DesktopMenuAction; source: "keyboard" | "menu"; at: number } | null>(null);

  const runAction = useStableCallback((action: DesktopMenuAction, source: "keyboard" | "menu") => {
    if (!ready) return;
    // The same action arriving from the other source moments later is one press, heard twice.
    const now = performance.now();
    const echo = lastShortcut.current;
    if (echo && echo.action === action && echo.source !== source && now - echo.at < MENU_ECHO_MS) {
      lastShortcut.current = null;
      return;
    }
    lastShortcut.current = { action, source, at: now };
    if (action === "new-chat") newChat();
    else if (action === "toggle-sidebar") toggleSidebar();
    else if (action === "export-chat") exportActiveChat();
    else if (action === "check-updates") announceUpdateCheck();
    else if (source === "keyboard") setSettingsOpen((open) => !open);
    else openSettings();
  });

  // Native menu items (Settings…, New Chat, Toggle Sidebar, Export Chat…) arrive from the desktop app.
  useEffect(() => {
    if (ready) return desktopBridge()?.onMenuAction?.((action) => runAction(action, "menu"));
  }, [ready, runAction]);

  const onEscape = useStableCallback((event: KeyboardEvent, popupWasOpen: boolean) => {
    // Escape belongs first to whatever is open: a dialog, a menu, an input method, a field being edited.
    if (event.defaultPrevented || event.isComposing || popupWasOpen) return;
    const field = (event.target as Element | null)?.closest?.("input, textarea, [contenteditable='true']");
    if (field && field.id !== "composer-field") return;
    if (narrow && overlayOpen) {
      event.preventDefault();
      setOverlayOpen(false);
      focusComposer();
    } else if (activeId && session.stream && !session.stream.stopping) {
      event.preventDefault();
      stopGeneration(activeId);
    }
  });

  useEffect(() => {
    if (!ready) return;
    // Noted before anything reacts to the key, because a popup may already be gone by the time it bubbles.
    let popupWasOpen = false;
    const onCapture = (event: KeyboardEvent) => {
      if (event.key === "Escape") popupWasOpen = document.querySelector(POPUP_OPEN) !== null;
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        onEscape(event, popupWasOpen);
        return;
      }
      if (!isModKey(event) || event.altKey || event.repeat) return;
      const key = event.key.toLowerCase();
      let action: DesktopMenuAction | null = null;
      if (event.shiftKey) {
        if (key === "e") action = "export-chat";
      } else if (key === "n") action = "new-chat";
      else if (key === "b") action = "toggle-sidebar";
      else if (key === ",") action = "open-settings";
      else if (key === "k") {
        event.preventDefault();
        // Search lives behind any open dialog, so leave the dialog alone.
        if (!document.querySelector('[role="dialog"], [role="alertdialog"]')) openSearch();
        return;
      }
      if (!action) return;
      event.preventDefault();
      runAction(action, "keyboard");
    };
    window.addEventListener("keydown", onCapture, true);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onCapture, true);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [ready, onEscape, openSearch, runAction]);

  // ───────────────────────────────── Screens ─────────────────────────────────

  let screen: React.ReactNode;
  if (!setup) {
    screen = <ConnectingView />;
  } else if (!setup.readyForChat) {
    screen = <SetupView models={models} onRetry={() => data.startSetup(true)} setup={setup} />;
  } else {
    const title = activeConversation?.title?.trim();
    screen = (
      <div className="flex h-full animate-fade bg-background">
        <Sidebar
          activeId={activeId}
          conversations={conversations}
          models={models}
          onDelete={deleteConversation}
          onInstallUpdate={installUpdate}
          onExport={exportChat}
          onNewChat={newChat}
          onOpenModels={() => openSettings("models")}
          onOpenSettings={() => openSettings()}
          onPauseDownloads={data.pauseDownloads}
          onRename={(conversationId, nextTitle) =>
            void data.updateConversation(conversationId, { title: nextTitle })
          }
          onResumeDownloads={data.resumeDownloads}
          onSearchChange={data.setSearch}
          onSelect={(conversationId) => {
            setActiveId(conversationId);
            setOverlayOpen(false);
            focusComposer();
          }}
          onToggle={toggleSidebar}
          onTogglePin={(conversationId, pinned) =>
            void data.updateConversation(conversationId, { pinned })
          }
          open={sidebarVisible}
          overlay={narrow}
          ref={sidebar}
          search={data.search}
          setup={setup}
          streamingIds={streamingIds}
          update={update}
        />

        <div className="flex min-w-0 flex-1">
        <main className="flex min-w-0 flex-1 flex-col">
          {/* Titlebar. When the sidebar is hidden on macOS it steps aside for the traffic lights. */}
          <header
            className="app-drag flex h-12 shrink-0 items-center gap-1 pe-4 transition-[padding] duration-200 ease-snap"
            style={{
              paddingInlineStart: sidebarOpen && !narrow ? 20 : isMacDesktop ? TRAFFIC_LIGHT_INSET : 10,
            }}
          >
            {(narrow || !sidebarOpen) && (
              <div className="app-no-drag flex animate-fade items-center gap-0.5 pe-1.5">
                <IconButton label="Show sidebar" onClick={toggleSidebar} shortcut={shortcutLabel("B")}>
                  <PanelLeftIcon />
                </IconButton>
                <IconButton label="New chat" onClick={newChat} shortcut={shortcutLabel("N")}>
                  <SquarePenIcon />
                </IconButton>
              </div>
            )}
            <h1
              className={cn(
                "min-w-0 flex-1 truncate font-medium text-sm tracking-[-0.01em]",
                title ? "text-foreground" : "text-muted-foreground",
              )}
            >
              {title || "New chat"}
            </h1>
            {connection === "reconnecting" && (
              <span
                className="flex shrink-0 animate-fade items-center gap-1.5 text-muted-foreground text-xs"
                role="status"
              >
                <Spinner size="xs" />
                Reconnecting
              </span>
            )}
            {artifacts.length > 0 || workspacePath ? (
              <button
                aria-label={bench.open ? "Close Workbench" : "Open Workbench"}
                aria-pressed={bench.open}
                className={cn(
                  "app-no-drag ms-1 flex h-7 shrink-0 animate-glide items-center gap-1.5 rounded-full border ps-2 pe-2.5 font-medium text-xs outline-none transition-[background-color,border-color,color,scale] duration-150 active:scale-[0.96] focus-visible:ring-2 focus-visible:ring-ring",
                  bench.open
                    ? "border-primary/30 bg-primary-soft text-foreground"
                    : "bg-card text-foreground shadow-surface hover:border-input",
                )}
                onClick={toggleBench}
                type="button"
              >
                <PanelRightIcon aria-hidden="true" className="size-3.5 text-primary" />
                <span className="max-w-36 truncate">{workspacePath ? folderName(workspacePath) : "Workbench"}</span>
                {artifacts.length > 0 && (
                  <span className="rounded-full bg-foreground/[0.07] px-1.5 font-mono text-[11px] text-muted-foreground leading-4 tabular-nums narrow:hidden">
                    {artifacts.length}
                  </span>
                )}
                {bench.fresh && !bench.open && (
                  <span aria-label="New work" className="size-1.5 rounded-full bg-highlight" role="status" />
                )}
              </button>
            ) : (
              <div className="app-no-drag flex shrink-0 items-center">
                <IconButton
                  aria-pressed={bench.open}
                  label={bench.open ? "Close Workbench" : "Workbench"}
                  onClick={toggleBench}
                  variant="ghost-muted"
                >
                  <PanelRightIcon />
                </IconButton>
              </div>
            )}
            {canExport && (
              <div className="app-no-drag -me-1.5 flex shrink-0 animate-fade items-center">
                <IconButton
                  label="Export as Markdown"
                  onClick={exportActiveChat}
                  shortcut={isMac ? "⇧⌘E" : "Ctrl+Shift+E"}
                  variant="ghost-muted"
                >
                  <FileDownIcon />
                </IconButton>
              </div>
            )}
          </header>

          <OpenInWorkbenchContext value={openInWorkbench}>
          <ChatView
            composerRef={composer}
            imageAvailable={imageAvailable}
            imageReady={imageReady}
            conversationId={activeId}
            modelSelector={
              <ModelSelector
                models={models}
                onDownload={(model) => void data.downloadModel(model.definition.id)}
                onManage={() => openSettings("models")}
                auto={autoModel}
                onSelect={selectModel}
                onSelectAuto={selectAuto}
                selectedId={pinnedModel?.definition.id ?? null}
                setup={setup}
              />
            }
            models={models}
            onEditMessage={editMessage}
            onRegenerate={regenerate}
            onRetryLoad={() => {
              if (activeId) void loadConversation(activeId, true);
            }}
            onSend={send}
            onStop={() => {
              if (activeId) stopGeneration(activeId);
            }}
            selectedModel={selectedModel}
            session={session}
            warmingModel={warmingModel}
          />
          </OpenInWorkbenchContext>
        </main>
        {bench.open && (
          <Suspense fallback={null}>
            <WorkbenchDrawer
              artifactId={bench.artifactId}
              artifacts={artifacts}
              conversationId={activeId}
              docked={wide}
              onAttach={attachFromFolder}
              onClose={() => patchBench(benchKey, { open: false, dismissed: true })}
              onConnectFolder={connectFolder}
              onDisconnectFolder={disconnectFolder}
              onSelectArtifact={(artifactId) => patchBench(benchKey, { artifactId })}
              onTabChange={(tab) => patchBench(benchKey, { tab })}
              open={bench.open}
              tab={bench.tab}
              workspacePath={workspacePath}
            />
          </Suspense>
        )}
        </div>
      </div>
    );
  }

  return (
    <TooltipProvider delay={350}>
      {screen}
      {settingsOpen && ready && (
        <Suspense fallback={null}>
          <SettingsModal
            imageModels={imageModels}
            models={models}
            onCancelDownload={(modelId) => void data.cancelDownload(modelId)}
            onCleanupStorage={() => data.cleanupStorage()}
            onDeleteImageModel={data.deleteImageModel}
            onDeleteModel={data.deleteModel}
            onDownloadModel={(modelId) => void data.downloadModel(modelId)}
            onInstallUpdate={installUpdate}
            onOpenChange={setSettingsOpen}
            onPauseDownloads={data.pauseDownloads}
            onRefreshStorage={data.refreshStorage}
            onRerunSetup={() => data.startSetup(true)}
            onResumeDownloads={data.resumeDownloads}
            onTabChange={setSettingsTab}
            onUpdateSettings={data.updateSettings}
            open={settingsOpen && ready}
            settings={settings}
            setup={setup}
            storage={data.storage}
            tab={settingsTab}
            update={update}
          />
        </Suspense>
      )}
      <Toaster />
    </TooltipProvider>
  );
}
