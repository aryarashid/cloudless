import { api } from "./api";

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

/**
 * A page that shows pictures made in this app points at them by an address only this app answers.
 * Before such a page is saved, the pictures are folded into the file so it opens anywhere. If that
 * cannot be done in time the page is returned as it was, which still works while the app is running.
 */
export async function selfContainedHtml(
  html: string,
  inline: (html: string, signal?: AbortSignal) => Promise<string> = api.inlineVisualImages,
  timeoutMs = INLINE_TIMEOUT_MS,
): Promise<string> {
  if (!html.includes("/api/images/")) return html;
  const request = new AbortController();
  const timer = setTimeout(() => request.abort(), timeoutMs);
  try {
    const inlined = await inline(html, request.signal);
    return typeof inlined === "string" && inlined.trim() ? inlined : html;
  } catch {
    return html;
  } finally {
    clearTimeout(timer);
  }
}

/** Saves a web page as one file that needs nothing else to open. */
export async function saveHtmlFile(fileName: string, html: string): Promise<void> {
  saveFile(fileName, await selfContainedHtml(html), "text/html");
}
