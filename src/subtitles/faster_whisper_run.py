#!/usr/bin/env python3
"""Lightweight faster-whisper CLI runner for MewPocket subtitles.

Outputs JSON on stdout:
  { "language": "en", "duration": 120.5, "speech_seconds": 85.2, "words": [...] }
"""
import argparse
import json
import os
import sys


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--input", required=True)
    p.add_argument("--lang", default="")
    p.add_argument("--model", default=os.environ.get("WHISPER_MODEL", "base"))
    p.add_argument("--threads", type=int, default=max(1, (os.cpu_count() or 2)))
    args = p.parse_args()

    os.environ.setdefault("HF_HUB_DISABLE_PROGRESS_BARS", "1")
    import wave  # noqa: PLC0415
    import numpy as np  # noqa: PLC0415
    from faster_whisper import WhisperModel  # noqa: PLC0415

    # Read 16 kHz mono PCM WAV directly via stdlib wave + numpy so we never hit
    # PyAV's removed `metadata_errors` kwarg across PyAV 14+/17+ releases.
    audio_input = args.input
    if args.input.lower().endswith(".wav"):
        with wave.open(args.input, "rb") as wf:
            if wf.getnframes() == 0:
                sys.stdout.write(json.dumps({
                    "language": args.lang.strip().lower() if args.lang and args.lang.strip().lower() not in ("", "auto") else "und",
                    "duration": 0,
                    "speech_seconds": 0,
                    "words": [],
                }))
                return
            if wf.getnchannels() == 1 and wf.getsampwidth() == 2 and wf.getframerate() == 16000:
                pcm = wf.readframes(wf.getnframes())
                audio_input = np.frombuffer(pcm, dtype=np.int16).astype(np.float32) / 32768.0

    compute_type = os.environ.get("WHISPER_COMPUTE_TYPE", "int8")
    model = WhisperModel(
        args.model,
        device="cpu",
        compute_type=compute_type,
        cpu_threads=max(1, args.threads),
        download_root=os.environ.get("WHISPER_CACHE_DIR") or None,
    )
    lang_arg = args.lang.strip().lower() if args.lang else None
    if lang_arg in ("", "auto", "und"):
        lang_arg = None

    segments, info = model.transcribe(
        audio_input,
        language=lang_arg,
        beam_size=1,
        vad_filter=True,
        vad_parameters={"min_silence_duration_ms": 500},
        word_timestamps=True,
    )

    words = []
    speech_seconds = 0.0
    for seg in segments:
        seg_dur = max(0.0, float(seg.end or 0) - float(seg.start or 0))
        speech_seconds += seg_dur
        if getattr(seg, "words", None):
            for w in seg.words:
                txt = (w.word or "").strip()
                if not txt:
                    continue
                words.append({
                    "word": txt,
                    "start": round(float(w.start or 0), 3),
                    "end": round(float(w.end or 0), 3),
                })
        else:
            txt = (seg.text or "").strip()
            if txt:
                words.append({
                    "word": txt,
                    "start": round(float(seg.start or 0), 3),
                    "end": round(float(seg.end or 0), 3),
                })

    out = {
        "language": getattr(info, "language", None) or (lang_arg or "und"),
        "duration": round(float(getattr(info, "duration", 0) or 0), 2),
        "speech_seconds": round(speech_seconds, 2),
        "words": words,
    }
    sys.stdout.write(json.dumps(out))


if __name__ == "__main__":
    main()
