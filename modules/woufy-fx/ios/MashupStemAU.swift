import AVFoundation
import AudioToolbox
import Foundation

/// Состояние частотно-селективного Mid/Side изолятора (выделение вокала или подавление вокала с сохранением бита).
/// Хранится в обычной C-совместимой структуре за UnsafeMutablePointer — 0 аллокаций и 0 ARC в real-time аудиопотоке.
private struct StemDSPState {
  var vocalTarget: Float = 0
  var beatTarget: Float = 0
  var vocalCur: Float = 0
  var beatCur: Float = 0
  var alphaLow: Float = 0.0308   // 220 Гц @ 44.1 кГц
  var alphaHigh: Float = 0.495   // 4800 Гц @ 44.1 кГц
  var lpL1: Float = 0
  var lpL2: Float = 0
  var lpR1: Float = 0
  var lpR2: Float = 0
  var midL: Float = 0
  var midR: Float = 0
}

private struct SendableDSPBox: @unchecked Sendable {
  let ptr: UnsafeMutablePointer<StemDSPState>
}

/// Real-time AUv3 эффект для мэшап-склейки:
///  • vocalIsolate (0…1): вырезает низы (<220 Гц) и стерео-инструменты (Side), оставляя центральный голос (Mid 220 Гц–4.8 кГц).
///  • beatIsolate  (0…1): сохраняет 100% бочки/суб-баса (<220 Гц), хэты (>4.8 кГц) и стерео-инструменты (Side),
///    подавляя центральный вокал (Mid 220 Гц–4.8 кГц) на −24 дБ.
final class MashupStemAU: AUAudioUnit, @unchecked Sendable {
  static let componentDescription = AudioComponentDescription(
    componentType: kAudioUnitType_Effect,
    componentSubType: 0x6D736870, // 'mshp'
    componentManufacturer: 0x57465958, // 'WFYX'
    componentFlags: 0,
    componentFlagsMask: 0
  )

  private static let registeredOnce: Bool = {
    AUAudioUnit.registerSubclass(
      MashupStemAU.self,
      as: componentDescription,
      name: "WouFY Mashup Stem Isolator",
      version: 1
    )
    return true
  }()

  static func ensureRegistered() {
    _ = registeredOnce
  }

  private var _inputBusses: AUAudioUnitBusArray!
  private var _outputBusses: AUAudioUnitBusArray!
  private let dspState: UnsafeMutablePointer<StemDSPState>

  override init(componentDescription: AudioComponentDescription, options: AudioComponentInstantiationOptions = []) throws {
    let ptr = UnsafeMutablePointer<StemDSPState>.allocate(capacity: 1)
    ptr.initialize(to: StemDSPState())
    self.dspState = ptr

    guard let fmt = AVAudioFormat(standardFormatWithSampleRate: 44100.0, channels: 2) else {
      ptr.deallocate()
      throw NSError(domain: "WoufyFX", code: 500, userInfo: nil)
    }
    let inBus = try AUAudioUnitBus(format: fmt)
    let outBus = try AUAudioUnitBus(format: fmt)

    try super.init(componentDescription: componentDescription, options: options)

    _inputBusses = AUAudioUnitBusArray(audioUnit: self, busType: .input, busses: [inBus])
    _outputBusses = AUAudioUnitBusArray(audioUnit: self, busType: .output, busses: [outBus])
  }

  deinit {
    dspState.deinitialize(count: 1)
    dspState.deallocate()
  }

  override var inputBusses: AUAudioUnitBusArray { _inputBusses }
  override var outputBusses: AUAudioUnitBusArray { _outputBusses }
  override var canProcessInPlace: Bool { true }

  func setMashupMode(vocalIsolate: Float, beatIsolate: Float) {
    dspState.pointee.vocalTarget = max(0, min(1, vocalIsolate))
    dspState.pointee.beatTarget = max(0, min(1, beatIsolate))
  }

  override func allocateRenderResources() throws {
    try super.allocateRenderResources()
    let sr = Float(max(8000.0, outputBusses[0].format.sampleRate))
    dspState.pointee.alphaLow = 1.0 - exp(-2.0 * Float.pi * 220.0 / sr)
    dspState.pointee.alphaHigh = 1.0 - exp(-2.0 * Float.pi * 4800.0 / sr)
    dspState.pointee.lpL1 = 0
    dspState.pointee.lpL2 = 0
    dspState.pointee.lpR1 = 0
    dspState.pointee.lpR2 = 0
    dspState.pointee.midL = 0
    dspState.pointee.midR = 0
  }

  override var internalRenderBlock: AUInternalRenderBlock {
    let box = SendableDSPBox(ptr: self.dspState)
    return { actionFlags, timestamp, frameCount, _, outputData, _, pullInputBlock in
      let st = box.ptr
      guard let pull = pullInputBlock else { return kAudioUnitErr_NoConnection }
      var pullFlags = AudioUnitRenderActionFlags(rawValue: 0)
      let status = pull(&pullFlags, timestamp, frameCount, 0, outputData)
      if status != noErr { return status }

      let vTgt = st.pointee.vocalTarget
      let bTgt = st.pointee.beatTarget
      if vTgt < 0.001 && bTgt < 0.001 && st.pointee.vocalCur < 0.001 && st.pointee.beatCur < 0.001 {
        if st.pointee.vocalCur != 0 || st.pointee.beatCur != 0 || st.pointee.lpL1 != 0 || st.pointee.lpR1 != 0 {
          st.pointee.vocalCur = 0
          st.pointee.beatCur = 0
          st.pointee.lpL1 = 0
          st.pointee.lpL2 = 0
          st.pointee.lpR1 = 0
          st.pointee.lpR2 = 0
          st.pointee.midL = 0
          st.pointee.midR = 0
        }
        return noErr
      }

      let abl = UnsafeMutableAudioBufferListPointer(outputData)
      if abl.count < 2 { return noErr }
      guard
        let left = abl[0].mData?.assumingMemoryBound(to: Float.self),
        let right = abl[1].mData?.assumingMemoryBound(to: Float.self)
      else { return noErr }

      let aLow = st.pointee.alphaLow
      let aHigh = st.pointee.alphaHigh
      var lpL1 = st.pointee.lpL1
      var lpL2 = st.pointee.lpL2
      var lpR1 = st.pointee.lpR1
      var lpR2 = st.pointee.lpR2
      var midL = st.pointee.midL
      var midR = st.pointee.midR
      var vCur = st.pointee.vocalCur
      var bCur = st.pointee.beatCur

      let count = Int(frameCount)
      for i in 0..<count {
        vCur += (vTgt - vCur) * 0.0025
        bCur += (bTgt - bCur) * 0.0025

        let l = left[i]
        let r = right[i]

        // 1. Отделяем низы (<220 Гц — бочка и суб-бас)
        lpL1 += aLow * (l - lpL1)
        lpL2 += aLow * (lpL1 - lpL2)
        lpR1 += aLow * (r - lpR1)
        lpR2 += aLow * (lpR1 - lpR2)
        let lowL = lpL2
        let lowR = lpR2

        // 2. Разделяем остаток на вокальную полосу (220 Гц – 4.8 кГц) и воздух/хэты (>4.8 кГц)
        let hiL = l - lowL
        let hiR = r - lowR
        midL += aHigh * (hiL - midL)
        midR += aHigh * (hiR - midR)
        let airL = hiL - midL
        let airR = hiR - midR

        // 3. Mid/Side разложение вокальной полосы: Mid = центр (голос), Side = стерео-инструменты
        let m = (midL + midR) * 0.5
        let s = (midL - midR) * 0.5

        let lowGain = (1.0 - vCur) * (1.0 + 0.10 * bCur)
        let midCenterGain = (1.0 + 0.22 * vCur) * (1.0 - 0.94 * bCur)
        let midSideGain = (1.0 - 0.88 * vCur) * (1.0 + 0.28 * bCur)
        let airGain = (1.0 - 0.55 * vCur) * (1.0 + 0.08 * bCur)

        let procMid = m * midCenterGain
        let procSide = s * midSideGain

        var outL = lowL * lowGain + (procMid + procSide) + airL * airGain
        var outR = lowR * lowGain + (procMid - procSide) + airR * airGain

        // Мягкий лимитер от клиппинга
        if outL > 0.95 || outL < -0.95 { outL = tanh(outL) }
        if outR > 0.95 || outR < -0.95 { outR = tanh(outR) }

        left[i] = outL
        right[i] = outR
      }

      st.pointee.lpL1 = lpL1
      st.pointee.lpL2 = lpL2
      st.pointee.lpR1 = lpR1
      st.pointee.lpR2 = lpR2
      st.pointee.midL = midL
      st.pointee.midR = midR
      st.pointee.vocalCur = vCur
      st.pointee.beatCur = bCur
      return noErr
    }
  }
}
