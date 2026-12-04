#!/usr/bin/env python3
"""从品牌原稿生成透明底的桌面系统图标。

应用图标（src-tauri/icons/icon.png）带一块深色圆角底板，直接放进菜单栏 /
托盘是一块黑色小方块。这个脚本提取标志图形，去掉底板、外框线和光晕，
供托盘、Windows 任务栏和 macOS Dock 使用。

用法: python3 scripts/gen_tray_icon.py          （依赖 Pillow：pip install pillow）
输出:
  - src-tauri/icons/tray-icon.png      macOS 菜单栏用，由 src-tauri/src/lib.rs 的
                                       TRAY_ICON 引用。tray-icon 库把图标固定显示成
                                       18pt 高、宽度按比例，@2x 屏幕上 1pt = 2px，
                                       所以画布高 36px；标志是个横向的「A」，画布
                                       宽度随标志的长宽比来，标志高 13pt。
  - src-tauri/icons/tray-icon-32.png   32×32，其它平台的托盘用（托盘图标是正方形的）。
  - src-tauri/icons/icon.ico          Windows 可执行文件、任务栏和安装程序。
  - src-tauri/icons/icon.icns         macOS 应用包（Dock 和 Finder）。

品牌原稿换了之后要重新跑一次，再确认系统浅色 / 深色背景下都看得清。

做法:
  - 实心 = 亮度（RGB 最大值）高于 T_SOLID 的像素：蓝紫色缎带、面板描边和色条；
    面积很小的实心块（底板光晕的碎点）先丢掉；
  - 实心外扩 1px 的一圈只按亮度给半透明（抗锯齿边），再按深色底反混合；
  - 面板内部是被描边围起来的封闭暗区（从四边泛洪走不到），保持不透明的深蓝；
  - 底板、外框线、周围的光晕全部去掉。
"""
import os
import sys
from collections import deque

from PIL import Image

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = os.path.join(ROOT, "src-tauri", "icons", "icon.png")

# 标志图形在 512px 原图里大约占 x 120–400、y 170–330；四周多留一些，
# 光晕由阈值滤掉
CROP = (60, 86, 452, 340)
# 原图标底板的颜色，用来把抗锯齿边反混合回「图形自己的颜色」
BG = (5, 8, 25)
T_SOLID, T_EDGE = 140, 45
MIN_BLOB = 150          # 小于这个像素数的实心块丢掉
MAC_CANVAS_H = 36        # macOS：18pt @2x
MAC_MARK_H = 26          # macOS：标志高 13pt（上下各留 2.5pt）
MAC_PAD_X = 4            # macOS：标志左右各留 2pt
OTHER_SIZE = 32          # 其它平台：32×32 的正方形画布
SQUARE_PAD_RATIO = 0.09  # 正方形系统图标：四周留白
ICO_SIZES = (16, 20, 24, 32, 40, 48, 64, 128, 256)
ICNS_SIZES = (32, 64, 128, 256, 512, 1024)


def extract_mark(im):
    g = im.crop(CROP)
    w, h = g.size
    raw = g.load()
    mx = [[max(raw[x, y][:3]) for x in range(w)] for y in range(h)]
    solid = [[mx[y][x] > T_SOLID for x in range(w)] for y in range(h)]

    # 丢掉面积太小的实心块
    seen = [[False] * w for _ in range(h)]
    for sy in range(h):
        for sx in range(w):
            if not solid[sy][sx] or seen[sy][sx]:
                continue
            comp, q = [], deque([(sx, sy)])
            seen[sy][sx] = True
            while q:
                x, y = q.popleft()
                comp.append((x, y))
                for nx, ny in ((x + 1, y), (x - 1, y), (x, y + 1), (x, y - 1)):
                    if 0 <= nx < w and 0 <= ny < h and solid[ny][nx] and not seen[ny][nx]:
                        seen[ny][nx] = True
                        q.append((nx, ny))
            if len(comp) < MIN_BLOB:
                for x, y in comp:
                    solid[y][x] = False

    near = [[False] * w for _ in range(h)]
    for y in range(h):
        for x in range(w):
            if solid[y][x]:
                for ny in (y - 1, y, y + 1):
                    for nx in (x - 1, x, x + 1):
                        if 0 <= nx < w and 0 <= ny < h:
                            near[ny][nx] = True

    # 从四边泛洪：走不到、又不是实心的地方 = 被描边围起来的面板内部
    outside = [[False] * w for _ in range(h)]
    q = deque()
    for x in range(w):
        for y in (0, h - 1):
            if not near[y][x]:
                outside[y][x] = True
                q.append((x, y))
    for y in range(h):
        for x in (0, w - 1):
            if not near[y][x] and not outside[y][x]:
                outside[y][x] = True
                q.append((x, y))
    while q:
        x, y = q.popleft()
        for nx, ny in ((x + 1, y), (x - 1, y), (x, y + 1), (x, y - 1)):
            if 0 <= nx < w and 0 <= ny < h and not near[ny][nx] and not outside[ny][nx]:
                outside[ny][nx] = True
                q.append((nx, ny))

    res = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    box = [w, h, 0, 0]
    for y in range(h):
        for x in range(w):
            r, g_, b, _ = raw[x, y]
            m = mx[y][x]
            if m < T_EDGE:
                continue
            if solid[y][x] or not outside[y][x]:
                col, a = (r, g_, b), 255
                box = [min(box[0], x), min(box[1], y), max(box[2], x), max(box[3], y)]
            elif near[y][x]:
                af = min(1.0, (m - T_EDGE) / (T_SOLID - T_EDGE))
                if af < 0.08:
                    continue
                col = tuple(
                    max(0, min(255, round((c - (1 - af) * bgc) / af)))
                    for c, bgc in zip((r, g_, b), BG)
                )
                a = round(af * 255)
            else:
                continue
            res.putpixel((x, y), col + (a,))

    return res.crop((box[0], box[1], box[2] + 1, box[3] + 1))


def mac_icon(mark):
    """macOS 菜单栏：画布高 18pt，标志高 13pt，左右留白，画布宽度随标志来。"""
    mark_w = round(mark.width * MAC_MARK_H / mark.height)
    icon = Image.new("RGBA", (mark_w + MAC_PAD_X * 2, MAC_CANVAS_H), (0, 0, 0, 0))
    scaled = mark.resize((mark_w, MAC_MARK_H), Image.LANCZOS)
    icon.alpha_composite(scaled, (MAC_PAD_X, (MAC_CANVAS_H - MAC_MARK_H) // 2))
    return icon


def square_icon(mark, size):
    """在正方形透明画布内按比例缩放并居中。"""
    inner = round(size * (1 - SQUARE_PAD_RATIO * 2))
    scale = min(inner / mark.width, inner / mark.height)
    w, h = max(1, round(mark.width * scale)), max(1, round(mark.height * scale))
    icon = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    icon.alpha_composite(mark.resize((w, h), Image.LANCZOS), ((size - w) // 2, (size - h) // 2))
    return icon


def main():
    if not os.path.exists(SRC):
        sys.exit(f"找不到应用图标: {SRC}")
    mark = extract_mark(Image.open(SRC).convert("RGBA"))
    icons_dir = os.path.join(ROOT, "src-tauri", "icons")
    outputs = {
        "tray-icon.png": mac_icon(mark),
        "tray-icon-32.png": square_icon(mark, OTHER_SIZE),
    }
    for name, icon in outputs.items():
        path = os.path.join(icons_dir, name)
        icon.save(path)
        print(f"{path}  {icon.width}×{icon.height}  （标志 {mark.width}×{mark.height}）")

    for name, sizes in (("icon.ico", ICO_SIZES), ("icon.icns", ICNS_SIZES)):
        path = os.path.join(icons_dir, name)
        frames = [square_icon(mark, size) for size in sizes]
        frames[-1].save(path, sizes=[frame.size for frame in frames], append_images=frames[:-1])
        print(f"{path}  {', '.join(str(size) for size in sizes)} px")


if __name__ == "__main__":
    main()
