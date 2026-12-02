import type { AppSettings, FolderPickOptions, FoundWorkflowsResponse, FoundWorkflowSummary } from "@cloudless/shared";

import {
  addFolder,
  FOUND_WORDS,
  foundMessage,
  keepOrder,
  removeFolder,
  setWorkflowEnabled,
  sortFound,
  withRowEnabled,
  type FoundRead,
} from "./foundWorkflows";

/** What the "Found on this computer" part of Settings has to show. */
export interface FoundSectionState {
  /** The list from the server. Null until it is read, and when the server will not share it. */
  found: FoundWorkflowsResponse | null;
  /** The rows in the order they are shown, which holds still while one is switched. */
  rows: FoundWorkflowSummary[];
  /** What Cloudless says about the folder the person last tried to add. */
  said: string | null;
  /** The box for typing a folder is open. */
  typing: boolean;
  path: string;
  /** A folder is being picked, added or removed. */
  busy: boolean;
}

/** What the section needs from outside. Handed in, so it can be tried without a server or a window. */
export interface FoundSectionDeps {
  list: (signal: AbortSignal) => Promise<FoundWorkflowsResponse | null>;
  /** Saves a change to the settings. False means it was not saved and the person has been told. */
  update: (patch: Partial<AppSettings>) => Promise<boolean | void> | void;
  /** The desktop app's folder picker. A browser tab has none. */
  picker: () => ((options?: FolderPickOptions) => Promise<string | null>) | undefined;
  /** Shows a problem that has no line of its own in the section. */
  problem: (text: string) => void;
}

export interface FoundSection {
  subscribe: (listener: () => void) => () => void;
  state: () => FoundSectionState;
  /** Reads the list as Settings opens. */
  open: () => Promise<void>;
  /** Drops a read that is still on its way. */
  close: () => void;
  /** "Look in another folder…": the folder picker, or the box to type in when there is none. */
  look: (saved: readonly string[]) => Promise<void>;
  add: (saved: readonly string[], path: string) => Promise<void>;
  remove: (saved: readonly string[], path: string) => Promise<void>;
  /** The switch for the whole section. */
  setOn: (checked: boolean) => Promise<void>;
  /** One row's switch. `savedHidden` is the list of switched-off ids in the saved settings. */
  toggle: (savedHidden: readonly string[], row: FoundWorkflowSummary, enabled: boolean) => Promise<void>;
  type: (path: string) => void;
  closeForm: () => void;
}

/**
 * The working part of the "Found on this computer" section: it reads the list, and saves the
 * switch, the added folders and each row's switch. It lives outside the page so each of those can
 * be tested on its own.
 */
export function createFoundSection(deps: FoundSectionDeps): FoundSection {
  let state: FoundSectionState = { found: null, rows: [], said: null, typing: false, path: "", busy: false };
  const listeners = new Set<() => void>();
  let request: AbortController | null = null;
  /** Changes are sent one at a time, so a later one never lands before an earlier one. */
  let queue: Promise<void> = Promise.resolve();
  /** The switched-off ids as this section last asked for them. Null until a row's switch moves. */
  let hidden: string[] | null = null;

  const set = (patch: Partial<FoundSectionState>) => {
    state = { ...state, ...patch };
    for (const listener of listeners) listener();
  };

  const inTurn = (change: () => Promise<void>): Promise<void> => {
    queue = queue.then(change).catch(() => undefined);
    return queue;
  };

  const load = async (after: FoundRead): Promise<FoundWorkflowsResponse | null> => {
    request?.abort();
    const controller = new AbortController();
    request = controller;
    try {
      const next = await deps.list(controller.signal);
      if (controller.signal.aborted) return null;
      set({
        found: next,
        rows: !next ? [] : after === "toggled" ? keepOrder(state.rows, next.workflows) : sortFound(next.workflows),
      });
      return next;
    } catch {
      // The list could not be read. What is on screen stays, and when nothing is, the section stays away.
      return null;
    }
  };

  const saveFolders = async (next: string[], after: "added" | "removed") => {
    set({ busy: true, said: null });
    await inTurn(async () => {
      if ((await deps.update({ workflowFolders: next })) === false) return;
      const message = foundMessage(await load(after), after);
      // A typed folder that added nothing stays in the box, to be put right.
      set(after === "added" && !message ? { said: message, typing: false, path: "" } : { said: message });
    });
    set({ busy: false });
  };

  const add = async (saved: readonly string[], path: string) => {
    const result = addFolder(saved, path);
    if ("problem" in result) {
      set({ said: result.problem });
      return;
    }
    await saveFolders(result.folders, "added");
  };

  return {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    state: () => state,
    open: async () => {
      await load("opened");
    },
    close: () => request?.abort(),

    look: async (saved) => {
      set({ said: null });
      const pick = deps.picker();
      if (!pick) {
        set({ typing: true });
        return;
      }
      let chosen: string | null;
      set({ busy: true });
      try {
        chosen = await pick({ startAtHome: true, showHidden: true, title: FOUND_WORDS.pickerTitle });
      } catch {
        set({ said: FOUND_WORDS.pickerFailed, typing: true });
        return;
      } finally {
        set({ busy: false });
      }
      if (chosen) await add(saved, chosen);
    },
    add,
    remove: (saved, path) => saveFolders(removeFolder(saved, path), "removed"),

    setOn: (checked) =>
      inTurn(async () => {
        if ((await deps.update({ foundWorkflowsEnabled: checked })) !== false) await load("switched");
      }),

    toggle: (savedHidden, row, enabled) => {
      const result = setWorkflowEnabled(hidden ?? savedHidden, row.id, enabled);
      if ("problem" in result) {
        deps.problem(result.problem);
        return Promise.resolve();
      }
      hidden = result.ids;
      set({ rows: withRowEnabled(state.rows, row.id, enabled) });
      return inTurn(async () => {
        // Not saved: start again from what is saved. Either way the rows are read again, each staying where it is.
        if ((await deps.update({ hiddenWorkflowIds: result.ids })) === false) hidden = null;
        await load("toggled");
      });
    },

    type: (path) => set({ path }),
    closeForm: () => set({ typing: false, path: "", said: null }),
  };
}
