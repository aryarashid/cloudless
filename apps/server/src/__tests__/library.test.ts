import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, test } from "vitest";
import { CloudlessDatabase } from "../storage/database.js";

test("offline collections persist, find paraphrases, compare distinct sources and forget deleted files", () => {
  const dir = mkdtempSync(join(tmpdir(), "cloudless-library-"));
  const path = join(dir, "chat.db");
  let db = new CloudlessDatabase(path);
  const collection = "Work";
  try {
    db.library({ action: "add", collection, name: "Travel.pdf", content: "[Page 1]\nBook trains in advance.\n\n[Page 2]\nEmployees receive twenty days of paid vacation." });
    db.library({ action: "add", collection, name: "Contract.md", content: "Annual vacation lasts fifteen days." });
    db.library({ action: "add", collection: "Other", name: "Private.md", content: "holiday entitlement" });
    db.close();
    db = new CloudlessDatabase(path);
    const hits = db.library({ action: "search", collection, query: "holiday entitlement" }).hits;
    expect(hits.map(h => h.name)).toContain("Travel.pdf");
    expect(hits.find(h => h.name === "Travel.pdf")).toMatchObject({ page: 2, text: "Employees receive twenty days of paid vacation." });
    expect(hits.some(h => h.name === "Private.md")).toBe(false);
    const comparison = db.library({ action: "search", collection, query: "Compare vacation days" });
    expect(new Set(comparison.hits.slice(0, 2).map(h => h.name)).size).toBe(2);
    expect(db.library({ action: "search", collection, query: "zzyx99117" }).hits).toHaveLength(0);
    expect(() => db.library({ action: "add", collection, name: "Travel.pdf", content: "Changed" })).toThrow(/already/);
    const file = comparison.files.find(f => f.name === "Travel.pdf")!;
    expect(db.library({ action: "remove", id: file.id }).files).toHaveLength(2);
    expect(db.library({ action: "search", collection, query: "vacation" }).hits.every(h => h.name === "Contract.md")).toBe(true);
    expect(() => db.library({ action: "remove" })).toThrow();
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a collection rejects blank and oversized documents and preserves other saved copies", () => {
  const db = new CloudlessDatabase(":memory:");
  try {
    const add = { action: "add", collection: "Books", name: "Notes" };
    expect(() => db.library({ ...add, content: " " })).toThrow();
    expect(() => db.library({ ...add, content: "x".repeat(250001) })).toThrow();
    const { files } = db.library({ ...add, content: "Chapter one" });
    db.library({ ...add, collection: "Projects", content: "Chapter two" });
    const kept = db.library({ action: "remove", id: files[0]!.id });
    expect(kept.files.map(f => f.collection)).toEqual(["Projects"]);
  } finally {
    db.close();
  }
});

test("repeat searches follow additions and replacements from another window, including after a collection switch", () => {
  const dir = mkdtempSync(join(tmpdir(), "cloudless-library-"));
  const file = join(dir, "library.db");
  const reader = new CloudlessDatabase(file);
  const writer = new CloudlessDatabase(file);
  const collection = "Plans";
  const search = (group = collection) => reader.library({ action: "search", collection: group, query: "cafe" }).hits;
  const add = { action: "add", name: "Menu", collection };
  try {
    expect(search()).toEqual([]);
    const { files } = reader.library({ ...add, content: "Café hours: Monday" });
    expect(search()[0]?.text).toBe("Café hours: Monday");
    expect(search()[0]?.text).toBe("Café hours: Monday");
    writer.library({ action: "remove", id: files[0]!.id });
    writer.library({ ...add, content: "Café hours: Friday" });
    expect(search().map(h => h.text)).toEqual(["Café hours: Friday"]);
    expect(search("Other")).toEqual([]);
    expect(search()[0]?.text).toBe("Café hours: Friday");
  } finally {
    reader.close();
    writer.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a cancellation question finds the verb in the original page without arbitrary prefix matching", () => {
  const db = new CloudlessDatabase(":memory:");
  const collection = "Events";
  const query = "What is the cancellation deadline? Quote the sentence and cite its source.";
  try {
    db.library({ action: "add", collection, name: "Garden-workshop.pdf", content:
      "[Page 1]\nGarden workshop \nWe meet at the garden gate at 9 a.m. on Saturday.\nPlease cancel at least 48 hours before the workshop to receive a full refund." });
    const hits = db.library({ action: "search", collection, query }).hits;
    expect(hits[0]?.text).toContain("Please cancel at least 48 hours");
    expect(hits[0]?.page).toBe(1);
    db.library({ action: "add", collection, name: "Team.txt",
      content: "The Cancellara team lease runs through August." });
    expect(db.library({ action: "search", collection, query }).hits[0]?.name).toBe("Garden-workshop.pdf");
  } finally {
    db.close();
  }
});
