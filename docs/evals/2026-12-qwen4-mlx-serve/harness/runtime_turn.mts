// Real Cloudless MlxRuntime turns against mlx-serve with the pinned 4-bit pack (64 GB tier).
// Usage (from apps/server): npx tsx ~/.dispatch/mlxserve-eval/harness/runtime_turn.ts <worktree>/apps/server
import { mkdir, readFile, symlink, writeFile, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";

const serverDir = process.argv[2]!;
const R = path.join(os.homedir(), ".dispatch/mlxserve-eval");
const root = path.join(R, "rt-test");
const { MlxRuntime } = await import(path.join(serverDir, "src/runtime/mlxRuntime.ts"));
const { LONG_CONTEXT_PROFILES } = await import(path.join(serverDir, "src/models/longContext.ts"));
const { applyContextWindowSetting } = await import(path.join(serverDir, "src/hardware/profiler.ts"));
// The person chose 512K in the model controls (the 64 GB tier maximum).
applyContextWindowSetting({ modelControls: { "qwen4-35b-a3b": { contextWindowTokens: 524_288 } } });

const tier = LONG_CONTEXT_PROFILES["qwen4-35b-a3b"].tiers.find((t: { minMemoryGB: number }) => t.minMemoryGB === 60);
const pack = tier.pack;
await rm(root, { recursive: true, force: true });
const paths = {
  dataDir: path.join(root, "data"),
  modelsDir: path.join(root, "data/models"),
  imageModelsDir: path.join(root, "data/image-models"),
  imagesDir: path.join(root, "data/images"),
  runtimeDir: path.join(root, "runtime"),
  sdRuntimeDir: path.join(root, "runtime/sd"),
  dbPath: path.join(root, "data/cloudless.db"),
  logsDir: path.join(root, "logs"),
};
const repoDir = path.join(paths.dataDir, "mlx-cache/hub", `models--${pack.repo.replace(/\//g, "--")}`);
const snap = path.join(repoDir, "snapshots", pack.revision);
await mkdir(snap, { recursive: true });
await mkdir(path.join(repoDir, "refs"), { recursive: true });
await writeFile(path.join(repoDir, "refs/main"), pack.revision);
for (const file of pack.files) await symlink(path.join(R, "models/qwen4-oq4e-mtp", file), path.join(snap, file));

process.env.CLOUDLESS_MLX_PYTHON = path.join(os.homedir(), ".cloudless/runtime/mlx/bin/python");
process.env.CLOUDLESS_MLX_SERVE_PATH = path.join(R, "release/x/mlx-serve-macos-arm64/mlx-serve");

const hardware = {
  platform: "darwin", arch: "arm64", cpuModel: "Apple M5 Max", cpuCores: 18,
  totalMemoryBytes: 64 * 2 ** 30, totalMemoryGB: 64, availableMemoryGB: 40, freeDiskBytes: 1e12, freeDiskGB: 1000,
  gpuAcceleration: "metal", gpuName: "Apple M5 Max", gpuMemoryGB: 48, isAppleSilicon: true,
  tier: "workstation", tierLabel: "Workstation", summary: "test",
};
const runtime = new MlxRuntime(paths, hardware, { isNetworkAllowed: () => false, loadTimeoutMs: 15 * 60_000 });
// The router detects before routing a turn; do the same, and check the router would pick MLX.
await runtime.detectMlx();
console.log(JSON.stringify({ available: runtime.isAvailable(), canServe: runtime.canServe("qwen4-35b-a3b"), tier: runtime.longContextTier("qwen4-35b-a3b")?.minMemoryGB }));

const prompt = JSON.parse(await readFile(path.join(R, "prompts/512k.json"), "utf8"));
const tools = [{
  type: "function",
  function: {
    name: "save_note",
    description: "Save a short note for the person.",
    parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
  },
}];

async function turn(label: string, contextLength: number, messages: unknown[], extra: Record<string, unknown> = {}) {
  const t0 = Date.now();
  let firstAt: number | null = null;
  const kinds: Record<string, number> = {};
  const result = await runtime.streamChatCompletion(
    { modelId: "qwen4-35b-a3b", modelPath: "", contextLength, messages, tools, temperature: 0.7, ...extra },
    (chunk: { type?: string }) => {
      firstAt ??= Date.now();
      const k = chunk.type ?? "?";
      kinds[k] = (kinds[k] ?? 0) + 1;
    },
  );
  const rec = {
    label, contextLength, totalS: (Date.now() - t0) / 1000, firstChunkS: firstAt ? (firstAt - t0) / 1000 : null,
    loadMs: result.loadMs, aborted: result.aborted, finish: result.finishReason, tps: result.tokensPerSecond,
    promptTps: result.promptTokensPerSecond, reasoningChars: result.reasoning?.length ?? 0,
    content: result.content.slice(0, 200), toolCalls: result.toolCalls, chunkKinds: kinds,
    needle: prompt.needles[1].code, needleFound: result.content.includes(prompt.needles[1].code),
  };
  console.log(JSON.stringify(rec));
  return result;
}

const system = { role: "system", content: "You are a helpful assistant. Answer from the documents the user shares." };
const ask = { role: "user", content: `${prompt.doc}\n\nWhat is the code for the ${prompt.needles[1].item}? Reply with the code first.` };
try {
  // 1. Cold 512K turn with thinking on "low": prefill runs far past the 90 s first-token watchdog.
  const a = await turn("cold-512k-low", 524_288, [system, ask], { thinkingChoice: "low" });
  // 2. Warm turn on the cached prefix that should call the tool.
  await turn("warm-tool-call", 524_288, [system, ask, { role: "assistant", content: a.content },
    { role: "user", content: "Save that code as a note with the save_note tool." }], { enableThinking: false });
  // 3. A smaller window restarts mlx-serve (loadMs should be set).
  const short = { role: "user", content: "In one sentence: what is a hash map?" };
  applyContextWindowSetting({ modelControls: { "qwen4-35b-a3b": { contextWindowTokens: 262_144 } } });
  await turn("window-change-256k", 262_144, [system, short], { enableThinking: false });
} finally {
  await runtime.stop();
  const log = await readFile(path.join(paths.logsDir, "mlx-serve.log"), "utf8").catch(() => "");
  console.log("--- mlx-serve.log tail\n" + log.split("\n").filter((l) => /error|timeout|ctx|kv|listen|warn/i.test(l)).slice(-15).join("\n"));
}
