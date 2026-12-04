#!/bin/sh
# Downloads and SHA-256 verifies the pinned ggml-org/llama.cpp Android arm64 runtime,
# installing llama-server (as libllama_server.so for Android W^X nativeLibraryDir execution)
# and its shared libraries into apps/android/app/src/main/jniLibs/arm64-v8a/.
set -eu

LLAMA_TAG="b12973"
EXPECTED_SHA256="c360bfe9a20c6ac1617bc43cecd97650f17ba9a56fdda51b72f5799fb6b0ad5f"
URL="https://github.com/ggml-org/llama.cpp/releases/download/${LLAMA_TAG}/llama-${LLAMA_TAG}-bin-android-arm64.tar.gz"

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ANDROID_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
DEST_DIR="$ANDROID_DIR/app/src/main/jniLibs/arm64-v8a"
MARKER="$DEST_DIR/.llama-${LLAMA_TAG}.sha256"

if [ -f "$DEST_DIR/libllama_server.so" ] && [ -f "$DEST_DIR/libmtmd.so" ] && [ -f "$MARKER" ] && [ "$(cat "$MARKER")" = "$EXPECTED_SHA256" ]; then
  echo "[fetch-llama-android] Android arm64 runtime (${LLAMA_TAG}) already present and verified."
  exit 0
fi

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

TAR_PATH="$TMP_DIR/llama-${LLAMA_TAG}-bin-android-arm64.tar.gz"
echo "[fetch-llama-android] Downloading llama.cpp ${LLAMA_TAG} Android arm64 runtime..."
curl -fsSL --retry 3 --retry-delay 2 "$URL" -o "$TAR_PATH"

if command -v shasum >/dev/null 2>&1; then
  ACTUAL_SHA256="$(shasum -a 256 "$TAR_PATH" | awk '{print $1}')"
else
  ACTUAL_SHA256="$(sha256sum "$TAR_PATH" | awk '{print $1}')"
fi

if [ "$ACTUAL_SHA256" != "$EXPECTED_SHA256" ]; then
  echo "error: SHA-256 mismatch for llama-${LLAMA_TAG}-bin-android-arm64.tar.gz" >&2
  echo "  expected: $EXPECTED_SHA256" >&2
  echo "  actual:   $ACTUAL_SHA256" >&2
  exit 1
fi

echo "[fetch-llama-android] SHA-256 verified. Extracting runtime libraries..."
mkdir -p "$TMP_DIR/out" "$DEST_DIR"
tar -xzf "$TAR_PATH" -C "$TMP_DIR/out"
SRC_DIR="$TMP_DIR/out/llama-${LLAMA_TAG}"

rm -f "$DEST_DIR"/*.so "$MARKER"
cp "$SRC_DIR/llama-server" "$DEST_DIR/libllama_server.so"
for lib in \
  libllama.so \
  libllama-common.so \
  libllama-server-impl.so \
  libmtmd.so \
  libggml.so \
  libggml-base.so \
  libggml-rpc.so \
  libggml-cpu-android_armv8.0_1.so \
  libggml-cpu-android_armv8.2_1.so \
  libggml-cpu-android_armv8.2_2.so \
  libggml-cpu-android_armv8.6_1.so \
  libggml-cpu-android_armv9.0_1.so \
  libggml-cpu-android_armv9.2_1.so \
  libggml-cpu-android_armv9.2_2.so
do
  if [ -f "$SRC_DIR/$lib" ]; then
    cp "$SRC_DIR/$lib" "$DEST_DIR/$lib"
  fi
done

chmod 755 "$DEST_DIR"/*.so
printf '%s\n' "$EXPECTED_SHA256" > "$MARKER"
echo "[fetch-llama-android] Installed $(ls "$DEST_DIR"/*.so | wc -l | tr -d ' ') binaries into $DEST_DIR"
