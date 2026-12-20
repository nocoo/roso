# Changelog

All notable changes to Rosō are documented in this file.

## [0.3.4] - 2026-12-20

### Changed

- Upgrade `@nocoo/basalt` from `3.6.3` to `3.7.0`, add `<SidebarToggle mode="dismiss" />` inside `SidebarDrawer`, and adopt structured `SidebarItem` with `badge`.

## [0.3.3] - 2026-12-19

### Fixed

- Raise `bun test` timeout to 60s in `apps/web/scripts/run-tests.ts` to match `node:test` and avoid headless Chromium render timeouts in `transcript-export` tests (`ad5d006`).

## [0.3.2] - 2026-12-19

### Changed

- Migrate monorepo toolchain, Git hooks, and CI from pnpm/Biome to Bun 1.5 (`bun.lock`, `bunfig.toml`, `bun check`/`lint`/`fmt`/`test`).
- Bump `nocoo/base-ci` to `v2026.29` (`38ddab065c72`).

### Fixed

- Sync updated meeting `mode` on `meeting_status` WebSocket events and move the pointer before hovering the expanded speaker chip in the people-directory E2E test.

## [0.3.1] - 2026-12-18

### Changed

- Bump `nocoo/base-ci` to `v2026.27` (`a8a318475855`) and pin Node.js `26.15.1` (CVE-2026-143945).

## [0.3.0] - 2026-12-17

### Added

- **Standalone Cross-Meeting Vault AI (`/vault-ai`)**: Dedicated multi-session cross-meeting AI analyst page with 4 modes (`Q&A` / `Compare` / `Actions` / `Timeline`), scope filters (date range, scene, series, tags, selected meetings), 5 agentic retrieval tools, persistent conversation threads (`vault_ai_threads` / `vault_ai_messages`), citation jumps, and multi-Mac Cloud Sync (`0003_vault_ai_threads.sql`).
- **Usage & Resource Statistics (`/stats`)**: Per-meeting and workspace-wide telemetry tracking API requests, token/cache counts, audio minutes, latency P95, disk footprint, and daily trends (`usage_events`).
- **AI Farewell Auto-End**: Detects meeting wrap-up/farewell turns combined with silence gating and opens a 20-second countdown confirmation dialog to stop and summarize automatically.
- **Document Export & PDF Report Plugins**: Upgraded transcript export to configurable Document Export (Markdown, standalone HTML, and headless Chromium PDF with stacked transcript layout, optional AI summary/translation, and selectable modules) plus standalone PDF report generation.
- **WebRTC AEC3 & Kiwy Audio Intelligence**: Integrated native Rust WebRTC AEC3 (`apps/macos/aec`) with cross-track echo guard for speakerphone `dual` mode, migrated local diarization / Fish ATD acoustic turn detection / Audio-Jev paralinguistics to Kiwy (`:37070/v1`), and added browser history routing with breadcrumbs.

### Performance

- **SQLite v7 Trigram FTS5 & Partial Indexes**: Upgraded `meetings_fts` and added `vault_ai_fts` with `tokenize='trigram'` and `rowid`-keyed updates for sub-millisecond CJK and case-insensitive English substring search across thousands of meetings; replaced full `sync_entities` dirty index with partial `idx_sync_entities_dirty_pending`.
- **Eliminated N+1 & Full-Table Scans**: Added batch indexed Vault helpers (`getMeetingDocumentsByIds`, `searchTranscriptTurns`) for Vault AI tools and scoped `getWorkspaceUsageStats()` turn/annotation aggregation strictly to matched meetings.
- **Cloudflare D1 Active-Row & Covering Indexes (`0004_sync_indexes.sql`)**: Added partial `WHERE deleted_at IS NULL` indexes on `meetings`, `tags`, `meeting_series`, `vault_ai_threads`, and covering `idx_blobs_user_meeting_r2` on `blobs`.

### Fixed

- Stabilized live segmentation by deferring ATD/speaker cuts until STT text alignment, deduplicating overlapping words, and coalescing short-gap mid-sentence shards.
- Refined UI layout across medium viewports, Meetings Library compactness, stats per-meeting table scrolling, dark-mode accent contrast, flush live panel scrollports, and Vault AI composer alignment.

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
