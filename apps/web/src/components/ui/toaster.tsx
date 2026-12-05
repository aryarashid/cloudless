import { CircleAlertIcon, CircleCheckIcon, XIcon } from "lucide-react";

import { dismissToast, type Toast, useToasts } from "~/lib/toast";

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
        <ToastRow key={toast.id} toast={toast} />
      ))}
    </div>
  );
}

/** One message. Its second line wraps, because it often says what to do next and must be read whole. */
export function ToastRow({ toast }: { toast: Toast }) {
  return (
    <div
      className="app-no-drag pointer-events-auto flex max-w-md animate-drop items-center gap-2.5 rounded-2xl border bg-popover py-2 ps-3.5 pe-1.5 text-popover-foreground text-sm shadow-elevated"
      role={toast.tone === "error" ? "alert" : "status"}
    >
      {toast.tone === "error" && <CircleAlertIcon aria-hidden="true" className="size-4 shrink-0 text-destructive" />}
      {toast.tone === "success" && <CircleCheckIcon aria-hidden="true" className="size-4 shrink-0 text-success" />}
      <span className="min-w-0 select-text">
        <span className="block">{toast.message}</span>
        {toast.detail && (
          <span className="block font-mono text-[11px] text-muted-foreground tabular-nums [overflow-wrap:anywhere]">
            {toast.detail}
          </span>
        )}
      </span>
      {toast.action && (
        <button
          className="ms-1 h-7 shrink-0 rounded-full bg-primary-soft px-3 font-medium text-primary text-xs outline-none transition-[background-color,scale] duration-150 hover:bg-primary/16 active:scale-[0.96] focus-visible:ring-2 focus-visible:ring-ring"
          onClick={() => {
            toast.action?.onAction();
            dismissToast(toast.id);
          }}
          type="button"
        >
          {toast.action.label}
        </button>
      )}
      <button
        aria-label="Dismiss"
        className="flex size-6 shrink-0 items-center justify-center rounded-full text-muted-foreground outline-none transition-colors duration-150 hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        onClick={() => dismissToast(toast.id)}
        type="button"
      >
        <XIcon aria-hidden="true" className="size-3.5" />
      </button>
    </div>
  );
}
