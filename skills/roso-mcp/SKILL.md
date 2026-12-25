---
name: roso-mcp
description: "Integrate external agents with Rosō's stage-free stateless meeting substrate via Streamable HTTP MCP (/mcp), REST API, and scriptable CLI for calendar sync, multi-model secondary ASR, transcript/notes CAS updates, typed meeting docs, and deep report writebacks."
---

# Rosō MCP Server & Stateless Meeting Substrate

Rosō embeds a zero-dependency **stateless Streamable HTTP JSON-RPC 2.0 MCP Server** directly inside the local Rosō Daemon (`http://127.0.0.1:37068/mcp`) so it starts and stops automatically with the daemon—no separate launch command or subprocess needed. Full architecture contract: [docs/05-open-platform-and-mcp.md](../../docs/05-open-platform-and-mcp.md).

## Core Architecture: Stage-Free Stateless Substrate

- **Stage-free editing**: Pre-meeting, live, and post-meeting are UI presentations—not hard backend write locks. Metadata, transcripts, structured notes, and typed `meeting_docs` are editable whenever recording capture is not active (`!lifecycle.recordingActive`). Capture lifecycle (`start`/`pause`/`resume`/`end`/`discard`) remains owned exclusively by Rosō.
- **Pure-compute vs. versioned state**: Secondary transcription (`compute_transcribe` / `POST /api/meetings/:id/compute/transcribe`) is 100% stateless with zero DB or transcript writes. State mutations go through versioned sub-resources (`meta`, `transcript`, `notes`, `documents/:slug`) guarded by optimistic concurrency (`ifMatchRevision`).
- **Pure local-first substrate boundary**: Rosō intentionally does **not** couple to WorkIQ or external knowledge bases. External agents should run WorkIQ / KB research outside Rosō and write verified deep reports back as typed documents via `put_meeting_doc(kind="report", slug="workiq-deep-report", ...)`.

## Prerequisites & Host Configuration

1. Ensure the local Rosō daemon is running (`bun run daemon`, default `http://127.0.0.1:37068`; MCP is automatically live at `http://127.0.0.1:37068/mcp`).
2. Point any external MCP host (Antigravity / Claude Code / Cursor / Codex) at the loopback HTTP URL:

```json
{
	"mcpServers": {
		"roso": {
			"type": "http",
			"url": "http://127.0.0.1:37068/mcp"
		}
	}
}
```

On `initialize`, Rosō returns concise protocol `instructions` directly in the handshake and exposes this complete guide as a read-only MCP resource at `roso://guide.md`.

## Security, Privacy & Isolation Boundaries

Implemented in [apps/web/src/mcp/httpTransport.ts](../../apps/web/src/mcp/httpTransport.ts), [apps/web/src/mcp/daemonClient.ts](../../apps/web/src/mcp/daemonClient.ts), and [apps/web/src/mcp/server.ts](../../apps/web/src/mcp/server.ts):

- **Strict loopback transport**: `POST /mcp` validates both `Host` and `Origin` headers to loopback hosts only (`127.0.0.1`, `localhost`, `[::1]`) to block DNS rebinding and cross-site browser requests; payloads are capped at `4 MiB`; internal loopback calls disable HTTP `3xx` redirects (`redirect: 'manual'`).
- **Strict route allowlist**: Proxies only `/api/meetings*` (including `/by-external-key`, `/audio` descriptor, `/compute/transcribe`, `/transcript`, `/notes`, `/documents*`, `/markdown/*`, `/actions/*`), `/api/tags*`, `/api/series*`, `/api/people*`, `/api/actions*`, `/api/search`, and `/api/glossary*`. Never exposes raw `/audio/:track` binary downloads, `/api/settings*`, `/api/sync*`, `/api/providers*`, live recording controls, or `~/.roso/app.sqlite` secrets.
- **Audio compute data residency**:
  - `kiwy`: stays strictly on local loopback (`127.0.0.1:37070/v1`).
  - `mai` and `gemini`: send bounded `<= 10 MiB` WAV slices to the user's configured external cloud gateways (Larky MAI / Gemini). Check `get_meeting_audio` (`configuredEngines`) before choosing an engine.
- **No direct SQLite access**: External scripts must always go through `/mcp`, Daemon HTTP, or the `roso` CLI so per-meeting write locks, Markdown dual-writes, Trigram FTS5 indexes, and Cloud Sync dirty flags stay consistent.
- **No secrets in `metadata` or `meeting_docs`**: Both are persisted in plain text in the local vault and Cloud Sync R2 bundles—never store tokens, signed URLs, or passwords there.

## Optimistic Concurrency (CAS) & Retry Loop

All versioned write endpoints honor `ifMatchRevision`:

- **Transcript**: read `revision` from `get_transcript`, pass `ifMatchRevision` on `put_transcript` (required, with `completeSnapshot: true`) or `patch_transcript` (optional).
- **Notes**: read `notesRevision` from `get_notes`, pass `ifMatchRevision` on `put_notes` (required).
- **Typed Documents**: read `doc.revision` from `get_meeting_doc` / `list_meeting_docs`, pass `ifMatchRevision` on `put_meeting_doc` (optional for create/overwrite, recommended for updates) and `delete_meeting_doc` (required).
- **Meeting Metadata**: read `metaRevision` from `get_meeting`, pass optional `ifMatchRevision` on `update_meeting` / `upsert_meeting` / `patch_meeting_metadata`.

On version conflict or active recording capture, MCP returns `isError: true` with structured JSON:

```json
{
	"error": "CAS_MISMATCH",
	"message": "Expected transcript revision 3, current is 4",
	"status": 409,
	"currentRevision": 4
}
```

In the `roso` CLI, any HTTP `409` exits with **exit code `2`** (all other errors exit with `1`), allowing deterministic retry loops in shell scripts.

## Canonical Data Contracts

### Unified People Directory & Avatar Injection (`people` + `attendees[]`)

- Every attendee passed to `upsert_meeting` or `update_meeting` is automatically matched against the People Directory by `personId` → `email` (case-insensitive) → `name` / `aliases` (case-insensitive).
- Inject avatars via `avatar` (`https://`/`http://` URL or `data:image/*` base64 `<= 2 MiB`) or `avatarBase64` + `avatarMimeType` (`image/png`, `image/jpeg`, `image/webp`, `image/gif`). Local avatars are saved under `<Workspace>/.roso/avatars/<personId>.<ext>`.
- Split job title into `title` and org/bio/meeting context into `background` (**never** pass legacy `role`). Missing avatars automatically receive deterministic candy-colored initials (`berry`, `peach`, `honey`, `mint`, `sky`, `cobalt`, `lavender`, `orchid`, `lime`, `coral`).

### Attendance Intent (`attendance`)

- `"attending"` (default) — RSVP `accepted` / `organizer`.
- `"tentative"` — RSVP `tentativelyAccepted` / `tentative` / `none` / `notResponded`.
- `"declined"` — RSVP `declined` or canceled invites.

### Labels (Tags) + Series Taxonomy

Valid tag/series colors: `violet`, `blue`, `teal`, `rose`, `amber`, `success`, `info`, `warning`, `danger`, `slate`.

- **Labels (Tags)** = cross-cutting facets (`One-One`, `SOX`, `OPG`, `Teams`, `Scrum`, `Whiteboard`, `OMTS`, `AI Native`, `AI学习`). Call `list_tags` first or pass `tagNames` on `upsert_meeting` / `update_meeting`.
- **Series** = concise recurring meeting cadence (e.g. `"EM Weekly"` + tags `["SOX", "Teams"]`; `"Ronnie's One One"` + tag `["One-One"]`). Leave `seriesId`/`seriesName` unset for one-off meetings.

### Typed Meeting Documents (`meeting_docs`)

Replaces the retired `append_meeting_context` tool. Each document has a unique `slug` (`^[a-z0-9][a-z0-9_-]{0,63}$`), a `kind`, a monotonic `revision`, `<= 128 KiB` per document, and `<= 512 KiB` total per meeting:

- `context`: pre-meeting prep briefs, background docs (projected into `context.md` and live STT hotword extraction).
- `report`: external verified deep reports (e.g. WorkIQ cross-checked analyses), rendered in Rosō's Review view.
- `asr-diff`: multi-model secondary ASR comparison summaries (`slug: "asr-diff-latest"`).
- `note`: supplementary recap notes, executive briefs, or structured follow-up drafts.

### Schedule, `scene`, and `mode`

- UTC ISO-8601 `scheduledStartAt` / `scheduledEndAt` (single-day or multi-day supported).
- `scene`: `技术评审`, `1v1`, `周会`, `客户交流`, `医疗问诊`, `家庭讨论`, `讲座`, `学习课程`.
- `mode`: `dual` (default, mic + speaker), `mic`, `remote` (listen-only talks/webinars).

## 35 MCP Tools

| Domain | Tool | Key Arguments | Guardrails & Behavior |
| --- | --- | --- | --- |
| People | `list_people` | `query?` | Lists or searches the unified People Directory. |
| People | `upsert_person` | `name`, `personId?`, `aliases?`, `avatar?`, `avatarBase64?`, `avatarMimeType?`, `title?`, `background?`, `email?`, `color?` | Idempotent on `personId` → `email` → `name`/`alias`; stores avatars locally. |
| People | `update_person` | `personId`, `name?`, `aliases?`, `avatar?`, `avatarBase64?`, `avatarMimeType?`, `title?`, `background?`, `email?`, `color?` | Updates a directory person and propagates changes to linked meetings. |
| People | `delete_person` | `personId` | Removes a person from the directory; linked meetings retain attendee names. |
| Tags | `list_tags` | *(none)* | Lists all workspace labels/tags. |
| Tags | `create_tag` | `name`, `color?` | Idempotent on case-insensitive `name`. |
| Tags | `update_tag` | `tagId`, `name?`, `color?` | Renames or recolors an existing tag. |
| Tags | `delete_tag` | `tagId` | Deletes a tag while leaving meetings intact. |
| Series | `list_series` | *(none)* | Lists all meeting series. |
| Series | `create_series` | `name`, `color?`, `description?` | Idempotent on case-insensitive `name`. |
| Series | `update_series` | `seriesId`, `name?`, `color?`, `description?` | Updates an existing series (`409` on name collision). |
| Series | `delete_series` | `seriesId` | Deletes a series; meetings keep intact with `seriesId` cleared. |
| Series | `merge_series` | `sourceSeriesId`, `targetSeriesId` | Atomically moves meetings from source to target and deletes source. |
| Meetings | `upsert_meeting` | `externalKey`, `title?`, `scene?`, `status?` (`pre`\|`completed`), `mode?`, `scheduledStartAt?`, `scheduledEndAt?`, `attendance?`, `seriesId?`, `seriesName?`, `tagIds?`, `tagNames?`, `agenda?`, `description?`, `attendees?`, `metadata?`, `ifMatchRevision?` | Stage-free outside active recording capture (`only mode` skipped during active capture); returns `changed: false` when unchanged. |
| Meetings | `update_meeting` | `meetingId` or `externalKey`, same fields as `upsert_meeting` (`seriesId`/`scheduled*` accept `null`), `ifMatchRevision?` | Stage-free outside active capture; external keys with `/` or `:` resolve cleanly via `/by-external-key`. |
| Meetings | `patch_meeting_metadata` | `meetingId` or `externalKey`, `patch`, `ifMatchRevision?` | Top-level shallow merge (`null` deletes key); `<= 64 KiB` UTF-8. |
| Meetings | `list_upcoming_meetings` | `from?`, `to?`, `limit?` | Lists `pre` meetings sorted by `(scheduledStartAt ASC, id ASC)`. |
| Meetings | `list_meetings` | `q?`, `status?`, `seriesId?`, `tagId?`, `scheduledFrom?`, `scheduledTo?`, `createdFrom?`, `createdTo?`, `updatedSince?`, `cursor?`, `sort?`, `limit?`, `offset?` | Includes `lifecycle` (`recordingActive`, `finalizing`, `notesReady`), revisions, and stable `(updatedAt, id)` `nextCursor`. |
| Meetings | `search_meetings` | `query`, `scope?` (`all` \| `meta` \| `content`), `limit?` | SQLite Trigram FTS5 across titles, metadata, typed `meeting_docs`, notes, and transcripts. |
| Meetings | `get_meeting` | `meetingId` or `externalKey`, `include?`, `transcriptOffset?`, `transcriptLimit?` | Projected meeting detail; omits full transcript by default. |
| Audio | `get_meeting_audio` | `meetingId` or `externalKey` | Inspects playable vs computable PCM16 WAV tracks (`local_wav`\|`local_m4a`\|`remote_blob`\|`missing`), `durationMs`, `audioEtag`, `configuredEngines`. Never triggers lazy downloads. |
| Compute | `compute_transcribe` | `meetingId` or `externalKey`, `track` (`mic`\|`remote`), `engine` (`mai`\|`kiwy`\|`gemini`), `fromMs?`, `toMs?`, `hotwords?`, `language?` | **Zero DB writes.** Max 30 min window, `<= 10 MiB` WAV slices, bounded semaphore (`429 COMPUTE_BUSY` when saturated). `mai`/`gemini` use external gateways; `kiwy` stays local. |
| Transcript | `get_transcript` | `meetingId` or `externalKey`, `offset?`, `limit?`, `track?` | Returns `{ revision, totalTurns, complete, turns }`. |
| Transcript | `put_transcript` | `meetingId` or `externalKey`, `ifMatchRevision`, `completeSnapshot: true`, `allowTrackDrop?`, `turns` | Atomic full replacement with CAS (`409` if stale or `recordingActive`). Guards against accidental track drop unless `allowTrackDrop: true`. |
| Transcript | `patch_transcript` | `meetingId` or `externalKey`, `ifMatchRevision?`, `ops` (`update_turn` \| `delete_turn` \| `insert_turn` \| `replace_window`) | Targeted atomic transcript patch (`1..500` ops) with optional CAS. |
| Notes | `get_notes` | `meetingId` or `externalKey` | Returns `{ notesRevision, workspaceRevision, notes, workspaceSummary }`. |
| Notes | `put_notes` | `meetingId` or `externalKey`, `ifMatchRevision`, `overview`, `decisions`, `actions`, `risks?`, `chapters?`, `sourceTranscriptRevision?` | Atomic notes replacement with CAS; preserves historical action `done` state, updates workspace executive summary, and clears `notesStale`. |
| Docs | `list_meeting_docs` | `meetingId` or `externalKey`, `kind?` | Lists lightweight document summaries (omits body content). |
| Docs | `get_meeting_doc` | `meetingId` or `externalKey`, `slug` | Fetches full Markdown document content and current `revision`. |
| Docs | `put_meeting_doc` | `meetingId` or `externalKey`, `slug`, `kind`, `content`, `title?`, `source?`, `sortOrder?`, `sourceTranscriptRevision?`, `ifMatchRevision?` | Idempotent upsert (`<= 128 KiB`/doc, `<= 512 KiB`/meeting); updates `context.md` when `kind="context"`, indexes FTS5, and syncs per-slug. |
| Docs | `delete_meeting_doc` | `meetingId` or `externalKey`, `slug`, `ifMatchRevision` | CAS-guarded delete with sync tombstone (prevents resurrection). |
| Actions | `list_actions` | `status?` (`open`\|`done`\|`dismissed`\|`all`), `owner?`, `seriesId?`, `updatedSince?`, `limit?` | Deduplicates actions across `notes` (preferred) and `workspace`. |
| Actions | `set_action_status` | `meetingId` or `externalKey`, `actionId`, `done?`, `dismissed?` | Idempotent status update via meeting write lock (`changed: false` when unchanged). |
| Actions | `batch_set_actions_status` | `meetingId` or `externalKey`, `done?`, `dismissed?`, `actionIds?`, `onlyOpen?` | Atomic batch complete/dismiss/restore for a meeting's actions in one transaction. |
| Glossary | `update_glossary` | `action` (`get` \| `add`), `terms?` | Reads or atomically appends deduplicated terms (`<= 100`/batch) to `glossary.md`. |

## 7 Read-Only MCP Resources

All resources return `text/markdown` capped at `256 KiB` UTF-8:

- `roso://guide.md` — this usage guide
- `roso://glossary.md` — workspace canonical glossary terms
- `roso://meetings/{id}/context.md` — generated context plus `kind="context"` docs
- `roso://meetings/{id}/notes.md` — post-meeting structured notes
- `roso://meetings/{id}/workspace.md` — live structured workspace document
- `roso://meetings/{id}/transcript.md` — first 500 turns / `256 KiB`
- `roso://meetings/{id}/docs/{slug}.md` — any typed `meeting_doc` (`context`, `report`, `asr-diff`, `note`)

## Canonical Agent Workflows

### 1. Pre-Meeting Sync (Calendar & Prep Bots)

1. Call `list_people` / `upsert_person` to maintain recurring colleagues and upload avatars once.
2. Call `list_tags` and `list_series` to reuse existing taxonomy.
3. Call `upsert_meeting` per calendar occurrence with deterministic `externalKey`, UTC ISO `scheduledStartAt`/`scheduledEndAt`, `scene`, `attendance`, `seriesId`/`seriesName`, `tagNames`, structured `attendees[]`, `agenda`, and non-secret `metadata`.
4. Call `put_meeting_doc` with `kind: "context"` and a stable slug (e.g. `prep-brief`) so re-runs update cleanly without duplicating sections.
5. Optionally call `update_glossary(action="add")` to seed domain acronyms.

### 2. End-of-Day Secondary ASR, Fusion & External WorkIQ Deep Report

1. Discover today's meetings via `list_meetings(createdFrom="<today-start-utc>", status="completed")` (or `updatedSince` + `cursor`). Skip any meeting where `lifecycle.recordingActive` is `true` or `metadata.eveningRecapDone` is already set.
2. Call `get_meeting_audio` to verify `tracks[].transcribable === true` (local PCM16 WAV) and check `configuredEngines`.
3. Call `compute_transcribe` on one or more engines (`mai`, `kiwy`, `gemini`) for the desired `track` and window (`fromMs`/`toMs`, max 30 min per call). Because `compute_transcribe` is stateless, it never mutates the meeting.
4. Optionally store a concise engine comparison via `put_meeting_doc(slug="asr-diff-latest", kind="asr-diff", source="evening-agent", ...)`.
5. Run your external LLM transcript fusion + WorkIQ / external KB entity & speaker verification outside Rosō.
6. Fetch current `revision` via `get_transcript` and commit fused turns via `put_transcript(ifMatchRevision, completeSnapshot: true, turns)` or targeted fixes via `patch_transcript`. Retry on `409 CAS_MISMATCH`.
7. Fetch current `notesRevision` via `get_notes` and update structured notes via `put_notes(ifMatchRevision, ...)` if needed.
8. Write the external verified Deep Report back via `put_meeting_doc(slug="workiq-deep-report", kind="report", title="Verified Deep Report", source="workiq-agent", sourceTranscriptRevision=..., content=...)` and stamp `patch_meeting_metadata(patch={ eveningRecapDone: true })`.

## Companion Full-Parity CLI & Reference Script

Every MCP capability is available in [apps/web/src/cli/index.ts](../../apps/web/src/cli/index.ts) for deterministic shell scripting (`--json`, `--file`, `--stdin`, `--if-rev`, exit code `2` on `409 Conflict`):

```sh
# Upsert scheduled meeting & attach typed context document
bun run roso -- meetings upsert --external-key cal:101 --title "Weekly Sync" --start 2026-12-19T02:00:00Z --end 2026-12-19T03:00:00Z --series "Engineering" --tags "SOX,Teams"
bun run roso -- docs put cal:101 prep-brief --kind context --title "Prep Brief" --file ./brief.md

# Evening secondary ASR + CAS-guarded transcript & report writeback
bun run roso -- meetings list --status completed --created-from 2026-12-19T00:00:00Z --json
bun run roso -- audio inspect <meetingId> --json
bun run roso -- compute transcribe <meetingId> --track remote --engine kiwy --json > /tmp/kiwy.json
bun run roso -- transcript get <meetingId> --json
bun run roso -- transcript put <meetingId> --if-rev 1 --file ./fused-turns.json --json
bun run roso -- notes put <meetingId> --if-rev 1 --file ./notes.json --json
bun run roso -- docs put <meetingId> workiq-deep-report --kind report --title "WorkIQ Deep Report" --source "workiq-agent" --file ./report.md --json
bun run roso -- actions set <meetingId> <actionId> --done true --json
bun run roso -- actions batch <meetingId> --dismissed true --json
```

See the ready-to-run reference workflow script at [scripts/evening-recap-workflow.sh](./scripts/evening-recap-workflow.sh).

## Verification & Troubleshooting

```sh
# 1. Run MCP, CLI & substrate tests (isolated temp vault, port 0)
node --test apps/web/src/mcp/mcp.test.ts apps/web/src/cli/index.test.ts apps/web/src/server/substrate/substrate.test.ts

# 2. Quick Streamable HTTP handshake probe against the running local daemon
curl -sS -X POST http://127.0.0.1:37068/mcp \
  -H 'Content-Type: application/json' \
  -d '[{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","clientInfo":{"name":"probe","version":"1.0"},"capabilities":{}}},{"jsonrpc":"2.0","id":2,"method":"tools/list"}]'
```

- **`403 FORBIDDEN_HOST` / `FORBIDDEN_ORIGIN`**: `/mcp` only accepts loopback `Host` and `Origin` headers (`127.0.0.1`, `localhost`, `[::1]`)—never connect through a public or Caddy domain.
- **`409 CAS_MISMATCH` (CLI exit code `2`)**: Re-read the resource (`get_transcript`, `get_notes`, or `get_meeting_doc`), re-apply your merge against `currentRevision`, and retry.
- **`409 RECORDING_ACTIVE`**: A live capture session is active for this meeting; wait until capture finishes before writing transcript/notes or running `compute_transcribe`.
- **`422 AUDIO_NOT_COMPUTABLE`**: The track is compressed M4A, an un-downloaded remote blob, or missing; only local PCM16 16kHz WAV tracks are computable.
- **`429 COMPUTE_BUSY`**: Local compute semaphore is saturated (`maxConcurrent=2`, `maxQueued=6`); back off and retry.
