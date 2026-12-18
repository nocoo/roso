<p align="center">
  <img src="../assets/brand/icon-rounded.png" alt="Rosō" width="128" height="128" />
</p>
<h1 align="center">Rosō</h1>
<p align="center">Turn meeting dread into looking forward to the next one — a local-first personal meeting intelligence substrate (<code>apps/web</code> + <code>apps/macos</code>).</p>
<p align="center"><a href="../README.md">简体中文</a></p>

## Why Rosō

Many people dread meetings: scrambling to prepare beforehand, staying tense for fear of missing a detail, and facing tedious note-taking cleanup afterward. Rosō exists to flip that feeling—**so you can actually look forward to your next meeting**:

- **Arrive Prepared**: Multi-day calendar scheduling, series context, and structured attendee backgrounds are ready before you join.
- **Stay Present**: Non-invasive dual-track capture, real-time diarization, and an AI single-writer timeline work quietly in the background so you can focus on the conversation instead of frantically taking notes.
- **Freedom to Drift**: Lose focus, check a message, or step away without anxiety—the timeline density rail, live transcript, and Rosō AI catch you back up in one click.
- **Zero Post-Meeting Chore**: End recording to get refined structured notes, extracted action items, and ready-to-share documents or slide decks without manual cleanup.

## What it does

`roso` is a local-first personal meeting intelligence substrate organized as a decoupled monorepo with **`apps/macos` (native dual-track macOS audio helper)** and **`apps/web` (resident Node/SQLite daemon, `@nocoo/basalt`/React web UI, and `roso` CLI)**:

- **Non-invasive resident capture**: Captures global system audio and microphone tracks via `apps/macos` (with automatic default-input hot-swap and `16 kHz` resampling) without hooking into meeting apps; the daemon hosts recording so closing the browser tab never drops an active session.
- **Dual-SQLite storage + user folder artifacts**: Settings and credentials are configured in the Web UI and persisted in `~/.roso/app.sqlite` (`0600` mode; `.env` serves only as initial seed defaults), while structured meeting state and FTS5 indexes live in `<Workspace>/.roso/roso.sqlite` alongside raw `audio/mic.wav`, `audio/remote.wav`, `.md` files, and plugin `artifacts/` in the user's chosen directory.
- **Read-first UI + selection notes for AI revision**: Users focus on reading during and after meetings; selecting any text span or clicking a block's note action submits a high-priority annotation that jumps the queue so the AI assistant revises timeline blocks, diagrams, wireframes, or glossary terms via tool calls.
- **Dual-engine STT, Kiwy local audio intelligence & cross-meeting plugins**: Supports Gemini Transcribe and Larky Gateway-routed Azure `MAI-Transcribe-2-Streaming` + `MAI-Transcribe-2.5` with local Magpie `group/workflow`; optional offline batch STT, real-time Nemotron diarization, and Audio-Jev paralinguistics route through the local **Kiwy** loopback gateway (`http://127.0.0.1:37070/v1`) via logical aliases so Rosō owns zero Python ML sidecars or model weights; supports Node ESM and `stdio` JSON-RPC 2.0 plugins.

## Features

- **Pre-meeting & Meeting Library (`MeetingsView`)**: Cross-meeting FTS5 full-text search, Work/Life scene filtering, linked follow-up chains (`parentMeetingId`), dual-track vs. mic-only mode selection, and multi-meeting batch plugin execution.
- **Live Meeting Workspace (`LiveView`)**: Crash-safe dual-track `IncrementalWavWriter`, live transcript with glossary highlighting, opt-in multi-language translation (off by default), KV-cache-friendly single-writer AI timeline evolution, priority selection-note revisions, and read-only Rosō AI Q&A.
- **Post-Meeting Review & Plugins (`ReviewView`)**: HTTP `Range`-enabled dual-track audio playback with chapter seeking, `MAI-Transcribe-2.5` remote speaker calibration, post-meeting `notes.md` refinement, in-app Python `pptx-deck` slide preview & download, and Node `weekly-report` follow-up email generation.
- **Visual Settings & Self-Bootstrapping Evals (`SettingsView` & `scripts/`)**: Web settings persisted in `app.sqlite` with live connection probes, deterministic offline pipeline checks (`Eval L1–L5`), and end-to-end dual-track meeting audio replay verification.

## Usage

```sh
# 1. Install dependencies and enable local Git hooks
pnpm install --frozen-lockfile
pnpm run hooks:install

# 2. Start the daemon, Vite web UI, and macOS audio bridge (separate terminals)
pnpm run daemon
pnpm run dev
pnpm run macos:dev

# 3. Query daemon health and meetings via CLI
pnpm run roso -- live
pnpm run roso -- meetings list
```

## Development

Requires **Node.js >= 26**, **pnpm 12+**, and **Go 1.27+** (plus Swift 6 / macOS 15+ for native `ScreenCaptureKit` capture). Initial seed defaults live in `.env.example` (runtime configuration is managed in the Web Settings UI; Larky MAI credentials auto-load from `~/.config/larky/keys/roso.env`; never commit real credentials or gateway hostnames):

```sh
pnpm run check        # Biome lint/format (0 warnings) + TypeScript 7 check
pnpm run build        # Build apps/web Vite production bundle into apps/web/dist/
pnpm run macos:build  # Compile the independent apps/macos Go audio bridge
```

## Tests

Testing boundaries, self-eval checks, and quality gates are defined in [AGENTS.md](../AGENTS.md) and [03-quality-and-self-eval.md](03-quality-and-self-eval.md):

```sh
pnpm run test:unit                     # L1 Web unit tests (>= 90% lines/functions, >= 85% branches)
pnpm run macos:test                    # L1 macOS Go unit tests
pnpm run test:integration              # L3 integration tests (real daemon + dual SQLite + plugins + CLI)
pnpm run test:e2e                      # L4 Desktop Chromium full-lifecycle suite (run pnpm run build first)
pnpm run eval:pipeline                 # Offline deterministic pipeline self-evaluation (Eval L1-L5)
pnpm run verify:replay -- --mock       # End-to-end dual-track audio replay (--confirm-provider-usage for live)
```

## Stack

- **Web & Daemon (`apps/web`)**: TypeScript 7, Vite 8, React 19, `@nocoo/basalt`, Tailwind CSS v4, Node.js 26 built-in `node:sqlite` (FTS5), `zod`, `ws`
- **Default AI Integrations**: Gemini Transcribe / Larky Gateway MAI dual-engine STT (`MAI-Transcribe-2-Streaming` live WS + `MAI-Transcribe-2.5` fast calibration/diarization), Magpie `group/workflow` (LLM), and optional local **Kiwy** loopback gateway (`stt/default`, `diarization/default`, `audio-decision/default`)
- **macOS Audio Helper (`apps/macos`)**: Go 1.27 (stdlib RFC 6455 WebSocket bridge & resampler) + Swift 6 `ScreenCaptureKit` & `CoreAudio`
- **Plugins & Quality**: Zero-dependency Python 3 OOXML `.pptx` plugin, Node ESM digest plugin, Biome, Playwright, System1 `base-ci` 12 slots

## Documentation

- [01 · System Architecture & Domain Design](01-architecture.md)
- [02 · Audio Capture, MAI Real-Time Transcription & AI Workspace Pipeline](02-audio-and-ai-pipeline.md)
- [03 · Quality Gates, base-ci Slots & Self-Evaluation](03-quality-and-self-eval.md)
- [04 · Plugin Substrate, Multi-Language Runtime & Cross-Meeting Protocol](04-plugin-system.md)
- [05 · Open Meeting Platform, MCP Protocol & Lifecycle Design](05-open-platform-and-mcp.md)
- [简体中文文档](../README.md)
- [AGENTS.md](../AGENTS.md) · [apps/macos/AGENTS.md](../apps/macos/AGENTS.md) · [Retrospective.md](../Retrospective.md)

## License

Licensed under the [MIT License](../LICENSE).
