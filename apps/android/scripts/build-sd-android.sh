#!/bin/sh
# Builds the picture engine (stable-diffusion.cpp's sd-cli) for Android arm64 from a pinned commit
# and installs it as libsd_cli.so, so Android unpacks it into nativeLibraryDir where it may run,
# the same way libllama_server.so is shipped. Desktop uses the same stable-diffusion.cpp commit.
#
# Needs the Android NDK (ANDROID_NDK_HOME, ANDROID_NDK_LATEST_HOME, or $ANDROID_HOME/ndk/<version>),
# CMake 3.18+ and git. stable-diffusion.cpp publishes no Android build, so it is built here.
set -eu

SD_COMMIT="b3319c02f7a7cd724fb17aa4463f03ce981aa886"
GGML_COMMIT="e9e6fe2c4c460eb7e6293c512acd6df777b4a7ac"
# Phones with the memory for pictures have ARMv8.2 cores with dot product and half floats.
# The app checks /proc/cpuinfo for both before it offers pictures.
ARM_ARCH="armv8.2-a+dotprod+fp16"
STAMP="${SD_COMMIT}-${GGML_COMMIT}-${ARM_ARCH}"

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ANDROID_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
DEST_DIR="$ANDROID_DIR/app/src/main/jniLibs/arm64-v8a"
MARKER="$DEST_DIR/.sd-cli.stamp"

if [ -f "$DEST_DIR/libsd_cli.so" ] && [ -f "$MARKER" ] && [ "$(cat "$MARKER")" = "$STAMP" ]; then
  echo "[build-sd-android] Picture engine (${SD_COMMIT}) already built."
  exit 0
fi

NDK="${ANDROID_NDK_HOME:-${ANDROID_NDK_LATEST_HOME:-}}"
if [ -z "$NDK" ] || [ ! -d "$NDK" ]; then
  SDK="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-$HOME/Library/Android/sdk}}"
  NDK="$(ls -d "$SDK"/ndk/* 2>/dev/null | sort -V | tail -n 1 || true)"
fi
if [ -z "$NDK" ] || [ ! -f "$NDK/build/cmake/android.toolchain.cmake" ]; then
  echo "error: Android NDK not found. Set ANDROID_NDK_HOME." >&2
  exit 1
fi

WORK_DIR="$(mktemp -d)"
trap 'rm -rf "$WORK_DIR"' EXIT
SRC="$WORK_DIR/sd"

fetch_commit() {
  # $1 url, $2 commit, $3 directory
  git init -q "$3"
  git -C "$3" remote add origin "$1"
  git -C "$3" fetch -q --depth 1 origin "$2"
  git -C "$3" checkout -q FETCH_HEAD
  actual="$(git -C "$3" rev-parse HEAD)"
  if [ "$actual" != "$2" ]; then
    echo "error: $1 checked out $actual, expected $2" >&2
    exit 1
  fi
}

echo "[build-sd-android] Fetching stable-diffusion.cpp ${SD_COMMIT}..."
fetch_commit https://github.com/leejet/stable-diffusion.cpp.git "$SD_COMMIT" "$SRC"
rmdir "$SRC/ggml" 2>/dev/null || rm -rf "$SRC/ggml"
fetch_commit https://github.com/leejet/ggml.git "$GGML_COMMIT" "$SRC/ggml"

JOBS="$(getconf _NPROCESSORS_ONLN 2>/dev/null || echo 4)"
echo "[build-sd-android] Building with $(basename "$NDK") on $JOBS cores..."
# Ninja when it is installed, else make, which every build machine has.
if command -v ninja >/dev/null 2>&1; then GENERATOR="Ninja"; else GENERATOR="Unix Makefiles"; fi
cmake -S "$SRC" -B "$WORK_DIR/build" -G "$GENERATOR" \
  -DCMAKE_BUILD_TYPE=Release \
  -DCMAKE_TOOLCHAIN_FILE="$NDK/build/cmake/android.toolchain.cmake" \
  -DANDROID_ABI=arm64-v8a \
  -DANDROID_PLATFORM=29 \
  -DANDROID_STL=c++_static \
  -DGGML_NATIVE=OFF \
  -DGGML_OPENMP=OFF \
  -DGGML_CPU_ARM_ARCH="$ARM_ARCH" \
  -DSD_WEBP=OFF \
  -DSD_WEBM=OFF \
  -DSD_BUILD_SHARED_LIBS=OFF > "$WORK_DIR/configure.log" 2>&1 || { tail -n 40 "$WORK_DIR/configure.log" >&2; exit 1; }
cmake --build "$WORK_DIR/build" --target sd-cli -j "$JOBS" > "$WORK_DIR/build.log" 2>&1 || { tail -n 60 "$WORK_DIR/build.log" >&2; exit 1; }

STRIP="$(ls "$NDK"/toolchains/llvm/prebuilt/*/bin/llvm-strip | head -n 1)"
mkdir -p "$DEST_DIR"
"$STRIP" -o "$DEST_DIR/libsd_cli.so" "$WORK_DIR/build/bin/sd-cli"
chmod 755 "$DEST_DIR/libsd_cli.so"
printf '%s\n' "$STAMP" > "$MARKER"
echo "[build-sd-android] Installed libsd_cli.so ($(wc -c < "$DEST_DIR/libsd_cli.so" | tr -d ' ') bytes) into $DEST_DIR"
