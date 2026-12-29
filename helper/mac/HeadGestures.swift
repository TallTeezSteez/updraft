// AirPods head gestures (Mac only, off by default: Settings › Speaking › AirPods gestures). Idea from
// github.com/joeblau/subvox (MIT); this is Updraft's own small version, no code copied.
//
// Reads the AirPods' head motion (CMHeadphoneMotionManager, macOS 14+) only while the app has asked for it
// ("headMotion" on), and sends three gestures to the app:
//   "jaw":   small, quick shakes with the head held still for a moment (your jaw moving as you start to talk)
//   "nod":   the head dips down and comes back up
//   "shake": the head turns left and right (or right and left) a few times
// The app decides what each one does (start hands-free dictation, paste, scrap). Nothing is recorded or kept here.
import CoreMotion
import Foundation

@available(macOS 14.0, *)
final class HeadGestures: NSObject, CMHeadphoneMotionManagerDelegate {
  private let manager = CMHeadphoneMotionManager()
  private let queue: OperationQueue = {
    let q = OperationQueue()
    q.name = "updraft.head"
    q.maxConcurrentOperationCount = 1
    q.qualityOfService = .utility
    return q
  }()
  private var running = false

  // Nod: pitch rate (x) down past -nodRate, then up past +nodRate within nodWindow seconds.
  private let nodRate = 1.6
  private let nodWindow = 0.7
  private var nodDownAt: TimeInterval? = nil
  // Shake: yaw rate (z) changes sign past ±shakeRate at least 3 times within shakeWindow seconds.
  private let shakeRate = 2.0
  private let shakeWindow = 1.2
  private var shakeFlips: [(t: TimeInterval, sign: Int)] = []
  // Jaw: the head is still (all rotation under stillRate) but the acceleration jitters (spread over jawJitter g)
  // for at least jawHold seconds.
  private let stillRate = 0.35
  private let jawJitter = 0.012
  private let jawHold = 0.35
  private var jawSince: TimeInterval? = nil
  private var accel: [Double] = []
  // One gesture at a time: after any gesture, nothing more for `quiet` seconds.
  private let quiet = 1.0
  private var lastGestureAt: TimeInterval = 0

  func setOn(_ on: Bool) {
    if on == running { return }
    running = on
    if !on {
      manager.stopDeviceMotionUpdates()
      emit(["type": "headStatus", "status": "off"])
      return
    }
    manager.delegate = self
    switch CMHeadphoneMotionManager.authorizationStatus() {
    case .denied, .restricted:
      running = false
      emit(["type": "headStatus", "status": "denied"])
      return
    default:
      break
    }
    if !manager.isDeviceMotionAvailable {
      running = false
      emit(["type": "headStatus", "status": "unavailable"])
      return
    }
    manager.startDeviceMotionUpdates(to: queue) { [weak self] motion, error in
      guard let self else { return }
      if let error {
        log("warn", "head motion: \(error.localizedDescription)")
        return
      }
      if let motion { self.feed(motion) }
    }
    emit(["type": "headStatus", "status": "listening"])
  }

  func headphoneMotionManagerDidConnect(_ manager: CMHeadphoneMotionManager) {
    emit(["type": "headStatus", "status": "connected"])
  }

  func headphoneMotionManagerDidDisconnect(_ manager: CMHeadphoneMotionManager) {
    emit(["type": "headStatus", "status": "disconnected"])
  }

  private func fire(_ gesture: String, at t: TimeInterval) {
    if t - lastGestureAt < quiet { return }
    lastGestureAt = t
    nodDownAt = nil
    shakeFlips.removeAll()
    jawSince = nil
    accel.removeAll()
    emit(["type": "headGesture", "gesture": gesture])
  }

  private func feed(_ m: CMDeviceMotion) {
    let t = m.timestamp
    let r = m.rotationRate
    // Nod.
    if r.x < -nodRate { nodDownAt = t }
    if let down = nodDownAt {
      if t - down > nodWindow { nodDownAt = nil }
      else if r.x > nodRate { fire("nod", at: t); return }
    }
    // Shake.
    if abs(r.z) > shakeRate {
      let sign = r.z > 0 ? 1 : -1
      if shakeFlips.last?.sign != sign { shakeFlips.append((t: t, sign: sign)) }
      shakeFlips.removeAll { t - $0.t > shakeWindow }
      if shakeFlips.count >= 3 { fire("shake", at: t); return }
    }
    // Jaw.
    let a = m.userAcceleration
    accel.append((a.x * a.x + a.y * a.y + a.z * a.z).squareRoot())
    if accel.count > 15 { accel.removeFirst(accel.count - 15) }
    let still = abs(r.x) < stillRate && abs(r.y) < stillRate && abs(r.z) < stillRate
    let spread = (accel.max() ?? 0) - (accel.min() ?? 0)
    if still && accel.count >= 10 && spread > jawJitter {
      if jawSince == nil { jawSince = t }
      if let since = jawSince, t - since >= jawHold { fire("jaw", at: t) }
    } else {
      jawSince = nil
    }
  }
}

/// The app's "headMotion" command. On a Mac older than macOS 14 it says "unavailable".
func setHeadMotion(_ on: Bool) {
  if #available(macOS 14.0, *) {
    DispatchQueue.main.async {
      if headGestures == nil { headGestures = HeadGestures() }
      (headGestures as? HeadGestures)?.setOn(on)
    }
  } else if on {
    emit(["type": "headStatus", "status": "unavailable"])
  }
}

/// Kept as Any so this file builds for the macOS 13 target; it only ever holds a HeadGestures.
var headGestures: Any? = nil
