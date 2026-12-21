#!/usr/bin/env bash
# Reference deterministic evening recap & secondary-ASR workflow using the `roso` CLI.
# Demonstrates stage-free discovery, audio inspection, stateless compute_transcribe,
# typed meeting_docs writeback, and exit-code-2 (409 CAS) retry handling.
#
# Usage:
#   ROSO_DAEMON_URL=http://127.0.0.1:37068 ./skills/roso-mcp/scripts/evening-recap-workflow.sh [created_from_utc] [engine]
# Example:
#   ./skills/roso-mcp/scripts/evening-recap-workflow.sh 2026-12-21T00:00:00Z kiwy

set -euo pipefail

ROSO_DAEMON_URL="${ROSO_DAEMON_URL:-http://127.0.0.1:37068}"
CREATED_FROM="${1:-$(date -u +%Y-%m-%dT00:00:00Z)}"
ENGINE="${2:-kiwy}"
ROSO_CMD=(bun run roso -- --url "$ROSO_DAEMON_URL")

command -v jq >/dev/null 2>&1 || {
	echo "error: jq is required to parse CLI JSON output" >&2
	exit 1
}

put_doc_with_cas_retry() {
	local meeting_id="$1"
	local slug="$2"
	local kind="$3"
	local title="$4"
	local content="$5"
	local attempt=1

	while [ "$attempt" -le 3 ]; do
		local current_rev=""
		if doc_json="$("${ROSO_CMD[@]}" docs get "$meeting_id" "$slug" --json 2>/dev/null)"; then
			current_rev="$(printf '%s' "$doc_json" | jq -r '.doc.revision // empty')"
		fi

		local args=(docs put "$meeting_id" "$slug" --kind "$kind" --title "$title" --source "evening-workflow-script" --stdin --json)
		if [ -n "$current_rev" ]; then
			args+=(--if-rev "$current_rev")
		fi

		set +e
		printf '%s' "$content" | "${ROSO_CMD[@]}" "${args[@]}" >/dev/null
		local status=$?
		set -e

		if [ "$status" -eq 0 ]; then
			return 0
		fi
		if [ "$status" -eq 2 ]; then
			echo "  [retry $attempt] 409 CAS conflict writing $slug on $meeting_id; refreshing revision..." >&2
			attempt=$((attempt + 1))
			continue
		fi
		echo "  error writing $slug on $meeting_id (exit $status)" >&2
		return "$status"
	done

	echo "  failed writing $slug on $meeting_id after 3 CAS retries" >&2
	return 2
}

echo "Discovering completed meetings created since $CREATED_FROM..."
MEETINGS_JSON="$("${ROSO_CMD[@]}" meetings list --status completed --created-from "$CREATED_FROM" --json)"
MEETING_IDS="$(printf '%s' "$MEETINGS_JSON" | jq -r '.meetings[] | select((.lifecycle.recordingActive // false) == false) | select((.metadata.eveningRecapDone // false) == false) | .id')"

if [ -z "$MEETING_IDS" ]; then
	echo "No pending completed meetings found."
	exit 0
fi

for mid in $MEETING_IDS; do
	echo "Processing meeting: $mid"
	audio_json="$("${ROSO_CMD[@]}" audio inspect "$mid" --json)"
	has_engine="$(printf '%s' "$audio_json" | jq -r --arg eng "$ENGINE" '.configuredEngines | index($eng) != null')"
	if [ "$has_engine" != "true" ]; then
		echo "  skipping compute: engine '$ENGINE' is not configured on daemon"
		continue
	fi

	computable_tracks="$(printf '%s' "$audio_json" | jq -r '.tracks[] | select(.transcribable == true) | .track')"
	if [ -z "$computable_tracks" ]; then
		echo "  no computable local PCM16 WAV tracks; skipping secondary ASR"
		continue
	fi

	diff_md="# Secondary ASR Snapshot ($ENGINE)\n\n"
	for track in $computable_tracks; do
		echo "  running stateless compute transcribe ($track / $ENGINE)..."
		asr_json="$("${ROSO_CMD[@]}" compute transcribe "$mid" --track "$track" --engine "$ENGINE" --json)"
		phrase_count="$(printf '%s' "$asr_json" | jq '.phrases | length')"
		duration_ms="$(printf '%s' "$asr_json" | jq '.toMs - .fromMs')"
		sample_text="$(printf '%s' "$asr_json" | jq -r '.phrases[:5] | map("- [" + ((.startMs / 1000 | floor) | tostring) + "s] " + .text) | join("\n")')"
		diff_md+="## Track: $track ($phrase_count phrases, ${duration_ms}ms)\n\n${sample_text}\n\n"
	done

	put_doc_with_cas_retry "$mid" "asr-diff-latest" "asr-diff" "Secondary ASR ($ENGINE)" "$(printf '%b' "$diff_md")"
	"${ROSO_CMD[@]}" meetings update "$mid" --metadata-json '{"eveningRecapDone":true}' --json >/dev/null
	echo "  completed $mid"
done
