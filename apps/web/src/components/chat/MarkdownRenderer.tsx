import { PanelRightOpenIcon } from "lucide-react";
import {
  Children,
  createContext,
  isValidElement,
  memo,
  use,
  useMemo,
  type ReactNode,
} from "react";
import Markdown, { type Components, type ExtraProps } from "react-markdown";
import remarkGfm from "remark-gfm";

import { useOpenInWorkbench } from "~/components/workbench/context";
import {
  isInlineVisual,
  isPlainLanguage,
  isProseBlock,
  lineCount,
  MIN_ARTIFACT_LINES,
  parseFences,
  readFenceInfo,
} from "~/lib/artifacts";
import { isChartJsonBlock, isChartLanguage } from "~/lib/chartSpec";
import { cn, openExternal } from "~/lib/utils";

import { CloudlessChart } from "./CloudlessChart";
import { CodeSurface, CopyButton, HeaderAction, languageName, useHighlighter } from "./code";
import { InlineVisual } from "./InlineVisual";

// ───────────────────────────────── Render context ─────────────────────────────────

type Element = NonNullable<ExtraProps["node"]>;

interface RenderState {
  /** The reply is still arriving. */
  streaming: boolean;
  /**
   * While streaming, a block that reaches this far into the text may still be growing. Null when
   * the last block is known to be closed.
   */
  openFrom: number | null;
}

const SETTLED: RenderState = { streaming: false, openFrom: null };
const RenderContext = createContext<RenderState>(SETTLED);

// ───────────────────────────────── Code block ─────────────────────────────────

function CodeBlock({
  code,
  language,
  filename,
  settled,
}: {
  code: string;
  language: string;
  filename: string | null;
  /** The block is whole, so it can be handed to the Workbench. */
  settled: boolean;
}) {
  const engine = useHighlighter();
  const openInWorkbench = useOpenInWorkbench();
  // Writing, terminal output and chart data are read where they are. Only code goes to the Workbench.
  const offerWorkbench =
    settled && openInWorkbench !== null && !isPlainLanguage(language) && lineCount(code) >= MIN_ARTIFACT_LINES;
  const prose = useMemo(() => isProseBlock(language, code), [language, code]);

  return (
    <div className="not-prose my-4 overflow-hidden rounded-xl border bg-code-surface">
      <div className="flex h-9 select-none items-center gap-2 border-b bg-code-header ps-2 pe-1.5">
        <span className="flex h-5.5 min-w-0 items-center truncate rounded-md border bg-background/70 px-1.5 font-medium text-[11px] text-muted-foreground tracking-[0.01em] dark:bg-foreground/[0.04]">
          {filename ? <span className="font-mono text-foreground">{filename}</span> : languageName(language, engine)}
        </span>
        <span className="flex-1" />
        {offerWorkbench && (
          <HeaderAction label="Workbench" onClick={() => openInWorkbench(code)}>
            <PanelRightOpenIcon aria-hidden="true" />
          </HeaderAction>
        )}
        <CopyButton className="shrink-0" text={code} />
      </div>
      <CodeSurface code={code} language={language} wrap={prose} />
    </div>
  );
}

function textOf(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (isValidElement<{ children?: ReactNode }>(node)) return textOf(node.props.children);
  return "";
}

/** A fenced block: a live visual when it draws something, otherwise highlighted code. */
function Fence({ node, children }: { node?: Element; children?: ReactNode }) {
  const state = use(RenderContext);
  const child = Children.toArray(children).find((entry) =>
    isValidElement<{ className?: string; children?: ReactNode }>(entry),
  );
  const props = isValidElement<{ className?: string; children?: ReactNode }>(child) ? child.props : undefined;
  const code = textOf(props?.children ?? children).replace(/\n$/, "");

  // The info line: a language, and sometimes a file name or a title after it.
  const written = /language-(\S+)/.exec(props?.className ?? "")?.[1] ?? "";
  const codeNode = node?.children.find((entry): entry is Element => entry.type === "element");
  const meta = typeof codeNode?.data?.meta === "string" ? codeNode.data.meta : "";
  const info = readFenceInfo(`${written} ${meta}`);

  const end = node?.position?.end.offset;
  const growing = state.streaming && state.openFrom !== null && (end === undefined || end >= state.openFrom);

  if (isChartLanguage(info.language) || isChartJsonBlock(info.language, code, growing)) {
    // A chart is described as data and drawn by the app. If the data cannot be read, it is shown as it was written.
    return (
      <CloudlessChart
        code={code}
        fallback={<CodeBlock code={code} filename={null} language="json" settled={false} />}
        pending={growing}
      />
    );
  }
  if (isInlineVisual(info.language, code) || (growing && /^(cloudless-viz|viz|svg)$/.test(info.language))) {
    return <InlineVisual code={code} language={info.language} pending={growing} title={info.title} />;
  }
  return <CodeBlock code={code} filename={info.filename} language={info.language} settled={!state.streaming} />;
}

// ─────────────────────────────────── Renderer ───────────────────────────────────

const SAFE_LINK = /^(https?:|mailto:)/i;

const components: Components = {
  pre({ node, children }) {
    return <Fence node={node}>{children}</Fence>;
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

/**
 * Renders an assistant reply: prose, lists, tables, quotes, links, highlighted code, and live
 * visuals for the blocks that draw something.
 */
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
  // A visual is only run once its block is whole. While the reply streams, the block at the very
  // end of the text is the one that may still be growing.
  const state = useMemo<RenderState>(() => {
    if (!streaming) return SETTLED;
    const length = content.trimEnd().length;
    const last = content.includes("```") || content.includes("~~~") ? parseFences(content).at(-1) : undefined;
    const closedAtEnd = last?.closed === true && /(?:`{3,}|~{3,})[ \t]*$/.test(content.trimEnd());
    return { streaming: true, openFrom: closedAtEnd ? null : length };
  }, [content, streaming]);

  return (
    <div className={cn("prose-cloudless", streaming && "prose-streaming", className)}>
      <RenderContext value={state}>
        <Markdown components={components} remarkPlugins={remarkPlugins}>
          {content}
        </Markdown>
      </RenderContext>
    </div>
  );
});
