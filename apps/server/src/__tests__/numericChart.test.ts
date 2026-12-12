import { describe, expect, it } from "vitest";
import { numericChartFromPrompt } from "../runtime/numericChart.js";
import { pictureToolChoice } from "../runtime/promptRouter.js";

describe("quarterly input", () => {
  it.each([
    "A: Q1 2, Q1 5", "A: Q2 3, Q1 1", "A: Q1 1, Q2 2; B: Q2 4, Q3 5",
    "A (m): Q1 1, Q2 2; B (kg): Q1 4, Q2 6", "A: Q1 1, Q2 2; a: Q1 3, Q2 4",
    "A: Q1 1, Q2 Infinity", "A: Q1 1, Q2 2. Then forecast the next year.",
  ])("defers incomplete or ambiguous data to the full chart route: %s", (rows) => {
    expect(numericChartFromPrompt("Plot these quarterly figures: " + rows)).toBeNull();
  });
  it("keeps supplied dates and period endpoints from pasted tables", () => {
    const result = numericChartFromPrompt("Plot this CSV as a line chart:\nDate,North,South\n2025-10-05,3,8\n2026-01-09,6,10");
    expect(result?.content).toContain('"labels":["2025-10-05","2026-01-09"]');
    expect(result?.content).toContain("North went from 3 to 6 (+100%)");
    expect(result?.content).toContain("South went from 8 to 10 (+25%)");
    expect(numericChartFromPrompt("Plot this CSV:\nDate,North,South\nQ1,3,8\nQ2,7")).toBeNull();
  });
  it("only charts a single well-formed time series file with a simple instruction", () => {
    const content = "Year\tCost (USD)\n2025\t5.25\n2026\t8";
    const file = { name: "cost.tsv", content, size: content.length };
    expect(numericChartFromPrompt("Graph this TSV as an area chart", [file])?.content).toContain('"type":"area"');
    expect(numericChartFromPrompt("Plot this file and forecast 2027", [file])).toBeNull();
    expect(numericChartFromPrompt("Plot this file", [file, file])).toBeNull();
    for (const value of ['"5.25', '1,234', '1,23.4', '1,234,56', '1,5', '5"']) {
      expect(numericChartFromPrompt("Plot this file", [{ ...file, content: content.replace("5.25", value) }])).toBeNull();
    }
    expect(numericChartFromPrompt("Plot this CSV:\nYear,A (kg),B (m)\n2025,1,2\n2026,2,3")).toBeNull();
  });
  it("uses actual endpoints and avoids percentage changes across zero", () => {
    const result = numericChartFromPrompt("Plot quarterly figures as a bar chart: Loss: Q2 -3.5, Q3 5; Start: Q2 0, Q3 9.");
    expect(result?.content).toContain('"type":"bar"');
    expect(result?.content).toContain('"labels":["Q2","Q3"]');
    expect(result?.content).toContain("Loss went from -3.5 to 5");
    expect(result?.content).not.toContain("%");
  });
});

it("uses the picture tool for requested artwork and keeps ordinary coding requests local to code", () => {
  for (const prompt of ["Build a landing page with a hero image", "Generate any needed images", "Draw a fox", "Build a page and paint a charcoal illustration"]) expect(pictureToolChoice(prompt)).toBe(true);
  for (const prompt of ["Build a focus timer", "Draw an SVG illustration", "Make an image converter", "Analyze the uploaded photo"]) expect(pictureToolChoice(prompt)).toBeUndefined();
  expect(pictureToolChoice("Build a landing page without any images")).toBe(false);
});
