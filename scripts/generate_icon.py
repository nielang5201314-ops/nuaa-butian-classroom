#!/usr/bin/env python3
"""Generate a sculpted 1024x1024 macOS squircle AppIcon.icns for 补天云课堂 using native CoreGraphics."""

import pathlib
import shutil
import struct
import subprocess
import sys
import tempfile

SWIFT_ICON_SRC = r'''
import Cocoa
import CoreGraphics

guard CommandLine.arguments.count >= 2 else {
    fputs("Usage: icon_gen <output.png>\n", stderr)
    exit(1)
}
let outPath = CommandLine.arguments[1]
let size: CGFloat = 1024
let intSize = Int(size)

let colorSpace = CGColorSpace(name: CGColorSpace.sRGB)!
guard let ctx = CGContext(
    data: nil,
    width: intSize,
    height: intSize,
    bitsPerComponent: 8,
    bytesPerRow: intSize * 4,
    space: colorSpace,
    bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
) else {
    fputs("Failed to create CGContext\n", stderr)
    exit(1)
}

ctx.setAllowsAntialiasing(true)
ctx.setShouldAntialias(true)
ctx.interpolationQuality = .high

// Flip to top-left origin for intuitive vector geometry matching SVG
ctx.translateBy(x: 0, y: size)
ctx.scaleBy(x: 1, y: -1)

func color(_ hex: UInt32, _ alpha: CGFloat = 1.0) -> CGColor {
    let r = CGFloat((hex >> 16) & 0xFF) / 255.0
    let g = CGFloat((hex >> 8) & 0xFF) / 255.0
    let b = CGFloat(hex & 0xFF) / 255.0
    return CGColor(colorSpace: colorSpace, components: [r, g, b, alpha])!
}

func roundedTrianglePath(cx: CGFloat, cy: CGFloat, radius: CGFloat, cornerR: CGFloat, angleDeg: CGFloat) -> CGPath {
    let rad = angleDeg * .pi / 180.0
    // Equilateral-ish play triangle pointing right
    let rawPts: [CGPoint] = [
        CGPoint(x: radius * 1.02, y: 0),
        CGPoint(x: -radius * 0.72, y: -radius * 0.90),
        CGPoint(x: -radius * 0.72, y: radius * 0.90),
    ]
    let pts: [CGPoint] = rawPts.map { p in
        let rx = p.x * cos(rad) - p.y * sin(rad)
        let ry = p.x * sin(rad) + p.y * cos(rad)
        return CGPoint(x: cx + rx, y: cy + ry)
    }
    let path = CGMutablePath()
    let mid01 = CGPoint(x: (pts[0].x + pts[1].x) * 0.5, y: (pts[0].y + pts[1].y) * 0.5)
    path.move(to: mid01)
    for i in 1...3 {
        let a = pts[i % 3]
        let b = pts[(i + 1) % 3]
        path.addArc(tangent1End: a, tangent2End: b, radius: cornerR)
    }
    path.closeSubpath()
    return path
}

func star4Path(cx: CGFloat, cy: CGFloat, outer: CGFloat, inner: CGFloat) -> CGPath {
    let p = CGMutablePath()
    p.move(to: CGPoint(x: cx, y: cy - outer))
    p.addCurve(to: CGPoint(x: cx + outer, y: cy),
               control1: CGPoint(x: cx, y: cy - inner),
               control2: CGPoint(x: cx + inner, y: cy))
    p.addCurve(to: CGPoint(x: cx, y: cy + outer),
               control1: CGPoint(x: cx + inner, y: cy),
               control2: CGPoint(x: cx, y: cy + inner))
    p.addCurve(to: CGPoint(x: cx - outer, y: cy),
               control1: CGPoint(x: cx, y: cy + inner),
               control2: CGPoint(x: cx - inner, y: cy))
    p.addCurve(to: CGPoint(x: cx, y: cy - outer),
               control1: CGPoint(x: cx - inner, y: cy),
               control2: CGPoint(x: cx, y: cy - inner))
    p.closeSubpath()
    return p
}

// 1. macOS Big Sur / Sequoia squircle base (824x824 centered)
let boxRect = CGRect(x: 100, y: 100, width: 824, height: 824)
let squircle = CGPath(roundedRect: boxRect, cornerWidth: 185, cornerHeight: 185, transform: nil)

// Subtle outer shadow
ctx.saveGState()
ctx.setShadow(offset: CGSize(width: 0, height: 14), blur: 32, color: color(0x0B153A, 0.34))
ctx.addPath(squircle)
ctx.setFillColor(color(0x1E40AF))
ctx.fillPath()
ctx.restoreGState()

// Clip to squircle and paint vibrant diagonal blue -> sky-cyan gradient (#1E40AF -> #0284C7 -> #00B4D8)
ctx.saveGState()
ctx.addPath(squircle)
ctx.clip()

let bgGrad = CGGradient(
    colorsSpace: colorSpace,
    colors: [color(0x1E3AA8), color(0x1465C8), color(0x00A8DA), color(0x12C6EA)] as CFArray,
    locations: [0.0, 0.38, 0.78, 1.0]
)!
ctx.drawLinearGradient(bgGrad, start: CGPoint(x: 110, y: 920), end: CGPoint(x: 920, y: 96), options: [.drawsBeforeStartLocation, .drawsAfterEndLocation])

// Soft ambient top-right cyan halo for depth (startRadius 0 prevents solid center disc!)
let glowGrad = CGGradient(
    colorsSpace: colorSpace,
    colors: [color(0x67E8F9, 0.36), color(0x67E8F9, 0.0)] as CFArray,
    locations: [0.0, 1.0]
)!
ctx.drawRadialGradient(glowGrad, startCenter: CGPoint(x: 780, y: 240), startRadius: 0, endCenter: CGPoint(x: 780, y: 240), endRadius: 480, options: [])

// Subtle bottom-left deep indigo vignette
let vigGrad = CGGradient(
    colorsSpace: colorSpace,
    colors: [color(0x1E2F8F, 0.38), color(0x1E2F8F, 0.0)] as CFArray,
    locations: [0.0, 1.0]
)!
ctx.drawRadialGradient(vigGrad, startCenter: CGPoint(x: 200, y: 860), startRadius: 0, endCenter: CGPoint(x: 200, y: 860), endRadius: 440, options: [])

// 2. Cloud + crisp sky-blue negative-space cutouts inside a transparency layer
func fillCloudSilhouette(in c: CGContext) {
    // 4 smooth lobes whose bottoms align cleanly at y = 702
    let circles: [(CGFloat, CGFloat, CGFloat)] = [
        (338, 586, 116), // bottom at 702, left at 222
        (398, 466, 112),
        (536, 412, 148),
        (686, 574, 128), // bottom at 702, right at 814
    ]
    for (cx, cy, r) in circles {
        c.fillEllipse(in: CGRect(x: cx - r, y: cy - r, width: r * 2, height: r * 2))
    }
    // Seamless flat-bottom bridge strictly between left & right circle centers (zero side bumps!)
    c.fill(CGRect(x: 338, y: 518, width: 348, height: 184))
    // Inner body filler connecting upper lobes cleanly
    c.fill(CGRect(x: 340, y: 448, width: 300, height: 210))
}

ctx.saveGState()
ctx.setShadow(offset: CGSize(width: 0, height: 16), blur: 34, color: color(0x0B245E, 0.28))
ctx.beginTransparencyLayer(auxiliaryInfo: nil)

ctx.setFillColor(color(0xFFFFFF, 1.0))
fillCloudSilhouette(in: ctx)

// Punch crisp negative-space cutouts with .clear blend mode so real blue-cyan gradient shines through!
ctx.setBlendMode(.clear)
ctx.setFillColor(color(0x000000, 1.0))
ctx.setStrokeColor(color(0x000000, 1.0))

// 2a. Smooth curved diagonal seam sweeping gracefully from lower-left cloud base to play cradle
let seam = CGMutablePath()
seam.move(to: CGPoint(x: 338, y: 722))
seam.addCurve(to: CGPoint(x: 492, y: 618),
              control1: CGPoint(x: 406, y: 682),
              control2: CGPoint(x: 458, y: 646))
ctx.addPath(seam)
ctx.setLineWidth(34)
ctx.setLineCap(.round)
ctx.strokePath()

// 2b. Outer play-triangle cradle cutout (tilted -10°)
let playCX: CGFloat = 514
let playCY: CGFloat = 548
let cradlePath = roundedTrianglePath(cx: playCX, cy: playCY, radius: 122, cornerR: 30, angleDeg: -10)
ctx.addPath(cradlePath)
ctx.fillPath()

// 2c. Tilted graduation cap cutout perched snugly above upper-right of the play cradle
ctx.saveGState()
ctx.translateBy(x: 574, y: 410)
ctx.rotate(by: 22 * .pi / 180.0)

let board = CGMutablePath()
board.move(to: CGPoint(x: 0, y: -42))
board.addLine(to: CGPoint(x: 84, y: 0))
board.addLine(to: CGPoint(x: 0, y: 42))
board.addLine(to: CGPoint(x: -84, y: 0))
board.closeSubpath()
ctx.addPath(board)
ctx.setLineWidth(14)
ctx.setLineJoin(.round)
ctx.drawPath(using: .fillStroke)

let skull = CGMutablePath()
skull.move(to: CGPoint(x: -44, y: 12))
skull.addLine(to: CGPoint(x: -44, y: 44))
skull.addCurve(to: CGPoint(x: 44, y: 44),
               control1: CGPoint(x: -22, y: 64),
               control2: CGPoint(x: 22, y: 64))
skull.addLine(to: CGPoint(x: 44, y: 12))
skull.closeSubpath()
ctx.addPath(skull)
ctx.setLineWidth(10)
ctx.setLineJoin(.round)
ctx.drawPath(using: .fillStroke)

let tassel = CGMutablePath()
tassel.move(to: CGPoint(x: 78, y: 2))
tassel.addCurve(to: CGPoint(x: 85, y: 62),
                control1: CGPoint(x: 88, y: 22),
                control2: CGPoint(x: 88, y: 42))
ctx.addPath(tassel)
ctx.setLineWidth(10)
ctx.setLineCap(.round)
ctx.strokePath()
ctx.fillEllipse(in: CGRect(x: 74, y: 56, width: 22, height: 22))

ctx.restoreGState()

ctx.endTransparencyLayer()
ctx.restoreGState()

// 4. Golden rounded play triangle nestled inside the cutout cradle
let playPath = roundedTrianglePath(cx: playCX + 2, cy: playCY, radius: 86, cornerR: 21, angleDeg: -10)
ctx.saveGState()
ctx.setShadow(offset: CGSize(width: 0, height: 6), blur: 16, color: color(0x0B2560, 0.25))
ctx.addPath(playPath)
ctx.setFillColor(color(0xF59E0B))
ctx.fillPath()
ctx.restoreGState()

ctx.saveGState()
ctx.addPath(playPath)
ctx.clip()
let goldGrad = CGGradient(
    colorsSpace: colorSpace,
    colors: [color(0xEA7B06), color(0xF59E0B), color(0xFBBF24), color(0xFDE047)] as CFArray,
    locations: [0.0, 0.35, 0.72, 1.0]
)!
ctx.drawLinearGradient(goldGrad, start: CGPoint(x: playCX - 70, y: playCY + 70), end: CGPoint(x: playCX + 80, y: playCY - 65), options: [.drawsBeforeStartLocation, .drawsAfterEndLocation])

// Subtle inner specular highlight along upper edge of play button (startRadius 0!)
let specGrad = CGGradient(
    colorsSpace: colorSpace,
    colors: [color(0xFFFFFF, 0.42), color(0xFFFFFF, 0.0)] as CFArray,
    locations: [0.0, 1.0]
)!
ctx.drawRadialGradient(specGrad, startCenter: CGPoint(x: playCX - 18, y: playCY - 38), startRadius: 0, endCenter: CGPoint(x: playCX - 18, y: playCY - 38), endRadius: 96, options: [])
ctx.restoreGState()

// 5. Golden 4-point sparkle floating at upper-right cloud shoulder
let spark = star4Path(cx: 748, cy: 344, outer: 52, inner: 12.5)
ctx.saveGState()
ctx.setShadow(offset: CGSize(width: 0, height: 4), blur: 14, color: color(0xF59E0B, 0.36))
ctx.addPath(spark)
ctx.clip()
let starGrad = CGGradient(
    colorsSpace: colorSpace,
    colors: [color(0xF59E0B), color(0xFCD34D), color(0xFEF08A)] as CFArray,
    locations: [0.0, 0.65, 1.0]
)!
ctx.drawLinearGradient(starGrad, start: CGPoint(x: 720, y: 410), end: CGPoint(x: 800, y: 325), options: [.drawsBeforeStartLocation, .drawsAfterEndLocation])
ctx.restoreGState()

// 6. Crisp 1.8px top-edge glass rim highlight inside squircle
ctx.saveGState()
let rimRect = boxRect.insetBy(dx: 1.5, dy: 1.5)
let rimPath = CGPath(roundedRect: rimRect, cornerWidth: 183.5, cornerHeight: 183.5, transform: nil)
ctx.addPath(rimPath)
ctx.setLineWidth(3.0)
ctx.setStrokeColor(color(0xFFFFFF, 0.24))
ctx.strokePath()
ctx.restoreGState()

// End squircle clip
ctx.restoreGState()

// Export PNG
guard let cgImage = ctx.makeImage() else {
    fputs("Failed to make CGImage\n", stderr)
    exit(1)
}
let rep = NSBitmapImageRep(cgImage: cgImage)
guard let pngData = rep.representation(using: .png, properties: [:]) else {
    fputs("Failed to encode PNG\n", stderr)
    exit(1)
}
try pngData.write(to: URL(fileURLWithPath: outPath))
'''


# Apple icon type, filename and physical pixel width. Retina and 1x slots
# sharing the same width still require different ICNS element types.
ICON_SLOTS = (
    (b"icp4", "icon_16x16.png", 16),
    (b"ic11", "icon_16x16@2x.png", 32),
    (b"icp5", "icon_32x32.png", 32),
    (b"ic12", "icon_32x32@2x.png", 64),
    (b"ic07", "icon_128x128.png", 128),
    (b"ic13", "icon_128x128@2x.png", 256),
    (b"ic08", "icon_256x256.png", 256),
    (b"ic14", "icon_256x256@2x.png", 512),
    (b"ic09", "icon_512x512.png", 512),
    (b"ic10", "icon_512x512@2x.png", 1024),
)

# Decode both the current run's inputs and the finished container with ImageIO.
# Comparing premultiplied RGBA handles different compression and frame order.
SWIFT_VERIFY_SRC = r'''
import Foundation
import ImageIO
import CoreGraphics

func fail(_ msg: String) -> Never {
    fputs("Invalid icon: \(msg)\n", stderr)
    exit(1)
}
func open(_ path: String, _ type: String, _ count: Int) -> CGImageSource {
    let url = URL(fileURLWithPath: path)
    guard let source = CGImageSourceCreateWithURL(url as CFURL, nil),
          CGImageSourceGetType(source) as String? == type,
          CGImageSourceGetCount(source) == count else { fail(path) }
    return source
}
func decode(_ source: CGImageSource, _ i: Int) -> CGImage {
    guard let image = CGImageSourceCreateImageAtIndex(source, i,
        [kCGImageSourceShouldCacheImmediately: true] as CFDictionary),
          CGImageSourceGetStatusAtIndex(source, i) == .statusComplete,
          image.width == image.height, image.bitsPerComponent == 8,
          [.first, .last, .premultipliedFirst, .premultipliedLast].contains(image.alphaInfo)
        else { fail("frame \(i)") }
    return image
}
func pixels(_ image: CGImage) -> Data {
    let n = image.width
    guard let ctx = CGContext(data: nil, width: n, height: n,
        bitsPerComponent: 8, bytesPerRow: 4 * n, space: CGColorSpace(name: CGColorSpace.sRGB)!,
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue), let data = ctx.data
        else { fail("image context") }
    ctx.draw(image, in: CGRect(x: 0, y: 0, width: n, height: n))
    let rgba = Data(bytes: data, count: 4 * n * n)
    guard rgba[3] == 0 && rgba[4 * (n / 2 * n + n / 2) + 3] == 255 else { fail("alpha \(n)") }
    return rgba
}
let args = CommandLine.arguments
let count = (args.count - 2) / 2
let icns = open(args[1], "com.apple.icns", count)
var expected: [Int: [Data]] = [:]
for i in 0..<count {
    let path = args[2 + 2 * i]
    let png = decode(open(path, "public.png", 1), 0)
    guard png.width == Int(args[3 + 2 * i]) else { fail(path) }
    expected[png.width, default: []].append(pixels(png))
}
for i in 0..<count {
    let frame = decode(icns, i)
    guard let match = expected[frame.width]?.firstIndex(of: pixels(frame))
        else { fail("unexpected or modified ICNS frame \(i) (\(frame.width) px)") }
    expected[frame.width]?.remove(at: match)
}
'''


def png_icns(iconset: pathlib.Path) -> bytes:
    """Wrap the current RGBA PNGs losslessly in standard big-endian ICNS elements."""
    def block(tag: bytes, data: bytes) -> bytes:
        return struct.pack(">4sI", tag, 8 + len(data)) + data

    elements = []
    for tag, name, size in ICON_SLOTS:
        data = (iconset / name).read_bytes()
        header = struct.pack(">8sI4sIIBB", b"\x89PNG\r\n\x1a\n", 13, b"IHDR", size, size, 8, 6)
        if not data.startswith(header):
            raise RuntimeError(f"Expected an 8-bit RGBA PNG of {size}x{size}: {name}")
        elements.append(block(tag, data))
    return block(b"icns", b"".join(elements))


def main() -> None:
    root = pathlib.Path(__file__).resolve().parent.parent
    # Keep generated icon sources out of the visible release directory.
    build_dir = root / "build" / ".cache"
    icns_out = build_dir / "AppIcon.icns"

    with tempfile.TemporaryDirectory(prefix="butian_icon_") as td:
        td_path = pathlib.Path(td)
        swift_path = td_path / "gen_icon.swift"
        swift_path.write_text(SWIFT_ICON_SRC, encoding="utf-8")
        tmp_master = td_path / "icon_1024.png"
        subprocess.run(["swift", str(swift_path), str(tmp_master)], check=True)

        iconset = td_path / "AppIcon.iconset"
        iconset.mkdir()
        verify_args = []
        for _, name, size in ICON_SLOTS:
            dest = iconset / name
            subprocess.run(
                ["sips", "-s", "format", "png", "-z", str(size), str(size), str(tmp_master), "--out", str(dest)],
                check=True,
                stdout=subprocess.DEVNULL,
            )
            verify_args.extend([str(dest), str(size)])

        tmp_icns = td_path / "AppIcon.icns"
        result = subprocess.run(
            ["iconutil", "-c", "icns", str(iconset), "-o", str(tmp_icns)],
            capture_output=True, text=True,
        )
        if result.returncode != 0:
            reason = result.stderr.strip() or result.stdout.strip()
            print(f"iconutil failed ({result.returncode}): {reason}\nTrying lossless PNG ICNS packaging.", file=sys.stderr)
            tmp_icns.write_bytes(png_icns(iconset))

        # Neither packaging path can publish a partial, opaque or unreadable icon.
        verifier = td_path / "verify_icon.swift"
        verifier.write_text(SWIFT_VERIFY_SRC, encoding="utf-8")
        subprocess.run(["swift", str(verifier), str(tmp_icns), *verify_args], check=True)

        build_dir.mkdir(parents=True, exist_ok=True)
        shutil.copy2(tmp_master, build_dir / "icon_1024.png")
        out_iconset = build_dir / "AppIcon.iconset"
        if out_iconset.exists():
            shutil.rmtree(out_iconset)
        shutil.copytree(iconset, out_iconset)
        shutil.copy2(tmp_icns, icns_out)

    print(f"Generated {icns_out} ({icns_out.stat().st_size} bytes, {len(ICON_SLOTS)} verified frames)")


if __name__ == "__main__":
    main()
