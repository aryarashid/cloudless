/**
 * The sums behind the Storage tab: what fills the usage bar, how the limit choices map to the
 * setting, and how long ago a model was used. DOM-free.
 */

import { UNLIMITED_STORAGE_BUDGET_GB, type StorageSummary, type StorageUsageItem } from "@cloudless/shared";

const GB = 1024 ** 3;

/** The setting value that lets Cloudless choose a limit from the free space on this computer. */
export const AUTOMATIC_LIMIT_GB = 0;
export const UNLIMITED_LIMIT_GB = UNLIMITED_STORAGE_BUDGET_GB;

export const LIMIT_CHOICES: readonly { gb: number; label: string }[] = [
  { gb: AUTOMATIC_LIMIT_GB, label: "Automatic" },
  { gb: 15, label: "15 GB" },
  { gb: 30, label: "30 GB" },
  { gb: 50, label: "50 GB" },
  { gb: UNLIMITED_LIMIT_GB, label: "Unlimited" },
];

/** The saved limit as one of the choices. A value set elsewhere is kept as it is. */
export function normalizeLimit(budgetGB: number | null | undefined): number {
  if (typeof budgetGB !== "number" || !Number.isFinite(budgetGB) || budgetGB <= 0) return AUTOMATIC_LIMIT_GB;
  return budgetGB >= UNLIMITED_LIMIT_GB ? UNLIMITED_LIMIT_GB : budgetGB;
}

export const isUnlimited = (budgetGB: number | null | undefined): boolean =>
  normalizeLimit(budgetGB) === UNLIMITED_LIMIT_GB;

export type UsageSegmentId = "chat" | "studio" | "images" | "engines" | "cache" | "history";

export interface UsageSegment {
  id: UsageSegmentId;
  label: string;
  bytes: number;
}

const bytesOf = (value: number | null | undefined): number =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;

/**
 * What Cloudless keeps on disk, in the order the bar draws it. Named groups come straight
 * from the report. Chat history is whatever is left of the total, so the bar always adds up.
 */
export function usageSegments(summary: StorageSummary): UsageSegment[] {
  const chat = bytesOf(summary.modelsBytes);
  const studio = bytesOf(summary.imageModelsBytes);
  const images = bytesOf(summary.generatedImagesBytes);
  const engines = bytesOf(summary.enginesBytes);
  const cache = bytesOf(summary.cacheAndLogsBytes);
  const history = Math.max(0, bytesOf(summary.totalUsedBytes) - chat - studio - images - engines - cache);
  const segments: UsageSegment[] = [
    { id: "chat", label: "Chat models", bytes: chat },
    { id: "studio", label: "Image studio", bytes: studio },
    { id: "images", label: "Generated images", bytes: images },
  ];
  if (engines > 0) segments.push({ id: "engines", label: "AI engines", bytes: engines });
  segments.push(
    { id: "cache", label: "Cache and logs", bytes: cache },
    { id: "history", label: "Chat history", bytes: history },
  );
  return segments;
}

export const usedBytes = (summary: StorageSummary): number =>
  Math.max(
    bytesOf(summary.totalUsedBytes),
    usageSegments(summary).reduce((sum, segment) => sum + segment.bytes, 0),
  );

export interface UsageScale {
  /** What the full width of the bar stands for. */
  capacityBytes: number;
  /** True when the bar is measured against the storage limit, false when against the whole disk. */
  againstLimit: boolean;
  /** The limit in force, in GB. A limit just chosen counts at once, before the next report arrives. */
  limitGB: number;
  /** How far past the limit Cloudless is. Zero when it fits. */
  overBytes: number;
}

/**
 * The bar is measured against the storage limit when there is one that this disk can hold.
 * Otherwise it is measured against what Cloudless uses plus the free space.
 */
export function usageScale(summary: StorageSummary, settingGB: number | null | undefined): UsageScale {
  const used = usedBytes(summary);
  const free = bytesOf(summary.freeDiskBytes);
  const disk = used + free;
  const choice = normalizeLimit(settingGB);
  // An explicit choice is known here. Only the automatic limit has to come from the report.
  const limit = choice === AUTOMATIC_LIMIT_GB ? bytesOf(summary.budgetBytes) : choice * GB;
  const limitGB = limit / GB;
  const limited = choice !== UNLIMITED_LIMIT_GB && limit > 0 && (free === 0 || limit <= disk);
  if (!limited) return { capacityBytes: Math.max(disk, 1), againstLimit: false, limitGB, overBytes: 0 };
  return {
    capacityBytes: Math.max(limit, used, 1),
    againstLimit: true,
    limitGB,
    overBytes: Math.max(0, used - limit),
  };
}

const VISUAL_FLOOR_MIN_BYTES = 1024 * 1024;

/** Each segment's share of the bar, as a percentage. Real megabyte-scale amounts stay visible without exaggerating tiny byte counts. */
export function segmentWidths(segments: readonly UsageSegment[], capacityBytes: number): number[] {
  const cap = Math.max(capacityBytes, 1);
  const floor = 0.6;
  const raw = segments.map((segment) => {
    if (segment.bytes <= 0) return 0;
    const exact = (segment.bytes / cap) * 100;
    return segment.bytes >= VISUAL_FLOOR_MIN_BYTES || exact >= 0.2 ? Math.max(floor, exact) : exact;
  });
  const total = raw.reduce((sum, width) => sum + width, 0);
  return total > 100 ? raw.map((width) => (width / total) * 100) : raw;
}

/** A whole-number limit reads as "30 GB", anything else as "42.5 GB". */
export function limitLabel(gb: number): string {
  const rounded = Math.round(gb * 10) / 10;
  return `${Number.isInteger(rounded) ? rounded : rounded.toFixed(1)} GB`;
}

/** Accepts timestamps in seconds or milliseconds. */
const toMillis = (timestamp: number): number => (timestamp < 1e12 ? timestamp * 1000 : timestamp);

const plural = (count: number, unit: string): string => `${count} ${unit}${count === 1 ? "" : "s"}`;

/** "3 days ago". Null when there is no time to speak of. */
export function timeAgo(timestamp: number | null | undefined, now: number = Date.now()): string | null {
  if (typeof timestamp !== "number" || !Number.isFinite(timestamp) || timestamp <= 0) return null;
  const minutes = Math.floor(Math.max(0, now - toMillis(timestamp)) / 60_000);
  if (minutes < 2) return "just now";
  if (minutes < 60) return `${plural(minutes, "minute")} ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${plural(hours, "hour")} ago`;
  const days = Math.floor(hours / 24);
  if (days === 1) return "yesterday";
  if (days < 30) return `${plural(days, "day")} ago`;
  const months = Math.floor(days / 30);
  if (months < 12) return `${plural(months, "month")} ago`;
  return "over a year ago";
}

/** "Last used 3 days ago", for a model row. */
export function lastUsedLabel(timestamp: number | null | undefined, now: number = Date.now()): string {
  const ago = timeAgo(timestamp, now);
  return ago ? `Last used ${ago}` : "Not used yet";
}

export type InstalledModelItem = StorageUsageItem & { kind: "chat_model" | "image_model" };

/** The models on this computer, largest first, so the best space savings lead. */
export function installedModelItems(summary: StorageSummary): InstalledModelItem[] {
  return (summary.items ?? [])
    .filter((item): item is InstalledModelItem => item.kind === "chat_model" || item.kind === "image_model")
    .sort((a, b) => b.bytes - a.bytes);
}

/** The sentence under the limit choices. */
export function limitExplanation(summary: StorageSummary | null, settingGB: number | null | undefined): string {
  const choice = normalizeLimit(settingGB);
  if (choice === UNLIMITED_LIMIT_GB) return "Cloudless can use as much of this computer's free space as it needs.";
  if (choice === AUTOMATIC_LIMIT_GB) {
    const chosen = summary && summary.budgetBytes > 0 ? limitLabel(summary.budgetBytes / GB) : null;
    return chosen
      ? `Cloudless set a limit of about ${chosen}, based on the free space on this computer.`
      : "Cloudless picks a limit from the free space on this computer.";
  }
  return `Cloudless keeps its models, images and caches within ${limitLabel(choice)}.`;
}
