import type { ModelState } from "@cloudless/shared";
import { describe, expect, it } from "vitest";

import { licenseNotices, modelLabel, modelLicense, modelTagline, waitingOnModelText, warmingModel } from "../models";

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

describe("modelLicense", () => {
  const apache = { name: "Apache 2.0", url: "https://huggingface.co/Qwen/Qwen3.5-2B" };

  it("passes a named licence with an https link through", () => {
    expect(modelLicense({ license: apache })).toEqual(apache);
    expect(modelLicense({ license: { ...apache, notice: " Powered by Stability AI " } })?.notice).toBe(
      "Powered by Stability AI",
    );
  });

  it("shows nothing for a model with no licence, or one whose link is not a plain https address", () => {
    expect(modelLicense({})).toBeNull();
    expect(modelLicense({ license: { name: " ", url: apache.url } })).toBeNull();
    for (const url of ["javascript:alert(1)", "http://example.com/licence", "https://example.com/a b", ""]) {
      expect(modelLicense({ license: { name: "MIT", url } }), url).toBeNull();
    }
  });

  it("lists each licence line once, in the order the models are shown", () => {
    const stability = { name: "Stability AI Community License", url: "https://example.com/l", notice: "Powered by Stability AI" };
    expect(licenseNotices([{ license: stability }, { license: apache }, { license: stability }, {}])).toEqual([
      "Powered by Stability AI",
    ]);
  });
});

describe("waitingOnModelText", () => {
  it("says a model is starting", () => {
    expect(waitingOnModelText("Balanced")).toBe("Warming up Balanced");
    expect(waitingOnModelText(null)).toBe("Warming up the model");
  });

  it("says a download is a download, how far it has got and that it happens once", () => {
    const total = 1.2 * 1024 ** 3;
    expect(waitingOnModelText("Balanced", { receivedBytes: 0, totalBytes: total }))
      .toBe("Downloading what Balanced needs to see pictures (0% of 1.2 GB, one time)");
    expect(waitingOnModelText("Balanced", { receivedBytes: total / 4, totalBytes: total }))
      .toBe("Downloading what Balanced needs to see pictures (25% of 1.2 GB, one time)");
    // Beside the model pill there is little room, so the numbers come before the line is cut off.
    expect(waitingOnModelText("Balanced", { receivedBytes: total / 4, totalBytes: total }, true))
      .toBe("Download to see pictures: 25% of 1.2 GB");
    expect(waitingOnModelText("Balanced", null, true)).toBe("Warming up Balanced");
    // A size of nothing is no download to speak of.
    expect(waitingOnModelText("Balanced", { receivedBytes: 0, totalBytes: 0 })).toBe("Warming up Balanced");
  });
});
