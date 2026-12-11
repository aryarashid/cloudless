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
