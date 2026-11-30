const { execFileSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, chmodSync } = require("node:fs");
const os = require("node:os");
const path = require("node:path");

function parseArgs(argv) {
  const out = { version: "", arches: ["arm64", "x64"], allowUnsigned: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--version" && argv[i + 1]) out.version = argv[++i];
    else if (arg === "--arch" && argv[i + 1]) out.arches = argv[++i].split(",").filter(Boolean);
    else if (arg === "--allow-unsigned") out.allowUnsigned = true;
  }
  return out;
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

function resolveDeveloperId(keychain) {
  const args = ["find-identity", "-v", "-p", "codesigning"];
  if (keychain) args.push(keychain);
  const out = execFileSync("/usr/bin/security", args, { encoding: "utf8" });
  const match = out.match(/([0-9A-F]{40})\s+"(Developer ID Application:[^"]+)"/);
  if (!match) return null;
  return { sha1: match[1], name: match[2] };
}

function setupTemporaryKeychain(tmpDir) {
  const p12B64 = process.env.CSC_LINK || "";
  const p12Pass = process.env.CSC_KEY_PASSWORD || "";
  if (!p12B64) return null;
  if (!p12Pass) throw new Error("CSC_LINK is set without CSC_KEY_PASSWORD.");

  const keychain = path.join(tmpDir, "cloudless-release.keychain-db");
  const kcPass = execFileSync("/usr/bin/openssl", ["rand", "-hex", "24"], { encoding: "utf8" }).trim();
  const p12Path = path.join(tmpDir, "developer-id.p12");
  writeFileSync(p12Path, Buffer.from(p12B64, "base64"), { mode: 0o600 });

  execFileSync("/usr/bin/security", ["create-keychain", "-p", kcPass, keychain], { stdio: "inherit" });
  execFileSync("/usr/bin/security", ["set-keychain-settings", "-lut", "21600", keychain], { stdio: "inherit" });
  execFileSync("/usr/bin/security", ["unlock-keychain", "-p", kcPass, keychain], { stdio: "inherit" });
  execFileSync(
    "/usr/bin/security",
    ["import", p12Path, "-k", keychain, "-P", p12Pass, "-f", "pkcs12", "-T", "/usr/bin/codesign", "-T", "/usr/bin/security"],
    { stdio: "inherit" },
  );
  rmSync(p12Path, { force: true });
  execFileSync("/usr/bin/security", ["set-key-partition-list", "-S", "apple-tool:,apple:", "-s", "-k", kcPass, keychain], {
    stdio: "inherit",
  });

  const existing = execFileSync("/usr/bin/security", ["list-keychains", "-d", "user"], { encoding: "utf8" })
    .split(/\r?\n/)
    .map((l) => l.trim().replace(/^"|"$/g, ""))
    .filter(Boolean);
  execFileSync("/usr/bin/security", ["list-keychains", "-d", "user", "-s", keychain, ...existing], { stdio: "inherit" });

  return { keychain, existing };
}

function sha512Base64(filePath) {
  return createHash("sha512").update(readFileSync(filePath)).digest("base64");
}

/**
 * Refreshes any DMG file entries in latest-mac.yml after DMG signing & stapling so
 * published manifest hashes and sizes match the exact shipped files.
 */
function refreshLatestMacYaml(releaseDir, dmgPaths) {
  const ymlPath = path.join(releaseDir, "latest-mac.yml");
  if (!existsSync(ymlPath)) return;
  let content = readFileSync(ymlPath, "utf8");
  for (const dmgPath of dmgPaths) {
    const filename = path.basename(dmgPath);
    const escaped = filename.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const newHash = sha512Base64(dmgPath);
    const newSize = statSync(dmgPath).size;
    // Update the matching `- url: <filename>\n  sha512: ...\n  size: ...` block
    const blockRe = new RegExp(`(- url: ${escaped}\\r?\\n\\s+sha512: )[^\\r\\n]+(\\r?\\n\\s+size: )\\d+`, "g");
    content = content.replace(blockRe, `$1${newHash}$2${newSize}`);
  }
  writeFileSync(ymlPath, content, "utf8");
}

function main() {
  const { version, arches, allowUnsigned } = parseArgs(process.argv.slice(2));
  if (!version || !/^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$/.test(version)) {
    throw new Error(`Expected --version <semver>, got "${version}"`);
  }

  const root = path.resolve(__dirname, "..");
  const releaseDir = path.join(root, "apps/desktop/release");
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "cloudless-mac-release-"));
  let tempKc = null;

  try {
    tempKc = setupTemporaryKeychain(tmpDir);
    const devId = resolveDeveloperId(tempKc?.keychain);
    const creds = getNotaryCredentials(tmpDir);

    if (!allowUnsigned && (!devId || !creds)) {
      throw new Error(
        "macOS release builds require both a Developer ID Application certificate and Apple notary credentials (APPLE_API_KEY + APPLE_API_KEY_ID). Pass --allow-unsigned only for non-public test builds.",
      );
    }

    const archFlags = arches.map((a) => `--${a}`);
    // electron-builder 26 rejects CSC_NAME values prefixed with "Developer ID Application:",
    // so pass the exact 40-char SHA-1 certificate fingerprint and scope CSC_KEYCHAIN when set.
    const builderEnv = {
      ...process.env,
      CSC_IDENTITY_AUTO_DISCOVERY: devId ? "true" : "false",
      CLOUDLESS_REQUIRE_NOTARIZE: allowUnsigned ? "0" : "1",
      CLOUDLESS_SKIP_NOTARIZE: allowUnsigned ? "1" : "0",
    };
    delete builderEnv.CSC_LINK;
    delete builderEnv.CSC_KEY_PASSWORD;
    delete builderEnv.CSC_NAME;
    delete builderEnv.CSC_KEYCHAIN;
    if (devId) builderEnv.CSC_NAME = devId.sha1;
    if (tempKc?.keychain) builderEnv.CSC_KEYCHAIN = tempKc.keychain;
    if (creds?.keyPath) builderEnv.APPLE_API_KEY_PATH = creds.keyPath;
    else delete builderEnv.APPLE_API_KEY_PATH;
    if (creds?.keyId) builderEnv.APPLE_API_KEY_ID = creds.keyId;
    if (creds?.issuer) builderEnv.APPLE_API_ISSUER = creds.issuer;

    execFileSync(
      "pnpm",
      [
        "--filter",
        "@cloudless/desktop",
        "exec",
        "electron-builder",
        "--mac",
        "dmg",
        "zip",
        ...archFlags,
        "--config",
        "electron-builder.yml",
        `-c.extraMetadata.version=${version}`,
        "--publish",
        "never",
      ],
      { cwd: root, env: builderEnv, stdio: "inherit" },
    );

    // Verify every .app bundle
    for (const arch of arches) {
      const appDir = arch === "arm64" ? "mac-arm64" : "mac";
      const appPath = path.join(releaseDir, appDir, "Cloudless.app");
      execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", "--verbose=2", appPath], { stdio: "inherit" });
      if (!allowUnsigned) {
        execFileSync("/usr/bin/xcrun", ["stapler", "validate", appPath], { stdio: "inherit" });
        execFileSync("/usr/sbin/spctl", ["--assess", "--type", "execute", "-vv", appPath], { stdio: "inherit" });
      }
    }

    // Sign, notarize, staple, and validate every .dmg while the keychain is still alive.
    if (!allowUnsigned && devId && creds) {
      const stapledDmgs = [];
      for (const arch of arches) {
        const dmgPath = path.join(releaseDir, `Cloudless-${version}-mac-${arch}.dmg`);
        if (!existsSync(dmgPath)) throw new Error(`Expected DMG at ${dmgPath}`);
        // Remove stale pre-notarization blockmap (Squirrel.Mac updates use .zip, not .dmg).
        rmSync(`${dmgPath}.blockmap`, { force: true });

        console.log(`[mac-release] Signing ${path.basename(dmgPath)}...`);
        const signArgs = ["--force", "--timestamp", "--sign", devId.sha1];
        if (tempKc?.keychain) signArgs.push("--keychain", tempKc.keychain);
        signArgs.push(dmgPath);
        execFileSync("/usr/bin/codesign", signArgs, { stdio: "inherit" });

        const notaryArgs = [
          "notarytool",
          "submit",
          dmgPath,
          "--key",
          creds.keyPath,
          "--key-id",
          creds.keyId,
          "--wait",
        ];
        if (creds.issuer) notaryArgs.push("--issuer", creds.issuer);
        console.log(`[mac-release] Notarizing ${path.basename(dmgPath)}...`);
        execFileSync("/usr/bin/xcrun", notaryArgs, { stdio: "inherit" });

        console.log(`[mac-release] Stapling & verifying ${path.basename(dmgPath)}...`);
        execFileSync("/usr/bin/xcrun", ["stapler", "staple", dmgPath], { stdio: "inherit" });
        execFileSync("/usr/bin/xcrun", ["stapler", "validate", dmgPath], { stdio: "inherit" });
        execFileSync(
          "/usr/sbin/spctl",
          ["--assess", "--type", "open", "--context", "context:primary-signature", "-vv", dmgPath],
          { stdio: "inherit" },
        );
        stapledDmgs.push(dmgPath);
      }
      refreshLatestMacYaml(releaseDir, stapledDmgs);
    }
  } finally {
    if (tempKc) {
      try {
        execFileSync("/usr/bin/security", ["list-keychains", "-d", "user", "-s", ...tempKc.existing], { stdio: "ignore" });
      } catch {}
      try {
        execFileSync("/usr/bin/security", ["delete-keychain", tempKc.keychain], { stdio: "ignore" });
      } catch {}
    }
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

main();
