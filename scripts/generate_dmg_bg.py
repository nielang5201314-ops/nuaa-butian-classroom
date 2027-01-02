#!/usr/bin/env python3
"""Generate a crisp 1x/2x Retina macOS DMG background in build/.cache."""

import argparse
import pathlib
import subprocess
import tempfile

SWIFT_SRC = r'''
import Cocoa
import CoreGraphics

let args = CommandLine.arguments
guard args.count >= 4 else {
    fputs("Usage: gen_dmg_bg <out.png> <scale> <version>\n", stderr)
    exit(1)
}
let outPath = args[1]
let scale = CGFloat(Double(args[2]) ?? 2.0)
let version = args[3]

let W: CGFloat = 660
let H: CGFloat = 420
let pxW = Int(round(W * scale))
let pxH = Int(round(H * scale))

let colorSpace = CGColorSpace(name: CGColorSpace.sRGB)!
guard let rep = NSBitmapImageRep(
    bitmapDataPlanes: nil,
    pixelsWide: pxW,
    pixelsHigh: pxH,
    bitsPerSample: 8,
    samplesPerPixel: 4,
    hasAlpha: true,
    isPlanar: false,
    colorSpaceName: .deviceRGB,
    bytesPerRow: pxW * 4,
    bitsPerPixel: 32
) else {
    fputs("Failed to create bitmap\n", stderr)
    exit(1)
}
rep.size = NSSize(width: W, height: H)

guard let nsCtx = NSGraphicsContext(bitmapImageRep: rep) else {
    fputs("Failed to create NSGraphicsContext\n", stderr)
    exit(1)
}
NSGraphicsContext.saveGraphicsState()
NSGraphicsContext.current = nsCtx
// Flip to top-left origin and create a flipped NSGraphicsContext so NSAttributedString draws upright
let cgCtx = nsCtx.cgContext
cgCtx.translateBy(x: 0, y: H)
cgCtx.scaleBy(x: 1, y: -1)
let flippedNsCtx = NSGraphicsContext(cgContext: cgCtx, flipped: true)
NSGraphicsContext.current = flippedNsCtx
let ctx = cgCtx

func cgColor(_ hex: UInt32, _ alpha: CGFloat = 1.0) -> CGColor {
    let r = CGFloat((hex >> 16) & 0xFF) / 255.0
    let g = CGFloat((hex >> 8) & 0xFF) / 255.0
    let b = CGFloat(hex & 0xFF) / 255.0
    return CGColor(colorSpace: colorSpace, components: [r, g, b, alpha])!
}

func nsColor(_ hex: UInt32, _ alpha: CGFloat = 1.0) -> NSColor {
    let r = CGFloat((hex >> 16) & 0xFF) / 255.0
    let g = CGFloat((hex >> 8) & 0xFF) / 255.0
    let b = CGFloat(hex & 0xFF) / 255.0
    return NSColor(srgbRed: r, green: g, blue: b, alpha: alpha)
}

func roundedRect(_ rect: CGRect, radius: CGFloat) -> CGPath {
    CGPath(roundedRect: rect, cornerWidth: radius, cornerHeight: radius, transform: nil)
}

func pingFang(_ size: CGFloat, weight: NSFont.Weight) -> NSFont {
    if let f = NSFont(name: weight == .bold ? "PingFangSC-Semibold" : weight == .semibold ? "PingFangSC-Medium" : "PingFangSC-Regular", size: size) {
        return f
    }
    return NSFont.systemFont(ofSize: size, weight: weight)
}

// 1. Base vertical gradient: #FFFFFF -> #F1F5F9
if let grad = CGGradient(
    colorsSpace: colorSpace,
    colors: [cgColor(0xFFFFFF, 1.0), cgColor(0xF8FAFC, 1.0), cgColor(0xF1F5F9, 1.0)] as CFArray,
    locations: [0.0, 0.55, 1.0]
) {
    ctx.drawLinearGradient(grad, start: CGPoint(x: W / 2, y: 0), end: CGPoint(x: W / 2, y: H), options: [])
}

// 2. Soft ambient radial glows
func drawGlow(cx: CGFloat, cy: CGFloat, radius: CGFloat, hex: UInt32, alpha: CGFloat) {
    guard let g = CGGradient(
        colorsSpace: colorSpace,
        colors: [cgColor(hex, alpha), cgColor(hex, alpha * 0.35), cgColor(hex, 0.0)] as CFArray,
        locations: [0.0, 0.45, 1.0]
    ) else { return }
    ctx.drawRadialGradient(g, startCenter: CGPoint(x: cx, y: cy), startRadius: 0,
                           endCenter: CGPoint(x: cx, y: cy), endRadius: radius, options: [])
}

drawGlow(cx: W * 0.5, cy: -16, radius: 340, hex: 0x0284C7, alpha: 0.13)
drawGlow(cx: W * 0.14, cy: H * 0.88, radius: 220, hex: 0x0EA5E9, alpha: 0.08)
drawGlow(cx: W * 0.88, cy: H * 0.84, radius: 210, hex: 0x6366F1, alpha: 0.06)

// 3. Subtle radial-masked dot grid (20pt spacing)
ctx.saveGState()
var y: CGFloat = 10
while y < H {
    var x: CGFloat = 10
    while x < W {
        let dx = (x - W * 0.5) / (W * 0.48)
        let dy = (y - H * 0.48) / (H * 0.46)
        let dist = sqrt(dx * dx + dy * dy)
        let mask = max(0.0, min(1.0, 1.0 - max(0.0, dist - 0.32) / 0.68))
        if mask > 0.02 {
            ctx.setFillColor(cgColor(0x64748B, 0.13 * mask))
            ctx.fillEllipse(in: CGRect(x: x - 0.9, y: y - 0.9, width: 1.8, height: 1.8))
        }
        x += 20
    }
    y += 20
}
ctx.restoreGState()

// Helper for drawing text in flipped CGContext cleanly
func drawText(_ text: String, font: NSFont, color: NSColor, center: CGPoint, kern: CGFloat = 0) {
    let attrs: [NSAttributedString.Key: Any] = [
        .font: font,
        .foregroundColor: color,
        .kern: kern,
    ]
    let str = NSAttributedString(string: text, attributes: attrs)
    let sz = str.size()
    let origin = CGPoint(x: center.x - sz.width * 0.5, y: center.y - sz.height * 0.5)
    str.draw(at: origin)
}

// 4. Header: Title + version pill + subtitle
let titleFont = pingFang(26, weight: .bold)
let badgeFont = NSFont.systemFont(ofSize: 11, weight: .semibold)
let titleAttrs: [NSAttributedString.Key: Any] = [
    .font: titleFont,
    .foregroundColor: nsColor(0x0F172A, 1.0),
    .kern: 1.0,
]
let titleStr = NSAttributedString(string: "补天云课堂", attributes: titleAttrs)
let titleSize = titleStr.size()

let badgeText = "v\(version)"
let badgeAttrs: [NSAttributedString.Key: Any] = [
    .font: badgeFont,
    .foregroundColor: nsColor(0x0284C7, 1.0),
    .kern: 0.3,
]
let badgeStr = NSAttributedString(string: badgeText, attributes: badgeAttrs)
let badgeTextSize = badgeStr.size()
let badgePadX: CGFloat = 9
let badgeW = badgeTextSize.width + badgePadX * 2
let badgeH: CGFloat = 20
let gapTitleBadge: CGFloat = 9
let totalHeaderW = titleSize.width + gapTitleBadge + badgeW
let headerStartX = (W - totalHeaderW) * 0.5
let headerCenterY: CGFloat = 53

titleStr.draw(at: CGPoint(x: headerStartX, y: headerCenterY - titleSize.height * 0.5))

let badgeRect = CGRect(
    x: headerStartX + titleSize.width + gapTitleBadge,
    y: headerCenterY - badgeH * 0.5 + 1,
    width: badgeW,
    height: badgeH
)
let badgePath = roundedRect(badgeRect, radius: badgeH * 0.5)
ctx.setFillColor(cgColor(0x0284C7, 0.09))
ctx.addPath(badgePath)
ctx.fillPath()
ctx.setStrokeColor(cgColor(0x0284C7, 0.24))
ctx.setLineWidth(1.0)
ctx.addPath(badgePath)
ctx.strokePath()
badgeStr.draw(at: CGPoint(
    x: badgeRect.midX - badgeTextSize.width * 0.5,
    y: badgeRect.midY - badgeTextSize.height * 0.5 - 0.5
))

drawText(
    "漏掉的课，补天帮你补回来",
    font: pingFang(13, weight: .regular),
    color: nsColor(0x475569, 1.0),
    center: CGPoint(x: W * 0.5, y: 86),
    kern: 0.7
)

// 5. Left elevated white card (app icon slot)
let leftRect = CGRect(x: 68, y: 134, width: 178, height: 188)
let leftPath = roundedRect(leftRect, radius: 26)
ctx.saveGState()
ctx.setShadow(offset: CGSize(width: 0, height: -10), blur: 24, color: cgColor(0x0F172A, 0.09))
ctx.setFillColor(cgColor(0xFFFFFF, 0.94))
ctx.addPath(leftPath)
ctx.fillPath()
ctx.restoreGState()
ctx.saveGState()
ctx.setShadow(offset: CGSize(width: 0, height: -2), blur: 5, color: cgColor(0x0F172A, 0.04))
ctx.setFillColor(cgColor(0xFFFFFF, 0.94))
ctx.addPath(leftPath)
ctx.fillPath()
ctx.restoreGState()
ctx.setStrokeColor(cgColor(0x0F172A, 0.08))
ctx.setLineWidth(1.0)
ctx.addPath(leftPath)
ctx.strokePath()

// 6. Right dashed target card (Applications slot)
let rightRect = CGRect(x: 414, y: 134, width: 178, height: 188)
let rightPath = roundedRect(rightRect, radius: 26)
ctx.setFillColor(cgColor(0x0284C7, 0.038))
ctx.addPath(rightPath)
ctx.fillPath()
ctx.saveGState()
ctx.setStrokeColor(cgColor(0x0284C7, 0.36))
ctx.setLineWidth(1.5)
ctx.setLineDash(phase: 0, lengths: [5.5, 4.5])
ctx.addPath(rightPath)
ctx.strokePath()
ctx.restoreGState()

// 7. Center drag arrow aligned with icon center y=212
let arrowY: CGFloat = 212
let arrStartX: CGFloat = 286
let arrEndX: CGFloat = 374

// Leading subtle dots
ctx.setFillColor(cgColor(0x0284C7, 0.32))
ctx.fillEllipse(in: CGRect(x: arrStartX - 11, y: arrowY - 2.1, width: 4.2, height: 4.2))
ctx.setFillColor(cgColor(0x0284C7, 0.50))
ctx.fillEllipse(in: CGRect(x: arrStartX - 1, y: arrowY - 2.3, width: 4.6, height: 4.6))

// Gradient shaft
ctx.saveGState()
let shaftRect = CGRect(x: arrStartX + 10, y: arrowY - 1.6, width: arrEndX - arrStartX - 12, height: 3.2)
ctx.addPath(roundedRect(shaftRect, radius: 1.6))
ctx.clip()
if let arrGrad = CGGradient(
    colorsSpace: colorSpace,
    colors: [cgColor(0x0284C7, 0.25), cgColor(0x0284C7, 0.92), cgColor(0x38BDF8, 1.0)] as CFArray,
    locations: [0.0, 0.65, 1.0]
) {
    ctx.drawLinearGradient(
        arrGrad,
        start: CGPoint(x: shaftRect.minX, y: arrowY),
        end: CGPoint(x: shaftRect.maxX, y: arrowY),
        options: []
    )
}
ctx.restoreGState()

// Arrowhead chevron
ctx.saveGState()
ctx.setStrokeColor(cgColor(0x38BDF8, 1.0))
ctx.setLineWidth(3.2)
ctx.setLineCap(.round)
ctx.setLineJoin(.round)
ctx.move(to: CGPoint(x: arrEndX - 12, y: arrowY - 10.5))
ctx.addLine(to: CGPoint(x: arrEndX, y: arrowY))
ctx.addLine(to: CGPoint(x: arrEndX - 12, y: arrowY + 10.5))
ctx.strokePath()
ctx.restoreGState()

drawText(
    "拖入右侧安装",
    font: pingFang(11.5, weight: .semibold),
    color: nsColor(0x0284C7, 0.95),
    center: CGPoint(x: W * 0.5, y: 245),
    kern: 0.9
)

// 8. Bottom hairline divider & footer info
let lineY: CGFloat = 359
let lineX1: CGFloat = W * 0.5 - 210
let lineX2: CGFloat = W * 0.5 + 210
ctx.saveGState()
ctx.addRect(CGRect(x: lineX1, y: lineY, width: lineX2 - lineX1, height: 1.0))
ctx.clip()
if let lGrad = CGGradient(
    colorsSpace: colorSpace,
    colors: [cgColor(0x0284C7, 0.0), cgColor(0x0284C7, 0.25), cgColor(0x0284C7, 0.0)] as CFArray,
    locations: [0.0, 0.5, 1.0]
) {
    ctx.drawLinearGradient(lGrad, start: CGPoint(x: lineX1, y: lineY), end: CGPoint(x: lineX2, y: lineY), options: [])
}
ctx.restoreGState()

drawText(
    "macOS 14+  ·  Apple Silicon  ·  拖动图标至 Applications 即可完成安装",
    font: pingFang(11.5, weight: .regular),
    color: nsColor(0x64748B, 1.0),
    center: CGPoint(x: W * 0.5, y: 386),
    kern: 0.35
)

NSGraphicsContext.restoreGraphicsState()

guard let pngData = rep.representation(using: .png, properties: [:]) else {
    fputs("Failed to encode PNG\n", stderr)
    exit(1)
}
try pngData.write(to: URL(fileURLWithPath: outPath))
'''


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--version", default="1.3dev", help="Version badge text (without leading v)")
    args = parser.parse_args()

    root = pathlib.Path(__file__).resolve().parent.parent
    # Keep generated DMG artwork in the hidden build cache.
    build_dir = root / "build" / ".cache"
    build_dir.mkdir(parents=True, exist_ok=True)
    png_1x = build_dir / "dmg-bg-1x.png"
    png_2x = build_dir / "dmg-bg-2x.png"
    out_tiff = build_dir / "dmg-bg.tiff"

    with tempfile.TemporaryDirectory() as td:
        swift_file = pathlib.Path(td) / "gen_dmg_bg.swift"
        swift_file.write_text(SWIFT_SRC, encoding="utf-8")
        subprocess.run(["swift", str(swift_file), str(png_1x), "1", args.version], check=True)
        subprocess.run(["swift", str(swift_file), str(png_2x), "2", args.version], check=True)

    subprocess.run(
        ["tiffutil", "-cathidpicheck", str(png_1x), str(png_2x), "-out", str(out_tiff)],
        check=True,
    )
    print(f"Generated {out_tiff} (1x: {png_1x.name}, 2x: {png_2x.name})")


if __name__ == "__main__":
    main()
