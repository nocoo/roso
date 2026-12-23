---
name: roso-setup
description: "Set up, run, and troubleshoot Rosō locally: daemon, Web UI, macOS audio helper, credentials, and Kiwy/Magpie services."
---

# Rosō Local Setup & Operations

Rosō stays lightweight as a pure TypeScript (`apps/web`, `apps/sync`) + Go/Swift/Rust (`apps/macos`) monorepo. It owns **zero** Python virtual environments or ML model weights—all local speech inference (batch STT, real-time diarization, audio paralinguistics) delegates to **Kiwy** (`http://127.0.0.1:37070/v1`), and LLM orchestration routes through **Magpie** (`http://127.0.0.1:3425/v1`).

## Prerequisites

- **Core**: Node.js `>= 26` (built-in `node:sqlite`), `bun >= 1.5`, Go `1.27+`
- **macOS Audio Helper (`apps/macos`)**: macOS 15+, Swift 6, Rust toolchain (only when rebuilding `apps/macos/aec` WebRTC AEC3)
- **External local gateways** (started outside Rosō):
  - **Magpie** (`http://127.0.0.1:3425/v1`): LLM orchestration (`group/workflow`) & translation (`group/coding`)
  - **Kiwy** (`http://127.0.0.1:37070/v1`, UI `https://kiwy.dev.hexly.ai`, repo `~/workspace/personal/kiwy`): optional offline batch STT, real-time speaker diarization, and per-turn Audio-Jev tone analysis

## First-Time Clone Setup

Run from `/Users/nocoo/workspace/personal/roso`:

```sh
bun install --frozen-lockfile --ignore-scripts
bun run hooks:install              # Point core.hooksPath to .githooks/
bun run macos:build:capture        # Build Rust AEC3 + Swift ScreenCaptureKit binary (once, or after aec/swift edits)
```

## Service Topology & Startup

Prefer the unified single-command launchers (both automatically reuse an already-running macOS Helper on `:47068` and probe external Magpie/Kiwy gateways):

```sh
bun run start        # Daily low-memory: single Node serves :7068 (apps/web/dist) + :37068 (Daemon/MCP) + Helper (:47068)
bun run dev:all      # Development hot-reload: Vite HMR (:7068) + node --watch (:37068) + Helper (:47068)
```

Optional flags: `--no-helper` (skip macOS audio helper), `--rebuild` (force rebuild `apps/web/dist` and cached helper binary in `start` mode).

Or start individual processes in separate terminals (plus Kiwy from `~/workspace/personal/kiwy` when using local audio intelligence):

| Service | Command | Local Endpoint | Purpose |
| --- | --- | --- | --- |
| Unified (daily) | `bun run start` | `https://roso.dev.hexly.ai` (`:7068`), `:37068`, `:47068` | Single-command daily startup (static Web UI + Daemon/MCP + Helper) |
| Unified (dev) | `bun run dev:all` | `https://roso.dev.hexly.ai` (`:7068`), `:37068`, `:47068` | Single-command hot-reload development startup |
| Daemon | `bun run daemon` | `http://127.0.0.1:37068` | Resident SQLite daemon (`~/.roso/app.sqlite` + vault), STT/LLM/Kiwy orchestration |
| Web UI | `bun run dev` | `https://roso.dev.hexly.ai` (`:7068`) | React + `@nocoo/basalt` UI (proxied via Caddy) |
| macOS Helper | `bun run macos:dev` | `http://127.0.0.1:47068` | Dual-track `mic` + `remote` 16 kHz PCM capture via `ScreenCaptureKit` / `CoreAudio` |
| Kiwy (external) | `cd ~/workspace/personal/kiwy && bun run start` | `http://127.0.0.1:37070/v1` | Unified local STT, diarization, and Audio-Jev inference |

CLI inspection:

```sh
bun run roso -- live               # Daemon health, helper reachability, Kiwy audio-intel status
bun run roso -- meetings list      # Query vault meetings
```

## Configuration & Credential Resolution

Runtime settings are edited in **Settings** (`https://roso.dev.hexly.ai`) and saved to `~/.roso/app.sqlite` (`0600`). `.env` (seeded from `.env.example`) only provides initial fallback defaults:

1. **LLM & Translation LLM**: `app.sqlite` -> `MAGPIE_BASE_URL` / `TRANSLATION_BASE_URL` -> `http://127.0.0.1:3425/v1`.
2. **Gemini Transcribe & Live Translate**: `app.sqlite` -> `GEMINI_API_KEY` / `GOOGLE_API_KEY` -> `~/.config/magpie/providers.json` (`google` provider).
3. **Larky Gateway MAI (`2-streaming` + `2.5`)**: `app.sqlite` -> `LARKY_MAI_BASE_URL` / `LARKY_API_KEY` -> `~/.config/larky/keys/roso.env` (`0600`). Never commit `lky_*` keys or gateway hostnames.
4. **Kiwy Gateway**: `app.sqlite` (`stt.kiwyBaseUrl`, default `http://127.0.0.1:37070/v1`) shared by offline batch STT, real-time diarization, and Audio-Jev.

## Smoke Verification Checklist

```sh
# 1. Verify daemon, helper, and Kiwy audio-intel wiring
curl -sf https://roso.dev.hexly.ai/api/live | jq '{status, version, helper, audioIntel}'

# 2. Probe all configured integrations through daemon API
curl -sf -X POST https://roso.dev.hexly.ai/api/settings/test -H 'Content-Type: application/json' -d '{"target":"llm"}'
curl -sf -X POST https://roso.dev.hexly.ai/api/settings/test -H 'Content-Type: application/json' -d '{"target":"audioIntel"}'

# 3. Verify macOS Screen Recording & Microphone TCC permissions on Helper
curl -sf http://127.0.0.1:47068/health | jq .
```

## Optional Multi-Mac Cloud Sync (`apps/sync`)

Cloud Sync is optional and off by default (`https://roso-sync.worker.hexly.ai`). To develop or deploy `apps/sync`:

```sh
pnpm run sync:test                  # Unit + Worker HTTP tests
pnpm run sync:build                 # Build Worker bundle
pnpm run sync:deploy                # Deploy via cf 1.0 (confirm before running)
```

## Troubleshooting

- **Helper captures silence on `remote`**: Re-grant Screen & System Audio Recording permission for the terminal/binary in macOS System Settings, then restart `pnpm run macos:dev`.
- **Audio-Intel shows offline (`:37070`)**: Start Kiwy (`cd ~/workspace/personal/kiwy && bun run dev`) and see `.agents/skills/roso-kiwy-audio/SKILL.md`.
- **E2E tests fail or hit daily data**: Always run `pnpm run build` before `pnpm run test:e2e`; never start a dev server on `:27068+` (Playwright serves `apps/web/dist/` with `ROSO_AI_MOCK=1`).
