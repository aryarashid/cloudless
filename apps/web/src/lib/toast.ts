import { useSyncExternalStore } from "react";

export interface ToastAction {
  label: string;
  onAction: () => void;
}

export interface Toast {
  id: number;
  message: string;
  tone: "neutral" | "error" | "success";
  /** A quieter second line, for example what changed. */
  detail?: string;
  /** One thing the person can do about it, such as Undo. */
  action?: ToastAction;
}

export interface ToastOptions {
  tone?: Toast["tone"];
  detail?: string;
  action?: ToastAction;
  /** How long it stays. Toasts with an action stay longer, so there is time to press it. */
  durationMs?: number;
}

const VISIBLE_MS = 4200;
const ACTION_VISIBLE_MS = 9000;

let toasts: readonly Toast[] = [];
let nextId = 1;
const listeners = new Set<() => void>();

function publish(next: readonly Toast[]): void {
  toasts = next;
  for (const listener of listeners) listener();
}

export function dismissToast(id: number): void {
  publish(toasts.filter((toast) => toast.id !== id));
}

/** Shows a short message under the title bar. Repeats of the same message are merged. */
export function showToast(message: string, options: Toast["tone"] | ToastOptions = "neutral"): void {
  const { tone = "neutral", detail, action, durationMs }: ToastOptions =
    typeof options === "string" ? { tone: options } : options;
  // A toast that offers an action is never merged away: each one undoes a different thing.
  if (!action && toasts.some((toast) => toast.message === message && toast.detail === detail)) return;
  const id = nextId;
  nextId += 1;
  publish([...toasts.slice(-2), { id, message, tone, detail, action }]);
  window.setTimeout(() => dismissToast(id), durationMs ?? (action ? ACTION_VISIBLE_MS : VISIBLE_MS));
}

export const showError = (message: string) => showToast(message, "error");

export function useToasts(): readonly Toast[] {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => toasts,
  );
}
