import type { ModelState, SetupStatus } from "@cloudless/shared";
import { ArrowDownToLineIcon, CheckIcon, ChevronDownIcon, RotateCwIcon, SlidersHorizontalIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { AutoGlyph, RoleGlyph } from "~/components/brand/CloudlessMark";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "~/components/ui/menu";
import { ProgressRing } from "~/components/ui/progress";
import { Spinner } from "~/components/ui/spinner";
import {
  activeDownload,
  AUTO_LABEL,
  AUTO_TAGLINE,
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
import { cn } from "~/lib/utils";

function RowStatus({ model, selected }: { model: ModelState; selected: boolean }): ReactNode {
  if (model.isLoading) {
    return <Spinner aria-label="Warming up" size="sm" tone="muted" />;
  }
  if (selected) {
    return <CheckIcon aria-label="Selected" className="size-4 text-primary" strokeWidth={2.5} />;
  }
  if (model.status === "downloading" || model.status === "verifying") {
    return (
      <span className="flex items-center gap-1.5 text-muted-foreground text-xs tabular-nums">
        {model.status === "verifying" ? "Finishing" : percentLabel(downloadFraction(model))}
        <ProgressRing value={downloadFraction(model)} />
      </span>
    );
  }
  if (model.status === "queued") {
    return <span className="text-muted-foreground text-xs">Up next</span>;
  }
  if (model.status === "error") {
    return (
      <span className="flex items-center gap-1 text-destructive-foreground text-xs">
        <RotateCwIcon aria-hidden="true" className="size-3" />
        Try again
      </span>
    );
  }
  if (!isInstalled(model)) {
    return (
      <span className="flex items-center gap-1 rounded-full border px-2 py-0.5 text-muted-foreground text-xs">
        <ArrowDownToLineIcon aria-hidden="true" className="size-3" />
        {modelSizeLabel(model)}
      </span>
    );
  }
  return null;
}

function ModelRow({
  model,
  selected,
  onSelect,
  onDownload,
}: {
  model: ModelState;
  selected: boolean;
  onSelect: (model: ModelState) => void;
  onDownload: (model: ModelState) => void;
}) {
  const installed = isInstalled(model);
  const busy = isInProgress(model);
  const role = modelRole(model);
  const name = model.definition.shortName || model.definition.displayName;

  return (
    // No aria-label: the row's own text names it, including whether it is selected, still
    // downloading or needs a download. A label would replace all of that.
    <MenuItem
      className="h-auto min-h-0 gap-3 rounded-lg px-2 py-2 sm:min-h-0"
      // Choosing a ready model closes the menu. Starting a download keeps it open to show progress.
      closeOnClick={installed}
      onClick={() => {
        if (installed) onSelect(model);
        else if (!busy) onDownload(model);
      }}
    >
      <span
        className={cn(
          "flex size-8 shrink-0 items-center justify-center rounded-full transition-colors duration-150",
          selected ? "bg-primary-soft text-primary" : "bg-foreground/5 text-muted-foreground",
        )}
      >
        <RoleGlyph role={role} />
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex items-baseline gap-1.5">
          <span className={cn("font-medium text-foreground text-sm leading-5", !installed && "text-foreground/80")}>
            {modelLabel(model)}
          </span>
          {model.recommended ? (
            <span className="truncate text-secondary-label text-xs">{name}</span>
          ) : (
            <span className="rounded-full bg-foreground/6 px-1.5 text-[11px] text-muted-foreground leading-4">
              {ROLE_LABEL[role]}
            </span>
          )}
        </span>
        <span className="block whitespace-normal text-pretty text-muted-foreground text-xs leading-4.5">
          {modelTagline(model)}
        </span>
      </span>
      <span className="flex shrink-0 items-center">
        <RowStatus model={model} selected={selected} />
      </span>
    </MenuItem>
  );
}

export interface ModelSelectorProps {
  models: ModelState[];
  setup: SetupStatus | null;
  /** The app picks the model for each message. No one model is pinned. */
  auto: boolean;
  /** The pinned model. Null while Auto is on. */
  selectedId: string | null;
  onSelectAuto: () => void;
  onSelect: (model: ModelState) => void;
  onDownload: (model: ModelState) => void;
  onManage: () => void;
}

/** The pill in the composer: shows the model in use and opens the short list to switch. */
export function ModelSelector({
  models,
  setup,
  auto,
  selectedId,
  onSelectAuto,
  onSelect,
  onDownload,
  onManage,
}: ModelSelectorProps) {
  const [open, setOpen] = useState(false);
  const trio = recommendedModels(models, setup);
  // Beyond the trio, list only what the person already has or is fetching. The rest lives in Settings.
  const extras = otherModels(models, setup).filter((model) => isInstalled(model) || isInProgress(model));
  const hasInstalled = models.some(isInstalled);
  const downloading = !hasInstalled ? activeDownload(models) : undefined;
  const selected = auto ? undefined : models.find((model) => model.definition.id === selectedId);
  const effectiveAuto = auto && hasInstalled;
  const pillLabel = effectiveAuto
    ? AUTO_LABEL
    : selected
      ? modelLabel(selected)
      : downloading
        ? `Downloading ${percentLabel(downloadFraction(downloading))}`
        : "Download a model";
  const triggerLabel =
    effectiveAuto || selected
      ? `Model: ${pillLabel}. Change model`
      : downloading
        ? `Model: ${pillLabel}. Open model list`
        : "No model installed. Download a model";

  return (
    <Menu onOpenChange={setOpen} open={open}>
      <MenuTrigger
        aria-label={triggerLabel}
        className={cn(
          "group/pill flex h-8 items-center gap-1.5 rounded-[12px] ps-2 pe-2.5 font-medium text-foreground text-sm outline-none transition-[background-color,scale] duration-150 hover:bg-accent active:scale-[0.96] focus-visible:ring-2 focus-visible:ring-ring",
          open && "bg-accent",
        )}
      >
        {effectiveAuto ? (
          <AutoGlyph className="text-primary" />
        ) : selected ? (
          <RoleGlyph className="text-primary" role={modelRole(selected)} />
        ) : downloading ? (
          <ProgressRing value={downloadFraction(downloading)} />
        ) : (
          <ArrowDownToLineIcon aria-hidden="true" className="size-3.5 text-muted-foreground" />
        )}
        <span className="max-w-40 truncate tabular-nums">{pillLabel}</span>
        <ChevronDownIcon
          aria-hidden="true"
          className={cn(
            "size-3.5 text-muted-foreground transition-transform duration-150",
            open && "rotate-180",
          )}
        />
      </MenuTrigger>

      <MenuPopup align="start" className="w-[22.5rem] rounded-xl" side="top" sideOffset={8}>
        <MenuItem
          className="h-auto min-h-0 gap-3 rounded-lg px-2 py-2 sm:min-h-0"
          onClick={onSelectAuto}
        >
          <span
            className={cn(
              "flex size-8 shrink-0 items-center justify-center rounded-full transition-colors duration-150",
              effectiveAuto ? "bg-primary-soft text-primary" : "bg-foreground/5 text-muted-foreground",
            )}
          >
            <AutoGlyph />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block font-medium text-foreground text-sm leading-5">{AUTO_LABEL}</span>
            <span className="block whitespace-normal text-pretty text-muted-foreground text-xs leading-4.5">{AUTO_TAGLINE}</span>
          </span>
          {effectiveAuto && (
            <span className="flex shrink-0 items-center">
              <CheckIcon aria-label="Selected" className="size-4 text-primary" strokeWidth={2.5} />
            </span>
          )}
        </MenuItem>
        <MenuSeparator />
        <p className="px-2 pt-1 pb-1 font-medium text-[11px] text-secondary-label tracking-[0.02em]">
          Or always use one
        </p>
        {trio.map((model) => (
          <ModelRow
            key={model.definition.id}
            model={model}
            onDownload={onDownload}
            onSelect={onSelect}
            selected={model.definition.id === selectedId}
          />
        ))}

        {extras.length > 0 && (
          <>
            <MenuSeparator />
            <p className="px-2 pt-1 pb-1 font-medium text-[11px] text-secondary-label tracking-[0.02em]">
              Also on this computer
            </p>
            {extras.map((model) => (
              <ModelRow
                key={model.definition.id}
                model={model}
                onDownload={onDownload}
                onSelect={onSelect}
                selected={model.definition.id === selectedId}
              />
            ))}
          </>
        )}

        <MenuSeparator />
        <MenuItem className="gap-2 rounded-lg px-2 text-muted-foreground" onClick={onManage}>
          <SlidersHorizontalIcon />
          Manage models…
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
}
