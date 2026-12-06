import { CheckIcon, CopyIcon } from "lucide-react";
import { useDeferredValue, useEffect, useMemo, useRef, useState } from "react";

import { cn, copyText } from "~/lib/utils";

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

export function useHighlighter(): Highlighter | null {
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
  svg: "SVG",
  css: "CSS",
  json: "JSON",
  yaml: "YAML",
  yml: "YAML",
  md: "Markdown",
  markdown: "Markdown",
  text: "Text",
  txt: "Text",
  plain: "Text",
  plaintext: "Text",
  "cloudless-chart": "Chart",
  chart: "Chart",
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
  diff: "Changes",
  "cloudless-viz": "Visual",
};

/** Grammars highlight.js knows under another name. */
const GRAMMAR_ALIASES: Record<string, string> = {
  svg: "xml",
  html: "xml",
  vue: "xml",
  svelte: "xml",
  "cloudless-viz": "xml",
  jsx: "javascript",
  tsx: "typescript",
  zsh: "bash",
  shell: "bash",
};

export function languageName(language: string, engine?: Highlighter | null): string {
  if (!language) return "Code";
  const key = language.toLowerCase();
  return LANGUAGE_NAMES[key] ?? engine?.getLanguage(key)?.name ?? language;
}

/** The language a file is written in, going by its extension. */
export function languageOfFile(name: string): string {
  const extension = name.includes(".") ? (name.split(".").pop() ?? "").toLowerCase() : "";
  if (/^(dockerfile|makefile)$/i.test(name)) return name.toLowerCase();
  return extension;
}

/**
 * Highlighted markup for a piece of code, or null while the grammar loads or when the language is
 * unknown. highlight.js escapes the source text, so the markup holds only its own span tags.
 */
export function useHighlighted(code: string, language: string): string | null {
  const engine = useHighlighter();
  // Highlighting follows a beat behind while a reply streams in, so typing stays smooth.
  const deferredCode = useDeferredValue(code);

  const highlighted = useMemo(() => {
    if (!engine) return null;
    const key = language.toLowerCase();
    const grammar = engine.getLanguage(key) ? key : GRAMMAR_ALIASES[key];
    if (!grammar || !engine.getLanguage(grammar)) return null;
    // Very long files are shown plain: colouring them would hold up the window.
    if (deferredCode.length > 200_000) return null;
    try {
      return engine.highlight(deferredCode, { language: grammar, ignoreIllegals: true }).value;
    } catch {
      return null;
    }
  }, [engine, language, deferredCode]);

  // While the highlighted copy lags behind the text, show the plain text so nothing looks cut off.
  return deferredCode === code ? highlighted : null;
}

// ───────────────────────────────── Code surface ─────────────────────────────────

/**
 * Code set in the monospace face, highlighted, with optional line numbers. The numbers sit in a
 * column of their own that stays put while long lines scroll sideways, and are never selected.
 */
export function CodeSurface({
  code,
  language,
  lineNumbers = false,
  wrap = false,
  className,
  label,
}: {
  code: string;
  language: string;
  lineNumbers?: boolean;
  /** Breaks long lines to fit, for blocks that hold writing and not code. */
  wrap?: boolean;
  className?: string;
  label?: string;
}) {
  const html = useHighlighted(code, language);
  const numbers = useMemo(() => {
    if (!lineNumbers) return "";
    const count = code ? code.split("\n").length : 1;
    return Array.from({ length: count }, (_value, index) => index + 1).join("\n");
  }, [code, lineNumbers]);

  // Writing wraps to the width it has. Code keeps its lines and scrolls sideways.
  const codeClass = cn(
    "block min-w-0 flex-1 select-text py-3 pe-4",
    wrap && "whitespace-pre-wrap break-words [overflow-wrap:anywhere]",
  );

  return (
    <pre
      aria-label={label}
      className={cn(
        "scroll-quiet m-0 flex overflow-auto font-mono text-[0.8125rem] text-foreground leading-[1.6] outline-none [tab-size:2] focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
        className,
      )}
      // Wide code scrolls sideways, so the keyboard needs a way in.
      tabIndex={0}
    >
      {lineNumbers && (
        <span
          aria-hidden="true"
          className="sticky left-0 z-[1] shrink-0 select-none whitespace-pre border-e bg-code-surface py-3 ps-3 pe-2.5 text-end text-secondary-label/80 tabular-nums"
        >
          {numbers}
        </span>
      )}
      {html === null ? (
        <code className={cn(codeClass, lineNumbers ? "ps-3" : "ps-3.5")}>
          {code}
        </code>
      ) : (
        <code
          className={cn(codeClass, lineNumbers ? "ps-3" : "ps-3.5")}
          dangerouslySetInnerHTML={{ __html: html }}
        />
      )}
    </pre>
  );
}

// ─────────────────────────────────── Copy ───────────────────────────────────

export function CopyButton({
  text,
  className,
  label = "Copy",
}: {
  text: string;
  className?: string;
  label?: string;
}) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | undefined>(undefined);

  useEffect(() => () => window.clearTimeout(timer.current), []);

  return (
    <button
      aria-label={copied ? "Copied" : `${label} code`}
      className={cn(
        "flex h-6 items-center gap-1.5 rounded-md px-1.5 text-xs tabular-nums outline-none transition-[background-color,color,scale] duration-150 hover:bg-foreground/6 active:scale-[0.96] focus-visible:ring-2 focus-visible:ring-ring",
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
      {copied ? "Copied" : label}
    </button>
  );
}

/** The small labelled buttons that sit in a code or visual header. */
export function HeaderAction({
  label,
  onClick,
  children,
  iconOnly = false,
  expanded,
  ref,
  className,
}: {
  label: string;
  onClick: () => void;
  children: React.ReactNode;
  /** Shows the icon alone, with the label kept for screen readers and the tooltip. */
  iconOnly?: boolean;
  expanded?: boolean;
  ref?: React.Ref<HTMLButtonElement>;
  className?: string;
}) {
  return (
    <button
      aria-expanded={expanded}
      aria-label={label}
      className={cn(
        "flex h-6 shrink-0 items-center gap-1.5 rounded-md text-muted-foreground text-xs outline-none transition-[background-color,color,scale] duration-150 hover:bg-foreground/6 hover:text-foreground active:scale-[0.96] focus-visible:ring-2 focus-visible:ring-ring [&_svg]:size-3.5",
        iconOnly ? "w-6 justify-center" : "px-1.5",
        className,
      )}
      onClick={onClick}
      ref={ref}
      title={iconOnly ? label : undefined}
      type="button"
    >
      {children}
      {!iconOnly && label}
    </button>
  );
}
