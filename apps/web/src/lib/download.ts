import { api } from "./api";
import { showToast } from "./toast";

/** Hands a file to the browser to save. In the desktop app this opens the usual save flow. */
export function saveFile(fileName: string, content: string | Blob, mimeType = "text/plain"): void {
  const blob =
    typeof content === "string" ? new Blob([content], { type: `${mimeType};charset=utf-8` }) : content;
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  link.style.display = "none";
  document.body.append(link);
  link.click();
  link.remove();
  // The download reads the blob after the click returns, so let it go a little later.
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** A file name that is safe on every platform, keeping the extension it was given. */
export function safeFileName(name: string, fallback: string): string {
  const cleaned = name
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^\w.-]+/g, "-")
    .replace(/^[-.]+|-+$/g, "")
    .slice(0, 80);
  return cleaned || fallback;
}

/** How long a download waits for its pictures before going ahead without them. */
const INLINE_TIMEOUT_MS = 4000;

type Inline = (html: string, signal?: AbortSignal) => Promise<string>;

/** The address of a picture this app keeps. A saved file that still has one is not self-contained. */
const LOCAL_PICTURE = "/api/images/";

export interface BundledHtml {
  html: string;
  /** False when the page still points at pictures only this app can serve. */
  bundled: boolean;
}

/**
 * A page that shows pictures made in this app points at them by an address only this app answers.
 * Before such a page is saved, the pictures are folded into the file so it opens anywhere. If that
 * cannot be done in time the page is returned as it was, which still works while the app is running,
 * and `bundled` says so.
 */
export async function bundleHtml(
  html: string,
  inline: Inline = api.inlineVisualImages,
  timeoutMs = INLINE_TIMEOUT_MS,
): Promise<BundledHtml> {
  if (!html.includes(LOCAL_PICTURE)) return { html, bundled: true };
  const request = new AbortController();
  const timer = setTimeout(() => request.abort(), timeoutMs);
  let result = html;
  try {
    const inlined = await inline(html, request.signal);
    if (typeof inlined === "string" && inlined.trim()) result = inlined;
  } catch {
    // Saved as it was. The caller is told below.
  } finally {
    clearTimeout(timer);
  }
  // Checked on what is saved, so a reply that packed in only some of the pictures counts too.
  return { html: result, bundled: !result.includes(LOCAL_PICTURE) };
}

/** The page with its pictures folded in where that could be done. */
export async function selfContainedHtml(
  html: string,
  inline: Inline = api.inlineVisualImages,
  timeoutMs = INLINE_TIMEOUT_MS,
): Promise<string> {
  return (await bundleHtml(html, inline, timeoutMs)).html;
}

/** Said when a page was saved with pictures it can only show while this app is running. */
export const PICTURES_NOT_BUNDLED = {
  message: "Saved without its pictures packed in",
  detail: "They couldn't be bundled this time, so they show only while Cloudless is open on this computer.",
} as const;

/**
 * Saves a web page as one file that needs nothing else to open. The file is saved either way.
 * Returns false, and says so quietly, when its pictures could not be packed in.
 */
export async function saveHtmlFile(
  fileName: string,
  html: string,
  {
    inline = api.inlineVisualImages,
    save = saveFile,
    notify = (message: string, detail: string) => showToast(message, { detail, durationMs: 7000 }),
    timeoutMs = INLINE_TIMEOUT_MS,
  }: {
    inline?: Inline;
    save?: typeof saveFile;
    notify?: (message: string, detail: string) => void;
    timeoutMs?: number;
  } = {},
): Promise<boolean> {
  const page = await bundleHtml(html, inline, timeoutMs);
  save(fileName, page.html, "text/html");
  if (!page.bundled) notify(PICTURES_NOT_BUNDLED.message, PICTURES_NOT_BUNDLED.detail);
  return page.bundled;
}
