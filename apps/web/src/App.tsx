import type {
  ChatAttachment,
  ChatMessage,
  ChatPermissions,
  ImageModelState,
  Conversation,
  DesktopMenuAction,
  ModelState,
  UpdateState,
} from "@cloudless/shared";
import { formatBytes } from "@cloudless/shared";
import {
  EllipsisIcon,
  FileDownIcon,
  FolderOpenIcon,
  GlobeIcon,
  ListChecksIcon,
  PanelLeftIcon,
  PanelRightIcon,
  Settings2Icon,
  SquarePenIcon,
  SunMoonIcon,
} from "lucide-react";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { CloudlessWordmark } from "~/components/brand/CloudlessMark";
import { ChatView } from "~/components/chat/ChatView";
import type { ComposerHandle, SendOptions as ComposerSendOptions } from "~/components/chat/Composer";
import { ModelSelector } from "~/components/chat/ModelSelector";
import type { SettingsTab } from "~/components/settings/SettingsModal";
import { isAwaitingModelChoice, SetupView, WindowDragStrip } from "~/components/setup/SetupView";
import { Sidebar, type SidebarHandle } from "~/components/sidebar/Sidebar";
import { Button } from "~/components/ui/button";
import { CommandPalette, type PaletteAction } from "~/components/ui/CommandPalette";
import { IconButton } from "~/components/ui/icon-button";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuShortcut, MenuTrigger } from "~/components/ui/menu";
import { Spinner } from "~/components/ui/spinner";
import { Toaster } from "~/components/ui/toaster";
import { TooltipProvider } from "~/components/ui/tooltip";
import { OpenInWorkbenchContext } from "~/components/workbench/context";
import { folderName } from "~/components/workbench/useWorkspace";

function pictureSetupLabel(model: ImageModelState | undefined) {
  if (!model || model.status === "installed") return undefined;
  const name = model.definition.shortName;
  const size = formatBytes(model.totalBytes || model.definition.sizeBytes);
  if (model.status === "queued") return `${name} · ${size} download queued`;
  if (model.status === "verifying") return `Verifying ${name} on this computer`;
  if (model.status === "downloading") return `Downloading ${name} · ${formatBytes(model.downloadedBytes)} of ${size}`;
  return `Sending downloads ${name} to this computer (${size}).`;
}

const SettingsModal = lazy(() =>
  import("~/components/settings/SettingsModal").then((m) => ({ default: m.SettingsModal })),
);
const SaveWorkflowModal = lazy(() =>
  import("~/components/workflows/SaveWorkflowModal").then((m) => ({ default: m.SaveWorkflowModal })),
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
  askAgainRequest,
  editedQuestionWasImage,
  enqueueServerFollowUp,
  forgetConversation,
  isStreaming,
  loadConversation,
  primeConversation,
  sendMessage,
  steerMessage,
  stopGeneration,
  useChatSession,
  useStreamingConversationIds,
  type SendHooks,
} from "~/lib/chatStore";
import { clearDraft, moveDraft, NEW_CHAT_DRAFT_KEY } from "~/lib/draftStore";
import { exportConversation } from "~/lib/exportChat";
import { useIsNarrow, useMediaQuery, useStableCallback } from "~/lib/hooks";
import { anyDownloadActive, useKeepAwake } from "~/lib/keepAwake";
import {
  BENCH_CLOSED,
  folderReadKey,
  forgetSavedBench,
  patchBenchState,
  QUIET_TABS,
  readSavedBench,
  saveBench,
  surfaceHints,
  type BenchState,
  type QuietTab,
} from "~/lib/workbench";
import { AUTO_MODEL_ID, findModel, isAutoModel, isInProgress, isInstalled, resolveSelectedModel } from "~/lib/models";
import { focusAfterDrawerCloses } from "~/lib/sidebarDrawer";
import { storedTheme, useTheme } from "~/lib/theme";
import { showError, showToast } from "~/lib/toast";
import { applyUpdate, updateStatusLine, useUpdateState } from "~/lib/updates";
import { useCloudless, useVisionAvailable } from "~/lib/useCloudless";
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

/** Setup is asked to start at most this often, so a server that stays idle is not flooded. */
const AUTO_START_INTERVAL_MS = 15_000;

const SLOW_START_NOTICE =
  "This is taking longer than usual. Cloudless is still trying, so there's nothing you need to do.";

/** Shown while the app waits for its server, which takes a moment after launch. */
function ConnectingView() {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setSlow(true), 8000);
    return () => window.clearTimeout(timer);
  }, []);

  return (
    <main className="relative flex h-full flex-col items-center justify-center gap-5 bg-background px-6">
      <div aria-hidden="true" className="horizon-glow" />
      <WindowDragStrip />
      {/* One sun on this screen: the o of the name, which comes up as the app starts. */}
      <CloudlessWordmark className="relative" height={44} rise />
      <div className="relative flex flex-col items-center gap-2 text-center">
        {/* The sun in the name is the sign of work here, so there is no spinner beside it. */}
        <p className="text-muted-foreground text-sm" role="status">
          Starting Cloudless
        </p>
        {/* Always laid out, so nothing jumps when it appears. Hidden from screen readers until it
            applies; the line under it is what says so aloud, at the moment it becomes true. */}
        <p
          aria-hidden="true"
          className={cn(
            "max-w-xs text-pretty text-secondary-label text-xs leading-relaxed transition-opacity duration-200",
            slow ? "opacity-100" : "opacity-0",
          )}
        >
          {SLOW_START_NOTICE}
        </p>
        <p aria-live="polite" className="sr-only">
          {slow ? SLOW_START_NOTICE : ""}
        </p>
      </div>
    </main>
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
  const [paletteOpen, setPaletteOpen] = useState(false);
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
  // The side panel reads the linked folder again whenever its files may have changed: a reply
  // finished, "N files changed" was followed, or a reply's changes were undone.
  const [folderStamp, setFolderStamp] = useState(0);
  const folderKey = useMemo(() => folderReadKey(folderStamp, session.turnNotes), [folderStamp, session.turnNotes]);
  const streamingIds = useStreamingConversationIds();
  // The computer stays awake while any reply is working or a model is downloading, so a long task
  // or a multi-hour download is not cut short by sleep.
  useKeepAwake(streamingIds.size > 0 || anyDownloadActive(models, imageModels));
  const ready = Boolean(setup?.readyForChat);
  /** This computer has an image studio, so pictures can be asked for. */
  const chosenPicture = imageModels.find((m) => m.definition.id === settings?.imageModelId && m.fitsThisComputer !== false)
    ?? imageModels.find((m) => m.recommended) ?? imageModels.find((m) => m.fitsThisComputer !== false);
  const imageAvailable = Boolean(chosenPicture && chosenPicture.fitsThisComputer !== false);
  const imageReady = chosenPicture?.status === "installed";
  const pictureDownload = pictureSetupLabel(chosenPicture);
  /** The model in use can look at pictures, so they are offered as attachments. */
  const installedModelsSignature = models
    .filter(isInstalled)
    .map((model) => model.definition.id)
    .join(",");
  const visionAvailable = useVisionAvailable(
    setup?.activeModelId,
    connection === "online",
    `${streamingIds.size}:${installedModelsSignature}`,
  );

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
    if (setup.phase !== "idle" || setup.readyForChat || installedCount > 0 || isAwaitingModelChoice(setup)) return;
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

  // What had focus before the floating sidebar opened, so closing it can hand focus back there.
  const overlayOpener = useRef<HTMLElement | null>(null);

  const toggleSidebar = useCallback(() => {
    if (narrow) {
      if (!overlayOpen) {
        overlayOpener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        setOverlayOpen(true);
        return;
      }
      setOverlayOpen(false);
      // The drawer, and the button that closed it, can no longer take focus. Without this it falls to the page.
      const opener = focusAfterDrawerCloses(overlayOpener.current, document.body);
      overlayOpener.current = null;
      if (opener) window.requestAnimationFrame(() => opener.focus());
      else focusComposer();
      return;
    }
    setSidebarOpen((open) => {
      writeStored(SIDEBAR_KEY, open ? "closed" : "open");
      return !open;
    });
  }, [narrow, overlayOpen, focusComposer]);

  const selectConversation = useCallback(
    (conversationId: string) => {
      setActiveId(conversationId);
      setOverlayOpen(false);
      focusComposer();
    },
    [focusComposer],
  );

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

  const notifyNoModelReady = (action: "do this" | "send this") => {
    if (models.some(isInProgress)) {
      showToast(`A model is still downloading. You can ${action} once it finishes.`);
      return;
    }
    showToast("Download a model before chatting.", {
      action: { label: "Models", onAction: () => openSettings("models") },
    });
  };

  /** The open chat, or a new one made on the spot when there is none yet. Null if that fails. */
  const ensureConversation = async (): Promise<string | null> => {
    if (activeId) return activeId;
    if (!selectedModelId) {
      notifyNoModelReady("do this");
      return null;
    }
    try {
      const conversation = await api.createConversation({ modelId: selectedModelId });
      primeConversation(conversation.id);
      data.addConversation(conversation);
      // Anything still being written goes with the chat, so it is not left behind for the next new one.
      moveDraft(NEW_CHAT_DRAFT_KEY, conversation.id);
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
      notifyNoModelReady("send this");
      return false;
    }
    // Read before a new chat is made, while the panel is still filed under the unsent chat.
    const hints = surfaceHints(bench);
    const conversationId = await ensureConversation();
    if (!conversationId) return false;
    const turn = {
      modelId: selectedModelId,
      attachments,
      mode: options?.mode === "image" && imageAvailable ? ("image" as const) : undefined,
      surfaceHints: hints,
      hooks: sendHooks(),
    };
    // While a reply is running: steer it in place by default, or queue for after when requested (or in image mode).
    if (isStreaming(conversationId)) {
      if (options?.delivery === "queue" || turn.mode === "image") {
        const queued = await enqueueServerFollowUp(conversationId, text, turn);
        if (!queued.ok) {
          showToast(queued.error);
          return false;
        }
        return true;
      }
      const steered = await steerMessage(conversationId, text, turn);
      if (!steered.ok) {
        showToast(steered.error);
        return false;
      }
      return true;
    }
    void sendMessage(conversationId, text, turn);
    return true;
  };

  const regenerate = () => {
    if (!activeId || !selectedModelId || session.stream) return;
    // The last question again: regenerated with the ids this window expects to replace, or sent
    // afresh if it never reached the server; painted again when the turn was a picture.
    const again = askAgainRequest(session, imageAvailable);
    if (!again) return;
    void sendMessage(activeId, again.content, {
      modelId: selectedModelId,
      ...again.options,
      surfaceHints: surfaceHints(bench),
      hooks: sendHooks(),
    });
  };

  // Stable, so the message rows it is handed to stay memoised while a reply streams in.
  const editMessage = useStableCallback((message: ChatMessage, text: string) => {
    if (!activeId || session.stream) return;
    if (!selectedModelId) {
      notifyNoModelReady("send this");
      return;
    }
    void sendMessage(activeId, text, {
      modelId: selectedModelId,
      editMessageId: message.id,
      // The server replaces the message whole, so its files go along again.
      attachments: message.attachments ?? undefined,
      // No expected run id goes with an edit: the server takes one only with a regenerate.
      mode: imageAvailable && editedQuestionWasImage(session, message) ? "image" : undefined,
      surfaceHints: surfaceHints(bench),
      hooks: sendHooks(),
    });
  });

  /** "Try again" under a failed turn. An edit that never reached the server is sent again as that edit. */
  const retryFailedTurn = () => {
    const failedEdit = session.failedEdit;
    const edited = failedEdit && session.messages.find((message) => message.id === failedEdit.messageId);
    if (failedEdit && edited) editMessage(edited, failedEdit.text);
    else regenerate();
  };

  // ─────────────────────────────── Workbench ───────────────────────────────

  const wide = useMediaQuery(WIDE_QUERY);
  const [benches, setBenches] = useState<Record<string, BenchState>>({});
  const benchKey = activeId ?? NEW_CHAT;
  // A chat opened for the first time since launch takes the panel as it was left. Read here rather
  // than in an effect, so the panel never flashes closed before it opens.
  if (activeId && !Object.hasOwn(benches, activeId)) {
    const restored = readSavedBench(activeId, { wide }) ?? BENCH_CLOSED;
    setBenches((all) => (Object.hasOwn(all, activeId) ? all : { ...all, [activeId]: restored }));
  }
  const bench = benches[benchKey] ?? BENCH_CLOSED;
  // The Workbench is loaded the first time it is opened, then stays mounted, so closing it can
  // glide out. Unmounting it on close would cut the exit short.
  const [benchSeen, setBenchSeen] = useState(false);
  if (bench.open && !benchSeen) setBenchSeen(true);
  /** Every change to a chat's panel goes through here, so a tab the person opens counts as used. */
  const updateBench = useCallback((key: string, next: (current: BenchState) => Partial<BenchState> | null) => {
    setBenches((all) => {
      const current = all[key] ?? BENCH_CLOSED;
      const patch = next(current);
      return patch ? { ...all, [key]: patchBenchState(current, patch) } : all;
    });
  }, []);
  const patchBench = useCallback(
    (key: string, patch: Partial<BenchState>) => updateBench(key, () => patch),
    [updateBench],
  );

  // Each chat's panel is remembered across restarts. The unsent chat's is not: it moves to the
  // chat once one is made.
  const savedBenches = useRef<Record<string, BenchState>>({});
  useEffect(() => {
    for (const [key, state] of Object.entries(benches)) {
      if (key === NEW_CHAT || savedBenches.current[key] === state) continue;
      savedBenches.current[key] = state;
      saveBench(key, state);
    }
  }, [benches]);

  // The browser and device views join the tab row once they have something or were used here,
  // by the person or by a reply.
  const quietTabs = useMemo((): QuietTab[] => {
    const seen = new Set<QuietTab>(bench.used ?? []);
    if (session.preview || bench.browserFresh) seen.add("browser");
    const look = (name: string) => {
      if (name.startsWith("browser_")) seen.add("browser");
      else if (name.startsWith("device_")) seen.add("device");
    };
    for (const notes of Object.values(session.turnNotes)) for (const step of notes.tools ?? []) look(step.name);
    for (const step of session.stream?.toolEvents ?? []) look(step.name);
    return QUIET_TABS.filter((tab) => seen.has(tab));
  }, [bench.used, bench.browserFresh, session.preview, session.turnNotes, session.stream?.toolEvents]);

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
    // The reply may have changed files in the folder, so an open panel reads it again.
    setFolderStamp((stamp) => stamp + 1);
    const reply = session.messages.at(-1);
    if (!reply || reply.role !== "assistant") return;
    const made = artifactsFromMessage(artifacts, reply.id);
    const focus = made.findLast(isSubstantial) ?? made.at(-1);
    if (!focus) return;
    const substantial = isSubstantial(focus);
    updateBench(activeId, (current): Partial<BenchState> => {
      if (current.open) return { artifactId: focus.id };
      if (substantial && wide && !current.dismissed) {
        return { open: true, fresh: false, artifactId: focus.id, tab: focus.kind === "html" ? "preview" : "code" };
      }
      return { fresh: true, artifactId: focus.id };
    });
  }, [activeId, session.stream, session.messages, artifacts, wide, updateBench]);

  // A page a reply opens is offered, never pushed: a dot on the pill while the Workbench is closed,
  // a dot on the Browser tab while another tab is showing.
  const previewWatch = useRef({ id: activeId, preview: session.preview });
  useEffect(() => {
    const previous = previewWatch.current;
    previewWatch.current = { id: activeId, preview: session.preview };
    if (!activeId || previous.id !== activeId || !session.preview || previous.preview === session.preview) return;
    updateBench(activeId, (current) => {
      if (current.open && current.tab === "browser") return null;
      return current.open ? { browserFresh: true } : { fresh: true, tab: "browser" };
    });
  }, [activeId, session.preview, updateBench]);

  const toggleBench = () => {
    if (bench.open) patchBench(benchKey, { open: false, dismissed: true });
    else {
      patchBench(benchKey, {
        open: true,
        fresh: false,
        // With nothing written yet, the folder is the place to start, unless a page or device was showing.
        tab: artifacts.length === 0 && bench.tab !== "browser" && bench.tab !== "device" ? "folder" : bench.tab,
      });
    }
  };

  // "N files changed" under a reply: the folder's own changes, where those files are, read fresh.
  const openChanges = useStableCallback(() => {
    setFolderStamp((stamp) => stamp + 1);
    patchBench(benchKey, { open: true, fresh: false, tab: "diff", changesSource: "folder" });
  });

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
    // A chat made only to hold this folder goes away again when the folder cannot be connected.
    const madeForThis = !activeId;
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
      if (madeForThis && (await data.removeConversation(conversationId))) {
        forgetConversation(conversationId);
        // What was typed, and what the panel showed, go back to the unsent chat.
        moveDraft(conversationId, NEW_CHAT_DRAFT_KEY);
        forgetSavedBench(conversationId);
        delete savedBenches.current[conversationId];
        setBenches((all) => {
          const { [conversationId]: bench, ...rest } = all;
          return bench ? { ...rest, [NEW_CHAT]: bench } : rest;
        });
        setActiveId((current) => (current === conversationId ? null : current));
      }
      return false;
    }
  };

  /** Picks a folder directly in the desktop app, or opens the Folder tab where a path can be typed. */
  const chooseFolder = () => {
    const pickFolder = desktopBridge()?.pickFolder;
    if (pickFolder) {
      void pickFolder()
        .then((chosen) => (chosen ? connectFolder(chosen) : undefined))
        .catch(() => showError("The folder picker couldn't be opened."));
      return;
    }
    patchBench(benchKey, { open: true, fresh: false, tab: "folder" });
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

  // A chat can be saved as a workflow once something has been asked in it.
  const canSaveWorkflow = canExport;
  const [savingWorkflow, setSavingWorkflow] = useState(false);
  const [chatMenuOpen, setChatMenuOpen] = useState(false);
  const [permissions, setPermissions] = useState<ChatPermissions | "unavailable" | null>(null);
  useEffect(() => {
    setPermissions(null);
    if (!chatMenuOpen) return;
    const controller = new AbortController();
    void api.chatPermissions(activeId, controller.signal).then(
      (result) => { if (!controller.signal.aborted) setPermissions(result); },
      () => { if (!controller.signal.aborted) setPermissions("unavailable"); },
    );
    return () => controller.abort();
  }, [chatMenuOpen, activeId, workspacePath, settings?.webAccessEnabled, settings?.connectionsEnabled]);


  const deleteConversation = async (conversationId: string) => {
    const removed = await data.removeConversation(conversationId);
    if (!removed) return;
    forgetConversation(conversationId);
    clearDraft(conversationId);
    forgetSavedBench(conversationId);
    delete savedBenches.current[conversationId];
    setBenches((all) => {
      if (!Object.hasOwn(all, conversationId)) return all;
      const { [conversationId]: _gone, ...rest } = all;
      return rest;
    });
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
  // It holds them until someone listens, so listening starts as soon as the setup status is known.
  // A press during setup is then dropped by runAction, not kept to fire by itself when setup ends.
  const setupKnown = Boolean(setup);
  useEffect(() => {
    if (setupKnown) return desktopBridge()?.onMenuAction?.((action) => runAction(action, "menu"));
  }, [setupKnown, runAction]);

  /** ⌘K opens the palette and closes it again. It stays out of the way of any other open dialog. */
  const togglePalette = useStableCallback(() => {
    if (paletteOpen) setPaletteOpen(false);
    else if (!document.querySelector('[role="dialog"], [role="alertdialog"]')) setPaletteOpen(true);
  });

  const webSearchOn = settings?.webAccessEnabled !== false;
  // Read when the palette opens, so the row names the theme the switch leads to.
  const twilight = paletteOpen && document.documentElement.classList.contains("dark");
  const paletteActions: PaletteAction[] = [
    {
      id: "new-chat",
      label: "New Chat",
      icon: SquarePenIcon,
      keywords: "start conversation compose",
      shortcut: shortcutLabel("N"),
      focus: "composer",
      run: newChat,
    },
    {
      id: "toggle-theme",
      label: twilight ? "Switch to Daylight Theme" : "Switch to Twilight Theme",
      icon: SunMoonIcon,
      keywords: "toggle theme appearance dark light daylight twilight night day mode",
      run: () => void data.updateSettings({ theme: twilight ? "light" : "dark" }),
    },
    {
      id: "connect-folder",
      label: workspacePath ? "Change Connected Folder" : "Connect a Folder",
      icon: FolderOpenIcon,
      keywords: "link folder directory project workspace files repos",
      note: workspacePath ? folderName(workspacePath) : undefined,
      run: chooseFolder,
    },
    {
      id: "toggle-workbench",
      label: bench.open ? "Close Side Panel" : "Open Side Panel",
      icon: PanelRightIcon,
      keywords: "toggle workbench code preview browser device folder files panel",
      run: toggleBench,
    },
    {
      id: "toggle-web-search",
      label: webSearchOn ? "Turn Web Search Off" : "Turn Web Search On",
      icon: GlobeIcon,
      keywords: "toggle web search internet online access browse",
      note: webSearchOn ? "On" : "Off",
      run: () => {
        void data.updateSettings({ webAccessEnabled: !webSearchOn });
        showToast(webSearchOn ? "Web search is off" : "Web search is on");
      },
    },
    {
      id: "export-chat",
      label: "Export Current Chat",
      icon: FileDownIcon,
      keywords: "download save markdown file",
      shortcut: canExport ? (isMac ? "⇧⌘E" : "Ctrl+Shift+E") : undefined,
      note: canExport ? undefined : "Nothing to export yet",
      run: exportActiveChat,
    },
    ...(canSaveWorkflow
      ? [
          {
            id: "save-workflow",
            label: "Save as Workflow",
            icon: ListChecksIcon,
            keywords: "workflow reuse repeat routine recipe shortcut template save again",
            // The sheet is a dialog of its own, so it opens once this one has stepped aside.
            afterClose: true,
            run: () => setSavingWorkflow(true),
          } satisfies PaletteAction,
        ]
      : []),
    {
      id: "read-scanned-pdf",
      label: "Read a Scanned PDF",
      note: "Offline · English",
      keywords: "ocr extract text recognize read scanned pdf document",
      icon: FileDownIcon,
      run: () => composer.current?.chooseScannedPdf(),
    },
    {
      id: "open-settings",
      label: "Open Settings",
      icon: Settings2Icon,
      keywords: "preferences models storage options",
      shortcut: shortcutLabel(","),
      // Settings is a dialog of its own, so it opens once this one has stepped aside.
      afterClose: true,
      run: () => openSettings(),
    },
  ];

  const onEscape = useStableCallback((event: KeyboardEvent, popupWasOpen: boolean) => {
    // Escape belongs first to whatever is open: a dialog, a menu, an input method, a field being edited.
    if (event.defaultPrevented || event.isComposing || popupWasOpen) return;
    const field = (event.target as Element | null)?.closest?.("input, textarea, [contenteditable='true']");
    if (field && field.id !== "composer-field") return;
    if (narrow && overlayOpen) {
      event.preventDefault();
      toggleSidebar();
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
        togglePalette();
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
  }, [ready, onEscape, togglePalette, runAction]);

  // ───────────────────────────────── Screens ─────────────────────────────────

  let screen: React.ReactNode;
  if (!setup) {
    screen = <ConnectingView />;
  } else if (!setup.readyForChat) {
    screen = (
      <SetupView
        models={models}
        onOpenModels={() => openSettings("models")}
        onRetry={() => data.startSetup(true)}
        onBackgroundDownloads={(enabled) => enabled ? data.resumeDownloads() : data.pauseDownloads()}
        dismissedModelIds={settings?.dismissedModelIds}
        setup={setup}
      />
    );
  } else {
    const title = activeConversation?.title?.trim();
    screen = (
      <div className="flex h-full animate-fade bg-background">
        <Sidebar
          activeId={activeId}
          conversations={conversations}
          models={models}
          acceleration={data.acceleration}
          onDelete={deleteConversation}
          onInstallUpdate={installUpdate}
          onExport={exportChat}
          onNewChat={newChat}
          onOpenComputer={() => openSettings("computer")}
          onOpenModels={() => openSettings("models")}
          onOpenSettings={() => openSettings()}
          onPauseDownloads={data.pauseDownloads}
          onRename={(conversationId, nextTitle) =>
            void data.updateConversation(conversationId, { title: nextTitle })
          }
          onResumeDownloads={data.resumeDownloads}
          onSearchChange={data.setSearch}
          onSelect={selectConversation}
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

        {/* While the sidebar floats over it, the chat cannot be reached by Tab or a screen reader. */}
        <div className="flex min-w-0 flex-1" inert={narrow && overlayOpen}>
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
            {!workspacePath && (
              <div className="app-no-drag flex shrink-0 items-center">
                <IconButton label="Connect a folder" onClick={chooseFolder} variant="ghost-muted">
                  <FolderOpenIcon />
                </IconButton>
              </div>
            )}
            {artifacts.length > 0 || workspacePath || session.preview ? (
              <button
                // Named as it reads on screen. `aria-pressed` says whether the panel is open.
                aria-label={`${workspacePath ? folderName(workspacePath) : "Preview"} panel${
                  bench.fresh && !bench.open ? ", something new" : ""
                }`}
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
                <span className="max-w-36 truncate">{workspacePath ? folderName(workspacePath) : "Preview"}</span>
                {artifacts.length > 0 && (
                  <span className="rounded-full bg-foreground/[0.07] px-1.5 font-mono text-[11px] text-muted-foreground leading-4 tabular-nums narrow:hidden">
                    {artifacts.length}
                  </span>
                )}
                {bench.fresh && !bench.open && (
                  <span aria-hidden="true" className="size-1.5 rounded-full bg-highlight" />
                )}
              </button>
            ) : (
              <div className="app-no-drag flex shrink-0 items-center">
                <IconButton
                  aria-pressed={bench.open}
                  label={bench.open ? "Close panel" : "Open panel"}
                  onClick={toggleBench}
                  variant="ghost-muted"
                >
                  <PanelRightIcon />
                </IconButton>
              </div>
            )}
            {
              <div className="app-no-drag -me-1.5 flex shrink-0 animate-fade items-center">
                <Menu onOpenChange={setChatMenuOpen} open={chatMenuOpen}>
                  <MenuTrigger
                    render={
                      <Button
                        aria-label="More for this chat"
                        className={chatMenuOpen ? "bg-foreground/8 text-foreground" : undefined}
                        size="icon-sm"
                        variant="ghost-muted"
                      />
                    }
                  >
                    <EllipsisIcon />
                  </MenuTrigger>
                  <MenuPopup align="end" className="min-w-52" side="bottom">
                    <MenuItem onClick={chooseFolder}>
                      <FolderOpenIcon />
                      {workspacePath ? "Change folder" : "Connect a folder"}
                    </MenuItem>
                    <MenuItem onClick={() => composer.current?.chooseScannedPdf()}>Read a scanned PDF · English</MenuItem>
                    {canExport && <>
                    <MenuItem onClick={() => setSavingWorkflow(true)}>
                      <ListChecksIcon />
                      Save as workflow
                    </MenuItem>
                    <MenuItem onClick={exportActiveChat}>
                      <FileDownIcon />
                      Export as Markdown
                      <MenuShortcut>{isMac ? "⇧⌘E" : "Ctrl+Shift+E"}</MenuShortcut>
                    </MenuItem>
                    </>}
                    <MenuSeparator />
                    <div className="max-w-72 px-2 py-1.5 text-xs leading-5 text-muted-foreground" aria-live="polite">
                      {permissions === "unavailable" ? "Chat access details unavailable" : !permissions ? "Checking chat access…" : <>
                        <div>Web search {permissions.web ? "on" : "off"}</div>
                        <div className="truncate" title={permissions.folder ?? undefined}>Folder · {permissions.folder ? folderName(permissions.folder) : permissions.folderUnconfirmed ? "Reconnect to grant access" : "None linked"}</div>
                        <div>{permissions.savedCommands} saved command approvals · {permissions.sessionApprovals} session approvals</div>
                        <div>Connections · {permissions.connections.enabled ? `${permissions.connections.allowed} allowed, ${permissions.connections.ask} ask first` : "Off"}</div>
                      </>}
                    </div>
                    <MenuItem onClick={() => openSettings("computer")}><Settings2Icon />Manage computer access</MenuItem>
                  </MenuPopup>
                </Menu>
              </div>
            }
          </header>

          <OpenInWorkbenchContext value={openInWorkbench}>
          <ChatView
            composerRef={composer}
            imageAvailable={imageAvailable}
            imageReady={imageReady}
            pictureDownload={pictureDownload}
            webAccess={settings ? webSearchOn : undefined}
            visionAvailable={visionAvailable}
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
            onOpenChanges={workspacePath ? openChanges : undefined}
            onOpenModels={() => openSettings("models")}
            onRegenerate={regenerate}
            onRetryFailed={retryFailedTurn}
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
        {benchSeen && (
          <Suspense fallback={null}>
            <WorkbenchDrawer
              artifactId={bench.artifactId}
              artifacts={artifacts}
              browserFresh={bench.browserFresh}
              conversationId={activeId}
              docked={wide}
              ignoreInstructionFile={activeConversation?.ignoreInstructionFile}
              onAttach={attachFromFolder}
              onClose={() => {
                patchBench(benchKey, { open: false, dismissed: true });
                // Beside the chat the panel is not a dialog, so nothing hands focus back when it goes.
                if (wide) focusComposer();
              }}
              onConnectFolder={connectFolder}
              onDisconnectFolder={disconnectFolder}
              onIgnoreInstructionFile={(ignore) => {
                if (activeId) void data.updateConversation(activeId, { ignoreInstructionFile: ignore });
              }}
              onChangesSourceChange={(changesSource) => patchBench(benchKey, { changesSource })}
              onSelectArtifact={(artifactId) => patchBench(benchKey, { artifactId })}
              onTabChange={(tab) => patchBench(benchKey, tab === "browser" ? { tab, browserFresh: false } : { tab })}
              changesSource={bench.changesSource}
              open={bench.open}
              quietTabs={quietTabs}
              tab={bench.tab}
              folderKey={folderKey}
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
      {settingsOpen && setup && (
        <Suspense fallback={null}>
          <SettingsModal
            selectedModelId={pinnedModel?.definition.id ?? setup?.activeModelId}
            acceleration={data.acceleration}
            catalog={data.catalog}
            imageModels={imageModels}
            models={models}
            onCancelDownload={(modelId) => void data.cancelDownload(modelId)}
            onCleanupStorage={() => data.cleanupStorage()}
            onDeleteImageModel={data.deleteImageModel}
            onDeleteModel={data.deleteModel}
            onDownloadModel={(modelId) => void data.downloadModel(modelId)}
            onInstallMlx={data.installMlx}
            onInstallUpdate={installUpdate}
            onOpenChange={setSettingsOpen}
            onPauseDownloads={data.pauseDownloads}
            onRefreshCatalog={data.refreshCatalog}
            onRefreshStorage={data.refreshStorage}
            onRerunSetup={() => data.startSetup(true)}
            onResumeDownloads={data.resumeDownloads}
            onSetInferenceEngine={data.setInferenceEngine}
            onTabChange={setSettingsTab}
            onUpdateSettings={data.updateSettings}
            open={settingsOpen && Boolean(setup)}
            settings={settings}
            setup={setup}
            storage={data.storage}
            tab={settingsTab}
            update={update}
          />
        </Suspense>
      )}
      {savingWorkflow && ready && (
        <Suspense fallback={null}>
          <SaveWorkflowModal
            messages={session.messages}
            onOpenChange={setSavingWorkflow}
            onSaved={() => openSettings("workflows")}
            open={savingWorkflow}
            title={activeConversation?.title}
          />
        </Suspense>
      )}
      {ready && (
        <CommandPalette
          actions={paletteActions}
          activeId={activeId}
          conversations={conversations}
          onOpenChange={setPaletteOpen}
          onSelectConversation={selectConversation}
          open={paletteOpen}
        />
      )}
      <Toaster />
    </TooltipProvider>
  );
}
