import type { CustomModelInspection, ModelState, SetupStatus } from "@cloudless/shared";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { InspectionCard } from "../../components/settings/CustomModelSection";
import { ModelsTab } from "../../components/settings/SettingsModal";
import { isInstalled, otherModels } from "../models";

function model(id: string, opts: { source?: "user-file" | "user-link"; installed?: boolean; recommended?: boolean } = {}): ModelState {
  return {
    definition: {
      id,
      displayName: `Model ${id}`,
      shortName: `Model ${id}`,
      family: opts.source ? "Custom" : "Qwen",
      ...(opts.source ? { source: opts.source } : {}),
      parameterLabel: "4B",
      quantization: "Q4_K_M",
      role: "fast",
      roleLabel: "Fast",
      tagline: opts.source ? "Added from a file on this computer" : "Quick replies",
      description: "Test",
      sizeBytes: 2e9,
      minRamGB: 4,
      recommendedRamGB: 8,
      contextLength: 8192,
      supportsReasoning: false,
      hfRepo: "local",
      hfFile: `${id}.gguf`,
      downloadUrl: opts.source === "user-file" ? "" : "https://huggingface.co/a/b/resolve/c/d.gguf",
    },
    recommended: opts.recommended ?? false,
    recommendedRole: opts.recommended ? "fast" : null,
    status: opts.installed ? "installed" : "not_installed",
    downloadedBytes: 0,
    totalBytes: 2e9,
    progress: opts.installed ? 1 : 0,
    speedBytesPerSec: 0,
    etaSeconds: null,
    error: null,
    isActive: false,
    isLoading: false,
    localPath: opts.installed ? `/m/${id}.gguf` : null,
  };
}

const setup = { phase: "ready", activeModelId: null, recommendedModelIds: ["rec"], hardware: { totalMemoryGB: 16 } } as unknown as SetupStatus;
const noop = () => undefined;

function renderTab(models: ModelState[]): string {
  return renderToStaticMarkup(
    createElement(ModelsTab, {
      setup,
      models,
      imageModels: [],
      acceleration: null,
      onDownload: noop,
      onCancel: noop,
      onDelete: noop,
      onRerunSetup: noop,
      onPauseDownloads: noop,
      onResumeDownloads: noop,
      onOpenStorage: noop,
      onOpenComputer: noop,
    }),
  );
}

describe("models a person adds", () => {
  it("lists them under Your models, apart from the catalog, with the add panel below", () => {
    const html = renderTab([model("rec", { recommended: true, installed: true }), model("other"), model("user-mine-1", { source: "user-file", installed: true })]);
    expect(html).toContain("Your models");
    expect(html).toContain("Model user-mine-1");
    expect(html).toContain("Add your own model");
    const more = html.slice(html.indexOf("More models"), html.indexOf("Your models"));
    expect(more).toContain("Model other");
    expect(more).not.toContain("Model user-mine-1");
  });

  it("offers Remove, not Download, when a file model's copy is gone", () => {
    const html = renderTab([model("rec", { recommended: true, installed: true }), model("user-gone-1", { source: "user-file" })]);
    const row = html.slice(html.indexOf("Model user-gone-1"));
    expect(row).toContain("copy is gone");
    expect(row).toContain("Remove");
    expect(row).not.toContain(">Download<");
  });

  it("shows them in the message box menu once installed", () => {
    const models = [model("rec", { recommended: true, installed: true }), model("user-mine-1", { source: "user-link", installed: true })];
    const extras = otherModels(models, setup).filter(isInstalled);
    expect(extras.map((m) => m.definition.id)).toEqual(["user-mine-1"]);
  });
});

const baseInspection: CustomModelInspection = {
  source: "user-link",
  ok: true,
  reasons: [],
  notes: ["Cloudless will give it 8,192 tokens of context on this computer (the model supports 40,960)."],
  name: "Qwen3-4B",
  fileName: "Qwen3-4B-Q4_K_M.gguf",
  repo: "unsloth/Qwen3-4B-GGUF",
  revision: "a".repeat(40),
  sizeBytes: 2.5e9,
  quantization: "Q4_K_M",
  parameterLabel: "4B",
  architecture: "qwen3",
  contextLength: 8192,
  nativeContextLength: 40960,
  estimatedMemoryGB: 4.1,
  fit: "great",
  fitLabel: "Great fit",
  speedEstimate: "fast",
  supportsReasoning: true,
  vision: false,
  alternatives: [
    { fileName: "Qwen3-4B-Q4_K_M.gguf", sizeBytes: 2.5e9, quantization: "Q4_K_M", fits: true },
    { fileName: "Qwen3-4B-Q8_0.gguf", sizeBytes: 4.3e9, quantization: "Q8_0", fits: true },
    { fileName: "Qwen3-4B-BF16.gguf", sizeBytes: 8e9, quantization: "BF16", fits: false },
  ],
  existingModelId: null,
};

describe("InspectionCard", () => {
  it("shows the fit, the context it chose, and the other versions that fit", () => {
    const html = renderToStaticMarkup(createElement(InspectionCard, { inspection: baseInspection, adding: false, onAdd: noop, onPickAlternative: noop }));
    expect(html).toContain("Great fit");
    expect(html).toContain("8K context");
    expect(html).toContain("Thinking");
    expect(html).toContain("Download and add");
    expect(html).toContain("Q8_0");
    expect(html).not.toContain("BF16");
  });

  it("explains a refusal and offers no Add button", () => {
    const refused = { ...baseInspection, ok: false, fit: null, fitLabel: null, reasons: ["It needs about 35.6 GB of memory to run."] };
    const html = renderToStaticMarkup(createElement(InspectionCard, { inspection: refused, adding: false, onAdd: noop }));
    expect(html).toContain("35.6 GB");
    expect(html).not.toContain("Download and add");
  });

  it("says when the model is already added", () => {
    const html = renderToStaticMarkup(
      createElement(InspectionCard, { inspection: { ...baseInspection, source: "user-file", existingModelId: "user-x" }, adding: false, onAdd: noop }),
    );
    expect(html).toContain("Already added");
  });
});
