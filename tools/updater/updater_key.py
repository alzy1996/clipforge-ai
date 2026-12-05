"""ClipForge updater signing keys, derived from ONE secret: the CLIPFORGE_UPDATE_SEED repository secret.

Why derived: the cloud sessions that maintain this repo cannot write GitHub Actions secrets, so Sam
creates one secret by hand (a long random string he types) and CI turns it into the Tauri updater key
pair the same way on every build. No key, private or public, from a real seed is ever committed.

    seed32 = scrypt(seed_utf8, salt=b"clipforge-updater-v1", n=2**15, r=8, p=1, dklen=32)
    Ed25519 key pair from seed32 (RFC 8032), wrapped in the minisign formats Tauri uses:
      TAURI_SIGNING_PRIVATE_KEY  base64 of an "rsign encrypted secret key" file, encrypted with
                                 an EMPTY password (scrypt N=2**15, r=8, p=1: the exact parameters
                                 `tauri signer generate` writes), so TAURI_SIGNING_PRIVATE_KEY_PASSWORD=""
      plugins.updater.pubkey     base64 of a "minisign public key" file

Every byte of both is a function of the seed (key id and KDF salt too), so the same seed always gives
the same keys and a changed seed gives keys that installed apps refuse.

Subcommands (the seed is only ever read from the environment, never from the command line). The
seed is trimmed (spaces and line breaks around it never count, so a pasted newline cannot change the
key) and must then be at least MIN_SEED_CHARS long: the public key is published with every build, so
a short seed could be guessed offline against it.

    pubkey                       print the public key derived from $CLIPFORGE_UPDATE_SEED
    github-env [--pin FILE]      CI: with --pin, refuse (exit 1, nothing exported) when FILE exists
                                 and holds another public key; warn when it does not exist yet. Then
                                 mask the private key (::add-mask::) and append
                                 TAURI_SIGNING_PRIVATE_KEY(+_PASSWORD) and CLIPFORGE_UPDATER_PUBKEY
                                 to $GITHUB_ENV; prints only the PUBLIC key
    placeholder                  print the committed placeholder public key (no private key exists)
    conf CONF --version V [--pubkey K | --no-updater]
                                 CI: set version / updater pubkey / createUpdaterArtifacts in tauri.conf.json
    verify FILE SIG PUBKEY [--version V]
                                 check a Tauri .sig (minisign, prehashed "ED" or legacy "Ed") the way
                                 tauri-plugin-updater 2.14.1 does; exit 0 = valid, 1 = refused
    manifest --version V --sig SIG --url URL --notes TEXT --out latest.json
                                 write the static update manifest the updater plugin reads

Python 3.11+ standard library only (hashlib.scrypt, hashlib.blake2b, a small Ed25519).
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import json
import os
import struct
import sys
from datetime import datetime, timezone
from pathlib import Path

SEED_ENV = "CLIPFORGE_UPDATE_SEED"
#: The shortest seed the CLI accepts, counted after trimming (docs/04 §8 asks Sam for 32+ characters).
MIN_SEED_CHARS = 32
SALT = b"clipforge-updater-v1"
SCRYPT_N, SCRYPT_R, SCRYPT_P = 2**15, 8, 1
SCRYPT_MAXMEM = 64 * 1024 * 1024  # N * r * 128 = 32 MiB, plus headroom
# minisign's KDF limits as `tauri signer generate` (tauri-cli 2.12.6) writes them; they map to
# scrypt N=2**15, r=8, p=1 (libsodium's pickparams). Checked against a freshly generated key.
KDF_OPSLIMIT = 1_048_576
KDF_MEMLIMIT = 33_554_432
SIG_ALG, KDF_ALG, CHK_ALG = b"Ed", b"Sc", b"B2"
PREHASHED_ALG = b"ED"
SECRET_KEY_COMMENT = "untrusted comment: rsign encrypted secret key"

# The key committed in tauri.conf.json, so a dev build always starts. It is a real curve point whose
# private key nobody knows (hash to curve, cofactor cleared: see placeholder_public_key), so no
# update can ever verify against it. CI replaces it with the derived key before `tauri build`.
PLACEHOLDER_KEY_ID = b"PLACEHLD"
PLACEHOLDER_LABEL = b"ClipForge updater placeholder: no private key exists for this point"
PLACEHOLDER_COMMENT = "untrusted comment: ClipForge PLACEHOLDER updater key, no private key exists; CI writes the real one"


# --- Ed25519 (RFC 8032 section 5.1, the reference algorithm in section 6) -------------------------
_P = 2**255 - 19
_L = 2**252 + 27742317777372353535851937790883648493


def _inv(x: int) -> int:
    return pow(x, _P - 2, _P)


_D = -121665 * _inv(121666) % _P
_SQRT_M1 = pow(2, (_P - 1) // 4, _P)
_IDENTITY = (0, 1, 1, 0)


def _recover_x(y: int, sign: int) -> int | None:
    if y >= _P:
        return None
    x2 = (y * y - 1) * _inv(_D * y * y + 1)
    if x2 % _P == 0:
        return None if sign else 0
    x = pow(x2, (_P + 3) // 8, _P)
    if (x * x - x2) % _P != 0:
        x = x * _SQRT_M1 % _P
    if (x * x - x2) % _P != 0:
        return None
    if (x & 1) != sign:
        x = _P - x
    return x


_GY = 4 * _inv(5) % _P
_GX = _recover_x(_GY, 0)
assert _GX is not None
_G = (_GX, _GY, 1, _GX * _GY % _P)


def _add(a: tuple, b: tuple) -> tuple:
    A = (a[1] - a[0]) * (b[1] - b[0]) % _P
    B = (a[1] + a[0]) * (b[1] + b[0]) % _P
    C = 2 * a[3] * b[3] * _D % _P
    Dd = 2 * a[2] * b[2] % _P
    E, F, G, H = B - A, Dd - C, Dd + C, B + A
    return (E * F, G * H, F * G, E * H)


def _mul(s: int, pt: tuple) -> tuple:
    q = _IDENTITY
    while s > 0:
        if s & 1:
            q = _add(q, pt)
        pt = _add(pt, pt)
        s >>= 1
    return q


def _compress(pt: tuple) -> bytes:
    zi = _inv(pt[2])
    x, y = pt[0] * zi % _P, pt[1] * zi % _P
    return (y | ((x & 1) << 255)).to_bytes(32, "little")


def _decompress(s: bytes) -> tuple | None:
    if len(s) != 32:
        return None
    y = int.from_bytes(s, "little")
    sign = y >> 255
    y &= (1 << 255) - 1
    x = _recover_x(y, sign)
    if x is None:
        return None
    return (x, y, 1, x * y % _P)


def _expand(seed32: bytes) -> tuple[int, bytes]:
    h = hashlib.sha512(seed32).digest()
    a = int.from_bytes(h[:32], "little")
    a &= (1 << 254) - 8
    a |= 1 << 254
    return a, h[32:]


def ed25519_public(seed32: bytes) -> bytes:
    """The 32-byte Ed25519 public key of a 32-byte secret seed (RFC 8032 5.1.5)."""
    if len(seed32) != 32:
        raise ValueError("an Ed25519 seed is 32 bytes")
    return _compress(_mul(_expand(seed32)[0], _G))


def ed25519_sign(seed32: bytes, msg: bytes) -> bytes:
    """A 64-byte Ed25519 signature (RFC 8032 5.1.6). Used by the tests; CI signs with the Tauri CLI."""
    a, prefix = _expand(seed32)
    pub = _compress(_mul(a, _G))
    r = int.from_bytes(hashlib.sha512(prefix + msg).digest(), "little") % _L
    rs = _compress(_mul(r, _G))
    k = int.from_bytes(hashlib.sha512(rs + pub + msg).digest(), "little") % _L
    return rs + ((r + k * a) % _L).to_bytes(32, "little")


def ed25519_verify(pub: bytes, msg: bytes, sig: bytes) -> bool:
    """Cofactorless check, as minisign-verify 0.3.0 does: S < L, A decodes and is not the identity,
    and the encoding of [S]B - [k]A equals R byte for byte."""
    if len(pub) != 32 or len(sig) != 64:
        return False
    s = int.from_bytes(sig[32:], "little")
    if s >= _L:
        return False
    a_pt = _decompress(pub)
    if a_pt is None or _compress(a_pt) == _compress(_IDENTITY):
        return False
    k = int.from_bytes(hashlib.sha512(sig[:32] + pub + msg).digest(), "little") % _L
    neg_a = ((_P - a_pt[0]) % _P, a_pt[1], a_pt[2], (_P - a_pt[3]) % _P)
    return _compress(_add(_mul(s, _G), _mul(k, neg_a))) == sig[:32]


# --- minisign / Tauri key formats -----------------------------------------------------------------
def _b64(b: bytes) -> str:
    return base64.b64encode(b).decode("ascii")


def _key_id_hex(key_id: bytes) -> str:
    """minisign prints a key id as the hex of its little-endian u64."""
    return format(int.from_bytes(key_id, "little"), "X")


def tauri_public_key(key_id: bytes, pub: bytes, comment: str | None = None) -> str:
    """plugins.updater.pubkey: base64 of the minisign public key file (2 lines + newline)."""
    comment = comment or f"untrusted comment: minisign public key: {_key_id_hex(key_id)}"
    return _b64(f"{comment}\n{_b64(SIG_ALG + key_id + pub)}\n".encode())


def derive_seed32(seed: str) -> bytes:
    """The Ed25519 seed for a CLIPFORGE_UPDATE_SEED value (scrypt, so each guess is costly).

    This takes the seed as given; the length rule and the trimming live in `seed_from_env`, which
    every subcommand uses."""
    if not seed:
        raise ValueError(f"{SEED_ENV} is empty")
    return hashlib.scrypt(seed.encode("utf-8"), salt=SALT, n=SCRYPT_N, r=SCRYPT_R, p=SCRYPT_P,
                          maxmem=SCRYPT_MAXMEM, dklen=32)


class KeyPair:
    """The derived key pair. `private_key` is secret: never print or log it."""

    def __init__(self, seed: str):
        seed32 = derive_seed32(seed)
        self.public = ed25519_public(seed32)
        self.key_id = hashlib.blake2b(self.public, digest_size=8, person=b"cf-updater-keyid").digest()
        sk = seed32 + self.public  # libsodium / minisign secret key layout
        chk = hashlib.blake2b(SIG_ALG + self.key_id + sk, digest_size=32).digest()
        keynum = self.key_id + sk + chk  # 104 bytes
        salt = hashlib.blake2b(seed32, digest_size=32, person=b"cf-updater-salt").digest()
        stream = hashlib.scrypt(b"", salt=salt, n=SCRYPT_N, r=SCRYPT_R, p=SCRYPT_P,
                                maxmem=SCRYPT_MAXMEM, dklen=len(keynum))
        blob = (SIG_ALG + KDF_ALG + CHK_ALG + salt + struct.pack("<QQ", KDF_OPSLIMIT, KDF_MEMLIMIT)
                + bytes(x ^ y for x, y in zip(keynum, stream)))
        self.private_key = _b64(f"{SECRET_KEY_COMMENT}\n{_b64(blob)}\n".encode())
        self.public_key = tauri_public_key(self.key_id, self.public)

    def __repr__(self) -> str:  # never show the private key by accident
        return f"KeyPair(key_id={_key_id_hex(self.key_id)})"


def placeholder_public_key() -> str:
    """A valid minisign public key with no private key: the first hash of PLACEHOLDER_LABEL that
    decodes to a curve point, times the cofactor 8 (so it lies in the prime-order group). Its
    discrete log is unknown to anyone, so nothing can be signed for it."""
    for counter in range(256):
        h = hashlib.sha512(PLACEHOLDER_LABEL + bytes([counter])).digest()
        pt = _decompress(h[:32])
        if pt is None:
            continue
        pt8 = _mul(8, pt)
        enc = _compress(pt8)
        if enc != _compress(_IDENTITY):
            return tauri_public_key(PLACEHOLDER_KEY_ID, enc, PLACEHOLDER_COMMENT)
    raise RuntimeError("no placeholder point found")  # pragma: no cover


def decode_public_key(pubkey: str) -> tuple[bytes, bytes]:
    """(key_id, 32-byte key) from a Tauri pubkey string (base64 of the minisign file)."""
    lines = base64.b64decode(pubkey.strip(), validate=True).decode("utf-8").splitlines()
    if len(lines) < 2:
        raise ValueError("not a minisign public key")
    raw = base64.b64decode(lines[1], validate=True)
    if len(raw) != 42 or raw[:2] not in (SIG_ALG, PREHASHED_ALG):
        raise ValueError("not an Ed25519 minisign public key")
    return raw[2:10], raw[10:]


# --- signatures -----------------------------------------------------------------------------------
class Refused(Exception):
    """The signature does not verify (wrong key, tampered file, malformed, wrong version)."""


def _hash_file(path: Path) -> bytes:
    h = hashlib.blake2b(digest_size=64)
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.digest()


def verify_file(path: Path, sig_b64: str, pubkey: str, version: str | None = None) -> str:
    """Verify a Tauri .sig for `path` like tauri-plugin-updater 2.14.1 (minisign-verify, legacy
    allowed). With `version`, the signed `version:` in the trusted comment must match it, as the
    plugin's requireSignedVersion demands. Returns the trusted comment; raises Refused."""
    try:
        key_id, pub = decode_public_key(pubkey)
        lines = base64.b64decode(sig_b64.strip(), validate=True).decode("utf-8").splitlines()
        bin1 = base64.b64decode(lines[1], validate=True)
        trusted = lines[2]
        bin2 = base64.b64decode(lines[3], validate=True)
    except (ValueError, IndexError, UnicodeDecodeError) as e:
        raise Refused(f"malformed signature or key: {e}") from None
    if len(bin1) != 74 or len(bin2) != 64 or not trusted.startswith("trusted comment: "):
        raise Refused("malformed signature")
    alg, sig_key_id, sig = bin1[:2], bin1[2:10], bin1[10:]
    if alg not in (SIG_ALG, PREHASHED_ALG):
        raise Refused("unsupported signature algorithm")
    if sig_key_id != key_id:
        raise Refused(f"signed by key {_key_id_hex(sig_key_id)}, expected key {_key_id_hex(key_id)}")
    data = _hash_file(path) if alg == PREHASHED_ALG else path.read_bytes()
    if not ed25519_verify(pub, data, sig):
        raise Refused("signature does not match the file")
    comment = trusted[len("trusted comment: "):]
    if not ed25519_verify(pub, sig + comment.encode("utf-8"), bin2):
        raise Refused("trusted comment signature does not match")
    if version is not None:
        signed = next((f[len("version:"):] for f in comment.split("\t") if f.startswith("version:")), None)
        if signed is None:
            raise Refused("the signature carries no version (requireSignedVersion refuses it)")
        if signed.lstrip("v") != version.lstrip("v"):
            raise Refused(f"signed for version {signed}, announced {version}")
    return comment


# --- CI helpers -----------------------------------------------------------------------------------
def set_conf(conf: Path, version: str, pubkey: str | None) -> None:
    """tauri.conf.json for a CI build: the version, and either the real updater key (updater
    artifacts on) or no updater artifacts (the committed placeholder key stays)."""
    data = json.loads(conf.read_text(encoding="utf-8"))
    data["version"] = version
    data.setdefault("bundle", {})["createUpdaterArtifacts"] = pubkey is not None
    if pubkey is not None:
        decode_public_key(pubkey)
        data.setdefault("plugins", {}).setdefault("updater", {})["pubkey"] = pubkey
    conf.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")


def manifest(version: str, sig_b64: str, url: str, notes: str, pub_date: datetime | None = None) -> dict:
    """latest.json in the static format tauri-plugin-updater 2.14.1 reads (RemoteRelease): it looks
    up `windows-x86_64-nsis`, then `windows-x86_64`."""
    when = (pub_date or datetime.now(timezone.utc)).astimezone(timezone.utc).replace(microsecond=0)
    return {
        "version": version,
        "notes": notes,
        "pub_date": when.strftime("%Y-%m-%dT%H:%M:%SZ"),
        "platforms": {"windows-x86_64": {"signature": sig_b64.strip(), "url": url}},
    }


def _fail(title: str, message: str) -> None:
    """Stop with exit code 1: a GitHub error annotation on stdout in Actions, the message on stderr
    elsewhere. Callers never put a secret in `message`."""
    if os.environ.get("GITHUB_ACTIONS") == "true":
        print(f"::error title={title}::{message}", flush=True)
    else:
        print(f"{title}: {message}", file=sys.stderr, flush=True)
    sys.exit(1)


def seed_from_env() -> str:
    """$CLIPFORGE_UPDATE_SEED, trimmed. Exits (without ever echoing the value or its length) when it is
    missing or shorter than MIN_SEED_CHARS."""
    seed = os.environ.get(SEED_ENV, "").strip()
    if not seed:
        _fail("No update seed", f"{SEED_ENV} is not set (or empty).")
    if len(seed) < MIN_SEED_CHARS:
        _fail("Update seed too short",
              f"{SEED_ENV} is shorter than {MIN_SEED_CHARS} characters (spaces and line breaks around it do "
              "not count). Replace it with a longer random string (docs/04 §8). Do this before the first "
              "signed build: a new seed is a new key, and installed apps accept only the key they were built with.")
    return seed


def check_pin(pin: Path, public_key: str) -> bool:
    """Compare the derived public key with the committed pin. True: the pin exists and matches.
    False: no pin is committed yet (a warning). Exits 1 when the pin holds another key."""
    if not pin.is_file():
        print(f"::warning title=Update key not pinned::{pin} is not committed yet, so a changed "
              f"{SEED_ENV} would not be caught. Commit this build's public key there before any GO LIVE.",
              flush=True)
        return False
    pinned = "".join(pin.read_text(encoding="utf-8").split())  # CR, LF and spaces never count
    if pinned != public_key:
        _fail("Updater key changed",
              f"The key derived from {SEED_ENV} is not the one in {pin}. Installed apps accept only updates "
              "signed with that key, so this build would strand them. Put the old secret back. Only on "
              f"purpose: replace {pin}, and every installed ClipForge must then be reinstalled by hand once.")
    return True


def _read_text_arg(value: str) -> str:
    """A key or signature given inline or as a path to a file holding it."""
    p = Path(value)
    try:
        if p.is_file():
            return p.read_text(encoding="utf-8").strip()
    except OSError:
        pass
    return value.strip()


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("pubkey", help="public key from $CLIPFORGE_UPDATE_SEED")
    ge = sub.add_parser("github-env", help="CI: check the pin, then mask + export the signing key to $GITHUB_ENV")
    ge.add_argument("--pin", type=Path, help="the committed public key (tools/updater/updater-pubkey.txt)")
    sub.add_parser("placeholder", help="the committed placeholder public key")
    c = sub.add_parser("conf", help="CI: set version and updater key in tauri.conf.json")
    c.add_argument("conf", type=Path)
    c.add_argument("--version", required=True)
    g = c.add_mutually_exclusive_group(required=True)
    g.add_argument("--pubkey")
    g.add_argument("--no-updater", action="store_true")
    v = sub.add_parser("verify", help="verify a Tauri .sig")
    v.add_argument("file", type=Path)
    v.add_argument("sig", help=".sig file (or its base64 text)")
    v.add_argument("pubkey", help="Tauri pubkey (base64) or a file holding it")
    v.add_argument("--version", help="also require this signed version")
    m = sub.add_parser("manifest", help="write latest.json")
    m.add_argument("--version", required=True)
    m.add_argument("--sig", required=True, help=".sig file (or its base64 text)")
    m.add_argument("--url", required=True)
    m.add_argument("--notes", default="")
    m.add_argument("--out", type=Path, required=True)
    a = ap.parse_args(argv)

    if a.cmd == "pubkey":
        print(KeyPair(seed_from_env()).public_key)
    elif a.cmd == "placeholder":
        print(placeholder_public_key())
    elif a.cmd == "github-env":
        env_file = os.environ.get("GITHUB_ENV")
        if not env_file:
            sys.exit("GITHUB_ENV is not set (this subcommand is for GitHub Actions)")
        kp = KeyPair(seed_from_env())
        # The pin first: a changed key stops here, before anything is masked or exported.
        if a.pin is not None:
            check_pin(a.pin, kp.public_key)
        # Mask first: from this line on, the runner hides the value wherever it would appear.
        print(f"::add-mask::{kp.private_key}", flush=True)
        with open(env_file, "a", encoding="utf-8") as f:
            f.write(f"TAURI_SIGNING_PRIVATE_KEY={kp.private_key}\n")
            f.write("TAURI_SIGNING_PRIVATE_KEY_PASSWORD=\n")
            f.write(f"CLIPFORGE_UPDATER_PUBKEY={kp.public_key}\n")
        print(f"updater public key (key id {_key_id_hex(kp.key_id)}): {kp.public_key}")
    elif a.cmd == "conf":
        set_conf(a.conf, a.version, None if a.no_updater else _read_text_arg(a.pubkey))
        print(f"{a.conf}: version {a.version}, updater artifacts {'off' if a.no_updater else 'on'}")
    elif a.cmd == "verify":
        try:
            comment = verify_file(a.file, _read_text_arg(a.sig), _read_text_arg(a.pubkey), a.version)
        except Refused as e:
            print(f"REFUSED: {a.file}: {e}", file=sys.stderr)
            return 1
        print(f"OK: {a.file} (trusted comment: {comment})")
    elif a.cmd == "manifest":
        doc = manifest(a.version, _read_text_arg(a.sig), a.url, a.notes)
        a.out.write_text(json.dumps(doc, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        print(f"{a.out}: version {a.version} -> {a.url}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
