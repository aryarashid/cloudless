const { execFileSync } = require("node:child_process");
const { existsSync, readdirSync, lstatSync } = require("node:fs");
const path = require("node:path");

function isMachO(filePath) {
  try {
    const stat = lstatSync(filePath);
    if (!stat.isFile() || stat.isSymbolicLink()) return false;
    const out = execFileSync("/usr/bin/file", ["-b", filePath], { encoding: "utf8" });
    return out.includes("Mach-O");
  } catch {
    return false;
  }
}

function walkFiles(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, out);
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

function resolveDeveloperId() {
  if (process.env.CSC_IDENTITY_AUTO_DISCOVERY === "false" && !process.env.CSC_LINK && !process.env.CSC_NAME) {
    return null;
  }
  const keychain = process.env.CSC_KEYCHAIN || "";
  if (process.env.CSC_NAME) return { identity: process.env.CSC_NAME, keychain };
  try {
    const args = ["find-identity", "-v", "-p", "codesigning"];
    if (keychain) args.push(keychain);
    const out = execFileSync("/usr/bin/security", args, { encoding: "utf8" });
    const match = out.match(/([0-9A-F]{40})\s+"(Developer ID Application:[^"]+)"/);
    return match ? { identity: match[1], keychain } : null;
  } catch {
    return null;
  }
}

/**
 * Prepares the macOS .app bundle right after packaging:
 * - Always strips extended attributes that break codesign/notarization.
 * - When a Developer ID certificate is active, signs bundled Mach-O binaries (llama-server,
 *   lib*.dylib and whisper-cli) with hardened runtime + secure timestamp so Apple notarization
 *   accepts every nested binary inside Contents/Resources/runtime and Contents/Resources/voice.
 * - When building unsigned (no CSC_LINK / CSC_NAME and auto-discovery disabled or no cert),
 *   applies a clean ad-hoc signature so Apple Silicon does not report the bundle as damaged.
 */
exports.default = async function afterPack(context) {
  if (context.electronPlatformName !== "darwin") return;
  const appPath = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`);
  if (!existsSync(appPath)) {
    throw new Error(`Expected macOS app bundle at ${appPath}`);
  }
  execFileSync("/usr/bin/xattr", ["-cr", appPath], { stdio: "inherit" });

  const devId = resolveDeveloperId();
  if (devId) {
    const resourcesDir = path.join(appPath, "Contents", "Resources");
    const entitlements = path.resolve(__dirname, "../apps/desktop/build/entitlements.mac.inherit.plist");
    // The chat engine (runtime) and the voice dictation engine (voice) are both programs the app starts.
    const machos = ["runtime", "voice"].flatMap((dir) => walkFiles(path.join(resourcesDir, dir))).filter(isMachO);
    // Sign libraries first, executables second so outer links stay valid.
    machos.sort((a, b) => Number(a.endsWith(".dylib") ? 0 : 1) - Number(b.endsWith(".dylib") ? 0 : 1));
    for (const bin of machos) {
      const signArgs = [
        "--force",
        "--options",
        "runtime",
        "--timestamp",
        "--entitlements",
        entitlements,
        "--sign",
        devId.identity,
      ];
      if (devId.keychain) signArgs.push("--keychain", devId.keychain);
      signArgs.push(bin);
      execFileSync("/usr/bin/codesign", signArgs, { stdio: "inherit" });
    }
    return;
  }

  // Fallback for unsigned / fork builds without a Developer ID certificate.
  execFileSync("/usr/bin/codesign", ["--force", "--deep", "--sign", "-", appPath], { stdio: "inherit" });
  execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", "--verbose=2", appPath], { stdio: "inherit" });
};
