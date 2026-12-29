#!/usr/bin/env python3
"""Generate a multi-resolution Windows PNG-in-ICO file (build/AppIcon.ico) from build/icon_1024.png."""

import pathlib
import struct
import subprocess
import tempfile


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


def main() -> None:
    root = pathlib.Path(__file__).resolve().parent.parent
    build_dir = root / "build"
    build_dir.mkdir(parents=True, exist_ok=True)
    master_png = build_dir / "icon_1024.png"

    if not master_png.exists():
        print("[icon] build/icon_1024.png missing, running generate_icon.py...")
        subprocess.run(["python3", str(root / "scripts" / "generate_icon.py")], check=True)

    sizes = [16, 32, 48, 64, 128, 256]
    entries: list[tuple[int, bytes]] = []
    with tempfile.TemporaryDirectory() as td:
        td_path = pathlib.Path(td)
        for sz in sizes:
            out_png = td_path / f"icon_{sz}.png"
            subprocess.run(
                ["sips", "-z", str(sz), str(sz), str(master_png), "--out", str(out_png)],
                check=True,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            entries.append((sz, out_png.read_bytes()))

    ico_out = build_dir / "AppIcon.ico"
    build_ico(entries, ico_out)
    print(f"Generated {ico_out} ({ico_out.stat().st_size} bytes)")


if __name__ == "__main__":
    main()
