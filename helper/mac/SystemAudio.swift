// Two short-lived commands for meetings:
//
// `updraft-helper --mic-users`: which apps are using the microphone right now, as JSON. It reads only that list, and
// never any sound, so meeting detection needs no permission.
//
// `updraft-helper --system-audio`: the computer's own sound (other people on a call) as 16 kHz mono 16-bit samples on
// stdout, through Apple's Core Audio tap. macOS asks for "System Audio Recording" the first time; a screen recording
// permission isn't needed. It stops when stdin closes, so it can't outlive Updraft. `--test-tone` sends a steady tone
// through the same conversion instead, for automated tests, without touching any real audio.

import AudioToolbox
import AVFoundation
import CoreAudio
import Foundation

let outputRate: Double = 16_000
/// A gap longer than this (like switching to AirPods) is filled with silence, so the tracks stay lined up.
let gapFillSeconds: Double = 0.25

func globalAddress(_ selector: AudioObjectPropertySelector) -> AudioObjectPropertyAddress {
  AudioObjectPropertyAddress(mSelector: selector, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
}

func failSystemAudio(_ message: String, code: Int32 = 1) -> Never {
  FileHandle.standardError.write(Data("\(message)\n".utf8))
  exit(code)
}

// MARK: Who's using the microphone

@available(macOS 14.2, *)
func audioProcessList() -> [AudioObjectID] {
  var address = globalAddress(kAudioHardwarePropertyProcessObjectList)
  var size: UInt32 = 0
  guard AudioObjectGetPropertyDataSize(AudioObjectID(kAudioObjectSystemObject), &address, 0, nil, &size) == noErr, size > 0 else { return [] }
  var ids = [AudioObjectID](repeating: 0, count: Int(size) / MemoryLayout<AudioObjectID>.size)
  guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &address, 0, nil, &size, &ids) == noErr else { return [] }
  return ids
}

func runMicUsers() -> Never {
  var users: [[String: Any]] = []
  if #available(macOS 14.2, *) {
    for process in audioProcessList() {
      var running: UInt32 = 0
      var size = UInt32(MemoryLayout<UInt32>.size)
      var address = globalAddress(kAudioProcessPropertyIsRunningInput)
      guard AudioObjectGetPropertyData(process, &address, 0, nil, &size, &running) == noErr, running != 0 else { continue }
      var bundle: Unmanaged<CFString>?
      var bundleSize = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
      address = globalAddress(kAudioProcessPropertyBundleID)
      let name = withUnsafeMutablePointer(to: &bundle) { pointer -> String? in
        guard AudioObjectGetPropertyData(process, &address, 0, nil, &bundleSize, pointer) == noErr else { return nil }
        return pointer.pointee?.takeRetainedValue() as String?
      }
      if let name, !name.isEmpty { users.append(["app": name, "inUse": true, "since": 0]) }
    }
  }
  let data = (try? JSONSerialization.data(withJSONObject: users)) ?? Data("[]".utf8)
  FileHandle.standardOutput.write(data)
  exit(0)
}

// MARK: Turning audio into what the transcriber takes

final class SampleWriter {
  private let output = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: outputRate, channels: 1, interleaved: true)!
  private var converter: AVAudioConverter?
  private var converterInput: AVAudioFormat?
  private var startedAt: Date?
  private var framesWritten: Double = 0

  /// Converts one buffer and writes it. Called from a single queue only.
  func write(_ input: AVAudioPCMBuffer) {
    if converterInput != input.format {
      converter = AVAudioConverter(from: input.format, to: output)
      converter?.downmix = true
      converterInput = input.format
    }
    guard let converter else { return }
    fillGap()
    let capacity = AVAudioFrameCount(Double(input.frameLength) * outputRate / input.format.sampleRate) + 64
    guard let out = AVAudioPCMBuffer(pcmFormat: output, frameCapacity: capacity) else { return }
    var supplied = false
    var error: NSError?
    converter.convert(to: out, error: &error) { _, status in
      if supplied {
        status.pointee = .noDataNow
        return nil
      }
      supplied = true
      status.pointee = .haveData
      return input
    }
    if error == nil, out.frameLength > 0, let samples = out.int16ChannelData {
      emitSamples(Data(bytes: samples[0], count: Int(out.frameLength) * 2), frames: Double(out.frameLength))
    }
  }

  private func fillGap() {
    guard let startedAt else {
      startedAt = Date()
      return
    }
    let expected = Date().timeIntervalSince(startedAt) * outputRate
    let missing = expected - framesWritten
    if missing > gapFillSeconds * outputRate {
      emitSamples(Data(count: Int(missing) * 2), frames: Double(Int(missing)))
    }
  }

  private func emitSamples(_ data: Data, frames: Double) {
    framesWritten += frames
    do {
      try FileHandle.standardOutput.write(contentsOf: data)
    } catch {
      exit(0) // Updraft closed the pipe
    }
  }
}

// MARK: The tap

@available(macOS 14.2, *)
final class SystemAudioTap {
  private let queue = DispatchQueue(label: "updraft.helper.system-audio", qos: .userInitiated)
  private let writer = SampleWriter()
  private var tapID = AudioObjectID(kAudioObjectUnknown)
  private var aggregateID = AudioObjectID(kAudioObjectUnknown)
  private var procID: AudioDeviceIOProcID?

  func start() {
    queue.sync { build() }
    // Switching speakers or AirPods mid-call replaces the audio device, so the tap is rebuilt around the new one.
    var address = globalAddress(kAudioHardwarePropertyDefaultOutputDevice)
    AudioObjectAddPropertyListenerBlock(AudioObjectID(kAudioObjectSystemObject), &address, queue) { [weak self] _, _ in
      self?.teardown()
      self?.build()
    }
  }

  private func defaultOutputUID() -> String? {
    var device = AudioObjectID(kAudioObjectUnknown)
    var size = UInt32(MemoryLayout<AudioObjectID>.size)
    var address = globalAddress(kAudioHardwarePropertyDefaultOutputDevice)
    guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &address, 0, nil, &size, &device) == noErr else { return nil }
    var uid: Unmanaged<CFString>?
    var uidSize = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
    address = globalAddress(kAudioDevicePropertyDeviceUID)
    return withUnsafeMutablePointer(to: &uid) { pointer -> String? in
      guard AudioObjectGetPropertyData(device, &address, 0, nil, &uidSize, pointer) == noErr else { return nil }
      return pointer.pointee?.takeRetainedValue() as String?
    }
  }

  private func build() {
    guard let outputUID = defaultOutputUID() else { failSystemAudio("no audio output device") }
    let description = CATapDescription(stereoGlobalTapButExcludeProcesses: [])
    description.uuid = UUID()
    description.isPrivate = true
    description.muteBehavior = .unmuted
    var status = AudioHardwareCreateProcessTap(description, &tapID)
    guard status == noErr else { failSystemAudio("could not create the audio tap (\(status))") }
    let settings: [String: Any] = [
      kAudioAggregateDeviceNameKey: "Updraft computer audio",
      kAudioAggregateDeviceUIDKey: UUID().uuidString,
      kAudioAggregateDeviceMainSubDeviceKey: outputUID,
      kAudioAggregateDeviceIsPrivateKey: true,
      kAudioAggregateDeviceIsStackedKey: false,
      kAudioAggregateDeviceTapAutoStartKey: true,
      kAudioAggregateDeviceSubDeviceListKey: [[kAudioSubDeviceUIDKey: outputUID]],
      kAudioAggregateDeviceTapListKey: [[kAudioSubTapDriftCompensationKey: true, kAudioSubTapUIDKey: description.uuid.uuidString]],
    ]
    status = AudioHardwareCreateAggregateDevice(settings as CFDictionary, &aggregateID)
    guard status == noErr else { failSystemAudio("could not create the audio device (\(status))") }
    var format = AudioStreamBasicDescription()
    var size = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
    var address = globalAddress(kAudioTapPropertyFormat)
    status = AudioObjectGetPropertyData(tapID, &address, 0, nil, &size, &format)
    guard status == noErr, let inputFormat = AVAudioFormat(streamDescription: &format) else { failSystemAudio("could not read the audio format (\(status))") }
    let writer = self.writer
    status = AudioDeviceCreateIOProcIDWithBlock(&procID, aggregateID, queue) { _, inputData, _, _, _ in
      guard let buffer = AVAudioPCMBuffer(pcmFormat: inputFormat, bufferListNoCopy: inputData, deallocator: nil) else { return }
      writer.write(buffer)
    }
    guard status == noErr, let procID else { failSystemAudio("could not listen to the audio device (\(status))") }
    status = AudioDeviceStart(aggregateID, procID)
    guard status == noErr else { failSystemAudio("could not start the audio device (\(status))") }
  }

  private func teardown() {
    if let procID {
      AudioDeviceStop(aggregateID, procID)
      AudioDeviceDestroyIOProcID(aggregateID, procID)
    }
    procID = nil
    if aggregateID != kAudioObjectUnknown { AudioHardwareDestroyAggregateDevice(aggregateID) }
    aggregateID = AudioObjectID(kAudioObjectUnknown)
    if tapID != kAudioObjectUnknown { AudioHardwareDestroyProcessTap(tapID) }
    tapID = AudioObjectID(kAudioObjectUnknown)
  }

  func stop() {
    queue.sync { teardown() }
  }
}

// MARK: Test tone

/// A steady 440 Hz tone at the Mac's usual format, through the same conversion as real audio. Needs no permission.
func runTestTone() {
  let writer = SampleWriter()
  let rate = 48_000.0
  let format = AVAudioFormat(standardFormatWithSampleRate: rate, channels: 2)!
  let frames: AVAudioFrameCount = 4_800
  var phase = 0.0
  DispatchQueue.global(qos: .userInitiated).async {
    while true {
      guard let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: frames), let channels = buffer.floatChannelData else { return }
      buffer.frameLength = frames
      for frame in 0..<Int(frames) {
        let value = Float(sin(phase) * 0.5)
        channels[0][frame] = value
        channels[1][frame] = value
        phase += 2 * Double.pi * 440 / rate
      }
      writer.write(buffer)
      Thread.sleep(forTimeInterval: Double(frames) / rate)
    }
  }
}

// MARK: Start

func runSystemAudio(testTone: Bool) -> Never {
  signal(SIGPIPE, SIG_IGN)
  var stopCapture: () -> Void = {}
  if testTone {
    runTestTone()
  } else if #available(macOS 14.2, *) {
    let tap = SystemAudioTap()
    tap.start()
    stopCapture = { tap.stop() }
  } else {
    failSystemAudio("recording computer audio needs macOS 14.2 or newer", code: 3)
  }
  Thread.detachNewThread {
    _ = FileHandle.standardInput.readDataToEndOfFile()
    stopCapture()
    exit(0)
  }
  dispatchMain()
}
