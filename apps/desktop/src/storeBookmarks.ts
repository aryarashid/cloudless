import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** MAS grants belong to this process. The server worker shares them with the main window. */
export class StoreBookmarks {
  private readonly saved = new Map<string, string>();
  private readonly active = new Map<string, () => void>();

  constructor(private file: string, private start: (bookmark: string) => () => void) {
    let entries: unknown;
    try {
      entries = JSON.parse(readFileSync(file, "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        console.warn("Cloudless could not restore saved folder access. Choose the folder again to restore access.");
      }
      return;
    }
    if (!entries || typeof entries !== "object" || Array.isArray(entries)) return;
    for (const [folder, bookmark] of Object.entries(entries)) {
      if (typeof bookmark !== "string") continue;
      this.saved.set(folder, bookmark);
      try {
        this.active.set(folder, start(bookmark));
      } catch {
        // A revoked grant needs a fresh system picker selection.
      }
    }
  }

  grant(filePath: string, bookmark: string, persistent: boolean): void {
    const release = this.start(bookmark);
    if (persistent) {
      try {
        const updated = new Map(this.saved).set(filePath, bookmark);
        mkdirSync(dirname(this.file), { recursive: true });
        writeFileSync(this.file + ".tmp", JSON.stringify(Object.fromEntries(updated)), { mode: 0o600 });
        renameSync(this.file + ".tmp", this.file);
        this.saved.set(filePath, bookmark);
      } catch (error) {
        release();
        throw error;
      }
    }
    this.active.get(filePath)?.();
    this.active.set(filePath, release);
  }

  close(): void {
    for (const release of this.active.values()) release();
    this.active.clear();
  }
}
