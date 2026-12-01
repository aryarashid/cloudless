import { expect, it } from "vitest";

import { preferredServerPort, serverPortEnv } from "./serverPort";

it("asks the bundled server for the same port on every launch, and lets it take another when that one is busy", () => {
  expect(serverPortEnv()).toEqual({ CLOUDLESS_PORT: "24317", CLOUDLESS_PORT_FALLBACK: "1" });
});

it("prefers a port that needs no special rights and is not the development server's", () => {
  expect(Number.isInteger(preferredServerPort)).toBe(true);
  expect(preferredServerPort).toBeGreaterThan(1024);
  expect(preferredServerPort).toBeLessThanOrEqual(65_535);
  expect(preferredServerPort).not.toBe(4317);
  expect(serverPortEnv().CLOUDLESS_PORT).toBe(String(preferredServerPort));
});
