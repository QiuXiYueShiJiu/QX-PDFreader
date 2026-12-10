# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright 2026 秋夕月拾旧
"""
生成 .docx 文件关联图标（build/file-icons/docx.ico）。

为什么自己画：
  · 文件关联的图标必须是 .ico（多尺寸、32 位带透明），
    而项目里没有图像库依赖，也不想为了一个图标装 Pillow；
  · 用 Word 的官方图标有商标风险，所以自绘一个「蓝色纸页 + W」的
    同语义图标：一眼能认出是 Word 文档，又不涉及任何品牌素材。

实现：直接拼 32 位 BGRA 的 DIB，再套 ICO 目录头。
用法：python tools/make-docx-icon.py
"""

import os
import struct

SIZES = [16, 24, 32, 48, 64, 128, 256]

# Word 品牌色的近似值（不复制官方素材，只取"文档是蓝色"这一视觉语义）
BLUE = (0x2B, 0x57, 0x9A)
BLUE_LIGHT = (0x41, 0x74, 0xC4)
WHITE = (0xFF, 0xFF, 0xFF)


def dist_to_segment(px, py, x1, y1, x2, y2):
    dx, dy = x2 - x1, y2 - y1
    if dx == 0 and dy == 0:
        return ((px - x1) ** 2 + (py - y1) ** 2) ** 0.5
    t = ((px - x1) * dx + (py - y1) * dy) / float(dx * dx + dy * dy)
    t = max(0.0, min(1.0, t))
    return ((px - (x1 + t * dx)) ** 2 + (py - (y1 + t * dy)) ** 2) ** 0.5


def render(size):
    """返回 size*size 的 RGBA 像素（行序从上到下）。"""
    px = [[(0, 0, 0, 0)] * size for _ in range(size)]
    radius = size * 0.16
    # 圆角矩形底
    for y in range(size):
        for x in range(size):
            # 圆角判定
            cx = min(max(x, radius), size - 1 - radius)
            cy = min(max(y, radius), size - 1 - radius)
            d = ((x - cx) ** 2 + (y - cy) ** 2) ** 0.5
            if d > radius + 0.5:
                continue
            # 竖向渐变，让图标在浅色任务栏上也有体积感
            t = y / max(1, size - 1)
            r = int(BLUE_LIGHT[0] * (1 - t) + BLUE[0] * t)
            g = int(BLUE_LIGHT[1] * (1 - t) + BLUE[1] * t)
            b = int(BLUE_LIGHT[2] * (1 - t) + BLUE[2] * t)
            px[y][x] = (r, g, b, 255)

    # 白色 "W"：四条斜线，粗细随尺寸缩放
    stroke = max(1.2, size * 0.085)
    top = size * 0.28
    bottom = size * 0.72
    left = size * 0.24
    right = size * 0.76
    mid1 = left + (right - left) * 0.33
    mid2 = left + (right - left) * 0.67
    segs = [
        (left, top, mid1, bottom),
        (mid1, bottom, (left + right) / 2.0, top + (bottom - top) * 0.45),
        ((left + right) / 2.0, top + (bottom - top) * 0.45, mid2, bottom),
        (mid2, bottom, right, top),
    ]
    for y in range(size):
        for x in range(size):
            best = min(dist_to_segment(x + 0.5, y + 0.5, *s) for s in segs)
            if best <= stroke:
                # 边缘做一点抗锯齿
                alpha = 1.0 if best <= stroke - 0.6 else max(0.0, (stroke - best) / 0.6)
                if alpha <= 0:
                    continue
                base = px[y][x]
                if base[3] == 0:
                    continue
                r = int(WHITE[0] * alpha + base[0] * (1 - alpha))
                g = int(WHITE[1] * alpha + base[1] * (1 - alpha))
                b = int(WHITE[2] * alpha + base[2] * (1 - alpha))
                px[y][x] = (r, g, b, 255)
    return px


def dib_bytes(pixels, size):
    """ICO 里的图像是「BITMAPINFOHEADER + 自下而上的 BGRA + AND 掩码」。"""
    header = struct.pack(
        '<IiiHHIIiiII',
        40,          # biSize
        size,        # biWidth
        size * 2,    # biHeight（XOR + AND 两张图叠加，所以要两倍）
        1,           # biPlanes
        32,          # biBitCount
        0,           # biCompression = BI_RGB
        0,           # biSizeImage
        0, 0,        # biXPelsPerMeter / biYPelsPerMeter
        0,           # biClrUsed
        0,           # biClrImportant
    )
    body = bytearray()
    for y in range(size - 1, -1, -1):
        for x in range(size):
            r, g, b, a = pixels[y][x]
            body += bytes((b, g, r, a))
    # AND 掩码：32 位图里 Alpha 已经管透明，这里全 0 即可（按 4 字节对齐）
    row = ((size + 31) // 32) * 4
    body += bytes(row * size)
    return header + bytes(body)


def main():
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    out = os.path.join(root, 'build', 'file-icons', 'docx.ico')
    images = [(s, dib_bytes(render(s), s)) for s in SIZES]

    # ICO 目录头 + 各图像
    offset = 6 + 16 * len(images)
    directory = struct.pack('<HHH', 0, 1, len(images))
    payload = b''
    for size, data in images:
        dim = 0 if size >= 256 else size
        directory += struct.pack('<BBBBHHII', dim, dim, 0, 0, 1, 32, len(data), offset)
        offset += len(data)
        payload += data

    with open(out, 'wb') as f:
        f.write(directory + payload)
    print(f'已生成 {out}（{len(images)} 个尺寸，{os.path.getsize(out)} 字节）')


if __name__ == '__main__':
    main()
