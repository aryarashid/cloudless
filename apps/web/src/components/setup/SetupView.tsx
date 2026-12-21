import { formatBytes, type HardwareProfile, type ModelState, type SetupStatus } from "@cloudless/shared";
import { CheckIcon, DownloadIcon, LockIcon, RotateCwIcon, SlidersHorizontalIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { CloudlessMark, RoleGlyph } from "~/components/brand/CloudlessMark";
import { Button } from "~/components/ui/button";
import { ProgressBar } from "~/components/ui/progress";
import { Spinner } from "~/components/ui/spinner";
import {
  activeDownload,
  downloadDetail,
  downloadFraction,
  isInProgress,
  isInstalled,
  modelLabel,
  modelRole,
  modelSizeLabel,
  modelTagline,
  percentLabel,
  recommendedModels,
  ROLE_BLURB,
  ROLE_LABEL,
  ROLE_ORDER,
  warmingModel,
} from "~/lib/models";
import { cn } from "~/lib/utils";

/** The strip along the top that moves the window. Shown on screens with no titlebar of their own. */
export function WindowDragStrip() {
  return <div aria-hidden="true" className="app-drag fixed inset-x-0 top-0 z-10 h-12" />;
}

function hardwareSummary(hardware: HardwareProfile | undefined): string {
  if (!hardware) return "";
  if (hardware.summary?.trim()) return hardware.summary.trim();
  const memory = hardware.totalMemoryGB ? `${Math.round(hardware.totalMemoryGB)} GB` : "";
  return [hardware.cpuModel?.trim(), memory].filter(Boolean).join(", ");
}

function normalize(progress: number): number {
  if (!Number.isFinite(progress)) return 0;
  return Math.min(1, Math.max(0, progress > 1 ? progress / 100 : progress));
}

/** True when setup stopped quietly because every recommended model was dismissed. */
export function isAwaitingModelChoice(setup: SetupStatus): boolean {
  return (
    setup.phase === "idle" &&
    !setup.readyForChat &&
    !setup.error &&
    setup.headline === "Download a model to start"
  );
}

/** Turns a failure into something a person can act on, whatever the server reported. */
export function friendlySetupError(error: string, detail = ""): {
  title: string;
  body: string;
  actionLabel: string;
  suggestSettings: boolean;
} {
  const combined = `${error} ${detail}`.trim();
  // A cancel from the model list deletes the partial file, so there is nothing to pick up again.
  if (/download was stopped/i.test(combined)) {
    return {
      title: "Download stopped",
      body: "The download was stopped before it finished. Choose Start again to download it from the beginning, or pick a different model in Settings.",
      actionLabel: "Start again",
      suggestSettings: true,
    };
  }
  if (/download was paused|download paused|cancelled/i.test(combined)) {
    return {
      title: "Download paused",
      body: "The download was paused. Choose Resume download to pick up where it left off.",
      actionLabel: "Resume download",
      suggestSettings: false,
    };
  }
  if (/no model fits|not enough memory|enough memory for a supported model/i.test(combined)) {
    return {
      title: "Not enough memory for built-in models",
      body: "This computer doesn't have enough memory for the built-in models. Open Settings to check this computer or add a smaller model.",
      actionLabel: "Try again",
      suggestSettings: true,
    };
  }
  if (/storage limit/i.test(combined)) {
    return {
      title: "Storage limit reached",
      body: "Your storage limit doesn't leave enough room to finish. Raise the limit in Settings, then try again.",
      actionLabel: "Try again",
      suggestSettings: true,
    };
  }
  if (/network|internet|offline|enotfound|econn|etimedout|timed out|fetch failed|dns|socket/i.test(combined)) {
    return {
      title: "Setup needs another try",
      body: "Cloudless couldn't reach the internet to finish downloading. Check your connection, then try again.",
      actionLabel: "Try again",
      suggestSettings: false,
    };
  }
  // "kept free for your system" and "free up some disk space" are the storage manager's own words when the disk is short.
  if (/enospc|no space|disk (is )?full|not enough (disk|space|storage)|kept free for your system|free up (some )?disk space/i.test(combined)) {
    return {
      title: "Setup needs another try",
      body: "There isn't enough free space on this computer to finish. Free up some storage, then try again.",
      actionLabel: "Try again",
      suggestSettings: true,
    };
  }
  if (/integrity|sha-?256|checksum|incomplete|valid model/i.test(combined)) {
    return {
      title: "Setup needs another try",
      body: "The download was incomplete. Choose Try again to download it cleanly.",
      actionLabel: "Try again",
      suggestSettings: false,
    };
  }
  if (/eacces|eperm|permission/i.test(combined)) {
    return {
      title: "Setup needs another try",
      body: "Cloudless wasn't allowed to save its files. Try again, or restart Cloudless if it keeps happening.",
      actionLabel: "Try again",
      suggestSettings: false,
    };
  }
  if (/couldn't start|model file missing/i.test(combined)) {
    return {
      title: "Setup needs another try",
      body: "The model couldn't start. Try again, or restart Cloudless if it keeps happening.",
      actionLabel: "Try again",
      suggestSettings: false,
    };
  }
  return {
    title: "Setup needs another try",
    body: "Something interrupted setup. Trying again usually fixes it, and it picks up where it left off.",
    actionLabel: "Try again",
    suggestSettings: false,
  };
}

interface Stage {
  headline: string;
  detail: string;
  /** From 0 to 1, or null while there is nothing to measure yet. */
  progress: number | null;
}

function describeStage(setup: SetupStatus, trio: ModelState[]): Stage {
  const first = trio.find((model) => !isInstalled(model)) ?? trio[0];
  const downloading = activeDownload(trio);
  const firstName = first ? modelLabel(first) : ROLE_LABEL.fast;

  switch (setup.phase) {
    case "idle":
    case "detecting":
      return {
        headline: "Getting to know your computer",
        detail: "Choosing the models that will run best here.",
        progress: null,
      };
    case "preparing_runtime": {
      const progress = setup.runtimeProgress > 0 ? normalize(setup.runtimeProgress) : null;
      return {
        headline: "Getting a few things ready",
        detail: progress !== null ? `${percentLabel(progress)} · This only happens once.` : "This only happens once.",
        progress,
      };
    }
    case "downloading_first": {
      const current = downloading ?? first;
      return {
        headline: `Preparing ${current ? modelLabel(current) : firstName} for your first chat`,
        detail: current ? [downloadDetail(current), current.etaSeconds == null && current.status === "downloading" ? "Estimating time left…" : ""].filter(Boolean).join(" · ") : "",
        progress: current ? downloadFraction(current) : null,
      };
    }
    case "warming_up": {
      const warming = warmingModel(trio, setup.loadingModelId);
      return {
        headline: `Almost there. Warming up ${warming ? modelLabel(warming) : firstName}`,
        detail: "Your first chat opens in a moment.",
        progress: 1,
      };
    }
    case "ready":
      return { headline: "All set", detail: "Opening Cloudless.", progress: 1 };
    default:
      return {
        headline: setup.headline || "Setting things up",
        detail: setup.detail || "",
        progress: downloading ? downloadFraction(downloading) : null,
      };
  }
}

function ModelRow({ model, isNext, idle, optional }: { model: ModelState; isNext: boolean; idle: boolean; optional: boolean }) {
  const role = modelRole(model);
  const installed = isInstalled(model);
  const active = model.status === "downloading" || model.status === "verifying";
  const label = modelLabel(model);
  const shortName = model.definition.shortName?.trim() || model.definition.displayName?.trim() || "";
  const showShortName = Boolean(model.recommended && shortName && shortName !== label);
  const size = (model.totalBytes || model.definition.sizeBytes) > 0 ? modelSizeLabel(model) : "";

  let status: ReactNode;
  if (installed) {
    status = (
      <span className="flex items-center gap-1 text-success-foreground">
        <CheckIcon aria-hidden="true" className="size-3.5" strokeWidth={2.5} />
        Ready
      </span>
    );
  } else if (active) {
    status = (
      <span className="font-medium text-foreground tabular-nums">
        {model.status === "verifying" ? "Finishing" : percentLabel(downloadFraction(model))}
      </span>
    );
  } else if (model.status === "error") {
    status = <span className="text-destructive-foreground">Paused</span>;
  } else if (idle) {
    status = size ? <span className="tabular-nums">{size}</span> : null;
  } else {
    status = (
      <span className="tabular-nums">
        {size ? `${size} · ` : ""}
        {isNext || isInProgress(model) ? "Up next" : optional ? "Optional" : "Later"}
      </span>
    );
  }

  return (
    <li className="flex items-center gap-3 px-4 py-3">
      <span
        className={cn(
          "flex size-8 shrink-0 items-center justify-center rounded-full transition-colors duration-200",
          installed || active ? "bg-primary-soft text-primary" : "bg-foreground/5 text-muted-foreground",
        )}
      >
        <RoleGlyph role={role} />
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex flex-wrap items-baseline gap-x-1.5">
          <span className="font-medium text-foreground text-sm leading-5">{label}</span>
          {showShortName && <span className="truncate text-secondary-label text-xs">{shortName}</span>}
        </span>
        <span className="block truncate text-muted-foreground text-xs leading-4.5">
          {modelTagline(model)}
        </span>
      </span>
      <span className="shrink-0 text-muted-foreground text-xs">{status}</span>
    </li>
  );
}

/** Placeholder rows shown before the server has chosen the models for this computer. */
function PendingRows() {
  return (
    <>
      {ROLE_ORDER.map((role) => (
        <li className="flex items-center gap-3 px-4 py-3" key={role}>
          <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-foreground/5 text-muted-foreground">
            <RoleGlyph role={role} />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block font-medium text-foreground text-sm leading-5">{ROLE_LABEL[role]}</span>
            <span className="block truncate text-muted-foreground text-xs leading-4.5">
              {ROLE_BLURB[role]}
            </span>
          </span>
        </li>
      ))}
    </>
  );
}

export function SetupView({
  setup,
  models,
  onRetry,
  onOpenModels,
  onBackgroundDownloads,
  dismissedModelIds = [],
}: {
  setup: SetupStatus;
  models: ModelState[];
  onRetry: () => Promise<void> | void;
  onOpenModels?: () => void;
  onBackgroundDownloads?: (enabled: boolean) => Promise<void>;
  dismissedModelIds?: readonly string[];
}) {
  const [retrying, setRetrying] = useState(false);
  const [changingDownloads, setChangingDownloads] = useState(false);
  const trio = recommendedModels(models, setup);
  const summary = hardwareSummary(setup.hardware);
  const failed = setup.phase === "error" || Boolean(setup.error);
  const awaitingChoice = !failed && isAwaitingModelChoice(setup);
  const manualDownload = failed || awaitingChoice ? activeDownload(models) : undefined;
  const failure = failed && !manualDownload ? friendlySetupError(setup.error ?? "", setup.detail ?? "") : null;
  const stage = manualDownload
    ? {
        headline:
          manualDownload.status === "verifying"
            ? `Finishing ${modelLabel(manualDownload)}`
            : manualDownload.status === "queued"
              ? `Getting ${modelLabel(manualDownload)} ready`
              : `Getting ${modelLabel(manualDownload)} ready so you can start chatting`,
        detail:
          manualDownload.status === "verifying"
            ? "Finishing up"
            : manualDownload.status === "queued"
              ? "Up next"
              : downloadDetail(manualDownload),
        progress: manualDownload.status === "queued" ? null : downloadFraction(manualDownload),
      }
    : describeStage(setup, trio);
  const remaining = (setup.recommendedModelIds ?? []).flatMap((id) => trio.filter((model) => model.definition.id === id && !isInstalled(model)));
  const nextModel = (setup.phase === "downloading_first" ? activeDownload(trio) : undefined)
    ?? remaining.find((model) => !dismissedModelIds.includes(model.definition.id))
    ?? remaining[0] ?? trio.find((model) => !isInstalled(model));
  const nextId = nextModel?.definition.id;
  const needsFirstModel = !trio.some(isInstalled);
  const additional = trio.filter((model) => model.definition.id !== nextId && !isInstalled(model) && !dismissedModelIds.includes(model.definition.id));
  const bytesRemaining = additional.reduce((sum, model) => sum + Math.max(0, (model.totalBytes || model.definition.sizeBytes) - model.downloadedBytes), 0);
  // While a model downloads, the model list is the only way to stop it or pick a smaller one.
  // Settings shortcuts and menu items are off until chat is ready, so the button must be here.
  const showManageModels = Boolean(onOpenModels) && (Boolean(manualDownload) || setup.phase === "downloading_first");

  const retry = async () => {
    setRetrying(true);
    try {
      await onRetry();
    } finally {
      setRetrying(false);
    }
  };

  return (
    <main className="relative flex h-full flex-col items-center justify-center-safe overflow-y-auto bg-background px-6 py-16">
      <div aria-hidden="true" className="horizon-glow" />
      <WindowDragStrip />

      <div className="relative flex w-full max-w-[26rem] animate-rise flex-col items-center">
        <CloudlessMark className="rounded-[15px] shadow-elevated" size={64} title="Cloudless" />

        <h1 className="mt-6 text-balance text-center font-semibold text-[1.75rem] text-foreground leading-[1.15] tracking-[-0.025em]">
          Clear sky ahead.
        </h1>
        <p className="mt-2 text-center text-muted-foreground text-sm">
          {awaitingChoice && !manualDownload
            ? "Choose a model to start chatting on this computer."
            : "One model is enough to start. Add others any time in Settings."}
        </p>

        <p className="surface-raised mt-4 inline-block max-w-full rounded-2xl px-3 py-1.5 text-center text-muted-foreground text-xs leading-snug">
          {summary ? (
            <>
              Tailored for your <span className="font-medium text-foreground">{summary}</span>
              {setup.hardware?.freeDiskGB > 0 && <span className="block">Free disk space: {Math.floor(setup.hardware.freeDiskGB)} GB</span>}
            </>
          ) : (
            "Getting to know your computer"
          )}
        </p>

        <section
          aria-label="Models being prepared"
          className="mt-7 w-full overflow-hidden rounded-[1.25rem] border bg-card shadow-surface"
        >
          <ul className="divide-y">
            {trio.length > 0 ? (
              trio.map((model) => (
                <ModelRow
                  idle={awaitingChoice && !manualDownload}
                  isNext={needsFirstModel && model.definition.id === nextId}
                  optional={!setup.additionalModelsRequested || dismissedModelIds.includes(model.definition.id)}
                  key={model.definition.id}
                  model={model}
                />
              ))
            ) : (
              <PendingRows />
            )}
          </ul>

          <div className="border-t bg-muted/60 px-4 py-4">
            {failure ? (
              <div aria-live="assertive" role="alert">
                <p className="font-medium text-foreground text-sm">{failure.title}</p>
                <p className="mt-1 text-pretty text-muted-foreground text-sm leading-relaxed">
                  {failure.body}
                </p>
                <div className="mt-4 flex flex-col gap-2">
                  <Button
                    className="w-full"
                    disabled={retrying}
                    onClick={() => void retry()}
                    size="lg"
                  >
                    {retrying ? <Spinner /> : <RotateCwIcon />}
                    {failure.actionLabel}
                  </Button>
                  {onOpenModels && (
                    <Button
                      className="w-full"
                      onClick={onOpenModels}
                      size="lg"
                      variant={failure.suggestSettings ? "outline" : "ghost"}
                    >
                      <SlidersHorizontalIcon />
                      Open Settings
                    </Button>
                  )}
                </div>
              </div>
            ) : awaitingChoice && !manualDownload ? (
              <div>
                <p aria-live="polite" className="font-medium text-foreground text-sm">
                  Download a model to start
                </p>
                <p className="mt-1 text-pretty text-muted-foreground text-sm leading-relaxed">
                  {nextModel ? `${modelLabel(nextModel)} needs ${modelSizeLabel(nextModel)} on this computer. Chat opens when it is ready.` : "Choose a chat model for this computer."}
                </p>
                <div className="mt-4 flex flex-col gap-2">
                  <Button
                    className="w-full"
                    disabled={retrying}
                    onClick={() => void retry()}
                    size="lg"
                  >
                    {retrying ? <Spinner /> : <DownloadIcon />}
                    Download starter model
                  </Button>
                  {onOpenModels && (
                    <Button
                      className="w-full"
                      onClick={onOpenModels}
                      size="lg"
                      variant="outline"
                    >
                      <SlidersHorizontalIcon />
                      Choose in Settings
                    </Button>
                  )}
                </div>
              </div>
            ) : (
              <div>
                {/* Only the stage is read aloud. The numbers under it change many times a second. */}
                <p aria-live="polite" className="text-pretty font-medium text-foreground text-sm leading-snug">
                  {stage.headline}
                </p>
                <div className="mt-3 flex items-center gap-2.5">
                  {stage.progress === null ? (
                    <>
                      <Spinner size="sm" tone="muted" />
                      <span className="text-muted-foreground text-xs">{stage.detail}</span>
                    </>
                  ) : (
                    <ProgressBar label={stage.headline} value={stage.progress} />
                  )}
                </div>
                {stage.progress !== null && (
                  <p className="mt-2 min-h-4 text-muted-foreground text-xs tabular-nums">
                    {stage.detail}
                  </p>
                )}
                {showManageModels && onOpenModels && (
                  <div className="mt-4">
                    {setup.phase === "downloading_first" && additional.length > 0 && onBackgroundDownloads && (
                      <label className="mb-3 flex items-start gap-2 text-xs leading-5 text-muted-foreground">
                        <input className="mt-1 accent-primary" type="checkbox" checked={setup.additionalModelsRequested === true && !setup.backgroundDownloadsPaused} disabled={changingDownloads}
                          onChange={(event) => {
                            setChangingDownloads(true);
                            void onBackgroundDownloads(event.target.checked).finally(() => setChangingDownloads(false));
                          }} />
                        Download {additional.length} more {additional.length === 1 ? "model" : "models"} after chat opens ({formatBytes(bytesRemaining)} remaining)
                      </label>
                    )}
                    <Button
                      className="w-full"
                      onClick={onOpenModels}
                      size="lg"
                      variant="outline"
                    >
                      <SlidersHorizontalIcon />
                      Manage models
                    </Button>
                  </div>
                )}
              </div>
            )}
          </div>
        </section>

        <p className="mt-6 flex items-center gap-1.5 text-secondary-label text-xs">
          <LockIcon aria-hidden="true" className="size-3" />
          Models run locally on this computer. Optional web search can be turned off in Settings.
        </p>
      </div>
    </main>
  );
}
