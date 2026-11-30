import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { verifyGgufHeader } from "../models/manager.js";

it.each([
  ["GGUF", "GGUFpayload", true],
  ["HTML", "<!DOCTYPE html>", false],
  ["short header", "GGU", false],
  ["missing file", null, false],
] as const)("identifies a %s model file", async (_label, bytes, valid) => {
  const dir = await mkdtemp(join(tmpdir(), "cloudless-gguf-"));
  try {
    const path = join(dir, "model.gguf");
    if (bytes !== null) await writeFile(path, bytes);
    expect(await verifyGgufHeader(path)).toBe(valid);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
