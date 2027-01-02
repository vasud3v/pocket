#!/usr/bin/env python3
"""Lightweight faster-whisper CLI runner for MewPocket subtitles.

Outputs JSON on stdout:
  {
    "language": "en",
    "source_language": "ja",
    "task": "translate",
    "duration": 120.5,
    "speech_seconds": 85.2,
    "words": [...]
  }
"""
import argparse
import json
import os
import sys


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--input", default="")
    p.add_argument("--batch-json", default="")
    p.add_argument("--lang", default="")
    p.add_argument("--task", default=os.environ.get("WHISPER_TASK", "translate"), choices=["translate", "transcribe"])
    p.add_argument("--model", default=os.environ.get("WHISPER_MODEL", "small"))
    p.add_argument("--threads", type=int, default=max(1, (os.cpu_count() or 2)))
    args = p.parse_args()

    if not args.input and not args.batch_json:
        p.error("one of --input or --batch-json is required")

    os.environ.setdefault("HF_HUB_DISABLE_PROGRESS_BARS", "1")
    cache_root = os.environ.get("WHISPER_CACHE_DIR") or os.environ.get("SUBTITLE_TMPDIR") or os.environ.get("MEWPOCKET_TMPDIR")
    if cache_root:
        os.environ.setdefault("HF_HOME", os.path.join(cache_root, "hf-cache"))
        os.environ.setdefault("HUGGINGFACE_HUB_CACHE", os.path.join(cache_root, "hf-cache", "hub"))
        os.environ.setdefault("XDG_CACHE_HOME", os.path.join(cache_root, "xdg-cache"))
        os.environ.setdefault("TORCH_HOME", os.path.join(cache_root, "torch-cache"))
    import wave  # noqa: PLC0415
    import numpy as np  # noqa: PLC0415
    from faster_whisper import WhisperModel  # noqa: PLC0415

    compute_type = os.environ.get("WHISPER_COMPUTE_TYPE", "int8")
    beam_size = max(1, int(os.environ.get("WHISPER_BEAM_SIZE", "5")))
    vad_threshold = float(os.environ.get("WHISPER_VAD_THRESHOLD", "0.25"))
    if args.task == "translate" and "turbo" in str(args.model or "").lower():
        sys.stderr.write(
            f"[faster_whisper_run] WARNING: model '{args.model}' is distilled without full translation data; "
            "use 'small', 'medium', or 'large-v3' for reliable English translation.\n"
        )
    model = WhisperModel(
        args.model,
        device="cpu",
        compute_type=compute_type,
        cpu_threads=max(1, args.threads),
        download_root=os.environ.get("WHISPER_CACHE_DIR") or None,
    )

    def process_one(input_path, raw_lang, raw_task):
        audio_input = input_path
        if input_path.lower().endswith(".wav"):
            with wave.open(input_path, "rb") as wf:
                if wf.getnframes() == 0:
                    la = raw_lang.strip().lower() if raw_lang else ""
                    return {
                        "language": "en" if raw_task == "translate" else (la if la not in ("", "auto") else "und"),
                        "source_language": "und",
                        "source_language_prob": 0.0,
                        "task": raw_task,
                        "duration": 0,
                        "speech_seconds": 0,
                        "words": [],
                    }
                if wf.getnchannels() == 1 and wf.getsampwidth() == 2 and wf.getframerate() == 16000:
                    pcm = wf.readframes(wf.getnframes())
                    audio_input = np.frombuffer(pcm, dtype=np.int16).astype(np.float32) / 32768.0

        lang_arg = raw_lang.strip().lower() if raw_lang else None
        if lang_arg in ("", "auto", "und"):
            lang_arg = None

        task = raw_task
        if task == "translate" and lang_arg == "en":
            task = "transcribe"

        def run_pass(use_vad, no_speech_thr):
            opts = dict(
                language=lang_arg,
                task=task,
                beam_size=beam_size,
                condition_on_previous_text=False,
                temperature=(0.0, 0.2, 0.4, 0.6),
                no_speech_threshold=no_speech_thr,
                log_prob_threshold=-1.2,
                compression_ratio_threshold=2.6,
                vad_filter=use_vad,
                word_timestamps=True,
            )
            if use_vad:
                opts["vad_parameters"] = {
                    "threshold": vad_threshold,
                    "min_speech_duration_ms": 100,
                    "min_silence_duration_ms": 700,
                    "speech_pad_ms": 500,
                }
            if task == "translate":
                opts["initial_prompt"] = (
                    "The following is an accurate English translation of all spoken dialogue."
                )
            segs, inf = model.transcribe(audio_input, **opts)
            out_words = []
            speech_secs = 0.0
            for seg in segs:
                no_speech_prob = float(getattr(seg, "no_speech_prob", 0.0) or 0.0)
                avg_logprob = float(getattr(seg, "avg_logprob", 0.0) or 0.0)
                if no_speech_prob > 0.85 and avg_logprob < -1.4:
                    continue
                seg_dur = max(0.0, float(seg.end or 0) - float(seg.start or 0))
                speech_secs += seg_dur
                if getattr(seg, "words", None):
                    for w in seg.words:
                        txt = (w.word or "").strip()
                        if not txt:
                            continue
                        ws = float(w.start or 0)
                        we = float(w.end or ws)
                        if we <= ws:
                            we = ws + 0.1
                        out_words.append({
                            "word": txt,
                            "start": round(ws, 3),
                            "end": round(we, 3),
                        })
                else:
                    txt = (seg.text or "").strip()
                    if txt:
                        out_words.append({
                            "word": txt,
                            "start": round(float(seg.start or 0), 3),
                            "end": round(float(seg.end or 0), 3),
                        })
            return out_words, speech_secs, inf

        words, speech_seconds, info = run_pass(True, 0.75)
        dur_val = float(getattr(info, "duration", 0) or 0)
        has_audio_energy = True
        try:
            if hasattr(audio_input, "size") and audio_input.size > 0:
                rms = float(np.sqrt(np.mean(np.square(audio_input))))
                has_audio_energy = rms > 0.004
        except Exception:
            has_audio_energy = True
        sparse_vad = dur_val > 60.0 and (speech_seconds / dur_val) < 0.05 and has_audio_energy
        if dur_val > 1.0 and has_audio_energy and (not words or sparse_vad):
            sys.stderr.write(
                f"[faster_whisper_run] VAD pass yielded {len(words)} word(s) "
                f"({speech_seconds:.1f}s/{dur_val:.1f}s); retrying with vad_filter=False\n"
            )
            fb_words, fb_speech, fb_info = run_pass(False, 0.85)
            if len(fb_words) > len(words):
                words, speech_seconds, info = fb_words, fb_speech, fb_info

        source_lang = getattr(info, "language", None) or (lang_arg or "und")
        source_prob = round(float(getattr(info, "language_probability", 0.0) or 0.0), 4)
        out_lang = "en" if task == "translate" else source_lang
        return {
            "language": out_lang,
            "source_language": source_lang,
            "source_language_prob": source_prob,
            "task": task,
            "duration": round(float(getattr(info, "duration", 0) or 0), 2),
            "speech_seconds": round(speech_seconds, 2),
            "words": words,
        }

    if args.batch_json:
        items = json.loads(args.batch_json)
        results = [
            process_one(
                item["input"],
                item.get("lang", args.lang),
                item.get("task", args.task),
            )
            for item in items
        ]
        sys.stdout.write(json.dumps({"results": results}))
    else:
        sys.stdout.write(json.dumps(process_one(args.input, args.lang, args.task)))


if __name__ == "__main__":
    main()
