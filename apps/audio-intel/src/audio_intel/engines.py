from __future__ import annotations

from dataclasses import dataclass, field
import gc
import importlib.util
from pathlib import Path
import tempfile
import threading
import time
from typing import Any, Protocol
import numpy as np
import soundfile as sf

# Shared lock serializing Metal GPU access across Nemotron and Audio-Jev threads.
MLX_GPU_LOCK = threading.Lock()

AUDIO_JEV_EMOTIONS = [
	"Calm / Neutral",
	"Angry / Frustrated",
	"Happy / Amused",
	"Anxious / Tense",
]
AUDIO_JEV_EMOTION_CODES = {
	"Calm / Neutral": "calm",
	"Angry / Frustrated": "angry",
	"Happy / Amused": "happy",
	"Anxious / Tense": "anxious",
}
AUDIO_JEV_LANGUAGES = [
	"English",
	"Mandarin Chinese",
	"Cantonese",
	"Japanese",
	"Spanish",
]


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


@dataclass(frozen=True)
class TurnParalinguisticResult:
	emotion: str
	emotion_label: str
	emotion_confidence: float
	conflict_score: float
	language: str | None
	language_confidence: float | None
	latency_ms: int
	model: str

	def to_dict(self) -> dict[str, Any]:
		out: dict[str, Any] = {
			"emotion": self.emotion,
			"emotionLabel": self.emotion_label,
			"emotionConfidence": round(self.emotion_confidence, 4),
			"conflictScore": round(self.conflict_score, 4),
			"latencyMs": self.latency_ms,
			"model": self.model,
		}
		if self.language is not None:
			out["language"] = self.language
		if self.language_confidence is not None:
			out["languageConfidence"] = round(self.language_confidence, 4)
		return out


class DiarizationEngine(Protocol):
	model_id: str
	ready: bool

	def create_session(self, sample_rate: int = 16000) -> Any: ...
	def feed_pcm(self, session: Any, pcm_f32: np.ndarray, offset_ms: int) -> EngineFeedResult: ...
	def flush(self, session: Any) -> EngineFeedResult: ...
	def vram_mb(self) -> float: ...
	def unload(self) -> None: ...


class AudioJevAnalyzer(Protocol):
	model_id: str
	available: bool
	loaded: bool
	last_used_at: float
	last_error: str | None

	def analyze_wav_slice(
		self,
		wav_path: str,
		start_ms: int,
		end_ms: int,
		profile: str = "full",
	) -> TurnParalinguisticResult: ...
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


def extract_wav_clip(
	wav_path: str,
	start_ms: int,
	end_ms: int,
	max_clip_sec: float = 12.0,
) -> tuple[np.ndarray, int]:
	"""Read [start_ms, end_ms] (capped to trailing max_clip_sec) from a mono/multi-channel WAV."""
	info = sf.info(wav_path)
	sr = int(info.samplerate)
	total_frames = int(info.frames)
	if total_frames <= 0 or sr <= 0:
		raise ValueError("WAV file contains no audio frames")

	dur_ms = max(0, end_ms - start_ms)
	clip_dur_ms = min(dur_ms, int(round(max_clip_sec * 1000)))
	clip_end_ms = min(end_ms, int(round((total_frames / sr) * 1000)))
	clip_start_ms = max(0, clip_end_ms - clip_dur_ms)
	start_frame = max(0, min(total_frames - 1, int(round((clip_start_ms / 1000.0) * sr))))
	stop_frame = max(start_frame + 1, min(total_frames, int(round((clip_end_ms / 1000.0) * sr))))

	audio, read_sr = sf.read(wav_path, start=start_frame, stop=stop_frame, dtype="float32")
	if audio.ndim > 1:
		audio = audio.mean(axis=1)
	return np.asarray(audio, dtype=np.float32), int(read_sr)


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


class MockAudioJevEngine:
	"""Deterministic zero-GPU Audio-Jev engine for unit & HTTP contract tests."""

	def __init__(self, model_id: str = "mock-audio-jev") -> None:
		self.model_id = model_id
		self.available = True
		self.loaded = False
		self.last_used_at = time.monotonic()
		self.last_error: str | None = None

	def analyze_wav_slice(
		self,
		wav_path: str,
		start_ms: int,
		end_ms: int,
		profile: str = "full",
	) -> TurnParalinguisticResult:
		t0 = time.perf_counter()
		audio, _ = extract_wav_clip(wav_path, start_ms, end_ms)
		self.loaded = True
		self.last_used_at = time.monotonic()
		self.last_error = None

		rms = float(np.sqrt(np.mean(audio**2))) if audio.size > 0 else 0.0
		if rms >= 0.45:
			label = "Angry / Frustrated"
			conf = 0.91
			conflict = 0.88
		elif rms >= 0.25:
			label = "Anxious / Tense"
			conf = 0.78
			conflict = 0.52
		else:
			label = "Calm / Neutral"
			conf = 0.94
			conflict = 0.04

		return TurnParalinguisticResult(
			emotion=AUDIO_JEV_EMOTION_CODES[label],
			emotion_label=label,
			emotion_confidence=conf,
			conflict_score=conflict,
			language="Mandarin Chinese" if profile == "full" else None,
			language_confidence=0.97 if profile == "full" else None,
			latency_ms=max(1, int(round((time.perf_counter() - t0) * 1000))),
			model=self.model_id,
		)

	def vram_mb(self) -> float:
		return 0.0

	def unload(self) -> None:
		self.loaded = False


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
	"""Real Apple Silicon MLX Nemotron-3-Diarization-8bit streaming engine."""

	def __init__(
		self,
		model_id: str = "mlx-community/Nemotron-3-Diarization-8bit",
		preset: str = "very_low",
		recycle_frames: int = 270_000,
	) -> None:
		self.model_id = model_id
		self.preset = preset
		# frames_processed counts 10 ms hop frames: 270,000 frames = 45 minutes.
		self.recycle_frames = recycle_frames
		self._model: Any = None
		self._mx: Any = None
		self.ready = False

	def load(self) -> None:
		with MLX_GPU_LOCK:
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

			if hasattr(model, "set_streaming_config"):
				model.set_streaming_config(self.preset)
			else:
				model.config.modules_config.chunk_len = 6
				model.config.modules_config.chunk_right_context = 2
				model.config.modules_config.fifo_len = 264
				model.config.modules_config.spkcache_len = 264
				model.config.modules_config.spkcache_update_period = 222
			self._model = model
			self.ready = True

	def create_session(self, sample_rate: int = 16000) -> _NemotronSession:
		self.load()
		with MLX_GPU_LOCK:
			chunk_len = int(self._model.config.modules_config.chunk_len)
			# Each Nemotron encoder step is chunk_len * 80ms (very_low: 6 * 80ms = 480ms)
			step_samples = int(round((chunk_len * 0.08) * sample_rate))
			state = self._model.init_streaming_state()
		return _NemotronSession(
			state=state,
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
		embeddings: list[SpeakerEmbeddingSample] = []
		local_reset = False

		with MLX_GPU_LOCK:
			while session.buffer.size >= session.step_samples:
				chunk = session.buffer[: session.step_samples]
				session.buffer = session.buffer[session.step_samples :]
				out, session.state = self._model.feed(
					chunk,
					session.state,
					sample_rate=session.sample_rate,
					threshold=0.5,
					min_duration=0.0,
					merge_gap=0.0,
				)
				for seg in out.segments:
					start_ms = session.base_offset_ms + int(round(float(seg.start) * 1000))
					end_ms = session.base_offset_ms + int(round(float(seg.end) * 1000))
					if end_ms > start_ms:
						spk = int(seg.speaker)
						collected_raw.append((start_ms, end_ms, spk))

			segments = mark_segment_overlaps(collected_raw)
			frames_now = int(getattr(session.state, "frames_processed", 0))
			if frames_now - session.last_extracted_frames >= 120 or segments:
				embeddings = self._extract_embeddings(session.state)
				session.last_extracted_frames = frames_now
				for sample in embeddings:
					session.seen_local_speakers.add(sample.local_speaker)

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
		with MLX_GPU_LOCK:
			if session.buffer.size > 0:
				out, session.state = self._model.feed(
					session.buffer,
					session.state,
					sample_rate=session.sample_rate,
					threshold=0.5,
					min_duration=0.0,
					merge_gap=0.0,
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
				min_duration=0.0,
				merge_gap=0.0,
			)
			for seg in out_final.segments:
				s = session.base_offset_ms + int(round(float(seg.start) * 1000))
				e = session.base_offset_ms + int(round(float(seg.end) * 1000))
				if e > s:
					raw_tuples.append((s, e, int(seg.speaker)))

			embs = self._extract_embeddings(session.state)

		return EngineFeedResult(
			segments=mark_segment_overlaps(raw_tuples),
			embeddings=embs,
		)

	def vram_mb(self) -> float:
		if self._mx is None:
			return 0.0
		return round(float(self._mx.get_active_memory()) / (1024 * 1024), 1)

	def unload(self) -> None:
		with MLX_GPU_LOCK:
			if self._mx is not None:
				self._mx.clear_cache()


class AudioJevEngine:
	"""Lazy-loaded Apple Silicon MLX Qwen-Audio-3.1-Jev paralinguistic analyzer."""

	def __init__(self, model_id: str = "vanch007/Qwen-Audio-3.1-Jev-MLX-4bit") -> None:
		self.model_id = model_id
		self.available = importlib.util.find_spec("mlx_qwen_audio_jev") is not None
		self.loaded = False
		self.last_used_at = time.monotonic()
		self.last_error: str | None = None
		self._model: Any = None
		self._mx: Any = None
		self._loaded_vram_delta_mb = 0.0

	def _ensure_loaded_locked(self) -> None:
		if self._model is not None:
			return
		if not self.available:
			raise RuntimeError("mlx-qwen-audio-jev is not installed in sidecar venv")
		import mlx.core as mx
		from mlx_qwen_audio_jev import JevModel

		self._mx = mx
		before_mb = float(mx.get_active_memory()) / (1024 * 1024)
		try:
			model = JevModel(self.model_id, local_files_only=True)
		except Exception:
			model = JevModel(self.model_id, local_files_only=False)
		after_mb = float(mx.get_active_memory()) / (1024 * 1024)
		self._model = model
		self._loaded_vram_delta_mb = max(0.0, round(after_mb - before_mb, 1))
		self.loaded = True
		self.last_used_at = time.monotonic()
		self.last_error = None

	def analyze_wav_slice(
		self,
		wav_path: str,
		start_ms: int,
		end_ms: int,
		profile: str = "full",
	) -> TurnParalinguisticResult:
		t0 = time.perf_counter()
		audio, sr = extract_wav_clip(wav_path, start_ms, end_ms, max_clip_sec=12.0)
		with tempfile.TemporaryDirectory(prefix="roso-jev-") as td:
			clip_path = str(Path(td) / "turn.wav")
			sf.write(clip_path, audio, sr)
			with MLX_GPU_LOCK:
				try:
					self._ensure_loaded_locked()
					r_emo = self._model.predict(
						audio=clip_path,
						task="choice",
						question="What is the dominant emotional tone of the speech in audio_0?",
						criteria=AUDIO_JEV_EMOTIONS,
					)["answers"]["q1"]
					r_conflict = self._model.predict(
						audio=clip_path,
						task="noul",
						question="Is the speaker arguing, confronting someone, or expressing frustration?",
					)["answers"]["q1"]

					lang_choice: str | None = None
					lang_conf: float | None = None
					if profile == "full":
						r_lang = self._model.predict(
							audio=clip_path,
							task="choice",
							question="What language is spoken in audio_0?",
							criteria=AUDIO_JEV_LANGUAGES,
						)["answers"]["q1"]
						lang_choice = str(r_lang["choice"])
						lang_conf = float(r_lang["probabilities"].get(lang_choice, 0.0))

					self.last_used_at = time.monotonic()
					self.last_error = None
				except Exception as exc:
					self.last_error = str(exc)
					raise

		emo_label = str(r_emo["choice"])
		emo_code = AUDIO_JEV_EMOTION_CODES.get(emo_label, "calm")
		emo_conf = float(r_emo["probabilities"].get(emo_label, 0.0))
		conflict_score = float(r_conflict.get("noul", 0.0))

		return TurnParalinguisticResult(
			emotion=emo_code,
			emotion_label=emo_label,
			emotion_confidence=emo_conf,
			conflict_score=conflict_score,
			language=lang_choice,
			language_confidence=lang_conf,
			latency_ms=max(1, int(round((time.perf_counter() - t0) * 1000))),
			model=self.model_id,
		)

	def vram_mb(self) -> float:
		if not self.loaded:
			return 0.0
		return self._loaded_vram_delta_mb

	def unload(self) -> None:
		with MLX_GPU_LOCK:
			if self._model is not None:
				self._model = None
				self.loaded = False
				self._loaded_vram_delta_mb = 0.0
				gc.collect()
				if self._mx is not None:
					self._mx.clear_cache()
