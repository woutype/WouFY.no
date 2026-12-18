import AVFoundation
import Darwin
import Foundation
import QuartzCore

/// Один «плеер с эффектами» на AVAudioEngine.
///
/// Цепочка:
///   playerNode → sourceMix → timePitch → djEQ → [mashupUnit] → panMix ──┬── (Dry: чистый сигнал) ──────────────────────────┐
///                                                                       └── (Wet: wetEQ [HP 210Hz + LP 6.2kHz] → reverb) ──┴→ mainMixer
///
///  • sourceMix — фиксирует формат остальной цепочки (44.1/48 кГц стерео), поэтому смена частоты/каналов файла переподключает
///    только playerNode → sourceMix без остановки AVAudioEngine и без пересоздания timePitch/reverb/mashupUnit;
///  • timePitch — темп и высота тона (Slowed / Speed Up / подгон BPM при склейке) без рваного звука;
///  • panMix — 8D: звук плавно «перетекает» из уха в ухо (панорама), работает и на колонках;
///  • wetEQ + reverb — чистый концертный зал (параллельный посыл без грязи в басах и металлического шипения в верхах).
final class FXPlayer: @unchecked Sendable {
  let id: String

  /// Вызывается, когда трек доиграл до конца (в главной очереди)
  var onEnded: (@Sendable () -> Void)?
  /// Блок моно-семплов (для визуализатора и тактильного отклика)
  private var onSamplesHandler: (@Sendable ([Double]) -> Void)?

  private struct StateSnapshot {
    var anchorPos: Double = 0
    var anchorWall: CFTimeInterval = 0
    var schedStartPos: Double = 0
    var fileRate: Double = 44100
    var effectiveRate: Double = 1.0
    var duration: Double = 0
    var wantsPlay: Bool = false
    var isLoaded: Bool = false
    var isDestroyed: Bool = false
    var loadToken: UInt64 = 0
  }

  private let stateLock = NSLock()
  private var snap = StateSnapshot()

  private let tapLock = NSLock()
  private var sampleBuffer = [Double](repeating: 0, count: 1024)

  private let engine = AVAudioEngine()
  private let node = AVAudioPlayerNode()
  private let sourceMix = AVAudioMixerNode()
  private let timePitch = AVAudioUnitTimePitch()
  private let djEQ = AVAudioUnitEQ(numberOfBands: 3)
  private var mashupUnit: AVAudioUnit?
  private var pendingVocalIsolate: Float = 0
  private var pendingBeatIsolate: Float = 0
  private let panMix = AVAudioMixerNode()
  private let dryMix = AVAudioMixerNode()
  private let wetEQ = AVAudioUnitEQ(numberOfBands: 2)
  private let reverb = AVAudioUnitReverb()
  private let wetMix = AVAudioMixerNode()

  private var file: AVAudioFile?
  private var duration: Double = 0
  private var fileRate: Double = 44100
  private var graphFormat: AVAudioFormat?
  private var connectedFormat: AVAudioFormat?
  private var lastMashupAttached = false
  private var generation = 0

  // позиция: интегрируем «якорь + время × скорость»
  private var anchorPos: Double = 0
  private var anchorWall: CFTimeInterval = 0
  private var rate: Double = 1.0
  private var wantsPlay = false
  private var isDestroyed = false
  private var tapInstalled = false
  /// позиция файла (сек), с которой начался текущий scheduleSegment — от неё отсчитывается точное «отрендеренное» время
  private var schedStartPos: Double = 0
  /// после паузы/простоя очередь воспроизведения пересобирается с запомненной позиции (не полагаемся на семантику node.pause)
  private var needsReschedule = false
  private var engineIdlePaused = false
  private var idleWork: DispatchWorkItem?

  private var spatialOn = false
  private var spatialTimer: DispatchSourceTimer?
  private var angle: Double = 0
  private var lastSpatialWall: CFTimeInterval = 0

  private var configObserver: NSObjectProtocol?

  init(id: String) {
    self.id = id
    setupGraph()
    configObserver = NotificationCenter.default.addObserver(
      forName: .AVAudioEngineConfigurationChange,
      object: engine,
      queue: .main
    ) { [weak self] _ in
      self?.handleConfigChange()
    }
  }

  deinit {
    if let o = configObserver { NotificationCenter.default.removeObserver(o) }
    spatialTimer?.cancel()
    idleWork?.cancel()
  }

  func setOnSamples(_ handler: (@Sendable ([Double]) -> Void)?) {
    tapLock.lock()
    onSamplesHandler = handler
    tapLock.unlock()
  }

  func beginLoad() -> UInt64 {
    stateLock.lock()
    snap.loadToken &+= 1
    let token = snap.loadToken
    stateLock.unlock()
    return token
  }

  func invalidatePendingLoad() {
    stateLock.lock()
    snap.loadToken &+= 1
    stateLock.unlock()
  }

  func isLoadCurrent(_ token: UInt64) -> Bool {
    stateLock.lock()
    let ok = !snap.isDestroyed && snap.loadToken == token
    stateLock.unlock()
    return ok
  }

  private func syncSnapshot() {
    let effRate = timePitch.bypass ? 1.0 : rate
    stateLock.lock()
    snap.anchorPos = anchorPos
    snap.anchorWall = anchorWall
    snap.schedStartPos = schedStartPos
    snap.fileRate = fileRate
    snap.effectiveRate = effRate
    snap.duration = duration
    snap.wantsPlay = wantsPlay
    snap.isLoaded = file != nil
    snap.isDestroyed = isDestroyed
    stateLock.unlock()
  }

  func handleMediaServicesReset() {
    onMain {
      self.cancelIdlePause()
      self.wantsPlay = false
      self.needsReschedule = true
      self.engineIdlePaused = true
      self.tapInstalled = false
      self.stopSpatialTimer()
      self.syncSnapshot()
    }
  }

  // MARK: - Граф

  private func setupGraph() {
    engine.attach(node)
    engine.attach(sourceMix)
    engine.attach(timePitch)
    engine.attach(djEQ)
    engine.attach(panMix)
    engine.attach(dryMix)
    engine.attach(wetEQ)
    engine.attach(reverb)
    engine.attach(wetMix)

    sourceMix.outputVolume = 1.0

    // 3-полосный клубный DJ-эквалайзер для мэшап-склейки (по умолчанию в bypass — 0% нагрузки)
    let lowBand = djEQ.bands[0]
    lowBand.filterType = .lowShelf
    lowBand.frequency = 220
    lowBand.gain = 0
    lowBand.bypass = false

    let midBand = djEQ.bands[1]
    midBand.filterType = .parametric
    midBand.frequency = 1250
    midBand.bandwidth = 1.8
    midBand.gain = 0
    midBand.bypass = false

    let highBand = djEQ.bands[2]
    highBand.filterType = .highShelf
    highBand.frequency = 4800
    highBand.gain = 0
    highBand.bypass = false
    djEQ.bypass = true

    let sr = engine.outputNode.outputFormat(forBus: 0).sampleRate
    let rateForGraph = sr > 0 ? sr : 44100
    guard let stereoFmt = AVAudioFormat(standardFormatWithSampleRate: rateForGraph, channels: 2) else { return }
    graphFormat = stereoFmt

    // Фиксированная стерео-цепочка подключается ОДИН РАЗ (sourceMix сам ресемплит и апмиксит входной формат файла)
    engine.connect(sourceMix, to: timePitch, format: stereoFmt)
    engine.connect(timePitch, to: djEQ, format: stereoFmt)
    engine.connect(djEQ, to: panMix, format: stereoFmt)
    lastMashupAttached = false

    // Параллельный посыл: чистый сигнал идёт через dryMix, а в зал (reverb) уходит отфильтрованная копия
    let dryPoint = AVAudioConnectionPoint(node: dryMix, bus: 0)
    let wetPoint = AVAudioConnectionPoint(node: wetEQ, bus: 0)
    engine.connect(panMix, to: [dryPoint, wetPoint], fromBus: 0, format: stereoFmt)
    engine.connect(dryMix, to: engine.mainMixerNode, format: stereoFmt)

    engine.connect(wetEQ, to: reverb, format: stereoFmt)
    engine.connect(reverb, to: wetMix, format: stereoFmt)
    engine.connect(wetMix, to: engine.mainMixerNode, format: stereoFmt)

    // Фильтруем посыл на реверберацию: убираем гулкий суб-бас (<210 Гц) и резкий шум/сибилянты (>6.2 кГц)
    let hp = wetEQ.bands[0]
    hp.filterType = .highPass
    hp.frequency = 210
    hp.bandwidth = 0.7
    hp.bypass = false

    let lp = wetEQ.bands[1]
    lp.filterType = .lowPass
    lp.frequency = 6200
    lp.bandwidth = 0.7
    lp.bypass = false

    // .largeHall2 — чистый объёмный концертный зал с тёплым хвостом без металлического звона
    reverb.loadFactoryPreset(.largeHall2)
    reverb.wetDryMix = 100
    reverb.bypass = true // при 0% реверберации узел полностью отключён

    dryMix.outputVolume = 1.0
    wetMix.outputVolume = 0.0
    wetEQ.bypass = true

    panMix.pan = 0
    panMix.outputVolume = 1
    timePitch.rate = 1
    timePitch.pitch = 0

    // Регистрируем и подключаем Mid/Side изолятор голоса/бита (создаётся за ~2 мс, готов до любого мэшапа)
    MashupStemAU.ensureRegistered()
    AVAudioUnit.instantiate(with: MashupStemAU.componentDescription, options: []) { [weak self] unit, err in
      guard let self = self, let unit = unit, err == nil else { return }
      DispatchQueue.main.async {
        guard !self.isDestroyed else { return }
        self.mashupUnit = unit
        self.engine.attach(unit)
        if let au = unit.auAudioUnit as? MashupStemAU {
          au.setMashupMode(vocalIsolate: self.pendingVocalIsolate, beatIsolate: self.pendingBeatIsolate)
        }
        // Врезаем mashupUnit в фиксированный стерео-граф, если плеер не играет сейчас (один раз за жизнь плеера)
        if !self.wantsPlay {
          if self.engine.isRunning {
            self.engine.stop()
            self.engineIdlePaused = true
          }
          self.connectDownstream(withMashup: true)
          if self.file != nil {
            self.needsReschedule = true
          }
        }
      }
    }
  }

  /// Врезает или убирает mashupUnit на фиксированном стерео-участке djEQ → [mashupUnit] → panMix
  private func connectDownstream(withMashup: Bool) {
    guard let stereoFmt = graphFormat else { return }
    engine.disconnectNodeOutput(djEQ)
    if let mu = mashupUnit {
      engine.disconnectNodeOutput(mu)
    }
    if withMashup, let mu = mashupUnit {
      engine.connect(djEQ, to: mu, format: stereoFmt)
      engine.connect(mu, to: panMix, format: stereoFmt)
      lastMashupAttached = true
    } else {
      engine.connect(djEQ, to: panMix, format: stereoFmt)
      lastMashupAttached = false
    }
  }

  /// Переподключает ТОЛЬКО playerNode → sourceMix под формат конкретного файла.
  /// Остальной граф (timePitch/djEQ/mashupUnit/reverb) не пересоздаётся; engine останавливаем только при смене формата,
  /// чтобы CoreAudio не бросал NSException при изменении формата соединения на запущенном графе.
  private func connectSource(format: AVAudioFormat) {
    if engine.isRunning {
      engine.stop()
    }
    engine.disconnectNodeOutput(node)
    engine.connect(node, to: sourceMix, format: format)
    connectedFormat = format
  }

  private func startEngineIfNeeded() {
    if engine.isRunning { return }
    do {
      engine.prepare()
      try engine.start()
    } catch {
      NSLog("[WoufyFX] engine start failed: \(error)")
    }
  }

  private func onMain(_ block: @escaping @Sendable () -> Void) {
    if Thread.isMainThread {
      block()
    } else {
      DispatchQueue.main.async(execute: block)
    }
  }

  private func handleConfigChange() {
    guard file != nil, !isDestroyed else { return }
    let was = wantsPlay
    // После смены аудиомаршрута/частоты тап мог быть сброшен системой — переустановим при следующем запуске
    tapInstalled = false
    if !was {
      needsReschedule = true
      engineIdlePaused = true
      syncSnapshot()
      return
    }
    let pos = estimatedPositionWhilePlaying()
    engineIdlePaused = false
    startEngineIfNeeded()
    schedule(from: pos)
    if wantsPlay { beginPlayback() }
    applyTapState()
  }

  // MARK: - Загрузка и воспроизведение

  /// Открывает AVAudioFile (вызывается на фоновой очереди — не блокирует UI-поток)
  static func openAudioFile(url: URL) throws -> AVAudioFile {
    let path = url.path
    guard FileManager.default.fileExists(atPath: path) else {
      throw NSError(
        domain: "WoufyFX",
        code: 404,
        userInfo: [NSLocalizedDescriptionKey: "Файл не найден на диске: \(url.lastPathComponent)"]
      )
    }

    if let size = try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize, size == 0 {
      throw NSError(
        domain: "WoufyFX",
        code: 400,
        userInfo: [NSLocalizedDescriptionKey: "Файл пустой (0 байт): \(url.lastPathComponent)"]
      )
    }

    do {
      return try AVAudioFile(forReading: url)
    } catch {
      if let fallback = try? AVAudioFile(forReading: url, commonFormat: .pcmFormatFloat32, interleaved: false) {
        return fallback
      }
      throw error
    }
  }

  /// Применяет уже открытый AVAudioFile на main-потоке.
  /// НИКОГДА не останавливает AVAudioEngine и не пересобирает timePitch/reverb/mashupUnit при смене формата (44.1↔48 кГц, моно↔стерео):
  /// переподключает только playerNode → sourceMix, поэтому переключение треков занимает ~5–15 мс.
  func applyLoadedFile(_ f: AVAudioFile, autoPlay: Bool = false, seekTo: Double = 0) -> Double {
    cancelIdlePause()
    wantsPlay = false
    needsReschedule = false
    engineIdlePaused = false
    generation += 1
    node.stop()
    stopSpatialTimer()

    f.framePosition = 0
    let fmt = f.processingFormat
    if connectedFormat != fmt {
      connectSource(format: fmt)
    }

    file = f
    fileRate = fmt.sampleRate
    duration = fileRate > 0 ? Double(f.length) / fileRate : 0
    let startSec = max(0, min(seekTo, duration))
    anchorPos = startSec
    anchorWall = CACurrentMediaTime()
    schedStartPos = startSec

    if autoPlay {
      startEngineIfNeeded()
      schedule(from: startSec)
      applyTapState()
      wantsPlay = true
      beginPlayback()
    } else {
      // Не запускаем AVAudioEngine при фоновой предзагрузке (Deck B / пауза) — экономим батарею и не ломаем Lock Screen
      needsReschedule = true
      engineIdlePaused = !engine.isRunning
      if engine.isRunning {
        scheduleIdlePause(after: 15)
      }
      syncSnapshot()
    }
    return duration
  }

  /// Загружает файл (использует предзагруженный AVAudioFile за 0 мс, если передан), возвращает длительность (сек)
  func load(url: URL, preloadedFile: AVAudioFile? = nil) throws -> Double {
    let f: AVAudioFile
    if let pre = preloadedFile {
      pre.framePosition = 0
      f = pre
    } else {
      f = try FXPlayer.openAudioFile(url: url)
    }
    return applyLoadedFile(f, autoPlay: false, seekTo: 0)
  }

  /// Атомарная загрузка и старт (с опциональным предзагруженным AVAudioFile для открытия за 0 мс)
  func loadAndPlay(url: URL, seekTo: Double = 0, preloadedFile: AVAudioFile? = nil) throws -> Double {
    let f: AVAudioFile
    if let pre = preloadedFile {
      pre.framePosition = 0
      f = pre
    } else {
      f = try FXPlayer.openAudioFile(url: url)
    }
    return applyLoadedFile(f, autoPlay: true, seekTo: seekTo)
  }

  private func schedule(from pos: Double) {
    guard let f = file else { return }
    generation += 1
    let gen = generation
    node.stop()
    let clamped = max(0, min(pos, duration))
    let startFrame = AVAudioFramePosition(clamped * fileRate)
    let remaining = f.length - startFrame
    anchorPos = Double(startFrame) / max(fileRate, 1)
    anchorWall = CACurrentMediaTime()
    schedStartPos = anchorPos
    guard remaining > 1 else {
      anchorPos = duration
      if wantsPlay {
        wantsPlay = false
        stopSpatialTimer()
        syncSnapshot()
        DispatchQueue.main.async { [weak self] in
          self?.onEnded?()
        }
      } else {
        syncSnapshot()
      }
      return
    }
    syncSnapshot()
    node.scheduleSegment(
      f,
      startingFrame: startFrame,
      frameCount: AVAudioFrameCount(remaining),
      at: nil,
      completionCallbackType: .dataPlayedBack
    ) { [weak self] _ in
      DispatchQueue.main.async {
        guard let self = self, self.generation == gen, self.wantsPlay else { return }
        self.wantsPlay = false
        self.anchorPos = self.duration
        self.stopSpatialTimer()
        self.syncSnapshot()
        self.onEnded?()
      }
    }
  }

  private func beginPlayback() {
    startEngineIfNeeded()
    anchorWall = CACurrentMediaTime()
    node.play()
    syncSnapshot()
    if spatialOn { startSpatialTimer() }
  }

  func play() {
    guard file != nil, !isDestroyed else { return }
    if wantsPlay && node.isPlaying { return }
    cancelIdlePause()
    wantsPlay = true
    if needsReschedule || engineIdlePaused || !engine.isRunning {
      engineIdlePaused = false
      needsReschedule = false
      startEngineIfNeeded()
      schedule(from: anchorPos)
    }
    if wantsPlay {
      beginPlayback()
      applyTapState()
    }
  }

  func pause() {
    invalidatePendingLoad()
    cancelIdlePause()
    anchorPos = currentTime()
    anchorWall = CACurrentMediaTime()
    wantsPlay = false
    needsReschedule = true
    node.pause()
    stopSpatialTimer()
    // Останавливаем AVAudioEngine СРАЗУ (а не через 4 с):
    // пока engine.isRunning == true, iOS считает, что аудио продолжает играть,
    // сбрасывает кнопку Play обратно на Pause на экране блокировки и мешает записи голосовых (Telegram и др.)
    if engine.isRunning {
      engine.pause()
      engineIdlePaused = true
    }
    syncSnapshot()
  }

  func seek(to seconds: Double) {
    guard file != nil, !isDestroyed else { return }
    let was = wantsPlay
    if was {
      needsReschedule = false
      schedule(from: seconds)
      if wantsPlay {
        beginPlayback()
      }
    } else {
      anchorPos = max(0, min(seconds, duration))
      anchorWall = CACurrentMediaTime()
      schedStartPos = anchorPos
      needsReschedule = true
      syncSnapshot()
    }
  }

  /// Позиция в файле во время воспроизведения (используется и при configurationChange, когда node.isPlaying уже false)
  private func estimatedPositionWhilePlaying() -> Double {
    let effRate = timePitch.bypass ? 1.0 : rate
    if let t = renderedPosition(anchorWall: anchorWall, schedStartPos: schedStartPos, fileRate: fileRate, effectiveRate: effRate) {
      return max(0, min(duration, t))
    }
    let t = anchorPos + max(0, CACurrentMediaTime() - anchorWall) * effRate
    return max(0, min(duration, t))
  }

  /// Позиция в файле (потокобезопасно с любого потока).
  /// Пока играет — по реально отрендеренным семплам узла (точность до долей миллисекунды и не зависит от того,
  /// насколько поздно пришла команда play): именно по ней DJ-движок выравнивает удары двух треков. Иначе — запасной расчёт по часам.
  func currentTime() -> Double {
    stateLock.lock()
    let s = snap
    stateLock.unlock()
    if s.wantsPlay && !s.isDestroyed {
      if let t = renderedPosition(anchorWall: s.anchorWall, schedStartPos: s.schedStartPos, fileRate: s.fileRate, effectiveRate: s.effectiveRate) {
        return max(0, min(s.duration, t))
      }
      let t = s.anchorPos + max(0, CACurrentMediaTime() - s.anchorWall) * s.effectiveRate
      return max(0, min(s.duration, t))
    }
    return max(0, min(s.duration, s.anchorPos))
  }

  private func renderedPosition(anchorWall: CFTimeInterval, schedStartPos: Double, fileRate: Double, effectiveRate: Double) -> Double? {
    guard let nt = node.lastRenderTime, nt.isSampleTimeValid, nt.isHostTimeValid else { return nil }
    let renderHost = AVAudioTime.seconds(forHostTime: nt.hostTime)
    // Если последний отрендеренный кадр был ДО перемотки/смены позиции — он устарел, используем anchor-время
    if renderHost < anchorWall - 0.05 { return nil }
    guard let pt = node.playerTime(forNodeTime: nt), pt.isSampleTimeValid else { return nil }
    let sr = pt.sampleRate > 0 ? pt.sampleRate : fileRate
    if sr <= 0 { return nil }
    let rendered = Double(pt.sampleTime) / sr
    let nowHost = AVAudioTime.seconds(forHostTime: mach_absolute_time())
    let ahead = max(0.0, min(0.06, nowHost - renderHost))
    return schedStartPos + rendered + ahead * effectiveRate
  }

  // MARK: - Простой

  private func cancelIdlePause() {
    idleWork?.cancel()
    idleWork = nil
  }

  /// Если плеер молчит, аудио-движок (а с ним реверберация и time-pitch) останавливается: пустая «пауза» не греет телефон
  private func scheduleIdlePause(after seconds: Double) {
    cancelIdlePause()
    let work = DispatchWorkItem { [weak self] in
      guard let self = self else { return }
      if self.wantsPlay || self.file == nil { return }
      if self.engine.isRunning {
        self.engine.pause()
        self.engineIdlePaused = true
      }
    }
    idleWork = work
    DispatchQueue.main.asyncAfter(deadline: .now() + seconds, execute: work)
  }

  func getDuration() -> Double {
    stateLock.lock()
    let d = snap.duration
    stateLock.unlock()
    return d
  }

  func isPlaying() -> Bool {
    stateLock.lock()
    let p = snap.wantsPlay && !snap.isDestroyed
    stateLock.unlock()
    return p
  }

  func isLoaded() -> Bool {
    stateLock.lock()
    let l = snap.isLoaded && !snap.isDestroyed
    stateLock.unlock()
    return l
  }

  // MARK: - Параметры

  func setVolume(_ v: Float) {
    let clamped = max(0, min(1, v))
    onMain {
      self.engine.mainMixerNode.outputVolume = clamped
    }
  }

  func setRate(_ r: Double) {
    onMain {
      // перед сменой скорости фиксируем позицию, чтобы интеграл не «прыгнул»
      self.anchorPos = self.currentTime()
      self.anchorWall = CACurrentMediaTime()
      self.rate = max(0.25, min(4.0, r))
      self.timePitch.rate = Float(self.rate)
      self.syncSnapshot()
    }
  }

  func setPitchCents(_ c: Double) {
    onMain {
      self.timePitch.pitch = Float(max(-2400, min(2400, c)))
    }
  }

  /// time-pitch — самый «дорогой» узел цепочки. Когда темп/тон не меняются (нет Slowed / Speed Up / подгона BPM) — обходим его.
  func setTempoProcessing(_ on: Bool) {
    onMain {
      if self.timePitch.bypass == !on { return }
      self.anchorPos = self.currentTime()
      self.anchorWall = CACurrentMediaTime()
      self.timePitch.bypass = !on
      self.syncSnapshot()
    }
  }

  /// 3-полосный DJ EQ для мэшап-склейки (low/mid/high в дБ: −24…+6). При нулях уходит в bypass.
  func setDjEq(low: Double, mid: Double, high: Double) {
    onMain {
      let l = max(-24.0, min(6.0, low))
      let m = max(-24.0, min(6.0, mid))
      let h = max(-24.0, min(6.0, high))
      let flat = abs(l) < 0.05 && abs(m) < 0.05 && abs(h) < 0.05
      self.djEQ.bypass = flat
      if !flat {
        self.djEQ.bands[0].gain = Float(l)
        self.djEQ.bands[1].gain = Float(m)
        self.djEQ.bands[2].gain = Float(h)
      } else {
        self.djEQ.bands[0].gain = 0
        self.djEQ.bands[1].gain = 0
        self.djEQ.bands[2].gain = 0
      }
    }
  }

  /// Частотно-селективный Mid/Side изолятор голоса/бита (vocalIsolate 0…1, beatIsolate 0…1)
  func setMashupStem(vocalIsolate: Double, beatIsolate: Double) {
    onMain {
      let v = Float(max(0.0, min(1.0, vocalIsolate)))
      let b = Float(max(0.0, min(1.0, beatIsolate)))
      self.pendingVocalIsolate = v
      self.pendingBeatIsolate = b
      if let au = self.mashupUnit?.auAudioUnit as? MashupStemAU {
        au.setMashupMode(vocalIsolate: v, beatIsolate: b)
      }
      // Если MashupStemAU догрузился уже во время воспроизведения и ещё не врезан в граф — врезаем при первом активном использовании
      if (v > 0.001 || b > 0.001), self.mashupUnit != nil, !self.lastMashupAttached {
        let pos = self.currentTime()
        let was = self.wantsPlay
        if self.engine.isRunning { self.engine.stop() }
        self.connectDownstream(withMashup: true)
        if was, self.file != nil {
          self.engineIdlePaused = false
          self.needsReschedule = false
          self.startEngineIfNeeded()
          self.schedule(from: pos)
          self.beginPlayback()
          self.applyTapState()
        } else {
          self.needsReschedule = true
          self.engineIdlePaused = true
        }
      }
    }
  }

  /// amount: 0…100 (0 — без реверберации, 100 — атмосферный большой концертный зал)
  func setReverb(_ amount: Double) {
    onMain {
      let a = max(0, min(100, amount)) / 100.0
      let active = a > 0.001
      self.reverb.bypass = !active
      self.wetEQ.bypass = !active

      if !active {
        self.dryMix.outputVolume = 1.0
        self.wetMix.outputVolume = 0.0
        if !self.spatialOn { self.panMix.outputVolume = 1.0 }
        return
      }

      // Плавная кривая посыла в зал (0…0.58) и деликатное приглушение сухого сигнала на максимуме,
      // чтобы не было перегруза/клиппинга и сохранялась кристальная читаемость трека.
      let wetLevel = pow(a, 1.35) * 0.58
      let dryLevel = 1.0 - 0.18 * pow(a, 1.5)
      self.wetMix.outputVolume = Float(wetLevel)
      self.dryMix.outputVolume = Float(dryLevel)
      if !self.spatialOn { self.panMix.outputVolume = 1.0 }
    }
  }

  func setSpatial(_ on: Bool) {
    onMain {
      self.spatialOn = on
      if on {
        if self.wantsPlay { self.startSpatialTimer() }
      } else {
        self.stopSpatialTimer()
        self.panMix.pan = 0
        self.panMix.outputVolume = 1.0
      }
    }
  }

  // MARK: - 8D: звук перетекает из левого уха в правое и обратно (≈ 8 секунд на оборот)

  private func startSpatialTimer() {
    if spatialTimer != nil { return }
    let t = DispatchSource.makeTimerSource(queue: DispatchQueue.main)
    lastSpatialWall = CACurrentMediaTime()
    // 30 обновлений в секунду достаточно для плавной панорамы (период оборота 8 с); раньше было 60 пробуждений в секунду
    t.schedule(deadline: .now(), repeating: .milliseconds(33), leeway: .milliseconds(6))
    t.setEventHandler { [weak self] in
      guard let self = self else { return }
      let now = CACurrentMediaTime()
      let dt = now - self.lastSpatialWall
      self.lastSpatialWall = now
      self.angle += (2.0 * Double.pi) * dt / 8.0
      if self.angle > 2.0 * Double.pi { self.angle -= 2.0 * Double.pi }
      // sin — из уха в ухо; cos — глубина «спереди/сзади» (когда звук сзади, он мягко отдаляется)
      self.panMix.pan = Float(sin(self.angle) * 0.95)
      self.panMix.outputVolume = Float(0.86 + 0.14 * cos(self.angle))
    }
    spatialTimer = t
    t.resume()
  }

  private func stopSpatialTimer() {
    spatialTimer?.cancel()
    spatialTimer = nil
  }

  // MARK: - Семплы для визуализатора / тактильного отклика

  private var samplingWanted = false

  func setSampling(_ on: Bool) {
    onMain {
      self.samplingWanted = on
      self.applyTapState()
    }
  }

  private func applyTapState() {
    let mixer = engine.mainMixerNode
    if samplingWanted && !tapInstalled && engine.isRunning {
      mixer.installTap(onBus: 0, bufferSize: 1024, format: nil) { [weak self] buffer, _ in
        guard let self = self, let ch = buffer.floatChannelData else { return }
        let n = Int(buffer.frameLength)
        if n == 0 { return }
        self.tapLock.lock()
        guard let cb = self.onSamplesHandler else {
          self.tapLock.unlock()
          return
        }
        if self.sampleBuffer.count != n {
          self.sampleBuffer = [Double](repeating: 0, count: n)
        }
        let p = ch[0]
        for i in 0..<n { self.sampleBuffer[i] = Double(p[i]) }
        let frames = self.sampleBuffer
        self.tapLock.unlock()
        DispatchQueue.main.async {
          cb(frames)
        }
      }
      tapInstalled = true
    } else if !samplingWanted && tapInstalled {
      mixer.removeTap(onBus: 0)
      tapInstalled = false
    }
  }

  // MARK: - Уничтожение

  func destroy() {
    invalidatePendingLoad()
    stateLock.lock()
    snap.isDestroyed = true
    snap.wantsPlay = false
    snap.isLoaded = false
    stateLock.unlock()
    onMain {
      self.isDestroyed = true
      self.cancelIdlePause()
      self.wantsPlay = false
      self.generation += 1
      self.stopSpatialTimer()
      if self.tapInstalled {
        self.engine.mainMixerNode.removeTap(onBus: 0)
        self.tapInstalled = false
      }
      self.node.stop()
      if self.engine.isRunning { self.engine.stop() }
      self.file = nil
      self.onEnded = nil
      self.tapLock.lock()
      self.onSamplesHandler = nil
      self.tapLock.unlock()
      self.syncSnapshot()
    }
  }
}
