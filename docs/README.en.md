<h1 align="center">Rosō</h1>
<p align="center">A local-first personal meeting intelligence substrate (`apps/web` + `apps/macos`) for real-time transcription, on-demand translation, an AI-structured timeline workspace, and multi-language cross-meeting plugins.</p>
<p align="center"><a href="../README.md">简体中文</a></p>

## What it does

`roso` is a local-first personal meeting intelligence substrate organized as a decoupled monorepo with **`apps/macos` (native dual-track macOS audio helper)** and **`apps/web` (resident Node/SQLite daemon, Vite/React web UI, and `roso` CLI)**:

- **Non-invasive resident capture**: Captures global system audio and microphone tracks via `apps/macos` (with automatic microphone hot-swap) without hooking into meeting apps; the daemon hosts recording so closing the browser tab never drops an active session.
- **SQLite storage + user folder artifacts**: Settings and credentials are configured in the Web UI and persisted in `~/.roso/app.sqlite` (`.env` serves only as initial seed defaults), while structured meeting state and FTS5 indexes live in workspace SQLite alongside raw `audio/`, `.md` files, and plugin `artifacts/` in the user's chosen directory.
- **Read-first UI + selection notes for AI revision**: Users focus on reading during and after meetings; selecting any text span or block to leave a short note instructs the AI assistant to revise timeline blocks, diagrams, or wireframes without concurrent edit conflicts.
- **Model-agnostic & multi-language cross-meeting plugins**: Decouples providers behind `SttProvider` / `LlmProvider` (defaulting to Azure AI Foundry `MAI-Transcribe-2.5` and local Magpie `group/workflow`), and supports both Node ESM and language-agnostic `stdio` JSON-RPC plugins across single meetings or multi-meeting selections (e.g., generating PPTX decks with in-app slide previews).

> The repository is currently at the **System1 monorepo skeleton and finalized architecture stage**: `apps/web`, `apps/macos`, and the 12-slot quality gates are active; the real-time pipeline, multi-language plugin host, and self-bootstrapping replay evaluation suite follow `docs/01`–`04`.

## Features

- **Implemented skeleton**:
  - `apps/web`: Local `WorkspaceVault` initializer with SQLite FTS5 indexing, `WorkspaceDocument` to `workspace.md` serializer, `SttProvider` / `LlmProvider` abstractions and mocks, MVVM `@nocoo/basalt` web shell, and `roso` CLI.
  - `apps/macos`: Independent Go `1.27` module providing a loopback `/health` bridge with browser `Origin` validation and unit tests.
- **Planned capabilities (see architecture docs `01`–`04`)**:
  - `apps/macos` native MyGo + Swift `ScreenCaptureKit` & `CoreAudio` dual-track PCM streaming with automatic input hot-swap.
  - Web Settings UI, Azure AI Foundry `MAI-Transcribe-2.5` streaming transcription, opt-in translation (off by default), periodic Magpie `group/workflow` tool calls over the timeline workspace, and selection-note AI revisions.
  - Single-meeting and cross-meeting plugin host (Node ESM + `stdio` JSON-RPC) and self-bootstrapping audio replay evaluations.

## Usage

```sh
# 1. Install dependencies and enable local Git hooks
pnpm install --frozen-lockfile
pnpm run hooks:install

# 2. Start the daemon, Vite web UI, and macOS helper (separate terminals)
pnpm run daemon
pnpm run dev
pnpm run macos:dev

# 3. Query daemon health via CLI
pnpm run roso -- live
```

## Development

Requires **Node.js >= 26**, **pnpm 12+**, and **Go 1.27+**. Initial seed defaults live in `.env.example` (runtime configuration is managed in the Web Settings UI; never commit real API keys):

```sh
pnpm run check        # Biome lint/format (0 warnings) + TypeScript check
pnpm run build        # Build apps/web Vite production bundle into apps/web/dist/
pnpm run macos:build  # Compile the independent apps/macos Go helper
```

## Tests

Testing boundaries and quality gates are defined in [AGENTS.md](../AGENTS.md) and [03-quality-and-self-eval.md](03-quality-and-self-eval.md):

```sh
pnpm run test:unit         # L1 Web unit tests with coverage enforcement
pnpm run macos:test        # L1 macOS Go unit tests
pnpm run test:integration  # L3 integration tests (real daemon + temp SQLite vault + CLI)
pnpm run test:e2e          # L4 Desktop Chromium smoke suite (run pnpm run build first)
```

## Stack

- **Web & Daemon (`apps/web`)**: TypeScript 7, Vite 8, React 19, `@nocoo/basalt`, Node.js 26 built-in `node:sqlite` (FTS5), `zod`, `ws`
- **Default AI Integrations**: Azure AI Foundry zero-secret dual-engine STT (`MAI-Transcribe-2-Streaming` live WS + `MAI-Transcribe-2.5` fast calibration/diarization via Entra ID / `az`), Magpie `group/workflow` (LLM)
- **macOS Helper (`apps/macos`)**: Go 1.27 (planned MyGo bridge to Swift `ScreenCaptureKit` & `CoreAudio`)
- **Quality & CI**: pnpm workspace, Biome, Node native test runner with `v8` coverage, Playwright, System1 `base-ci` 12 slots

## Documentation

- [01 · System Architecture & Domain Design](01-architecture.md)
- [02 · Audio Capture, MAI Real-Time Transcription & AI Workspace Pipeline](02-audio-and-ai-pipeline.md)
- [03 · Quality Gates, base-ci Slots & Self-Evaluation](03-quality-and-self-eval.md)
- [04 · Plugin Substrate, Multi-Language Runtime & Cross-Meeting Protocol](04-plugin-system.md)
- [简体中文文档](../README.md)
- [AGENTS.md](../AGENTS.md) · [apps/macos/AGENTS.md](../apps/macos/AGENTS.md) · [Retrospective.md](../Retrospective.md)

## License

Licensed under the [MIT License](../LICENSE).
