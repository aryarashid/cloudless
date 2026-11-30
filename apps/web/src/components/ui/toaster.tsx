import { CircleAlertIcon, XIcon } from "lucide-react";

import { dismissToast, useToasts } from "~/lib/toast";
import { cn } from "~/lib/utils";

/** Short status messages, stacked under the title bar so they never cover the message box. */
export function Toaster() {
  const toasts = useToasts();
  return (
    <div
      aria-live="polite"
      data-toaster=""
      className="pointer-events-none fixed inset-x-0 top-14 z-[150] flex flex-col items-center gap-2 px-4"
    >
      {toasts.map((toast) => (
        <div
          className={cn(
            "pointer-events-auto flex max-w-md animate-drop items-center gap-2.5 rounded-xl border bg-popover py-2 ps-3 pe-1.5 text-popover-foreground text-sm shadow-elevated app-no-drag",
          )}
          key={toast.id}
          role={toast.tone === "error" ? "alert" : "status"}
        >
          {toast.tone === "error" && (
            <CircleAlertIcon aria-hidden="true" className="size-4 shrink-0 text-destructive" />
          )}
          <span className="min-w-0 select-text">{toast.message}</span>
          <button
            aria-label="Dismiss"
            className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground outline-none transition-colors duration-150 hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
            onClick={() => dismissToast(toast.id)}
            type="button"
          >
            <XIcon aria-hidden="true" className="size-3.5" />
          </button>
        </div>
      ))}
    </div>
  );
}
