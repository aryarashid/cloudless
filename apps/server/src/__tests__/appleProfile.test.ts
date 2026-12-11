import { mkdtemp, readFile, rm, writeFile, mkdir, access } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, expect, it } from "vitest";
import { resolveCloudlessPaths } from "../paths.js";
import { migrateAppleProfile } from "../storage/appleProfile.js";
import { CloudlessDatabase } from "../storage/database.js";

let root: string, target: string;
const id = "8a7f12df-826f-435c-8955-968bb3fe9072";
const messageId = "a4bc9829-eb91-4eaf-b255-6c993fe8b2fd";
const date = "2025-03-01T14:00:00Z";
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==","base64");
const history = JSON.stringify([{ id, title: "Saved trip", createdAt: date, updatedAt: date,
  messages: [{id: messageId, role: "assistant", content: "Train times", reasoning: "Read table", createdAt: date,
    sources: [{title: "Station", url: "https://example.com/station", snippet: "At noon"}],
    pictureFile: messageId + ".png"}] }]);
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "cloudless-apple-upgrade-"));
  target = join(root, "Local AI");
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

it("retains conversation identity, ordering, search citations, pictures and settings across an upgrade and a restart", async () => {
  await mkdir(join(root, "Pictures"));
  await writeFile(join(root, "Pictures", messageId + ".png"), png);
  await writeFile(join(root, "conversations.json"), history);
  await writeFile(join(root, "settings.json"), JSON.stringify({appearance:"dark", storageLimitGB:10, webSearchEnabled:true}));
  await migrateAppleProfile(root, target);
  const paths = resolveCloudlessPaths(target);
  const db = new CloudlessDatabase(paths.dbPath);
  try {
    expect(db.getConversation(id)).toMatchObject({ title:"Saved trip", createdAt:Date.parse(date), updatedAt:Date.parse(date) });
    expect(db.listMessages(id)[0]).toMatchObject({id:messageId, reasoning:"Read table", createdAt:Date.parse(date),
      content: expect.stringContaining("https://example.com/station"), images:[{id:messageId,width:1,height:1}]});
    expect(db.getSettings()).toMatchObject({ theme:"dark",storageBudgetGB:10,webAccessEnabled:false });
    expect(await readFile(join(paths.imagesDir, messageId + ".png"))).toEqual(png);
    db.updateConversation(id, {title:"Edited after upgrade"});
  } finally { db.close(); }
  await migrateAppleProfile(root,target);
  const reopened = new CloudlessDatabase(paths.dbPath);
  try { expect(reopened.getConversation(id)?.title).toBe("Edited after upgrade"); } finally { reopened.close(); }
  expect(await readFile(join(root, "conversations.json"),"utf8")).toBe(history);
});

it("leaves a damaged source in place and retries once the original is recovered", async () => {
  await writeFile(join(root, "conversations.json"), "[");
  await expect(migrateAppleProfile(root, target)).rejects.toThrow();
  expect(await readFile(join(root,"conversations.json"),"utf8")).toBe("[");
  await expect(access(target)).rejects.toThrow();
  await writeFile(join(root, "conversations.json"), history);
  await migrateAppleProfile(root,target);
  await expect(access(resolveCloudlessPaths(target).dbPath)).resolves.toBeUndefined();
});
