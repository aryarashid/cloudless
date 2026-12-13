import {
  ArrowDownRightIcon,
  ArrowUpRightIcon,
  BracesIcon,
  ChartColumnIcon,
  ChartLineIcon,
  ChartPieIcon,
  DownloadIcon,
  LayoutGridIcon,
  Maximize2Icon,
  Table2Icon,
  XIcon,
} from "lucide-react";
import {
  memo,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
} from "react";

import { Dialog, DialogClose, DialogPopup, DialogTitle } from "~/components/ui/dialog";
import { Segmented } from "~/components/ui/segmented";
import {
  chartSpecJson,
  formatValue,
  parseChartSpec,
  peekChartTitle,
  shortUnit,
  withUnit,
  type ChartSpec,
  type ChartType,
} from "~/lib/chartSpec";
import {
  drawCartesian,
  drawDonut,
  formatShare,
  layoutCartesian,
  layoutDonut,
  LIVE_PALETTE,
  nearestIndex,
  renderStandaloneChart,
  seriesColor,
  seriesOpacity,
  sliceColor,
  type ChartPalette,
  type DonutLayout,
} from "~/lib/chartSvg";
import { safeFileName, saveFile } from "~/lib/download";
import { currentFrameTheme } from "~/lib/frameTheme";
import { cn } from "~/lib/utils";

import { CodeSurface, CopyButton, HeaderAction } from "./code";

type View = "chart" | "table" | "data";

const VIEWS = [
  { value: "chart", label: "Chart", icon: <ChartColumnIcon aria-hidden="true" /> },
  { value: "table", label: "Table", icon: <Table2Icon aria-hidden="true" /> },
  { value: "data", label: "Data", icon: <BracesIcon aria-hidden="true" /> },
] as const;

const TYPE_NAME: Record<ChartType, string> = {
  line: "Line chart",
  area: "Area chart",
  bar: "Bar chart",
  donut: "Donut chart",
  comparison: "Comparison",
};

function TypeIcon({ type, className }: { type: ChartType; className?: string }) {
  const Icon =
    type === "donut" ? ChartPieIcon : type === "bar" ? ChartColumnIcon : type === "comparison" ? LayoutGridIcon : ChartLineIcon;
  return <Icon aria-hidden="true" className={className} />;
}

/** Native OS display sans written into exported standalone SVG files. */
const EXPORT_DISPLAY_FONT =
  '-apple-system, BlinkMacSystemFont, "SF Pro Display", "Segoe UI Variable", "Segoe UI", system-ui, sans-serif';

function exportPalette(): ChartPalette {
  const { tokens } = currentFrameTheme();
  return {
    bg: tokens["--bg"],
    surface: tokens["--surface"],
    fg: tokens["--fg"],
    muted: tokens["--muted"],
    series: [
      tokens["--chart-1"],
      tokens["--chart-2"],
      tokens["--chart-3"],
      tokens["--chart-4"],
      tokens["--chart-5"],
      tokens["--chart-6"],
    ],
    fontSans: tokens["--font-sans"],
    fontMono: tokens["--font-mono"],
    fontDisplay: EXPORT_DISPLAY_FONT,
  };
}

function downloadChart(spec: ChartSpec): void {
  const stem = safeFileName((spec.title || "chart").toLowerCase(), "chart").replace(/\.svg$/i, "");
  saveFile(`${stem}.svg`, renderStandaloneChart(spec, exportPalette()), "image/svg+xml");
}

// ─────────────────────────────────── Measuring ───────────────────────────────────

/** The size of an element, known before the first paint so the chart never jumps. */
function useBox<T extends HTMLElement>(): [React.RefObject<T | null>, { width: number; height: number }] {
  const ref = useRef<T | null>(null);
  const [box, setBox] = useState({ width: 0, height: 0 });
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const measure = () => {
      const width = Math.round(element.clientWidth);
      const height = Math.round(element.clientHeight);
      setBox((current) => (current.width === width && current.height === height ? current : { width, height }));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return [ref, box];
}

function Dot({
  color,
  opacity = 1,
  shape = 0,
  className,
}: {
  color: string;
  opacity?: number;
  shape?: number;
  className?: string;
}) {
  const kind = shape % 4;
  if (kind === 1) {
    return (
      <span
        aria-hidden="true"
        className={cn("inline-block size-2 shrink-0 rounded-[2px]", className)}
        style={{ background: color, opacity }}
      />
    );
  }
  if (kind === 2) {
    return (
      <span
        aria-hidden="true"
        className={cn("inline-block size-2 shrink-0 rotate-45 rounded-[1px]", className)}
        style={{ background: color, opacity }}
      />
    );
  }
  if (kind === 3) {
    return (
      <svg aria-hidden="true" className={cn("inline-block size-2.5 shrink-0", className)} viewBox="0 0 10 10">
        <polygon fill={color} opacity={opacity} points="5,1 9.5,9 0.5,9" />
      </svg>
    );
  }
  return (
    <span
      aria-hidden="true"
      className={cn("inline-block size-2 shrink-0 rounded-full", className)}
      style={{ background: color, opacity }}
    />
  );
}

// ─────────────────────────────────── Line, area and bar ───────────────────────────────────

function CartesianPlot({ spec, fill }: { spec: ChartSpec; fill: boolean }) {
  const id = useId().replace(/[^a-zA-Z0-9]/g, "");
  const [ref, box] = useBox<HTMLDivElement>();
  const [active, setActive] = useState(-1);
  const unit = shortUnit(spec.yLabel);

  const width = box.width;
  const height = fill ? Math.max(box.height, 200) : Math.round(Math.max(210, Math.min(360, width * 0.5)));
  const layout = useMemo(
    () => (width > 0 ? layoutCartesian(spec, width, height) : null),
    [spec, width, height],
  );
  const markup = useMemo(
    () => (layout ? drawCartesian(spec, layout, LIVE_PALETTE, { active, id }) : ""),
    [spec, layout, active, id],
  );

  const count = spec.labels.length;
  const point = (event: PointerEvent<HTMLDivElement>) => {
    if (!layout) return;
    const bounds = event.currentTarget.getBoundingClientRect();
    setActive(nearestIndex(layout, event.clientX - bounds.left));
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    let next = active;
    if (event.key === "ArrowRight") next = active < 0 ? 0 : Math.min(count - 1, active + 1);
    else if (event.key === "ArrowLeft") next = active < 0 ? count - 1 : Math.max(0, active - 1);
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = count - 1;
    else if (event.key === "Escape") next = -1;
    else return;
    event.preventDefault();
    setActive(next);
  };

  const x = layout && active >= 0 ? layout.xs[active] : undefined;
  const flip = x !== undefined && x > width * 0.58;
  const rows = active >= 0 ? spec.series.map((series, index) => ({ series, index, value: series.values[active] ?? null })) : [];
  const spoken =
    active >= 0
      ? `${spec.labels[active]}: ${rows.map((row) => `${row.series.name} ${withUnit(formatValue(row.value), unit)}`).join(", ")}`
      : "";

  return (
    <div className={cn("flex min-h-0 flex-col", fill && "h-full")}>
      {spec.series.length > 1 && (
        <ul className="mb-2 flex flex-wrap gap-x-4 gap-y-1 px-4 text-[0.8125rem] text-foreground">
          {spec.series.map((series, index) => (
            <li className="flex min-w-0 items-center gap-1.5" key={`${series.name}:${index}`}>
              <Dot color={seriesColor(LIVE_PALETTE, index)} opacity={seriesOpacity(LIVE_PALETTE, index)} shape={spec.type === "bar" ? 0 : index} />
              <span className="truncate">{series.name}</span>
            </li>
          ))}
        </ul>
      )}
      <div
        aria-label={`${spec.title || TYPE_NAME[spec.type]}. Use the arrow keys to read each value.`}
        className={cn(
          "relative mx-4 touch-pan-y select-none rounded-lg outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-4 focus-visible:ring-offset-card",
          fill && "min-h-0 flex-1",
        )}
        onBlur={() => setActive(-1)}
        onKeyDown={onKeyDown}
        onPointerDown={point}
        onPointerLeave={() => setActive(-1)}
        onPointerMove={point}
        ref={ref}
        role="group"
        style={fill ? undefined : { height }}
        tabIndex={0}
      >
        {layout && (
          <svg
            aria-hidden="true"
            className="block"
            dangerouslySetInnerHTML={{ __html: markup }}
            height={height}
            viewBox={`0 0 ${width} ${height}`}
            width={width}
          />
        )}
        {layout && x !== undefined && (
          <div
            className="pointer-events-none absolute z-[2] min-w-[8.5rem] max-w-[16rem] rounded-xl border bg-popover/80 px-3 py-2 text-xs shadow-elevated backdrop-blur-md"
            style={{
              left: x,
              top: layout.plot.top + 2,
              transform: flip ? "translateX(calc(-100% - 12px))" : "translateX(12px)",
            }}
          >
            <p className="mb-1 truncate font-medium text-foreground">{spec.labels[active]}</p>
            <ul className="flex flex-col gap-0.5">
              {rows.map((row) => (
                <li className="flex items-center gap-2" key={row.index}>
                  <Dot color={seriesColor(LIVE_PALETTE, row.index)} opacity={seriesOpacity(LIVE_PALETTE, row.index)} shape={spec.type === "bar" ? 0 : row.index} />
                  <span className="min-w-0 flex-1 truncate text-muted-foreground">{row.series.name}</span>
                  <span className="shrink-0 ps-2 font-medium font-mono text-foreground tabular-nums">
                    {withUnit(formatValue(row.value), row.value === null ? "" : unit)}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        )}
        <span aria-live="polite" className="sr-only">
          {spoken}
        </span>
      </div>
    </div>
  );
}

// ─────────────────────────────────── Donut ───────────────────────────────────

function sliceAt(layout: DonutLayout, x: number, y: number): number {
  const centre = layout.size / 2;
  const distance = Math.hypot(x - centre, y - centre);
  if (distance < layout.inner - 2 || distance > layout.radius + 6) return -1;
  let angle = Math.atan2(y - centre, x - centre);
  if (angle < -Math.PI / 2) angle += Math.PI * 2;
  return layout.slices.findIndex((slice) => angle >= slice.start && angle < slice.end);
}

function DonutPlot({ spec, fill }: { spec: ChartSpec; fill: boolean }) {
  const [ref, box] = useBox<HTMLDivElement>();
  const [active, setActive] = useState(-1);
  const unit = shortUnit(spec.yLabel);
  const stacked = box.width > 0 && box.width < 420;
  const size = Math.round(
    Math.max(160, Math.min(fill ? 360 : 232, stacked ? box.width - 32 : box.width * 0.42, fill ? box.height - 16 : 360)),
  );
  const layout = useMemo(() => layoutDonut(spec, size), [spec, size]);
  const markup = useMemo(() => drawDonut(spec, layout, LIVE_PALETTE, { active }), [spec, layout, active]);

  const point = (event: PointerEvent<SVGSVGElement>) => {
    const bounds = event.currentTarget.getBoundingClientRect();
    setActive(sliceAt(layout, event.clientX - bounds.left, event.clientY - bounds.top));
  };

  return (
    <div
      className={cn(
        "flex items-center gap-x-8 gap-y-4 px-4",
        stacked ? "flex-col" : "justify-center",
        fill && "h-full",
      )}
      ref={ref}
    >
      {box.width > 0 && (
        <svg
          aria-hidden="true"
          className="block shrink-0"
          dangerouslySetInnerHTML={{ __html: markup }}
          height={size}
          onPointerDown={point}
          onPointerLeave={() => setActive(-1)}
          onPointerMove={point}
          viewBox={`0 0 ${size} ${size}`}
          width={size}
        />
      )}
      <ul className={cn("flex min-w-0 flex-col", stacked ? "w-full" : "w-[min(20rem,48%)]")}>
        {layout.slices.map((slice, index) => (
          <li key={`${slice.label}:${index}`}>
            <button
              className={cn(
                "flex w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-start text-[0.8125rem] outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-ring",
                active === index ? "bg-foreground/[0.055]" : "hover:bg-foreground/[0.04]",
              )}
              onBlur={() => setActive(-1)}
              onFocus={() => setActive(index)}
              onPointerEnter={() => setActive(index)}
              onPointerLeave={() => setActive(-1)}
              type="button"
            >
              <Dot color={sliceColor(LIVE_PALETTE, index, slice.label)} opacity={seriesOpacity(LIVE_PALETTE, index)} />
              <span className="min-w-0 flex-1 truncate text-foreground">{slice.label}</span>
              <span className="shrink-0 font-mono text-muted-foreground text-xs tabular-nums">
                {withUnit(formatValue(slice.value), unit)}
              </span>
              <span className="w-10 shrink-0 text-end font-medium font-mono text-foreground text-xs tabular-nums">
                {formatShare(slice.share)}
              </span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

// ─────────────────────────────────── Comparison cards ───────────────────────────────────

function MetricCards({ spec }: { spec: ChartSpec }) {
  const count = spec.metrics.length;
  return (
    <ul
      className={cn(
        "grid gap-2.5 px-4",
        count === 1
          ? "grid-cols-1"
          : count === 2 || count === 4
            ? "grid-cols-2"
            : "grid-cols-3 narrow:grid-cols-2",
      )}
    >
      {spec.metrics.map((metric, index) => (
        <li className="flex min-w-0 flex-col rounded-xl border bg-secondary/55 px-3.5 pt-3 pb-3" key={`${metric.label}:${index}`}>
          <span
            aria-hidden="true"
            className="mb-2 block h-[3px] w-4 rounded-full"
            style={{ background: seriesColor(LIVE_PALETTE, index) }}
          />
          <p className="truncate font-medium text-muted-foreground text-xs" title={metric.label}>
            {metric.label}
          </p>
          <p className="mt-1 truncate font-medium font-mono text-[1.5rem] text-foreground leading-[1.15] tracking-[-0.02em] tabular-nums" title={metric.display}>
            {metric.display}
          </p>
          {(metric.delta || metric.note) && (
            <p className="mt-1.5 flex min-w-0 items-center gap-1.5 text-xs">
              {metric.delta && (
                <span
                  className={cn(
                    "flex shrink-0 items-center gap-0.5 font-medium font-mono tabular-nums",
                    metric.trend === "up" ? "text-success" : metric.trend === "down" ? "text-destructive" : "text-foreground",
                  )}
                >
                  {metric.trend === "up" && <ArrowUpRightIcon aria-hidden="true" className="size-3" />}
                  {metric.trend === "down" && <ArrowDownRightIcon aria-hidden="true" className="size-3" />}
                  {metric.delta}
                </span>
              )}
              {metric.note && <span className="truncate text-muted-foreground">{metric.note}</span>}
            </p>
          )}
        </li>
      ))}
    </ul>
  );
}

// ─────────────────────────────────── Table and data ───────────────────────────────────

function DataTable({ spec }: { spec: ChartSpec }) {
  const unit = shortUnit(spec.yLabel);
  const head = "border-b bg-code-header px-3.5 py-2 text-start font-medium text-muted-foreground text-xs";
  const cell = "border-b px-3.5 py-1.5 text-[0.8125rem]";
  const number = "text-end font-mono tabular-nums";

  let header: ReactNode;
  let body: ReactNode;
  if (spec.type === "comparison") {
    header = (
      <tr>
        <th className={head}>Metric</th>
        <th className={cn(head, "text-end")}>Value</th>
        <th className={cn(head, "text-end")}>Change</th>
        <th className={head}>Note</th>
      </tr>
    );
    body = spec.metrics.map((metric, index) => (
      <tr className="last:[&>td]:border-b-0" key={`${metric.label}:${index}`}>
        <td className={cn(cell, "text-foreground")}>{metric.label}</td>
        <td className={cn(cell, number, "text-foreground")}>{metric.display}</td>
        <td className={cn(cell, number, "text-muted-foreground")}>{metric.delta || "–"}</td>
        <td className={cn(cell, "text-muted-foreground")}>{metric.note || "–"}</td>
      </tr>
    ));
  } else {
    const total =
      spec.type === "donut" ? (spec.series[0]?.values ?? []).reduce<number>((sum, value) => sum + (value ?? 0), 0) || 1 : 0;
    header = (
      <tr>
        <th className={head}>{spec.xLabel || (spec.type === "donut" ? "Segment" : "")}</th>
        {spec.series.map((series, index) => (
          <th className={cn(head, "text-end")} key={`${series.name}:${index}`}>
            <span className="inline-flex items-center gap-1.5">
              {spec.type !== "donut" && <Dot color={seriesColor(LIVE_PALETTE, index)} opacity={seriesOpacity(LIVE_PALETTE, index)} />}
              {spec.type === "donut" ? spec.yLabel || "Value" : series.name}
              {spec.type !== "donut" && unit && <span className="font-normal text-secondary-label">{unit}</span>}
            </span>
          </th>
        ))}
        {spec.type === "donut" && <th className={cn(head, "text-end")}>Share</th>}
      </tr>
    );
    body = spec.labels.map((label, row) => (
      <tr className="last:[&>td]:border-b-0" key={`${label}:${row}`}>
        <td className={cn(cell, "text-foreground")}>{label}</td>
        {spec.series.map((series, index) => (
          <td className={cn(cell, number, "text-foreground")} key={index}>
            {formatValue(series.values[row] ?? null)}
          </td>
        ))}
        {spec.type === "donut" && (
          <td className={cn(cell, number, "text-muted-foreground")}>
            {formatShare((spec.series[0]?.values[row] ?? 0) / total)}
          </td>
        )}
      </tr>
    ));
  }

  return (
    <div className="scroll-quiet mx-4 max-h-[22.5rem] overflow-auto rounded-xl border">
      <table className="w-full border-separate border-spacing-0">
        <thead className="sticky top-0 z-[1]">{header}</thead>
        <tbody>{body}</tbody>
      </table>
    </div>
  );
}

function DataView({ spec }: { spec: ChartSpec }) {
  const json = useMemo(() => chartSpecJson(spec), [spec]);
  return (
    <div className="relative mx-4 overflow-hidden rounded-xl border bg-code-surface">
      <CopyButton className="absolute end-2 top-2 z-[2] bg-code-surface" text={json} />
      <CodeSurface className="max-h-[22.5rem]" code={json} language="json" />
    </div>
  );
}

// ─────────────────────────────────── Frame ───────────────────────────────────

function ChartBody({ spec, view, fill = false }: { spec: ChartSpec; view: View; fill?: boolean }) {
  return (
    <div className={cn("flex min-h-0 flex-col", fill && "h-full")}>
      {(spec.title || spec.subtitle) && (
        <header className="px-4 pt-4 pb-3">
          {spec.title && (
            <h3 className={cn("text-balance font-semibold text-foreground leading-[1.25] tracking-[-0.02em]", fill ? "text-[1.25rem]" : "text-[1rem]")}>
              {spec.title}
            </h3>
          )}
          {spec.subtitle && <p className="mt-1 text-pretty text-[0.8125rem] text-muted-foreground leading-snug">{spec.subtitle}</p>}
        </header>
      )}
      <div className={cn("min-h-0 pb-4", !(spec.title || spec.subtitle) && "pt-4", fill && view === "chart" && "flex-1")}>
        {view === "table" ? (
          <DataTable spec={spec} />
        ) : view === "data" ? (
          <DataView spec={spec} />
        ) : spec.type === "comparison" ? (
          <MetricCards spec={spec} />
        ) : spec.type === "donut" ? (
          <DonutPlot fill={fill} spec={spec} />
        ) : (
          <CartesianPlot fill={fill} spec={spec} />
        )}
      </div>
      {spec.takeaway && (
        <p className="flex shrink-0 gap-3 border-t bg-secondary/45 px-4 py-3 text-[0.8125rem] text-foreground leading-relaxed">
          <span aria-hidden="true" className="my-0.5 w-[3px] shrink-0 rounded-full bg-highlight" />
          <span className="min-w-0 text-pretty">
            <span className="sr-only">Takeaway: </span>
            {spec.takeaway}
          </span>
        </p>
      )}
    </div>
  );
}

function ChartFrame({ spec }: { spec: ChartSpec }) {
  const [view, setView] = useState<View>("chart");
  const [expanded, setExpanded] = useState(false);
  const name = spec.title || TYPE_NAME[spec.type];

  return (
    <figure aria-label={name} className="not-prose my-4 overflow-hidden rounded-2xl border bg-card shadow-surface">
      <figcaption className="flex h-10 select-none items-center gap-2 border-b bg-code-header ps-3 pe-1.5">
        <TypeIcon className="size-4 shrink-0 text-primary" type={spec.type} />
        <span className="min-w-0 flex-1 truncate font-medium text-[0.8125rem] text-muted-foreground">
          {TYPE_NAME[spec.type]}
        </span>
        <Segmented label="Show" onChange={setView} options={VIEWS} value={view} />
        <div className="flex shrink-0 items-center">
          <HeaderAction iconOnly label="Download SVG" onClick={() => downloadChart(spec)}>
            <DownloadIcon aria-hidden="true" />
          </HeaderAction>
          <HeaderAction iconOnly label="Expand" onClick={() => setExpanded(true)}>
            <Maximize2Icon aria-hidden="true" />
          </HeaderAction>
        </div>
      </figcaption>

      <ChartBody spec={spec} view={view} />

      <Dialog onOpenChange={setExpanded} open={expanded}>
        <DialogPopup
          bottomStickOnMobile={false}
          className="h-[min(88vh,52rem)] max-w-[min(72rem,94vw)] overflow-hidden"
          showCloseButton={false}
        >
          <div className="flex h-11 shrink-0 items-center gap-2 border-b ps-4 pe-2">
            <TypeIcon className="size-4 shrink-0 text-primary" type={spec.type} />
            <DialogTitle className="min-w-0 flex-1 truncate font-medium text-sm">{name}</DialogTitle>
            <Segmented label="Show" onChange={setView} options={VIEWS} value={view} />
            <HeaderAction label="Download SVG" onClick={() => downloadChart(spec)}>
              <DownloadIcon aria-hidden="true" />
            </HeaderAction>
            <DialogClose
              aria-label="Close"
              className="flex size-7 items-center justify-center rounded-md text-muted-foreground outline-none transition-colors duration-150 hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
            >
              <XIcon aria-hidden="true" className="size-4" />
            </DialogClose>
          </div>
          <div className="min-h-0 flex-1 overflow-auto bg-card">
            {/* Mounted only while open, so a closed lightbox costs nothing. */}
            {expanded && <ChartBody fill spec={spec} view={view} />}
          </div>
        </DialogPopup>
      </Dialog>
    </figure>
  );
}

/** What stands in for a chart while its description is still being written. */
function BuildingCard({ code }: { code: string }) {
  const title = peekChartTitle(code);
  return (
    <figure className="not-prose my-4 overflow-hidden rounded-2xl border bg-card shadow-surface">
      <div className="studio-sky flex min-h-[8.5rem] flex-col justify-end gap-1 px-4 py-3.5">
        <svg aria-hidden="true" className="mb-auto h-9 w-24 text-primary/55" fill="none" viewBox="0 0 96 36">
          <path d="M2 30C16 28 22 22 32 20S50 24 60 14 80 6 94 4" stroke="currentColor" strokeLinecap="round" strokeWidth="2" />
          <path d="M2 34H94" stroke="currentColor" strokeOpacity="0.35" strokeWidth="1" />
        </svg>
        <p className="flex items-center gap-2 font-medium text-foreground text-sm">Building chart…</p>
        <p className="truncate text-muted-foreground text-xs">{title || "Laying out the numbers"}</p>
      </div>
    </figure>
  );
}

/**
 * A chart the assistant described as data in a `cloudless-chart` block, drawn by the app. The
 * frame switches between the chart, a table of the exact numbers and the data itself, saves the
 * chart as an SVG, and opens it larger.
 */
export const CloudlessChart = memo(function CloudlessChart({
  code,
  pending = false,
  fallback,
}: {
  code: string;
  /** The block is still being written. */
  pending?: boolean;
  /** Shown when the block is whole but cannot be read as a chart. */
  fallback: ReactNode;
}) {
  // Parsed once the block is whole, and only again if its text changes.
  const spec = useMemo(() => (pending ? null : parseChartSpec(code)), [code, pending]);
  if (pending) return <BuildingCard code={code} />;
  if (!spec) return <>{fallback}</>;
  return <ChartFrame spec={spec} />;
});
