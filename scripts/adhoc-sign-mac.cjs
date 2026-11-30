const { execFileSync } = require("node:child_process");
const { existsSync } = require("node:fs");
const path = require("node:path");

/**
 * Ad-hoc signs the packaged macOS .app bundle so `codesign --verify --deep --strict`
 * succeeds even without a paid Developer ID certificate. Without a valid ad-hoc
 * signature, Apple Silicon rejects quarantined bundles with "is damaged and can't be opened".
 */
exports.default = async function afterPack(context) {
  if (context.electronPlatformName !== "darwin") return;
  if (process.env.CSC_LINK) return;
  const appPath = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`);
  if (!existsSync(appPath)) {
    throw new Error(`Expected macOS app bundle at ${appPath}`);
  }
  // Remove any stale extended attributes before signing cleanly.
  execFileSync("xattr", ["-cr", appPath], { stdio: "inherit" });
  execFileSync("codesign", ["--force", "--deep", "--sign", "-", appPath], { stdio: "inherit" });
  execFileSync("codesign", ["--verify", "--deep", "--strict", "--verbose=2", appPath], { stdio: "inherit" });
};
