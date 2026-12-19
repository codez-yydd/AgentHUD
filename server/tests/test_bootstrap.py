import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

import bootstrap


class StartupTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.spec = "agenthudfixture>=1.0,<2"
        (self.root / "requirements.txt").write_text(self.spec, encoding="utf-8")
        self.original_path = sys.path[:]
        for item in (
            patch.object(bootstrap, "__file__", str(self.root / "bootstrap.py")),
            patch.object(sys, "path", self.original_path[:]),
            patch.dict(os.environ, AGENTHUD_AUTO_INSTALL="1"),
            patch.object(bootstrap, "_pip_command", return_value=[sys.executable, "-m", "pip"]),
        ):
            item.start()
            self.addCleanup(item.stop)

    def install(self, cmd, **kwargs):
        self.assertEqual(cmd[:3], [sys.executable, "-m", "pip"])
        self.assertEqual(cmd[-1], self.spec)
        dest = Path(cmd[cmd.index("--target") + 1])
        metadata = dest / "agenthudfixture-1.0.dist-info"
        metadata.mkdir(parents=True)
        (metadata / "METADATA").write_text("Name: agenthudfixture\nVersion: 1.0\n")
        (dest / "agenthudfixture.py").touch()

    def test_install_restart_and_repair(self):
        with patch.object(subprocess, "run", side_effect=self.install) as pip:
            bootstrap.prepare_dependencies()
            self.assertEqual(bootstrap._missing(self.spec), [])
            self.assertEqual(bootstrap._missing("agenthudfixture>=1.1"), ["agenthudfixture>=1.1"])
            cache = Path(sys.path[1])
            sys.path[:] = self.original_path
            os.environ["AGENTHUD_AUTO_INSTALL"] = "0"
            bootstrap.prepare_dependencies()
            self.assertEqual(Path(sys.path[1]), cache)
            pip.assert_called_once()
            sys.path[:] = self.original_path
            (cache / "agenthudfixture.py").unlink()
            os.environ["AGENTHUD_AUTO_INSTALL"] = "1"
            bootstrap.prepare_dependencies()
            self.assertEqual(pip.call_count, 2)
            self.assertEqual(bootstrap._missing(self.spec), [])

    def test_timeout_leaves_original_environment(self):
        with patch.object(subprocess, "run", side_effect=subprocess.TimeoutExpired("pip", 60)):
            bootstrap.prepare_dependencies()
        self.assertEqual(sys.path, self.original_path)
        self.assertFalse(list((self.root / ".agenthud-deps").iterdir()))

    def test_opt_out(self):
        os.environ["AGENTHUD_AUTO_INSTALL"] = "0"
        with patch.object(subprocess, "run") as pip:
            bootstrap.prepare_dependencies()
            pip.assert_not_called()
        self.assertEqual(sys.path, self.original_path)
