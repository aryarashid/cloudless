import { copyFile } from "node:fs/promises";
import { build } from "esbuild";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

await build({
  absWorkingDir: dirname(fileURLToPath(import.meta.url)),
  entryPoints: ["src/index.ts"],
  outfile: "dist/server.mjs",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  external: ["node:*"],
});

await copyFile(new URL("./resources/potion-8m.bin", import.meta.url), new URL("./dist/potion-8m.bin", import.meta.url));
