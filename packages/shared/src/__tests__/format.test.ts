import { describe, expect, it } from "vitest";
import { formatBytes, formatEta } from "../index.js";

describe("formatBytes", () => {
  it.each([
    [0, "0 B"], [-42, "0 B"], [NaN, "0 B"], [Infinity, "0 B"],
    [1, "1 B"], [1023, "1023 B"], [1024, "1 KB"], [2048, "2 KB"],
    [1024 ** 2, "1 MB"], [1.5 * 1024 ** 3, "1.5 GB"], [1024 ** 4, "1.0 TB"],
  ] as const)("formats %s bytes as %s", (value, expected) => {
    expect(formatBytes(value)).toBe(expected);
  });
});

describe("formatEta", () => {
  it.each([
    [null, ""], [0, ""], [-2, ""], [NaN, ""], [Infinity, ""],
    [0.2, "1s left"], [59, "59s left"], [60, "1m left"], [61, "1m 1s left"],
    [119.9, "2m left"], [3599.9, "1h 0m left"],
    [3599, "59m 59s left"], [3600, "1h 0m left"], [7380, "2h 3m left"],
  ] as const)("formats %s seconds as %s", (value, expected) => {
    expect(formatEta(value)).toBe(expected);
  });
});
