#!/usr/bin/env python3
"""Stage the signed, relocatable Apple silicon MLX interpreter without installing tools on the user's Mac."""
from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256
from pathlib import Path
import os
import platform
import re
import shutil
import subprocess
import tempfile
import zipfile

root = Path(__file__).resolve().parents[1]
requirements = root / "apps/ios/Mac/mlx-requirements.txt"
output = root / "apps/desktop/resources/runtime/mlx-arm64"
archive = "https://github.com/astral-sh/python-build-standalone/releases/download/20261211/cpython-3.12.16%2B20261211-aarch64-apple-darwin-install_only_stripped.tar.gz"
archive_sha = "3bd0bed8be496ce15ab7cd4e6d0426a43d72c238c3e101a618f078b8204ce937"
stamp = sha256(requirements.read_bytes() + archive_sha.encode()).hexdigest()
marker = output.parent / "mlx-arm64.stamp"
if marker.is_file() and marker.read_text() == stamp and (output / "bin/python3.12").is_file():
    raise SystemExit(0)
output.parent.mkdir(parents=True, exist_ok=True)

def download(url, digest, path):
    subprocess.run(["curl", "-fsSL", "--retry", "3", "--max-time", "420", url, "-o", str(path)], check=True)
    with path.open("rb") as stream:
        hash_ = sha256()
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            hash_.update(block)
    if hash_.hexdigest() != digest:
        raise ValueError("Checksum mismatch for " + path.name)

with tempfile.TemporaryDirectory(dir=output.parent) as tmp:
    staging = Path(tmp)
    tar = staging / "cpython.tar.gz"
    download(archive, archive_sha, tar)
    subprocess.run(["tar", "-xzf", str(tar), "-C", tmp], check=True)
    python = staging / "python"
    site = python / "lib/python3.12/site-packages"
    site.mkdir(parents=True, exist_ok=True)
    wheels = []
    for line in requirements.read_text().splitlines():
        if line.startswith("#") or not line.strip():
            continue
        match = re.fullmatch(r"[\w.-]+ @ (https://files\.pythonhosted\.org/\S+\.whl) --hash=sha256:([a-f0-9]{64})", line)
        if not match:
            raise ValueError("Invalid MLX wheel pin")
        url, digest = match.groups()
        wheels.append((url, digest, staging / url.rsplit("/", 1)[1]))
    with ThreadPoolExecutor(max_workers=4) as pool:
        list(pool.map(lambda wheel: download(*wheel), wheels))
    for _, _, wheel in wheels:
        with zipfile.ZipFile(wheel) as package:
            for member in package.infolist():
                path = Path(member.filename)
                if path.is_absolute() or ".." in path.parts:
                    raise ValueError("Invalid wheel path")
                if member.is_dir():
                    continue
                if path.parts[0].endswith(".data"):
                    if path.parts[1] not in ("purelib", "platlib"):
                        continue
                    path = Path(*path.parts[2:])
                dest = site / path
                dest.parent.mkdir(parents=True, exist_ok=True)
                with package.open(member) as source, dest.open("wb") as sink:
                    shutil.copyfileobj(source, sink)
    # Cloudless calls one interpreter. Every module, native extension and licence stays inside its signed bundle.
    for item in (python / "bin").iterdir():
        if item.name != "python3.12":
            item.unlink()
    for cache in python.rglob("__pycache__"):
        shutil.rmtree(cache)
    if platform.machine() == "arm64":
        subprocess.run([str(python / "bin/python3.12"), "-I", "-B", "-c", "import mlx.core, mlx_lm.server"], check=True)
    if output.exists():
        shutil.rmtree(output)
    os.rename(python, output)
    marker.write_text(stamp)
