#!/usr/bin/env python3
"""Generate real speech fixtures for measuring live-caption accuracy.

espeak-ng gives us actual spoken audio, which is the only way to measure a
transcription pipeline honestly. Each clip is resampled to 16 kHz mono with a
windowed-sinc anti-alias filter, because that is exactly what the browser sends
and a naive decimation would distort the audio in a way the real client never
does.

Also produces the two negative cases that matter:

  silence.wav  - digital silence. Whisper is famous for inventing text on this
                 ("Thank you for watching", "Subtitles by ..."). The pipeline
                 must return no speech, not a hallucination.
  noise.wav    - low-level room noise. Same requirement.
"""
import json
import pathlib
import subprocess
import wave

import numpy as np

HERE = pathlib.Path(__file__).resolve().parent
OUT = HERE / "fixtures"
OUT.mkdir(exist_ok=True)

CLIPS = [
    # id, espeak voice, text, expected keywords (lower-case, matched loosely)
    ("en_meeting", "en-us",
     "Hello, I am calling about the meeting tomorrow morning at ten o'clock.",
     ["meeting", "tomorrow", "ten"]),
    ("en_numbers", "en-us",
     "The invoice number is four seven two nine, and the total is twelve thousand rupees.",
     ["invoice", "total"]),
    ("en_names", "en-us",
     "Please tell Abhishek that the Ahmedabad office will reopen on Monday.",
     ["abhishek", "ahmedabad", "monday"]),
    ("hi_meeting", "hi",
     "नमस्ते, मैं कल सुबह दस बजे की मीटिंग के बारे में बात कर रहा हूँ।",
     ["मीटिंग", "कल"]),
]


def read_wav(path):
    with wave.open(str(path)) as w:
        n, sr, ch = w.getnframes(), w.getframerate(), w.getnchannels()
        raw = w.readframes(n)
    a = np.frombuffer(raw, dtype="<i2").astype(np.float64) / 32768.0
    if ch > 1:
        a = a.reshape(-1, ch).mean(axis=1)
    return a, sr


def write_wav(path, samples, sr=16000):
    pcm = np.clip(samples, -1.0, 1.0)
    pcm = (pcm * 32767.0).astype("<i2")
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(sr)
        w.writeframes(pcm.tobytes())


def resample(x, sr_in, sr_out):
    """Band-limit, then resample. A plain index-pick (what the old client did)
    aliases everything above the new Nyquist back down into the speech band."""
    if sr_in == sr_out:
        return x
    cutoff = 0.45 * min(sr_in, sr_out) / sr_in
    n_taps = 129
    n = np.arange(n_taps) - (n_taps - 1) / 2.0
    h = np.sinc(2.0 * cutoff * n) * np.hamming(n_taps)
    h /= h.sum()
    y = np.convolve(x, h, mode="same")
    n_out = int(round(len(y) * sr_out / sr_in))
    t_out = np.arange(n_out) * (sr_in / sr_out)
    return np.interp(t_out, np.arange(len(y)), y)


def main():
    manifest = []
    for cid, voice, text, keywords in CLIPS:
        raw = OUT / f".{cid}.raw.wav"
        subprocess.run(
            ["espeak-ng", "-v", voice, "-s", "145", "-w", str(raw), text],
            check=True,
        )
        a, sr = read_wav(raw)
        # Trim leading/trailing silence so the clip is speech, like a VAD cut.
        env = np.abs(a)
        win = max(1, int(sr * 0.02))
        env = np.convolve(env, np.ones(win) / win, mode="same")
        thr = max(env.max() * 0.02, 1e-4)
        idx = np.where(env > thr)[0]
        if len(idx):
            a = a[max(0, idx[0] - int(sr * 0.05)): idx[-1] + int(sr * 0.05)]
        b = resample(a, sr, 16000)
        write_wav(OUT / f"{cid}.wav", b)
        raw.unlink()
        manifest.append({
            "id": cid, "voice": voice, "text": text, "keywords": keywords,
            "seconds": round(len(b) / 16000.0, 2),
        })

    # Negative cases.
    rng = np.random.default_rng(7)
    write_wav(OUT / "silence.wav", np.zeros(16000 * 2, dtype=np.float64))
    write_wav(OUT / "noise.wav", rng.normal(0, 0.0025, 16000 * 2))
    manifest.append({"id": "silence", "expect": "no-speech", "seconds": 2.0})
    manifest.append({"id": "noise", "expect": "no-speech", "seconds": 2.0})

    (OUT / "manifest.json").write_text(json.dumps(manifest, indent=2, ensure_ascii=False))
    for m in manifest:
        print(f"  {m['id']:14s} {m.get('seconds')}s")


if __name__ == "__main__":
    main()
