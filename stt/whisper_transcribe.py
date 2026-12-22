#!/usr/bin/env python3
"""Local STT command for Hermes (HERMES_LOCAL_STT_COMMAND).

Usage: whisper_transcribe.py <input_audio> <output_dir> [language] [model]
Writes the transcript to <output_dir>/transcript.txt (Hermes reads the first *.txt).

Runs inside the project's own venv (see scripts/setup-linux-deps.sh); the model is
served from stt/models so transcription never needs the network.
"""
import os
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
CACHE_DIR = HERE / "models"
os.environ.setdefault("HF_HOME", str(CACHE_DIR.parent))
os.environ.setdefault("HF_HUB_CACHE", str(CACHE_DIR))
os.environ.setdefault("HF_HUB_OFFLINE", "1")
os.environ.pop("http_proxy", None)
os.environ.pop("https_proxy", None)


def resolve_model(requested: str) -> str:
    """Fall back to a model that is actually cached (offline, no downloads)."""
    if list(CACHE_DIR.glob(f"models--*faster-whisper-{requested}/snapshots/*")):
        return requested
    for candidate in ("small", "base", "tiny"):
        if list(CACHE_DIR.glob(f"models--*faster-whisper-{candidate}/snapshots/*")):
            return candidate
    return requested


def main() -> int:
    if len(sys.argv) < 3:
        print("usage: whisper_transcribe.py <input_audio> <output_dir> [language] [model]", file=sys.stderr)
        return 2
    audio = sys.argv[1]
    out_dir = Path(sys.argv[2])
    language = (sys.argv[3] if len(sys.argv) > 3 else "").strip()
    requested = (sys.argv[4] if len(sys.argv) > 4 else "").strip() or "small"

    from faster_whisper import WhisperModel

    model = WhisperModel(resolve_model(requested), device="cpu", compute_type="int8", cpu_threads=4)
    segments, info = model.transcribe(
        audio,
        language=language or None,
        beam_size=2,
        vad_filter=True,
        initial_prompt="以下是普通话简体中文语音，请准确转写为简体中文，包含标点。",
    )
    text = "".join(segment.text for segment in segments).strip()
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / "transcript.txt").write_text(text, encoding="utf-8")
    print(f"lang={info.language} text={text}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
