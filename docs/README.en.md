<h1 align="center">Rosō</h1>
<p align="center">A local-first personal meeting management system for real-time transcription, on-demand translation, and an AI-structured timeline workspace.</p>
<p align="center"><a href="../README.md">简体中文</a></p>

## What it does

`roso` is a local-first personal meeting management system designed to run on your own machine with a three-tier architecture: a macOS audio capture helper, a local Node/SQLite daemon, and a browser-based web workspace.

- **Non-invasive capture**: Does not hook into internal APIs of meeting apps; captures dual-track system audio and microphone via macOS native APIs.
- **Directory ownership**: Stores raw meeting audio (`audio/`) and Markdown artifacts (`context.md`, `transcript.md`, `workspace.md`, `notes.md`) directly inside a user-chosen folder, outputting standard `.md` in v1.
- **Model-agnostic**: Decouples speech-to-text and LLM capabilities behind `SttProvider` and `LlmProvider` interfaces.

> The repository is currently at the **System1 project skeleton and architecture stage**: the local daemon, Workspace Vault, Markdown serializer, MVVM ViewModels, `@nocoo/basalt` web shell, and 12-slot quality gates are in place; the macOS dual-track helper and self-bootstrapping replay evaluation suite follow the `docs/` roadmap.

## Features

- **Implemented skeleton**:
  - Local `WorkspaceVault` directory initializer and `.roso/index.sqlite` (SQLite FTS5) metadata index.
  - Structured serialization from `WorkspaceDocument` to `workspace.md` (paragraphs, lists, checklists, Mermaid diagrams, and wireframe DSL blocks).
  - Model-agnostic `SttProvider` / `LlmProvider` abstractions with deterministic mock implementations.
  - MVVM web shell built with `@nocoo/basalt`, local HTTP daemon (`/api/live`, `/api/meetings`), and `roso` CLI.
- **Planned capabilities (see architecture docs)**:
  - Native macOS MyGo dual-track audio helper (`mic` + `remote` PCM streams).
  - Real-time dual-track transcription, opt-in translation (disabled by default), periodic AI tool calls over the timeline workspace, in-meeting Copilot Q&A, and highlight bookmarks.
  - Self-bootstrapping synthetic meeting audio generation and end-to-end replay evaluation.

## Usage

```sh
# 1. Install dependencies and enable local Git hooks
pnpm install --frozen-lockfile
pnpm run hooks:install

# 2. Start the local daemon (terminal 1) and Vite web UI (terminal 2)
pnpm run daemon
pnpm run dev

# 3. Query daemon health via CLI
pnpm run roso -- live
```

## Development

Requires **Node.js >= 26** and **pnpm 12+**. Copy `.env.example` as needed for local environment variables (never commit real API keys):

```sh
pnpm run check        # Biome lint/format (0 warnings) + TypeScript check
pnpm run build        # Build Vite production bundle into dist/
```

## Tests

Testing boundaries and quality gates are defined in [AGENTS.md](../AGENTS.md) and [03-quality-and-self-eval.md](03-quality-and-self-eval.md):

```sh
pnpm run test:unit         # L1 unit tests with coverage enforcement
pnpm run test:integration  # L3 integration tests (real daemon + temp SQLite vault + CLI)
pnpm run test:e2e          # L4 Desktop Chromium smoke suite (run pnpm run build first)
```

## Stack

- **Frontend (MVVM)**: React 19, Vite 8, `@nocoo/basalt`, pure TypeScript ViewModel state reducers
- **Daemon & Storage**: Node.js 26, built-in `node:sqlite` (FTS5), `zod`, `ws`, local Markdown vault
- **Quality & CI**: Biome, TypeScript, Node native test runner with `v8` coverage, Playwright, System1 `base-ci` 12 slots

## Documentation

- [System Architecture & Domain Design](01-architecture.md)
- [Audio Capture, Real-Time Transcription & AI Workspace Pipeline](02-audio-and-ai-pipeline.md)
- [Quality Gates, base-ci Slots & Self-Evaluation](03-quality-and-self-eval.md)
- [简体中文文档](../README.md)
- [AGENTS.md](../AGENTS.md) · [Retrospective.md](../Retrospective.md)

## License

Licensed under the [MIT License](../LICENSE).
