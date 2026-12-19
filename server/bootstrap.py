"""Check the server dependencies on direct launch only, before importing Flask."""
import hashlib
import importlib
import importlib.metadata
import importlib.util
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile


def _release(value):
    match = re.match(r"\d+(?:\.\d+)*", value)
    if not match:
        return ()
    return tuple(map(int, match.group().split("."))) + (0,) * (3 - match.group().count("."))


def _missing(requirements):
    # requirements.txt contains simple numeric bounds. Don't pass arbitrary
    # pip directives or package URLs to an unattended installer.
    missing = []
    for line in requirements.splitlines():
        spec = line.split("#", 1)[0].strip()
        if not spec:
            continue
        match = re.fullmatch(r"([a-zA-Z][\w.-]*)>=(\d+(?:\.\d+)*)(?:,<(\d+(?:\.\d+)*))?", spec)
        if not match:
            raise ValueError("Unsupported dependency declaration in requirements.txt")
        name, lower, upper = match.groups()

        try:
            version = _release(importlib.metadata.version(name))
            if (version >= _release(lower) and (not upper or version < _release(upper))
                    and importlib.util.find_spec(name.lower()) is not None):
                continue
        except importlib.metadata.PackageNotFoundError:
            pass
        missing.append(spec)
    return missing


def _pip_command():
    if importlib.util.find_spec("pip"):
        return [sys.executable, "-m", "pip"]
    # Some embedded/virtual Python installs ship pip only as an ensurepip
    # wheel. Run it directly without installing pip into the system Python.
    import ensurepip
    bundled = Path(ensurepip.__file__).parent / "_bundled"
    wheel = next(bundled.glob("pip-*.whl"), None)
    if not wheel:
        raise ImportError("pip unavailable")
    return [sys.executable, "-c",
            "import runpy,sys; sys.path.insert(0,sys.argv.pop(1)); runpy.run_module('pip',run_name='__main__')",
            str(wheel)]


def _activate(directory):
    sys.path.insert(1, str(directory))
    importlib.invalidate_caches()


def prepare_dependencies():
    root = Path(__file__).resolve().parent
    try:
        requirements = (root / "requirements.txt").read_text(encoding="utf-8")
        missing = _missing(requirements)
        if not missing:
            return
        # The same service directory may later run in a different virtualenv.
        key = hashlib.sha256("\n".join(missing).encode()).hexdigest()[:12]
        cache = root / ".agenthud-deps"
        target = cache / f"{sys.implementation.cache_tag}-{key}"
        repair = target.is_dir()
        if repair:
            _activate(target)
            if not _missing(requirements):
                return
            sys.path.remove(str(target))
        if os.environ.get("AGENTHUD_AUTO_INSTALL") == "0":
            return
        print("[zbar-sync] 正在自动安装 " + ", ".join(missing), flush=True)
        cache.mkdir(mode=0o700, exist_ok=True)
        # Publish only complete installations. A timeout or a failed download
        # must not shadow working packages on this or the next startup.
        with tempfile.TemporaryDirectory(dir=cache) as staging:
            dest = Path(staging) / "packages"
            cmd = _pip_command() + [
                "--disable-pip-version-check", "--no-input", "install",
                "--only-binary=:all:", "--no-compile", "--retries", "1",
                "--timeout", "5", "--target", str(dest), *missing,
            ]
            subprocess.run(cmd, check=True, timeout=60, stdout=subprocess.DEVNULL)
            _activate(dest)
            try:
                if _missing(requirements):
                    raise ImportError("incomplete dependency installation")
            finally:
                sys.path.remove(str(dest))
            if repair:
                # Keep a broken cache out of the import path on repair.
                target.rename(Path(staging) / "previous")
            try:
                dest.rename(target)
            except OSError:
                if not target.is_dir():
                    raise
            _activate(target)
        print("[zbar-sync] 依赖就绪", flush=True)
    except (OSError, ImportError, ValueError, subprocess.SubprocessError) as exc:
        print(f"[zbar-sync] 自动安装未完成（{type(exc).__name__}），继续使用已有依赖。"
              "可检查 pip、网络和服务目录写权限。", file=sys.stderr, flush=True)
