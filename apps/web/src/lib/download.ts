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
