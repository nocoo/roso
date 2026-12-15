---
name: roso-kiwy-audio
description: "Configure and troubleshoot Rosō's local speech integration with Kiwy (batch STT, realtime diarization, Audio-Jev)."
---

# Rosō Local Speech & Audio Intelligence (via Kiwy)

Rosō delegates all local MLX speech workloads to **Kiwy** (`~/workspace/personal/kiwy`, loopback gateway `http://127.0.0.1:37070/v1`, UI `https://kiwy.dev.hexly.ai`). Rosō keeps zero Python ML runtimes or model weights in-repo and communicates strictly via loopback HTTP/WebSocket using logical model aliases and `X-Kiwy-Caller: roso`.

## Endpoint & Model Contract

All three capabilities reuse `settings.stt.kiwyBaseUrl` (default `http://127.0.0.1:37070/v1`):

| Rosō Feature | Kiwy Endpoint | Default Logical Alias | Underlying Model (in Kiwy) |
| --- | --- | --- | --- |
| Offline Batch STT | `POST /v1/audio/transcriptions` | `stt/default` | `whisper-large-v3-turbo` (or `cohere-transcribe-2.0`) |
| Realtime Diarization | `WS /v1/audio/diarization/realtime` | `diarization/default` | `nemotron-3-diarization-8bit` (~150 MiB VRAM) |
| Streaming Turn Detection (ATD) | `WS /v1/audio/turn-detection/realtime` | `turn-detection/default` | `realtime1-mini-atd-8bit` (~4.8 GiB VRAM) |
| Per-Turn Emotion / Conflict / Hesitation / Urgency | `POST /v1/audio/decisions` | `audio-decision/default` | `qwen-audio-3.1-jev-4bit` (~20 GiB VRAM, on-demand) |
| Health & VRAM Probe | `GET /v1/models` + `GET /api/runtimes` | — | Reports model readiness, `activeStreams`, and live `vramMb` |

Implementation lives in:
- [apps/web/src/server/audioIntel.ts](../../../apps/web/src/server/audioIntel.ts): Pure-TS RIFF WAV slicer (`extractWavClipBuffer`), `/v1/audio/decisions` client (`analyzeTurnAudio`), WS diarization client (`connectDiarizationStream`), and health probe (`probeKiwyAudioIntel`).
- [apps/web/src/server/providers.ts](../../../apps/web/src/server/providers.ts): `KiwyBatchSttProvider` for offline batch calibration.

## Setting Up Kiwy for Rosō

Run inside `~/workspace/personal/kiwy`:

```sh
# 1. Provision isolated uv workers (only needed once per machine)
bash scripts/setup-runtimes.sh mlx-audio-diarizer
bash scripts/setup-runtimes.sh mlx-fish-atd
bash scripts/setup-runtimes.sh mlx-audio-jev

# 2. Confirm required models & aliases are installed and verified
bun run kiwy -- models
# Expect: [stt/default], [diarization/default], [turn-detection/default], [audio-decision/default]

# 3. Start Kiwy gateway + dashboard
bun run dev
```

Verify from Rosō:

```sh
curl -sf http://127.0.0.1:37070/v1/models | jq '.data[] | select(.id | test("default$")) | {id, task: .kiwy.task, status: .kiwy.runtimeStatus}'
curl -sf -X POST https://roso.dev.hexly.ai/api/settings/test -H 'Content-Type: application/json' -d '{"target":"audioIntel"}' | jq .
```

## Audio-Intel Profiles in Rosō Settings

Configured under **Settings -> Local Audio Intel** (`app.sqlite` `audioIntel`):

- `diarization`: Realtime speaker diarization only (`nemotron-3-diarization-8bit`, ~150 MiB). Skips cloud batch speaker calibration when live diarization succeeded.
- `lite`: Realtime diarization + streaming Fish ATD (`realtime1-mini-atd-8bit`, ~4.8 GiB) for acoustic end-of-turn segmentation & backchannel detection (no Audio-Jev loaded).
- `full`: `lite` + per-turn Audio-Jev acoustic intelligence (`emotion`, `conflict`, `hesitation`, `urgency`) gated to substantive turns >= 2.5s (Audio-Jev loads on demand in Kiwy and is auto-unloaded after idle timeout).

## Invariants & Pitfalls

- **Never put host weight paths or HF repo IDs in Rosō**: Address models only by Kiwy logical IDs or aliases (`diarization/default`, `audio-decision/default`, `stt/default`). Rosō sends sliced WAV bytes (`multipart/form-data`) over loopback, never file paths.
- **No Python sidecar in Rosō**: Do not recreate `apps/audio-intel/` or spawn Python ML processes from Rosō's Node daemon. Model weight lifecycle, `.venv` isolation, and VRAM idle unloading belong exclusively to Kiwy.
- **Streaming eviction guard**: Active `WS /v1/audio/diarization/realtime` connections hold a stream lease in Kiwy (`activeStreams > 0`) so heavy models cannot evict Nemotron mid-meeting. Always call `client.close()` when ending/pausing a meeting.
- **Handle `503 memory_budget_exceeded`**: When heavy Kiwy runtimes (e.g. Fish Drama or Audio-Jev) contend for unified memory, unload idle runtimes via `https://kiwy.dev.hexly.ai/models` or `POST http://127.0.0.1:37070/api/runtimes/<id>/unload`.
- **Test isolation**: In tests (`ROSO_AI_MOCK=1` or `MockSttProvider`), Rosō never probes live `127.0.0.1:37070`; inject `probeAudioIntel` or `fetchFn` mocks instead.
