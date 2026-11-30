const { execFileSync, spawnSync } = require("node:child_process");
const { existsSync, mkdtempSync, rmSync, writeFileSync, chmodSync } = require("node:fs");
const os = require("node:os");
const path = require("node:path");

function hasDeveloperIdSignature(appPath) {
  const res = spawnSync("/usr/bin/codesign", ["-dv", "--verbose=2", appPath], {
    encoding: "utf8",
  });
  if (res.status !== 0) return false;
  return /^Authority=Developer ID Application:/m.test(`${res.stdout ?? ""}\n${res.stderr ?? ""}`);
}

function getNotaryCredentials(tmpDir) {
  const keyId = process.env.APPLE_API_KEY_ID || process.env.NOTARY_KEY_ID || "";
  const issuer = process.env.APPLE_API_ISSUER || process.env.NOTARY_ISSUER_ID || "";
  const keyPathEnv = process.env.APPLE_API_KEY_PATH || "";
  const keyContent = process.env.APPLE_API_KEY || process.env.NOTARY_KEY_P8 || "";

  let keyPath = "";
  if (keyPathEnv && existsSync(keyPathEnv)) {
    keyPath = keyPathEnv;
  } else if (keyContent) {
    if (keyContent.includes("BEGIN PRIVATE KEY")) {
      keyPath = path.join(tmpDir, `AuthKey_${keyId || "notary"}.p8`);
      writeFileSync(keyPath, keyContent.endsWith("\n") ? keyContent : `${keyContent}\n`, { mode: 0o600 });
      chmodSync(keyPath, 0o600);
    } else if (existsSync(keyContent)) {
      keyPath = keyContent;
    }
  }

  if (!keyId || !keyPath) return null;
  return { keyId, issuer, keyPath };
}

/**
 * Electron-builder afterSign hook:
 * Submits Developer ID-signed macOS .app bundles to Apple's notarization service,
 * waits for acceptance, and staples the notarization ticket BEFORE electron-builder
 * creates the .zip (used by Squirrel auto-updates) and .dmg installers.
 */
exports.default = async function afterSign(context) {
  if (context.electronPlatformName !== "darwin") return;
  if (process.env.CLOUDLESS_SKIP_NOTARIZE === "1") {
    console.log("[notarize-mac] CLOUDLESS_SKIP_NOTARIZE=1; skipping notarization.");
    return;
  }

  const appPath = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`);
  if (!existsSync(appPath)) {
    throw new Error(`Expected signed macOS app bundle at ${appPath}`);
  }

  if (!hasDeveloperIdSignature(appPath)) {
    console.log(`[notarize-mac] ${path.basename(appPath)} is not Developer ID signed; skipping notarization.`);
    return;
  }

  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "cloudless-notary-"));
  try {
    const creds = getNotaryCredentials(tmpDir);
    if (!creds) {
      if (process.env.CLOUDLESS_REQUIRE_NOTARIZE === "1") {
        throw new Error("CLOUDLESS_REQUIRE_NOTARIZE=1 is set, but APPLE_API_KEY / APPLE_API_KEY_ID are missing.");
      }
      console.log("[notarize-mac] Notary API key credentials not set; skipping notarization.");
      return;
    }

    const arch = context.arch === 3 ? "arm64" : context.arch === 1 ? "x64" : String(context.arch);
    const zipPath = path.join(tmpDir, `Cloudless-${arch}-notarize.zip`);
    console.log(`[notarize-mac] Zipping ${appPath} for Apple notarization...`);
    execFileSync("/usr/bin/ditto", ["-c", "-k", "--keepParent", appPath, zipPath], { stdio: "inherit" });

    const notaryArgs = [
      "notarytool",
      "submit",
      zipPath,
      "--key",
      creds.keyPath,
      "--key-id",
      creds.keyId,
      "--wait",
    ];
    if (creds.issuer) notaryArgs.push("--issuer", creds.issuer);

    console.log(`[notarize-mac] Submitting ${path.basename(zipPath)} to Apple notary service...`);
    execFileSync("/usr/bin/xcrun", notaryArgs, { stdio: "inherit" });

    console.log(`[notarize-mac] Stapling notarization ticket to ${appPath}...`);
    execFileSync("/usr/bin/xcrun", ["stapler", "staple", appPath], { stdio: "inherit" });
    execFileSync("/usr/bin/xcrun", ["stapler", "validate", appPath], { stdio: "inherit" });
    execFileSync("/usr/sbin/spctl", ["--assess", "--type", "execute", "-vv", appPath], { stdio: "inherit" });
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
};
