/**
 * Высокоточная оценка темпа (BPM) и сетки битов (фазы) по PCM-семплам.
 * 1) EnvelopeBuilder копит полную энергию и энергию низов (<160 Гц) по блокам HOP = 512 фреймов (≈11.6 мс).
 * 2) onsetOf строит адаптивный полуволновой onset-сигнал (вычитание локального скользящего среднего),
 *    чисто выделяющий удары бочки/рабочего без влияния затяжных синтов и вокала.
 * 3) estimateBpmMulti объединяет автокорреляции нескольких окон трека (взвешенных по ударности)
 *    с проверкой октав (×½ / ×1 / ×2 / ×⅔ / ×3/2) и параболическим уточнением.
 * 4) fitBeatGrid + fitGlobalPhase + scoreGlobalBpm подгоняют глобальную фазово-когерентную сетку битов
 *    по всем окнам трека с суб-хоповой точностью (~1 мс).
 */
export const HOP = 512;

export class EnvelopeBuilder {
  readonly energies: number[] = [];
  /** энергия низов (<≈160 Гц): бочка/бас — по ним точнее всего определяется положение бита */
  readonly lows: number[] = [];
  totalFrames = 0;
  private acc = 0;
  private accLow = 0;
  private n = 0;
  private lp1 = 0;
  private lp2 = 0;
  private readonly alpha: number;

  constructor(sampleRate = 44100) {
    this.alpha = 1 - Math.exp((-2 * Math.PI * 160) / sampleRate);
  }

  push(frames: number[]) {
    const a = this.alpha;
    for (let i = 0; i < frames.length; i++) {
      const v = frames[i];
      this.lp1 += a * (v - this.lp1);
      this.lp2 += a * (this.lp1 - this.lp2);
      this.acc += v * v;
      this.accLow += this.lp2 * this.lp2;
      this.n++;
      if (this.n === HOP) {
        this.energies.push(this.acc / HOP);
        this.lows.push(this.accLow / HOP);
        this.acc = 0;
        this.accLow = 0;
        this.n = 0;
      }
    }
    this.totalFrames += frames.length;
  }
}

export interface BpmEstimate {
  bpm: number;
  confidence: number; // 0..1+
}

export interface OnsetWindow {
  onset: Float32Array;
  dt: number;
  /** время начала первого хопа окна в треке, сек */
  c: number;
  /** вес окна (ударность / контрастность) */
  weight?: number;
}

/* ───────────── Onset-сигнал ───────────── */

/**
 * Адаптивный onset-сигнал: положительный прирост лог-энергии минус локальное скользящее среднее
 * (окно ~0.35 с), полуволновое выпрямление и RMS-нормировка.
 */
export function onsetOf(energies: number[]): Float32Array {
  const n = energies.length;
  const out = new Float32Array(n);
  if (n === 0) return out;

  const raw = new Float32Array(n);
  let prev = Math.log(1 + 1000 * energies[0]);
  for (let i = 1; i < n; i++) {
    const cur = Math.log(1 + 1000 * energies[i]);
    raw[i] = Math.max(0, cur - prev);
    prev = cur;
  }

  // Скользящее среднее через префиксную сумму (радиус 15 хопов ≈ ±175 мс)
  const rad = 15;
  const pref = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) pref[i + 1] = pref[i] + raw[i];

  let sqSum = 0;
  for (let i = 0; i < n; i++) {
    const lo = Math.max(0, i - rad);
    const hi = Math.min(n, i + rad + 1);
    const localMean = (pref[hi] - pref[lo]) / (hi - lo);
    const v = Math.max(0, raw[i] - localMean * 0.85);
    out[i] = v;
    sqSum += v * v;
  }

  const rms = Math.sqrt(sqSum / n) || 1;
  for (let i = 0; i < n; i++) out[i] /= rms;
  return out;
}

/** Смесь двух onset-сигналов: низы (вес 0.72) задают удар бочки, полный спектр (0.28) — рабочий/хэт */
export function mixedOnset(energies: number[], lows: number[]): Float32Array {
  const full = onsetOf(energies);
  const low = onsetOf(lows);
  const out = new Float32Array(full.length);
  for (let i = 0; i < out.length; i++) out[i] = 0.72 * low[i] + 0.28 * full[i];
  return out;
}

/** Оценка «ударности» окна (выше у припева/дропа, ниже у тихого интро/ямы) */
export function windowPercussiveness(onset: Float32Array): number {
  const n = onset.length;
  if (n < 64) return 0;
  let peaks = 0;
  let sum = 0;
  for (let i = 1; i < n - 1; i++) {
    const v = onset[i];
    sum += v;
    if (v > 1.8 && v >= onset[i - 1] && v >= onset[i + 1]) peaks++;
  }
  const density = peaks / (n / 86); // пиков в секунду (~86 хопов/с)
  if (density < 0.4) return 0.1;
  return Math.min(3.0, Math.max(0.2, (sum / n) * Math.min(2.5, density)));
}

/* ───────────── Оценка BPM (автокорреляция + гармоники + проверка октав) ───────────── */

function computeAutocorr(onset: Float32Array, dt: number): { ac: Float32Array; maxLag: number } {
  const n = onset.length;
  // Убираем среднее перед автокорреляцией
  const centered = new Float32Array(n);
  let mean = 0;
  for (let i = 0; i < n; i++) mean += onset[i];
  mean /= n;
  let varSum = 0;
  for (let i = 0; i < n; i++) {
    const v = onset[i] - mean;
    centered[i] = v;
    varSum += v * v;
  }
  const norm = varSum / n || 1;

  const maxLag = Math.min(n - 2, Math.ceil((60 / 55) / dt) * 6 + 2);
  const ac = new Float32Array(maxLag + 1);
  for (let lag = 1; lag <= maxLag; lag++) {
    let s = 0;
    const len = n - lag;
    for (let i = lag; i < n; i++) s += centered[i] * centered[i - lag];
    ac[lag] = s / (len * norm);
  }
  return { ac, maxLag };
}

function acInterp(ac: Float32Array, maxLag: number, lag: number): number {
  const l0 = Math.floor(lag);
  if (l0 < 1 || l0 + 1 > maxLag) return 0;
  const f = lag - l0;
  return ac[l0] * (1 - f) + ac[l0 + 1] * f;
}

/** Приор темпа: гауссиан в лог-пространстве вокруг 124 BPM */
function tempoPrior(bpm: number): number {
  return Math.exp(-0.5 * (Math.log(bpm / 124) / 0.38) ** 2);
}

/**
 * Многооконная оценка BPM: объединяет автокорреляции нескольких участков трека.
 * Тихие вступления и ямы получают малый вес, а припевы/дропы определяют точный темп.
 */
export function estimateBpmMulti(windows: OnsetWindow[]): BpmEstimate | null {
  const prepared: { ac: Float32Array; maxLag: number; dt: number; w: number }[] = [];
  for (const win of windows) {
    if (win.onset.length < Math.ceil(6 / win.dt)) continue;
    const { ac, maxLag } = computeAutocorr(win.onset, win.dt);
    const w = win.weight ?? windowPercussiveness(win.onset);
    prepared.push({ ac, maxLag, dt: win.dt, w });
  }
  if (prepared.length === 0) return null;

  const totalW = prepared.reduce((acc, p) => acc + p.w, 0) || 1;

  const rawComb = (bpm: number): number => {
    let acc = 0;
    for (const p of prepared) {
      const lag = 60 / bpm / p.dt;
      let s = 0;
      let wSum = 0;
      for (let k = 1; k <= 6; k++) {
        const lk = lag * k;
        if (lk + 1 > p.maxLag) break;
        const wk = 1 / Math.sqrt(k);
        s += acInterp(p.ac, p.maxLag, lk) * wk;
        wSum += wk;
      }
      if (wSum > 0) acc += (s / wSum) * p.w;
    }
    return acc / totalW;
  };

  const scored = (bpm: number): number => rawComb(bpm) * (0.58 + 0.42 * tempoPrior(bpm));

  let bestBpm = 0;
  let bestScore = -Infinity;
  let scoreSum = 0;
  let scoreCount = 0;
  const step = 0.25;

  for (let bpm = 60; bpm <= 200; bpm += step) {
    const sc = scored(bpm);
    scoreSum += Math.max(0, sc);
    scoreCount++;
    if (sc > bestScore) {
      bestScore = sc;
      bestBpm = bpm;
    }
  }
  if (bestScore <= 0 || bestBpm === 0) return null;

  // Проверка октав и триолей (×½, ×2, ×⅔, ×3/2): выбираем темп с лучшим балансом гармоник и приора
  const octaveCandidates = [bestBpm, bestBpm / 2, bestBpm * 2, (bestBpm * 2) / 3, (bestBpm * 3) / 2].filter(
    (b) => b >= 65 && b <= 195
  );
  for (const cand of octaveCandidates) {
    const sc = scored(cand);
    if (sc > bestScore * 1.03) {
      bestScore = sc;
      bestBpm = cand;
    }
  }

  // Параболическое уточнение пика
  const y0 = scored(bestBpm - step);
  const y1 = bestScore;
  const y2 = scored(bestBpm + step);
  const denom = y0 - 2 * y1 + y2;
  const refined = denom < -1e-9 ? bestBpm + (step * (y0 - y2)) / (2 * denom) : bestBpm;

  const avg = scoreSum / Math.max(1, scoreCount);
  return { bpm: Math.round(refined * 100) / 100, confidence: avg > 0 ? bestScore / avg : 0 };
}

/* ───────────── Сетка битов (BPM + фаза) ───────────── */

export interface GridFit {
  bpm: number;
  /** время первого бита в окне (сек от начала окна) */
  offset: number;
  score: number;
}

function smoothOnset(onset: Float32Array): Float32Array {
  const n = onset.length;
  const sm = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const a = onset[Math.max(0, i - 1)];
    const c = onset[Math.min(n - 1, i + 1)];
    sm[i] = 0.2 * a + 0.6 * onset[i] + 0.2 * c;
  }
  return sm;
}

/**
 * Подгонка «гребёнки» битов в одном окне: перебор BPM в [lo, hi] и суб-хоповой фазы.
 */
export function fitBeatGrid(onset: Float32Array, dt: number, lo: number, hi: number, step: number): GridFit | null {
  const n = onset.length;
  if (n < 200) return null;
  const sm = smoothOnset(onset);

  const evalPhase = (period: number, ph: number): number => {
    let s = 0;
    let cnt = 0;
    for (let t = ph; t < n - 1; t += period) {
      const i = Math.floor(t);
      const f = t - i;
      s += sm[i] * (1 - f) + sm[i + 1] * f;
      cnt++;
    }
    return cnt >= 6 ? s / cnt : -Infinity;
  };

  let best: GridFit | null = null;
  const phStep = 0.25;
  for (let bpm = lo; bpm <= hi + 1e-9; bpm += step) {
    const period = 60 / bpm / dt;
    if (period < 8) continue;
    for (let ph = 0; ph < period; ph += phStep) {
      const score = evalPhase(period, ph);
      if (!best || score > best.score) best = { bpm, offset: ph * dt, score };
    }
  }
  if (!best) return null;

  // Параболическое суб-хоповое уточнение фазы вокруг лучшего пика (~0.5 мс точность)
  const period = 60 / best.bpm / dt;
  const bestPh = best.offset / dt;
  const s0 = evalPhase(period, (bestPh - phStep + period) % period);
  const s1 = best.score;
  const s2 = evalPhase(period, (bestPh + phStep) % period);
  const denom = s0 - 2 * s1 + s2;
  if (denom < -1e-9) {
    const delta = (phStep * (s0 - s2)) / (2 * denom);
    const refinedPh = ((bestPh + delta) % period + period) % period;
    best.offset = refinedPh * dt;
  }
  return best;
}

export interface SmoothedWindow {
  sm: Float32Array;
  dt: number;
  c: number;
  weight: number;
}

export function preSmoothWindows(windows: OnsetWindow[]): SmoothedWindow[] {
  return windows.map((w) => ({
    sm: smoothOnset(w.onset),
    dt: w.dt,
    c: w.c,
    weight: w.weight ?? 1,
  }));
}

/**
 * Глобальная фазово-когерентная оценка конкретного BPM по ВСЕМ окнам трека одновременно.
 * Возвращает оптимальную фазу (в секундах, [0, period)) и общий score.
 */
export function fitGlobalPhase(windows: OnsetWindow[] | SmoothedWindow[], bpm: number): { phase: number; score: number } {
  const period = 60 / bpm;
  if (windows.length === 0 || !Number.isFinite(period) || period <= 0) {
    return { phase: 0, score: -Infinity };
  }

  const smoothed: SmoothedWindow[] =
    'sm' in windows[0] ? (windows as SmoothedWindow[]) : preSmoothWindows(windows as OnsetWindow[]);

  const evalGlobal = (phase: number): number => {
    let weightedSum = 0;
    let totalW = 0;
    for (const w of smoothed) {
      const n = w.sm.length;
      if (n < 32) continue;
      // Первый бит >= w.c
      const k0 = Math.ceil((w.c - phase) / period);
      const tEnd = w.c + (n - 1) * w.dt;
      let s = 0;
      let cnt = 0;
      for (let t = phase + k0 * period; t < tEnd; t += period) {
        const idx = (t - w.c) / w.dt;
        const i = Math.floor(idx);
        if (i < 0 || i + 1 >= n) continue;
        const f = idx - i;
        s += w.sm[i] * (1 - f) + w.sm[i + 1] * f;
        cnt++;
      }
      if (cnt >= 4) {
        weightedSum += (s / cnt) * w.weight;
        totalW += w.weight;
      }
    }
    return totalW > 0 ? weightedSum / totalW : -Infinity;
  };

  // Шаг 2 мс по всему периоду + параболическое уточнение до ~0.5 мс
  const step = 0.002;
  let bestPh = 0;
  let bestScore = -Infinity;
  for (let ph = 0; ph < period; ph += step) {
    const sc = evalGlobal(ph);
    if (sc > bestScore) {
      bestScore = sc;
      bestPh = ph;
    }
  }

  const s0 = evalGlobal((bestPh - step + period) % period);
  const s1 = bestScore;
  const s2 = evalGlobal((bestPh + step) % period);
  const denom = s0 - 2 * s1 + s2;
  if (denom < -1e-9) {
    const delta = (step * (s0 - s2)) / (2 * denom);
    bestPh = ((bestPh + delta) % period + period) % period;
    bestScore = Math.max(bestScore, evalGlobal(bestPh));
  }

  return { phase: bestPh, score: bestScore };
}

export const round3 = (v: number) => Math.round(v * 1000) / 1000;
