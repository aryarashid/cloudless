import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { StoreBookmarks } from "./storeBookmarks";

const folders: string[] = [];
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "cloudless-bookmarks-"));
  folders.push(root);
  return join(root, "grants.json");
}
afterEach(() => { folders.splice(0).forEach(root => rmSync(root, { force: true, recursive: true })); });

it("can open chat and let the user choose a folder again after a damaged bookmark file", () => {
  const file = fixture();
  writeFileSync(file, "{");
  const start = vi.fn(() => vi.fn());
  const grants = new StoreBookmarks(file, start);
  expect(start).not.toHaveBeenCalled();
  grants.grant("/example", "new-grant", true);
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ "/example": "new-grant" });
  grants.close();
});
it("reopens only persistent grants and releases replaced and transient grants", () => {
  const file = fixture();
  const release = vi.fn();
  const start = vi.fn(() => release);
  const grants = new StoreBookmarks(file, start);
  grants.grant("/project", "first", true);
  grants.grant("/project", "second", true);
  grants.grant("/model", "session-only", false);
  grants.close();
  expect(release).toHaveBeenCalledTimes(3);
  start.mockClear();
  new StoreBookmarks(file, start).close();
  expect(start.mock.calls).toEqual([["second"]]);
});
