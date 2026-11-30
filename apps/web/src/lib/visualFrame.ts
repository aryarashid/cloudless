/**
 * Builds the page that runs inside a visual's sandboxed frame.
 *
 * The frame is given `sandbox="allow-scripts"` and nothing else, so its scripts run in an origin of
 * their own: they cannot read the app, its storage or its server. The page also carries a Content
 * Security Policy that turns away every network request, so a chart can never load, send or track
 * anything. Styles, scripts and inline images are all it may use.
 *
 * DOM-free: this only assembles text.
 */

/** Smallest and tallest a visual is allowed to be in the conversation, in pixels. */
export const FRAME_MIN_HEIGHT = 120;
export const FRAME_MAX_HEIGHT = 620;

/** Marks messages that belong to Cloudless, so anything else a page posts is ignored. */
export const FRAME_CHANNEL = "cloudless-visual";

export const FRAME_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  "img-src data:",
  // Stricter than the defaults: a visual never posts a form or re-points its links.
  "form-action 'none'",
  "base-uri 'none'",
].join("; ");

/** The colours and fonts a visual is offered, named the way the assistant is told to use them. */
export interface FrameTheme {
  dark: boolean;
  tokens: Record<FrameToken, string>;
}

export const FRAME_TOKENS = [
  "--bg",
  "--surface",
  "--fg",
  "--muted",
  "--border",
  "--accent",
  "--highlight",
  "--chart-1",
  "--chart-2",
  "--chart-3",
  "--chart-4",
  "--chart-5",
  "--chart-6",
  "--font-sans",
  "--font-mono",
] as const;

export type FrameToken = (typeof FRAME_TOKENS)[number];

const FONT_SANS =
  '"Inter Variable", Inter, ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", sans-serif';
const FONT_MONO =
  '"JetBrains Mono Variable", "JetBrains Mono", ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, monospace';

/** Used when the live values cannot be read. Kept in step with index.css. */
export const FALLBACK_THEMES: { light: FrameTheme; dark: FrameTheme } = {
  light: {
    dark: false,
    tokens: {
      "--bg": "#fffdf9",
      "--surface": "#f6f1e9",
      "--fg": "#1c1814",
      "--muted": "#6d655c",
      "--border": "rgb(42 34 24 / 17%)",
      "--accent": "#1d63c8",
      "--highlight": "#c97a2b",
      "--chart-1": "#1d63c8",
      "--chart-2": "#c97a2b",
      "--chart-3": "#178a7a",
      "--chart-4": "#8b4fb0",
      "--chart-5": "#cf5340",
      "--chart-6": "#6d7f2a",
      "--font-sans": FONT_SANS,
      "--font-mono": FONT_MONO,
    },
  },
  dark: {
    dark: true,
    tokens: {
      "--bg": "#131b2b",
      "--surface": "#1a2438",
      "--fg": "#f3efe7",
      "--muted": "#8f9bb3",
      "--border": "rgb(218 228 248 / 15%)",
      "--accent": "#69acff",
      "--highlight": "#edb25b",
      "--chart-1": "#69acff",
      "--chart-2": "#edb25b",
      "--chart-3": "#4fcdb9",
      "--chart-4": "#b995f2",
      "--chart-5": "#f58a75",
      "--chart-6": "#a9c56a",
      "--font-sans": FONT_SANS,
      "--font-mono": FONT_MONO,
    },
  },
};

/** A value is only ever a colour or a font list. Anything that could close the rule is dropped. */
const safeValue = (value: string): string => value.replace(/[;{}<>\\]/g, "").trim();

/** The `:root` rule that hands the theme to the page. Sent again whenever the theme changes. */
export function themeCss(theme: FrameTheme): string {
  const declarations = FRAME_TOKENS.map((token) => `${token}:${safeValue(theme.tokens[token])}`).join(";");
  return `:root{color-scheme:${theme.dark ? "dark" : "light"};${declarations}}`;
}

export interface FrameOptions {
  /** `svg` centres a bare drawing. `html` and `viz` are run as a page. */
  kind: "viz" | "html" | "svg";
  theme: FrameTheme;
  /**
   * `content` reports the page's height so the frame can fit it, up to a limit.
   * `fill` leaves the page to scroll inside a frame whose size is set from outside.
   */
  fit?: "content" | "fill";
  /** Shown in the tab strip of nothing, but read by assistive technology. */
  title?: string;
}

const BASE_CSS = `
*,*::before,*::after{box-sizing:border-box}
html{background:var(--bg);color:var(--fg);font-family:var(--font-sans);font-size:14px;line-height:1.5;-webkit-font-smoothing:antialiased;text-rendering:optimizeLegibility}
body{margin:0;padding:16px;background:var(--bg);color:var(--fg);overflow-wrap:anywhere}
svg{max-width:100%;height:auto}
svg text{font-family:var(--font-sans);fill:currentColor}
canvas,img,video{max-width:100%}
button,input,select,textarea{font:inherit;color:inherit}
table{border-collapse:collapse}
code,pre,kbd{font-family:var(--font-mono)}
a{color:var(--accent)}
::selection{background:color-mix(in srgb,var(--accent) 26%,transparent)}
*{scrollbar-width:thin;scrollbar-color:color-mix(in srgb,var(--fg) 22%,transparent) transparent}
`;

const SVG_CSS = `
body{display:flex;align-items:center;justify-content:center;min-height:100%}
body>svg{display:block;margin:auto}
`;

/**
 * The bridge between the page and Cloudless. It reports the page's height, applies a new theme
 * without reloading, and keeps links from carrying the frame away. Written as plain ES5 text so it
 * runs before anything the page brings.
 */
function bridgeScript(fit: "content" | "fill"): string {
  return `(function(){
var CHANNEL=${JSON.stringify(FRAME_CHANNEL)},MAX=${FRAME_MAX_HEIGHT},FIT=${JSON.stringify(fit)};
var root=document.documentElement,last=-1,queued=false;
function send(message){message.channel=CHANNEL;try{parent.postMessage(message,"*")}catch(e){}}
function measure(){
  queued=false;
  var body=document.body;if(!body)return;
  var style=getComputedStyle(body);
  var height=Math.ceil(Math.max(body.getBoundingClientRect().height,body.scrollHeight)+(parseFloat(style.marginTop)||0)+(parseFloat(style.marginBottom)||0));
  if(FIT==="content")root.style.overflowY=height>MAX?"auto":"hidden";
  if(height===last)return;
  last=height;send({type:"height",height:height});
}
function queue(){if(queued)return;queued=true;(window.requestAnimationFrame||setTimeout)(measure)}
function watch(){
  queue();
  if(typeof ResizeObserver==="function"){var observer=new ResizeObserver(queue);observer.observe(document.body);observer.observe(root)}
  else setInterval(queue,400);
}
if(document.body)watch();else document.addEventListener("DOMContentLoaded",watch);
window.addEventListener("load",queue);
window.addEventListener("message",function(event){
  if(event.source!==parent)return;
  var data=event.data;
  if(!data||data.channel!==CHANNEL||data.type!=="theme"||typeof data.css!=="string")return;
  var sheet=document.getElementById("cloudless-theme");
  if(sheet)sheet.textContent=data.css;
  root.classList.toggle("dark",!!data.dark);
  root.setAttribute("data-theme",data.dark?"dark":"light");
  try{window.dispatchEvent(new Event("cloudless:theme"))}catch(e){}
  queue();
});
document.addEventListener("click",function(event){
  var node=event.target;
  while(node&&node!==document){
    if(node.tagName==="A"&&node.getAttribute("href")&&node.getAttribute("href").charAt(0)!=="#"){event.preventDefault();return}
    node=node.parentNode;
  }
},true);
window.addEventListener("error",function(event){send({type:"error",message:String(event&&event.message||"")})});
send({type:"ready"});
})();`;
}

const escapeHtml = (text: string): string =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/**
 * Splits a page the assistant wrote into what belongs in the head and what belongs in the body, so
 * it can be set inside Cloudless's own document. A fragment, with no `<html>` of its own, is all body.
 */
export function splitDocument(code: string): { head: string; body: string; bodyAttributes: string } {
  let rest = code.replace(/^\uFEFF/, "").replace(/<!doctype[^>]*>/gi, "");
  let head = "";
  rest = rest.replace(/<head\b[^>]*>([\s\S]*?)<\/head\s*>/i, (_match, inner: string) => {
    head = inner;
    return "";
  });
  // A policy or base the page brings could only fight the frame's own, so both are left out.
  head = head
    .replace(/<meta\b[^>]*http-equiv\s*=\s*["']?content-security-policy[^>]*>/gi, "")
    .replace(/<base\b[^>]*>/gi, "");

  const body = /<body\b([^>]*)>([\s\S]*?)(?:<\/body\s*>|$)/i.exec(rest);
  if (body) return { head, body: body[2] ?? "", bodyAttributes: body[1] ?? "" };
  return { head, body: rest.replace(/<\/?html\b[^>]*>/gi, ""), bodyAttributes: "" };
}

/** The whole document for a frame's `srcdoc`. The policy comes first, before anything can load. */
export function buildFrameDocument(code: string, options: FrameOptions): string {
  const fit = options.fit ?? "content";
  const { head, body, bodyAttributes } = splitDocument(code);
  const svg = options.kind === "svg";
  const title = escapeHtml(options.title?.trim() || "Visual");

  return [
    "<!doctype html>",
    `<html lang="en" class="${options.theme.dark ? "dark" : ""}" data-theme="${options.theme.dark ? "dark" : "light"}">`,
    "<head>",
    `<meta http-equiv="Content-Security-Policy" content="${FRAME_CSP}">`,
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    // Links open nowhere: the sandbox allows no popups, and the frame itself stays put.
    '<base target="_blank">',
    `<title>${title}</title>`,
    `<style id="cloudless-theme">${themeCss(options.theme)}</style>`,
    `<style>${BASE_CSS}${svg ? SVG_CSS : ""}${fit === "fill" ? "html,body{min-height:100%}html{height:100%}" : ""}</style>`,
    `<script>${bridgeScript(fit)}</script>`,
    head,
    options.kind === "viz"
      ? "<style id=\"cloudless-dark-guard\">html.dark,html.dark body{background:var(--bg)!important;color:var(--fg)}</style>"
      : "",
    "</head>",
    `<body${bodyAttributes}>`,
    body,
    "</body>",
    "</html>",
  ].join("\n");
}

export type FrameMessage =
  | { type: "ready" }
  | { type: "height"; height: number }
  | { type: "error"; message: string };

/** Reads a message from a frame, or returns null for anything that is not ours. */
export function readFrameMessage(data: unknown): FrameMessage | null {
  if (!data || typeof data !== "object") return null;
  const record = data as Record<string, unknown>;
  if (record.channel !== FRAME_CHANNEL) return null;
  if (record.type === "ready") return { type: "ready" };
  if (record.type === "height" && typeof record.height === "number" && Number.isFinite(record.height)) {
    return { type: "height", height: record.height };
  }
  if (record.type === "error") return { type: "error", message: String(record.message ?? "") };
  return null;
}

/** Keeps a reported height inside the limits a visual may take up in the conversation. */
export function clampFrameHeight(height: number): number {
  if (!Number.isFinite(height)) return FRAME_MIN_HEIGHT;
  return Math.min(FRAME_MAX_HEIGHT, Math.max(FRAME_MIN_HEIGHT, Math.ceil(height)));
}

/**
 * A copy of a visual that stands on its own as a saved file. It carries both themes, so it follows
 * the system setting wherever it is opened, and has no bridge to Cloudless.
 */
export function buildStandaloneDocument(code: string, options: { kind: FrameOptions["kind"]; title?: string }): string {
  const { head, body, bodyAttributes } = splitDocument(code);
  const title = escapeHtml(options.title?.trim() || "Visual");
  const dark = themeCss(FALLBACK_THEMES.dark);
  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${title}</title>`,
    `<style>${themeCss(FALLBACK_THEMES.light)}@media (prefers-color-scheme: dark){${dark}}</style>`,
    `<style>${BASE_CSS}${options.kind === "svg" ? SVG_CSS : ""}body{max-width:60rem;margin:0 auto;padding:24px}</style>`,
    head,
    options.kind === "viz"
      ? "<style id=\"cloudless-dark-guard\">html.dark,html.dark body{background:var(--bg)!important;color:var(--fg)}</style>"
      : "",
    "</head>",
    `<body${bodyAttributes}>`,
    body,
    "</body>",
    "</html>",
    "",
  ].join("\n");
}

/** An SVG ready to save as a file: namespaced, and with the theme colours it refers to written in. */
export function standaloneSvg(code: string, theme: FrameTheme = FALLBACK_THEMES.light): string {
  let svg = code.trim();
  if (!/<svg\b[^>]*\sxmlns\s*=/i.test(svg)) svg = svg.replace(/<svg\b/i, '<svg xmlns="http://www.w3.org/2000/svg"');
  if (svg.includes("var(--")) svg = svg.replace(/(<svg\b[^>]*>)/i, `$1<style>${themeCss(theme)}</style>`);
  return `${svg}\n`;
}
