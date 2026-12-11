import { execFile } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { access, chmod, copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HardwareProfile } from "@cloudless/shared";
import type { CloudlessPaths } from "../engineTypes.js";
import { engineArchiveTool, LlamaRuntime, planReleaseAssets, releaseAssetCandidates, type ReleaseAssetPlan } from "../runtime/llamaRuntime.js";

it("uses the Windows ZIP-capable system tar even when Git Bash comes first on PATH", () => {
  expect(engineArchiveTool("win32", "D:\\Windows")).toBe("D:\\Windows\\System32\\tar.exe");
  expect(engineArchiveTool("win32", "")).toBe("C:\\Windows\\System32\\tar.exe");
  expect(engineArchiveTool("linux")).toBe("tar");
  expect(engineArchiveTool("darwin")).toBe("tar");
});

const execFileAsync = promisify(execFile);
const markerName = ".cloudless-engine.json";
const hardware = { gpuAcceleration: "cpu" } as HardwareProfile;
const ladder = releaseAssetCandidates(process.platform, process.arch, "cpu");
const plan = planReleaseAssets(ladder, null)[0]!;

type InstallInternals = {
  downloadFile(url: string, destination: string, report: (fraction: number) => void, sha256?: string): Promise<void>;
  writeMarker(marker: unknown): Promise<void>;
  installPlan(plan: ReleaseAssetPlan, report: (progress: number, detail: string) => void): Promise<string>;
  probes: { exec: (...args: unknown[]) => unknown };
};

// Real tar extraction and executable probes use a small POSIX fixture. No network or model is needed.
describe.skipIf(process.platform === "win32" || !plan)("managed llama.cpp updates", () => {
  let dir: string;
  let paths: CloudlessPaths;
  let archive: string;
  const runtimes: LlamaRuntime[] = [];
  const runtime = () => {
    const result = new LlamaRuntime(paths, hardware);
    runtimes.push(result);
    return result;
  };
  const internals = (instance: LlamaRuntime) => instance as unknown as InstallInternals;
  const markerPath = () => path.join(paths.runtimeDir, markerName);
  const marker = () => ({ ladder, installed: plan.suffix, backend: plan.backend, tag: plan.tag, asset: plan.main.name });
  const executable = async (file: string) => {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, "#!/bin/sh\necho fixture-engine\n");
    await chmod(file, 0o755);
    return file;
  };
  const successfulDownload = (instance: LlamaRuntime) => vi.spyOn(internals(instance), "downloadFile").mockImplementation(
    async (_url, destination, report, digest) => {
      expect(digest).toBe(plan.main.sha256);
      await copyFile(archive, destination);
      report(1);
    },
  );

  beforeEach(async () => {
    vi.stubEnv("CLOUDLESS_LLAMA_SERVER_PATH", "");
    dir = await mkdtemp(path.join(os.tmpdir(), "cloudless-engine-update-"));
    paths = {
      dataDir: dir, runtimeDir: path.join(dir, "runtime"), modelsDir: path.join(dir, "models"),
      imageModelsDir: path.join(dir, "image-models"), imagesDir: path.join(dir, "images"),
      sdRuntimeDir: path.join(dir, "runtime", "sd"), logsDir: path.join(dir, "logs"), dbPath: path.join(dir, "db"),
    };
    await mkdir(paths.runtimeDir);
    const fixture = path.join(dir, "fixture");
    await executable(path.join(fixture, "llama-server"));
    await writeFile(path.join(fixture, "libllama.dylib"), "new library");
    archive = path.join(dir, "fixture.tar.gz");
    await execFileAsync("tar", ["-czf", archive, "-C", fixture, "."]);
  });

  afterEach(async () => {
    await Promise.all(runtimes.splice(0).map((instance) => instance.stopProbes()));
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    await rm(dir, { recursive: true, force: true });
  });

  it("moves an unmarked install once, retaining other engines and removing legacy llama files", async () => {
    const old = await executable(path.join(paths.runtimeDir, "llama-server"));
    await writeFile(path.join(paths.runtimeDir, "libllama.0.dylib"), "old library");
    await writeFile(path.join(paths.runtimeDir, "libggml.so.0"), "old library");
    await writeFile(path.join(paths.runtimeDir, "libllama-server-impl.dylib"), "old library");
    await writeFile(path.join(paths.runtimeDir, "libllama-common.1.1.0.dylib"), "old library");
    await writeFile(path.join(paths.runtimeDir, "LICENSE"), "MIT License: The ggml authors");
    await executable(path.join(paths.runtimeDir, "llama"));
    await executable(path.join(paths.runtimeDir, "ggml-metal-tuning"));
    for (const name of ["sd", "mlx", "speech"]) {
      await mkdir(path.join(paths.runtimeDir, name));
      await writeFile(path.join(paths.runtimeDir, name, "keep"), name);
    }
    await executable(path.join(paths.runtimeDir, "whisper-cli"));
    const first = runtime();
    const download = successfulDownload(first);
    expect(await first.detectRuntime()).toEqual({ path: null, source: "missing" });
    const selected = await first.ensureRuntime();
    expect(selected).not.toBe(old);
    expect(download).toHaveBeenCalledTimes(1);
    const recorded = JSON.parse(await readFile(markerPath(), "utf8"));
    expect(recorded).toMatchObject(marker());
    expect(selected).toBe(path.join(paths.runtimeDir, recorded.directory, "llama-server"));
    expect(await readFile(path.join(path.dirname(selected), "libllama.dylib"), "utf8")).toBe("new library");
    for (const name of ["llama-server", "libllama.0.dylib", "libggml.so.0", "libllama-server-impl.dylib", "libllama-common.1.1.0.dylib", "LICENSE", "llama", "ggml-metal-tuning"]) {
      await expect(readFile(path.join(paths.runtimeDir, name))).rejects.toThrow();
    }
    for (const name of ["sd", "mlx", "speech"]) {
      expect(await readFile(path.join(paths.runtimeDir, name, "keep"), "utf8")).toBe(name);
    }
    expect(await readFile(path.join(paths.runtimeDir, "whisper-cli"), "utf8")).toContain("fixture-engine");
    const second = runtime();
    const noDownload = vi.spyOn(internals(second), "downloadFile");
    expect(await second.ensureRuntime()).toBe(selected);
    expect(noDownload).not.toHaveBeenCalled();
    expect(await readdir(paths.runtimeDir)).not.toEqual(expect.arrayContaining([expect.stringMatching(/^\.(download|staging)-/)]));
  });

  it("leaves a matching pin untouched", async () => {
    const selected = await executable(path.join(paths.runtimeDir, ".build-abc123", "llama-server"));
    const content = JSON.stringify({ ...marker(), directory: ".build-abc123" });
    await writeFile(markerPath(), content);
    const instance = runtime();
    const download = vi.spyOn(internals(instance), "downloadFile");
    expect(await instance.ensureRuntime()).toBe(selected);
    expect(download).not.toHaveBeenCalled();
    expect(await readFile(markerPath(), "utf8")).toBe(content);
  });

  it("recognizes a matching tag and suffix in the original marker format", async () => {
    const selected = await executable(path.join(paths.runtimeDir, "llama-server"));
    const { asset: _asset, ...legacyMarker } = marker();
    const content = JSON.stringify(legacyMarker);
    await writeFile(markerPath(), content);
    const instance = runtime();
    const download = vi.spyOn(internals(instance), "downloadFile");
    expect(await instance.ensureRuntime()).toBe(selected);
    expect(download).not.toHaveBeenCalled();
    expect(await readFile(markerPath(), "utf8")).toBe(content);
  });

  it("updates an older tag despite an unchanged ladder and removes its build folder", async () => {
    const old = await executable(path.join(paths.runtimeDir, ".build-abc123", "llama-server"));
    await writeFile(markerPath(), JSON.stringify({ ...marker(), tag: "old-build", directory: ".build-abc123" }));
    const instance = runtime();
    successfulDownload(instance);
    expect(await instance.ensureRuntime()).not.toBe(old);
    expect(JSON.parse(await readFile(markerPath(), "utf8"))).toMatchObject(marker());
    await expect(readdir(path.dirname(old))).rejects.toThrow();
  });

  it("finds or fetches the engine again when its file goes away while the app is open", async () => {
    const first = await executable(path.join(dir, "engine-that-goes-away"));
    vi.stubEnv("CLOUDLESS_LLAMA_SERVER_PATH", first);
    const instance = runtime();
    const download = successfulDownload(instance);
    vi.spyOn(internals(instance).probes, "exec").mockRejectedValue(new Error("not on PATH"));
    expect(await instance.ensureRuntime()).toBe(first);
    // Antivirus quarantine, an uninstall or a cleaned folder removes the engine mid-session.
    await rm(first, { force: true });

    const again = await instance.ensureRuntime();

    // It used to hand back the removed path, so every model load failed with spawn ENOENT until a restart.
    expect(again).not.toBe(first);
    await expect(access(again, fsConstants.X_OK)).resolves.toBeUndefined();
    expect(instance.getRuntimeInfo()).toMatchObject({ ready: true, path: again });
    // With no other engine on the machine (CI) a fresh managed build is installed. A Mac with
    // Homebrew's llama-server picks that up instead.
    if (instance.getRuntimeInfo().source === "managed") expect(download).toHaveBeenCalledTimes(1);
    else expect(again).toMatch(/homebrew|usr\/local/);
  });

  it("keeps the old engine and marker after a failed download, retrying only next app start", async () => {
    const old = await executable(path.join(paths.runtimeDir, ".build-abc123", "llama-server"));
    const content = JSON.stringify({ ...marker(), tag: "old-build", directory: ".build-abc123" });
    await writeFile(markerPath(), content);
    const instance = runtime();
    const download = vi.spyOn(internals(instance), "downloadFile").mockRejectedValue(new Error("offline"));
    expect(await instance.ensureRuntime()).toBe(old);
    expect(await instance.detectRuntime()).toEqual({ path: old, source: "managed" });
    expect(await instance.ensureRuntime()).toBe(old);
    expect(download).toHaveBeenCalledTimes(1);
    expect(await readFile(markerPath(), "utf8")).toBe(content);
    expect(await readFile(old, "utf8")).toContain("fixture-engine");
    const next = runtime();
    const retry = vi.spyOn(internals(next), "downloadFile").mockRejectedValue(new Error("offline"));
    expect(await next.ensureRuntime()).toBe(old);
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it("stops fetching a pin whose build will not start here, keeping the old engine", async () => {
    const old = await executable(path.join(paths.runtimeDir, ".build-abc123", "llama-server"));
    await writeFile(markerPath(), JSON.stringify({ ...marker(), tag: "old-build", directory: ".build-abc123" }));
    const broken = path.join(dir, "broken");
    await mkdir(broken);
    await writeFile(path.join(broken, "llama-server"), "#!/bin/sh\nexit 1\n");
    await chmod(path.join(broken, "llama-server"), 0o755);
    const brokenArchive = path.join(dir, "broken.tar.gz");
    await execFileAsync("tar", ["-czf", brokenArchive, "-C", broken, "."]);

    const instance = runtime();
    const download = vi.spyOn(internals(instance), "downloadFile").mockImplementation(async (_url, destination, report) => {
      await copyFile(brokenArchive, destination);
      report(1);
    });
    expect(await instance.ensureRuntime()).toBe(old);
    expect(download).toHaveBeenCalledTimes(1);
    expect(JSON.parse(await readFile(markerPath(), "utf8"))).toMatchObject({
      tag: "old-build",
      directory: ".build-abc123",
      declinedPin: expect.stringContaining(plan.main.name),
    });

    // The next app start uses the old engine and fetches nothing.
    const next = runtime();
    const retry = vi.spyOn(internals(next), "downloadFile");
    expect(await next.detectRuntime()).toEqual({ path: old, source: "managed" });
    expect(await next.ensureRuntime()).toBe(old);
    expect(retry).not.toHaveBeenCalled();
  });

  it("rejects a corrupt download without publishing a marker or removing the old engine", async () => {
    const old = await executable(path.join(paths.runtimeDir, "llama-server"));
    const fetchMock = vi.fn().mockResolvedValue(new Response("corrupt archive"));
    vi.stubGlobal("fetch", fetchMock);
    const instance = runtime();
    const download = vi.spyOn(internals(instance), "downloadFile");
    expect(await instance.ensureRuntime()).toBe(old);
    await expect(download.mock.results[0]!.value).rejects.toThrow("SHA-256 mismatch");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(await readdir(paths.runtimeDir)).toEqual(["llama-server"]);
    expect(await readFile(old, "utf8")).toContain("fixture-engine");
  });

  it("keeps the old engine when publishing the marker fails", async () => {
    const old = await executable(path.join(paths.runtimeDir, "llama-server"));
    const instance = runtime();
    successfulDownload(instance);
    vi.spyOn(internals(instance), "writeMarker").mockRejectedValue(new Error("read-only marker"));
    expect(await instance.ensureRuntime()).toBe(old);
    expect(await readdir(paths.runtimeDir)).toEqual(["llama-server"]);
  });

  it("never replaces an explicit override, even with an obsolete managed install present", async () => {
    const old = await executable(path.join(paths.runtimeDir, "llama-server"));
    const override = await executable(path.join(dir, "custom-engine"));
    vi.stubEnv("CLOUDLESS_LLAMA_SERVER_PATH", override);
    const instance = runtime();
    const download = vi.spyOn(internals(instance), "downloadFile");
    expect(await instance.ensureRuntime()).toBe(override);
    expect(instance.getRuntimeInfo().source).toBe("bundled");
    expect(download).not.toHaveBeenCalled();
    expect(await readFile(old, "utf8")).toContain("fixture-engine");
    await expect(readFile(markerPath())).rejects.toThrow();
  });

  it("never installs over a system engine found by PATH or Homebrew", async () => {
    const system = await executable(path.join(dir, "system-engine"));
    const instance = runtime();
    const download = vi.spyOn(internals(instance), "downloadFile");
    vi.spyOn(internals(instance).probes, "exec").mockResolvedValue({ stdout: system, stderr: "" });
    const selected = await instance.ensureRuntime();
    expect(instance.getRuntimeInfo().source).toBe("system");
    expect(selected).not.toContain(paths.runtimeDir);
    expect(download).not.toHaveBeenCalled();
    expect(await readdir(paths.runtimeDir)).toEqual([]);
  });
});
