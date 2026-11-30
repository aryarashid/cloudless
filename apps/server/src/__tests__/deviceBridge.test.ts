import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { deviceUrl, DeviceBridgeService, parseAdbDevices, parseSimctlDevices } from "../runtime/deviceBridge.js";

vi.mock("node:child_process", async importOriginal => ({
  ...await importOriginal<typeof import("node:child_process")>(), execFile: vi.fn(),
}));
afterEach(() => vi.resetAllMocks());
const id = "9e686773-49f5-456d-be46-df39d9d0ed0a";
const attached = "List of devices attached\r\nemulator-5554   device product:sdk model:Pixel_8 transport_id:1\r\n" +
  "physical_phone device model:phone\r\nemulator-5556 offline\r\n10.0.0.2:5555 device\r\n";
const service = new DeviceBridgeService({ imagesDir: "." });

describe("device bridge", () => {
  it("parses available iOS simulator UUIDs, runtimes and power states", () => {
    const device = { udid: id, name: "iPhone", state: "Booted", isAvailable: true };
    expect(parseSimctlDevices(JSON.stringify({ devices: {
      "com.apple.CoreSimulator.SimRuntime.iOS-18-4": [device, { ...device, udid: "bad" }, { ...device, isAvailable: false },
        { ...device, state: "Shutdown", udid: id.replace("9", "8") }],
      "com.apple.CoreSimulator.SimRuntime.watchOS-11-0": [device],
    } }))).toEqual([
      { platform: "ios", runtime: "iOS 18.4", state: "booted", id, name: "iPhone" },
      { platform: "ios", runtime: "iOS 18.4", state: "shutdown", id: id.replace("9", "8"), name: "iPhone" },
    ]);
  });
  it("filters adb transports to online local emulators", () => {
    expect(parseAdbDevices(attached)).toEqual([{ platform: "android", runtime: "Android", state: "booted", id: "emulator-5554", name: "Pixel 8" }]);
  });
  it("accepts web and application links and rejects ambiguous or unsafe input", () => {
    for (const url of ["https://example.org/a?q=1&b=2", "cloudless://settings/view"]) expect(deviceUrl(url)).toBe(url);
    for (const url of ["", "--help", "https://user:pass@example.org", "intent://payload", "file:///etc/passwd", "javascript:1", "app://foo\nbar"]) {
      expect(() => deviceUrl(url)).toThrow();
    }
  });
  it("disambiguates AVDs, quotes Android shell operands, and refuses an unknown serial", async () => {
    const calls: string[][] = [];
    vi.mocked(execFile).mockImplementation(((file: string, args: string[], _options: unknown, callback: (e: null, buffer: Buffer) => void) => {
      calls.push(args);
      const command = args.join(" ");
      const output = command.includes("-list-avds") ? "Active\nSecond" : command === "devices -l" ? attached :
        command.includes("avd name") ? "Active\nOK" : command.includes("build.version.release") ? "16" : "";
      callback(null, Buffer.from(output));
    }) as typeof execFile);
    const devices = await service.listDevices();
    expect(devices).toEqual([
      { id: "emulator-5554", name: "Active", platform: "android", runtime: "Android 16", state: "booted" },
      { id: "avd:Second", name: "Second", platform: "android", runtime: "Android", state: "shutdown" },
    ]);
    expect(await service.boot("emulator-5554")).toMatchObject({ state: "booted" });
    await service.tap("emulator-5554", 10, 20);
    expect(calls).toContainEqual(["-s", "emulator-5554", "shell", "input", "tap", "10", "20"]);
    await service.inputText("android", "a & 'b'%s");
    expect(calls).toContainEqual(["-s", "emulator-5554", "shell", "input", "text", "'a%s&%s'\\''b'\\''%'"]);
    expect(calls).toContainEqual(["-s", "emulator-5554", "shell", "input", "text", "'s'"]);
    await service.openUrl("android", "myapp://open?a=1&b=2");
    expect(calls).toContainEqual(["-s", "emulator-5554", "shell", "am", "start", "-W", "-a", "android.intent.action.VIEW", "-d", "'myapp://open?a=1&b=2'"]);
    await expect(service.shutdownDevice("android", "--help")).rejects.toThrow("No matching");
    await expect(service.tap("android", -1, 100)).rejects.toThrow("coordinates");
    expect(calls.some(args => args.includes("kill"))).toBe(false);
  });
  it("saves a binary adb capture and returns the chosen emulator", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "cloudless-device-test-"));
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j/OcAAAAASUVORK5CYII=", "base64");
    try {
      const svc = new DeviceBridgeService({ imagesDir: dir });
      vi.mocked(execFile).mockImplementation(((file: string, args: string[], _options: unknown, callback: (e: null, b: Buffer) => void) => {
        callback(null, args.join(" ") === "-s emulator-5554 exec-out screencap -p" ? png : Buffer.from(args[0] === "devices" ? attached : ""));
      }) as typeof execFile);
      const { screenshotUrl, device } = await svc.captureScreenshot("android", "emulator-5554");
      expect(device.id).toBe("emulator-5554");
      expect(screenshotUrl).toMatch(/^\/api\/images\/device_[0-9a-f]+$/);
      expect(await readFile(path.join(dir, path.basename(screenshotUrl) + ".png"))).toEqual(png);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});
