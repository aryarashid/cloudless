import path from "node:path";

/**
 * The notice shown once when the server had to set damaged saved data aside at startup, or null
 * when it did not. Button 0 closes it, button 1 shows the kept file.
 */
export function databaseRecoveryNotice(health: unknown, dataDir: string) {
  const recovered = (health as { databaseRecovered?: { backupFile?: unknown } } | null)?.databaseRecovered;
  const backupFile = recovered?.backupFile;
  // Only a plain file name in the data folder is shown or revealed.
  if (typeof backupFile !== "string" || !backupFile || path.basename(backupFile) !== backupFile) return null;
  const backupPath = path.join(dataDir, backupFile);
  return {
    backupPath,
    options: {
      type: "warning" as const,
      title: "Cloudless started fresh",
      message: "Cloudless could not read its saved chats and settings, so it started with new ones.",
      detail: "The file was damaged. Cloudless kept it, unchanged, at:\n" + backupPath + "\n\n" +
        "Your downloaded models are still here. Web access and automatic cleanup are off until you turn them on in Settings.",
      buttons: ["OK", "Show File"],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    },
  };
}
