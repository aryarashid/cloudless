import type { AccelerationInfo, CatalogStatus, ModelState, SetupStatus } from "@cloudless/shared";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { ModelsTab } from "../../components/settings/SettingsModal";
import { fitsThisComputer, matchesModelFilter, modelErrorLabel, modelFitLabel, otherModels } from "../models";

const JARGON = /workbench|cloudless-chart|subagent|swarm|tool call|inference|llama\.cpp|gguf|\bmlx\b/i;

function makeModel(
  id: string,
  opts: {
    role?: "fast" | "balanced" | "smart";
    specialty?: "coding" | "reasoning";
    mmproj?: boolean;
    minRamGB?: number;
    recommendedRamGB?: number;
    recommended?: boolean;
    score?: number;
    fit?: "best" | "great" | "good" | "tight" | "too_large";
    fitLabel?: string;
  } = {},
): ModelState {
  const role = opts.role ?? "smart";
  return {
    definition: {
      id,
      displayName: `Model ${id}`,
      shortName: `Model ${id}`,
      family: "Qwen",
      parameterLabel: "9B",
      quantization: "Q4_K_M",
      role,
      roleLabel: role === "fast" ? "Fast" : role === "balanced" ? "Balanced" : "Smart",
      ...(opts.specialty ? { specialty: opts.specialty } : {}),
      tagline: "Clear local helper",
      description: "Test model description.",
      sizeBytes: 5e9,
      minRamGB: opts.minRamGB ?? 12,
      recommendedRamGB: opts.recommendedRamGB ?? 16,
      contextLength: 32_768,
      supportsReasoning: true,
      hfRepo: `unsloth/${id}`,
      hfRevision: "a".repeat(40),
      hfFile: `${id}.gguf`,
      downloadUrl: `https://huggingface.co/unsloth/${id}/resolve/${"a".repeat(40)}/${id}.gguf`,
      ...(opts.mmproj
        ? {
            mmproj: {
              hfFile: "mmproj.gguf",
              downloadUrl: "https://huggingface.co/unsloth/x/resolve/a/mmproj.gguf",
              sizeBytes: 500e6,
              sha256: "b".repeat(64),
            },
          }
        : {}),
    },
    recommended: opts.recommended ?? false,
    recommendedRole: opts.recommended ? role : null,
    status: "not_installed",
    downloadedBytes: 0,
    totalBytes: 5e9,
    progress: 0,
    speedBytesPerSec: 0,
    etaSeconds: null,
    error: null,
    isActive: false,
    isLoading: false,
    localPath: null,
    ...(opts.score !== undefined
      ? {
          rank: {
            score: opts.score,
            fit: opts.fit ?? "great",
            fitLabel: opts.fitLabel ?? "Great fit",
            estimatedMemoryGB: 7,
            speedEstimate: "fast",
            roleScores: { fast: 60, balanced: 80, smart: opts.score },
          },
        }
      : {}),
  };
}

describe("model ranking and filtering helpers", () => {
  it("sorts otherModels by rank score descending and moves too_large models to the end", () => {
    const rec = makeModel("rec", { recommended: true, role: "fast", score: 90, fit: "best", fitLabel: "Top fit for this computer" });
    const huge = makeModel("huge", { score: 98, fit: "too_large", fitLabel: "Needs more memory", minRamGB: 80 });
    const mid = makeModel("mid", { score: 78, fit: "good", fitLabel: "Runs well here" });
    const top = makeModel("top", { score: 92, fit: "great", fitLabel: "Great fit" });

    const sorted = otherModels([rec, huge, mid, top]);
    expect(sorted.map((m) => m.definition.id)).toEqual(["top", "mid", "huge"]);
    expect(fitsThisComputer(top, 16)).toBe(true);
    expect(fitsThisComputer(huge, 16)).toBe(false);
    expect(modelFitLabel(top, 16)).toBe("Great fit");
    expect(modelFitLabel(rec, 16)).toBeNull();
    expect(modelFitLabel(huge, 16)).toBe("Needs more memory");
  });

  it("filters models cleanly by coding, reasoning, and vision", () => {
    const coder = makeModel("coder", { specialty: "coding", mmproj: true });
    const reasoner = makeModel("reasoner", { specialty: "reasoning", mmproj: false });
    const generalFast = makeModel("fast", { role: "fast", mmproj: true });

    expect(matchesModelFilter(coder, "coding")).toBe(true);
    expect(matchesModelFilter(reasoner, "coding")).toBe(false);
    expect(matchesModelFilter(reasoner, "reasoning")).toBe(true);
    expect(matchesModelFilter(coder, "vision")).toBe(true);
    expect(matchesModelFilter(generalFast, "vision")).toBe(true);
    expect(matchesModelFilter(reasoner, "vision")).toBe(false);
  });

  it("renders ModelsTab with ranked models, collapsible oversized models, catalog check button, and zero jargon", () => {
    const setup = {
      phase: "ready",
      activeModelId: null,
      recommendedModelIds: ["rec"],
      hardware: {
        platform: "darwin",
        arch: "arm64",
        cpuModel: "Apple M3",
        cpuCores: 8,
        totalMemoryGB: 16,
        freeDiskBytes: 150e9,
        gpuAcceleration: "metal",
        gpuName: "Apple M3",
        isAppleSilicon: true,
        tierLabel: "Standard",
        summary: "MacBook Pro",
      },
    } as unknown as SetupStatus;
    const acceleration: AccelerationInfo = {
      activeEngine: "mlx",
      backend: "mlx",
      label: "Apple MLX",
      detail: "Native Apple silicon inference with MLX, 4-bit weights.",
      mlxAvailable: true,
      canInstallMlx: false,
      preference: "auto",
    };
    const catalog: CatalogStatus = {
      source: "bundled",
      updatedAt: "2026-12-03",
      lastCheckedAt: null,
      modelCount: 34,
      addedCount: 0,
      checking: false,
      error: null,
    };
    const list = [
      makeModel("rec", { recommended: true, role: "fast", score: 88, fit: "best", fitLabel: "Top fit for this computer" }),
      makeModel("fit1", { score: 91, fit: "great", fitLabel: "Great fit", specialty: "coding" }),
      makeModel("fit2", { score: 82, fit: "good", fitLabel: "Runs well here", mmproj: true }),
      makeModel("fit3", { score: 75, fit: "good", fitLabel: "Runs well here" }),
      makeModel("fit4", { score: 70, fit: "tight", fitLabel: "May run slowly here" }),
      makeModel("huge", { score: 15, fit: "too_large", fitLabel: "Needs more memory", minRamGB: 80 }),
    ];
    const noop = () => undefined;
    const html = renderToStaticMarkup(
      createElement(ModelsTab, {
        setup,
        models: list,
        imageModels: [],
        acceleration,
        catalog,
        webAccessEnabled: true,
        onDownload: noop,
        onCancel: noop,
        onDelete: noop,
        onRerunSetup: noop,
        onPauseDownloads: noop,
        onResumeDownloads: noop,
        onRefreshCatalog: noop,
        onOpenStorage: noop,
        onOpenComputer: noop,
      }),
    );

    expect(html).toContain("Model fit1");
    expect(html).toContain("Great fit");
    expect(html).toContain("Models that need more memory (1)");
    expect(html).toContain("Check for new models");
    expect(html).toContain("34 models");
    expect(html).toContain("Coding");
    expect(html).toContain("Vision");
    expect(html).not.toMatch(JARGON);

    const offlineHtml = renderToStaticMarkup(
      createElement(ModelsTab, {
        setup,
        models: list,
        imageModels: [],
        acceleration,
        catalog,
        webAccessEnabled: false,
        onDownload: noop,
        onCancel: noop,
        onDelete: noop,
        onRerunSetup: noop,
        onPauseDownloads: noop,
        onResumeDownloads: noop,
        onRefreshCatalog: noop,
        onOpenStorage: noop,
        onOpenComputer: noop,
      }),
    );
    expect(offlineHtml).toContain("Web access is off in This computer");
    expect(offlineHtml).not.toMatch(JARGON);
  });

  it("names the model on every row button, so a screen reader can tell the rows apart", () => {
    const starter = makeModel("starter", { recommended: true, role: "fast", score: 90 });
    starter.definition.displayName = "Qwen 3.5 Swift";
    const fetching = makeModel("fetching", { score: 80 });
    fetching.status = "downloading";
    fetching.downloadedBytes = 1e9;
    fetching.progress = 0.2;
    const kept = makeModel("kept", { score: 70 });
    kept.status = "installed";
    kept.localPath = "/models/kept.gguf";
    kept.definition.source = "user-file";
    const failed = makeModel("failed", { score: 60 });
    failed.status = "error";
    failed.error = "Download server replied 404";
    const setup = {
      phase: "ready",
      activeModelId: null,
      recommendedModelIds: ["starter"],
      backgroundDownloadsActive: false,
      backgroundDownloadsPaused: false,
      hardware: { totalMemoryGB: 32, gpuAcceleration: "metal", isAppleSilicon: true },
    } as unknown as SetupStatus;
    const acceleration: AccelerationInfo = {
      activeEngine: "llama",
      backend: "metal",
      label: "Metal",
      detail: "",
      mlxAvailable: false,
      canInstallMlx: false,
      preference: "auto",
    } as unknown as AccelerationInfo;
    const noop = () => undefined;
    const html = renderToStaticMarkup(
      createElement(ModelsTab, {
        setup,
        models: [starter, fetching, kept, failed],
        imageModels: [],
        acceleration,
        catalog: null,
        webAccessEnabled: true,
        onDownload: noop,
        onCancel: noop,
        onDelete: noop,
        onRerunSetup: noop,
        onPauseDownloads: noop,
        onResumeDownloads: noop,
        onRefreshCatalog: noop,
        onOpenStorage: noop,
        onOpenComputer: noop,
      }),
    );
    // A recommended model shows its role first, then its full name; the label carries both.
    expect(html).toContain('aria-label="Download Fast, Qwen 3.5 Swift"');
    expect(html).toContain('aria-label="Cancel Model fetching download"');
    expect(html).toContain('aria-label="Remove Model kept"');
    expect(html).toContain('aria-label="Try again Model failed"');
  });

  it("shows actionable, jargon-free download error reasons in Settings", () => {
    const samples = [
      ["This download needs 33.6 GB, which exceeds your 80 GB storage limit.", "storage limit"],
      ["Your disk is full. Free up some space and try again.", "disk space"],
      ["Download server replied 404", "temporarily unavailable"],
      ["Download server replied 429", "busy right now"],
      ["Couldn't reach the download server. Check your internet connection.", "connection dropped"],
      ["The downloaded model failed its integrity check (SHA-256 mismatch).", "incomplete"],
      [null, "The download didn't finish"],
    ] as const;

    for (const [raw, expected] of samples) {
      const label = modelErrorLabel(raw);
      expect(label.toLowerCase()).toContain(expected.toLowerCase());
      expect(label).not.toMatch(JARGON);
      expect(label).not.toMatch(/404|429|sha-?256|enospc/i);
    }

    const failed = makeModel("qwen4-35b-a3b", { recommended: true, role: "smart", score: 95 });
    failed.status = "error";
    failed.error = "This download needs 33.6 GB, which exceeds your 80 GB storage limit (12 GB left).";
    const setup = {
      phase: "ready",
      activeModelId: null,
      recommendedModelIds: ["qwen4-35b-a3b"],
      backgroundDownloadsActive: false,
      backgroundDownloadsPaused: false,
      hardware: { totalMemoryGB: 128, gpuAcceleration: "metal", isAppleSilicon: true },
    } as unknown as SetupStatus;
    const acceleration: AccelerationInfo = {
      activeEngine: "mlx",
      backend: "mlx",
      label: "Apple MLX",
      detail: "Native Apple silicon",
      mlxAvailable: true,
      canInstallMlx: false,
      preference: "auto",
    };
    const noop = () => undefined;
    const html = renderToStaticMarkup(
      createElement(ModelsTab, {
        setup,
        models: [failed],
        imageModels: [],
        acceleration,
        catalog: null,
        webAccessEnabled: true,
        onDownload: noop,
        onCancel: noop,
        onDelete: noop,
        onRerunSetup: noop,
        onPauseDownloads: noop,
        onResumeDownloads: noop,
        onRefreshCatalog: noop,
        onOpenStorage: noop,
        onOpenComputer: noop,
      }),
    );
    expect(html).toContain("Not enough room in your storage limit");
    expect(html).not.toMatch(JARGON);
  });
});
