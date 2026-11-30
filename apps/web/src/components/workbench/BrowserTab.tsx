import type { BrowserPreviewSnapshot } from "@cloudless/shared";
import { AlertCircleIcon, GlobeIcon, MonitorIcon, RotateCwIcon, SmartphoneIcon } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import { HeaderAction } from "~/components/chat/code";
import { Button } from "~/components/ui/button";
import { Segmented, type SegmentedOption } from "~/components/ui/segmented";
import { Spinner } from "~/components/ui/spinner";
import { ApiError, api, isAbortError, resolveApiUrl } from "~/lib/api";
import {
  PREVIEW_SIZES,
  createRecoveryLatch,
  isBrowserMissing,
  isNothingOpen,
  latestPreview,
  pageProblems,
  previewAddress,
  previewProblem,
  previewSizeOf,
  rememberPreview,
  useLatestPreview,
  type PreviewSize,
} from "~/lib/preview";
import { cn, errorMessage } from "~/lib/utils";

import { EmptyPane } from "./EmptyPane";

const SIZES: readonly SegmentedOption<PreviewSize>[] = [
  { value: "desktop", label: "Desktop", icon: <MonitorIcon aria-hidden="true" /> },
  { value: "mobile", label: "Mobile", icon: <SmartphoneIcon aria-hidden="true" /> },
];

type Work = "open" | "reload" | "resize" | "look";

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/**
 * A real browser page beside the chat. Type an address to look at it, or watch the page a reply
 * opened while it worked. There is one page for the whole app, so both show the same thing.
 */
export function BrowserTab() {
  const snapshot = useLatestPreview();
  // Null until it is known whether this copy of Cloudless has a browser to drive.
  const [missing, setMissing] = useState<boolean | null>(snapshot ? snapshot.mode !== "chromium" : null);
  const [work, setWork] = useState<Work | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [typed, setTyped] = useState<string | null>(null);
  const [wanted, setWanted] = useState<PreviewSize>("desktop");
  const [showProblems, setShowProblems] = useState(false);
  const [lostPicture, setLostPicture] = useState<string | null>(null);
  // The page is shared with whatever a reply is doing, so only one request goes out at a time.
  const inFlight = useRef(false);
  // One automatic retake after a picture fails to show, and no more until one loads or the person acts.
  const [recovery] = useState(createRecoveryLatch);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const run = async (
    kind: Work,
    action: () => Promise<BrowserPreviewSnapshot>,
    { quiet = false } = {},
  ) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setWork(kind);
    if (!quiet) setProblem(null);
    try {
      rememberPreview(await action());
      if (!alive.current) return;
      setMissing(false);
      // The address follows the page again once it has been opened. Anything else leaves what was typed.
      if (kind === "open") setTyped(null);
    } catch (error) {
      if (isAbortError(error) || !alive.current) return;
      const message = errorMessage(error, "");
      if (isBrowserMissing(message, error instanceof ApiError ? error.status : 0)) setMissing(true);
      else if (isNothingOpen(message)) {
        // The page was closed since it was last seen.
        setMissing(false);
        rememberPreview(null);
      } else {
        setMissing((current) => current ?? false);
        if (!quiet) setProblem(previewProblem(message));
        // A page that fails to load closes the old one, but an address that was refused leaves it
        // open. So look again and show whichever is true.
        if (kind === "open") {
          try {
            rememberPreview(await api.previewSnapshot());
          } catch (again) {
            if (isNothingOpen(errorMessage(again, ""))) rememberPreview(null);
          }
        }
      }
    } finally {
      inFlight.current = false;
      if (alive.current) setWork(null);
    }
  };

  // With nothing on hand, look once for a page that is already open. Finding none is the normal case.
  useEffect(() => {
    if (latestPreview()) return;
    void run("look", () => api.previewSnapshot(), { quiet: true });
    // Once, when the tab appears. `run` only touches refs and setters.
  }, []);

  const live = snapshot?.mode === "chromium";
  const size = live ? previewSizeOf(snapshot) : wanted;
  const address = typed ?? snapshot?.url ?? "";
  const problems = useMemo(() => (snapshot ? pageProblems(snapshot) : []), [snapshot]);
  const picture = snapshot?.screenshotUrl && snapshot.screenshotUrl !== lostPicture ? snapshot.screenshotUrl : null;
  const canBrowse = missing === false || live;

  const go = () => {
    const target = previewAddress(address);
    if (!target) {
      setProblem("That doesn't look like a web address.");
      return;
    }
    setShowProblems(false);
    recovery.reset();
    void run("open", () => api.previewOpen(target, PREVIEW_SIZES[size]));
  };

  const changeSize = (next: PreviewSize) => {
    setWanted(next);
    if (!live) return;
    recovery.reset();
    void run("resize", () => api.previewResize(PREVIEW_SIZES[next]));
  };

  const reload = () => {
    recovery.reset();
    void run("reload", () => api.previewReload());
  };

  // Only the newest pictures are kept, so an old one can be gone. Take a new one, once. Each new
  // picture has a new address, so the limit is on the retakes, not on any one address: a second
  // failure in a row stops here and waits for the person to reload.
  const pictureFailed = (url: string) => {
    if (inFlight.current || !recovery.tryRecover()) {
      setLostPicture(url);
      return;
    }
    void run("look", () => api.previewSnapshot(), { quiet: true }).then(() => {
      // The retake changed nothing, so the picture that failed is all there is.
      if (alive.current && latestPreview()?.screenshotUrl === url) setLostPicture(url);
    });
  };

  return (
    <>
      {canBrowse && (
        <form
          className="flex shrink-0 items-center gap-1.5 px-3 pb-2"
          onSubmit={(event) => {
            event.preventDefault();
            go();
          }}
        >
          <div className="flex h-7 min-w-0 flex-1 items-center gap-1.5 rounded-lg border bg-card ps-2.5 pe-0.5 transition-[border-color] duration-150 focus-within:border-primary/40">
            <GlobeIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
            <input
              aria-label="Address"
              autoCapitalize="off"
              autoComplete="off"
              autoCorrect="off"
              className="min-w-0 flex-1 bg-transparent text-[0.78125rem] text-foreground outline-none placeholder:text-placeholder"
              inputMode="url"
              onChange={(event) => setTyped(event.target.value)}
              placeholder="localhost:3000 or a web address"
              spellCheck={false}
              type="text"
              value={address}
            />
            {live && (
              <HeaderAction
                iconOnly
                label="Reload"
                onClick={reload}
              >
                <RotateCwIcon aria-hidden="true" className={cn(work === "reload" && "animate-spin")} />
              </HeaderAction>
            )}
          </div>
          <Button disabled={!address.trim() || work !== null} size="xs" type="submit">
            {work === "open" && <Spinner size="xs" />}
            Go
          </Button>
        </form>
      )}

      {(snapshot || canBrowse) && (
        <div className="flex h-7 shrink-0 items-center gap-1.5 ps-4 pe-2.5 pb-1.5">
          <p
            aria-live="polite"
            className={cn(
              "min-w-0 flex-1 truncate text-xs",
              problem ? "text-destructive-foreground" : "text-muted-foreground",
            )}
            title={problem ?? snapshot?.title}
          >
            {problem ?? (snapshot ? snapshot.title.trim() || hostOf(snapshot.url) : "")}
          </p>
          {problems.length > 0 && (
            <button
              aria-expanded={showProblems}
              className="flex h-5 shrink-0 items-center gap-1 rounded-full bg-warning-surface px-1.5 font-medium text-[11px] text-warning-foreground outline-none transition-opacity duration-150 hover:opacity-80 focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => setShowProblems((current) => !current)}
              type="button"
            >
              <AlertCircleIcon aria-hidden="true" className="size-3" />
              <span className="tabular-nums">
                {problems.length} {problems.length === 1 ? "error" : "errors"}
              </span>
            </button>
          )}
          {canBrowse && <Segmented label="Page size" onChange={changeSize} options={SIZES} size="xs" value={size} />}
        </div>
      )}

      {showProblems && problems.length > 0 && (
        <ul
          aria-label="Errors on this page"
          className="scroll-quiet mx-3 mb-2 max-h-40 shrink-0 animate-fade overflow-y-auto rounded-xl border bg-card px-3 py-2"
        >
          {problems.map((entry, index) => (
            // The same message can be logged twice, so its place in the list is part of its name.
            <li className="flex gap-2.5 py-0.5 text-xs leading-5" key={`${index}:${entry.text}`}>
              <span className="w-14 shrink-0 text-secondary-label">{entry.kind}</span>
              <span className="min-w-0 select-text font-mono text-[0.71875rem] text-foreground [overflow-wrap:anywhere]">
                {entry.text}
              </span>
            </li>
          ))}
        </ul>
      )}

      {snapshot && picture ? (
        <div className="scroll-quiet mx-3 mb-3 flex min-h-0 flex-1 justify-center overflow-auto rounded-xl border bg-inset">
          <img
            alt={`The page ${snapshot.title.trim() || hostOf(snapshot.url)}`}
            className={cn(
              "block h-auto self-start bg-card transition-opacity duration-150",
              size === "mobile"
                ? "my-3 w-[24.375rem] max-w-[calc(100%-1.5rem)] rounded-[1.5rem] border shadow-surface"
                : "w-full",
              work !== null && work !== "look" && "opacity-60",
            )}
            draggable={false}
            height={snapshot.height || undefined}
            onError={() => pictureFailed(picture)}
            onLoad={recovery.reset}
            src={resolveApiUrl(picture)}
            width={snapshot.width || undefined}
          />
        </div>
      ) : snapshot ? (
        <div className="scroll-quiet mx-3 mb-3 min-h-0 flex-1 overflow-y-auto rounded-xl border bg-card px-4 py-3.5">
          <p className="text-secondary-label text-xs">
            {live
              ? "The picture of this page is gone. Reload to take a new one."
              : "This page was checked without a browser, so there is no picture of it."}
          </p>
          {snapshot.textPreview.trim() && (
            <p className="mt-2.5 select-text whitespace-pre-wrap text-[0.8125rem] text-foreground/85 leading-relaxed [overflow-wrap:anywhere]">
              {snapshot.textPreview.trim()}
            </p>
          )}
        </div>
      ) : missing === null ? (
        <div className="flex min-h-0 flex-1 items-center justify-center">
          <Spinner className="text-muted-foreground" size="md" />
        </div>
      ) : missing ? (
        <EmptyPane icon={<MonitorIcon aria-hidden="true" />} title="The browser is part of the desktop app">
          Open Cloudless on your computer to look at live pages here.
        </EmptyPane>
      ) : (
        <EmptyPane icon={<GlobeIcon aria-hidden="true" />} title="Open a page">
          Type an address above to see it here. A page that Cloudless opens while it works shows up here too.
        </EmptyPane>
      )}
    </>
  );
}
