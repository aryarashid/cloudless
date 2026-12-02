import type { ModelState } from "@cloudless/shared";
import { describe, expect, it } from "vitest";

import { modelLabel, modelTagline, warmingModel } from "../models";

function model(id: string, role: "fast" | "balanced" | "smart", status: ModelState["status"]): ModelState {
  return {
    definition: { id, role, shortName: id, displayName: id },
    status,
    recommended: true,
    recommendedRole: role,
  } as unknown as ModelState;
}

describe("warmingModel", () => {
  const trio = [model("a", "fast", "installed"), model("b", "balanced", "queued"), model("c", "smart", "not_installed")];

  it("names the downloaded model being loaded, not the next one waiting to download", () => {
    const warming = warmingModel(trio, null);
    expect(warming?.definition.id).toBe("a");
    expect(modelLabel(warming!)).toBe("Fast");
  });

  it("prefers the model the server says it is loading", () => {
    const all = [model("a", "fast", "installed"), model("b", "balanced", "installed")];
    expect(warmingModel(all, "b")?.definition.id).toBe("b");
  });

  it("has no answer when nothing is downloaded yet", () => {
    expect(warmingModel([model("b", "balanced", "queued")], null)).toBeUndefined();
  });
});

describe("modelTagline", () => {
  const jargon = "Fast open-weight reasoning with only 3.6B active parameters.";

  it("explains the role when a model is shown by its role, not the model's own line", () => {
    const picked = { ...model("b", "balanced", "queued"), definition: { id: "b", role: "balanced", shortName: "b", displayName: "b", tagline: jargon } };
    expect(modelLabel(picked as unknown as ModelState)).toBe("Balanced");
    expect(modelTagline(picked as unknown as ModelState)).toBe("A thoughtful all-rounder for most things");
  });

  it("keeps a model's own line when it is shown by its name", () => {
    const other = { ...model("b", "balanced", "installed"), recommended: false, definition: { id: "b", role: "balanced", shortName: "b", displayName: "b", tagline: jargon } };
    expect(modelLabel(other as unknown as ModelState)).toBe("b");
    expect(modelTagline(other as unknown as ModelState)).toBe(jargon);
  });
});
