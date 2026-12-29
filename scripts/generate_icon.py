#!/usr/bin/env python3
"""Generate a crisp macOS squircle AppIcon.icns for 飞天云课堂 (zero external Python deps)."""

import math
import pathlib
import struct
import subprocess
import zlib


def write_png(path: pathlib.Path, width: int, height: int, rgba_bytes: bytes) -> None:
    def chunk(tag: bytes, data: bytes) -> bytes:
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)

    raw_rows = bytearray()
    stride = width * 4
    for y in range(height):
        raw_rows.append(0)  # filter type 0 (None)
        raw_rows.extend(rgba_bytes[y * stride : (y + 1) * stride])

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)
    png = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", zlib.compress(bytes(raw_rows), 9)) + chunk(b"IEND", b"")
    path.write_bytes(png)


def sd_rounded_box(px: float, py: float, bx: float, by: float, r: float) -> float:
    qx = abs(px) - bx + r
    qy = abs(py) - by + r
    return math.hypot(max(qx, 0.0), max(qy, 0.0)) + min(max(qx, qy), 0.0) - r


def sd_segment(px: float, py: float, ax: float, ay: float, bx: float, by: float) -> float:
    pax, pay = px - ax, py - ay
    bax, bay = bx - ax, by - ay
    h = max(0.0, min(1.0, (pax * bax + pay * bay) / (bax * bax + bay * bay)))
    return math.hypot(pax - bax * h, pay - bay * h)


def mix(a: float, b: float, t: float) -> float:
    return a + (b - a) * t


def render_icon(size: int = 1024) -> bytes:
    buf = bytearray(size * size * 4)
    half = size / 2.0
    box_half = size * 0.405
    corner_r = size * 0.185

    # Flight emblem vertices (normalized around center)
    top = (0.0, -0.225 * size)
    right = (0.205 * size, 0.19 * size)
    mid = (0.0, 0.095 * size)
    left = (-0.205 * size, 0.19 * size)
    stroke_w = size * 0.042
    dot_cy = -0.005 * size
    dot_r = size * 0.036

    for y in range(size):
        py = y + 0.5 - half
        row_off = y * size * 4
        for x in range(size):
            px = x + 0.5 - half
            d_box = sd_rounded_box(px, py, box_half, box_half, corner_r)
            if d_box > 1.5:
                continue

            alpha = max(0.0, min(1.0, 0.5 - d_box))
            # Subtle cobalt-indigo dark gradient matching UI 2.0
            t = max(0.0, min(1.0, (py + box_half) / (2.0 * box_half)))
            s = max(0.0, min(1.0, (px + box_half) / (2.0 * box_half)))
            r = mix(38.0, 18.0, t) + (1.0 - s) * 8.0
            g = mix(46.0, 21.0, t) + (1.0 - s) * 10.0
            b = mix(78.0, 34.0, t) + (1.0 - s) * 14.0

            # Soft radial glow near top center
            glow_d = math.hypot(px, py + 0.1 * size) / (size * 0.46)
            glow = max(0.0, 1.0 - glow_d) ** 2.2
            r += glow * 34.0
            g += glow * 42.0
            b += glow * 68.0

            # Crisp geometric rim highlight
            if -2.5 < d_box < 0.5:
                rim = 1.0 - abs(d_box + 0.8) / 1.8
                rim = max(0.0, rim) * 0.22
                r = mix(r, 200.0, rim)
                g = mix(g, 212.0, rim)
                b = mix(b, 255.0, rim)

            # Emblem stroke: clean flight / play chevron
            d1 = sd_segment(px, py, top[0], top[1], right[0], right[1])
            d2 = sd_segment(px, py, right[0], right[1], mid[0], mid[1])
            d3 = sd_segment(px, py, mid[0], mid[1], left[0], left[1])
            d4 = sd_segment(px, py, left[0], left[1], top[0], top[1])
            d_stroke = min(d1, d2, d3, d4) - stroke_w * 0.5
            d_dot = math.hypot(px, py - dot_cy) - dot_r
            d_emblem = min(d_stroke, d_dot)

            if d_emblem < 1.5:
                ea = max(0.0, min(1.0, 0.5 - d_emblem))
                r = mix(r, 224.0, ea)
                g = mix(g, 230.0, ea)
                b = mix(b, 255.0, ea)

            idx = row_off + x * 4
            buf[idx] = int(max(0, min(255, r)))
            buf[idx + 1] = int(max(0, min(255, g)))
            buf[idx + 2] = int(max(0, min(255, b)))
            buf[idx + 3] = int(max(0, min(255, alpha * 255.0)))

    return bytes(buf)


def main() -> None:
    root = pathlib.Path(__file__).resolve().parent.parent
    build_dir = root / "build"
    iconset = build_dir / "AppIcon.iconset"
    iconset.mkdir(parents=True, exist_ok=True)

    master_png = build_dir / "icon_1024.png"
    pixels = render_icon(1024)
    write_png(master_png, 1024, 1024, pixels)

    sizes = [
        ("icon_16x16.png", 16),
        ("icon_16x16@2x.png", 32),
        ("icon_32x32.png", 32),
        ("icon_32x32@2x.png", 64),
        ("icon_128x128.png", 128),
        ("icon_128x128@2x.png", 256),
        ("icon_256x256.png", 256),
        ("icon_256x256@2x.png", 512),
        ("icon_512x512.png", 512),
        ("icon_512x512@2x.png", 1024),
    ]
    for name, sz in sizes:
        dest = iconset / name
        subprocess.run(
            ["sips", "-z", str(sz), str(sz), str(master_png), "--out", str(dest)],
            check=True,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )

    icns_out = build_dir / "AppIcon.icns"
    subprocess.run(["iconutil", "-c", "icns", str(iconset), "-o", str(icns_out)], check=True)
    print(f"Generated {icns_out}")


if __name__ == "__main__":
    main()
