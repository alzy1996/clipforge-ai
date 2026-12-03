"""Convert Google's official YAMNet Keras weights (yamnet.h5) to ONNX, then check it.

Build-time tool (never shipped). Needs: numpy, onnx, h5py, onnxruntime (`pip install -e "engine[tools]"`).

    python tools/yamnet_to_onnx.py --out <data>/models/yamnet

1. Downloads yamnet.h5 + yamnet_class_map.csv (pinned SHA-256) unless --h5/--csv are given.
2. Builds the YAMNet graph (MobileNet v1 body, Google's yamnet.py layer table) in ONNX with
   batch-norm folded into the convolutions; TF 'SAME' padding = ONNX auto_pad SAME_UPPER.
3. Checks:
   a. ONNX output vs an independent numpy forward pass of the Keras model: max |diff| < 1e-4.
   b. Google's own yamnet_test.py cases: zeros → "Silence", uniform noise → "White noise",
      440 Hz sine → "Sine wave" (each in the top 10).
   c. Speech: ffmpeg's flite voice saying a sentence → "Speech" is the top class.
4. Writes yamnet.onnx, yamnet_class_map.csv and manifest.json (SHA-256 of every file).
"""

from __future__ import annotations

import argparse
import hashlib
import json
import shutil
import subprocess
import sys
import urllib.request
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "engine"))
from clipforge_engine import yamnet as Y  # noqa: E402

H5_URL = "https://storage.googleapis.com/audioset/yamnet.h5"
H5_SHA256 = "13c3308955bbfaef262f175ac9c40e47b134573a93984f009220dd7cc12a1744"
CSV_URL = "https://raw.githubusercontent.com/tensorflow/models/master/research/audioset/yamnet/yamnet_class_map.csv"
CSV_SHA256 = "cdf24d193e196d9e95912a2667051ae203e92a2ba09449218ccb40ef787c6df2"
BN_EPS = 1e-4  # yamnet params.batchnorm_epsilon
# Google's yamnet.py _YAMNET_LAYER_DEFS: (kind, stride, filters); every kernel is 3×3.
LAYERS = [("conv", 2, 32), ("sep", 1, 64), ("sep", 2, 128), ("sep", 1, 128), ("sep", 2, 256), ("sep", 1, 256),
          ("sep", 2, 512), ("sep", 1, 512), ("sep", 1, 512), ("sep", 1, 512), ("sep", 1, 512), ("sep", 1, 512),
          ("sep", 2, 1024), ("sep", 1, 1024)]


def sha256(p: Path) -> str:
    h = hashlib.sha256()
    with open(p, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def fetch(url: str, dest: Path, want: str) -> Path:
    if not dest.exists():
        print(f"downloading {url}")
        with urllib.request.urlopen(url, timeout=120) as r, open(dest, "wb") as f:
            shutil.copyfileobj(r, f)
    got = sha256(dest)
    if got != want:
        raise SystemExit(f"SHA-256 mismatch for {dest.name}: {got} (expected {want})")
    return dest


def load_weights(h5_path: Path) -> dict[str, np.ndarray]:
    import h5py
    w: dict[str, np.ndarray] = {}
    with h5py.File(h5_path, "r") as f:
        def visit(name, obj):
            if isinstance(obj, h5py.Dataset):
                # 'layer1/conv/layer1/conv/kernel:0' → 'layer1/conv/kernel'
                parts = name.split("/")
                w["/".join(parts[len(parts) // 2:]).replace(":0", "")] = np.asarray(obj, dtype=np.float32)
        f.visititems(visit)
    return w


def bn(w: dict[str, np.ndarray], prefix: str) -> tuple[np.ndarray, np.ndarray]:
    """BN with center=True, scale=False → y = x·s + t."""
    s = 1.0 / np.sqrt(w[f"{prefix}/moving_variance"] + BN_EPS)
    return s.astype(np.float32), (w[f"{prefix}/beta"] - w[f"{prefix}/moving_mean"] * s).astype(np.float32)


# --- independent numpy reference (NHWC, TF 'SAME' padding computed explicitly) -----------------
def _same(n: int, k: int, s: int) -> tuple[int, int]:
    out = -(-n // s)
    total = max((out - 1) * s + k - n, 0)
    return total // 2, total - total // 2


def _conv(x: np.ndarray, k: np.ndarray, stride: int, depthwise: bool) -> np.ndarray:
    kh, kw = k.shape[:2]
    h, wd, _ = x.shape
    (pt, pb), (pl, pr) = _same(h, kh, stride), _same(wd, kw, stride)
    xp = np.pad(x, ((pt, pb), (pl, pr), (0, 0)))
    ho, wo = -(-h // stride), -(-wd // stride)
    out = None
    for i in range(kh):
        for j in range(kw):
            patch = xp[i:i + stride * ho:stride, j:j + stride * wo:stride, :]
            term = patch * k[i, j, :, 0] if depthwise else patch @ k[i, j]
            out = term if out is None else out + term
    return out


def reference_forward(w: dict[str, np.ndarray], patch: np.ndarray) -> np.ndarray:
    x = patch.astype(np.float64)[:, :, None]
    for n, (kind, stride, _f) in enumerate(LAYERS, start=1):
        if kind == "conv":
            s, t = bn(w, f"layer{n}/conv/bn")
            x = np.maximum(0, _conv(x, w[f"layer{n}/conv/kernel"], stride, False) * s + t)
        else:
            s, t = bn(w, f"layer{n}/depthwise_conv/bn")
            x = np.maximum(0, _conv(x, w[f"layer{n}/depthwise_conv/depthwise_kernel"], stride, True) * s + t)
            s, t = bn(w, f"layer{n}/pointwise_conv/bn")
            x = np.maximum(0, _conv(x, w[f"layer{n}/pointwise_conv/kernel"], 1, False) * s + t)
    emb = x.mean(axis=(0, 1))
    logits = emb @ w["logits/kernel"] + w["logits/bias"]
    return 1 / (1 + np.exp(-logits))


# --- ONNX graph ----------------------------------------------------------------------------
def build_onnx(w: dict[str, np.ndarray]):
    import onnx
    from onnx import TensorProto, helper, numpy_helper

    nodes, inits = [], []

    def const(name: str, arr: np.ndarray) -> str:
        inits.append(numpy_helper.from_array(arr, name))
        return name

    const("axes_c", np.array([1], dtype=np.int64))
    nodes.append(helper.make_node("Unsqueeze", ["patches", "axes_c"], ["x0"]))  # [N,1,96,64]
    prev = "x0"
    for n, (kind, stride, _f) in enumerate(LAYERS, start=1):
        if kind == "conv":
            s, t = bn(w, f"layer{n}/conv/bn")
            k = w[f"layer{n}/conv/kernel"].transpose(3, 2, 0, 1) * s[:, None, None, None]   # [O,I,kh,kw]
            nodes.append(helper.make_node("Conv", [prev, const(f"l{n}_w", k.astype(np.float32)), const(f"l{n}_b", t)],
                                          [f"l{n}_c"], kernel_shape=[3, 3], strides=[stride, stride],
                                          auto_pad="SAME_UPPER"))
            nodes.append(helper.make_node("Relu", [f"l{n}_c"], [f"l{n}"]))
            prev = f"l{n}"
            continue
        s, t = bn(w, f"layer{n}/depthwise_conv/bn")
        dk = w[f"layer{n}/depthwise_conv/depthwise_kernel"]                    # [kh,kw,C,1]
        c = dk.shape[2]
        dk = dk.transpose(2, 3, 0, 1) * s[:, None, None, None]                  # [C,1,kh,kw]
        nodes.append(helper.make_node("Conv", [prev, const(f"l{n}_dw", dk.astype(np.float32)), const(f"l{n}_dwb", t)],
                                      [f"l{n}_d"], kernel_shape=[3, 3], strides=[stride, stride], group=c,
                                      auto_pad="SAME_UPPER"))
        nodes.append(helper.make_node("Relu", [f"l{n}_d"], [f"l{n}_dr"]))
        s, t = bn(w, f"layer{n}/pointwise_conv/bn")
        pk = w[f"layer{n}/pointwise_conv/kernel"].transpose(3, 2, 0, 1) * s[:, None, None, None]
        nodes.append(helper.make_node("Conv", [f"l{n}_dr", const(f"l{n}_pw", pk.astype(np.float32)),
                                               const(f"l{n}_pwb", t)], [f"l{n}_p"], kernel_shape=[1, 1]))
        nodes.append(helper.make_node("Relu", [f"l{n}_p"], [f"l{n}"]))
        prev = f"l{n}"
    nodes.append(helper.make_node("GlobalAveragePool", [prev], ["gap"]))
    nodes.append(helper.make_node("Flatten", ["gap"], ["embeddings"], axis=1))
    nodes.append(helper.make_node("Gemm", ["embeddings", const("dense_w", w["logits/kernel"]),
                                           const("dense_b", w["logits/bias"])], ["logits"]))
    nodes.append(helper.make_node("Sigmoid", ["logits"], ["scores"]))
    graph = helper.make_graph(
        nodes, "yamnet",
        [helper.make_tensor_value_info("patches", TensorProto.FLOAT, ["N", Y.PATCH_FRAMES, Y.MEL_BANDS])],
        [helper.make_tensor_value_info("scores", TensorProto.FLOAT, ["N", Y.NUM_CLASSES]),
         helper.make_tensor_value_info("embeddings", TensorProto.FLOAT, ["N", 1024])],
        inits)
    model = helper.make_model(graph, opset_imports=[helper.make_opsetid("", 13)], producer_name="clipforge-tools",
                              doc_string="YAMNet (Apache-2.0, Google) converted from yamnet.h5 by tools/yamnet_to_onnx.py")
    model.ir_version = 8
    onnx.checker.check_model(model)
    return model


def top(model: Y.Model, pcm: np.ndarray, n: int = 10) -> list[tuple[str, float]]:
    mean = model.waveform_scores(pcm).mean(axis=0)
    order = np.argsort(mean)[::-1][:n]
    return [(model.class_names[i], round(float(mean[i]), 3)) for i in order]


def flite_speech() -> np.ndarray | None:
    r = subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-f", "lavfi", "-i",
                        "flite=text='Hello there. This is a test of the clip detector. We dropped in on the "
                        "planet and the mission went very well today.'",
                        "-ac", "1", "-ar", "16000", "-f", "f32le", "-"], capture_output=True)
    return np.frombuffer(r.stdout, dtype="<f4").copy() if r.returncode == 0 and r.stdout else None


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", required=True, type=Path)
    ap.add_argument("--h5", type=Path)
    ap.add_argument("--csv", type=Path)
    a = ap.parse_args()
    a.out.mkdir(parents=True, exist_ok=True)
    h5 = fetch(H5_URL, a.h5 or a.out / "yamnet.h5", H5_SHA256)
    csv_src = fetch(CSV_URL, a.csv or a.out / "yamnet_class_map.csv", CSV_SHA256)
    if csv_src.resolve() != (a.out / "yamnet_class_map.csv").resolve():
        shutil.copy(csv_src, a.out / "yamnet_class_map.csv")

    w = load_weights(h5)
    assert len(w) == 110, f"expected 110 weight tensors, got {len(w)}"
    import onnx
    onnx_path = a.out / "yamnet.onnx"
    onnx.save(build_onnx(w), str(onnx_path))
    model = Y.Model(onnx_path, a.out / "yamnet_class_map.csv")

    # a. ONNX vs numpy reference on random + real-looking inputs
    rng = np.random.default_rng(0)
    probe = np.concatenate([rng.normal(-4, 2, (3, Y.PATCH_FRAMES, Y.MEL_BANDS)),
                            Y.patches_from_logmel(Y.log_mel(Y.pad_waveform(rng.uniform(-1, 1, 32000))))[:2]])
    onnx_out = model.scores(probe.astype(np.float32))
    ref = np.stack([reference_forward(w, p) for p in probe])
    diff = float(np.abs(onnx_out - ref).max())
    print(f"check a: ONNX vs numpy reference max |diff| = {diff:.2e}")
    assert diff < 1e-4, "ONNX graph does not match the reference forward pass"

    # b. Google's yamnet_test.py cases
    sr = Y.SAMPLE_RATE
    np.random.seed(51773)
    cases = {"Silence": np.zeros(3 * sr), "White noise": np.random.uniform(-1.0, 1.0, 3 * sr),
             "Sine wave": np.sin(2 * np.pi * 440 * np.arange(0, 3, 1 / sr))}
    results = {}
    for want, pcm in cases.items():
        t = top(model, pcm.astype(np.float32))
        results[want] = t[:3]
        print(f"check b: {want:12s} → top 3 {t[:3]}")
        assert want in [n for n, _ in t], f"{want} not in top 10: {t}"

    # c. speech
    sp = flite_speech()
    if sp is not None:
        t = top(model, sp)
        results["Speech"] = t[:3]
        print(f"check c: flite speech → top 3 {t[:3]}")
        assert t[0][0] == "Speech", f"Speech is not the top class: {t}"
    else:
        print("check c: skipped (ffmpeg without flite)")

    manifest = {"name": "yamnet", "source": H5_URL, "source_sha256": H5_SHA256, "class_map": CSV_URL,
                "files": {p.name: {"sha256": sha256(p), "size_bytes": p.stat().st_size}
                          for p in (onnx_path, a.out / "yamnet_class_map.csv")},
                "checks": {"onnx_vs_reference_max_abs_diff": diff, "top3": results}, "licence": "Apache-2.0"}
    (a.out / "manifest.json").write_text(json.dumps(manifest, indent=1))
    print(f"wrote {onnx_path} ({onnx_path.stat().st_size} bytes) + manifest.json")
    return 0


if __name__ == "__main__":
    sys.exit(main())
