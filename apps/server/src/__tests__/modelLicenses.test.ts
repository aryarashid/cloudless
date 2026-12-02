import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { MODEL_CATALOG } from "../models/catalog.js";
import { IMAGE_MODEL_CATALOG } from "../runtime/imageRuntime.js";
import { WHISPER_MODEL_CATALOG } from "../runtime/speechRuntime.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const read = (file: string) => readFile(path.join(repoRoot, file), "utf8");

/** Collapses whitespace so a table row and a wrapped paragraph compare the same way. */
const flat = (text: string) => text.replace(/\s+/g, " ");

describe("model licences", () => {
  const everyModel = [...MODEL_CATALOG, ...IMAGE_MODEL_CATALOG];
  /** Text encoders and autoencoders are separate works with their own licences. */
  const pictureParts = IMAGE_MODEL_CATALOG.flatMap((model) =>
    model.files.filter((file) => file.license).map((file) => ({ id: `${model.id}/${file.role}`, license: file.license })),
  );
  const everyLicensed = [...everyModel, ...pictureParts, ...WHISPER_MODEL_CATALOG];

  it("gives every chat, picture and speech model a licence name and an https link", () => {
    for (const model of everyLicensed) {
      expect(model.license?.name, model.id).toMatch(/\S/);
      expect(model.license?.url, model.id).toMatch(/^https:\/\/[^\s<>"']+$/);
    }
  });

  it("links to the publisher's statement, not to a re-pack of the model", () => {
    for (const model of [
      ...MODEL_CATALOG,
      ...IMAGE_MODEL_CATALOG.filter((m) => m.files[0]!.role !== "checkpoint"),
      ...pictureParts,
      ...WHISPER_MODEL_CATALOG,
    ]) {
      expect(model.license!.url, model.id).not.toMatch(/huggingface\.co\/(unsloth|bartowski|mlx-community|leejet|Comfy-Org|ggerganov)\//);
    }
  });

  it("names a licence for each part a newer picture model needs besides its own weights", () => {
    for (const model of IMAGE_MODEL_CATALOG) {
      for (const file of model.files) {
        if (file.role === "text_encoder" || file.role === "vae") expect(file.license, `${model.id}/${file.role}`).toBeDefined();
      }
    }
  });

  it("lists every licence name and link in the notices file", async () => {
    const notices = flat(await read("THIRD_PARTY_NOTICES.md"));
    for (const model of everyLicensed) {
      const { name, url } = model.license!;
      expect(notices, `${model.id}: ${name}`).toContain(name);
      // The Qwen 3.5 family shares one row that links to the publisher's page.
      const publisher = url.replace(/^(https:\/\/huggingface\.co\/[^/]+)\/.*$/, "$1");
      expect(notices.includes(url) || notices.includes(`${publisher} `), `${model.id}: ${url}`).toBe(true);
    }
  });

  it("carries the notice and the visible line the Stability licence asks for", async () => {
    const notices = flat(await read("THIRD_PARTY_NOTICES.md"));
    expect(notices).toContain(
      "This Stability AI Model is licensed under the Stability AI Community License, Copyright © Stability AI Ltd. All Rights Reserved",
    );
    const stability = IMAGE_MODEL_CATALOG.filter((model) => model.files[0]!.hfRepo.startsWith("stabilityai/"));
    expect(stability.length).toBeGreaterThan(0);
    for (const model of stability) {
      expect(model.license?.notice, model.id).toBe("Powered by Stability AI");
      // The link names the same revision the download is pinned to.
      expect(model.license!.url, model.id).toContain(`/${model.files[0]!.hfRepo}/blob/${model.files[0]!.hfRevision}/`);
    }
    for (const file of ["README.md", "apps/site/index.html", "THIRD_PARTY_NOTICES.md"]) {
      expect(flat(await read(file)), file).toContain("Powered by Stability AI");
    }
  });

  it("keeps a copy of each licence text that asks to travel with its model", async () => {
    expect(await read("licenses/Stability-AI-Community-License.md")).toContain("STABILITY AI COMMUNITY LICENSE AGREEMENT");
    expect(await read("licenses/OpenMDW-1.1-NVIDIA-Nemotron.txt")).toContain("OpenMDW License Agreement, version 1.1");
    expect(await read("licenses/OpenMDW-1.1-Poolside-Laguna.md")).toContain("OpenMDW License Agreement");
    const builder = await read("apps/desktop/electron-builder.yml");
    expect(builder).toContain("THIRD_PARTY_NOTICES.md");
    expect(builder).toMatch(/from: \.\.\/\.\.\/licenses\s+to: licenses/);
  });
});

describe("model taglines", () => {
  it("says what a model is good for in plain words, with no sizes or architecture terms", () => {
    const jargon = /\bMoE\b|parameter|transformer|mamba|agentic|open-weight|\bdense\b|\bsparse\b|\b\d+(\.\d+)?\s?(B|GB|K)\b/i;
    for (const model of [...MODEL_CATALOG, ...IMAGE_MODEL_CATALOG]) {
      expect(model.tagline, model.id).not.toMatch(jargon);
      expect(model.tagline.length, model.id).toBeLessThanOrEqual(64);
    }
  });
});
