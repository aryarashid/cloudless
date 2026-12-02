import path from "node:path";
import type { OpenDialogOptions } from "electron";

/** The title the dialog has when the window gives none, or one that does not fit. */
const DEFAULT_TITLE = "Choose a folder for Cloudless";

/** Room for one short sentence. */
export const FOLDER_DIALOG_TITLE_LIMIT = 60;

// Characters that cannot be seen or that break the line, and the two that make a path.
const NOT_PLAIN = /[\p{C}\p{Zl}\p{Zp}/\\]/u;

function plainTitle(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const title = value.trim();
  if (!title || title.length > FOLDER_DIALOG_TITLE_LIMIT || NOT_PLAIN.test(title)) return undefined;
  return title;
}

/**
 * The options for the dialog that picks a folder. The window may ask for three things only: start
 * at the home folder, show hidden folders, and a short plain title. It can never say where the
 * dialog opens, so a page cannot point the person at a folder of its own choosing. Anything else
 * it sends, or anything of the wrong kind, is ignored and gives the plain dialog.
 */
export function folderDialogOptions(input: unknown, homeDir: string): OpenDialogOptions {
  const asked: Record<string, unknown> = typeof input === "object" && input !== null ? input as Record<string, unknown> : {};
  const title = plainTitle(asked.title);
  const options: OpenDialogOptions = {
    properties: asked.showHidden === true ? ["openDirectory", "showHiddenFiles"] : ["openDirectory"],
    title: title ?? DEFAULT_TITLE,
  };
  // On a Mac the dialog has no title bar, so a title the window gives is also shown as a line inside it.
  if (title) options.message = title;
  // Left out when the home folder is not known, so the dialog opens where it was last.
  if (asked.startAtHome === true && typeof homeDir === "string" && path.isAbsolute(homeDir)) {
    options.defaultPath = homeDir;
  }
  return options;
}
