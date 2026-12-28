"""Is this you talking? A small speaker-recognition model (WeSpeaker CAM++, ONNX Runtime on the CPU) turns a clip
into a voice print; the gate compares it with the enrollment print. Other people's voices are thrown away on the spot.

Same method as the app's Voice Capture (src/shared/voiceprint.ts): Kaldi 80-band log-mel features with the per-clip
mean taken off. The app and these scripts share ~/.updraft/capture/enrollment.json, tagged with METHOD.
(sherpa-onnx's own extractor skips the mean step and separated voices much worse in a Nov 2026 test:
same-voice low 0.36 vs different-voice high 0.87, against 0.58 vs 0.57 with it.)
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from common import ENROLL_FILE, SPEAKER_MODEL, SPEAKER_MODEL_URL  # noqa: E402

SAMPLE_RATE = 16000


METHOD = "campp-fbank-cmn-v1"


class SpeakerGate:
    def __init__(self, threshold: float = 0.6):
        if not SPEAKER_MODEL.exists():
            raise SystemExit(
                f"Speaker model missing.\nDownload {SPEAKER_MODEL_URL}\ninto {SPEAKER_MODEL.parent}\n"
                "(about 25 MB; it runs on the CPU and never goes online)."
            )
        import onnxruntime as ort  # imported here so the other scripts don't need it

        opts = ort.SessionOptions()
        opts.intra_op_num_threads = 2
        self.session = ort.InferenceSession(str(SPEAKER_MODEL), sess_options=opts, providers=["CPUExecutionProvider"])
        self.threshold = threshold
        self.enrolled: np.ndarray | None = None
        if ENROLL_FILE.exists():
            e = json.loads(ENROLL_FILE.read_text())
            if e.get("method") == METHOD:
                self.enrolled = np.asarray(e["embedding"], dtype=np.float32)
            else:
                print("Your saved voice was made the old way. Teach it your voice again (in Updraft or capture_enroll.py).")

    def embed(self, pcm: np.ndarray) -> np.ndarray:
        """pcm: float32 mono at 16 kHz, -1..1."""
        import kaldi_native_fbank as knf

        o = knf.FbankOptions()
        o.frame_opts.dither = 0
        o.mel_opts.num_bins = 80
        fb = knf.OnlineFbank(o)
        fb.accept_waveform(SAMPLE_RATE, (pcm.astype(np.float32) * 32768).tolist())
        fb.input_finished()
        feats = np.array([fb.get_frame(i) for i in range(fb.num_frames_ready)], dtype=np.float32)
        feats -= feats.mean(axis=0, keepdims=True)
        e = self.session.run(None, {"feats": feats[None]})[0][0]
        return e / (np.linalg.norm(e) + 1e-8)

    def score(self, pcm: np.ndarray) -> float:
        if self.enrolled is None:
            raise SystemExit("No enrollment yet. Run training\\capture\\capture_enroll.py first.")
        return float(np.dot(self.embed(pcm), self.enrolled))

    def is_me(self, pcm: np.ndarray) -> tuple[bool, float]:
        s = self.score(pcm)
        return (s >= self.threshold, s)

    @staticmethod
    def save_enrollment(embeddings: list[np.ndarray], note: str) -> int:
        """Merges with any earlier enrollment (every take is kept), so a second mic broadens the print instead of
        replacing it. Returns the total number of takes."""
        takes: list[list[float]] = []
        notes: list[str] = []
        if ENROLL_FILE.exists():
            old = json.loads(ENROLL_FILE.read_text())
            takes = old.get("takes", []) if old.get("method") == METHOD else []
            notes = old.get("notes", [])
        takes += [e.tolist() for e in embeddings]
        notes.append(note)
        mean = np.mean(np.asarray(takes, dtype=np.float32), axis=0)
        mean = mean / (np.linalg.norm(mean) + 1e-8)
        ENROLL_FILE.parent.mkdir(parents=True, exist_ok=True)
        ENROLL_FILE.write_text(json.dumps({"embedding": mean.tolist(), "takes": takes, "clips": len(takes), "notes": notes, "method": METHOD}))
        return len(takes)
