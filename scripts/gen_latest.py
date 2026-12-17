#!/usr/bin/env python3
"""生成 Tauri updater 的 latest.json（Windows + macOS 双架构）。

用法: python3 scripts/gen_latest.py <下载base_url> <输出文件>

检查 out/ 目录中的三平台安装交付物，然后生成 updater 所需的 latest.json。
版本号取环境变量 VERSION（缺省回退 tauri.conf.json）。
两份 latest.json 内容一致，仅安装包下载 url 指向各自仓库（GitHub / Gitee）。
"""
import json
import os
import sys
from datetime import datetime, timezone
from pathlib import Path

UPDATE_PACKAGES = {
    "windows-x86_64": "*x64-setup.exe",
    "darwin-aarch64": "*_aarch64.app.tar.gz",
    "darwin-x86_64": "*_x64.app.tar.gz",
}
MAC_INSTALLERS = {
    "darwin-aarch64": "*_aarch64.dmg",
    "darwin-x86_64": "*_x64.dmg",
}


def require_package(directory: Path, platform: str, pattern: str) -> Path:
    matches = sorted(directory.glob(pattern))
    if len(matches) != 1:
        found = ", ".join(path.name for path in matches) or "无"
        raise ValueError(f"{platform} 需要一个 {pattern}，实际找到 {found}")
    package = matches[0]
    if not package.is_file() or package.stat().st_size == 0:
        raise ValueError(f"{platform} 安装产物无效或为空：{package.name}")
    return package


def platform_entries(directory: Path, base: str) -> dict:
    platforms = {}
    for platform, pattern in UPDATE_PACKAGES.items():
        package = require_package(directory, platform, pattern)
        signature_path = package.with_name(package.name + ".sig")
        if not signature_path.is_file():
            raise ValueError(f"{platform} 更新包缺少签名：{signature_path.name}")
        signature = signature_path.read_text(encoding="utf-8").strip()
        if not signature:
            raise ValueError(f"{platform} 更新包签名为空：{signature_path.name}")
        platforms[platform] = {"signature": signature, "url": f"{base.rstrip('/')}/{package.name}"}

    for platform, pattern in MAC_INSTALLERS.items():
        require_package(directory, platform, pattern)
    return platforms


def main(base: str, output: Path) -> None:
    version = os.environ.get("VERSION")
    if not version:
        with open("src-tauri/tauri.conf.json", encoding="utf-8") as config:
            version = json.load(config)["version"]

    data = {
        "version": version,
        "notes": f"ZBar {version}",
        "pub_date": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "platforms": platform_entries(Path("out"), base),
    }
    with output.open("w", encoding="utf-8") as manifest:
        json.dump(data, manifest, ensure_ascii=False, indent=2)
    print(f"已生成 {output} (v{version})")


if __name__ == "__main__":
    if len(sys.argv) != 3:
        sys.exit("用法: python3 scripts/gen_latest.py <下载base_url> <输出文件>")
    try:
        main(sys.argv[1], Path(sys.argv[2]))
    except (OSError, ValueError) as error:
        sys.exit(f"无法生成更新清单：{error}")
