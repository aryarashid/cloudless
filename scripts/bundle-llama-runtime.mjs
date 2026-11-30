import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { chmod, copyFile, lstat, mkdir, mkdtemp, readdir, realpath, rename, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

const api = "https://api.github.com/repos/ggml-org/llama.cpp/releases";
const cache = join(homedir(), ".cloudless", "build-cache");
const resources = fileURLToPath(new URL("../apps/desktop/resources/", import.meta.url));
const runtime = join(resources, "runtime", "arm64");
const assetName = /^llama-[a-zA-Z\d.-]+-bin-macos-arm64\.tar\.gz$/;
const repoDownload = "https://github.com/ggml-org/llama.cpp/releases/download/";

async function getJson(url) {
  const result = await fetch(url, {
    headers: { Accept: "application/vnd.github+json" },
    signal: AbortSignal.timeout(20_000),
  });
  if (!result.ok) throw new Error(`llama.cpp release lookup returned HTTP ${result.status}.`);
  return result.json();
}

function findAsset(release) {
  return release.assets?.find((asset) =>
    assetName.test(asset.name) && asset.browser_download_url.startsWith(repoDownload));
}

async function discoverAsset() {
  if (process.env.CLOUDLESS_LLAMA_RELEASE) {
    const release = await getJson(`${api}/tags/${encodeURIComponent(process.env.CLOUDLESS_LLAMA_RELEASE)}`);
    const asset = findAsset(release);
    if (asset) return asset;
    throw new Error(`${release.tag_name} does not have an Apple Silicon runtime archive.`);
  }
  // Nightly binary releases may be marked prerelease while "latest" is only a tag pointer.
  const releases = await getJson(`${api}?per_page=15`);
  for (const release of releases) {
    if (!release.draft) {
      const asset = findAsset(release);
      if (asset) return asset;
    }
  }
  const asset = findAsset(await getJson(`${api}/latest`));
  if (!asset) throw new Error("No Apple Silicon llama.cpp archive was found in recent upstream releases.");
  return asset;
}

async function validArchive(path, asset) {
  try {
    if ((await stat(path)).size !== asset.size) return false;
    if (!asset.digest?.startsWith("sha256:")) return true;
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(path)) hash.update(chunk);
    return `sha256:${hash.digest("hex")}` === asset.digest;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

async function downloadArchive(asset, temp) {
  const archive = join(cache, asset.name);
  if (await validArchive(archive, asset)) return archive;
  const partial = join(temp, asset.name);
  console.log(`Downloading ${asset.name}.`);
  const response = await fetch(asset.browser_download_url, { signal: AbortSignal.timeout(180_000) });
  if (!response.ok || !response.body) throw new Error(`llama.cpp download returned HTTP ${response.status}.`);
  await pipeline(response.body, createWriteStream(partial, { flags: "wx" }));
  if (!await validArchive(partial, asset)) throw new Error("Downloaded runtime did not match the upstream archive digest or size.");
  await rename(partial, archive);
  return archive;
}

async function findServer(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  if (entries.some((entry) => entry.name === "llama-server" && entry.isFile())) return dir;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const result = await findServer(join(dir, entry.name));
    if (result) return result;
  }
}

async function stageArchive(archive, temp, staging) {
  const extracted = join(temp, "extract");
  await mkdir(extracted);
  execFileSync("tar", ["-xf", archive, "-C", extracted]);
  const source = await findServer(extracted);
  if (!source) throw new Error("The runtime archive did not contain llama-server.");
  const extractRoot = await realpath(extracted);
  const archiveRoot = source === extracted ? extracted : dirname(source);
  const staged = join(staging, "runtime");
  await mkdir(staged);
  for (const name of await readdir(source)) {
    if (name !== "llama-server" && !name.endsWith(".dylib") && !name.endsWith(".metallib")) continue;
    const file = join(source, name);
    const actual = await realpath(file);
    const location = relative(extractRoot, actual);
    if (isAbsolute(location) || location === ".." || location.startsWith(`..${sep}`) || !(await lstat(actual)).isFile()) {
      throw new Error(`Invalid runtime file in archive: ${name}.`);
    }
    // Flatten in-archive symlinks so electron-builder cannot lose dylib aliases.
    await copyFile(actual, join(staged, name));
  }
  for (const dir of new Set([source, archiveRoot])) {
    for (const name of await readdir(dir)) {
      if (/^licen[cs]e(?:[.-].*)?$/i.test(name) && (await lstat(join(dir, name))).isFile()) {
        await copyFile(join(dir, name), join(staged, name));
      }
    }
  }
  await chmod(join(staged, "llama-server"), 0o755);
  if (process.platform === "darwin" && process.arch === "arm64") {
    execFileSync(join(staged, "llama-server"), ["--version"], { cwd: staged, stdio: "pipe", timeout: 15_000 });
  }
  await mkdir(dirname(runtime), { recursive: true });
  await rm(runtime, { recursive: true, force: true });
  await rename(staged, runtime);
}

await mkdir(cache, { recursive: true });
await mkdir(resources, { recursive: true });
const temp = await mkdtemp(join(cache, ".bundle-"));
let staging;
try {
  staging = await mkdtemp(join(resources, ".runtime-"));
  const archive = process.env.CLOUDLESS_LLAMA_ARCHIVE || await downloadArchive(await discoverAsset(), temp);
  await stageArchive(archive, temp, staging);
  console.log(`Staged the Apple Silicon runtime from ${archive}.`);
} finally {
  await rm(temp, { recursive: true, force: true });
  if (staging) await rm(staging, { recursive: true, force: true });
}
