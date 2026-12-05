import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { resolveApiUrl } from "~/lib/api";
import { useFrameTheme } from "~/lib/frameTheme";
import { cn } from "~/lib/utils";
import {
  buildFrameDocument,
  clampFrameHeight,
  FRAME_CHANNEL,
  readFrameMessage,
  themeCss,
  type FrameOptions,
} from "~/lib/visualFrame";

/** A sensible height until the page reports its own, so the first paint is close to the last. */
const STARTING_HEIGHT = 280;

/** The longest error text quoted back in a request to fix it. */
const QUOTED_ERROR_MAX = 400;

/** The label on the button that asks for a preview's script error to be fixed. */
export const ASK_TO_FIX_LABEL = "Ask Cloudless to fix this";

/** What is sent, as the person's own message, when they ask for a preview's script error to be fixed. */
export function fixPreviewPrompt(error: string, title?: string | null): string {
  const flat = error.replace(/\s+/g, " ").trim();
  const quoted = flat.length > QUOTED_ERROR_MAX ? `${flat.slice(0, QUOTED_ERROR_MAX).trimEnd()}...` : flat;
  const name = title?.replace(/\s+/g, " ").trim();
  const subject = name ? `The preview "${name}"` : "The preview";
  return `${subject} stopped with this error:\n\n${quoted}\n\nPlease fix it and share the full corrected version.`;
}

/**
 * Runs HTML, CSS, JavaScript or SVG the assistant wrote, live and locked away.
 *
 * The frame gets `sandbox="allow-scripts"` and nothing more. Without `allow-same-origin` its page
 * has an origin of its own, so it cannot reach the app, its storage or its server, and the policy
 * served on `/visual-frame/:id` refuses every network request while allowing inline scripts without
 * inheriting the main app window's `script-src 'self'` CSP. See `visualFrame.ts`.
 */
export function VisualFrame({
  code,
  kind,
  title,
  fit = "content",
  className,
  onAskToFix,
  askTitle,
}: {
  code: string;
  kind: FrameOptions["kind"];
  title: string;
  /** `content` sizes the frame to its page. `fill` takes the height of its container. */
  fit?: "content" | "fill";
  className?: string;
  /** Sends a request to fix the page's script error. The button is offered only when this is given. */
  onAskToFix?: (prompt: string) => void;
  /**
   * The name the request calls this preview by. Pass null when `title` is only a stand-in label,
   * so the request does not quote it. Left out, `title` is used.
   */
  askTitle?: string | null;
}) {
  const theme = useFrameTheme();
  const frame = useRef<HTMLIFrameElement>(null);
  const latestTheme = useRef(theme);
  latestTheme.current = theme;
  const [height, setHeight] = useState(STARTING_HEIGHT);
  const [frameSrc, setFrameSrc] = useState<string | null>(null);
  const [frameError, setFrameError] = useState<string | null>(null);
  const [runtimeError, setRuntimeError] = useState<string | null>(null);
  // One request per page. A page that fails on every tick reports the same error straight after
  // the click, and the strip may come back, but the button does not.
  const [asked, setAsked] = useState(false);
  const [attempt, setAttempt] = useState(0);

  // Built once per piece of code. A theme change is sent to the running page, not rebuilt into a
  // new one, so a chart keeps its state and never flashes when the app goes dark.
  const documentHtml = useMemo(
    () => buildFrameDocument(code, { kind, theme: latestTheme.current, fit, title }),
    [code, kind, fit, title],
  );

  // Register the frame HTML on the local loopback route so the iframe loads from HTTP with its own
  // isolated CSP header instead of inheriting the main window's `script-src 'self'` via srcdoc.
  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    setFrameSrc(null);
    setFrameError(null);
    setRuntimeError(null);
    setAsked(false);
    void fetch(resolveApiUrl("/api/visual-frame"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ html: documentHtml }),
      signal: controller.signal,
    })
      .then(async (response) => {
        if (!response.ok) {
          const detail = await response
            .json()
            .then((body: { error?: unknown }) => (typeof body.error === "string" ? body.error : null))
            .catch(() => null);
          throw new Error(detail || `Preview server returned HTTP ${response.status}.`);
        }
        const payload = (await response.json()) as { url?: unknown };
        if (typeof payload.url !== "string" || !payload.url.startsWith("/visual-frame/")) {
          throw new Error("Invalid visual frame URL.");
        }
        if (active) setFrameSrc(resolveApiUrl(payload.url));
      })
      .catch((error: unknown) => {
        if (!active || controller.signal.aborted) return;
        const message = error instanceof Error && error.message ? error.message : "Could not load the live preview.";
        setFrameError(message);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [documentHtml, attempt]);

  const postTheme = useCallback(() => {
    const next = latestTheme.current;
    frame.current?.contentWindow?.postMessage(
      { channel: FRAME_CHANNEL, type: "theme", css: themeCss(next), dark: next.dark },
      // The page has no origin to name. It checks that the message came from its parent.
      "*",
    );
  }, []);

  useEffect(() => {
    postTheme();
  }, [theme, postTheme]);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      // Only this frame's own page is listened to.
      if (!frame.current || event.source !== frame.current.contentWindow) return;
      const message = readFrameMessage(event.data);
      if (!message) return;
      if (message.type === "ready") postTheme();
      else if (message.type === "height" && fit === "content") setHeight(clampFrameHeight(message.height));
      else if (message.type === "error" && message.message.trim()) setRuntimeError(message.message.trim());
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [fit, postTheme]);

  if (frameError) {
    return (
      <div
        className={cn(
          "flex w-full flex-col items-center justify-center gap-2.5 bg-card px-6 py-8 text-center",
          fit === "fill" ? "h-full" : "min-h-[10rem]",
          className,
        )}
        role="alert"
      >
        <p className="font-medium text-foreground text-sm">Couldn't load the live preview</p>
        <p className="max-w-sm text-pretty text-muted-foreground text-xs leading-relaxed">
          {frameError} Switch to Code above to inspect or download the source.
        </p>
        <button
          className="mt-1 inline-flex h-7 items-center rounded-lg border bg-background px-2.5 font-medium text-foreground text-xs transition-colors hover:bg-accent active:scale-[0.96]"
          onClick={() => setAttempt((count) => count + 1)}
          type="button"
        >
          Try again
        </button>
      </div>
    );
  }

  return (
    <div className={cn("relative w-full", fit === "fill" && "flex h-full flex-col")}>
      <iframe
        className={cn(
          "block w-full border-0 bg-card",
          fit === "content" ? "transition-[height] duration-200 ease-snap" : "min-h-0 flex-1",
          className,
        )}
        ref={frame}
        referrerPolicy="no-referrer"
        sandbox="allow-scripts"
        src={frameSrc ?? undefined}
        style={fit === "content" ? { height } : undefined}
        title={title}
      />
      {runtimeError && (
        <div
          className="flex items-center justify-between gap-2 border-t border-destructive/20 bg-destructive/6 px-3 py-1.5 text-xs"
          role="status"
        >
          <p className="min-w-0 flex-1 truncate text-destructive-foreground" title={runtimeError}>
            Preview script error: {runtimeError}
          </p>
          {onAskToFix && !asked && (
            <button
              className="shrink-0 rounded px-1.5 py-0.5 font-medium text-foreground outline-none transition-colors duration-150 hover:bg-foreground/8 focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => {
                // Put away first, so a second click cannot ask twice.
                setRuntimeError(null);
                setAsked(true);
                onAskToFix(fixPreviewPrompt(runtimeError, askTitle === undefined ? title : askTitle));
              }}
              type="button"
            >
              {ASK_TO_FIX_LABEL}
            </button>
          )}
          <button
            className="shrink-0 rounded px-1.5 py-0.5 font-medium text-muted-foreground hover:bg-foreground/8 hover:text-foreground"
            onClick={() => setRuntimeError(null)}
            type="button"
          >
            Dismiss
          </button>
        </div>
      )}
    </div>
  );
}
