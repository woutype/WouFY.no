import { Platform } from 'react-native';
import * as Haptics from 'expo-haptics';
import { sampleBus } from './sampleBus';
import { WoufyFX } from '../../modules/woufy-fx';

/**
 * Тактильный отклик под музыку: чёткий, ритмичный, без «грязного жужжания» на вокал.
 *
 * Три чистых слоя:
 *  1. БОЧКА (50–150 Гц flux + привязка к сетке битов): плотный физический удар (`hapticThump` / низкорезкий `hapticTransient`).
 *  2. СУБ-БАС (<95 Гц, непрерывный канал 0): глубокий бархатный гул на дропах и 808-х, приглушается в 0 на 95 мс при ударе бочки,
 *     чтобы каждый удар читался отчётливо.
 *  3. СНЕЙР / ХЛОПОК (1.4–5.2 кГц — выше основного тона вокала, с приоритетом слабых долей 2 и 4): сухой чёткий щелчок.
 */
const HOP = 512;
const SR = 44100;
const HIST = 172; // ≈2 с истории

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

  // состояние детекторов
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
  private fl1 = 0;
  private fl2 = 0;
  private fs1 = 0;
  private fs2 = 0;
  private lastKick = 0;
  private lastSnare = 0;
  private lastChan = 0;
  private recent: number[] = [];
  private recentHead = 0;
  private lvl0 = 0;
  private sent0 = -1;

  // Запасной ритм-движок для Android / без потоковых PCM-семплов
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
    if (on === this.enabled) return;
    this.enabled = on;
    if (on) {
      this.gotRealSamples = false;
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
      this.startBeatFallback();
    } else {
      this.stopBeatFallback();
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

  private startBeatFallback() {
    this.stopBeatFallback();
    this.lastBeatIdx = -1;
    this.lastBeatPos = -1;
    this.lastBeatAt = 0;
    const startedAt = Date.now();

    this.beatTimer = setInterval(() => {
      if (!this.enabled) return;
      if (this.gotRealSamples) return;
      if (Platform.OS !== 'android' && Date.now() - startedAt < 500) return;

      const pos = this.getPos?.();
      if (pos === undefined || !isFinite(pos) || pos <= 0.05) return;
      if (Math.abs(pos - this.lastBeatPos) < 0.005) return;
      this.lastBeatPos = pos;

      const grid = this.getGrid?.();
      const bpm = grid && grid.bpm >= 55 && grid.bpm <= 200 ? grid.bpm : 120;
      const phase = grid ? grid.phase : 0;
      const period = 60 / bpm;

      const beatIdx = Math.floor((pos - phase) / period + 0.05);
      if (beatIdx === this.lastBeatIdx) return;
      this.lastBeatIdx = beatIdx;

      const now = Date.now();
      if (now - this.lastBeatAt < 230) return;
      this.lastBeatAt = now;

      const isDownbeat = Math.abs(beatIdx) % 2 === 0;
      if (isDownbeat) {
        if (this.native) {
          try {
            WoufyFX!.hapticThump(0.82);
          } catch {
            Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Heavy).catch(() => {});
          }
        } else {
          Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Heavy).catch(() => {});
        }
      } else {
        if (this.native) {
          try {
            WoufyFX!.hapticTransient(0.55, 0.76);
          } catch {
            Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {});
          }
        } else {
          Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
        }
      }
    }, 35);
  }

  private stopBeatFallback() {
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
    this.fl1 = this.fl2 = this.fs1 = this.fs2 = 0;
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

  private beatInfo(): { onBeat: boolean; backbeat: boolean; period: number } | null {
    const g = this.getGrid?.();
    const pos = this.getPos?.();
    if (!g || pos === undefined || !isFinite(pos) || g.bpm < 50 || g.bpm > 220) return null;
    const period = 60 / g.bpm;
    const ph = (pos - g.phase) / period;
    const nearest = Math.round(ph);
    const dist = Math.abs(ph - nearest) * period;
    return { onBeat: dist < 0.085, backbeat: Math.abs(nearest) % 2 === 1, period };
  }

  private block(sub: number, low: number, snare: number, all: number) {
    const now = Date.now();

    // Медленный AGC: адаптируется к громкости конкретного трека
    this.refSub = Math.max(this.refSub * 0.9992, sub, 1e-3);
    this.refLow = Math.max(this.refLow * 0.9992, low, 1e-3);
    this.refSnare = Math.max(this.refSnare * 0.9992, snare, 1e-3);
    this.refAll = Math.max(this.refAll * 0.9992, all, 1e-3);

    this.shortAll += (all - this.shortAll) * 0.025;
    this.longAll += (all - this.longAll) * 0.0018;
    const dyn = Math.max(0.4, Math.min(1.45, this.shortAll / Math.max(this.longAll, 1e-4)));

    const relSub = sub / this.refSub;
    const relLow = low / this.refLow;
    const relSnare = snare / this.refSnare;
    const quiet = all / this.refAll < 0.08;

    const lg = (x: number) => Math.log(1 + 420 * x);
    const lLow = lg(low);
    const lSnare = lg(snare);
    const fLow = Math.max(0, lLow - this.prevLow);
    const fSnare = Math.max(0, lSnare - this.prevSnare);
    this.prevLow = lLow;
    this.prevSnare = lSnare;
    this.fLow.push(fLow);
    this.fSnare.push(fSnare);

    // Лимитер плотности событий (защита от сплошной вибрации на плотном миксе)
    while (this.recentHead < this.recent.length && now - this.recent[this.recentHead] >= 1000) {
      this.recentHead++;
    }
    if (this.recentHead > 0 && this.recentHead >= this.recent.length) {
      this.recent.length = 0;
      this.recentHead = 0;
    } else if (this.recentHead > 32) {
      this.recent.splice(0, this.recentHead);
      this.recentHead = 0;
    }
    const recentCount = this.recent.length - this.recentHead;
    const density = 1 + Math.max(0, recentCount - 4) * 0.22;

    if (this.fLow.n > 22 && !quiet) {
      const bi = this.beatInfo();

      // ── 1. БОЧКА: чистый локальный пик низкочастотного фронта, притянутый к сетке битов ──
      const mL = this.fLow.mean();
      const sL = this.fLow.sd(mL);
      const thrK = (mL + 1.55 * sL + 0.03) * density;
      const isKickPeak = this.fl1 > thrK && this.fl1 >= this.fl2 && this.fl1 > fLow;
      const minGap = bi ? Math.max(180, bi.period * 1000 * 0.48) : 210;
      if (isKickPeak && relLow > 0.36 && now - this.lastKick > minGap) {
        const strength = (this.fl1 - mL) / (sL + 1e-6);
        const allowed = !bi || bi.onBeat || strength > 2.8;
        if (allowed) {
          this.lastKick = now;
          this.recent.push(now);
          this.kick(strength, relLow, dyn);
        }
      }

      // ── 2. СНЕЙР / ХЛОПОК: острый пик в 1.4–5.2 кГц (не реагирует на обычный вокал), приоритет долям 2 и 4 ──
      const mS = this.fSnare.mean();
      const sS = this.fSnare.sd(mS);
      const thrS = (mS + 2.2 * sS + 0.045) * density * (bi && !bi.backbeat ? 1.35 : 0.92);
      const isSnarePeak = this.fs1 > thrS && this.fs1 >= this.fs2 && this.fs1 > fSnare;
      if (isSnarePeak && relSnare > 0.42 && now - this.lastSnare > 290 && now - this.lastKick > 85) {
        this.lastSnare = now;
        this.recent.push(now);
        this.snare(Math.min(1, 0.5 + relSnare * 0.42) * Math.min(1.15, 0.72 + dyn * 0.28));
      }
    }
    this.fl2 = this.fl1;
    this.fl1 = fLow;
    this.fs2 = this.fs1;
    this.fs1 = fSnare;

    // ── 3. Глубокий суб-бас (<95 Гц): бархатный гул только на мощном басе/808, с полным дакингом под удар бочки ──
    this.envSub += (relSub - this.envSub) * (relSub > this.envSub ? 0.45 : 0.12);
    if (this.native && now - this.lastChan > 24) {
      this.lastChan = now;
      const duck = now - this.lastKick < 95 ? 0.0 : 1.0;
      const rawSub = quiet ? 0 : Math.pow(Math.max(0, this.envSub - 0.42) / 0.58, 1.45) * 0.58 * Math.min(1.2, dyn) * duck;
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
        if (strength > 3.1 && rel > 0.56) WoufyFX!.hapticThump(Math.min(1, 0.65 + power * 0.35));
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
