import type {
  AccelerationInfo,
  AppSettings,
  CatalogRefreshResult,
  CatalogStatus,
  Conversation,
  EnginePreference,
  ImageModelState,
  ModelState,
  ServerEvent,
  SetupStatus,
  StorageCleanupResult,
  StorageSummary,
} from "@cloudless/shared";
import { useCallback, useEffect, useRef, useState } from "react";

import { api, readVisionAvailable, subscribeToEvents } from "./api";
import { reconcileActiveServerRuns, setConversationRunActive } from "./chatStore";
import { showError } from "./toast";
import { errorMessage } from "./utils";

/** "connecting" until the first data arrives, "reconnecting" when a working link drops. */
export type ConnectionState = "connecting" | "online" | "reconnecting";

const SEARCH_DEBOUNCE_MS = 160;
const RETRY_MS = 1000;

function mergeModel(models: ModelState[], model: ModelState): ModelState[] {
  const index = models.findIndex((entry) => entry.definition.id === model.definition.id);
  if (index === -1) return [...models, model];
  const next = [...models];
  next[index] = model;
  return next;
}

/** Adds or replaces a conversation, keeping the list newest first. */
function upsert(conversations: Conversation[], conversation: Conversation): Conversation[] {
  const rest = conversations.filter((entry) => entry.id !== conversation.id);
  return [conversation, ...rest].sort((a, b) => b.updatedAt - a.updatedAt);
}

/**
 * Everything the app knows about the server: setup, models, settings and the conversation list.
 * Stays live through `/api/events` and refetches whenever that link is re-established.
 */
export function useCloudless() {
  const [connection, setConnection] = useState<ConnectionState>("connecting");
  const [setup, setSetup] = useState<SetupStatus | null>(null);
  const [models, setModels] = useState<ModelState[]>([]);
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [imageModels, setImageModels] = useState<ImageModelState[]>([]);
  const [storage, setStorage] = useState<StorageSummary | null>(null);
  const [acceleration, setAcceleration] = useState<AccelerationInfo | null>(null);
  const [catalog, setCatalog] = useState<CatalogStatus | null>(null);
  const [search, setSearch] = useState("");
  const storageRevision = useRef(0);
  // Live engine events win over HTTP snapshots that were already on their way when they arrived.
  const accelerationRevision = useRef(0);

  const searchRef = useRef(search);
  searchRef.current = search;
  /** Every conversation seen so far, so a title survives being filtered out by search. */
  const known = useRef(new Map<string, Conversation>());

  const remember = useCallback((list: Conversation[]) => {
    for (const conversation of list) known.current.set(conversation.id, conversation);
  }, []);

  const patchConversation = useCallback((conversationId: string, patch: Partial<Conversation>) => {
    const cached = known.current.get(conversationId);
    if (cached) known.current.set(conversationId, { ...cached, ...patch });
    setConversations((current) =>
      current.map((entry) => (entry.id === conversationId ? { ...entry, ...patch } : entry)),
    );
  }, []);

  const refreshConversations = useCallback(async () => {
    const query = searchRef.current;
    try {
      const list = await api.listConversations(query);
      remember(list);
      // A slower response for an older search must not replace a newer one.
      if (searchRef.current === query) setConversations(list);
    } catch {
      // The list stays as it was. The next refresh or reconnect brings it up to date.
    }
  }, [remember]);

  useEffect(() => {
    let cancelled = false;
    let retryTimer: number | undefined;

    let generation = 0;
    const refresh = async () => {
      const attempt = ++generation;
      const query = searchRef.current;
      const accelerationAtStart = accelerationRevision.current;
      window.clearTimeout(retryTimer);
      try {
        const [nextSettings, list, system] = await Promise.all([
          api.getSettings(),
          api.listConversations(query),
          api.getSystem().catch(() => null),
        ]);
        if (cancelled || attempt !== generation) return;
        remember(list);
        setSettings(nextSettings);
        if (system?.acceleration && accelerationRevision.current === accelerationAtStart) {
          setAcceleration(system.acceleration);
        }
        if (searchRef.current === query) setConversations(list);
        setConnection("online");
      } catch {
        if (cancelled || attempt !== generation) return;
        retryTimer = window.setTimeout(() => void refresh(), RETRY_MS);
      }
    };

    const onEvent = (event: ServerEvent) => {
      switch (event.type) {
        case "setup_update":
          setSetup(event.status);
          break;
        case "models_update":
          setModels(event.models);
          break;
        case "model_update":
          setModels((current) => mergeModel(current, event.model));
          break;
        case "image_models_update":
          if (Array.isArray(event.models)) setImageModels(event.models);
          break;
        case "storage_update":
          if (event.summary) {
            ++storageRevision.current;
            setStorage(event.summary);
          }
          break;
        case "acceleration_update":
          if (event.acceleration) {
            ++accelerationRevision.current;
            setAcceleration(event.acceleration);
          }
          break;
        case "catalog_update":
          if (event.catalog) setCatalog(event.catalog);
          break;
        case "conversation_run_state":
          if (typeof event.conversationId === "string" && event.conversationId) {
            setConversationRunActive(event.conversationId, Boolean(event.active));
          }
          break;
        case "title_updated":
          if (typeof event.conversationId === "string" && typeof event.title === "string") {
            patchConversation(event.conversationId, { title: event.title });
          }
          break;
        case "active_runs_snapshot":
          if (Array.isArray(event.activeConversationIds)) {
            reconcileActiveServerRuns(event.activeConversationIds);
          }
          break;
        default:
          break;
      }
    };

    const stop = subscribeToEvents({
      onEvent,
      onOpen: () => {
        void refresh();
      },
      onDisconnect: () => {
        ++generation;
        window.clearTimeout(retryTimer);
        setConnection((current) => (current === "online" ? "reconnecting" : current));
      },
    });

    return () => {
      cancelled = true;
      window.clearTimeout(retryTimer);
      stop();
    };
  }, [patchConversation, remember]);

  // Search runs on the server, so it can match what was said and not only the titles.
  const firstSearch = useRef(true);
  useEffect(() => {
    if (firstSearch.current) {
      firstSearch.current = false;
      return;
    }
    const timer = window.setTimeout(() => void refreshConversations(), SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [search, refreshConversations]);

  const findConversation = useCallback(
    (conversationId: string | null): Conversation | undefined => {
      if (!conversationId) return undefined;
      return (
        conversations.find((entry) => entry.id === conversationId) ??
        known.current.get(conversationId)
      );
    },
    [conversations],
  );

  const addConversation = useCallback(
    (conversation: Conversation) => {
      remember([conversation]);
      setConversations((current) => upsert(current, conversation));
    },
    [remember],
  );

  const updateConversation = useCallback(
    async (
      conversationId: string,
      patch: { title?: string; pinned?: boolean; modelId?: string; ignoreInstructionFile?: boolean },
    ) => {
      patchConversation(conversationId, patch);
      try {
        const saved = await api.updateConversation(conversationId, patch);
        patchConversation(conversationId, saved);
      } catch (error) {
        showError(errorMessage(error, "That change couldn't be saved."));
        void refreshConversations();
      }
    },
    [patchConversation, refreshConversations],
  );

  const removeConversation = useCallback(
    async (conversationId: string): Promise<boolean> => {
      try {
        await api.deleteConversation(conversationId);
      } catch (error) {
        showError(errorMessage(error, "That conversation couldn't be deleted."));
        return false;
      }
      known.current.delete(conversationId);
      setConversations((current) => current.filter((entry) => entry.id !== conversationId));
      return true;
    },
    [],
  );

  /** Resolves to whether the change was saved. A failure is shown to the person here. */
  const updateSettings = useCallback(async (patch: Partial<AppSettings>): Promise<boolean> => {
    let previous: AppSettings | null = null;
    setSettings((current) => {
      previous = current;
      return current ? { ...current, ...patch } : current;
    });
    try {
      setSettings(await api.updateSettings(patch));
      return true;
    } catch (error) {
      setSettings((current) => previous ?? current);
      showError(errorMessage(error, "That setting couldn't be saved."));
      return false;
    }
  }, []);

  const startSetup = useCallback(async (force = false) => {
    try {
      await api.startSetup(force);
    } catch (error) {
      showError(errorMessage(error, "Setup couldn't start. Please try again."));
    }
  }, []);

  const pauseDownloads = useCallback(async () => {
    try {
      await api.pauseSetup();
    } catch (error) {
      showError(errorMessage(error, "The downloads couldn't be paused."));
    }
  }, []);

  const resumeDownloads = useCallback(async () => {
    try {
      await api.resumeSetup();
    } catch (error) {
      showError(errorMessage(error, "The downloads couldn't be resumed."));
    }
  }, []);

  const downloadModel = useCallback(async (modelId: string) => {
    try {
      await api.downloadModel(modelId);
    } catch (error) {
      showError(errorMessage(error, "That download couldn't start."));
    }
  }, []);

  const cancelDownload = useCallback(async (modelId: string) => {
    try {
      await api.cancelModelDownload(modelId);
    } catch (error) {
      showError(errorMessage(error, "That download couldn't be stopped."));
    }
  }, []);

  const deleteModel = useCallback(async (modelId: string): Promise<boolean> => {
    try {
      await api.deleteModel(modelId);
      return true;
    } catch (error) {
      showError(errorMessage(error, "That model couldn't be removed."));
      return false;
    }
  }, []);

  const deleteImageModel = useCallback(async (modelId: string): Promise<boolean> => {
    try {
      await api.deleteImageModel(modelId);
      return true;
    } catch (error) {
      showError(errorMessage(error, "That model couldn't be removed."));
      return false;
    }
  }, []);

  const refreshStorage = useCallback(async () => {
    const revision = ++storageRevision.current;
    try {
      const summary = await api.getStorage();
      if (revision === storageRevision.current && summary) setStorage(summary);
    } catch {
      // The last report stays on screen. The event stream brings the next one.
    }
  }, []);

  /** Clears caches and leftovers. Resolves with what was freed, or null when it could not run. */
  const cleanupStorage = useCallback(async (aggressive = false): Promise<StorageCleanupResult | null> => {
    const revision = ++storageRevision.current;
    try {
      const result = await api.cleanupStorage(aggressive);
      if (revision === storageRevision.current && result?.summary) setStorage(result.summary);
      return result ?? null;
    } catch (error) {
      showError(errorMessage(error, "The clean-up couldn't run. Please try again."));
      return null;
    }
  }, []);

  const activateModel = useCallback(async (modelId: string) => {
    try {
      await api.activateModel(modelId);
    } catch (error) {
      showError(errorMessage(error, "That model couldn't be started."));
    }
  }, []);

  const setInferenceEngine = useCallback(async (preference: EnginePreference) => {
    try {
      const revision = ++accelerationRevision.current;
      const result = await api.setInferenceEngine(preference);
      if (result?.acceleration && revision === accelerationRevision.current) setAcceleration(result.acceleration);
      setSettings((current) => (current ? { ...current, inferenceEngine: preference } : current));
    } catch (error) {
      showError(errorMessage(error, "Couldn't switch the AI engine. Please try again."));
    }
  }, []);

  const installMlx = useCallback(async () => {
    try {
      const revision = ++accelerationRevision.current;
      const result = await api.installMlx();
      if (result?.acceleration) {
        const { preference } = result.acceleration;
        if (revision === accelerationRevision.current) setAcceleration(result.acceleration);
        // The server saves the engine it ends up on; keep the switcher in step with it.
        setSettings((current) => (current ? { ...current, inferenceEngine: preference } : current));
      }
    } catch (error) {
      showError(errorMessage(error, "Faster replies couldn't be set up right now. Try again later."));
    }
  }, []);

  const refreshCatalog = useCallback(async (): Promise<CatalogRefreshResult | null> => {
    try {
      const result = await api.refreshCatalog();
      if (result?.status) setCatalog(result.status);
      if (Array.isArray(result?.models)) setModels(result.models);
      return result ?? null;
    } catch (error) {
      showError(errorMessage(error, "Couldn't check for new models right now. Please try again."));
      return null;
    }
  }, []);

  return {
    connection,
    setup,
    models,
    settings,
    conversations,
    imageModels,
    storage,
    acceleration,
    catalog,
    search,
    setSearch,
    findConversation,
    refreshConversations,
    addConversation,
    patchConversation,
    updateConversation,
    removeConversation,
    updateSettings,
    startSetup,
    pauseDownloads,
    resumeDownloads,
    downloadModel,
    cancelDownload,
    deleteModel,
    deleteImageModel,
    refreshStorage,
    cleanupStorage,
    activateModel,
    setInferenceEngine,
    installMlx,
    refreshCatalog,
  };
}

export type CloudlessData = ReturnType<typeof useCloudless>;

/**
 * Whether the model in use can look at pictures. False until the server says otherwise, so a
 * picture is never attached for a model that would not see it. Asked again when a different model
 * loads and when the link to the server comes back, since either can change the answer. The
 * server answers for the engine that is actually loaded, and a model can load in the middle of a
 * reply, so `revision` lets the caller ask again whenever a reply starts or ends.
 */
export function useVisionAvailable(
  activeModelId: string | null | undefined,
  online: boolean,
  revision: number | string = 0,
): boolean {
  const [available, setAvailable] = useState(false);
  useEffect(() => {
    if (!online) return;
    const controller = new AbortController();
    api
      .getSystem(controller.signal)
      .then((system) => setAvailable(readVisionAvailable(system)))
      .catch(() => {
        // Unknown is treated as no: text, code and documents still work.
        if (!controller.signal.aborted) setAvailable(false);
      });
    return () => controller.abort();
  }, [activeModelId, online, revision]);
  return available;
}
