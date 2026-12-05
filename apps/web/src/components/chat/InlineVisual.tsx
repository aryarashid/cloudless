import {
  ChartNoAxesColumnIcon,
  CodeXmlIcon,
  DownloadIcon,
  EyeIcon,
  Maximize2Icon,
  PanelRightOpenIcon,
  SparklesIcon,
  XIcon,
} from "lucide-react";
import { memo, useState } from "react";

import { useOpenInWorkbench } from "~/components/workbench/context";
import { Dialog, DialogClose, DialogPopup, DialogTitle } from "~/components/ui/dialog";
import { Segmented } from "~/components/ui/segmented";
import { blockKind, lineCount, visualTitle } from "~/lib/artifacts";
import { safeFileName, saveFile, saveHtmlFile } from "~/lib/download";
import { currentFrameTheme } from "~/lib/frameTheme";
import { buildStandaloneDocument, standaloneSvg } from "~/lib/visualFrame";

import { CodeSurface, CopyButton, HeaderAction } from "./code";
import { VisualFrame } from "./VisualFrame";

type Mode = "visual" | "code";

const MODES = [
  { value: "visual", label: "Visual", icon: <EyeIcon aria-hidden="true" /> },
  { value: "code", label: "Code", icon: <CodeXmlIcon aria-hidden="true" /> },
] as const;

/** Saves a visual as a file that works on its own: a full page, or a namespaced SVG. */
export function downloadVisual(code: string, kind: "viz" | "html" | "svg", title: string): void {
  const stem = safeFileName(title.toLowerCase(), "visual").replace(/\.(html?|svg)$/i, "");
  if (kind === "svg") {
    saveFile(`${stem}.svg`, standaloneSvg(code, currentFrameTheme()), "image/svg+xml");
  } else {
    // Pictures the page borrows from this app are folded in first, so the file opens anywhere.
    void saveHtmlFile(`${stem}.html`, buildStandaloneDocument(code, { kind, title }));
  }
}

/** The label on the button that asks for a cut-off preview to be finished. */
export const FINISH_LABEL = "Finish this";

/** What is sent, as the person's own message, when they ask for a cut-off preview to be finished. */
export function finishPreviewPrompt(title?: string | null): string {
  const name = title?.replace(/\s+/g, " ").trim();
  const subject = name ? `The preview "${name}"` : "The preview";
  return `${subject} was cut off before it finished. Please write it again from the start as one complete version, and keep it short enough to finish.`;
}

/**
 * A chart, diagram or small interactive piece the assistant drew, shown live in the conversation.
 * The frame around it switches between the picture and its source, saves it, opens it larger, and
 * hands it to the Workbench.
 */
export const InlineVisual = memo(function InlineVisual({
  code,
  language,
  title: givenTitle,
  pending = false,
  incomplete = false,
  onAskToFix,
}: {
  code: string;
  language: string;
  title?: string | null;
  /** The block is still being written, so there is nothing whole to run yet. */
  pending?: boolean;
  /** The reply ended before this code block closed, so parts of it may be cut off. */
  incomplete?: boolean;
  /** Sends a request to fix or finish this visual. Must keep its identity between renders. */
  onAskToFix?: (prompt: string) => void;
}) {
  const [finishAsked, setFinishAsked] = useState(false);
  const [mode, setMode] = useState<Mode>("visual");
  const [expanded, setExpanded] = useState(false);
  const openInWorkbench = useOpenInWorkbench();

  const blockType = blockKind(language, code);
  const kind = blockType === "code" ? "viz" : blockType;
  // The name it was given or gives itself. Without one the header shows a stand-in label, which a
  // request to fix or finish it does not quote.
  const ownTitle = givenTitle?.trim() || visualTitle(code) || null;
  const title = ownTitle || "Interactive visual";
  const HeaderIcon = kind === "html" ? CodeXmlIcon : ChartNoAxesColumnIcon;

  if (pending) {
    return (
      <figure className="not-prose my-4 overflow-hidden rounded-2xl border bg-card shadow-surface">
        <div className="studio-sky flex min-h-[7.5rem] flex-col justify-end gap-1 px-4 py-3.5">
          <p className="flex items-center gap-2 font-medium text-foreground text-sm">
            <SparklesIcon aria-hidden="true" className="size-4 text-highlight" />
            Drawing a visual
          </p>
          <p className="text-muted-foreground text-xs tabular-nums">
            {lineCount(code)} {lineCount(code) === 1 ? "line" : "lines"} so far
          </p>
        </div>
      </figure>
    );
  }

  return (
    <figure className="not-prose group/visual my-4 overflow-hidden rounded-2xl border bg-card shadow-surface">
      <figcaption className="flex h-10 select-none items-center gap-2 border-b bg-code-header ps-3 pe-1.5">
        <HeaderIcon aria-hidden="true" className="size-4 shrink-0 text-primary" />
        <span className="min-w-0 flex-1 truncate font-medium text-[0.8125rem] text-foreground" title={title}>
          {title}
        </span>
        <Segmented label="Show" onChange={setMode} options={MODES} value={mode} />
        <div className="flex shrink-0 items-center">
          {openInWorkbench && (
            <HeaderAction iconOnly label="Open in side panel" onClick={() => openInWorkbench(code)}>
              <PanelRightOpenIcon aria-hidden="true" />
            </HeaderAction>
          )}
          <HeaderAction
            iconOnly
            label={kind === "svg" ? "Download SVG" : "Download HTML"}
            onClick={() => downloadVisual(code, kind, title)}
          >
            <DownloadIcon aria-hidden="true" />
          </HeaderAction>
          <HeaderAction iconOnly label="Expand" onClick={() => setExpanded(true)}>
            <Maximize2Icon aria-hidden="true" />
          </HeaderAction>
        </div>
      </figcaption>

      {incomplete && (
        <div
          className="flex items-center justify-between gap-2 border-t border-warning/25 bg-warning/8 px-3 py-1.5 text-warning-foreground text-xs"
          role="status"
        >
          <p className="min-w-0 flex-1">
            This preview was cut off before it finished. Ask to continue or switch to Code to inspect it.
          </p>
          {onAskToFix && !finishAsked && (
            <button
              className="shrink-0 rounded px-1.5 py-0.5 font-medium text-foreground outline-none transition-colors duration-150 hover:bg-foreground/8 focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => {
                // Asked once. The notice stays, since the preview is still cut off.
                setFinishAsked(true);
                onAskToFix(finishPreviewPrompt(ownTitle));
              }}
              type="button"
            >
              {FINISH_LABEL}
            </button>
          )}
        </div>
      )}

      {mode === "visual" ? (
        <VisualFrame askTitle={ownTitle} code={code} kind={kind} onAskToFix={onAskToFix} title={title} />
      ) : (
        <div className="relative bg-code-surface">
          <CopyButton className="absolute end-2 top-2 z-[2] bg-code-surface" text={code} />
          <CodeSurface className="max-h-[38.75rem]" code={code} language={kind === "svg" ? "svg" : "html"} lineNumbers />
        </div>
      )}

      <Dialog onOpenChange={setExpanded} open={expanded}>
        <DialogPopup
          bottomStickOnMobile={false}
          className="h-[min(88vh,60rem)] max-w-[min(76rem,94vw)] overflow-hidden"
          showCloseButton={false}
        >
          <div className="flex h-11 shrink-0 items-center gap-2 border-b ps-4 pe-2">
            <HeaderIcon aria-hidden="true" className="size-4 shrink-0 text-primary" />
            <DialogTitle className="min-w-0 flex-1 truncate font-medium text-sm">{title}</DialogTitle>
            <HeaderAction
              label={kind === "svg" ? "Download SVG" : "Download HTML"}
              onClick={() => downloadVisual(code, kind, title)}
            >
              <DownloadIcon aria-hidden="true" />
            </HeaderAction>
            <DialogClose
              aria-label="Close"
              className="flex size-7 items-center justify-center rounded-md text-muted-foreground outline-none transition-colors duration-150 hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
            >
              <XIcon aria-hidden="true" className="size-4" />
            </DialogClose>
          </div>
          <div className="min-h-0 flex-1 bg-card">
            {/* Mounted only while open, so a closed lightbox costs nothing. */}
            {expanded && <VisualFrame askTitle={ownTitle} code={code} fit="fill" kind={kind} onAskToFix={onAskToFix} title={title} />}
          </div>
        </DialogPopup>
      </Dialog>
    </figure>
  );
});
