import { createServer, request, type RequestListener } from "node:http";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { connect, createServer as createTcpServer, type Socket, type AddressInfo } from "node:net";
import { EventEmitter, once } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BrowserPreviewService, previewUrl, publicAddress, savePanelScreenshot } from "../runtime/browserPreview.js";

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map(fn => fn()));
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});
async function directory() {
  const dir = await mkdtemp(path.join(tmpdir(), "cloudless-preview-test-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
async function listen(handle: RequestListener) {
  const server = createServer(handle);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }));
  return "http://127.0.0.1:" + (server.address() as AddressInfo).port;
}
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j/OcAAAAASUVORK5CYII=", "base64");

describe("browser preview", () => {
  it("allows local HTTP and public HTTPS and excludes other schemes, credentials and private destinations", () => {
    for (const url of ["http://127.0.0.1:8080", "http://localhost:5173", "https://www.example.com", "https://[2606:4700:4700::1111]"]) {
      expect(previewUrl(url).href).toBe(new URL(url).href);
    }
    for (const url of ["file:///tmp/a", "javascript:alert(1)", "http://example.com", "https://user:pass@example.com",
      "http://user@localhost", "http://localhost.example", "https://2130706433", "https://[::ffff:127.0.0.1]",
      "https://printer.local.", "https://printer.test", "https://printer.invalid", "https://[fd00::1]", "https://169.254.1.1", "https://192.168.1.1"]) {
      expect(() => previewUrl(url)).toThrow();
    }
    expect(publicAddress("10.1.2.3")).toBe(false);
  });

  it("inspects standalone HTML without executing scripts and resets state on close", async () => {
    const service = new BrowserPreviewService({ imagesDir: await directory(), serverOriginFn: () => "", bridgeUrl: "" });
    expect(service.isChromiumAvailable()).toBe(false);
    const page = await service.open({ html: "<head><title>Notes</title></head><script>throw Error()</script><h1>A &amp; B</h1><img src='/missing'>", width: 12 });
    expect(page).toMatchObject({ title: "Notes", textPreview: "A & B", mode: "static-fallback", width: 320, brokenImages: 1 });
    expect(await service.snapshot()).toEqual(page);
    expect((await service.resize(700, 9000)).height).toBe(1200);
    await expect(service.click("button")).rejects.toThrow("desktop");
    await service.close();
    await expect(service.snapshot()).rejects.toThrow("Open an HTML");
  });

  it("registers a sandboxed frame, authenticates the bridge and maps each command", async () => {
    vi.stubEnv("CLOUDLESS_API_TOKEN", "local-test-token");
    const imagesDir = await directory();
    const calls: Array<{ route?: string; body: Record<string, unknown>; token?: string | string[] }> = [];
    const frame = "/visual-frame/" + "a".repeat(32);
    const api = await listen(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      calls.push({ route: req.url, body: JSON.parse(body), token: req.headers["x-cloudless-token"] });
      res.end(JSON.stringify({ url: frame }));
    });
    const bridge = await listen(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      calls.push({ route: req.url, body: JSON.parse(body), token: req.headers["x-cloudless-preview-token"] });
      res.end(JSON.stringify(req.url === "/evaluate" ? { value: 42 } : { mode: "chromium", sessionId: "abc", screenshotBase64: png.toString("base64") }));
    });
    const service = new BrowserPreviewService({ imagesDir, serverOriginFn: () => api, bridgeUrl: bridge, bridgeToken: "bridge-test-token" });
    expect(service.isChromiumAvailable()).toBe(true);
    const page = await service.open({ html: "<b>hello</b>" });
    expect(calls[0]).toEqual({ route: "/api/visual-frame", body: { html: "<b>hello</b>" }, token: "local-test-token" });
    expect(calls[1]).toMatchObject({ route: "/open", body: { url: api + frame }, token: "bridge-test-token" });
    expect(page.screenshotUrl).toMatch(/^\/api\/images\/preview_[0-9a-f]{32}$/);
    expect(await readFile(path.join(imagesDir, path.basename(page.screenshotUrl!) + ".png"))).toEqual(png);
    expect(page).not.toHaveProperty("screenshotBase64");
    await service.snapshot();
    await service.click("#submit");
    await service.type("#name", "test", false);
    expect(await service.evaluate("6*7")).toEqual({ value: 42 });
    await service.resize(600, 500);
    await service.reload();
    await service.close();
    expect(calls.slice(2).map(c => [c.route, c.body])).toEqual([
      ["/snapshot", { includeScreenshot: true }], ["/click", { selector: "#submit" }],
      ["/type", { selector: "#name", text: "test", clear: false }], ["/evaluate", { expression: "6*7" }],
      ["/resize", { width: 600, height: 500 }], ["/reload", {}], ["/close", {}],
    ]);
    expect(calls.slice(1).every(c => c.token === "bridge-test-token")).toBe(true);
    await expect(service.open({ url: "http://localhost:5173" })).rejects.toThrow("Open that local dev server");
    await service.open({ url: "http://localhost:5173/page", userInitiated: true });
    await service.open({ url: "http://localhost:5173/another", allowExternalNetwork: false });
    expect(calls.at(-1)?.body).toMatchObject({ allowExternalNetwork: false, visualFrame: false });
    await expect(service.open({ url: "http://localhost:5174" })).rejects.toThrow("Open that local dev server");
    await expect(service.open({ url: api + "/api/health", userInitiated: true })).rejects.toThrow("Only visual frames");
    await expect(service.open({ url: api.replace("127.0.0.1", "localhost") + frame })).rejects.toThrow("Only visual frames");
    await service.open({ url: frame });
    expect(calls.at(-1)).toMatchObject({ route: "/open", body: { url: api + frame, visualFrame: true } });
    await expect(service.open({ url: "file:///tmp/test" })).rejects.toThrow();
  });

  it("cancels visual-frame registration and skips all fetches for a pre-aborted open", async () => {
    let started!: () => void;
    const received = new Promise<void>(resolve => { started = resolve; });
    let disconnected!: () => void;
    const closed = new Promise<void>(resolve => { disconnected = resolve; });
    const api = await listen((_req, res) => { started(); res.once("close", disconnected); });
    const bridgeCall = vi.fn<RequestListener>((_req, res) => res.end("{}"));
    const bridgeUrl = await listen(bridgeCall);
    const service = new BrowserPreviewService({ imagesDir: await directory(), serverOriginFn: () => api,
      bridgeUrl, bridgeToken: "bridge-test-token" });
    const controller = new AbortController();
    const open = service.open({ html: "<b>test</b>", signal: controller.signal });
    await received;
    controller.abort(new Error("Stopped"));
    await expect(open).rejects.toThrow("Stopped");
    await closed;
    expect(bridgeCall).not.toHaveBeenCalled();
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    await expect(service.open({ html: "<p>stopped</p>", allowExternalNetwork: false, signal: controller.signal })).rejects.toThrow("Stopped");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("keeps the latest 24 captures across requests and preserves unrelated images", async () => {
    const dir = await directory();
    await writeFile(path.join(dir, "portrait.png"), png);
    for (const kind of ["preview", "device"] as const) {
      const first = await savePanelScreenshot(dir, kind, png);
      const captures = await Promise.all(Array.from({ length: 24 }, () => savePanelScreenshot(dir, kind, png)));
      const files = await readdir(dir);
      expect(files).not.toContain(path.basename(first) + ".png");
      expect(files.filter(f => f.startsWith(kind + "_")).sort()).toEqual(captures.map(c => path.basename(c) + ".png").sort());
    }
    expect((await readdir(dir)).length).toBe(49);
    await expect(savePanelScreenshot(dir, "preview", Buffer.from("error"))).rejects.toThrow("PNG");
  });

  it("tells captures apart by time even when the clock does not move between them", async () => {
    const dir = await directory();
    // A clock that stands still, as a coarse file-system clock does for writes made close together.
    const frozen = Date.UTC(2031, 0, 1);
    vi.spyOn(Date, "now").mockReturnValue(frozen);
    const captures: string[] = [];
    for (let i = 0; i < 30; i++) captures.push(await savePanelScreenshot(dir, "preview", png));
    const kept = captures.slice(-24).map(c => path.basename(c) + ".png");
    expect((await readdir(dir)).sort()).toEqual([...kept].sort());
    const times = await Promise.all(kept.map(async name => Number((await stat(path.join(dir, name), { bigint: true })).mtimeNs) / 1e6));
    expect(times[0]).toBeGreaterThanOrEqual(frozen);
    for (let i = 1; i < times.length; i++) expect(times[i]! - times[i - 1]!).toBeGreaterThanOrEqual(0.99);
  });
});

const partition = Object.assign(new EventEmitter(), {
  webRequest: { onBeforeRequest: vi.fn(), onCompleted: vi.fn(), onErrorOccurred: vi.fn() },
  setPermissionRequestHandler: vi.fn(), setPermissionCheckHandler: vi.fn(), setDevicePermissionHandler: vi.fn(),
  setProxy: vi.fn(), closeAllConnections: vi.fn(),
});
let currentWindow: TestWindow;
class TestWindow extends EventEmitter {
  href = "";
  dead = false;
  webContents = Object.assign(new EventEmitter(), {
    id: 1, isLoadingMainFrame: () => false, getURL: () => this.href, setWebRTCIPHandlingPolicy: vi.fn(), setWindowOpenHandler: vi.fn(),
    executeJavaScriptInIsolatedWorld: vi.fn(async () => ({ url: this.href, interactiveElements: [] })),
    capturePage: async () => ({ isEmpty: () => false, toPNG: () => png }),
    debugger: Object.assign(new EventEmitter(), { attach: vi.fn(), sendCommand: vi.fn(async () => ({ result: { value: "1" } })) }),
  });
  constructor() { super(); currentWindow = this; }
  async loadURL(url: string) { this.href = url; this.webContents.emit("did-start-navigation", { isMainFrame: true }); }
  isDestroyed() { return this.dead; }
  destroy() { this.dead = true; this.emit("closed"); }
  setContentSize = vi.fn();
  getContentSize() { return [800, 600]; }
}
vi.mock("../../../desktop/node_modules/electron", () => ({ BrowserWindow: TestWindow, session: { fromPartition: () => partition } }));
// Exercise the desktop wire protocol from server Vitest without compiling Electron into the server package.
const desktop = () => vi.importActual<{
  startPreviewBridge(): Promise<{ url: string; token: string; closeWindow(): void; close(): Promise<void> }>;
  createPreviewTunnel(online: () => boolean, resolve: (host: string, options: { all: true; verbatim: true }) => Promise<Array<{ address: string }>>,
      dial: (options: { host: string; port: number }) => Socket): {
    ready: Promise<number>; password: string; disconnect(): void; close(): void;
  };
}>("../../../desktop/src/previewBridge.ts");

async function liveBridge() {
  const bridge = await (await desktop()).startPreviewBridge();
  cleanups.push(() => bridge.close());
  const headers = { "Content-Type": "application/json", "X-Cloudless-Preview-Token": bridge.token };
  const post = (route: string, body: object, signal?: AbortSignal) => fetch(bridge.url + route, {
    method: "POST", headers, body: JSON.stringify(body), signal,
  });
  const service = new BrowserPreviewService({ imagesDir: await directory(), serverOriginFn: () => "http://127.0.0.1:4317",
    bridgeUrl: bridge.url, bridgeToken: bridge.token });
  return { bridge, service, headers, post };
}

function canceled(url: string, resourceType = "mainFrame", frame = currentWindow.href): boolean {
  const cb = vi.fn();
  partition.webRequest.onBeforeRequest.mock.lastCall![0]({ url, webContentsId: 1, resourceType, frame: { url: frame } }, cb);
  return cb.mock.calls[0]![0].cancel;
}

describe("desktop preview boundary", () => {
  it("keeps the registered frame isolated, revokes online traffic and refuses stale actions", async () => {
    const { service } = await liveBridge();
    const frame = "http://127.0.0.1:4317/visual-frame/" + "a".repeat(32);
    const first = await service.open({ url: frame });
    expect(canceled(frame)).toBe(false);
    expect(canceled(frame.replace("aaaa", "bbbb"))).toBe(true);
    expect(canceled("http://127.0.0.1:4317/api/health")).toBe(true);
    expect(canceled("https://example.org")).toBe(true);
    const local = "http://localhost:5173";
    const next = await service.open({ url: local, userInitiated: true });
    expect(canceled(local + "/asset.js", "script")).toBe(false);
    expect(canceled("http://localhost:5151/asset.js", "script")).toBe(true);
    expect(canceled("https://example.org/image", "image")).toBe(false);
    const offline = { allowExternalNetwork: false };
    await service.snapshot(offline);
    expect(canceled("https://example.org/image", "image")).toBe(true);
    expect(canceled("wss://example.org/socket", "webSocket")).toBe(true);
    expect(canceled(local + "/asset.js", "script")).toBe(false);
    const stale = { ...offline, expectedSessionId: first.sessionId };
    const evalCount = currentWindow.webContents.debugger.sendCommand.mock.calls.length;
    const scriptCount = currentWindow.webContents.executeJavaScriptInIsolatedWorld.mock.calls.length;
    for (const action of [() => service.click("e1", stale), () => service.type("e1", "txt", false, stale), () => service.evaluate("1", stale)]) {
      await expect(action()).rejects.toThrow("Take a fresh snapshot first");
    }
    for (const guard of [{ requireSessionId: true }, { expectedSessionId: "" }]) {
      await expect(service.click("e1", guard)).rejects.toThrow("Take a fresh snapshot first");
      await expect(service.type("e1", "txt", false, guard)).rejects.toThrow("Take a fresh snapshot first");
      await expect(service.evaluate("1", guard)).rejects.toThrow("Take a fresh snapshot first");
    }
    expect(currentWindow.webContents.debugger.sendCommand).toHaveBeenCalledTimes(evalCount);
    expect(currentWindow.webContents.executeJavaScriptInIsolatedWorld).toHaveBeenCalledTimes(scriptCount);
    expect(await service.evaluate("1", { ...offline, requireSessionId: true, expectedSessionId: next.sessionId })).toEqual({ value: 1 });
    await service.open({ url: "https://example.org" });
    await expect(service.snapshot(offline)).rejects.toThrow("Open a browser preview");
    expect(currentWindow.dead).toBe(true);
    await service.open({ url: "https://example.org" });
    await expect(service.open({ url: "https://example.org", ...offline })).rejects.toThrow("offline");
    expect(currentWindow.dead).toBe(true);
  });

  it("rejects an older online policy both at admission and after waiting in the renderer queue", async () => {
    const { service, post } = await liveBridge();
    await service.open({ url: "http://localhost:5173", userInitiated: true, policyRevision: 1 });
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    const win = currentWindow;
    win.webContents.executeJavaScriptInIsolatedWorld.mockImplementationOnce(async () => {
      await hold;
      return { url: win.href, interactiveElements: [] };
    });
    const active = service.snapshot({ policyRevision: 1 });
    await vi.waitFor(() => expect(win.webContents.executeJavaScriptInIsolatedWorld).toHaveBeenCalledTimes(2));
    const before = win.webContents.debugger.sendCommand.mock.calls.length;
    const online = { policyRevision: 2, allowExternalNetwork: true };
    const queued = service.evaluate("1", online).catch(e => e.message);
    try {
      // Once the older control request is stale, the bridge has admitted the queued online revision.
      await vi.waitFor(async () => expect((await post("/close-external", { policyRevision: 1 })).status).toBe(409));
      await service.closeIfExternal({ policyRevision: 3 });
      await expect(service.evaluate("1", online)).rejects.toThrow("Network policy changed");
      await expect(service.open({ url: "https://example.org", ...online })).rejects.toThrow("Network policy changed");
      expect(canceled("https://example.org/image", "image")).toBe(true);
    } finally { release(); }
    await active;
    expect(await queued).toBe("Network policy changed; retry the preview request.");
    expect(win.webContents.debugger.sendCommand).toHaveBeenCalledTimes(before);
    await expect(service.evaluate("1", { policyRevision: 3, allowExternalNetwork: true })).rejects.toThrow("Network policy changed");
    await expect(service.evaluate("1", { allowExternalNetwork: true })).rejects.toThrow("Network policy changed");
    await service.snapshot({ policyRevision: 3, allowExternalNetwork: false });
    expect(canceled("https://example.org/image", "image")).toBe(true);
    await service.reload({ policyRevision: 4, allowExternalNetwork: true });
    await expect(service.closeIfExternal({ policyRevision: 3 })).rejects.toThrow("Network policy changed");
    expect(canceled("https://example.org/image", "image")).toBe(false);
  });

  it("authenticates CONNECT, checks every DNS answer, and dials only the pinned address", async () => {
    let online = true;
    const resolve = vi.fn(async () => [{ address: "8.8.8.8" }]);
    const echo = createTcpServer(socket => socket.pipe(socket));
    await new Promise<void>(resolve => echo.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>(resolve => echo.close(() => resolve())));
    const dial = vi.fn(() => connect((echo.address() as AddressInfo).port, "127.0.0.1"));
    const tunnel = (await desktop()).createPreviewTunnel(() => online, resolve, dial);
    const port = await tunnel.ready;
    cleanups.push(async () => tunnel.close());
    const ask = async (authorized = true) => {
      const client = connect(port, "127.0.0.1");
      cleanups.push(async () => client.destroy());
      const auth = Buffer.from("preview:" + tunnel.password).toString("base64");
      client.write("CONNECT www.example.org:8443 HTTP/1.1\r\nHost: www.example.org:8443\r\n" +
        (authorized ? "Proxy-Authorization: Basic " + auth + "\r\n" : "") + "\r\n");
      const response = await new Promise<string>((done, reject) => {
        client.once("data", data => done(String(data)));
        client.once("close", () => reject(new Error("Connection closed")));
        client.once("error", reject);
      });
      return { client, response };
    };
    expect((await ask(false)).response).toContain("407");
    expect(resolve).not.toHaveBeenCalled();
    resolve.mockResolvedValueOnce([{ address: "8.8.8.8" }, { address: "10.0.0.1" }]);
    expect((await ask()).response).toContain("403");
    expect(dial).not.toHaveBeenCalled();
    const ok = await ask();
    expect(ok.response).toContain("200");
    expect(resolve).toHaveBeenCalledTimes(2);
    expect(resolve).toHaveBeenLastCalledWith("www.example.org", { all: true, verbatim: true });
    expect(dial).toHaveBeenCalledExactlyOnceWith({ host: "8.8.8.8", port: 8443 });
    const echoed = once(ok.client, "data");
    ok.client.write("byte-for-byte");
    expect(String((await echoed)[0])).toBe("byte-for-byte");
    let releaseDns!: () => void;
    resolve.mockImplementationOnce(() => new Promise(done => { releaseDns = () => done([{ address: "8.8.8.8" }]); }));
    const inLookup = ask().catch(error => error);
    await vi.waitFor(() => expect(releaseDns).toBeTypeOf("function"));
    const closed = once(ok.client, "close");
    online = false;
    tunnel.disconnect();
    await closed;
    releaseDns();
    expect(await inLookup).toEqual(new Error("Connection closed"));
    expect((await ask()).response).toContain("403");
    expect(resolve).toHaveBeenCalledTimes(3);
    expect(dial).toHaveBeenCalledTimes(1);
  });

  it("reserves slots before body reads and recovers capacity when a client drops", async () => {
    const { bridge, headers, post } = await liveBridge();
    const slow = Array.from({ length: 8 }, () => {
      const req = request(bridge.url + "/snapshot", { method: "POST", headers });
      req.on("error", () => {});
      req.write("{");
      return req;
    });
    try {
      await Promise.all(slow.map(req => once(req, "socket")));
      await vi.waitFor(async () => expect((await post("/snapshot", {})).status).toBe(409));
      slow[0]!.destroy();
      await vi.waitFor(async () => expect((await post("/snapshot", {})).status).toBe(400));
    } finally { slow.forEach(req => req.destroy()); }
  });

  it.each(["disconnect", "deadline", "window close"])("skips a queued action after %s", async reason => {
    const { bridge, service, post } = await liveBridge();
    await service.open({ url: "http://localhost:5173", userInitiated: true });
    const win = currentWindow;
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    win.webContents.executeJavaScriptInIsolatedWorld.mockImplementationOnce(async () => {
      await hold;
      return { url: win.href, interactiveElements: [] };
    });
    const active = post("/snapshot", {});
    await vi.waitFor(() => expect(win.webContents.executeJavaScriptInIsolatedWorld).toHaveBeenCalledTimes(2));
    const controller = new AbortController();
    const before = win.webContents.debugger.sendCommand.mock.calls.length;
    const queued = reason === "disconnect"
      ? service.evaluate("2", { allowExternalNetwork: false, signal: controller.signal }).then(() => 200, e => e.name === "AbortError" ? 0 : -1)
      : post("/evaluate", { expression: "2", allowExternalNetwork: false }).then(r => r.status);
    // Offline policy takes effect when the body has been accepted, even while snapshot holds the queue.
    await vi.waitFor(() => expect(canceled("https://example.org")).toBe(true));
    if (reason === "disconnect") {
      controller.abort();
      await queued;
      await fetch(bridge.url);
    } else if (reason === "deadline") {
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + 26_000);
    } else bridge.closeWindow();
    release();
    await active;
    expect(await queued).toBe(reason === "disconnect" ? 0 : reason === "deadline" ? 408 : 409);
    expect(win.webContents.debugger.sendCommand).toHaveBeenCalledTimes(before);
  });
});
