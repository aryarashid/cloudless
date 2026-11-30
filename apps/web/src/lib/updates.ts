import type { UpdateState } from "@cloudless/shared";
import { useEffect, useState } from "react";

import { desktopBridge, openExternal } from "./utils";

/** What the desktop app last said about updates. Null in a browser, or before it has said anything. */
export function useUpdateState(): UpdateState | null {
  const [state, setState] = useState<UpdateState | null>(null);
  useEffect(() => desktopBridge()?.onUpdateState?.(setState), []);
  return state;
}

export interface UpdatePill {
  label: string;
  /** A longer line for the tooltip and for screen readers. */
  detail: string;
  /** Pressing it does something. False while a download is under way. */
  actionable: boolean;
}

const versionName = (state: UpdateState): string => (state.version ? `Cloudless ${state.version}` : "A new version");

const percent = (state: UpdateState): string =>
  typeof state.progress === "number" && state.progress > 0 && state.progress < 100
    ? ` ${Math.round(state.progress)}%`
    : "";

/** The quiet pill in the sidebar. Null when there is nothing to say. */
export function updatePill(state: UpdateState | null): UpdatePill | null {
  if (!state) return null;
  if (state.status === "available") {
    // A message here means the app can't update itself, so the button opens the download page.
    const detail = state.message?.trim() || `${versionName(state)} is ready to install.`;
    return { label: "Update available", detail, actionable: true };
  }
  if (state.status === "downloading") {
    return {
      label: `Downloading update${percent(state)}`,
      detail: `${versionName(state)} is downloading.`,
      actionable: false,
    };
  }
  if (state.status === "ready") {
    return { label: "Restart to update", detail: `${versionName(state)} will open after a restart.`, actionable: true };
  }
  return null;
}

/** One line for Settings: where things stand with updates. */
export function updateStatusLine(state: UpdateState | null, currentVersion: string | undefined): string {
  const current = currentVersion ? `Cloudless ${currentVersion}` : "Cloudless";
  switch (state?.status) {
    case "checking":
      return "Checking for updates…";
    case "available":
      return state.message?.trim() ? `${versionName(state)} is available. ${state.message.trim()}` : `${versionName(state)} is available.`;
    case "downloading":
      return `Downloading ${state.version ? `version ${state.version}` : "the update"}${percent(state)}…`;
    case "ready":
      return `${versionName(state)} is ready. Restart to finish.`;
    case "up-to-date":
      return state.message?.trim() || `${current} is the latest version.`;
    case "error":
      return state.message?.trim() || "Could not check for updates. Try again later.";
    default:
      return `You have ${current}.`;
  }
}

/** Installs the update that was found: downloads it, or restarts into it once it is ready. */
export async function applyUpdate(state: UpdateState | null): Promise<void> {
  const desktop = desktopBridge();
  if (desktop?.installUpdate) await desktop.installUpdate();
  else if (state?.releaseUrl) openExternal(state.releaseUrl);
}
