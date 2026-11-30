/// <reference types="vite/client" />

import type { DesktopBridge } from "@cloudless/shared";

declare global {
  interface Window {
    /** Present only inside the Cloudless desktop app. */
    cloudless?: DesktopBridge;
  }
}
