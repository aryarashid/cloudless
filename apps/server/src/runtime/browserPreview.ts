import { randomBytes } from "node:crypto";
import { mkdir, open, readdir, stat, unlink } from "node:fs/promises";
import { BlockList, isIP } from "node:net";
import path from "node:path";
import type { BrowserPreviewSnapshot } from "@cloudless/shared";
import type { IImageRuntime } from "../engineTypes.js";

const privateNetworks = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) privateNetworks.addSubnet(address, prefix, "ipv4");
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");
for (const [address, prefix] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]] as const) {
  privateNetworks.addSubnet(address, prefix, "ipv6");
}

export function publicAddress(address: string): boolean {
  if (isIP(address) === 4) return !privateNetworks.check(address, "ipv4");
  return isIP(address) === 6 && globalV6.check(address, "ipv6") && !privateNetworks.check(address, "ipv6");
}

function loopback(url: URL): boolean {
  return url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname) && !url.username && !url.password;
}

// Shared with Electron, which also checks DNS results and each navigation and redirect.
export function previewUrl(value: string): URL {
  const url = new URL(value);
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  const publicHost = isIP(host) ? publicAddress(host) :
    host.includes(".") && !/(^|\.)(localhost|local|internal|localdomain|home\.arpa|test|invalid|example|onion|alt)$/i.test(host);
  if (!loopback(url) && !(url.protocol === "https:" && !url.username && !url.password && publicHost)) {
    throw new Error("Preview requires loopback HTTP or public HTTPS without credentials.");
  }
  return url;
}

export function viewport(value: unknown, fallback: number, max: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value)) throw new Error("Expected a numeric viewport size.");
  return Math.max(320, Math.min(max, Math.round(value)));
}

const pendingWrites = new Map<string, Promise<string>>();
export async function savePanelScreenshot(dir: string, kind: "preview" | "device", png: Buffer): Promise<string> {
  if (png.length > 48 * 1024 * 1024 || !png.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) {
    throw new Error("Invalid PNG capture.");
  }
  const key = path.join(path.resolve(dir), kind);
  const previous = pendingWrites.get(key);
  const write = (async () => {
    await previous?.catch(() => {});
    await mkdir(dir, { recursive: true });
    const id = kind + "_" + randomBytes(16).toString("hex");
    const match = new RegExp("^" + kind + "_[a-f0-9]+\\.png$");
    const files = (await readdir(dir, { withFileTypes: true })).filter(e => e.isFile() && match.test(e.name));
    const dated = (await Promise.all(files.map(async e => {
      try {
        return { name: e.name, time: (await stat(path.join(dir, e.name), { bigint: true })).mtimeNs };
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "EPERM" || code === "EACCES" || code === "EBUSY") return null;
        throw error;
      }
    }))).filter((entry): entry is { name: string; time: bigint } => entry !== null);
    dated.sort((a, b) => a.time === b.time ? b.name.localeCompare(a.name) : a.time > b.time ? -1 : 1);
    const filename = path.join(dir, id + ".png");
    // Captures are told apart by time, and a file system may stamp several writes with the same
    // time. Each capture is stamped at least a millisecond after the newest one already here.
    const stamp = new Date(Math.max(Date.now(), Math.ceil(Number(dated[0]?.time ?? 0n) / 1e6) + 1));
    const file = await open(filename, "wx", 0o600);
    try {
      try {
        await file.writeFile(png);
        await file.utimes(stamp, stamp).catch(() => {});
      } finally { await file.close(); }
    } catch (error) {
      await unlink(filename).catch(() => {});
      throw error;
    }
    await Promise.allSettled(dated.slice(23).map(e => unlink(path.join(dir, e.name))));
    return "/api/images/" + id;
  })();
  pendingWrites.set(key, write);
  try { return await write; } finally { if (pendingWrites.get(key) === write) pendingWrites.delete(key); }
}

interface PreviewOptions {
  imagesDir: string;
  serverOriginFn: () => string;
  bridgeUrl?: string;
  bridgeToken?: string;
  imageRuntime?: IImageRuntime;
}

type NetworkOptions = { allowExternalNetwork?: boolean; policyRevision?: number; signal?: AbortSignal };
type BridgeRequest = Record<string, unknown> & { signal?: AbortSignal };
type ActionOptions = NetworkOptions & { expectedSessionId?: string; requireSessionId?: boolean };
type OpenOptions = NetworkOptions & { url?: string; html?: string; width?: number; height?: number; userInitiated?: boolean };
const framePath = /^\/visual-frame\/[a-f0-9]{32}$/;
export const stalePage = "The browser preview changed since the last snapshot. Take a fresh snapshot first.";
export function isVisualFrameUrl(url: URL) {
  return loopback(url) && framePath.test(url.pathname) && !url.search;
}
type WireSnapshot = BrowserPreviewSnapshot & { screenshotBase64?: string };

function inspectStatic(html: string, width: number, height: number, images?: IImageRuntime): BrowserPreviewSnapshot {
  const clean = (value: string) => value.replace(/<[^<>]+>/g, " ").replace(/&nbsp;/gi, " ")
    .replace(/&lt;/gi, "<").replace(/&gt;/gi, ">").replace(/&quot;/gi, '"').replace(/&amp;/gi, "&").replace(/\s+/g, " ").trim();
  const source = html.replace(/<!--[\s\S]*?(?:-->|$)|<(script|style|template)\b[^<>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, "");
  const title = clean(/<title\b[^<>]*>([\s\S]*?)(?:<\/title>|$)/i.exec(source)?.[1] ?? "").slice(0, 1024);
  const body = source.replace(/<head\b[^<>]*>[\s\S]*?(?:<\/head>|$)/gi, "");
  let brokenImages = 0;
  for (const image of body.matchAll(/<img\b[^<>]*>/gi)) {
    const src = /\bsrc\s*=\s*["']([^"']+)["']/i.exec(image[0])?.[1];
    const local = src?.match(/^\/api\/images\/([\w-]+)$/)?.[1];
    if (!src || (local ? !images?.getImagePath(local) : !src.startsWith("data:"))) brokenImages++;
  }
  return { sessionId: randomBytes(16).toString("hex"), url: "about:srcdoc", title, width, height,
    consoleErrors: [], pageErrors: [], failedRequests: [], brokenImages, overflowX: false,
    interactiveElements: [], textPreview: clean(body).slice(0, 4000), mode: "static-fallback" };
}

function requestSignal(caller?: AbortSignal) {
  caller?.throwIfAborted();
  const timeout = AbortSignal.timeout(30_000);
  return caller ? AbortSignal.any([caller, timeout]) : timeout;
}

export class BrowserPreviewService {
  private readonly bridgeUrl: URL | undefined;
  private readonly token: string | undefined;
  private readonly authorizedLoopbackOrigins = new Set<string>();
  private offlineGeneration = 0;
  private staticPage?: BrowserPreviewSnapshot;

  constructor(private readonly options: PreviewOptions) {
    const address = options.bridgeUrl ?? process.env.CLOUDLESS_PREVIEW_BRIDGE_URL;
    this.token = options.bridgeToken ?? process.env.CLOUDLESS_PREVIEW_BRIDGE_TOKEN;
    if (address) {
      this.bridgeUrl = new URL(address);
      if (!loopback(this.bridgeUrl) || !this.token) throw new Error("Preview bridge requires an authenticated loopback address.");
    }
  }

  isChromiumAvailable(): boolean { return Boolean(this.bridgeUrl); }

  private async request<T>(route: string, { signal: caller, ...body }: BridgeRequest = {}): Promise<T> {
    const signal = requestSignal(caller);
    if (!this.bridgeUrl) {
      if ((body.requireSessionId === true || body.expectedSessionId !== undefined) &&
        (!body.expectedSessionId || body.expectedSessionId !== this.staticPage?.sessionId)) {
        throw new Error(stalePage);
      }
      throw new Error("Interactive preview requires the Cloudless desktop browser.");
    }
    const res = await fetch(new URL(route, this.bridgeUrl), { method: "POST", redirect: "error",
      headers: { "Content-Type": "application/json", "X-Cloudless-Preview-Token": this.token! },
      body: JSON.stringify(body), signal });
    const result = await res.json();
    if (!res.ok) throw new Error(result?.error || "Preview bridge request failed.");
    return result as T;
  }

  private async capture(route: string, data?: BridgeRequest): Promise<BrowserPreviewSnapshot> {
    const { screenshotBase64, ...snapshot } = await this.request<WireSnapshot>(route, data);
    if (screenshotBase64) snapshot.screenshotUrl = await savePanelScreenshot(this.options.imagesDir, "preview", Buffer.from(screenshotBase64, "base64"));
    return snapshot;
  }

  async open({ url, html, width, height, userInitiated, allowExternalNetwork, policyRevision, signal }: OpenOptions): Promise<BrowserPreviewSnapshot> {
    signal?.throwIfAborted();
    if (allowExternalNetwork === false) {
      await this.closeIfExternal({ policyRevision, signal });
      signal?.throwIfAborted();
    }
    const generation = this.offlineGeneration;
    width = viewport(width, 1024, 1920);
    height = viewport(height, 768, 1200);
    if ((url === undefined) === (html === undefined)) throw new Error("Supply one of url or html.");
    if (html !== undefined) {
      if (typeof html !== "string" || !html.trim() || Buffer.byteLength(html) > 2 * 1024 * 1024) throw new Error("Expected HTML up to 2 MiB.");
      if (!this.bridgeUrl) {
        this.staticPage = inspectStatic(html, width, height, this.options.imageRuntime);
        return this.snapshot();
      }
      const origin = new URL(this.options.serverOriginFn());
      if (!loopback(origin)) throw new Error("Visual frames require a local Cloudless server.");
      const token = process.env.CLOUDLESS_API_TOKEN;
      const res = await fetch(new URL("/api/visual-frame", origin), { method: "POST", redirect: "error",
        headers: { "Content-Type": "application/json", ...(token ? { "X-Cloudless-Token": token } : {}) },
        body: JSON.stringify({ html }), signal: requestSignal(signal) });
      if (!res.ok) throw new Error("Visual frame registration failed (HTTP " + res.status + ").");
      const frame = await res.json() as { url: string };
      if (!framePath.test(frame.url)) throw new Error("Invalid visual frame URL.");
      url = new URL(frame.url, origin).href;
    }
    if (url && framePath.test(url)) {
      const origin = new URL(this.options.serverOriginFn());
      if (!loopback(origin)) throw new Error("Visual frames require a local Cloudless server.");
      url = new URL(url, origin).href;
    }
    if (policyRevision === undefined && generation !== this.offlineGeneration) allowExternalNetwork = false;
    const destination = previewUrl(url!);
    let visualFrame = false;
    if (loopback(destination)) {
      const server = new URL(this.options.serverOriginFn());
      // localhost and 127.0.0.1 can reach the same server. Never grant its port as a dev origin.
      if (loopback(server) && server.port === destination.port) {
        visualFrame = destination.origin === server.origin && isVisualFrameUrl(destination);
        if (!visualFrame) throw new Error("Only visual frames can be opened on the Cloudless server.");
      } else if (userInitiated !== true && !this.authorizedLoopbackOrigins.has(destination.origin)) {
        throw new Error("Open that local dev server in the Browser tab first to authorize it for the assistant.");
      }
    } else if (allowExternalNetwork === false) {
      throw new Error("External browser previews are disabled in offline mode.");
    }
    const snapshot = await this.capture("/open", { url: destination.href, width, height, visualFrame, allowExternalNetwork, policyRevision, signal });
    if (userInitiated === true && loopback(destination) && !visualFrame) this.authorizedLoopbackOrigins.add(destination.origin);
    return snapshot;
  }

  async snapshot(options: NetworkOptions = {}): Promise<BrowserPreviewSnapshot> {
    options.signal?.throwIfAborted();
    if (this.bridgeUrl) return this.capture("/snapshot", { includeScreenshot: true, ...options });
    if (!this.staticPage) throw new Error("Open an HTML preview first.");
    return structuredClone(this.staticPage);
  }
  click(selector: string, options: ActionOptions = {}) { return this.capture("/click", { selector, ...options }); }
  type(selector: string, text: string, clear = true, options: ActionOptions = {}) { return this.capture("/type", { selector, text, clear, ...options }); }
  evaluate(expression: string, options: ActionOptions = {}) { return this.request<{ value: unknown }>("/evaluate", { expression, ...options }); }
  async resize(width: number, height: number, options: ActionOptions = {}) {
    options.signal?.throwIfAborted();
    width = viewport(width, 1024, 1920);
    height = viewport(height, 768, 1200);
    if (this.bridgeUrl) return this.capture("/resize", { width, height, ...options });
    if (this.staticPage && options.expectedSessionId !== undefined && options.expectedSessionId !== this.staticPage.sessionId) {
      throw new Error("The browser preview changed since the last snapshot. Take a fresh snapshot first.");
    }
    if (this.staticPage) Object.assign(this.staticPage, { width, height });
    return this.snapshot();
  }
  reload(options: NetworkOptions = {}) { return this.bridgeUrl ? this.capture("/reload", options) : this.snapshot(options); }
  async closeIfExternal(options: Pick<NetworkOptions, "signal" | "policyRevision"> = {}) {
    options.signal?.throwIfAborted();
    // Versioned revocations are ordered by the bridge. This counter covers legacy calls only.
    if (options.policyRevision === undefined) this.offlineGeneration++;
    if (this.bridgeUrl) await this.request("/close-if-external", { ...options, allowExternalNetwork: false });
  }
  async close() {
    if (this.bridgeUrl) await this.request("/close");
    this.staticPage = undefined;
  }
}
