import { describe, expect, it } from "vitest";

import {
  chartSpecJson,
  formatCompact,
  formatTicks,
  formatValue,
  isChartJsonBlock,
  isChartLanguage,
  niceScale,
  parseChartSpec,
  parseLooseJson,
  peekChartTitle,
  toNumber,
  type ChartSpec,
} from "../chartSpec";
import {
  drawCartesian,
  drawDonut,
  layoutCartesian,
  layoutDonut,
  nearestIndex,
  renderStandaloneChart,
  smoothPath,
  textWidth,
  type ChartPalette,
} from "../chartSvg";

const PALETTE: ChartPalette = {
  bg: "#fffdf9",
  surface: "#f6f1e9",
  fg: "#1c1814",
  muted: "#6d655c",
  series: ["#1d63c8", "#c97a2b", "#178a7a", "#8b4fb0", "#cf5340", "#6d7f2a"],
  fontSans: "Inter, sans-serif",
  fontMono: '"JetBrains Mono", monospace',
  fontDisplay: "Newsreader, serif",
};

const LINE = `{
  "type": "line",
  "title": "Solar and wind capacity",
  "subtitle": "Worldwide, rounded",
  "yLabel": "GW",
  "labels": ["2010", "2015", "2020", "2024"],
  "series": [
    { "name": "Solar", "values": [40, 230, 760, 1800] },
    { "name": "Wind", "values": [180, 430, 740, 1100] }
  ],
  "takeaway": "Solar overtook wind after 2020."
}`;

function must(source: string): ChartSpec {
  const spec = parseChartSpec(source);
  if (!spec) throw new Error(`Expected a chart from: ${source}`);
  return spec;
}

describe("fractional chart values", () => {
  it.each([
    [".5", 0.5],
    ["-.25", -0.25],
    ["−.75%", -0.75],
    ["$.5M", 500_000],
    [".5e-3", 0.0005],
  ])("preserves the decimal and sign in %s", (input, expected) => {
    expect(toNumber(input)).toBe(expected);
    const spec = must(JSON.stringify({ type: "bar", labels: ["A"], values: [input] }));
    expect(spec.series[0]?.values).toEqual([expected]);
  });

  it("works out a magnitude suffix without leaving rounding noise in the figure", () => {
    expect(toNumber("$8.2M")).toBe(8_200_000);
    expect(toNumber("16.1k")).toBe(16_100);
    expect(toNumber("−4.35bn")).toBe(-4_350_000_000);
    const spec = must('{"type":"bar","labels":["A","B","C","D"],"values":["$1.1M","$2.3M","$4.35M","$8.2M"]}');
    expect(spec.series[0]?.values.map(formatValue)).toEqual(["1,100,000", "2,300,000", "4,350,000", "8,200,000"]);
    // A number written out in full is still kept digit for digit.
    expect(toNumber("1.2345678901234567")).toBe(1.2345678901234567);
    expect(toNumber(0.1 + 0.2)).toBe(0.30000000000000004);
    expect(formatValue(toNumber("0.30000000000000004"))).toBe("0.30000000000000004");
  });

  it("treats overflowing magnitudes as missing values", () => {
    expect(toNumber("1e308M")).toBeNull();
    const spec = must('{"type":"bar","labels":["A","B"],"values":["1e308M",2]}');
    expect(spec.series[0]?.values).toEqual([null, 2]);
    const layout = layoutCartesian(spec, 400, 240);
    expect(layout.ticks.every(tick => Number.isFinite(tick.y))).toBe(true);
  });
});

describe("parseChartSpec: well-formed charts", () => {
  it("reads a line chart as written", () => {
    expect(must(LINE)).toEqual({
      type: "line",
      title: "Solar and wind capacity",
      subtitle: "Worldwide, rounded",
      xLabel: "",
      yLabel: "GW",
      labels: ["2010", "2015", "2020", "2024"],
      series: [
        { name: "Solar", values: [40, 230, 760, 1800] },
        { name: "Wind", values: [180, 430, 740, 1100] },
      ],
      metrics: [],
      takeaway: "Solar overtook wind after 2020.",
    });
  });

  it("reads a grouped bar chart", () => {
    const spec = must(
      `{"type":"bar","labels":["Q1","Q2","Q3"],"series":[{"name":"2023","values":[12,18,9]},{"name":"2024","values":[15,21,14]}]}`,
    );
    expect(spec.type).toBe("bar");
    expect(spec.series.map((series) => series.name)).toEqual(["2023", "2024"]);
    expect(spec.series[1]?.values).toEqual([15, 21, 14]);
  });

  it("reads a donut and orders the slices from largest to smallest", () => {
    const spec = must(
      `{"type":"donut","title":"Mix","labels":["Hydro","Solar","Wind"],"series":[{"name":"Share","values":[15,55,30]}]}`,
    );
    expect(spec.type).toBe("donut");
    expect(spec.labels).toEqual(["Solar", "Wind", "Hydro"]);
    expect(spec.series[0]?.values).toEqual([55, 30, 15]);
  });

  it("reads comparison cards, keeping written figures and working out the trend", () => {
    const spec = must(
      `{"type":"comparison","title":"This quarter","metrics":[
        {"label":"Revenue","value":"$4.2M","delta":"+12%","note":"vs last quarter"},
        {"label":"Churn","value":2.4,"unit":"%","change":-0.3}
      ]}`,
    );
    expect(spec.type).toBe("comparison");
    expect(spec.metrics).toEqual([
      { label: "Revenue", display: "$4.2M", value: 4_200_000, delta: "+12%", trend: "up", note: "vs last quarter" },
      { label: "Churn", display: "2.4%", value: 2.4, delta: "−0.3", trend: "down", note: "" },
    ]);
  });

  it("dates comparisons using the observations available for each series", () => {
    const spec = must(JSON.stringify({
      type: "comparison", labels: ["Jan", "Feb", "Mar", "Apr"],
      series: [{ name: "A", values: [null, 2, 3, null] }, { name: "B", values: [null, 4] }],
    }));
    expect(spec.metrics.map(metric => [metric.delta, metric.note])).toEqual([
      ["+50%", "Feb to Mar"], ["", "Feb"],
    ]);
  });

  it("turns series into comparison cards when no cards were written", () => {
    const spec = must(
      `{"type":"kpi","yLabel":"GW","labels":["2010","2024"],"series":[{"name":"Solar","values":[40,1800]},{"name":"Wind","values":[200,1000]}]}`,
    );
    expect(spec.metrics.map((metric) => [metric.label, metric.display, metric.delta, metric.trend])).toEqual([
      ["Solar", "1,800 GW", "+4,400%", "up"],
      ["Wind", "1,000 GW", "+400%", "up"],
    ]);
  });
});

describe("parseChartSpec: what local models actually write", () => {
  it("forgives trailing commas", () => {
    const spec = must(`{"type":"line","labels":["a","b","c",],"series":[{"name":"S","values":[1,2,3,],},],}`);
    expect(spec.series[0]?.values).toEqual([1, 2, 3]);
  });

  it("forgives single quotes, bare keys, comments and Python literals", () => {
    const spec = must(`{
      type: 'bar', // a bar chart
      title: 'Team\\'s output',
      labels: ['Mon', 'Tue', 'Wed'],
      /* one series */
      series: [{ name: 'Tasks', values: [3, None, 5] }],
    }`);
    expect(spec.title).toBe("Team's output");
    expect(spec.series[0]?.values).toEqual([3, null, 5]);
  });

  it("forgives curly quotes and missing commas", () => {
    expect(parseLooseJson(`{"a": [1 2 3] "b": “hi”}`)).toEqual({ a: [1, 2, 3], b: "hi" });
  });

  it("reads a block that still carries its code fence or a sentence around it", () => {
    expect(must("```json\n" + LINE + "\n```").title).toBe("Solar and wind capacity");
    expect(must(`Here is the chart:\n${LINE}\nHope that helps!`).series).toHaveLength(2);
  });

  it("reads numbers written as text, with units, separators and magnitudes", () => {
    const spec = must(
      `{"type":"bar","labels":["A","B","C","D"],"series":[{"name":"S","values":["1,200","45%","$1.5M","−3"]}]}`,
    );
    expect(spec.series[0]?.values).toEqual([1200, 45, 1_500_000, -3]);
    expect(toNumber("5 months")).toBe(5);
    expect(toNumber("12k")).toBe(12_000);
    expect(toNumber("n/a")).toBeNull();
  });

  it("pads short series with gaps and cuts long ones to the labels", () => {
    const spec = must(
      `{"type":"line","labels":["2010","2015","2020","2024"],"series":[
        {"name":"Short","values":[1,2]},
        {"name":"Long","values":[1,2,3,4,5,6]}
      ]}`,
    );
    expect(spec.labels).toHaveLength(4);
    expect(spec.series[0]?.values).toEqual([1, 2, null, null]);
    expect(spec.series[1]?.values).toEqual([1, 2, 3, 4]);
  });

  it("numbers the points when no labels were given", () => {
    const spec = must(`{"type":"bar","series":[{"name":"S","values":[4,8,6]}]}`);
    expect(spec.labels).toEqual(["1", "2", "3"]);
  });

  it("accepts other common shapes for the same data", () => {
    const rows = must(`{"type":"bar","data":[{"year":2010,"solar":40,"wind":180},{"year":2015,"solar":230,"wind":430}]}`);
    expect(rows.labels).toEqual(["2010", "2015"]);
    expect(rows.series).toEqual([
      { name: "solar", values: [40, 230] },
      { name: "wind", values: [180, 430] },
    ]);

    const pairs = must(`{"type":"pie","data":[{"name":"A","value":30},{"name":"B","value":70}]}`);
    expect(pairs.type).toBe("donut");
    expect(pairs.labels).toEqual(["B", "A"]);

    const map = must(`{"chartType":"column","x":["Q1","Q2"],"series":{"Solar":[1,2],"Wind":[3,4]}}`);
    expect(map.type).toBe("bar");
    expect(map.series.map((series) => series.name)).toEqual(["Solar", "Wind"]);

    const datasets = must(`{"type":"area","categories":["a","b"],"datasets":[{"label":"S","data":[1,2]}]}`);
    expect(datasets.series).toEqual([{ name: "S", values: [1, 2] }]);

    // The Chart.js layout keeps the labels beside the datasets, one level down.
    const chartJs = must(`{"type":"bar","data":{"labels":["Jan","Feb","Mar"],"datasets":[{"label":"Sales","data":[10,20,30]}]}}`);
    expect(chartJs.labels).toEqual(["Jan", "Feb", "Mar"]);
    expect(chartJs.series).toEqual([{ name: "Sales", values: [10, 20, 30] }]);
    const chartJsPie = must(
      `{"type":"pie","data":{"labels":["Chrome","Safari","Firefox"],"datasets":[{"label":"Browser share","data":[65,19,4]}]}}`,
    );
    expect(chartJsPie.labels).toEqual(["Chrome", "Safari", "Firefox"]);
    const nested = must(`{"type":"line","data":{"categories":["a","b"],"series":[{"name":"S","values":[1,2]}]}}`);
    expect(nested.labels).toEqual(["a", "b"]);
    // Labels written at the top level still come first.
    const both = must(`{"type":"bar","labels":["X","Y"],"data":{"labels":["a","b"],"datasets":[{"label":"S","data":[1,2]}]}}`);
    expect(both.labels).toEqual(["X", "Y"]);
  });

  it("picks a sensible type when none or an unknown one is given", () => {
    expect(must(`{"labels":["2019","2020","2021","2022"],"series":[{"name":"S","values":[1,2,3,4]}]}`).type).toBe("line");
    expect(must(`{"type":"sparkly","labels":["Cats","Dogs"],"series":[{"name":"S","values":[1,2]}]}`).type).toBe("bar");
  });

  it("rescues a reply that was cut off before the block was finished", () => {
    const spec = must(`{"type":"line","labels":["a","b","c"],"series":[{"name":"S","values":[1,2`);
    expect(spec.series[0]?.values).toEqual([1, 2, null]);
  });

  it("drops empty series and folds extra donut slices into Other", () => {
    const spec = must(
      `{"type":"line","labels":["a","b"],"series":[{"name":"Empty","values":[null,"-"]},{"name":"Real","values":[1,2]}]}`,
    );
    expect(spec.series.map((series) => series.name)).toEqual(["Real"]);

    const many = must(
      `{"type":"donut","labels":["a","b","c","d","e","f","g","h","i","j"],"series":[{"name":"S","values":[10,9,8,7,6,5,4,3,2,1]}]}`,
    );
    expect(many.labels).toHaveLength(8);
    expect(many.labels.at(-1)).toBe("Other");
    expect(many.series[0]?.values.at(-1)).toBe(6);

    // The folded slice is a sum this app works out, so it must not show rounding noise.
    const decimals = must(
      `{"type":"donut","labels":["a","b","c","d","e","f","g","h","i","j","k"],"series":[{"name":"S","values":[30.5,20.1,15,10,8,6,5,2.4,1.1,1.2,0.7]}]}`,
    );
    expect(decimals.labels.at(-1)).toBe("Other");
    expect(formatValue(decimals.series[0]?.values.at(-1) ?? null)).toBe("5.4");
    expect(decimals.series[0]?.values.slice(0, 7)).toEqual([30.5, 20.1, 15, 10, 8, 6, 5]);
  });
});

describe("parseChartSpec: things that are not charts", () => {
  it.each([
    ["empty text", ""],
    ["prose", "I could not find any data for that."],
    ["broken beyond repair", `{"type": "line", "labels": [[[`],
    ["a bare number", "42"],
    ["no data", `{"type":"line","title":"Nothing here"}`],
    ["no numbers", `{"type":"bar","labels":["a","b"],"series":[{"name":"S","values":["x","y"]}]}`],
    ["a donut with nothing above zero", `{"type":"donut","labels":["a","b"],"series":[{"name":"S","values":[0,-4]}]}`],
    ["comparison with no cards", `{"type":"comparison","metrics":[]}`],
  ])("returns null for %s", (_name, source) => {
    expect(parseChartSpec(source)).toBeNull();
  });

  it("never throws, whatever it is handed", () => {
    for (const source of ["{", "}", "[", "{{{{", `{"series":{"a":{"b":{"c":1}}}}`, `{"type":{"x":1},"series":[[],[],{}]}`, "null", `"text"`]) {
      expect(() => parseChartSpec(source)).not.toThrow();
    }
  });
});

describe("helpers", () => {
  it("recognises the chart fence languages", () => {
    expect(isChartLanguage("cloudless-chart")).toBe(true);
    expect(isChartLanguage("Chart")).toBe(true);
    expect(isChartLanguage("json")).toBe(false);
  });

  it("reads the title of a chart that is still being written", () => {
    expect(peekChartTitle(`{"type":"line","title":"Solar growth","labels":["20`)).toBe("Solar growth");
    expect(peekChartTitle(`{"type":"li`)).toBe("");
  });

  it("writes the chart back out as tidy JSON that reads the same", () => {
    const spec = must(LINE);
    expect(parseChartSpec(chartSpecJson(spec))).toEqual(spec);
  });

  it("formats figures plainly", () => {
    expect(formatValue(1800)).toBe("1,800");
    expect(formatValue(0.5)).toBe("0.5");
    expect(formatValue(-1234.567)).toBe("−1,234.567");
    expect(formatValue(0.0000004)).toBe("4e-7");
    expect(formatValue(1.23456789e21)).toBe("1.23456789e+21");
    expect(formatValue(null)).toBe("–");
    expect(formatCompact(999)).toBe("999");
    expect(formatCompact(12_000)).toBe("12K");
    expect(formatCompact(1_500_000)).toBe("1.5M");
  });

  it("moves up a unit when rounding would reach a thousand of the smaller one", () => {
    expect(formatCompact(999_800)).toBe("1M");
    expect(formatCompact(999_950_000)).toBe("1B");
    expect(formatCompact(999_999_999_999)).toBe("1T");
    expect(formatCompact(-999_800)).toBe("−1M");
    // Just below the point where it rounds up, the smaller unit stays.
    expect(formatCompact(999_499)).toBe("999K");
    expect(formatCompact(999_499_999)).toBe("999M");
    expect(formatCompact(999_499_999_999)).toBe("999B");
    expect(formatCompact(1_000_000)).toBe("1M");
    const cards = must(
      `{"type":"comparison","metrics":[{"label":"Revenue","value":999800},{"label":"Users","value":999950000}]}`,
    );
    expect(cards.metrics.map((metric) => metric.display)).toEqual(["1M", "1B"]);
  });
});

describe("niceScale", () => {
  it.each([
    [40, 1800, ["0", "500", "1,000", "1,500", "2,000"]],
    [-12, 30, ["−20", "−10", "0", "10", "20", "30"]],
    [0.12, 0.87, ["0", "0.2", "0.4", "0.6", "0.8", "1"]],
    [1_200_000, 5_400_000, ["0", "2M", "4M", "6M"]],
  ])("rounds %d to %d the way a person would", (min, max, labels) => {
    expect(formatTicks(niceScale(min, max))).toEqual(labels);
  });

  it("gives a flat or empty series somewhere to sit", () => {
    for (const [min, max] of [[0, 0], [5, 5], [-3, -3], [Number.NaN, Number.NaN]] as const) {
      const scale = niceScale(min, max);
      expect(scale.max).toBeGreaterThan(scale.min);
      expect(scale.ticks.every(Number.isFinite)).toBe(true);
      expect(new Set(scale.ticks).size).toBe(scale.ticks.length);
    }
  });

  it("zooms in when asked not to start from zero", () => {
    expect(niceScale(98, 102, 5, false).ticks).toEqual([98, 99, 100, 101, 102]);
  });

  it("gives every tick its own label when the values sit in a narrow band", () => {
    expect(formatTicks(niceScale(1.0812, 1.0871, 5, false))).toEqual(["1.08", "1.082", "1.084", "1.086", "1.088"]);
    expect(formatTicks(niceScale(12310, 12360, 5, false))).toEqual([
      "12,310", "12,320", "12,330", "12,340", "12,350", "12,360",
    ]);
    // Short labels stay short where they already differ.
    expect(formatTicks(niceScale(12_000, 48_000))).toEqual(["0", "10K", "20K", "30K", "40K", "50K"]);

    for (const values of [
      [1.0812, 1.0835, 1.0841, 1.0859, 1.0871],
      [12310, 12322, 12341, 12338, 12360],
      [97250, 97310, 97400, 97380, 97480],
      [151.23, 151.31, 151.4, 151.36, 151.48],
    ]) {
      const spec = must(JSON.stringify({ type: "line", labels: ["Mon", "Tue", "Wed", "Thu", "Fri"], series: [{ name: "S", values }] }));
      const layout = layoutCartesian(spec, 640, 300);
      const labels = layout.ticks.map((tick) => tick.label);
      expect(new Set(labels).size).toBe(labels.length);
      // The wider labels still fit beside the plot.
      const widest = Math.max(...labels.map((label) => textWidth(label, 11, true)));
      expect(layout.plot.left).toBeGreaterThanOrEqual(widest);
      expect(renderStandaloneChart(spec, PALETTE)).not.toMatch(/NaN|Infinity|undefined/);
    }
  });
});

// ─────────────────────────────────── Drawing ───────────────────────────────────

const AWKWARD: Record<string, string> = {
  "one point": `{"type":"line","labels":["2024"],"series":[{"name":"S","values":[7]}]}`,
  "all zeros": `{"type":"bar","labels":["a","b","c"],"series":[{"name":"S","values":[0,0,0]}]}`,
  negatives: `{"type":"bar","labels":["a","b","c"],"series":[{"name":"S","values":[-5,12,-30]},{"name":"T","values":[4,-2,9]}]}`,
  gaps: `{"type":"area","labels":["a","b","c","d","e"],"series":[{"name":"S","values":[1,null,3,null,null]}]}`,
  "forty labels": JSON.stringify({
    type: "line",
    labels: Array.from({ length: 40 }, (_unused, index) => `Week ${index + 1}`),
    series: [{ name: "S", values: Array.from({ length: 40 }, (_unused, index) => Math.sin(index / 4) * 50 + 60) }],
  }),
  "long names": JSON.stringify({
    type: "bar",
    yLabel: "Terawatt hours generated per year",
    labels: ["Democratic Republic of the Congo", "United Kingdom of Great Britain", "Federated States of Micronesia", "X"],
    series: [{ name: "A very long series name that keeps going", values: [3, 1_000_000, 250_000, 12] }],
  }),
  huge: `{"type":"line","labels":["a","b","c"],"series":[{"name":"S","values":[1e12,5e12,3.2e12]}]}`,
  tiny: `{"type":"line","labels":["a","b","c"],"series":[{"name":"S","values":[0.0001,0.0004,0.0002]}]}`,
};

function overlaps(layout: ReturnType<typeof layoutCartesian>): boolean {
  const boxes = layout.labels.map((label) => {
    const width = textWidth(label.text, 11);
    const left = label.anchor === "middle" ? label.x - width / 2 : label.anchor === "start" ? label.x : label.x - width;
    return [left, left + width] as const;
  });
  return boxes.some((box, index) => index > 0 && box[0] < (boxes[index - 1]?.[1] ?? -Infinity) + 2);
}

describe("chart drawing", () => {
  it.each(Object.entries(AWKWARD))("draws %s without a broken coordinate or touching labels", (_name, source) => {
    const spec = must(source);
    for (const width of [300, 520, 688, 1100]) {
      const layout = layoutCartesian(spec, width, Math.round(width * 0.5));
      const markup = drawCartesian(spec, layout, PALETTE, { active: 0 });
      expect(markup).not.toMatch(/NaN|Infinity|undefined/);
      expect(overlaps(layout)).toBe(false);
      // Tick labels are always at least a line apart.
      const ys = layout.ticks.map((tick) => tick.y);
      expect(ys.every((y, index) => index === 0 || Math.abs(y - (ys[index - 1] ?? 0)) >= 14)).toBe(true);
      expect(layout.plot.right).toBeGreaterThan(layout.plot.left);
      expect(layout.labels.every((label) => label.x >= 0 && label.x <= width)).toBe(true);
    }
    expect(renderStandaloneChart(spec, PALETTE)).not.toMatch(/NaN|Infinity|undefined/);
  });

  it("thins a crowded axis but keeps the first and the latest label", () => {
    const spec = must(AWKWARD["forty labels"]!);
    const layout = layoutCartesian(spec, 520, 260);
    expect(layout.labels.length).toBeLessThan(12);
    expect(layout.labels[0]?.index).toBe(0);
    expect(layout.labels.at(-1)?.index).toBe(39);
  });

  it("starts bars at zero and zooms a narrow line in", () => {
    const narrow = `{"labels":["a","b","c","d"],"series":[{"name":"S","values":[98,101,99,102]}]`;
    expect(layoutCartesian(must(`{"type":"bar",${narrow.slice(1)}}`), 600, 300).scale.min).toBe(0);
    expect(layoutCartesian(must(`{"type":"line",${narrow.slice(1)}}`), 600, 300).scale.min).toBeGreaterThan(90);
  });

  it("finds the point nearest the pointer", () => {
    const layout = layoutCartesian(must(LINE), 600, 300);
    expect(nearestIndex(layout, layout.xs[2]! + 3)).toBe(2);
    expect(nearestIndex(layout, -50)).toBe(0);
    expect(nearestIndex(layout, 5000)).toBe(3);
  });

  it("uses distinct marker shapes across line series so charts do not rely on colour alone", () => {
    const multi = must(`{"type":"line","labels":["Q1","Q2","Q3"],"series":[{"name":"A","values":[1,2,3]},{"name":"B","values":[2,3,4]},{"name":"C","values":[3,4,5]}]}`);
    const layout = layoutCartesian(multi, 520, 260);
    const markup = drawCartesian(multi, layout, PALETTE);
    expect(markup).toContain("<circle ");
    expect(markup).toContain("<rect ");
    expect(markup).toContain("<polygon ");
  });

  it("keeps a smooth line inside the range of its points", () => {
    const path = smoothPath([[0, 100], [50, 100], [100, 0], [150, 0]]);
    const ys = [...path.matchAll(/,(-?[\d.]+)/g)].map((match) => Number(match[1]));
    expect(Math.min(...ys)).toBeGreaterThanOrEqual(0);
    expect(Math.max(...ys)).toBeLessThanOrEqual(100);
  });

  it("draws a donut whose slices add up to the whole, even with one slice", () => {
    const spec = must(`{"type":"donut","labels":["Solar","Wind","Hydro"],"series":[{"name":"S","values":[55,30,15]}]}`);
    const layout = layoutDonut(spec, 240);
    expect(layout.total).toBe(100);
    expect(layout.slices.reduce((sum, slice) => sum + slice.share, 0)).toBeCloseTo(1);
    expect(drawDonut(spec, layout, PALETTE, { active: 1 })).toContain("30%");

    const single = must(`{"type":"donut","labels":["All"],"series":[{"name":"S","values":[12]}]}`);
    expect(drawDonut(single, layoutDonut(single, 240), PALETTE)).not.toMatch(/NaN|Infinity/);
  });

  it("escapes text, so a title cannot break out of the saved file", () => {
    const spec = must(`{"type":"bar","title":"A < B & \\"C\\" </svg><script>","labels":["<b>"],"series":[{"name":"S","values":[1]}],"takeaway":"x > y"}`);
    const file = renderStandaloneChart(spec, PALETTE);
    expect(file).not.toContain("<script>");
    expect(file).not.toContain("<b>");
    expect(file).toContain("A &lt; B &amp; &quot;C&quot;");
    expect(file.startsWith("<?xml")).toBe(true);
  });

  it("saves comparison cards and donuts as files too", () => {
    const cards = must(`{"type":"comparison","title":"Now","metrics":[{"label":"A","value":"12%"},{"label":"B","value":4}]}`);
    expect(renderStandaloneChart(cards, PALETTE)).toContain("12%");
    const donut = must(`{"type":"donut","labels":["a","b"],"series":[{"name":"S","values":[3,1]}]}`);
    expect(renderStandaloneChart(donut, PALETTE)).toContain("75%");
  });

  it("detects cloudless-chart payloads even when a small model labels the fence json", () => {
    expect(isChartJsonBlock("json", LINE)).toBe(true);
    expect(isChartJsonBlock("", LINE)).toBe(true);
    expect(isChartJsonBlock("json", '{"name":"cloudless","version":"1.0.0"}')).toBe(false);
    expect(isChartJsonBlock("typescript", LINE)).toBe(false);
  });
});
