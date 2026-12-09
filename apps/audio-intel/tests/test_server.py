import struct
import unittest
import numpy as np
from starlette.testclient import TestClient

from audio_intel.engines import MockDiarizationEngine, mark_segment_overlaps
from audio_intel.server import create_app, decode_pcm_binary_frame


def pack_pcm_frame(offset_ms: int, amp: float, duration_ms: int = 320, sr: int = 16000) -> bytes:
	n = int(sr * duration_ms / 1000)
	t = np.arange(n, dtype=np.float32)
	wave = np.sin(2.0 * np.pi * 440.0 * t / sr) * amp
	i16 = np.clip(wave * 32767.0, -32768, 32767).astype("<i2")
	return struct.pack("<Q", offset_ms) + i16.tobytes()


class TestAudioIntelServer(unittest.TestCase):
	def test_binary_frame_decoder_and_overlap_marker(self) -> None:
		self.assertIsNone(decode_pcm_binary_frame(b"short"))
		frame = pack_pcm_frame(1250, 0.25, duration_ms=100)
		decoded = decode_pcm_binary_frame(frame)
		self.assertIsNotNone(decoded)
		assert decoded is not None
		offset_ms, pcm = decoded
		self.assertEqual(offset_ms, 1250)
		self.assertEqual(pcm.size, 1600)

		marked = mark_segment_overlaps([(0, 1000, 0), (800, 1500, 1), (2000, 2500, 0)])
		self.assertTrue(marked[0].overlap)
		self.assertTrue(marked[1].overlap)
		self.assertFalse(marked[2].overlap)

	def test_health_unload_and_ws_diarization_contract(self) -> None:
		engine = MockDiarizationEngine()
		app = create_app(engine=engine, profile="diarization")
		client = TestClient(app)

		health = client.get("/health")
		self.assertEqual(health.status_code, 200)
		body = health.json()
		self.assertTrue(body["ok"])
		self.assertEqual(body["profile"], "diarization")
		self.assertTrue(body["diarization"]["ready"])
		self.assertEqual(body["diarization"]["model"], "mock-nemotron-diar")

		unload = client.post("/api/unload")
		self.assertEqual(unload.status_code, 200)
		self.assertTrue(unload.json()["ok"])

		received: list[dict] = []
		with client.websocket_connect("/ws/diarize/mtg-1?track=remote&sampleRate=16000&prefix=远端") as ws:
			# Speaker 0 (amp 0.25) -> 远端-1
			ws.send_bytes(pack_pcm_frame(0, 0.25, 320))
			received.append(ws.receive_json())  # diar_segment
			received.append(ws.receive_json())  # speaker_active

			# Speaker 1 (amp 0.55) for 2 chunks (640ms >= 450ms) -> 远端-2 + speaker_change
			ws.send_bytes(pack_pcm_frame(320, 0.55, 320))
			received.append(ws.receive_json())  # diar_segment
			ws.send_bytes(pack_pcm_frame(640, 0.55, 320))
			received.append(ws.receive_json())  # diar_segment
			received.append(ws.receive_json())  # speaker_change
			received.append(ws.receive_json())  # speaker_active

			# Speaker 2 (amp 0.85, same voiceprint as Speaker 0!) -> auto-matched to 远端-1!
			ws.send_bytes(pack_pcm_frame(960, 0.85, 500))
			received.append(ws.receive_json())  # diar_segment (mapped to 远端-1)
			received.append(ws.receive_json())  # speaker_change (远端-2 -> 远端-1)
			received.append(ws.receive_json())  # speaker_active

			ws.send_json({"type": "flush"})
			received.append(ws.receive_json())  # flushed
			ws.send_json({"type": "reset"})
			received.append(ws.receive_json())  # reset_ok

		switches = [e for e in received if e["type"] == "speaker_change"]
		self.assertEqual(len(switches), 2)
		self.assertEqual((switches[0]["fromSpeaker"], switches[0]["toSpeaker"]), ("远端-1", "远端-2"))
		self.assertEqual((switches[1]["fromSpeaker"], switches[1]["toSpeaker"]), ("远端-2", "远端-1"))
		self.assertTrue(any(e["type"] == "flushed" for e in received))
		self.assertTrue(any(e["type"] == "reset_ok" for e in received))


if __name__ == "__main__":
	unittest.main()
