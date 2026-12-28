// "Pause music and videos while I dictate" (setting pauseMediaWhileDictating, off by default), macOS side.
// The same three messages as helper/src/media.rs on Windows:
// - mediaPause {id}: pause Music and Spotify if they are running and playing; remember which ones under id.
// - mediaStop {id}: key up, so no more pausing for id (marked at once, on the stdin thread).
// - mediaResume {ids}: play again only the players paused for those ids, and only if they're still paused.
//
// Limits: macOS has no public way to pause any app, so this only knows Music and Spotify, through AppleScript.
// A player that isn't running is never started. The first time, macOS asks whether Updraft may control each player;
// until you allow it, nothing is paused. Browsers, podcasts apps and videos keep playing.
//
// AppleScript runs through /usr/bin/osascript on its own queue: it can take a moment (or wait on that permission
// question), and it must never hold up the main thread, which runs the key tap.

import AppKit
import Foundation

let mediaQueue = DispatchQueue(label: "updraft.helper.media")
let mediaPlayers = ["com.apple.Music", "com.spotify.client"]
private let mediaLock = NSLock()
/// Ids whose key is up (or that are done): never pause for them again. Guarded by mediaLock.
private var mediaStoppedIds = Set<String>()
/// What was paused for each id. Only touched on mediaQueue.
private var mediaPausedFor: [String: [String]] = [:]

func mediaStop(_ id: String) {
  mediaLock.lock()
  mediaStoppedIds.insert(id)
  mediaLock.unlock()
}

private func mediaIsStopped(_ id: String) -> Bool {
  mediaLock.lock()
  defer { mediaLock.unlock() }
  return mediaStoppedIds.contains(id)
}

private func playerRunning(_ bundleId: String) -> Bool {
  !NSRunningApplication.runningApplications(withBundleIdentifier: bundleId).isEmpty
}

/// Runs a short AppleScript and returns what it printed, or nil if it failed (not allowed, the app quit...).
private func runAppleScript(_ source: String) -> String? {
  let process = Process()
  process.executableURL = URL(fileURLWithPath: "/usr/bin/osascript")
  process.arguments = ["-e", source]
  let out = Pipe()
  process.standardOutput = out
  process.standardError = FileHandle.nullDevice
  do {
    try process.run()
  } catch {
    return nil
  }
  let data = out.fileHandleForReading.readDataToEndOfFile()
  process.waitUntilExit()
  guard process.terminationStatus == 0 else { return nil }
  return String(data: data, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines)
}

private func playerScript(_ bundleId: String, when state: String, then command: String) -> String {
  "tell application id \"\(bundleId)\"\nif player state is \(state) then\n\(command)\nreturn \"done\"\nend if\nend tell"
}

func mediaPause(id: String) {
  var mine: [String] = []
  for bundleId in mediaPlayers {
    // Checked before each player: a slow script must never pause after the key is up.
    if mediaIsStopped(id) { break }
    guard playerRunning(bundleId) else { continue }
    if runAppleScript(playerScript(bundleId, when: "playing", then: "pause")) == "done" { mine.append(bundleId) }
  }
  if !mine.isEmpty { mediaPausedFor[id] = mine }
  emit(["type": "mediaPaused", "id": id, "count": mine.count])
}

func mediaResume(ids: [String]) {
  var count = 0
  for id in ids {
    for bundleId in mediaPausedFor.removeValue(forKey: id) ?? [] where playerRunning(bundleId) {
      if runAppleScript(playerScript(bundleId, when: "paused", then: "play")) == "done" { count += 1 }
    }
    mediaLock.lock()
    mediaStoppedIds.remove(id)
    mediaLock.unlock()
  }
  emit(["type": "mediaResumed", "ids": ids, "count": count])
}
