---
name: roso-mcp
description: "Integrate external agents with Rosō Streamable HTTP MCP (/mcp) for pre-meeting sync, notes retrieval, and actions."
---

# Rosō MCP Server & Open Platform Automation

Rosō embeds a zero-dependency **stateless Streamable HTTP JSON-RPC 2.0 MCP Server** directly inside the local Rosō Daemon (`http://127.0.0.1:37068/mcp`) so it starts and stops automatically with the daemon—no separate launch command or subprocess needed. Full design contract: [docs/05-open-platform-and-mcp.md](../../docs/05-open-platform-and-mcp.md).

## Prerequisites & Host Configuration

1. Ensure the local Rosō daemon is running (`pnpm run daemon`, default `http://127.0.0.1:37068`; MCP is automatically live at `http://127.0.0.1:37068/mcp`).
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

## Security & Isolation Boundaries

Implemented in [apps/web/src/mcp/httpTransport.ts](../../apps/web/src/mcp/httpTransport.ts), [apps/web/src/mcp/daemonClient.ts](../../apps/web/src/mcp/daemonClient.ts), and [apps/web/src/mcp/server.ts](../../apps/web/src/mcp/server.ts):

- **Strict loopback transport**: `POST /mcp` validates both `Host` and `Origin` headers to loopback hosts only (`127.0.0.1`, `localhost`, `[::1]`) to block DNS rebinding and cross-site browser requests; payloads are capped at `1 MiB`; internal loopback calls disable HTTP `3xx` redirects (`redirect: 'manual'`).
- **Strict route allowlist**: Proxies only `/api/meetings*`, `/api/actions*`, `/api/search`, and `/api/glossary*`. Never exposes `/api/settings*`, `/api/sync*`, `/api/providers*`, live recording controls, or `~/.roso/app.sqlite` secrets.
- **No direct SQLite access**: External scripts must always go through `/mcp` or Daemon HTTP so single-writer queues, Markdown dual-writes, Trigram FTS5 indexes, and Cloud Sync dirty flags stay consistent.
- **No secrets in `metadata`**: `metadata` is persisted in plain text in `meta.json` and Cloud Sync R2 bundles—never store tokens, signed URLs, or passwords there.

## 10 MCP Tools

| Phase | Tool | Key Arguments | Idempotency & Guardrails |
| --- | --- | --- | --- |
| Pre | `upsert_meeting` | `externalKey`, `title?`, `scene?`, `mode?`, `scheduledStartAt?`, `scheduledEndAt?`, `seriesName?`, `tagIds?`, `agenda?`, `description?`, `attendees?`, `metadata?` | Idempotent on `externalKey`; returns `changed: false` when unchanged. Started/live/completed meetings only shallow-merge `metadata` and report `skippedFields`. |
| Pre | `append_meeting_context` | `meetingId` or `externalKey`, `content`, `sectionId?`, `title?`, `mode?` (`upsert_section` \| `append` \| `replace`) | `upsert_section` requires `sectionId` (`^[a-z0-9][a-z0-9_-]{0,63}$`); writes only inside `<!-- roso:external-sections -->` tail (`<= 32 KiB`/write, `<= 128 KiB`/meeting) and indexes into FTS5. |
| Pre | `list_upcoming_meetings` | `from?`, `to?`, `limit?` | Lists `pre` meetings sorted by `(scheduledStartAt ASC, id ASC)` matching the UI **Up Next** section. |
| Shared | `update_glossary` | `action` (`get` \| `add`), `terms?` | `add` atomically deduplicates up to 100 terms (`<= 120` chars each) into `<Workspace>/glossary.md` without removing existing terms. |
| Post | `list_meetings` | `status?`, `seriesId?`, `tagId?`, `updatedSince?`, `cursor?`, `limit?`, `offset?` | Includes `lifecycle` (`starting`, `finalizing`, `notesReady`, `editableForPreSync`). `updatedSince` returns stable `(updatedAt, id)` `nextCursor`. |
| Post | `search_meetings` | `query`, `scope?` (`all` \| `meta` \| `content`), `limit?` | Backed by SQLite v8 Trigram FTS5 across titles, notes, workspace, transcripts, attendees, and external context sections. |
| Post | `get_meeting` | `meetingId` or `externalKey`, `include?`, `transcriptOffset?`, `transcriptLimit?` | Default `include` omits full transcript to protect context budget; request `include: ["transcript"]` with pagination when needed. |
| Post | `list_actions` | `status?` (`open` \| `done` \| `all`), `owner?`, `seriesId?`, `updatedSince?`, `limit?` | Deduplicates actions across `notes` (preferred) and `workspace` with `source` (`notes` \| `workspace` \| `both`). |
| Post | `set_action_status` | `meetingId`, `actionId`, `done` | Queued via Orchestrator; returns `changed: false` when already equal, `404` if missing, `409` on notes/workspace text mismatch. |
| Post | `patch_meeting_metadata` | `meetingId` or `externalKey`, `patch` | Top-level shallow merge (`null` deletes key); merged UTF-8 JSON capped at `64 KiB` (`413` rejects whole write). |

## 6 Read-Only MCP Resources

All resources return `text/markdown` capped at `256 KiB` UTF-8:

- `roso://guide.md` — this usage guide (workflows, idempotency rules, and guardrails)
- `roso://glossary.md` — workspace canonical glossary terms
- `roso://meetings/{id}/context.md` — generated context plus `<!-- roso:external-sections -->` tail
- `roso://meetings/{id}/notes.md` — post-meeting structured notes
- `roso://meetings/{id}/workspace.md` — live structured workspace document
- `roso://meetings/{id}/transcript.md` — capped at first 500 turns / `256 KiB` (paginate longer meetings via `get_meeting`)

## Canonical Agent Workflows

### Pre-Meeting Sync (Calendar & Prep Bots)

1. Call `upsert_meeting` with a deterministic `externalKey` (e.g. `cal:<uid>` or `cal:<seriesUid>:<occurrenceIso>`), UTC ISO timestamps, and `attendees` (names are automatically prioritized into live STT hotwords when recording starts).
2. Call `append_meeting_context` with a stable `sectionId` (e.g. `prep-brief`) and `mode: "upsert_section"` so re-runs overwrite cleanly without duplicating blocks.
3. Optionally call `update_glossary` (`action: "add"`) to seed domain acronyms before recording.

### Post-Meeting Archive & Task Sync

1. Poll `list_meetings` with `status: "completed"`, `updatedSince`, and `cursor` (persist `nextCursor`).
2. **Gate archive/export strictly on `status === 'completed' && !lifecycle.finalizing && lifecycle.notesReady`**—persisted `notesStale` protects against archiving stale notes after a crash, failed finalization, or appended recording.
3. Skip meetings already marked in `metadata` (e.g. `metadata.archivedAt`).
4. Fetch details with `get_meeting` (default projection) or `resources/read`, sync tasks back via `set_action_status`, and stamp `patch_meeting_metadata` to prevent duplicate processing.

## Companion Automation CLI

For shell scripts and cron jobs without an MCP client ([apps/web/src/cli/index.ts](../../apps/web/src/cli/index.ts)):

```sh
pnpm run roso -- meetings upsert --external-key cal:101 --title "Weekly Sync" --start 2026-12-19T02:00:00Z --end 2026-12-19T03:00:00Z --series "Engineering" --attendees-json '[{"name":"Alice"}]' --agenda-file ./agenda.md
pnpm run roso -- meetings attach <meetingId> --section prep-brief --title "Prep" --file ./brief.md
pnpm run roso -- actions list --status open
```

## Verification & Troubleshooting

```sh
# 1. Run MCP & CLI unit/integration tests (isolated temp vault, port 0)
node --test apps/web/src/mcp/mcp.test.ts apps/web/src/cli/index.test.ts

# 2. Quick Streamable HTTP handshake probe against the running local daemon
curl -sS -X POST http://127.0.0.1:37068/mcp \
  -H 'Content-Type: application/json' \
  -d '[{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","clientInfo":{"name":"probe","version":"1.0"},"capabilities":{}}},{"jsonrpc":"2.0","id":2,"method":"tools/list"}]'
```

- **`403 FORBIDDEN_HOST` / `FORBIDDEN_ORIGIN`**: `/mcp` only accepts loopback `Host` and `Origin` headers (`127.0.0.1`, `localhost`, `[::1]`)—never connect through a public or Caddy domain.
- **`405 Method Not Allowed` on `GET /mcp`**: Expected for stateless Streamable HTTP; send JSON-RPC 2.0 requests via `POST /mcp`.
- **`409 Conflict` on `append_meeting_context`**: The meeting's `context.md` external tail has duplicate `sectionId`s, malformed markers, or an unclosed code fence—inspect and repair the tail between `<!-- roso:external-sections -->` markers.
- **`notesReady` stays `false` on a completed meeting**: Finalization is still running, failed, or recording was appended without regenerating notes—trigger note synthesis in Rosō to clear `notesStale`.
