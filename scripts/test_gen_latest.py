import json
import os
import subprocess
import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory


SCRIPT = Path(__file__).with_name("gen_latest.py").resolve()
PACKAGES = {
    "windows-x86_64": "AgentHUD_2.2.1_x64-setup.exe",
    "darwin-aarch64": "AgentHUD_aarch64.app.tar.gz",
    "darwin-x86_64": "AgentHUD_x64.app.tar.gz",
}
DMGS = ("AgentHUD_2.2.1_aarch64.dmg", "AgentHUD_2.2.1_x64.dmg")


class ReleaseManifestTest(unittest.TestCase):
    def setUp(self):
        temporary = TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.assets = self.root / "out"
        self.assets.mkdir()
        for name in (*PACKAGES.values(), *DMGS):
            (self.assets / name).write_bytes(b"fixture")
        for name in PACKAGES.values():
            (self.assets / (name + ".sig")).write_text(f"signature for {name}\n", encoding="utf-8")

    def generate(self, base, filename="latest.json"):
        return subprocess.run(
            [sys.executable, SCRIPT, base, self.assets / filename],
            cwd=self.root,
            env={**os.environ, "VERSION": "2.2.1"},
            capture_output=True,
            text=True,
        )

    def test_complete_release_generates_both_manifests(self):
        for host, filename in (("github.example", "latest.json"), ("gitee.example", "gitee-latest.json")):
            result = self.generate(f"https://{host}/download/", filename)
            self.assertEqual(result.returncode, 0, result.stderr)
            manifest = json.loads((self.assets / filename).read_text(encoding="utf-8"))
            self.assertEqual(manifest["version"], "2.2.1")
            self.assertEqual(manifest["platforms"], {
                platform: {"url": f"https://{host}/download/{name}", "signature": f"signature for {name}"}
                for platform, name in PACKAGES.items()
            })

    def assert_rejected(self, *messages):
        result = self.generate("https://github.example/download")
        self.assertNotEqual(result.returncode, 0)
        for message in messages:
            self.assertIn(message, result.stderr)
        self.assertFalse((self.assets / "latest.json").exists())

    def test_missing_installer_rejected_even_with_all_updater_files(self):
        (self.assets / DMGS[1]).unlink()
        self.assert_rejected("darwin-x86_64", "*_x64.dmg")

    def test_two_candidates_for_one_target_rejected(self):
        duplicate = "AgentHUD_2.2.0_x64-setup.exe"
        (self.assets / duplicate).write_bytes(b"fixture")
        self.assert_rejected("windows-x86_64", duplicate, PACKAGES["windows-x86_64"])

    def test_empty_installer_rejected(self):
        (self.assets / DMGS[0]).write_bytes(b"")
        self.assert_rejected("darwin-aarch64", DMGS[0])

    def test_missing_signature_rejected(self):
        signature = PACKAGES["darwin-aarch64"] + ".sig"
        (self.assets / signature).unlink()
        self.assert_rejected("darwin-aarch64", signature, "缺少签名")

    def test_blank_signature_rejected(self):
        signature = PACKAGES["windows-x86_64"] + ".sig"
        (self.assets / signature).write_text(" \n", encoding="utf-8")
        self.assert_rejected("windows-x86_64", signature, "签名为空")
