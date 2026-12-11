#!/bin/sh
# Compile the same pinned picture engine as Android, including on Intel Macs.
set -eu
ROOT=$(cd "$(dirname "$0")/.." && pwd)
SD=b3319c02f7a7cd724fb17aa4463f03ce981aa886
GGML=e9e6fe2c4c460eb7e6293c512acd6df777b4a7ac
DEST="$ROOT/apps/desktop/resources/runtime"
STAMP="$SD-$GGML-mac-v1"
if [ -x "$DEST/picture-arm64/sd-cli" ] && [ -x "$DEST/picture-x64/sd-cli" ] && [ "$(cat "$DEST/picture.stamp" 2>/dev/null || true)" = "$STAMP" ]; then exit 0; fi
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
checkout() {
  git init -q "$3"
  git -C "$3" fetch -q --depth=1 "$1" "$2"
  git -C "$3" checkout -q --detach FETCH_HEAD
  test "$(git -C "$3" rev-parse HEAD)" = "$2"
}
checkout https://github.com/leejet/stable-diffusion.cpp.git "$SD" "$TMP/src"
checkout https://github.com/leejet/ggml.git "$GGML" "$TMP/src/ggml"
for arch in arm64 x64; do
  mach=$arch
  metal=ON
  if [ "$arch" = x64 ]; then mach=x86_64; metal=OFF; fi
  cmake -S "$TMP/src" -B "$TMP/$arch" -DCMAKE_BUILD_TYPE=Release \
    -DCMAKE_OSX_ARCHITECTURES="$mach" -DCMAKE_OSX_DEPLOYMENT_TARGET=14.0 \
    -DSD_METAL="$metal" -DGGML_METAL="$metal" -DGGML_METAL_EMBED_LIBRARY=ON \
    -DGGML_NATIVE=OFF -DGGML_OPENMP=OFF -DSD_WEBP=OFF -DSD_WEBM=OFF \
    -DSD_BUILD_SHARED_LIBS=OFF -DBUILD_SHARED_LIBS=OFF
  cmake --build "$TMP/$arch" --target sd-cli --parallel 6
  mkdir -p "$DEST/picture-$arch"
  install -m 755 "$TMP/$arch/bin/sd-cli" "$DEST/picture-$arch/sd-cli"
  cp "$TMP/src/LICENSE" "$DEST/picture-$arch/stable-diffusion.cpp-LICENSE.txt"
  cp "$TMP/src/ggml/LICENSE" "$DEST/picture-$arch/ggml-LICENSE.txt"
  lipo -verify_arch "$mach" "$DEST/picture-$arch/sd-cli"
done
echo "$STAMP" > "$DEST/picture.stamp"
