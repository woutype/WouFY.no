/**
 * Математика DJ-склейки. Чистые функции без зависимостей от плеера.
 *
 * Модель:
 *  • за X секунд до конца трека A стартует трек B с громкостью 0;
 *  • громкость A падает 100%→0, B растёт 0→100% — одновременно, за всё время склейки;
 *  • темп: общий «BPM микса» линейно идёт от BPM трека A (например 100) к BPM трека B (115).
 *    A ускоряется до 115, а B стартует с темпом A (100) и сходится к своему родному 115.
 *    В каждый момент оба играют в одном темпе — удары совпадают;
 *  • биты A и B накладываются друг на друга: трек B стартует с собственного бита (по сетке битов),
 *    в момент, когда у A тоже бит (по возможности — начало такта), а во время склейки фазу
 *    постоянно подстраивает «петля захвата» (PLL) в движке.
 */

export interface BeatGrid {
  /** темп сетки, уд/мин */
  bpm: number;
  /** время любого бита в секундах от начала файла (по модулю периода) */
  phase: number;
  /** первый уверенный бит в начале трека (пропуск тишины/интро), сек */
  firstBeatSec?: number;
  /** время дропа / начала вокала трека, сек */
  dropSec?: number;
  /** точное время начала вокала (из синхро-текста или акустического детектора), сек */
  vocalStartSec?: number;
  /** true — vocalStartSec получен из синхронизированного текста */
  vocalFromLyrics?: boolean;
}

export interface TrackTempo {
  bpm?: number;
  grid?: BeatGrid;
}

export interface MashupTiming {
  /** тихий вход B (захват фазы PLL/seek) */
  pLock: number;
  /** конец быстрого среза бита A и выхода бита B (2 такта / ≤4 с) */
  pBeatSwapEnd: number;
  /** начало плавного ухода голоса A (за 1 такт до pClear) */
  pVocalOutStart: number;
  /** момент полной тишины трека A (ровно за 1 полный такт до дропа/вокала B!) */
  pClear: number;
  /** момент полного раскрытия трека B (3/4 финального соло-такта перед дропом/вокалом) */
  pBeatOpenEnd: number;
}

export interface MixPlan {
  /** Подгон темпа возможен (известны оба BPM) */
  tempo: boolean;
  /** BPM трека A */
  bpmA: number;
  /** целевой BPM микса (родной BPM трека B, при необходимости ×½ / ×2 — ближайший к A) */
  targetBpm: number;
  /** множитель, на который пришлось умножить BPM трека B (0.5 / 1 / 2) */
  factorB: number;
  /** средняя скорость A за всю склейку [0, 1] */
  avgRateA: number;
  /** средняя скорость A на активном участке [0, pClear], где трек A реально заканчивается */
  avgRateAActive: number;
  /** известны сетки обоих треков → можно накладывать бит на бит */
  beatSync: boolean;
  periodA: number;
  phaseA: number;
  periodB: number;
  phaseB: number;
  /** длительность одного такта (4 бита) трека B в файловом времени, сек */
  barSecB: number;
  /** позиция в треке B (сек), с которой он стартует — на своём бите */
  bStartPos: number;
  /** оптимальная длительность мэшапа (реальное время, сек), гарантирующая 0 столкновений вокала */
  mashupDurationSec?: number;
  /** тактовые точки фаз мэшап-склейки (всегда 1 полный такт зазора до вокала B) */
  mashupTiming?: MashupTiming;
  /** целевое файловое время начала вокала/дропа в треке B, сек */
  vocalStartB?: number;
  /** true, если вокал B входит раньше чем через (1 такт + 3 с) после firstBeatSec — используем короткий чистый переход */
  mashupShortFade?: boolean;
}

const MAX_TEMPO_SHIFT = 1.38; // дальше «подгонять» бессмысленно: питч уезжает слишком сильно
const MAX_MASHUP_SHIFT = 1.45;

const DEFAULT_MASHUP_TIMING: MashupTiming = {
  pLock: 0.03,
  pBeatSwapEnd: 0.16,
  pVocalOutStart: 0.74,
  pClear: 0.86,
  pBeatOpenEnd: 0.965,
};

function computeMashupTiming(D: number, pClear: number, tBarReal: number): MashupTiming {
  const safeD = Math.max(2, D);
  const pLock = Math.min(0.05, 0.45 / safeD);
  const beatSwapSec = clamp(2 * tBarReal, 1.5, 4.0);
  const pBeatSwapEnd = Math.min(pClear * 0.35, pLock + beatSwapSec / safeD);
  const pVocalOutStart = Math.max(pBeatSwapEnd + 0.08, pClear - Math.min(tBarReal / safeD, 0.22));
  const pBeatOpenEnd = pClear + 0.75 * (1 - pClear);
  return { pLock, pBeatSwapEnd, pVocalOutStart, pClear, pBeatOpenEnd };
}

export function planMix(
  a: TrackTempo,
  b: TrackTempo,
  tempoEnabled: boolean,
  mashup = false,
  userMashupDur = 30,
  fxSpeed = 1,
  durA = 180
): MixPlan {
  const safeFxSpeed = Math.max(0.25, fxSpeed);
  const base: MixPlan = {
    tempo: false,
    bpmA: a.bpm ?? 120,
    targetBpm: b.bpm ?? 120,
    factorB: 1,
    avgRateA: 1,
    avgRateAActive: 1,
    beatSync: false,
    periodA: 0.5,
    phaseA: 0,
    periodB: 0.5,
    phaseB: 0,
    barSecB: 2,
    bStartPos: 0,
  };
  if (!tempoEnabled) return base;

  const bpmA = a.grid?.bpm ?? a.bpm;
  const bpmB = b.grid?.bpm ?? b.bpm;
  if (!bpmA || !bpmB || bpmA < 40 || bpmB < 40) return base;

  let best = 1;
  let bestErr = Infinity;
  for (const k of [0.5, 1, 2]) {
    const err = Math.abs(Math.log((bpmB * k) / bpmA));
    if (err < bestErr) {
      bestErr = err;
      best = k;
    }
  }
  const target = bpmB * best;
  const ratio = target / bpmA;
  const maxShift = mashup ? MAX_MASHUP_SHIFT : MAX_TEMPO_SHIFT;
  if (ratio > maxShift || ratio < 1 / maxShift) return base;

  const periodA = 60 / (a.grid?.bpm ?? bpmA);
  const periodB = 60 / target;
  const barSecB = 4 * periodB;

  const plan: MixPlan = {
    ...base,
    tempo: true,
    bpmA,
    targetBpm: target,
    factorB: best,
    avgRateA: (1 + ratio) / 2,
    avgRateAActive: (1 + ratio) / 2,
    periodA,
    periodB,
    barSecB,
  };

  if (a.grid && b.grid) {
    plan.beatSync = true;
    plan.phaseA = mod(a.grid.phase, plan.periodA);
    plan.phaseB = mod(b.grid.phase, plan.periodB);
    plan.bStartPos = plan.phaseB;
  }

  if (mashup) {
    const tBarB = plan.barSecB;
    const tBarReal = tBarB / safeFxSpeed;
    const snapToBeatB = (sec: number): number => {
      if (!plan.beatSync) return Math.max(0, sec);
      const k = Math.max(0, Math.round((sec - plan.phaseB) / plan.periodB));
      return plan.phaseB + k * plan.periodB;
    };

    const earliestB =
      b.grid?.firstBeatSec !== undefined && b.grid.firstBeatSec > 1.5 && b.grid.firstBeatSec < 35
        ? snapToBeatB(b.grid.firstBeatSec)
        : plan.phaseB;

    const tVocalB = b.grid?.vocalStartSec ?? b.grid?.dropSec;
    const maxByDurA = Math.max(8, durA * 0.48);

    if (tVocalB !== undefined && Number.isFinite(tVocalB)) {
      const maxSpanB = tVocalB - earliestB;
      if (maxSpanB < tBarB + 3.0) {
        const D = clamp(Math.max(4, maxSpanB / safeFxSpeed + 1), 4, 10);
        const pClear = clamp(1 - tBarReal / D, 0.55, 0.90);
        plan.mashupShortFade = true;
        plan.mashupDurationSec = D;
        plan.bStartPos = earliestB;
        // Задаём vocalStartB только если вокал действительно наступает ПОСЛЕ bStartPos (иначе spoken/vocal intro до первого бита вызовет мгновенный обрыв)
        if (tVocalB > earliestB + 1.5) {
          plan.vocalStartB = tVocalB;
        }
        plan.mashupTiming = computeMashupTiming(D, pClear, tBarReal);
      } else {
        const maxDurByB =
          (maxSpanB - tBarB) / Math.max(0.25, safeFxSpeed * (0.775 / ratio + 0.225)) + tBarReal;
        const D = clamp(Math.min(userMashupDur, maxDurByB, maxByDurA), 8, 58);
        const pClear = clamp(1 - tBarReal / D, 0.55, 0.90);
        const avgRateB =
          (1 / ratio) * (0.55 * pClear) +
          ((1 / ratio + 1) / 2) * (0.45 * pClear) +
          (1 - pClear);
        const spanB = D * avgRateB * safeFxSpeed;
        plan.bStartPos = snapToBeatB(Math.max(earliestB, tVocalB - spanB));
        plan.mashupDurationSec = D;
        plan.vocalStartB = tVocalB;
        plan.mashupTiming = computeMashupTiming(D, pClear, tBarReal);
      }
    } else {
      const D = clamp(Math.min(userMashupDur, 16, maxByDurA), 8, 16);
      const pClear = clamp(1 - tBarReal / D, 0.65, 0.90);
      plan.bStartPos = earliestB;
      plan.mashupDurationSec = D;
      plan.mashupTiming = computeMashupTiming(D, pClear, tBarReal);
    }

    const pClearFinal = plan.mashupTiming?.pClear ?? 0.85;
    // На [0, 0.55*pClear]: rateA = 1; на [0.55*pClear, pClear]: smoothstep 1→ratio (ср. (1+ratio)/2);
    // на [pClear, 1]: rateA = ratio (трек A уже на нулевой громкости).
    plan.avgRateAActive = 1 + 0.225 * (ratio - 1);
    plan.avgRateA = 1 + (1 - 0.775 * pClearFinal) * (ratio - 1);
  }

  return plan;
}

const mod = (v: number, n: number) => ((v % n) + n) % n;
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** Скорости воспроизведения A и B в момент прогресса q (0…1).
 * В обычной склейке темп плавно идёт от bpmA к targetBpm на всём протяжении.
 * В мэшапе (mashup=true):
 *  • [0, 0.55·pClear]       — держим темп трека A (голос A натуральный, бит B ровно в темпе A);
 *  • [0.55·pClear, pClear]  — smoothstep bpmA → targetBpm;
 *  • [pClear, 1.0]          — rateB = 1.0 (родной темп B на всём финальном соло-такте перед вокалом/дропом!). */
export function ratesAt(plan: MixPlan, q: number, mashup = false): { rateA: number; rateB: number } {
  if (!plan.tempo) return { rateA: 1, rateB: 1 };
  const p = clamp(q, 0, 1);
  let ramp: number;
  if (mashup) {
    const pClear = plan.mashupTiming?.pClear ?? DEFAULT_MASHUP_TIMING.pClear;
    const rampStart = 0.55 * pClear;
    const rampSpan = Math.max(1e-4, 0.45 * pClear);
    if (p <= rampStart) ramp = 0;
    else if (p >= pClear) ramp = 1;
    else ramp = smoothstep((p - rampStart) / rampSpan);
  } else {
    ramp = p;
  }
  const mixBpm = plan.bpmA + (plan.targetBpm - plan.bpmA) * ramp;
  return {
    rateA: clamp(mixBpm / plan.bpmA, 0.5, 2),
    rateB: clamp(mixBpm / plan.targetBpm, 0.5, 2),
  };
}

/**
 * Громкости A и B. Всегда A: 1→0 и B: 0→1 на всю длительность склейки.
 * smooth=true — мягкая S-кривая + equal-power (без провала громкости посередине),
 * smooth=false — линейный фейдер.
 */
export function volumesAt(p: number, smooth: boolean): { volA: number; volB: number } {
  const q = clamp(p, 0, 1);
  if (!smooth) return { volA: 1 - q, volB: q };
  const s = q * q * (3 - 2 * q);
  return { volA: Math.cos((s * Math.PI) / 2), volB: Math.sin((s * Math.PI) / 2) };
}

/** Дробная часть «номера бита» в момент t: 0 — ровно на бите, 0.5 — посередине между битами */
export function beatPhase(t: number, phase: number, period: number): number {
  return mod((t - phase) / period, 1);
}

/** Ошибка фазы, приведённая к (−0.5, 0.5] */
export function wrapHalf(x: number): number {
  return x - Math.round(x);
}

export type EqTriplet = [lowDb: number, midDb: number, highDb: number];

export interface MashupFrame {
  volA: number;
  volB: number;
  eqA: EqTriplet;
  eqB: EqTriplet;
  /** Mid/Side изоляция голоса на деке A (0…1) */
  vocalA: number;
  /** Mid/Side подавление голоса с сохранением бита на деке B (0…1) */
  beatB: number;
}

const smoothstep = (x: number) => {
  const t = clamp(x, 0, 1);
  return t * t * (3 - 2 * t);
};

/**
 * Кривые мэшап-склейки (Mid/Side изоляция голоса/бита + 3-полосный EQ) с тактовой привязкой:
 *  • 0 .. pLock                 — тихий вход B (volB: 0→0.04) для бесшумного захвата фазы;
 *  • pLock .. pBeatSwapEnd      — быстрый срез бита A (2 такта / ≤4 с: vocalA: 0→1, eqA: [-20, +1.5, -4.5])
 *                                 и вход бита B (volB: 0.04→0.98, beatB = 1, eqB = [+1.5, -6, 0]);
 *  • pBeatSwapEnd .. pVocalOutStart — чистый мэшап (голос A + бит B);
 *  • pVocalOutStart .. pClear   — плавный уход A в полную тишину (volA: 0.96→0.0) ровно к pClear;
 *  • pClear .. pBeatOpenEnd     — A = 0.0 (полная тишина!), B плавно раскрывается (beatB: 1→0, eqB → [0,0,0], volB: 0.98→1.0);
 *  • pBeatOpenEnd .. 1.0        — A = 0.0, B полностью открыт в родном темпе прямо перед дропом/вокалом!
 */
export function mashupCurvesAt(p: number, timing?: MashupTiming): MashupFrame {
  const { pLock, pBeatSwapEnd, pVocalOutStart, pClear, pBeatOpenEnd } = timing ?? DEFAULT_MASHUP_TIMING;
  const q = clamp(p, 0, 1);

  if (q <= pLock) {
    const u = q / Math.max(1e-4, pLock);
    return {
      volA: 1.0,
      volB: u * 0.04,
      eqA: [0, 0, 0],
      eqB: [0, -6, 0],
      vocalA: 0,
      beatB: 1,
    };
  }

  if (q <= pBeatSwapEnd) {
    const u = smoothstep((q - pLock) / Math.max(1e-4, pBeatSwapEnd - pLock));
    return {
      volA: 1.0 - 0.04 * u,
      volB: 0.04 + Math.sin((u * Math.PI) / 2) * 0.94,
      eqA: [-20 * u, 1.5 * u, -4.5 * u],
      eqB: [1.5 * u, -6, 0],
      vocalA: u,
      beatB: 1,
    };
  }

  if (q <= pVocalOutStart) {
    return {
      volA: 0.96,
      volB: 0.98,
      eqA: [-20, 1.5, -4.5],
      eqB: [1.5, -6, 0],
      vocalA: 1,
      beatB: 1,
    };
  }

  if (q <= pClear) {
    const vOut = smoothstep((q - pVocalOutStart) / Math.max(1e-4, pClear - pVocalOutStart));
    return {
      volA: vOut >= 1 ? 0 : 0.96 * Math.cos((vOut * Math.PI) / 2),
      volB: 0.98,
      eqA: [-20, 1.5 * (1 - vOut) - 10 * vOut, -4.5 - 5.5 * vOut],
      eqB: [1.5, -6, 0],
      vocalA: 1,
      beatB: 1,
    };
  }

  if (q <= pBeatOpenEnd) {
    const vIn = smoothstep((q - pClear) / Math.max(1e-4, pBeatOpenEnd - pClear));
    return {
      volA: 0,
      volB: 0.98 + 0.02 * vIn,
      eqA: [-20, -10, -10],
      eqB: [1.5 * (1 - vIn), -6 * (1 - vIn), 0],
      vocalA: 1,
      beatB: 1 - vIn,
    };
  }

  return {
    volA: 0,
    volB: 1.0,
    eqA: [-20, -10, -10],
    eqB: [0, 0, 0],
    vocalA: 1,
    beatB: 0,
  };
}
