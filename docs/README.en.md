<h1 align="center">Rosō</h1>
<p align="center">A local-first personal meeting management monorepo (`apps/web` + `apps/macos`) for real-time transcription, on-demand translation, and an AI-structured timeline workspace.</p>
<p align="center"><a href="../README.md">简体中文</a></p>

## What it does

`roso` is a local-first personal meeting management system organized as a decoupled monorepo with **`apps/macos` (native macOS audio capture helper)** and **`apps/web` (local Node/SQLite daemon, Vite/React web UI, and `roso` CLI)**:

- **Non-invasive capture**: Does not hook into internal APIs of meeting apps; `apps/macos` captures dual-track system audio and microphone via macOS native APIs.
- **Directory ownership**: Stores raw meeting audio (`audio/`) and Markdown artifacts (`context.md`, `transcript.md`, `workspace.md`, `notes.md`) directly inside a user-chosen folder, outputting standard `.md` in v1.
- **Model-agnostic & plugin substrate**: Decouples speech-to-text and LLM capabilities behind `SttProvider` and `LlmProvider`, and exposes a lifecycle data pipeline (`pre` / `live` / `post`) with declarative UI result surfaces so plugins (such as post-meeting PPTX generation) can plug in seamlessly.

> The repository is currently at the **System1 monorepo skeleton and architecture stage**: `apps/web` (daemon, Workspace Vault, Markdown serializer, MVVM ViewModels, `@nocoo/basalt` web shell), `apps/macos` (independent Go module with loopback `/health` bridge tests), and the 12-slot quality gates are in place; dual-track `ScreenCaptureKit` capture and the self-bootstrapping replay evaluation suite follow the `docs/` roadmap.

## Features

- **Implemented skeleton**:
  - `apps/web`: Local `WorkspaceVault` directory initializer and `.roso/index.sqlite` (SQLite FTS5) index, `WorkspaceDocument` to `workspace.md` serializer, `SttProvider` / `LlmProvider` abstractions with mock providers, MVVM `@nocoo/basalt` web shell, and `roso` CLI.
  - `apps/macos`: Independent Go `1.27` module providing a loopback `/health` bridge with browser `Origin` validation and unit tests.
- **Planned capabilities (see architecture docs)**:
  - `apps/macos` native MyGo + Swift `ScreenCaptureKit` dual-track PCM streaming (`mic` + `remote`).
  - Real-time dual-track transcription, opt-in translation (disabled by default), periodic AI tool calls over the timeline workspace, in-meeting Copilot Q&A, and highlight bookmarks.
  - Self-bootstrapping synthetic meeting audio generation and end-to-end replay evaluation.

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

Requires **Node.js >= 26**, **pnpm 12+**, and **Go 1.27+**. Copy `.env.example` as needed for local environment variables (never commit real API keys):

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
- **macOS Helper (`apps/macos`)**: Go 1.27 (planned MyGo bridge to Swift `ScreenCaptureKit` & `CoreAudio`)
- **Quality & CI**: pnpm workspace, Biome, Node native test runner with `v8` coverage, Playwright, System1 `base-ci` 12 slots

## Documentation

- [System Architecture & Domain Design](01-architecture.md)
- [Audio Capture, Real-Time Transcription & AI Workspace Pipeline](02-audio-and-ai-pipeline.md)
- [Quality Gates, base-ci Slots & Self-Evaluation](03-quality-and-self-eval.md)
- [Plugin Substrate, Lifecycle Data Flow & Result Protocol](04-plugin-system.md)
- [简体中文文档](../README.md)
- [AGENTS.md](../AGENTS.md) · [apps/macos/AGENTS.md](../apps/macos/AGENTS.md) · [Retrospective.md](../Retrospective.md)

## License

Licensed under the [MIT License](../LICENSE).
