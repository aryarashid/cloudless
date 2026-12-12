import type { GeneratedImage } from "@cloudless/shared";
import { DownloadIcon, ImageOffIcon, Maximize2Icon, RotateCwIcon, SparklesIcon, XIcon } from "lucide-react";
import { memo, useState } from "react";

import { Button } from "~/components/ui/button";
import { Dialog, DialogClose, DialogDescription, DialogPopup, DialogTitle } from "~/components/ui/dialog";
import { IconButton } from "~/components/ui/icon-button";
import { ProgressBar } from "~/components/ui/progress";
import { Spinner } from "~/components/ui/spinner";
import { api, resolveApiUrl } from "~/lib/api";
import type { ImageProgress } from "~/lib/chatStore";
import { safeFileName, saveFile } from "~/lib/download";
import { useElapsedSeconds } from "~/lib/hooks";
import { formatElapsed } from "~/lib/runActivity";
import { showError } from "~/lib/toast";
import { cn, errorMessage } from "~/lib/utils";

/** "2.1s" for a quick picture, "1m 12s" for a slow one. */
function formatPaintTime(milliseconds: number): string {
  const seconds = milliseconds / 1000;
  if (seconds < 10) return `${seconds.toFixed(1)}s`;
  const rounded = Math.round(seconds);
  if (rounded < 60) return `${rounded}s`;
  const minutes = Math.floor(rounded / 60);
  const rest = rounded % 60;
  return rest > 0 ? `${minutes}m ${rest}s` : `${minutes}m`;
}

/** "Created locally, Clear Studio, 2.1s" */
export function imageCaption(image: GeneratedImage): string {
  return [
    "Created locally",
    image.modelName?.trim() || null,
    image.durationMs !== null && image.durationMs > 0 ? formatPaintTime(image.durationMs) : null,
  ]
    .filter(Boolean)
    .join(", ");
}

const saving = new Set<string>();

async function savePng(image: GeneratedImage): Promise<void> {
  if (saving.has(image.id)) return;
  saving.add(image.id);
  try {
    // Fetched first: a download link cannot save a file that lives on another origin.
    const blob = await api.fetchImage(image.url);
    const stem = safeFileName(image.prompt.toLowerCase().slice(0, 60), "cloudless-image").replace(/\.+$/, "");
    saveFile(`${stem}.png`, blob);
  } catch (error) {
    showError(errorMessage(error, "That image couldn't be saved. Please try again."));
  } finally {
    saving.delete(image.id);
  }
}

const ratioOf = (width: number, height: number): number => (width > 0 && height > 0 ? width / height : 1);

/** How wide the matted frame is. Wide pictures may run wider, tall ones are held to a comfortable height. */
function cardStyle(width: number, height: number): React.CSSProperties {
  const ratio = ratioOf(width, height);
  const maxWidth = ratio >= 1.2 ? 34 : ratio >= 0.9 ? 26 : 20;
  return { width: `min(100%, ${maxWidth}rem)` };
}

/** Keeps a picture's own proportions inside the frame, before and after it loads. */
const frameStyle = (width: number, height: number): React.CSSProperties => ({
  aspectRatio: String(ratioOf(width, height)),
});

/** A picture made on this computer, matted like a print, with what can be done to it underneath. */
export const ImageCard = memo(function ImageCard({
  image,
  onRegenerate,
}: {
  image: GeneratedImage;
  /** Offered on the latest reply only. */
  onRegenerate?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [failed, setFailed] = useState(false);
  const source = resolveApiUrl(image.url);
  const caption = imageCaption(image);

  return (
    <figure className="group/image max-w-full animate-fade" style={cardStyle(image.width, image.height)}>
      <div className="rounded-[1.125rem] border bg-card p-1.5 shadow-surface">
        {failed ? (
          <div
            className="flex w-full flex-col items-center justify-center gap-2 rounded-xl bg-inset px-6 text-center text-muted-foreground text-sm"
            style={frameStyle(image.width, image.height)}
          >
            <ImageOffIcon aria-hidden="true" className="size-5" />
            This image is no longer on this computer.
          </div>
        ) : (
          <button
            aria-label="View image larger"
            className="relative block w-full cursor-zoom-in overflow-hidden rounded-xl outline-none transition-[scale] duration-200 ease-snap active:scale-[0.96] focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-card"
            onClick={() => setOpen(true)}
            style={frameStyle(image.width, image.height)}
            type="button"
          >
            <img
              alt={image.prompt}
              className="studio-sky block size-full rounded-xl object-cover outline outline-1 -outline-offset-1 outline-black/10 dark:outline-white/10"
              decoding="async"
              draggable={false}
              height={image.height}
              onError={() => setFailed(true)}
              src={source}
              width={image.width}
            />
          </button>
        )}
      </div>

      <figcaption className="mt-1.5 flex min-h-7 items-center gap-0.5 ps-1.5">
        <span className="me-1.5 min-w-0 flex-1 truncate text-secondary-label text-xs tabular-nums">{caption}</span>
        {!failed && (
          <>
            <IconButton label="Save PNG" onClick={() => void savePng(image)} size="icon-xs" variant="ghost-muted">
              <DownloadIcon />
            </IconButton>
            <IconButton label="View larger" onClick={() => setOpen(true)} size="icon-xs" variant="ghost-muted">
              <Maximize2Icon />
            </IconButton>
          </>
        )}
        {onRegenerate && (
          <IconButton label="Regenerate" onClick={onRegenerate} size="icon-xs" variant="ghost-muted">
            <RotateCwIcon />
          </IconButton>
        )}
      </figcaption>

      <Dialog onOpenChange={setOpen} open={open}>
        <DialogPopup bottomStickOnMobile={false} showCloseButton={false} variant="media">
          <DialogTitle className="sr-only">Generated image</DialogTitle>
          <div className="flex max-h-[92vh] max-w-[92vw] flex-col items-center gap-3">
            {open && (
              <img
                alt={image.prompt}
                className="min-h-0 max-w-full flex-1 rounded-xl object-contain shadow-2xl"
                src={source}
                style={{ maxHeight: "calc(92vh - 5.5rem)" }}
              />
            )}
            <div className="flex w-full max-w-[44rem] items-center gap-3 rounded-2xl bg-black/65 py-2 ps-4 pe-2 ring-1 ring-white/15">
              <div className="min-w-0 flex-1">
                <DialogDescription className="line-clamp-2 select-text text-[0.8125rem] text-white/90 leading-snug">
                  {image.prompt}
                </DialogDescription>
                <p className="mt-0.5 flex items-center gap-2 truncate text-[11px] text-white/55 tabular-nums">
                  <span>{caption}</span>
                  <span className="font-mono">{image.width} × {image.height}</span>
                </p>
              </div>
              <Button
                className="shrink-0 border-white/20 bg-white/12 text-white hover:bg-white/20"
                onClick={() => void savePng(image)}
                size="sm"
                variant="ghost"
              >
                <DownloadIcon />
                Save PNG
              </Button>
              <DialogClose
                aria-label="Close"
                className="flex size-8 shrink-0 items-center justify-center rounded-full text-white/80 outline-none transition-colors duration-150 hover:bg-white/12 hover:text-white focus-visible:ring-2 focus-visible:ring-white"
              >
                <XIcon aria-hidden="true" className="size-4" />
              </DialogClose>
            </div>
          </div>
        </DialogPopup>
      </Dialog>
    </figure>
  );
});

const STAGE_LABELS: Record<ImageProgress["stage"], string> = {
  preparing_engine: "Preparing local image studio",
  downloading_model: "Downloading picture model",
  generating: "Painting your image",
};

/** The frame a picture will hang in, shown while it is being made, with how far along it is. */
export function ImagePlaceholder({ progress }: { progress: ImageProgress | null }) {
  const elapsed = useElapsedSeconds(progress?.startedAt ?? null, !!progress);
  const stage = progress?.stage ?? "preparing_engine";
  const fraction = progress?.progress ?? null;
  const percent = fraction === null ? null : Math.round(fraction * 100);
  const label = `${STAGE_LABELS[stage]}…`;
  const detail = progress?.detail?.trim();

  return (
    <figure className="w-[min(100%,26rem)] animate-fade">
      <div className="rounded-[1.125rem] border bg-card p-1.5 shadow-surface">
        <div className="studio-sky relative flex aspect-square flex-col justify-end overflow-hidden rounded-xl p-4 ring-1 ring-foreground/6 ring-inset">
          {/* The mark's own horizon, waiting for a picture to rise over it. */}
          <svg
            aria-hidden="true"
            className="absolute inset-x-0 top-[30%] mx-auto w-[46%] text-foreground/[0.07]"
            fill="none"
            viewBox="0 0 120 70"
          >
            <circle cx="60" cy="38" fill="var(--horizon-sun)" r="22" />
            <path d="M6 48h108M26 58h68" stroke="currentColor" strokeLinecap="round" strokeWidth="3" />
          </svg>
          <div className="relative">
            <p className="flex items-center gap-2 font-medium text-[0.9375rem] text-foreground">
              {stage === "generating" ? (
                <SparklesIcon aria-hidden="true" className="size-4 shrink-0 text-highlight" />
              ) : (
                <Spinner aria-hidden="true" className="shrink-0 text-highlight" size="md" />
              )}
              <span className="min-w-0" role="status">{label}</span>
              {percent !== null && (
                // The bar below carries the number. Read aloud here, it would repeat the whole line at every percent.
                <span aria-hidden="true" className="ms-auto shrink-0 text-muted-foreground text-sm tabular-nums">{percent}%</span>
              )}
            </p>
            {detail && <p className="mt-1 text-muted-foreground text-xs [overflow-wrap:anywhere]">{detail}</p>}
            {fraction !== null && (
              <ProgressBar
                className="mt-3 h-1 bg-foreground/10 [&>div]:bg-highlight"
                label={STAGE_LABELS[stage]}
                value={fraction}
              />
            )}
          </div>
        </div>
      </div>
      <figcaption className="mt-1.5 flex min-h-7 flex-wrap items-center gap-2 px-1.5 text-secondary-label text-xs">
        <span className="min-w-0 [overflow-wrap:anywhere]">{progress?.modelName || "Local image studio"}</span>
        {progress && (
          <span className="ms-auto shrink-0 tabular-nums" role="timer">
            {formatElapsed(elapsed * 1000)} elapsed
          </span>
        )}
      </figcaption>
    </figure>
  );
}
