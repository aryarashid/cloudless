import { useSyncExternalStore } from "react";

export interface Toast {
  id: number;
  message: string;
  tone: "neutral" | "error";
}

const VISIBLE_MS = 4200;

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

/** Shows a short message at the bottom of the window. Repeats of the same message are merged. */
export function showToast(message: string, tone: Toast["tone"] = "neutral"): void {
  if (toasts.some((toast) => toast.message === message)) return;
  const id = nextId;
  nextId += 1;
  publish([...toasts.slice(-2), { id, message, tone }]);
  window.setTimeout(() => dismissToast(id), VISIBLE_MS);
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
