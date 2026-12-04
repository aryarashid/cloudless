# Cloudless

**AI without the data centers.**

Cloudless is a free, open-source, private AI desktop app that runs on the computer you already own. Write, draw, chart, and code locally with no accounts, no API keys, no subscriptions, and no cloud inference servers.

- **Website & download:** [aryarashid.github.io/cloudless](https://aryarashid.github.io/cloudless/)
- **Releases:** [GitHub Releases](https://github.com/aryarashid/cloudless/releases/latest)
- **License:** MIT

![Cloudless in Daylight](docs/screenshots/hero-daylight.png)

## Why local

A notebook never asked for your email address. Your AI should feel just as personal.

- **Every model runs on your machine.** Prompts, chats, local folder edits, and generated images run over a token-protected loopback server on your own processor. No account, telemetry, or remote API sits in the middle. Web search is on by default. When a question needs current facts, Cloudless sends the search query to DuckDuckGo and loads the pages it reads from their own sites. The first search in a plain chat runs without asking. Once a chat has a linked folder, an attachment, or web results in it, Cloudless shows each query or address and asks first. Turn off **Web search & page reader** in **Settings -> This Computer** for strict offline use.
- **Use the machine you already have.** Cloud inference depends on data centers drawing power and cooling water around the clock. Running locally puts the hardware on your desk to work.
- **No model jargon.** On first launch, Cloudless inspects your chip, memory, GPU VRAM, and free disk space, then ranks and sets up three right-sized 2026 open-source models (**Fast**, **Balanced**, **Smart**) from the Qwen 4, Qwen 3.5, Gemma 4, OpenAI gpt-oss, and Inkling 2 families. Settings -> Models offers 34 verified models in all, including coding, reasoning, and vision options, and can safely check for newly verified releases when online. Chat opens as soon as Fast is ready while the rest finish quietly in the background.
- **Works offline.** Once your models are downloaded, turn off Wi-Fi and keep working.

## What it does

- **Invisible prompt routing.** No manual thinking toggles or model guesswork. Leave the picker on **Auto** and Cloudless routes quick questions to Fast, writing and charts to Balanced, and hard math or debugging to Smart with step-by-step reasoning enabled automatically.
- **Interactive charts inside chat.** Ask for a chart or data comparison and Cloudless renders a clean, interactive chart right in the thread with hover tooltips, a Data table view, SVG export, and fullscreen expand.
- **On-demand local image generation.** Ask Cloudless to draw or generate an image (or click **Image**) and it automatically provisions `stable-diffusion.cpp` plus a picture model sized for your computer: Z-Image Turbo on Apple Silicon Macs with 16 GB or more, SD-Turbo everywhere else. A model you already have keeps making pictures while a newer one downloads. Settings > Models lets you pick another model that fits, such as FLUX.2 Klein, ERNIE-Image or Qwen-Image. It works on Apple Silicon Macs and on x86_64 Windows and Linux, and is not available on Intel Macs.
- **Morphing coding workbench.** Stay in a clean chat by default. When you write code or link a local folder, a **Workbench** drawer opens beside the conversation with multi-file **Code**, live **Preview**, **Changes** (revision or `git diff`), and safe folder browsing with Apply and Undo.
- **Smart acceleration.** Uses **Apple MLX** on Apple Silicon when installed, with automatic fallback to the bundled native **Apple Metal `llama-server`** (Flash Attention enabled). On Windows and Linux, detects **CUDA**, **ROCm**, or **Vulkan** builds automatically.
- **Self-cleaning storage.** Tracks disk usage across models, images, and cache, cleans stale downloads and orphaned files, lets you remove older model files in one click, and respects your storage budget.
- **Sees your images.** Attach a photo or screenshot and vision-capable models (Qwen, Gemma 4, Mistral Small 3.2) read it locally through a verified vision projector.
- **Private voice dictation.** With whisper-cpp (`brew install whisper-cpp` on a Mac) or uv installed, a mic button appears in the composer. A local Whisper model transcribes on your machine, and the audio is never uploaded.
- **Works in your folders, with your say-so.** Link a local folder and the chat becomes a project: Cloudless can search and read files, change exact lines, run checks for up to 10 minutes, browse the web, and drive an iOS Simulator or Android Emulator. Simple read-only commands just run. Changes and other commands ask first, show only what changes, and never time out. A command you trust can be allowed for that folder for good.
- **Remembers what matters.** Optional personal memory, full-text search across past chats, saved workflows, and in-turn plans, all stored in a local SQLite database.
- **Local helpers for big jobs.** Long tasks can split into smaller sub-agents that run on your own models, sized to fit your memory.
- **Optional Local API.** Turn on an OpenAI-compatible local server (`/v1/models`, `/v1/chat/completions`) in **Settings -> This Computer** when you want other apps to talk to your local models.

| Interactive charts | Coding workbench (Twilight) | Local storage |
|---|---|---|
| ![Interactive chart](docs/screenshots/chart-daylight.png) | ![Coding workbench](docs/screenshots/workbench-twilight.png) | ![Storage settings](docs/screenshots/storage-twilight.png) |

## Install

Download the latest installers from [GitHub Releases](https://github.com/aryarashid/cloudless/releases/latest):

- **macOS (Apple Silicon & Intel):** `.dmg` and `.zip`, Developer ID signed, Apple notarized, and stapled (enables native automatic updates with zero Gatekeeper prompts).
- **Windows (64-bit):** `.exe` installer. It is not code-signed yet. If SmartScreen says "Windows protected your PC", choose **More info**, then **Run anyway**.
- **Linux (x86_64):** `.AppImage`. Run `chmod +x Cloudless-*.AppImage`, then open it.
- **Android (ARM64):** Release-signed `.apk` and `.aab` with bundled `llama.cpp` runtime (`apps/android`).
- **iPhone & iPad:** Native SwiftUI + Apple Metal app (`apps/ios`, bundle ID `ai.cloudless.ios`, build from Xcode or via Xcode Cloud).

Every release publishes a `SHA256SUMS.txt` manifest covering all desktop and mobile packages (`shasum -a 256 --ignore-missing -c SHA256SUMS.txt`). On Windows, run `Get-FileHash .\Cloudless-*-win-x64.exe -Algorithm SHA256` in PowerShell and compare the result with the `.exe` line in `SHA256SUMS.txt`. Letter case does not matter.

When online, Cloudless checks GitHub Releases for new versions when you choose **Cloudless -> Check for Updates...** or from **Settings -> This Computer**.

## Development

Requires Node.js 22.16+ (CI uses 24) and `pnpm` for Desktop/Web, Xcode 16+ for iOS (`apps/ios`), and JDK 17 + Android SDK for Android (`apps/android`).

```bash
pnpm install
pnpm build
pnpm dev            # Run local server (4317) + web app (5173)
pnpm dev:desktop    # Launch the Electron desktop app against dev servers
```

### Mobile apps

```bash
# iOS (fetches SHA-256 verified llama.cpp b12973 XCFramework)
sh apps/ios/scripts/fetch-llama-xcframework.sh
open apps/ios/Cloudless.xcodeproj

# Android (fetches SHA-256 verified llama.cpp b12973 arm64 runtime)
sh apps/android/scripts/fetch-llama-android.sh
cd apps/android && ./gradlew testDebugUnitTest assembleDebug
```

## Verification and packaging

```bash
pnpm typecheck
pnpm test
pnpm build
node scripts/smoke-test-e2e.mjs               # Local API & SQLite/JSON smoke test
node scripts/smoke-test-e2e.mjs --live-model  # Real model download + llama-server stream test
pnpm dist:mac                                 # Build an Apple Silicon .dmg
```

## Attribution and license

MIT License. Built on a distilled open-source [pingdotgg/t3code](https://github.com/pingdotgg/t3code) foundation (original license preserved in [LICENSE.t3code](LICENSE.t3code)).

Models keep their publishers' licences. Most are Apache 2.0 or MIT. The two Stability picture models (SD-Turbo and SDXL-Turbo) come under the Stability AI Community License, which has a revenue limit for commercial use. The newer picture models and their parts are Apache 2.0. [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) lists every model and engine with its licence, and the app shows each model's licence in Settings.

Powered by Stability AI.
