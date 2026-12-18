import { createAudioPlayer, AudioPlayer } from 'expo-audio';
import { TrackFile } from '../types';
import { BpmRecord, BeatGridRecord, getState, patchState, resolveTrackUri } from './library';
import { WoufyFX } from '../../modules/woufy-fx';
import {
  EnvelopeBuilder,
  fitBeatGridAsync,
  fitGlobalPhase,
  alignPhaseToKick,
  detectIntroAndDrop,
  onsetOf,
  preSmoothWindows,
  estimateBpmMultiAsync,
  mixedOnset,
  OnsetWindow,
  windowPercussiveness,
  round3,
  HOP,
} from './bpmAnalyzer';
import { embedId3TagsAndCover } from './id3Writer';
import { resolveLocalVocalStartSec, setOnLyricsVocalTime } from './lyrics';

const WIN1_SEC = 20; // окно у начала трека: темп + фаза (нужна треку B — он входит с начала)
const WIN2_SEC = 16; // дополнительные окна по всему треку для глобальной фазово-когерентной подгонки
const STANDARD_RATES = [22050, 32000, 44100, 48000, 88200, 96000];
const PAUSED = Symbol('paused');
/** Офлайн-анализ через нативный модуль: без запуска плееров, мгновенно, не мешает играющей музыке */
const NATIVE = (() => {
  try {
    return Boolean(WoufyFX && typeof WoufyFX.analyzeWindow === 'function');
  } catch {
    return false;
  }
})();
/** версия алгоритма: результаты старых версий пересчитываются */
const ALGO = 6;

type Listener = () => void;

interface Window {
  energies: number[];
  lows: number[];
  midVoc?: number[];
  sr: number;
  /** медиа-время начала первого хопа окна */
  c: number;
}

interface AnalysisResult {
  bpm: number;
  grid?: BeatGridRecord;
}

const median = (xs: number[]) => {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
};

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Хранит BPM и сетку битов треков: ручной > тег TBPM > авто-анализ.
 * Авто-анализ: «разведчик» — отдельный беззвучный плеер (volume 0) проигрывает два фрагмента
 * трека (у начала и у конца) и через аудио-семплы находит темп и положение битов.
 * По двум фрагментам темп уточняется до сотых долей BPM — сетка не «уплывает» за весь трек.
 * Во время DJ-склейки анализ приостанавливается, чтобы не нагружать процессор.
 */
class BpmService {
  private listeners = new Set<Listener>();
  private queue: TrackFile[] = [];
  private queued = new Set<string>();
  private failed = new Set<string>();
  private running = false;
  private paused = false;
  private pausedByMix = false;
  private pausedByPlay = false;
  private requestTimer: ReturnType<typeof setTimeout> | null = null;
  private tags = new Map<string, number>();
  /** растёт при каждом изменении — дёшево отслеживать из React */
  version = 0;

  subscribe(l: Listener) {
    this.listeners.add(l);
    return () => {
      this.listeners.delete(l);
    };
  }

  private emit() {
    this.version++;
    this.listeners.forEach((l) => l());
  }

  /** Пауза анализа (на время DJ-склейки) */
  setPaused(on: boolean) {
    this.pausedByMix = on;
    this.applyPause();
  }

  private applyPause() {
    // В нативном режиме офлайн-анализ не трогает плееры, но во время активного DJ-микса паузим его,
    // чтобы DSP на JS-потоке не конкурировал с 40 мс PLL/кроссфейдом.
    this.paused = NATIVE ? this.pausedByMix : this.pausedByMix || this.pausedByPlay;
    if (!this.paused) this.pump();
  }

  registerTags(tracks: TrackFile[]) {
    this.tags.clear();
    for (const t of tracks) if (t.bpmTag) this.tags.set(t.id, t.bpmTag);
  }

  updateTag(track: TrackFile) {
    if (track.bpmTag) this.tags.set(track.id, track.bpmTag);
    else this.tags.delete(track.id);
    this.emit();
  }

  get(id: string): number | undefined {
    const rec = getState().bpm?.[id];
    if (rec?.source === 'manual') return rec.value;
    const tag = this.tags.get(id);
    if (tag) return tag;
    return rec?.value;
  }

  /** Сетка битов, согласованная с «официальным» BPM трека (иначе — undefined) */
  gridOf(id: string): BeatGridRecord | undefined {
    const g = getState().bpm?.[id]?.grid;
    if (!g) return undefined;
    const v = this.get(id);
    if (!v) return g;
    return Math.abs(g.bpm - v) / v < 0.04 ? g : undefined;
  }

  sourceOf(id: string): 'manual' | 'tag' | 'auto' | undefined {
    const rec = getState().bpm?.[id];
    if (rec?.source === 'manual') return 'manual';
    if (this.tags.get(id)) return 'tag';
    if (rec) return 'auto';
    return undefined;
  }

  setManual(id: string, value: number | null, track?: TrackFile) {
    const bpm = { ...(getState().bpm ?? {}) };
    const prev = bpm[id];
    if (value === null) {
      delete bpm[id];
      this.failed.delete(id);
      this.tags.delete(id);
      if (track && track.extension === 'mp3') {
        const resolvedUri = resolveTrackUri(track.uri || track.id);
        embedId3TagsAndCover(resolvedUri, { bpm: undefined }).catch(() => {});
      }
    } else {
      // Сохраняем старую сетку только если она согласуется с новым ручным BPM (<4%); иначе сбрасываем для пересчёта
      const keepGrid = prev?.grid && Math.abs(prev.grid.bpm - value) / value < 0.04 ? prev.grid : undefined;
      bpm[id] = { value, source: 'manual', grid: keepGrid } as BpmRecord;
      if (!keepGrid) this.failed.delete(id);
      if (track && track.extension === 'mp3') {
        const resolvedUri = resolveTrackUri(track.uri || track.id);
        embedId3TagsAndCover(resolvedUri, { bpm: Math.round(value) }).catch(() => {});
      }
    }
    patchState({ bpm });
    this.emit();
  }

  private setAuto(id: string, res: AnalysisResult) {
    const bpm = { ...(getState().bpm ?? {}) };
    const prev = bpm[id];
    if (prev?.source === 'manual') {
      bpm[id] = { ...prev, grid: res.grid ?? prev.grid };
    } else {
      bpm[id] = { value: res.bpm, source: 'auto', grid: res.grid, algo: ALGO };
    }
    patchState({ bpm });
    this.emit();
  }

  /** Обновляет точное время первого вокала из синхронизированного текста (сохраняется в BeatGridRecord) */
  setVocalStart(id: string, sec: number) {
    if (!id || !Number.isFinite(sec) || sec < 0.5 || sec > 90) return;
    const rounded = round3(sec);
    const bpm = { ...(getState().bpm ?? {}) };
    const prev = bpm[id];
    if (!prev?.grid) return;
    if (prev.grid.vocalFromLyrics && prev.grid.vocalStartSec === rounded) return;
    bpm[id] = {
      ...prev,
      grid: {
        ...prev.grid,
        vocalStartSec: rounded,
        vocalFromLyrics: true,
      },
    };
    patchState({ bpm });
    this.emit();
  }

  /** Пауза анализа во время активного воспроизведения музыки */
  setActivePlayback(isPlaying: boolean) {
    this.pausedByPlay = isPlaying;
    this.applyPause();
  }

  /** Поставить трек в очередь анализа (если сетка битов ещё неизвестна). urgent — в начало очереди.
   *  Дебаунс 600 мс гарантирует, что быстрое пролистывание Next/Prev не запускает DSP. */
  request(track: TrackFile | undefined, urgent = false) {
    if (!track) return;
    const rec = getState().bpm?.[track.id];
    const validGrid = Boolean(this.gridOf(track.id));
    if ((validGrid && (rec?.source === 'manual' || rec?.algo === ALGO)) || this.failed.has(track.id)) return;
    if (this.queued.has(track.id)) {
      if (urgent) {
        this.queue = [track, ...this.queue.filter((t) => t.id !== track.id)];
      }
    } else {
      this.queued.add(track.id);
      if (urgent) this.queue.unshift(track);
      else this.queue.push(track);
    }
    if (this.requestTimer) clearTimeout(this.requestTimer);
    this.requestTimer = setTimeout(() => {
      this.requestTimer = null;
      this.pump();
    }, 600);
  }

  private async pump() {
    if (this.running) return;
    this.running = true;
    try {
      while (this.queue.length > 0) {
        if (this.paused) {
          await wait(400);
          continue;
        }
        const t = this.queue[0];
        let res: AnalysisResult | null | typeof PAUSED = null;
        try {
          res = await this.analyze(t);
        } catch (e) {
          console.warn('[bpm] analyze failed', t.title, e);
        }
        if (res === PAUSED) continue; // трек остаётся в очереди — повторим после склейки
        this.queue = this.queue.filter((x) => x.id !== t.id);
        this.queued.delete(t.id);
        if (res) this.setAuto(t.id, res);
        else this.failed.add(t.id);
      }
    } finally {
      this.running = false;
    }
  }

  private analyze(track: TrackFile): Promise<AnalysisResult | null | typeof PAUSED> {
    return new Promise((resolve) => {
      let player: AudioPlayer | null = null;
      let done = false;
      let sub: { remove: () => void } | null = null;
      let current: { env: EnvelopeBuilder; marks: { x: number; y: number }[] } | null = null;

      const finish = (value: AnalysisResult | null | typeof PAUSED) => {
        if (done) return;
        done = true;
        clearTimeout(guard);
        try {
          sub?.remove();
          player?.setAudioSamplingEnabled(false);
          player?.pause();
          player?.remove();
        } catch {
          /* ignore */
        }
        resolve(value);
      };

      const guard = setTimeout(() => finish(null), 90000);
      const prevRec = getState().bpm?.[track.id];
      // Приоритет только у ручного BPM; TBPM-теги в скачанных MP3 часто бывают неточными/половинными,
      // поэтому их проверяем против реального аудио, а не принимаем на веру
      const manualBpm = prevRec?.source === 'manual' ? prevRec.value : undefined;
      const tagBpm = this.tags.get(track.id);

      /** Проигрывает [start, start+len] беззвучно и собирает огибающие энергии + привязку ко времени трека */
      const sampleWindow = async (p: AudioPlayer, start: number, len: number): Promise<Window | null> => {
        const env = new EnvelopeBuilder(44100);
        const marks: { x: number; y: number }[] = [];
        current = { env, marks };
        try {
          p.pause();
          await p.seekTo(start);
        } catch {
          /* продолжаем — позиция всё равно читается из плеера */
        }
        p.play();
        const began = Date.now();
        while (!done && !this.paused) {
          const t = p.currentTime ?? 0;
          if (t >= start + len) break;
          if (Date.now() - began > len * 1000 * 1.8 + 3000) break;
          await wait(200);
        }
        p.pause();
        current = null;
        if (done) return null;
        if (this.paused) return null;
        if (marks.length < 4 || env.energies.length < Math.ceil(6 / (HOP / 44100))) return null;

        // фактическая частота дискретизации по счётчику фреймов за время трека
        const first = marks[0];
        const last = marks[marks.length - 1];
        const dy = last.y - first.y;
        let sr = dy > 3 ? (last.x - first.x) / dy : 44100;
        let nearest = 44100;
        for (const s of STANDARD_RATES) if (Math.abs(s - sr) < Math.abs(nearest - sr)) nearest = s;
        sr = Math.abs(nearest - sr) / nearest < 0.08 ? nearest : 44100;
        // привязка кадров к времени трека; медиана устойчива к запоздавшим колбэкам
        const c = median(marks.map((m) => m.y - m.x / sr));
        return { energies: env.energies, lows: env.lows, sr, c };
      };

      (async () => {
        try {
          let dur = 0;
          let getWin: (start: number, len: number) => Promise<Window | null>;
          const resolvedUri = resolveTrackUri(track.uri || track.id);

          if (NATIVE) {
            // офлайн: читаем куски файла напрямую
            const probe = await WoufyFX!.analyzeWindow(resolvedUri, 0, 0.05);
            dur = probe.duration;
            getWin = async (start, len) => {
              if (done) return null;
              try {
                const r = await WoufyFX!.analyzeWindow(resolvedUri, start, len);
                if (r.energies.length < Math.ceil(6 / (HOP / r.sr))) return null;
                return { energies: r.energies, lows: r.lows, midVoc: r.midVoc, sr: r.sr, c: r.c };
              } catch {
                return null;
              }
            };
          } else {
            player = createAudioPlayer(null, { updateInterval: 250 });
            const p = player;
            if (!p.isAudioSamplingSupported) return finish(null);
            p.volume = 0;
            p.replace({ uri: resolvedUri });

            for (let i = 0; i < 60 && !p.isLoaded; i++) await wait(100);
            if (!p.isLoaded) return finish(null);
            dur = p.duration || 0;
            if (dur < 14) return finish(null);

            p.setAudioSamplingEnabled(true);
            sub = p.addListener('audioSampleUpdate', (s) => {
              const ch = s.channels?.[0]?.frames;
              if (!ch || ch.length === 0 || !current) return;
              current.env.push(ch);
              current.marks.push({ x: current.env.totalFrames, y: p.currentTime ?? 0 });
            });
            getWin = (start, len) => sampleWindow(p, start, len);
          }
          if (dur < 14) return finish(null);

          // ── 1. Собираем окна по всему треку (в нативном режиме офлайн — быстро и без влияния интро/ям) ──
          const rawWindows: Window[] = [];
          const starts: { start: number; len: number }[] = [];
          if (NATIVE) {
            if (dur < 45) {
              starts.push({ start: 0, len: Math.max(10, dur - 1) });
            } else {
              // Интро (для точного старта/дропа/вокала трека B), центр (дропы/припевы) и аутро (для выхода трека A)
              starts.push({ start: 0, len: Math.min(48, dur * 0.35) });
              for (const frac of [0.25, 0.45, 0.65]) {
                const st = Math.max(0, Math.min(dur - WIN2_SEC - 1, dur * frac));
                const len = Math.min(frac === 0.45 ? WIN1_SEC : WIN2_SEC, dur - st - 1);
                if (len >= 8) starts.push({ start: st, len });
              }
              const outroStart = Math.max(0, dur - 22);
              if (dur - outroStart >= 8) starts.push({ start: outroStart, len: Math.min(20, dur - outroStart - 0.5) });
            }
          } else {
            const w1Start = dur > 90 ? Math.min(30, dur * 0.2) : 0;
            const w1Len = Math.min(WIN1_SEC, dur - w1Start - 1);
            starts.push({ start: w1Start, len: w1Len });
            if (dur >= 150) starts.push({ start: Math.max(w1Start + w1Len + 12, dur / 2 - 7), len: WIN2_SEC });
            if (dur >= 100) starts.push({ start: Math.max(w1Start + w1Len + 12, dur - 34), len: WIN2_SEC });
          }

          for (const spec of starts) {
            const w = await getWin(spec.start, spec.len);
            if (done) return;
            if (!w && this.paused) return finish(PAUSED);
            if (w) rawWindows.push(w);
          }
          if (rawWindows.length === 0) return finish(this.paused ? PAUSED : null);

          const onsetWindows: OnsetWindow[] = rawWindows.map((w) => {
            const onset = mixedOnset(w.energies, w.lows);
            return { onset, dt: HOP / w.sr, c: w.c, weight: windowPercussiveness(onset) };
          });

          // ── 2. Первичная оценка темпа по всем окнам сразу ──
          await wait(0);
          if (done) return;
          let center = manualBpm;
          if (!center) {
            const est = await estimateBpmMultiAsync(onsetWindows, () => done);
            if (done) return;
            if (!est || est.confidence <= 1.12) {
              if (!tagBpm) return finish(null);
              center = tagBpm;
            } else {
              center = est.bpm;
              // Если TBPM-тег совпадает с реальным аудио в пределах 1.5% (или ровно ×2/×½) — уточняем им октаву
              if (tagBpm) {
                for (const k of [1, 2, 0.5]) {
                  if (Math.abs(tagBpm - est.bpm * k) / Math.max(1, est.bpm * k) < 0.015) {
                    center = tagBpm;
                    break;
                  }
                }
              }
            }
          }

          // Выбираем самое ударное окно для грубой подгонки BPM (±1.8%, шаг 0.02)
          let primary = onsetWindows[0];
          for (const w of onsetWindows) {
            if ((w.weight ?? 0) > (primary.weight ?? 0)) primary = w;
          }
          const searchRadius = prevRec?.source === 'manual' ? 0.005 : 0.018;
          const fit1 = await fitBeatGridAsync(
            primary.onset,
            primary.dt,
            center * (1 - searchRadius),
            center * (1 + searchRadius),
            0.02,
            () => done
          );
          if (done) return;
          if (!fit1) return finish(null);

          let bpm = prevRec?.source === 'manual' ? center : fit1.bpm;

          // ── 3. Уточнение BPM по всем окнам (хронологическая регрессия с отбрасыванием выбросов) ──
          const smoothedWindows = preSmoothWindows(onsetWindows);
          if (prevRec?.source !== 'manual' && onsetWindows.length >= 2) {
            await wait(0);
            if (done) return;
            const sortedWins = [...onsetWindows].sort((a, b) => a.c - b.c);
            const perWinFits: { t: number; weight: number }[] = [];
            for (const w of sortedWins) {
              const f = await fitBeatGridAsync(w.onset, w.dt, bpm * 0.994, bpm * 1.006, 0.005, () => done);
              if (done) return;
              if (f) perWinFits.push({ t: w.c + f.offset, weight: w.weight ?? 1 });
            }
            if (perWinFits.length >= 2) {
              // Хронологическое сопоставление номеров битов с робастной фильтрацией выбросов (ямы без ударных)
              const tRef = perWinFits[0].t;
              const p0 = 60 / bpm;
              let anchors = perWinFits.map((fw) => ({
                t: fw.t,
                n: Math.round((fw.t - tRef) / p0),
                w: fw.weight,
              }));

              const regress = (pts: { t: number; n: number; w: number }[]) => {
                let sw = 0, sn = 0, st = 0, snn = 0, snt = 0;
                for (const a of pts) {
                  sw += a.w;
                  sn += a.w * a.n;
                  st += a.w * a.t;
                  snn += a.w * a.n * a.n;
                  snt += a.w * a.n * a.t;
                }
                const den = sw * snn - sn * sn;
                if (den <= 0) return null;
                const P = (sw * snt - sn * st) / den;
                const t0 = (st - P * sn) / sw;
                return { P, t0 };
              };

              let reg = regress(anchors);
              if (reg && Math.abs(reg.P - p0) / p0 < 0.01) {
                // Отбрасываем окна с отклонением фазы > 35 мс (безбитовые ямы) и пересчитываем
                const inliers = anchors.filter((a) => Math.abs(a.t - (reg!.t0 + a.n * reg!.P)) < 0.035);
                if (inliers.length >= 2 && inliers.length < anchors.length) {
                  const reg2 = regress(inliers);
                  if (reg2 && Math.abs(reg2.P - p0) / p0 < 0.01) reg = reg2;
                }
                bpm = 60 / reg.P;
              }
            }

            // ── 4. Глобальная фазово-когерентная доводка BPM (±0.12 BPM, шаг 0.005) ──
            let bestGlobal = fitGlobalPhase(smoothedWindows, bpm);
            let bestBpm = bpm;
            let iter = 0;
            for (let cand = bpm - 0.12; cand <= bpm + 0.1201; cand += 0.005) {
              if (++iter % 16 === 0) {
                await wait(0);
                if (done) return;
              }
              const g = fitGlobalPhase(smoothedWindows, cand);
              if (g.score > bestGlobal.score) {
                bestGlobal = g;
                bestBpm = cand;
              }
            }
            bpm = bestBpm;

            // Привязка к круглому студийному темпу (целое или .5) ТОЛЬКО если он подтверждается реальными ударами (≥97% score)
            const snapped = Math.round(bpm * 2) / 2;
            if (Math.abs(bpm - snapped) < 0.06) {
              const snapFit = fitGlobalPhase(smoothedWindows, snapped);
              if (snapFit.score >= bestGlobal.score * 0.97) {
                bpm = snapped;
              }
            }
          }

          // ── 5. Финальная глобальная фаза строго для итогового BPM + выравнивание по сильной доле (бочке) ──
          const finalBpm = round3(bpm);
          const { phase: rawPhase } = fitGlobalPhase(smoothedWindows, finalBpm);
          const lowWindows: OnsetWindow[] = rawWindows.map((w, idx) => ({
            onset: onsetOf(w.lows),
            dt: HOP / w.sr,
            c: w.c,
            weight: onsetWindows[idx]?.weight ?? 1,
          }));
          const alignedPhase = alignPhaseToKick(lowWindows, finalBpm, rawPhase);

          // Определяем первый уверенный бит и момент дропа/вокала в начале трека (для мэшап-склейки)
          const introRaw = rawWindows.find((w) => w.c <= 2);
          const introIdx = introRaw ? rawWindows.indexOf(introRaw) : -1;
          const introInfo =
            introRaw && introIdx >= 0
              ? detectIntroAndDrop(
                  introRaw.energies,
                  onsetWindows[introIdx].onset,
                  HOP / introRaw.sr,
                  introRaw.c,
                  finalBpm,
                  alignedPhase,
                  introRaw.midVoc
                )
              : {};

          // Чисто локальный поиск точного времени первого вокала из синхро-текстов (приоритетнее акустики)
          const localLyricsVocal = await resolveLocalVocalStartSec(track);
          if (done) return;
          const preservedLyricsVocal =
            prevRec?.grid?.vocalFromLyrics && prevRec.grid.vocalStartSec !== undefined
              ? prevRec.grid.vocalStartSec
              : undefined;
          const lyricsVocal = localLyricsVocal ?? preservedLyricsVocal;
          const vocalFromLyrics = lyricsVocal !== undefined;
          const vocalStartSec = lyricsVocal ?? introInfo.vocalStartSec ?? introInfo.dropSec;
          const dropSec = introInfo.dropSec ?? vocalStartSec;

          finish({
            bpm: Math.round((manualBpm ?? finalBpm) * 100) / 100,
            grid: {
              bpm: finalBpm,
              phase: round3(alignedPhase),
              firstBeatSec: introInfo.firstBeatSec,
              dropSec: dropSec !== undefined ? round3(dropSec) : undefined,
              vocalStartSec: vocalStartSec !== undefined ? round3(vocalStartSec) : undefined,
              vocalFromLyrics: vocalFromLyrics || undefined,
            },
          });
        } catch (e) {
          console.warn('[bpm] scout error', e);
          finish(null);
        }
      })();
    });
  }
}

export const bpmService = new BpmService();
setOnLyricsVocalTime((id, sec) => bpmService.setVocalStart(id, sec));
