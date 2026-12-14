#!/usr/bin/env python3
"""Populate Xcode's app target using the Store build of Electron and sign nested code."""
import os
from pathlib import Path
import plistlib
import shutil
import subprocess

env = os.environ
root = Path(env["SRCROOT"]).parents[1]
desktop = root / "apps/desktop"
source = desktop / "release/store/mas-universal/Cloudless.app/Contents"
contents = Path(env["TARGET_BUILD_DIR"]) / env["CONTENTS_FOLDER_PATH"]
contents.mkdir(parents=True, exist_ok=True)
# These four directories are entirely produced by this target. Clear stale hashed JS
# chunks and previously embedded helpers when rebuilding into the same Xcode product.
for name in ("Frameworks", "MacOS", "Resources", "Helpers"):
    if (contents / name).exists():
        shutil.rmtree(contents / name)
    if name != "Helpers":
        subprocess.run(["ditto", str(source / name), str(contents / name)], check=True)

helpers = contents / "Helpers"
resources = desktop / "resources"
for arch in ("arm64", "x64"):
    engines = [("llama", "llama-server", resources / "runtime" / arch),
               ("speech", "whisper-cli", resources / "voice" / arch),
               ("picture", "sd-cli", resources / "runtime" / ("picture-" + arch))]
    if arch == "arm64":
        engines.append(("mlx", "python3.12", resources / "runtime/mlx-arm64"))
        engines.append(("mlxserve", "mlx-serve", resources / "runtime/mlx-serve-arm64"))
    for name, executable, directory in engines:
        inner = helpers / f"{name}-{arch}.app" / "Contents"
        code, data = inner / "MacOS", inner / "Resources"
        code.mkdir(parents=True)
        data.mkdir()
        if name == "mlx":
            shutil.copy2(directory / "bin" / executable, code / executable)
            for part in ("lib", "share", "include"):
                subprocess.run(["ditto", str(directory / part), str(data / part)], check=True)
        elif name == "mlxserve":
            # The binary loads @executable_path/lib/*.dylib, and libmlx finds mlx.metallib beside
            # itself. Keep lib whole in Resources and point MacOS/lib at it.
            shutil.copy2(directory / executable, code / executable)
            subprocess.run(["ditto", str(directory / "lib"), str(data / "lib")], check=True)
            (code / "lib").symlink_to("../Resources/lib")
            for notice in ("LICENSE", "NOTICE", "LICENSE-APACHE-2.0"):
                if (directory / notice).is_file():
                    shutil.copy2(directory / notice, data / notice)
        else:
            for item in directory.iterdir():
                if item.name.startswith("."):
                    continue
                # llama's @rpath aliases and libraries must be adjacent to llama-server.
                dest = code if item.name == executable or item.suffix == ".dylib" else data
                shutil.copy2(item, dest / item.name, follow_symlinks=False)
        info = {"CFBundleIdentifier": env["PRODUCT_BUNDLE_IDENTIFIER"] + f".{name}.{arch}",
                "CFBundleExecutable": executable, "CFBundleName": f"Cloudless {name}",
                "CFBundlePackageType": "APPL", "LSUIElement": True,
                "CFBundleShortVersionString": env["MARKETING_VERSION"],
                "CFBundleVersion": env.get("CI_BUILD_NUMBER") or env["CURRENT_PROJECT_VERSION"]}
        if name == "mlxserve":
            # Match the binary's own minimum (macOS 26.2), which is above the app's.
            load = subprocess.run(["otool", "-l", str(code / executable)], check=True, capture_output=True, text=True).stdout
            info["LSMinimumSystemVersion"] = load.split("minos ", 1)[1].split()[0]
        with (inner / "Info.plist").open("wb") as stream:
            plistlib.dump(info, stream)

with (source / "Info.plist").open("rb") as stream:
    info = plistlib.load(stream)
info.update(CFBundleShortVersionString=env["MARKETING_VERSION"],
            CFBundleVersion=env.get("CI_BUILD_NUMBER") or env["CURRENT_PROJECT_VERSION"],
            CFBundleIdentifier=env["PRODUCT_BUNDLE_IDENTIFIER"],
            CFBundleExecutable=env["EXECUTABLE_NAME"], ElectronTeamID=env["DEVELOPMENT_TEAM"])
with (Path(env["DERIVED_FILE_DIR"]) / "StoreInfo.plist").open("wb") as stream:
    plistlib.dump(info, stream)

if env.get("CODE_SIGNING_ALLOWED") != "NO":
    identity = env.get("EXPANDED_CODE_SIGN_IDENTITY") or "-"
    inherit = str(Path(env["SRCROOT"]) / "Mac/Child.entitlements")
    # Sign leaves first. Bundle signatures then seal the finished nested code.
    magic = {bytes.fromhex(value) for value in ("feedface", "cefaedfe", "feedfacf", "cffaedfe",
                                                 "cafebabe", "bebafeca", "cafebabf", "bfbafeca")}
    def sign(target, inherits=False):
        args = ["codesign", "--force", "--sign", identity, "--options", "runtime"]
        if inherits:
            args += ["--entitlements", inherit]
        subprocess.run([*args, str(target)], check=True)

    bundles = []
    for directory in (contents / "Frameworks", helpers):
        for target in directory.rglob("*"):
            if target.is_symlink():
                continue
            if target.is_dir():
                if target.suffix in (".framework", ".app", ".xpc"):
                    bundles.append(target)
                continue
            if target.parent.name == "MacOS" and target.parent.parent.parent.suffix == ".app":
                with (target.parent.parent / "Info.plist").open("rb") as stream:
                    if target.name == plistlib.load(stream).get("CFBundleExecutable"):
                        # codesign on this executable signs its entire app; wait until its dylibs are signed.
                        continue
            with target.open("rb") as stream:
                if stream.read(4) not in magic:
                    continue
            inherits = target.name in ("sd-cli", "llama-server", "whisper-cli", "python3.12", "mlx-serve", "chrome_crashpad_handler")
            sign(target, inherits)
    for target in sorted(bundles, key=lambda item: len(item.parts), reverse=True):
        sign(target, target.suffix in (".app", ".xpc"))
