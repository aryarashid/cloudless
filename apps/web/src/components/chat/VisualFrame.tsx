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
}: {
  code: string;
  kind: FrameOptions["kind"];
  title: string;
  /** `content` sizes the frame to its page. `fill` takes the height of its container. */
  fit?: "content" | "fill";
  className?: string;
}) {
  const theme = useFrameTheme();
  const frame = useRef<HTMLIFrameElement>(null);
  const latestTheme = useRef(theme);
  latestTheme.current = theme;
  const [height, setHeight] = useState(STARTING_HEIGHT);
  const [frameSrc, setFrameSrc] = useState<string | null>(null);
  const [fallbackSrcDoc, setFallbackSrcDoc] = useState<string | null>(null);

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
    setFallbackSrcDoc(null);
    void fetch(resolveApiUrl("/api/visual-frame"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ html: documentHtml }),
      signal: controller.signal,
    })
      .then(async (response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const payload = (await response.json()) as { url?: unknown };
        if (typeof payload.url !== "string" || !payload.url.startsWith("/visual-frame/")) {
          throw new Error("Invalid visual frame URL.");
        }
        if (active) setFrameSrc(resolveApiUrl(payload.url));
      })
      .catch(() => {
        if (!active || controller.signal.aborted) return;
        // Fallback for offline/unit environments where the local API server is not running.
        setFallbackSrcDoc(documentHtml);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [documentHtml]);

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
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [fit, postTheme]);

  return (
    <iframe
      className={cn(
        "block w-full border-0 bg-card",
        fit === "content" ? "transition-[height] duration-200 ease-snap" : "h-full",
        className,
      )}
      ref={frame}
      referrerPolicy="no-referrer"
      sandbox="allow-scripts"
      src={frameSrc ?? undefined}
      srcDoc={frameSrc ? undefined : (fallbackSrcDoc ?? undefined)}
      style={fit === "content" ? { height } : undefined}
      title={title}
    />
  );
}
