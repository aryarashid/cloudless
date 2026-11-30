import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { deviceUrl, DeviceBridgeService, parseAdbDevices, parseSimctlDevices } from "../runtime/deviceBridge.js";

vi.mock("node:child_process", async importOriginal => ({
  ...await importOriginal<typeof import("node:child_process")>(), execFile: vi.fn(), spawn: vi.fn(),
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

function androidFixture() {
  const child = Object.assign(new EventEmitter(), {
    pid: 1, exitCode: null, signalCode: null, unref: vi.fn(),
    kill: vi.fn(() => { queueMicrotask(() => child.emit("exit")); return true; }),
  });
  vi.mocked(spawn).mockReturnValue(child as unknown as ChildProcess);
  let ready = false;
  const commands: Array<{ args: string[]; signal?: AbortSignal }> = [];
  let onInput: ((signal: AbortSignal, done: () => void) => void) | undefined;
  vi.mocked(execFile).mockImplementation(((file: string, args: string[], { signal }: { signal?: AbortSignal },
    done: (e: Error | null, b: Buffer) => void) => {
    commands.push({ args, signal });
    if (onInput && args.includes("input") && args.includes("text")) {
      const abort = () => done(new Error("canceled"), Buffer.alloc(0));
      signal!.addEventListener("abort", abort, { once: true });
      onInput(signal!, () => { signal!.removeEventListener("abort", abort); done(null, Buffer.alloc(0)); });
      return;
    }
    const value = args.includes("-list-avds") ? "Active" : args[0] === "devices" ? (ready ? attached : "") :
      args.includes("name") ? "Active\nOK" : args.includes("sys.boot_completed") ? "1" : "";
    done(null, Buffer.from(value));
  }) as typeof execFile);
  return { child, commands, ready: () => { ready = true; },
    input: (fn: NonNullable<typeof onInput>) => { onInput = fn; } };
}

describe("device work lifetime", () => {
  it("shares an AVD launch, lets a canceled waiter leave and preserves the successfully booted emulator", async () => {
    const fixture = androidFixture();
    const first = new AbortController();
    const a = service.boot("avd:Active", { signal: first.signal });
    const b = service.boot("avd:Active");
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1));
    first.abort(new Error("Stopped"));
    await expect(a).rejects.toThrow("Stopped");
    expect(fixture.child.kill).not.toHaveBeenCalled();
    fixture.ready();
    await expect(b).resolves.toMatchObject({ id: "emulator-5554", state: "booted" });
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(fixture.child.kill).not.toHaveBeenCalled();
  });

  it.each(["stop", "deadline"])("reaps an unfinished emulator on %s and releases the boot slot", async reason => {
    const fixture = androidFixture();
    const controller = new AbortController();
    const timer = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(timer.signal);
    try {
      const boot = service.boot("avd:Active", { signal: controller.signal });
      await vi.waitFor(() => expect(spawn).toHaveBeenCalledOnce());
      expect(timeout).toHaveBeenCalledWith(120000);
      (reason === "stop" ? controller : timer).abort(new Error(reason));
      await expect(boot).rejects.toThrow(reason);
      expect(fixture.child.kill).toHaveBeenCalledOnce();
      timeout.mockRestore();
      const retry = service.boot("avd:Active");
      await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(2));
      fixture.ready();
      await expect(retry).resolves.toMatchObject({ state: "booted" });
    } finally { timeout.mockRestore(); }
  });

  it.each(["stop", "deadline"])("enforces one input budget across inventory and every adb chunk on %s", async reason => {
    const fixture = androidFixture();
    fixture.ready();
    await expect(service.inputText("emulator-5554", "a".repeat(501))).rejects.toThrow("500");
    await expect(service.inputText("emulator-5554", "%s".repeat(32))).rejects.toThrow("32 commands");
    expect(execFile).not.toHaveBeenCalled();
    const controller = new AbortController();
    const timer = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(timer.signal);
    try {
      let chunks = 0;
      fixture.input((_signal, done) => {
        if (++chunks === 1) done();
        else (reason === "stop" ? controller : timer).abort(new Error(reason));
      });
      await expect(service.inputText("emulator-5554", "%s%s%s", { signal: controller.signal })).rejects.toThrow(reason);
      expect(timeout).toHaveBeenCalledExactlyOnceWith(15000);
      expect(chunks).toBe(2);
      expect(new Set(fixture.commands.map(c => c.signal)).size).toBe(1);
      expect(fixture.commands[0]!.signal?.aborted).toBe(true);
    } finally { timeout.mockRestore(); }
  });

  it("honors a stopped caller before running any device commands", async () => {
    const options = { signal: AbortSignal.abort(new Error("Stopped")) };
    for (const call of [() => service.boot(id, options), () => service.shutdown(id, options),
      () => service.screenshot(id, options), () => service.openUrl("emulator-5554", "app://home", options),
      () => service.tap("emulator-5554", 1, 2, options), () => service.inputText("emulator-5554", "hello", options)]) {
      await expect(call()).rejects.toThrow("Stopped");
    }
    expect(execFile).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
  });
});

describe("iOS boot ownership", () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  function iosFixture(state: "Booted" | "Shutdown", waitFor: "boot" | "bootstatus" = "bootstatus", conflict = false) {
    vi.stubGlobal("process", Object.create(process, { platform: { value: "darwin" } }));
    let waiting!: () => void;
    const reached = new Promise<void>(resolve => { waiting = resolve; });
    let finishBoot: ((err: Error | null) => void) | undefined;
    const commands: Array<{ args: string[]; signal?: AbortSignal; timeout: number }> = [];
    vi.mocked(execFile).mockImplementation(((_file: string, args: string[], opts: { signal?: AbortSignal; timeout: number },
      done: (e: Error | null, data: Buffer) => void) => {
      commands.push({ args, ...opts });
      if (args[1] === "list") {
        done(null, Buffer.from(JSON.stringify({ devices: { "com.apple.CoreSimulator.SimRuntime.iOS-18-4": [
          { udid: id, name: "Test simulator", state, isAvailable: true },
        ] } })));
      } else if (conflict && args[1] === "boot" && waitFor !== "boot") {
        done(new Error("Already booted"), Buffer.alloc(0));
      } else if (args[1] === waitFor) {
        if (opts.signal) {
          opts.signal.addEventListener("abort", () => done(new Error("Canceled"), Buffer.alloc(0)), { once: true });
        } else {
          finishBoot = (err) => done(err, Buffer.alloc(0));
        }
        waiting();
      } else done(null, Buffer.alloc(0));
    }) as typeof execFile);
    return { commands, reached, resolveBoot: (err: Error | null = null) => finishBoot?.(err) };
  }

  it.each([
    ["stop", "bootstatus"], ["timeout", "bootstatus"],
  ] as const)("cleans up an initiated boot on %s during %s", async (cause, phase) => {
    const fixture = iosFixture("Shutdown", phase);
    const caller = new AbortController();
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    const boot = service.boot(id, { signal: caller.signal });
    await fixture.reached;
    expect(timeout).toHaveBeenCalledWith(120_000);
    (cause === "stop" ? caller : deadline).abort(new Error(cause));
    await expect(boot).rejects.toThrow(cause);
    expect(fixture.commands.map(command => command.args[1])).toEqual(["list", "boot", "bootstatus", "shutdown"]);
    expect(fixture.commands.at(-1)).toMatchObject({ args: ["simctl", "shutdown", id], signal: undefined, timeout: 10_000 });
  });

  it("completes the boot handshake on stop: cleans up only when Cloudless won the boot race", async () => {
    const won = iosFixture("Shutdown", "boot");
    const callerWon = new AbortController();
    const bootWon = service.boot(id, { signal: callerWon.signal });
    await won.reached;
    callerWon.abort(new Error("stop"));
    await Promise.resolve();
    won.resolveBoot(null);
    await expect(bootWon).rejects.toThrow("stop");
    expect(won.commands.map(command => command.args[1])).toEqual(["list", "boot", "shutdown"]);

    const lost = iosFixture("Shutdown", "boot", true);
    const callerLost = new AbortController();
    const bootLost = service.boot(id, { signal: callerLost.signal });
    await lost.reached;
    callerLost.abort(new Error("stop"));
    await Promise.resolve();
    lost.resolveBoot(new Error("Already booted"));
    await expect(bootLost).rejects.toThrow();
    expect(lost.commands.map(command => command.args[1])).toEqual(["list", "boot"]);
  });

  it("leaves an already booted simulator alone", async () => {
    const { commands } = iosFixture("Booted");
    const caller = new AbortController();
    expect(await service.boot(id, { signal: caller.signal })).toMatchObject({ state: "booted" });
    caller.abort();
    expect(commands.map(command => command.args[1])).toEqual(["list"]);
  });

  it("leaves a simulator alone when the explicit boot is refused", async () => {
    const { commands } = iosFixture("Shutdown", "bootstatus", true);
    await expect(service.boot(id)).rejects.toThrow("could not complete");
    expect(commands.map(command => command.args[1])).toEqual(["list", "boot"]);
  });
});
