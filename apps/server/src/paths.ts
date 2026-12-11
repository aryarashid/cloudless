import { mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { CloudlessPaths } from "./engineTypes.js";

/**
 * Cloudless keeps all of its data under one folder. It never reads or writes
 * T3 Code's own data directory.
 */
export function resolveCloudlessPaths(root = process.env.CLOUDLESS_DATA_DIR): CloudlessPaths {
  const fromEnv = root?.trim();
  // Shells expand "~", but env files and launchers often pass it through literally.
  const expanded =
    fromEnv && (fromEnv === "~" || /^~[\\/]/.test(fromEnv))
      ? path.join(os.homedir(), fromEnv.slice(1))
      : fromEnv;
  const dataDir = path.resolve(expanded || path.join(os.homedir(), ".cloudless"));
  return {
    dataDir,
    modelsDir: path.join(dataDir, "models"),
    imageModelsDir: path.join(dataDir, "image-models"),
    imagesDir: path.join(dataDir, "images"),
    runtimeDir: path.join(dataDir, "runtime"),
    sdRuntimeDir: path.join(dataDir, "runtime", "sd"),
    dbPath: path.join(dataDir, "cloudless.db"),
    logsDir: path.join(dataDir, "logs"),
  };
}

export async function ensureCloudlessDirs(paths: CloudlessPaths): Promise<void> {
  await Promise.all(
    [
      paths.dataDir,
      paths.modelsDir,
      paths.imageModelsDir,
      paths.imagesDir,
      paths.runtimeDir,
      paths.sdRuntimeDir,
      paths.logsDir,
    ].map((dir) => mkdir(dir, { recursive: true })),
  );
}
