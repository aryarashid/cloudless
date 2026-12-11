import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, createReadStream, existsSync } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, open, readFile, rename, rm } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import { promisify } from "node:util";
import type { AppSettings, GeneratedImage } from "@cloudless/shared";
import { MODEL_CATALOG } from "../models/catalog.js";
import { ensureCloudlessDirs, resolveCloudlessPaths } from "../paths.js";
import { CloudlessDatabase } from "./database.js";

const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
const png = Buffer.from("89504e470d0a1a0a", "hex");

function record(value: unknown): Record<string, unknown> {
  if (!value || Array.isArray(value) || typeof value !== "object") throw new Error("Unexpected Apple chat data.");
  return value as Record<string, unknown>;
}

function timestamp(value: unknown) {
  const time = typeof value === "string" ? Date.parse(value) : NaN;
  if (!Number.isFinite(time)) throw new Error("A saved chat has an unreadable date.");
  return time;
}

function identifier(value: unknown) {
  if (typeof value !== "string" || !uuid.test(value)) throw new Error("A saved chat has an unreadable ID.");
  return value.toLowerCase();
}

async function regularFile(path: string) {
  try { return (await lstat(path)).isFile(); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function picture(root: string, output: string, name: string, messageId: string, prompt: string, createdAt: number): Promise<GeneratedImage | null> {
  if (!name || basename(name) !== name || name.startsWith(".") || name.includes("\\")) throw new Error("Invalid picture name in Apple chat.");
  const source = join(root, "Pictures", name);
  if (!await regularFile(source)) return null;
  const dest = join(output, messageId + ".png");
  if (extname(name).toLowerCase() === ".png") {
    await copyFile(source, dest, constants.COPYFILE_FICLONE);
  } else {
    // Image Playground also produces HEIC and JPEG. Convert with macOS Image I/O.
    await promisify(execFile)("/usr/bin/sips", ["-s", "format", "png", source, "--out", dest]);
  }
  const file = await open(dest, "r");
  const header = Buffer.alloc(24);
  try { await file.read(header, 0, header.length, 0); } finally { await file.close(); }
  if (!header.subarray(0, 8).equals(png) || header.toString("ascii", 12, 16) !== "IHDR") throw new Error("A saved Apple picture could not be read.");
  return { id: messageId, prompt, createdAt, modelId: "image-playground", modelName: "Image Playground",
    width: header.readUInt32BE(16), height: header.readUInt32BE(20), durationMs: null, url: "/api/images/" + messageId };
}

async function importChats(root: string, db: CloudlessDatabase, imagesDir: string) {
  const file = join(root, "conversations.json");
  if (!await regularFile(file)) return;
  const history: unknown = JSON.parse(await readFile(file, "utf8"));
  if (!Array.isArray(history)) throw new Error("The Apple chat history is unreadable.");
  for (const entry of history) {
    const chat = record(entry);
    if (typeof chat.title !== "string" || !Array.isArray(chat.messages)) throw new Error("Invalid saved Apple chat.");
    const id = identifier(chat.id);
    const updatedAt = timestamp(chat.updatedAt);
    db.createConversation("auto", chat.title, {id, createdAt: timestamp(chat.createdAt), updatedAt});
    for (const item of chat.messages) {
      const msg = record(item);
      if (typeof msg.content !== "string" || (msg.role !== "user" && msg.role !== "assistant")) throw new Error("Invalid saved Apple message.");
      const messageId = identifier(msg.id);
      const createdAt = timestamp(msg.createdAt);
      const image = typeof msg.pictureFile === "string" ? await picture(root, imagesDir, msg.pictureFile, messageId, msg.content, createdAt) : null;
      const notes: string[] = [];
      if (msg.pictureFile && !image) notes.push("The original picture file is missing.");
      if (typeof msg.webQuery === "string") notes.push("Web search: " + msg.webQuery);
      if (Array.isArray(msg.sources)) {
        for (const value of msg.sources) {
          const source = record(value);
          if (typeof source.title === "string" && typeof source.url === "string") {
            notes.push([source.title, source.url, source.snippet].filter(v => typeof v === "string" && v).join("\n"));
          }
        }
      }
      db.addMessage({ id: messageId, conversationId: id, role: msg.role, createdAt,
        content: [msg.content, ...notes].join("\n\n"), images: image ? [image] : null,
        reasoning: typeof msg.reasoning === "string" ? msg.reasoning : null,
        reasoningDurationMs: typeof msg.thinkingSeconds === "number" ? Math.round(msg.thinkingSeconds * 1000) : null,
        tokensPerSecond: typeof msg.tokensPerSecond === "number" ? msg.tokensPerSecond : null,
        modelId: typeof msg.modelLabel === "string" ? MODEL_CATALOG.find(m => m.displayName === msg.modelLabel)?.id ?? msg.modelLabel : null,
      }, { conversationUpdatedAt: updatedAt });
    }
  }
}

/** Publish a complete first-launch profile in one rename. The original phone-format files remain available. */
export async function migrateAppleProfile(root: string, target: string): Promise<void> {
  if (existsSync(target) || !["conversations.json", "settings.json", "Models"].some(name => existsSync(join(root, name)))) return;
  await mkdir(dirname(target), { recursive: true });
  const temp = await mkdtemp(join(dirname(target), ".apple-profile-"));
  const pulse = setInterval(() => console.log("CLOUDLESS_IMPORT_PROGRESS"), 5_000);
  try {
    const paths = resolveCloudlessPaths(temp);
    await ensureCloudlessDirs(paths);
    const db = new CloudlessDatabase(paths.dbPath);
    try {
      await importChats(root, db, paths.imagesDir);
      const settingsFile = join(root, "settings.json");
      const settings = await regularFile(settingsFile) ? record(JSON.parse(await readFile(settingsFile, "utf8"))) : {};
      const patch: Partial<AppSettings> = { webAccessEnabled: settings.automaticWebSearch === true };
      if (["system","light","dark"].includes(String(settings.appearance))) patch.theme = settings.appearance as AppSettings["theme"];
      if (typeof settings.storageLimitGB === "number" && settings.storageLimitGB >= 0) patch.storageBudgetGB = settings.storageLimitGB;
      db.updateSettings(patch);
    } finally { db.close(); }

    for (const model of MODEL_CATALOG) {
      const legacy = join(root, "Models", model.hfFile);
      if (!model.sha256 || !await regularFile(legacy) || (await lstat(legacy)).size !== model.sizeBytes) continue;
      const destination = join(paths.modelsDir, model.hfFile);
      await copyFile(legacy, destination, constants.COPYFILE_FICLONE);
      const hash = createHash("sha256");
      for await (const chunk of createReadStream(destination)) hash.update(chunk);
      if (hash.digest("hex") !== model.sha256) await rm(destination);
    }
    await rename(temp, target);
  } finally {
    clearInterval(pulse);
    await rm(temp, { recursive: true, force: true });
  }
}
