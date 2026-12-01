/**
 * Reads a `cloudless-chart` block: a small JSON description of a chart that a model writes instead
 * of hand-placing SVG coordinates. Local models are loose with JSON, so everything here forgives
 * what can be forgiven and turns the rest into `null`, which the caller shows as plain code.
 *
 * Nothing in this file touches the DOM.
 */

export type ChartType = "line" | "area" | "bar" | "donut" | "comparison";

export interface ChartSeries {
  name: string;
  /** One value per label. A gap in the data is `null`. */
  values: (number | null)[];
}

export interface ChartMetric {
  label: string;
  /** What is printed large, for example "1,800 GW" or "98%". */
  display: string;
  value: number | null;
  /** A change against something, for example "+12%". Empty when there is none. */
  delta: string;
  trend: "up" | "down" | "flat" | null;
  note: string;
}

export interface ChartSpec {
  type: ChartType;
  title: string;
  subtitle: string;
  xLabel: string;
  yLabel: string;
  labels: string[];
  series: ChartSeries[];
  /** Only for `comparison`. */
  metrics: ChartMetric[];
  takeaway: string;
}

/** The fence languages that mean "this is a chart description". */
export const CHART_LANGUAGES: ReadonlySet<string> = new Set([
  "cloudless-chart",
  "cloudless_chart",
  "cloudlesschart",
  "chart",
]);

export const isChartLanguage = (language: string): boolean => CHART_LANGUAGES.has(language.toLowerCase());

const MAX_SERIES = 8;
const MAX_POINTS = 240;
const MAX_SLICES = 8;
const MAX_METRICS = 8;

// ─────────────────────────────────── Lenient JSON ───────────────────────────────────

const OPENING_QUOTES = new Set(['"', "'", "“", "”", "‘", "’"]);
const JSON_NUMBER = /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
const LITERALS: Record<string, string> = {
  true: "true",
  false: "false",
  null: "null",
  none: "null",
  undefined: "null",
  nan: "null",
};

function closingQuote(open: string): string {
  if (open === "“") return "”";
  if (open === "‘") return "’";
  return open;
}

/** The brackets still open at the end of `text`, as the characters that would close them. */
function closers(text: string): string {
  const stack: string[] = [];
  let inString = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (ch === "\\") i += 1;
      else if (ch === '"') inString = false;
    } else if (ch === '"') inString = true;
    else if (ch === "{") stack.push("}");
    else if (ch === "[") stack.push("]");
    else if (ch === "}" || ch === "]") stack.pop();
  }
  return (inString ? '"' : "") + stack.reverse().join("");
}

/**
 * Rewrites almost-JSON as JSON: single and curly quotes, bare keys, comments, trailing and missing
 * commas, Python literals and bare words such as `45%`.
 */
function repairJson(source: string): string {
  let out = "";
  const length = source.length;
  let i = 0;

  const lastSignificant = (): string => {
    for (let k = out.length - 1; k >= 0; k -= 1) {
      const ch = out[k]!;
      if (ch !== " " && ch !== "\n" && ch !== "\t") return ch;
    }
    return "";
  };
  /** Two values in a row with nothing between them: the comma was left out. */
  const beforeValue = () => {
    if (/["}\]0-9el]/.test(lastSignificant())) out += ",";
  };
  const dropTrailingComma = () => {
    const trimmed = out.trimEnd();
    if (trimmed.endsWith(",")) out = trimmed.slice(0, -1);
  };

  while (i < length) {
    const ch = source[i]!;

    if (OPENING_QUOTES.has(ch)) {
      const close = closingQuote(ch);
      let text = "";
      let j = i + 1;
      while (j < length) {
        const c = source[j]!;
        if (c === "\\") {
          const next = source[j + 1];
          if (next === undefined) {
            j += 1;
            break;
          }
          text += next === "'" ? "'" : /["\\/bfnrtu]/.test(next) ? c + next : next;
          j += 2;
          continue;
        }
        if (c === close || (ch !== "'" && ch !== '"' && c === '"')) {
          j += 1;
          break;
        }
        if (c === '"') text += '\\"';
        else if (c === "\n") text += "\\n";
        else if (c === "\t") text += "\\t";
        else if (c >= " ") text += c;
        j += 1;
      }
      beforeValue();
      out += `"${text}"`;
      i = j;
      continue;
    }

    if (ch === "/" && source[i + 1] === "/") {
      while (i < length && source[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      const end = source.indexOf("*/", i + 2);
      i = end === -1 ? length : end + 2;
      continue;
    }

    if (ch === "{" || ch === "[") {
      beforeValue();
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "}" || ch === "]") {
      dropTrailingComma();
      out += ch;
      i += 1;
      continue;
    }
    if (ch === ",") {
      // `[1,,2]` and `{,` are never meant.
      if (!/[,{[]/.test(lastSignificant()) && lastSignificant() !== "") out += ",";
      i += 1;
      continue;
    }
    if (ch === ":" || ch === " " || ch === "\n" || ch === "\t" || ch === "\r") {
      out += ch === "\r" ? "" : ch;
      i += 1;
      continue;
    }

    // A bare word: a key, a number, a literal, or text that should have been quoted.
    let j = i;
    while (j < length && !/[\s,:{}[\]"']/.test(source[j]!)) j += 1;
    if (j === i) {
      i += 1;
      continue;
    }
    const word = source.slice(i, j);
    let after = j;
    while (after < length && /\s/.test(source[after]!)) after += 1;
    beforeValue();
    if (source[after] === ":") {
      out += JSON.stringify(word);
    } else {
      const number = word.replace(/^\+/, "").replace(/_/g, "").replace(/^(-?)\./, "$10.").replace(/\.$/, "");
      const literal = LITERALS[word.toLowerCase()];
      if (literal) out += literal;
      else if (JSON_NUMBER.test(number)) out += number;
      else out += JSON.stringify(word);
    }
    i = j;
  }
  return out;
}

/** The text from the first bracket on, without a wrapping code fence. */
function isolate(source: string): string {
  let text = source.replace(/^\uFEFF/, "").trim();
  text = text.replace(/^(?:`{3,}|~{3,})[^\n]*\n/, "").replace(/\n?(?:`{3,}|~{3,})\s*$/, "");
  const firstObject = text.indexOf("{");
  const firstArray = text.indexOf("[");
  const start =
    firstObject === -1 ? firstArray : firstArray === -1 ? firstObject : Math.min(firstObject, firstArray);
  return start === -1 ? "" : text.slice(start);
}

function tryParse(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/** Parses JSON the way a forgiving reader would. `undefined` means there was nothing usable. */
export function parseLooseJson(source: string): unknown {
  const whole = isolate(source);
  if (!whole) return undefined;
  // Anything written after the last closing bracket is commentary.
  const end = Math.max(whole.lastIndexOf("}"), whole.lastIndexOf("]"));
  const body = end > 0 ? whole.slice(0, end + 1) : whole;
  const strict = tryParse(body);
  if (strict !== undefined) return strict;
  const repaired = repairJson(body);
  if (closers(repaired) === "") {
    const parsed = tryParse(repaired);
    if (parsed !== undefined) return parsed;
  }
  // A reply cut off mid-way: close what is open, dropping the unfinished last entry if need be.
  let candidate = repairJson(whole);
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const trimmed = candidate.replace(/[\s,:]+$/, "");
    const parsed = tryParse(trimmed + closers(trimmed));
    if (parsed !== undefined) return parsed;
    const cut = trimmed.lastIndexOf(",");
    if (cut <= 0) return undefined;
    candidate = trimmed.slice(0, cut);
  }
  return undefined;
}

// ─────────────────────────────────── Reading values ───────────────────────────────────

type Dict = Record<string, unknown>;

const isDict = (value: unknown): value is Dict =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const MAGNITUDE: Record<string, number> = { k: 1e3, m: 1e6, b: 1e9, bn: 1e9, t: 1e12 };

/** A number from whatever was written: `1800`, `"1,800"`, `"$1.2B"`, `"45%"`, `"−3"`. */
export function toNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string") return null;
  const text = value.replace(/[−–]/g, "-").replace(/(\d)[,_   ](?=\d{3}\b)/g, "$1");
  const match = /(-?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?)\s*(bn|[kmbt])?\b/i.exec(text);
  if (!match?.[1]) return null;
  const number = Number(match[1]);
  if (!Number.isFinite(number)) return null;
  const scale = match[2] ? MAGNITUDE[match[2].toLowerCase()] : undefined;
  // "5 months" is five, not five million: a magnitude letter only counts when it ends the word.
  // The product is worked out here, so its float noise is rounded away: "8.2M" is 8,200,000.
  const scaled =
    scale && new RegExp(`${match[2]}(?![a-z])`, "i").test(text.slice(match.index))
      ? Number((number * scale).toPrecision(15))
      : number;
  return Number.isFinite(scaled) ? scaled : null;
}

function text(value: unknown, limit = 160): string {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value !== "string") return "";
  const clean = value.replace(/\s+/g, " ").trim();
  return clean.length > limit ? `${clean.slice(0, limit - 1).trimEnd()}…` : clean;
}

/** The first of `keys` that holds something, matched without regard to case, `_` or `-`. */
function pick(source: Dict, ...keys: string[]): unknown {
  const wanted = keys.map((key) => key.toLowerCase().replace(/[_-]/g, ""));
  for (const want of wanted) {
    for (const [key, value] of Object.entries(source)) {
      if (value === null || value === undefined || value === "") continue;
      if (key.toLowerCase().replace(/[_-]/g, "") === want) return value;
    }
  }
  return undefined;
}

const LABEL_KEYS = ["label", "name", "category", "x", "year", "date", "month", "quarter", "period", "key", "title"];
const VALUE_KEYS = ["value", "y", "count", "amount", "total", "val"];

function axisText(value: unknown): string {
  if (isDict(value)) return text(pick(value, "label", "title", "name", "unit"), 60);
  return text(value, 60);
}

function readLabels(raw: Dict): string[] {
  let source = pick(raw, "labels", "categories", "x", "xLabels", "xAxis", "xValues");
  if (isDict(source)) source = pick(source, "labels", "categories", "data", "values");
  if (!Array.isArray(source)) return [];
  return source.map((entry) => (isDict(entry) ? text(pick(entry, ...LABEL_KEYS), 60) : text(entry, 60)));
}

interface Point {
  label: string;
  value: number | null;
}

function readPoint(entry: unknown): Point {
  if (Array.isArray(entry)) {
    return entry.length >= 2
      ? { label: text(entry[0], 60), value: toNumber(entry[1]) }
      : { label: "", value: toNumber(entry[0]) };
  }
  if (isDict(entry)) {
    return { label: text(pick(entry, ...LABEL_KEYS), 60), value: toNumber(pick(entry, ...VALUE_KEYS)) };
  }
  return { label: "", value: toNumber(entry) };
}

interface RawSeries {
  name: string;
  points: Point[];
}

function readSeriesEntry(entry: unknown, index: number): RawSeries | null {
  if (Array.isArray(entry)) return { name: "", points: entry.map(readPoint) };
  if (!isDict(entry)) return null;
  const name = text(pick(entry, "name", "label", "title", "key", "id"), 60);
  const values = pick(entry, "values", "data", "points", "y");
  if (Array.isArray(values)) return { name, points: values.map(readPoint) };
  const single = toNumber(pick(entry, ...VALUE_KEYS));
  if (single !== null) return { name: name || `Series ${index + 1}`, points: [{ label: "", value: single }] };
  return null;
}

/** Rows such as `{ year: 2010, solar: 40, wind: 180 }` become one series per numeric column. */
function readRows(rows: Dict[]): { labels: string[]; series: RawSeries[] } {
  const first = rows[0] ?? {};
  const keys = Object.keys(first);
  const labelKey =
    keys.find((key) => LABEL_KEYS.includes(key.toLowerCase())) ??
    keys.find((key) => typeof first[key] === "string" && toNumber(first[key]) === null) ??
    keys[0];
  const valueKeys = keys.filter((key) => key !== labelKey && rows.some((row) => toNumber(row[key]) !== null));
  const labels = rows.map((row) => text(labelKey ? row[labelKey] : "", 60));
  return {
    labels,
    series: valueKeys.map((key) => ({
      name: valueKeys.length === 1 && VALUE_KEYS.includes(key.toLowerCase()) ? "" : key,
      points: rows.map((row, index) => ({ label: labels[index] ?? "", value: toNumber(row[key]) })),
    })),
  };
}

function readSeries(raw: Dict): { series: RawSeries[]; labels: string[] } {
  const source = pick(raw, "series", "datasets", "data", "values", "rows", "items");
  if (isDict(source)) {
    // A map of name to values: { "Solar": [40, 230], "Wind": [180, 430] }.
    const nested = pick(source, "series", "datasets");
    if (Array.isArray(nested)) {
      // Their labels often sit beside them: { data: { labels: […], datasets: […] } }.
      const inner = readSeries({ ...source, series: nested });
      return inner.labels.length > 0 ? inner : { ...inner, labels: readLabels(source) };
    }
    const series: RawSeries[] = [];
    const flat: Point[] = [];
    for (const [name, value] of Object.entries(source)) {
      if (Array.isArray(value)) series.push({ name: text(name, 60), points: value.map(readPoint) });
      else if (toNumber(value) !== null) flat.push({ label: text(name, 60), value: toNumber(value) });
    }
    if (series.length > 0) return { series, labels: [] };
    return flat.length > 0
      ? { series: [{ name: "", points: flat }], labels: flat.map((point) => point.label) }
      : { series: [], labels: [] };
  }
  if (!Array.isArray(source) || source.length === 0) return { series: [], labels: [] };

  const dicts = source.filter(isDict);
  const holdsArrays = dicts.some((entry) => Array.isArray(pick(entry, "values", "data", "points", "y")));
  if (dicts.length === source.length && !holdsArrays) {
    const valued = dicts.every((entry) => toNumber(pick(entry, ...VALUE_KEYS)) !== null);
    if (valued) {
      // Name and value pairs: one series, with the names as the labels.
      const points = dicts.map(readPoint);
      return { series: [{ name: "", points }], labels: points.map((point) => point.label) };
    }
    return readRows(dicts);
  }
  if (dicts.length === 0 && !source.some(Array.isArray)) {
    return { series: [{ name: "", points: source.map(readPoint) }], labels: [] };
  }
  if (dicts.length === 0 && source.every((entry) => Array.isArray(entry) && entry.length === 2 && toNumber(entry[0]) === null)) {
    // Pairs such as ["Solar", 40].
    const points = source.map(readPoint);
    return { series: [{ name: "", points }], labels: points.map((point) => point.label) };
  }
  const series = source
    .map((entry, index) => readSeriesEntry(entry, index))
    .filter((entry): entry is RawSeries => entry !== null);
  return { series, labels: [] };
}

const TYPE_ALIASES: Record<string, ChartType> = {
  line: "line",
  lines: "line",
  linechart: "line",
  spline: "line",
  trend: "line",
  area: "area",
  areachart: "area",
  stackedarea: "area",
  bar: "bar",
  bars: "bar",
  barchart: "bar",
  column: "bar",
  columns: "bar",
  histogram: "bar",
  groupedbar: "bar",
  stackedbar: "bar",
  horizontalbar: "bar",
  donut: "donut",
  doughnut: "donut",
  pie: "donut",
  piechart: "donut",
  ring: "donut",
  comparison: "comparison",
  compare: "comparison",
  kpi: "comparison",
  kpis: "comparison",
  metric: "comparison",
  metrics: "comparison",
  stat: "comparison",
  stats: "comparison",
  cards: "comparison",
  scorecard: "comparison",
};

const looksSequential = (labels: string[]): boolean =>
  labels.length >= 4 && labels.every((label) => /^\D{0,4}\d{2,4}\b/.test(label) || !Number.isNaN(Date.parse(label)));

// ─────────────────────────────────── Formatting ───────────────────────────────────

const trimZeros = (value: string): string => (value.includes(".") ? value.replace(/\.?0+$/, "") : value);

/** An exact figure for a tooltip or a table: grouped thousands, no more decimals than needed. */
export function formatValue(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "–";
  const magnitude = String(Math.abs(value));
  const body = magnitude.includes("e")
    ? magnitude
    : magnitude.replace(/^\d+/, digits => digits.replace(/\B(?=(\d{3})+(?!\d))/g, ","));
  return value < 0 ? `−${body}` : body;
}

/** A short figure for an axis or a card: 1,800 stays, 12,000 becomes 12K, 1,500,000 becomes 1.5M. */
export function formatCompact(value: number): string {
  if (!Number.isFinite(value)) return "–";
  const abs = Math.abs(value);
  const sign = value < 0 ? "−" : "";
  const scaled = (divisor: number, suffix: string) => {
    const amount = abs / divisor;
    return `${sign}${trimZeros(amount.toFixed(amount >= 100 ? 0 : amount >= 10 ? 1 : 2))}${suffix}`;
  };
  // Each unit starts where the one below would round up to 1,000, so 999,800 is 1M and not 1000K.
  if (abs >= 999.5e9) return scaled(1e12, "T");
  if (abs >= 999.5e6) return scaled(1e9, "B");
  if (abs >= 999.5e3) return scaled(1e6, "M");
  if (abs >= 1e4) return scaled(1e3, "K");
  const decimals = abs >= 1000 ? 0 : abs >= 100 ? 1 : abs >= 1 ? 2 : abs >= 0.001 ? 3 : 6;
  return formatValue(Number(value.toFixed(decimals)));
}

/** A unit short enough to sit right after a number, such as "GW" or "%". */
export function shortUnit(label: string): string {
  const unit = label.trim();
  if (!unit || unit.length > 6 || /\s/.test(unit)) return "";
  return unit;
}

export function withUnit(formatted: string, unit: string): string {
  if (!unit) return formatted;
  if (/^[$€£¥₹]$/.test(unit)) return `${unit}${formatted}`;
  return unit === "%" || unit === "°" ? `${formatted}${unit}` : `${formatted} ${unit}`;
}

// ─────────────────────────────────── Axis ticks ───────────────────────────────────

export interface AxisScale {
  min: number;
  max: number;
  step: number;
  ticks: number[];
}

/**
 * Tick marks a person would have chosen: steps of 1, 2, 2.5 or 5 times a power of ten, with the
 * range widened to land on them.
 */
export function niceScale(dataMin: number, dataMax: number, target = 5, includeZero = true): AxisScale {
  let low = Number.isFinite(dataMin) ? dataMin : 0;
  let high = Number.isFinite(dataMax) ? dataMax : 1;
  if (low > high) [low, high] = [high, low];
  if (includeZero) {
    low = Math.min(low, 0);
    high = Math.max(high, 0);
  }
  if (low === high) {
    // A flat series still needs room to be drawn in.
    const pad = low === 0 ? 1 : Math.abs(low) * 0.5;
    high += pad;
    if (!includeZero || low < 0) low -= pad;
  }
  const count = Math.max(2, Math.min(8, Math.round(target)));
  const rough = (high - low) / count;
  const power = 10 ** Math.floor(Math.log10(rough));
  const fraction = rough / power;
  const factor = fraction <= 1 ? 1 : fraction <= 2 ? 2 : fraction <= 2.5 ? 2.5 : fraction <= 5 ? 5 : 10;
  const step = factor * power;
  const min = Math.floor(low / step + 1e-9) * step;
  const max = Math.ceil(high / step - 1e-9) * step;
  const ticks: number[] = [];
  const steps = Math.round((max - min) / step);
  // Rounding away the float noise, so 0.1 + 0.2 is printed as 0.3.
  const digits = Math.max(0, Math.min(10, 2 - Math.floor(Math.log10(step))));
  for (let index = 0; index <= steps; index += 1) ticks.push(Number((min + index * step).toFixed(digits)));
  return { min, max, step, ticks };
}

/** Axis labels at one precision, so 0, 0.5, 1 does not turn into 0, 0.5, 1.0. */
export function formatTicks(scale: AxisScale): string[] {
  const compact = scale.ticks.map((tick) => formatCompact(tick));
  // A close-up axis can round two ticks to the same short label. Then each is written out in full.
  return new Set(compact).size === compact.length ? compact : scale.ticks.map((tick) => formatValue(tick));
}

// ─────────────────────────────────── Normalising ───────────────────────────────────

function readTrend(value: unknown, delta: string): ChartMetric["trend"] {
  const word = typeof value === "string" ? value.toLowerCase() : "";
  if (/^(up|rise|rising|increase|positive|\+)/.test(word)) return "up";
  if (/^(down|fall|falling|decrease|negative|-)/.test(word)) return "down";
  if (/^(flat|same|neutral|steady)/.test(word)) return "flat";
  if (/^\s*(\+|↑|▲|up\b)/i.test(delta)) return "up";
  if (/^\s*(-|−|↓|▼|down\b)/i.test(delta)) return "down";
  return null;
}

function readMetric(entry: unknown, unit: string): ChartMetric | null {
  if (!isDict(entry)) return null;
  const label = text(pick(entry, "label", "name", "title", "metric", "key"), 60);
  const rawValue = pick(entry, "value", "display", "amount", "total", "count", "y", "val");
  const value = toNumber(rawValue);
  const ownUnit = text(pick(entry, "unit", "suffix"), 12) || unit;
  let display = "";
  if (typeof rawValue === "string" && /[^\d.,\s\-−]/.test(rawValue)) display = text(rawValue, 24);
  else if (value !== null) display = withUnit(formatCompact(value), ownUnit);
  if (!label && !display) return null;
  const rawDelta = pick(entry, "delta", "change", "diff", "growth");
  const numericDelta = typeof rawDelta === "number" && Number.isFinite(rawDelta) ? rawDelta : null;
  const delta =
    numericDelta !== null
      ? `${numericDelta > 0 ? "+" : ""}${formatValue(numericDelta)}`
      : text(rawDelta, 24);
  return {
    label: label || "Value",
    display: display || "–",
    value,
    delta,
    trend: readTrend(pick(entry, "trend", "direction"), delta),
    note: text(pick(entry, "note", "caption", "detail", "description", "subtitle", "context"), 90),
  };
}

function metricsFromSeries(labels: string[], series: ChartSeries[], unit: string): ChartMetric[] {
  const metric = (label: string, value: number | null, note = ""): ChartMetric => ({
    label,
    display: value === null ? "–" : withUnit(formatCompact(value), unit),
    value,
    delta: "",
    trend: null,
    note,
  });
  const first = series[0];
  if (!first) return [];
  if (series.length === 1) return labels.map((label, index) => metric(label, first.values[index] ?? null));
  if (labels.length <= 1) return series.map((entry) => metric(entry.name, entry.values[0] ?? null));
  // Several series over time: the latest figure of each, with how far it moved.
  return series.map((entry) => {
    const firstIndex = entry.values.findIndex(value => value !== null);
    const lastIndex = entry.values.findLastIndex(value => value !== null);
    const last = entry.values[lastIndex] ?? null;
    const start = entry.values[firstIndex] ?? null;
    const card = metric(entry.name, last, labels[lastIndex] ?? "");
    if (last !== null && start !== null && start !== 0 && lastIndex > firstIndex) {
      const change = ((last - start) / Math.abs(start)) * 100;
      card.delta = `${change > 0 ? "+" : ""}${formatValue(Math.round(change * 10) / 10)}%`;
      card.trend = change > 0 ? "up" : change < 0 ? "down" : "flat";
      card.note = lastIndex === labels.length - 1
        ? `since ${labels[firstIndex]}`
        : `${labels[firstIndex]} to ${labels[lastIndex]}`;
    }
    return card;
  });
}

/** Turns whatever was parsed into a chart that can always be drawn, or `null` when it cannot. */
export function normalizeChartSpec(input: unknown): ChartSpec | null {
  let raw = input;
  if (Array.isArray(raw)) raw = { data: raw };
  if (!isDict(raw)) return null;
  // A wrapper such as { "chart": { … } }.
  const inner = pick(raw, "chart", "spec", "cloudlessChart");
  if (isDict(inner) && pick(raw, "series", "data", "datasets", "values", "metrics", "items") === undefined) raw = inner;
  const source = raw as Dict;

  const title = text(pick(source, "title", "name", "heading"), 120);
  const subtitle = text(pick(source, "subtitle", "description", "subheading"), 160);
  const takeaway = text(pick(source, "takeaway", "insight", "summary", "caption", "note", "conclusion"), 260);
  const yLabel = axisText(pick(source, "yLabel", "unit", "units", "yAxis", "yAxisLabel", "yTitle", "valueLabel"));
  const xLabel = axisText(
    typeof pick(source, "xLabel", "xAxisLabel", "xTitle") === "string"
      ? pick(source, "xLabel", "xAxisLabel", "xTitle")
      : isDict(pick(source, "xAxis"))
        ? pick(pick(source, "xAxis") as Dict, "label", "title", "name")
        : "",
  );
  const unit = shortUnit(yLabel);

  const typeWord = text(pick(source, "type", "chartType", "kind", "chart"), 40).toLowerCase().replace(/[^a-z]/g, "");
  let type = TYPE_ALIASES[typeWord] ?? null;

  // Metric cards written out by hand.
  const metricSource = pick(source, "metrics", "kpis", "cards", "stats", "items");
  const writtenMetrics = Array.isArray(metricSource)
    ? metricSource.map((entry) => readMetric(entry, unit)).filter((entry): entry is ChartMetric => entry !== null)
    : [];
  if (type === null && writtenMetrics.length > 0 && pick(source, "series", "datasets") === undefined) type = "comparison";

  const read = readSeries(source);
  let labels = readLabels(source);
  if (labels.length === 0) labels = read.labels;
  if (labels.length === 0) {
    // Labels carried on the points themselves, as { x, y } or [x, y].
    const carried = read.series.find((entry) => entry.points.some((point) => point.label))?.points ?? [];
    labels = carried.map((point) => point.label);
  }

  let rawSeries = read.series.filter((entry) => entry.points.some((point) => point.value !== null));
  // Several one-value series are really one series with several labels.
  if (rawSeries.length > 1 && labels.length <= 1 && rawSeries.every((entry) => entry.points.length === 1)) {
    labels = rawSeries.map((entry, index) => entry.name || `Item ${index + 1}`);
    rawSeries = [{ name: "", points: rawSeries.map((entry) => entry.points[0]!) }];
  }

  const longest = rawSeries.reduce((most, entry) => Math.max(most, entry.points.length), 0);
  // The labels decide how many points there are. Short series are padded, long ones are cut.
  const count = Math.min(MAX_POINTS, labels.length > 0 ? labels.length : longest);
  labels = Array.from({ length: count }, (_unused, index) => labels[index] || String(index + 1));

  const series: ChartSeries[] = rawSeries.slice(0, MAX_SERIES).map((entry, index) => ({
    name: entry.name || (rawSeries.length === 1 ? yLabel || title || "Value" : `Series ${index + 1}`),
    values: Array.from({ length: count }, (_unused, at) => entry.points[at]?.value ?? null),
  }));
  const drawable = series.filter((entry) => entry.values.some((value) => value !== null));

  if (type === null) type = looksSequential(labels) ? "line" : "bar";
  const base = { title, subtitle, xLabel, yLabel, takeaway };

  if (type === "comparison") {
    const metrics = (writtenMetrics.length > 0 ? writtenMetrics : metricsFromSeries(labels, drawable, unit)).slice(
      0,
      MAX_METRICS,
    );
    if (metrics.length === 0) return null;
    return { ...base, type, labels: [], series: [], metrics };
  }

  if (drawable.length === 0 || count === 0) return null;

  if (type === "donut") {
    const first = drawable[0]!;
    const slices = labels
      .map((label, index) => ({ label, value: first.values[index] ?? null }))
      .filter((slice): slice is { label: string; value: number } => slice.value !== null && slice.value > 0)
      .sort((a, b) => b.value - a.value);
    if (slices.length === 0) return null;
    const kept = slices.slice(0, slices.length > MAX_SLICES ? MAX_SLICES - 1 : MAX_SLICES);
    // A sum worked out here, so its float noise is rounded away: 2.4 + 1.2 + 1.1 + 0.7 is 5.4.
    const rest = Number(slices.slice(kept.length).reduce((sum, slice) => sum + slice.value, 0).toPrecision(15));
    if (rest > 0) kept.push({ label: "Other", value: rest });
    return {
      ...base,
      type,
      labels: kept.map((slice) => slice.label),
      series: [{ name: first.name, values: kept.map((slice) => slice.value) }],
      metrics: [],
    };
  }

  return { ...base, type, labels, series: drawable, metrics: [] };
}

/** A chart from the text of a `cloudless-chart` block, or `null` when it cannot be read. */
export function parseChartSpec(source: string): ChartSpec | null {
  try {
    return normalizeChartSpec(parseLooseJson(source));
  } catch {
    return null;
  }
}

const JSON_CHART_TYPE = /["'“]?type["'”]?\s*:\s*["'“](?:line|area|bar|donut|pie|comparison|kpi)["'”]/i;
const JSON_CHART_DATA = /["'“]?(?:series|metrics|items|slices|values|labels)["'”]?\s*:/i;

/**
 * Small local models sometimes label a valid `cloudless-chart` spec as ```json (or omit the fence
 * language). Detect those blocks so they still render as interactive charts rather than raw JSON.
 */
export function isChartJsonBlock(language: string, code: string, pending = false): boolean {
  const key = language.toLowerCase();
  if (key !== "json" && key !== "jsonc" && key !== "") return false;
  if (!JSON_CHART_TYPE.test(code)) return false;
  if (pending) return JSON_CHART_DATA.test(code) || /["'“]?title["'”]?\s*:/i.test(code);
  return JSON_CHART_DATA.test(code) && parseChartSpec(code) !== null;
}

/** The title of a chart that is still being written, read from the unfinished text. */
export function peekChartTitle(source: string): string {
  const match = /["'“]?title["'”]?\s*:\s*["'“]([^"'”\n]{2,120})["'”]/i.exec(source);
  return match?.[1]?.trim() ?? "";
}

/** The chart as tidy JSON, in the form the assistant is asked to write it. */
export function chartSpecJson(spec: ChartSpec): string {
  const out: Record<string, unknown> = { type: spec.type };
  if (spec.title) out.title = spec.title;
  if (spec.subtitle) out.subtitle = spec.subtitle;
  if (spec.xLabel) out.xLabel = spec.xLabel;
  if (spec.yLabel) out.yLabel = spec.yLabel;
  if (spec.type === "comparison") {
    out.metrics = spec.metrics.map((metric) => ({
      label: metric.label,
      value: metric.display,
      ...(metric.delta ? { delta: metric.delta } : {}),
      ...(metric.note ? { note: metric.note } : {}),
    }));
  } else {
    out.labels = spec.labels;
    out.series = spec.series;
  }
  if (spec.takeaway) out.takeaway = spec.takeaway;
  // Short arrays read better on one line.
  return JSON.stringify(out, null, 2).replace(/\[\n\s+([^[\]{}]*?)\n\s+\]/g, (_match, body: string) =>
    `[${body.replace(/\n\s+/g, " ")}]`,
  );
}
