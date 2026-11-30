import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { SimulatorDevice } from "@cloudless/shared";
import type { IDeviceBridgeController } from "../engineTypes.js";
import { savePanelScreenshot } from "./browserPreview.js";

type Platform = SimulatorDevice["platform"];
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

function run(file: string, args: string[], timeout = 15000): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout, windowsHide: true, encoding: "buffer", maxBuffer: 48 * 1024 * 1024 }, (error, stdout) => {
      if (error) reject(new Error(path.basename(file) + (error.code === "ENOENT" ? " is not installed." :
        error.killed ? " timed out." : " could not complete the device operation.")));
      else resolve(stdout);
    });
  });
}

async function optionalOutput(file: string, args: string[]) {
  try { return (await run(file, args)).toString("utf8").trim(); } catch { return ""; }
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

async function androidDevices(): Promise<SimulatorDevice[]> {
  const adb = binary("adb");
  const [attached, definitions] = await Promise.all([optionalOutput(adb, ["devices", "-l"]), optionalOutput(binary("emulator"), ["-list-avds"])]);
  const running = parseAdbDevices(attached);
  const activeNames = new Set<string>();
  await Promise.all(running.map(async device => {
    const [nameOutput, version] = await Promise.all([
      optionalOutput(adb, ["-s", device.id, "emu", "avd", "name"]),
      optionalOutput(adb, ["-s", device.id, "shell", "getprop", "ro.build.version.release"]),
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

async function iosDevices(): Promise<SimulatorDevice[]> {
  if (process.platform !== "darwin") return [];
  const output = await optionalOutput("xcrun", ["simctl", "list", "devices", "available", "--json"]);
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

export class DeviceBridgeService implements IDeviceBridgeController {
  constructor(private readonly options: { imagesDir: string }) {}

  async listDevices(): Promise<SimulatorDevice[]> {
    const [ios, android] = await Promise.all([iosDevices(), androidDevices()]);
    return [...ios, ...android];
  }

  private async select(platform: Platform, id?: string, booted = true) {
    checkPlatform(platform);
    const devices = platform === "ios" ? await iosDevices() : await androidDevices();
    const eligible = booted ? devices.filter(d => d.state === "booted") : devices;
    const device = id === undefined ? eligible.find(d => d.state === "booted") ?? eligible[0] :
      eligible.find(d => d.id === id || (platform === "android" && ("avd:" + d.name === id || d.name === id)));
    if (!device) throw new Error("No matching " + (booted ? "booted " : "") + platform + " device. " +
      (platform === "ios" ? "Check Xcode and the installed simulator runtimes." : "Check Android SDK Platform-Tools and Device Manager."));
    return device;
  }

  async bootDevice(platform: Platform, deviceId?: string): Promise<SimulatorDevice> {
    const device = await this.select(platform, deviceId, false);
    if (device.state === "booted") return device;
    if (platform === "ios") {
      await run("xcrun", ["simctl", "bootstatus", device.id, "-b"], 120000);
      return { ...device, state: "booted" };
    }
    // An emulator stays alive after its boot request has finished. Drain its pipes without buffering a lifetime of logs.
    const child = execFile(binary("emulator"), ["-avd", device.name], { windowsHide: true });
    child.stdout?.removeAllListeners("data").resume();
    child.stderr?.removeAllListeners("data").resume();
    let failed = false;
    child.once("error", () => { failed = true; });
    child.unref();
    const deadline = Date.now() + 120000;
    while (Date.now() < deadline) {
      if (failed || (child.exitCode !== null && child.exitCode !== 0)) throw new Error("Android Emulator failed to launch the selected AVD.");
      const match = (await androidDevices()).find(d => d.state === "booted" && d.name === device.name);
      if (match && await optionalOutput(binary("adb"), ["-s", match.id, "shell", "getprop", "sys.boot_completed"]) === "1") return match;
      await delay(1000);
    }
    throw new Error("Android Emulator did not finish booting within two minutes.");
  }

  async shutdownDevice(platform: Platform, deviceId: string): Promise<SimulatorDevice> {
    if (!deviceId) throw new Error("Select a device to shut down.");
    const device = await this.select(platform, deviceId, false);
    if (device.state === "booted") {
      if (platform === "ios") await run("xcrun", ["simctl", "shutdown", device.id], 60000);
      else await run(binary("adb"), ["-s", device.id, "emu", "kill"]);
    }
    return { ...device, state: "shutdown" };
  }

  async captureScreenshot(platform: Platform, deviceId?: string) {
    const device = await this.select(platform, deviceId);
    const png = platform === "ios" ? await run("xcrun", ["simctl", "io", device.id, "screenshot", "--type=png", "-"]) :
      await run(binary("adb"), ["-s", device.id, "exec-out", "screencap", "-p"]);
    return { screenshotUrl: await savePanelScreenshot(this.options.imagesDir, "device", png), device };
  }

  boot(id: string) {
    const target = deviceTarget(id);
    return this.bootDevice(target.platform, target.id);
  }

  async shutdown(id: string) {
    const target = deviceTarget(id);
    await this.shutdownDevice(target.platform, id);
  }

  async screenshot(id: string) {
    const target = deviceTarget(id);
    const { screenshotUrl } = await this.captureScreenshot(target.platform, id);
    return { url: screenshotUrl };
  }

  async openUrl(idOrPlatform: string, url: string, deviceId?: string) {
    const target = deviceTarget(idOrPlatform, deviceId);
    const { platform } = target;
    const href = deviceUrl(url);
    const device = await this.select(platform, target.id);
    if (platform === "ios") await run("xcrun", ["simctl", "openurl", device.id, href]);
    else await run(binary("adb"), ["-s", device.id, "shell", "am", "start", "-W", "-a", "android.intent.action.VIEW", "-d", androidLiteral(href)]);
  }

  async tap(idOrPlatform: string, x: number, y: number, deviceId?: string) {
    const target = deviceTarget(idOrPlatform, deviceId);
    const { platform } = target;
    if (platform === "ios") throw new Error("Use Simulator to tap the screen. simctl does not support touch input.");
    if (![x, y].every(n => Number.isInteger(n) && n >= 0 && n <= 65535)) throw new Error("Expected nonnegative screen coordinates.");
    const device = await this.select(platform, target.id);
    await run(binary("adb"), ["-s", device.id, "shell", "input", "tap", String(x), String(y)]);
  }

  async inputText(idOrPlatform: string, text: string, deviceId?: string) {
    const target = deviceTarget(idOrPlatform, deviceId);
    const { platform } = target;
    if (platform === "ios") throw new Error("Use the Simulator keyboard to enter text. simctl does not support keyboard input.");
    if (typeof text !== "string" || !text || text.length > 4096 || /[^\x20-\x7e]/.test(text)) throw new Error("Android input accepts up to 4096 printable ASCII characters.");
    const device = await this.select(platform, target.id);
    // input text decodes %s as a space. Split literal %s pairs across commands to preserve them.
    for (const part of text.split(/(?<=%)(?=s)/)) {
      await run(binary("adb"), ["-s", device.id, "shell", "input", "text", androidLiteral(part.replace(/ /g, "%s"))]);
    }
  }
}
