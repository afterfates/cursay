import AppKit
import Foundation

let outputPath = CommandLine.arguments.dropFirst().first ?? "icon-1024.png"
let canvas = NSSize(width: 1024, height: 1024)
let image = NSImage(size: canvas)

image.lockFocus()

NSColor(calibratedRed: 8 / 255, green: 9 / 255, blue: 7 / 255, alpha: 1).setFill()
NSBezierPath(rect: NSRect(origin: .zero, size: canvas)).fill()

let paper = NSColor(calibratedRed: 242 / 255, green: 240 / 255, blue: 223 / 255, alpha: 1)
paper.setStroke()
let frame = NSBezierPath(rect: NSRect(x: 86, y: 86, width: 852, height: 852))
frame.lineWidth = 16
frame.stroke()

let slash = NSBezierPath()
slash.move(to: NSPoint(x: 508, y: 174))
slash.line(to: NSPoint(x: 618, y: 850))
slash.lineWidth = 34
NSColor(calibratedRed: 163 / 255, green: 61 / 255, blue: 50 / 255, alpha: 1).setStroke()
slash.stroke()

let displayFont = NSFont(name: "Arial Black", size: 300) ?? NSFont.boldSystemFont(ofSize: 300)
let typeStyle = NSMutableParagraphStyle()
typeStyle.alignment = .center
let typeAttributes: [NSAttributedString.Key: Any] = [
    .font: displayFont,
    .foregroundColor: paper,
    .kern: -28,
    .paragraphStyle: typeStyle,
]
("V" as NSString).draw(in: NSRect(x: 80, y: 382, width: 460, height: 350), withAttributes: typeAttributes)
("C" as NSString).draw(in: NSRect(x: 486, y: 250, width: 460, height: 350), withAttributes: typeAttributes)

let labelFont = NSFont.monospacedSystemFont(ofSize: 33, weight: .bold)
let labelAttributes: [NSAttributedString.Key: Any] = [
    .font: labelFont,
    .foregroundColor: paper,
    .kern: 5,
]
let label = "VOICE / CONTROL" as NSString
label.draw(at: NSPoint(x: 119, y: 129), withAttributes: labelAttributes)
image.unlockFocus()

guard let tiff = image.tiffRepresentation,
      let bitmap = NSBitmapImageRep(data: tiff),
      let png = bitmap.representation(using: .png, properties: [:]) else {
    fputs("Unable to render app icon.\n", stderr)
    exit(1)
}

try png.write(to: URL(fileURLWithPath: outputPath), options: .atomic)
