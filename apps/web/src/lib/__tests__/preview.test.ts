import type { BrowserPreviewSnapshot, SimulatorDevice } from "@cloudless/shared";
import { describe, expect, it } from "vitest";

import { readDevice, readPreviewSnapshot } from "../api";
import {
  canTap,
  createRecoveryLatch,
  deviceKey,
  deviceLabel,
  devicePoint,
  isBrowserMissing,
  isNothingOpen,
  latestPreview,
  pageProblems,
  previewAddress,
  previewProblem,
  previewSizeOf,
  rememberPreview,
  sortDevices,
} from "../preview";

const page = (over: Partial<BrowserPreviewSnapshot> = {}): BrowserPreviewSnapshot => ({
  sessionId: "s1",
  url: "http://localhost:3000/",
  title: "Home",
  width: 1280,
  height: 800,
  consoleErrors: [],
  pageErrors: [],
  failedRequests: [],
  brokenImages: 0,
  overflowX: false,
  interactiveElements: [],
  textPreview: "",
  mode: "chromium",
  ...over,
});

const phone = (over: Partial<SimulatorDevice> = {}): SimulatorDevice => ({
  id: "A1B2C3D4-0000-4000-8000-000000000001",
  name: "iPhone 16",
  platform: "ios",
  runtime: "iOS 18.2",
  state: "shutdown",
  ...over,
});

describe("previewAddress", () => {
  it("opens a page on this computer over http", () => {
    expect(previewAddress("localhost:5173")).toBe("http://localhost:5173/");
    expect(previewAddress(" 127.0.0.1:8080/docs ")).toBe("http://127.0.0.1:8080/docs");
    expect(previewAddress("[::1]:3000")).toBe("http://[::1]:3000/");
  });

  it("opens a site on the internet over https", () => {
    expect(previewAddress("example.com")).toBe("https://example.com/");
    expect(previewAddress("example.com:8443/a?b=1")).toBe("https://example.com:8443/a?b=1");
  });

  it("keeps an address that already says how to reach it", () => {
    expect(previewAddress("http://localhost:3000/x")).toBe("http://localhost:3000/x");
    expect(previewAddress("HTTPS://Example.com")).toBe("https://example.com/");
  });

  it("refuses what is not a web address", () => {
    for (const typed of ["", "   ", "hello", "two words", "file:///etc/hosts", "javascript:alert(1)", "https://me:pw@example.com"]) {
      expect(previewAddress(typed)).toBeNull();
    }
  });
});

describe("what the browser reports", () => {
  it("tells an empty browser and a missing browser apart from a real failure", () => {
    expect(isNothingOpen("Open a browser preview first.")).toBe(true);
    expect(isBrowserMissing("Open a browser preview first.", 400)).toBe(false);
    expect(isBrowserMissing("Open an HTML preview first.", 400)).toBe(true);
    expect(isBrowserMissing("Interactive preview requires the Cloudless desktop browser.", 400)).toBe(true);
    expect(isBrowserMissing("The interactive preview is not available.", 503)).toBe(true);
    expect(isBrowserMissing("net::ERR_CONNECTION_REFUSED", 400)).toBe(false);
    expect(isNothingOpen("net::ERR_CONNECTION_REFUSED")).toBe(false);
  });

  it("explains a failure in plain words and passes on what it does not know", () => {
    expect(previewProblem("Preview is busy.")).toMatch(/busy/);
    expect(previewProblem("Preview requires loopback HTTP or public HTTPS without credentials.")).toMatch(/localhost/);
    expect(previewProblem("net::ERR_CONNECTION_REFUSED (http://localhost:9/)")).toBe("Nothing is answering at that address.");
    expect(previewProblem("Something odd")).toBe("Something odd");
    expect(previewProblem("")).toBe("The page couldn't be opened.");
  });

  it("lists every problem on the page, worst first", () => {
    const problems = pageProblems(
      page({ consoleErrors: ["warn x"], pageErrors: ["TypeError: y"], failedRequests: ["GET /a 404"], brokenImages: 2 }),
    );
    expect(problems.map((entry) => entry.kind)).toEqual(["Page", "Console", "Network", "Pictures"]);
    expect(problems.at(-1)?.text).toBe("2 pictures didn't load.");
    expect(pageProblems(page())).toEqual([]);
  });

  it("knows which size a page was opened at", () => {
    expect(previewSizeOf(page())).toBe("desktop");
    expect(previewSizeOf(page({ width: 390, height: 844 }))).toBe("mobile");
    expect(previewSizeOf(page({ width: 0 }))).toBe("desktop");
  });

  it("fills in whatever a snapshot leaves out", () => {
    const read = readPreviewSnapshot({ snapshot: { url: "https://example.com/", consoleErrors: ["a", 3], mode: "static-fallback" } });
    expect(read).toMatchObject({ url: "https://example.com/", title: "", consoleErrors: ["a"], pageErrors: [], mode: "static-fallback" });
    expect(read.screenshotUrl).toBeUndefined();
    expect(readPreviewSnapshot({ url: "http://localhost/", screenshotUrl: "/api/images/preview_ab" }).screenshotUrl).toBe(
      "/api/images/preview_ab",
    );
    expect(() => readPreviewSnapshot({ ok: true })).toThrow();
  });

  it("keeps the last look at the page in one place", () => {
    const first = page();
    rememberPreview(first);
    expect(latestPreview()).toBe(first);
    rememberPreview(null);
    expect(latestPreview()).toBeNull();
  });
});

describe("devices", () => {
  it("knows an Android emulator by name, because its id changes when it starts", () => {
    const stopped = phone({ id: "avd:Pixel_8", name: "Pixel_8", platform: "android", runtime: "" });
    const started = { ...stopped, id: "emulator-5554", runtime: "Android 15", state: "booted" as const };
    expect(deviceKey(stopped)).toBe(deviceKey(started));
    expect(deviceKey(phone())).not.toBe(deviceKey(phone({ id: "A1B2C3D4-0000-4000-8000-000000000002" })));
    expect(deviceLabel(stopped)).toBe("Pixel 8");
    expect(deviceLabel(phone({ name: "iPhone_16" }))).toBe("iPhone_16");
  });

  it("puts running devices first, then sorts by name with newer systems ahead", () => {
    const sorted = sortDevices([
      phone({ id: "1", name: "iPhone 16", runtime: "iOS 17.5" }),
      phone({ id: "2", name: "iPhone 9", runtime: "iOS 18.2" }),
      phone({ id: "3", name: "iPhone 16", runtime: "iOS 18.2" }),
      phone({ id: "4", name: "Pixel 8", platform: "android", state: "booted" }),
    ]);
    expect(sorted.map((device) => device.id)).toEqual(["4", "2", "3", "1"]);
  });

  it("lets only a running Android emulator be tapped", () => {
    expect(canTap(phone({ platform: "android", state: "booted" }))).toBe(true);
    expect(canTap(phone({ platform: "android" }))).toBe(false);
    expect(canTap(phone({ state: "booted" }))).toBe(false);
  });

  it("turns a click on the picture into whole pixels on the real screen", () => {
    const screen = { width: 1080, height: 2400 };
    const shown = { width: 270, height: 600 };
    expect(devicePoint({ x: 135, y: 300 }, shown, screen)).toEqual({ x: 540, y: 1200 });
    expect(devicePoint({ x: 0.2, y: 0.2 }, shown, screen)).toEqual({ x: 1, y: 1 });
    // The far edge still lands on the screen.
    expect(devicePoint({ x: 270, y: 600 }, shown, screen)).toEqual({ x: 1079, y: 2399 });
    expect(devicePoint({ x: -5, y: -5 }, shown, screen)).toEqual({ x: 0, y: 0 });
    // A picture that has not loaded has no size to measure against.
    expect(devicePoint({ x: 10, y: 10 }, shown, { width: 0, height: 0 })).toBeNull();
  });

  it("reads a device and drops an entry it cannot use", () => {
    expect(readDevice({ id: "emulator-5554", name: "Pixel 8", platform: "android", runtime: "Android 15", state: "booted" })).toEqual(
      phone({ id: "emulator-5554", name: "Pixel 8", platform: "android", runtime: "Android 15", state: "booted" }),
    );
    expect(readDevice({ id: "X" })).toEqual({ id: "X", name: "X", platform: "ios", runtime: "", state: "shutdown" });
    expect(readDevice({ name: "No id" })).toBeNull();
    expect(readDevice(null)).toBeNull();
  });
});

describe("retaking a picture that failed to show", () => {
  /**
   * A pane like the Browser and Device tabs: each retake comes back under a new address, and here
   * every one of them fails to load, which is what used to set off an endless run of retakes.
   */
  function pane() {
    const latch = createRecoveryLatch();
    const taken: string[] = [];
    let shot = 0;
    let showing: string | null = "shot-0";
    const failed = () => {
      if (!latch.tryRecover()) {
        showing = null;
        return;
      }
      shot += 1;
      showing = `shot-${shot}`;
      taken.push(showing);
    };
    /** The browser reports the failure of whatever is on screen, until nothing is. */
    const settle = () => {
      for (let turns = 0; showing && turns < 50; turns += 1) failed();
    };
    return { latch, taken, settle, isShowing: () => showing, show: (url: string) => void (showing = url) };
  }

  it("takes one more, and stops when that one fails too", () => {
    const { taken, settle, isShowing } = pane();
    settle();
    // A new address each time is no reason to keep going.
    expect(taken).toEqual(["shot-1"]);
    expect(isShowing()).toBeNull();
  });

  it("allows another only after a picture loads or the person asks for one", () => {
    const { latch, taken, settle, show } = pane();
    settle();
    show("shot-again");
    settle();
    // Still spent: nothing loaded and nobody asked.
    expect(taken).toEqual(["shot-1"]);

    // The person refreshes, opens, taps or navigates.
    latch.reset();
    show("manual");
    settle();
    expect(taken).toEqual(["shot-1", "shot-2"]);

    // A picture that loads gives the allowance back for the next one that fails.
    expect(latch.tryRecover()).toBe(false);
    latch.reset();
    expect(latch.tryRecover()).toBe(true);
    expect(latch.tryRecover()).toBe(false);
  });

  it("keeps each pane's allowance to itself", () => {
    const browser = createRecoveryLatch();
    const device = createRecoveryLatch();
    expect(browser.tryRecover()).toBe(true);
    expect(device.tryRecover()).toBe(true);
    expect(browser.tryRecover()).toBe(false);
  });
});
