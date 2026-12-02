import type { AppSettings, ConnectionsResponse, ConnectionSummary } from "@cloudless/shared";

import { CONNECTION_WORDS, setConnectionEnabled, sortConnections, withConnectionEnabled } from "./connections";

/** What the "Connections" part of Settings has to show. */
export interface ConnectionsSectionState {
  /** The list from the server. Null until it is read, and when the server will not share it. */
  found: ConnectionsResponse | null;
  /** The rows in the order they are shown, which holds still while one is switched. */
  rows: ConnectionSummary[];
  /** The connection being forgotten, so its button can wait. */
  forgetting: string | null;
}

/** What the section needs from outside. Handed in, so it can be tried without a server or a window. */
export interface ConnectionsSectionDeps {
  list: (signal: AbortSignal) => Promise<ConnectionsResponse | null>;
  /** Saves a change to the settings. False means it was not saved and the person has been told. */
  update: (patch: Partial<AppSettings>) => Promise<boolean | void> | void;
  /** Forgets the stored yes for one connection. Resolves to the list as it is afterwards. */
  forget: (id: string) => Promise<ConnectionsResponse | null>;
  /** Shows a problem that has no line of its own in the section. */
  problem: (text: string) => void;
}

export interface ConnectionsSection {
  subscribe: (listener: () => void) => () => void;
  state: () => ConnectionsSectionState;
  /** Reads the list as Settings opens. */
  open: () => Promise<void>;
  /** Drops a read that is still on its way. */
  close: () => void;
  /** The switch for the whole section. */
  setOn: (checked: boolean) => Promise<void>;
  /** One row's switch. `savedHidden` is the list of switched-off ids in the saved settings. */
  toggle: (savedHidden: readonly string[], row: ConnectionSummary, enabled: boolean) => Promise<void>;
  /** Forgets that a connection was allowed, so Cloudless asks again. */
  forget: (row: ConnectionSummary) => Promise<void>;
}

/** The rows of a new read, each kept where it was, with any new ones after them. */
function keepOrder(shown: readonly ConnectionSummary[], next: readonly ConnectionSummary[]): ConnectionSummary[] {
  const byId = new Map(next.map((row) => [row.id, row]));
  const kept = shown.flatMap((row) => byId.get(row.id) ?? []);
  const known = new Set(kept.map((row) => row.id));
  return [...kept, ...sortConnections(next.filter((row) => !known.has(row.id)))];
}

/**
 * The working part of the "Connections" section: it reads the list, and saves the switch, each
 * row's switch and a forgotten yes. It lives outside the page so each of those can be tested on
 * its own.
 */
export function createConnectionsSection(deps: ConnectionsSectionDeps): ConnectionsSection {
  let state: ConnectionsSectionState = { found: null, rows: [], forgetting: null };
  const listeners = new Set<() => void>();
  let request: AbortController | null = null;
  /** Changes are sent one at a time, so a later one never lands before an earlier one. */
  let queue: Promise<void> = Promise.resolve();
  /** The switched-off ids as this section last asked for them. Null until a row's switch moves. */
  let hidden: string[] | null = null;

  const set = (patch: Partial<ConnectionsSectionState>) => {
    state = { ...state, ...patch };
    for (const listener of listeners) listener();
  };

  const inTurn = (change: () => Promise<void>): Promise<void> => {
    queue = queue.then(change).catch(() => undefined);
    return queue;
  };

  const show = (next: ConnectionsResponse | null, holdStill: boolean) => {
    set({ found: next, rows: !next ? [] : holdStill ? keepOrder(state.rows, next.connections) : sortConnections(next.connections) });
  };

  const load = async (holdStill: boolean): Promise<void> => {
    request?.abort();
    const controller = new AbortController();
    request = controller;
    try {
      const next = await deps.list(controller.signal);
      if (!controller.signal.aborted) show(next, holdStill);
    } catch {
      // The list could not be read. What is on screen stays, and when nothing is, the section stays away.
    }
  };

  return {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    state: () => state,
    open: () => load(false),
    close: () => request?.abort(),

    setOn: (checked) =>
      inTurn(async () => {
        if ((await deps.update({ connectionsEnabled: checked })) !== false) await load(false);
      }),

    toggle: (savedHidden, row, enabled) => {
      const result = setConnectionEnabled(hidden ?? savedHidden, row.id, enabled);
      if ("problem" in result) {
        deps.problem(result.problem);
        return Promise.resolve();
      }
      hidden = result.ids;
      set({ rows: withConnectionEnabled(state.rows, row.id, enabled) });
      return inTurn(async () => {
        // Not saved: start again from what is saved. Either way the rows are read again, each staying where it is.
        if ((await deps.update({ hiddenConnectionIds: result.ids })) === false) hidden = null;
        await load(true);
      });
    },

    forget: (row) =>
      inTurn(async () => {
        set({ forgetting: row.id });
        try {
          const next = await deps.forget(row.id);
          // A read that was on its way holds the list from before. It is dropped.
          request?.abort();
          if (next) show(next, true);
          else await load(true);
        } catch {
          deps.problem(CONNECTION_WORDS.forgetFailed);
        } finally {
          set({ forgetting: null });
        }
      }),
  };
}
