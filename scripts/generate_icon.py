#!/usr/bin/env python3
"""Generate a sculpted macOS squircle AppIcon.icns for 补天云课堂 (zero external Python deps)."""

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
        raw_rows.append(0)
        raw_rows.extend(rgba_bytes[y * stride : (y + 1) * stride])

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)
    png = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", zlib.compress(bytes(raw_rows), 9)) + chunk(b"IEND", b"")
    path.write_bytes(png)


def sd_rounded_box(px: float, py: float, bx: float, by: float, r: float) -> float:
    qx = abs(px) - bx + r
    qy = abs(py) - by + r
    return math.hypot(max(qx, 0.0), max(qy, 0.0)) + min(max(qx, qy), 0.0) - r


def sd_polygon(px: float, py: float, pts: list[tuple[float, float]]) -> float:
    """Exact signed distance to a simple closed polygon (negative inside)."""
    n = len(pts)
    dx = px - pts[0][0]
    dy = py - pts[0][1]
    d = dx * dx + dy * dy
    s = 1.0
    j = n - 1
    for i in range(n):
        ex = pts[j][0] - pts[i][0]
        ey = pts[j][1] - pts[i][1]
        wx = px - pts[i][0]
        wy = py - pts[i][1]
        denom = ex * ex + ey * ey
        t = max(0.0, min(1.0, (wx * ex + wy * ey) / denom)) if denom > 0 else 0.0
        bx = wx - ex * t
        by = wy - ey * t
        d = min(d, bx * bx + by * by)

        c1 = py >= pts[i][1]
        c2 = py < pts[j][1]
        c3 = ex * wy > ey * wx
        if (c1 and c2 and c3) or (not c1 and not c2 and not c3):
            s = -s
        j = i
    return s * math.sqrt(d)


def mix(a: float, b: float, t: float) -> float:
    return a + (b - a) * t


def clamp01(t: float) -> float:
    return 0.0 if t < 0.0 else (1.0 if t > 1.0 else t)


def blend(r: float, g: float, b: float, nr: float, ng: float, nb: float, alpha: float) -> tuple[float, float, float]:
    a = clamp01(alpha)
    return mix(r, nr, a), mix(g, ng, a), mix(b, nb, a)


def render_icon(size: int = 1024) -> bytes:
    buf = bytearray(size * size * 4)
    half = size / 2.0
    box_half = size * 0.405
    corner_r = size * 0.185

    # Sculpted twin-wing play-prism emblem (centered with optical offset)
    # Upper wing: sleek aerodynamic delta sweeping up-right (reads as both wing and play chevron)
    upper_wing = [
        (-0.205 * size, -0.025 * size),
        (0.245 * size, -0.175 * size),
        (0.045 * size, 0.095 * size),
        (-0.075 * size, 0.032 * size),
    ]
    # Lower wing: nested supporting indigo prism facet
    lower_wing = [
        (-0.185 * size, 0.048 * size),
        (0.030 * size, 0.130 * size),
        (0.185 * size, 0.028 * size),
        (-0.025 * size, 0.255 * size),
    ]
    # Subtle soft highlight crest inside upper wing
    round_r = size * 0.026

    for y in range(size):
        py = y + 0.5 - half
        row_off = y * size * 4
        for x in range(size):
            px = x + 0.5 - half
            d_box = sd_rounded_box(px, py, box_half, box_half, corner_r)
            if d_box > 1.5:
                continue

            alpha = clamp01(0.5 - d_box)

            # Obsidian-indigo diagonal base (#131726 -> #222B4D)
            diag = clamp01(((px + box_half) * 0.55 + (py + box_half) * 0.45) / (2.0 * box_half))
            top_t = clamp01((py + box_half) / (2.0 * box_half))
            r = mix(28.0, 16.0, top_t) + diag * 6.0
            g = mix(36.0, 20.0, top_t) + diag * 9.0
            b = mix(68.0, 36.0, top_t) + diag * 16.0

            # Soft top-left atmospheric periwinkle glow (Apple/Linear glass feel)
            glow_tl = max(0.0, 1.0 - math.hypot(px + 0.18 * size, py + 0.22 * size) / (size * 0.58)) ** 2.1
            r += glow_tl * 38.0
            g += glow_tl * 48.0
            b += glow_tl * 88.0

            # Subtle bottom-right slate-blue counter glow
            glow_br = max(0.0, 1.0 - math.hypot(px - 0.22 * size, py - 0.24 * size) / (size * 0.50)) ** 2.4
            r += glow_br * 14.0
            g += glow_br * 20.0
            b += glow_br * 42.0

            # Soft inner specular top band
            sheen = max(0.0, 1.0 - (py + box_half) / (size * 0.34)) ** 2.5 * 0.09
            r, g, b = blend(r, g, b, 215.0, 224.0, 255.0, sheen)

            # Distance to lower & upper sculpted wing facets (slightly rounded corners)
            d_low = sd_polygon(px, py, lower_wing) - round_r
            d_up = sd_polygon(px, py, upper_wing) - round_r

            # Soft drop shadows cast beneath wings
            d_low_sh = sd_polygon(px, py - size * 0.028, lower_wing) - round_r
            if d_low_sh < size * 0.075:
                sh = clamp01(1.0 - max(0.0, d_low_sh) / (size * 0.075)) ** 2.2 * 0.42
                r, g, b = blend(r, g, b, 6.0, 8.0, 16.0, sh)

            # Render lower cobalt-indigo wing (#7A8CD8 -> #515D8C)
            if d_low < 1.5:
                la = clamp01(0.5 - d_low)
                lt = clamp01((py - 0.02 * size) / (0.26 * size))
                ls = clamp01((px + 0.18 * size) / (0.38 * size))
                lr = mix(132.0, 82.0, lt) + ls * 14.0
                lg = mix(148.0, 96.0, lt) + ls * 16.0
                lb = mix(226.0, 152.0, lt) + ls * 20.0
                # Soft inner bevel along top-left edge
                if -size * 0.012 < d_low < 0.0:
                    bev = clamp01(1.0 + d_low / (size * 0.012)) * 0.25
                    lr, lg, lb = blend(lr, lg, lb, 220.0, 228.0, 255.0, bev)
                r, g, b = blend(r, g, b, lr, lg, lb, la)

            # Ambient shadow from upper wing onto lower wing
            d_up_sh = sd_polygon(px, py - size * 0.022, upper_wing) - round_r
            if d_up_sh < size * 0.055:
                ush = clamp01(1.0 - max(0.0, d_up_sh) / (size * 0.055)) ** 2.0 * 0.36
                r, g, b = blend(r, g, b, 14.0, 18.0, 38.0, ush)

            # Render upper pearlescent lavender-white wing (#EAEFFF -> #BCC7FD)
            if d_up < 1.5:
                ua = clamp01(0.5 - d_up)
                ut = clamp01((px + 0.21 * size) / (0.46 * size))
                uv = clamp01((py + 0.18 * size) / (0.28 * size))
                ur = mix(244.0, 190.0, ut * 0.55 + uv * 0.45)
                ug = mix(247.0, 202.0, ut * 0.55 + uv * 0.45)
                ub = mix(255.0, 253.0, ut * 0.4 + uv * 0.6)
                # Subtle bright edge specular
                if -size * 0.010 < d_up < 0.0:
                    eb = clamp01(1.0 + d_up / (size * 0.010)) * 0.30
                    ur, ug, ub = blend(ur, ug, ub, 255.0, 255.0, 255.0, eb)
                r, g, b = blend(r, g, b, ur, ug, ub, ua)

            # Crisp 1.5px glass rim highlight on squircle border
            if -3.0 < d_box < 0.5:
                rim = max(0.0, 1.0 - abs(d_box + 1.0) / 2.0) * 0.26
                top_bias = clamp01(1.15 - top_t)
                r, g, b = blend(r, g, b, 210.0, 222.0, 255.0, rim * (0.55 + 0.45 * top_bias))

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
