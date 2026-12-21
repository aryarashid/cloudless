import { EventEmitter } from "node:events";
import type { HardwareProfile, ModelState, SetupStatus } from "@cloudless/shared";
import { formatBytes, formatEta } from "@cloudless/shared";
import type { ILlamaRuntime, IModelManager, ISetupOrchestrator } from "../engineTypes.js";
import { contextWindowFor } from "../hardware/profiler.js";

type DownloadOutcome = "installed" | "error" | "cancelled";

/** States where a download already owns the model: never start a second one. */
const IN_FLIGHT = new Set<ModelState["status"]>(["queued", "downloading", "verifying"]);

const READY_DETAIL = "Everything runs privately on this computer.";
const PAUSED_DETAIL = "Background downloads are paused. Resume them any time.";

/**
 * Zero-touch first run:
 *   1. make sure llama-server exists (download it if needed)
 *   2. if no model is installed, download the Fast model first
 *   3. load it and open chat
 *   4. download the remaining recommendations only by request
 *
 * Models the user cancelled or removed (`getDismissedModelIds`) are never
 * downloaded again by setup, on this launch or any later one. Setup only
 * downloads in the foreground when nothing at all is installed.
 *
 * Emits `setup_update` with a fresh SetupStatus whenever anything changes.
 */
export class SetupOrchestrator extends EventEmitter implements ISetupOrchestrator {
  private status: SetupStatus;
  private running: Promise<void> | null = null;
  private completedOnce = false;
  private foregroundModelId: string | null = null;
  private backgroundModelId: string | null = null;
  private backgroundPass: Promise<void> | null = null;
  private backgroundPaused = false;
  /** Bumped on every pause, so a pass can tell its own pause from a user's cancel. */
  private pauseGeneration = 0;
  /** onAutoSetupComplete fires once per force-run, not on every pass. */
  private completionNotified = false;

  constructor(
    private readonly hardware: HardwareProfile,
    private readonly modelManager: IModelManager,
    private readonly runtime: ILlamaRuntime,
    private readonly onAutoSetupComplete?: () => void,
    /** Read fresh on every decision, so a cancel mid-setup is honored at once. */
    private readonly getDismissedModelIds?: () => ReadonlySet<string>,
    /**
     * The API server's model queue. Warm-up waits its turn there, so it can never unload a model
     * a chat or image job is using.
     */
    private readonly runExclusive: <T>(run: () => Promise<T>) => Promise<T> = (run) => run(),
    private readonly optionalDownloads?: { requested: boolean; save(requested: boolean): void },
  ) {
    super();
    const info = runtime.getRuntimeInfo();
    this.status = {
      phase: "idle",
      runtimeReady: info.ready,
      runtimeSource: info.source,
      runtimePath: info.path,
      runtimeProgress: info.progress,
      hardware,
      recommendedModelIds: [],
      readyForChat: false,
      backgroundDownloadsActive: false,
      backgroundDownloadsPaused: false,
      additionalModelsRequested: optionalDownloads?.requested === true,
      activeModelId: runtime.getActiveModelId(),
      loadingModelId: runtime.getLoadingModelId(),
      headline: "Getting things ready",
      detail: "",
      error: null,
    };

    runtime.on("active_model_changed", (event: { activeModelId: string | null; loadingModelId: string | null }) => {
      this.modelManager.markActive(event.activeModelId, event.loadingModelId);
      this.update({ activeModelId: event.activeModelId, loadingModelId: event.loadingModelId });
    });
    runtime.on("runtime_update", () => this.syncRuntime());
    modelManager.on("model_update", (model: ModelState) => this.onModelUpdate(model));
    modelManager.on("models_update", (models: ModelState[]) => this.onModelsUpdate(models));
  }

  getStatus(): SetupStatus {
    return { ...this.status, recommendedModelIds: [...this.status.recommendedModelIds] };
  }

  async refresh(): Promise<SetupStatus> {
    await this.runtime.detectRuntime().catch(() => undefined);
    this.syncRuntime();
    this.update({
      recommendedModelIds: this.modelManager.getRecommendedModels().map((m) => m.definition.id),
      activeModelId: this.runtime.getActiveModelId(),
      loadingModelId: this.runtime.getLoadingModelId(),
    });
    return this.getStatus();
  }

  startAutoSetup(options: { force?: boolean } = {}): Promise<void> {
    if (this.running) return this.running;
    if (this.completedOnce && !options.force && this.getStatus().readyForChat && this.status.phase !== "error") {
      return Promise.resolve();
    }
    if (options.force) this.completionNotified = false;
    this.running = this.run().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  /**
   * Pauses the background trio downloads. The in-flight one keeps its `.part`
   * file, and no further queued model starts until resumeBackgroundDownloads().
   * The first-model download during setup is not affected.
   */
  pauseBackgroundDownloads(): void {
    if (this.status.phase === "downloading_first") {
      // Deselecting optional models during setup is not a global download pause.
      this.optionalDownloads?.save(false);
      this.update({ additionalModelsRequested: false });
      return;
    }
    if (!this.backgroundPaused) {
      this.backgroundPaused = true;
      this.pauseGeneration += 1;
    }
    const inFlight = this.backgroundModelId;
    if (inFlight) this.modelManager.pauseDownload?.(inFlight);
    this.update({
      backgroundDownloadsPaused: true,
      backgroundDownloadsActive: false,
      ...(this.status.phase === "ready" ? { detail: PAUSED_DETAIL } : {}),
    });
  }

  /** Resumes the remaining recommended models, continuing any `.part` from its last byte. */
  resumeBackgroundDownloads(): void {
    this.optionalDownloads?.save(true);
    this.completionNotified = false;
    const wasPaused = this.backgroundPaused;
    this.backgroundPaused = false;
    this.update({ backgroundDownloadsPaused: false, additionalModelsRequested: true });
    if (this.status.phase === "ready" && this.status.detail === PAUSED_DETAIL) {
      this.update({ detail: READY_DETAIL });
    }
    // Before chat is ready, run() starts the pass itself once it gets there.
    // Without a prior pause (say after a relaunch) this still picks up any
    // unfinished recommended models; the pass is single-flight.
    if (this.status.phase === "ready" && (wasPaused || this.completedOnce || !this.running)) {
      void this.startBackgroundPass();
    }
  }

  /* --------------------------------------------------------------------- */

  private async run(): Promise<void> {
    this.update({ phase: "detecting", readyForChat: this.getStatus().readyForChat, error: null, headline: "Getting things ready", detail: "Checking your computer" });

    const recommended = this.modelManager.getRecommendedModels();
    this.update({ recommendedModelIds: recommended.map((m) => m.definition.id) });

    // 1. Runtime
    try {
      const found = await this.runtime.detectRuntime();
      if (!found.path) {
        this.update({ phase: "preparing_runtime", detail: "Setting up the AI engine" });
        await this.runtime.ensureRuntime((progress, detail) => {
          this.update({
            runtimeProgress: progress,
            detail: `${detail} (${Math.round(progress * 100)}%)`,
          });
        });
      }
      this.syncRuntime();
    } catch (error) {
      this.fail(error, "We couldn't set up the AI engine. Check your internet connection and try again.");
      return;
    }

    // 2. First model
    let installed = this.modelManager.getInstalledModels();
    const hadModelOnBoot = installed.length > 0;
    if (!hadModelOnBoot) {
      const wanted = recommended.filter((m) => !this.isDismissed(m.definition.id));
      if (recommended.length > 0 && wanted.length === 0) {
        // The user turned down every recommended model. Respect that: no
        // download, no error, just wait for them to pick one.
        this.update({
          phase: "idle",
          readyForChat: false,
          headline: "Download a model to start",
          detail: "",
          error: null,
        });
        this.completedOnce = true;
        this.notifyComplete();
        return;
      }
      const first = wanted[0];
      if (!first) {
        this.fail(new Error("No model fits this computer."), "This computer does not have enough memory for a supported model.");
        return;
      }
      this.foregroundModelId = first.definition.id;
      this.update({
        phase: "downloading_first",
        headline: "Downloading your first AI model",
        detail: `${first.definition.displayName}, ${formatBytes(first.definition.sizeBytes)}`,
      });
      const outcome = await this.downloadAndWait(first.definition.id, "first");
      this.foregroundModelId = null;
      installed = this.modelManager.getInstalledModels();
      if (!installed.length) {
        const model = this.modelManager.getModel(first.definition.id);
        let message = model?.error ?? "The download didn't finish.";
        if (outcome === "cancelled") {
          // Paused or cancelled from the model list. Try again resumes from the `.part`.
          message =
            (model?.downloadedBytes ?? 0) > 0
              ? "The download was paused. Choose Try again to pick up where it left off."
              : "The download was stopped. Choose Try again to start it.";
        }
        this.fail(new Error(message), message, outcome === "cancelled" ? "Download paused" : undefined);
        return;
      }
    }

    // 3. Open chat
    const warm = pickWarmModel(recommended, installed);
    if (hadModelOnBoot) {
      // Chat is usable right away; loading happens on the first message if needed.
      this.markReady();
      if (warm) void this.warmUp(warm).catch(() => undefined);
    } else if (warm) {
      this.update({
        phase: "warming_up",
        headline: "Almost there",
        detail: `Waking up ${warm.definition.shortName}`,
      });
      try {
        await this.warmUp(warm);
      } catch (error) {
        this.fail(error, "The AI model couldn't start. Try again, or restart Cloudless.");
        return;
      }
      this.markReady();
    }

    // Nothing left to fetch (all installed or dismissed): setup is complete
    // now, so a refresh or relaunch never runs it again.
    if (this.pendingRecommended().length === 0) this.notifyComplete();

    // A normal install stops here. The remaining models stay available in Settings.
    if (this.status.additionalModelsRequested) await this.startBackgroundPass();

    this.completedOnce = true;
    // A paused pass is not "complete": the pause lasts this session only, so
    // the next launch picks the remaining downloads up again, as it does after
    // quitting mid-download.
    if (!this.backgroundPaused) this.notifyComplete();
  }

  private isDismissed(modelId: string): boolean {
    try {
      return this.getDismissedModelIds?.().has(modelId) === true;
    } catch {
      return false;
    }
  }

  /** Recommended models still to download: not installed and not dismissed. */
  private pendingRecommended(): ModelState[] {
    return this.modelManager
      .getRecommendedModels()
      .filter((m) => m.status !== "installed" && !this.isDismissed(m.definition.id));
  }

  private notifyComplete(): void {
    if (this.completionNotified) return;
    this.completionNotified = true;
    if (this.status.additionalModelsRequested) this.update({ additionalModelsRequested: false });
    try {
      this.onAutoSetupComplete?.();
    } catch {
      // the callback's own problem
    }
  }

  private startBackgroundPass(): Promise<void> {
    if (this.backgroundPass) return this.backgroundPass;
    if (this.backgroundPaused) return Promise.resolve();
    this.backgroundPass = this.runBackgroundPass().finally(() => {
      this.backgroundPass = null;
    });
    return this.backgroundPass;
  }

  private async runBackgroundPass(): Promise<void> {
    // Models the user cancelled, or that failed, are left alone for this pass
    // so the loop always ends. A force retry gives them another go.
    const skipped = new Set<string>();
    try {
      for (;;) {
        if (this.backgroundPaused) break;
        const next = this.pendingRecommended().find((m) => !skipped.has(m.definition.id));
        if (!next) break;
        const id = next.definition.id;
        this.backgroundModelId = id;
        this.update({ backgroundDownloadsActive: true, detail: backgroundDetail(next) });
        const generation = this.pauseGeneration;
        // These downloads never remove a model to fit. Removing one recommended model for the
        // next would only have this pass fetch it again, without end.
        const outcome = await this.downloadAndWait(id, "background");
        if (outcome === "installed") continue;
        // Stopped by our own pause (possibly already resumed): the loop top decides.
        if (outcome === "cancelled" && generation !== this.pauseGeneration) continue;
        skipped.add(id);
      }
      // A pass resumed after setup finished completes setup when it runs dry.
      if (!this.backgroundPaused && this.completedOnce) this.notifyComplete();
    } finally {
      this.backgroundModelId = null;
      this.update({
        backgroundDownloadsActive: false,
        ...(this.status.phase === "ready"
          ? { detail: this.backgroundPaused ? PAUSED_DETAIL : READY_DETAIL }
          : {}),
      });
    }
  }

  private async warmUp(model: ModelState): Promise<void> {
    if (!model.localPath) throw new Error("Model file missing");
    const localPath = model.localPath;
    await this.runExclusive(async () => {
      // Something else already loaded (or is loading) a model; warming another would unload it.
      if (this.runtime.getActiveModelId() || this.runtime.getLoadingModelId()) return;
      await this.runtime.ensureModelLoaded(model.definition.id, localPath, contextWindowFor(model.definition, this.hardware));
    });
  }

  private markReady(): void {
    this.update({
      phase: "ready",
      readyForChat: true,
      headline: "Ready",
      detail: READY_DETAIL,
      error: null,
    });
  }

  private fail(error: unknown, friendly: string, headline = "Something went wrong"): void {
    const raw = error instanceof Error ? error.message : String(error);
    this.update({
      phase: "error",
      headline,
      detail: friendly,
      error: raw || friendly,
      backgroundDownloadsActive: false,
    });
  }

  /** First setup needs any installed model. Background downloads must wait for their own file. */
  private downloadAndWait(modelId: string, mode: "first" | "background"): Promise<DownloadOutcome> {
    return new Promise<DownloadOutcome>((resolve) => {
      let started = false;
      const settle = (outcome: DownloadOutcome) => {
        this.modelManager.off("model_update", listener);
        this.modelManager.off("models_update", onCatalog);
        resolve(outcome);
      };
      // Manage models can import a local file while the starter is waiting for Wi-Fi.
      // Catalog refreshes announce these installs in bulk rather than individually.
      const onCatalog = (models: ModelState[]) => {
        if (models.some((model) => model.status === "installed")) settle("installed");
      };
      const listener = (model: ModelState) => {
        if (model.status === "installed" && (mode === "first" || model.definition.id === modelId)) {
          settle("installed");
          return;
        }
        if (model.definition.id !== modelId) return;
        if (model.status === "error") settle("error");
        else if (model.status === "not_installed" && started) settle("cancelled");
      };
      this.modelManager.on("model_update", listener);
      if (mode === "first") this.modelManager.on("models_update", onCatalog);
      const current = this.modelManager.getModel(modelId);
      if (current?.status === "installed") {
        settle("installed");
        return;
      }
      if (current && IN_FLIGHT.has(current.status)) {
        // Someone (the user, or an earlier pass) is already downloading it.
        // Follow that download instead of starting another; calling
        // startDownload while a cancel winds down would also undo the cancel.
        started = true;
        return;
      }
      this.modelManager
        .startDownload(modelId, { makeRoom: mode === "first" })
        .then((state) => {
          started = true;
          // It may have finished (or already been installed) before we listened.
          const now = this.modelManager.getModel(modelId) ?? state;
          if (now.status === "installed") settle("installed");
          else if (now.status === "error") settle("error");
          else if (now.status === "not_installed") settle("cancelled");
        })
        .catch(() => settle("error"));
    });
  }

  private onModelUpdate(model: ModelState): void {
    if (!this.running && !this.status.readyForChat && this.status.runtimeReady && model.status === "installed") {
      this.markReady();
      return;
    }
    const id = model.definition.id;
    if (id === this.foregroundModelId && model.status === "downloading") {
      const parts = [
        model.definition.displayName,
        `${formatBytes(model.downloadedBytes)} of ${formatBytes(model.totalBytes)}`,
      ];
      const eta = formatEta(model.etaSeconds);
      if (eta) parts.push(eta);
      this.update({ detail: parts.join(", ") });
    } else if (id === this.backgroundModelId && this.status.backgroundDownloadsActive) {
      this.update({ detail: backgroundDetail(model) });
    }
  }

  private onModelsUpdate(models: ModelState[]): void {
    if (!this.running && !this.status.readyForChat && this.status.runtimeReady) {
      if (models.some((model) => model.status === "installed")) this.markReady();
    }
  }

  private syncRuntime(): void {
    const info = this.runtime.getRuntimeInfo();
    this.update({
      runtimeReady: info.ready,
      runtimeSource: info.source,
      runtimePath: info.path,
      runtimeProgress: info.progress,
    });
  }

  private update(patch: Partial<SetupStatus>): void {
    let changed = false;
    for (const [key, value] of Object.entries(patch) as Array<[keyof SetupStatus, unknown]>) {
      const current = this.status[key];
      const same = Array.isArray(value)
        ? Array.isArray(current) && current.join("\u0000") === value.join("\u0000")
        : current === value;
      if (!same) {
        (this.status as unknown as Record<string, unknown>)[key] = value;
        changed = true;
      }
    }
    if (changed) this.emit("setup_update", this.getStatus());
  }
}

function pickWarmModel(recommended: ModelState[], installed: ModelState[]): ModelState | undefined {
  const installedIds = new Set(installed.map((m) => m.definition.id));
  const fromTrio = recommended.find((m) => installedIds.has(m.definition.id));
  const pickId = fromTrio?.definition.id ?? installed[0]?.definition.id;
  return installed.find((m) => m.definition.id === pickId);
}

function backgroundDetail(model: ModelState): string {
  const role = model.recommendedRole
    ? `${model.recommendedRole[0]!.toUpperCase()}${model.recommendedRole.slice(1)}`
    : model.definition.roleLabel;
  const pct = Math.round(model.progress * 100);
  return `Adding the ${role} model (${model.definition.shortName}) in the background (${pct}%)`;
}
