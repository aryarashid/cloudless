import { createContext, use } from "react";

/**
 * Opens the Workbench on the artifact a piece of code belongs to. Handed down through context so
 * message rows stay memoised: the function keeps its identity for the life of the app.
 */
export const OpenInWorkbenchContext = createContext<((code: string) => void) | null>(null);

export const useOpenInWorkbench = () => use(OpenInWorkbenchContext);
