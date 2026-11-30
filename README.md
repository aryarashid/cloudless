# Cloudless

**Private, dead-simple local AI that just works on your computer.**

Cloudless is a downloadable desktop chatbot built on a distilled open-source [T3 Code](https://github.com/pingdotgg/t3code) foundation. There are no API keys, accounts, terminal commands, or model format decisions to make:

- **Automatic hardware tuning** — detects your Mac or PC's chip, memory, GPU acceleration, and available disk space on launch.
- **Zero-touch background setup** — selects a balanced trio of open-source models (**Fast**, **Balanced**, **Smart**), prepares the **Fast** model first so you can start chatting right away, and downloads the rest quietly in the background.
- **100% private & on-device** — runs locally through a bundled `llama-server` engine with Metal GPU acceleration on Apple Silicon. Conversations stay on your machine in `~/.cloudless`.
- **Optional Local API** — toggle an OpenAI-compatible local endpoint (`/v1/models`, `/v1/chat/completions`) in **Settings → This Computer** when you want other apps to use your local models.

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

## Architecture

- `packages/shared` — Shared TypeScript types, API/SSE contracts, and formatting helpers.
- `apps/server` — Local Node HTTP/SSE server, hardware profiler, curated GGUF catalog & recommender, resumable downloader, managed `llama-server` runtime, setup orchestrator, and local SQLite/JSON persistence.
- `apps/web` — React 19, Vite, Tailwind CSS v4, and `@base-ui/react` chatbot interface (light and dark themes, first-run setup flow, model selector, streaming Markdown with syntax highlighting and collapsible reasoning blocks, settings modal).
- `apps/desktop` — Electron desktop wrapper with frameless macOS `hiddenInset` titlebar, native menus, theme-matched window chrome, bundled `@cloudless/server`, bundled Apple Silicon `llama-server`, and `electron-builder` packaging.

## License

MIT — built on open-source [pingdotgg/t3code](https://github.com/pingdotgg/t3code) (original license preserved in [LICENSE.t3code](LICENSE.t3code)).
