import { CheckIcon, CopyIcon } from "lucide-react";
import {
  Children,
  isValidElement,
  memo,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";

import { cn, copyText, openExternal } from "~/lib/utils";

// ───────────────────────────── Syntax highlighting ─────────────────────────────

type Highlighter = typeof import("highlight.js/lib/common").default;

let highlighter: Highlighter | null = null;
let highlighterLoading: Promise<Highlighter> | null = null;

/** Loaded on first use, so opening the app never waits on the grammar files. */
function loadHighlighter(): Promise<Highlighter> {
  highlighterLoading ??= import("highlight.js/lib/common").then((module) => {
    highlighter = module.default;
    return module.default;
  });
  return highlighterLoading;
}

function useHighlighter(): Highlighter | null {
  const [ready, setReady] = useState(highlighter !== null);
  useEffect(() => {
    if (ready) return;
    let cancelled = false;
    void loadHighlighter()
      .then(() => {
        if (!cancelled) setReady(true);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [ready]);
  return ready ? highlighter : null;
}

const LANGUAGE_NAMES: Record<string, string> = {
  js: "JavaScript",
  jsx: "JavaScript",
  javascript: "JavaScript",
  ts: "TypeScript",
  tsx: "TypeScript",
  typescript: "TypeScript",
  py: "Python",
  python: "Python",
  sh: "Shell",
  bash: "Shell",
  zsh: "Shell",
  shell: "Shell",
  html: "HTML",
  xml: "XML",
  css: "CSS",
  json: "JSON",
  yaml: "YAML",
  yml: "YAML",
  md: "Markdown",
  markdown: "Markdown",
  sql: "SQL",
  rb: "Ruby",
  rs: "Rust",
  go: "Go",
  cpp: "C++",
  "c++": "C++",
  cs: "C#",
  csharp: "C#",
  kt: "Kotlin",
  swift: "Swift",
  java: "Java",
  php: "PHP",
  c: "C",
};

function languageName(language: string, engine: Highlighter | null): string {
  if (!language) return "Code";
  const key = language.toLowerCase();
  return LANGUAGE_NAMES[key] ?? engine?.getLanguage(key)?.name ?? language;
}

// ───────────────────────────────── Code block ─────────────────────────────────

function CopyButton({ text, className }: { text: string; className?: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | undefined>(undefined);

  useEffect(() => () => window.clearTimeout(timer.current), []);

  return (
    <button
      aria-label={copied ? "Copied" : "Copy code"}
      className={cn(
        "flex h-6 items-center gap-1.5 rounded-md px-1.5 text-xs tabular-nums outline-none transition-[background-color,color,scale] duration-150 hover:bg-foreground/6 active:scale-[0.97] focus-visible:ring-2 focus-visible:ring-ring",
        copied ? "text-success-foreground" : "text-muted-foreground hover:text-foreground",
        className,
      )}
      onClick={() => {
        void copyText(text).then((ok) => {
          if (!ok) return;
          setCopied(true);
          window.clearTimeout(timer.current);
          timer.current = window.setTimeout(() => setCopied(false), 1600);
        });
      }}
      type="button"
    >
      {copied ? (
        <CheckIcon aria-hidden="true" className="size-3.5 animate-fade" strokeWidth={2.5} />
      ) : (
        <CopyIcon aria-hidden="true" className="size-3.5" />
      )}
      {copied ? "Copied" : "Copy"}
    </button>
  );
}

function CodeBlock({ code, language }: { code: string; language: string }) {
  const engine = useHighlighter();
  // Highlighting follows a beat behind while a reply streams in, so typing stays smooth.
  const deferredCode = useDeferredValue(code);

  const highlighted = useMemo(() => {
    const key = language.toLowerCase();
    if (!engine || !key || !engine.getLanguage(key)) return null;
    try {
      return engine.highlight(deferredCode, { language: key, ignoreIllegals: true }).value;
    } catch {
      return null;
    }
  }, [engine, language, deferredCode]);

  // While the highlighted copy lags behind the text, show the plain text so nothing looks cut off.
  const html = deferredCode === code ? highlighted : null;

  return (
    <div className="not-prose my-4 overflow-hidden rounded-xl border bg-code-surface">
      <div className="flex h-9 select-none items-center justify-between gap-2 border-b bg-code-header ps-2 pe-1.5">
        <span className="flex h-5.5 min-w-0 items-center truncate rounded-md border bg-background/70 px-1.5 font-medium text-[11px] text-muted-foreground tracking-[0.01em] dark:bg-white/[0.04]">
          {languageName(language, engine)}
        </span>
        <CopyButton className="shrink-0" text={code} />
      </div>
      <pre
        className="scroll-quiet m-0 overflow-x-auto px-3.5 py-3 font-mono text-[0.8125rem] text-foreground leading-[1.6] outline-none [tab-size:2] focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
        // Wide code scrolls sideways, so the keyboard needs a way in.
        tabIndex={0}
      >
        {html === null ? (
          <code className="select-text">{code}</code>
        ) : (
          // highlight.js escapes the source text, so the markup holds only its own span tags.
          <code className="select-text" dangerouslySetInnerHTML={{ __html: html }} />
        )}
      </pre>
    </div>
  );
}

function textOf(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (isValidElement<{ children?: ReactNode }>(node)) return textOf(node.props.children);
  return "";
}

// ─────────────────────────────────── Renderer ───────────────────────────────────

const SAFE_LINK = /^(https?:|mailto:)/i;

const components: Components = {
  pre({ children }) {
    const child = Children.toArray(children).find((entry) =>
      isValidElement<{ className?: string; children?: ReactNode }>(entry),
    );
    const props = isValidElement<{ className?: string; children?: ReactNode }>(child)
      ? child.props
      : undefined;
    const language = /language-([\w+#.-]+)/.exec(props?.className ?? "")?.[1] ?? "";
    const code = textOf(props?.children ?? children).replace(/\n$/, "");
    return <CodeBlock code={code} language={language} />;
  },
  a({ href, children }) {
    const external = typeof href === "string" && SAFE_LINK.test(href);
    return (
      <a
        href={href}
        onClick={(event) => {
          // Links never navigate the app window. They open in the person's browser.
          event.preventDefault();
          if (external && href) openExternal(href);
        }}
        rel="noreferrer noopener"
        target="_blank"
        title={external ? href : undefined}
      >
        {children}
      </a>
    );
  },
  table({ children }) {
    return (
      <div className="scroll-quiet my-4 overflow-x-auto rounded-xl border">
        <table>{children}</table>
      </div>
    );
  },
};

const remarkPlugins = [remarkGfm];

/** Renders an assistant reply: prose, lists, tables, quotes, links and highlighted code. */
export const MarkdownRenderer = memo(function MarkdownRenderer({
  content,
  streaming = false,
  className,
}: {
  content: string;
  /** Shows the writing cursor after the last word. */
  streaming?: boolean;
  className?: string;
}) {
  return (
    <div className={cn("prose-cloudless", streaming && "prose-streaming", className)}>
      <Markdown components={components} remarkPlugins={remarkPlugins}>
        {content}
      </Markdown>
    </div>
  );
});
