import type { DesktopBridge } from "@cloudless/shared";
import { useEffect } from "react";

type KeepAwakeBridge = Pick<DesktopBridge, "setKeepAwake">;

/**
 * Sends "keep the computer awake" to the desktop app only when it changes: true when a reply
 * starts and false when the last one ends. A browser, or a desktop app too old to know the call,
 * is simply left alone, and a request that fails never reaches the chat.
 */
export function createKeepAwakeSync(bridge: () => KeepAwakeBridge | undefined): (active: boolean) => void {
  let sent = false;
  return (active) => {
    if (active === sent) return;
    const setKeepAwake = bridge()?.setKeepAwake;
    if (typeof setKeepAwake !== "function") return;
    sent = active;
    const failed = () => {
      // The ask did not land, so the next change asks again.
      if (sent === active) sent = !active;
    };
    try {
      void Promise.resolve(setKeepAwake(active)).catch(failed);
    } catch {
      failed();
    }
  };
}

const DOWNLOADING = new Set<string>(["queued", "downloading", "verifying"]);

/**
 * True while any model file is downloading or being checked. A large model can take hours on a home
 * connection, and if the computer sleeps the connection drops and the download stalls.
 */
export function anyDownloadActive(...groups: ReadonlyArray<ReadonlyArray<{ status: string }>>): boolean {
  return groups.some((group) => group.some((item) => DOWNLOADING.has(item.status)));
}

const syncKeepAwake = createKeepAwakeSync(() => (typeof window === "undefined" ? undefined : window.cloudless));

/** Keeps the computer awake while `active` is true, and lets it sleep again when this unmounts. */
export function useKeepAwake(active: boolean): void {
  useEffect(() => {
    syncKeepAwake(active);
  }, [active]);
  useEffect(() => () => syncKeepAwake(false), []);
}
