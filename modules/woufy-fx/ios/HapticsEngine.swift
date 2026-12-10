import CoreHaptics
import Foundation
import UIKit

/// Core Haptics: настоящие вибрации Taptic Engine (удары, «толчки» и непрерывный гул баса), а не только лёгкие щелчки.
final class HapticsEngine: @unchecked Sendable {
  private let lock = NSLock()
  private var engine: CHHapticEngine?
  private var channels: [Int: CHHapticAdvancedPatternPlayer] = [:]
  private var started = false
  private var desiredRunning = false
  private var isAppActive = true
  private var lastRestartAttempt: TimeInterval = 0
  private var bgObserver: NSObjectProtocol?
  private var fgObserver: NSObjectProtocol?

  init() {
    bgObserver = NotificationCenter.default.addObserver(
      forName: UIApplication.didEnterBackgroundNotification,
      object: nil,
      queue: .main
    ) { [weak self] _ in
      guard let self = self else { return }
      self.lock.lock()
      self.isAppActive = false
      for (_, r) in self.channels { try? r.stop(atTime: CHHapticTimeImmediate) }
      self.channels.removeAll()
      self.started = false
      let eng = self.engine
      self.lock.unlock()
      eng?.stop(completionHandler: nil)
    }
    fgObserver = NotificationCenter.default.addObserver(
      forName: UIApplication.willEnterForegroundNotification,
      object: nil,
      queue: .main
    ) { [weak self] _ in
      guard let self = self else { return }
      self.lock.lock()
      self.isAppActive = true
      self.lastRestartAttempt = 0
      self.lock.unlock()
    }
  }

  deinit {
    if let o = bgObserver { NotificationCenter.default.removeObserver(o) }
    if let o = fgObserver { NotificationCenter.default.removeObserver(o) }
  }

  static var supported: Bool {
    return CHHapticEngine.capabilitiesForHardware().supportsHaptics
  }

  private func createAndStartEngineLocked() -> CHHapticEngine? {
    do {
      let e = try CHHapticEngine()
      e.playsHapticsOnly = true
      e.isAutoShutdownEnabled = false
      e.stoppedHandler = { [weak self] _ in
        guard let self = self else { return }
        self.lock.lock()
        self.started = false
        self.channels.removeAll()
        self.lock.unlock()
      }
      e.resetHandler = { [weak self] in
        guard let self = self else { return }
        self.lock.lock()
        self.channels.removeAll()
        self.started = false
        let shouldRestart = self.desiredRunning && self.isAppActive
        let eng = self.engine
        self.lock.unlock()
        if shouldRestart, let eng = eng {
          do {
            try eng.start()
            self.lock.lock()
            if self.engine === eng && self.desiredRunning && self.isAppActive {
              self.started = true
            }
            self.lock.unlock()
          } catch {
            // восстановится при следующем вызове
          }
        }
      }
      try e.start()
      engine = e
      started = true
      return e
    } catch {
      NSLog("[WoufyFX] haptics start failed: \(error)")
      return nil
    }
  }

  /// Возвращает работающий CHHapticEngine, автоматически восстанавливая его после фона/прерывания.
  private func ensureEngineLocked() -> CHHapticEngine? {
    guard desiredRunning, isAppActive, HapticsEngine.supported else { return nil }
    if started, let e = engine { return e }
    let now = ProcessInfo.processInfo.systemUptime
    if now - lastRestartAttempt < 0.5 { return nil }
    lastRestartAttempt = now
    if let e = engine {
      do {
        try e.start()
        started = true
        return e
      } catch {
        engine = nil
        // Не пытаемся сразу же создавать второй движок на том же тике — подождём 0.5с
        return nil
      }
    }
    return createAndStartEngineLocked()
  }

  func start() {
    guard HapticsEngine.supported else { return }
    lock.lock()
    desiredRunning = true
    guard isAppActive else {
      lock.unlock()
      return
    }
    if started && engine != nil {
      lock.unlock()
      return
    }
    lastRestartAttempt = ProcessInfo.processInfo.systemUptime
    _ = createAndStartEngineLocked()
    lock.unlock()
  }

  func stop() {
    lock.lock()
    desiredRunning = false
    for (_, r) in channels {
      try? r.stop(atTime: CHHapticTimeImmediate)
    }
    channels.removeAll()
    let eng = engine
    engine = nil
    started = false
    lock.unlock()
    eng?.stop(completionHandler: nil)
  }

  /// Короткий удар. intensity/sharpness: 0…1 (низкая резкость — глубокий «бум», высокая — сухой «щелчок»)
  func transient(intensity: Float, sharpness: Float) {
    lock.lock()
    guard let e = ensureEngineLocked() else {
      lock.unlock()
      return
    }
    lock.unlock()
    let ev = CHHapticEvent(
      eventType: .hapticTransient,
      parameters: [
        CHHapticEventParameter(parameterID: .hapticIntensity, value: max(0, min(1, intensity))),
        CHHapticEventParameter(parameterID: .hapticSharpness, value: max(0, min(1, sharpness))),
      ],
      relativeTime: 0
    )
    play(events: [ev], on: e)
  }

  /// Сильный «толчок»: удар + короткая плотная вибрация (для самых мощных ударов бочки / дропов)
  func thump(intensity: Float) {
    lock.lock()
    guard let e = ensureEngineLocked() else {
      lock.unlock()
      return
    }
    lock.unlock()
    let i = max(0, min(1, intensity))
    let hit = CHHapticEvent(
      eventType: .hapticTransient,
      parameters: [
        CHHapticEventParameter(parameterID: .hapticIntensity, value: i),
        CHHapticEventParameter(parameterID: .hapticSharpness, value: 0.35),
      ],
      relativeTime: 0
    )
    let body = CHHapticEvent(
      eventType: .hapticContinuous,
      parameters: [
        CHHapticEventParameter(parameterID: .hapticIntensity, value: i * 0.9),
        CHHapticEventParameter(parameterID: .hapticSharpness, value: 0.12),
      ],
      relativeTime: 0.01,
      duration: 0.11
    )
    play(events: [hit, body], on: e)
  }

  private func play(events: [CHHapticEvent], on e: CHHapticEngine) {
    do {
      let pattern = try CHHapticPattern(events: events, parameters: [])
      let p = try e.makePlayer(with: pattern)
      try p.start(atTime: CHHapticTimeImmediate)
    } catch {
      // Движок мог остановиться (фон/звонок) — помечаем started = false, чтобы ensureEngineLocked корректно восстановил его
      lock.lock()
      if engine === e { started = false }
      lock.unlock()
    }
  }

  /// Непрерывные каналы вибрации (как два мотора у DualSense): 0 — глубокий гул баса, 1 — тонкая «текстура» верхов.
  /// level 0…1 (0 — выключено), sharpness 0…1. Уровень меняется «на лету» без перезапуска.
  func setChannel(_ channel: Int, level: Float, sharpness: Float) {
    let l = max(0, min(1, level))
    if l < 0.03 {
      stopChannel(channel)
      return
    }
    lock.lock()
    guard let e = ensureEngineLocked() else {
      lock.unlock()
      return
    }
    do {
      if channels[channel] == nil {
        let ev = CHHapticEvent(
          eventType: .hapticContinuous,
          parameters: [
            CHHapticEventParameter(parameterID: .hapticIntensity, value: 1.0),
            CHHapticEventParameter(parameterID: .hapticSharpness, value: channel == 0 ? 0.15 : 0.8),
          ],
          relativeTime: 0,
          duration: 1.0
        )
        let pattern = try CHHapticPattern(events: [ev], parameters: [])
        let p = try e.makeAdvancedPlayer(with: pattern)
        p.loopEnabled = true
        try p.start(atTime: CHHapticTimeImmediate)
        channels[channel] = p
      }
      try channels[channel]?.sendParameters(
        [
          CHHapticDynamicParameter(parameterID: .hapticIntensityControl, value: l, relativeTime: 0),
          CHHapticDynamicParameter(parameterID: .hapticSharpnessControl, value: max(0, min(1, sharpness)), relativeTime: 0),
        ],
        atTime: CHHapticTimeImmediate
      )
    } catch {
      channels[channel] = nil
    }
    lock.unlock()
  }

  func stopChannel(_ channel: Int) {
    lock.lock()
    if let r = channels[channel] {
      try? r.stop(atTime: CHHapticTimeImmediate)
    }
    channels[channel] = nil
    lock.unlock()
  }
}
