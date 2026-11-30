import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { SimulatorDevice } from "@cloudless/shared";
import type { IDeviceBridgeController } from "../engineTypes.js";
import { savePanelScreenshot } from "./browserPreview.js";

type Platform = SimulatorDevice["platform"];
type DeviceOptions = { signal?: AbortSignal };
const uuid = /^[a-f\d]{8}(-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const avdName = /^[\w][\w.-]{0,127}$/;
const serial = /^emulator-\d+$/;

export function parseSimctlDevices(output: string): SimulatorDevice[] {
  const groups = JSON.parse(output) as { devices: Record<string, Array<{
    name: string; udid: string; state: string; isAvailable?: boolean; availabilityError?: string;
  }>> };
  const result: SimulatorDevice[] = [];
  for (const [key, devices] of Object.entries(groups.devices)) {
    const version = /SimRuntime\.iOS-([\d-]+)$/.exec(key)?.[1];
    if (!version) continue;
    for (const d of devices) {
      if (!uuid.test(d.udid) || !d.name || d.isAvailable === false || d.availabilityError ||
        !["Booted", "Shutdown"].includes(d.state)) continue;
      result.push({ id: d.udid, name: d.name, platform: "ios", runtime: "iOS " + version.replace(/-/g, "."),
        state: d.state === "Booted" ? "booted" : "shutdown" });
    }
  }
  return result;
}

export function parseAdbDevices(output: string): SimulatorDevice[] {
  const result: SimulatorDevice[] = [];
  for (const line of output.split(/\r?\n/)) {
    const [id, state, ...details] = line.trim().split(/\s+/);
    if (!id || !serial.test(id) || state !== "device") continue;
    const model = details.find(field => field.startsWith("model:"))?.slice(6).replace(/_/g, " ");
    result.push({ id, platform: "android", name: model || id, runtime: "Android", state: "booted" });
  }
  return result;
}

function binary(name: "adb" | "emulator") {
  const filename = process.platform === "win32" ? name + ".exe" : name;
  const platformSdk = process.platform === "darwin" ? path.join(os.homedir(), "Library/Android/sdk") :
    process.platform === "win32" ? path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData/Local"), "Android/Sdk") :
    path.join(os.homedir(), "Android/Sdk");
  for (const root of [process.env.ANDROID_HOME, process.env.ANDROID_SDK_ROOT, platformSdk]) {
    if (!root || !path.isAbsolute(root)) continue;
    const candidate = path.join(root, name === "adb" ? "platform-tools" : "emulator", filename);
    if (existsSync(candidate)) return candidate;
  }
  return filename;
}

function run(file: string, args: string[], signal?: AbortSignal, timeout = 15000): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    execFile(file, args, { signal, timeout, windowsHide: true, encoding: "buffer", maxBuffer: 48 * 1024 * 1024 }, (error, stdout) => {
      if (signal?.aborted) reject(signal.reason);
      else if (error) reject(new Error(path.basename(file) + (error.code === "ENOENT" ? " is not installed." :
        error.killed ? " timed out." : " could not complete the device operation.")));
      else resolve(stdout);
    });
  });
}

async function optionalOutput(file: string, args: string[], signal?: AbortSignal) {
  try { return (await run(file, args, signal)).toString("utf8").trim(); } catch { signal?.throwIfAborted(); return ""; }
}

function checkPlatform(platform: Platform) {
  if (platform !== "ios" && platform !== "android") throw new Error("Select iOS or Android.");
  if (platform === "ios" && process.platform !== "darwin") throw new Error("iOS simulators require Xcode on macOS.");
}

// adb shell joins argv into a command for the Android shell. Quote its data operands there too.
function androidLiteral(value: string) { return "'" + value.replace(/'/g, "'\\''") + "'"; }

export function deviceUrl(value: string): string {
  if (typeof value !== "string" || value.length > 8192 || !/^[a-z][a-z0-9+.-]*:/i.test(value) ||
    /[\x00-\x20\x7f\\]/.test(value)) throw new Error("Expected a web URL or application deep link.");
  const url = new URL(value);
  if (url.username || url.password || /^(?:about|blob|chrome(?:-extension)?|content|data|file|filesystem|ftp|intent|javascript|jar|market|mailto|sms|tel|vbscript|view-source):$/i.test(url.protocol)) {
    throw new Error("Unsupported device URL.");
  }
  return url.href;
}

async function androidDevices(signal?: AbortSignal): Promise<SimulatorDevice[]> {
  const adb = binary("adb");
  const [attached, definitions] = await Promise.all([optionalOutput(adb, ["devices", "-l"], signal), optionalOutput(binary("emulator"), ["-list-avds"], signal)]);
  const running = parseAdbDevices(attached);
  const activeNames = new Set<string>();
  await Promise.all(running.map(async device => {
    const [nameOutput, version] = await Promise.all([
      optionalOutput(adb, ["-s", device.id, "emu", "avd", "name"], signal),
      optionalOutput(adb, ["-s", device.id, "shell", "getprop", "ro.build.version.release"], signal),
    ]);
    const name = nameOutput.split(/\r?\n/)[0];
    if (name && name !== "OK" && avdName.test(name)) { device.name = name; activeNames.add(name); }
    if (/^[\w.-]{1,32}$/.test(version)) device.runtime += " " + version;
  }));
  for (const name of new Set(definitions.split(/\r?\n/))) {
    if (avdName.test(name) && !activeNames.has(name)) {
      running.push({ id: "avd:" + name, name, platform: "android", runtime: "Android", state: "shutdown" });
    }
  }
  return running;
}

async function iosDevices(signal?: AbortSignal): Promise<SimulatorDevice[]> {
  if (process.platform !== "darwin") return [];
  const output = await optionalOutput("xcrun", ["simctl", "list", "devices", "available", "--json"], signal);
  return output ? parseSimctlDevices(output) : [];
}

// Panel routes identify a device by its inventory ID. Direct callers can also select a platform.
function deviceTarget(idOrPlatform: string, id?: string): { platform: Platform; id?: string } {
  if (idOrPlatform === "ios" || idOrPlatform === "android") return { platform: idOrPlatform, id };
  if (!id && uuid.test(idOrPlatform)) return { platform: "ios", id: idOrPlatform };
  if (!id && (serial.test(idOrPlatform) || (idOrPlatform.startsWith("avd:") && avdName.test(idOrPlatform.slice(4))))) {
    return { platform: "android", id: idOrPlatform };
  }
  throw new Error("Select a simulator or emulator from the device list.");
}

interface BootFlight {
  controller: AbortController;
  result: Promise<SimulatorDevice>;
  waiters: number;
}

async function stopLaunchedEmulator(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null || !child.pid) return;
  await new Promise<void>(resolve => {
    const force = setTimeout(() => child.kill("SIGKILL"), 1000);
    child.once("exit", () => { clearTimeout(force); resolve(); });
    child.kill();
  });
}

export class DeviceBridgeService implements IDeviceBridgeController {
  private readonly activeBoots = new Map<string, BootFlight>();
  constructor(private readonly options: { imagesDir: string }) {}

  async listDevices(): Promise<SimulatorDevice[]> {
    const [ios, android] = await Promise.all([iosDevices(), androidDevices()]);
    return [...ios, ...android];
  }

  private async select(platform: Platform, id?: string, booted = true, signal?: AbortSignal) {
    signal?.throwIfAborted();
    checkPlatform(platform);
    const devices = platform === "ios" ? await iosDevices(signal) : await androidDevices(signal);
    const eligible = booted ? devices.filter(d => d.state === "booted") : devices;
    const device = id === undefined ? eligible.find(d => d.state === "booted") ?? eligible[0] :
      eligible.find(d => d.id === id || (platform === "android" && ("avd:" + d.name === id || d.name === id)));
    if (!device) throw new Error("No matching " + (booted ? "booted " : "") + platform + " device. " +
      (platform === "ios" ? "Check Xcode and the installed simulator runtimes." : "Check Android SDK Platform-Tools and Device Manager."));
    return device;
  }

  async bootDevice(platform: Platform, deviceId?: string, { signal }: DeviceOptions = {}): Promise<SimulatorDevice> {
    signal?.throwIfAborted();
    if (deviceId === undefined) {
      const selected = await this.select(platform, undefined, false, signal);
      return this.bootDevice(platform, selected.id, { signal });
    }
    const key = platform === "android" && !serial.test(deviceId) ? "avd:" + deviceId.replace(/^avd:/, "") : deviceId.toLowerCase();
    let flight = this.activeBoots.get(key);
    if (!flight) {
      const controller = new AbortController();
      // Reserve the flight before even the inventory lookup. A slow lookup may see stale shutdown state.
      const result = this.select(platform, deviceId, false, controller.signal).then(device => {
        controller.signal.throwIfAborted();
        if (device.state === "booted") return device;
        return this.launchDevice(device, controller.signal);
      }).finally(() => this.activeBoots.delete(key));
      flight = { controller, result, waiters: 0 };
      this.activeBoots.set(key, flight);
    }
    flight.waiters++;
    let onAbort: (() => void) | undefined;
    try {
      if (!signal) return await flight.result;
      const aborted = new Promise<never>((_, reject) => {
        onAbort = () => reject(signal.reason);
        signal.addEventListener("abort", onAbort, { once: true });
      });
      return await Promise.race([flight.result, aborted]);
    } finally {
      if (onAbort) signal?.removeEventListener("abort", onAbort);
      if (--flight.waiters === 0 && signal?.aborted) {
        flight.controller.abort(signal.reason);
        await flight.result.catch(() => {});
      }
    }
  }

  private async launchDevice(device: SimulatorDevice, caller: AbortSignal): Promise<SimulatorDevice> {
    const signal = AbortSignal.any([caller, AbortSignal.timeout(120_000)]);
    if (device.platform === "ios") {
      // select() observed Shutdown. Finish the boot ownership handshake independently of caller
      // cancellation so Cloudless never shuts down a simulator another owner (e.g. Xcode) booted.
      signal.throwIfAborted();
      let bootAccepted = false;
      try {
        await run("xcrun", ["simctl", "boot", device.id], undefined, 30_000);
        bootAccepted = true;
        signal.throwIfAborted();
        await run("xcrun", ["simctl", "bootstatus", device.id], signal, 125_000);
        signal.throwIfAborted();
        return { ...device, state: "booted" };
      } catch (error) {
        if (bootAccepted) {
          await run("xcrun", ["simctl", "shutdown", device.id], undefined, 10_000).catch(() => {});
        }
        throw error;
      }
    }
    const child = spawn(binary("emulator"), ["-avd", device.name], { windowsHide: true, stdio: "ignore" });
    const launchFailed = new AbortController();
    const failed = () => launchFailed.abort(new Error("Android Emulator failed to launch the selected AVD."));
    child.once("error", failed);
    child.once("exit", failed);
    const polling = AbortSignal.any([signal, launchFailed.signal]);
    try {
      while (true) {
        polling.throwIfAborted();
        const match = (await androidDevices(polling)).find(d => d.state === "booted" && d.name === device.name);
        if (match && await optionalOutput(binary("adb"), ["-s", match.id, "shell", "getprop", "sys.boot_completed"], polling) === "1") {
          polling.throwIfAborted();
          child.unref();
          return match;
        }
        await delay(1000, undefined, { signal: polling });
      }
    } catch (error) {
      await stopLaunchedEmulator(child);
      polling.throwIfAborted();
      throw error;
    } finally {
      child.off("error", failed);
      child.off("exit", failed);
    }
  }

  async shutdownDevice(platform: Platform, deviceId: string, { signal }: DeviceOptions = {}): Promise<SimulatorDevice> {
    if (!deviceId) throw new Error("Select a device to shut down.");
    const device = await this.select(platform, deviceId, false, signal);
    if (device.state === "booted") {
      if (platform === "ios") await run("xcrun", ["simctl", "shutdown", device.id], signal, 60000);
      else await run(binary("adb"), ["-s", device.id, "emu", "kill"], signal);
    }
    return { ...device, state: "shutdown" };
  }

  async captureScreenshot(platform: Platform, deviceId?: string, { signal }: DeviceOptions = {}) {
    const device = await this.select(platform, deviceId, true, signal);
    const png = platform === "ios" ? await run("xcrun", ["simctl", "io", device.id, "screenshot", "--type=png", "-"], signal) :
      await run(binary("adb"), ["-s", device.id, "exec-out", "screencap", "-p"], signal);
    signal?.throwIfAborted();
    return { screenshotUrl: await savePanelScreenshot(this.options.imagesDir, "device", png), device };
  }

  boot(id: string, options?: DeviceOptions) {
    const target = deviceTarget(id);
    return this.bootDevice(target.platform, target.id, options);
  }

  async shutdown(id: string, options?: DeviceOptions) {
    const target = deviceTarget(id);
    await this.shutdownDevice(target.platform, id, options);
  }

  async screenshot(id: string, options?: DeviceOptions) {
    const target = deviceTarget(id);
    const { screenshotUrl } = await this.captureScreenshot(target.platform, id, options);
    return { url: screenshotUrl };
  }

  async openUrl(idOrPlatform: string, url: string, deviceId?: string | DeviceOptions, options?: DeviceOptions) {
    const target = deviceTarget(idOrPlatform, typeof deviceId === "string" ? deviceId : undefined);
    const caller = (typeof deviceId === "object" ? deviceId : options)?.signal;
    const { platform } = target;
    const href = deviceUrl(url);
    const device = await this.select(platform, target.id, true, caller);
    if (platform === "ios") await run("xcrun", ["simctl", "openurl", device.id, href], caller);
    else await run(binary("adb"), ["-s", device.id, "shell", "am", "start", "-W", "-a", "android.intent.action.VIEW", "-d", androidLiteral(href)], caller);
  }

  async tap(idOrPlatform: string, x: number, y: number, deviceId?: string | DeviceOptions, options?: DeviceOptions) {
    const target = deviceTarget(idOrPlatform, typeof deviceId === "string" ? deviceId : undefined);
    const caller = (typeof deviceId === "object" ? deviceId : options)?.signal;
    const { platform } = target;
    if (platform === "ios") throw new Error("Use Simulator to tap the screen. simctl does not support touch input.");
    if (![x, y].every(n => Number.isInteger(n) && n >= 0 && n <= 65535)) throw new Error("Expected nonnegative screen coordinates.");
    const device = await this.select(platform, target.id, true, caller);
    await run(binary("adb"), ["-s", device.id, "shell", "input", "tap", String(x), String(y)], caller);
  }

  async inputText(idOrPlatform: string, text: string, deviceId?: string | DeviceOptions, options?: DeviceOptions) {
    const target = deviceTarget(idOrPlatform, typeof deviceId === "string" ? deviceId : undefined);
    const caller = (typeof deviceId === "object" ? deviceId : options)?.signal;
    const { platform } = target;
    if (platform === "ios") throw new Error("Use the Simulator keyboard to enter text. simctl does not support keyboard input.");
    if (typeof text !== "string" || !text || text.length > 500 || /[^\x20-\x7e]/.test(text)) throw new Error("Android input accepts up to 500 printable ASCII characters.");
    // Android interprets %s as a space. Split literal pairs and bound the entire operation.
    const parts = text.split(/(?<=%)(?=s)/);
    if (parts.length > 32) throw new Error("Android input would require more than 32 commands.");
    const deadline = AbortSignal.timeout(15_000);
    const signal = caller ? AbortSignal.any([caller, deadline]) : deadline;
    const device = await this.select(platform, target.id, true, signal);
    for (const part of parts) {
      await run(binary("adb"), ["-s", device.id, "shell", "input", "text", androidLiteral(part.replace(/ /g, "%s"))], signal);
    }
  }
}
