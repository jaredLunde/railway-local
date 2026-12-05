// The film compositor: renders a 1920x1080 H.264 .mp4 from a resolved edit list, using only macOS frameworks
// (AVFoundation, CoreGraphics, CoreText, ImageIO). test/video/cut.ts writes the edit list and calls this.
//
//   compose render <spec.json>                 render the film the spec describes
//   compose frames <film.mp4> <outDir> t1 t2…  write one JPEG per timestamp (seconds), for looking at the result
//   compose info <film.mp4>                    duration, size, frame size
//
// A film is a list of segments:
//   card   a title or end card (text only)
//   film   1-3 panes, each a crop of a recorded browser stream (docs/video/raw/<label>/frames.tsv), over a stretch of
//          wall-clock time, played at whatever speed fits `seconds`. The speed is always on screen ("×8" or
//          "real time") beside a clock that runs in real time from the segment's zero (the ask).
//   still  the same layout from screenshots, with a slow push-in, always tagged as stills
// Typography: the storyboard page uses Inter / JetBrains Mono (Google fonts, not on this machine); the films use
// the system faces, SF Pro and SF Mono.

import AVFoundation
import AppKit
import CoreText
import Foundation
import ImageIO

func fail(_ text: String) -> Never {
  FileHandle.standardError.write((text + "\n").data(using: .utf8)!)
  exit(1)
}

// ---------- the edit list ----------
struct Board: Decodable { let id: String; let loop: String; let job: String }
struct Line: Decodable { let text: String; let tone: String? }
struct Big: Decodable { let value: String; let label: String; let tone: String? }
struct Caption: Decodable { let who: String; let say: String; let note: String? }
struct Pane: Decodable {
  let stream: String?
  let image: String?
  let crop: [Double]?      // x, y, w, h as fractions of the source
  let cropTo: [Double]?    // where the crop ends up at the end of the segment (push-in)
  let label: String?
  let surface: String?     // chat, view, sidecar, app, prod, repo: the storyboard page's colours
  let tag: String?
  let weight: Double?
}
struct Segment: Decodable {
  let kind: String
  let seconds: Double
  let board: Board?
  // card
  let eyebrow: String?
  let headline: String?
  let lines: [Line]?
  let big: [Big]?
  // film
  let fromMs: Double?
  let toMs: Double?
  let zeroMs: Double?
  let clockLabel: String?
  let clockText: String?   // a still's fixed clock text, e.g. "T+ 5:13"
  let panes: [Pane]?
  let caption: Caption?
  let beat: String?
  let tag: String?
  let term: Term?
}
struct Term: Decodable { let title: String; let lines: [Line]; let source: String }
struct StreamRef: Decodable { let dir: String; let startedAt: Double; let video: String? }
struct Spec: Decodable {
  let out: String
  let fps: Int?
  let bitrate: Int?
  let streams: [String: StreamRef]
  let segments: [Segment]
}

// ---------- colours and type (docs/storyboards/page.css, dark) ----------
func rgb(_ hex: UInt32, _ alpha: CGFloat = 1) -> CGColor {
  CGColor(red: CGFloat((hex >> 16) & 255) / 255, green: CGFloat((hex >> 8) & 255) / 255, blue: CGFloat(hex & 255) / 255, alpha: alpha)
}
let BG = rgb(0x13111C), DOT = rgb(0x2A2836), CARD = rgb(0x181622), CARD2 = rgb(0x1E1C29), LINE = rgb(0x33323E), HAIR = rgb(0x24222F)
let INK = rgb(0xF4F3F7), INK2 = rgb(0xB4B3BE), MUTED = rgb(0x8E8C9B)
let BRAND = rgb(0xB587EC), BRANDFILL = rgb(0x853BCE), BRANDSOFT = rgb(0x2B1D40)
let OK = rgb(0x72C09C), OKSOFT = rgb(0x1A3327), INFO = rgb(0x7BA3F2), WARN = rgb(0xEAC153), WARNSOFT = rgb(0x2B230E), ERR = rgb(0xE27573), ERRSOFT = rgb(0x2E1515)
let SHOT = rgb(0x0B0A11)
func tone(_ name: String?) -> CGColor {
  switch name {
  case "ok": return OK
  case "warn": return WARN
  case "err": return ERR
  case "info": return INFO
  case "brand": return BRAND
  case "muted": return MUTED
  case "ink2": return INK2
  default: return INK
  }
}
func surfaceColor(_ name: String?) -> CGColor {
  switch name {
  case "view": return BRAND
  case "sidecar": return INFO
  case "app": return WARN
  case "prod": return OK
  case "repo": return MUTED
  default: return INK2
  }
}
func sans(_ size: CGFloat, _ weight: NSFont.Weight = .regular) -> NSFont { NSFont.systemFont(ofSize: size, weight: weight) }
func mono(_ size: CGFloat, _ weight: NSFont.Weight = .medium) -> NSFont { NSFont.monospacedSystemFont(ofSize: size, weight: weight) }

let W: CGFloat = 1920, H: CGFloat = 1080

// ---------- drawing, in a top-left coordinate space ----------
final class Canvas {
  let ctx: CGContext
  init(_ ctx: CGContext) {
    self.ctx = ctx
    ctx.translateBy(x: 0, y: H)
    ctx.scaleBy(x: 1, y: -1)
    ctx.interpolationQuality = .high
    ctx.setShouldAntialias(true)
    ctx.setAllowsFontSmoothing(true)
  }
  func fill(_ rect: CGRect, _ color: CGColor, radius: CGFloat = 0) {
    ctx.setFillColor(color)
    if radius > 0 { ctx.addPath(CGPath(roundedRect: rect, cornerWidth: radius, cornerHeight: radius, transform: nil)); ctx.fillPath() } else { ctx.fill(rect) }
  }
  func stroke(_ rect: CGRect, _ color: CGColor, radius: CGFloat = 0, width: CGFloat = 1) {
    ctx.setStrokeColor(color)
    ctx.setLineWidth(width)
    ctx.addPath(CGPath(roundedRect: rect.insetBy(dx: width / 2, dy: width / 2), cornerWidth: radius, cornerHeight: radius, transform: nil))
    ctx.strokePath()
  }
  func line(_ text: String, _ font: NSFont, _ color: CGColor, kern: CGFloat = 0) -> CTLine {
    let attributes: [NSAttributedString.Key: Any] = [
      NSAttributedString.Key(kCTFontAttributeName as String): font,
      NSAttributedString.Key(kCTForegroundColorAttributeName as String): color,
      NSAttributedString.Key(kCTKernAttributeName as String): kern,
    ]
    return CTLineCreateWithAttributedString(NSAttributedString(string: text, attributes: attributes))
  }
  func width(_ text: String, _ font: NSFont, kern: CGFloat = 0) -> CGFloat {
    CGFloat(CTLineGetTypographicBounds(line(text, font, INK, kern: kern), nil, nil, nil))
  }
  /// Draws one line with its baseline at `y`. `align`: 0 left, 1 right (x is the right edge), 2 centred on x.
  @discardableResult
  func text(_ text: String, x: CGFloat, y: CGFloat, _ font: NSFont, _ color: CGColor, kern: CGFloat = 0, align: Int = 0, maxWidth: CGFloat? = nil) -> CGFloat {
    var made = line(text, font, color, kern: kern)
    if let limit = maxWidth, CGFloat(CTLineGetTypographicBounds(made, nil, nil, nil)) > limit {
      let dots = line("…", font, color, kern: kern)
      made = CTLineCreateTruncatedLine(made, Double(limit), .end, dots) ?? made
    }
    let wide = CGFloat(CTLineGetTypographicBounds(made, nil, nil, nil))
    let left = align == 1 ? x - wide : align == 2 ? x - wide / 2 : x
    ctx.saveGState()
    ctx.textMatrix = CGAffineTransform(scaleX: 1, y: -1)
    ctx.textPosition = CGPoint(x: left, y: y)
    CTLineDraw(made, ctx)
    ctx.restoreGState()
    return wide
  }
  func wrap(_ text: String, _ font: NSFont, width: CGFloat, kern: CGFloat = 0) -> [String] {
    let attributes: [NSAttributedString.Key: Any] = [NSAttributedString.Key(kCTFontAttributeName as String): font, NSAttributedString.Key(kCTKernAttributeName as String): kern]
    let whole = NSAttributedString(string: text, attributes: attributes)
    let setter = CTTypesetterCreateWithAttributedString(whole)
    var lines: [String] = []
    var start = 0
    let count = whole.length
    while start < count {
      let take = CTTypesetterSuggestLineBreak(setter, start, Double(width))
      if take <= 0 { break }
      lines.append((whole.string as NSString).substring(with: NSRange(location: start, length: take)).trimmingCharacters(in: .whitespacesAndNewlines))
      start += take
    }
    return lines
  }
  /// Draws wrapped text; returns the y of the last baseline.
  @discardableResult
  func paragraph(_ text: String, x: CGFloat, y: CGFloat, width: CGFloat, _ font: NSFont, _ color: CGColor, leading: CGFloat, maxLines: Int = 99, kern: CGFloat = 0) -> CGFloat {
    var lines = wrap(text, font, width: width, kern: kern)
    if lines.count > maxLines { lines = Array(lines.prefix(maxLines)); lines[maxLines - 1] += "…" }
    var baseline = y
    for (index, each) in lines.enumerated() {
      baseline = y + CGFloat(index) * leading
      self.text(each, x: x, y: baseline, font, color, kern: kern, maxWidth: width + 40)
    }
    return baseline
  }
  func image(_ picture: CGImage, crop: CGRect, into rect: CGRect, radius: CGFloat = 0) {
    let bounds = CGRect(x: 0, y: 0, width: picture.width, height: picture.height)
    let source = CGRect(x: crop.minX * bounds.width, y: crop.minY * bounds.height, width: crop.width * bounds.width, height: crop.height * bounds.height).intersection(bounds)
    ctx.saveGState()
    if radius > 0 { ctx.addPath(CGPath(roundedRect: rect, cornerWidth: radius, cornerHeight: radius, transform: nil)); ctx.clip() } else { ctx.clip(to: rect) }
    // Draw the whole picture scaled so that `source` lands on `rect` (keeps sub-pixel crops smooth during a push-in).
    let scaleX = rect.width / source.width, scaleY = rect.height / source.height
    let full = CGRect(x: rect.minX - source.minX * scaleX, y: rect.minY - source.minY * scaleY, width: bounds.width * scaleX, height: bounds.height * scaleY)
    ctx.translateBy(x: full.minX, y: full.maxY)
    ctx.scaleBy(x: 1, y: -1)
    ctx.draw(picture, in: CGRect(x: 0, y: 0, width: full.width, height: full.height))
    ctx.restoreGState()
  }
}

// ---------- sources ----------
final class Stream {
  let dir: URL
  let startedAt: Double
  var files: [String] = []
  var times: [Double] = []   // wall-clock ms
  var shownIndex = -1
  var shown: CGImage?
  // A run whose frames were deleted after the harness's own encode: the frames are read back from that .mp4,
  // whose timeline is the stream's (frames.tsv is still there).
  var generator: AVAssetImageGenerator?
  init(_ ref: StreamRef) {
    dir = URL(fileURLWithPath: ref.dir)
    startedAt = ref.startedAt
    if let video = ref.video {
      let made = AVAssetImageGenerator(asset: AVURLAsset(url: URL(fileURLWithPath: video)))
      made.requestedTimeToleranceBefore = CMTime(value: 150, timescale: 1000)
      made.requestedTimeToleranceAfter = .zero
      generator = made
    }
    guard let manifest = try? String(contentsOf: dir.appendingPathComponent("frames.tsv"), encoding: .utf8) else { return }
    for row in manifest.split(separator: "\n") {
      let parts = row.split(separator: "\t")
      if parts.count == 2, let ms = Double(parts[1]) { files.append(String(parts[0])); times.append(ref.startedAt + ms) }
    }
  }
  func index(at wallMs: Double) -> Int {
    var low = 0, high = times.count - 1, found = -1
    while low <= high {
      let middle = (low + high) / 2
      if times[middle] <= wallMs { found = middle; low = middle + 1 } else { high = middle - 1 }
    }
    return found
  }
  func frame(_ index: Int) -> CGImage? {
    if index < 0 { return nil }
    if index == shownIndex { return shown }
    if let generator = generator {
      guard let picture = try? generator.copyCGImage(at: CMTime(value: CMTimeValue(times[index] - startedAt + 2), timescale: 1000), actualTime: nil) else { return shown }
      shownIndex = index
      shown = picture
      return picture
    }
    guard let source = CGImageSourceCreateWithURL(dir.appendingPathComponent(files[index]) as CFURL, nil), let picture = CGImageSourceCreateImageAtIndex(source, 0, nil) else { return shown }
    shownIndex = index
    shown = picture
    return picture
  }
}
var stills: [String: CGImage] = [:]
func still(_ path: String) -> CGImage? {
  if let have = stills[path] { return have }
  guard let source = CGImageSourceCreateWithURL(URL(fileURLWithPath: path) as CFURL, nil), let picture = CGImageSourceCreateImageAtIndex(source, 0, nil) else { return nil }
  stills[path] = picture
  return picture
}

// ---------- the frame ----------
let backdrop: CGImage = {
  let ctx = CGContext(data: nil, width: Int(W), height: Int(H), bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue)!
  ctx.setFillColor(BG)
  ctx.fill(CGRect(x: 0, y: 0, width: W, height: H))
  ctx.setFillColor(DOT)
  var y: CGFloat = 12
  while y < H { var x: CGFloat = 12; while x < W { ctx.fill(CGRect(x: x, y: y, width: 1.5, height: 1.5)); x += 24 }; y += 24 }
  return ctx.makeImage()!
}()

func speedText(_ speed: Double) -> (String, Bool) {
  if speed > 0.9 && speed < 1.12 { return ("real time", true) }
  if speed < 1 { return (String(format: "×%.1f", speed), false) }
  return (speed >= 9.5 ? "×\(Int(speed.rounded()))" : String(format: "×%.1f", speed).replacingOccurrences(of: ".0", with: ""), false)
}
func clock(_ seconds: Double) -> String {
  let whole = Int(max(0, seconds))
  return "T+ \(whole / 60):" + String(format: "%02d", whole % 60)
}
func lerp(_ a: [Double], _ b: [Double], _ t: Double) -> CGRect {
  let e = t * t * (3 - 2 * t)
  func mix(_ i: Int) -> CGFloat { CGFloat(a[i] + (b[i] - a[i]) * e) }
  return CGRect(x: mix(0), y: mix(1), width: mix(2), height: mix(3))
}

func header(_ c: Canvas, _ board: Board?) {
  guard let board = board else { return }
  c.fill(CGRect(x: 40, y: 22, width: 62, height: 34), BRANDFILL, radius: 8)
  c.text(board.id, x: 71, y: 46, sans(20, .bold), INK, align: 2)
  let wide = c.text(board.loop.uppercased(), x: 118, y: 46, mono(15), BRAND, kern: 1.4)
  c.text("“\(board.job)”", x: 118 + wide + 18, y: 47, sans(22, .semibold), INK, maxWidth: 1000)
}

func drawCard(_ c: Canvas, _ seg: Segment) {
  c.ctx.draw(backdrop, in: CGRect(x: 0, y: 0, width: W, height: H))
  let left: CGFloat = 150
  var y: CGFloat = 330
  if let board = seg.board {
    c.fill(CGRect(x: left, y: y - 52, width: 104, height: 60), BRANDFILL, radius: 12)
    c.text(board.id, x: left + 52, y: y - 10, sans(38, .bold), INK, align: 2)
    c.text(board.loop.uppercased(), x: left + 128, y: y - 12, mono(24), BRAND, kern: 2.4)
    y += 40
  }
  if let eyebrow = seg.eyebrow { c.text(eyebrow.uppercased(), x: left, y: y, mono(19), BRAND, kern: 1.9); y += 30 }
  if let headline = seg.headline {
    y += 56
    y = c.paragraph(headline, x: left, y: y, width: 1500, sans(72, .semibold), INK, leading: 84, maxLines: 3, kern: -1.4) + 62
  }
  if let big = seg.big, !big.isEmpty {
    var x = left
    y += 34
    for item in big {
      let wide = c.text(item.value, x: x, y: y + 30, sans(74, .semibold), tone(item.tone ?? "ok"), kern: -1.2)
      let labelLines = c.wrap(item.label, sans(21), width: max(wide, 300))
      for (index, each) in labelLines.prefix(3).enumerated() { c.text(each, x: x, y: y + 70 + CGFloat(index) * 28, sans(21), INK2) }
      x += max(wide, 300) + 70
    }
    y += 182
  }
  for each in seg.lines ?? [] {
    let isMono = each.tone == "mono"
    let font = isMono ? mono(21, .regular) : sans(27)
    y = c.paragraph(each.text, x: left, y: y, width: 1560, font, isMono ? MUTED : tone(each.tone ?? "ink2"), leading: isMono ? 30 : 38, maxLines: 3) + (isMono ? 36 : 46)
  }
}

func drawStage(_ c: Canvas, _ seg: Segment, _ streams: [String: Stream], progress: Double, wallMs: Double?, speed: Double?) -> String {
  var signature = ""
  c.ctx.draw(backdrop, in: CGRect(x: 0, y: 0, width: W, height: H))
  header(c, seg.board)

  // clock and speed, top right
  if let wall = wallMs, let zero = seg.zeroMs, let speed = speed {
    let (label, real) = speedText(speed)
    let time = clock((wall - zero) / 1000)
    signature += time
    let font = mono(22, .semibold)
    let badgeWide = c.width(label, font) + 28
    let right: CGFloat = W - 40
    c.fill(CGRect(x: right - badgeWide, y: 20, width: badgeWide, height: 38), real ? OKSOFT : WARNSOFT, radius: 8)
    c.stroke(CGRect(x: right - badgeWide, y: 20, width: badgeWide, height: 38), real ? OK : WARN, radius: 8, width: 1.5)
    c.text(label, x: right - badgeWide / 2, y: 47, font, real ? OK : WARN, align: 2)
    let clockRight = right - badgeWide - 18
    let wide = c.text(time, x: clockRight, y: 47, mono(24, .semibold), INK, align: 1)
    c.text(seg.clockLabel ?? "since the ask", x: clockRight - wide - 12, y: 46, sans(17), MUTED, align: 1)
  } else if let fixed = seg.clockText {
    c.text(fixed, x: W - 40, y: 47, mono(22, .semibold), INK2, align: 1)
  }

  // panes
  let area = CGRect(x: 40, y: 104, width: W - 80, height: 790)
  let gap: CGFloat = 28
  let panes = seg.panes ?? []
  var pictures: [(Pane, CGImage?, CGRect)] = []
  for pane in panes {
    var picture: CGImage?
    if let name = pane.stream, let stream = streams[name], let wall = wallMs {
      let index = stream.index(at: wall)
      signature += "|\(name)#\(index)"
      picture = stream.frame(index)
    } else if let path = pane.image {
      picture = still(path)
    }
    let from = pane.crop ?? [0, 0, 1, 1]
    let crop = pane.cropTo != nil ? lerp(from, pane.cropTo!, progress) : CGRect(x: from[0], y: from[1], width: from[2], height: from[3])
    if pane.cropTo != nil { signature += "|p\(Int(progress * 100000))" }
    pictures.append((pane, picture, crop))
  }
  if let term = seg.term {
    // A log excerpt, set as a terminal card.
    let rect = CGRect(x: area.minX + 150, y: area.minY + 26, width: area.width - 300, height: area.height - 30)
    c.fill(rect, SHOT, radius: 14)
    c.stroke(rect, LINE, radius: 14)
    c.fill(CGRect(x: rect.minX, y: rect.minY, width: rect.width, height: 46), CARD2, radius: 14)
    c.fill(CGRect(x: rect.minX, y: rect.minY + 30, width: rect.width, height: 16), CARD2)
    for index in 0..<3 { c.fill(CGRect(x: rect.minX + 20 + CGFloat(index) * 22, y: rect.minY + 17, width: 12, height: 12), LINE, radius: 6) }
    c.text(term.title, x: rect.minX + 100, y: rect.minY + 30, mono(17), INK2)
    c.text(term.source, x: rect.maxX - 20, y: rect.minY + 30, mono(15), WARN, align: 1)
    var y = rect.minY + 88
    let shown = Int(Double(term.lines.count) * min(1, progress * 1.6) + 0.999)
    signature += "|t\(shown)"
    for each in term.lines.prefix(shown) {
      c.text(each.text, x: rect.minX + 30, y: y, mono(21, .regular), each.tone == nil ? INK2 : tone(each.tone), maxWidth: rect.width - 60)
      y += 32
    }
  }
  if !pictures.isEmpty {
    // Every pane gets the same height; widths follow each crop's shape.
    func aspect(_ item: (Pane, CGImage?, CGRect)) -> CGFloat {
      guard let picture = item.1 else { return 1.3 }
      return (item.2.width * CGFloat(picture.width)) / (item.2.height * CGFloat(picture.height))
    }
    let aspects = pictures.map(aspect)
    let labelSpace: CGFloat = 34
    let usable = area.width - gap * CGFloat(pictures.count - 1)
    let height = min(area.height - labelSpace, usable / aspects.reduce(0, +))
    let total = aspects.reduce(0) { $0 + $1 * height } + gap * CGFloat(pictures.count - 1)
    var x = area.minX + (area.width - total) / 2
    let top = area.minY + labelSpace + (area.height - labelSpace - height) / 2
    for (index, item) in pictures.enumerated() {
      let rect = CGRect(x: x.rounded(), y: top.rounded(), width: (aspects[index] * height).rounded(), height: height.rounded())
      c.fill(rect, SHOT, radius: 12)
      if let picture = item.1 { c.image(picture, crop: item.2, into: rect, radius: 12) }
      else { c.text("not open yet", x: rect.midX, y: rect.midY, mono(18), MUTED, align: 2) }
      c.stroke(rect, LINE, radius: 12, width: 1.5)
      let accent = surfaceColor(item.0.surface)
      c.fill(CGRect(x: rect.minX + 2, y: rect.minY - 21, width: 10, height: 10), accent, radius: 5)
      let labelWide = c.text((item.0.label ?? "").uppercased(), x: rect.minX + 22, y: rect.minY - 11, mono(15), accent, kern: 1.2)
      if let tag = item.0.tag ?? seg.tag {
        let font = mono(14, .semibold)
        let wide = c.width(tag.uppercased(), font, kern: 1) + 22
        let tagX = max(rect.maxX - wide, rect.minX + 22 + labelWide + 16)
        c.fill(CGRect(x: tagX, y: rect.minY - 30, width: wide, height: 24), WARNSOFT, radius: 6)
        c.text(tag.uppercased(), x: tagX + 11, y: rect.minY - 13, font, WARN, kern: 1)
      }
      x += rect.width + gap
    }
  }

  // caption band
  let band = CGRect(x: 40, y: 914, width: W - 80, height: 134)
  c.fill(band, CARD, radius: 14)
  c.stroke(band, LINE, radius: 14)
  if let caption = seg.caption {
    c.fill(CGRect(x: band.minX, y: band.minY + 18, width: 5, height: band.height - 36), BRANDFILL, radius: 2.5)
    c.text(caption.who.uppercased(), x: band.minX + 30, y: band.minY + 36, mono(16, .semibold), BRAND, kern: 1.6)
    let textWidth = band.width - 60 - (seg.beat != nil ? 150 : 0)
    let sayFont = sans(31, .semibold)
    let lines = c.wrap(caption.say, sayFont, width: textWidth)
    if caption.note != nil || lines.count > 1 {
      let font = lines.count > 2 || (lines.count > 1 && caption.note != nil) ? sans(25, .semibold) : sayFont
      let last = c.paragraph(caption.say, x: band.minX + 30, y: band.minY + (font.pointSize < 30 ? 66 : 72), width: textWidth, font, INK, leading: font.pointSize < 30 ? 31 : 38, maxLines: caption.note != nil ? (font.pointSize < 30 ? 2 : 1) : 2)
      if let note = caption.note { c.text(note, x: band.minX + 30, y: min(last + 31, band.maxY - 14), sans(20), INK2, maxWidth: textWidth) }
    } else {
      c.text(caption.say, x: band.minX + 30, y: band.minY + 84, sayFont, INK, maxWidth: textWidth)
    }
  }
  if let beat = seg.beat { c.text(beat, x: band.maxX - 28, y: band.minY + 76, mono(20), MUTED, align: 1) }
  return signature
}

// ---------- commands ----------
let arguments = CommandLine.arguments
guard arguments.count >= 3 else { fail("usage: compose render <spec.json> | frames <film.mp4> <outDir> t… | info <film.mp4>") }

func writeJpeg(_ picture: CGImage, _ url: URL) {
  guard let destination = CGImageDestinationCreateWithURL(url as CFURL, "public.jpeg" as CFString, 1, nil) else { return }
  CGImageDestinationAddImage(destination, picture, [kCGImageDestinationLossyCompressionQuality: 0.85] as CFDictionary)
  CGImageDestinationFinalize(destination)
}

if arguments[1] == "sheet" {
  // compose sheet <out.jpg> <columns> <tile width> path label path label …   a contact sheet, for looking at many frames at once
  let columns = Int(arguments[3]) ?? 3, tileWide = CGFloat(Int(arguments[4]) ?? 640)
  var tiles: [(CGImage, String)] = []
  var at = 5
  while at + 1 < arguments.count { if let picture = still(arguments[at]) { tiles.append((picture, arguments[at + 1])) }; at += 2 }
  guard let first = tiles.first else { fail("no pictures") }
  let tileHigh = (tileWide * CGFloat(first.0.height) / CGFloat(first.0.width)).rounded()
  let rows = (tiles.count + columns - 1) / columns
  let wide = Int(tileWide) * columns, high = Int(tileHigh + 22) * rows
  let ctx = CGContext(data: nil, width: wide, height: high, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue)!
  ctx.interpolationQuality = .high
  ctx.setFillColor(rgb(0x000000)); ctx.fill(CGRect(x: 0, y: 0, width: wide, height: high))
  for (index, tile) in tiles.enumerated() {
    let x = CGFloat(index % columns) * tileWide, top = CGFloat(index / columns) * (tileHigh + 22)
    ctx.draw(tile.0, in: CGRect(x: x, y: CGFloat(high) - top - 22 - tileHigh, width: tileWide, height: tileHigh))
    let label = CTLineCreateWithAttributedString(NSAttributedString(string: tile.1, attributes: [NSAttributedString.Key(kCTFontAttributeName as String): mono(15, .bold), NSAttributedString.Key(kCTForegroundColorAttributeName as String): rgb(0xFFE14D)]))
    ctx.textPosition = CGPoint(x: x + 6, y: CGFloat(high) - top - 17)
    CTLineDraw(label, ctx)
  }
  writeJpeg(ctx.makeImage()!, URL(fileURLWithPath: arguments[2]))
  print(arguments[2])
  exit(0)
}
if arguments[1] == "info" || arguments[1] == "frames" {
  let asset = AVURLAsset(url: URL(fileURLWithPath: arguments[2]))
  let duration = CMTimeGetSeconds(asset.duration)
  let track = asset.tracks(withMediaType: .video).first
  let bytes = (try? FileManager.default.attributesOfItem(atPath: arguments[2])[.size] as? Int) ?? 0
  if arguments[1] == "info" {
    print(String(format: "%@\t%.1f s\t%.1f MB\t%dx%d\t%.1f fps", (arguments[2] as NSString).lastPathComponent, duration, Double(bytes ?? 0) / 1e6, Int(track?.naturalSize.width ?? 0), Int(track?.naturalSize.height ?? 0), track?.nominalFrameRate ?? 0))
    exit(0)
  }
  guard arguments.count >= 5 else { fail("usage: compose frames <film.mp4> <outDir> t1 t2 …") }
  let outDir = URL(fileURLWithPath: arguments[3])
  try? FileManager.default.createDirectory(at: outDir, withIntermediateDirectories: true)
  let generator = AVAssetImageGenerator(asset: asset)
  generator.requestedTimeToleranceBefore = .zero
  generator.requestedTimeToleranceAfter = .zero
  let base = ((arguments[2] as NSString).lastPathComponent as NSString).deletingPathExtension
  for raw in arguments[4...] {
    guard var seconds = Double(raw) else { continue }
    if seconds < 0 { seconds = max(0, duration + seconds) }
    guard let picture = try? generator.copyCGImage(at: CMTime(seconds: min(seconds, duration - 0.05), preferredTimescale: 600), actualTime: nil) else { print("no frame at \(raw)"); continue }
    let url = outDir.appendingPathComponent("\(base)-\(String(format: "%05.1f", seconds)).jpg")
    writeJpeg(picture, url)
    print(url.path)
  }
  exit(0)
}

guard arguments[1] == "render", let data = FileManager.default.contents(atPath: arguments[2]) else { fail("cannot read \(arguments[2])") }
let spec: Spec
do { spec = try JSONDecoder().decode(Spec.self, from: data) } catch { fail("bad spec: \(error)") }
let streams = spec.streams.mapValues { Stream($0) }
for (name, stream) in streams where stream.files.isEmpty { FileHandle.standardError.write("warning: stream \(name) has no frames (\(stream.dir.path))\n".data(using: .utf8)!) }

let fps = spec.fps ?? 30
let out = URL(fileURLWithPath: spec.out)
try? FileManager.default.removeItem(at: out)
try? FileManager.default.createDirectory(at: out.deletingLastPathComponent(), withIntermediateDirectories: true)
let writer: AVAssetWriter
do { writer = try AVAssetWriter(outputURL: out, fileType: .mp4) } catch { fail("cannot write \(out.path): \(error)") }
let input = AVAssetWriterInput(mediaType: .video, outputSettings: [
  AVVideoCodecKey: AVVideoCodecType.h264,
  AVVideoWidthKey: Int(W),
  AVVideoHeightKey: Int(H),
  AVVideoCompressionPropertiesKey: [
    AVVideoAverageBitRateKey: spec.bitrate ?? 2_600_000,
    AVVideoMaxKeyFrameIntervalKey: fps * 4,
    AVVideoProfileLevelKey: AVVideoProfileLevelH264HighAutoLevel,
    AVVideoExpectedSourceFrameRateKey: fps,
  ] as [String: Any],
])
input.expectsMediaDataInRealTime = false
let adaptor = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: input, sourcePixelBufferAttributes: [
  kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
  kCVPixelBufferWidthKey as String: Int(W),
  kCVPixelBufferHeightKey as String: Int(H),
])
writer.add(input)
guard writer.startWriting() else { fail("cannot start writing: \(String(describing: writer.error))") }
writer.startSession(atSourceTime: .zero)

func render(_ draw: (Canvas) -> Void) -> CVPixelBuffer? {
  guard let pool = adaptor.pixelBufferPool else { return nil }
  var made: CVPixelBuffer?
  CVPixelBufferPoolCreatePixelBuffer(nil, pool, &made)
  guard let pixels = made else { return nil }
  CVPixelBufferLockBaseAddress(pixels, [])
  defer { CVPixelBufferUnlockBaseAddress(pixels, []) }
  guard let ctx = CGContext(data: CVPixelBufferGetBaseAddress(pixels), width: Int(W), height: Int(H), bitsPerComponent: 8, bytesPerRow: CVPixelBufferGetBytesPerRow(pixels), space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue) else { return nil }
  draw(Canvas(ctx))
  return pixels
}

let totalFrames = spec.segments.reduce(0) { $0 + Int(($1.seconds * Double(fps)).rounded()) }
var frameNumber = 0
for (number, seg) in spec.segments.enumerated() {
  let count = max(1, Int((seg.seconds * Double(fps)).rounded()))
  var lastSignature = "\u{0}"
  var lastPixels: CVPixelBuffer?
  let speed: Double? = (seg.fromMs != nil && seg.toMs != nil) ? (seg.toMs! - seg.fromMs!) / 1000 / seg.seconds : nil
  for index in 0..<count {
    autoreleasepool {
      let progress = count > 1 ? Double(index) / Double(count - 1) : 0
      let wall: Double? = seg.fromMs != nil && seg.toMs != nil ? seg.fromMs! + (seg.toMs! - seg.fromMs!) * progress : nil
      var pixels: CVPixelBuffer?
      if seg.kind == "card" {
        if lastPixels == nil { lastPixels = render { canvas in drawCard(canvas, seg) } }
        pixels = lastPixels
      } else {
        // Work out whether anything on screen changed before paying for a redraw.
        var signature = ""
        if let wall = wall {
          for pane in seg.panes ?? [] { if let name = pane.stream, let stream = streams[name] { signature += "|\(name)#\(stream.index(at: wall))" } }
          if let zero = seg.zeroMs { signature += clock((wall - zero) / 1000) }
        }
        if (seg.panes ?? []).contains(where: { $0.cropTo != nil }) { signature += "|p\(index)" }
        if let term = seg.term { signature += "|t\(Int(Double(term.lines.count) * min(1, progress * 1.6) + 0.999))" }
        if signature != lastSignature || lastPixels == nil {
          lastPixels = render { canvas in
            _ = drawStage(canvas, seg, streams, progress: progress, wallMs: wall, speed: speed)
            // where we are in the whole film
            canvas.fill(CGRect(x: 0, y: H - 4, width: W * CGFloat(frameNumber) / CGFloat(max(1, totalFrames)), height: 4), BRANDFILL)
          }
          lastSignature = signature
        }
        pixels = lastPixels
      }
      if let pixels = pixels {
        while !input.isReadyForMoreMediaData { usleep(2000) }
        adaptor.append(pixels, withPresentationTime: CMTime(value: CMTimeValue(frameNumber), timescale: CMTimeScale(fps)))
      }
      frameNumber += 1
    }
  }
  FileHandle.standardError.write("  segment \(number + 1)/\(spec.segments.count) \(seg.kind) \(String(format: "%.1f", seg.seconds)) s\(speed != nil ? " at \(speedText(speed!).0)" : "")\n".data(using: .utf8)!)
}
input.markAsFinished()
writer.endSession(atSourceTime: CMTime(value: CMTimeValue(frameNumber), timescale: CMTimeScale(fps)))
let done = DispatchSemaphore(value: 0)
writer.finishWriting { done.signal() }
done.wait()
guard writer.status == .completed else { fail("encode failed: \(String(describing: writer.error))") }
let size = (try? FileManager.default.attributesOfItem(atPath: out.path)[.size] as? Int) ?? 0
print("\(out.path): \(String(format: "%.1f", Double(frameNumber) / Double(fps))) s, \(String(format: "%.1f", Double(size ?? 0) / 1e6)) MB")
