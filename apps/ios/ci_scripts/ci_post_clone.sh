#!/bin/sh
# Xcode Cloud post-clone hook: downloads and SHA-256 verifies the pinned llama.cpp XCFramework.
set -eu

cd "$CI_PRIMARY_REPOSITORY_PATH"
sh apps/ios/scripts/fetch-llama-xcframework.sh
test -d apps/ios/Frameworks/llama.xcframework/ios-arm64/llama.framework
test -d apps/ios/Frameworks/llama.xcframework/macos-arm64_x86_64/llama.framework
