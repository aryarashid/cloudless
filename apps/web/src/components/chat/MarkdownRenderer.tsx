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
import { ConfirmLinksContext, replyLinkHandlers } from "~/lib/externalLinks";
import { cn } from "~/lib/utils";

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
  /** When settled (not streaming), true if the final fence never closed. */
  unclosedFrom: number | null;
}

const SETTLED: RenderState = { streaming: false, openFrom: null, unclosedFrom: null };
const RenderContext = createContext<RenderState>(SETTLED);

/**
 * Sends a request to fix or finish a preview in this reply. Handed down through context so the
 * element map below can stay one fixed object: rebuilding it would remount every block.
 */
const AskToFixContext = createContext<((prompt: string) => void) | undefined>(undefined);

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
          <HeaderAction label="Open in panel" onClick={() => openInWorkbench(code)}>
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
  const onAskToFix = use(AskToFixContext);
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
  const incomplete = !state.streaming && state.unclosedFrom !== null && (end === undefined || end >= state.unclosedFrom);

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
    return (
      <InlineVisual
        code={code}
        incomplete={incomplete}
        language={info.language}
        onAskToFix={onAskToFix}
        pending={growing}
        title={info.title}
      />
    );
  }
  return <CodeBlock code={code} filename={info.filename} language={info.language} settled={!state.streaming} />;
}

// ─────────────────────────────────── Renderer ───────────────────────────────────

const SAFE_LINK = /^(https?:|mailto:)/i;
const SAFE_LOCAL_IMAGE = /^(?:\/api\/images\/|blob:)/i;

/** Plain words for internal tool identifiers if a local model leaks one as inline code in prose. */
const INTERNAL_TOOL_LABELS: ReadonlyMap<string, string> = new Map([
  ["web_search", "web search"],
  ["web_fetch", "web fetch"],
  ["generate_image", "image generation"],
  ["search_past_chats", "past chat search"],
  ["delegate_subagent", "helper"],
  ["run_agent_swarm", "helpers"],
  ["load_workflow", "workflow"],
  ["update_plan", "plan"],
  ["ask_user", "clarifying question"],
  ["use_connection", "connection"],
]);

/**
 * A link in a reply. It never navigates the app window: it opens in the person's browser. In a chat
 * that has used a workflow found on this computer, the person is shown the address and asked first.
 */
function ReplyLink({ href, external, children }: { href?: string; external: boolean; children?: ReactNode }) {
  const confirmFirst = use(ConfirmLinksContext);
  return (
    <a
      href={href}
      {...replyLinkHandlers(href, external, confirmFirst)}
      rel="noreferrer noopener"
      target="_blank"
      title={external ? href : undefined}
    >
      {children}
    </a>
  );
}

// Only bind plain-text references to passages from the corresponding question.
// Code, URLs and unknown source numbers stay exactly as the model wrote them.
export const PassageContext = createContext<((label: string) => ReactNode) | undefined>(undefined);

function PassageText({ children }: { children?: ReactNode }) {
  const render = use(PassageContext);
  if (!render) return children;
  return Children.map(children, child => typeof child !== "string" ? child :
    child.split(/(\[[1-5]\])/).map((part, index) => index % 2
      ? <span key={index}>{render(part)}</span> : part));
}

const components: Components = {
  p({ children }) {
    return <p><PassageText>{children}</PassageText></p>;
  },
  td({ children, style }) {
    return <td style={style}><PassageText>{children}</PassageText></td>;
  },
  pre({ node, children }) {
    return <Fence node={node}>{children}</Fence>;
  },
  code({ className, children }) {
    if (!className) {
      const raw = textOf(children).trim();
      const plain = INTERNAL_TOOL_LABELS.get(raw);
      if (plain) return <span>{plain}</span>;
    }
    return <code className={className}>{children}</code>;
  },
  img({ src, alt }) {
    const safeLocal = typeof src === "string" && SAFE_LOCAL_IMAGE.test(src);
    if (safeLocal) {
      return <img alt={alt || ""} className="my-3 max-w-full rounded-xl border" loading="lazy" src={src} />;
    }
    const label = alt?.trim() || "External image";
    const external = typeof src === "string" && SAFE_LINK.test(src);
    if (!external || !src) return <span className="text-muted-foreground text-xs">[{label}]</span>;
    return (
      <ReplyLink external href={src}>
        {label} (open external image)
      </ReplyLink>
    );
  },
  a({ href, children }) {
    return (
      <ReplyLink external={typeof href === "string" && SAFE_LINK.test(href)} href={href}>
        {children}
      </ReplyLink>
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
 * Cache one checkpoint per reply, never across chats. A reset or edit can
 * reuse it only when every character through the blank line still matches.
 * Lists, indented code, quotes and HTML can cross blank lines. A reference
 * or footnote definition can also change an earlier block. Render those
 * replies as one document rather than guessing where their scope ends.
 */
function createStreamSplitter() {
  let prefix = "";
  let blocks: string[] = [];
  return (content: string) => {
    const reuse = content.startsWith(prefix);
    let offset = reuse ? prefix.length : 0;
    const settled = reuse ? blocks.slice() : [];
    let inFence: { char: string; count: number } | null = null;
    let boundary = offset;
    const lines = content.slice(offset).split("\n");
    for (const line of lines) {
      const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (inFence) {
        if (fence && fence[1]![0] === inFence.char && fence[1]!.length >= inFence.count && !fence[2]!.trim()) {
          inFence = null;
        }
      } else if (fence && (fence[1]![0] !== "`" || !fence[2]!.includes("`"))) {
        inFence = { char: fence[1]![0]!, count: fence[1]!.length };
      } else if (/^(?: {4}| *\t| {0,3}(?:[><\[]|(?:[-+*]|\d{1,9}[.)])(?:\s|$)))/.test(line)) {
        return { settled: [], tail: content };
      } else if (!line.trim() && offset > boundary && offset + line.length + 1 < content.length) {
        const block = content.slice(boundary, offset - 1);
        if (block.trim()) settled.push(block);
        boundary = offset + line.length + 1;
      }
      offset += line.length + 1;
    }
    prefix = content.slice(0, boundary);
    blocks = settled;
    return { settled, tail: content.slice(boundary) };
  };
}

/**
 * One top-level piece of a reply. Memoised on its text and state, so a piece that is already whole
 * is not read again while later words arrive.
 */
const MarkdownBlock = memo(function MarkdownBlock({ text, state }: { text: string; state: RenderState }) {
  return (
    <RenderContext value={state}>
      <Markdown components={components} remarkPlugins={remarkPlugins}>
        {text}
      </Markdown>
    </RenderContext>
  );
});

/**
 * Renders an assistant reply: prose, lists, tables, quotes, links, highlighted code, and live
 * visuals for the blocks that draw something.
 */
export const MarkdownRenderer = memo(function MarkdownRenderer({
  content,
  streaming = false,
  className,
  onAskToFix,
}: {
  content: string;
  /** Shows the writing cursor after the last word. */
  streaming?: boolean;
  className?: string;
  /**
   * Sends a request to fix a preview's script error or finish a cut-off one. The buttons are
   * offered only when this is given. Must keep its identity between renders.
   */
  onAskToFix?: (prompt: string) => void;
}) {
  // A visual is only run once its block is whole. While the reply streams, completed blocks
  // stay memoized and only the growing tail re-parses.
  const splitStreamingBlocks = useMemo(createStreamSplitter, []);
  const split = useMemo(
    () => (streaming ? splitStreamingBlocks(content) : null),
    [content, streaming, splitStreamingBlocks],
  );
  const tailText = split ? split.tail : content;
  const state = useMemo<RenderState>(() => {
    const length = tailText.trimEnd().length;
    const last = tailText.includes("```") || tailText.includes("~~~") ? parseFences(tailText).at(-1) : undefined;
    if (!streaming) {
      return last && !last.closed ? { streaming: false, openFrom: null, unclosedFrom: length } : SETTLED;
    }
    const closedAtEnd = last?.closed === true && /(?:`{3,}|~{3,})[ \t]*$/.test(tailText.trimEnd());
    return { streaming: true, openFrom: closedAtEnd ? null : length, unclosedFrom: null };
  }, [tailText, streaming]);

  // The growing tail sits in the same keyed list as the pieces before it. When it becomes whole it
  // keeps its place and only its state changes, so a visual that has just finished drawing is not
  // torn down and loaded a second time. One array, because keys only match within one list.
  const blocks = useMemo(() => {
    const settled = split ? split.settled : [];
    return [
      ...settled.map((block, index) => <MarkdownBlock key={index} state={SETTLED} text={block} />),
      <MarkdownBlock key={settled.length} state={state} text={tailText} />,
    ];
  }, [split, state, tailText]);

  return (
    <div className={cn("prose-cloudless", streaming && "prose-streaming", className)}>
      <AskToFixContext value={onAskToFix}>
        {blocks}
      </AskToFixContext>
    </div>
  );
});
