import type { ChatMessage } from "@cloudless/shared";
import { isChartJsonBlock } from "./chartSpec";

/**
 * Artifacts: the code and visuals a conversation has produced, read straight from its messages.
 * Nothing is stored. The same messages always give the same artifacts, so the Workbench can be
 * rebuilt at any time, and a file the assistant rewrites in a later turn becomes a new version of
 * the same artifact instead of a second file.
 *
 * This module never touches the DOM, so it runs anywhere and is easy to test.
 */

// ─────────────────────────────────── Fences ───────────────────────────────────

export interface FencedBlock {
  /** The first word of the info line, lower-cased. Empty when the fence names no language. */
  language: string;
  /** A file name given on the info line or in a leading comment. */
  filename: string | null;
  /** A title given on the info line, for example `title="Energy mix"`. */
  title: string | null;
  code: string;
  /** False while the closing fence has not arrived, which happens mid-stream. */
  closed: boolean;
  /** Where the opening fence starts in the source text. */
  start: number;
}

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})[ \t]*([^\n]*)$/;
const FILE_NAME = /^(?:[\w@.-]+\/)*[\w@.-]*\.[A-Za-z][A-Za-z0-9]{0,9}$|^(?:Dockerfile|Makefile|Procfile)$/;

const EXTENSION_LANGUAGE: Record<string, string> = {
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  jsx: "jsx",
  ts: "typescript",
  tsx: "tsx",
  py: "python",
  rb: "ruby",
  rs: "rust",
  go: "go",
  java: "java",
  kt: "kotlin",
  swift: "swift",
  c: "c",
  h: "c",
  cpp: "cpp",
  hpp: "cpp",
  cs: "csharp",
  php: "php",
  html: "html",
  htm: "html",
  css: "css",
  scss: "scss",
  json: "json",
  yml: "yaml",
  yaml: "yaml",
  toml: "toml",
  md: "markdown",
  sql: "sql",
  sh: "bash",
  bash: "bash",
  zsh: "bash",
  svg: "svg",
  xml: "xml",
  vue: "vue",
  svelte: "svelte",
  lua: "lua",
  dart: "dart",
  r: "r",
};

const LANGUAGE_EXTENSION: Record<string, string> = {
  javascript: "js",
  js: "js",
  jsx: "jsx",
  typescript: "ts",
  ts: "ts",
  tsx: "tsx",
  python: "py",
  py: "py",
  ruby: "rb",
  rb: "rb",
  rust: "rs",
  rs: "rs",
  go: "go",
  java: "java",
  kotlin: "kt",
  kt: "kt",
  swift: "swift",
  c: "c",
  cpp: "cpp",
  "c++": "cpp",
  csharp: "cs",
  cs: "cs",
  php: "php",
  html: "html",
  css: "css",
  scss: "scss",
  json: "json",
  yaml: "yml",
  yml: "yml",
  toml: "toml",
  markdown: "md",
  md: "md",
  sql: "sql",
  bash: "sh",
  sh: "sh",
  zsh: "sh",
  shell: "sh",
  svg: "svg",
  xml: "xml",
  vue: "vue",
  svelte: "svelte",
  lua: "lua",
  dart: "dart",
  r: "r",
  "cloudless-viz": "html",
};

function extensionOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot === -1 ? "" : name.slice(dot + 1).toLowerCase();
}

/** Reads `tsx App.tsx`, `python title="Rename photos"`, `App.tsx` and similar info lines. */
export function readFenceInfo(info: string): Pick<FencedBlock, "language" | "filename" | "title"> {
  const text = info.trim();
  let title: string | null = null;
  let filename: string | null = null;

  const rest = text.replace(
    /\b(title|filename|file|name)\s*=\s*(?:"([^"]*)"|'([^']*)'|(\S+))/gi,
    (_match, key: string, double?: string, single?: string, bare?: string) => {
      const value = (double ?? single ?? bare ?? "").trim();
      if (!value) return "";
      if (key.toLowerCase() === "title") title = value;
      else filename = value;
      return "";
    },
  );

  const words = rest.split(/\s+/).filter(Boolean);
  let language = (words.shift() ?? "").toLowerCase();
  // A fence that names only a file: ```App.tsx
  if (language && !filename && FILE_NAME.test(language) && language.includes(".")) {
    const original = rest.split(/\s+/).find(Boolean) ?? language;
    if (EXTENSION_LANGUAGE[extensionOf(original)]) {
      filename = original;
      language = EXTENSION_LANGUAGE[extensionOf(original)] ?? "";
    }
  }
  if (!filename) {
    const named = words.find((word) => FILE_NAME.test(word.replace(/^[([{]|[)\]}:,]$/g, "")));
    if (named) filename = named.replace(/^[([{]|[)\]}:,]$/g, "");
  }
  return { language, filename, title };
}

/** A first line such as `// src/App.tsx`, `# rename_photos.py` or `<!-- index.html -->`. */
function filenameFromComment(code: string): string | null {
  const first = code.split("\n", 1)[0]?.trim() ?? "";
  const match =
    /^(?:\/\/|#|--|;)\s*(?:file(?:name)?:\s*)?(\S+)\s*$/i.exec(first) ??
    /^\/\*\s*(?:file(?:name)?:\s*)?(\S+)\s*\*\/$/i.exec(first) ??
    /^<!--\s*(?:file(?:name)?:\s*)?(\S+)\s*-->$/i.exec(first);
  const name = match?.[1];
  return name && FILE_NAME.test(name) && name.includes(".") ? name : null;
}

/** Every fenced block in a Markdown text, in order, including one that is still being written. */
export function parseFences(markdown: string): FencedBlock[] {
  const blocks: FencedBlock[] = [];
  let offset = 0;
  let open: { marker: string; info: string; start: number; lines: string[] } | null = null;

  for (const line of markdown.split("\n")) {
    const lineStart = offset;
    offset += line.length + 1;
    const text = line.endsWith("\r") ? line.slice(0, -1) : line;

    if (open) {
      const closing = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(text)?.[1];
      if (closing && closing[0] === open.marker[0] && closing.length >= open.marker.length) {
        const code = open.lines.join("\n");
        const info = readFenceInfo(open.info);
        blocks.push({
          ...info,
          filename: info.filename ?? filenameFromComment(code),
          code,
          closed: true,
          start: open.start,
        });
        open = null;
      } else {
        open.lines.push(text);
      }
      continue;
    }

    const match = FENCE_OPEN.exec(text);
    // A backtick fence cannot carry backticks in its info line. That would be inline code.
    if (match?.[1] && !(match[1].startsWith("`") && match[2]?.includes("`"))) {
      open = { marker: match[1], info: match[2] ?? "", start: lineStart, lines: [] };
    }
  }

  if (open) {
    const code = open.lines.join("\n");
    const info = readFenceInfo(open.info);
    blocks.push({
      ...info,
      filename: info.filename ?? filenameFromComment(code),
      code,
      closed: false,
      start: open.start,
    });
  }
  return blocks;
}

// ─────────────────────────────────── Kinds ───────────────────────────────────

/** `viz`, `html` and `svg` can be shown as a picture. Everything else is plain code. */
export type ArtifactKind = "viz" | "html" | "svg" | "code";

/** Blocks that hold writing, output or a chart description. None of them is a file to work on. */
const PLAIN_LANGUAGES = new Set([
  "",
  "text",
  "txt",
  "plain",
  "plaintext",
  "md",
  "markdown",
  "output",
  "console",
  "log",
  "terminal",
  "chart",
  "cloudless-chart",
  "cloudless_chart",
  "cloudlesschart",
]);
const PROSE_LANGUAGES = new Set(["text", "txt", "plain", "plaintext", "md", "markdown"]);
const CODE_MARKS = /[{};=<>|`\\]|[+\-]{3,}|[\u2500-\u257f]|^\s*(?:[$#>]|\d+\s*[|:]|(?:import|from|def|class|function|const|let|var|return|if|for|while)\b)/;
const WORD = /^["'(\u2018\u201c]?[A-Za-z\u00c0-\u024f][A-Za-z\u00c0-\u024f'\u2019-]*["')\u2019\u201d]?[,.;:!?]?$/;
const SENTENCE_END = /[.!?:,;]["')\u2019\u201d]?$/;

/** A line of writing: several plain words in a row, or a few that end the way a sentence does. */
function readsAsSentence(line: string): boolean {
  if (CODE_MARKS.test(line)) return false;
  const tokens = line.trim().split(/\s+/);
  const words = tokens.filter((token) => WORD.test(token)).length;
  if (words < 3 || words / tokens.length < 0.7) return false;
  return words >= 5 || SENTENCE_END.test(line.trim());
}

/** Whether a block is never a Workbench file: writing, terminal output, or a chart description. */
export const isPlainLanguage = (language: string): boolean => PLAIN_LANGUAGES.has(language.toLowerCase());

/**
 * Whether a block holds writing, so its lines should wrap. A block labelled as text or Markdown
 * always does. One with no label does when most of what it holds reads as sentences. Length is
 * what counts, so a short greeting or a signature does not outweigh the paragraphs between them.
 */
export function isProseBlock(language: string, code: string): boolean {
  const key = language.toLowerCase();
  if (PROSE_LANGUAGES.has(key)) return true;
  if (key !== "") return false;
  const lines = code.split("\n").map((line) => line.trim()).filter((line) => line.length > 0);
  let total = 0;
  let prose = 0;
  for (const line of lines) {
    total += line.length;
    if (readsAsSentence(line)) prose += line.length;
  }
  return total > 0 && prose / total >= 0.6;
}
const VISUAL_WORDS =
  /\b(chart|graph|plot|diagram|visuali[sz]|timeline|infographic|dashboard|gauge|heatmap|histogram|sparkline|treemap|sankey)/i;

export function blockKind(language: string, code: string): ArtifactKind {
  const key = language.toLowerCase();
  if (key === "cloudless-viz" || key === "viz") return "viz";
  if (key === "svg") return "svg";
  if (key === "html" || key === "htm") return "html";
  // A bare SVG pasted as XML is still a picture.
  if (key === "xml" && /^\s*(?:<\?xml[^>]*>\s*)?<svg[\s>]/i.test(code)) return "svg";
  return "code";
}

/**
 * Whether a block should be drawn live in the conversation. Visual blocks and SVG always are. An
 * HTML block is when it draws something: it holds an SVG or a canvas, or it is styled or scripted
 * and talks about a chart. A plain page or an app stays as code, with its preview in the Workbench.
 */
export function isInlineVisual(language: string, code: string): boolean {
  const kind = blockKind(language, code);
  if (kind === "viz" || kind === "svg") return code.trim().length > 0;
  if (kind !== "html") return false;
  if (/<(svg|canvas)[\s>]/i.test(code)) return true;
  return /<(script|style)[\s>]/i.test(code) && VISUAL_WORDS.test(code);
}

function decodeEntities(text: string): string {
  return text
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, " ");
}

/** The name a visual gives itself: its `<title>`, a title comment, or its first heading. */
export function visualTitle(code: string): string | null {
  const candidates = [
    /<!--\s*title:\s*([^>]*?)\s*-->/i,
    /<title[^>]*>([\s\S]*?)<\/title>/i,
    /<h[1-3][^>]*>([\s\S]*?)<\/h[1-3]>/i,
    /<svg[^>]*\saria-label\s*=\s*["']([^"']+)["']/i,
    /<figcaption[^>]*>([\s\S]*?)<\/figcaption>/i,
  ];
  for (const pattern of candidates) {
    const raw = pattern.exec(code)?.[1];
    if (!raw) continue;
    const text = decodeEntities(raw.replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();
    if (text && text.length <= 90) return text;
  }
  return null;
}

// ────────────────────────────────── Artifacts ──────────────────────────────────

export interface ArtifactVersion {
  /** The message this version was written in. */
  messageId: string;
  code: string;
  createdAt: number;
}

export interface Artifact {
  /** Stable for the life of the conversation, so a selection survives new turns. */
  id: string;
  kind: ArtifactKind;
  language: string;
  /** A real file name when one was given, otherwise a sensible one made up for it. */
  filename: string;
  /** True when the assistant named the file, so it can be trusted as a path in a folder. */
  named: boolean;
  /** What to call it in a list: the file name, or a visual's own title. */
  title: string;
  /** Oldest first. The last entry is the current version. */
  versions: ArtifactVersion[];
}

/** A block shorter than this is a snippet in passing, not something to keep working on. */
export const MIN_ARTIFACT_LINES = 6;
/** An artifact at least this long, or any page, opens the Workbench when its reply finishes. */
export const SUBSTANTIAL_LINES = 14;
/** Two unnamed blocks this alike, in the same language, are taken to be the same file. */
const SAME_FILE_SIMILARITY = 0.34;

export const lineCount = (code: string): number => (code ? code.split("\n").length : 0);
export const latestCode = (artifact: Artifact): string => artifact.versions.at(-1)?.code ?? "";
export const previousCode = (artifact: Artifact): string | null =>
  artifact.versions.length > 1 ? (artifact.versions.at(-2)?.code ?? null) : null;
export const isPreviewable = (artifact: Artifact): boolean => artifact.kind !== "code";
export const isRevised = (artifact: Artifact): boolean => artifact.versions.length > 1;

function isMeaningful(block: FencedBlock): boolean {
  if (!block.closed || !block.code.trim()) return false;
  const kind = blockKind(block.language, block.code);
  if (kind !== "code") return true;
  if (isPlainLanguage(block.language) || isChartJsonBlock(block.language, block.code)) return false;
  return lineCount(block.code.trimEnd()) >= MIN_ARTIFACT_LINES;
}

/** The share of distinct non-blank lines two texts have in common, from 0 to 1. */
export function lineSimilarity(a: string, b: string): number {
  const lines = (text: string) =>
    new Set(
      text
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.length > 2),
    );
  const left = lines(a);
  const right = lines(b);
  if (left.size === 0 || right.size === 0) return 0;
  let shared = 0;
  for (const line of left) if (right.has(line)) shared += 1;
  return shared / Math.min(left.size, right.size);
}

function defaultStem(kind: ArtifactKind, language: string): string {
  if (kind === "viz") return "visual";
  if (kind === "svg") return "image";
  if (kind === "html") return "index";
  if (language === "css" || language === "scss") return "styles";
  if (language === "json") return "data";
  if (language === "sql") return "query";
  if (LANGUAGE_EXTENSION[language] === "sh") return "script";
  return language === "python" || language === "py" ? "script" : "snippet";
}

function slug(text: string): string {
  return text
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
}

/**
 * Reads the conversation's artifacts from its messages.
 *
 * Blocks with a file name are grouped by that name. Unnamed blocks are grouped with an earlier
 * unnamed block in the same language when most of their lines match, which is what a rewrite
 * looks like. Either way the later block becomes the next version.
 */
export function extractArtifacts(messages: readonly ChatMessage[]): Artifact[] {
  const artifacts: Artifact[] = [];
  const byName = new Map<string, Artifact>();

  const uniqueName = (stem: string, extension: string): string => {
    let name = `${stem}.${extension}`;
    for (let index = 2; byName.has(name.toLowerCase()); index += 1) name = `${stem}-${index}.${extension}`;
    return name;
  };
  /** `js` and `javascript` are one language when deciding whether two blocks are the same file. */
  const dialect = (language: string): string => LANGUAGE_EXTENSION[language] ?? language;

  for (const message of messages) {
    if (message.role !== "assistant") continue;
    if (!message.content.includes("```") && !message.content.includes("~~~")) continue;
    // One message never adds two versions of the same artifact.
    const touched = new Set<Artifact>();

    for (const block of parseFences(message.content)) {
      if (!isMeaningful(block)) continue;
      const code = block.code.replace(/\s+$/, "");
      const kind = blockKind(block.language, code);
      const version: ArtifactVersion = { messageId: message.id, code, createdAt: message.createdAt };

      let target = block.filename ? byName.get(block.filename.toLowerCase()) : undefined;
      if (target && touched.has(target)) target = undefined;
      if (!target) {
        // A rewrite often drops the file name, or gains one. The text itself says it is the same file.
        let best = SAME_FILE_SIMILARITY;
        for (const candidate of artifacts) {
          if (candidate.kind !== kind || touched.has(candidate)) continue;
          if (dialect(candidate.language) !== dialect(block.language)) continue;
          if (block.filename && candidate.named) continue;
          const score = lineSimilarity(latestCode(candidate), code);
          if (score >= best) {
            best = score;
            target = candidate;
          }
        }
      }

      if (target) {
        touched.add(target);
        if (latestCode(target) !== code) target.versions.push(version);
        if (block.filename && !target.named && !byName.has(block.filename.toLowerCase())) {
          // The file has a real name now. Its id stays, so a selection keeps pointing at it.
          byName.delete(target.filename.toLowerCase());
          if (target.title === target.filename) target.title = block.filename;
          target.filename = block.filename;
          target.named = true;
          byName.set(block.filename.toLowerCase(), target);
        }
        if (kind !== "code") target.title = block.title ?? visualTitle(code) ?? target.title;
        continue;
      }

      const title = block.title ?? (kind === "code" ? null : visualTitle(code));
      const named = Boolean(block.filename) && !byName.has((block.filename ?? "").toLowerCase());
      let filename = named ? (block.filename as string) : "";
      if (!filename) {
        const extension =
          LANGUAGE_EXTENSION[block.language] ?? (kind === "code" ? "txt" : kind === "svg" ? "svg" : "html");
        const stem = (kind !== "code" && title ? slug(title) : "") || defaultStem(kind, block.language);
        filename = uniqueName(stem, extension);
      }

      const artifact: Artifact = {
        id: `${kind}:${filename.toLowerCase()}`,
        kind,
        language: block.language === "cloudless-viz" || block.language === "viz" ? "html" : block.language,
        filename,
        named,
        title: title ?? filename,
        versions: [version],
      };
      artifacts.push(artifact);
      touched.add(artifact);
      byName.set(filename.toLowerCase(), artifact);
    }
  }
  return artifacts;
}

/** The artifact a given code block belongs to, matched by its exact text. */
export function findArtifactByCode(artifacts: readonly Artifact[], code: string): Artifact | undefined {
  const wanted = code.replace(/\s+$/, "");
  return (
    artifacts.findLast((artifact) => latestCode(artifact) === wanted) ??
    artifacts.findLast((artifact) => artifact.versions.some((version) => version.code === wanted))
  );
}

/** Artifacts first written or revised in this message. */
export function artifactsFromMessage(artifacts: readonly Artifact[], messageId: string): Artifact[] {
  return artifacts.filter((artifact) => artifact.versions.at(-1)?.messageId === messageId);
}

/**
 * Whether finishing this artifact is worth opening the Workbench for. A page or an app is, and so
 * is a real file's worth of code. A chart already drawn in the conversation is not.
 */
export function isSubstantial(artifact: Artifact): boolean {
  const code = latestCode(artifact);
  if (artifact.kind === "html") return !isInlineVisual("html", code);
  if (artifact.kind !== "code") return false;
  return lineCount(code) >= SUBSTANTIAL_LINES;
}

// ─────────────────────────────────── Preview ───────────────────────────────────

const baseName = (path: string): string => path.split("/").pop()?.toLowerCase() ?? "";

/**
 * The page to show for an artifact. A page that links to `styles.css` or `app.js` gets those
 * files folded in when the conversation wrote them too, so a multi-file answer runs as one.
 */
export function composePreview(artifact: Artifact, all: readonly Artifact[]): string {
  const code = latestCode(artifact);
  if (artifact.kind !== "html") return code;

  const find = (reference: string): Artifact | undefined => {
    if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(reference)) return undefined;
    const name = baseName(reference.split(/[?#]/, 1)[0] ?? "");
    return name ? all.find((other) => other !== artifact && baseName(other.filename) === name) : undefined;
  };

  return code
    .replace(/<link\b[^>]*\bhref\s*=\s*["']([^"']+)["'][^>]*>/gi, (tag, href: string) => {
      if (!/rel\s*=\s*["']?stylesheet/i.test(tag)) return tag;
      const sheet = find(href);
      return sheet ? `<style>\n${latestCode(sheet)}\n</style>` : tag;
    })
    .replace(/<script\b([^>]*)\bsrc\s*=\s*["']([^"']+)["']([^>]*)>\s*<\/script>/gi, (tag, before: string, src: string, after: string) => {
      const script = find(src);
      if (!script) return tag;
      const attributes = `${before}${after}`.replace(/\s+(?:defer|async)\b/gi, "");
      // A closing tag inside the script text would end it early.
      return `<script${attributes}>\n${latestCode(script).replace(/<\/script/gi, "<\\/script")}\n</script>`;
    });
}

/** The artifact to preview when the selected one is not a page itself, for example its stylesheet. */
export function previewTarget(selected: Artifact | undefined, all: readonly Artifact[]): Artifact | undefined {
  if (selected && isPreviewable(selected)) return selected;
  return all.findLast((artifact) => artifact.kind === "html") ?? all.findLast(isPreviewable);
}

export function artifactMimeType(artifact: Artifact): string {
  if (artifact.kind === "svg") return "image/svg+xml";
  if (artifact.kind === "html" || artifact.kind === "viz") return "text/html";
  return "text/plain";
}
