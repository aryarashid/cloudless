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

/**
 * The address of a picture this app keeps, in any spelling: after a host, after "//", or with its
 * slashes escaped in a script. A saved file that still has one is not self-contained.
 */
const LOCAL_PICTURE_LEFT = /\\?\/api\\?\/images\\?\//;

const BASE64 = /[A-Za-z0-9+/]*={0,2}/y;
/** What may come straight after a picture written into the page: the end of whatever holds it. */
const ENDS_ADDRESS = /["'`)\s<>&\\,;]/;
/** What an address is made of. A picture's data never starts in the middle of one. */
const PART_OF_ADDRESS = /[A-Za-z0-9/.:_@%?#-]/;

/**
 * True when the page still has a picture that will not open on its own: one that points back at
 * this app by any spelling of its address, or one whose data was written into the middle of an
 * address and so has pieces of it hanging off either end, such as a host before it or a `?v=2`
 * after it. Either way the saved file is not whole.
 */
export function hasUnbundledPictures(html: string): boolean {
  if (LOCAL_PICTURE_LEFT.test(html)) return true;
  const marker = "data:image/";
  for (let at = html.indexOf(marker); at !== -1; at = html.indexOf(marker, at + marker.length)) {
    // Something like "//127.0.0.1:4317data:image/png" is the rest of an address, then a picture.
    if (at > 0 && PART_OF_ADDRESS.test(html.charAt(at - 1))) return true;
    const comma = html.indexOf(",", at);
    const header = comma === -1 ? "" : html.slice(at, comma);
    // Only pictures written as base64 are read to their end. A drawing written as plain text may
    // hold any character, and a mention of "data:image/" in a sentence is not a picture at all.
    if (header.length > 96 || !/^data:image\/[a-z0-9.+-]+(;[a-z0-9=_.-]+)*;base64$/i.test(header)) continue;
    BASE64.lastIndex = comma + 1;
    BASE64.test(html);
    const end = BASE64.lastIndex;
    // Nothing written after the comma: a script that builds the picture itself, not a picture.
    if (end === comma + 1) continue;
    if (end < html.length && !ENDS_ADDRESS.test(html.charAt(end))) return true;
  }
  return false;
}

export interface BundledHtml {
  html: string;
  /** False when the page still has a picture that only this app can serve, or one left broken. */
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
  // Nothing of this app's to fold in. A picture that came broken is still worth a word.
  if (!LOCAL_PICTURE_LEFT.test(html)) return { html, bundled: !hasUnbundledPictures(html) };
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
  // Checked on what is saved, so a reply that packed in only some of the pictures counts too, and
  // so does one that left a picture's address half replaced.
  return { html: result, bundled: !hasUnbundledPictures(result) };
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
  message: "Saved without all of its pictures packed in",
  detail: "Some couldn't be bundled into the file, so they may be missing when it is opened elsewhere.",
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
