from __future__ import annotations

import asyncio
from collections import OrderedDict
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager
import json
import os
from pathlib import Path
import signal
import struct
import sys
import time
import traceback
from typing import Any

import numpy as np
from starlette.applications import Starlette
from starlette.requests import Request
from starlette.responses import JSONResponse
from starlette.routing import Route, WebSocketRoute
from starlette.websockets import WebSocket, WebSocketDisconnect

from .engines import (
	AudioJevAnalyzer,
	AudioJevEngine,
	DiarizationEngine,
	EngineFeedResult,
	MockAudioJevEngine,
	MockDiarizationEngine,
)
from .speaker_registry import GlobalSpeakerRegistry
from .turn_tracker import DiarizationTurnTracker, DiarizedSegment


def _log_stderr(msg: str) -> None:
	ts = time.strftime("%Y-%m-%d %H:%M:%S")
	print(f"[{ts}] [audio-intel] {msg}", file=sys.stderr, flush=True)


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
		jev_engine: AudioJevAnalyzer | None = None,
		profile: str = "diarization",
		audio_jev_model: str = "vanch007/Qwen-Audio-3.1-Jev-MLX-4bit",
		idle_unload_sec: int = 600,
	) -> None:
		self.engine = engine
		self.jev_engine = jev_engine
		self.profile = profile
		self.audio_jev_model = audio_jev_model
		self.idle_unload_sec = max(0, idle_unload_sec)
		self.active_sessions: set[str] = set()
		self.registries: OrderedDict[str, GlobalSpeakerRegistry] = OrderedDict()
		self.last_activity_at = time.monotonic()
		self.consecutive_diar_errors = 0
		self.last_diar_error: str | None = None

	def get_or_create_registry(self, key: str, prefix: str) -> GlobalSpeakerRegistry:
		existing = self.registries.get(key)
		if existing is not None:
			self.registries.move_to_end(key)
			existing.reset_local_map()
			return existing
		reg = GlobalSpeakerRegistry(prefix=prefix)
		self.registries[key] = reg
		while len(self.registries) > 16:
			self.registries.popitem(last=False)
		return reg

	def touch(self) -> None:
		self.last_activity_at = time.monotonic()

	def record_diar_ok(self) -> None:
		self.consecutive_diar_errors = 0
		self.last_diar_error = None

	def record_diar_error(self, message: str) -> None:
		self.consecutive_diar_errors += 1
		self.last_diar_error = message

	def health_payload(self) -> dict[str, Any]:
		diar_healthy = bool(self.engine.ready) and self.consecutive_diar_errors < 2
		jev_enabled = self.profile in ("lite", "full")
		jev_ready = bool(jev_enabled and self.jev_engine is not None and self.jev_engine.available)
		jev_loaded = bool(self.jev_engine is not None and self.jev_engine.loaded)
		jev_vram = float(self.jev_engine.vram_mb()) if self.jev_engine is not None else 0.0

		payload: dict[str, Any] = {
			"ok": diar_healthy,
			"profile": self.profile,
			"diarization": {
				"ready": diar_healthy,
				"model": self.engine.model_id,
				"activeSessions": len(self.active_sessions),
				"vramMb": self.engine.vram_mb(),
			},
			"audioJev": {
				"ready": jev_ready,
				"model": self.audio_jev_model,
				"loaded": jev_loaded,
				"vramMb": jev_vram,
			},
		}
		if not diar_healthy and self.last_diar_error:
			payload["error"] = self.last_diar_error
		elif self.jev_engine is not None and self.jev_engine.last_error:
			payload["audioJev"]["error"] = self.jev_engine.last_error
		return payload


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
	jev_engine: AudioJevAnalyzer | None = None,
	on_shutdown: Callable[[], None] | None = None,
	preload_engine: bool = False,
) -> Starlette:
	resolved_jev = jev_engine
	if resolved_jev is None and profile in ("lite", "full"):
		if isinstance(engine, MockDiarizationEngine):
			resolved_jev = MockAudioJevEngine(model_id=audio_jev_model)
		else:
			resolved_jev = AudioJevEngine(model_id=audio_jev_model)

	runtime = AudioIntelRuntime(
		engine=engine,
		jev_engine=resolved_jev,
		profile=profile,
		audio_jev_model=audio_jev_model,
		idle_unload_sec=idle_unload_sec,
	)

	# MLX Metal GPU streams are thread-local; pin every MLX call to one dedicated worker thread.
	mlx_executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="mlx-gpu")

	async def run_mlx(fn: Callable[..., Any], *args: Any) -> Any:
		loop = asyncio.get_running_loop()
		return await loop.run_in_executor(mlx_executor, fn, *args)

	@asynccontextmanager
	async def lifespan(_app: Starlette):
		if preload_engine and hasattr(engine, "load"):
			await run_mlx(engine.load)
		stop_event = asyncio.Event()

		async def idle_reaper() -> None:
			if runtime.idle_unload_sec <= 0 or runtime.jev_engine is None:
				return
			interval = min(30.0, max(1.0, runtime.idle_unload_sec / 4.0))
			while not stop_event.is_set():
				try:
					await asyncio.wait_for(stop_event.wait(), timeout=interval)
					break
				except TimeoutError:
					pass
				jev = runtime.jev_engine
				if jev is not None and jev.loaded:
					idle_for = time.monotonic() - jev.last_used_at
					if idle_for >= runtime.idle_unload_sec:
						_log_stderr(f"Auto-unloading Audio-Jev after {idle_for:.0f}s idle")
						await run_mlx(jev.unload)

		task = asyncio.create_task(idle_reaper())
		try:
			yield
		finally:
			stop_event.set()
			task.cancel()
			try:
				await task
			except asyncio.CancelledError:
				pass
			mlx_executor.shutdown(wait=False, cancel_futures=True)

	async def health(_request: Request) -> JSONResponse:
		payload = runtime.health_payload()
		return JSONResponse(payload, status_code=200 if payload["ok"] else 503)

	async def unload(_request: Request) -> JSONResponse:
		if runtime.jev_engine is not None:
			await run_mlx(runtime.jev_engine.unload)
		await run_mlx(engine.unload)
		return JSONResponse({"ok": True, "vramMb": engine.vram_mb()})

	async def shutdown(_request: Request) -> JSONResponse:
		_log_stderr("Received /api/shutdown request; exiting cleanly")
		if on_shutdown is not None:
			on_shutdown()
		else:
			loop = asyncio.get_running_loop()
			loop.call_later(0.05, lambda: os.kill(os.getpid(), signal.SIGTERM))
		return JSONResponse({"ok": True})

	async def analyze_turn(request: Request) -> JSONResponse:
		if runtime.profile not in ("lite", "full"):
			return JSONResponse(
				{"ok": False, "error": f"Audio-Jev disabled in profile '{runtime.profile}'"},
				status_code=400,
			)
		jev = runtime.jev_engine
		if jev is None or not jev.available:
			return JSONResponse(
				{"ok": False, "error": "Audio-Jev engine is unavailable (install extra 'jev')"},
				status_code=503,
			)
		try:
			body = await request.json()
		except Exception:
			return JSONResponse({"ok": False, "error": "Invalid JSON body"}, status_code=400)

		wav_path = str(body.get("wavPath") or "").strip()
		start_ms = int(body.get("startMs") or 0)
		end_ms = int(body.get("endMs") or 0)
		req_profile = str(body.get("profile") or runtime.profile)
		if req_profile not in ("lite", "full"):
			req_profile = runtime.profile

		if not wav_path or not Path(wav_path).is_file():
			return JSONResponse(
				{"ok": False, "error": f"WAV file not found: {wav_path}"},
				status_code=400,
			)
		if end_ms - start_ms < 800:
			return JSONResponse(
				{"ok": False, "error": "Turn clip too short (< 800ms)"},
				status_code=400,
			)

		runtime.touch()
		try:
			res = await run_mlx(
				jev.analyze_wav_slice,
				wav_path,
				start_ms,
				end_ms,
				req_profile,
			)
			return JSONResponse({"ok": True, "result": res.to_dict()})
		except Exception as exc:
			_log_stderr(f"Audio-Jev analyze-turn failed: {exc}\n{traceback.format_exc()}")
			return JSONResponse({"ok": False, "error": str(exc)}, status_code=500)

	async def ws_diarize(websocket: WebSocket) -> None:
		await websocket.accept()
		meeting_id = websocket.path_params.get("meeting_id", "default")
		sample_rate = int(websocket.query_params.get("sampleRate", "16000"))
		prefix = websocket.query_params.get("prefix", "远端").strip() or "远端"
		min_switch_ms = int(websocket.query_params.get("minSwitchMs", "450"))
		session_key = f"{meeting_id}:{id(websocket)}"

		runtime.active_sessions.add(session_key)
		runtime.touch()
		try:
			session = await run_mlx(engine.create_session, sample_rate)
		except Exception as exc:
			runtime.record_diar_error(str(exc))
			_log_stderr(f"Failed to create diarization session: {exc}\n{traceback.format_exc()}")
			await websocket.send_json({"type": "error", "message": str(exc)})
			await websocket.close(code=1011, reason="diarization init failed")
			runtime.active_sessions.discard(session_key)
			return

		registry = runtime.get_or_create_registry(f"{meeting_id}:{prefix}", prefix)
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
					try:
						result = await run_mlx(engine.feed_pcm, session, pcm_f32, offset_ms)
						runtime.record_diar_ok()
					except Exception as exc:
						runtime.record_diar_error(str(exc))
						_log_stderr(f"Diarization feed_pcm failed: {exc}\n{traceback.format_exc()}")
						await websocket.send_json({"type": "error", "message": str(exc)})
						await websocket.close(code=1011, reason="diarization inference failed")
						return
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
						try:
							result = await run_mlx(engine.flush, session)
							runtime.record_diar_ok()
						except Exception as exc:
							runtime.record_diar_error(str(exc))
							_log_stderr(f"Diarization flush failed: {exc}\n{traceback.format_exc()}")
							await websocket.send_json({"type": "error", "message": str(exc)})
							await websocket.close(code=1011, reason="diarization flush failed")
							return
						for ev in _process_engine_result(result, registry, tracker):
							await websocket.send_json(ev)
						await websocket.send_json({"type": "flushed"})
					elif action == "reset":
						session = await run_mlx(engine.create_session, sample_rate)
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
			Route("/api/analyze-turn", analyze_turn, methods=["POST"]),
			Route("/api/unload", unload, methods=["POST"]),
			Route("/api/shutdown", shutdown, methods=["POST"]),
			WebSocketRoute("/ws/diarize/{meeting_id}", ws_diarize),
		],
		lifespan=lifespan,
	)
