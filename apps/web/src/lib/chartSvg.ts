/**
 * Lays a chart out and draws it as SVG markup. All of it is plain arithmetic on the chart and a
 * size, so the same code draws the chart in the conversation and the file that is saved, and it
 * can be checked without a browser.
 */
import {
  formatCompact,
  formatTicks,
  formatValue,
  niceScale,
  shortUnit,
  withUnit,
  type AxisScale,
  type ChartSpec,
} from "./chartSpec";

export interface ChartPalette {
  bg: string;
  surface: string;
  fg: string;
  muted: string;
  series: readonly string[];
  fontSans: string;
  fontMono: string;
  fontDisplay: string;
}

/** The palette while the chart sits in the app, where the theme can change under it. */
export const LIVE_PALETTE: ChartPalette = {
  bg: "var(--card)",
  surface: "var(--secondary)",
  fg: "var(--foreground)",
  muted: "var(--muted-foreground)",
  series: [
    "var(--chart-1)",
    "var(--chart-2)",
    "var(--chart-3)",
    "var(--chart-4)",
    "var(--chart-5)",
    "var(--chart-6)",
  ],
  fontSans: "var(--font-sans)",
  fontMono: "var(--font-mono)",
  fontDisplay: "var(--font-sans)",
};

export const seriesColor = (palette: ChartPalette, index: number): string =>
  palette.series[index % palette.series.length] ?? palette.fg;

/** Past the last palette colour the colours repeat, so the repeats are drawn lighter. */
export const seriesOpacity = (palette: ChartPalette, index: number): number =>
  index >= palette.series.length ? 0.55 : 1;

/** "Other" is not a category of its own, so it is drawn in the quiet text colour. */
export const sliceColor = (palette: ChartPalette, index: number, label: string): string =>
  label === "Other" ? palette.muted : seriesColor(palette, index);

const AXIS_SIZE = 11;

// ─────────────────────────────────── Text ───────────────────────────────────

const escapeXml = (value: string): string =>
  value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** A coordinate as text: finite, and short. */
const n = (value: number): string => (Number.isFinite(value) ? String(Math.round(value * 100) / 100) : "0");

/** How wide some text is likely to be. Fonts cannot be measured here, so this leans wide. */
export function textWidth(value: string, size: number, mono = false): number {
  if (mono) return value.length * size * 0.61;
  let units = 0;
  for (const ch of value) {
    if (/[iljtfI.,:;'|!\s]/.test(ch)) units += 0.32;
    else if (/[mwMW@%]/.test(ch)) units += 0.9;
    else if (/[A-Z]/.test(ch)) units += 0.68;
    else if (/[0-9]/.test(ch)) units += 0.62;
    else units += 0.56;
  }
  return units * size;
}

/** Shortens text with an ellipsis until it fits. */
export function fitText(value: string, maxWidth: number, size: number, mono = false): string {
  if (textWidth(value, size, mono) <= maxWidth) return value;
  let cut = value;
  while (cut.length > 1 && textWidth(`${cut}…`, size, mono) > maxWidth) cut = cut.slice(0, -1);
  return `${cut.trimEnd()}…`;
}

/** Breaks text into lines that fit, with an ellipsis if it runs past `maxLines`. */
export function wrapText(value: string, maxWidth: number, size: number, maxLines = 3): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of value.split(/\s+/).filter(Boolean)) {
    const next = line ? `${line} ${word}` : word;
    if (line && textWidth(next, size) > maxWidth) {
      lines.push(line);
      line = word;
    } else {
      line = next;
    }
  }
  if (line) lines.push(line);
  if (lines.length <= maxLines) return lines.map((entry) => fitText(entry, maxWidth, size));
  const kept = lines.slice(0, maxLines);
  kept[maxLines - 1] = fitText(`${kept[maxLines - 1]} …`, maxWidth, size);
  return kept;
}

// ─────────────────────────────────── Cartesian layout ───────────────────────────────────

export interface AxisLabel {
  index: number;
  text: string;
  x: number;
  anchor: "start" | "middle" | "end";
}

export interface CartesianLayout {
  kind: "cartesian";
  type: "line" | "area" | "bar";
  width: number;
  height: number;
  plot: { left: number; right: number; top: number; bottom: number };
  scale: AxisScale;
  ticks: { value: number; label: string; y: number }[];
  /** The centre of each label along the bottom. */
  xs: number[];
  /** The room each label has. */
  band: number;
  labels: AxisLabel[];
  baseline: number;
  yOf: (value: number) => number;
  bar: { width: number; gap: number };
}

function valueRange(spec: ChartSpec): { min: number; max: number } {
  let min = Infinity;
  let max = -Infinity;
  for (const series of spec.series) {
    for (const value of series.values) {
      if (value === null) continue;
      if (value < min) min = value;
      if (value > max) max = value;
    }
  }
  return Number.isFinite(min) ? { min, max } : { min: 0, max: 1 };
}

/**
 * Which labels fit along the bottom. Every label keeps its own width plus a gap, so two can never
 * touch: when they would, every second, third or fourth one is shown instead.
 */
export function thinLabels(
  labels: readonly string[],
  xs: readonly number[],
  band: number,
  bounds: { left: number; right: number },
  options: { cap: number; keepLast: boolean },
): AxisLabel[] {
  if (labels.length === 0) return [];
  const fitted = labels.map((label) => fitText(label, options.cap, AXIS_SIZE));
  const widest = fitted.reduce((most, label) => Math.max(most, textWidth(label, AXIS_SIZE)), 0);
  const step = Math.max(band, 1);
  const stride = Math.max(1, Math.ceil((widest + 12) / step));
  const picked: number[] = [];
  for (let index = 0; index < labels.length; index += stride) picked.push(index);
  const last = labels.length - 1;
  if (options.keepLast && stride > 1 && picked.at(-1) !== last) {
    // The latest point matters most on a trend, so it takes the place of a neighbour it would hit.
    const previous = picked.at(-1) ?? 0;
    if (((xs[last] ?? 0) - (xs[previous] ?? 0)) < widest + 12 && picked.length > 1) picked.pop();
    picked.push(last);
  }
  return picked.map((index) => {
    const label = fitted[index] ?? "";
    const half = textWidth(label, AXIS_SIZE) / 2;
    const x = xs[index] ?? 0;
    if (x - half < bounds.left) return { index, text: label, x: Math.max(bounds.left, x - half), anchor: "start" as const };
    if (x + half > bounds.right) return { index, text: label, x: Math.min(bounds.right, x + half), anchor: "end" as const };
    return { index, text: label, x, anchor: "middle" as const };
  });
}

export function layoutCartesian(spec: ChartSpec, width: number, height: number): CartesianLayout {
  const type = spec.type === "line" || spec.type === "area" ? spec.type : "bar";
  const count = spec.labels.length;
  const top = 10 + (spec.yLabel ? 20 : 0);
  const bottomMargin = 28 + (spec.xLabel ? 20 : 0);
  const bottom = Math.max(top + 40, height - bottomMargin);

  const { min, max } = valueRange(spec);
  // A line that only moves between 98 and 102 is drawn close up. Bars and areas grow from zero.
  const sameSign = min >= 0 || max <= 0;
  const narrow = sameSign && max - min < 0.45 * Math.max(Math.abs(max), Math.abs(min));
  const includeZero = type !== "line" || !narrow;
  const target = Math.max(2, Math.min(6, Math.floor((bottom - top) / 46)));
  const scale = niceScale(min, max, target, includeZero);
  const tickLabels = formatTicks(scale);

  const widestTick = tickLabels.reduce((most, label) => Math.max(most, textWidth(label, AXIS_SIZE, true)), 0);
  const left = Math.min(Math.max(30, Math.ceil(widestTick) + 14), Math.max(30, width * 0.3));
  const right = Math.max(left + 40, width - 14);
  const plotWidth = right - left;

  const span = scale.max - scale.min || 1;
  const yOf = (value: number): number => bottom - ((value - scale.min) / span) * (bottom - top);
  const ticks = scale.ticks.map((value, index) => ({ value, label: tickLabels[index] ?? "", y: yOf(value) }));

  let xs: number[];
  let band: number;
  if (type === "bar" || count <= 1) {
    band = plotWidth / Math.max(count, 1);
    xs = Array.from({ length: count }, (_unused, index) => left + band * (index + 0.5));
  } else {
    const inset = Math.min(16, plotWidth / (count - 1) / 2);
    band = (plotWidth - inset * 2) / (count - 1);
    xs = Array.from({ length: count }, (_unused, index) => left + inset + band * index);
  }

  const groups = Math.max(spec.series.length, 1);
  const gap = groups > 1 ? Math.min(3, band * 0.04) : 0;
  const barWidth = Math.max(1, Math.min(56, (band * (groups > 1 ? 0.78 : 0.62) - gap * (groups - 1)) / groups));

  const labels = thinLabels(spec.labels, xs, band, { left: 2, right: width - 2 }, {
    cap: type === "bar" ? Math.max(48, Math.min(130, band - 10)) : 96,
    keepLast: type !== "bar",
  });

  const baseline = yOf(Math.max(scale.min, Math.min(scale.max, 0)));
  return {
    kind: "cartesian",
    type,
    width,
    height,
    plot: { left, right, top, bottom },
    scale,
    ticks,
    xs,
    band,
    labels,
    baseline,
    yOf,
    bar: { width: barWidth, gap },
  };
}

/** The label nearest a horizontal position, for hover and touch. */
export function nearestIndex(layout: CartesianLayout, x: number): number {
  let best = -1;
  let distance = Infinity;
  layout.xs.forEach((at, index) => {
    const away = Math.abs(at - x);
    if (away < distance) {
      distance = away;
      best = index;
    }
  });
  return best;
}

// ─────────────────────────────────── Cartesian drawing ───────────────────────────────────

type XY = readonly [number, number];

/** A smooth curve through the points that never overshoots them (monotone cubic). */
export function smoothPath(points: readonly XY[]): string {
  const first = points[0];
  if (!first) return "";
  if (points.length < 3) return points.map(([x, y], index) => `${index === 0 ? "M" : "L"}${n(x)},${n(y)}`).join("");
  const count = points.length;
  const dx: number[] = [];
  const slope: number[] = [];
  for (let i = 0; i < count - 1; i += 1) {
    const [x0, y0] = points[i]!;
    const [x1, y1] = points[i + 1]!;
    dx.push(x1 - x0 || 1e-6);
    slope.push((y1 - y0) / (x1 - x0 || 1e-6));
  }
  const tangent: number[] = [slope[0]!];
  for (let i = 1; i < count - 1; i += 1) {
    const before = slope[i - 1]!;
    const after = slope[i]!;
    if (before * after <= 0) {
      tangent.push(0);
    } else {
      const total = dx[i - 1]! + dx[i]!;
      tangent.push((3 * total) / ((total + dx[i]!) / before + (total + dx[i - 1]!) / after));
    }
  }
  tangent.push(slope[count - 2]!);
  let path = `M${n(first[0])},${n(first[1])}`;
  for (let i = 0; i < count - 1; i += 1) {
    const [x0, y0] = points[i]!;
    const [x1, y1] = points[i + 1]!;
    const third = dx[i]! / 3;
    path += `C${n(x0 + third)},${n(y0 + tangent[i]! * third)} ${n(x1 - third)},${n(y1 - tangent[i + 1]! * third)} ${n(x1)},${n(y1)}`;
  }
  return path;
}

/** Runs of points with no gap between them. */
function segments(values: readonly (number | null)[], layout: CartesianLayout): XY[][] {
  const runs: XY[][] = [];
  let run: XY[] = [];
  values.forEach((value, index) => {
    if (value === null) {
      if (run.length > 0) runs.push(run);
      run = [];
    } else {
      run.push([layout.xs[index] ?? 0, layout.yOf(value)]);
    }
  });
  if (run.length > 0) runs.push(run);
  return runs;
}

function barPath(x: number, width: number, from: number, to: number): string {
  const up = to <= from;
  const height = Math.max(Math.abs(from - to), 1);
  const tip = up ? from - height : from + height;
  const radius = Math.min(4, width / 2, height);
  const turn = up ? radius : -radius;
  return (
    `M${n(x)},${n(from)}V${n(tip + turn)}Q${n(x)},${n(tip)} ${n(x + radius)},${n(tip)}` +
    `H${n(x + width - radius)}Q${n(x + width)},${n(tip)} ${n(x + width)},${n(tip + turn)}V${n(from)}Z`
  );
}

function pointMarker(x: number, y: number, r: number, seriesIndex: number, fill: string, stroke: string, strokeWidth: number): string {
  const shape = seriesIndex % 4;
  if (shape === 1) {
    const s = r * 1.7;
    return `<rect x="${n(x - s / 2)}" y="${n(y - s / 2)}" width="${n(s)}" height="${n(s)}" rx="1" fill="${fill}" stroke="${stroke}" stroke-width="${strokeWidth}"/>`;
  }
  if (shape === 2) {
    const d = r * 1.25;
    return `<polygon points="${n(x)},${n(y - d)} ${n(x + d)},${n(y)} ${n(x)},${n(y + d)} ${n(x - d)},${n(y)}" fill="${fill}" stroke="${stroke}" stroke-width="${strokeWidth}"/>`;
  }
  if (shape === 3) {
    const h = r * 1.3;
    const w = r * 1.25;
    return `<polygon points="${n(x)},${n(y - h)} ${n(x + w)},${n(y + h * 0.85)} ${n(x - w)},${n(y + h * 0.85)}" fill="${fill}" stroke="${stroke}" stroke-width="${strokeWidth}"/>`;
  }
  return `<circle cx="${n(x)}" cy="${n(y)}" r="${n(r)}" fill="${fill}" stroke="${stroke}" stroke-width="${strokeWidth}"/>`;
}

export interface DrawOptions {
  /** The label being pointed at, or -1. */
  active?: number;
  /** Makes gradient ids unique when several charts share a page. */
  id?: string;
}

function axisText(palette: ChartPalette): string {
  return `font-family="${escapeXml(palette.fontSans)}" font-size="${AXIS_SIZE}" fill="${palette.muted}"`;
}

export function drawCartesian(
  spec: ChartSpec,
  layout: CartesianLayout,
  palette: ChartPalette,
  options: DrawOptions = {},
): string {
  const { plot, type } = layout;
  const active = options.active ?? -1;
  const id = options.id ?? "chart";
  const out: string[] = [];

  if (type === "area") {
    out.push("<defs>");
    spec.series.forEach((_series, index) => {
      const color = seriesColor(palette, index);
      out.push(
        `<linearGradient id="${id}-fill-${index}" gradientUnits="userSpaceOnUse" x1="0" x2="0" y1="${n(plot.top)}" y2="${n(plot.bottom)}">` +
          `<stop offset="0" stop-color="${color}" stop-opacity="${spec.series.length > 2 ? 0.2 : 0.3}"/>` +
          `<stop offset="1" stop-color="${color}" stop-opacity="0.02"/></linearGradient>`,
      );
    });
    out.push("</defs>");
  }

  if (spec.yLabel) {
    out.push(`<text x="2" y="12" ${axisText(palette)} font-weight="500">${escapeXml(fitText(spec.yLabel, layout.width - 8, AXIS_SIZE))}</text>`);
  }

  // Hairlines sit on half pixels so they stay one pixel wide.
  for (const tick of layout.ticks) {
    const y = Math.round(tick.y) + 0.5;
    const zero = tick.value === 0 && layout.scale.min < 0;
    out.push(
      `<line x1="${n(plot.left)}" x2="${n(plot.right)}" y1="${y}" y2="${y}" stroke="${palette.fg}" stroke-opacity="${zero ? 0.34 : 0.09}" stroke-width="1" shape-rendering="crispEdges"/>`,
      `<text x="${n(plot.left - 8)}" y="${n(tick.y)}" dy="0.34em" text-anchor="end" font-family="${escapeXml(palette.fontMono)}" font-size="${AXIS_SIZE}" fill="${palette.muted}" style="font-variant-numeric:tabular-nums">${escapeXml(tick.label)}</text>`,
    );
  }

  if (type === "bar") {
    const groups = spec.series.length;
    const groupWidth = groups * layout.bar.width + (groups - 1) * layout.bar.gap;
    if (active >= 0 && layout.xs[active] !== undefined) {
      const width = Math.min(layout.band, groupWidth + 18);
      out.push(
        `<rect x="${n(layout.xs[active] - width / 2)}" y="${n(plot.top)}" width="${n(width)}" height="${n(plot.bottom - plot.top)}" rx="6" fill="${palette.fg}" fill-opacity="0.055"/>`,
      );
    }
    spec.series.forEach((series, at) => {
      const color = seriesColor(palette, at);
      series.values.forEach((value, index) => {
        if (value === null) return;
        const x = (layout.xs[index] ?? 0) - groupWidth / 2 + at * (layout.bar.width + layout.bar.gap);
        const opacity = seriesOpacity(palette, at) * (active >= 0 && active !== index ? 0.4 : 1);
        out.push(`<path d="${barPath(x, layout.bar.width, layout.baseline, layout.yOf(value))}" fill="${color}"${opacity < 1 ? ` fill-opacity="${n(opacity)}"` : ""}/>`);
      });
    });
  } else {
    if (active >= 0 && layout.xs[active] !== undefined) {
      const x = Math.round(layout.xs[active]) + 0.5;
      out.push(`<line x1="${x}" x2="${x}" y1="${n(plot.top)}" y2="${n(plot.bottom)}" stroke="${palette.fg}" stroke-opacity="0.32" stroke-width="1" shape-rendering="crispEdges"/>`);
    }
    const showDots = spec.labels.length <= 14;
    spec.series.forEach((series, at) => {
      const color = seriesColor(palette, at);
      const runs = segments(series.values, layout);
      if (type === "area") {
        for (const run of runs) {
          const start = run[0];
          const end = run.at(-1);
          if (!start || !end || run.length < 2) continue;
          out.push(`<path d="${smoothPath(run)}L${n(end[0])},${n(layout.baseline)}L${n(start[0])},${n(layout.baseline)}Z" fill="url(#${id}-fill-${at})"/>`);
        }
      }
      for (const run of runs) {
        if (run.length > 1) {
          const dash = at >= palette.series.length ? ' stroke-dasharray="5 4"' : "";
          out.push(`<path d="${smoothPath(run)}" fill="none" stroke="${color}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"${dash}/>`);
        }
        for (const [x, y] of run) {
          if (showDots || run.length === 1) {
            out.push(pointMarker(x, y, 2.75, at, color, palette.bg, 1.5));
          }
        }
      }
    });
    if (active >= 0) {
      spec.series.forEach((series, at) => {
        const value = series.values[active];
        if (value === null || value === undefined) return;
        out.push(pointMarker(layout.xs[active] ?? 0, layout.yOf(value), 4.5, at, seriesColor(palette, at), palette.bg, 2));
      });
    }
  }

  const labelY = plot.bottom + 18;
  for (const label of layout.labels) {
    const on = label.index === active;
    out.push(
      `<text x="${n(label.x)}" y="${n(labelY)}" text-anchor="${label.anchor}" font-family="${escapeXml(palette.fontSans)}" font-size="${AXIS_SIZE}" fill="${on ? palette.fg : palette.muted}">${escapeXml(label.text)}</text>`,
    );
  }
  if (spec.xLabel) {
    out.push(
      `<text x="${n((plot.left + plot.right) / 2)}" y="${n(plot.bottom + 38)}" text-anchor="middle" ${axisText(palette)} font-weight="500">${escapeXml(fitText(spec.xLabel, plot.right - plot.left, AXIS_SIZE))}</text>`,
    );
  }
  return out.join("");
}

// ─────────────────────────────────── Donut ───────────────────────────────────

export interface DonutSlice {
  label: string;
  value: number;
  share: number;
  start: number;
  end: number;
}

export interface DonutLayout {
  kind: "donut";
  size: number;
  radius: number;
  inner: number;
  total: number;
  slices: DonutSlice[];
}

export function layoutDonut(spec: ChartSpec, size: number): DonutLayout {
  const values = spec.series[0]?.values ?? [];
  const entries = spec.labels
    .map((label, index) => ({ label, value: values[index] ?? 0 }))
    .filter((entry) => entry.value > 0);
  const total = entries.reduce((sum, entry) => sum + entry.value, 0) || 1;
  const radius = Math.max(20, size / 2 - 7);
  let angle = -Math.PI / 2;
  const slices = entries.map((entry) => {
    const share = entry.value / total;
    const start = angle;
    angle += share * Math.PI * 2;
    return { ...entry, share, start, end: angle };
  });
  return { kind: "donut", size, radius, inner: radius * 0.66, total, slices };
}

function ringPath(cx: number, cy: number, outer: number, inner: number, start: number, end: number): string {
  const point = (radius: number, angle: number) => `${n(cx + radius * Math.cos(angle))},${n(cy + radius * Math.sin(angle))}`;
  if (end - start >= Math.PI * 2 - 1e-4) {
    // A full circle cannot be drawn as one arc.
    const half = start + Math.PI;
    return (
      `M${point(outer, start)}A${n(outer)},${n(outer)} 0 1 1 ${point(outer, half)}A${n(outer)},${n(outer)} 0 1 1 ${point(outer, start)}Z` +
      `M${point(inner, start)}A${n(inner)},${n(inner)} 0 1 0 ${point(inner, half)}A${n(inner)},${n(inner)} 0 1 0 ${point(inner, start)}Z`
    );
  }
  const large = end - start > Math.PI ? 1 : 0;
  return (
    `M${point(outer, start)}A${n(outer)},${n(outer)} 0 ${large} 1 ${point(outer, end)}` +
    `L${point(inner, end)}A${n(inner)},${n(inner)} 0 ${large} 0 ${point(inner, start)}Z`
  );
}

export const formatShare = (share: number): string => {
  const percent = share * 100;
  return `${percent >= 10 || percent === 0 ? Math.round(percent) : Math.round(percent * 10) / 10}%`;
};

export function drawDonut(
  spec: ChartSpec,
  layout: DonutLayout,
  palette: ChartPalette,
  options: DrawOptions = {},
): string {
  const active = options.active ?? -1;
  const centre = layout.size / 2;
  const unit = shortUnit(spec.yLabel);
  const out: string[] = [];
  // A sliver of the card colour between slices, drawn as a gap in the angle.
  const gap = layout.slices.length > 1 ? 0.014 : 0;
  layout.slices.forEach((slice, index) => {
    const on = index === active;
    const pad = Math.min(gap, (slice.end - slice.start) / 4);
    out.push(
      `<path fill-rule="evenodd" d="${ringPath(centre, centre, layout.radius + (on ? 4 : 0), layout.inner, slice.start + pad, slice.end - pad)}" fill="${sliceColor(palette, index, slice.label)}"${active >= 0 && !on ? ' fill-opacity="0.38"' : seriesOpacity(palette, index) < 1 ? ' fill-opacity="0.55"' : ""}/>`,
    );
  });
  const picked = layout.slices[active];
  const figure = picked ? formatShare(picked.share) : withUnit(formatCompact(layout.total), unit);
  const caption = picked ? picked.label : "Total";
  const room = layout.inner * 2 - 16;
  const figureSize = Math.max(14, Math.min(26, (room / Math.max(figure.length, 1)) * 1.5));
  out.push(
    `<text x="${n(centre)}" y="${n(centre)}" dy="-0.05em" text-anchor="middle" font-family="${escapeXml(palette.fontMono)}" font-size="${n(figureSize)}" font-weight="600" fill="${palette.fg}" style="font-variant-numeric:tabular-nums">${escapeXml(figure)}</text>`,
    `<text x="${n(centre)}" y="${n(centre + figureSize * 0.5 + 12)}" text-anchor="middle" font-family="${escapeXml(palette.fontSans)}" font-size="11.5" fill="${palette.muted}">${escapeXml(fitText(caption, room, 11.5))}</text>`,
  );
  return out.join("");
}

// ─────────────────────────────────── A file that stands alone ───────────────────────────────────

const EXPORT_WIDTH = 960;
const EXPORT_PAD = 44;

function legendRows(
  names: readonly string[],
  palette: ChartPalette,
  x: number,
  y: number,
  maxWidth: number,
): { markup: string; height: number } {
  if (names.length < 2) return { markup: "", height: 0 };
  const out: string[] = [];
  let cursor = 0;
  let row = 0;
  names.forEach((name, index) => {
    const label = fitText(name, 220, 13);
    const width = 16 + textWidth(label, 13) + 22;
    if (cursor > 0 && cursor + width > maxWidth) {
      cursor = 0;
      row += 1;
    }
    out.push(
      `<circle cx="${n(x + cursor + 5)}" cy="${n(y + row * 24 - 4.5)}" r="4.5" fill="${seriesColor(palette, index)}"/>`,
      `<text x="${n(x + cursor + 16)}" y="${n(y + row * 24)}" font-family="${escapeXml(palette.fontSans)}" font-size="13" fill="${palette.fg}">${escapeXml(label)}</text>`,
    );
    cursor += width;
  });
  return { markup: out.join(""), height: (row + 1) * 24 + 10 };
}

function drawMetricCards(spec: ChartSpec, palette: ChartPalette, x: number, y: number, width: number): { markup: string; height: number } {
  const count = spec.metrics.length;
  const columns = count === 4 ? 2 : Math.min(count, 3);
  const gapSize = 16;
  const cardWidth = (width - gapSize * (columns - 1)) / columns;
  const cardHeight = 132;
  const out: string[] = [];
  spec.metrics.forEach((metric, index) => {
    const left = x + (index % columns) * (cardWidth + gapSize);
    const top = y + Math.floor(index / columns) * (cardHeight + gapSize);
    const inner = cardWidth - 40;
    const figure = fitText(metric.display, inner, 34);
    out.push(
      `<rect x="${n(left)}" y="${n(top)}" width="${n(cardWidth)}" height="${cardHeight}" rx="14" fill="${palette.surface}" stroke="${palette.fg}" stroke-opacity="0.08"/>`,
      `<rect x="${n(left + 20)}" y="${n(top + 22)}" width="18" height="3" rx="1.5" fill="${seriesColor(palette, index)}"/>`,
      `<text x="${n(left + 20)}" y="${n(top + 46)}" font-family="${escapeXml(palette.fontSans)}" font-size="12.5" font-weight="500" fill="${palette.muted}">${escapeXml(fitText(metric.label, inner, 12.5))}</text>`,
      `<text x="${n(left + 20)}" y="${n(top + 88)}" font-family="${escapeXml(palette.fontMono)}" font-size="28" font-weight="500" fill="${palette.fg}">${escapeXml(figure)}</text>`,
    );
    const tail = [metric.delta, metric.note].filter(Boolean).join("   ");
    if (tail) {
      out.push(
        `<text x="${n(left + 20)}" y="${n(top + 112)}" font-family="${escapeXml(palette.fontSans)}" font-size="12" fill="${palette.muted}">${escapeXml(fitText(tail, inner, 12))}</text>`,
      );
    }
  });
  const rows = Math.ceil(count / columns);
  return { markup: out.join(""), height: rows * cardHeight + (rows - 1) * gapSize };
}

/** The whole chart as one SVG file: title, legend, plot and takeaway, with every colour written out. */
export function renderStandaloneChart(spec: ChartSpec, palette: ChartPalette): string {
  const width = EXPORT_WIDTH;
  const inner = width - EXPORT_PAD * 2;
  const out: string[] = [];
  let y = EXPORT_PAD;

  if (spec.title) {
    const lines = wrapText(spec.title, inner, 28, 2);
    lines.forEach((line, index) => {
      out.push(`<text x="${EXPORT_PAD}" y="${y + 22 + index * 30}" font-family="${escapeXml(palette.fontSans)}" font-size="22" font-weight="600" fill="${palette.fg}">${escapeXml(line)}</text>`);
    });
    y += lines.length * 30 + 4;
  }
  if (spec.subtitle) {
    const lines = wrapText(spec.subtitle, inner, 14.5, 2);
    lines.forEach((line, index) => {
      out.push(`<text x="${EXPORT_PAD}" y="${y + 16 + index * 21}" font-family="${escapeXml(palette.fontSans)}" font-size="14.5" fill="${palette.muted}">${escapeXml(line)}</text>`);
    });
    y += lines.length * 21 + 6;
  }
  if (spec.title || spec.subtitle) y += 18;

  if (spec.type === "comparison") {
    const cards = drawMetricCards(spec, palette, EXPORT_PAD, y, inner);
    out.push(cards.markup);
    y += cards.height;
  } else if (spec.type === "donut") {
    const size = 300;
    const layout = layoutDonut(spec, size);
    out.push(`<g transform="translate(${EXPORT_PAD + 10},${y})">${drawDonut(spec, layout, palette)}</g>`);
    const unit = shortUnit(spec.yLabel);
    const listX = EXPORT_PAD + size + 70;
    const listWidth = width - EXPORT_PAD - listX;
    const rowHeight = Math.min(36, (size - 8) / Math.max(layout.slices.length, 1));
    const listTop = y + (size - rowHeight * layout.slices.length) / 2;
    layout.slices.forEach((slice, index) => {
      const rowY = listTop + index * rowHeight + rowHeight / 2;
      const share = formatShare(slice.share);
      const figure = withUnit(formatValue(slice.value), unit);
      const figureWidth = textWidth(figure, 13, true) + 64;
      out.push(
        `<circle cx="${n(listX + 5)}" cy="${n(rowY - 4.5)}" r="5" fill="${sliceColor(palette, index, slice.label)}"${seriesOpacity(palette, index) < 1 ? ' fill-opacity="0.55"' : ""}/>`,
        `<text x="${n(listX + 20)}" y="${n(rowY)}" font-family="${escapeXml(palette.fontSans)}" font-size="14" fill="${palette.fg}">${escapeXml(fitText(slice.label, listWidth - figureWidth - 28, 14))}</text>`,
        `<text x="${n(listX + listWidth - 56)}" y="${n(rowY)}" text-anchor="end" font-family="${escapeXml(palette.fontMono)}" font-size="13" fill="${palette.muted}">${escapeXml(figure)}</text>`,
        `<text x="${n(listX + listWidth)}" y="${n(rowY)}" text-anchor="end" font-family="${escapeXml(palette.fontMono)}" font-size="13" font-weight="600" fill="${palette.fg}">${escapeXml(share)}</text>`,
      );
    });
    y += size;
  } else {
    const legend = legendRows(spec.series.map((series) => series.name), palette, EXPORT_PAD, y + 12, inner);
    out.push(legend.markup);
    y += legend.height;
    const plotHeight = 420;
    const layout = layoutCartesian(spec, inner, plotHeight);
    out.push(`<g transform="translate(${EXPORT_PAD},${y})">${drawCartesian(spec, layout, palette, { id: "export" })}</g>`);
    y += plotHeight;
  }

  if (spec.takeaway) {
    y += 26;
    const lines = wrapText(spec.takeaway, inner - 48, 14.5, 3);
    const boxHeight = lines.length * 22 + 26;
    out.push(
      `<rect x="${EXPORT_PAD}" y="${y}" width="${inner}" height="${boxHeight}" rx="12" fill="${palette.surface}"/>`,
      `<rect x="${EXPORT_PAD + 18}" y="${y + 16}" width="3" height="${boxHeight - 32}" rx="1.5" fill="${seriesColor(palette, 1)}"/>`,
    );
    lines.forEach((line, index) => {
      out.push(`<text x="${EXPORT_PAD + 34}" y="${y + 31 + index * 22}" font-family="${escapeXml(palette.fontSans)}" font-size="14.5" fill="${palette.fg}">${escapeXml(line)}</text>`);
    });
    y += boxHeight;
  }

  const height = Math.round(y + EXPORT_PAD);
  const label = escapeXml(spec.title || "Chart");
  return (
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${label}">` +
    `<title>${label}</title>` +
    `<rect width="${width}" height="${height}" rx="22" fill="${palette.bg}"/>` +
    out.join("") +
    `</svg>\n`
  );
}
