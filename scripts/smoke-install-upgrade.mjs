import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { access, chmod, copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { exerciseInstalledApp } from "./smoke-installed-app.mjs";

const exec = promisify(execFile);
const windows = process.platform === "win32";
assert.ok(windows || process.platform === "linux", "Installer smoke requires Windows or Linux");
const [tag, repository] = process.argv.slice(2);
assert.match(tag ?? "", /^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/);
assert.match(repository ?? "", /^[\w.-]+\/[\w.-]+$/);
const version = tag.slice(1);
const suffix = windows ? "win-x64.exe" : "linux-x86_64.AppImage";
const name = v => `Cloudless-${v}-${suffix}`;
const candidate = path.resolve("apps/desktop/release", name(version));
await access(candidate);

const scratch = await mkdtemp(path.join(tmpdir(), "cloudless-installer-"));
const installDir = path.join(scratch, "app");
async function install(installer) {
  if (windows) {
    // NSIS reads the final /D parameter, including any spaces in the directory name.
    await exec(installer, ["/S", "/D=" + installDir], { windowsVerbatimArguments: true, timeout: 240_000 });
    const exe = path.join(installDir, "Cloudless.exe");
    await access(exe);
    return exe;
  }
  const appImage = path.join(scratch, "Cloudless.AppImage");
  await copyFile(installer, appImage);
  await chmod(appImage, 0o755);
  return appImage;
}

try {
  if (windows) {
    // NSIS upgrades a registered installation using its application ID, even with a different /D.
    const checkCleanRunner = [
      "$keys = 'HKCU:', 'HKLM:' | ForEach-Object {",
      "  \"$_\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*\",",
      "  \"$_\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*\"",
      "}",
      "if (Get-ItemProperty -Path $keys -ErrorAction SilentlyContinue | Where-Object DisplayName -eq 'Cloudless') { exit 1 }",
    ].join("\n");
    await exec("pwsh", ["-NoProfile", "-Command", checkCleanRunner]).catch(() => {
      throw new Error("Windows installer smoke requires a machine without a registered Cloudless installation.");
    });
  }
  // GitHub's public chronological list can include the candidate on workflow reruns.
  // Only use a preceding stable tag with a smaller three-part version.
  const releases = JSON.parse((await exec("gh", [
    "api", `repos/${repository}/releases?per_page=100`,
    "--jq", "[.[] | select(.draft == false and .prerelease == false) | {tag_name, assets: [.assets[] | {name, digest}]}]",
  ], { maxBuffer: 4 * 1024 * 1024 })).stdout);
  const parts = value => value.split("-")[0].split(".").map(Number);
  function compare(a, b) {
    const left = parts(a), right = parts(b);
    return left[0] - right[0] || left[1] - right[1] || left[2] - right[2];
  }
  const previous = releases.filter(release => /^v\d+\.\d+\.\d+$/.test(release.tag_name))
    .filter(release => compare(release.tag_name.slice(1), version) < 0)
    .sort((a, b) => compare(b.tag_name.slice(1), a.tag_name.slice(1)))[0];
  assert.ok(previous, "No previous stable release to upgrade from");
  const previousVersion = previous.tag_name.slice(1);
  const asset = previous.assets.find(item => item.name === name(previousVersion));
  assert.match(asset?.digest ?? "", /^sha256:[a-f0-9]{64}$/, "Previous installer has no SHA-256 digest");
  await exec("gh", ["release", "download", previous.tag_name, "--repo", repository, "--pattern", asset.name, "--dir", scratch], { timeout: 360_000 });
  const previousInstaller = path.join(scratch, asset.name);
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(previousInstaller)) hash.update(chunk);
  assert.equal("sha256:" + hash.digest("hex"), asset.digest, "Previous installer checksum mismatch");

  const keep = path.join(scratch, "upgrade-profile");
  const previousApp = await install(previousInstaller);
  const saved = await exerciseInstalledApp(previousApp, previousVersion, keep, { previousRelease: true });
  const installStarted = performance.now();
  const upgradedApp = await install(candidate);
  console.log(`Candidate installation over previous version took ${Math.round(performance.now() - installStarted)} ms.`);
  await exerciseInstalledApp(upgradedApp, version, keep, { saved });
  await exerciseInstalledApp(upgradedApp, version, path.join(scratch, "clean-profile"));
} finally {
  if (windows) {
    const uninstaller = path.join(installDir, "Uninstall Cloudless.exe");
    if (await access(uninstaller).then(() => true, () => false)) {
      // NSIS's final _?= parameter runs the uninstaller in place and waits for it to finish.
      await exec(uninstaller, ["/S", "_?=" + installDir], { windowsVerbatimArguments: true, timeout: 240_000 });
    }
  }
  await rm(scratch, { recursive: true, force: true, maxRetries: 8, retryDelay: 500 });
}
