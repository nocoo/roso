"""Real Apple Silicon MLX verification for Nemotron Ultra-RT + GlobalSpeakerRegistry.

Run manually on Apple Silicon macOS with cached Nemotron weights:
  apps/audio-intel/.venv/bin/python apps/audio-intel/tests/verify_nemotron_real.py
"""

from __future__ import annotations

import os
import time
from pathlib import Path
import numpy as np
import soundfile as sf

from audio_intel.engines import NemotronDiarizationEngine
from audio_intel.server import _process_engine_result
from audio_intel.speaker_registry import GlobalSpeakerRegistry
from audio_intel.turn_tracker import DiarizationTurnTracker

REF_DIR = Path(
	os.environ.get(
		"ROSO_VERIFY_AUDIO_DIR",
		str(Path(__file__).resolve().parents[5] / "references" / "audio-jev" / "meeting_test"),
	)
)


def dominant_speaker(segments: list[dict], start_ms: int, end_ms: int) -> str | None:
	totals: dict[str, int] = {}
	for seg in segments:
		ov = min(seg["endMs"], end_ms) - max(seg["startMs"], start_ms)
		if ov > 0:
			spk = seg["globalSpeaker"]
			totals[spk] = totals.get(spk, 0) + ov
	if not totals:
		return None
	return max(totals.items(), key=lambda kv: kv[1])[0]


def main() -> None:
	wav_path = REF_DIR / "meeting_16k.wav"
	assert wav_path.exists(), f"Missing reference audio: {wav_path}"
	wav, sr = sf.read(str(wav_path), dtype="float32")
	assert sr == 16000

	t0 = time.perf_counter()
	engine = NemotronDiarizationEngine()
	engine.load()
	load_s = time.perf_counter() - t0

	session = engine.create_session(sample_rate=16000)
	registry = GlobalSpeakerRegistry(prefix="远端")
	tracker = DiarizationTurnTracker(min_switch_ms=450)

	all_segments: list[dict] = []
	switches: list[dict] = []
	merges: list[dict] = []

	step = 1600  # 100ms frames (matching apps/macos & Node Daemon)
	t_stream = time.perf_counter()
	for i in range(0, len(wav), step):
		offset_ms = int(round((i / sr) * 1000))
		res = engine.feed_pcm(session, wav[i : i + step], offset_ms)
		for ev in _process_engine_result(res, registry, tracker):
			if ev["type"] == "diar_segment":
				all_segments.append(ev)
			elif ev["type"] == "speaker_change":
				switches.append(ev)
			elif ev["type"] == "speaker_merged":
				merges.append(ev)

	for ev in _process_engine_result(engine.flush(session), registry, tracker):
		if ev["type"] == "diar_segment":
			all_segments.append(ev)
		elif ev["type"] == "speaker_change":
			switches.append(ev)
		elif ev["type"] == "speaker_merged":
			merges.append(ev)

	stream_s = time.perf_counter() - t_stream
	dur_s = len(wav) / sr

	jackie1 = dominant_speaker(all_segments, 15_000, 25_000)
	jackie2 = dominant_speaker(all_segments, 32_000, 37_200)
	jackie3 = dominant_speaker(all_segments, 74_000, 80_000)
	tolver = dominant_speaker(all_segments, 57_000, 65_000)
	aled = dominant_speaker(all_segments, 81_000, 89_500)
	julie = dominant_speaker(all_segments, 123_000, 129_000)

	print(f"Loaded Nemotron Ultra-RT in {load_s:.2f}s | active VRAM={engine.vram_mb():.1f} MB")
	print(
		f"Streamed {dur_s:.1f}s in {stream_s:.2f}s ({dur_s/stream_s:.1f}x RT) | "
		f"segments={len(all_segments)} | switches={len(switches)} | merges={len(merges)}"
	)
	print(f"Speakers: Jackie=[{jackie1}, {jackie2}, {jackie3}] Tolver={tolver} Aled={aled} Julie={julie}")

	assert jackie1 is not None and jackie1 == jackie2 == jackie3, f"Jackie drifted: {jackie1}, {jackie2}, {jackie3}"
	assert len({jackie1, tolver, aled, julie}) == 4, f"Expected 4 distinct speakers: {jackie1}, {tolver}, {aled}, {julie}"
	assert len(switches) >= 5, f"Expected >= 5 speaker switches, got {len(switches)}"

	# Verify post-recycle recovery (simulating 45-min local cache reset + Aled calm clip return)
	aled_pure, _ = sf.read(str(REF_DIR / "clip_aled_pure.wav"), dtype="float32")
	jackie_clip, _ = sf.read(str(REF_DIR / "clip_jackie_1.wav"), dtype="float32")
	registry.reset_local_map()
	fresh_sess = engine.create_session(sample_rate=16000)
	res_aled = engine.feed_pcm(fresh_sess, aled_pure, 300_000)
	res_aled_f = engine.flush(fresh_sess)
	embs = res_aled_f.embeddings or res_aled.embeddings
	assert embs, "Expected clean embedding from clip_aled_pure"
	recovered_aled, _ = registry.observe_local_speaker(
		embs[0].local_speaker, embs[0].embedding, embs[0].frame_count
	)

	registry.reset_local_map()
	fresh_sess2 = engine.create_session(sample_rate=16000)
	res_j = engine.feed_pcm(fresh_sess2, jackie_clip, 320_000)
	res_jf = engine.flush(fresh_sess2)
	embs_j = res_jf.embeddings or res_j.embeddings
	assert embs_j, "Expected clean embedding from clip_jackie_1"
	recovered_jackie, _ = registry.observe_local_speaker(
		embs_j[0].local_speaker, embs_j[0].embedding, embs_j[0].frame_count
	)
	print(f"Post-reset recovery: Aled({aled}) -> {recovered_aled} | Jackie({jackie1}) -> {recovered_jackie}")
	assert recovered_aled == aled, f"Aled recovery mismatch: expected {aled}, got {recovered_aled}"
	assert recovered_jackie == jackie1, f"Jackie recovery mismatch: expected {jackie1}, got {recovered_jackie}"
	print("PASS: real Nemotron Ultra-RT + GlobalSpeakerRegistry verified!")


if __name__ == "__main__":
	main()
