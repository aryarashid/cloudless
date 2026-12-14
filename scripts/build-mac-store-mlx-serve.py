#!/usr/bin/env python3
"""Stage the pinned mlx-serve release for the Mac App Store helper (Apple silicon only).

The direct-download app fetches the same tarball at run time. A Store app may not download code,
so the build carries it instead. The pin (url and sha256) is read from the server's
PINNED_MLX_SERVE, so both builds always run the same binary.
"""
from hashlib import sha256
from pathlib import Path
import re
import shutil
import subprocess
import tempfile

root = Path(__file__).resolve().parents[1]
pin_source = root / "apps/server/src/runtime/mlxServe.ts"
output = root / "apps/desktop/resources/runtime/mlx-serve-arm64"
marker = output.parent / "mlx-serve-arm64.stamp"

text = pin_source.read_text()
block = re.search(r"PINNED_MLX_SERVE = Object\.freeze\(\{(.*?)\n\}\);", text, re.S)
if not block:
    raise SystemExit("PINNED_MLX_SERVE not found in " + str(pin_source))
fields = dict(re.findall(r'^\s*(url|sha256|folder):\s*"([^"]+)"', block.group(1), re.M))
url, digest, folder = fields["url"], fields["sha256"], fields["folder"]
if not url.startswith("https://github.com/ddalcu/mlx-serve/releases/download/") or not re.fullmatch(r"[a-f0-9]{64}", digest):
    raise SystemExit("Unexpected mlx-serve pin")
if not re.fullmatch(r"[\w.-]+", folder):
    raise SystemExit("Unexpected mlx-serve folder name")

if marker.is_file() and marker.read_text() == digest and (output / "mlx-serve").is_file():
    raise SystemExit(0)
output.parent.mkdir(parents=True, exist_ok=True)

with tempfile.TemporaryDirectory(dir=output.parent) as tmp:
    staging = Path(tmp)
    tar = staging / "mlx-serve.tar.gz"
    subprocess.run(["curl", "-fsSL", "--retry", "3", "--max-time", "600", url, "-o", str(tar)], check=True)
    hash_ = sha256()
    with tar.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            hash_.update(chunk)
    if hash_.hexdigest() != digest:
        raise SystemExit("Checksum mismatch for the mlx-serve release")
    listing = subprocess.run(["tar", "-tzf", str(tar)], check=True, capture_output=True, text=True).stdout.split()
    for name in listing:
        path = Path(name)
        if path.is_absolute() or ".." in path.parts or path.parts[0] != folder:
            raise SystemExit("Unexpected path in the mlx-serve release: " + name)
    unpacked = staging / "unpacked"
    unpacked.mkdir()
    subprocess.run(["tar", "-xzf", str(tar), "-C", str(unpacked)], check=True)
    release = unpacked / folder
    for required in ("mlx-serve", "lib/libmlx.dylib", "lib/mlx.metallib", "LICENSE"):
        if not (release / required).is_file():
            raise SystemExit("The mlx-serve release is missing " + required)
    if output.exists():
        shutil.rmtree(output)
    release.rename(output)
marker.write_text(digest)
