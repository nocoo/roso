import unittest

from audio_intel.turn_tracker import DiarizationTurnTracker, DiarizedSegment


class TestDiarizationTurnTracker(unittest.TestCase):
	def test_ignores_short_backchannels_and_emits_confirmed_switch(self) -> None:
		tracker = DiarizationTurnTracker(min_switch_ms=450)

		# Speaker 1 starts speaking
		ev1 = tracker.ingest(
			[DiarizedSegment(start_ms=0, end_ms=1000, local_speaker=0, global_speaker="远端-1")]
		)
		self.assertEqual(tracker.active_speaker, "远端-1")
		self.assertTrue(any(e["type"] == "speaker_active" and e["globalSpeaker"] == "远端-1" for e in ev1))
		self.assertFalse(any(e["type"] == "speaker_change" for e in ev1))

		# Short 250ms backchannel from Speaker 2 + overlapped interjection must NOT switch speaker
		ev2 = tracker.ingest(
			[
				DiarizedSegment(start_ms=1050, end_ms=1300, local_speaker=1, global_speaker="远端-2"),
				DiarizedSegment(
					start_ms=1300, end_ms=1900, local_speaker=1, global_speaker="远端-2", overlap=True
				),
				DiarizedSegment(start_ms=1900, end_ms=2400, local_speaker=0, global_speaker="远端-1"),
			]
		)
		self.assertEqual(tracker.active_speaker, "远端-1")
		self.assertFalse(any(e["type"] == "speaker_change" for e in ev2))

		# Sustained 600ms clean speech from Speaker 2 triggers confirmed speaker_change
		ev3 = tracker.ingest(
			[
				DiarizedSegment(start_ms=2500, end_ms=2800, local_speaker=1, global_speaker="远端-2"),
				DiarizedSegment(start_ms=2800, end_ms=3100, local_speaker=1, global_speaker="远端-2"),
			]
		)
		self.assertEqual(tracker.active_speaker, "远端-2")
		switches = [e for e in ev3 if e["type"] == "speaker_change"]
		self.assertEqual(len(switches), 1)
		self.assertEqual(switches[0]["fromSpeaker"], "远端-1")
		self.assertEqual(switches[0]["toSpeaker"], "远端-2")
		self.assertEqual(switches[0]["atMs"], 2500)

		# Remap active speaker on merge
		tracker.remap_speaker("远端-2", "远端-1")
		self.assertEqual(tracker.active_speaker, "远端-1")


if __name__ == "__main__":
	unittest.main()
