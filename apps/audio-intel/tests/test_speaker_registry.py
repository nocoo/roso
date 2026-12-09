import unittest
import numpy as np

from audio_intel.speaker_registry import GlobalSpeakerRegistry


class TestGlobalSpeakerRegistry(unittest.TestCase):
	def test_separates_distinct_speakers_and_merges_split_slots(self) -> None:
		reg = GlobalSpeakerRegistry(prefix="远端", min_frames=12)

		# Speaker A and B establish distinct prototypes
		vec_a = np.array([1.0, 0.05, 0.0, 0.0], dtype=np.float32)
		vec_b = np.array([0.05, 1.0, 0.0, 0.0], dtype=np.float32)
		vec_c = np.array([0.0, 0.05, 1.0, 0.0], dtype=np.float32)

		gid_a, ev_a = reg.observe_local_speaker(0, vec_a, 24)
		gid_b, ev_b = reg.observe_local_speaker(1, vec_b, 24)
		gid_c, ev_c = reg.observe_local_speaker(2, vec_c, 24)
		self.assertEqual((gid_a, ev_a), ("远端-1", None))
		self.assertEqual((gid_b, ev_b), ("远端-2", None))
		self.assertEqual((gid_c, ev_c), ("远端-3", None))

		# Local slot 6 starts briefly (< min_frames) -> gets provisional 远端-4
		provisional = reg.resolve_local(6)
		self.assertEqual(provisional, "远端-4")

		# Once slot 6 accumulates >= 12 clean frames resembling Speaker A -> emits merge 远端-4 -> 远端-1
		vec_a_shift = np.array([0.99, 0.12, 0.0, 0.0], dtype=np.float32)
		merged_id, merge_ev = reg.observe_local_speaker(6, vec_a_shift, 16)
		self.assertEqual(merged_id, "远端-1")
		self.assertIsNotNone(merge_ev)
		assert merge_ev is not None
		self.assertEqual(merge_ev.from_speaker, "远端-4")
		self.assertEqual(merge_ev.into_speaker, "远端-1")
		self.assertGreaterEqual(merge_ev.similarity, 0.935)
		self.assertEqual(reg.resolve_local(6), "远端-1")
		self.assertEqual(reg.global_speaker_ids(), ["远端-1", "远端-2", "远端-3"])

	def test_retains_global_identities_across_local_state_reset(self) -> None:
		reg = GlobalSpeakerRegistry(prefix="远端", min_frames=12)
		vec_a = np.array([1.0, 0.0, 0.0, 0.0], dtype=np.float32)
		vec_b = np.array([0.0, 1.0, 0.0, 0.0], dtype=np.float32)

		self.assertEqual(reg.observe_local_speaker(0, vec_a, 20)[0], "远端-1")
		self.assertEqual(reg.observe_local_speaker(1, vec_b, 20)[0], "远端-2")

		# Simulate 45-minute Nemotron local cache recycle where local IDs swap
		reg.reset_local_map()
		gid_after_b, ev_b = reg.observe_local_speaker(0, vec_b, 20)
		gid_after_a, ev_a = reg.observe_local_speaker(1, vec_a, 20)
		self.assertEqual((gid_after_b, ev_b), ("远端-2", None))
		self.assertEqual((gid_after_a, ev_a), ("远端-1", None))

	def test_does_not_collapse_anisotropic_in_window_speakers(self) -> None:
		reg = GlobalSpeakerRegistry(prefix="远端", min_frames=12)
		# Two distinct active slots with high Conformer raw cosine (0.956) must stay separate
		vec_1 = np.array([0.98, 0.20, 0.0, 0.0], dtype=np.float32)
		vec_2 = np.array([0.88, 0.47, 0.05, 0.0], dtype=np.float32)
		raw_cos = float(np.dot(vec_1 / np.linalg.norm(vec_1), vec_2 / np.linalg.norm(vec_2)))
		self.assertGreater(raw_cos, 0.95)

		gid1, ev1 = reg.observe_local_speaker(0, vec_1, 24)
		gid2, ev2 = reg.observe_local_speaker(2, vec_2, 24)
		self.assertEqual((gid1, ev1), ("远端-1", None))
		self.assertEqual((gid2, ev2), ("远端-2", None))
		self.assertEqual(reg.global_speaker_ids(), ["远端-1", "远端-2"])

	def test_rejects_short_frames_and_zero_vectors(self) -> None:
		reg = GlobalSpeakerRegistry(prefix="参会者", min_frames=12)
		gid, ev = reg.observe_local_speaker(0, np.zeros(4, dtype=np.float32), 20)
		self.assertEqual((gid, ev), ("参会者-1", None))
		gid2, ev2 = reg.observe_local_speaker(1, np.array([1.0, 0.0, 0.0, 0.0]), 5)
		self.assertEqual((gid2, ev2), ("参会者-2", None))


if __name__ == "__main__":
	unittest.main()
