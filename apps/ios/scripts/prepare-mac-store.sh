#!/bin/sh
# Xcode Cloud, GitHub CI and local archives all assemble the same desktop sources.
set -eu
ROOT=$(cd "$SRCROOT/../.." && pwd)
cd "$ROOT"
export PATH="${CLOUDLESS_BUILD_TOOLS_PATH:+$CLOUDLESS_BUILD_TOOLS_PATH:}/opt/homebrew/bin:/usr/local/bin:$PATH"
if ! command -v node >/dev/null || ! node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)'; then
  if [ -z "${CI_XCODEBUILD_ACTION:-}${CI_PRIMARY_REPOSITORY_PATH:-}" ]; then echo "Install Node 24 to build the Mac Store app." >&2; exit 1; fi
  brew install node@24
  export PATH="$(brew --prefix node@24)/bin:$PATH"
fi
run_pnpm() {
  if command -v pnpm >/dev/null; then pnpm "$@"; else npx --yes pnpm@10.34.6 "$@"; fi
}
if ! command -v cmake >/dev/null; then
  if [ -z "${CI_PRIMARY_REPOSITORY_PATH:-}" ]; then echo "Install CMake to build the picture engine." >&2; exit 1; fi
  brew install cmake
fi
run_pnpm install --frozen-lockfile
run_pnpm build
node scripts/bundle-llama-runtime.mjs arm64
node scripts/bundle-llama-runtime.mjs x64
node scripts/build-voice-engine.mjs --arch arm64,x64
sh scripts/build-mac-store-picture.sh
python3 scripts/build-mac-store-mlx.py
python3 scripts/build-mac-store-mlx-serve.py
cd apps/desktop
CSC_IDENTITY_AUTO_DISCOVERY=false run_pnpm exec electron-builder --mac mas --universal \
  --config electron-builder.mas.yml --config.extraMetadata.version="$MARKETING_VERSION" --publish never
