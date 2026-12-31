#!/usr/bin/env python3
"""Generate a multi-resolution Windows PNG-in-ICO file in build/.cache.

Cross-platform: works cleanly on Ubuntu CI, macOS, and Windows with ZERO macOS-only tools.
Uses build/icon_1024.png if present, otherwise falls back directly to repo-tracked docs/logo.png.
Uses Pillow (LANCZOS) when available, otherwise falls back to a pure-stdlib PNG decoder/resizer/encoder.
"""

from __future__ import annotations

import pathlib
import struct
import sys
import zlib


def _paeth(a: int, b: int, c: int) -> int:
    p = a + b - c
    pa = abs(p - a)
    pb = abs(p - b)
    pc = abs(p - c)
    if pa <= pb and pa <= pc:
        return a
    if pb <= pc:
        return b
    return c


def _decode_png_rgba(png_bytes: bytes) -> tuple[int, int, bytes]:
    if png_bytes[:8] != b"\x89PNG\r\n\x1a\n":
        raise ValueError("Source icon is not a valid PNG file")
    pos = 8
    width = height = bit_depth = color_type = interlace = 0
    idat = bytearray()
    while pos < len(png_bytes):
        length = struct.unpack(">I", png_bytes[pos : pos + 4])[0]
        ctype = png_bytes[pos + 4 : pos + 8]
        chunk = png_bytes[pos + 8 : pos + 8 + length]
        pos += 12 + length
        if ctype == b"IHDR":
            width, height, bit_depth, color_type, _comp, _filt, interlace = struct.unpack(">IIBBBBB", chunk)
            if bit_depth != 8 or interlace != 0 or color_type not in (2, 6):
                raise ValueError(f"Unsupported PNG format (bit_depth={bit_depth}, color_type={color_type}, interlace={interlace})")
        elif ctype == b"IDAT":
            idat.extend(chunk)
        elif ctype == b"IEND":
            break

    bpp = 4 if color_type == 6 else 3
    stride = width * bpp
    raw = zlib.decompress(bytes(idat))
    out = bytearray(height * width * 4)
    prev = bytearray(stride)
    idx = 0
    for y in range(height):
        ftype = raw[idx]
        idx += 1
        row = bytearray(raw[idx : idx + stride])
        idx += stride
        if ftype == 1:
            for i in range(bpp, stride):
                row[i] = (row[i] + row[i - bpp]) & 0xFF
        elif ftype == 2:
            for i in range(stride):
                row[i] = (row[i] + prev[i]) & 0xFF
        elif ftype == 3:
            for i in range(stride):
                left = row[i - bpp] if i >= bpp else 0
                up = prev[i]
                row[i] = (row[i] + ((left + up) >> 1)) & 0xFF
        elif ftype == 4:
            for i in range(stride):
                left = row[i - bpp] if i >= bpp else 0
                up = prev[i]
                ul = prev[i - bpp] if i >= bpp else 0
                row[i] = (row[i] + _paeth(left, up, ul)) & 0xFF
        elif ftype != 0:
            raise ValueError(f"Unsupported PNG filter type: {ftype}")
        prev = row
        row_out = y * width * 4
        if bpp == 4:
            out[row_out : row_out + width * 4] = row
        else:
            for x in range(width):
                s = x * 3
                d = row_out + x * 4
                out[d] = row[s]
                out[d + 1] = row[s + 1]
                out[d + 2] = row[s + 2]
                out[d + 3] = 255
    return width, height, bytes(out)


def _resize_rgba_bilinear(src: bytes, sw: int, sh: int, dw: int, dh: int) -> bytes:
    if sw == dw and sh == dh:
        return src
    dst = bytearray(dw * dh * 4)
    # Use box averaging when downscaling strongly for clean crisp edges
    if sw >= dw * 2 and sh >= dh * 2:
        for dy in range(dh):
            y0 = (dy * sh) // dh
            y1 = max(y0 + 1, ((dy + 1) * sh) // dh)
            for dx in range(dw):
                x0 = (dx * sw) // dw
                x1 = max(x0 + 1, ((dx + 1) * sw) // dw)
                sr = sg = sb = sa = 0
                cnt = 0
                for sy in range(y0, y1):
                    base = sy * sw * 4
                    for sx in range(x0, x1):
                        p = base + sx * 4
                        a = src[p + 3]
                        sr += src[p] * a
                        sg += src[p + 1] * a
                        sb += src[p + 2] * a
                        sa += a
                        cnt += 1
                di = (dy * dw + dx) * 4
                if sa > 0:
                    dst[di] = min(255, sr // sa)
                    dst[di + 1] = min(255, sg // sa)
                    dst[di + 2] = min(255, sb // sa)
                    dst[di + 3] = min(255, sa // cnt)
        return bytes(dst)

    x_ratio = (sw - 1) / max(1, dw - 1) if dw > 1 else 0.0
    y_ratio = (sh - 1) / max(1, dh - 1) if dh > 1 else 0.0
    for dy in range(dh):
        fy = dy * y_ratio
        y0 = int(fy)
        y1 = min(sh - 1, y0 + 1)
        wy = fy - y0
        for dx in range(dw):
            fx = dx * x_ratio
            x0 = int(fx)
            x1 = min(sw - 1, x0 + 1)
            wx = fx - x0
            p00 = (y0 * sw + x0) * 4
            p10 = (y0 * sw + x1) * 4
            p01 = (y1 * sw + x0) * 4
            p11 = (y1 * sw + x1) * 4
            di = (dy * dw + dx) * 4
            for c in range(4):
                top = src[p00 + c] * (1.0 - wx) + src[p10 + c] * wx
                bot = src[p01 + c] * (1.0 - wx) + src[p11 + c] * wx
                dst[di + c] = max(0, min(255, round(top * (1.0 - wy) + bot * wy)))
    return bytes(dst)


def _encode_png_rgba(rgba: bytes, width: int, height: int) -> bytes:
    def chunk(ctype: bytes, data: bytes) -> bytes:
        crc = zlib.crc32(ctype + data) & 0xFFFFFFFF
        return struct.pack(">I", len(data)) + ctype + data + struct.pack(">I", crc)

    raw_rows = bytearray()
    stride = width * 4
    for y in range(height):
        raw_rows.append(0)
        raw_rows.extend(rgba[y * stride : (y + 1) * stride])

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)
    idat = zlib.compress(bytes(raw_rows), level=9)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", idat) + chunk(b"IEND", b"")


def _generate_png_entries(source_png: pathlib.Path, sizes: list[int]) -> list[tuple[int, bytes]]:
    # Prefer Pillow if available for fastest high-quality resampling
    try:
        from PIL import Image
        import io

        with Image.open(source_png) as img:
            rgba = img.convert("RGBA")
            entries: list[tuple[int, bytes]] = []
            for sz in sizes:
                resized = rgba if rgba.size == (sz, sz) else rgba.resize((sz, sz), Image.Resampling.LANCZOS)
                buf = io.BytesIO()
                resized.save(buf, format="PNG", optimize=True)
                entries.append((sz, buf.getvalue()))
            return entries
    except ImportError:
        pass

    # Pure Python stdlib fallback (for clean Ubuntu CI without Pillow/sips/Cocoa)
    sw, sh, src_rgba = _decode_png_rgba(source_png.read_bytes())
    entries = []
    for sz in sizes:
        resized_rgba = _resize_rgba_bilinear(src_rgba, sw, sh, sz, sz)
        entries.append((sz, _encode_png_rgba(resized_rgba, sz, sz)))
    return entries


def build_ico(png_entries: list[tuple[int, bytes]], out_path: pathlib.Path) -> None:
    count = len(png_entries)
    header = struct.pack("<HHH", 0, 1, count)
    offset = 6 + 16 * count
    dir_bytes = bytearray()
    payload = bytearray()
    for sz, data in png_entries:
        dim = 0 if sz >= 256 else sz
        # width, height, color_count, reserved, planes, bit_count, bytes_in_res, image_offset
        dir_bytes += struct.pack("<BBBBHHII", dim, dim, 0, 0, 1, 32, len(data), offset)
        payload += data
        offset += len(data)
    out_path.write_bytes(header + bytes(dir_bytes) + bytes(payload))


def verify_ico(ico_path: pathlib.Path, expected_sizes: list[int]) -> None:
    data = ico_path.read_bytes()
    if len(data) < 6:
        raise ValueError("Generated ICO file is too small")
    reserved, ico_type, count = struct.unpack("<HHH", data[:6])
    if reserved != 0 or ico_type != 1 or count != len(expected_sizes):
        raise ValueError(f"Invalid ICO header: reserved={reserved}, type={ico_type}, count={count}")
    for i, exp_sz in enumerate(expected_sizes):
        entry = data[6 + i * 16 : 6 + (i + 1) * 16]
        w, h, _cc, _res, _planes, bpp, size, offset = struct.unpack("<BBBBHHII", entry)
        actual_dim = 256 if w == 0 else w
        if actual_dim != exp_sz or (256 if h == 0 else h) != exp_sz or bpp != 32:
            raise ValueError(f"ICO entry {i} mismatch: {w}x{h} {bpp}bpp (expected {exp_sz})")
        png = data[offset : offset + size]
        if png[:8] != b"\x89PNG\r\n\x1a\n":
            raise ValueError(f"ICO entry {i} is not valid PNG data")


def main() -> None:
    root = pathlib.Path(__file__).resolve().parent.parent
    # Keep generated Windows icon files in the hidden build cache.
    build_dir = root / "build" / ".cache"
    build_dir.mkdir(parents=True, exist_ok=True)

    candidates = [build_dir / "icon_1024.png", root / "docs" / "logo.png"]
    source_png = next((p for p in candidates if p.is_file()), None)
    if source_png is None:
        print("Error: Neither build/.cache/icon_1024.png nor docs/logo.png exists.", file=sys.stderr)
        sys.exit(1)

    sizes = [16, 32, 48, 64, 128, 256]
    entries = _generate_png_entries(source_png, sizes)
    ico_out = build_dir / "AppIcon.ico"
    build_ico(entries, ico_out)
    verify_ico(ico_out, sizes)
    print(f"Generated {ico_out} ({ico_out.stat().st_size} bytes) from {source_png.relative_to(root)}")


if __name__ == "__main__":
    main()
