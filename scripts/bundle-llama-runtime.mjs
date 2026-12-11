import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { chmod, copyFile, lstat, mkdir, mkdtemp, readdir, readlink, realpath, rename, rm, stat, symlink } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

const api = "https://api.github.com/repos/ggml-org/llama.cpp/releases";
const arch = process.argv[2] ?? "arm64";
if (arch !== "arm64" && arch !== "x64") throw new Error("Expected arm64 or x64.");
const machArch = arch === "x64" ? "x86_64" : "arm64";
const PINNED_RELEASE = arch === "x64" ? {
  tag: "b12973",
  name: "llama-b12973-bin-macos-x64.tar.gz",
  size: 12778121,
  digest: "sha256:2a80b40f2e5aab0fea20d3bd06e9ab3cae88188d15dcc2d5957609b08b2365b3",
  browser_download_url: "https://github.com/ggml-org/llama.cpp/releases/download/b12973/llama-b12973-bin-macos-x64.tar.gz",
} : {
  tag: "b12973",
  name: "llama-b12973-bin-macos-arm64.tar.gz",
  size: 17065928,
  digest: "sha256:532a020383a8f6a6431a5ea84bf8c65e5cfa8e6be6a89d1f6ef40d5a283b366e",
  browser_download_url: "https://github.com/ggml-org/llama.cpp/releases/download/b12973/llama-b12973-bin-macos-arm64.tar.gz",
};
const cache = join(homedir(), ".cloudless", "build-cache");
const resources = fileURLToPath(new URL("../apps/desktop/resources/", import.meta.url));
const runtime = join(resources, "runtime", arch);
const assetName = new RegExp(`^llama-[a-zA-Z0-9.-]+-bin-macos-${arch}\\.tar\\.gz$`);
const repoDownload = "https://github.com/ggml-org/llama.cpp/releases/download/";
const dynamicBackend = /^libggml-(?:metal|cpu|blas|rpc).*\.dylib$/;

async function getJson(url) {
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  const headers = {
    Accept: "application/vnd.github+json",
    "User-Agent": "cloudless-build",
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
  const result = await fetch(url, {
    headers,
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
  const requestedTag = process.env.CLOUDLESS_LLAMA_RELEASE?.trim();
  if (!requestedTag || requestedTag === PINNED_RELEASE.tag) {
    return PINNED_RELEASE;
  }
  const release = await getJson(`${api}/tags/${encodeURIComponent(requestedTag)}`);
  const asset = findAsset(release);
  if (asset) return asset;
  throw new Error(`${release.tag_name} does not have an ${arch} runtime archive.`);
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

function within(root, file) {
  const local = relative(root, file);
  return !isAbsolute(local) && local !== ".." && !local.startsWith(`..${sep}`);
}

function otool(flag, file) {
  return execFileSync("otool", [flag, "-arch", machArch, file], { encoding: "utf8", timeout: 15_000 });
}

function expandLoaderPath(value, file, root) {
  if (value.startsWith("@loader_path/")) return resolve(dirname(file), value.slice("@loader_path/".length));
  if (value.startsWith("@executable_path/")) return resolve(root, value.slice("@executable_path/".length));
  if (value === "@loader_path") return dirname(file);
  if (value === "@executable_path") return root;
}

async function* runtimeEntries(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const file = join(dir, entry.name);
    if (entry.isDirectory()) yield* runtimeEntries(file);
    else yield { entry, file };
  }
}

async function stageRuntimeFiles(source, staged) {
  const selected = new Map();
  const inspected = new Set();
  const machInfo = new Map();

  async function include(file) {
    if (!within(source, file)) throw new Error(`Runtime path escapes llama-server's directory: ${file}`);
    const actual = await realpath(file);
    if (!within(source, actual) || !(await lstat(actual)).isFile()) {
      throw new Error(`Invalid runtime file in archive: ${relative(source, file)}.`);
    }
    if (selected.has(file)) return actual;
    if (await realpath(dirname(file)) !== dirname(file)) {
      throw new Error(`Runtime file uses a symlinked directory: ${relative(source, file)}.`);
    }
    const entry = await lstat(file);
    if (entry.isSymbolicLink()) {
      const target = await readlink(file);
      if (isAbsolute(target)) throw new Error(`Absolute runtime symlink: ${relative(source, file)}.`);
      await include(resolve(dirname(file), target));
      selected.set(file, target);
    } else {
      selected.set(file, null);
    }
    return actual;
  }

  async function inspect(file, inheritedRpaths = []) {
    const actual = await include(file);
    let info = machInfo.get(actual);
    if (!info) {
      const loadCommands = otool("-l", actual);
      const dependencies = [...otool("-L", actual).matchAll(/^\s+(.+?) \(compatibility version [^)]+\)$/gm)]
        .map((match) => match[1]);
      const installId = /^\s*cmd LC_ID_DYLIB\n\s+cmdsize \d+\n\s+name (.+) \(offset \d+\)$/m.exec(loadCommands)?.[1];
      const rpaths = [...loadCommands.matchAll(/^\s*cmd LC_RPATH\n\s+cmdsize \d+\n\s+path (.+) \(offset \d+\)$/gm)]
        .map((match) => match[1]);
      info = { dependencies: dependencies.filter((dependency) => dependency !== installId), rpaths };
      machInfo.set(actual, info);
    }
    const rpaths = [...new Set([...info.rpaths.map((entry) => expandLoaderPath(entry, file, source))
      .filter((entry) => entry && within(source, entry)), ...inheritedRpaths])];
    const key = JSON.stringify([file, rpaths]);
    if (inspected.has(key)) return rpaths;
    inspected.add(key);
    for (const dependency of info.dependencies) {
      if (dependency.startsWith("/usr/lib/") || dependency.startsWith("/System/Library/")) continue;
      const candidates = dependency.startsWith("@rpath/")
        ? rpaths.map((rpath) => resolve(rpath, dependency.slice("@rpath/".length)))
        : [expandLoaderPath(dependency, file, source)];
      let found = false;
      for (const candidate of candidates) {
        if (!candidate || !within(source, candidate)) continue;
        const entry = await lstat(candidate).catch((error) => {
          if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
        });
        if (!entry) continue;
        await inspect(candidate, rpaths);
        found = true;
        break;
      }
      if (!found) throw new Error(`Unresolved Mach-O dependency ${dependency} in ${relative(source, file)}.`);
    }
    return rpaths;
  }

  const rpaths = await inspect(join(source, "llama-server"));
  const aliases = [];
  for await (const { entry, file } of runtimeEntries(source)) {
    if (dynamicBackend.test(entry.name)) await inspect(file, rpaths);
    if (entry.name.endsWith(".metallib")) await include(file);
    if (entry.isSymbolicLink() && entry.name.endsWith(".dylib")) aliases.push(file);
  }
  // Also retain upstream aliases to the selected files for name-based dlopen.
  for (const file of aliases) {
    const actual = await realpath(file).catch((error) => {
      if (error.code !== "ENOENT" && error.code !== "ELOOP") throw error;
    });
    if (actual && selected.has(actual)) await include(file);
  }
  for (const [file, target] of selected) {
    const destination = join(staged, relative(source, file));
    await mkdir(dirname(destination), { recursive: true });
    if (target === null) await copyFile(file, destination);
    else await symlink(target, destination);
  }
  const stagedRoot = await realpath(staged);
  for (const [file, target] of selected) {
    if (target !== null && !within(stagedRoot, await realpath(join(staged, relative(source, file))))) {
      throw new Error(`Staged runtime symlink escapes its directory: ${relative(source, file)}.`);
    }
  }
}

async function stageArchive(archive, temp, staging) {
  const extracted = join(temp, "extract");
  await mkdir(extracted);
  execFileSync("tar", ["--no-same-owner", "--no-same-permissions", "-xf", archive, "-C", extracted], { timeout: 60_000 });
  const serverDir = await findServer(extracted);
  if (!serverDir) throw new Error("The runtime archive did not contain llama-server.");
  const source = await realpath(serverDir);
  const archiveRoot = source === extracted ? extracted : dirname(source);
  const staged = join(staging, "runtime");
  await mkdir(staged);
  await stageRuntimeFiles(source, staged);
  for (const dir of new Set([source, archiveRoot])) {
    for (const name of await readdir(dir)) {
      if (/^licen[cs]e(?:[.-].*)?$/i.test(name) && (await lstat(join(dir, name))).isFile()) {
        await copyFile(join(dir, name), join(staged, name));
      }
    }
  }
  await chmod(join(staged, "llama-server"), 0o755);
  // Do not let a developer's DYLD_* overrides mask a missing packaged library.
  if (process.arch === arch) {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("DYLD_")));
    execFileSync(join(staged, "llama-server"), ["--version"], { cwd: staged, env, stdio: "pipe", timeout: 15_000 });
  } else {
    console.log(`Skipping the ${arch} native launch check on ${process.arch}.`);
  }
  await mkdir(dirname(runtime), { recursive: true });
  const backup = await mkdtemp(join(dirname(runtime), ".backup-"));
  const previous = join(backup, "runtime");
  let hasPrevious = false;
  let removeBackup = true;
  try {
    try {
      await rename(runtime, previous);
      hasPrevious = true;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    try {
      await rename(staged, runtime);
    } catch (error) {
      if (hasPrevious) {
        removeBackup = false;
        await rename(previous, runtime);
        removeBackup = true;
      }
      throw error;
    }
  } finally {
    if (removeBackup) await rm(backup, { recursive: true, force: true });
  }
}

if (process.platform !== "darwin") {
  throw new Error("Build the bundled Mac runtime on macOS with otool.");
}
await mkdir(cache, { recursive: true });
await mkdir(resources, { recursive: true });
const temp = await mkdtemp(join(cache, ".bundle-"));
let staging;
try {
  staging = await mkdtemp(join(resources, ".runtime-"));
  const archive = process.env.CLOUDLESS_LLAMA_ARCHIVE || await downloadArchive(await discoverAsset(), temp);
  await stageArchive(archive, temp, staging);
  console.log(`Staged the ${arch} runtime from ${archive}.`);
} finally {
  await rm(temp, { recursive: true, force: true });
  if (staging) await rm(staging, { recursive: true, force: true });
}
