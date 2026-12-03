"""YAMNet sound-event model (Apache-2.0) on ONNX Runtime, CPU (docs/02 §4.2).

Front end re-implemented in numpy to match Google's yamnet/features.py exactly:
16 kHz mono → STFT (25 ms periodic Hann, 10 ms hop, 512-point FFT, magnitude) → 64 mel bands
125–7500 Hz (TF linear_to_mel_weight_matrix, HTK mel) → log(mel + 0.001) → patches of 96 frames
(0.96 s) every 48 frames (0.48 s). The network itself comes from tools/yamnet_to_onnx.py.

Streaming: `Stream.push(pcm)` returns finished patches as audio arrives, so an 8-h VOD never
sits in memory (docs/02 §13).
"""

from __future__ import annotations

import csv
from pathlib import Path

import numpy as np

SAMPLE_RATE = 16000
STFT_WIN = 400          # 0.025 s
STFT_HOP = 160          # 0.010 s
FFT_LEN = 512
MEL_BANDS = 64
MEL_MIN_HZ, MEL_MAX_HZ = 125.0, 7500.0
LOG_OFFSET = 0.001
PATCH_FRAMES = 96       # 0.96 s
PATCH_HOP_FRAMES = 48   # 0.48 s
PATCH_HOP_S = PATCH_HOP_FRAMES * STFT_HOP / SAMPLE_RATE                       # 0.48
PATCH_SPAN_S = ((PATCH_FRAMES - 1) * STFT_HOP + STFT_WIN) / SAMPLE_RATE       # 0.975
NUM_CLASSES = 521


def _hz_to_mel(f: np.ndarray | float) -> np.ndarray:
    return 1127.0 * np.log1p(np.asarray(f, dtype=np.float64) / 700.0)


def mel_matrix() -> np.ndarray:
    """tf.signal.linear_to_mel_weight_matrix(64, 257, 16000, 125, 7500) → [257, 64] float32."""
    bins = FFT_LEN // 2 + 1
    freqs = np.linspace(0.0, SAMPLE_RATE / 2.0, bins)[1:]          # DC row is zero
    spec_mel = _hz_to_mel(freqs)[:, None]
    edges = np.linspace(_hz_to_mel(MEL_MIN_HZ), _hz_to_mel(MEL_MAX_HZ), MEL_BANDS + 2)
    lower, center, upper = edges[:-2][None, :], edges[1:-1][None, :], edges[2:][None, :]
    w = np.maximum(0.0, np.minimum((spec_mel - lower) / (center - lower), (upper - spec_mel) / (upper - center)))
    return np.vstack([np.zeros((1, MEL_BANDS)), w]).astype(np.float32)


def hann_periodic(n: int) -> np.ndarray:
    return (0.5 - 0.5 * np.cos(2 * np.pi * np.arange(n) / n)).astype(np.float32)


_WINDOW = hann_periodic(STFT_WIN)
_MEL = mel_matrix()


def log_mel(pcm: np.ndarray) -> np.ndarray:
    """Complete STFT frames of `pcm` → [frames, 64] float32 (no padding, like tf.signal.stft)."""
    pcm = np.ascontiguousarray(pcm, dtype=np.float32)
    if pcm.size < STFT_WIN:
        return np.zeros((0, MEL_BANDS), np.float32)
    n = 1 + (pcm.size - STFT_WIN) // STFT_HOP
    frames = np.lib.stride_tricks.as_strided(pcm, (n, STFT_WIN), (STFT_HOP * 4, 4), writeable=False)
    mag = np.abs(np.fft.rfft(frames * _WINDOW, n=FFT_LEN)).astype(np.float32)
    return np.log(mag @ _MEL + LOG_OFFSET).astype(np.float32)


def pad_waveform(pcm: np.ndarray) -> np.ndarray:
    """yamnet features.pad_waveform: at least one patch, then a whole number of patch hops."""
    min_n = int((0.96 + 0.025 - 0.010) * SAMPLE_RATE)   # 15600 (float maths as in TF, then int)
    hop_n = int(PATCH_HOP_S * SAMPLE_RATE)               # 7680
    n = pcm.size
    pad = max(0, min_n - n)
    n2 = max(n, min_n)
    after_first = n2 - min_n
    hops = int(np.ceil(after_first / hop_n))
    pad += hops * hop_n - after_first
    return np.concatenate([pcm.astype(np.float32), np.zeros(pad, np.float32)]) if pad else pcm.astype(np.float32)


def patches_from_logmel(lm: np.ndarray) -> np.ndarray:
    if lm.shape[0] < PATCH_FRAMES:
        return np.zeros((0, PATCH_FRAMES, MEL_BANDS), np.float32)
    k = 1 + (lm.shape[0] - PATCH_FRAMES) // PATCH_HOP_FRAMES
    idx = np.arange(PATCH_FRAMES)[None, :] + PATCH_HOP_FRAMES * np.arange(k)[:, None]
    return lm[idx]


class Stream:
    """Incremental front end: push PCM chunks, get patches in order; `finish()` pads the tail."""

    def __init__(self) -> None:
        self._pcm = np.zeros(0, np.float32)    # samples not yet framed
        self._lm = np.zeros((0, MEL_BANDS), np.float32)  # log-mel frames not yet fully used
        self.samples = 0
        self.patches_out = 0

    def push(self, pcm: np.ndarray) -> np.ndarray:
        self.samples += pcm.size
        buf = np.concatenate([self._pcm, pcm.astype(np.float32)])
        lm = log_mel(buf)
        used = lm.shape[0] * STFT_HOP
        self._pcm = buf[used:]
        self._lm = np.concatenate([self._lm, lm])
        p = patches_from_logmel(self._lm)
        if p.shape[0]:
            self._lm = self._lm[p.shape[0] * PATCH_HOP_FRAMES:]
            self.patches_out += p.shape[0]
        return p

    def finish(self) -> np.ndarray:
        """Pad like yamnet's pad_waveform on the full stream, then flush the last patches."""
        total = self.samples
        padded = pad_waveform(np.zeros(total, np.float32)).size if total else 0
        tail = padded - total
        return self.push(np.zeros(tail, np.float32)) if tail > 0 else np.zeros((0, PATCH_FRAMES, MEL_BANDS),
                                                                              np.float32)

    @staticmethod
    def center_time(i: np.ndarray | int) -> np.ndarray:
        """Centre of patch i in seconds from the start of the stream."""
        return np.asarray(i) * PATCH_HOP_S + PATCH_SPAN_S / 2


def load_class_names(csv_path: Path) -> list[str]:
    with open(csv_path, newline="", encoding="utf-8") as f:
        rows = list(csv.DictReader(f))
    names = [r["display_name"] for r in sorted(rows, key=lambda r: int(r["index"]))]
    if len(names) != NUM_CLASSES:
        raise ValueError(f"class map has {len(names)} classes, expected {NUM_CLASSES}")
    return names


class Model:
    """ONNX session: patches [N, 96, 64] → scores [N, 521] (sigmoid) + embeddings [N, 1024]."""

    def __init__(self, onnx_path: Path, csv_path: Path, threads: int | None = None) -> None:
        import onnxruntime as ort
        so = ort.SessionOptions()
        if threads:
            so.intra_op_num_threads = threads
        so.log_severity_level = 3
        self.session = ort.InferenceSession(str(onnx_path), so, providers=["CPUExecutionProvider"])
        self.class_names = load_class_names(csv_path)

    def scores(self, patches: np.ndarray, batch: int = 256) -> np.ndarray:
        if patches.shape[0] == 0:
            return np.zeros((0, NUM_CLASSES), np.float32)
        out = [self.session.run(["scores"], {"patches": patches[i:i + batch].astype(np.float32)})[0]
               for i in range(0, patches.shape[0], batch)]
        return np.concatenate(out)

    def waveform_scores(self, pcm: np.ndarray) -> np.ndarray:
        """Whole short waveform (tests, INGEST samples): pad like YAMNet, score every patch."""
        return self.scores(patches_from_logmel(log_mel(pad_waveform(pcm))))

    def group_index(self, groups: dict[str, list[str]]) -> dict[str, np.ndarray]:
        """Profile audio_groups (class display names) → class indices. Unknown names are an error."""
        pos = {n: i for i, n in enumerate(self.class_names)}
        out = {}
        for g, names in groups.items():
            missing = [n for n in names if n not in pos]
            if missing:
                raise ValueError(f"audio group {g}: unknown YAMNet classes {missing}")
            out[g] = np.array([pos[n] for n in names], dtype=np.int64)
        return out


def group_scores(scores: np.ndarray, gidx: dict[str, np.ndarray]) -> dict[str, np.ndarray]:
    """Group score = max of its member classes (docs/02 §4.2)."""
    return {g: scores[:, idx].max(axis=1) if scores.shape[0] else np.zeros(0, np.float32) for g, idx in gidx.items()}
