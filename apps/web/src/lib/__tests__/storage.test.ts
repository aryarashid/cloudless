import type { StorageSummary } from "@cloudless/shared";
import { describe, expect, it } from "vitest";

import {
  AUTOMATIC_LIMIT_GB,
  UNLIMITED_LIMIT_GB,
  installedModelItems,
  lastUsedLabel,
  limitExplanation,
  limitLabel,
  normalizeLimit,
  segmentWidths,
  usageScale,
  usageSegments,
} from "../storage";

const GB = 1024 ** 3;

function summary(patch: Partial<StorageSummary> = {}): StorageSummary {
  return {
    totalUsedBytes: 12 * GB,
    freeDiskBytes: 200 * GB,
    budgetBytes: 30 * GB,
    budgetGB: 30,
    autoCleanupEnabled: true,
    modelsBytes: 8 * GB,
    imageModelsBytes: 3 * GB,
    generatedImagesBytes: 0.5 * GB,
    cacheAndLogsBytes: 0.25 * GB,
    reclaimableBytes: 0,
    items: [],
    lastCleanedAt: null,
    ...patch,
  };
}

describe("usageSegments", () => {
  it("adds up to the total, with chat history as the remainder", () => {
    const segments = usageSegments(summary());
    expect(segments.map((segment) => segment.id)).toEqual(["chat", "studio", "images", "cache", "history"]);
    expect(segments.reduce((sum, segment) => sum + segment.bytes, 0)).toBe(12 * GB);
    expect(segments.at(-1)?.bytes).toBe(0.25 * GB);
  });

  it("never reports a negative remainder", () => {
    const segments = usageSegments(summary({ totalUsedBytes: 1 * GB }));
    expect(segments.at(-1)?.bytes).toBe(0);
  });
});

describe("usageScale", () => {
  it("measures against the limit when there is one", () => {
    expect(usageScale(summary(), 30)).toEqual({
      capacityBytes: 30 * GB,
      againstLimit: true,
      limitGB: 30,
      overBytes: 0,
    });
  });

  it("reports how far over the limit Cloudless is", () => {
    const scale = usageScale(summary({ budgetBytes: 10 * GB, budgetGB: 10 }), 10);
    expect(scale.againstLimit).toBe(true);
    // A limit chosen a moment ago applies before the report catches up.
    expect(usageScale(summary({ budgetBytes: 42 * GB, budgetGB: 42 }), 10).overBytes).toBe(2 * GB);
    expect(usageScale(summary({ budgetBytes: 42 * GB, budgetGB: 42 }), 0).limitGB).toBe(42);
    expect(scale.capacityBytes).toBe(12 * GB);
    expect(scale.overBytes).toBe(2 * GB);
  });

  it("measures against the disk when the limit is off or larger than the disk", () => {
    expect(usageScale(summary({ budgetBytes: 2000 * GB }), UNLIMITED_LIMIT_GB)).toEqual({
      capacityBytes: 212 * GB,
      againstLimit: false,
      limitGB: 2000,
      overBytes: 0,
    });
    expect(usageScale(summary({ budgetBytes: 500 * GB }), 500).againstLimit).toBe(false);
  });
});

describe("segmentWidths", () => {
  it("keeps megabyte-scale amounts visible without exaggerating tiny byte counts", () => {
    const tiny = segmentWidths(usageSegments(summary({ cacheAndLogsBytes: 72 })), 30 * GB);
    expect(tiny[3]).toBeLessThan(0.01);

    const segments = usageSegments(summary({ cacheAndLogsBytes: 5 * 1024 * 1024 }));
    const widths = segmentWidths(segments, 30 * GB);
    expect(widths[3]).toBeGreaterThan(0.5);
    expect(widths.reduce((sum, width) => sum + width, 0)).toBeLessThanOrEqual(100.0001);
    expect(segmentWidths(segments, 1 * GB).reduce((sum, width) => sum + width, 0)).toBeCloseTo(100, 4);
  });

  it("gives nothing to an empty segment", () => {
    const widths = segmentWidths(usageSegments(summary({ generatedImagesBytes: 0 })), 30 * GB);
    expect(widths[2]).toBe(0);
  });
});

describe("limits", () => {
  it("reads the saved setting as a choice", () => {
    expect(normalizeLimit(undefined)).toBe(AUTOMATIC_LIMIT_GB);
    expect(normalizeLimit(0)).toBe(AUTOMATIC_LIMIT_GB);
    expect(normalizeLimit(30)).toBe(30);
    expect(normalizeLimit(100)).toBe(100);
    expect(normalizeLimit(5000)).toBe(UNLIMITED_LIMIT_GB);
  });

  it("labels whole and fractional sizes", () => {
    expect(limitLabel(30)).toBe("30 GB");
    expect(limitLabel(42.46)).toBe("42.5 GB");
  });

  it("explains each kind of limit", () => {
    expect(limitExplanation(summary({ budgetBytes: 42 * GB }), 0)).toContain("about 42 GB");
    expect(limitExplanation(null, 0)).toContain("picks a limit");
    expect(limitExplanation(summary(), 30)).toContain("within 30 GB");
    expect(limitExplanation(summary(), UNLIMITED_LIMIT_GB)).toContain("as much");
  });
});

describe("lastUsedLabel", () => {
  const now = Date.UTC(2026, 10, 29, 12);
  const ago = (ms: number) => now - ms;
  const MINUTE = 60_000;
  const HOUR = 60 * MINUTE;
  const DAY = 24 * HOUR;

  it("covers the range from never to long ago", () => {
    expect(lastUsedLabel(null, now)).toBe("Not used yet");
    expect(lastUsedLabel(ago(30_000), now)).toBe("Last used just now");
    expect(lastUsedLabel(ago(12 * MINUTE), now)).toBe("Last used 12 minutes ago");
    expect(lastUsedLabel(ago(HOUR), now)).toBe("Last used 1 hour ago");
    expect(lastUsedLabel(ago(DAY + HOUR), now)).toBe("Last used yesterday");
    expect(lastUsedLabel(ago(3 * DAY), now)).toBe("Last used 3 days ago");
    expect(lastUsedLabel(ago(65 * DAY), now)).toBe("Last used 2 months ago");
    expect(lastUsedLabel(ago(400 * DAY), now)).toBe("Last used over a year ago");
  });

  it("accepts timestamps in seconds", () => {
    expect(lastUsedLabel(Math.floor(ago(3 * DAY) / 1000), now)).toBe("Last used 3 days ago");
  });
});

describe("installedModelItems", () => {
  it("keeps only models, largest first", () => {
    const items = installedModelItems(
      summary({
        items: [
          { id: "a", label: "Small", kind: "chat_model", bytes: 2 * GB, lastUsedAt: null, deletable: true },
          { id: "logs", label: "Logs", kind: "logs", bytes: 9 * GB, lastUsedAt: null, deletable: false },
          { id: "b", label: "Studio", kind: "image_model", bytes: 4 * GB, lastUsedAt: null, deletable: true },
        ],
      }),
    );
    expect(items.map((item) => item.id)).toEqual(["b", "a"]);
  });
});
