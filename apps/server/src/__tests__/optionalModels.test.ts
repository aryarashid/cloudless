import { describe, expect, it } from "vitest";
import type { ModelState } from "@cloudless/shared";
import { getModelDefinition, getMlxRepoForModel, getMlxRevisionForModel, getMlxSizeBytesForModel } from "../models/catalog.js";
import { routePrompt } from "../runtime/promptRouter.js";

const additions = [
  ["laguna-xs-2.1", "1a37c0a5fb8c7a18e6106decb6be6327d1b63fa6", 20274300032, "coding"],
  ["qwen3.6-35b-a3b", "a483e9e6cbd595906af30beda3187c2663a1118c", 22134528992, "coding"],
  ["minicpm5-2b", "8ad02b786ab81e33d465e1c80562640c55ab2877", 1561318368, "coding"],
  ["ternary-bonsai-2.5-27b", "28a7093cc25bc151cc2b284c5570f12ce343fdcf", 7673194848, "reasoning"],
  ["mellum2.1-12b", "42f68c5f53975b7b88bd6dca61161ae88dc3c149", 8071295264, "coding"],
  ["nemotron-3.5-bolt-e4b", "0e5d71fc20036486786f71befa103d23a97b79b1", 6180446208, undefined],
] as const;

function installed(id: string): ModelState {
  const definition = getModelDefinition(id)!;
  return { definition, recommended: false, recommendedRole: null, status: "installed",
    downloadedBytes: definition.sizeBytes, totalBytes: definition.sizeBytes, progress: 1,
    speedBytesPerSec: 0, etaSeconds: null, error: null, isActive: false, isLoading: false,
    localPath: `/models/${definition.hfFile}` };
}

describe("optional model additions", () => {
  it.each(additions)("pins %s to its verified download", (id, revision, bytes, specialty) => {
    const model = getModelDefinition(id);
    expect(model).toBeDefined();
    expect(model).toMatchObject({ hfRevision: revision, sizeBytes: bytes });
    expect(model?.specialty).toBe(specialty);
    expect(model?.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(model?.downloadUrl).toContain(`/resolve/${revision}/`);
    const expectedMlx: Record<string, string> = {
      "laguna-xs-2.1": "mlx-community/Laguna-XS-2.1-4bit",
      "qwen3.6-35b-a3b": "mlx-community/Qwen3.6-35B-A3B-4bit",
    };
    expect(getMlxRepoForModel(id)).toBe(expectedMlx[id] ?? null);
  });

  it("pins Laguna's tested MLX snapshot", () => {
    expect(getMlxRevisionForModel("laguna-xs-2.1")).toBe("c42e0a8f8d504ceacde015a535dcb286d65c8799");
    expect(getMlxSizeBytesForModel("laguna-xs-2.1")).toBe(18829722378);
  });

  it.each(additions.filter((entry) => entry[3]))("automatically picks installed %s for its specialty", (id, _revision, _bytes, specialty) => {
    const baseline = id === "minicpm5-2b" ? "qwen3.5-2b" : "qwen3.5-9b";
    const specialist = installed(id);
    const general = { ...installed(baseline), recommended: true, recommendedRole: specialist.definition.role };
    const installedModels = [general, specialist];
    const result = routePrompt({
      content: specialty === "coding" ? "Build a Python script to sort a CSV file" : "Prove that the square root of 2 is irrational",
      hasAttachments: false, hasWorkspace: false, selectedModelId: null,
      installedModels,
    });
    expect(result.resolvedModelId).toBe(id);
    expect(result.intent).toBe(specialty);
    const otherIntent = routePrompt({
      content: specialty === "coding" ? "Prove that the square root of 2 is irrational" : "Build a Python script to sort a CSV file",
      hasAttachments: false, hasWorkspace: false, selectedModelId: null, installedModels,
    });
    expect(otherIntent.resolvedModelId).toBe(baseline);
  });
});
