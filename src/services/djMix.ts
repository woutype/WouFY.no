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
}

export interface TrackTempo {
  bpm?: number;
  grid?: BeatGrid;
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
  /** средняя скорость A за время склейки (нужна, чтобы A закончился ровно в конце перехода) */
  avgRateA: number;
  /** известны сетки обоих треков → можно накладывать бит на бит */
  beatSync: boolean;
  periodA: number;
  phaseA: number;
  periodB: number;
  phaseB: number;
  /** позиция в треке B (сек), с которой он стартует — на своём бите */
  bStartPos: number;
  /** оптимальная длительность мэшапа, чтобы «бам»-переход (85%) попал ровно на дроп / начало вокала B */
  mashupDurationSec?: number;
}

const MAX_TEMPO_SHIFT = 1.38; // дальше «подгонять» бессмысленно: питч уезжает слишком сильно
const MAX_MASHUP_SHIFT = 1.45;

export function planMix(a: TrackTempo, b: TrackTempo, tempoEnabled: boolean, mashup = false): MixPlan {
  const base: MixPlan = {
    tempo: false,
    bpmA: a.bpm ?? 120,
    targetBpm: b.bpm ?? 120,
    factorB: 1,
    avgRateA: 1,
    beatSync: false,
    periodA: 0.5,
    phaseA: 0,
    periodB: 0.5,
    phaseB: 0,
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

  const plan: MixPlan = {
    ...base,
    tempo: true,
    bpmA,
    targetBpm: target,
    factorB: best,
    // В мэшапе rateA = 1 на 0…0.65, smoothstep на 0.65…0.96, ratio на 0.96…1.0 → средний интеграл = 1 + 0.195 * (ratio - 1)
    avgRateA: mashup ? 1 + 0.195 * (ratio - 1) : (1 + ratio) / 2,
  };

  if (a.grid && b.grid) {
    plan.beatSync = true;
    plan.periodA = 60 / a.grid.bpm;
    plan.phaseA = mod(a.grid.phase, plan.periodA);
    plan.periodB = 60 / target;
    plan.phaseB = mod(b.grid.phase, plan.periodB);

    // Для мэшапа: если в начале B есть тишина/безбитовое интро (>1.5с), стартуем с первого реального бита,
    // чтобы бит B сразу плотно лёг под голос A.
    const rawStart =
      mashup && b.grid.firstBeatSec !== undefined && b.grid.firstBeatSec > 1.5 && b.grid.firstBeatSec < 25
        ? b.grid.firstBeatSec
        : plan.phaseB;
    const kStart = Math.max(0, Math.round((rawStart - plan.phaseB) / plan.periodB));
    plan.bStartPos = plan.phaseB + kStart * plan.periodB;

    // Если известен дроп или начало вокала трека B — подбираем длительность мэшапа так,
    // чтобы финальный «бам»-перелив (85% склейки) пришёлся ровно на начало вокала/дропа B.
    if (mashup && b.grid.dropSec !== undefined) {
      const spanToDrop = b.grid.dropSec - plan.bStartPos;
      if (spanToDrop >= 6 && spanToDrop <= 48) {
        // Средняя скорость B на первых 85% ≈ bpmA / targetBpm
        const realSecToDrop = spanToDrop / Math.max(0.5, bpmA / target);
        plan.mashupDurationSec = clamp(realSecToDrop / 0.85, 10, 58);
      }
    }
  }
  return plan;
}

const mod = (v: number, n: number) => ((v % n) + n) % n;
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** Скорости воспроизведения A и B в момент прогресса q (0…1).
 * В обычной склейке темп плавно идёт от bpmA к targetBpm на всём протяжении.
 * В мэшапе (mashup=true): 0…65% оба трека держат стабильный темп трека A (голос A звучит натурально,
 * бит B жёстко сидит в темпе A), а на 65…96% оба синхронно выводятся к родному темпу B. */
export function ratesAt(plan: MixPlan, q: number, mashup = false): { rateA: number; rateB: number } {
  if (!plan.tempo) return { rateA: 1, rateB: 1 };
  const p = clamp(q, 0, 1);
  const ramp = mashup ? smoothstep((p - 0.65) / 0.31) : p;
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
 * Кривые мэшап-склейки (Mid/Side изоляция голоса/бита + 3-полосный EQ):
 *  • 0…3%   — тихий вход B (время для бесшумного захвата фазы PLL/seek);
 *  • 3…20%  — бит A уходит, стерео-инструменты A схлопываются (vocalA: 0→1),
 *             входит чистый бит/инструментал B с подавленным центральным голосом (beatB = 1);
 *  • 20…85% — чистый мэшап: изолированный голос A + полный бит/бас/инструментал B (без каши из двух голосов!);
 *  • 85…100% — «бам»-перелив: голос A уходит, beatB плавно раскрывается (1→0), и чисто вступает второй трек.
 */
export function mashupCurvesAt(p: number): MashupFrame {
  const q = clamp(p, 0, 1);

  if (q <= 0.03) {
    return {
      volA: 1.0,
      volB: (q / 0.03) * 0.04,
      eqA: [0, 0, 0],
      eqB: [0, -6, 0],
      vocalA: 0,
      beatB: 1,
    };
  }

  if (q <= 0.2) {
    const u = smoothstep((q - 0.03) / 0.17);
    return {
      volA: 1.0 - 0.04 * u,
      volB: 0.04 + Math.sin((u * Math.PI) / 2) * 0.94,
      eqA: [-14 * u, 1.5 * u, -2 * u],
      eqB: [1.5 * u, -6, 0],
      vocalA: u,
      beatB: 1,
    };
  }

  if (q < 0.85) {
    return {
      volA: 0.96,
      volB: 0.98,
      eqA: [-14, 1.5, -2],
      eqB: [1.5, -6, 0],
      vocalA: 1,
      beatB: 1,
    };
  }

  // Финальный перелив: 85…95% голос A уходит, 88…98% голос B открывается — чёткий, чистый стык без наложения вокалов
  const vOut = smoothstep((q - 0.85) / 0.11);
  const vIn = smoothstep((q - 0.88) / 0.10);
  return {
    volA: 0.96 * Math.cos((vOut * Math.PI) / 2),
    volB: 0.98 + 0.02 * vIn,
    eqA: [-14, 1.5 * (1 - vOut) - 10 * vOut, -2 - 6 * vOut],
    eqB: [1.5 * (1 - vIn), -6 * (1 - vIn), 0],
    vocalA: 1,
    beatB: 1 - vIn,
  };
}
