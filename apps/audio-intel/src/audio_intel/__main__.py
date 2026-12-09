from __future__ import annotations

import argparse
import os
import uvicorn

from .engines import DiarizationEngine, MockDiarizationEngine, NemotronDiarizationEngine
from .server import create_app


def main() -> None:
	parser = argparse.ArgumentParser(description="Rosō local MLX audio intelligence sidecar")
	parser.add_argument("--host", default=os.environ.get("ROSO_AUDIO_INTEL_HOST", "127.0.0.1"))
	parser.add_argument("--port", type=int, default=int(os.environ.get("ROSO_AUDIO_INTEL_PORT", "57068")))
	parser.add_argument("--profile", default=os.environ.get("ROSO_AUDIO_INTEL_PROFILE", "diarization"))
	parser.add_argument(
		"--diarization-model",
		default=os.environ.get(
			"ROSO_DIARIZATION_MODEL",
			"mlx-community/Nemotron-3-Diarization-8bit",
		),
	)
	parser.add_argument(
		"--audio-jev-model",
		default=os.environ.get(
			"ROSO_AUDIO_JEV_MODEL",
			"vanch007/Qwen-Audio-3.1-Jev-MLX-4bit",
		),
	)
	parser.add_argument(
		"--idle-unload-sec",
		type=int,
		default=int(os.environ.get("ROSO_AUDIO_INTEL_IDLE_SEC", "600")),
	)
	parser.add_argument("--mock", action="store_true")
	args = parser.parse_args()

	engine: DiarizationEngine
	if args.mock or os.environ.get("ROSO_AUDIO_INTEL_MOCK") == "1":
		engine = MockDiarizationEngine()
	else:
		nemotron = NemotronDiarizationEngine(model_id=args.diarization_model)
		nemotron.load()
		engine = nemotron

	app = create_app(
		engine=engine,
		profile=args.profile,
		audio_jev_model=args.audio_jev_model,
		idle_unload_sec=args.idle_unload_sec,
	)
	uvicorn.run(app, host=args.host, port=args.port, log_level="warning")


if __name__ == "__main__":
	main()
