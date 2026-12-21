import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, readdir, statfs } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { GpuAcceleration, HardwareProfile, HardwareTier } from "@cloudless/shared";
import { longContextMaxTokens, longContextTierFor } from "../models/longContext.js";
import { detectMacOSVersion } from "../runtime/mlxServe.js";

const execFileAsync = promisify(execFile);
const GB = 1024 ** 3;

const CONTEXT_CAP_BY_TIER: Record<HardwareTier, number> = {
  compact: 4096,
  standard: 8192,
  performance: 16384,
  workstation: 32768,
};

/** High-memory workstations (64 GB+ unified memory) can comfortably run 64K context windows. */
const HIGH_MEMORY_WORKSTATION_GB = 60;
const HIGH_MEMORY_WORKSTATION_CONTEXT_CAP = 65536;

/**
 * A development-only cap in tokens, from CLOUDLESS_DEV_CONTEXT_CAP, so a large computer can stand in
 * for a small one. Only a whole number above zero counts. The desktop app sets CLOUDLESS_PACKAGED=1
 * on the server of a packaged build, and that server ignores the cap.
 */
function devContextCap(env: NodeJS.ProcessEnv): number {
  if (env.CLOUDLESS_PACKAGED === "1") return Infinity;
  const value = env.CLOUDLESS_DEV_CONTEXT_CAP?.trim() ?? "";
  return /^\d+$/.test(value) && Number(value) > 0 ? Number(value) : Infinity;
}

/** Smallest and largest context window a person can choose in the model controls. */
export const MIN_CHOSEN_CONTEXT = 2_048;
export const MAX_CHOSEN_CONTEXT = 1_048_576;

/**
 * Context windows the person chose in the model controls, by model id. Set from saved settings at
 * start and whenever they change. A model with no entry gets Cloudless's own choice.
 */
let chosenContextWindows = new Map<string, number>();

/** True when `value` is a context window the model controls accept. */
export function isChosenContextWindow(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= MIN_CHOSEN_CONTEXT && value <= MAX_CHOSEN_CONTEXT;
}

/** Applies the context windows saved in the model controls. */
export function applyContextWindowSetting(settings: { modelControls?: Record<string, { contextWindowTokens?: number }> }): void {
  const next = new Map<string, number>();
  for (const [modelId, controls] of Object.entries(settings.modelControls ?? {})) {
    if (isChosenContextWindow(controls?.contextWindowTokens)) next.set(modelId, controls.contextWindowTokens);
  }
  chosenContextWindows = next;
}

/** The context window the person chose for this model, or null when Cloudless picks. */
export function chosenContextWindowTokens(modelId: string): number | null {
  return chosenContextWindows.get(modelId) ?? null;
}

/** The most context Cloudless gives any model on this computer by itself. */
function tierContextCap(tier: HardwareTier, totalMemoryGB?: number): number {
  return tier === "workstation" && typeof totalMemoryGB === "number" && totalMemoryGB >= HIGH_MEMORY_WORKSTATION_GB
    ? HIGH_MEMORY_WORKSTATION_CONTEXT_CAP
    : CONTEXT_CAP_BY_TIER[tier];
}

/**
 * The context window a model gets on this computer: its own length, capped by the tier (with extra
 * headroom on 64 GB+ workstations) and, in development, by CLOUDLESS_DEV_CONTEXT_CAP. With `modelId`,
 * a window the person chose for that model takes the tier cap's place. Respect a native window shorter than 2048.
 */
export function effectiveContextLength(
  contextLength: number,
  tier: HardwareTier,
  env: NodeJS.ProcessEnv = process.env,
  totalMemoryGB?: number,
  modelId?: string,
): number {
  let cap: number;
  if (modelId === undefined) {
    cap = tierContextCap(tier, totalMemoryGB);
  } else {
    // A long-context model (see models/longContext.ts) gets its measured window on a large Mac, and
    // a chosen window never goes past what this Mac's memory holds for it.
    const longTier = longContextTierFor(modelId, totalMemoryGB);
    cap = chosenContextWindowTokens(modelId) ?? longTier?.automaticTokens ?? tierContextCap(tier, totalMemoryGB);
    const modelMax = longContextMaxTokens(modelId, totalMemoryGB);
    if (modelMax !== null) cap = Math.min(cap, modelMax);
  }
  return Math.min(contextLength, Math.max(2048, Math.min(cap, devContextCap(env))));
}

/** The longest context a model supports: an added model's own limit, or a catalog model's length. */
export function maxContextFor(definition: { contextLength: number; nativeContextLength?: number }): number {
  const native = definition.nativeContextLength;
  return typeof native === "number" && Number.isFinite(native) && native > 0 ? native : definition.contextLength;
}

/** The window Cloudless picks for this model by itself, ignoring any choice the person made. */
export function automaticContextWindowFor(
  definition: { id?: string; contextLength: number; nativeContextLength?: number },
  hardware: Pick<HardwareProfile, "tier" | "totalMemoryGB">,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const length = Math.min(definition.contextLength, maxContextFor(definition));
  const longTier = definition.id === undefined ? null : longContextTierFor(definition.id, hardware.totalMemoryGB);
  if (longTier) return Math.min(length, Math.max(2048, Math.min(longTier.automaticTokens, devContextCap(env))));
  return effectiveContextLength(length, hardware.tier, env, hardware.totalMemoryGB);
}

/**
 * The context window a chat with this model runs at. A model the person added keeps the window
 * Cloudless sized to this computer's memory, unless they chose one for it: then it can go up to the
 * model's own limit.
 */
export function contextWindowFor(
  definition: { id: string; contextLength: number; nativeContextLength?: number },
  hardware: Pick<HardwareProfile, "tier" | "totalMemoryGB">,
  env: NodeJS.ProcessEnv = process.env,
): number {
  if (chosenContextWindowTokens(definition.id) === null) return automaticContextWindowFor(definition, hardware, env);
  return effectiveContextLength(maxContextFor(definition), hardware.tier, env, hardware.totalMemoryGB, definition.id);
}

const TIER_LABELS: Record<HardwareTier, string> = {
  compact: "Everyday",
  standard: "Capable",
  performance: "Powerful",
  workstation: "Workstation",
};

async function run(cmd: string, args: string[], timeoutMs = 3000): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(cmd, args, {
      timeout: timeoutMs,
      windowsHide: true,
      encoding: "utf8",
    });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

function cleanCpuModel(raw: string): string {
  return raw
    .replace(/\((R|TM|tm|r)\)/g, "")
    .replace(/\bCPU\b/g, "")
    .replace(/@\s*[\d.]+\s*GHz/i, "")
    .replace(/\b\d+-Core Processor\b/i, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function classifyHardwareTier(
  totalMemoryGB: number,
  // Kept for future tuning; tiers are currently set by memory alone.
  _gpuAcceleration: GpuAcceleration,
): { tier: HardwareTier; tierLabel: string } {
  // Round so 15.9 GB machines (reported RAM is often a bit under the sticker) land
  // where the sticker says.
  const gb = Math.round(totalMemoryGB);
  let tier: HardwareTier;
  if (gb <= 10) tier = "compact";
  else if (gb <= 20) tier = "standard";
  else if (gb <= 44) tier = "performance";
  else tier = "workstation";

  return { tier, tierLabel: TIER_LABELS[tier] };
}

async function detectCpuModel(): Promise<string> {
  if (process.platform === "darwin") {
    const brand = await run("sysctl", ["-n", "machdep.cpu.brand_string"]);
    if (brand) return cleanCpuModel(brand);
  }
  const fromOs = os.cpus()[0]?.model;
  if (fromOs) return cleanCpuModel(fromOs);
  return "Unknown processor";
}

export async function detectAvailableMemoryBytes(totalBytes: number): Promise<number> {
  // os.freemem() on macOS ignores reclaimable cache, so it looks alarmingly low.
  if (process.platform === "darwin") {
    const out = await run("vm_stat", []);
    if (out) {
      const pageSize = Number(/page size of (\d+) bytes/.exec(out)?.[1] ?? 16384);
      const pages = (label: string) => {
        const match = new RegExp(`${label}:\\s+(\\d+)`).exec(out);
        return match ? Number(match[1]) : 0;
      };
      const reclaimable =
        pages("Pages free") +
        pages("Pages inactive") +
        pages("Pages speculative") +
        pages("Pages purgeable");
      const bytes = reclaimable * pageSize;
      if (bytes > 0 && bytes <= totalBytes) return bytes;
    }
  }
  // os.freemem() on Linux is MemFree, which also ignores reclaimable page cache.
  if (process.platform === "linux") {
    try {
      const meminfo = await readFile("/proc/meminfo", "utf8");
      const kb = Number(/^MemAvailable:\s+(\d+)\s*kB/m.exec(meminfo)?.[1] ?? 0);
      const bytes = kb * 1024;
      if (bytes > 0 && bytes <= totalBytes) return bytes;
    } catch {
      // fall back below
    }
  }
  return Math.min(os.freemem(), totalBytes);
}

function nearestExistingDir(target: string): string {
  let current = path.resolve(target);
  while (!existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return current;
}

export async function getFreeDiskBytes(dir: string): Promise<number> {
  try {
    const stats = await statfs(nearestExistingDir(dir));
    const bytes = Number(stats.bavail) * Number(stats.bsize);
    return Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  } catch {
    return 0;
  }
}

/* ------------------------------------------------------------------------ */
/* GPU vendor and acceleration backend                                      */
/* ------------------------------------------------------------------------ */

export type GpuVendor = "apple" | "nvidia" | "amd" | "intel" | "other" | "none";

/**
 * The engine build to prefer. Wider than the shared `GpuAcceleration` because
 * ROCm is a server-side detail: the app shows ROCm machines as "vulkan" (also a
 * working fallback on AMD), while the runtimes pick ROCm builds first.
 */
export type GpuBackend = "metal" | "cuda" | "rocm" | "vulkan" | "cpu";

export interface DetectedHardware extends HardwareProfile {
  gpuVendor: GpuVendor;
  gpuBackend: GpuBackend;
}

/** Keeps every probe short so startup never waits on a slow driver tool. */
const PROBE_TIMEOUT_MS = 1500;

/** Classifies a GPU by its marketing or driver name. */
export function classifyGpuVendor(name: string | null | undefined): GpuVendor {
  if (!name) return "none";
  if (/\b(nvidia|geforce|quadro|tesla|rtx|gtx)\b/i.test(name)) return "nvidia";
  if (/\b(amd|radeon|instinct|firepro|ati)\b/i.test(name)) return "amd";
  // Word boundaries: a bare "arc" would also match "Search" or "Parcel".
  if (/\b(intel|iris(\(r\))?|uhd graphics|hd graphics|arc)\b/i.test(name)) return "intel";
  if (/\bapple\b/i.test(name)) return "apple";
  return "other";
}

/** Software rasterisers and remote adapters are not real GPUs. */
function isSoftwareAdapter(name: string): boolean {
  return /llvmpipe|swiftshader|lavapipe|softpipe|basic (display|render)|remote|virtual|microsoft hyper-v/i.test(name);
}

/** The backend the runtimes should try first. Works on any HardwareProfile. */
export function gpuBackendOf(hardware: Pick<HardwareProfile, "gpuAcceleration"> & { gpuBackend?: GpuBackend }): GpuBackend {
  return hardware.gpuBackend ?? hardware.gpuAcceleration;
}

/** Converts a backend to the value the app understands. */
export function toGpuAcceleration(backend: GpuBackend): GpuAcceleration {
  return backend === "rocm" ? "vulkan" : backend;
}

const PCI_VENDOR: Record<string, GpuVendor> = {
  "0x10de": "nvidia",
  "0x1002": "amd",
  "0x1022": "amd",
  "0x8086": "intel",
};

/** PCI display vendors from sysfs (Linux). Instant: no process spawn. */
async function linuxPciGpuVendors(): Promise<Set<GpuVendor>> {
  const vendors = new Set<GpuVendor>();
  let entries: string[];
  try {
    entries = await readdir("/sys/class/drm");
  } catch {
    return vendors;
  }
  await Promise.all(
    entries
      .filter((entry) => /^card\d+$/.test(entry))
      .map(async (entry) => {
        try {
          const id = (await readFile(`/sys/class/drm/${entry}/device/vendor`, "utf8")).trim().toLowerCase();
          const vendor = PCI_VENDOR[id];
          if (vendor) vendors.add(vendor);
        } catch {
          // not a PCI device
        }
      }),
  );
  return vendors;
}

/**
 * ROCm needs the amdgpu compute node plus a ROCm user space. `rocminfo`
 * confirms a usable gfx agent; without it, `/dev/kfd` plus `/opt/rocm` is a
 * weaker hint that the llama.cpp probe ladder can still correct.
 */
async function detectRocm(): Promise<{ usable: boolean; name: string | null }> {
  if (!existsSync("/dev/kfd")) return { usable: false, name: null };
  const info = await run("rocminfo", [], PROBE_TIMEOUT_MS);
  if (info) {
    const hasGfxAgent = /Name:\s+gfx\d+/i.test(info);
    const name =
      /Marketing Name:\s+(.*(?:Radeon|Instinct|AMD).*)/i.exec(info)?.[1]?.trim() ?? null;
    return { usable: hasGfxAgent, name };
  }
  return { usable: existsSync("/opt/rocm"), name: null };
}

interface GpuDetection {
  gpuAcceleration: GpuAcceleration;
  gpuBackend: GpuBackend;
  gpuVendor: GpuVendor;
  gpuName: string;
  gpuMemoryGB?: number;
}

function gpuResult(backend: GpuBackend, vendor: GpuVendor, gpuName: string, gpuMemoryGB?: number): GpuDetection {
  return {
    gpuAcceleration: toGpuAcceleration(backend),
    gpuBackend: backend,
    gpuVendor: vendor,
    gpuName,
    ...(typeof gpuMemoryGB === "number" && Number.isFinite(gpuMemoryGB) && gpuMemoryGB > 0 ? { gpuMemoryGB } : {}),
  };
}

/** Parses `nvidia-smi --query-gpu=name,memory.total --format=csv,noheader,nounits`, picking the largest GPU. */
export function parseNvidiaSmiOutput(output: string | null | undefined): { name: string; memoryGB?: number } | null {
  if (!output) return null;
  let best: { name: string; memoryGB?: number } | null = null;
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split(",").map((part) => part.trim());
    const name = parts[0];
    if (!name) continue;
    const mib = parts[1] ? Number(parts[1]) : NaN;
    const memoryGB = Number.isFinite(mib) && mib > 0 ? Math.max(1, Math.round(mib / 1024)) : undefined;
    if (!best || (memoryGB ?? 0) > (best.memoryGB ?? 0)) {
      best = memoryGB !== undefined ? { name, memoryGB } : { name };
    }
  }
  return best;
}

async function detectGpuLinux(): Promise<GpuDetection> {
  const pciVendors = await linuxPciGpuVendors();
  // All probes in parallel, so the worst case is one timeout, not their sum.
  const [nvidiaRaw, vulkan, rocm] = await Promise.all([
    run("nvidia-smi", ["--query-gpu=name,memory.total", "--format=csv,noheader,nounits"], PROBE_TIMEOUT_MS),
    run("vulkaninfo", ["--summary"], PROBE_TIMEOUT_MS),
    pciVendors.has("amd") || pciVendors.size === 0 ? detectRocm() : Promise.resolve({ usable: false, name: null }),
  ]);
  const nvidia = parseNvidiaSmiOutput(nvidiaRaw);
  if (nvidia) return gpuResult("cuda", "nvidia", nvidia.name, nvidia.memoryGB);

  const vulkanNames = vulkan
    ? [...vulkan.matchAll(/deviceName\s*=\s*(.+)/g)].map((m) => m[1]!.trim()).filter((n) => !isSoftwareAdapter(n))
    : [];
  if (rocm.usable) {
    const name = rocm.name ?? vulkanNames.find((n) => classifyGpuVendor(n) === "amd") ?? "AMD GPU";
    return gpuResult("rocm", "amd", name);
  }
  // Prefer a discrete-vendor device when Vulkan lists several.
  const vulkanName =
    vulkanNames.find((n) => classifyGpuVendor(n) === "nvidia" || classifyGpuVendor(n) === "amd") ??
    vulkanNames[0];
  if (vulkanName) return gpuResult("vulkan", classifyGpuVendor(vulkanName), vulkanName);
  return gpuResult("cpu", "none", "CPU only");
}

/** Display adapters from the registry: `reg.exe` starts far faster than PowerShell. */
async function windowsAdapterNames(): Promise<string[]> {
  const [registry, cim] = await Promise.all([
    run(
      "reg",
      ["query", "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}", "/s", "/v", "DriverDesc"],
      PROBE_TIMEOUT_MS,
    ),
    run("powershell", ["-NoProfile", "-Command", "(Get-CimInstance Win32_VideoController).Name"], PROBE_TIMEOUT_MS),
  ]);
  const names = new Set<string>();
  for (const match of registry?.matchAll(/DriverDesc\s+REG_SZ\s+(.+)/g) ?? []) names.add(match[1]!.trim());
  for (const line of cim?.split(/\r?\n/) ?? []) if (line.trim()) names.add(line.trim());
  return [...names].filter((name) => !isSoftwareAdapter(name));
}

async function detectGpuWindows(): Promise<GpuDetection> {
  const [nvidiaRaw, names] = await Promise.all([
    run("nvidia-smi", ["--query-gpu=name,memory.total", "--format=csv,noheader,nounits"], PROBE_TIMEOUT_MS),
    windowsAdapterNames(),
  ]);
  const nvidia = parseNvidiaSmiOutput(nvidiaRaw);
  if (nvidia) return gpuResult("cuda", "nvidia", nvidia.name, nvidia.memoryGB);
  const rank: GpuVendor[] = ["nvidia", "amd", "intel"];
  for (const vendor of rank) {
    const name = names.find((n) => classifyGpuVendor(n) === vendor);
    // Intel: only Arc and Iris Xe are worth the Vulkan build; older UHD runs better on the CPU.
    if (name && (vendor !== "intel" || /\b(arc|iris(\(r\))?\s*xe)\b/i.test(name))) {
      return gpuResult("vulkan", vendor, name);
    }
  }
  return gpuResult("cpu", "none", "CPU only");
}

async function detectGpu(isAppleSilicon: boolean): Promise<GpuDetection> {
  if (isAppleSilicon) return gpuResult("metal", "apple", "Apple GPU");
  if (process.platform === "darwin") {
    // Intel Mac: the llama.cpp x64 build runs on the CPU.
    return gpuResult("cpu", "intel", "Integrated graphics");
  }
  if (process.platform === "linux") return detectGpuLinux();
  if (process.platform === "win32") return detectGpuWindows();
  return gpuResult("cpu", "none", "CPU only");
}

function buildSummary(
  cpuModel: string,
  totalMemoryGB: number,
  isAppleSilicon: boolean,
  gpuName: string,
  gpuAcceleration: GpuAcceleration,
): string {
  const memory = `${totalMemoryGB} GB ${isAppleSilicon ? "unified memory" : "memory"}`;
  const parts = [cpuModel, memory];
  if (!isAppleSilicon && gpuAcceleration !== "cpu") parts.push(gpuName);
  return parts.join(", ");
}

export async function detectHardware(dataDir?: string): Promise<DetectedHardware> {
  const platform = (["darwin", "win32", "linux"] as const).includes(
    process.platform as "darwin" | "win32" | "linux",
  )
    ? (process.platform as HardwareProfile["platform"])
    : "linux";
  const arch: HardwareProfile["arch"] = process.arch === "arm64" ? "arm64" : "x64";
  const isAppleSilicon = platform === "darwin" && arch === "arm64";

  const totalMemoryBytes = os.totalmem();
  const totalMemoryGB = Math.round(totalMemoryBytes / GB);

  const [cpuModel, availableBytes, freeDiskBytes, gpu, macOSVersion] = await Promise.all([
    detectCpuModel(),
    detectAvailableMemoryBytes(totalMemoryBytes),
    getFreeDiskBytes(dataDir ?? os.homedir()),
    detectGpu(isAppleSilicon),
    detectMacOSVersion(platform),
  ]);

  const cpuCores = os.availableParallelism?.() ?? os.cpus().length;
  const { tier, tierLabel } = classifyHardwareTier(totalMemoryGB, gpu.gpuAcceleration);
  const gpuName = isAppleSilicon ? `${cpuModel} GPU` : gpu.gpuName;
  const gpuMemoryGB = isAppleSilicon ? Math.max(2, Math.round(totalMemoryGB * 0.75)) : gpu.gpuMemoryGB;

  return {
    platform,
    arch,
    cpuModel,
    cpuCores,
    totalMemoryBytes,
    totalMemoryGB,
    availableMemoryGB: Math.round((availableBytes / GB) * 10) / 10,
    freeDiskBytes,
    freeDiskGB: Math.round((freeDiskBytes / GB) * 10) / 10,
    gpuAcceleration: gpu.gpuAcceleration,
    gpuBackend: gpu.gpuBackend,
    gpuVendor: gpu.gpuVendor,
    gpuName,
    ...(gpuMemoryGB !== undefined ? { gpuMemoryGB } : {}),
    isAppleSilicon,
    ...(macOSVersion ? { macOSVersion: macOSVersion.join(".") } : {}),
    tier,
    tierLabel,
    summary: buildSummary(cpuModel, totalMemoryGB, isAppleSilicon, gpuName, gpu.gpuAcceleration),
  };
}
