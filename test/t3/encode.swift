// Encodes a recorded browser session into an H.264 .mp4 using only macOS frameworks.
//
//   swift test/t3/encode.swift <framesDir> <out.mp4> [--speed 1] [--max-gap-ms 0] [--keep]
//
// <framesDir>/frames.tsv has one line per frame: "<file>\t<milliseconds since start>".
// Frames are held on screen until the next one, so the film runs in real time unless
// --speed or --max-gap-ms (shorten still stretches to at most this long) says otherwise.
// The frames are deleted after a successful encode unless --keep is given.

import AVFoundation
import CoreGraphics
import Foundation
import ImageIO

let args = CommandLine.arguments
guard args.count >= 3 else {
  FileHandle.standardError.write("usage: encode.swift <framesDir> <out.mp4> [--speed n] [--max-gap-ms n] [--keep]\n".data(using: .utf8)!)
  exit(2)
}
let dir = URL(fileURLWithPath: args[1])
let out = URL(fileURLWithPath: args[2])
var speed = 1.0
var maxGap = 0.0
var keep = false
var i = 3
while i < args.count {
  if args[i] == "--speed", i + 1 < args.count { speed = Double(args[i + 1]) ?? 1; i += 1 }
  else if args[i] == "--max-gap-ms", i + 1 < args.count { maxGap = Double(args[i + 1]) ?? 0; i += 1 }
  else if args[i] == "--keep" { keep = true }
  i += 1
}

guard let manifest = try? String(contentsOf: dir.appendingPathComponent("frames.tsv"), encoding: .utf8) else {
  FileHandle.standardError.write("no frames.tsv in \(dir.path)\n".data(using: .utf8)!)
  exit(1)
}
var frames: [(file: String, ms: Double)] = []
for line in manifest.split(separator: "\n") {
  let parts = line.split(separator: "\t")
  if parts.count == 2, let ms = Double(parts[1]) { frames.append((String(parts[0]), ms)) }
}
guard !frames.isEmpty else {
  FileHandle.standardError.write("no frames recorded\n".data(using: .utf8)!)
  exit(1)
}

// Film time: optionally shorten still stretches, then apply the speed.
var times: [Double] = []
var clock = 0.0
for (index, frame) in frames.enumerated() {
  if index > 0 {
    var gap = frame.ms - frames[index - 1].ms
    if maxGap > 0, gap > maxGap { gap = maxGap }
    clock += max(gap, 1) / speed
  }
  times.append(clock)
}

func load(_ name: String) -> CGImage? {
  guard let source = CGImageSourceCreateWithURL(dir.appendingPathComponent(name) as CFURL, nil) else { return nil }
  return CGImageSourceCreateImageAtIndex(source, 0, nil)
}

guard let first = load(frames[0].file) else {
  FileHandle.standardError.write("cannot read the first frame\n".data(using: .utf8)!)
  exit(1)
}
let width = first.width - first.width % 2
let height = first.height - first.height % 2

try? FileManager.default.removeItem(at: out)
try? FileManager.default.createDirectory(at: out.deletingLastPathComponent(), withIntermediateDirectories: true)
let writer = try AVAssetWriter(outputURL: out, fileType: .mp4)
let input = AVAssetWriterInput(mediaType: .video, outputSettings: [
  AVVideoCodecKey: AVVideoCodecType.h264,
  AVVideoWidthKey: width,
  AVVideoHeightKey: height,
  AVVideoCompressionPropertiesKey: [AVVideoAverageBitRateKey: 6_000_000, AVVideoMaxKeyFrameIntervalKey: 120],
])
input.expectsMediaDataInRealTime = false
let adaptor = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: input, sourcePixelBufferAttributes: [
  kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
  kCVPixelBufferWidthKey as String: width,
  kCVPixelBufferHeightKey as String: height,
])
writer.add(input)
guard writer.startWriting() else {
  FileHandle.standardError.write("cannot start writing: \(String(describing: writer.error))\n".data(using: .utf8)!)
  exit(1)
}
writer.startSession(atSourceTime: .zero)

func buffer(for image: CGImage) -> CVPixelBuffer? {
  guard let pool = adaptor.pixelBufferPool else { return nil }
  var made: CVPixelBuffer?
  CVPixelBufferPoolCreatePixelBuffer(nil, pool, &made)
  guard let pixels = made else { return nil }
  CVPixelBufferLockBaseAddress(pixels, [])
  defer { CVPixelBufferUnlockBaseAddress(pixels, []) }
  guard let context = CGContext(
    data: CVPixelBufferGetBaseAddress(pixels), width: width, height: height, bitsPerComponent: 8,
    bytesPerRow: CVPixelBufferGetBytesPerRow(pixels), space: CGColorSpaceCreateDeviceRGB(),
    bitmapInfo: CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue
  ) else { return nil }
  context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
  return pixels
}

var written = 0
var lastTime = CMTime.invalid
for (index, frame) in frames.enumerated() {
  guard let image = load(frame.file), let pixels = buffer(for: image) else { continue }
  var time = CMTime(value: CMTimeValue(times[index].rounded()), timescale: 1000)
  if lastTime.isValid, time <= lastTime { time = CMTimeAdd(lastTime, CMTime(value: 1, timescale: 1000)) }
  while !input.isReadyForMoreMediaData { usleep(2000) }
  if adaptor.append(pixels, withPresentationTime: time) { written += 1; lastTime = time }
}
// Hold the last frame for a second so the film does not end on a cut.
let end = CMTimeAdd(lastTime.isValid ? lastTime : .zero, CMTime(value: 1000, timescale: 1000))
input.markAsFinished()
writer.endSession(atSourceTime: end)
let done = DispatchSemaphore(value: 0)
writer.finishWriting { done.signal() }
done.wait()

guard writer.status == .completed else {
  FileHandle.standardError.write("encode failed: \(String(describing: writer.error))\n".data(using: .utf8)!)
  exit(1)
}
if !keep {
  for frame in frames { try? FileManager.default.removeItem(at: dir.appendingPathComponent(frame.file)) }
}
print("\(out.path): \(written) frames, \(String(format: "%.1f", CMTimeGetSeconds(end))) s, \(width)x\(height)")
