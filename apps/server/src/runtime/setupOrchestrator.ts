import { EventEmitter } from "node:events";
import type { HardwareProfile, ModelState, SetupStatus } from "@cloudless/shared";
import { formatBytes, formatEta } from "@cloudless/shared";
import type { ILlamaRuntime, IModelManager, ISetupOrchestrator } from "../engineTypes.js";

type DownloadOutcome = "installed" | "error" | "cancelled";

const READY_DETAIL = "Everything runs privately on this computer.";

/**
 * Zero-touch first run:
 *   1. make sure llama-server exists (download it if needed)
 *   2. if no model is installed, download the Fast model first
 *   3. load it and open chat
 *   4. quietly download the rest of the recommended trio
 *
 * Emits `setup_update` with a fresh SetupStatus whenever anything changes.
 */
export class SetupOrchestrator extends EventEmitter implements ISetupOrchestrator {
  private status: SetupStatus;
  private running: Promise<void> | null = null;
  private completedOnce = false;
  private foregroundModelId: string | null = null;
  private backgroundModelId: string | null = null;

  constructor(
    private readonly hardware: HardwareProfile,
    private readonly modelManager: IModelManager,
    private readonly runtime: ILlamaRuntime,
    private readonly onAutoSetupComplete?: () => void,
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
    if (this.completedOnce && !options.force && this.status.phase !== "error") {
      return Promise.resolve();
    }
    this.running = this.run().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  /* --------------------------------------------------------------------- */

  private async run(): Promise<void> {
    this.update({ phase: "detecting", error: null, headline: "Getting things ready", detail: "Checking your computer" });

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
            detail: `${detail} · ${Math.round(progress * 100)}%`,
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
      const first = recommended[0];
      if (!first) {
        this.fail(new Error("No model fits this computer."), "No model fits the free space on this computer.");
        return;
      }
      this.foregroundModelId = first.definition.id;
      this.update({
        phase: "downloading_first",
        headline: "Downloading your first AI model",
        detail: `${first.definition.displayName} · ${formatBytes(first.definition.sizeBytes)}`,
      });
      const outcome = await this.downloadAndWait(first.definition.id);
      this.foregroundModelId = null;
      if (outcome !== "installed") {
        const message =
          this.modelManager.getModel(first.definition.id)?.error ?? "The download didn't finish.";
        this.fail(new Error(message), message);
        return;
      }
      installed = this.modelManager.getInstalledModels();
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

    // 4. The rest of the trio, quietly
    const remaining = this.modelManager
      .getRecommendedModels()
      .filter((m) => m.status !== "installed");
    if (remaining.length > 0) {
      this.update({ backgroundDownloadsActive: true });
      for (const model of remaining) {
        this.backgroundModelId = model.definition.id;
        this.update({ detail: backgroundDetail(model) });
        await this.downloadAndWait(model.definition.id);
      }
      this.backgroundModelId = null;
      this.update({ backgroundDownloadsActive: false, detail: READY_DETAIL });
    }

    this.completedOnce = true;
    try {
      this.onAutoSetupComplete?.();
    } catch {
      // the callback's own problem
    }
  }

  private async warmUp(model: ModelState): Promise<void> {
    if (!model.localPath) throw new Error("Model file missing");
    await this.runtime.ensureModelLoaded(
      model.definition.id,
      model.localPath,
      model.definition.contextLength,
    );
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

  private fail(error: unknown, friendly: string): void {
    const raw = error instanceof Error ? error.message : String(error);
    this.update({
      phase: "error",
      headline: "Something went wrong",
      detail: friendly,
      error: raw || friendly,
      backgroundDownloadsActive: false,
    });
  }

  /** Starts a download and resolves once it lands, fails or is cancelled. */
  private downloadAndWait(modelId: string): Promise<DownloadOutcome> {
    return new Promise<DownloadOutcome>((resolve) => {
      let started = false;
      const settle = (outcome: DownloadOutcome) => {
        this.modelManager.off("model_update", listener);
        resolve(outcome);
      };
      const listener = (model: ModelState) => {
        if (model.definition.id !== modelId) return;
        if (model.status === "installed") settle("installed");
        else if (model.status === "error") settle("error");
        else if (model.status === "not_installed" && started) settle("cancelled");
      };
      this.modelManager.on("model_update", listener);
      this.modelManager
        .startDownload(modelId)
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
    const id = model.definition.id;
    if (id === this.foregroundModelId && model.status === "downloading") {
      const parts = [
        model.definition.displayName,
        `${formatBytes(model.downloadedBytes)} of ${formatBytes(model.totalBytes)}`,
      ];
      const eta = formatEta(model.etaSeconds);
      if (eta) parts.push(eta);
      this.update({ detail: parts.join(" · ") });
    } else if (id === this.backgroundModelId && this.status.backgroundDownloadsActive) {
      this.update({ detail: backgroundDetail(model) });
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
  return `Adding the ${role} model (${model.definition.shortName}) in the background · ${pct}%`;
}
