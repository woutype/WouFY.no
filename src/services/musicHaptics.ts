import { Platform } from 'react-native';
import * as Haptics from 'expo-haptics';
import { sampleBus } from './sampleBus';
import { WoufyFX } from '../../modules/woufy-fx';
import { isAppActive, onAppActiveChange } from './appActive';

/**
 * Тактильный отклик под музыку без 200 мс отставания:
 *
 * Почему раньше было отставание ~180–200 мс:
 *   AVAudioEngine tap на iOS отдаёт буферы пачками по ~4096 семплов (~93 мс) + мост JS + задержка Taptic Engine.
 *
 * Как работает сейчас (0 мс ощутимого отставания):
 *  • Когда у трека известна сетка битов (BPM + фаза), точный момент удара берётся напрямую из `getPosition()`
 *    с опережением +28 мс (компенсация раскрутки Taptic Engine), а реальные аудио-семплы из `sampleBus`
 *    управляют силой удара и тишиной (на тихих интро/ямах без баса вибрация молчит, на дропах бьёт мощно).
 *  • Если сетки битов ещё нет, работает мгновенный PCM-детектор бочки и снейра без лишней задержки.
 *  • Суб-бас (<95 Гц) плавно ведёт непрерывный канал 0 с дакингом под каждый удар бочки.
 */
const HOP = 512;
const SR = 44100;
const HIST = 172;
/** Опережение запуска вибрации (сек), компенсирующее задержку JS→Swift→Taptic Engine */
const HAPTIC_LEAD_SEC = 0.028;

interface Grid {
  bpm: number;
  phase: number;
}

class Stat {
  private buf = new Float64Array(HIST);
  private head = 0;
  private count = 0;
  private sum = 0;
  private sumSq = 0;

  push(v: number) {
    if (this.count === HIST) {
      const old = this.buf[this.head];
      this.sum -= old;
      this.sumSq -= old * old;
    } else {
      this.count++;
    }
    this.buf[this.head] = v;
    this.sum += v;
    this.sumSq += v * v;
    this.head = (this.head + 1) % HIST;
  }
  get n() {
    return this.count;
  }
  mean() {
    return this.count ? this.sum / this.count : 0;
  }
  sd(m = this.mean()) {
    if (!this.count) return 0;
    return Math.sqrt(Math.max(0, this.sumSq / this.count - m * m));
  }
}

class MusicHaptics {
  private unsub: (() => void) | null = null;
  private appUnsub: (() => void) | null = null;
  private desiredEnabled = false;
  private enabled = false;
  private native = false;
  private getPos: (() => number) | null = null;
  private getGrid: (() => Grid | undefined) | null = null;

  // фильтры: суб-бас (<95 Гц), бочка (<150 Гц), снейр/хлопок (1.4–5.2 кГц)
  private subA = 1 - Math.exp((-2 * Math.PI * 95) / SR);
  private lowA = 1 - Math.exp((-2 * Math.PI * 150) / SR);
  private snLoA = 1 - Math.exp((-2 * Math.PI * 1400) / SR);
  private snHiA = 1 - Math.exp((-2 * Math.PI * 5200) / SR);
  private sub1 = 0;
  private sub2 = 0;
  private lp1 = 0;
  private lp2 = 0;
  private snLo = 0;
  private snHi = 0;
  private n = 0;
  private accSub = 0;
  private accLow = 0;
  private accSnare = 0;
  private accAll = 0;

  // состояние детекторов и живых уровней энергии (для модуляции и гейтинга бит-часов)
  private prevLow = 0;
  private prevSnare = 0;
  private fLow = new Stat();
  private fSnare = new Stat();
  private refSub = 1e-3;
  private refLow = 1e-3;
  private refSnare = 1e-3;
  private refAll = 1e-3;
  private shortAll = 0;
  private longAll = 1e-3;
  private envSub = 0;
  private liveRelLow = 0.6;
  private liveRelSnare = 0.5;
  private liveDyn = 1.0;
  private liveQuiet = false;
  private lastKick = 0;
  private lastSnare = 0;
  private lastChan = 0;
  private recent: number[] = [];
  private recentHead = 0;
  private lvl0 = 0;
  private sent0 = -1;

  // Высокоточные бит-часы (20 мс) с опережением HAPTIC_LEAD_SEC — 0 мс отставания при известной сетке битов
  private beatTimer: ReturnType<typeof setInterval> | null = null;
  private lastBeatIdx = -1;
  private lastBeatPos = -1;
  private lastBeatAt = 0;
  private gotRealSamples = false;

  configure(opts: { getPosition?: () => number; getGrid?: () => Grid | undefined }) {
    if (opts.getPosition) this.getPos = opts.getPosition;
    if (opts.getGrid) this.getGrid = opts.getGrid;
  }

  setEnabled(on: boolean) {
    this.desiredEnabled = on;
    if (on && !this.appUnsub) {
      this.appUnsub = onAppActiveChange((active) => {
        this.applyRunningState(this.desiredEnabled && active);
      });
    } else if (!on && this.appUnsub) {
      this.appUnsub();
      this.appUnsub = null;
    }
    this.applyRunningState(on && isAppActive());
  }

  private applyRunningState(on: boolean) {
    if (on === this.enabled) return;
    this.enabled = on;
    if (on) {
      this.gotRealSamples = false;
      this.liveQuiet = false;
      this.liveRelLow = 0.6;
      this.liveRelSnare = 0.5;
      this.liveDyn = 1.0;
      try {
        this.native = Boolean(WoufyFX && WoufyFX.hapticsSupported());
        if (this.native) {
          WoufyFX!.hapticsStart();
          WoufyFX!.hapticChannel(1, 0, 0.8);
        }
      } catch {
        this.native = false;
      }
      if (Platform.OS !== 'android') {
        this.unsub = sampleBus.subscribe((f) => {
          this.gotRealSamples = true;
          this.feed(f);
        });
      }
      this.startBeatClock();
    } else {
      this.stopBeatClock();
      this.unsub?.();
      this.unsub = null;
      this.reset();
      try {
        if (this.native) {
          WoufyFX!.hapticChannel(0, 0, 0.15);
          WoufyFX!.hapticChannel(1, 0, 0.8);
          WoufyFX!.hapticsStop();
        }
      } catch {
        /* ignore */
      }
    }
  }

  /**
   * Высокоточный ритм-движок с опережением +28 мс:
   *  • Если известна сетка битов (BPM + фаза) — бьёт строго в долю с нулевым отставанием,
   *    а силу и наличие удара берёт из живого анализа баса/энергии трека (в тишине и на ямах молчит).
   *  • На Android / без PCM-потока работает автономно по сетке битов.
   */
  private startBeatClock() {
    this.stopBeatClock();
    this.lastBeatIdx = -1;
    this.lastBeatPos = -1;
    this.lastBeatAt = 0;

    this.beatTimer = setInterval(() => {
      if (!this.enabled) return;
      const grid = this.getGrid?.();
      const hasValidGrid = Boolean(grid && grid.bpm >= 55 && grid.bpm <= 210);

      // На iOS при отсутствии сетки битов работает PCM-детектор в block(); при наличии сетки — бьём отсюда без лага
      if (Platform.OS !== 'android' && this.gotRealSamples && !hasValidGrid) return;

      const pos = this.getPos?.();
      if (pos === undefined || !isFinite(pos) || pos <= 0.04) return;
      if (Math.abs(pos - this.lastBeatPos) < 0.002) return;
      // При перемотке назад сбрасываем индекс доли
      if (pos < this.lastBeatPos - 0.5) this.lastBeatIdx = -1;
      this.lastBeatPos = pos;

      const bpm = hasValidGrid ? grid!.bpm : 120;
      const phase = hasValidGrid ? grid!.phase : 0;
      const period = 60 / bpm;

      const leadPos = pos + HAPTIC_LEAD_SEC;
      const beatIdx = Math.floor((leadPos - phase) / period);
      if (beatIdx <= this.lastBeatIdx) return;
      this.lastBeatIdx = beatIdx;

      const now = Date.now();
      if (now - this.lastBeatAt < Math.max(170, period * 1000 * 0.45)) return;

      // Если на iOS идут реальные аудио-семплы — проверяем, не тихий ли сейчас куплет/интро без баса
      if (this.gotRealSamples) {
        if (this.liveQuiet) return;
        if (this.liveRelLow < 0.24 && this.liveRelSnare < 0.30) return;
      }

      this.lastBeatAt = now;
      const isDownbeat = Math.abs(beatIdx) % 2 === 0;
      if (isDownbeat) {
        this.lastKick = now;
        const rel = this.gotRealSamples ? this.liveRelLow : 0.72;
        const dyn = this.gotRealSamples ? this.liveDyn : 1.0;
        this.kick(rel > 0.52 ? 3.5 : 2.5, rel, dyn);
      } else {
        this.lastSnare = now;
        const relS = this.gotRealSamples ? Math.max(this.liveRelSnare, this.liveRelLow * 0.75) : 0.65;
        const dyn = this.gotRealSamples ? this.liveDyn : 1.0;
        this.snare(Math.min(1, 0.48 + relS * 0.45) * Math.min(1.15, 0.72 + dyn * 0.28));
      }
    }, 20);
  }

  private stopBeatClock() {
    if (this.beatTimer) {
      clearInterval(this.beatTimer);
      this.beatTimer = null;
    }
  }

  private reset() {
    this.sub1 = this.sub2 = this.lp1 = this.lp2 = this.snLo = this.snHi = 0;
    this.n = 0;
    this.accSub = this.accLow = this.accSnare = this.accAll = 0;
    this.prevLow = this.prevSnare = 0;
    this.fLow = new Stat();
    this.fSnare = new Stat();
    this.envSub = 0;
    this.recent = [];
    this.recentHead = 0;
    this.lvl0 = 0;
    this.sent0 = -1;
    this.lastBeatIdx = -1;
    this.lastBeatPos = -1;
  }

  private feed(frames: ArrayLike<number>) {
    for (let i = 0; i < frames.length; i++) {
      const v = frames[i];
      this.sub1 += this.subA * (v - this.sub1);
      this.sub2 += this.subA * (this.sub1 - this.sub2);
      this.lp1 += this.lowA * (v - this.lp1);
      this.lp2 += this.lowA * (this.lp1 - this.lp2);
      this.snLo += this.snLoA * (v - this.snLo);
      this.snHi += this.snHiA * (v - this.snHi);
      const snare = this.snHi - this.snLo;

      this.accSub += this.sub2 * this.sub2;
      this.accLow += this.lp2 * this.lp2;
      this.accSnare += snare * snare;
      this.accAll += v * v;

      if (++this.n === HOP) {
        this.block(
          Math.sqrt(this.accSub / HOP),
          Math.sqrt(this.accLow / HOP),
          Math.sqrt(this.accSnare / HOP),
          Math.sqrt(this.accAll / HOP)
        );
        this.accSub = this.accLow = this.accSnare = this.accAll = 0;
        this.n = 0;
      }
    }
  }

  private block(sub: number, low: number, snare: number, all: number) {
    const now = Date.now();

    this.refSub = Math.max(this.refSub * 0.9992, sub, 1e-3);
    this.refLow = Math.max(this.refLow * 0.9992, low, 1e-3);
    this.refSnare = Math.max(this.refSnare * 0.9992, snare, 1e-3);
    this.refAll = Math.max(this.refAll * 0.9992, all, 1e-3);

    this.shortAll += (all - this.shortAll) * 0.03;
    this.longAll += (all - this.longAll) * 0.002;
    const dyn = Math.max(0.4, Math.min(1.45, this.shortAll / Math.max(this.longAll, 1e-4)));

    const relSub = sub / this.refSub;
    const relLow = low / this.refLow;
    const relSnare = snare / this.refSnare;
    const quiet = all / this.refAll < 0.08;

    // Обновляем живые уровни энергии для zero-lag бит-часов
    this.liveRelLow += (relLow - this.liveRelLow) * (relLow > this.liveRelLow ? 0.55 : 0.14);
    this.liveRelSnare += (relSnare - this.liveRelSnare) * (relSnare > this.liveRelSnare ? 0.5 : 0.14);
    this.liveDyn = dyn;
    this.liveQuiet = quiet;

    const lg = (x: number) => Math.log(1 + 420 * x);
    const lLow = lg(low);
    const lSnare = lg(snare);
    const fLow = Math.max(0, lLow - this.prevLow);
    const fSnare = Math.max(0, lSnare - this.prevSnare);
    this.prevLow = lLow;
    this.prevSnare = lSnare;
    this.fLow.push(fLow);
    this.fSnare.push(fSnare);

    // Если сетка битов ЕСТЬ — удары бьют точно по бит-часам без лага; PCM-удары нужны только если сетки нет
    const g = this.getGrid?.();
    const hasGrid = Boolean(g && g.bpm >= 55 && g.bpm <= 210);

    if (!hasGrid && this.fLow.n > 20 && !quiet) {
      while (this.recentHead < this.recent.length && now - this.recent[this.recentHead] >= 1000) {
        this.recentHead++;
      }
      if (this.recentHead > 32) {
        this.recent.splice(0, this.recentHead);
        this.recentHead = 0;
      }
      const recentCount = this.recent.length - this.recentHead;
      const density = 1 + Math.max(0, recentCount - 4) * 0.22;

      const mL = this.fLow.mean();
      const sL = this.fLow.sd(mL);
      const thrK = (mL + 1.65 * sL + 0.03) * density;
      if (fLow > thrK && relLow > 0.36 && now - this.lastKick > 210) {
        const strength = (fLow - mL) / (sL + 1e-6);
        this.lastKick = now;
        this.recent.push(now);
        this.kick(strength, relLow, dyn);
      }

      const mS = this.fSnare.mean();
      const sS = this.fSnare.sd(mS);
      const thrS = (mS + 2.2 * sS + 0.045) * density;
      if (fSnare > thrS && relSnare > 0.42 && now - this.lastSnare > 290 && now - this.lastKick > 85) {
        this.lastSnare = now;
        this.recent.push(now);
        this.snare(Math.min(1, 0.5 + relSnare * 0.42) * Math.min(1.15, 0.72 + dyn * 0.28));
      }
    }

    // Непрерывный суб-бас (<95 Гц): бархатный гул на 808/дропах, приглушается на 90 мс под удар бочки
    this.envSub += (relSub - this.envSub) * (relSub > this.envSub ? 0.45 : 0.14);
    if (this.native && now - this.lastChan > 24) {
      this.lastChan = now;
      const duck = now - this.lastKick < 90 ? 0.0 : 1.0;
      const rawSub = quiet ? 0 : Math.pow(Math.max(0, this.envSub - 0.42) / 0.58, 1.45) * 0.55 * Math.min(1.2, dyn) * duck;
      this.lvl0 += (rawSub - this.lvl0) * (rawSub < this.lvl0 ? 0.65 : 0.45);
      try {
        if (Math.abs(this.lvl0 - this.sent0) >= 0.02 || (this.lvl0 < 0.03) !== (this.sent0 < 0.03)) {
          this.sent0 = this.lvl0;
          WoufyFX!.hapticChannel(0, this.lvl0, 0.08 + 0.12 * (1 - Math.min(1, this.envSub)));
        }
      } catch {
        /* ignore */
      }
    }
  }

  private kick(strength: number, rel: number, dyn: number) {
    const power = Math.max(0, Math.min(1, (0.48 + rel * 0.52) * Math.min(1.2, 0.68 + dyn * 0.32)));
    if (this.native) {
      try {
        if (strength > 3.1 && rel > 0.54) WoufyFX!.hapticThump(Math.min(1, 0.65 + power * 0.35));
        else WoufyFX!.hapticTransient(Math.min(1, 0.52 + power * 0.42), 0.24);
      } catch {
        /* ignore */
      }
      return;
    }
    if (strength > 3.6 && rel > 0.65) Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Heavy).catch(() => {});
    else Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {});
  }

  private snare(power: number) {
    if (this.native) {
      try {
        WoufyFX!.hapticTransient(Math.min(1, 0.48 + power * 0.42), 0.76);
      } catch {
        /* ignore */
      }
    } else {
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Rigid).catch(() => {});
    }
  }
}

export const musicHaptics = new MusicHaptics();
