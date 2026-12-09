from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Protocol
import numpy as np


@dataclass(frozen=True)
class RawDiarSegment:
	start_ms: int
	end_ms: int
	local_speaker: int
	overlap: bool = False


@dataclass(frozen=True)
class SpeakerEmbeddingSample:
	local_speaker: int
	embedding: np.ndarray
	frame_count: int


@dataclass
class EngineFeedResult:
	segments: list[RawDiarSegment] = field(default_factory=list)
	embeddings: list[SpeakerEmbeddingSample] = field(default_factory=list)
	local_state_reset: bool = False


class DiarizationEngine(Protocol):
	model_id: str
	ready: bool

	def create_session(self, sample_rate: int = 16000) -> Any: ...
	def feed_pcm(self, session: Any, pcm_f32: np.ndarray, offset_ms: int) -> EngineFeedResult: ...
	def flush(self, session: Any) -> EngineFeedResult: ...
	def vram_mb(self) -> float: ...
	def unload(self) -> None: ...


def mark_segment_overlaps(segments: list[tuple[int, int, int]]) -> list[RawDiarSegment]:
	"""Mark segments that overlap with another speaker by >= 80ms."""
	out: list[RawDiarSegment] = []
	for i, (s1, e1, spk1) in enumerate(segments):
		is_overlap = False
		for j, (s2, e2, spk2) in enumerate(segments):
			if i == j or spk1 == spk2:
				continue
			ov = min(e1, e2) - max(s1, s2)
			if ov >= 80:
				is_overlap = True
				break
		out.append(RawDiarSegment(start_ms=s1, end_ms=e1, local_speaker=spk1, overlap=is_overlap))
	return out


@dataclass
class _MockSession:
	sample_rate: int = 16000
	total_samples: int = 0
	base_offset_ms: int | None = None
	chunk_index: int = 0


class MockDiarizationEngine:
	"""Deterministic zero-GPU diarization engine for isolated unit & WS contract tests."""

	def __init__(self, model_id: str = "mock-nemotron-diar") -> None:
		self.model_id = model_id
		self.ready = True

	def create_session(self, sample_rate: int = 16000) -> _MockSession:
		return _MockSession(sample_rate=sample_rate)

	def feed_pcm(self, session: _MockSession, pcm_f32: np.ndarray, offset_ms: int) -> EngineFeedResult:
		if pcm_f32.size == 0:
			return EngineFeedResult()
		if session.base_offset_ms is None:
			session.base_offset_ms = offset_ms

		dur_ms = int(round((pcm_f32.size / session.sample_rate) * 1000))
		start_ms = offset_ms
		end_ms = offset_ms + max(100, dur_ms)
		session.total_samples += pcm_f32.size
		session.chunk_index += 1

		peak = float(np.max(np.abs(pcm_f32)))
		if peak < 0.01:
			return EngineFeedResult()

		# Deterministic speaker switching based on dominant amplitude band for unit testing:
		# low tone -> local 0, mid tone -> local 1, high tone -> local 2 (same voiceprint as 0 to test merge)
		if peak < 0.35:
			local_spk = 0
			vec = np.array([1.0, 0.0, 0.0, 0.0], dtype=np.float32)
		elif peak < 0.7:
			local_spk = 1
			vec = np.array([0.0, 1.0, 0.0, 0.0], dtype=np.float32)
		else:
			local_spk = 2
			vec = np.array([0.995, 0.05, 0.0, 0.0], dtype=np.float32)

		return EngineFeedResult(
			segments=[RawDiarSegment(start_ms=start_ms, end_ms=end_ms, local_speaker=local_spk)],
			embeddings=[SpeakerEmbeddingSample(local_speaker=local_spk, embedding=vec, frame_count=16)],
		)

	def flush(self, session: _MockSession) -> EngineFeedResult:
		return EngineFeedResult()

	def vram_mb(self) -> float:
		return 0.0

	def unload(self) -> None:
		pass


@dataclass
class _NemotronSession:
	state: Any
	sample_rate: int
	step_samples: int
	buffer: np.ndarray = field(default_factory=lambda: np.zeros(0, dtype=np.float32))
	base_offset_ms: int | None = None
	latest_offset_ms: int = 0
	seen_local_speakers: set[int] = field(default_factory=set)
	last_extracted_frames: int = 0


class NemotronDiarizationEngine:
	"""Real Apple Silicon MLX Nemotron-3-Diarization-8bit Ultra-RT streaming engine."""

	def __init__(
		self,
		model_id: str = "mlx-community/Nemotron-3-Diarization-8bit",
		chunk_len: int = 4,
		chunk_right_context: int = 4,
		recycle_frames: int = 33_750,
	) -> None:
		self.model_id = model_id
		self.chunk_len = chunk_len
		self.chunk_right_context = chunk_right_context
		self.recycle_frames = recycle_frames
		self._model: Any = None
		self._mx: Any = None
		self.ready = False

	def load(self) -> None:
		if self._model is not None:
			return
		import mlx.core as mx
		from mlx_audio.vad import load as load_vad

		self._mx = mx
		try:
			model = load_vad(self.model_id, strict=True, local_files_only=True)
		except TypeError:
			model = load_vad(self.model_id, strict=True)
		except Exception:
			model = load_vad(self.model_id, strict=True)

		model.config.modules_config.chunk_len = self.chunk_len
		model.config.modules_config.chunk_right_context = self.chunk_right_context
		model.config.modules_config.fifo_len = 40
		model.config.modules_config.spkcache_len = 264
		model.config.modules_config.spkcache_update_period = 144
		self._model = model
		self.ready = True

	def create_session(self, sample_rate: int = 16000) -> _NemotronSession:
		self.load()
		# Each Nemotron chunk step is chunk_len * 80ms (chunk_len=4 -> 320ms)
		step_samples = int(round((self.chunk_len * 0.08) * sample_rate))
		return _NemotronSession(
			state=self._model.init_streaming_state(),
			sample_rate=sample_rate,
			step_samples=max(1600, step_samples),
		)

	def _extract_embeddings(self, state: Any) -> list[SpeakerEmbeddingSample]:
		mx = self._mx
		chunks_arr: list[np.ndarray] = []
		chunks_preds: list[np.ndarray] = []

		if state.spkcache.shape[1] > 0:
			chunks_arr.append(np.array(state.spkcache[0].astype(mx.float32)))
			chunks_preds.append(np.array(state.spkcache_preds[0].astype(mx.float32)))
		if state.fifo.shape[1] > 0:
			chunks_arr.append(np.array(state.fifo[0].astype(mx.float32)))
			chunks_preds.append(np.array(state.fifo_preds[0].astype(mx.float32)))

		if not chunks_arr:
			return []

		arr = np.concatenate(chunks_arr, axis=0)
		preds = np.concatenate(chunks_preds, axis=0)
		n_spk = preds.shape[1]
		samples: list[SpeakerEmbeddingSample] = []

		for spk in range(n_spk):
			if n_spk > 1:
				other_max = np.delete(preds, spk, axis=1).max(axis=1)
				mask = (preds[:, spk] > 0.7) & (other_max < 0.2)
			else:
				mask = preds[:, spk] > 0.7
			count = int(mask.sum())
			if count >= 12:
				vec = arr[mask].mean(axis=0)
				samples.append(SpeakerEmbeddingSample(local_speaker=spk, embedding=vec, frame_count=count))

		return samples

	def _collect_segments(self, raw_segments: list[Any], base_offset_ms: int) -> list[RawDiarSegment]:
		tuples: list[tuple[int, int, int]] = []
		for seg in raw_segments:
			start_ms = base_offset_ms + int(round(float(seg.start) * 1000))
			end_ms = base_offset_ms + int(round(float(seg.end) * 1000))
			if end_ms > start_ms:
				tuples.append((start_ms, end_ms, int(seg.speaker)))
		return mark_segment_overlaps(tuples)

	def feed_pcm(self, session: _NemotronSession, pcm_f32: np.ndarray, offset_ms: int) -> EngineFeedResult:
		if pcm_f32.size == 0:
			return EngineFeedResult()

		if session.base_offset_ms is None:
			session.base_offset_ms = offset_ms
		session.latest_offset_ms = offset_ms + int(round((pcm_f32.size / session.sample_rate) * 1000))

		session.buffer = (
			np.concatenate([session.buffer, pcm_f32]) if session.buffer.size > 0 else pcm_f32.copy()
		)

		collected_raw: list[tuple[int, int, int]] = []
		while session.buffer.size >= session.step_samples:
			chunk = session.buffer[: session.step_samples]
			session.buffer = session.buffer[session.step_samples :]
			out, session.state = self._model.feed(
				chunk,
				session.state,
				sample_rate=session.sample_rate,
				threshold=0.5,
				min_duration=0.2,
				merge_gap=0.3,
			)
			for seg in out.segments:
				start_ms = session.base_offset_ms + int(round(float(seg.start) * 1000))
				end_ms = session.base_offset_ms + int(round(float(seg.end) * 1000))
				if end_ms > start_ms:
					spk = int(seg.speaker)
					collected_raw.append((start_ms, end_ms, spk))

		segments = mark_segment_overlaps(collected_raw)
		embeddings: list[SpeakerEmbeddingSample] = []
		frames_now = int(getattr(session.state, "frames_processed", 0))
		if frames_now - session.last_extracted_frames >= 12 or segments:
			embeddings = self._extract_embeddings(session.state)
			session.last_extracted_frames = frames_now
			for sample in embeddings:
				session.seen_local_speakers.add(sample.local_speaker)

		local_reset = False
		if frames_now >= self.recycle_frames or len(session.seen_local_speakers) >= 8:
			session.state = self._model.init_streaming_state()
			session.base_offset_ms = session.latest_offset_ms
			session.seen_local_speakers.clear()
			session.last_extracted_frames = 0
			local_reset = True

		return EngineFeedResult(
			segments=segments,
			embeddings=embeddings,
			local_state_reset=local_reset,
		)

	def flush(self, session: _NemotronSession) -> EngineFeedResult:
		if session.base_offset_ms is None:
			return EngineFeedResult()
		raw_tuples: list[tuple[int, int, int]] = []
		if session.buffer.size > 0:
			out, session.state = self._model.feed(
				session.buffer,
				session.state,
				sample_rate=session.sample_rate,
				threshold=0.5,
				min_duration=0.2,
				merge_gap=0.3,
			)
			session.buffer = np.zeros(0, dtype=np.float32)
			for seg in out.segments:
				s = session.base_offset_ms + int(round(float(seg.start) * 1000))
				e = session.base_offset_ms + int(round(float(seg.end) * 1000))
				if e > s:
					raw_tuples.append((s, e, int(seg.speaker)))

		out_final, session.state = self._model.feed(
			[],
			session.state,
			sample_rate=session.sample_rate,
			final=True,
			threshold=0.5,
			min_duration=0.2,
			merge_gap=0.3,
		)
		for seg in out_final.segments:
			s = session.base_offset_ms + int(round(float(seg.start) * 1000))
			e = session.base_offset_ms + int(round(float(seg.end) * 1000))
			if e > s:
				raw_tuples.append((s, e, int(seg.speaker)))

		return EngineFeedResult(
			segments=mark_segment_overlaps(raw_tuples),
			embeddings=self._extract_embeddings(session.state),
		)

	def vram_mb(self) -> float:
		if self._mx is None:
			return 0.0
		return round(float(self._mx.get_active_memory()) / (1024 * 1024), 1)

	def unload(self) -> None:
		if self._mx is not None:
			self._mx.clear_cache()
