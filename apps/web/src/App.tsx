import type { ModelState } from "@cloudless/shared";
import { PanelLeftIcon, SquarePenIcon } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import { CloudlessMark } from "~/components/brand/CloudlessMark";
import { ChatView } from "~/components/chat/ChatView";
import type { ComposerHandle } from "~/components/chat/Composer";
import { ModelSelector } from "~/components/chat/ModelSelector";
import { SettingsModal, type SettingsTab } from "~/components/settings/SettingsModal";
import { SetupView, WindowDragStrip } from "~/components/setup/SetupView";
import { Sidebar } from "~/components/sidebar/Sidebar";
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
import { findModel, resolveSelectedModel } from "~/lib/models";
import { storedTheme, useTheme } from "~/lib/theme";
import { showError, showToast } from "~/lib/toast";
import { useCloudless } from "~/lib/useCloudless";
import {
  cn,
  errorMessage,
  isMacDesktop,
  isModKey,
  readStored,
  shortcutLabel,
  TRAFFIC_LIGHT_INSET,
  writeStored,
} from "~/lib/utils";

const SIDEBAR_KEY = "cloudless:sidebar";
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
  const composer = useRef<ComposerHandle>(null);

  const session = useChatSession(activeId);
  const streamingIds = useStreamingConversationIds();
  const ready = Boolean(setup?.readyForChat);

  const selectedModel = resolveSelectedModel(
    models,
    setup,
    chosenModelId ?? settings?.defaultModelId ?? null,
  );
  const selectedModelId = selectedModel?.definition.id ?? null;
  const warmingModel =
    models.find((model) => model.isLoading) ?? findModel(models, setup?.loadingModelId);
  const activeConversation = data.findConversation(activeId);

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
    focusComposer();
  }, [focusComposer]);

  const toggleSidebar = useCallback(() => {
    setSidebarOpen((open) => {
      writeStored(SIDEBAR_KEY, open ? "closed" : "open");
      return !open;
    });
  }, []);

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

  const send = async (text: string): Promise<boolean> => {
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
    void sendMessage(conversationId, text, { modelId: selectedModelId, hooks: sendHooks() });
    return true;
  };

  const regenerate = () => {
    if (!activeId || !selectedModelId || session.stream) return;
    const lastQuestion = session.messages.findLast((message) => message.role === "user");
    if (!lastQuestion) return;
    void sendMessage(activeId, lastQuestion.content, {
      modelId: selectedModelId,
      // A question that never reached the server is simply sent again.
      regenerate: !isLocalMessage(lastQuestion),
      hooks: sendHooks(),
    });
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
    if (activeId) void api.updateConversation(activeId, { modelId }).catch(() => undefined);
  };

  // ─────────────────────────────── Shortcuts ───────────────────────────────

  useEffect(() => {
    if (!ready) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (!isModKey(event) || event.altKey || event.shiftKey || event.repeat) return;
      const key = event.key.toLowerCase();
      if (key === "n") {
        event.preventDefault();
        newChat();
      } else if (key === "b") {
        event.preventDefault();
        toggleSidebar();
      } else if (key === ",") {
        event.preventDefault();
        setSettingsOpen((open) => !open);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [ready, newChat, toggleSidebar]);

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
          onNewChat={newChat}
          onOpenModels={() => openSettings("models")}
          onOpenSettings={() => openSettings()}
          onRename={(conversationId, nextTitle) =>
            void data.updateConversation(conversationId, { title: nextTitle })
          }
          onSearchChange={data.setSearch}
          onSelect={(conversationId) => {
            setActiveId(conversationId);
            focusComposer();
          }}
          onToggle={toggleSidebar}
          onTogglePin={(conversationId, pinned) =>
            void data.updateConversation(conversationId, { pinned })
          }
          open={sidebarOpen}
          search={data.search}
          setup={setup}
          streamingIds={streamingIds}
        />

        <main className="flex min-w-0 flex-1 flex-col">
          {/* Titlebar. When the sidebar is hidden on macOS it steps aside for the traffic lights. */}
          <header
            className="app-drag flex h-12 shrink-0 items-center gap-1 pe-4 transition-[padding] duration-200 ease-snap"
            style={{ paddingInlineStart: sidebarOpen ? 20 : isMacDesktop ? TRAFFIC_LIGHT_INSET : 10 }}
          >
            {!sidebarOpen && (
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
        onRerunSetup={() => data.startSetup(true)}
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
