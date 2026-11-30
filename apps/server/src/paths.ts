import { mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { CloudlessPaths } from "./engineTypes.js";

/**
 * Cloudless keeps all of its data under one folder. It never reads or writes
 * T3 Code's own data directory.
 */
export function resolveCloudlessPaths(): CloudlessPaths {
  const fromEnv = process.env.CLOUDLESS_DATA_DIR?.trim();
  const dataDir = path.resolve(fromEnv || path.join(os.homedir(), ".cloudless"));
  return {
    dataDir,
    modelsDir: path.join(dataDir, "models"),
    runtimeDir: path.join(dataDir, "runtime"),
    dbPath: path.join(dataDir, "cloudless.db"),
    logsDir: path.join(dataDir, "logs"),
  };
}

export async function ensureCloudlessDirs(paths: CloudlessPaths): Promise<void> {
  await Promise.all(
    [paths.dataDir, paths.modelsDir, paths.runtimeDir, paths.logsDir].map((dir) =>
      mkdir(dir, { recursive: true }),
    ),
  );
}
