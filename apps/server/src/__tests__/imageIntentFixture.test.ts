import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { detectImageIntent } from "../runtime/imageRuntime.js";

/**
 * The iPhone and Android apps read the same cases to check their own copy of the picture-request
 * rule. This test keeps the cases equal to what the desktop rule says, so a change here that the
 * phones do not follow shows up in their tests.
 */
const fixturePath = fileURLToPath(new URL("../../../../packages/shared/fixtures/image-intent-cases.json", import.meta.url));
const cases = JSON.parse(readFileSync(fixturePath, "utf8")) as Array<{
  text: string;
  isImageRequest: boolean;
  imagePrompt: string;
}>;

describe("shared picture-request cases", () => {
  it("has requests and non-requests", () => {
    expect(cases.filter((entry) => entry.isImageRequest).length).toBeGreaterThan(30);
    expect(cases.filter((entry) => !entry.isImageRequest).length).toBeGreaterThan(30);
  });

  it.each(cases.map((entry) => [entry.text, entry] as const))("matches desktop for %j", (text, entry) => {
    expect(detectImageIntent(text)).toEqual({ isImageRequest: entry.isImageRequest, imagePrompt: entry.imagePrompt });
  });
});
