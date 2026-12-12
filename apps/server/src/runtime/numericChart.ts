// A fully specified numeric chart needs no inference. Unrecognized formats and additional
// instructions use the regular chart route so the assistant can answer the whole request.
import type { ChatAttachment } from "@cloudless/shared";

type Series = { name: string; values: number[] };

function quarterlyInput(content: string) {
  const match = /^\s*(?:plot|chart|graph|show)\s+(?:these\s+)?(?:quarterly\s+)?(?:figures|numbers|data)(?:\s+as\s+an?\s+(line|bar|area)\s+chart)?(?:\s+with\s+a\s+short\s+title\s+and\s+a\s+one-line\s+takeaway)?\s*:\s*([^\n]+?)\.?\s*$/i.exec(content);
  if (!match || match[2]!.length > 3000) return null;
  const series: Series[] = [];
  let unit: string | undefined;
  let labels: string[] = [];
  for (const entry of match[2]!.split(";")) {
    const row = /^\s*([\p{L}][\p{L}\p{N} -]{0,48}?)(?:\s*\(([^():;]{1,32})\))?\s*:\s*(.+?)\s*$/u.exec(entry);
    if (!row) return null;
    const name = row[1]!.trim();
    const rowUnit = row[2]?.trim() ?? "";
    if (series.some((s) => s.name.toLowerCase() === name.toLowerCase()) || (unit !== undefined && unit !== rowUnit) || series.length === 8) return null;
    const keys: string[] = [];
    const values: number[] = [];
    for (const cell of row[3]!.split(",")) {
      const point = /^\s*(Q[1-4])\s+([+-]?\d+(?:\.\d+)?)\s*$/i.exec(cell);
      if (!point) return null;
      const quarter = point[1]!.toUpperCase();
      const value = Number(point[2]);
      if (quarter <= (keys.at(-1) ?? "") || !Number.isSafeInteger(Math.trunc(value))) return null;
      keys.push(quarter);
      values.push(value);
    }
    if (keys.length < 2 || (series.length && labels.join() !== keys.join())) return null;
    labels = keys;
    unit = rowUnit;
    series.push({ name, values });
  }
  return { labels, series, unit, dimension: "quarter", type: match[1]?.toLowerCase() ?? "line" };
}

// Accept a single record per line. Leave multiline cells and malformed quoting to the model.
function cellsOf(line: string, separator: string): string[] | null {
  if (!line.includes('"')) return line.split(separator).map(cell => cell.trim());
  const cells: string[] = [];
  let start = 0;
  while (start <= line.length) {
    if (line[start] === '"') {
      const end = line.indexOf('"', start + 1);
      if (end < 0 || (end + 1 < line.length && line[end + 1] !== separator)) return null;
      cells.push(line.slice(start + 1, end).trim());
      start = end + 2;
    } else {
      const next = line.indexOf(separator, start);
      const cell = line.slice(start, next < 0 ? line.length : next).trim();
      if (cell.includes('"')) return null;
      cells.push(cell);
      if (next < 0) break;
      start = next + 1;
    }
  }
  return cells;
}

/** A CSV/TSV time series with an explicit chart instruction and a single header row. */
function tabularInput(content: string) {
  const [command, header, ...lines] = content.trim().split(/\r?\n/);
  if (!header || lines.length < 2 || lines.length > 100) return null;
  const request = /^\s*(?:plot|chart|graph|show)\s+(?:this|these|the following)\s+(?:(?:data|table|figures|csv|tsv)\s*)?(?:as\s+an?\s+(line|bar|area)\s+chart)?\s*:\s*$/i.exec(command!);
  if (!request) return null;
  const separator = header.includes("\t") ? "\t" : ",";
  const [dimension, ...names] = cellsOf(header, separator) ?? [];
  if (!dimension || !/^(?:date|year|month|quarter|period|time)$/i.test(dimension) || names.length === 0 || names.length > 8) return null;
  if (!names.every((name) => /^[\p{L}][\p{L}\p{N} _().%/-]{0,48}$/u.test(name)) || new Set(names.map((name) => name.toLowerCase())).size !== names.length) return null;
  const columns = names.map((header) => {
    const parts = /^(.*?)\s*\(([^()]+)\)$/.exec(header);
    return { name: parts ? parts[1]!.trim() : header, unit: parts?.[2]?.trim() ?? "" };
  });
  const unit = columns[0]!.unit;
  if (columns.some((column) => column.unit !== unit)) return null;
  const labels: string[] = [];
  const series: Series[] = columns.map(({ name }) => ({ name, values: [] }));
  for (const line of lines) {
    const [label, ...cells] = cellsOf(line, separator) ?? [];
    if (!label || label.length > 32 || labels.includes(label) || cells.length !== series.length) return null;
    if (!/^[\p{L}\p{N} /:.-]+$/u.test(label)) return null;
    for (const [index, cell] of cells.entries()) {
      // "1,200" could mean 1.2 or 1200. Require an explicit decimal point or multiple groups.
      if (!/^[+-]?(?:\d+(?:\.\d+)?|\d{1,3}(?:,\d{3})+\.\d+|\d{1,3}(?:,\d{3}){2,})$/.test(cell)) return null;
      const value = Number(cell.replaceAll(",", ""));
      if (!Number.isSafeInteger(Math.trunc(value))) return null;
      series[index]!.values.push(value);
    }
    labels.push(label);
  }
  return { labels, series, dimension: dimension.toLowerCase(), unit, type: request[1]?.toLowerCase() ?? "line" };
}

export function numericChartFromPrompt(content: string, attachments?: readonly ChatAttachment[] | null) {
  if (attachments?.length) {
    const file = attachments[0]!;
    if (attachments.length !== 1 || file.kind === "image" || !/\.(csv|tsv)$/i.test(file.name)) return null;
    const command = /^(?:please\s+)?(?:plot|chart|graph|visualize)\s+(?:the\s+attached|this|the|my)\s+(?:csv|tsv|file|data|table)(?:\s+file)?(?:\s+as\s+an?\s+(line|bar|area)\s+chart)?[.!]?$/i.exec(content.trim());
    if (!command) return null;
    content = `Plot this table as a ${command[1] ?? "line"} chart:\n${file.content.trim()}`;
  }
  if (content.length > 20_000) return null;
  const parsed = content.includes("\n") ? tabularInput(content) : quarterlyInput(content);
  if (!parsed) return null;
  const { labels, series, unit, dimension, type } = parsed;
  const title = series.map((s) => s.name).join(" and ") + " by " + dimension;
  // Compare the same endpoints. Percentage growth is undefined at zero and misleading across signs.
  const changes = series.map(({ name, values }) => {
    const first = values[0]!;
    const last = values.at(-1)!;
    const percent = first > 0 && last >= 0 ? 100 * (last - first) / first : null;
    const relative = percent !== null && Number.isFinite(percent)
      ? ` (${percent > 0 ? "+" : ""}${percent.toLocaleString("en-US", { maximumFractionDigits: 1 })}%)`
      : "";
    return `${name} went from ${first} to ${last}${relative}`;
  });
  const chart = { type, title, labels, series,
    ...(unit ? { yLabel: unit } : {}), takeaway: `From ${labels[0]} to ${labels.at(-1)}, ${changes.join("; ")}.` };
  return { title, content: "\x60\x60\x60cloudless-chart\n" + JSON.stringify(chart) + "\n\x60\x60\x60" };
}
