"""Model download (docs/02 §8): HTTP Range resume, size + SHA-256 check, manifest. No network."""

from __future__ import annotations

import hashlib
import io
import urllib.error

import pytest

from clipforge_engine import models
from clipforge_engine.errors import EngineError

A = bytes(range(256)) * 40          # 10 240 bytes
B = b"tokenizer-bytes" * 100        # 1 500 bytes


def spec(files: dict[str, bytes]) -> dict:
    return {"name": "m", "repo": "o/r", "revision": "abc", "licence": "MIT",
            "files": {n: (len(b), hashlib.sha256(b).hexdigest()) for n, b in files.items()}}


class Resp(io.BytesIO):
    def __init__(self, data: bytes, status: int) -> None:
        super().__init__(data)
        self.status = status


class Server:
    """Fake opener: serves `files`; honours Range unless `ignore_range`; can fail the first calls."""

    def __init__(self, files: dict[str, bytes], ignore_range: bool = False, fail_first: int = 0) -> None:
        self.files, self.ignore_range, self.fail_left = files, ignore_range, fail_first
        self.calls: list[tuple[str, int]] = []

    def __call__(self, url: str, start: int, timeout: float) -> Resp:
        name = url.rsplit("/", 1)[-1]
        self.calls.append((name, start))
        if self.fail_left:
            self.fail_left -= 1
            raise urllib.error.URLError("connection reset")
        data = self.files[name]
        if start and not self.ignore_range:
            return Resp(data[start:], 206)
        return Resp(data, 200)


@pytest.fixture(autouse=True)
def no_backoff(monkeypatch):
    monkeypatch.setattr(models, "FETCH_BACKOFF_S", 0.0)


def test_fetch_downloads_checks_and_writes_the_manifest(tmp_path):
    files = {"model.bin": A, "tokenizer.json": B}
    srv = Server(files)
    seen = []
    models.fetch(spec(files), tmp_path, progress=lambda d, t: seen.append((d, t)), opener=srv)
    assert (tmp_path / "model.bin").read_bytes() == A and (tmp_path / "tokenizer.json").read_bytes() == B
    assert srv.calls == [("model.bin", 0), ("tokenizer.json", 0)]
    assert seen[-1] == (len(A) + len(B), len(A) + len(B))
    assert not list(tmp_path.glob("*.part"))
    models.verify_manifest(tmp_path)  # every file listed, size + SHA-256 match


def test_fetch_resumes_a_partial_file_with_a_range_request(tmp_path):
    files = {"model.bin": A}
    (tmp_path / "model.bin.part").write_bytes(A[:4000])
    srv = Server(files)
    models.fetch(spec(files), tmp_path, opener=srv)
    assert srv.calls == [("model.bin", 4000)]
    assert (tmp_path / "model.bin").read_bytes() == A


def test_fetch_restarts_when_the_server_ignores_range(tmp_path):
    files = {"model.bin": A}
    (tmp_path / "model.bin.part").write_bytes(A[:4000])
    models.fetch(spec(files), tmp_path, opener=Server(files, ignore_range=True))
    assert (tmp_path / "model.bin").read_bytes() == A  # 200 = whole body, written from byte 0


def test_fetch_retries_network_errors_then_succeeds(tmp_path):
    files = {"model.bin": A}
    srv = Server(files, fail_first=2)
    models.fetch(spec(files), tmp_path, opener=srv)
    assert len(srv.calls) == 3 and (tmp_path / "model.bin").read_bytes() == A


def test_fetch_gives_up_after_the_retry_limit(tmp_path):
    files = {"model.bin": A}
    with pytest.raises(EngineError) as e:
        models.fetch(spec(files), tmp_path, opener=Server(files, fail_first=models.FETCH_RETRIES + 1))
    assert e.value.code == "MODEL_DOWNLOAD"


def test_fetch_rejects_a_wrong_hash_and_deletes_the_part(tmp_path):
    pinned = spec({"model.bin": A})
    bad = bytes([A[0] ^ 1]) + A[1:]  # same size, one byte different
    with pytest.raises(EngineError) as e:
        models.fetch(pinned, tmp_path, opener=Server({"model.bin": bad}))
    assert e.value.code == "MODEL_DOWNLOAD" and "SHA-256" in e.value.detail
    assert not (tmp_path / "model.bin").exists() and not (tmp_path / "model.bin.part").exists()


def test_fetch_keeps_files_that_are_already_correct(tmp_path):
    files = {"model.bin": A, "tokenizer.json": B}
    (tmp_path / "model.bin").write_bytes(A)
    srv = Server(files)
    models.fetch(spec(files), tmp_path, opener=srv)
    assert srv.calls == [("tokenizer.json", 0)]


def test_verify_manifest_catches_a_corrupt_file(tmp_path):
    files = {"model.bin": A}
    models.fetch(spec(files), tmp_path, opener=Server(files))
    (tmp_path / "model.bin").write_bytes(bytes([A[0] ^ 1]) + A[1:])
    with pytest.raises(EngineError) as e:
        models.verify_manifest(tmp_path)
    assert e.value.code == "MODEL_MISSING"
