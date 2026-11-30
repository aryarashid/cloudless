import { createServer, type RequestListener } from "node:http";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BrowserPreviewService, previewUrl, publicAddress, savePanelScreenshot } from "../runtime/browserPreview.js";

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map(fn => fn()));
  vi.unstubAllEnvs();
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
      "https://printer.local.", "https://[fd00::1]", "https://169.254.1.1", "https://192.168.1.1"]) {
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
    await service.open({ url: frame });
    expect(calls.at(-1)).toMatchObject({ route: "/open", body: { url: api + frame } });
    await expect(service.open({ url: "file:///tmp/test" })).rejects.toThrow();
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
});
