#!/bin/sh
# Embeds and signs llama.framework when building for physical iOS devices (iphoneos).
# Skipped on iphonesimulator because llama-b12973-xcframework ships the Metal ios-arm64 slice.
set -eu

if [ "${PLATFORM_NAME:-}" != "iphoneos" ]; then
  exit 0
fi

SRC="$SRCROOT/Frameworks/llama.xcframework/ios-arm64/llama.framework"
if [ ! -d "$SRC" ]; then
  echo "error: llama.xcframework missing at $SRC. Run apps/ios/scripts/fetch-llama-xcframework.sh first." >&2
  exit 1
fi

DEST_DIR="$TARGET_BUILD_DIR/$FRAMEWORKS_FOLDER_PATH"
mkdir -p "$DEST_DIR"
rm -rf "$DEST_DIR/llama.framework"
cp -R "$SRC" "$DEST_DIR/llama.framework"

if [ -n "${EXPANDED_CODE_SIGN_IDENTITY:-}" ] && [ "${CODE_SIGNING_ALLOWED:-YES}" = "YES" ]; then
  /usr/bin/codesign --force --sign "$EXPANDED_CODE_SIGN_IDENTITY" --preserve-metadata=identifier,entitlements "$DEST_DIR/llama.framework"
fi
