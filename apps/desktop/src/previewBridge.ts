import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { isIP, type AddressInfo } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { BrowserWindow, session } from "electron";
import type { BrowserInteractiveElement } from "@cloudless/shared";
import { previewUrl, publicAddress, viewport } from "../../server/src/runtime/browserPreview";

type Body = Record<string, unknown>;
function string(body: Body, key: string, max: number, empty = false): string {
  const value = body[key];
  if (typeof value !== "string" || (!empty && !value.trim()) || value.length > max) throw new Error("Invalid " + key + ".");
  return value;
}

async function bounded<T>(operation: Promise<T>, ms: number, onTimeout: () => void): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([operation, new Promise<never>((_, reject) => {
      timer = setTimeout(() => { reject(new Error("Preview operation timed out.")); onTimeout(); }, ms);
    })]);
  } finally { clearTimeout(timer); }
}

// These two functions run in an isolated renderer world and must remain self-contained.
function inspectPage() {
  const elements: BrowserInteractiveElement[] = [];
  const selectorFor = (el: Element) => {
    const parts: string[] = [];
    for (let node: Element | null = el; node; node = node.parentElement) {
      if (node.id) {
        const id = "#" + CSS.escape(node.id);
        if (document.querySelectorAll(id).length === 1) { parts.unshift(id); break; }
      }
      let position = 1;
      for (let sibling = node.previousElementSibling; sibling; sibling = sibling.previousElementSibling) {
        if (sibling.localName === node.localName) position++;
      }
      parts.unshift(CSS.escape(node.localName) + ":nth-of-type(" + position + ")");
    }
    return parts.join(" > ");
  };
  for (const el of document.querySelectorAll<HTMLElement>('a[href],button,input:not([type=hidden]),textarea,select,[role],[tabindex],[contenteditable=true],summary')) {
    if (!el.getClientRects().length || getComputedStyle(el).visibility === "hidden") continue;
    const labelIds = el.getAttribute("aria-labelledby")?.split(/\s+/) ?? [];
    const label = labelIds.map(id => document.getElementById(id)?.textContent).filter(Boolean).join(" ") ||
      el.getAttribute("aria-label") || (el as HTMLInputElement).labels?.[0]?.textContent ||
      el.innerText || el.getAttribute("placeholder") || el.getAttribute("alt") || el.title || el.getAttribute("name") || "";
    elements.push({ ref: "e" + (elements.length + 1), tag: el.localName, role: el.getAttribute("role") ?? undefined,
      label: label.trim().slice(0, 256), selector: selectorFor(el) });
    if (elements.length === 40) break;
  }
  return { url: location.href, title: document.title.slice(0, 1024), width: innerWidth, height: innerHeight,
    brokenImages: Array.from(document.images).filter(img => img.complete && img.naturalWidth === 0).length,
    overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth,
    interactiveElements: elements, textPreview: (document.body?.innerText || "").slice(0, 4000) };
}

function interact(selector: string, text?: string, clear?: boolean) {
  const el = document.querySelector<HTMLElement>(selector);
  if (!el || typeof el.focus !== "function") throw new Error("No matching interactive element.");
  if (el.matches(":disabled")) throw new Error("Element is disabled.");
  el.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
  el.focus({ preventScroll: true });
  if (text === undefined) { el.click(); return; }
  if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) {
    if (el.readOnly || (el instanceof HTMLInputElement && ["file", "hidden"].includes(el.type))) throw new Error("Field is not editable.");
    el.value = (clear ? "" : el.value) + text;
  } else if (el.isContentEditable) {
    el.textContent = (clear ? "" : el.textContent ?? "") + text;
  } else throw new Error("Select an editable field.");
  el.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, inputType: "insertText", data: text }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
}

export async function startPreviewBridge() {
  const token = randomBytes(32).toString("hex");
  const secret = Buffer.from(token);
  const partition = session.fromPartition("temp:cloudless-preview", { cache: false });
  let target: BrowserWindow | undefined;
  let sessionId = "";
  let localOrigin = "";
  let refs: BrowserInteractiveElement[] = [];
  const consoleErrors: string[] = [], pageErrors: string[] = [], failedRequests: string[] = [];
  function record(list: string[], message: string) {
    if (list.length === 64) list.shift();
    list.push(message.slice(0, 1024));
  }
  function destroy() {
    const win = target;
    target = undefined;
    refs = [];
    localOrigin = "";
    if (win && !win.isDestroyed()) win.destroy();
  }

  partition.setPermissionRequestHandler((_wc, _permission, done) => done(false));
  partition.setPermissionCheckHandler(() => false);
  partition.setDevicePermissionHandler(() => false);
  const denyDownload = (event: Electron.Event) => event.preventDefault();
  partition.on("will-download", denyDownload);
  partition.webRequest.onBeforeRequest((details, callback) => {
    const check = async () => {
      if (!target || details.webContentsId !== target.webContents.id) return false;
      const isDocument = ["mainFrame", "subFrame"].includes(details.resourceType);
      if (!isDocument && /^(data|blob):/.test(details.url)) return true;
      const url = previewUrl(details.resourceType === "webSocket" ? details.url.replace(/^ws/, "http") : details.url);
      if (url.protocol === "http:") {
        if (url.origin !== localOrigin) return false;
        if (details.resourceType === "mainFrame") return true;
        return !!details.frame && new URL(details.frame.url).origin === localOrigin;
      }
      if (details.resourceType === "mainFrame") localOrigin = "";
      const host = url.hostname.replace(/^\[|\]$/g, "");
      if (isIP(host)) return publicAddress(host);
      const { endpoints } = await partition.resolveHost(host);
      return endpoints.length > 0 && endpoints.every(e => publicAddress(e.address));
    };
    void check().then(allow => callback({ cancel: !allow }), () => callback({ cancel: true }));
  });
  partition.webRequest.onErrorOccurred(d => { if (d.webContentsId === target?.webContents.id) record(failedRequests, d.error + " " + d.url); });
  partition.webRequest.onCompleted(d => {
    if (d.webContentsId === target?.webContents.id && d.statusCode >= 400) record(failedRequests, "HTTP " + d.statusCode + " " + d.url);
  });

  async function create(width: number, height: number) {
    const win = new BrowserWindow({ show: false, width, height, useContentSize: true, frame: false, enableLargerThanScreen: true,
      webPreferences: { partition: "temp:cloudless-preview", offscreen: true, sandbox: true, contextIsolation: true,
        nodeIntegration: false, webSecurity: true, disableDialogs: true, backgroundThrottling: false } });
    target = win;
    win.once("closed", () => { if (target === win) { target = undefined; refs = []; localOrigin = ""; } });
    const wc = win.webContents;
    wc.setWindowOpenHandler(() => ({ action: "deny" }));
    const guard = (event: Electron.Event & { url: string }) => {
      try {
        const url = previewUrl(event.url);
        if (url.protocol === "http:" && url.origin !== localOrigin) event.preventDefault();
      } catch { event.preventDefault(); }
    };
    wc.on("will-frame-navigate", guard);
    wc.on("will-redirect", guard);
    wc.on("console-message", e => { if (e.level === "error") record(consoleErrors, e.message); });
    wc.on("render-process-gone", () => { if (target === win) destroy(); });
    wc.on("did-start-navigation", e => { if (e.isMainFrame) refs = []; });
    // Materialize the initial renderer before enabling CDP on a hidden window.
    await bounded(win.loadURL("about:blank"), 5000, destroy);
    wc.debugger.attach();
    wc.debugger.on("message", (_event, method, data) => {
      if (method === "Runtime.exceptionThrown") {
        const d = data.exceptionDetails;
        record(pageErrors, String(d.exception?.description ?? d.text));
      }
    });
    await bounded(wc.debugger.sendCommand("Runtime.enable"), 5000, destroy);
    await bounded(wc.debugger.sendCommand("Page.setInterceptFileChooserDialog", { enabled: true }), 5000, destroy);
    return win;
  }

  async function snapshot(win: BrowserWindow, includeScreenshot = true) {
    const wc = win.webContents;
    const data = await bounded(wc.executeJavaScriptInIsolatedWorld(1001, [{ code: "(" + inspectPage.toString() + ")()" }]) as Promise<ReturnType<typeof inspectPage>>, 5000, destroy);
    refs = data.interactiveElements;
    const shot = includeScreenshot ? await bounded(wc.capturePage(undefined, { stayHidden: true }), 5000, destroy) : undefined;
    if (shot?.isEmpty()) throw new Error("Chromium did not produce a screenshot.");
    return { ...data, mode: "chromium", sessionId, consoleErrors: [...consoleErrors], pageErrors: [...pageErrors],
      failedRequests: [...failedRequests], screenshotBase64: shot?.toPNG().toString("base64") };
  }

  async function handle(route: string, body: Body) {
    if (route === "/close") { destroy(); return { closed: true }; }
    if (route === "/open") {
      const url = previewUrl(string(body, "url", 16384));
      const width = viewport(body.width, 1024, 1920), height = viewport(body.height, 768, 1200);
      try {
        const win = target ?? await create(width, height);
        win.setContentSize(width, height);
        localOrigin = url.protocol === "http:" ? url.origin : "";
        sessionId = randomBytes(16).toString("hex");
        consoleErrors.length = pageErrors.length = failedRequests.length = 0;
        await bounded(win.loadURL(url.href), 15000, destroy);
        return await snapshot(win);
      } catch (error) { destroy(); throw error; }
    }
    const win = target;
    if (!win) throw new Error("Open a browser preview first.");
    const wc = win.webContents;
    switch (route) {
      case "/snapshot": return snapshot(win, body.includeScreenshot !== false);
      case "/click":
      case "/type": {
        const key = string(body, "selector", 16384);
        const selector = refs.find(el => el.ref === key)?.selector ?? key;
        const args: unknown[] = [selector];
        if (route === "/type") args.push(string(body, "text", 65536, true), body.clear !== false);
        const code = "(" + interact.toString() + ")(..." + JSON.stringify(args) + ")";
        await bounded(wc.executeJavaScriptInIsolatedWorld(1001, [{ code }]), 5000, destroy);
        await delay(route === "/click" ? 250 : 150);
        return snapshot(win);
      }
      case "/evaluate": {
        const source = string(body, "expression", 65536);
        const expression = "(async () => { const v = await (\n" + source + "\n); const s = JSON.stringify(v ?? null);" +
          "if (typeof s !== 'string' || new TextEncoder().encode(s).length > 32768) throw Error('Expected a JSON result up to 32 KiB.'); return s; })()";
        const result = await bounded(wc.debugger.sendCommand("Runtime.evaluate", { expression, awaitPromise: true,
          returnByValue: true, timeout: 10000 }), 10000, destroy);
        if (result.exceptionDetails) throw new Error(String(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text).slice(0, 1024));
        const json = result.result.value;
        if (typeof json !== "string" || Buffer.byteLength(json) > 32768) throw new Error("Expected a JSON result up to 32 KiB.");
        return { value: JSON.parse(json) };
      }
      case "/resize": {
        const [w, h] = win.getContentSize();
        win.setContentSize(viewport(body.width, w!, 1920), viewport(body.height, h!, 1200));
        await bounded(wc.executeJavaScriptInIsolatedWorld(1001, [{ code: "new Promise(r => requestAnimationFrame(() => r(true)))" }]), 3000, destroy);
        return snapshot(win);
      }
      case "/reload":
        await bounded(win.loadURL(previewUrl(wc.getURL()).href), 15000, destroy);
        return snapshot(win);
      default: throw new Error("Unknown preview operation.");
    }
  }

  let pending = 0;
  let chain: Promise<void> = Promise.resolve();
  let closed = false;
  const server = createServer({ requestTimeout: 35_000, headersTimeout: 5000 }, async (req, res) => {
    const reply = (status: number, result: unknown) => {
      if (res.writableEnded || res.destroyed) return;
      res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
      res.end(JSON.stringify(result));
    };
    const provided = Buffer.from(String(req.headers["x-cloudless-preview-token"] ?? ""));
    if (req.headers.origin || provided.length !== secret.length || !timingSafeEqual(provided, secret)) return reply(403, { error: "Forbidden." });
    if (req.method !== "POST") return reply(405, { error: "POST required." });
    if (req.headers["content-type"]?.split(";")[0] !== "application/json") return reply(415, { error: "Expected JSON." });
    if (closed || pending >= 8) return reply(409, { error: "Preview is busy." });
    const chunks: Buffer[] = [];
    let size = 0;
    try {
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 512 * 1024) return reply(413, { error: "Request too large." });
        chunks.push(chunk);
      }
    } catch {
      return reply(400, { error: "Invalid request body." });
    }
    let body: Body;
    try {
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (!parsed || Array.isArray(parsed) || typeof parsed !== "object") throw new Error("Expected a JSON object.");
      body = parsed as Body;
    } catch (error) {
      return reply(400, { error: error instanceof Error ? error.message.slice(0, 1024) : "Invalid JSON." });
    }
    pending += 1;
    const run = chain.then(async () => {
      if (closed) return reply(409, { error: "Bridge closed." });
      try {
        reply(200, await handle(req.url ?? "", body));
      } catch (error) {
        reply(400, { error: error instanceof Error ? error.message.slice(0, 1024) : "Preview failed." });
      }
    });
    chain = run.finally(() => { pending -= 1; });
    await run;
  });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  return { url: "http://127.0.0.1:" + (server.address() as AddressInfo).port, token, closeWindow: destroy,
    async close() {
      closed = true;
      const stopped = new Promise<void>(resolve => server.close(() => resolve()));
      server.closeAllConnections();
      destroy();
      partition.removeListener("will-download", denyDownload);
      await stopped;
    } };
}
