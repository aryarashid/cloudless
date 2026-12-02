import { open } from "node:fs/promises";
import {
  CONNECTION_LIMITS, CONNECTION_SOURCES, mergeConnections,
  type ConnectionSource, type FoundConnection, type ParsedConnection,
} from "./connectionConfigs.js";

export type { FoundConnection } from "./connectionConfigs.js";

export interface ConnectionStoreOptions {
  /**
   * The home folder the other apps' lists are looked for in. There is no default on purpose: a
   * test or a trial run that forgot to pass one must not read the lists of the person's real apps.
   */
  home: string;
  platform?: NodeJS.Platform;
  /** Only the few variables that move an app's list are read from it, e.g. APPDATA. */
  env?: NodeJS.ProcessEnv;
  /** False while connections are off: the switch in Settings, or a session that is not privileged. Read on every call. */
  enabled: () => boolean;
  now?: () => number;
  limits?: Partial<Pick<typeof CONNECTION_LIMITS, "fileBytes" | "refreshMs">> & { checkMs?: number };
  sources?: readonly ConnectionSource[];
}

/** The variables that move an app's list. Nothing else of the environment is read. */
const SEARCH_VARIABLES = ["APPDATA", "XDG_CONFIG_HOME", "COPILOT_HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "GEMINI_CLI_HOME"] as const;

/**
 * Where the app looks for the other apps' lists when it starts: this computer's home folder, and
 * the few variables that move a list. CLOUDLESS_CONNECTIONS_HOME points the search at another
 * folder, for a run that must not see this computer's own connections. Then none of the variables
 * is read, since they would lead back to the real lists.
 */
export function connectionSearch(env: NodeJS.ProcessEnv, home: string): Pick<ConnectionStoreOptions, "home" | "env"> {
  const other = env.CLOUDLESS_CONNECTIONS_HOME?.trim();
  if (other) return { home: other, env: {} };
  const kept: NodeJS.ProcessEnv = {};
  for (const name of SEARCH_VARIABLES) if (env[name]) kept[name] = env[name];
  return { home, env: kept };
}

/** How long one look at the lists may take. A drive that does not answer keeps the list from before. */
const CHECK_MS = 5_000;

/** Reads a file of at most `maxBytes`. Null when it is missing, too large, not a plain file or unreadable. */
async function readSmallFile(path: string, maxBytes: number): Promise<string | null> {
  let handle;
  try {
    handle = await open(path, "r");
    const info = await handle.stat();
    if (!info.isFile() || info.size > maxBytes) return null;
    const buffer = Buffer.alloc(Math.min(maxBytes, info.size) + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    // It grew past the limit while it was read.
    if (length > maxBytes) return null;
    return buffer.subarray(0, length).toString("utf8");
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/**
 * The connections other AI apps on this computer set up, kept in memory and never in the
 * database. `start` reads the lists once in the background. `current` is what a turn calls: it
 * answers at once with what is known, and at most once a minute it also starts a background read.
 * `fresh` waits for a read and is for the list in Settings. While `enabled` says no, nothing is
 * read and the list is empty. No call here throws or rejects, and nothing is logged: a list can
 * hold keys.
 *
 * Reading a list starts nothing. A connection's program runs only after the person allowed it.
 */
/** How many launch lines are remembered for one connection, and for how many connections. */
const LISTED_HASHES = 16;
const LISTED_CONNECTIONS = 1_024;

export class ConnectionStore {
  /** How many times the lists were read. */
  readonly stats = { checks: 0 };
  private list: FoundConnection[] = [];
  private checkedAt: number | null = null;
  private running: Promise<void> | null = null;
  /** Every launch line each connection was listed with since the app started, as hashes. */
  private readonly listedAs = new Map<string, Set<string>>();

  constructor(private readonly options: ConnectionStoreOptions) {}

  /**
   * The hashes of every launch line this connection was listed with since the app started. An
   * entry can be edited while a chat still runs the line from before, or while Settings still
   * shows it, so forgetting a connection forgets all of these.
   */
  hashesOf(connectionId: string): string[] {
    return [...this.listedAs.get(connectionId) ?? []];
  }

  private remember(found: readonly FoundConnection[]): void {
    for (const connection of found) {
      if (!connection.configHash) continue;
      const hashes = this.listedAs.get(connection.id) ?? new Set<string>();
      // Put last again, so the oldest is the one dropped when there are too many.
      this.listedAs.delete(connection.id);
      hashes.delete(connection.configHash);
      hashes.add(connection.configHash);
      while (hashes.size > LISTED_HASHES) hashes.delete(hashes.values().next().value!);
      this.listedAs.set(connection.id, hashes);
    }
    while (this.listedAs.size > LISTED_CONNECTIONS) this.listedAs.delete(this.listedAs.keys().next().value!);
  }

  /** Starts the first read in the background and returns at once. */
  start(): void {
    if (this.on()) void this.check();
  }

  /** What is known now. Never waits. The list may be empty while the first read runs. */
  current(): FoundConnection[] {
    if (!this.on()) return this.list;
    const refreshMs = this.options.limits?.refreshMs ?? CONNECTION_LIMITS.refreshMs;
    if (this.checkedAt === null || this.now() - this.checkedAt >= refreshMs) void this.check();
    return this.list;
  }

  /** Waits for a read of the lists as they are now. */
  async fresh(): Promise<FoundConnection[]> {
    if (!this.on()) return this.list;
    await this.idle();
    if (this.on()) await this.check();
    return this.list;
  }

  /** Resolves when no read is running. For tests and for shutting down. */
  async idle(): Promise<void> {
    while (this.running) await this.running;
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  private on(): boolean {
    let enabled = false;
    try {
      enabled = this.options.enabled();
    } catch {
      // The settings could not be read: treat connections as off.
    }
    if (enabled) return true;
    // Switched off: forget the list, so nothing found is used or shown.
    this.list = [];
    this.checkedAt = null;
    return false;
  }

  private check(): Promise<void> {
    if (this.running) return this.running;
    this.checkedAt = this.now();
    const work: Promise<void> = (async () => {
      this.stats.checks += 1;
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), Math.max(0, this.options.limits?.checkMs ?? CHECK_MS));
        timer.unref();
      });
      const found = await Promise.race([this.read().catch(() => null), late]);
      clearTimeout(timer);
      // Switched off while it ran, or it ran out of time: keep what `on` left.
      if (found && this.checkedAt !== null) {
        this.list = found;
        this.remember(found);
      }
    })().finally(() => {
      if (this.running === work) this.running = null;
    });
    this.running = work;
    return work;
  }

  private async read(): Promise<FoundConnection[]> {
    const platform = this.options.platform ?? process.platform;
    const env = this.options.env ?? {};
    const maxBytes = this.options.limits?.fileBytes ?? CONNECTION_LIMITS.fileBytes;
    const perSource: Array<{ source: ConnectionSource; entries: ParsedConnection[] }> = [];
    for (const source of this.options.sources ?? CONNECTION_SOURCES) {
      let files: string[] = [];
      try {
        files = source.files(this.options.home, platform, env);
      } catch {
        // A path that cannot be built is a list that is not there.
      }
      for (const file of files) {
        const text = await readSmallFile(file, maxBytes);
        if (text === null) continue;
        let entries: ParsedConnection[] | null = null;
        try {
          entries = source.parse(text);
        } catch {
          // Not what the app writes: leave the file alone.
        }
        if (entries) perSource.push({ source, entries });
        break;
      }
    }
    return mergeConnections(perSource);
  }
}
