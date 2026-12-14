# Changelog

All notable changes to Rosō are documented in this file.

## [0.2.1] - 2026-12-14

### Changed

- Updated the top-right locale toggle (and Command Palette action) to use the `Languages` icon (`strokeWidth={1.5}`) with explicit `tooltip` and `data-locale` attributes for visual consistency with Speedo.

## [0.2.0] - 2026-12-14

### Added

- **Cloudflare Cloud Sync (`apps/sync`, `roso-sync.worker.hexly.ai`)**: Optional multi-Mac sync built on Cloudflare Workers (`cf 1.0`), D1 (`roso-db`), R2 (`roso`), and Cloudflare Access (`roso-auth`) with 1-click same-tab PKCE login and rolling per-device refresh tokens.
- **Dedicated Cloud Sync View**: New `Cloud Sync` page showing real-time sync KPIs, local sync inventory (synced/pending/local breakdown and audio/artifact sizes), live Cloudflare D1 + R2 stored overview, and device/policy management (`GET /v1/sync/overview`, `GET /api/sync/overview`).
- **Source Machine Attribution**: Persists recording machine identity (`source_device_id`, `source_device_name`) across local SQLite (Schema v4), D1 `meetings`/`blobs`, and R2 metadata, preserving the original machine across updates and conflict merges.
- **Meetings Library Sync Indicators**: Displays per-meeting sync status badges (`Synced` / `Pending` / `Local`), sync status filter pills, and source device metadata in the preview pane.
- **Audio Compression & Lazy Pull**: Transcodes local WAV tracks via macOS `afconvert` (48 kbps AAC `.m4a`) before R2 upload and lazily downloads tracks on playback on other Macs (including when background auto-sync is paused).
- **Mandatory Cloud Delete Purge**: Deleting meetings or tags always propagates to cloud (no local-only opt-out) and purges the meeting's R2 bundle snapshots and audio/artifact blobs along with D1 tombstones.
- **Reliable Background Recording & Markdown Copilot**: Improved background recording continuity during live sessions and rendered Markdown cleanly in Copilot answers.

### Fixed

- Eliminated audio stutter during macOS capture (`apps/macos`) and streaming caption tail flicker in Live view.
- Allowed on-demand R2 audio playback when signed in with background auto-sync temporarily paused.
- Exposed authoritative `version` (`0.2.0`) on both daemon and sync Worker `/api/live` endpoints and sidebar chrome.

## [0.1.0] - 2026-12-13

- Initial local-first meeting intelligence monorepo (`apps/web`, `apps/macos`, `apps/audio-intel`) with dual-track capture, Gemini Transcribe / Larky MAI / Kiwy STT, Gemini 4 Live Translate, normalized SQLite v2 + FTS5 search, Basalt UI, and plugin system.
