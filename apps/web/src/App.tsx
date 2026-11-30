import type {
  ChatAttachment,
  ChatMessage,
  Conversation,
  DesktopMenuAction,
  ModelState,
} from "@cloudless/shared";
import { FileDownIcon, PanelLeftIcon, SquarePenIcon } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import { CloudlessMark } from "~/components/brand/CloudlessMark";
import { ChatView } from "~/components/chat/ChatView";
import type { ComposerHandle } from "~/components/chat/Composer";
import { ModelSelector } from "~/components/chat/ModelSelector";
import { SettingsModal, type SettingsTab } from "~/components/settings/SettingsModal";
import { SetupView, WindowDragStrip } from "~/components/setup/SetupView";
import { Sidebar, type SidebarHandle } from "~/components/sidebar/Sidebar";
import { IconButton } from "~/components/ui/icon-button";
import { Spinner } from "~/components/ui/spinner";
import { Toaster } from "~/components/ui/toaster";
import { TooltipProvider } from "~/components/ui/tooltip";
import { api } from "~/lib/api";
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
import { exportConversation } from "~/lib/exportChat";
import { useIsNarrow, useStableCallback } from "~/lib/hooks";
import { findModel, modelRole, resolveSelectedModel } from "~/lib/models";
import { storedTheme, useTheme } from "~/lib/theme";
import { showError, showToast } from "~/lib/toast";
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
const THINK_KEY = "cloudless:think";
/** Anything open that Escape should close before it is allowed to stop a reply. */
const POPUP_OPEN = '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]';
/** A native menu item and its key chord can both arrive for one press. The second is dropped. */
const MENU_ECHO_MS = 400;

/** The person's own Think choices, by model. Models without one follow their role. */
function readThinkChoices(): Record<string, boolean> {
  try {
    const parsed: unknown = JSON.parse(readStored(THINK_KEY) ?? "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(
      Object.entries(parsed).filter((entry): entry is [string, boolean] => typeof entry[1] === "boolean"),
    );
  } catch {
    return {};
  }
}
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
      <WindowDragStrip />
      <CloudlessMark className="rounded-[13px] shadow-elevated" size={56} title="Cloudless" />
      <div aria-live="polite" className="flex flex-col items-center gap-2 text-center">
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
  const { setup, models, settings, conversations, connection } = data;
  useTheme(settings?.theme ?? storedTheme());

  const [activeId, setActiveId] = useState<string | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(() => readStored(SIDEBAR_KEY) !== "closed");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTab>("models");
  const [chosenModelId, setChosenModelId] = useState<string | null>(null);
  const [thinkChoices, setThinkChoices] = useState(readThinkChoices);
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

  const activeConversation = data.findConversation(activeId);
  const selectedModel = resolveSelectedModel(
    models,
    setup,
    activeConversation?.modelId || chosenModelId || settings?.defaultModelId || null,
  );
  const selectedModelId = selectedModel?.definition.id ?? null;
  const warmingModel =
    models.find((model) => model.isLoading) ?? findModel(models, setup?.loadingModelId);

  // Thinking is on by default for every model that can, except the quick one, which stays instant.
  const canThink = Boolean(selectedModel?.definition.supportsReasoning);
  const thinkEnabled =
    canThink && selectedModel && selectedModelId
      ? (thinkChoices[selectedModelId] ?? modelRole(selectedModel) !== "fast")
      : false;
  const enableThinking = canThink ? thinkEnabled : undefined;
  const toggleThink = () => {
    if (!selectedModelId) return;
    const next = { ...thinkChoices, [selectedModelId]: !thinkEnabled };
    setThinkChoices(next);
    writeStored(THINK_KEY, JSON.stringify(next));
  };

  // ───────────────────────────────── Setup ─────────────────────────────────

  const { startSetup } = data;
  const lastAutoStart = useRef(0);
  useEffect(() => {
    if (!setup || setup.readyForChat || setup.phase !== "idle") return;
    const now = Date.now();
    if (now - lastAutoStart.current < AUTO_START_INTERVAL_MS) return;
    lastAutoStart.current = now;
    void startSetup(false);
  }, [setup, startSetup]);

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

  const send = async (text: string, attachments: ChatAttachment[] = []): Promise<boolean> => {
    if (!selectedModelId) {
      showToast("A model is still getting ready. You can send this in a moment.");
      return false;
    }
    let conversationId = activeId;
    if (!conversationId) {
      try {
        const conversation = await api.createConversation({ modelId: selectedModelId });
        primeConversation(conversation.id);
        data.addConversation(conversation);
        conversationId = conversation.id;
        setActiveId(conversation.id);
      } catch (error) {
        showError(errorMessage(error, "A new chat couldn't be started. Please try again."));
        return false;
      }
    }
    void sendMessage(conversationId, text, {
      modelId: selectedModelId,
      attachments,
      enableThinking,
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
      enableThinking,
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
      enableThinking,
      hooks: sendHooks(),
    });
  });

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
    if (conversationId === activeId) newChat();
  };

  // ───────────────────────────────── Models ─────────────────────────────────

  const selectModel = (model: ModelState) => {
    const modelId = model.definition.id;
    setChosenModelId(modelId);
    focusComposer();
    if (modelId === selectedModelId) return;
    void data.updateSettings({ defaultModelId: modelId });
    // Loading a model interrupts whichever one is answering, so warm it up only when all is quiet.
    if (streamingIds.size === 0) void data.activateModel(modelId);
    if (activeId) void data.updateConversation(activeId, { modelId });
  };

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
        />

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

          <ChatView
            composerRef={composer}
            conversationId={activeId}
            modelSelector={
              <ModelSelector
                models={models}
                onDownload={(model) => void data.downloadModel(model.definition.id)}
                onManage={() => openSettings("models")}
                onSelect={selectModel}
                selectedId={selectedModelId}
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
            think={canThink ? { enabled: thinkEnabled, onToggle: toggleThink } : null}
            warmingModel={warmingModel}
          />
        </main>
      </div>
    );
  }

  return (
    <TooltipProvider delay={350}>
      {screen}
      <SettingsModal
        models={models}
        onCancelDownload={(modelId) => void data.cancelDownload(modelId)}
        onDeleteModel={data.deleteModel}
        onDownloadModel={(modelId) => void data.downloadModel(modelId)}
        onOpenChange={setSettingsOpen}
        onPauseDownloads={data.pauseDownloads}
        onRerunSetup={() => data.startSetup(true)}
        onResumeDownloads={data.resumeDownloads}
        onTabChange={setSettingsTab}
        onUpdateSettings={data.updateSettings}
        open={settingsOpen && ready}
        settings={settings}
        setup={setup}
        tab={settingsTab}
      />
      <Toaster />
    </TooltipProvider>
  );
}
