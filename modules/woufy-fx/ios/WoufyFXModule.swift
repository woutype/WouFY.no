import ExpoModulesCore
import AVFoundation
import MediaPlayer
import QuartzCore
import UIKit
import PhotosUI

nonisolated(unsafe) private var pickerKey: UInt8 = 0

final class PHPickerHandler: NSObject, PHPickerViewControllerDelegate, UIAdaptivePresentationControllerDelegate, @unchecked Sendable {
  private let lock = NSLock()
  private var completion: (@Sendable (String?) -> Void)?

  init(completion: @escaping @Sendable (String?) -> Void) {
    self.completion = completion
  }

  private func finish(_ uri: String?) {
    lock.lock()
    let cb = completion
    completion = nil
    lock.unlock()
    cb?(uri)
  }

  func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
    finish(nil)
  }

  func picker(_ picker: PHPickerViewController, didFinishPicking results: [PHPickerResult]) {
    picker.dismiss(animated: true)
    guard let provider = results.first?.itemProvider, provider.canLoadObject(ofClass: UIImage.self) else {
      finish(nil)
      return
    }
    provider.loadObject(ofClass: UIImage.self) { image, _ in
      guard let img = image as? UIImage else {
        self.finish(nil)
        return
      }
      let fileName = "cover_\(UUID().uuidString).jpg"
      let dir = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
      let fileURL = dir.appendingPathComponent(fileName)
      if let data = img.jpegData(compressionQuality: 0.95) {
        do {
          try data.write(to: fileURL, options: .atomic)
          self.finish(fileURL.absoluteString)
        } catch {
          self.finish(nil)
        }
      } else {
        self.finish(nil)
      }
    }
  }
}

nonisolated(unsafe) private var exportKey: UInt8 = 0

final class DocumentExportHandler: NSObject, UIDocumentPickerDelegate, UIAdaptivePresentationControllerDelegate, @unchecked Sendable {
  private let lock = NSLock()
  private var completion: (@Sendable (String?) -> Void)?

  init(completion: @escaping @Sendable (String?) -> Void) {
    self.completion = completion
  }

  private func finish(_ uri: String?) {
    lock.lock()
    let cb = completion
    completion = nil
    lock.unlock()
    cb?(uri)
  }

  func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
    finish(urls.first?.absoluteString)
  }

  func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
    finish(nil)
  }

  func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
    finish(nil)
  }
}

internal func parseLocalFileURL(_ uri: String) -> URL {
  let clean = uri.hasPrefix("file://") ? String(uri.dropFirst(7)) : uri
  if FileManager.default.fileExists(atPath: clean) {
    return URL(fileURLWithPath: clean)
  }
  let decoded = clean.removingPercentEncoding ?? clean
  return URL(fileURLWithPath: decoded)
}

/// Нативный модуль WouFY.no: плеер с реверберацией, 8D и Slowed / Speed Up на AVAudioEngine,
/// плюс собственные «Now Playing» и кнопки экрана блокировки (на время, пока работают эффекты).
public class WoufyFXModule: Module {
  private var players: [String: FXPlayer] = [:]
  private let playersLock = NSLock()
  private let haptics = HapticsEngine()
  private var remoteTokens: [(MPRemoteCommand, Any)] = []
  private var interruptionObserver: NSObjectProtocol?
  private var routeChangeObserver: NSObjectProtocol?
  private var mediaResetObserver: NSObjectProtocol?
  private var directoryWatcher: DirectoryWatcher?
  private let watcherLock = NSLock()

  // Потокобезопасный LRU-кэш предзагруженных AVAudioFile (cap = 2, ключ — resolved path)
  private var preloadedFiles: [String: AVAudioFile] = [:]
  private var preloadedOrder: [String] = []
  private let preloadLock = NSLock()
  private let maxPreloadedFiles = 2

  // Кэш декодированных обложек экрана блокировки (cap = 2, строго на главной очереди)
  private var artworkCache: [String: MPMediaItemArtwork] = [:]
  private var artworkCacheOrder: [String] = []
  private let maxArtworkCache = 2

  // Состояние Now Playing (читается и пишется строго на главной очереди)
  private var nowPlayingGeneration: Int = 0
  private var nowPlayingRate: Double = 0.0
  private var nowPlayingLastNonZeroRate: Double = 1.0
  private var nowPlayingPosition: Double = 0.0
  private var nowPlayingPositionUpdatedAt: CFTimeInterval = 0
  private var nowPlayingDuration: Double = 0.0
  private var sessionActive: Bool = false
  private var wasPlayingBeforeInterruption: Bool = false

  private func getPlayer(_ id: String) -> FXPlayer? {
    playersLock.lock()
    defer { playersLock.unlock() }
    return players[id]
  }

  private func storePreloadedFile(_ file: AVAudioFile, forPath path: String) {
    preloadLock.lock()
    defer { preloadLock.unlock() }
    preloadedFiles[path] = file
    preloadedOrder.removeAll { $0 == path }
    preloadedOrder.append(path)
    while preloadedOrder.count > maxPreloadedFiles {
      let oldest = preloadedOrder.removeFirst()
      preloadedFiles.removeValue(forKey: oldest)
    }
  }

  private func takePreloadedFile(forPath path: String) -> AVAudioFile? {
    preloadLock.lock()
    defer { preloadLock.unlock() }
    guard let file = preloadedFiles.removeValue(forKey: path) else { return nil }
    preloadedOrder.removeAll { $0 == path }
    file.framePosition = 0
    return file
  }

  private func hasPreloadedFile(forPath path: String) -> Bool {
    preloadLock.lock()
    defer { preloadLock.unlock() }
    guard preloadedFiles[path] != nil else { return false }
    preloadedOrder.removeAll { $0 == path }
    preloadedOrder.append(path)
    return true
  }

  private func cacheArtworkOnMain(_ art: MPMediaItemArtwork, forPath path: String) {
    artworkCache[path] = art
    artworkCacheOrder.removeAll { $0 == path }
    artworkCacheOrder.append(path)
    while artworkCacheOrder.count > maxArtworkCache {
      let oldest = artworkCacheOrder.removeFirst()
      artworkCache.removeValue(forKey: oldest)
    }
  }

  private func cachedArtworkOnMain(forPath path: String) -> MPMediaItemArtwork? {
    guard let art = artworkCache[path] else { return nil }
    artworkCacheOrder.removeAll { $0 == path }
    artworkCacheOrder.append(path)
    return art
  }

  public func definition() -> ModuleDefinition {
    Name("WoufyFX")

    Events("onEnded", "onSamples", "onRemote", "onLibraryChanged", "onVideoProgress")

    Function("isAvailable") { () -> Bool in
      return true
    }

    Function("create") { (id: String) -> Void in
      self.playersLock.lock()
      if self.players[id] != nil {
        self.playersLock.unlock()
        return
      }
      let p = FXPlayer(id: id)
      p.onEnded = { [weak self] in
        self?.sendEvent("onEnded", ["id": id])
      }
      p.setOnSamples { [weak self] frames in
        self?.sendEvent("onSamples", ["id": id, "frames": frames])
      }
      self.players[id] = p
      self.playersLock.unlock()
    }

    Function("destroy") { (id: String) -> Void in
      self.playersLock.lock()
      let p = self.players.removeValue(forKey: id)
      self.playersLock.unlock()
      p?.destroy()
    }

    AsyncFunction("preloadFile") { (uri: String, promise: Promise) -> Void in
      DispatchQueue.global(qos: .utility).async {
        let url = parseLocalFileURL(uri)
        let path = url.path
        if self.hasPreloadedFile(forPath: path) {
          promise.resolve()
          return
        }
        if let f = try? FXPlayer.openAudioFile(url: url) {
          self.storePreloadedFile(f, forPath: path)
        }
        promise.resolve()
      }
    }

    AsyncFunction("load") { (id: String, uri: String, promise: Promise) -> Void in
      guard let p = self.getPlayer(id) else {
        promise.resolve(0.0)
        return
      }
      let token = p.beginLoad()
      DispatchQueue.global(qos: .userInteractive).async {
        do {
          let url = parseLocalFileURL(uri)
          let f = try self.takePreloadedFile(forPath: url.path) ?? FXPlayer.openAudioFile(url: url)
          DispatchQueue.main.async {
            guard p.isLoadCurrent(token) else {
              promise.resolve(0.0)
              return
            }
            let d = p.applyLoadedFile(f, autoPlay: false, seekTo: 0)
            promise.resolve(d)
          }
        } catch {
          promise.reject("E_LOAD", error.localizedDescription)
        }
      }
    }

    AsyncFunction("loadAndPlay") { (id: String, uri: String, seekTo: Double, promise: Promise) -> Void in
      guard let p = self.getPlayer(id) else {
        promise.resolve(0.0)
        return
      }
      let token = p.beginLoad()
      DispatchQueue.global(qos: .userInteractive).async {
        do {
          let url = parseLocalFileURL(uri)
          let f = try self.takePreloadedFile(forPath: url.path) ?? FXPlayer.openAudioFile(url: url)
          DispatchQueue.main.async {
            guard p.isLoadCurrent(token) else {
              promise.resolve(0.0)
              return
            }
            self.ensureSessionActiveOnMain()
            let d = p.applyLoadedFile(f, autoPlay: true, seekTo: seekTo)
            promise.resolve(d)
          }
        } catch {
          promise.reject("E_LOAD", error.localizedDescription)
        }
      }
    }

    AsyncFunction("play") { (id: String) -> Void in
      self.ensureSessionActiveOnMain()
      self.getPlayer(id)?.play()
    }.runOnQueue(DispatchQueue.main)

    Function("pause") { (id: String) -> Void in
      DispatchQueue.main.async {
        self.getPlayer(id)?.pause()
      }
    }

    AsyncFunction("seek") { (id: String, seconds: Double) -> Void in
      self.getPlayer(id)?.seek(to: seconds)
    }.runOnQueue(DispatchQueue.main)

    Function("getTime") { (id: String) -> Double in
      return self.getPlayer(id)?.currentTime() ?? 0
    }

    Function("getDuration") { (id: String) -> Double in
      return self.getPlayer(id)?.getDuration() ?? 0
    }

    Function("isPlaying") { (id: String) -> Bool in
      return self.getPlayer(id)?.isPlaying() ?? false
    }

    Function("isLoaded") { (id: String) -> Bool in
      return self.getPlayer(id)?.isLoaded() ?? false
    }

    Function("setVolume") { (id: String, v: Double) -> Void in
      self.getPlayer(id)?.setVolume(Float(v))
    }

    Function("setRate") { (id: String, r: Double) -> Void in
      self.getPlayer(id)?.setRate(r)
    }

    Function("setPitchCents") { (id: String, c: Double) -> Void in
      self.getPlayer(id)?.setPitchCents(c)
    }

    Function("setReverb") { (id: String, amount: Double) -> Void in
      self.getPlayer(id)?.setReverb(amount)
    }

    Function("setSpatial") { (id: String, on: Bool) -> Void in
      self.getPlayer(id)?.setSpatial(on)
    }

    Function("setTempoProcessing") { (id: String, on: Bool) -> Void in
      self.getPlayer(id)?.setTempoProcessing(on)
    }

    Function("setDjEq") { (id: String, low: Double, mid: Double, high: Double) -> Void in
      self.getPlayer(id)?.setDjEq(low: low, mid: mid, high: high)
    }

    Function("setMashupStem") { (id: String, vocalIsolate: Double, beatIsolate: Double) -> Void in
      self.getPlayer(id)?.setMashupStem(vocalIsolate: vocalIsolate, beatIsolate: beatIsolate)
    }

    Function("setSampling") { (id: String, on: Bool) -> Void in
      self.getPlayer(id)?.setSampling(on)
    }

    // ── Офлайн-анализ огибающей для BPM (без воспроизведения) ──

    AsyncFunction("analyzeWindow") { (uri: String, start: Double, len: Double) throws -> [String: Any] in
      let url = parseLocalFileURL(uri)
      return try Analyzer.window(url: url, start: start, len: len)
    }

    // ── Распознавание вокала (для подгона текста без таймингов) ──

    AsyncFunction("recognizeSpeech") { (uri: String, locale: String, promise: Promise) -> Void in
      let url = parseLocalFileURL(uri)
      SpeechAligner.recognize(url: url, localeId: locale) { result in
        switch result {
        case .success(let words):
          promise.resolve(words)
        case .failure(let error):
          let msg = (error as? SpeechAligner.Failure)?.message ?? error.localizedDescription
          promise.reject("E_SPEECH", msg)
        }
      }
    }

    // ── Core Haptics ──

    Function("hapticsSupported") { () -> Bool in
      return HapticsEngine.supported
    }

    Function("hapticsStart") { () -> Void in
      DispatchQueue.main.async { self.haptics.start() }
    }

    Function("hapticsStop") { () -> Void in
      DispatchQueue.main.async { self.haptics.stop() }
    }

    Function("hapticTransient") { (intensity: Double, sharpness: Double) -> Void in
      self.haptics.transient(intensity: Float(intensity), sharpness: Float(sharpness))
    }

    Function("hapticThump") { (intensity: Double) -> Void in
      self.haptics.thump(intensity: Float(intensity))
    }

    Function("hapticChannel") { (channel: Int, level: Double, sharpness: Double) -> Void in
      self.haptics.setChannel(channel, level: Float(level), sharpness: Float(sharpness))
    }

    // ── Сессия, «Now Playing» и кнопки экрана блокировки ──

    AsyncFunction("activateSession") { () -> Void in
      self.ensureSessionActiveOnMain()
    }.runOnQueue(DispatchQueue.main)

    AsyncFunction("deactivateSession") { () -> Void in
      self.deactivateAudioSessionForPause()
    }.runOnQueue(DispatchQueue.main)

    Function("setNowPlaying") { (title: String, artist: String, album: String, artworkPath: String?, duration: Double) -> Void in
      DispatchQueue.main.async {
        self.nowPlayingGeneration += 1
        let gen = self.nowPlayingGeneration
        self.nowPlayingDuration = max(0, duration)
        self.installRemote()
        self.enforceLockScreenCommands()

        guard let path = artworkPath, !path.isEmpty else {
          self.applyNowPlayingInfo(gen: gen, title: title, artist: artist, album: album, artwork: nil)
          return
        }

        // Если обложка уже декодирована ранее — применяем мгновенно без повторного чтения с диска
        if let cachedArt = self.cachedArtworkOnMain(forPath: path) {
          self.applyNowPlayingInfo(gen: gen, title: title, artist: artist, album: album, artwork: cachedArt)
          return
        }

        // Обновляем метаданные сразу (сохраняя предыдущую обложку на время загрузки новой),
        // чтобы updateNowPlaying всегда имел актуальный словарь и не ждал диск
        let existingArt = MPNowPlayingInfoCenter.default().nowPlayingInfo?[MPMediaItemPropertyArtwork] as? MPMediaItemArtwork
        self.applyNowPlayingInfo(gen: gen, title: title, artist: artist, album: album, artwork: existingArt)

        DispatchQueue.global(qos: .userInitiated).async {
          let fileURL = parseLocalFileURL(path)
          let img = UIImage(contentsOfFile: fileURL.path)
          DispatchQueue.main.async {
            let art = img.map { image in MPMediaItemArtwork(boundsSize: image.size) { _ in image } }
            if let art = art {
              self.cacheArtworkOnMain(art, forPath: path)
            }
            self.applyNowPlayingInfo(gen: gen, title: title, artist: artist, album: album, artwork: art)
          }
        }
      }
    }

    Function("updateNowPlaying") { (position: Double, rate: Double) -> Void in
      DispatchQueue.main.async {
        self.applyNowPlayingPlaybackState(position: position, rate: rate)
      }
    }

    Function("clearNowPlaying") { () -> Void in
      DispatchQueue.main.async {
        self.nowPlayingGeneration += 1
        self.nowPlayingRate = 0.0
        self.nowPlayingPosition = 0.0
        self.nowPlayingPositionUpdatedAt = 0
        self.nowPlayingDuration = 0.0
        let center = MPNowPlayingInfoCenter.default()
        center.nowPlayingInfo = nil
        center.playbackState = .stopped
      }
    }

    Function("enableRemote") { (on: Bool) -> Void in
      DispatchQueue.main.async {
        if on { self.installRemote() } else { self.removeRemote() }
      }
    }

    // ── Нативное сканирование и извлечение метаданных (архитектура Spotify) ──

    AsyncFunction("nativeScanDirectory") { (directoryUri: String) -> [[String: Any]] in
      let url = parseLocalFileURL(directoryUri)
      return MetadataScanner.scanDirectory(rootURL: url)
    }

    AsyncFunction("nativeExtractMetadata") { (items: [[String: Any]], coversDirUri: String) -> [[String: Any]] in
      let coversURL = parseLocalFileURL(coversDirUri)
      return MetadataScanner.extractBatch(items: items, coversDirURL: coversURL)
    }

    AsyncFunction("nativeExtractThumbnails") { (items: [[String: Any]], coversDirUri: String, maxPixel: Int) -> [[String: Any]] in
      let coversURL = parseLocalFileURL(coversDirUri)
      return MetadataScanner.extractThumbnails(items: items, coversDirURL: coversURL, maxPixel: maxPixel)
    }

    AsyncFunction("nativeExtractArtwork") { (uri: String, cacheDirUri: String) -> String? in
      return MetadataScanner.extractOriginalArtwork(
        fileURL: parseLocalFileURL(uri),
        cacheDirURL: parseLocalFileURL(cacheDirUri),
        keep: 16
      )
    }

    Function("startDirectoryWatcher") { (directoryUri: String) -> Void in
      let url = parseLocalFileURL(directoryUri)
      self.watcherLock.lock()
      let old = self.directoryWatcher
      let watcher = DirectoryWatcher(url: url)
      watcher.onChange = { [weak self] in
        self?.sendEvent("onLibraryChanged", [:])
      }
      self.directoryWatcher = watcher
      self.watcherLock.unlock()
      old?.stop()
      watcher.start()
    }

    Function("stopDirectoryWatcher") { () -> Void in
      self.watcherLock.lock()
      let old = self.directoryWatcher
      self.directoryWatcher = nil
      self.watcherLock.unlock()
      old?.stop()
    }

    AsyncFunction("pickImage") { () -> String? in
      return await withCheckedContinuation { continuation in
        DispatchQueue.main.async {
          guard let topVC = self.topViewController() else {
            continuation.resume(returning: nil)
            return
          }
          var config = PHPickerConfiguration()
          config.filter = .images
          config.selectionLimit = 1
          let picker = PHPickerViewController(configuration: config)
          let handler = PHPickerHandler { uri in
            continuation.resume(returning: uri)
          }
          picker.delegate = handler
          picker.presentationController?.delegate = handler
          objc_setAssociatedObject(picker, &pickerKey, handler, .OBJC_ASSOCIATION_RETAIN_NONATOMIC)
          topVC.present(picker, animated: true)
        }
      }
    }

    AsyncFunction("exportFileToFiles") { (fileUri: String, initialDirUri: String?) -> String? in
      return await withCheckedContinuation { continuation in
        DispatchQueue.main.async {
          guard let topVC = self.topViewController() else {
            continuation.resume(returning: nil)
            return
          }
          let srcUrl = parseLocalFileURL(fileUri)
          let picker = UIDocumentPickerViewController(forExporting: [srcUrl], asCopy: true)
          if let dirUri = initialDirUri, !dirUri.isEmpty {
            picker.directoryURL = parseLocalFileURL(dirUri)
          }
          let handler = DocumentExportHandler { savedUri in
            continuation.resume(returning: savedUri)
          }
          picker.delegate = handler
          picker.presentationController?.delegate = handler
          objc_setAssociatedObject(picker, &exportKey, handler, .OBJC_ASSOCIATION_RETAIN_NONATOMIC)
          topVC.present(picker, animated: true)
        }
      }
    }

    AsyncFunction("generateVideoCard") { (params: [String: Any], promise: Promise) -> Void in
      VideoCardGenerator.generate(
        params: params,
        onProgress: { [weak self] p in
          self?.sendEvent("onVideoProgress", ["progress": p])
        },
        completion: { result in
          switch result {
          case .success(let uri):
            promise.resolve(uri)
          case .failure(let err):
            promise.reject("E_VIDEO", err.localizedDescription)
          }
        }
      )
    }

    AsyncFunction("generateImageCard") { (params: [String: Any], promise: Promise) -> Void in
      VideoCardGenerator.generateImage(
        params: params,
        completion: { result in
          switch result {
          case .success(let uri):
            promise.resolve(uri)
          case .failure(let err):
            promise.reject("E_IMAGE", err.localizedDescription)
          }
        }
      )
    }

    AsyncFunction("exportTrackWithFx") { (params: [String: Any], promise: Promise) -> Void in
      let uri = params["uri"] as? String ?? ""
      let title = params["title"] as? String ?? "WouFY_FX"
      let speed = params["speed"] as? Double ?? 1.0
      let reverbAmount = params["reverbAmount"] as? Double ?? 0.0
      let spatial8d = params["spatial8d"] as? Bool ?? false
      FxExporter.export(
        uri: uri,
        title: title,
        speed: speed,
        reverbAmount: reverbAmount,
        spatial8d: spatial8d
      ) { result in
        switch result {
        case .success(let outUri):
          promise.resolve(outUri)
        case .failure(let err):
          promise.reject("E_FX_EXPORT", err.localizedDescription)
        }
      }
    }

    AsyncFunction("shareFile") { (uri: String) -> Bool in
      return await MainActor.run {
        let fileURL = parseLocalFileURL(uri)
        guard FileManager.default.fileExists(atPath: fileURL.path) else { return false }
        guard let topVC = self.topViewController() else {
          return false
        }
        let activityVC = UIActivityViewController(activityItems: [fileURL], applicationActivities: nil)
        if let pop = activityVC.popoverPresentationController {
          pop.sourceView = topVC.view
          pop.sourceRect = CGRect(x: topVC.view.bounds.midX, y: topVC.view.bounds.maxY - 60, width: 1, height: 1)
        }
        topVC.present(activityVC, animated: true)
        return true
      }
    }

    OnDestroy { () -> Void in
      self.watcherLock.lock()
      let watcher = self.directoryWatcher
      self.directoryWatcher = nil
      self.watcherLock.unlock()
      watcher?.stop()
      self.haptics.stop()
      self.preloadLock.lock()
      self.preloadedFiles.removeAll()
      self.preloadedOrder.removeAll()
      self.preloadLock.unlock()
      if Thread.isMainThread {
        self.artworkCache.removeAll()
        self.artworkCacheOrder.removeAll()
        self.removeRemote()
      } else {
        DispatchQueue.main.async { [weak self] in
          self?.artworkCache.removeAll()
          self?.artworkCacheOrder.removeAll()
          self?.removeRemote()
        }
      }
      self.playersLock.lock()
      let allPlayers = Array(self.players.values)
      self.players.removeAll()
      self.playersLock.unlock()
      for p in allPlayers { p.destroy() }
    }
  }

  private func topViewController() -> UIViewController? {
    let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
    let rootVC = scenes
      .first(where: { $0.activationState == .foregroundActive })?.keyWindow?.rootViewController
      ?? scenes.compactMap({ $0.keyWindow?.rootViewController }).first
      ?? scenes.flatMap({ $0.windows }).first(where: { $0.isKeyWindow })?.rootViewController
    guard var topVC = rootVC else { return nil }
    while let presented = topVC.presentedViewController {
      topVC = presented
    }
    return topVC
  }

  private func enforceLockScreenCommands() {
    let c = MPRemoteCommandCenter.shared()

    // Strictly disable 10s/15s skip interval commands so iOS Lock Screen, Dynamic Island,
    // and Control Center ALWAYS display Next/Previous track buttons instead of 10s/15s skip arrows.
    c.skipForwardCommand.removeTarget(nil)
    c.skipForwardCommand.preferredIntervals = []
    c.skipForwardCommand.isEnabled = false

    c.skipBackwardCommand.removeTarget(nil)
    c.skipBackwardCommand.preferredIntervals = []
    c.skipBackwardCommand.isEnabled = false

    c.seekForwardCommand.removeTarget(nil)
    c.seekForwardCommand.isEnabled = false

    c.seekBackwardCommand.removeTarget(nil)
    c.seekBackwardCommand.isEnabled = false

    c.nextTrackCommand.isEnabled = true
    c.previousTrackCommand.isEnabled = true
    c.playCommand.isEnabled = true
    c.pauseCommand.isEnabled = true
    c.togglePlayPauseCommand.isEnabled = true
    c.changePlaybackPositionCommand.isEnabled = true
  }

  private func applyNowPlayingInfo(gen: Int, title: String, artist: String, album: String, artwork: MPMediaItemArtwork?) {
    guard gen == nowPlayingGeneration else { return }
    let pos = estimatedNowPlayingPosition()
    let rate = nowPlayingRate
    var info: [String: Any] = [
      MPMediaItemPropertyTitle: title,
      MPMediaItemPropertyArtist: artist,
      MPMediaItemPropertyAlbumTitle: album,
      MPMediaItemPropertyPlaybackDuration: nowPlayingDuration,
      MPNowPlayingInfoPropertyElapsedPlaybackTime: pos,
      MPNowPlayingInfoPropertyPlaybackRate: rate,
      MPNowPlayingInfoPropertyDefaultPlaybackRate: 1.0,
      MPNowPlayingInfoPropertyMediaType: MPNowPlayingInfoMediaType.audio.rawValue,
      MPNowPlayingInfoPropertyIsLiveStream: false,
    ]
    if let artwork = artwork {
      info[MPMediaItemPropertyArtwork] = artwork
    }
    let center = MPNowPlayingInfoCenter.default()
    center.nowPlayingInfo = info
    center.playbackState = rate > 0 ? .playing : .paused
  }

  private func estimatedNowPlayingPosition() -> Double {
    var pos = nowPlayingPosition
    if nowPlayingRate > 0 && nowPlayingPositionUpdatedAt > 0 {
      pos += max(0, CACurrentMediaTime() - nowPlayingPositionUpdatedAt) * nowPlayingRate
    }
    if nowPlayingDuration > 0 {
      pos = min(nowPlayingDuration, pos)
    }
    return max(0, pos)
  }

  private func applyNowPlayingPlaybackState(position: Double, rate: Double) {
    let clampedPos = nowPlayingDuration > 0 ? max(0, min(nowPlayingDuration, position)) : max(0, position)
    let safeRate = max(0, rate)
    nowPlayingPosition = clampedPos
    nowPlayingPositionUpdatedAt = CACurrentMediaTime()
    nowPlayingRate = safeRate
    if safeRate > 0 {
      nowPlayingLastNonZeroRate = safeRate
    }

    let center = MPNowPlayingInfoCenter.default()
    if var info = center.nowPlayingInfo {
      info[MPNowPlayingInfoPropertyElapsedPlaybackTime] = clampedPos
      info[MPNowPlayingInfoPropertyPlaybackRate] = safeRate
      info[MPNowPlayingInfoPropertyDefaultPlaybackRate] = 1.0
      center.nowPlayingInfo = info
    }
    center.playbackState = safeRate > 0 ? .playing : .paused
  }

  private func pauseAllPlayersImmediately() {
    playersLock.lock()
    let all = Array(players.values)
    playersLock.unlock()
    for p in all {
      p.pause()
    }
  }

  private func anyPlayerPlaying() -> Bool {
    playersLock.lock()
    let all = Array(players.values)
    playersLock.unlock()
    return all.contains { $0.isPlaying() }
  }

  private func ensureSessionActiveOnMain() {
    if sessionActive { return }
    let s = AVAudioSession.sharedInstance()
    do {
      try s.setCategory(.playback, mode: .default, policy: .longFormAudio, options: [])
      try s.setActive(true)
      sessionActive = true
    } catch {
      NSLog("[WoufyFX] audio session activation failed: \(error)")
    }
  }

  private func deactivateAudioSessionForPause() {
    sessionActive = false
    let s = AVAudioSession.sharedInstance()
    try? s.setActive(false, options: .notifyOthersOnDeactivation)
  }

  private func installRemote() {
    enforceLockScreenCommands()
    if !remoteTokens.isEmpty { return }
    let c = MPRemoteCommandCenter.shared()

    c.playCommand.removeTarget(nil)
    c.playCommand.isEnabled = true
    let playToken = c.playCommand.addTarget { [weak self] _ in
      guard let self = self else { return .commandFailed }
      self.ensureSessionActiveOnMain()
      let pos = self.estimatedNowPlayingPosition()
      let rate = self.nowPlayingLastNonZeroRate > 0 ? self.nowPlayingLastNonZeroRate : 1.0
      self.applyNowPlayingPlaybackState(position: pos, rate: rate)
      self.sendEvent("onRemote", ["command": "play"])
      return .success
    }
    remoteTokens.append((c.playCommand, playToken))

    c.pauseCommand.removeTarget(nil)
    c.pauseCommand.isEnabled = true
    let pauseToken = c.pauseCommand.addTarget { [weak self] _ in
      guard let self = self else { return .commandFailed }
      let pos = self.estimatedNowPlayingPosition()
      self.pauseAllPlayersImmediately()
      self.applyNowPlayingPlaybackState(position: pos, rate: 0.0)
      self.deactivateAudioSessionForPause()
      self.sendEvent("onRemote", ["command": "pause"])
      return .success
    }
    remoteTokens.append((c.pauseCommand, pauseToken))

    c.togglePlayPauseCommand.removeTarget(nil)
    c.togglePlayPauseCommand.isEnabled = true
    let toggleToken = c.togglePlayPauseCommand.addTarget { [weak self] _ in
      guard let self = self else { return .commandFailed }
      let pos = self.estimatedNowPlayingPosition()
      if self.nowPlayingRate > 0 {
        self.pauseAllPlayersImmediately()
        self.applyNowPlayingPlaybackState(position: pos, rate: 0.0)
        self.deactivateAudioSessionForPause()
        self.sendEvent("onRemote", ["command": "pause"])
      } else {
        self.ensureSessionActiveOnMain()
        let rate = self.nowPlayingLastNonZeroRate > 0 ? self.nowPlayingLastNonZeroRate : 1.0
        self.applyNowPlayingPlaybackState(position: pos, rate: rate)
        self.sendEvent("onRemote", ["command": "play"])
      }
      return .success
    }
    remoteTokens.append((c.togglePlayPauseCommand, toggleToken))

    func addTrackCmd(_ cmd: MPRemoteCommand, _ name: String) {
      cmd.removeTarget(nil)
      cmd.isEnabled = true
      let token = cmd.addTarget { [weak self] _ in
        self?.sendEvent("onRemote", ["command": name])
        return .success
      }
      remoteTokens.append((cmd, token))
    }
    addTrackCmd(c.nextTrackCommand, "next")
    addTrackCmd(c.previousTrackCommand, "previous")

    c.changePlaybackPositionCommand.removeTarget(nil)
    c.changePlaybackPositionCommand.isEnabled = true
    let seekToken = c.changePlaybackPositionCommand.addTarget { [weak self] event in
      guard let self = self, let e = event as? MPChangePlaybackPositionCommandEvent else {
        return .commandFailed
      }
      self.applyNowPlayingPlaybackState(position: e.positionTime, rate: self.nowPlayingRate)
      self.sendEvent("onRemote", ["command": "seek", "position": e.positionTime])
      return .success
    }
    remoteTokens.append((c.changePlaybackPositionCommand, seekToken))

    interruptionObserver = NotificationCenter.default.addObserver(
      forName: AVAudioSession.interruptionNotification,
      object: nil,
      queue: .main
    ) { [weak self] note in
      guard
        let self = self,
        let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
        let type = AVAudioSession.InterruptionType(rawValue: raw)
      else { return }
      if type == .began {
        self.wasPlayingBeforeInterruption = self.nowPlayingRate > 0 || self.anyPlayerPlaying()
        self.sessionActive = false
        self.pauseAllPlayersImmediately()
        self.applyNowPlayingPlaybackState(position: self.estimatedNowPlayingPosition(), rate: 0.0)
        self.sendEvent("onRemote", ["command": "interruption_pause"])
      } else if type == .ended {
        let shouldResume = self.wasPlayingBeforeInterruption
        self.wasPlayingBeforeInterruption = false
        let optRaw = note.userInfo?[AVAudioSessionInterruptionOptionKey] as? UInt ?? 0
        if shouldResume && AVAudioSession.InterruptionOptions(rawValue: optRaw).contains(.shouldResume) {
          self.ensureSessionActiveOnMain()
          let rate = self.nowPlayingLastNonZeroRate > 0 ? self.nowPlayingLastNonZeroRate : 1.0
          self.applyNowPlayingPlaybackState(position: self.estimatedNowPlayingPosition(), rate: rate)
          self.sendEvent("onRemote", ["command": "interruption_play"])
        }
      }
    }

    routeChangeObserver = NotificationCenter.default.addObserver(
      forName: AVAudioSession.routeChangeNotification,
      object: nil,
      queue: .main
    ) { [weak self] note in
      guard
        let self = self,
        let raw = note.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt,
        let reason = AVAudioSession.RouteChangeReason(rawValue: raw),
        reason == .oldDeviceUnavailable
      else { return }
      self.pauseAllPlayersImmediately()
      self.applyNowPlayingPlaybackState(position: self.estimatedNowPlayingPosition(), rate: 0.0)
      self.deactivateAudioSessionForPause()
      self.sendEvent("onRemote", ["command": "pause"])
    }

    mediaResetObserver = NotificationCenter.default.addObserver(
      forName: AVAudioSession.mediaServicesWereResetNotification,
      object: nil,
      queue: .main
    ) { [weak self] _ in
      guard let self = self else { return }
      self.sessionActive = false
      self.playersLock.lock()
      let all = Array(self.players.values)
      self.playersLock.unlock()
      for p in all { p.handleMediaServicesReset() }
      self.applyNowPlayingPlaybackState(position: self.estimatedNowPlayingPosition(), rate: 0.0)
      self.sendEvent("onRemote", ["command": "pause"])
    }
  }

  private func removeRemote() {
    for (cmd, token) in remoteTokens { cmd.removeTarget(token) }
    remoteTokens.removeAll()
    if let o = interruptionObserver {
      NotificationCenter.default.removeObserver(o)
      interruptionObserver = nil
    }
    if let o = routeChangeObserver {
      NotificationCenter.default.removeObserver(o)
      routeChangeObserver = nil
    }
    if let o = mediaResetObserver {
      NotificationCenter.default.removeObserver(o)
      mediaResetObserver = nil
    }
  }
}
