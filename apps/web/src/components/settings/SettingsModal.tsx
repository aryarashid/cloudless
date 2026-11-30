import { Tabs } from "@base-ui/react/tabs";
import { formatBytes } from "@cloudless/shared";
import type { AppSettings, ModelState, SetupStatus, ThemePreference } from "@cloudless/shared";
import {
  CheckIcon,
  ChevronRightIcon,
  CopyIcon,
  FolderOpenIcon,
  HardDriveIcon,
  LaptopIcon,
  type LucideIcon,
  MonitorIcon,
  MoonIcon,
  PaletteIcon,
  PauseIcon,
  PlayIcon,
  RotateCwIcon,
  SunIcon,
} from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";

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
import { Spinner } from "~/components/ui/spinner";
import { Switch } from "~/components/ui/switch";
import { getLocalApiUrl } from "~/lib/api";
import { useIsNarrow } from "~/lib/hooks";
import {
  downloadDetail,
  downloadFraction,
  isInProgress,
  isInstalled,
  modelLabel,
  modelRole,
  modelSizeLabel,
  modelTagline,
  otherModels,
  percentLabel,
  recommendedModels,
  ROLE_LABEL,
} from "~/lib/models";
import { showError } from "~/lib/toast";
import { cn, copyText, desktopBridge, isDesktop } from "~/lib/utils";

export type SettingsTab = "models" | "appearance" | "computer";

const TABS: readonly { id: SettingsTab; label: string; icon: LucideIcon }[] = [
  { id: "models", label: "Models", icon: HardDriveIcon },
  { id: "appearance", label: "Appearance", icon: PaletteIcon },
  { id: "computer", label: "This Computer", icon: LaptopIcon },
];

// ─────────────────────────────── Shared pieces ───────────────────────────────

function SectionHeading({ title, description }: { title: string; description?: ReactNode }) {
  return (
    <div className="mb-3">
      <h3 className="font-semibold text-foreground text-sm">{title}</h3>
      {description && (
        <p className="mt-0.5 text-pretty text-muted-foreground text-[0.8125rem] leading-relaxed">
          {description}
        </p>
      )}
    </div>
  );
}

function Card({ className, children }: { className?: string; children: ReactNode }) {
  return <div className={cn("overflow-hidden rounded-xl border bg-card", className)}>{children}</div>;
}

// ───────────────────────────────── Models tab ─────────────────────────────────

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
  const fullName = definition.displayName || definition.shortName;
  const tight = memoryGB > 0 && definition.recommendedRamGB > memoryGB;

  let meta: ReactNode = modelSizeLabel(model);
  if (installed) meta = `${modelSizeLabel(model)} · On this computer`;
  else if (paused && !busy && model.downloadedBytes > 0 && model.status !== "error") {
    meta = `${modelSizeLabel(model)} · Paused at ${percentLabel(downloadFraction(model))}`;
  } else if (model.status === "queued") meta = `${modelSizeLabel(model)} · Up next`;
  else if (model.status === "error") {
    meta = <span className="text-destructive-foreground">The download didn't finish</span>;
  } else if (tight) meta = `${modelSizeLabel(model)} · May run slowly here`;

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
          <p className="flex items-baseline gap-1.5">
            <span className="font-medium text-foreground text-sm">{modelLabel(model)}</span>
            {model.recommended ? (
              <span className="truncate text-secondary-label text-xs">{fullName}</span>
            ) : (
              <span className="rounded-full bg-foreground/6 px-1.5 text-[11px] text-muted-foreground leading-4">
                {ROLE_LABEL[role]}
              </span>
            )}
            {model.isActive && (
              <span className="rounded-full bg-primary-soft px-1.5 font-medium text-[11px] text-primary leading-4">
                In use
              </span>
            )}
          </p>
          <p className="truncate text-muted-foreground text-xs leading-4.5">{modelTagline(model)}</p>
          {model.status !== "downloading" && model.status !== "verifying" && (
            <p className="mt-0.5 text-secondary-label text-xs tabular-nums">{meta}</p>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {installed && (
            <Button onClick={() => onRemove(model)} size="sm" variant="ghost-destructive">
              Remove
            </Button>
          )}
          {busy && (
            <Button onClick={() => onCancel(definition.id)} size="sm" variant="outline">
              Cancel
            </Button>
          )}
          {!installed && !busy && (
            <Button onClick={() => onDownload(definition.id)} size="sm" variant="outline">
              {model.status === "error" ? <RotateCwIcon /> : null}
              {model.status === "error"
                ? "Try again"
                : paused && model.downloadedBytes > 0
                  ? "Continue"
                  : "Download"}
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

function ModelsTab({
  setup,
  models,
  onDownload,
  onCancel,
  onDelete,
  onRerunSetup,
  onPauseDownloads,
  onResumeDownloads,
}: {
  setup: SetupStatus;
  models: ModelState[];
  onDownload: (modelId: string) => void;
  onCancel: (modelId: string) => void;
  onDelete: (modelId: string) => Promise<void> | void;
  onRerunSetup: () => Promise<void> | void;
  onPauseDownloads: () => Promise<void> | void;
  onResumeDownloads: () => Promise<void> | void;
}) {
  const [pendingRemove, setPendingRemove] = useState<ModelState | null>(null);
  const [rerunning, setRerunning] = useState(false);
  const paused = Boolean(setup.backgroundDownloadsPaused);
  const trio = recommendedModels(models, setup);
  const library = otherModels(models, setup);
  const memoryGB = setup.hardware?.totalMemoryGB ?? 0;

  const usedBytes = models.reduce((sum, model) => {
    if (isInstalled(model)) return sum + (model.totalBytes || model.definition.sizeBytes);
    return sum + (model.downloadedBytes || 0);
  }, 0);
  const freeBytes = setup.hardware?.freeDiskBytes ?? 0;
  const installedCount = models.filter(isInstalled).length;

  const rerun = async () => {
    setRerunning(true);
    try {
      await onRerunSetup();
    } finally {
      setRerunning(false);
    }
  };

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

      {library.length > 0 && (
        <section>
          <SectionHeading
            description="Other models this computer can run. Download any you'd like to try."
            title="More models"
          />
          <Card>
            <ul className="divide-y">
              {library.map((model) => (
                <ModelRow key={model.definition.id} model={model} {...rowProps} />
              ))}
            </ul>
          </Card>
        </section>
      )}

      <section>
        <SectionHeading title="Storage" />
        <Card className="divide-y">
          <div className="flex items-center gap-3 px-3.5 py-3">
            <HardDriveIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
            <p className="min-w-0 flex-1 text-foreground text-sm">
              {installedCount === 0
                ? "No models downloaded yet"
                : `${installedCount} ${installedCount === 1 ? "model uses" : "models use"} ${formatBytes(usedBytes)}`}
            </p>
            {freeBytes > 0 && (
              <p className="shrink-0 text-muted-foreground text-xs tabular-nums">
                {formatBytes(freeBytes)} free
              </p>
            )}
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
              Your conversations stay, and you can download it again later.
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
      style={{ background: dark ? "#0e0f12" : "#fafafa" }}
    >
      <span className="h-full w-[30%]" style={{ background: dark ? "#141519" : "#f0f0f3" }} />
      <span className="flex flex-1 flex-col justify-end gap-1 p-1.5">
        <span
          className="h-1.5 w-2/5 self-end rounded-full"
          style={{ background: dark ? "#2a2c34" : "#e2e2e8" }}
        />
        <span
          className="h-1.5 w-3/5 rounded-full"
          style={{ background: dark ? "#3a3d47" : "#cfcfd8" }}
        />
        <span className="h-1.5 w-1/3 rounded-full" style={{ background: dark ? "#60a5fa" : "#2563eb" }} />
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

function AppearanceTab({
  settings,
  onUpdate,
}: {
  settings: AppSettings;
  onUpdate: (patch: Partial<AppSettings>) => Promise<void> | void;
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
    if (value === lastSaved.current) return;
    lastSaved.current = value;
    await onUpdate({ systemPrompt: value });
    setSaved(true);
    window.clearTimeout(savedTimer.current);
    savedTimer.current = window.setTimeout(() => setSaved(false), 1800);
  };

  // Saves a moment after typing stops, so nothing is lost if the window closes.
  useEffect(() => {
    if (draft === lastSaved.current) return;
    const timer = window.setTimeout(() => void save(draft), 900);
    return () => window.clearTimeout(timer);
    // `save` reads refs only, so the draft is the one real dependency.
  }, [draft]);

  return (
    <div className="space-y-7">
      <section>
        <SectionHeading title="Theme" />
        <div aria-label="Theme" className="grid grid-cols-3 gap-2.5" role="radiogroup">
          {THEMES.map((theme) => {
            const active = settings.theme === theme.id;
            return (
              <button
                aria-checked={active}
                className={cn(
                  "rounded-xl border bg-card p-2 text-left outline-none transition-[border-color,box-shadow] duration-150 focus-visible:ring-2 focus-visible:ring-ring",
                  active ? "border-primary ring-1 ring-primary" : "hover:border-input",
                )}
                key={theme.id}
                onClick={() => void onUpdate({ theme: theme.id })}
                role="radio"
                type="button"
              >
                <ThemePreview theme={theme.id} />
                <span className="mt-2 flex items-center gap-1.5 px-0.5 text-foreground text-sm">
                  <theme.icon aria-hidden="true" className="size-3.5 text-muted-foreground" />
                  <span className="flex-1 font-medium">{theme.label}</span>
                  {active && <CheckIcon aria-hidden="true" className="size-3.5 text-primary" strokeWidth={2.5} />}
                </span>
              </button>
            );
          })}
        </div>
      </section>

      <section>
        <div className="flex items-start justify-between gap-3">
          <SectionHeading
            description="Optional. Tell Cloudless about yourself or how you'd like it to answer. It applies to every new reply."
            title="Custom instructions"
          />
          <span
            aria-live="polite"
            className={cn(
              "mt-0.5 flex shrink-0 items-center gap-1 text-success-foreground text-xs transition-opacity duration-200",
              saved ? "opacity-100" : "opacity-0",
            )}
          >
            <CheckIcon aria-hidden="true" className="size-3" strokeWidth={2.5} />
            Saved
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

function ComputerTab({
  setup,
  settings,
  onUpdate,
}: {
  setup: SetupStatus;
  settings: AppSettings;
  onUpdate: (patch: Partial<AppSettings>) => Promise<void> | void;
}) {
  const hardware = setup.hardware;
  const [apiUrl, setApiUrl] = useState("");
  const [copied, setCopied] = useState(false);
  const copiedTimer = useRef<number | undefined>(undefined);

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
    hardware?.summary?.trim() || [hardware?.cpuModel, memory].filter(Boolean).join(" · ") || "This computer";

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
                  hardware.cpuCores ? `${hardware.cpuModel} · ${hardware.cpuCores} cores` : hardware.cpuModel
                }
              />
            )}
            {memory && <Fact label="Memory" value={memory} />}
            <Fact
              label="Graphics"
              value={
                accelerated
                  ? `${hardware?.gpuName?.trim() || "Built-in graphics"} · Speeds up replies`
                  : "Replies run on the processor"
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

      {isDesktop && (
        <section>
          <Card>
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
          <Card className="mt-2">
            <label className="flex cursor-pointer items-center gap-3 px-3.5 py-3">
              <span className="min-w-0 flex-1">
                <span className="block text-foreground text-sm">Local API</span>
                <span className="block text-pretty text-muted-foreground text-xs leading-relaxed">
                  Lets other apps on this computer use your models. Nothing is shared outside it.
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

      {desktopBridge()?.version && (
        <p className="text-center text-secondary-label text-xs">Cloudless {desktopBridge()?.version}</p>
      )}
    </div>
  );
}

// ─────────────────────────────────── Modal ───────────────────────────────────

export interface SettingsModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  tab: SettingsTab;
  onTabChange: (tab: SettingsTab) => void;
  setup: SetupStatus | null;
  models: ModelState[];
  settings: AppSettings | null;
  onUpdateSettings: (patch: Partial<AppSettings>) => Promise<void> | void;
  onDownloadModel: (modelId: string) => void;
  onCancelDownload: (modelId: string) => void;
  onDeleteModel: (modelId: string) => Promise<void> | void;
  onRerunSetup: () => Promise<void> | void;
  onPauseDownloads: () => Promise<void> | void;
  onResumeDownloads: () => Promise<void> | void;
}

export function SettingsModal({
  open,
  onOpenChange,
  tab,
  onTabChange,
  setup,
  models,
  settings,
  onUpdateSettings,
  onDownloadModel,
  onCancelDownload,
  onDeleteModel,
  onRerunSetup,
  onPauseDownloads,
  onResumeDownloads,
}: SettingsModalProps) {
  const current = TABS.find((entry) => entry.id === tab) ?? TABS[0];
  // In a narrow window the sections sit in a row along the top, leaving the full width for content.
  const narrow = useIsNarrow();

  return (
    <Dialog onOpenChange={onOpenChange} open={open}>
      <DialogPopup
        bottomStickOnMobile={false}
        className="h-[min(38rem,calc(100dvh-3rem))] max-w-[47rem] overflow-hidden"
        closeButtonSize="icon-sm"
      >
        <Tabs.Root
          className="flex min-h-0 flex-1 narrow:flex-col"
          onValueChange={(value) => onTabChange(value as SettingsTab)}
          orientation={narrow ? "horizontal" : "vertical"}
          value={tab}
        >
          <div className="flex w-48 shrink-0 flex-col border-r bg-sidebar px-2.5 py-4 narrow:w-full narrow:border-r-0 narrow:border-b narrow:px-3 narrow:pt-3 narrow:pb-2.5">
            <DialogTitle className="px-2.5 pb-3 text-base tracking-[-0.015em] narrow:px-1 narrow:pb-2.5">
              Settings
            </DialogTitle>
            <DialogDescription className="sr-only">
              Manage models, appearance and details about this computer.
            </DialogDescription>
            <Tabs.List className="flex flex-col gap-px narrow:flex-row narrow:gap-1">
              {TABS.map((entry) => (
                <Tabs.Tab
                  className={cn(
                    "flex h-8 items-center gap-2 whitespace-nowrap rounded-lg px-2.5 text-left text-sm outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                    entry.id === tab
                      ? "bg-foreground/[0.07] font-medium text-foreground dark:bg-white/[0.08]"
                      : "text-foreground/80 hover:bg-accent hover:text-foreground",
                  )}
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

          <div className="flex min-w-0 flex-1 flex-col bg-background">
            <div className="flex h-13 shrink-0 items-center border-b ps-6 pe-12 narrow:hidden">
              <h2 className="font-semibold text-[0.9375rem] text-foreground tracking-[-0.015em]">
                {current?.label}
              </h2>
            </div>
            <div className="scroll-quiet min-h-0 flex-1 overflow-y-auto px-6 py-5 narrow:px-4 narrow:py-4">
              {setup && settings ? (
                <>
                  <Tabs.Panel className="outline-none" value="models">
                    <ModelsTab
                      models={models}
                      onCancel={onCancelDownload}
                      onDelete={onDeleteModel}
                      onDownload={onDownloadModel}
                      onPauseDownloads={onPauseDownloads}
                      onRerunSetup={onRerunSetup}
                      onResumeDownloads={onResumeDownloads}
                      setup={setup}
                    />
                  </Tabs.Panel>
                  <Tabs.Panel className="outline-none" value="appearance">
                    <AppearanceTab onUpdate={onUpdateSettings} settings={settings} />
                  </Tabs.Panel>
                  <Tabs.Panel className="outline-none" value="computer">
                    <ComputerTab onUpdate={onUpdateSettings} settings={settings} setup={setup} />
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
