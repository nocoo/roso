from __future__ import annotations

from dataclasses import dataclass, field
import numpy as np


@dataclass(frozen=True)
class SpeakerMergeEvent:
	from_speaker: str
	into_speaker: str
	similarity: float


@dataclass
class _SpeakerRecord:
	global_id: str
	order: int
	prototypes: list[np.ndarray] = field(default_factory=list)
	frame_count: int = 0

	@property
	def mean_embedding(self) -> np.ndarray:
		if not self.prototypes:
			return np.zeros(1, dtype=np.float32)
		stacked = np.mean(self.prototypes, axis=0)
		norm = float(np.linalg.norm(stacked))
		return stacked / norm if norm > 1e-8 else stacked


def _l2_normalize(vec: np.ndarray) -> np.ndarray | None:
	arr = np.asarray(vec, dtype=np.float32).reshape(-1)
	norm = float(np.linalg.norm(arr))
	if arr.size == 0 or norm <= 1e-8 or not np.isfinite(norm):
		return None
	return arr / norm


class GlobalSpeakerRegistry:
	"""Maps ephemeral local diarization slot IDs to stable session-long speaker labels.

	Uses dual raw + session-centered multi-prototype cosine similarity so that:
	1. Dramatic vocal shifts (e.g. calm <-> shouting) stay attached to the same global speaker.
	2. Local Nemotron streaming state can safely reset after ~45m or 8 slots without losing IDs.
	"""

	def __init__(
		self,
		prefix: str = "远端",
		raw_threshold: float = 0.89,
		single_speaker_raw_threshold: float = 0.92,
		centered_threshold: float = 0.35,
		min_frames: int = 12,
		max_prototypes: int = 4,
	) -> None:
		self.prefix = prefix
		self.raw_threshold = raw_threshold
		self.single_speaker_raw_threshold = single_speaker_raw_threshold
		self.centered_threshold = centered_threshold
		self.min_frames = min_frames
		self.max_prototypes = max(1, max_prototypes)
		self._next_seq = 1
		self._local_to_global: dict[int, str] = {}
		self._records: dict[str, _SpeakerRecord] = {}
		self._provisional_ids: set[str] = set()

	def resolve_local(self, local_id: int) -> str:
		existing = self._local_to_global.get(local_id)
		if existing is not None:
			return existing
		global_id = f"{self.prefix}-{self._next_seq}"
		order = self._next_seq
		self._next_seq += 1
		self._local_to_global[local_id] = global_id
		self._records[global_id] = _SpeakerRecord(global_id=global_id, order=order)
		self._provisional_ids.add(global_id)
		return global_id

	def reset_local_map(self) -> None:
		"""Clear local slot mappings when underlying streaming diarizer resets its cache."""
		self._local_to_global.clear()

	def global_speaker_ids(self) -> list[str]:
		return [r.global_id for r in sorted(self._records.values(), key=lambda r: r.order)]

	def _best_match(
		self,
		emb: np.ndarray,
		exclude_global_id: str | None = None,
		only_earlier_than_order: int | None = None,
	) -> tuple[_SpeakerRecord | None, float]:
		populated = [
			rec
			for rec in self._records.values()
			if rec.prototypes
			and rec.global_id != exclude_global_id
			and (only_earlier_than_order is None or rec.order < only_earlier_than_order)
		]
		if not populated:
			return None, -1.0

		all_populated = [rec for rec in self._records.values() if rec.prototypes]
		use_centered = len(all_populated) >= 2
		session_mean = (
			np.mean([rec.mean_embedding for rec in all_populated], axis=0) if use_centered else None
		)

		best_rec: _SpeakerRecord | None = None
		best_score = -1.0
		for rec in populated:
			raw_cos = max(float(np.dot(emb, proto)) for proto in rec.prototypes)
			if not use_centered:
				if raw_cos >= self.single_speaker_raw_threshold and raw_cos > best_score:
					best_rec = rec
					best_score = raw_cos
				continue

			assert session_mean is not None
			c_emb = emb - session_mean
			c_emb_norm = float(np.linalg.norm(c_emb))
			if c_emb_norm <= 1e-8:
				continue
			c_emb = c_emb / c_emb_norm

			centered_cos = -1.0
			for proto in rec.prototypes:
				c_proto = proto - session_mean
				c_proto_norm = float(np.linalg.norm(c_proto))
				if c_proto_norm <= 1e-8:
					continue
				score = float(np.dot(c_emb, c_proto / c_proto_norm))
				if score > centered_cos:
					centered_cos = score

			if raw_cos >= self.raw_threshold and centered_cos >= self.centered_threshold:
				if raw_cos > best_score:
					best_rec = rec
					best_score = raw_cos

		return best_rec, best_score

	def _update_record_prototypes(self, rec: _SpeakerRecord, emb: np.ndarray, frames_count: int) -> None:
		if not rec.prototypes:
			rec.prototypes.append(emb.copy())
		else:
			sims = [float(np.dot(emb, p)) for p in rec.prototypes]
			best_idx = int(np.argmax(sims))
			if sims[best_idx] < 0.965 and len(rec.prototypes) < self.max_prototypes:
				rec.prototypes.append(emb.copy())
			else:
				blended = 0.96 * rec.prototypes[best_idx] + 0.04 * emb
				normed = _l2_normalize(blended)
				if normed is not None:
					rec.prototypes[best_idx] = normed
		rec.frame_count += frames_count

	def observe_local_speaker(
		self,
		local_id: int,
		embedding: np.ndarray,
		frames_count: int,
	) -> tuple[str, SpeakerMergeEvent | None]:
		emb = _l2_normalize(embedding)
		if emb is None or frames_count < self.min_frames:
			return self.resolve_local(local_id), None

		current_id = self._local_to_global.get(local_id)
		if current_id is None:
			matched, _ = self._best_match(emb)
			if matched is not None:
				self._local_to_global[local_id] = matched.global_id
				self._update_record_prototypes(matched, emb, frames_count)
				return matched.global_id, None
			new_id = self.resolve_local(local_id)
			self._provisional_ids.discard(new_id)
			self._update_record_prototypes(self._records[new_id], emb, frames_count)
			return new_id, None

		current_rec = self._records[current_id]
		matched, sim = self._best_match(
			emb,
			exclude_global_id=current_id,
			only_earlier_than_order=current_rec.order,
		)
		if matched is not None:
			for lid, gid in list(self._local_to_global.items()):
				if gid == current_id:
					self._local_to_global[lid] = matched.global_id
			self._update_record_prototypes(matched, emb, frames_count)
			self._records.pop(current_id, None)
			self._provisional_ids.discard(current_id)
			return matched.global_id, SpeakerMergeEvent(
				from_speaker=current_id,
				into_speaker=matched.global_id,
				similarity=round(sim, 4),
			)
		self._provisional_ids.discard(current_id)

		self._update_record_prototypes(current_rec, emb, frames_count)
		return current_id, None
