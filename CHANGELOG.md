# Changelog

All notable changes to Rosō are documented in this file.

## [0.5.2] - 2027-01-02

### Changed

- **Basalt 3.10.5 & Mobile Safari Alignment**: Upgraded `@nocoo/basalt` to `^3.10.5`, adopted responsive `<AppShell>` with `hidden md:flex` desktop sidebar, persistent landscape-scrollable `<SidebarDrawer>`, `<AppHeader titleAs="span">` + `AppHeaderMenuButton`, direct `<ContentIsland>`, light/dark `theme-color` (`#f2f2f2`/`#131313`), L0 `html` background, `dvh` viewport sizing, `<SheetBody>` in the Upcoming week inspector, single-`<h1>` Markdown heading demotion, explicit `grid-cols-1` + responsive mobile grids, and removed 119 redundant `shrink-0 whitespace-nowrap` classes and 6 private Basalt CSS overrides (`2b7888b`, `e0e6c41`).
- **Dependency Maintenance**: Updated `vite` (`8.4.6`), `@vitejs/plugin-react` (`6.4.0`), `@cloudflare/vite-plugin` (`2.2.3`), `cf` (`1.4.0`), and overrode transitive `ws` to `8.23.4` (`0b89a8a`, `8956649`, `e1af029`, `47983e8`, `24218e8`, `e244190`).

### Fixed

- **Live Transcript Scroll-Lock Race (`L4: E2E`)**: Replaced wall-clock `'auto-follow'` / `'workspace'` / `'transcript'` scroll locks in `LiveView` with exact post-assignment `scrollTop` echo filtering and immediate user-detach tracking in `VirtualTranscriptList`, resolving the intermittent `nle-timeline.spec.ts:296` `回到最新` timeout under load (`2b7888b`).

## [0.5.1] - 2026-12-29

### Added

- **Dual-Bus Multi-FSM Live Recording Architecture (Schema v14)**: Replaced legacy `trackCapture`, `liveBatchCommitter`, and `legacyCoordinatorBridge` with explicit `RealtimeBus` / `PipelineBus` event topology, `SessionLifecycleFSM`, `TimelineStore`, `PipelineSupervisor` 5-domain recovery, modular realtime/pipeline FSMs, read-only `TelemetryAndWsGateway`, 17-module topology guard, and 45-minute synthetic replay budget gate (`Eval-L6`) (`4cd5faf`, `f81a525`, `c76f175`, `3d75cbe`, `ac2fb23`).
- **Buffer-to-Batch Timeline & Gemini Decision 2 Paralinguistics**: Introduced open-WAV pread windows, async M-to-N batch calibration with literal cleanup, Gemini Decision 2 multimodal tone/emotion/conflict/hesitation/urgency analysis (replacing local Audio-Jev), seamless live transcript staging shelf, and unified turn calibration/translation status indicator (`7c1eb67`, `a1084c4`, `70e6776`, `b447e90`, `3695fe5`, `c405e57`, `47d7c6a`).
- **Review Pulse Overview & Productivity UX**: Added Review Overview subway speaker-timeline tab, 3-node physical API call timeline in the unified sidebar monitor, expanded 2-column debug popover, full-width Actions view with per-meeting Complete All / Dismiss All / Restore controls, 4-column People directory, and Review Copilot cross-asset sync (`ef214b7`, `de097ce`, `7bac079`, `319dc1e`, `c427a67`, `5797bcb`).

### Changed

- **Cloud Sync `/api/live` (`system1-live`)**: Probe required D1 (`SELECT 1 AS ok`) with a 2,000 ms deadline, validate `DB` and `BUCKET` binding presence (`503` `status: "down"` + `console.error` on failure), add `X-Robots-Tag: noindex`, `X-Content-Type-Options: nosniff`, and `checks: { db, bucket }`, and expand unit tests (`0ee36ca`).
- **Basalt 3.10 Design System Alignment**: Upgraded `@nocoo/basalt` to `^3.10.0`, stripped private frosted-glass CSS overrides, normalized spacing/cards/radii, and migrated bare HTML controls to Basalt primitives (`9156c76`, `782bc03`, `9a45497`, `437969a`, `7807c62`, `f9b4f01`).

### Fixed

- **Live Recording Resilience, Sync v3, & UI Hygiene**: Hardened egress authorization, multi-fence prefix watermarks, physical audio slice binding, mode-switch/pause/stop seal retry convergence, Sync v3 order-only `pubseq` drift healing, adaptive ambient silence gating, `±12h` Up Next filtering, single-character CJK avatars, viewport-bounded series dropdowns, and translation model chip precedence (`9b85566`, `17d7c1`, `5715a0d`, `445426d`, `6817daf`, `ac2fb23`, `e5991ed`).

## [0.5.0] - 2026-12-23

### Added

- **Unified Soft-Cut Planner & Lag-Aware Tail Sealing**: Replaced fragmented chunk-end splitting with unsealed active-tail growth, MAI streaming latency compensation, ATD `turn_end` signal ingestion, and a unified `planContinuousTrackCuts` soft-cut engine shared across live streaming and offline replay (continuous diarization attribution, 2.5s silent-tail recovery, mid-sentence micro-island suppression, bounded ±1.5s speaker-transition snapping, multi-signal semantic segmentation, and honest overlap preservation) (`6978e6b`, `13ce402`, `b7296fa`).
- **Unified Local Launchers (`start` & `dev:all`)**: Added single-command launchers coordinating static/HMR Web UI, Daemon/MCP, and macOS Helper reuse with Magpie/Kiwy gateway probes (`bc5262a`).
- **Expandable Live Attendees Tray**: Added click-to-expand leftward attendee avatars with auto-collapse and hover identity cards in the live header (`afaddf9`, `e5ba8df`).

### Fixed

- **Sync v3 Projection & Dual-Track Ordering**: Persisted resolved `speakerOverride` values on `cut.ai`/`cut.user` edits, guarded cloud uploads with `normalizeIncomingBundleToV3`, and re-assigned cross-track barrier `block.seq` values in publication order without bypassing diarization readiness (`5628957`, `13ce402`).
- **LLM Tool Loop, Dirty Progress Tracking, & Translation Invalidation**: Hardened `MagpieLlmProvider.generateWithTools` (strict assistant message allowlist, pre-execution JSON argument validation, 45s timeout, transient retry, `LlmToolLoopError` exhaustion telemetry, and `'failed'` annotation status), tracked localized historical edits via `dirtyTurnIds` with prefix-preserving rewinds instead of full-meeting cursor resets, calibrated consolidation thresholds, and cleared stale translations on user text edits (`eb67753`, `13ce402`, `b7296fa`).
- **UI Polish & Telemetry Alert Hygiene**: Fixed monitor popover tab overlap, embedded inline title actions at full width, boosted dark-mode input selection contrast, and prevented expired or batch LLM alerts from staining the global sidebar console (`5f76cb5`, `c42d4a0`, `c41d444`, `024b864`, `998fd28`).

### Changed

- Renamed root package manifest to `roso` (`750bcfa`).

## [0.4.1] - 2026-12-22

### Fixed

- Hoist `budgetExpired` across the `runFirstCloseTimelineRepair` window loop so early timer expiry or remaining-budget cutoffs always discard staged repair upserts (`de7616e`).
- Wait for initial 2,000-row virtual viewport settlement before measuring mid-list scroll drift in `nle-timeline.spec.ts` (`7ee2e74`).

## [0.4.0] - 2026-12-22

### Added

- **Non-Destructive NLE Timeline Engine & Schema v12 (`Sync v3`)**: Refactored live recording, post-meeting review, and multi-Mac sync onto an immutable RAW capture block + multi-lane edit model (`meeting_media_blocks`, `meeting_timeline_lanes`: `asset`, `align`, `diar`, `cut.auto`, `cut.ai`, `cut.user`, `text.user`, `take.asr`, `take.external`) with deterministic `composeTimeline()` projection, strict internal-diagnostic isolation from the UI, and automatic Schema v11 -> v12 / Sync v2 -> v3 migration (`28aada7`, `16f52e4`, `661c0eb`, `9d83dfe`, `00b96ed`, `5e54576`, `e55b3b2`, `35bca2f`).
- **Sample-Indexed Kiwy ECAPA-TDNN Diarization & Overlap Revocation**: Consumed Kiwy's sample-indexed activity/assignment batches (`WS /v1/audio/diarization/realtime`) with epoch-qualified runs, overlap revocation on same-voice conflict, track-scoped speaker overrides, and explicit `Tail` live caption WebSocket events for zero-flicker streaming (`c23a2df`, `f5eb868`, `7855d50`, `94f806c`, `d5fda46`, `478c293`, `01fd5d8`, `0e761d6`).
- **Targeted Low-Confidence Timeline Repair & Localized Re-ASR (`take.asr`)**: Added post-meeting targeted repair for low-confidence windows (audio-verified Kiwy diarization + forced alignment + strict `choose_transcript_edit` candidate menu) and previewable/confirmable localized re-ASR takes (`POST /api/meetings/:id/turns/:turnId/retranscribe/{preview,apply}`) with optimistic revision locking (`409 STALE_REVISION`), citation fences (`409 FENCED_TURN_PROTECTED`), and Take 0 preservation (`dda678a`, `43e7f08`, `df4be3c`, `b92a486`, `7113920`).
- **Stateless Substrate, Multi-ASR Review, & Deep Reports**: Added Schema v11 document CAS + Sync v2, stateless WAV transcription compute endpoints, REST/MCP/CLI parity, and Review Multi-ASR & Deep Reports UI (`a35ef4c`, `fd14d8c`, `3d41ee7`, `21b566f`).
- **Interactive Meeting Whiteboard Plugin**: Added semantic whiteboard graph generation, lazy Mico-style 120Hz pan/zoom/minimap canvas viewer, transcript jump-back, elapsed timer, and retry flow (`4e70a6f`, `b8b8b63`, `d386306`, `0fd4bf0`, `71dea9d`, `fa42d2b`, `d02d4c4`, `df09b37`, `5b3b337`, `5fe9a16`, `dfe7f42`).
- **Standalone Offline MVVM Mode & Unified Sidebar Performance Console**: Added offline stress-testable MVVM session architecture (`/?offline=1&stress=2000`), virtualized transcript windowing, optimistic UI controls, and a Basalt-styled live performance & telemetry console in the sidebar (`a3bbe46`, `16111ce`, `07f1136`, `1a1cbd7`).

### Performance

- Cut live Chrome CPU usage, SQLite/WAV capture I/O, timer churn, and speaker-rail repaints across Live, Calendar, and Whiteboard views (`44c726b`, `88434f3`, `36dcb5e`, `69a0aba`, `0f433eb`, `dfe7f42`).

### Fixed

- Hardened Cloudflare Sync D1 sequence allocation atomicity and blob deduplication (`368c78d`), MVVM queue/cache ordering (`1523200`, `cbbd06c`, `330a3ab`), L1 coverage and L4 E2E races (`2736880`), and speaker badge padding (`e7b475a`).
- Pruned dead code and deduplicated shared server helpers (`87ea6c7`), and updated `cf` (`1.2.0`), `vite` (`8.4.4`), `@cloudflare/vite-plugin` (`2.2.0`), `@playwright/test` (`1.66.1`), and `@types/node` (`26.6.12`).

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
