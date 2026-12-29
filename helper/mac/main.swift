// updraft-helper for macOS: the same job and the same messages as helper/src/main.rs on Windows
// (newline-delimited JSON over stdio, see src/shared/helper-protocol.ts).
// - reports every key down/up from an event tap
// - pastes text into the app in front (clipboard swap + Command+V, then restore)
// - presses Return after a dictation that ended with "send it" (sendEnter)
// - reports clipboard changes for the Clipboard page. macOS has no "something was copied" signal, so it checks a change
//   counter twice a second, and only after Updraft asks. Only the kinds of content and file paths leave here, as on Windows.
//
// Threads: the main thread runs the event tap and must never wait on anything, because an event tap that is slow
// makes macOS slow down the whole keyboard. Pastes sleep, so they run on their own queue. stdin has its own thread.

import AppKit
import ApplicationServices
import Carbon
import Foundation

let helperVersion = "0.1.1"
/// Stamped on keys this helper presses, so its own Command+V is never mistaken for you typing.
let ownEventMarker: Int64 = 0x5550_4452 // "UPDR"
let modifierReleaseTimeout: TimeInterval = 1.0
/// F5 and friends stop reaching apps only with these up, so system combos like Command+F5 keep working.
let comboFlags: CGEventFlags = [.maskCommand, .maskControl, .maskAlternate]
/// Windows' number for Space, and its Mac key code (Hold Space to mute).
let spaceVk = 0x20
let spaceKey: CGKeyCode = 49
/// A Space let go within this is a tap (src/shared/space-mute.ts, SPACE_TAP_MAX_MS).
let spaceTapMaxMs = 250

// MARK: Output

let outQueue = DispatchQueue(label: "updraft.helper.out")

func emit(_ message: [String: Any]) {
  outQueue.async {
    guard var data = try? JSONSerialization.data(withJSONObject: message, options: [.withoutEscapingSlashes]) else { return }
    data.append(0x0A)
    do {
      try FileHandle.standardOutput.write(contentsOf: data)
    } catch {
      exit(0) // the app closed our output; nothing left to talk to
    }
  }
}

func log(_ level: String, _ message: String) {
  emit(["type": "log", "level": level, "message": message])
}

// MARK: The app in front

func foregroundJson() -> Any {
  let read: () -> Any = {
    guard let front = NSWorkspace.shared.frontmostApplication else { return NSNull() }
    let pid = Int(front.processIdentifier)
    // hwnd: macOS brings back apps rather than windows, so the "window" handle is the app's process id.
    return ["exe": front.localizedName ?? "unknown", "pid": pid, "elevated": false, "hwnd": pid] as [String: Any]
  }
  return Thread.isMainThread ? read() : DispatchQueue.main.sync(execute: read)
}

// MARK: Keys

final class KeyTap {
  private var port: CFMachPort?
  private var source: CFRunLoopSource?
  private var retryTimer: Timer?
  private var mode = "none"
  /// Whether this tap has seen each kind of key: a tap that only sees modifiers means macOS is withholding the rest.
  private var seenOrdinaryKey = false
  private var seenModifierKey = false
  private var announced = false
  private var waitingLogged = false
  /// Windows-numbered keys that apps shouldn't see (the remapped dictation key). Empty for almost everyone.
  private var swallow = Set<Int>()
  /// Swallowed keys that are down, so their release is swallowed even if a modifier changed meanwhile.
  private var swallowing = Set<Int>()
  /// Mac key codes down now, to recover if macOS turns the tap off and a release goes missing.
  private var held = Set<Int>()
  /// Hold Space to mute: when a kept Space went down (ms), while it can still turn out to be a tap.
  private var spaceDownAt: Int?

  /// Keeps trying until permission is there, so turning it on in System Settings needs no restart.
  func start() {
    if install() { return }
    if !waitingLogged {
      waitingLogged = true
      log("warn", "waiting for permission to read the keyboard (System Settings > Privacy & Security > Accessibility)")
    }
    retryTimer = Timer.scheduledTimer(withTimeInterval: 2, repeats: true) { [weak self] timer in
      if self?.install() == true { timer.invalidate() }
    }
  }

  func setSwallow(_ vks: [Int]) {
    let next = Set(vks)
    let needsActive = !next.isEmpty
    let wasActive = !swallow.isEmpty
    swallow = next
    guard needsActive != wasActive, port != nil else { return }
    remove()
    if !install() { start() }
  }

  var hasTap: Bool { port != nil }

  /// Only listens unless a key must be hidden from apps. A listening tap can't hold up the keyboard. Hiding a key needs
  /// Accessibility; without it this still listens, so the hotkeys keep working and F5 just reaches apps for now.
  private func install() -> Bool {
    let wantsActive = !swallow.isEmpty
    if wantsActive, let tap = createTap(.defaultTap) {
      attach(tap, mode: "can hide keys")
      return true
    }
    guard let tap = createTap(.listenOnly) else { return false }
    if wantsActive { log("warn", "listening only for now: hiding a key from other apps needs Accessibility") }
    attach(tap, mode: "listening")
    return true
  }

  private func createTap(_ options: CGEventTapOptions) -> CFMachPort? {
    let mask = (1 << CGEventType.keyDown.rawValue) | (1 << CGEventType.keyUp.rawValue) | (1 << CGEventType.flagsChanged.rawValue)
    return CGEvent.tapCreate(
      tap: .cgSessionEventTap,
      place: .headInsertEventTap,
      options: options,
      eventsOfInterest: CGEventMask(mask),
      callback: { _, type, event, _ in keyTap.handle(type: type, event: event) },
      userInfo: nil
    )
  }

  private func attach(_ tap: CFMachPort, mode: String) {
    let runLoopSource = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0)
    CFRunLoopAddSource(CFRunLoopGetMain(), runLoopSource, .commonModes)
    CGEvent.tapEnable(tap: tap, enable: true)
    port = tap
    source = runLoopSource
    self.mode = mode
    seenOrdinaryKey = false
    seenModifierKey = false
    log("info", "key tap: \(mode). \(accessSummary())")
    if !announced {
      announced = true
      emit(["type": "ready", "version": helperVersion, "elevated": false])
    }
  }

  private func remove() {
    if let port { CGEvent.tapEnable(tap: port, enable: false); CFMachPortInvalidate(port) }
    if let source { CFRunLoopRemoveSource(CFRunLoopGetMain(), source, .commonModes) }
    port = nil
    source = nil
  }

  private func handle(type: CGEventType, event: CGEvent) -> Unmanaged<CGEvent>? {
    if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
      if let port { CGEvent.tapEnable(tap: port, enable: true) }
      releaseKeysNoLongerDown()
      return Unmanaged.passUnretained(event)
    }
    let code = Int(event.getIntegerValueField(.keyboardEventKeycode))
    let vk = vkFor(macKey: code)
    let kind: String
    switch type {
    case .keyDown: kind = "down"
    case .keyUp: kind = "up"
    case .flagsChanged:
      if code == 57 { // Caps Lock reports each toggle, not press and release
        report("down", code: code, vk: vk, event: event)
        report("up", code: code, vk: vk, event: event)
        return Unmanaged.passUnretained(event)
      }
      guard let mask = modifierDeviceMask[code] else { return Unmanaged.passUnretained(event) } // Fn alone: not a hotkey
      kind = event.flags.rawValue & mask != 0 ? "down" : "up"
    default:
      return Unmanaged.passUnretained(event)
    }
    noteKind(ordinary: type != .flagsChanged, event: event)
    // Keys this helper pressed (its own Space included) always go through. A listening tap can't hide anything, so
    // then nothing is reported as kept (the app gets the key, and Updraft mustn't type it a second time).
    let own = event.getIntegerValueField(.eventSourceUserData) == ownEventMarker
    let canHide = mode == "can hide keys"
    if !own, canHide, type == .keyDown, spaceFirst(vk: vk, event: event), postSpaceThen(event) {
      report(kind, code: code, vk: vk, event: event, extra: ["swallowed": true, "spaceFirst": true])
      return nil
    }
    let swallowed = !own && canHide && shouldSwallow(kind: kind, vk: vk, event: event)
    report(kind, code: code, vk: vk, event: event, extra: swallowed ? ["swallowed": true] : [:])
    return swallowed ? nil : Unmanaged.passUnretained(event)
  }

  /// Hold Space to mute: another key went down while a kept Space could still be a tap, so it was a tap.
  private func spaceFirst(vk: Int, event: CGEvent) -> Bool {
    guard vk != spaceVk, let at = spaceDownAt else { return false }
    spaceDownAt = nil
    return Int(event.timestamp / 1_000_000) - at <= spaceTapMaxMs
  }

  /// Types the tap's space, then this key again, so fast typing keeps its order. False (the key goes through as it
  /// is) if the keys couldn't be made.
  private func postSpaceThen(_ event: CGEvent) -> Bool {
    guard let source = CGEventSource(stateID: .privateState),
          let spaceDown = CGEvent(keyboardEventSource: source, virtualKey: spaceKey, keyDown: true),
          let spaceUp = CGEvent(keyboardEventSource: source, virtualKey: spaceKey, keyDown: false),
          let again = event.copy()
    else { return false }
    for space in [spaceDown, spaceUp] {
      space.flags = []
      space.setIntegerValueField(.eventSourceUserData, value: ownEventMarker)
      space.post(tap: .cgSessionEventTap)
    }
    again.setIntegerValueField(.eventSourceUserData, value: ownEventMarker)
    again.post(tap: .cgSessionEventTap)
    return true
  }

  /// Logged once per tap, and only the kind of key, never which one. If modifiers show up and ordinary keys don't,
  /// macOS is withholding them (Input Monitoring, or Secure Input).
  private func noteKind(ordinary: Bool, event: CGEvent) {
    guard event.getIntegerValueField(.eventSourceUserData) != ownEventMarker else { return }
    if ordinary, !seenOrdinaryKey {
      seenOrdinaryKey = true
      log("info", "this key tap has received an ordinary key")
    } else if !ordinary, !seenModifierKey {
      seenModifierKey = true
      log("info", "this key tap has received a modifier key")
    }
  }

  private func shouldSwallow(kind: String, vk: Int, event: CGEvent) -> Bool {
    // A kept key's release is kept too, even if the list changed while it was down (the app never saw it go down).
    if kind == "up" {
      if vk == spaceVk { spaceDownAt = nil }
      return swallowing.remove(vk) != nil
    }
    if swallowing.contains(vk) { return true }
    guard swallow.contains(vk) else { return false }
    // Space is kept only with no modifier at all, so Shift+Space and the like still work.
    let flags = vk == spaceVk ? comboFlags.union(.maskShift) : comboFlags
    if !event.flags.intersection(flags).isEmpty { return false }
    swallowing.insert(vk)
    if vk == spaceVk { spaceDownAt = Int(event.timestamp / 1_000_000) }
    return true
  }

  private func report(_ kind: String, code: Int, vk: Int, event: CGEvent, extra: [String: Any] = [:]) {
    if kind == "down" { held.insert(code) } else { held.remove(code) }
    let own = event.getIntegerValueField(.eventSourceUserData) == ownEventMarker
    // State 1 is the hardware. Anything else was pressed by a program. A hidutil remap still counts as hardware.
    let injected = own || event.getIntegerValueField(.eventSourceStateID) != Int64(CGEventSourceStateID.hidSystemState.rawValue)
    var message: [String: Any] = [
      "type": "key", "event": kind, "vk": vk, "scan": code, "injected": injected,
      "time": Int(event.timestamp / 1_000_000),
    ]
    message.merge(extra) { _, new in new }
    emit(message)
  }

  /// macOS turned the tap off for a moment, so a release may have gone unseen. Without this the key stays "held".
  private func releaseKeysNoLongerDown() {
    for code in held where !CGEventSource.keyState(.hidSystemState, key: CGKeyCode(code)) {
      held.remove(code)
      swallowing.remove(vkFor(macKey: code))
      if vkFor(macKey: code) == spaceVk { spaceDownAt = nil }
      emit(["type": "key", "event": "up", "vk": vkFor(macKey: code), "scan": code, "injected": false, "time": 0])
    }
  }
}

let keyTap = KeyTap()

// MARK: Keeping an eye on permissions

func accessSummary() -> String {
  "Accessibility \(AXIsProcessTrusted() ? "on" : "off"), Input Monitoring \(CGPreflightListenEventAccess() ? "on" : "off"), Secure Input \(IsSecureEventInputEnabled() ? "on" : "off")"
}

/// Secure Input hides ordinary keys from every app. This names the app holding it, so a stuck one can be found.
func logSecureInputHolder() {
  DispatchQueue.global(qos: .utility).async {
    let ioreg = Process()
    ioreg.executableURL = URL(fileURLWithPath: "/usr/sbin/ioreg")
    ioreg.arguments = ["-l", "-w", "0", "-d", "1", "-c", "IORegistryEntry"]
    let pipe = Pipe()
    ioreg.standardOutput = pipe
    ioreg.standardError = FileHandle.nullDevice
    guard (try? ioreg.run()) != nil else { return }
    let text = String(decoding: pipe.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
    var holder = "unknown app"
    if let range = text.range(of: "kCGSSessionSecureInputPID\"=") {
      let digits = text[range.upperBound...].prefix { $0.isNumber }
      if let pid = pid_t(digits), let app = NSRunningApplication(processIdentifier: pid) { holder = app.localizedName ?? holder }
    }
    log("warn", "Secure Input is on, held by \(holder): macOS hides ordinary keys, like F5, from all apps until it ends")
  }
}

/// macOS applies a newly granted permission to new connections only, so the helper exits and Updraft starts it again.
func watchPermissions() {
  var accessibility = AXIsProcessTrusted()
  var listen = CGPreflightListenEventAccess()
  var secure = IsSecureEventInputEnabled()
  if !listen {
    log("warn", "Input Monitoring is off for Updraft: asking macOS for it")
    _ = CGRequestListenEventAccess()
  }
  if secure { logSecureInputHolder() }
  Timer.scheduledTimer(withTimeInterval: 2, repeats: true) { _ in
    let nowAccessibility = AXIsProcessTrusted()
    let nowListen = CGPreflightListenEventAccess()
    let nowSecure = IsSecureEventInputEnabled()
    if nowSecure != secure {
      secure = nowSecure
      if nowSecure { logSecureInputHolder() } else { log("info", "Secure Input ended") }
    }
    if nowAccessibility != accessibility || nowListen != listen {
      let granted = (nowAccessibility && !accessibility) || (nowListen && !listen)
      accessibility = nowAccessibility
      listen = nowListen
      log("info", "permissions changed. \(accessSummary())")
      if granted {
        outQueue.sync {}
        exit(0)
      }
    }
  }
}

// MARK: Pasting

let pasteQueue = DispatchQueue(label: "updraft.helper.paste")
/// The real clipboard. Automated tests name a private one, so they never touch what you copied.
let clipboardBoard: NSPasteboard = ProcessInfo.processInfo.environment["UPDRAFT_TEST_PASTEBOARD"].map { NSPasteboard(name: NSPasteboard.Name($0)) } ?? .general
let transientType = NSPasteboard.PasteboardType("org.nspasteboard.TransientType")
let autoGeneratedType = NSPasteboard.PasteboardType("org.nspasteboard.AutoGeneratedType")

func heldModifierNames() -> [String] {
  let flags = CGEventSource.flagsState(.hidSystemState).rawValue
  return modifierNames.filter { flags & $0.mask != 0 }.map(\.name)
}

/// Wait for you to let go of the hotkey. Whatever is still down gets reported, but it can't change the paste:
/// the Command+V below states its own modifiers, so a held key doesn't turn it into another shortcut.
func waitForModifierRelease() -> [String] {
  let deadline = Date().addingTimeInterval(modifierReleaseTimeout)
  while Date() < deadline {
    if heldModifierNames().isEmpty { return [] }
    Thread.sleep(forTimeInterval: 0.01)
  }
  return heldModifierNames()
}

typealias ClipboardSnapshot = [[(type: NSPasteboard.PasteboardType, data: Data)]]

func snapshotClipboard() -> ClipboardSnapshot {
  (clipboardBoard.pasteboardItems ?? []).map { item in
    item.types.compactMap { type in item.data(forType: type).map { (type: type, data: $0) } }
  }
}

/// Puts `text` on the clipboard, marked so clipboard managers skip it. Returns the clipboard's change number.
func writeText(_ text: String) -> Int {
  let board = clipboardBoard
  board.clearContents()
  let item = NSPasteboardItem()
  item.setString(text, forType: .string)
  item.setData(Data(), forType: transientType)
  item.setData(Data(), forType: autoGeneratedType)
  board.writeObjects([item])
  clipboardLastSeen = board.changeCount
  return board.changeCount
}

/// Puts the old contents back, unless something else used the clipboard meanwhile.
func restoreClipboard(_ snapshot: ClipboardSnapshot, expected: Int) -> Bool {
  let board = clipboardBoard
  guard board.changeCount == expected else { return false }
  board.clearContents()
  let items = snapshot.map { parts -> NSPasteboardItem in
    let item = NSPasteboardItem()
    for part in parts { item.setData(part.data, forType: part.type) }
    return item
  }
  if !items.isEmpty { board.writeObjects(items) }
  clipboardLastSeen = board.changeCount
  return true
}

let keyC: CGKeyCode = 8
let keyV: CGKeyCode = 9
let keyReturn: CGKeyCode = 36

func pressCommand(_ letter: CGKeyCode) -> Bool {
  guard let source = CGEventSource(stateID: .privateState) else { return false }
  source.userData = ownEventMarker
  let commandKey: CGKeyCode = 55
  let steps: [(key: CGKeyCode, down: Bool, flags: CGEventFlags)] = [
    (commandKey, true, .maskCommand), (letter, true, .maskCommand), (letter, false, .maskCommand), (commandKey, false, []),
  ]
  for step in steps {
    guard let event = CGEvent(keyboardEventSource: source, virtualKey: step.key, keyDown: step.down) else { return false }
    event.flags = step.flags
    event.post(tap: .cgSessionEventTap)
    Thread.sleep(forTimeInterval: 0.005)
  }
  return true
}

let needsAccessibility = "Accessibility permission is off; the text is on the clipboard"

func paste(id: String, text: String, restoreDelayMs: Int) {
  let target = foregroundJson()
  let forced = waitForModifierRelease()
  let snapshot = snapshotClipboard()
  let change = writeText(text)
  // macOS silently drops pressed keys without this permission, so say so and leave the text to paste by hand.
  guard AXIsProcessTrusted() else {
    emit(["type": "pasteResult", "id": id, "ok": false, "blocked": "permission", "error": needsAccessibility, "target": target])
    return
  }
  guard pressCommand(keyV) else {
    emit(["type": "pasteResult", "id": id, "ok": false, "error": "could not press Command+V", "target": target])
    return
  }
  Thread.sleep(forTimeInterval: Double(restoreDelayMs) / 1000)
  let restored = restoreClipboard(snapshot, expected: change)
  emit(["type": "pasteResult", "id": id, "ok": true, "target": target, "restored": restored, "forcedRelease": forced])
}

/// Presses Command+V, or Command+C for Transforms, in the app in front.
func sendKeys(id: String, letter: CGKeyCode) {
  let target = foregroundJson()
  _ = waitForModifierRelease()
  guard AXIsProcessTrusted() else {
    emit(["type": "pasteResult", "id": id, "ok": false, "blocked": "permission", "error": needsAccessibility, "target": target])
    return
  }
  let ok = pressCommand(letter)
  var reply: [String: Any] = ["type": "pasteResult", "id": id, "ok": ok, "target": target, "restored": false]
  if !ok { reply["error"] = "could not press the keys" }
  emit(reply)
}

/// Hold Space to mute: one Space press (a tap of a Space the tap kept from the app). Flags stated, so it's a plain space.
func tapSpace() {
  guard let source = CGEventSource(stateID: .privateState) else { return }
  source.userData = ownEventMarker
  for down in [true, false] {
    guard let event = CGEvent(keyboardEventSource: source, virtualKey: spaceKey, keyDown: down) else { return }
    event.flags = []
    event.post(tap: .cgSessionEventTap)
  }
}

/// Say "send it": Return in the app in front. It runs on pasteQueue after the paste, whose reply already waited out
/// the restore delay, so the app has taken the text in and no extra wait is needed. Nothing is pressed if `pid` (when
/// given) is no longer the app in front. The flags are stated, so a key still held can't turn it into a shortcut.
func sendEnter(id: String, pid: Int?) {
  _ = waitForModifierRelease()
  let target = foregroundJson()
  let frontPid = (target as? [String: Any])?["pid"] as? Int
  if let pid, frontPid != pid {
    emit(["type": "pasteResult", "id": id, "ok": false, "error": "the app in front changed", "target": target])
    return
  }
  guard AXIsProcessTrusted() else {
    emit(["type": "pasteResult", "id": id, "ok": false, "blocked": "permission", "error": "Accessibility permission is off", "target": target])
    return
  }
  var ok = false
  if let source = CGEventSource(stateID: .privateState) {
    source.userData = ownEventMarker
    ok = true
    for down in [true, false] {
      guard let event = CGEvent(keyboardEventSource: source, virtualKey: keyReturn, keyDown: down) else { ok = false; break }
      event.flags = []
      event.post(tap: .cgSessionEventTap)
      Thread.sleep(forTimeInterval: 0.005)
    }
  }
  var reply: [String: Any] = ["type": "pasteResult", "id": id, "ok": ok, "target": target, "restored": false]
  if !ok { reply["error"] = "could not press Return" }
  emit(reply)
}

func setFiles(id: String, paths: [String]) {
  let board = clipboardBoard
  board.clearContents()
  let ok = board.writeObjects(paths.map { URL(fileURLWithPath: $0) as NSURL })
  emit(["type": "filesSet", "id": id, "ok": ok, "error": ok ? NSNull() : "could not write files" as Any])
}

// MARK: Clipboard changes

/// Only touched on pasteQueue. Updraft's own clipboard writes move it along, so they're never reported as copies.
var clipboardLastSeen = 0
var clipboardTimer: DispatchSourceTimer?

/// Markers apps use to ask clipboard managers not to keep something (nspasteboard.org; 1Password has its own too).
let privateTypes: Set<String> = [
  "org.nspasteboard.ConcealedType", "org.nspasteboard.TransientType", "org.nspasteboard.AutoGeneratedType",
  "com.agilebits.onepassword",
]

func startClipboardWatch() {
  pasteQueue.async {
    guard clipboardTimer == nil else { return }
    clipboardLastSeen = clipboardBoard.changeCount
    let timer = DispatchSource.makeTimerSource(queue: pasteQueue)
    timer.schedule(deadline: .now() + 0.5, repeating: .milliseconds(500), leeway: .milliseconds(100))
    timer.setEventHandler(handler: checkClipboard)
    timer.resume()
    clipboardTimer = timer
  }
}

func checkClipboard() {
  let board = clipboardBoard
  let change = board.changeCount
  guard change != clipboardLastSeen else { return }
  clipboardLastSeen = change
  let types = board.types ?? []
  guard !types.isEmpty else { return }
  let urls = board.readObjects(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true]) as? [URL] ?? []
  emit([
    "type": "clipboard", "sequence": change, "own": false,
    "private": types.contains { privateTypes.contains($0.rawValue) },
    "text": types.contains(.string),
    "image": types.contains(.png) || types.contains(.tiff),
    "files": urls.map(\.path),
    "source": foregroundJson(),
  ])
}

// MARK: Going back to the previous app

/// macOS doesn't bring the previous app forward when a window hides, so the helper remembers it for Paste again.
var previousAppPid: pid_t?

func trackPreviousApp() {
  let center = NSWorkspace.shared.notificationCenter
  center.addObserver(forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: .main) { note in
    guard let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication else { return }
    if app.processIdentifier != getppid() { previousAppPid = app.processIdentifier }
  }
  if let front = NSWorkspace.shared.frontmostApplication, front.processIdentifier != getppid() {
    previousAppPid = front.processIdentifier
  }
}

// MARK: Commands

func handleCommand(_ line: String) {
  guard let data = line.data(using: .utf8),
        let message = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
        let type = message["type"] as? String
  else {
    log("warn", "unreadable command")
    return
  }
  let id = message["id"] as? String ?? ""
  switch type {
  case "ping":
    emit(["type": "pong", "id": id])
  case "paste":
    let text = message["text"] as? String ?? ""
    let delay = message["restoreDelayMs"] as? Int ?? 250
    pasteQueue.async { paste(id: id, text: text, restoreDelayMs: delay) }
  case "sendPaste":
    pasteQueue.async { sendKeys(id: id, letter: keyV) }
  case "sendCopy":
    pasteQueue.async { sendKeys(id: id, letter: keyC) }
  case "sendEnter":
    let pid = message["hwnd"] as? Int // on a Mac the "window" is the app's process id (see foregroundJson)
    pasteQueue.async { sendEnter(id: id, pid: pid) }
  case "watchClipboard":
    startClipboardWatch()
  case "activatePrevious":
    DispatchQueue.main.async {
      let app = previousAppPid.flatMap { NSRunningApplication(processIdentifier: $0) }
      emit(["type": "focused", "id": id, "ok": app?.activate(options: [.activateIgnoringOtherApps]) ?? false])
    }
  case "getForeground":
    DispatchQueue.main.async { emit(["type": "foreground", "id": id, "target": foregroundJson()]) }
  case "focus":
    let pid = pid_t(message["hwnd"] as? Int ?? 0)
    DispatchQueue.main.async {
      let ok = NSRunningApplication(processIdentifier: pid)?.activate(options: [.activateIgnoringOtherApps]) ?? false
      emit(["type": "focused", "id": id, "ok": ok])
    }
  case "setFiles":
    let paths = message["paths"] as? [String] ?? []
    pasteQueue.async { setFiles(id: id, paths: paths) }
  case "swallowKeys":
    let vks = message["vks"] as? [Int] ?? []
    DispatchQueue.main.async { keyTap.setSwallow(vks) }
  case "tapSpace":
    pasteQueue.async { tapSpace() }
  case "mediaPause":
    mediaQueue.async { mediaPause(id: id) }
  case "mediaStop":
    mediaStop(id)
  case "mediaResume":
    let ids = message["ids"] as? [String] ?? []
    for stopped in ids { mediaStop(stopped) }
    mediaQueue.async { mediaResume(ids: ids) }
  case "headMotion":
    // AirPods gestures (HeadGestures.swift), only when the app's setting is on.
    setHeadMotion(message["on"] as? Bool ?? false)
  case "maskWinKey":
    break // Windows' Start menu problem; the Command key has no equivalent
  case "shutdown":
    outQueue.sync {}
    exit(0)
  default:
    log("warn", "unknown command \(type)")
  }
}

// MARK: Start

if CommandLine.arguments.contains("--print-keymap") {
  // For the automated test that checks this table against the app's key names.
  let pairs = macKeyToVk.map { ["mac": $0.key, "vk": $0.value] }
  let data = try! JSONSerialization.data(withJSONObject: pairs, options: [.sortedKeys])
  FileHandle.standardOutput.write(data)
  exit(0)
}

if CommandLine.arguments.contains("--mic-users") { runMicUsers() }
if CommandLine.arguments.contains("--system-audio") { runSystemAudio(testTone: CommandLine.arguments.contains("--test-tone")) }

if let flag = CommandLine.arguments.firstIndex(of: "--keychain"), flag + 1 < CommandLine.arguments.count {
  runKeychainCommand(CommandLine.arguments[flag + 1])
}

signal(SIGPIPE, SIG_IGN)

Thread.detachNewThread {
  while let line = readLine(strippingNewline: true) {
    let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
    if !trimmed.isEmpty { handleCommand(trimmed) }
  }
  outQueue.sync {}
  exit(0) // stdin closed: the app is gone
}

// No Dock icon or menu. The run loop is still needed: it delivers keys and keeps "the app in front" up to date.
let application = NSApplication.shared
application.setActivationPolicy(.prohibited)
trackPreviousApp()
keyTap.start()
watchPermissions()
application.run()
