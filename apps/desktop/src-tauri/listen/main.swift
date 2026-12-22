// Turns speech into text on this Mac, for the review window (plan §4.10).
//
// Apple's SpeechAnalyzer does the work on the device: no audio and no text leaves the computer, and
// none of it is written anywhere. Prints one JSON object per line:
//   {"type":"state","state":"preparing" | "listening"}
//   {"type":"partial","text":"..."}      what is being said, so far
//   {"type":"utterance","text":"..."}    said, and followed by a pause
//   {"type":"error","code":"unsupported" | "permission" | "model" | "microphone","message":"..."}
// Reads {"words":["file.ts", ...]} lines: names to listen out for, and {"finish":true}: say what was
// heard until now, and exit. Exits at once when stdin closes.
//
//   --ask          may show the microphone prompt and fetch Apple's speech model
//   --device <uid> the microphone to use; the system's own choice when it is not connected
//   --list         print {"type":"devices","devices":[{"id","name","standard"}]} and exit. Opens nothing.
//   --file <path>  listen to a recording instead of the microphone (tests)
import AVFoundation
import CoreAudio
import Foundation
import Speech

let outputLock = NSLock()
func emit(_ object: [String: Any]) {
  guard var line = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys, .withoutEscapingSlashes]) else { return }
  line.append(0x0A)
  outputLock.withLock { FileHandle.standardOutput.write(line) }
}
func fail(_ code: String, _ message: String) -> Never {
  emit(["type": "error", "code": code, "message": message])
  exit(1)
}

/// The microphones connected now. Reading this needs no permission.
enum Microphones {
  static let system = AudioObjectID(kAudioObjectSystemObject)
  static func address(_ selector: AudioObjectPropertySelector, _ scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal) -> AudioObjectPropertyAddress {
    AudioObjectPropertyAddress(mSelector: selector, mScope: scope, mElement: kAudioObjectPropertyElementMain)
  }
  static func size(_ id: AudioObjectID, _ where_: AudioObjectPropertyAddress) -> UInt32 {
    var at = where_, size: UInt32 = 0
    return AudioObjectGetPropertyDataSize(id, &at, 0, nil, &size) == noErr ? size : 0
  }
  static func text(_ id: AudioObjectID, _ selector: AudioObjectPropertySelector) -> String? {
    var at = address(selector), value: Unmanaged<CFString>?, size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
    guard AudioObjectGetPropertyData(id, &at, 0, nil, &size, &value) == noErr else { return nil }
    return value?.takeRetainedValue() as String?
  }
  static func number(_ id: AudioObjectID, _ selector: AudioObjectPropertySelector) -> UInt32 {
    var at = address(selector), value: UInt32 = 0, size = UInt32(4)
    return AudioObjectGetPropertyData(id, &at, 0, nil, &size, &value) == noErr ? value : 0
  }
  static var standard: AudioObjectID { number(system, kAudioHardwarePropertyDefaultInputDevice) }
  static func all() -> [(id: AudioObjectID, uid: String, name: String)] {
    var at = address(kAudioHardwarePropertyDevices), bytes = size(system, at)
    var ids = [AudioObjectID](repeating: 0, count: Int(bytes) / MemoryLayout<AudioObjectID>.size)
    guard AudioObjectGetPropertyData(system, &at, 0, nil, &bytes, &ids) == noErr else { return [] }
    return ids.compactMap { id in
      guard size(id, address(kAudioDevicePropertyStreams, kAudioObjectPropertyScopeInput)) > 0, number(id, kAudioDevicePropertyIsHidden) == 0,
        let uid = text(id, kAudioDevicePropertyDeviceUID), !uid.hasPrefix("CADefaultDeviceAggregate"), let name = text(id, kAudioObjectPropertyName)
      else { return nil }
      return (id, uid, name)
    }
  }
}

/// Tells speech from the room by loudness alone, so that the model only runs while somebody speaks.
struct Ear {
  private var floor: Float = 0.003
  mutating func isLoud(_ buffer: AVAudioPCMBuffer) -> Bool {
    let n = Int(buffer.frameLength)
    guard n > 0 else { return false }
    var sum: Float = 0
    if let p = buffer.floatChannelData?[0] { for i in 0..<n { sum += p[i] * p[i] } }
    else if let p = buffer.int16ChannelData?[0] { for i in 0..<n { let v = Float(p[i]) / 32768; sum += v * v } }
    let level = (sum / Float(n)).squareRoot()
    // Follows a quieter room at once and a louder one slowly.
    floor = level < floor ? max(level, 0.0005) : min(floor * 1.005, 0.05)
    return level > max(floor * 3, 0.004)
  }
}

/// One phrase, with a recogniser of its own. Ending a phrase inside a running recogniser garbles both sides of the cut.
@available(macOS 26, *)
final class Phrase: Sendable {
  private let analyzer: SpeechAnalyzer
  private let feed: AsyncStream<AnalyzerInput>.Continuation
  private let heard: Task<String, any Error>

  init(locale: Locale, format: AVAudioFormat, words: [String]) async throws {
    let transcriber = DictationTranscriber(locale: locale, contentHints: [.shortForm], transcriptionOptions: [.punctuation], reportingOptions: [.volatileResults, .frequentFinalization], attributeOptions: [])
    analyzer = SpeechAnalyzer(modules: [transcriber], options: .init(priority: .userInitiated, modelRetention: .processLifetime))
    let context = AnalysisContext()
    context.contextualStrings[.general] = words
    try await analyzer.setContext(context)
    try await analyzer.prepareToAnalyze(in: format)
    let (inputs, feed) = AsyncStream<AnalyzerInput>.makeStream()
    self.feed = feed
    heard = Task {
      var settled = ""
      for try await result in transcriber.results {
        let text = String(result.text.characters)
        if result.isFinal { settled += text }
        let sofar = tidy(result.isFinal ? settled : settled + text)
        if !sofar.isEmpty { emit(["type": "partial", "text": sofar]) }
      }
      return tidy(settled)
    }
    try await analyzer.start(inputSequence: inputs)
  }
  func hear(_ buffer: AVAudioPCMBuffer) { feed.yield(AnalyzerInput(buffer: buffer)) }
  func end() async throws -> String {
    feed.finish()
    try await analyzer.finalizeAndFinishThroughEndOfInput()
    return try await heard.value
  }
}

/// Without words it is only punctuation: a cough, a key press.
func tidy(_ text: String) -> String {
  text.contains { $0.isLetter || $0.isNumber } ? text.trimmingCharacters(in: .whitespacesAndNewlines) : ""
}

final class Words: @unchecked Sendable {
  private let lock = NSLock()
  private var names: [String] = []
  private let commands = ["skip", "next chunk", "previous chunk", "chunk", "next file", "previous file", "next step", "go back", "autopilot", "approve", "request changes", "publish"]
  var all: [String] { lock.withLock { commands + names } }
  func set(_ new: [String]) { lock.withLock { names = Array(new.prefix(200)) } }
}

@available(macOS 26, *)
func listen(ask: Bool, file: String?, device: String?) async throws {
  // The commands are English words, so another system language still listens in English.
  let wanted = Locale.current.language.languageCode == .english ? Locale.current : Locale(identifier: "en-US")
  guard let locale = await DictationTranscriber.supportedLocale(equivalentTo: wanted) else {
    fail("unsupported", "This Mac has no on-device speech recognition for English.")
  }
  let transcriber = DictationTranscriber(locale: locale, contentHints: [.shortForm], transcriptionOptions: [.punctuation], reportingOptions: [.volatileResults, .frequentFinalization], attributeOptions: [])

  if file == nil {
    switch AVCaptureDevice.authorizationStatus(for: .audio) {
    case .authorized: break
    case .notDetermined:
      guard ask, await AVCaptureDevice.requestAccess(for: .audio) else { fail("permission", "MeatFirewall may not use the microphone yet.") }
    default: fail("permission", "MeatFirewall may not use the microphone. Allow it in System Settings, under Privacy & Security, Microphone.")
    }
  }
  do {
    if await !AssetInventory.reservedLocales.contains(where: { $0.identifier == locale.identifier }) { _ = try await AssetInventory.reserve(locale: locale) }
    if await AssetInventory.status(forModules: [transcriber]) != .installed {
      guard ask else { fail("model", "The speech model is not on this Mac yet.") }
      emit(["type": "state", "state": "preparing"])
      if let request = try await AssetInventory.assetInstallationRequest(supporting: [transcriber]) { try await request.downloadAndInstall() }
    }
  } catch { fail("model", "The speech model could not be prepared: \(error.localizedDescription)") }

  guard let format = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [transcriber]) else { fail("unsupported", "No usable audio format.") }
  let words = Words()
  // About 20 s: enough for a slow start, and bounded if the model ever hangs.
  let (sound, microphone) = AsyncStream<Heard>.makeStream(bufferingPolicy: .bufferingNewest(500))
  // Names to listen out for, the order to finish, and the end of stdin: the app is gone.
  Thread.detachNewThread {
    while let line = readLine() {
      guard let object = try? JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any] else { continue }
      if let names = object["words"] as? [String] { words.set(names) }
      if object["finish"] as? Bool == true {
        // People let go of the key on the last syllable.
        Thread.sleep(forTimeInterval: 0.25)
        microphone.finish()
      }
    }
    if file == nil { exit(0) }
  }

  let engine = AVAudioEngine()
  func convert(_ buffer: AVAudioPCMBuffer, _ converter: AVAudioConverter) -> AVAudioPCMBuffer? {
    let room = AVAudioFrameCount(Double(buffer.frameLength) * format.sampleRate / buffer.format.sampleRate) + 16
    guard let out = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: room) else { return nil }
    var used = false
    var error: NSError?
    converter.convert(to: out, error: &error) { _, status in
      status.pointee = used ? .noDataNow : .haveData
      defer { used = true }
      return used ? nil : buffer
    }
    return error == nil && out.frameLength > 0 ? out : nil
  }
  func openMicrophone() throws {
    let input = engine.inputNode
    // Before its format is read: each microphone has its own. One that is unplugged gives way to the system's choice.
    let all = Microphones.all()
    let chosen = all.first { $0.uid == device }?.id ?? Microphones.standard
    if device != nil, chosen != 0 { try input.auAudioUnit.setDeviceID(chosen) }
    let natural = input.outputFormat(forBus: 0)
    guard natural.sampleRate > 0, let converter = AVAudioConverter(from: natural, to: format) else { fail("microphone", "No microphone was found.") }
    input.removeTap(onBus: 0)
    input.installTap(onBus: 0, bufferSize: 2048, format: natural) { buffer, _ in
      guard let out = convert(buffer, converter) else { return }
      microphone.yield(Heard(buffer: out))
    }
    engine.prepare()
    try engine.start()
  }

  var feeding: Task<Void, any Error>?
  defer { feeding?.cancel() }
  if let file {
    let audio = try AVAudioFile(forReading: URL(fileURLWithPath: file))
    guard let converter = AVAudioConverter(from: audio.processingFormat, to: format) else { fail("microphone", "Unreadable recording.") }
    let size = AVAudioFrameCount(audio.processingFormat.sampleRate / 25)
    feeding = Task {
      while audio.framePosition < audio.length, let buffer = AVAudioPCMBuffer(pcmFormat: audio.processingFormat, frameCapacity: size) {
        try audio.read(into: buffer, frameCount: size)
        if let out = convert(buffer, converter) { microphone.yield(Heard(buffer: out)) }
        try await Task.sleep(for: .milliseconds(40))
      }
      microphone.finish()
    }
  } else {
    do { try openMicrophone() } catch { fail("microphone", "The microphone could not be opened: \(error.localizedDescription)") }
    // Headphones plugged in or out: the engine has stopped, and the new device has its own format.
    NotificationCenter.default.addObserver(forName: .AVAudioEngineConfigurationChange, object: engine, queue: .main) { _ in
      do { try openMicrophone() } catch { fail("microphone", "The microphone was lost.") }
    }
  }
  emit(["type": "state", "state": "listening"])

  // One phrase is always ready, so the first syllable does not wait for the model.
  @Sendable func prepare() -> Task<Phrase, any Error> { Task { try await Phrase(locale: locale, format: format, words: words.all) } }
  var ready = prepare()
  var phrase: Phrase?
  var before: [AVAudioPCMBuffer] = []
  var loudRun = 0
  var quiet = 0.0
  var length = 0.0
  var ear = Ear()
  func finish() async throws {
    guard let said = try await phrase?.end() else { return }
    phrase = nil
    if !said.isEmpty { emit(["type": "utterance", "text": said]) }
  }
  for await item in sound {
    let buffer = item.buffer
    let seconds = Double(buffer.frameLength) / format.sampleRate
    let loud = ear.isLoud(buffer)
    if let current = phrase {
      current.hear(buffer)
      length += seconds
      quiet = loud ? 0 : quiet + seconds
      if quiet >= 0.6 || length >= 30 {
        try await finish()
        before = []
        loudRun = 0
      }
    } else {
      before.append(buffer)
      if before.count > 15 { before.removeFirst() }
      loudRun = loud ? loudRun + 1 : 0
      // Two in a row: a click is one.
      if loudRun >= 2 {
        let started = try await ready.value
        ready = prepare()
        before.forEach(started.hear)
        phrase = started
        quiet = 0
        length = 0
      }
    }
  }
  try await finish()
  exit(0)
}

/// Buffers are handed over once and never touched again by the side that made them.
struct Heard: @unchecked Sendable { let buffer: AVAudioPCMBuffer }

let args = CommandLine.arguments
func value(_ name: String) -> String? { args.firstIndex(of: name).flatMap { $0 + 1 < args.count ? args[$0 + 1] : nil } }
if args.contains("--list") {
  let standard = Microphones.standard
  emit(["type": "devices", "devices": Microphones.all().map { ["id": $0.uid, "name": $0.name, "standard": $0.id == standard] as [String: Any] }])
  exit(0)
}
setvbuf(stdout, nil, _IOLBF, 0)
if #available(macOS 26, *) {
  Task {
    do { try await listen(ask: args.contains("--ask"), file: value("--file"), device: value("--device")) }
    catch { fail("microphone", error.localizedDescription) }
  }
  RunLoop.main.run()
} else {
  fail("unsupported", "Voice needs macOS 26 or later.")
}
