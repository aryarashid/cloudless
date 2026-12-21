# Cloudless

**AI without the data centers.**

Cloudless is a free, open-source, private AI app that runs locally on the computer or phone you already own. Write, draw, chart, and code locally with no accounts, no API keys, no subscriptions, and no cloud inference servers.

- **Runs on:** macOS 13.3 or later (Apple silicon and Intel), Windows 10 or 11 (64-bit), Linux (x86_64), Android 10 or later (ARM64), and iPhone and iPad (iOS 17 or later). The Android and iOS apps are separate and smaller: they run local chat, charts, and optional web search on device, with on-device picture generation (Pocket Studio on Android, Apple Image Playground on iPhone and iPad). On iOS, v1.0.3 with Image Playground is [free on the App Store](https://apps.apple.com/app/id6840865350). On Android, get Cloudless on [Google Play](https://play.google.com/store/apps/details?id=ai.cloudless.android) or download the signed v2.8.1 `.apk` from GitHub Releases.
- **Website & download:** [becloudless.app](https://becloudless.app/)
- **Releases:** [GitHub Releases](https://github.com/aryarashid/cloudless/releases/latest)
- **License:** MIT

![Cloudless in Daylight](docs/screenshots/hero-daylight.png)

## Quick start

1. **Download the installer for your computer.** These links point to v2.8.1, the latest release:

   | Computer | Needs | Installer |
   |---|---|---|
   | Mac with Apple silicon (M1 or later) | macOS 13.3 or later | [Cloudless-2.8.1-mac-arm64.dmg](https://github.com/aryarashid/cloudless/releases/download/v2.8.1/Cloudless-2.8.1-mac-arm64.dmg) |
   | Mac with an Intel processor | macOS 13.3 or later. No picture making. | [Cloudless-2.8.1-mac-x64.dmg](https://github.com/aryarashid/cloudless/releases/download/v2.8.1/Cloudless-2.8.1-mac-x64.dmg) |
   | Windows (64-bit) | Windows 10 or 11 | [Cloudless-2.8.1-win-x64.exe](https://github.com/aryarashid/cloudless/releases/download/v2.8.1/Cloudless-2.8.1-win-x64.exe) |
   | Linux (x86_64) | An x86_64 PC. ARM64 needs a source build. | [Cloudless-2.8.1-linux-x86_64.AppImage](https://github.com/aryarashid/cloudless/releases/download/v2.8.1/Cloudless-2.8.1-linux-x86_64.AppImage) |
   | Android (ARM64) | Android 10 or later, 4 GB of RAM or more (6 GB+ for Pocket Studio pictures) | [Google Play](https://play.google.com/store/apps/details?id=ai.cloudless.android) or [Cloudless-2.8.1-android-arm64.apk](https://github.com/aryarashid/cloudless/releases/download/v2.8.1/Cloudless-2.8.1-android-arm64.apk) |
   | iPhone and iPad | iOS 17 or later (Apple Intelligence on iOS 18.4+ for Image Playground pictures) | [Free on the App Store](https://apps.apple.com/app/id6840865350) |

   Newer builds, checksums, and other formats are on [GitHub Releases](https://github.com/aryarashid/cloudless/releases/latest). First setup on a computer needs an internet connection to download the engine and models. On an 8 GB Apple silicon Mac the Fast model takes about 0.50 GiB. Allow about 6 GiB for all three recommendations.
2. **Install and open it.** On a Mac, drag Cloudless to Applications. On Windows, the installer is unsigned. Compare its SHA-256 checksum with the release manifest before opening it. Details for each platform are under [Install](#install).
3. **Get your first model.**
   - **Mac, Windows, and Linux:** setup runs on its own. Cloudless checks your memory and disk space, prepares the engine, and downloads the Fast model first. On Apple silicon with plenty of free disk space that model is 0.50 GiB on an 8 GB Mac and 1.19 GiB with 16 GB or more. Chat opens once it is ready. Downloading the remaining recommendations is optional. Select them during setup or add a model later in Settings.
   - **Android and iPhone/iPad:** nothing downloads on its own. The new conversation screen shows a model recommended for your device's memory. Tap **Download** on that card to get Qwen 3.5 Mini (about 508 MiB) or Qwen 3.5 Swift (about 1.19 GiB). Other models are under **All models**.
4. **Type your first message.** Leave the model picker on **Auto** and Cloudless chooses the right installed model for each request.

You do not need an account, an API key, or a terminal.

## Why local

A notebook never asked for your email address. Your AI should feel just as personal.

- **Every model runs on your machine.** Prompts, chats, local folder edits, and generated images run over a token-protected loopback server on your own processor. No account, telemetry, or remote API sits in the middle. On desktop, web search is on by default. When a question needs current facts, Cloudless sends the search query to DuckDuckGo and loads the pages it reads from their own sites. The first search in a plain chat runs without asking. Once a chat has a linked folder, local files read on this computer, an attachment, past-chat results, or web results in it, Cloudless shows each query or address and asks first. Turn off **Web search & page reader** in **Settings > This computer > Advanced** to stop web searches and page loads during chat (setup, model downloads, and update checks can still use the internet).
- **Use the machine you already have.** Cloud inference depends on data centers drawing power and cooling water around the clock. Running locally puts the hardware on your desk to work.
- **No model jargon.** On first setup, Cloudless checks your computer and recommends up to three models for Fast, Balanced, and Smart, based on memory and storage. It prepares the engine and the first recommended model before opening chat; other recommended downloads are optional. Chat models download separately. As of v2.8.1, Settings > Models lists 38 models, 19 with vision support. Cloudless ranks them for your memory, GPU memory, and free disk space, and when web access is on it checks online for catalog updates. Each catalog entry is pinned to a Hugging Face commit and a SHA-256 hash. Models have their own licenses. **Settings > Models** also lets you add your own local `.gguf` file or Hugging Face GGUF link; Cloudless checks whether it fits first, and Auto prefers tested catalog models (falling back to custom models only if no catalog model is installed, or for a photo when only a custom model supports vision).
- **Per-model controls.** In Settings > Models, open Advanced model controls and choose an installed model. Set its context window, temperature, and any thinking levels its chat template supports. Auto uses those settings whenever it picks that model.
- **Works offline.** Once your models are downloaded, turn off Wi-Fi and keep working.

## What it does

- **Invisible prompt routing.** Leave the picker on Auto to let Cloudless choose among installed models. It prefers Fast for simple chat without a linked folder, Balanced for requests such as charts, and Smart for reasoning or complex coding, when suitable models are installed. On supported models it can enable thinking for reasoning or complex coding. Pick an installed model to override Auto; if it is no longer installed, Cloudless falls back to Auto.
- **Check a document answer.** Choose **Read a document** in a new desktop chat. Click the filename in your sent message to inspect and copy the text Cloudless received. For a full copy in chat, ask “Quote the attached file exactly.”
- **Interactive charts inside chat.** Ask for a chart or data comparison and Cloudless renders a clean, interactive chart right in the thread with hover tooltips, a Data table view, SVG export, and fullscreen expand. Attach a CSV or TSV with a date or month in the first column and numeric values in the others. Try “Plot the attached CSV as a bar chart.”
- **On-demand local image generation.** Ask Cloudless to draw or generate an image (or click **Image**) to make pictures locally using `stable-diffusion.cpp` on supported systems. On Apple silicon, Auto tries Z-Image Studio Plus at 24 GB of memory or more (~8.76 GiB), then Z-Image Studio at 16 GB or more (~6.24 GiB), subject to disk space, then Swift Studio / SD-Turbo (~4.86 GiB); on other supported systems, Auto uses Swift Studio (plus any engine download). A model you already have keeps making pictures while a newer one downloads. Settings > Models lets you pick other models that fit, such as FLUX.2 Klein, ERNIE-Image, or Qwen-Image. The automatic engine download has no Intel Mac build.
- **Custom desktop picture models.** In **Settings > Models > Add your own model**, choose a local file or paste a Hugging Face link. Cloudless recognizes supported Qwen Image, Z-Image Turbo, FLUX.2 Klein 4B, and ERNIE Image Turbo GGUF variants, plus complete Stable Diffusion 1.x and SDXL base checkpoints in safetensors format. It shows which files you already have and asks before fetching missing components. Choose the added model under **Pictures**.
- **On-device pictures on your phone.** Ask in plain words (such as "draw a lighthouse at dusk") and the phone apps detect the picture request with the same rule as desktop and generate a picture right on the device. On iPhone and iPad, Cloudless uses **Apple Image Playground** on Apple Intelligence devices (iOS 18.4+) with nothing extra to download (v1.0.3, live on the App Store). On Android, Cloudless bundles a pinned `stable-diffusion.cpp` build and downloads **Pocket Studio** (SDXS-512 DreamShaper, ~651 MB, pinned commit and SHA-256 verified, CreativeML OpenRAIL++-M license) on the first picture request, drawing 512 x 512 pictures locally on phones with 6 GB+ RAM and ARMv8.2 support (available now via direct signed APK download on GitHub Releases). If a phone does not meet the requirements, Cloudless says why plainly.
- **Morphing coding workbench.** Stay in a clean chat by default. When you write code or link a local folder, a **Workbench** drawer opens beside the conversation with multi-file **Code**, live **Preview**, **Changes** (revision or `git diff`), and safe folder browsing with Apply and Undo. Long HTML replies automatically continue if they hit the output limit, run an in-app HTML check with one repair pass, and include an in-memory storage shim plus an inline error strip inside the sandboxed preview.
- **Smart acceleration.** On Apple silicon, Cloudless can use MLX for compatible models when MLX is available, and OpenAI gpt-oss runs its tools there with its reasoning kept out of the reply. Otherwise it uses llama.cpp. On Windows and Linux, detects **CUDA**, **ROCm**, or **Vulkan** builds automatically. On 64 GB+ workstations, Cloudless lifts the context window ceiling to 65,536 tokens when supported by the model. When llama.cpp runs on Apple Metal, NVIDIA CUDA, or the CPU, it guesses upcoming words by copying from text already in the chat and checks them in one pass. A reply that repeats long stretches of that text word for word, such as a changed version of a page it wrote or of a file you pasted, comes out several times faster on a GPU and about twice as fast on the CPU. Other replies run at about the same speed. Rewriting a file read from a linked folder is not faster yet. The start of each request stays the same from one message to the next, so switching from a chart to code to a note does not make the engine read the whole chat again.
- **Self-cleaning storage.** Tracks disk usage across models, images, and cache, cleans stale downloads and orphaned files, lets you remove older model files in one click, and respects your storage budget. Cancelling a chat or picture model download stops cleanup right away without deleting other models or paused downloads, and a chat waiting its turn holds onto its model during automatic download cleanup (you can still remove it manually in **Settings > Storage**).
- **Sees your images.** Attach a photo or screenshot to use a compatible local vision model. The v2.8.1 catalog includes 19 models with vision projectors, including options from Qwen, Gemma, Mistral, Xiaomi MiMo, and Ternary Bonsai. On Auto, a message with a photo goes to an installed vision model. Cloudless checks the SHA-256 of downloaded GGUF vision projectors.
- **Read scanned PDFs offline.** Attach an English scan and choose **Read scanned pages**, or use **Read a Scanned PDF** from the command palette. Cloudless extracts text on your computer and labels it by page. Each PDF can be up to 25 pages and 10 MB.
- **Private voice dictation.** A mic button in the composer types what you say. The desktop apps carry their own Whisper engine, so there is nothing to install. The first use downloads a small voice model (about 60 MB) once. After that a local Whisper model transcribes on your machine, and the audio is never uploaded.
- **Works in your folders, with your say-so.** Link a local folder and the chat becomes a project: Cloudless can search and read files, change exact lines, run checks for up to 10 minutes, browse pages in its built-in preview browser, and drive an iOS Simulator or Android Emulator. On Mac and Linux, nine simple read-only commands inside a linked folder run without asking; on Windows, no commands are auto-allowed by default, so commands ask unless you previously chose **Always allow in this folder** for that exact command. File changes and other commands ask first, show only what changes, and never time out. Even a plain desktop chat can inspect local folders, git repos, and non-sensitive text files on this computer while blocking credential paths such as `.ssh`, `.aws`, and `.env` (asking first if external content is already in the chat), and can run shell commands only after one-time approval.
- **Mid-turn guidance and queued follow-ups.** Press `Enter` while Cloudless is replying to guide the turn in place (**Guide this reply**), or press `Option+Enter` (`Alt+Enter` on Windows and Linux) to queue a follow-up saved on disk. Active runs stay managed by the local server across view switches and reloads, with workspace file Undo snapshots persisted across restarts.
- **Keyboard and accessible layout.** Navigate chats, Settings, and the **Workbench** folder tree with full keyboard controls that preserve focus. The interface reflows cleanly down to 320px width and 200% text scaling, and supports Windows High Contrast (`forced-colors`).
- **Folder context (desktop source build).** Open a connected folder’s panel and choose **Folder context**. Save instructions and notes for chats linked to that folder, or return to a recent chat and its artifacts. Changes apply on the next message. The notes live in Cloudless’s local database and stay when you disconnect a folder. Clear both fields and save to remove them. This leaves previous replies in history.
- **Local folder tasks (desktop source build).** Save a workflow under **Settings > Workflows**, then choose **Task** in a connected folder. Save one workflow per folder. Run it now or choose a daily time. For example, ask for a short materials list from your folder notes. The installed model gets the current workflow, instructions and notes, without tools, files, chat history or web search. Open **Task** for the latest report. Missed days count as one run when Cloudless is open, idle and linked again. A live chat interrupts a scheduled report and leaves it due for another attempt. Removing a task deletes its report and keeps the workflow. Deleting a workflow removes its tasks.
- **Remembers what matters.** Optional personal memory, full-text search across past chats, saved workflows, and in-turn plans, all stored in a local SQLite database. A new chat in a linked folder starts with one line on the last session there: what it changed, its last check, and the next step of its plan. **Settings > Memory** also offers an optional **Learn from finished tasks when idle** switch (local-only on the already-loaded model, cancels immediately when a live turn starts, and marks saved items as **Learned** with an All / Learned filter).
- **Local helpers for big jobs.** Long tasks can split into smaller sub-agents that run on your own models, sized to fit your memory.
- **Optional Local API.** Turn on an OpenAI-compatible local server (no API key) in **Settings > This computer > Advanced** when you want other apps to talk to your local models. Settings shows the loopback URL to copy (the desktop app prefers `http://127.0.0.1:24317/v1` and falls back to another free port if busy; `pnpm dev` uses `http://127.0.0.1:4317/v1`).

| Interactive charts | Coding workbench (Twilight) | Local storage |
|---|---|---|
| ![Interactive chart](docs/screenshots/chart-daylight.png) | ![Coding workbench](docs/screenshots/workbench-twilight.png) | ![Storage settings](docs/screenshots/storage-twilight.png) |

### Document library, voice and local clients in Cloudless 2.8

**Desktop.** Open **Document library** next to the paperclip. Enter a collection name, then add files or a folder. Choose an existing collection to search it again. Try “Compare the cancellation terms.” Search combines keyword matches with a small English embedding model bundled in the app. It runs locally, including when web access is off. Expand the results to check up to five passages. Choose **Use in chat**, remove any unwanted excerpts, then send. The question uses no web, project or connection tools. Click a numbered citation or **Check excerpts** to inspect the exact text. Search can miss passages, and a model may omit or misattribute citations. Check the originals before relying on an answer.

**Desktop source build.** Reopen a document chat to ask another question about its saved excerpts. Choose **Stop using excerpts** to stop attaching those copies to the next question. The earlier messages stay in history. With two or more excerpts, choose **Compare sources** to see the saved texts together and export the answer with its sources as a plain text file. Highlights show matching words and numbers. Check whether the passage actually supports the claim.

The desktop library stores extracted text and its search index in local SQLite. **Add files** and **Add folder** save snapshots. In a chat with a connected folder, **Link a file** keeps up to 20 text, Markdown, CSV or TSV files per collection current. Search checks the original folder and reindexes changed files. If the folder is disconnected or the file is missing, reconnect it or remove that link before searching again. All collections are local to this desktop profile. Removing a copy or link leaves excerpts already in chats.

Import up to 100 files at once and 4,000 passages per collection. Supported formats include text, Markdown, CSV, TSV, DOCX, XLSX, PDF, PNG, JPEG and WebP. The local English reader handles pictures and up to 25 scanned pages per PDF. It skips OCR on pages with selectable text. Compare recognized numbers and names with the original before relying on them. The library requires an authenticated desktop session.

**Android 2.8 and the iOS source build.** The current iOS App Store release (1.0.3) does not include these controls. Attach a text file, Markdown file or selectable PDF and choose an excerpt. Only that excerpt is included in the chat. Web search stays off for document chats. On Android, PDF reading needs Android 15+. Tap the microphone to dictate with an installed on-device recognizer (Android 12+). Choose **Read aloud** on a reply and tap again to stop. Language and voice availability depend on the device.

**Local API.** In a client that supports OpenAI Chat Completions, paste the address from **Settings > This computer > Advanced** as the base URL. Choose an installed ID from `GET /v1/models`. The client can supply function definitions, receive tool calls and send matching tool results. The client decides which tools to execute. Use `max_completion_tokens` or `max_tokens` for output limits. For a model with installed vision files, send inline PNG, JPEG or WebP data URLs. Cloudless does not fetch image URLs. Both streaming and non-streaming replies are supported.

**Local API in the desktop source build.** Other programs on the same computer can use the API while it is enabled. Disable it when you finish.

- `POST /v1/responses` accepts text, optional instructions and a full message history. It supports streaming and `max_output_tokens` (default 4,096). Thinking defaults to off when the model supports that choice. Set `store` to false. Send tools and images through Chat Completions instead. The server does not keep response IDs for later retrieval.
- `POST /v1/embeddings` uses the bundled `potion-8m` search model. Send one string or up to 64 strings totaling at most 32,768 characters. Each vector has 256 values. Choose `float` or `base64` encoding. The chat model list contains installed chat models only.
- Use `response_format` in Chat Completions or `text.format` in Responses to request `json_object` or `json_schema`. The schema supports a flat object with up to 32 required string, number, integer or boolean fields, with `additionalProperties` false. Use field names beginning with a letter and containing only ASCII letters, digits and underscores. Structured requests use llama.cpp even when MLX is selected. JSON is checked in full before it is sent, including when streaming. If validation fails, the client receives an error. Do not combine structured output with function calls.

### Keyboard shortcuts

| Action | macOS | Windows & Linux |
|---|---|---|
| Command palette | `Cmd+K` | `Ctrl+K` |
| New chat | `Cmd+N` | `Ctrl+N` |
| Toggle sidebar | `Cmd+B` | `Ctrl+B` |
| Open Settings | `Cmd+,` | `Ctrl+,` |
| Export current chat | `Cmd+Shift+E` | `Ctrl+Shift+E` |
| Guide active reply in place | `Enter` | `Enter` |
| Queue follow-up after reply | `Option+Enter` | `Alt+Enter` |
| New line in message box | `Shift+Enter` | `Shift+Enter` |
| Stop current reply | `Esc` | `Esc` |

## Install

Download the latest installers from [GitHub Releases](https://github.com/aryarashid/cloudless/releases/latest):

- **macOS 13.3 or later (Apple Silicon & Intel):** `.dmg` and `.zip`, signed with a Developer ID certificate, notarized by Apple, and stapled, so Gatekeeper can verify them and in-app updates can install.
- **Windows 10 or 11 (64-bit):** `.exe` installer. The installer is unsigned and may trigger a SmartScreen warning. In PowerShell, run `Get-FileHash .\Cloudless-*-win-x64.exe -Algorithm SHA256` and compare the result with its line in the release’s `SHA256SUMS.txt` before opening it.
- **Linux (x86_64):** `.AppImage`. Run `chmod +x Cloudless-*.AppImage`, then open it.
- **Android 10 or later (ARM64, 4 GB of RAM or more; 6 GB+ for Pocket Studio pictures):** Get Cloudless with Pocket Studio on [Google Play](https://play.google.com/store/apps/details?id=ai.cloudless.android) or download the signed v2.8.1 `.apk` from GitHub Releases (alongside `.aab` builds with bundled `llama.cpp` runtime in `apps/android`).
- **iPhone & iPad (iOS 17 or later):** v1.0.3 is [free on the App Store](https://apps.apple.com/app/id6840865350), with Apple Image Playground on-device pictures for Apple Intelligence devices on iOS 18.4+. It is a separate, smaller app for local chat, charts, optional web search, and on-device pictures. The native SwiftUI + Apple Metal source is in `apps/ios` (bundle ID `ai.cloudless.ios`), and you can also build it yourself in Xcode. See [Mobile apps](#mobile-apps).

Each release publishes a `SHA256SUMS.txt` manifest covering its desktop and Android installer packages (8 files in v2.8.1; update metadata and blockmaps are separate). On macOS or Linux, run `shasum -a 256 --ignore-missing -c SHA256SUMS.txt` (or `sha256sum --ignore-missing -c SHA256SUMS.txt` on Linux without `shasum`). On Windows, run `Get-FileHash .\Cloudless-*-win-x64.exe -Algorithm SHA256` in PowerShell and compare the result with the `.exe` line in `SHA256SUMS.txt`. Letter case does not matter.

Packaged desktop builds schedule a quiet update check about 15 seconds after the window opens, if the updater is idle. You can also use Check for Updates in the app menu or in Settings > This computer. Checking does not download or install an update. Start the download yourself, then choose to install and restart; when in-app updating is unavailable, Cloudless points you to GitHub Releases.

### Where your data lives, and how to remove it

On Mac, Windows, and Linux, Cloudless keeps your chats, memory, downloaded models, pictures, and its engine in one folder named `.cloudless` in your home folder:

- **macOS and Linux:** `~/.cloudless`
- **Windows:** `%USERPROFILE%\.cloudless`

Models take most of the space. On an Apple silicon Mac the recommended set alone is about 6 to 32 GiB, depending on memory. To free space while you keep using Cloudless, remove models in **Settings > Storage**. To see the files, choose **Open folder** next to **Models folder** in **Settings > This computer**.

Uninstalling Cloudless does not delete this folder. To remove everything, quit Cloudless, delete the app, then delete the `.cloudless` folder. Window size and a few display settings sit in a small separate folder: `~/Library/Application Support/Cloudless` on macOS, `%APPDATA%\Cloudless` on Windows, and `~/.config/Cloudless` on Linux.

In Android 2.8.0, open **Settings > Chat archives** to export a conversation or all chats with their pictures. Choose **Restore chats from file** to bring back missing conversations. Keep the exported file somewhere private. If a save fails, keep the app open, free up space and tap **Retry**. You can also export the chats before closing the app. Android also lets you resume a paused model download after reopening the app. Automatic web search starts off. You can edit a query and send it to DuckDuckGo once, or turn on automatic search in Settings.

On Android, chats, models, and generated pictures stay inside the app's private storage with Android cloud backup disabled (`android:allowBackup="false"`), and uninstalling the app removes them. The iOS app also excludes its chats, models, and generated pictures from iCloud Backup.

Cloudless does not sync chats, memory, or models across devices. Each computer or phone keeps its own local copy. To save a desktop conversation, export it as Markdown with `Cmd+Shift+E` (`Ctrl+Shift+E` on Windows and Linux) or from the chat menu. To back up or move desktop data to another computer, quit Cloudless first so SQLite finishes writing, then copy `.cloudless` (or copy `cloudless.db*` and `images/` if you prefer to re-download models).

## Troubleshooting

- **Downloads interrupted or slow.** Managed GGUF chat models, vision projectors, picture models, downloaded `llama.cpp` and `stable-diffusion.cpp` engines, and managed `whisper-cli` dictation models resume from partial files on disk after drops or stalls and verify SHA-256 checksums before loading. Cancelling a chat or picture model download stops storage cleanup immediately without deleting other models or paused files, a chat waiting its turn protects its model from automatic download cleanup, cancelling a turn while a vision projector downloads stops promptly while keeping partial progress for later resume, and every picture request waiting on the first-time `stable-diffusion.cpp` engine install receives live progress. (Optional Apple MLX snapshots are pinned to immutable commits with their own completeness check, and the `uv` / `faster-whisper` dictation fallback downloads its model during transcription without Cloudless's SHA-256 check.) If a download stops for lack of space, remove unused models or raise the limit in **Settings > Storage**, or set `CLOUDLESS_DATA_DIR` before launching to keep data on another drive.
- **Stopping a model switch on Apple MLX.** Pressing **Stop** (or `Esc`) cancels the active turn. Stopping during an Apple MLX model switch also clears the loading indicator right away so you can pick another model without restarting. To lock desktop inference to `llama.cpp` on Apple silicon, pick **llama.cpp** under **Engine preference** in **Settings > This computer > Advanced**, or launch with `CLOUDLESS_DISABLE_AUTO_MLX=1` to skip automatic MLX setup.
- **Queued follow-ups marked Held after a restart, or a dropped local stream.** After a crash or force-quit, Cloudless automatically marks leftover pre-crash queued follow-ups as **Held** at startup so your next unrelated message never surprise-sends them; click **Send** (or **Guide now** during an active reply) to run a held item, or cancel it to discard it. If the window temporarily disconnects from a running server-owned reply, reconnecting reattaches to the live or finished run, clears stale disconnect banners, and prevents duplicate partial bubbles.
- **"Cloudless could not start" or "Cloudless stopped working".** The desktop app runs a loopback server on `127.0.0.1` (preferring port `24317` and falling back to any free port if busy). Check the last server line in the error dialog, confirm `~/.cloudless` (`%USERPROFILE%\.cloudless` on Windows, or `CLOUDLESS_DATA_DIR`) is writable, and inspect engine logs in `<data-dir>/logs/` (`llama-server.log`, `mlx-server.log`, `sd-cli.log`). If you set custom environment variables (`CLOUDLESS_DATA_DIR`, `CLOUDLESS_SD_CLI_PATH`, `CLOUDLESS_WHISPER_BIN`, or `CLOUDLESS_LLAMA_SERVER_PATH` on builds without a bundled Apple silicon runtime), make sure they point to valid paths. (`CLOUDLESS_PORT` applies only when running `@cloudless/server` directly; the packaged desktop app sets its own port.)
- **Microphone button missing for voice dictation.** The desktop apps include the dictation engine from v2.7.12, so update if you are on an older version. If you run Cloudless from source, run `node scripts/build-voice-engine.mjs` once, or install `whisper-cpp` (`brew install whisper-cpp` on macOS) or `uv` on your `PATH`, or point `CLOUDLESS_WHISPER_BIN` to `whisper-cli`. On macOS, grant Microphone permission in System Settings if previously denied.
- **Local API requests fail or get 403.** Turn on **Local API** in **Settings > This computer > Advanced** and copy the exact loopback address shown there (the port changes if `24317` was already taken; `pnpm dev` uses `4317`). Start with `GET /v1/models` to check the address. No API key is needed.
- **Installer blocked or won't open.** On Windows, SmartScreen can warn because the installer is unsigned. Check the installer hash under [Install](#install). On Linux, run `chmod +x Cloudless-*.AppImage` first; if FUSE is missing, launch with `--appimage-extract-and-run` or install your distro's FUSE 2 package (for example, `libfuse2` or `libfuse2t64` on Ubuntu 24.04+).
- **No picture generation on Intel Macs.** The automatic `stable-diffusion.cpp` engine download has no Intel Mac build, though Cloudless can use a compatible `sd-cli` already on `PATH` or set via `CLOUDLESS_SD_CLI_PATH`.

## Development

Requires Node.js 22.16+ (CI uses 24) and `pnpm` for Desktop/Web, Xcode 16+ for iOS (`apps/ios`), and JDK 17 + Android SDK for Android (`apps/android`).

```bash
pnpm install
pnpm build
pnpm dev            # Run local server (4317) + web app (5173)
pnpm dev:desktop    # In a second terminal while pnpm dev runs, launch Electron
```

### Mobile apps

```bash
# iOS (fetches SHA-256 verified llama.cpp b12973 XCFramework)
sh apps/ios/scripts/fetch-llama-xcframework.sh
open apps/ios/Cloudless.xcodeproj

# Android (fetches SHA-256 verified llama.cpp b12973 arm64 runtime,
# then builds the pinned stable-diffusion.cpp picture engine with the Android NDK)
sh apps/android/scripts/fetch-llama-android.sh
sh apps/android/scripts/build-sd-android.sh
cd apps/android && ./gradlew testDebugUnitTest assembleDebug
```

## Verification and packaging

```bash
pnpm typecheck
pnpm test
pnpm build
node scripts/smoke-test-e2e.mjs               # Local API & SQLite/JSON smoke test
node scripts/smoke-test-e2e.mjs --live-model  # Real model download + llama-server stream test
node scripts/smoke-test-e2e.mjs --first-reply     # Time clean launch through the first saved reply, including model download
node scripts/smoke-test-e2e.mjs --live-documents  # Download Qwen Mini (~533 MB), then test offline quotes in chat and a project
node scripts/smoke-test-e2e.mjs --eval-documents  # Score retrieved passages, values, citations and a missing fact with Mini
node scripts/bench-local-data.mjs                  # Time a synthetic 2,000-message chat and 4,000-passage library after build
pnpm dist:mac                                 # Build an Apple Silicon .dmg
```

The document evaluation reports model quality separately from execution errors. Inspect the scores even when the command succeeds. It checks short synthetic examples, including conflicting contract versions. The local data benchmark uses a disposable database and measures storage work before inference. It does not download a model or open your chats.

## Contributing

CI runs these checks on every pull request to `main`. Run them before you push:

```bash
pnpm install --frozen-lockfile
pnpm build
pnpm typecheck
pnpm test
node --check apps/site/app.js
node scripts/check-site.mjs
node scripts/smoke-test-e2e.mjs
```

CI also runs the Android unit tests (`./gradlew testDebugUnitTest` in `apps/android`) and the Swift XCTest suite on an iPhone simulator alongside an iOS device build (`xcodebuild` in `apps/ios`). The website is the static `apps/site` folder, served at [becloudless.app](https://becloudless.app/). Vercel deploys it when `main` changes. GitHub Pages still serves `catalog.json` at the old `aryarashid.github.io/cloudless/` address for app versions before 2.7.4, and redirects the old pages to the new domain.

## Attribution and license

MIT License. Built on a distilled open-source [pingdotgg/t3code](https://github.com/pingdotgg/t3code) foundation (original license preserved in [LICENSE.t3code](LICENSE.t3code)).

Models keep their publishers' licenses. Most are Apache 2.0 or MIT. The two Stability picture models (SD-Turbo and SDXL-Turbo) come under the Stability AI Community License, which has a revenue limit for commercial use. Pocket Studio on Android (SDXS-512 DreamShaper) is under the CreativeML OpenRAIL++-M license. The newer desktop picture models and their parts are Apache 2.0. [THIRD_PARTY_NOTICES.md](https://github.com/aryarashid/cloudless/blob/v2.8.1/THIRD_PARTY_NOTICES.md) lists every model and engine with its license, and the app shows each model's license in Settings.

Powered by Stability AI.
