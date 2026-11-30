import type { ThemePreference } from "@cloudless/shared";
import { useEffect } from "react";

import { desktopBridge, readStored, writeStored } from "./utils";

const STORAGE_KEY = "cloudless:theme";
const DARK_QUERY = "(prefers-color-scheme: dark)";

/** The theme remembered from the last session, used until the saved settings arrive. */
export function storedTheme(): ThemePreference {
  const saved = readStored(STORAGE_KEY);
  return saved === "light" || saved === "dark" ? saved : "system";
}

function resolveDark(preference: ThemePreference): boolean {
  if (preference === "system") return window.matchMedia(DARK_QUERY).matches;
  return preference === "dark";
}

function paint(preference: ThemePreference): void {
  const root = document.documentElement;
  const dark = resolveDark(preference);
  if (root.classList.contains("dark") === dark) return;
  // Every surface changes at once. Transitions are paused for a frame so nothing fades out of step.
  root.classList.add("theme-switching");
  root.classList.toggle("dark", dark);
  window.requestAnimationFrame(() => {
    window.requestAnimationFrame(() => root.classList.remove("theme-switching"));
  });
}

/** Keeps `<html>` and the desktop window in step with the chosen theme. */
export function useTheme(preference: ThemePreference): void {
  useEffect(() => {
    paint(preference);
    writeStored(STORAGE_KEY, preference);
    void desktopBridge()
      ?.setTheme(preference)
      .catch(() => undefined);

    if (preference !== "system") return;
    const media = window.matchMedia(DARK_QUERY);
    const onChange = () => paint("system");
    media.addEventListener("change", onChange);
    return () => media.removeEventListener("change", onChange);
  }, [preference]);
}
