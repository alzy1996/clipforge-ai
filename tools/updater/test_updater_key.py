"""Tests for tools/updater/updater_key.py (pytest, or `python -m unittest`; stdlib only).

The acceptance test signs with the real Tauri CLI (app/node_modules, after `npm ci`): derive the key
pair from the test seed, `tauri signer sign` a file with the derived private key, verify the .sig
with our verify, and check that a tampered file, another seed's key and a wrong version are refused.
Without the CLI that test is skipped, unless CLIPFORGE_REQUIRE_TAURI_CLI=1 (CI) makes it fail.

The only seed used anywhere here is the literal test seed below (and strings made from it): it is
public and never ships. The CLI refuses seeds under 32 characters and the test seed has 30, so the
CLI tests use OTHER_SEED (the test seed plus a suffix).
"""
from __future__ import annotations

import base64
import contextlib
import hashlib
import io
import json
import os
import shutil
import struct
import subprocess
import sys
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
APP = ROOT / "app"
sys.path.insert(0, str(HERE))

import updater_key as uk  # noqa: E402

TEST_SEED = "clipforge-test-seed-NOT-SECRET"
OTHER_SEED = TEST_SEED + "-other"
assert len(TEST_SEED) < uk.MIN_SEED_CHARS <= len(OTHER_SEED)

# RFC 8032 section 7.1, tests 1-3: (secret seed, public key, message, signature).
RFC8032 = [
    ("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60",
     "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a", "",
     "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b"),
    ("4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb",
     "3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c", "72",
     "92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00"),
    ("c5aa8df43f9f837bedb7442f31dcb7b166d38535076f094b85ce3a2e0b4458f7",
     "fc51cd8e6218a1a38da47ed00230f0580816ed13ba3303ac5deb911548908025", "af82",
     "6291d657deec24024827e69c3abe01a30ce548a284743a445e3680d7db5ac3ac18ff9b538d16f290ae67f760984dc6594a7c15e9716ed28dc027beceea1ec40a"),
]


def tauri_cli() -> list[str] | None:
    """The app's pinned Tauri CLI (node_modules/.bin), or None when `npm ci` has not run."""
    name = "tauri.cmd" if os.name == "nt" else "tauri"
    exe = APP / "node_modules" / ".bin" / name
    return [str(exe)] if exe.exists() else None


def minisign_sig(seed32: bytes, key_id: bytes, data: bytes, comment: str, prehashed: bool = True) -> str:
    """A Tauri-style .sig (base64 of a minisign signature) made with our own Ed25519."""
    alg = uk.PREHASHED_ALG if prehashed else uk.SIG_ALG
    signed = hashlib.blake2b(data, digest_size=64).digest() if prehashed else data
    sig = uk.ed25519_sign(seed32, signed)
    glob = uk.ed25519_sign(seed32, sig + comment.encode())
    text = (f"untrusted comment: signature from test key\n{base64.b64encode(alg + key_id + sig).decode()}\n"
            f"trusted comment: {comment}\n{base64.b64encode(glob).decode()}\n")
    return base64.b64encode(text.encode()).decode()


class Ed25519(unittest.TestCase):
    def test_rfc8032_vectors(self):
        for sk, pk, msg, sig in RFC8032:
            seed, m = bytes.fromhex(sk), bytes.fromhex(msg)
            self.assertEqual(uk.ed25519_public(seed).hex(), pk)
            self.assertEqual(uk.ed25519_sign(seed, m).hex(), sig)
            self.assertTrue(uk.ed25519_verify(bytes.fromhex(pk), m, bytes.fromhex(sig)))
            self.assertFalse(uk.ed25519_verify(bytes.fromhex(pk), m + b"x", bytes.fromhex(sig)))

    def test_rejects_s_not_below_l_and_the_identity_key(self):
        sk, pk, msg, sig = RFC8032[0]
        s = bytes.fromhex(sig)
        big_s = s[:32] + (int.from_bytes(s[32:], "little") + uk._L).to_bytes(32, "little")
        self.assertFalse(uk.ed25519_verify(bytes.fromhex(pk), b"", big_s))
        identity = (1).to_bytes(32, "little")
        self.assertFalse(uk.ed25519_verify(identity, b"", s))


class Derivation(unittest.TestCase):
    def test_same_seed_same_keys_other_seed_other_keys(self):
        a, b, c = uk.KeyPair(TEST_SEED), uk.KeyPair(TEST_SEED), uk.KeyPair(OTHER_SEED)
        self.assertEqual(a.public_key, b.public_key)
        self.assertEqual(a.private_key, b.private_key)
        self.assertEqual(a.key_id, b.key_id)
        self.assertNotEqual(a.public_key, c.public_key)
        self.assertNotEqual(a.private_key, c.private_key)
        self.assertNotEqual(a.key_id, c.key_id)
        self.assertNotIn(a.private_key, repr(a))

    def test_seed_is_scrypt_of_the_secret(self):
        want = hashlib.scrypt(TEST_SEED.encode(), salt=b"clipforge-updater-v1", n=2**15, r=8, p=1,
                              maxmem=64 * 1024 * 1024, dklen=32)
        self.assertEqual(uk.derive_seed32(TEST_SEED), want)
        self.assertEqual(uk.KeyPair(TEST_SEED).public, uk.ed25519_public(want))
        with self.assertRaises(ValueError):
            uk.derive_seed32("")

    def test_private_key_is_an_rsign_key_encrypted_with_an_empty_password(self):
        kp = uk.KeyPair(TEST_SEED)
        lines = base64.b64decode(kp.private_key).decode().split("\n")
        self.assertEqual(lines[0], "untrusted comment: rsign encrypted secret key")
        self.assertEqual(lines[2], "")
        blob = base64.b64decode(lines[1])
        self.assertEqual(len(blob), 158)
        self.assertEqual((blob[:2], blob[2:4], blob[4:6]), (b"Ed", b"Sc", b"B2"))
        salt = blob[6:38]
        self.assertEqual(struct.unpack("<QQ", blob[38:54]), (1_048_576, 33_554_432))
        stream = hashlib.scrypt(b"", salt=salt, n=2**15, r=8, p=1, maxmem=64 * 1024 * 1024, dklen=104)
        keynum = bytes(x ^ y for x, y in zip(blob[54:], stream))
        key_id, sk, chk = keynum[:8], keynum[8:72], keynum[72:]
        self.assertEqual(key_id, kp.key_id)
        self.assertEqual(sk[32:], kp.public)
        self.assertEqual(hashlib.blake2b(b"Ed" + key_id + sk, digest_size=32).digest(), chk)

    def test_public_key_is_a_minisign_public_key(self):
        kp = uk.KeyPair(TEST_SEED)
        text = base64.b64decode(kp.public_key).decode()
        first, second, rest = text.split("\n")
        self.assertEqual(first, f"untrusted comment: minisign public key: {uk._key_id_hex(kp.key_id)}")
        self.assertEqual(rest, "")
        self.assertEqual(base64.b64decode(second), b"Ed" + kp.key_id + kp.public)
        self.assertEqual(uk.decode_public_key(kp.public_key), (kp.key_id, kp.public))


class Verify(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp)
        self.kp = uk.KeyPair(TEST_SEED)
        self.seed32 = uk.derive_seed32(TEST_SEED)
        self.file = self.tmp / "ClipForge_0.1.7_x64-setup.exe"
        self.file.write_bytes(bytes(range(256)) * 300)

    def test_prehashed_and_legacy_signatures(self):
        for prehashed in (True, False):
            sig = minisign_sig(self.seed32, self.kp.key_id, self.file.read_bytes(), "timestamp:1\tfile:x\tversion:0.1.7", prehashed)
            self.assertIn("version:0.1.7", uk.verify_file(self.file, sig, self.kp.public_key, "0.1.7"))

    def test_refusals(self):
        good = minisign_sig(self.seed32, self.kp.key_id, self.file.read_bytes(), "timestamp:1\tfile:x\tversion:0.1.7")
        with self.assertRaises(uk.Refused):  # wrong version
            uk.verify_file(self.file, good, self.kp.public_key, "0.1.8")
        with self.assertRaises(uk.Refused):  # another key
            uk.verify_file(self.file, good, uk.KeyPair(OTHER_SEED).public_key)
        with self.assertRaises(uk.Refused):  # the placeholder can never verify anything
            uk.verify_file(self.file, good, uk.placeholder_public_key())
        unversioned = minisign_sig(self.seed32, self.kp.key_id, self.file.read_bytes(), "timestamp:1\tfile:x")
        uk.verify_file(self.file, unversioned, self.kp.public_key)
        with self.assertRaises(uk.Refused):  # requireSignedVersion refuses a signature without one
            uk.verify_file(self.file, unversioned, self.kp.public_key, "0.1.7")
        # Same key id, but signed by another key: the signature itself must fail.
        forged = minisign_sig(uk.derive_seed32(OTHER_SEED), self.kp.key_id, self.file.read_bytes(), "version:0.1.7")
        with self.assertRaises(uk.Refused):
            uk.verify_file(self.file, forged, self.kp.public_key)
        # A changed trusted comment (version swapped after signing) breaks the global signature.
        text = base64.b64decode(good).decode().replace("version:0.1.7", "version:0.1.9")
        with self.assertRaises(uk.Refused):
            uk.verify_file(self.file, base64.b64encode(text.encode()).decode(), self.kp.public_key, "0.1.9")
        with self.assertRaises(uk.Refused):
            uk.verify_file(self.file, "not base64!", self.kp.public_key)
        data = bytearray(self.file.read_bytes())
        data[1000] ^= 1
        self.file.write_bytes(bytes(data))
        with self.assertRaises(uk.Refused):  # tampered file
            uk.verify_file(self.file, good, self.kp.public_key)

    def test_verify_command_exit_codes(self):
        sig = self.tmp / "x.sig"
        sig.write_text(minisign_sig(self.seed32, self.kp.key_id, self.file.read_bytes(), "version:0.1.7"))
        pub = self.tmp / "x.pub"
        pub.write_text(self.kp.public_key)
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(uk.main(["verify", str(self.file), str(sig), str(pub), "--version", "0.1.7"]), 0)
            self.assertEqual(uk.main(["verify", str(self.file), str(sig), self.kp.public_key]), 0)
            self.assertEqual(uk.main(["verify", str(self.file), str(sig), uk.KeyPair(OTHER_SEED).public_key]), 1)


@unittest.skipIf(tauri_cli() is None and os.environ.get("CLIPFORGE_REQUIRE_TAURI_CLI") != "1",
                 "Tauri CLI not installed (cd app && npm ci)")
class TauriCliAcceptance(unittest.TestCase):
    """The derived key works with the pinned Tauri CLI, and our verify agrees with what it signs."""

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp)

    def sign(self, file: Path, private_key: str, version: str) -> subprocess.CompletedProcess:
        cli = tauri_cli()
        self.assertIsNotNone(cli, "Tauri CLI missing: run npm ci in app/")
        env = {**os.environ, "TAURI_SIGNING_PRIVATE_KEY": private_key, "TAURI_SIGNING_PRIVATE_KEY_PASSWORD": "", "CI": "true"}
        env.pop("TAURI_SIGNING_PRIVATE_KEY_PATH", None)
        return subprocess.run([*cli, "signer", "sign", "--app-version", version, str(file)], cwd=APP, env=env,
                              stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=120)

    def test_cli_signs_with_the_derived_key_and_verify_accepts_only_the_real_thing(self):
        kp = uk.KeyPair(TEST_SEED)
        file = self.tmp / "ClipForge_0.1.7_x64-setup.exe"
        file.write_bytes(hashlib.sha512(b"payload").digest() * 4096)
        r = self.sign(file, kp.private_key, "0.1.7")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertNotIn(kp.private_key, r.stdout + r.stderr)
        sig = (self.tmp / (file.name + ".sig")).read_text().strip()
        lines = base64.b64decode(sig).decode().split("\n")
        self.assertEqual(base64.b64decode(lines[1])[:2], b"ED")  # prehashed, as tauri-plugin-updater expects
        comment = uk.verify_file(file, sig, kp.public_key, "0.1.7")
        self.assertIn("version:0.1.7", comment.split("\t"))
        with self.assertRaises(uk.Refused):
            uk.verify_file(file, sig, kp.public_key, "0.1.8")
        with self.assertRaises(uk.Refused):
            uk.verify_file(file, sig, uk.KeyPair(OTHER_SEED).public_key)
        with self.assertRaises(uk.Refused):
            uk.verify_file(file, sig, uk.placeholder_public_key())
        tampered = bytearray(file.read_bytes())
        tampered[-1] ^= 0x80
        file.write_bytes(bytes(tampered))
        with self.assertRaises(uk.Refused):
            uk.verify_file(file, sig, kp.public_key, "0.1.7")

    def test_cli_rejects_a_key_whose_checksum_is_wrong(self):
        # Proves the CLI really decrypts and checks our key (it is not ignoring the format).
        kp = uk.KeyPair(TEST_SEED)
        lines = base64.b64decode(kp.private_key).decode().split("\n")
        blob = bytearray(base64.b64decode(lines[1]))
        blob[-1] ^= 1
        bad = base64.b64encode(f"{lines[0]}\n{base64.b64encode(bytes(blob)).decode()}\n".encode()).decode()
        file = self.tmp / "x.bin"
        file.write_bytes(b"x" * 100)
        r = self.sign(file, bad, "0.1.7")
        self.assertNotEqual(r.returncode, 0)
        self.assertFalse((self.tmp / "x.bin.sig").exists())


class Placeholder(unittest.TestCase):
    def test_is_a_valid_point_with_a_label_and_no_private_key(self):
        pk = uk.placeholder_public_key()
        self.assertEqual(pk, uk.placeholder_public_key())  # reproducible
        text = base64.b64decode(pk).decode()
        self.assertTrue(text.startswith("untrusted comment: ClipForge PLACEHOLDER updater key"))
        key_id, point = uk.decode_public_key(pk)
        self.assertEqual(key_id, b"PLACEHLD")
        pt = uk._decompress(point)
        self.assertIsNotNone(pt)
        self.assertNotEqual(uk._compress(pt), uk._compress(uk._IDENTITY))
        self.assertEqual(uk._compress(uk._mul(uk._L, pt)), uk._compress(uk._IDENTITY))  # prime-order group
        self.assertNotEqual(pk, uk.KeyPair(TEST_SEED).public_key)

    def test_committed_tauri_conf(self):
        conf = json.loads((APP / "src-tauri" / "tauri.conf.json").read_text(encoding="utf-8"))
        up = conf["plugins"]["updater"]
        # The committed key is the placeholder, never a key derived from a real (or the test) seed.
        self.assertEqual(up["pubkey"], uk.placeholder_public_key())
        self.assertEqual(up["endpoints"], ["https://github.com/alzy1996/clipforge-ai/releases/latest/download/latest.json"])
        self.assertIs(up["requireSignedVersion"], True)
        self.assertEqual(up["windows"], {"installMode": "passive"})
        self.assertNotIn("allowDowngrades", up)
        self.assertFalse(any(k.startswith("dangerous") for k in up))
        # Off when committed, so a local `tauri build` works without the private key; CI's
        # `updater_key.py conf --pubkey` turns it on for the builds it signs.
        self.assertIs(conf["bundle"]["createUpdaterArtifacts"], False)

    def test_update_installer_replaces_the_engine_folder(self):
        # An NSIS update only overwrites files, so an engine file that a newer build renamed or dropped
        # would stay (a stray migration or profile stops the engine). The hook empties <install
        # dir>\engine first, in update mode only, and only when it really is ClipForge's engine.
        conf = json.loads((APP / "src-tauri" / "tauri.conf.json").read_text(encoding="utf-8"))
        hooks = conf["bundle"]["windows"]["nsis"]["installerHooks"]
        self.assertEqual(conf["bundle"]["resources"], {"engine-dist/": "engine/"})
        nsh = (APP / "src-tauri" / hooks).read_text(encoding="utf-8")
        body = [ln.split(";")[0].strip() for ln in nsh.splitlines()]
        body = [ln for ln in body if ln]
        start = body.index("!macro NSIS_HOOK_PREINSTALL")
        end = body.index("!macroend", start)
        # The engine clean-up ends the macro, unchanged (the OneDrive guard runs before it).
        self.assertEqual(body[end - 5:end], [
            "${If} $UpdateMode = 1",
            '${AndIf} ${FileExists} "$INSTDIR\\engine\\launch.json"',
            'DetailPrint "Removing the previous engine files"',
            'RMDir /r "$INSTDIR\\engine"',
            "${EndIf}",
        ])
        # Nothing else is removed: no other RMDir / Delete, and never the data folder.
        self.assertEqual(sum("RMDir" in ln or ln.startswith("Delete") for ln in body), 1)
        self.assertFalse(any("com.tendigital" in ln.lower() for ln in body))

    def test_installer_moves_a_onedrive_install_folder_to_the_default(self):
        # A real install into Desktop under OneDrive failed (2026-12-05, "Error opening file for
        # writing"). The guard sends such a folder to %LOCALAPPDATA%\ClipForge before any copy, then
        # re-points the output path, and restores the registers it borrows.
        conf = json.loads((APP / "src-tauri" / "tauri.conf.json").read_text(encoding="utf-8"))
        nsh = (APP / "src-tauri" / conf["bundle"]["windows"]["nsis"]["installerHooks"]).read_text(encoding="utf-8")
        body = [ln.split(";")[0].strip() for ln in nsh.splitlines()]
        body = [ln for ln in body if ln]
        start = body.index("!macro NSIS_HOOK_PREINSTALL")
        end = body.index("!macroend", start)
        macro = body[start + 1:end]
        self.assertEqual(macro[:3], ["Push $R0", "Push $R1", "Push $R2"])
        self.assertIn("ReadEnvStr $R0 OneDrive", macro)
        self.assertIn('${If} $R1 == "$PROFILE\\OneDrive"', macro)
        move = macro.index('StrCpy $INSTDIR "$LOCALAPPDATA\\ClipForge"')
        self.assertEqual(macro[move + 1], "SetOutPath $INSTDIR")
        self.assertTrue(macro[move - 1].startswith("MessageBox MB_ICONINFORMATION|MB_OK"))
        self.assertTrue(macro[move - 1].endswith("/SD IDOK"))
        pops = macro.index("Pop $R2")
        self.assertEqual(macro[pops:pops + 3], ["Pop $R2", "Pop $R1", "Pop $R0"])
        self.assertLess(move, pops)
        self.assertLess(pops, macro.index("${If} $UpdateMode = 1"))

    def test_pinned_pubkey_file_if_committed(self):
        pinned = HERE / "updater-pubkey.txt"
        if not pinned.exists():
            self.skipTest("tools/updater/updater-pubkey.txt is not committed yet")
        key = pinned.read_text(encoding="utf-8").strip()
        uk.decode_public_key(key)
        self.assertNotEqual(key, uk.placeholder_public_key())
        self.assertNotEqual(key, uk.KeyPair(TEST_SEED).public_key)
        self.assertNotEqual(key, uk.KeyPair(OTHER_SEED).public_key)


class CiHelpers(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp)

    def test_github_env_masks_first_and_never_prints_the_private_key_otherwise(self):
        env_file = self.tmp / "github_env"
        out = io.StringIO()
        with mock.patch.dict(os.environ, {"CLIPFORGE_UPDATE_SEED": OTHER_SEED, "GITHUB_ENV": str(env_file)}), \
                contextlib.redirect_stdout(out):
            self.assertEqual(uk.main(["github-env"]), 0)
        kp = uk.KeyPair(OTHER_SEED)
        printed = out.getvalue().splitlines()
        self.assertEqual(printed[0], f"::add-mask::{kp.private_key}")
        self.assertEqual(sum(kp.private_key in line for line in printed), 1)  # only in the mask line
        self.assertIn(kp.public_key, printed[1])
        written = env_file.read_text().splitlines()
        self.assertEqual(written, [f"TAURI_SIGNING_PRIVATE_KEY={kp.private_key}",
                                   "TAURI_SIGNING_PRIVATE_KEY_PASSWORD=",
                                   f"CLIPFORGE_UPDATER_PUBKEY={kp.public_key}"])

    def test_seed_comes_only_from_the_environment(self):
        with mock.patch.dict(os.environ, {"CLIPFORGE_UPDATE_SEED": ""}), self.assertRaises(SystemExit), \
                contextlib.redirect_stderr(io.StringIO()):
            uk.main(["pubkey"])
        with self.assertRaises(SystemExit):  # no --seed option exists
            with contextlib.redirect_stderr(io.StringIO()):
                uk.main(["pubkey", "--seed", OTHER_SEED])
        out = io.StringIO()
        with mock.patch.dict(os.environ, {"CLIPFORGE_UPDATE_SEED": OTHER_SEED}), contextlib.redirect_stdout(out):
            uk.main(["pubkey"])
        self.assertEqual(out.getvalue().strip(), uk.KeyPair(OTHER_SEED).public_key)

    def run_cli(self, argv: list[str], env: dict[str, str]) -> tuple[int, str]:
        """main(argv) with `env` added; returns (exit code, stdout + stderr)."""
        out = io.StringIO()
        with mock.patch.dict(os.environ, env), contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
            try:
                code = uk.main(argv)
            except SystemExit as e:
                code = e.code if isinstance(e.code, int) else 1
        return code, out.getvalue()

    def test_seed_is_trimmed_so_a_pasted_line_break_never_changes_the_key(self):
        want = uk.KeyPair(OTHER_SEED).public_key
        for padded in (f"  {OTHER_SEED}\n", f"{OTHER_SEED}\r\n", f"\t{OTHER_SEED} "):
            code, out = self.run_cli(["pubkey"], {"CLIPFORGE_UPDATE_SEED": padded})
            self.assertEqual((code, out.strip()), (0, want))

    def test_seeds_under_32_characters_are_refused_without_echoing_them(self):
        short = TEST_SEED + "x"  # 31 characters
        for seed in (TEST_SEED, short, f"   {short}   \n"):
            for argv in (["pubkey"], ["github-env"]):
                env_file = self.tmp / "github_env"
                env = {"CLIPFORGE_UPDATE_SEED": seed, "GITHUB_ENV": str(env_file), "GITHUB_ACTIONS": "true"}
                code, out = self.run_cli(argv, env)
                self.assertEqual(code, 1, (seed, argv))
                self.assertIn("::error title=Update seed too short::", out)
                self.assertNotIn(seed.strip(), out)
                self.assertNotIn(str(len(seed.strip())), out.replace("32", ""))  # not even its length
                self.assertFalse(env_file.exists())  # nothing exported
        code, out = self.run_cli(["pubkey"], {"CLIPFORGE_UPDATE_SEED": TEST_SEED + "xy"})  # 32: accepted
        self.assertEqual((code, out.strip()), (0, uk.KeyPair(TEST_SEED + "xy").public_key))

    def test_github_env_refuses_a_key_that_is_not_the_pinned_one_before_exporting_anything(self):
        env_file = self.tmp / "github_env"
        pin = self.tmp / "updater-pubkey.txt"
        pin.write_text(uk.KeyPair(TEST_SEED).public_key + "\r\n")  # another seed's key, CRLF
        env = {"CLIPFORGE_UPDATE_SEED": OTHER_SEED, "GITHUB_ENV": str(env_file), "GITHUB_ACTIONS": "true"}
        code, out = self.run_cli(["github-env", "--pin", str(pin)], env)
        self.assertEqual(code, 1)
        self.assertIn("::error title=Updater key changed::", out)
        self.assertNotIn("::add-mask::", out)
        self.assertNotIn(uk.KeyPair(OTHER_SEED).private_key, out)
        self.assertFalse(env_file.exists())

    def test_github_env_accepts_the_pinned_key_and_warns_while_no_pin_is_committed(self):
        kp = uk.KeyPair(OTHER_SEED)
        pin = self.tmp / "updater-pubkey.txt"
        pin.write_text(kp.public_key + "\r\n")  # a checkout with CRLF still matches
        env_file = self.tmp / "github_env"
        env = {"CLIPFORGE_UPDATE_SEED": OTHER_SEED, "GITHUB_ENV": str(env_file)}
        code, out = self.run_cli(["github-env", "--pin", str(pin)], env)
        self.assertEqual(code, 0)
        self.assertNotIn("::warning", out)
        self.assertIn(f"CLIPFORGE_UPDATER_PUBKEY={kp.public_key}", env_file.read_text())
        env_file.unlink()
        code, out = self.run_cli(["github-env", "--pin", str(self.tmp / "missing.txt")], env)
        self.assertEqual(code, 0)
        self.assertIn("::warning title=Update key not pinned::", out)
        self.assertLess(out.index("::warning"), out.index("::add-mask::"))
        self.assertIn(f"TAURI_SIGNING_PRIVATE_KEY={kp.private_key}", env_file.read_text())

    def test_conf_sets_version_key_and_updater_artifacts(self):
        conf = self.tmp / "tauri.conf.json"
        shutil.copy(APP / "src-tauri" / "tauri.conf.json", conf)
        kp = uk.KeyPair(TEST_SEED)
        with contextlib.redirect_stdout(io.StringIO()):
            uk.main(["conf", str(conf), "--version", "0.1.31", "--pubkey", kp.public_key])
        d = json.loads(conf.read_text(encoding="utf-8"))
        self.assertEqual((d["version"], d["bundle"]["createUpdaterArtifacts"], d["plugins"]["updater"]["pubkey"]),
                         ("0.1.31", True, kp.public_key))
        shutil.copy(APP / "src-tauri" / "tauri.conf.json", conf)
        with contextlib.redirect_stdout(io.StringIO()):
            uk.main(["conf", str(conf), "--version", "0.1.32", "--no-updater"])
        d = json.loads(conf.read_text(encoding="utf-8"))
        self.assertEqual((d["version"], d["bundle"]["createUpdaterArtifacts"], d["plugins"]["updater"]["pubkey"]),
                         ("0.1.32", False, uk.placeholder_public_key()))
        with self.assertRaises(ValueError):
            uk.set_conf(conf, "0.1.33", "bm90IGEga2V5")

    def test_manifest_matches_the_plugin_schema(self):
        doc = uk.manifest("0.1.7", "c2ln\n", "https://github.com/alzy1996/clipforge-ai/releases/download/v0.1.7/ClipForge_0.1.7_x64-setup.exe",
                          "Build abc1234", datetime(2026, 12, 5, 10, 30, 15, 999, tzinfo=timezone.utc))
        self.assertEqual(doc, {
            "version": "0.1.7",
            "notes": "Build abc1234",
            "pub_date": "2026-12-05T10:30:15Z",
            "platforms": {"windows-x86_64": {
                "signature": "c2ln",
                "url": "https://github.com/alzy1996/clipforge-ai/releases/download/v0.1.7/ClipForge_0.1.7_x64-setup.exe",
            }},
        })
        json.dumps(doc)


if __name__ == "__main__":
    unittest.main()
