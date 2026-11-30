#!/bin/sh
# Downloads and SHA-256 verifies the pinned ggml-org/llama.cpp XCFramework for iOS.
set -eu

LLAMA_TAG="b12852"
EXPECTED_SHA256="a9b09129f85daf2395161ec15fbebac8540d7a68b603ecb779c97bf199891973"
URL="https://github.com/ggml-org/llama.cpp/releases/download/${LLAMA_TAG}/llama-${LLAMA_TAG}-xcframework.zip"

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
IOS_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
DEST_DIR="$IOS_DIR/Frameworks"
MARKER="$DEST_DIR/.llama-${LLAMA_TAG}.sha256"

if [ -d "$DEST_DIR/llama.xcframework" ] && [ -f "$MARKER" ] && [ "$(cat "$MARKER")" = "$EXPECTED_SHA256" ]; then
  echo "[fetch-llama-xcframework] llama.xcframework (${LLAMA_TAG}) already present and verified."
  exit 0
fi

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

ZIP_PATH="$TMP_DIR/llama-${LLAMA_TAG}-xcframework.zip"
echo "[fetch-llama-xcframework] Downloading llama.cpp ${LLAMA_TAG} XCFramework..."
curl -fsSL --retry 3 --retry-delay 2 "$URL" -o "$ZIP_PATH"

ACTUAL_SHA256="$(shasum -a 256 "$ZIP_PATH" | awk '{print $1}')"
if [ "$ACTUAL_SHA256" != "$EXPECTED_SHA256" ]; then
  echo "error: SHA-256 mismatch for llama-${LLAMA_TAG}-xcframework.zip" >&2
  echo "  expected: $EXPECTED_SHA256" >&2
  echo "  actual:   $ACTUAL_SHA256" >&2
  exit 1
fi

echo "[fetch-llama-xcframework] SHA-256 verified. Extracting llama.xcframework..."
mkdir -p "$DEST_DIR"
rm -rf "$DEST_DIR/llama.xcframework"
unzip -q "$ZIP_PATH" "build-apple/llama.xcframework/*" -d "$TMP_DIR/extracted"
mv "$TMP_DIR/extracted/build-apple/llama.xcframework" "$DEST_DIR/llama.xcframework"
printf '%s\n' "$EXPECTED_SHA256" > "$MARKER"
echo "[fetch-llama-xcframework] Ready at $DEST_DIR/llama.xcframework"
