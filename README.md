# Cloudless

**Clear sky, clear mind. Private, dead-simple local AI that just works on your computer.**

Cloudless is a downloadable desktop app built on a distilled open-source [T3 Code](https://github.com/pingdotgg/t3code) foundation. There are no API keys, accounts, terminal commands, or model format decisions to make:

- **Automatic hardware tuning & smart acceleration** — detects your Mac or PC's chip, memory, GPU, and free disk space on launch. Routes automatically to **Apple MLX** on Apple Silicon when available (with transparent fallback to bundled native **Apple Metal `llama-server`** with Flash Attention), and picks **NVIDIA CUDA**, **AMD ROCm**, or **Vulkan** builds automatically on Windows and Linux.
- **Zero-touch background setup** — selects a balanced trio of open-source models (**Fast**, **Balanced**, **Smart**), prepares **Fast** first so you can start chatting in seconds (with instant non-thinking replies by default and an optional **Think** toggle), and downloads the rest quietly in the background with Pause/Resume.
- **Inline graphs & interactive visualizations** — ask for a chart, comparison, timeline, or diagram and Cloudless renders it live inside the conversation in a strictly sandboxed, theme-synced frame with Visual/Code switching, download, and fullscreen expand.
- **Seamless local image generation** — simply ask Cloudless to draw or generate an image right in chat (or click **Image**). Cloudless automatically provisions a local `stable-diffusion.cpp` engine and the best single-file checkpoint for your RAM (`sd-turbo` / `sdxl-turbo`), coordinates memory safely, and renders images inline.
- **Adaptive morphing coding workbench** — no separate "coding mode". Start chatting normally; as soon as code or visual artifacts appear (or you connect a local folder), the UI fluidly brings in a **Workbench** drawer with multi-file **Code**, live **Preview**, T3-style **Diff** (version-to-version or live `git diff`), and safe **Folder** browsing with Apply-and-Undo.
- **Smart storage & self-cleaning cache** — tracks per-model usage, respects your automatic or custom storage budget, cleans stale downloads, old logs, and orphaned images automatically, and shows a clear breakdown in **Settings → Storage**.
- **Optional Local API** — enable an OpenAI-compatible local endpoint (`/v1/models`, `/v1/chat/completions`) in **Settings → This Computer** when you want other apps to use your local models.

## Installing (macOS Apple Silicon)

Open `apps/desktop/release/Cloudless-1.0.0-mac-arm64.dmg` and drag **Cloudless** to Applications.

## Development

```bash
pnpm install
pnpm build
pnpm dev            # Run local server (4317) + web app (5173)
pnpm dev:desktop    # Launch the Electron desktop app against dev servers
```

## Verification & Packaging

```bash
pnpm typecheck
pnpm test
pnpm build
node scripts/smoke-test-e2e.mjs               # Local API & DB smoke test
node scripts/smoke-test-e2e.mjs --live-model  # Real model download + llama-server stream test
pnpm dist:mac                                 # Build installable macOS arm64 DMG
```

## License

MIT — built on open-source [pingdotgg/t3code](https://github.com/pingdotgg/t3code) (original license preserved in [LICENSE.t3code](LICENSE.t3code)).
