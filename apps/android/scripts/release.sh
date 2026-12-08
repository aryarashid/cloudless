#!/bin/sh
# Builds the release-signed Android APK and Play Store AAB using the upload keystore
# stored outside the repo at ~/.android-keys/cloudless-upload.jks.
set -eu

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ANDROID_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$ANDROID_DIR"

sh scripts/fetch-llama-android.sh
sh scripts/build-sd-android.sh

CLOUDLESS_ANDROID_STORE_FILE="${CLOUDLESS_ANDROID_STORE_FILE:-$HOME/.android-keys/cloudless-upload.jks}"
if [ ! -f "$CLOUDLESS_ANDROID_STORE_FILE" ]; then
  echo "error: no upload keystore at $CLOUDLESS_ANDROID_STORE_FILE" >&2
  exit 1
fi
if [ -z "${CLOUDLESS_ANDROID_STORE_PASSWORD:-}" ]; then
  CLOUDLESS_ANDROID_STORE_PASSWORD="$(security find-generic-password -s cloudless-android-upload -w)"
fi

export CLOUDLESS_ANDROID_STORE_FILE CLOUDLESS_ANDROID_STORE_PASSWORD
export CLOUDLESS_ANDROID_KEY_ALIAS="${CLOUDLESS_ANDROID_KEY_ALIAS:-upload}"
export CLOUDLESS_ANDROID_VERSION_NAME="${1:-${CLOUDLESS_ANDROID_VERSION_NAME:-1.2.0}}"
# Google Play needs a versionCode above every code it has seen. Tagged CI builds use
# run number + 100 (see build-android in .github/workflows/release.yml). If you upload
# this local build to Play, raise ANDROID_PLAY_HIGHEST_VERSION_CODE there to match.
export CLOUDLESS_ANDROID_VERSION_CODE="${2:-${CLOUDLESS_ANDROID_VERSION_CODE:-1}}"

./gradlew --quiet --no-daemon testDebugUnitTest assembleRelease bundleRelease
echo "Built app/build/outputs/apk/release/app-release.apk and app/build/outputs/bundle/release/app-release.aab"
