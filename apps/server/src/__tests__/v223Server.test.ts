import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HardwareProfile, ModelState } from "@cloudless/shared";
import { ModelManager } from "../models/manager.js";
import { ensureCloudlessDirs, resolveCloudlessPaths } from "../paths.js";
import { LlamaRuntime } from "../runtime/llamaRuntime.js";
import { CloudlessDatabase } from "../storage/database.js";

const hardware = { tier: "standard", freeDiskBytes: 100 * 1024 ** 3, totalMemoryGB: 16 } as HardwareProfile;
const directories: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function fixturePaths() {
  const dir = await mkdtemp(join(tmpdir(), "cloudless-v223-"));
  directories.push(dir);
  vi.stubEnv("CLOUDLESS_DATA_DIR", dir);
  const paths = resolveCloudlessPaths();
  await ensureCloudlessDirs(paths);
  return paths;
}

async function downloadFixture() {
  const paths = await fixturePaths();
  const manager = new ModelManager(paths, hardware);
  await manager.initialize();
  const state = [...(manager as unknown as { states: Map<string, ModelState> }).states.values()][0]!;
  state.definition = { ...state.definition, sizeBytes: 16, sha256: undefined };
  manager.setStorageManager({
    ensureSpaceForDownload: async () => ({ ok: true, freedBytes: 0 }),
    reserveDownloadBytes: vi.fn(), releaseDownloadBytes: vi.fn(),
  });
  return { manager, state, paths, part: join(paths.modelsDir, state.definition.hfFile + ".part") };
}

describe("model download correctness", () => {
  it("refuses a new download while that model's files are being deleted", async () => {
    const { manager, state } = await downloadFixture();
    let release!: () => void;
    const gate = new Promise<null>((resolve) => { release = () => resolve(null); });
    const internal = manager as unknown as {
      mmprojDownloads: Map<string, { controller: AbortController; promise: Promise<string | null> }>;
      runDownload(): Promise<Partial<ModelState>>;
    };
    // Hold a real deletion while it waits for an aborted projector transfer to close.
    const controller = new AbortController();
    internal.mmprojDownloads.set(state.definition.id, {
      controller, promise: gate.finally(() => { internal.mmprojDownloads.delete(state.definition.id); }),
    });
    const download = vi.spyOn(internal, "runDownload").mockResolvedValue({ status: "not_installed" });
    const deleting = manager.deleteModel(state.definition.id);
    try {
      expect(controller.signal.aborted).toBe(true);
      await expect(manager.startDownload(state.definition.id)).rejects.toThrow(/being removed/i);
      expect(download).not.toHaveBeenCalled();
    } finally {
      release();
      await deleting;
    }
    await manager.startDownload(state.definition.id);
    expect(download).toHaveBeenCalledTimes(1);
  });

  it.each([undefined, "bytes 8-3/16", "bytes 8-15/8"])(
    "rejects an unverifiable resume range (%s) before appending bytes",
    async (range) => {
      const { manager, state, part } = await downloadFixture();
      const prefix = Buffer.from("GGUF1234");
      await writeFile(part, prefix);
      const cancel = vi.fn();
      const body = new ReadableStream<Uint8Array>({
        start(controller) { controller.enqueue(Buffer.from("567890ab")); }, cancel,
      });
      const headers: Record<string, string> = { "content-length": "8" };
      if (range) headers["content-range"] = range;
      vi.stubGlobal("fetch", vi.fn(async () => new Response(body, { status: 206, headers })));
      const once = (manager as unknown as {
        downloadOnce(state: ModelState, signal: AbortSignal): Promise<string>;
      }).downloadOnce.bind(manager);
      await expect(once(state, new AbortController().signal)).rejects.toThrow(/range mismatch/i);
      expect(cancel).toHaveBeenCalledOnce();
      // The ambiguous partial must never be installed as a complete model.
      await expect(readFile(part.replace(/\.part$/, ""))).rejects.toMatchObject({ code: "ENOENT" });
    },
  );

  it("resumes a model from a valid range without losing the saved prefix", async () => {
    const { manager, state, part } = await downloadFixture();
    await writeFile(part, "GGUF1234");
    vi.stubGlobal("fetch", vi.fn(async () => new Response("567890ab", {
      status: 206, headers: { "content-range": "bytes 8-15/16", "content-length": "8" },
    })));
    const installed = await (manager as unknown as {
      downloadOnce(state: ModelState, signal: AbortSignal): Promise<string>;
    }).downloadOnce(state, new AbortController().signal);
    expect(await readFile(installed, "utf8")).toBe("GGUF1234567890ab");
  });
});

describe("Unicode chat search", () => {
  it("finds non-ASCII case-insensitive substrings in titles and messages", () => {
    const db = new CloudlessDatabase(":memory:");
    try {
      const title = db.createConversation("model", "МОСКВА");
      const body = db.createConversation("model", "Travel");
      const message = db.addMessage({ conversationId: body.id, role: "user", content: "МОСКВА" });
      // This is a mid-word query, so FTS prefix matching cannot hide a broken fallback.
      expect(db.listConversations("оскв").map((item) => item.id).sort()).toEqual([title.id, body.id].sort());
      expect(db.searchMessages("оскв").map((item) => item.messageId)).toEqual([message.id]);
    } finally {
      db.close();
    }
  });
});

describe("vision inference errors", () => {
  it("surfaces a loaded vision model's error instead of answering without the image", async () => {
    const runtime = new LlamaRuntime(await fixturePaths(), hardware);
    vi.spyOn(runtime, "ensureModelLoaded").mockResolvedValue();
    Object.assign(runtime, { server: { port: 9999, apiKey: null } });
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response('{"error":{"message":"Image decoding failed"}}', { status: 500 }))
      .mockResolvedValueOnce(new Response('data: {"choices":[{"delta":{"content":"I see a cat"}}]}\n\ndata: [DONE]\n\n'));
    vi.stubGlobal("fetch", fetchMock);
    await expect(runtime.streamChatCompletion({
      modelId: "vision-model", modelPath: "/model.gguf", mmprojPath: "/mmproj.gguf", contextLength: 4096,
      messages: [{ role: "user", content: [
        { type: "text", text: "What is in this image?" },
        { type: "image_url", image_url: { url: "data:image/png;base64,test" } },
      ] }],
    }, vi.fn())).rejects.toThrow(/Image decoding failed/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
