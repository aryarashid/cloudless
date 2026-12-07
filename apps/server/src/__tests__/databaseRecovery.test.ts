import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CloudlessDatabase, isCorruptDatabaseError, quarantineDamagedFile } from "../storage/database.js";

let dir: string;
let dbPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cloudless-db-recovery-"));
  dbPath = join(dir, "cloudless.db");
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

const backups = () => readdirSync(dir).filter((name) => name.includes(".corrupt-")).sort();

/** A real Cloudless database with one chat, closed again. */
function savedDatabase(): Buffer {
  const db = new CloudlessDatabase(dbPath);
  const chat = db.createConversation("fixture-model");
  db.addMessage({ conversationId: chat.id, role: "user", content: "remember me" });
  db.updateSettings({ webAccessEnabled: false });
  db.close();
  return readFileSync(dbPath);
}

describe("a damaged cloudless.db at startup", () => {
  it("moves a file that is not a database aside and starts with a working one", () => {
    const garbage = Buffer.alloc(16_384, 0x41);
    writeFileSync(dbPath, garbage);

    const db = new CloudlessDatabase(dbPath);
    try {
      expect(db.recovery).not.toBeNull();
      expect(backups()).toEqual([expect.stringMatching(/^cloudless\.db\.corrupt-\d{4}-\d{2}-\d{2}T/)]);
      expect(db.recovery!.backupPath).toBe(join(dir, backups()[0]!));
      // The damaged bytes are kept exactly as they were.
      expect(readFileSync(db.recovery!.backupPath)).toEqual(garbage);
      // The new database works.
      const chat = db.createConversation("fixture-model");
      expect(db.listConversations().map((item) => item.id)).toEqual([chat.id]);
    } finally {
      db.close();
    }
  });

  it("recovers from a damaged table list and never reuses the old WAL files", () => {
    const good = savedDatabase();
    const damaged = Buffer.from(good);
    damaged.fill(0xff, 100, 4096); // page 1 after the header holds the schema
    writeFileSync(dbPath, damaged);
    writeFileSync(`${dbPath}-wal`, "stale wal");
    writeFileSync(`${dbPath}-shm`, "stale shm");

    const db = new CloudlessDatabase(dbPath);
    try {
      expect(readFileSync(db.recovery!.backupPath)).toEqual(damaged);
      expect(db.listConversations()).toEqual([]);
      // SQLite discards a WAL it cannot use when it closes the damaged file; whatever was left moved with it.
      for (const suffix of ["-wal", "-shm"]) {
        if (existsSync(`${dbPath}${suffix}`)) expect(readFileSync(`${dbPath}${suffix}`, "utf8")).not.toMatch(/^stale/);
      }
    } finally {
      db.close();
    }
  });

  it("moves the WAL and shared-memory files with the damaged file, and puts everything back if a move fails", () => {
    writeFileSync(dbPath, "main");
    writeFileSync(`${dbPath}-wal`, "wal");
    writeFileSync(`${dbPath}-shm`, "shm");
    const { backupPath } = quarantineDamagedFile(dbPath, ["-wal", "-shm", "-journal"]);
    expect(readFileSync(backupPath, "utf8")).toBe("main");
    expect(readFileSync(`${backupPath}-wal`, "utf8")).toBe("wal");
    expect(readFileSync(`${backupPath}-shm`, "utf8")).toBe("shm");
    expect(readdirSync(dir).filter((name) => name.startsWith("cloudless.db") && !name.includes("corrupt"))).toEqual([]);

    // A second damaged file in the same millisecond still gets its own name.
    writeFileSync(dbPath, "again");
    const second = quarantineDamagedFile(dbPath);
    expect(second.backupPath).not.toBe(backupPath);

    // When a sidecar cannot be moved (its target name is taken by a folder), nothing is left half moved.
    writeFileSync(dbPath, "third");
    writeFileSync(`${dbPath}-wal`, "third wal");
    const fixed = new Date("2030-01-01T00:00:00.000Z");
    vi.useFakeTimers({ now: fixed, toFake: ["Date"] });
    try {
      mkdirSync(join(dir, "cloudless.db.corrupt-2030-01-01T00-00-00-000Z-wal"));
      mkdirSync(join(dir, "cloudless.db.corrupt-2030-01-01T00-00-00-000Z-wal", "occupied"));
      expect(() => quarantineDamagedFile(dbPath, ["-wal"])).toThrow();
    } finally {
      vi.useRealTimers();
    }
    expect(readFileSync(dbPath, "utf8")).toBe("third");
    expect(readFileSync(`${dbPath}-wal`, "utf8")).toBe("third wal");
  });

  it("keeps switches that reach the network or delete files off, and skips setup again", () => {
    writeFileSync(dbPath, Buffer.alloc(8192, 0x42));
    const db = new CloudlessDatabase(dbPath);
    try {
      expect(db.getSettings()).toMatchObject({ webAccessEnabled: false, autoCleanupEnabled: false, autoSetupCompleted: true });
    } finally {
      db.close();
    }
  });

  it("never lets picture cleanup treat the old database's pictures as unused, on this launch or later ones", () => {
    writeFileSync(dbPath, Buffer.alloc(8192, 0x43));
    const first = new CloudlessDatabase(dbPath);
    expect(first.listReferencedImageIds()).toBeNull();
    first.close();

    const later = new CloudlessDatabase(dbPath);
    try {
      expect(later.recovery).toBeNull();
      expect(later.listReferencedImageIds()).toBeNull();
      expect(backups()).toHaveLength(1);
    } finally {
      later.close();
    }
  });

  it("leaves a healthy database where it is and reports nothing", () => {
    savedDatabase();
    const db = new CloudlessDatabase(dbPath);
    try {
      expect(db.recovery).toBeNull();
      expect(backups()).toEqual([]);
      expect(db.listConversations()).toHaveLength(1);
      expect(db.listReferencedImageIds()).toEqual(new Set());
    } finally {
      db.close();
    }
  });

  it("does not move a database that fails for a reason other than damage", () => {
    mkdirSync(dbPath); // SQLite cannot open a folder: not damage, so nothing is moved
    expect(() => new CloudlessDatabase(dbPath)).toThrow();
    expect(backups()).toEqual([]);
    expect(existsSync(dbPath)).toBe(true);
  });

  it("recognises only SQLite's damage codes", () => {
    const sqliteError = (errcode: number, message: string) => Object.assign(new Error(message), { code: "ERR_SQLITE_ERROR", errcode });
    expect(isCorruptDatabaseError(sqliteError(11, "database disk image is malformed"))).toBe(true);
    expect(isCorruptDatabaseError(sqliteError(26, "file is not a database"))).toBe(true);
    expect(isCorruptDatabaseError(sqliteError(11 | (1 << 8), "extended corrupt code"))).toBe(true);
    for (const [code, message] of [[5, "database is locked"], [13, "database or disk is full"], [14, "unable to open database file"], [10, "disk I/O error"]] as const) {
      expect(isCorruptDatabaseError(sqliteError(code, message)), message).toBe(false);
    }
    expect(isCorruptDatabaseError(new Error("anything else"))).toBe(false);
    expect(isCorruptDatabaseError("file is not a database")).toBe(false);
  });

  it("opens the real file this test damages the same way SQLite reports it", () => {
    writeFileSync(dbPath, Buffer.alloc(8192, 0x44));
    const raw = new DatabaseSync(dbPath);
    let caught: unknown;
    try {
      raw.exec("PRAGMA journal_mode = WAL");
    } catch (error) {
      caught = error;
    } finally {
      raw.close();
    }
    expect(isCorruptDatabaseError(caught)).toBe(true);
  });
});

describe("a damaged fallback JSON store at startup", () => {
  it("moves unreadable JSON aside and starts fresh", () => {
    const jsonPath = `${dbPath}.json`;
    writeFileSync(jsonPath, "{ this is not json");
    const db = new CloudlessDatabase(dbPath);
    try {
      expect(db.recovery?.backupPath).toMatch(/cloudless\.db\.json\.corrupt-/);
      expect(readFileSync(db.recovery!.backupPath, "utf8")).toBe("{ this is not json");
      expect(db.listConversations()).toEqual([]);
      expect(db.getSettings()).toMatchObject({ webAccessEnabled: false, autoCleanupEnabled: false });
      expect(db.listReferencedImageIds()).toBeNull();
      db.createConversation("fixture-model");
    } finally {
      db.close();
    }
    const reopened = new CloudlessDatabase(dbPath);
    try {
      expect(reopened.recovery).toBeNull();
      expect(reopened.listConversations()).toHaveLength(1);
      expect(reopened.listReferencedImageIds()).toBeNull();
    } finally {
      reopened.close();
    }
  });
});
