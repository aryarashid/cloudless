import { Tabs } from "@base-ui/react/tabs";
import { formatBytes } from "@cloudless/shared";
import type {
  AccelerationInfo,
  AppSettings,
  CatalogRefreshResult,
  CatalogStatus,
  EnginePreference,
  ImageModelState,
  ModelLicense,
  ModelState,
  SetupStatus,
  SpeechStatus,
  StorageCleanupResult,
  StorageSummary,
  ThemePreference,
  UpdateState,
} from "@cloudless/shared";
import {
  ArchiveIcon,
  ArrowUpCircleIcon,
  BookmarkIcon,
  CheckIcon,
  ChevronRightIcon,
  CopyIcon,
  FolderOpenIcon,
  HardDriveIcon,
  ImageIcon,
  LaptopIcon,
  LayersIcon,
  MicIcon,
  type LucideIcon,
  MonitorIcon,
  MoonIcon,
  PaletteIcon,
  PauseIcon,
  PlayIcon,
  RefreshCwIcon,
  RotateCwIcon,
  SunIcon,
  WindIcon,
  WorkflowIcon,
  ZapIcon,
} from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";

import { RoleGlyph } from "~/components/brand/CloudlessMark";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "~/components/ui/alert-dialog";
import { Button } from "~/components/ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "~/components/ui/collapsible";
import { Dialog, DialogDescription, DialogPopup, DialogTitle } from "~/components/ui/dialog";
import { ProgressBar } from "~/components/ui/progress";
import { Segmented } from "~/components/ui/segmented";
import { Spinner } from "~/components/ui/spinner";
import { Switch } from "~/components/ui/switch";
import { api, getLocalApiUrl } from "~/lib/api";
import { useIsNarrow } from "~/lib/hooks";
import {
  downloadDetail,
  downloadFraction,
  fitsThisComputer,
  isInProgress,
  isInstalled,
  licenseNotices,
  matchesModelFilter,
  type ModelFilter,
  modelErrorLabel,
  modelFitLabel,
  modelLabel,
  modelLicense,
  modelRole,
  modelSizeLabel,
  modelTagline,
  otherModels,
  percentLabel,
  recommendedModels,
  ROLE_LABEL,
} from "~/lib/models";
import {
  type InstalledModelItem,
  installedModelItems,
  lastUsedLabel,
  LIMIT_CHOICES,
  limitExplanation,
  limitLabel,
  normalizeLimit,
  segmentWidths,
  timeAgo,
  usageScale,
  usageSegments,
  type UsageSegmentId,
  usedBytes,
} from "~/lib/storage";
import { showError, showToast, type ToastOptions } from "~/lib/toast";
import { radioKeyTarget } from "~/lib/radioKeys";
import { updateStatusLine } from "~/lib/updates";
import { cn, copyText, desktopBridge, errorMessage, isDesktop } from "~/lib/utils";

import { AdvancedModelControls } from "./AdvancedModelControls";
import { CustomModelSection } from "./CustomModelSection";
import { MemorySection } from "./MemorySection";
import { Card, SectionHeading } from "./pieces";
import { WorkflowsSection } from "./WorkflowsSection";

export type SettingsTab = "models" | "storage" | "appearance" | "memory" | "workflows" | "computer";

const TABS: readonly { id: SettingsTab; label: string; icon: LucideIcon }[] = [
  { id: "models", label: "Models", icon: LayersIcon },
  { id: "storage", label: "Storage", icon: HardDriveIcon },
  { id: "appearance", label: "Appearance", icon: PaletteIcon },
  { id: "memory", label: "Memory", icon: BookmarkIcon },
  { id: "workflows", label: "Workflows", icon: WorkflowIcon },
  { id: "computer", label: "This computer", icon: LaptopIcon },
];

// ─────────────────────────────── Shared pieces ───────────────────────────────

// ───────────────────────────────── Models tab ─────────────────────────────────

/** A model's licence as a link to where its publisher states it. Nothing when the model has none. */
function LicenseLink({ definition }: { definition: { license?: ModelLicense } }) {
  const license = modelLicense(definition);
  if (!license) return null;
  return (
    <a
      className="rounded-xs underline decoration-foreground/20 underline-offset-2 hover:decoration-foreground/60 focus-visible:outline-2 focus-visible:outline-ring"
      href={license.url}
      rel="noreferrer noopener"
      target="_blank"
      title={`Licence: ${license.name}`}
    >
      {license.name}
    </a>
  );
}

function ModelRow({
  model,
  memoryGB,
  paused,
  onDownload,
  onCancel,
  onRemove,
}: {
  model: ModelState;
  memoryGB: number;
  /** Background downloads are on hold. */
  paused: boolean;
  onDownload: (modelId: string) => void;
  onCancel: (modelId: string) => void;
  onRemove: (model: ModelState) => void;
}) {
  const { definition } = model;
  const installed = isInstalled(model);
  const busy = isInProgress(model);
  const role = modelRole(model);
  /** A model added from a file whose copy is gone: it can be restored from the original file. */
  const fileGone = definition.source === "user-file" && !installed && !busy;
  const fullName = definition.displayName || definition.shortName;
  const fitLabel = modelFitLabel(model, memoryGB);
  // Every row has the same button words, so each names its model for a screen reader. The visible
  // word comes first, so speaking it still works.
  const label = modelLabel(model);
  const nameForButtons = model.recommended && fullName && fullName !== label ? `${label}, ${fullName}` : label;
  const downloadAction =
    model.status === "error" ? "Try again" : paused && model.downloadedBytes > 0 ? "Continue" : "Download";

  const size = modelSizeLabel(model);
  let statusText: ReactNode = null;
  if (installed) statusText = "On this computer";
  else if (fileGone) statusText = "The file’s copy is gone. Choose the original under Add your own model.";
  else if (paused && !busy && model.downloadedBytes > 0 && model.status !== "error") {
    statusText = `Paused at ${percentLabel(downloadFraction(model))}`;
  } else if (model.status === "queued") statusText = "Up next";
  else if (model.status === "error") {
    statusText = <span className="text-destructive-foreground">{modelErrorLabel(model.error)}</span>;
  } else if (fitLabel) statusText = fitLabel;

  const meta: ReactNode =
    model.status === "error" ? (
      statusText
    ) : (
      <span className="inline-flex flex-wrap items-center gap-x-2.5">
        <span className="font-mono tabular-nums">{size}</span>
        {statusText && <span>{statusText}</span>}
        <LicenseLink definition={definition} />
      </span>
    );

  return (
    <li className="px-3.5 py-3">
      <div className="flex items-center gap-3 narrow:gap-2.5">
        <span
          className={cn(
            "flex size-8 shrink-0 items-center justify-center rounded-full",
            installed ? "bg-primary-soft text-primary" : "bg-foreground/5 text-muted-foreground",
          )}
        >
          <RoleGlyph role={role} />
        </span>

        <div className="min-w-0 flex-1">
          <p className="flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5">
            <span className="font-medium text-foreground text-sm">{modelLabel(model)}</span>
            {model.recommended ? (
              <span className="truncate text-secondary-label text-xs">{fullName}</span>
            ) : (
              <span className="shrink-0 whitespace-nowrap rounded-[4px] bg-foreground/6 px-1.5 text-[11px] text-muted-foreground leading-4">
                {definition.specialty === "coding"
                  ? "Coding"
                  : definition.specialty === "reasoning"
                    ? "Reasoning"
                    : ROLE_LABEL[role]}
              </span>
            )}
            {definition.mmproj && (
              <span className="shrink-0 whitespace-nowrap rounded-[4px] bg-foreground/6 px-1.5 text-[11px] text-muted-foreground leading-4">
                Vision
              </span>
            )}
            {model.isActive && (
              <span className="shrink-0 whitespace-nowrap rounded-full bg-primary-soft px-1.5 font-medium text-[11px] text-primary leading-4">
                In use
              </span>
            )}
          </p>
          <p className="truncate text-muted-foreground text-xs leading-4.5">{modelTagline(model)}</p>
          {model.status !== "downloading" && model.status !== "verifying" && (
            <p className="mt-0.5 text-secondary-label text-xs tabular-nums">{meta}</p>
          )}
          {model.rank?.contextNote && (
            <p className="mt-0.5 text-secondary-label text-xs leading-4.5">{model.rank.contextNote}</p>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {(installed || fileGone || (definition.source && !busy)) && (
            <Button
              aria-label={`Remove ${nameForButtons}`}
              onClick={() => onRemove(model)}
              size="sm"
              variant="ghost-destructive"
            >
              Remove
            </Button>
          )}
          {busy && (
            <Button
              aria-label={`Cancel ${nameForButtons} download`}
              onClick={() => onCancel(definition.id)}
              size="sm"
              variant="outline"
            >
              Cancel
            </Button>
          )}
          {!installed && !busy && !fileGone && (
            <Button
              aria-label={`${downloadAction} ${nameForButtons}`}
              onClick={() => onDownload(definition.id)}
              size="sm"
              variant="outline"
            >
              {model.status === "error" ? <RotateCwIcon /> : null}
              {downloadAction}
            </Button>
          )}
        </div>
      </div>

      {(model.status === "downloading" || model.status === "verifying") && (
        <div className="mt-2.5 ps-11">
          <ProgressBar label={`Downloading ${modelLabel(model)}`} value={downloadFraction(model)} />
          <p className="mt-1.5 flex justify-between gap-3 text-muted-foreground text-xs tabular-nums">
            <span className="truncate">
              {model.status === "verifying" ? "Finishing up" : downloadDetail(model)}
            </span>
            <span className="shrink-0">{percentLabel(downloadFraction(model))}</span>
          </p>
        </div>
      )}
    </li>
  );
}

/**
 * The models that make pictures, with the licence each comes under and any line that licence asks for.
 * Cloudless picks one by itself; the owner can choose another that fits this computer.
 */
function PictureModels({
  imageModels,
  chosenId,
  onChoose,
}: {
  imageModels: ImageModelState[];
  chosenId: string | null;
  onChoose?: (modelId: string | null) => Promise<boolean | void> | void;
}) {
  const notices = licenseNotices(imageModels.map((model) => model.definition));
  // An older server leaves out the fit, so count those models as fitting.
  const fitting = imageModels.filter((model) => model.fitsThisComputer !== false);
  const automatic = imageModels.find((model) => model.recommended);
  const selected = fitting.some((model) => model.definition.id === chosenId) ? chosenId : null;
  const optionIds: readonly (string | null)[] = [null, ...fitting.map((model) => model.definition.id)];
  const checkedIndex = optionIds.indexOf(selected);
  const focusableIndex = checkedIndex < 0 ? 0 : checkedIndex;
  const [saving, setSaving] = useState<string | null>(null);
  const groupRef = useRef<HTMLUListElement>(null);
  const pendingFocus = useRef(false);

  useLayoutEffect(() => {
    if (saving !== null || !pendingFocus.current) return;
    pendingFocus.current = false;
    const active = document.activeElement;
    if (
      active &&
      active !== document.body &&
      active !== document.documentElement &&
      !groupRef.current?.contains(active) &&
      active.getAttribute("role") !== "dialog" &&
      active.getAttribute("data-slot") !== "dialog-popup" &&
      !active.hasAttribute("data-base-ui-focus-guard")
    ) {
      return;
    }
    groupRef.current?.querySelectorAll<HTMLButtonElement>('[role="radio"]')[focusableIndex]?.focus();
  }, [saving, focusableIndex]);

  const choose = async (modelId: string | null) => {
    if (!onChoose || modelId === selected) return;
    if (groupRef.current?.contains(document.activeElement)) {
      pendingFocus.current = true;
    }
    setSaving(modelId ?? "auto");
    try {
      await onChoose(modelId);
    } finally {
      setSaving(null);
    }
  };

  const onRadioKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (event.altKey || event.ctrlKey || event.metaKey || !onChoose || saving !== null) return;
    const next = radioKeyTarget(event.key, index, optionIds.length);
    if (next === null) return;
    event.preventDefault();
    event.stopPropagation();
    groupRef.current?.querySelectorAll<HTMLButtonElement>('[role="radio"]')[next]?.focus();
    const targetId = optionIds[next] ?? null;
    if (targetId !== selected) void choose(targetId);
  };

  // The details line holds a link, so it sits beside the button, not inside it.
  const option = (
    key: string,
    index: number,
    active: boolean,
    onClick: () => void,
    children: ReactNode,
    icon: ReactNode,
    details?: ReactNode,
  ) => (
    <li key={key} role="none">
      <button
        aria-checked={active}
        className={cn(
          "flex w-full items-center gap-3 px-3.5 py-3 text-left outline-none transition-colors duration-150 focus-visible:bg-foreground/5 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset narrow:gap-2.5",
          onChoose ? "hover:bg-foreground/3" : "cursor-default",
        )}
        disabled={!onChoose || saving !== null}
        onClick={onClick}
        onKeyDown={(event) => onRadioKeyDown(event, index)}
        role="radio"
        tabIndex={index === focusableIndex ? 0 : -1}
        type="button"
      >
        {icon}
        <div className="min-w-0 flex-1">{children}</div>
        {saving === key ? (
          <Spinner className="size-3.5" />
        ) : (
          active && <CheckIcon aria-hidden="true" className="size-3.5 shrink-0 text-primary" strokeWidth={2.5} />
        )}
      </button>
      {details && <div className="-mt-2 pr-3.5 pb-3 pl-[3.625rem] narrow:pl-[3.5rem]">{details}</div>}
    </li>
  );
  const glyph = (installed: boolean) => (
    <span
      className={cn(
        "flex size-8 shrink-0 items-center justify-center rounded-full",
        installed ? "bg-highlight-soft text-highlight-foreground" : "bg-foreground/5 text-muted-foreground",
      )}
    >
      <ImageIcon aria-hidden="true" className="size-4" />
    </span>
  );
  return (
    <section>
      <SectionHeading
        description="Ask for a picture in any chat and Cloudless makes it on this computer. The model downloads the first time."
        title="Pictures"
      />
      <Card>
        <ul aria-label="Picture model" className="divide-y" ref={groupRef} role="radiogroup">
          {option(
            "auto",
            0,
            selected === null,
            () => void choose(null),
            <>
              <p className="font-medium text-foreground text-sm">Automatic</p>
              <p className="truncate text-muted-foreground text-xs leading-4.5">
                {automatic
                  ? `Cloudless uses ${automatic.definition.displayName}, the best fit for this computer`
                  : "Cloudless picks the best fit for this computer"}
              </p>
            </>,
            glyph(automatic?.status === "installed"),
          )}
          {fitting.map((model, idx) =>
            option(
              model.definition.id,
              idx + 1,
              selected === model.definition.id,
              () => void choose(model.definition.id),
              <>
                <p className="font-medium text-foreground text-sm">{model.definition.displayName}</p>
                <p className="truncate text-muted-foreground text-xs leading-4.5">{model.definition.tagline}</p>
              </>,
              glyph(model.status === "installed"),
              <p className="inline-flex flex-wrap items-center gap-x-2.5 text-secondary-label text-xs tabular-nums">
                <span className="font-mono">{formatBytes(model.totalBytes || model.definition.sizeBytes)}</span>
                {model.status === "installed" && <span>On this computer</span>}
                {model.definition.custom && ["queued", "downloading", "verifying"].includes(model.status) &&
                  <span>Preparing · {Math.round(model.progress * 100)}%</span>}
                {model.definition.custom && model.error && <span>{model.error}</span>}
                <LicenseLink definition={model.definition} />
              </p>,
            ),
          )}
        </ul>
      </Card>
      {fitting.length < imageModels.length && (
        <p className="mt-2 text-muted-foreground text-xs">
          Larger picture models need more memory than this computer has, so they are not listed.
        </p>
      )}
      {notices.map((notice) => (
        <p className="mt-2 text-muted-foreground text-xs" key={notice}>
          {notice}
        </p>
      ))}
    </section>
  );
}

/** How often the Models tab asks again while a more accurate voice model downloads. */
const SPEECH_STATUS_POLL_MS = 5_000;

/**
 * The Whisper model voice dictation uses, with its licence. Cloudless picks it by memory, so there
 * is nothing to choose here. Nothing shows when the server names no model (the fallback engine).
 */
export function VoiceModel({ speech }: { speech: SpeechStatus | null | undefined }) {
  const model = speech?.model;
  if (!model) return null;
  const line = speech.upgrading
    ? "A more accurate model is downloading. Dictation works meanwhile."
    : speech.modelReady
      ? "On this computer"
      : speech.detail || "Downloads the first time you dictate";
  return (
    <section>
      <SectionHeading
        description="Dictation turns your voice into text on this computer. Cloudless picks the most accurate model this computer can run."
        title="Voice"
      />
      <Card>
        <div className="flex items-center gap-3 px-3.5 py-3">
          <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-foreground/5 text-muted-foreground">
            <MicIcon aria-hidden="true" className="size-4" />
          </span>
          <div className="min-w-0 flex-1">
            <p className="font-medium text-foreground text-sm">{model.displayName}</p>
            <p className="inline-flex flex-wrap items-center gap-x-2.5 text-muted-foreground text-xs leading-4.5">
              <span>{line}</span>
              <LicenseLink definition={model} />
            </p>
          </div>
        </div>
      </Card>
    </section>
  );
}

/** Shown while models download in the background, or while that is on hold. */
function BackgroundDownloads({
  paused,
  onPause,
  onResume,
}: {
  paused: boolean;
  onPause: () => Promise<void> | void;
  onResume: () => Promise<void> | void;
}) {
  const [working, setWorking] = useState(false);
  const run = async (action: () => Promise<void> | void) => {
    setWorking(true);
    try {
      await action();
    } finally {
      setWorking(false);
    }
  };

  return (
    <Card className="mb-3 animate-fade">
      <div className="flex items-center gap-3 px-3.5 py-3">
        <span
          className={cn(
            "flex size-8 shrink-0 items-center justify-center rounded-full",
            paused ? "bg-foreground/6 text-muted-foreground" : "bg-primary-soft text-primary",
          )}
        >
          {paused ? (
            <PauseIcon aria-hidden="true" className="size-3.5 fill-current" strokeWidth={0} />
          ) : (
            <Spinner size="sm" />
          )}
        </span>
        <div aria-live="polite" className="min-w-0 flex-1">
          <p className="font-medium text-foreground text-sm">
            {paused ? "Downloads paused" : "Downloading in the background"}
          </p>
          <p className="text-pretty text-muted-foreground text-xs leading-relaxed">
            {paused
              ? "Everything downloaded so far is saved. Resume whenever you like."
              : "You can keep chatting. Pause any time to free up your connection."}
          </p>
        </div>
        {paused ? (
          <Button disabled={working} onClick={() => void run(onResume)} size="sm">
            <PlayIcon className="size-3 fill-current" strokeWidth={0} />
            Resume
          </Button>
        ) : (
          <Button disabled={working} onClick={() => void run(onPause)} size="sm" variant="outline">
            <PauseIcon className="size-3 fill-current" strokeWidth={0} />
            Pause
          </Button>
        )}
      </div>
    </Card>
  );
}

/**
 * How replies run here, in words a person can use. The engine names and the server's own wording
 * stay under Advanced on the Computer tab.
 */
export function speedSummary(acceleration: AccelerationInfo | null | undefined): string | null {
  if (!acceleration) return null;
  if (acceleration.mlxInstalling) return "Getting faster in the background…";
  if (acceleration.canInstallMlx) return "Replies can get faster on this Mac";
  return acceleration.backend === "cpu" ? "Uses the processor only" : "Uses this computer's graphics to reply faster";
}

const MODEL_FILTERS: readonly { id: ModelFilter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "coding", label: "Coding" },
  { id: "reasoning", label: "Reasoning" },
  { id: "vision", label: "Vision" },
];

function formatCatalogDate(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return null;
  try {
    return new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric" }).format(
      new Date(parsed),
    );
  } catch {
    return iso.slice(0, 10);
  }
}

export function ModelsTab({
  setup,
  models,
  imageModels,
  acceleration,
  catalog = null,
  webAccessEnabled = true,
  onDownload,
  onCancel,
  onDelete,
  onRerunSetup,
  onPauseDownloads,
  onResumeDownloads,
  onRefreshCatalog,
  onOpenStorage,
  onOpenComputer,
  imageModelId = null,
  onChooseImageModel,
  speech = null,
  selectedModelId,
}: {
  setup: SetupStatus;
  models: ModelState[];
  imageModels: ImageModelState[];
  selectedModelId?: string | null;
  /** Voice dictation status, for the model it uses. Null until the server answers. */
  speech?: SpeechStatus | null;
  /** The picture model chosen in Settings; null means Cloudless picks. */
  imageModelId?: string | null;
  onChooseImageModel?: (modelId: string | null) => Promise<boolean | void> | void;
  acceleration: AccelerationInfo | null;
  catalog?: CatalogStatus | null;
  webAccessEnabled?: boolean;
  onDownload: (modelId: string) => void;
  onCancel: (modelId: string) => void;
  onDelete: (modelId: string) => Promise<unknown> | void;
  onRerunSetup: () => Promise<void> | void;
  onPauseDownloads: () => Promise<void> | void;
  onResumeDownloads: () => Promise<void> | void;
  onRefreshCatalog?: () => Promise<CatalogRefreshResult | null> | void;
  onOpenStorage: () => void;
  onOpenComputer: () => void;
}) {
  const [pendingRemove, setPendingRemove] = useState<ModelState | null>(null);
  const [rerunning, setRerunning] = useState(false);
  const [checkingCatalog, setCheckingCatalog] = useState(false);
  const [filter, setFilter] = useState<ModelFilter>("all");
  const paused = Boolean(setup.backgroundDownloadsPaused);
  const trio = recommendedModels(models, setup);
  const library = otherModels(models, setup).filter((model) => !model.definition.source);
  const yourModels = models.filter((model) => model.definition.source);
  const memoryGB = setup.hardware?.totalMemoryGB ?? 0;

  const filteredLibrary = library.filter((model) => matchesModelFilter(model, filter));
  const fittingLibrary = filteredLibrary.filter(
    (model) => fitsThisComputer(model, memoryGB) || isInstalled(model) || isInProgress(model),
  );
  const largerLibrary = filteredLibrary.filter(
    (model) => !fitsThisComputer(model, memoryGB) && !isInstalled(model) && !isInProgress(model),
  );

  const modelBytes = models.reduce((sum, model) => {
    if (isInstalled(model)) return sum + (model.totalBytes || model.definition.sizeBytes);
    return sum + (model.downloadedBytes || 0);
  }, 0);
  const installedCount = models.filter(isInstalled).length;

  const rerun = async () => {
    setRerunning(true);
    try {
      await onRerunSetup();
    } finally {
      setRerunning(false);
    }
  };

  const checkCatalog = async () => {
    if (!onRefreshCatalog || checkingCatalog) return;
    setCheckingCatalog(true);
    try {
      const result = await onRefreshCatalog();
      if (!result) return;
      if (result.status.error) {
        showError(result.status.error);
      } else if (result.addedIds.length > 0) {
        const count = result.addedIds.length;
        showToast(`Added ${count} new ${count === 1 ? "model" : "models"}`, {
          detail: "Ranked for this computer and ready to download.",
        });
      } else if (result.updatedIds.length > 0) {
        showToast("Model list updated");
      } else {
        showToast("Your model list is up to date");
      }
    } finally {
      setCheckingCatalog(false);
    }
  };

  const catalogCount = catalog?.modelCount || models.length;
  const catalogDate = formatCatalogDate(catalog?.updatedAt);
  const catalogDetail =
    checkingCatalog || catalog?.checking
      ? "Checking for newly verified models…"
      : !webAccessEnabled
        ? "Web access is off in This computer. Using the built-in list."
        : catalog?.error
          ? catalog.error
          : catalogDate
            ? `${catalogCount} models · Updated ${catalogDate}`
            : `${catalogCount} models available`;

  const rowProps = { memoryGB, onCancel, onDownload, onRemove: setPendingRemove, paused };

  return (
    <div className="space-y-7">
      <section>
        <SectionHeading
          description="Cloudless picked these to suit this computer. Switch between them any time from the message box."
          title="Chosen for this computer"
        />
        {(setup.backgroundDownloadsActive ||
          (paused && trio.some((model) => !isInstalled(model) && !isInProgress(model)))) && (
          <BackgroundDownloads onPause={onPauseDownloads} onResume={onResumeDownloads} paused={paused} />
        )}
        <Card>
          <ul className="divide-y">
            {trio.map((model) => (
              <ModelRow key={model.definition.id} model={model} {...rowProps} />
            ))}
            {trio.length === 0 && (
              <li className="px-3.5 py-4 text-muted-foreground text-sm">
                Nothing has been chosen yet. Run setup below to pick models for this computer.
              </li>
            )}
          </ul>
        </Card>
      </section>

      <AdvancedModelControls models={models.filter(isInstalled)} selectedModelId={selectedModelId ?? setup.activeModelId} />

      {library.length > 0 && (
        <section>
          <SectionHeading
            description="Ranked best for this computer first. Download any you'd like to try."
            title="More models"
          />
          {library.length > 4 && (
            <div aria-label="Filter models" className="mb-2.5 flex flex-wrap items-center gap-1.5" role="group">
              {MODEL_FILTERS.map((item) => {
                const active = filter === item.id;
                return (
                  <button
                    aria-pressed={active}
                    className={cn(
                      "rounded-full px-2.5 py-1 text-xs transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-ring",
                      active
                        ? "bg-foreground/10 font-medium text-foreground"
                        : "bg-foreground/4 text-muted-foreground hover:bg-foreground/8 hover:text-foreground",
                    )}
                    key={item.id}
                    onClick={() => setFilter(item.id)}
                    type="button"
                  >
                    {item.label}
                  </button>
                );
              })}
            </div>
          )}
          <Card>
            <ul className="divide-y">
              {fittingLibrary.map((model) => (
                <ModelRow key={model.definition.id} model={model} {...rowProps} />
              ))}
              {fittingLibrary.length === 0 && (
                <li className="px-3.5 py-4 text-muted-foreground text-xs">
                  No other models in this group fit this computer's memory.
                </li>
              )}
            </ul>
          </Card>
          {largerLibrary.length > 0 && (
            <Collapsible className="mt-2.5">
              <CollapsibleTrigger className="group flex items-center gap-1.5 rounded-md py-1 text-muted-foreground text-xs transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring">
                <ChevronRightIcon
                  aria-hidden="true"
                  className="size-3.5 transition-transform duration-150 group-data-[panel-open]:rotate-90"
                />
                <span>
                  Models that need more memory ({largerLibrary.length})
                </span>
              </CollapsibleTrigger>
              <CollapsiblePanel className="mt-2">
                <Card>
                  <ul className="divide-y">
                    {largerLibrary.map((model) => (
                      <ModelRow key={model.definition.id} model={model} {...rowProps} />
                    ))}
                  </ul>
                </Card>
              </CollapsiblePanel>
            </Collapsible>
          )}
        </section>
      )}

      {yourModels.length > 0 && (
        <section>
          <SectionHeading description="Models you added. Pick one from the model menu in the message box." title="Your models" />
          <Card>
            <ul className="divide-y">
              {yourModels.map((model) => (
                <ModelRow key={model.definition.id} model={model} {...rowProps} />
              ))}
            </ul>
          </Card>
        </section>
      )}

      <CustomModelSection installed={yourModels} webAccessEnabled={webAccessEnabled} />

      {imageModels.length > 0 && (
        <PictureModels chosenId={imageModelId} imageModels={imageModels} onChoose={onChooseImageModel} />
      )}

      <VoiceModel speech={speech} />

      <section>
        <SectionHeading title="Setup and storage" />
        <Card className="divide-y">
          {acceleration && (
            <div className="flex items-center gap-3 px-3.5 py-3">
              <ZapIcon aria-hidden="true" className="size-4 shrink-0 text-primary" />
              <div className="min-w-0 flex-1">
                <p className="text-foreground text-sm">Speed</p>
                <p className="truncate text-muted-foreground text-xs">{speedSummary(acceleration)}</p>
              </div>
              <Button onClick={onOpenComputer} size="sm" variant="ghost">
                Details
                <ChevronRightIcon />
              </Button>
            </div>
          )}
          {onRefreshCatalog && (
            <div className="flex items-center gap-3 px-3.5 py-3 narrow:flex-wrap">
              <div className="min-w-0 flex-1 narrow:basis-full">
                <p className="text-foreground text-sm">Model list</p>
                <p className="truncate text-muted-foreground text-xs">{catalogDetail}</p>
              </div>
              <Button
                disabled={checkingCatalog || catalog?.checking || !webAccessEnabled}
                onClick={() => void checkCatalog()}
                size="sm"
                variant="outline"
              >
                <RefreshCwIcon className={cn((checkingCatalog || catalog?.checking) && "animate-spin")} />
                Check for new models
              </Button>
            </div>
          )}
          <div className="flex items-center gap-3 px-3.5 py-3">
            <HardDriveIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
            <p className="min-w-0 flex-1 text-foreground text-sm tabular-nums">
              {installedCount === 0
                ? "No models downloaded yet"
                : `${installedCount} ${installedCount === 1 ? "model uses" : "models use"} ${formatBytes(modelBytes)}`}
            </p>
            <Button onClick={onOpenStorage} size="sm" variant="ghost">
              Manage storage
              <ChevronRightIcon />
            </Button>
          </div>
          <div className="flex items-center gap-3 px-3.5 py-3 narrow:flex-wrap">
            <div className="min-w-0 flex-1 narrow:basis-full">
              <p className="text-foreground text-sm">Run setup again</p>
              <p className="text-muted-foreground text-xs leading-relaxed">
                Checks this computer again and fetches the best models for it.
              </p>
            </div>
            <Button disabled={rerunning} onClick={() => void rerun()} size="sm" variant="outline">
              <RotateCwIcon />
              Re-run Auto Setup
            </Button>
          </div>
        </Card>
      </section>

      <AlertDialog
        onOpenChange={(next) => {
          if (!next) setPendingRemove(null);
        }}
        open={pendingRemove !== null}
      >
        <AlertDialogPopup className="max-w-sm">
          <AlertDialogHeader>
            <AlertDialogTitle className="text-lg">
              Remove {pendingRemove ? modelLabel(pendingRemove) : "this model"}?
            </AlertDialogTitle>
            <AlertDialogDescription>
              This frees {pendingRemove ? modelSizeLabel(pendingRemove) : "its space"} on this computer.
              {pendingRemove?.definition.source === "user-file"
                ? " Your conversations stay. The original file stays where it was, so you can add it again."
                : pendingRemove?.definition.source === "user-link"
                  ? " Your conversations stay. Paste the link again to get it back."
                  : " Your conversations stay, and you can download it again later."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>Cancel</AlertDialogClose>
            <Button
              onClick={() => {
                if (pendingRemove) void onDelete(pendingRemove.definition.id);
                setPendingRemove(null);
              }}
              variant="destructive"
            >
              Remove
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </div>
  );
}

// ───────────────────────────────── Storage tab ─────────────────────────────────

const SEGMENT_TONE: Record<UsageSegmentId, string> = {
  chat: "bg-chart-1",
  studio: "bg-chart-2",
  images: "bg-chart-3",
  engines: "bg-foreground/45",
  cache: "bg-chart-4",
  history: "bg-foreground/25",
};

function LegendRow({ swatch, label, value }: { swatch: ReactNode; label: string; value: string }) {
  return (
    <div className="flex items-center gap-2.5 py-1.5 text-[0.8125rem]">
      {swatch}
      <dt className="min-w-0 flex-1 truncate text-foreground/85">{label}</dt>
      <dd className="shrink-0 text-muted-foreground tabular-nums">{value}</dd>
    </div>
  );
}

/** How much Cloudless keeps on this computer, and what it is made of. */
function UsageOverview({ storage, settingGB }: { storage: StorageSummary; settingGB: number | undefined }) {
  const segments = usageSegments(storage);
  const scale = usageScale(storage, settingGB);
  const widths = segmentWidths(segments, scale.capacityBytes);
  const used = usedBytes(storage);
  const limit = limitLabel(scale.limitGB);

  let caption: ReactNode = "used locally";
  if (scale.overBytes > 0) {
    caption = (
      <span className="text-highlight-foreground">
        {formatBytes(scale.overBytes)} over {limit} limit
      </span>
    );
  } else if (scale.againstLimit) caption = `of ${limit} limit`;

  const described = segments
    .filter((segment) => segment.bytes > 0)
    .map((segment) => `${segment.label} ${formatBytes(segment.bytes)}`)
    .join(", ");

  return (
    <Card className="px-4 pt-3.5 pb-2.5">
      <div className="flex items-baseline justify-between gap-4">
        <p className="flex min-w-0 flex-wrap items-baseline gap-x-2">
          <span className="font-semibold text-[1.25rem] text-foreground leading-none tracking-[-0.02em] tabular-nums">
            {formatBytes(used)}
          </span>
          <span className="text-[0.8125rem] text-muted-foreground">{caption}</span>
        </p>
        {storage.freeDiskBytes > 0 && (
          <p className="shrink-0 text-[0.75rem] text-muted-foreground tabular-nums">
            {formatBytes(storage.freeDiskBytes)} free
          </p>
        )}
      </div>

      <div
        aria-label={`${formatBytes(used)} used. ${described || "Nothing stored yet"}.`}
        className="mt-3 flex h-2 w-full gap-px overflow-hidden rounded-full bg-foreground/[0.08]"
        data-slot="storage-bar"
        role="img"
      >
        {segments.map((segment, index) =>
          segment.bytes > 0 ? (
            <span
              className={cn(
                "h-full transition-[width] duration-500 ease-snap first:rounded-s-full",
                SEGMENT_TONE[segment.id],
              )}
              data-slot="storage-segment"
              key={segment.id}
              style={{ width: `${widths[index] ?? 0}%` }}
            />
          ) : null,
        )}
      </div>

      <dl className="mt-3 divide-y divide-border/70 border-t border-border/70">
        {segments
          .filter((segment) => segment.bytes > 0 || segment.id === "chat" || segment.id === "studio")
          .map((segment) => (
            <LegendRow
              key={segment.id}
              label={segment.label}
              swatch={
                <span
                  aria-hidden="true"
                  className={cn("size-2 shrink-0 rounded-full", SEGMENT_TONE[segment.id])}
                  data-slot="storage-swatch"
                />
              }
              value={formatBytes(segment.bytes)}
            />
          ))}
      </dl>
    </Card>
  );
}

/** A model file from an older Cloudless that the current models no longer use. */
const isLegacyItem = (item: InstalledModelItem): boolean => item.id.startsWith("legacy:");

function storedItemName(item: InstalledModelItem, model: ModelState | undefined): string {
  if (model) return modelLabel(model);
  // The row says "Older version" in its own chip, so the name needn't repeat it.
  return isLegacyItem(item) ? item.label.replace(/\s*\(older model\)\s*$/i, "") || item.label : item.label;
}

function StoredModelRow({
  item,
  model,
  busy,
  onRemove,
}: {
  item: InstalledModelItem;
  /** The chat model this row stands for, when it is one the app knows. */
  model: ModelState | undefined;
  busy: boolean;
  onRemove: () => void;
}) {
  const image = item.kind === "image_model";
  const legacy = isLegacyItem(item);
  const name = storedItemName(item, model);
  return (
    <li className="flex items-center gap-3 px-3.5 py-2.5 narrow:gap-2.5">
      <span
        className={cn(
          "flex size-8 shrink-0 items-center justify-center rounded-full",
          legacy
            ? "bg-foreground/6 text-muted-foreground"
            : image
              ? "bg-highlight-soft text-highlight-foreground"
              : "bg-primary-soft text-primary",
        )}
      >
        {legacy ? (
          <ArchiveIcon aria-hidden="true" className="size-4" />
        ) : image ? (
          <ImageIcon aria-hidden="true" className="size-4" />
        ) : (
          <RoleGlyph role={model ? modelRole(model) : "balanced"} />
        )}
      </span>
      <div className="min-w-0 flex-1">
        <p className="flex items-baseline gap-1.5">
          <span className="truncate font-medium text-foreground text-sm">{name}</span>
          <span className="shrink-0 rounded-full bg-foreground/6 px-1.5 text-[11px] text-muted-foreground leading-4">
            {legacy ? "Older version" : image ? "Image Studio" : "Chat"}
          </span>
          {!item.deletable && (
            <span className="shrink-0 rounded-full bg-primary-soft px-1.5 font-medium text-[11px] text-primary leading-4">
              In use
            </span>
          )}
        </p>
        <p className="mt-0.5 flex items-center gap-2 truncate text-secondary-label text-xs tabular-nums">
          <span className="font-mono text-[11px]">{formatBytes(item.bytes)}</span>
          <span className="truncate">{legacy ? "No longer used by Cloudless" : lastUsedLabel(item.lastUsedAt)}</span>
        </p>
      </div>
      <Button
        aria-label={`Remove ${name}`}
        disabled={busy || !item.deletable}
        onClick={onRemove}
        size="sm"
        title={item.deletable ? undefined : "Switch to another model before removing this one."}
        variant="ghost-destructive"
      >
        {busy ? <Spinner size="sm" /> : null}
        Remove
      </Button>
    </li>
  );
}

export function StorageTab({
  storage,
  settings,
  models,
  imageModels,
  onUpdate,
  onDeleteModel,
  onDeleteImageModel,
  onDownloadModel,
  onCleanup,
  onRefresh,
}: {
  storage: StorageSummary | null;
  settings: AppSettings;
  models: ModelState[];
  imageModels: ImageModelState[];
  onUpdate: (patch: Partial<AppSettings>) => Promise<boolean | void> | void;
  onDeleteModel: (modelId: string) => Promise<unknown> | void;
  onDeleteImageModel: (modelId: string) => Promise<unknown> | void;
  onDownloadModel: (modelId: string) => void;
  onCleanup: () => Promise<StorageCleanupResult | null>;
  onRefresh: () => Promise<void> | void;
}) {
  const [removing, setRemoving] = useState<readonly string[]>([]);
  const [cleaning, setCleaning] = useState(false);

  // The report follows the event stream. Opening the tab asks for a fresh one as well.
  useEffect(() => {
    void onRefresh();
  }, [onRefresh]);

  const limit = normalizeLimit(settings.storageBudgetGB);
  const autoClean = settings.autoCleanupEnabled ?? storage?.autoCleanupEnabled ?? true;
  const limitOptions = LIMIT_CHOICES.map((choice) => ({ value: String(choice.gb), label: choice.label }));
  if (!LIMIT_CHOICES.some((choice) => choice.gb === limit)) {
    // A limit saved elsewhere keeps its place, just before Unlimited.
    limitOptions.splice(-1, 0, { value: String(limit), label: limitLabel(limit) });
  }
  const over = storage ? usageScale(storage, settings.storageBudgetGB).overBytes : 0;

  // Until the first report arrives, the model lists stand in for it.
  const items: InstalledModelItem[] = storage
    ? installedModelItems(storage)
    : [
        ...models.filter(isInstalled).map(
          (model): InstalledModelItem => ({
            id: model.definition.id,
            label: model.definition.displayName,
            kind: "chat_model",
            bytes: model.totalBytes || model.definition.sizeBytes,
            lastUsedAt: model.lastUsedAt ?? null,
            deletable: !model.isActive,
          }),
        ),
        ...imageModels
          .filter((model) => model.status === "installed")
          .map(
            (model): InstalledModelItem => ({
              id: model.definition.id,
              label: model.definition.displayName,
              kind: "image_model",
              bytes: model.totalBytes || model.definition.sizeBytes,
              lastUsedAt: model.lastUsedAt ?? null,
              deletable: true,
            }),
          ),
      ];

  // The server sends a new report after a storage setting changes. Asking as well covers a missed event.
  const applySetting = async (patch: Partial<AppSettings>) => {
    await onUpdate(patch);
    void onRefresh();
  };

  const remove = async (item: InstalledModelItem, name: string) => {
    const key = `${item.kind}:${item.id}`;
    setRemoving((current) => [...current, key]);
    try {
      const options: ToastOptions = { tone: "success", detail: `${formatBytes(item.bytes)} freed on this computer` };
      if (isLegacyItem(item)) {
        // A file from an older version. Nothing uses it, so there is nothing to download again.
        try {
          await api.deleteStorageItem(item.id);
        } catch (error) {
          showError(errorMessage(error, `${name} couldn't be removed. Please try again.`));
          void onRefresh();
          return;
        }
        showToast(`Removed ${name}`, options);
        void onRefresh();
        return;
      }
      const removed =
        item.kind === "image_model" ? await onDeleteImageModel(item.id) : await onDeleteModel(item.id);
      if (removed === false) return;
      // A chat model can be fetched again in one press. The image studio returns the next time it paints.
      if (item.kind === "chat_model") {
        options.action = { label: "Download again", onAction: () => onDownloadModel(item.id) };
      }
      showToast(`Removed ${name}`, options);
      void onRefresh();
    } finally {
      setRemoving((current) => current.filter((entry) => entry !== key));
    }
  };

  const cleanUp = async () => {
    setCleaning(true);
    try {
      const result = await onCleanup();
      if (!result) return;
      if (result.freedBytes > 0) {
        const files = result.removedFiles;
        showToast(`Freed ${formatBytes(result.freedBytes)}`, {
          tone: "success",
          detail: files > 0 ? `${files} leftover ${files === 1 ? "file" : "files"} cleared` : "Leftovers cleared",
        });
      } else {
        showToast("Already tidy", { tone: "success", detail: "There was nothing to clear." });
      }
    } finally {
      setCleaning(false);
    }
  };

  const reclaimable = storage?.reclaimableBytes ?? 0;
  const cleaned = timeAgo(storage?.lastCleanedAt);

  return (
    <div className="space-y-7">
      <section>
        {storage ? (
          <UsageOverview settingGB={settings.storageBudgetGB} storage={storage} />
        ) : (
          <Card className="flex items-center gap-3 px-4 py-5 text-muted-foreground text-sm">
            <Spinner size="sm" />
            Measuring what Cloudless keeps on this computer
          </Card>
        )}
      </section>

      <section>
        <SectionHeading description={limitExplanation(storage, settings.storageBudgetGB)} title="Storage limit" />
        <Segmented
          className="flex w-full flex-wrap [&>button]:h-auto [&>button]:min-h-7 [&>button]:flex-1 [&>button]:justify-center [&>button]:whitespace-nowrap [&>button]:px-2.5"
          label="Storage limit"
          onChange={(value) => void applySetting({ storageBudgetGB: Number(value) })}
          options={limitOptions}
          value={String(limit)}
        />
        {over > 0 && (
          <p className="mt-2 text-pretty text-highlight-foreground text-xs leading-relaxed">
            Cloudless is {formatBytes(over)} over this limit.{" "}
            {autoClean
              ? "Auto-clean may remove the models you've gone longest without using to get back under it."
              : "Remove a model below, or raise the limit."}
          </p>
        )}
        <Card className="mt-3 divide-y">
          <label className="flex cursor-pointer items-center gap-3 px-3.5 py-3">
            <span className="min-w-0 flex-1">
              <span className="block text-foreground text-sm">Auto-clean</span>
              <span className="block text-pretty text-muted-foreground text-xs leading-relaxed">
                Clears leftovers on its own. When space runs short, it also removes the models you've gone
                longest without using. A model in use is never removed.
              </span>
            </span>
            <Switch
              checked={autoClean}
              onCheckedChange={(checked) => void applySetting({ autoCleanupEnabled: checked })}
            />
          </label>
          <div className="flex items-center gap-3 px-3.5 py-3 narrow:flex-wrap">
            <div className="min-w-0 flex-1 narrow:basis-full">
              <p className="text-foreground text-sm">Temporary cache</p>
              <p className="text-pretty text-muted-foreground text-xs leading-relaxed">
                {reclaimable > 0
                  ? `About ${formatBytes(reclaimable)} of unfinished downloads and old logs can be cleared.`
                  : "Clears unfinished downloads, old logs and leftover files."}{" "}
                Models, images and chats stay.{cleaned ? ` Last cleaned ${cleaned}.` : ""}
              </p>
            </div>
            <Button disabled={cleaning} onClick={() => void cleanUp()} size="sm" variant="outline">
              {cleaning ? <Spinner size="sm" /> : <WindIcon />}
              Clean up cache
            </Button>
          </div>
        </Card>
      </section>

      <section>
        <SectionHeading
          description="Largest first. Remove any you no longer need. Your conversations stay."
          title="On this computer"
        />
        <Card>
          <ul className="divide-y">
            {items.map((item) => {
              const model = item.kind === "chat_model" ? models.find((entry) => entry.definition.id === item.id) : undefined;
              const name = storedItemName(item, model);
              return (
                <StoredModelRow
                  busy={removing.includes(`${item.kind}:${item.id}`)}
                  item={item}
                  key={`${item.kind}:${item.id}`}
                  model={model}
                  onRemove={() => void remove(item, name)}
                />
              );
            })}
            {items.length === 0 && (
              <li className="px-3.5 py-4 text-muted-foreground text-sm">No models are on this computer yet.</li>
            )}
          </ul>
        </Card>
      </section>
    </div>
  );
}

// ─────────────────────────────── Appearance tab ───────────────────────────────

const THEMES: readonly { id: ThemePreference; label: string; icon: LucideIcon }[] = [
  { id: "light", label: "Light", icon: SunIcon },
  { id: "dark", label: "Dark", icon: MoonIcon },
  { id: "system", label: "System", icon: MonitorIcon },
];

/** A miniature window in the given theme. "system" shows half of each. */
function ThemePreview({ theme }: { theme: ThemePreference }) {
  const pane = (dark: boolean, className?: string) => (
    <span
      className={cn("absolute inset-0 flex", className)}
      style={{ background: dark ? "#111214" : "#f5f6f4" }}
    >
      <span className="h-full w-[30%]" style={{ background: dark ? "#0c0d0f" : "#eceeeb" }} />
      <span className="relative flex flex-1 flex-col justify-end gap-1 p-1.5">
        <span
          className="absolute top-1.5 right-1.5 size-1.5 rounded-full"
          style={{ background: dark ? "#d9a154" : "#b57626" }}
        />
        <span
          className="h-1.5 w-2/5 self-end rounded-full"
          style={{ background: dark ? "#1f2226" : "#e2e5e0" }}
        />
        <span
          className="h-1.5 w-3/5 rounded-full"
          style={{ background: dark ? "#2a2e34" : "#cfd3cc" }}
        />
        <span className="h-1.5 w-1/3 rounded-full" style={{ background: dark ? "#6ba3e8" : "#1a4b8c" }} />
      </span>
    </span>
  );
  return (
    <span className="relative block h-14 w-full overflow-hidden rounded-lg border">
      {theme === "system" ? (
        <>
          {pane(false)}
          {pane(true, "[clip-path:inset(0_0_0_50%)]")}
        </>
      ) : (
        pane(theme === "dark")
      )}
    </span>
  );
}

export function AppearanceTab({
  settings,
  onUpdate,
}: {
  settings: AppSettings;
  onUpdate: (patch: Partial<AppSettings>) => Promise<boolean | void> | void;
}) {
  const checkedIndex = THEMES.findIndex((theme) => theme.id === settings.theme);
  const focusableIndex = checkedIndex < 0 ? 0 : checkedIndex;

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const next = radioKeyTarget(event.key, index, THEMES.length);
    const target = next === null ? undefined : THEMES[next];
    if (next === null || !target) return;
    event.preventDefault();
    event.stopPropagation();
    event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="radio"]')[next]?.focus();
    if (target.id !== settings.theme) void onUpdate({ theme: target.id });
  };

  return (
    <div className="space-y-7">
      <section>
        <SectionHeading title="Theme" />
        <div
          aria-label="Theme"
          className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,7.25rem),1fr))] gap-2.5"
          role="radiogroup"
        >
          {THEMES.map((theme, index) => {
            const active = settings.theme === theme.id;
            return (
              <button
                aria-checked={active}
                className={cn(
                  "min-w-0 rounded-xl border bg-card p-2 text-left outline-none transition-[border-color,box-shadow] duration-150 focus-visible:ring-2 focus-visible:ring-ring",
                  active ? "border-primary ring-1 ring-primary" : "hover:border-input",
                )}
                key={theme.id}
                onClick={() => void onUpdate({ theme: theme.id })}
                onKeyDown={(event) => onKeyDown(event, index)}
                role="radio"
                tabIndex={index === focusableIndex ? 0 : -1}
                type="button"
              >
                <ThemePreview theme={theme.id} />
                <span className="mt-2 flex items-center gap-1.5 px-0.5 text-foreground text-sm">
                  <theme.icon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 flex-1 truncate font-medium">{theme.label}</span>
                  {active && <CheckIcon aria-hidden="true" className="size-3.5 shrink-0 text-primary" strokeWidth={2.5} />}
                </span>
              </button>
            );
          })}
        </div>
      </section>
    </div>
  );
}

// ───────────────────────────────── Memory tab ─────────────────────────────────

/**
 * What Cloudless should always know about the person, in their own words. It sits with memory:
 * both are things every new reply is told.
 */
function CustomInstructions({
  settings,
  onUpdate,
}: {
  settings: AppSettings;
  onUpdate: (patch: Partial<AppSettings>) => Promise<boolean | void> | void;
}) {
  const [draft, setDraft] = useState(settings.systemPrompt ?? "");
  const [saved, setSaved] = useState(false);
  const focused = useRef(false);
  const lastSaved = useRef(settings.systemPrompt ?? "");
  const savedTimer = useRef<number | undefined>(undefined);

  // Adopt a value changed elsewhere, unless the person is in the middle of typing.
  useEffect(() => {
    const incoming = settings.systemPrompt ?? "";
    if (!focused.current && incoming !== lastSaved.current) {
      lastSaved.current = incoming;
      setDraft(incoming);
    }
  }, [settings.systemPrompt]);

  useEffect(() => () => window.clearTimeout(savedTimer.current), []);

  const save = async (value: string) => {
    const before = lastSaved.current;
    if (value === before) return;
    lastSaved.current = value;
    // A save that failed is not marked saved. The text stays in the box, and leaving the box
    // tries again.
    if ((await onUpdate({ systemPrompt: value })) === false) {
      if (lastSaved.current === value) lastSaved.current = before;
      return;
    }
    setSaved(true);
    window.clearTimeout(savedTimer.current);
    savedTimer.current = window.setTimeout(() => setSaved(false), 1800);
  };

  // Closing Settings, or moving to another tab, inside the pause below still saves what was typed.
  const latest = useRef({ draft, save });
  latest.current = { draft, save };
  useEffect(
    () => () => {
      void latest.current.save(latest.current.draft);
    },
    [],
  );

  // Saves a moment after typing stops, so nothing is lost if the window closes.
  useEffect(() => {
    if (draft === lastSaved.current) return;
    const timer = window.setTimeout(() => void save(draft), 900);
    return () => window.clearTimeout(timer);
    // `save` reads refs only, so the draft is the one real dependency.
  }, [draft]);

  return (
    <section>
      <div className="flex items-start justify-between gap-3">
        <SectionHeading
          description="Optional. Tell Cloudless about yourself or how you'd like it to answer. It applies to every new reply."
          title="Custom instructions"
        />
        {/* Always laid out, so the heading never shifts. The line after it is what is read aloud. */}
        <span
          aria-hidden="true"
          className={cn(
            "mt-0.5 flex shrink-0 items-center gap-1 text-success-foreground text-xs transition-opacity duration-200",
            saved ? "opacity-100" : "opacity-0",
          )}
        >
          <CheckIcon aria-hidden="true" className="size-3" strokeWidth={2.5} />
          Saved
        </span>
        <span aria-live="polite" className="sr-only">
          {saved ? "Custom instructions saved" : ""}
        </span>
      </div>
      <textarea
        aria-label="Custom instructions"
        className="scroll-quiet block min-h-32 w-full resize-y rounded-xl border bg-card px-3.5 py-3 text-foreground text-sm leading-relaxed outline-none transition-[border-color,box-shadow] duration-150 placeholder:text-placeholder focus:border-ring focus:ring-[3px] focus:ring-ring/20"
        maxLength={4000}
        onBlur={() => {
          focused.current = false;
          void save(draft);
        }}
        onChange={(event) => setDraft(event.target.value)}
        onFocus={() => {
          focused.current = true;
        }}
        placeholder="For example: I'm a nurse studying for a pharmacology exam. Keep answers short and use everyday words."
        value={draft}
      />
    </section>
  );
}

/** Custom instructions first, then what Cloudless has remembered from chats. */
export function MemoryTab({
  settings,
  onUpdate,
}: {
  settings: AppSettings;
  onUpdate: (patch: Partial<AppSettings>) => Promise<boolean | void> | void;
}) {
  return (
    <div className="space-y-7">
      <CustomInstructions onUpdate={onUpdate} settings={settings} />
      <MemorySection onUpdate={onUpdate} settings={settings} />
    </div>
  );
}

// ─────────────────────────────── This Computer tab ───────────────────────────────

function Fact({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-4 px-3.5 py-2.5">
      <dt className="shrink-0 text-muted-foreground text-sm">{label}</dt>
      <dd className="min-w-0 select-text truncate text-right text-foreground text-sm">{value}</dd>
    </div>
  );
}

/** The row that says which version this is, with one button to look for a newer one or install it. */
function UpdatesRow({ update, onInstall }: { update: UpdateState | null; onInstall: () => void }) {
  const [asking, setAsking] = useState(false);
  const status = update?.status ?? "idle";
  const checking = asking || status === "checking";

  const check = async () => {
    const desktop = desktopBridge();
    if (!desktop?.checkForUpdates || checking) return;
    setAsking(true);
    try {
      await desktop.checkForUpdates();
    } catch {
      showError("Could not check for updates. Try again later.");
    } finally {
      setAsking(false);
    }
  };

  const installable = status === "available" || status === "ready";
  return (
    <div className="flex items-center gap-3 px-3.5 py-3 narrow:flex-wrap">
      <div className="min-w-0 flex-1 narrow:basis-full">
        <p className="text-foreground text-sm">Updates</p>
        <p aria-live="polite" className="text-pretty text-muted-foreground text-xs leading-relaxed tabular-nums">
          {checking ? "Checking for updates…" : updateStatusLine(update, desktopBridge()?.version)}
        </p>
      </div>
      {installable ? (
        <Button onClick={onInstall} size="sm">
          <ArrowUpCircleIcon />
          {status === "ready" ? "Restart to update" : update?.message ? "Get the update" : "Install update"}
        </Button>
      ) : (
        <Button disabled={checking || status === "downloading"} onClick={() => void check()} size="sm" variant="outline">
          {checking || status === "downloading" ? <Spinner size="sm" /> : <RefreshCwIcon />}
          Check for updates
        </Button>
      )}
    </div>
  );
}

export function ComputerTab({
  setup,
  settings,
  acceleration: liveAcceleration,
  update,
  onInstallUpdate,
  onSetInferenceEngine,
  onInstallMlx,
  onUpdate,
}: {
  setup: SetupStatus;
  settings: AppSettings;
  acceleration: AccelerationInfo | null;
  update: UpdateState | null;
  onInstallUpdate: () => void;
  onSetInferenceEngine?: (preference: EnginePreference) => Promise<void> | void;
  onInstallMlx?: () => Promise<void> | void;
  onUpdate: (patch: Partial<AppSettings>) => Promise<boolean | void> | void;
}) {
  const hardware = setup.hardware;
  const [apiUrl, setApiUrl] = useState("");
  const [fetchedAcceleration, setFetchedAcceleration] = useState<AccelerationInfo | null>(null);
  const [switchingEngine, setSwitchingEngine] = useState(false);
  const [installingMlx, setInstallingMlx] = useState(false);

  // Ask /api/system on mount and model change as fallback if SSE hasn't delivered acceleration yet.
  const activeModelId = setup.activeModelId;
  useEffect(() => {
    const controller = new AbortController();
    api
      .getSystem(controller.signal)
      .then((system) => setFetchedAcceleration(system.acceleration ?? null))
      .catch(() => {
        // The row is simply left out when the server can't say.
      });
    return () => controller.abort();
  }, [activeModelId]);

  const acceleration = liveAcceleration ?? fetchedAcceleration;
  const canCheckUpdates = Boolean(desktopBridge()?.checkForUpdates);
  const [copied, setCopied] = useState(false);
  const copiedTimer = useRef<number | undefined>(undefined);

  const handleEnginePreference = async (next: EnginePreference) => {
    if (!onSetInferenceEngine || switchingEngine) return;
    setSwitchingEngine(true);
    try {
      await onSetInferenceEngine(next);
    } finally {
      setSwitchingEngine(false);
    }
  };

  const handleInstallMlx = async () => {
    if (!onInstallMlx || installingMlx) return;
    setInstallingMlx(true);
    try {
      await onInstallMlx();
    } finally {
      setInstallingMlx(false);
    }
  };

  useEffect(() => {
    let cancelled = false;
    void getLocalApiUrl().then((url) => {
      if (!cancelled) setApiUrl(url);
    });
    return () => {
      cancelled = true;
      window.clearTimeout(copiedTimer.current);
    };
  }, []);

  const openModelsFolder = async () => {
    const desktop = desktopBridge();
    if (!desktop) return;
    try {
      await desktop.showItemInFolder(await desktop.getModelsDir());
    } catch {
      showError("The models folder couldn't be opened.");
    }
  };

  const memory = hardware?.totalMemoryGB ? `${Math.round(hardware.totalMemoryGB)} GB` : "";
  const accelerated = hardware ? hardware.gpuAcceleration !== "cpu" : false;
  const headline =
    hardware?.summary?.trim() || [hardware?.cpuModel, memory].filter(Boolean).join(", ") || "This computer";
  const enginePreference: EnginePreference = acceleration?.preference ?? settings.inferenceEngine ?? "auto";
  const showMlxControls = Boolean(
    hardware?.isAppleSilicon && (acceleration?.mlxAvailable || acceleration?.canInstallMlx || acceleration?.mlxInstalling),
  );
  const mlxBusy = Boolean(acceleration?.mlxInstalling || installingMlx);
  const offerFaster = Boolean(acceleration?.canInstallMlx && onInstallMlx);

  return (
    <div className="space-y-7">
      <section>
        <Card>
          <div className="flex items-center gap-3 border-b px-3.5 py-3.5">
            <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-primary-soft text-primary">
              <LaptopIcon aria-hidden="true" className="size-4.5" />
            </span>
            <div className="min-w-0">
              <p className="select-text truncate font-medium text-foreground text-sm">{headline}</p>
              <p className="text-muted-foreground text-xs">
                {hardware?.tierLabel?.trim() || "Ready for private AI"}
              </p>
            </div>
          </div>
          <dl className="divide-y">
            {hardware?.cpuModel && (
              <Fact
                label="Processor"
                value={
                  hardware.cpuCores ? `${hardware.cpuModel} (${hardware.cpuCores} cores)` : hardware.cpuModel
                }
              />
            )}
            {memory && <Fact label="Memory" value={memory} />}
            <Fact
              label="Graphics"
              value={
                accelerated
                  ? hardware?.gpuName?.trim() || "Built-in graphics"
                  : "Processor only"
              }
            />
            {hardware && hardware.freeDiskBytes > 0 && (
              <Fact label="Free space" value={formatBytes(hardware.freeDiskBytes)} />
            )}
          </dl>
        </Card>
        <p className="mt-2 px-0.5 text-muted-foreground text-xs leading-relaxed">
          Cloudless used these details to choose models that run well here. Everything you write stays
          on this computer.
        </p>
      </section>

      {acceleration && (offerFaster || mlxBusy) && (
        <section>
          <Card className="divide-y">
            <div className="flex items-center gap-3 px-3.5 py-3">
              <ZapIcon aria-hidden="true" className="size-4 shrink-0 text-primary" />
              <div className="min-w-0 flex-1">
                <p className="text-foreground text-sm">Make replies faster</p>
                <p className="text-pretty text-muted-foreground text-xs leading-relaxed">
                  {mlxBusy
                    ? "This can take a few minutes."
                    : "Cloudless can set up a faster way to write replies on this Mac. It downloads in the background."}
                </p>
              </div>
              {offerFaster && !mlxBusy && (
                <Button onClick={() => void handleInstallMlx()} size="sm" variant="outline">
                  Set up
                </Button>
              )}
            </div>
            {mlxBusy && (
              <div className="px-3.5 py-3">
                <ProgressBar
                  label="Getting faster"
                  value={Math.max(0.05, Math.min(1, acceleration.mlxInstallProgress ?? 0.15))}
                />
                <p className="mt-1.5 flex items-center gap-1.5 text-muted-foreground text-xs">
                  <Spinner size="xs" />
                  <span>Getting faster in the background…</span>
                </p>
              </div>
            )}
          </Card>
        </section>
      )}

      {isDesktop && (
        <section>
          <Card className="divide-y">
            {canCheckUpdates && <UpdatesRow onInstall={onInstallUpdate} update={update} />}
            <div className="flex items-center gap-3 px-3.5 py-3">
              <div className="min-w-0 flex-1">
                <p className="text-foreground text-sm">Models folder</p>
                <p className="text-muted-foreground text-xs">Where downloaded models are kept.</p>
              </div>
              <Button onClick={() => void openModelsFolder()} size="sm" variant="outline">
                <FolderOpenIcon />
                Open folder
              </Button>
            </div>
          </Card>
        </section>
      )}

      <Collapsible defaultOpen={settings.localApiEnabled}>
        <CollapsibleTrigger className="group/adv -ms-1 flex h-7 items-center gap-1 rounded-md ps-1 pe-2 font-medium text-muted-foreground text-sm outline-none transition-colors duration-150 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring">
          <ChevronRightIcon
            aria-hidden="true"
            className="size-3.5 transition-transform duration-200 ease-snap group-data-[panel-open]/adv:rotate-90"
          />
          Advanced
        </CollapsibleTrigger>
        <CollapsiblePanel>
          {acceleration && (
            <Card className="mt-2 divide-y">
              <div className="px-3.5 py-3">
                <p className="flex flex-wrap items-baseline gap-x-2 text-foreground text-sm">
                  <span>Engine</span>
                  <span className="select-text text-muted-foreground">{acceleration.label}</span>
                </p>
                {acceleration.detail?.trim() && (
                  <p className="mt-0.5 text-pretty text-muted-foreground text-xs leading-relaxed">
                    {acceleration.detail.trim()}
                  </p>
                )}
                <p className="mt-0.5 text-pretty text-muted-foreground text-xs leading-relaxed">
                  Cloudless picks the fastest engine for this computer. Chats with pictures always use llama.cpp.
                </p>
              </div>
              {showMlxControls && onSetInferenceEngine && (
                <div className="flex items-center justify-between gap-3 px-3.5 py-3 narrow:flex-wrap">
                  <div className="min-w-0 flex-1 narrow:basis-full">
                    <p className="text-foreground text-sm">Engine preference</p>
                    <p className="text-muted-foreground text-xs leading-relaxed">
                      Automatic uses Apple MLX for text when it can, and llama.cpp otherwise.
                    </p>
                  </div>
                  <Segmented<EnginePreference>
                    className="max-w-full flex-wrap [&>button]:whitespace-nowrap"
                    label="Engine preference"
                    onChange={(value) => void handleEnginePreference(value)}
                    options={[
                      { value: "auto", label: "Automatic" },
                      { value: "mlx", label: "Apple MLX" },
                      { value: "llama", label: "llama.cpp" },
                    ]}
                    value={enginePreference}
                  />
                </div>
              )}
            </Card>
          )}
          <Card className="mt-2 divide-y">
            <label className="flex cursor-pointer items-center gap-3 px-3.5 py-3">
              <span className="min-w-0 flex-1">
                <span className="block text-foreground text-sm">Web search &amp; page reader</span>
                <span className="block text-pretty text-muted-foreground text-xs leading-relaxed">
                  Lets Cloudless search the web and read public docs when helpful. Turn off for strict offline mode.
                </span>
              </span>
              <Switch
                checked={settings.webAccessEnabled !== false}
                onCheckedChange={(checked) => void onUpdate({ webAccessEnabled: checked })}
              />
            </label>
            <label className="flex cursor-pointer items-center gap-3 px-3.5 py-3">
              <span className="min-w-0 flex-1">
                <span className="block text-foreground text-sm">Local API</span>
                <span className="block text-pretty text-muted-foreground text-xs leading-relaxed">
                  Local apps can send text, tool requests and images to compatible models. The calling app runs its own tools.
                </span>
              </span>
              <Switch
                checked={settings.localApiEnabled}
                onCheckedChange={(checked) => void onUpdate({ localApiEnabled: checked })}
              />
            </label>
            {settings.localApiEnabled && (
              <div className="border-t px-3.5 py-3">
                <p className="text-muted-foreground text-xs">
                  Use this address in any app that works with the OpenAI format.
                </p>
                <div className="mt-2 flex items-center gap-2">
                  <code className="min-w-0 flex-1 select-text truncate rounded-lg border bg-code-surface px-2.5 py-1.5 font-mono text-[0.8125rem] text-foreground">
                    {apiUrl || "…"}
                  </code>
                  <Button
                    disabled={!apiUrl}
                    onClick={() => {
                      void copyText(apiUrl).then((ok) => {
                        if (!ok) return;
                        setCopied(true);
                        window.clearTimeout(copiedTimer.current);
                        copiedTimer.current = window.setTimeout(() => setCopied(false), 1600);
                      });
                    }}
                    size="sm"
                    variant="outline"
                  >
                    {copied ? <CheckIcon className="text-success-foreground" /> : <CopyIcon />}
                    {copied ? "Copied" : "Copy"}
                  </Button>
                </div>
              </div>
            )}
          </Card>
        </CollapsiblePanel>
      </Collapsible>

      {desktopBridge()?.version && !canCheckUpdates && (
        <p className="text-center text-secondary-label text-xs">Cloudless {desktopBridge()?.version}</p>
      )}
    </div>
  );
}

// ─────────────────────────────────── Modal ───────────────────────────────────

export interface SettingsModalProps {
  selectedModelId?: string | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  tab: SettingsTab;
  onTabChange: (tab: SettingsTab) => void;
  setup: SetupStatus | null;
  models: ModelState[];
  imageModels: ImageModelState[];
  /** What Cloudless keeps on disk. Null until the first report arrives. */
  storage: StorageSummary | null;
  /** Live acceleration / engine status from the server. */
  acceleration?: AccelerationInfo | null;
  /** Live model catalog freshness status from the server. */
  catalog?: CatalogStatus | null;
  settings: AppSettings | null;
  onUpdateSettings: (patch: Partial<AppSettings>) => Promise<boolean | void> | void;
  onSetInferenceEngine?: (preference: EnginePreference) => Promise<void> | void;
  onInstallMlx?: () => Promise<void> | void;
  onDownloadModel: (modelId: string) => void;
  onCancelDownload: (modelId: string) => void;
  /** Resolves to false when the model could not be removed. */
  onDeleteModel: (modelId: string) => Promise<unknown> | void;
  onDeleteImageModel: (modelId: string) => Promise<unknown> | void;
  onCleanupStorage: () => Promise<StorageCleanupResult | null>;
  onRefreshStorage: () => Promise<void> | void;
  onRefreshCatalog?: () => Promise<CatalogRefreshResult | null> | void;
  onRerunSetup: () => Promise<void> | void;
  onPauseDownloads: () => Promise<void> | void;
  onResumeDownloads: () => Promise<void> | void;
  /** What the desktop app last said about updates. Null in a browser. */
  update?: UpdateState | null;
  onInstallUpdate?: () => void;
}

export function SettingsModal({
  selectedModelId,
  open,
  onOpenChange,
  tab,
  onTabChange,
  setup,
  models,
  imageModels,
  storage,
  acceleration = null,
  catalog = null,
  settings,
  onUpdateSettings,
  onSetInferenceEngine,
  onInstallMlx,
  onDownloadModel,
  onCancelDownload,
  onDeleteModel,
  onDeleteImageModel,
  onCleanupStorage,
  onRefreshStorage,
  onRefreshCatalog,
  onRerunSetup,
  onPauseDownloads,
  onResumeDownloads,
  update = null,
  onInstallUpdate,
}: SettingsModalProps) {
  const current = TABS.find((entry) => entry.id === tab) ?? TABS[0];
  // In a narrow window the sections sit in a row along the top, leaving the full width for content.
  const narrow = useIsNarrow();
  const contentRef = useRef<HTMLDivElement>(null);
  const tabList = useRef<HTMLDivElement>(null);

  // The row of sections scrolls in a narrow window, so the open one is brought into view.
  useEffect(() => {
    if (!narrow || !open) return;
    tabList.current
      ?.querySelector<HTMLElement>(`[data-section="${tab}"]`)
      ?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [narrow, open, tab]);

  // The voice model shows on the Models tab, so ask the server which one it uses when that tab opens,
  // and again every few seconds while a more accurate model downloads, so the row changes when it lands.
  const [speech, setSpeech] = useState<SpeechStatus | null>(null);
  const speechUpgrading = speech?.upgrading === true;
  useEffect(() => {
    if (!open || tab !== "models") return;
    const controller = new AbortController();
    const load = () => api.getSpeechStatus(controller.signal).then(setSpeech, () => undefined);
    void load();
    const timer = speechUpgrading ? setInterval(load, SPEECH_STATUS_POLL_MS) : undefined;
    return () => {
      clearInterval(timer);
      controller.abort();
    };
  }, [open, tab, speechUpgrading]);

  // Every section shares one scrolling area, so each one opens at its top, not where the last was left.
  useLayoutEffect(() => {
    if (contentRef.current) contentRef.current.scrollTop = 0;
  }, [tab]);

  return (
    <Dialog onOpenChange={onOpenChange} open={open}>
      <DialogPopup
        bottomStickOnMobile={false}
        className="h-[min(38rem,calc(100dvh-3rem))] max-w-[47rem] overflow-hidden"
        closeButtonSize="icon-sm"
        initialFocus={contentRef}
      >
        <Tabs.Root
          className="flex min-h-0 flex-1 narrow:flex-col"
          onValueChange={(value) => onTabChange(value as SettingsTab)}
          orientation={narrow ? "horizontal" : "vertical"}
          value={tab}
        >
          <div className="flex w-48 shrink-0 flex-col border-r bg-sidebar px-2.5 py-4 narrow:w-full narrow:border-r-0 narrow:border-b narrow:px-3 narrow:pt-3 narrow:pb-2.5">
            <DialogTitle className="px-2.5 pb-3 font-semibold text-[0.9375rem] text-foreground leading-none tracking-[-0.02em] narrow:px-1 narrow:pe-9 narrow:pb-2.5">
              Settings
            </DialogTitle>
            <DialogDescription className="sr-only">
              Manage models, storage, appearance, memory, workflows and details about this computer.
            </DialogDescription>
            {/* Six sections don't fit across a narrow window, so the row scrolls sideways there. */}
            <Tabs.List
              className="flex flex-col gap-px narrow:-mx-3 narrow:flex-row narrow:gap-1 narrow:overflow-x-auto narrow:px-3 narrow:[scrollbar-width:none]"
              ref={tabList}
            >
              {TABS.map((entry) => (
                <Tabs.Tab
                  className={cn(
                    "flex h-8 shrink-0 items-center gap-2 whitespace-nowrap rounded-lg px-2.5 text-left text-sm outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                    entry.id === tab
                      ? "bg-foreground/[0.07] font-medium text-foreground"
                      : "text-foreground/80 hover:bg-accent hover:text-foreground",
                  )}
                  data-section={entry.id}
                  key={entry.id}
                  value={entry.id}
                >
                  <entry.icon
                    aria-hidden="true"
                    className={cn("size-4", entry.id === tab ? "text-primary" : "text-muted-foreground")}
                  />
                  {entry.label}
                </Tabs.Tab>
              ))}
            </Tabs.List>
          </div>

          {/* In a narrow window the sections sit under the tabs. Without min-h-0 this pane grows to fit its section and nothing scrolls. */}
          <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
            <div className="flex h-13 shrink-0 items-center border-b ps-6 pe-12 narrow:hidden">
              <h2 className="font-semibold text-[0.9375rem] text-foreground tracking-[-0.015em]">
                {current?.label}
              </h2>
            </div>
            <div
              className="scroll-quiet min-h-0 flex-1 overflow-y-auto px-6 py-5 outline-none narrow:px-4 narrow:py-4"
              ref={contentRef}
              tabIndex={-1}
            >
              {setup && settings ? (
                <>
                  <Tabs.Panel className="outline-none" value="models">
                    <ModelsTab
                      acceleration={acceleration}
                      catalog={catalog}
                      imageModelId={settings.imageModelId ?? null}
                      imageModels={imageModels}
                      models={models}
                      onCancel={onCancelDownload}
                      onChooseImageModel={(imageModelId) => onUpdateSettings({ imageModelId })}
                      onDelete={onDeleteModel}
                      onDownload={onDownloadModel}
                      onOpenComputer={() => onTabChange("computer")}
                      onOpenStorage={() => onTabChange("storage")}
                      onPauseDownloads={onPauseDownloads}
                      onRefreshCatalog={onRefreshCatalog}
                      onRerunSetup={onRerunSetup}
                      onResumeDownloads={onResumeDownloads}
                      selectedModelId={selectedModelId}
                      setup={setup}
                      speech={speech}
                      webAccessEnabled={settings.webAccessEnabled !== false}
                    />
                  </Tabs.Panel>
                  <Tabs.Panel className="outline-none" value="storage">
                    <StorageTab
                      imageModels={imageModels}
                      models={models}
                      onCleanup={onCleanupStorage}
                      onDeleteImageModel={onDeleteImageModel}
                      onDeleteModel={onDeleteModel}
                      onDownloadModel={onDownloadModel}
                      onRefresh={onRefreshStorage}
                      onUpdate={onUpdateSettings}
                      settings={settings}
                      storage={storage}
                    />
                  </Tabs.Panel>
                  <Tabs.Panel className="outline-none" value="appearance">
                    <AppearanceTab onUpdate={onUpdateSettings} settings={settings} />
                  </Tabs.Panel>
                  {/* Read from the server each time they are opened, so they show what a chat just changed. */}
                  <Tabs.Panel className="outline-none" value="memory">
                    <MemoryTab onUpdate={onUpdateSettings} settings={settings} />
                  </Tabs.Panel>
                  <Tabs.Panel className="outline-none" value="workflows">
                    <WorkflowsSection onUpdate={onUpdateSettings} settings={settings} />
                  </Tabs.Panel>
                  <Tabs.Panel className="outline-none" value="computer">
                    <ComputerTab
                      acceleration={acceleration}
                      onInstallMlx={onInstallMlx}
                      onInstallUpdate={() => onInstallUpdate?.()}
                      onSetInferenceEngine={onSetInferenceEngine}
                      onUpdate={onUpdateSettings}
                      settings={settings}
                      setup={setup}
                      update={update}
                    />
                  </Tabs.Panel>
                </>
              ) : (
                <p className="pt-10 text-center text-muted-foreground text-sm">
                  Settings will be here once Cloudless has finished starting.
                </p>
              )}
            </div>
          </div>
        </Tabs.Root>
      </DialogPopup>
    </Dialog>
  );
}
