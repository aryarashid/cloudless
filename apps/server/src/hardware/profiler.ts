import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, statfs } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { GpuAcceleration, HardwareProfile, HardwareTier } from "@cloudless/shared";

const execFileAsync = promisify(execFile);
const GB = 1024 ** 3;

const CONTEXT_CAP_BY_TIER: Record<HardwareTier, number> = {
  compact: 4096,
  standard: 8192,
  performance: 16384,
  workstation: 32768,
};

export function effectiveContextLength(contextLength: number, tier: HardwareTier): number {
  return Math.max(2048, Math.min(contextLength, CONTEXT_CAP_BY_TIER[tier]));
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

async function detectAvailableMemoryBytes(totalBytes: number): Promise<number> {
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

async function detectGpu(
  isAppleSilicon: boolean,
): Promise<{ gpuAcceleration: GpuAcceleration; gpuName: string }> {
  if (isAppleSilicon) {
    return { gpuAcceleration: "metal", gpuName: "Apple GPU" };
  }
  const nvidia = await run("nvidia-smi", ["--query-gpu=name", "--format=csv,noheader"]);
  if (nvidia) {
    return { gpuAcceleration: "cuda", gpuName: nvidia.split(/\r?\n/)[0]!.trim() };
  }
  if (process.platform === "darwin") {
    // Intel Mac: the bundled llama.cpp x64 build runs on the CPU.
    return { gpuAcceleration: "cpu", gpuName: "Integrated graphics" };
  }
  if (process.platform === "linux") {
    const vulkan = await run("vulkaninfo", ["--summary"]);
    const name = vulkan ? /deviceName\s*=\s*(.+)/.exec(vulkan)?.[1]?.trim() : undefined;
    if (name && !/llvmpipe|swiftshader/i.test(name)) {
      return { gpuAcceleration: "vulkan", gpuName: name };
    }
  }
  if (process.platform === "win32") {
    const out = await run(
      "powershell",
      ["-NoProfile", "-Command", "(Get-CimInstance Win32_VideoController).Name"],
      5000,
    );
    const name = out
      ?.split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line && !/basic display|remote/i.test(line));
    // Word boundaries: a bare "arc" would also match names like "Search" or "Parcel".
    // Windows names it "Intel(R) Iris(R) Xe Graphics".
    if (name && /\b(radeon|nvidia|geforce|arc|iris(\(r\))?\s*xe)\b/i.test(name)) {
      return { gpuAcceleration: "vulkan", gpuName: name };
    }
  }
  return { gpuAcceleration: "cpu", gpuName: "CPU only" };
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
  return parts.join(" · ");
}

export async function detectHardware(dataDir?: string): Promise<HardwareProfile> {
  const platform = (["darwin", "win32", "linux"] as const).includes(
    process.platform as "darwin" | "win32" | "linux",
  )
    ? (process.platform as HardwareProfile["platform"])
    : "linux";
  const arch: HardwareProfile["arch"] = process.arch === "arm64" ? "arm64" : "x64";
  const isAppleSilicon = platform === "darwin" && arch === "arm64";

  const totalMemoryBytes = os.totalmem();
  const totalMemoryGB = Math.round(totalMemoryBytes / GB);

  const [cpuModel, availableBytes, freeDiskBytes, gpu] = await Promise.all([
    detectCpuModel(),
    detectAvailableMemoryBytes(totalMemoryBytes),
    getFreeDiskBytes(dataDir ?? os.homedir()),
    detectGpu(isAppleSilicon),
  ]);

  const cpuCores = os.availableParallelism?.() ?? os.cpus().length;
  const { tier, tierLabel } = classifyHardwareTier(totalMemoryGB, gpu.gpuAcceleration);
  const gpuName = isAppleSilicon ? `${cpuModel} GPU` : gpu.gpuName;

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
    gpuName,
    isAppleSilicon,
    tier,
    tierLabel,
    summary: buildSummary(cpuModel, totalMemoryGB, isAppleSilicon, gpuName, gpu.gpuAcceleration),
  };
}
