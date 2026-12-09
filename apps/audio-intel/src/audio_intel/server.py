from __future__ import annotations

import asyncio
import json
import struct
import time
from typing import Any

import numpy as np
from starlette.applications import Starlette
from starlette.requests import Request
from starlette.responses import JSONResponse
from starlette.routing import Route, WebSocketRoute
from starlette.websockets import WebSocket, WebSocketDisconnect

from .engines import DiarizationEngine, EngineFeedResult
from .speaker_registry import GlobalSpeakerRegistry
from .turn_tracker import DiarizationTurnTracker, DiarizedSegment


def decode_pcm_binary_frame(payload: bytes) -> tuple[int, np.ndarray] | None:
	"""Decode [uint64 LE offsetMs][Int16LE PCM] frame into (offset_ms, float32 audio in [-1, 1])."""
	if len(payload) < 10:
		return None
	(offset_ms,) = struct.unpack_from("<Q", payload, 0)
	pcm_bytes = payload[8:]
	usable = len(pcm_bytes) - (len(pcm_bytes) % 2)
	if usable <= 0:
		return None
	pcm_i16 = np.frombuffer(pcm_bytes[:usable], dtype="<i2")
	pcm_f32 = pcm_i16.astype(np.float32) / 32768.0
	return int(offset_ms), pcm_f32


class AudioIntelRuntime:
	def __init__(
		self,
		engine: DiarizationEngine,
		profile: str = "diarization",
		audio_jev_model: str = "vanch007/Qwen-Audio-3.1-Jev-MLX-4bit",
		idle_unload_sec: int = 600,
	) -> None:
		self.engine = engine
		self.profile = profile
		self.audio_jev_model = audio_jev_model
		self.idle_unload_sec = max(0, idle_unload_sec)
		self.active_sessions: set[str] = set()
		self.last_activity_at = time.monotonic()

	def touch(self) -> None:
		self.last_activity_at = time.monotonic()

	def health_payload(self) -> dict[str, Any]:
		return {
			"ok": True,
			"profile": self.profile,
			"diarization": {
				"ready": bool(self.engine.ready),
				"model": self.engine.model_id,
				"activeSessions": len(self.active_sessions),
				"vramMb": self.engine.vram_mb(),
			},
			"audioJev": {
				"ready": False,
				"model": self.audio_jev_model,
				"loaded": False,
				"vramMb": 0.0,
			},
		}


def _process_engine_result(
	result: EngineFeedResult,
	registry: GlobalSpeakerRegistry,
	tracker: DiarizationTurnTracker,
) -> list[dict[str, Any]]:
	out_events: list[dict[str, Any]] = []

	for emb_sample in result.embeddings:
		_, merge_ev = registry.observe_local_speaker(
			emb_sample.local_speaker,
			emb_sample.embedding,
			emb_sample.frame_count,
		)
		if merge_ev is not None:
			tracker.remap_speaker(merge_ev.from_speaker, merge_ev.into_speaker)
			out_events.append(
				{
					"type": "speaker_merged",
					"fromSpeaker": merge_ev.from_speaker,
					"intoSpeaker": merge_ev.into_speaker,
					"similarity": merge_ev.similarity,
				}
			)

	diarized = [
		DiarizedSegment(
			start_ms=seg.start_ms,
			end_ms=seg.end_ms,
			local_speaker=seg.local_speaker,
			global_speaker=registry.resolve_local(seg.local_speaker),
			overlap=seg.overlap,
		)
		for seg in result.segments
	]
	out_events.extend(tracker.ingest(diarized))

	if result.local_state_reset:
		registry.reset_local_map()

	return out_events


def create_app(
	engine: DiarizationEngine,
	profile: str = "diarization",
	audio_jev_model: str = "vanch007/Qwen-Audio-3.1-Jev-MLX-4bit",
	idle_unload_sec: int = 600,
) -> Starlette:
	runtime = AudioIntelRuntime(
		engine=engine,
		profile=profile,
		audio_jev_model=audio_jev_model,
		idle_unload_sec=idle_unload_sec,
	)

	async def health(_request: Request) -> JSONResponse:
		return JSONResponse(runtime.health_payload())

	async def unload(_request: Request) -> JSONResponse:
		engine.unload()
		return JSONResponse({"ok": True, "vramMb": engine.vram_mb()})

	async def ws_diarize(websocket: WebSocket) -> None:
		await websocket.accept()
		meeting_id = websocket.path_params.get("meeting_id", "default")
		sample_rate = int(websocket.query_params.get("sampleRate", "16000"))
		prefix = websocket.query_params.get("prefix", "远端").strip() or "远端"
		min_switch_ms = int(websocket.query_params.get("minSwitchMs", "450"))
		session_key = f"{meeting_id}:{id(websocket)}"

		runtime.active_sessions.add(session_key)
		runtime.touch()
		session = await asyncio.to_thread(engine.create_session, sample_rate)
		registry = GlobalSpeakerRegistry(prefix=prefix)
		tracker = DiarizationTurnTracker(min_switch_ms=min_switch_ms)

		try:
			while True:
				message = await websocket.receive()
				msg_type = message.get("type")
				if msg_type == "websocket.disconnect":
					break
				runtime.touch()

				raw_bytes = message.get("bytes")
				if raw_bytes is not None:
					decoded = decode_pcm_binary_frame(raw_bytes)
					if decoded is None:
						continue
					offset_ms, pcm_f32 = decoded
					result = await asyncio.to_thread(engine.feed_pcm, session, pcm_f32, offset_ms)
					for ev in _process_engine_result(result, registry, tracker):
						await websocket.send_json(ev)
					continue

				raw_text = message.get("text")
				if raw_text is not None:
					try:
						ctrl = json.loads(raw_text)
					except json.JSONDecodeError:
						continue
					action = ctrl.get("type")
					if action == "flush":
						result = await asyncio.to_thread(engine.flush, session)
						for ev in _process_engine_result(result, registry, tracker):
							await websocket.send_json(ev)
						await websocket.send_json({"type": "flushed"})
					elif action == "reset":
						session = await asyncio.to_thread(engine.create_session, sample_rate)
						registry.reset_local_map()
						await websocket.send_json({"type": "reset_ok"})
		except WebSocketDisconnect:
			pass
		finally:
			runtime.active_sessions.discard(session_key)
			runtime.touch()

	return Starlette(
		routes=[
			Route("/health", health, methods=["GET"]),
			Route("/api/unload", unload, methods=["POST"]),
			WebSocketRoute("/ws/diarize/{meeting_id}", ws_diarize),
		]
	)
