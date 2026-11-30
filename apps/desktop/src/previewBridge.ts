import { randomBytes, timingSafeEqual } from "node:crypto";
import { lookup } from "node:dns/promises";
import { createServer } from "node:http";
import { connect, isIP, type AddressInfo, type Socket } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { BrowserWindow, session } from "electron";
import type { BrowserInteractiveElement } from "@cloudless/shared";
import { isVisualFrameUrl, previewUrl, publicAddress, stalePage, viewport } from "../../server/src/runtime/browserPreview";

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

// The resolver and dialer are paired here. Chromium performs TLS through this socket.
export function createPreviewTunnel(online: () => boolean, resolve = lookup, dial = connect) {
  const password = randomBytes(32).toString("hex");
  const authorization = Buffer.from("Basic " + Buffer.from("preview:" + password).toString("base64"));
  const sockets = new Set<Socket>();
  function track(socket: Socket) {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.on("error", () => socket.destroy());
  }
  const server = createServer((_req, res) => { res.writeHead(403, { Connection: "close" }).end(); });
  server.on("connection", track);
  server.on("connect", async (req, downstream, head) => {
    const deny = () => downstream.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
    if (!online()) { deny(); return; }
    const supplied = Buffer.from(req.headers["proxy-authorization"] ?? "");
    if (supplied.length !== authorization.length || !timingSafeEqual(supplied, authorization)) {
      downstream.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="Cloudless preview"\r\nConnection: close\r\n\r\n');
      return;
    }
    try {
      const authority = /^(\[[a-f0-9:.]+\]|[a-z0-9.-]+):([0-9]{1,5})$/i.exec(req.url ?? "");
      if (!authority) { deny(); return; }
      const destination = previewUrl("https://" + authority[0]);
      const port = Number(authority[2]);
      if (port < 1 || port > 65535) { deny(); return; }
      const host = destination.hostname.replace(/^\[|\]$/g, "");
      const addresses = isIP(host) ? [{ address: host }] : await resolve(host, { all: true, verbatim: true });
      const pinned = addresses[0]?.address;
      if (!pinned || !addresses.every(a => publicAddress(a.address))) { deny(); return; }
      if (!online() || downstream.destroyed) { downstream.destroy(); return; }
      const upstream = dial({ host: pinned, port });
      track(upstream);
      downstream.once("close", () => upstream.destroy());
      upstream.once("close", () => downstream.destroy());
      upstream.setTimeout(15000, () => upstream.destroy());
      upstream.once("connect", () => {
        if (!online() || downstream.destroyed) { upstream.destroy(); return; }
        upstream.setTimeout(0);
        downstream.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length) upstream.write(head);
        upstream.pipe(downstream);
        downstream.pipe(upstream);
      });
    } catch { deny(); }
  });
  const ready = new Promise<number>((resolvePort, reject) => {
    const closed = () => reject(new Error("Preview tunnel closed."));
    server.once("error", reject);
    server.once("close", closed);
    server.listen(0, "127.0.0.1", () => {
      server.off("close", closed);
      resolvePort((server.address() as AddressInfo).port);
    });
  });
  const disconnect = () => { for (const socket of sockets) socket.destroy(); };
  return { ready, password, disconnect, close() { server.close(); disconnect(); } };
}

export async function startPreviewBridge() {
  const token = randomBytes(32).toString("hex");
  const secret = Buffer.from(token);
  const partition = session.fromPartition("temp:cloudless-preview", { cache: false });
  let target: BrowserWindow | undefined;
  let sessionId = "";
  let localOrigin = "";
  let visualPath = "";
  let allowExternalNetwork = true;
  let tunnel: ReturnType<typeof createPreviewTunnel> | undefined;
  const abandonedOnClose = new Set<() => void>();
  let offlineGeneration = 0;
  let latestPolicyRevision = -1;
  let revisionIsOffline = false;
  const policyChanged = "Network policy changed; retry the preview request.";
  function stalePolicy(body: Body) {
    if (typeof body.policyRevision === "number" && body.policyRevision < latestPolicyRevision) return true;
    const revision = body.policyRevision ?? latestPolicyRevision;
    return revision === latestPolicyRevision && revisionIsOffline && body.allowExternalNetwork === true;
  }
  let refs: BrowserInteractiveElement[] = [];
  const consoleErrors: string[] = [], pageErrors: string[] = [], failedRequests: string[] = [];
  function record(list: string[], message: string) {
    if (list.length === 64) list.shift();
    list.push(message.slice(0, 1024));
  }
  function destroy() {
    const win = target;
    target = undefined;
    for (const abandon of abandonedOnClose) abandon();
    tunnel?.close();
    tunnel = undefined;
    sessionId = "";
    visualPath = "";
    refs = [];
    localOrigin = "";
    if (win && !win.isDestroyed()) win.destroy();
  }

  partition.setPermissionRequestHandler((_wc, _permission, done) => done(false));
  partition.setPermissionCheckHandler(() => false);
  partition.setDevicePermissionHandler(() => false);
  const denyDownload = (event: Electron.Event) => event.preventDefault();
  partition.on("will-download", denyDownload);
  function allowedUrl(url: URL) {
    if (url.protocol === "http:") {
      return url.origin === localOrigin && (!visualPath || (url.pathname === visualPath && !url.search));
    }
    return allowExternalNetwork && !visualPath;
  }
  partition.webRequest.onBeforeRequest((details, callback) => {
    let allow = false;
    try {
      if (target && details.webContentsId === target.webContents.id) {
        const main = details.resourceType === "mainFrame";
        if (!main && details.resourceType !== "subFrame" && /^(data|blob):/.test(details.url)) {
          allow = true;
        } else if (main && details.url === "about:blank" && !target.webContents.getURL()) {
          allow = true;
        } else {
          const url = previewUrl(details.resourceType === "webSocket" ? details.url.replace(/^ws/, "http") : details.url);
          allow = allowedUrl(url);
          if (allow && url.protocol === "http:" && !main) {
            allow = !visualPath && !!details.frame && new URL(details.frame.url).origin === localOrigin;
          }
          if (allow && main && url.protocol === "https:") localOrigin = "";
        }
      }
    } catch { /* Invalid and unsupported URLs are denied. */ }
    callback({ cancel: !allow });
  });
  partition.webRequest.onErrorOccurred(d => { if (d.webContentsId === target?.webContents.id) record(failedRequests, d.error + " " + d.url); });
  partition.webRequest.onCompleted(d => {
    if (d.webContentsId === target?.webContents.id && d.statusCode >= 400) record(failedRequests, "HTTP " + d.statusCode + " " + d.url);
  });

  async function create(width: number, height: number, destination: URL, frame: boolean) {
    const win = new BrowserWindow({ show: false, width, height, useContentSize: true, frame: false, enableLargerThanScreen: true,
      webPreferences: { partition: "temp:cloudless-preview", offscreen: true, sandbox: true, contextIsolation: true,
        nodeIntegration: false, webSecurity: true, disableDialogs: true, backgroundThrottling: false } });
    target = win;
    localOrigin = destination.protocol === "http:" ? destination.origin : "";
    visualPath = frame ? destination.pathname : "";
    win.once("closed", () => { if (target === win) destroy(); });
    const wc = win.webContents;
    wc.setWebRTCIPHandlingPolicy("disable_non_proxied_udp");
    const proxy = createPreviewTunnel(() => target === win && allowExternalNetwork && !visualPath);
    tunnel = proxy;
    const port = await proxy.ready;
    wc.on("login", (event, _details, auth, respond) => {
      event.preventDefault();
      if (auth.isProxy && auth.host === "127.0.0.1" && auth.port === port && target === win) respond("preview", proxy.password);
      else respond();
    });
    // Only the active local origin can go direct, even for speculative connections.
    const bypass = ["<-loopback>"];
    if (localOrigin) {
      const address = destination.hostname + ":" + (destination.port || "80");
      bypass.push("http://" + address);
      if (!frame) bypass.push("ws://" + address);
    }
    await partition.setProxy({ mode: "fixed_servers", proxyRules: "http://127.0.0.1:" + port,
      proxyBypassRules: bypass.join(";") });
    await partition.closeAllConnections();
    if (win !== target) throw new Error("Browser preview closed.");
    wc.setWindowOpenHandler(() => ({ action: "deny" }));
    const guard = (event: Electron.Event & { url: string }) => {
      try {
        const url = previewUrl(event.url);
        if (!allowedUrl(url)) event.preventDefault();
      } catch { event.preventDefault(); }
    };
    wc.on("will-frame-navigate", guard);
    wc.on("will-redirect", guard);
    wc.on("console-message", e => { if (e.level === "error") record(consoleErrors, e.message); });
    wc.on("render-process-gone", () => { if (target === win) destroy(); });
    const invalidateRefs = () => { sessionId = randomBytes(16).toString("hex"); refs = []; };
    wc.on("did-start-navigation", e => { if (e.isMainFrame) invalidateRefs(); });
    wc.on("did-navigate", invalidateRefs);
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
    const capturedSession = sessionId;
    const data = await bounded(wc.executeJavaScriptInIsolatedWorld(1001, [{ code: "(" + inspectPage.toString() + ")()" }]) as Promise<ReturnType<typeof inspectPage>>, 5000, destroy);

    const shot = includeScreenshot ? await bounded(wc.capturePage(undefined, { stayHidden: true }), 5000, destroy) : undefined;
    if (shot?.isEmpty()) throw new Error("Chromium did not produce a screenshot.");
    if (win !== target || sessionId !== capturedSession) throw new Error(stalePage);
    refs = data.interactiveElements;
    return { ...data, mode: "chromium", sessionId, consoleErrors: [...consoleErrors], pageErrors: [...pageErrors],
      failedRequests: [...failedRequests], screenshotBase64: shot?.toPNG().toString("base64") };
  }

  function restrictNetwork() {
    allowExternalNetwork = false;
    offlineGeneration++;
    tunnel?.disconnect();
    if (target && !localOrigin) destroy();
  }

  function checkSession(body: Body) {
    if ((body.requireSessionId === true || body.expectedSessionId !== undefined) &&
      (!target || !body.expectedSessionId || body.expectedSessionId !== sessionId || target.webContents.isLoadingMainFrame())) throw new Error(stalePage);
  }

  async function handle(route: string, body: Body, online: boolean) {
    checkSession(body);
    allowExternalNetwork = online;
    if (!online && target && !localOrigin) destroy();
    if (route === "/close") { destroy(); return { closed: true }; }
    if (route === "/open") {
      const url = previewUrl(string(body, "url", 16384));
      const width = viewport(body.width, 1024, 1920), height = viewport(body.height, 768, 1200);
      if (url.protocol === "https:" && !online) throw new Error("External browser previews are disabled in offline mode.");
      const frame = body.visualFrame === true;
      if (frame && !isVisualFrameUrl(url)) throw new Error("Invalid visual frame URL.");
      try {
        // Start a new renderer so requests from the previous page cannot inherit new local permissions.
        if (target) destroy();
        const win = await create(width, height, url, frame);
        win.setContentSize(width, height);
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
  let pendingRevocations = 0;
  let running = false;
  const queue = new Set<() => Promise<void>>();
  let closed = false;
  async function drain() {
    if (running) return;
    running = true;
    try {
      for (const next of queue) {
        queue.delete(next);
        await next();
      }
    } finally { running = false; }
  }
  const server = createServer({ requestTimeout: 35_000, headersTimeout: 5000 }, async (req, res) => {
    const reply = (status: number, result: unknown) => {
      if (res.writableEnded || res.destroyed) return;
      if (!req.complete) {
        res.setHeader("Connection", "close");
        res.once("finish", () => { if (!req.complete) req.destroy(); });
      }
      res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
      res.end(JSON.stringify(result));
    };
    const provided = Buffer.from(String(req.headers["x-cloudless-preview-token"] ?? ""));
    if (req.headers.origin || provided.length !== secret.length || !timingSafeEqual(provided, secret)) return reply(403, { error: "Forbidden." });
    if (req.method !== "POST") return reply(405, { error: "POST required." });
    if (req.headers["content-type"]?.split(";")[0] !== "application/json") return reply(415, { error: "Expected JSON." });
    const route = req.url ?? "";
    // Revocations read their revision from the body, with capacity independent of the operation queue.
    const revoke = route === "/close-if-external" || route === "/close-external";
    if (closed || (revoke ? pendingRevocations : pending) >= 8) return reply(409, { error: "Preview is busy." });
    if (revoke) pendingRevocations++;
    else pending++;
    const deadline = Date.now() + 25_000;
    let generation = offlineGeneration;
    let finished = false;
    let started = false;
    let body: Body = {};
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      queue.delete(run);
      abandonedOnClose.delete(onClosed);
      if (revoke) pendingRevocations--;
      else pending--;
    };
    const onClosed = () => {
      reply(409, { error: body.requireSessionId === true || body.expectedSessionId !== undefined ? stalePage : "Browser preview closed." });
      finish();
    };
    const expire = () => {
      reply(408, { error: "Preview operation timed out." });
      if (started) destroy();
      finish();
    };
    const timer = setTimeout(expire, 25_000);
    const run = async () => {
      if (finished || closed || res.destroyed || req.aborted) { finish(); return; }
      if (Date.now() >= deadline) return expire();
      abandonedOnClose.delete(onClosed);
      started = true;
      try {
        // Another request can advance the policy while this one waits for the renderer.
        if (stalePolicy(body)) return reply(409, { error: policyChanged });
        const online = !revisionIsOffline && body.allowExternalNetwork !== false &&
          (body.policyRevision !== undefined || generation === offlineGeneration);
        reply(200, await handle(route, body, online));
      } catch (error) {
        reply(400, { error: error instanceof Error ? error.message.slice(0, 1024) : "Preview failed." });
      } finally { finish(); }
    };
    if (!revoke) abandonedOnClose.add(onClosed);
    res.once("close", () => {
      if (res.writableFinished) return;
      if (started && !revoke) destroy();
      finish();
    });
    req.once("close", () => { if (!req.complete && !started) finish(); });
    const chunks: Buffer[] = [];
    let size = 0;
    try {
      for await (const chunk of req) {
        if (finished) return;
        size += chunk.length;
        if (size > 512 * 1024) { reply(413, { error: "Request too large." }); finish(); return; }
        chunks.push(chunk);
      }
      if (finished || req.aborted || res.destroyed) { finish(); return; }
      if (Date.now() >= deadline) return expire();
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (!parsed || Array.isArray(parsed) || typeof parsed !== "object") throw new Error("Expected a JSON object.");
      body = parsed;
      if (revoke) body.allowExternalNetwork = false;
      const revision = body.policyRevision;
      if (revision !== undefined && (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0)) {
        throw new Error("Invalid network policy revision.");
      }
      if (body.allowExternalNetwork !== undefined && typeof body.allowExternalNetwork !== "boolean") {
        throw new Error("Invalid network policy.");
      }
      if (stalePolicy(body)) {
        reply(409, { error: policyChanged });
        finish();
        return;
      }
      if (typeof revision === "number" && revision > latestPolicyRevision) {
        latestPolicyRevision = revision;
        revisionIsOffline = body.allowExternalNetwork === false;
      }
      if (body.allowExternalNetwork === false) {
        if (latestPolicyRevision >= 0) revisionIsOffline = true;
        abandonedOnClose.delete(onClosed);
        restrictNetwork();
        if (revoke) {
          reply(200, { closed: !target });
          finish();
          return;
        }
        abandonedOnClose.add(onClosed);
        generation = offlineGeneration;
      }
      checkSession(body);
      queue.add(run);
      void drain();
    } catch (error) {
      reply(400, { error: error instanceof Error ? error.message.slice(0, 1024) : "Invalid request body." });
      finish();
    }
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
