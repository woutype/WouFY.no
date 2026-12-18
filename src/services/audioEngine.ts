import { createAudioPlayer } from 'expo-audio';
import { DJSettings, DEFAULT_DJ, DEFAULT_FX, FxSettings, RepeatMode, SLOWED_RATE, SPEEDUP_RATE, TrackFile } from '../types';
import { planMix, ratesAt, volumesAt, mashupCurvesAt, beatPhase, wrapHalf, EqTriplet, MixPlan, TrackTempo, BeatGrid } from './djMix';
import { configureAudioSession } from './audioService';
import { volumeService } from './volumeService';
import type { PlayerLike, PlayerStatus } from './playerLike';
import { createFxPlayer, fxNativeAvailable, fxRemote, preloadFile, setRemoteHandler, WoufyFX } from './fxPlayer';
import { SortOption, applyTrackFilterAndSort, normalizeSortAndGroup, normQuery } from './queueOrder';
import { statsService } from './statsService';
import { resolveTrackUri } from './library';
import { getFullArtwork, peekFullArtwork } from './artwork';
import { resolveLocalVocalStartSec } from './lyrics';
import { bpmService } from './bpm';


type AudioPlayer = PlayerLike;
type AudioStatus = PlayerStatus;

export interface EngineState {
  queue: TrackFile[];
  /** индекс «текущего» трека в очереди (переключается на середине DJ-склейки) */
  index: number;
  isPlaying: boolean;
  duration: number;
  volume: number;
  shuffle: boolean;
  repeat: RepeatMode;
  /** идёт DJ-склейка */
  mixing: boolean;
  /** плеер, который сейчас «владеет» UI (для визуализатора) */
  player: AudioPlayer | null;
  /** сортировка очереди (применяется к самой очереди) */
  sort: SortOption;
  /** группировка очереди по альбомам (1→N), ортогональна сортировке */
  groupByAlbum: boolean;
  /** активен фильтр очереди */
  filtered: boolean;
  /** фильтр очереди по конкретному артисту */
  filterArtist: string | null;
  /** фильтр очереди по конкретному альбому */
  filterAlbum: string | null;
  /** фильтр очереди: только с текстом */
  onlyWithLyrics: boolean;
  /** фильтр очереди: только с обложкой */
  onlyWithArtwork: boolean;
  /** играющий сейчас трек не подходит под фильтр: он закреплён первым в очереди и в списке не показывается */
  pinned: boolean;
  /** очередь вручную переставлялась поверх активного фильтра/сортировки */
  customReordered: boolean;
  /** сколько треков пользователь вручную поставил следующими (FIFO: 2-й, затем 3-й и т.д.) */
  upNextCount: number;
  /** подпись активного фильтра очереди (если очередь сейчас ограничена фильтром) */
  activeFilterLabel: string | null;
}

interface Transition {
  from: AudioPlayer;
  to: AudioPlayer;
  toId: string;
  plan: MixPlan;
  /** длительность склейки, мс: ровно столько, чтобы A закончился в конце перехода */
  durationMs: number;
  /** сколько склейки уже прошло (только пока играет — на паузе не копится) */
  elapsedMs: number;
  lastTickAt: number;
  uiSwitched: boolean;
  lastRateA: number;
  lastRateB: number;
  lastRateAt: number;
  /** сглаженная поправка скорости B от фазовой автоподстройки (PLL) */
  corr: number;
  lastVolA: number;
  lastVolB: number;
  /** запасной режим: сколько фазовых перемоток B уже сделано (≤2) и когда была последняя */
  phaseFixes: number;
  lastPhaseFixAt: number;
  /** запасной режим: 0 — темп не менялся, 1 — сменён у A, 2 — сменён и у B */
  swapStage: 0 | 1 | 2;
  swapAt: number;
  /** нативный режим: сколько грубых фазовых перемоток B уже сделано (≤3), когда последняя, идёт ли сейчас, измеренная задержка seek */
  seeks: number;
  lastSeekAt: number;
  seeking: boolean;
  seekLatencySec: number;
  /** режим мэшап-склейки (Mid/Side изолятор + 3-полосный EQ) */
  mashup: boolean;
  /** в мэшапе трек A уже заглушен и остановлен к pClear, ждём финальный соло-такт B */
  fromPaused?: boolean;
  lastEqA: EqTriplet;
  lastEqB: EqTriplet;
  lastVocalA: number;
  lastBeatB: number;
}

/** Подготовка трека B: загружен и стоит на своём бите, ждёт момента старта */
interface Prep {
  id: string;
  startPos: number;
  ready: boolean;
  seeking: boolean;
  attempts: number;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
/**
 * Тик основного таймера DJ-движка.
 * 40 мс = 25 Гц обновлений громкости — идеально плавный fade без лишней нагрузки на bridge.
 */
const TICK_MS = 40;
/** Вдали от склейки таймеру нечего делать часто: просыпаемся редко (меньше работы для процессора → меньше нагрев) */
const TICK_IDLE_MS = 400;
/**
 * Два режима подгона темпа при склейке:
 *  • нативный движок (AVAudioEngine, FxPlayer): темп меняется непрерывно и бесшовно (шаг 45 мс) + фазовая автоподстройка (PLL);
 *  • запасной режим (AVPlayer из expo-audio, например в Expo Go): у AVPlayer КАЖДАЯ смена скорости даёт цифровой провал ≈100 мс
 *    (его видно в записи звука). Поэтому здесь скорость меняется всего один раз на плеер: B стартует уже в темпе A (пока он не слышен),
 *    на середине склейки, когда оба трека звучат, A переходит к темпу B, а через ~170 мс B — к своему родному; фаза B подгоняется
 *    одной перемоткой, пока B почти не слышен. Провал в одном треке перекрывается вторым.
 */
const FX_RATE_STEP_MS = 35;
const FX_RATE_EPS = 0.0005;
/** Момент ступенчатой смены темпа в запасном режиме (доля длительности склейки) */
const STEP_SWAP_P = 0.5;
/** Пауза между сменой темпа A и B в запасном режиме, мс */
const STEP_GAP_MS = 170;
/** Качество коррекции высоты тона: «high» — спектральный алгоритм, без «рваного» звука на музыке */
const PITCH_Q = 'high' as const;
/** Опережение старта B, сек (задержка команды play) */
const START_LEAD_SEC = 0.04;
/** Усиление и предел фазовой автоподстройки B к битам A (нативный движок: жёсткий захват фазы ±2–4 мс) */
const PLL_GAIN = 2.2;
const PLL_MAX = 0.05;
/** За сколько секунд до конца трека начинаем предзагрузку следующего (буферизация). */
const PRELOAD_AHEAD_SEC = 30;

function safe<T>(fn: () => T): T | undefined {
  try {
    return fn();
  } catch (e) {
    console.warn('[engine]', e);
    return undefined;
  }
}

/**
 * Аудио-движок: два плеера (A/B) для настоящей DJ-склейки, очередь, shuffle/repeat.
 * Вне React: UI подписывается через subscribe/getState.
 */
export interface FxDerived {
  speed: number;
  cents: number;
  reverb: number;
  spatial: boolean;
  tape: boolean;
}

export function deriveFx(fx: FxSettings): FxDerived {
  if (!fx.enabled) return { speed: 1, cents: 0, reverb: 0, spatial: false, tape: false };
  const slowed = fx.slowed && !fx.speedUp;
  const speed = fx.speedUp ? SPEEDUP_RATE : slowed ? SLOWED_RATE : 1;
  // 8D всегда идёт с небольшой реверберацией (эхо зала), как в классических 8D-треках
  const reverb = Math.max(fx.reverb ? fx.reverbAmount : 0, slowed && fx.slowedReverb ? fx.slowedReverbAmount : 0, fx.spatial8d ? 22 : 0);
  return {
    speed,
    cents: speed !== 1 ? 1200 * Math.log2(speed) : 0,
    reverb,
    spatial: fx.spatial8d,
    tape: speed !== 1,
  };
}

/**
 * Аудио-движок: два плеера (A/B) для настоящей DJ-склейки, очередь, shuffle/repeat, звуковые эффекты.
 * Вне React: UI подписывается через subscribe/getState.
 */
export class AudioEngine {
  private players: AudioPlayer[];
  private mode: 'native' | 'fx' = 'native';
  private fx: FxSettings = DEFAULT_FX;
  private fxd: FxDerived = deriveFx(DEFAULT_FX);
  private active = 0;
  private listeners = new Set<() => void>();
  private state: EngineState;
  private library: TrackFile[] = [];
  private baseOrder: string[] = [];
  private dj: DJSettings = DEFAULT_DJ;
  private trans: Transition | null = null;
  private prep: Prep | null = null;
  private mixBlockedFor: string | null = null;
  private playIntent = false;
  private playToken = 0;
  private busy = false;
  private lastCommandAt = 0;
  private errorSkips = 0;
  private errorSkipTimer: ReturnType<typeof setTimeout> | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private statsTimer: ReturnType<typeof setInterval> | null = null;
  private persistVolTimer: ReturnType<typeof setTimeout> | null = null;
  private volumeUnsub: (() => void) | null = null;
  private pendingBurst: { track: TrackFile; seekTo?: number; token: number } | null = null;
  private subs: { remove: () => void }[] = [];
  private bpmLookup: (t: TrackFile) => number | undefined = () => undefined;
  private gridLookup: (t: TrackFile) => BeatGrid | undefined = () => undefined;
  private onMixingChange: (mixing: boolean) => void = () => {};
  private onTrackChange: (cur: TrackFile | undefined, upcoming: (TrackFile | undefined)[]) => void = () => {};
  private onPersist: (s: { order: string[]; shuffle: boolean; repeat: RepeatMode; volume: number; lastTrackId?: string }) => void =
    () => {};
  private lastUserVolumeChangeAt = 0;
  /** текущий период таймера (адаптивный: редко вдали от склейки, часто во время неё) */
  private tickMs = TICK_IDLE_MS;
  /** после смены режима плееров (эффекты вкл/выкл) статус «пауза» от плеера не считается внешней паузой */
  private syncGuardUntil = 0;
  /** эффекты больше не нужны, но режим AVAudioEngine оставлен до паузы/смены трека — чтобы не рвать воспроизведение */
  private pendingNative = false;
  /** фильтры очереди */
  private query = '';
  private filterArtist: string | null = null;
  private filterAlbum: string | null = null;
  private sortMode: SortOption = 'default';
  private groupByAlbum = false;
  private searchLyrics = false;
  private onlyWithLyrics = false;
  private onlyWithArtwork = false;
  /** порядок перемешивания ВСЕЙ библиотеки (очередь = он же, отфильтрованный) */
  private shufflePerm: string[] = [];

  /** Фоновая предзагрузка следующего трека для мгновенного переключения (~15 мс) */
  private preloadedNext: { id: string; player: AudioPlayer } | null = null;
  private preloadTimer: ReturnType<typeof setTimeout> | null = null;
  /** Плееры, на которых применялся DJ EQ / Mashup Stem (чтобы не дёргать их при обычных скипах) */
  private dirtyDjFx = new WeakSet<object>();
  /** Защита от повторных чтений локального .lrc в ensurePrepared */
  private vocalResolveTried = new Set<string>();

  /** Защита от перегрузки AVPlayer при быстром перелистывании (2+ трека подряд) */
  private lastSkipTime = 0;
  private skipDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  private audioSessionConfigured = false;
  private lastSeekTarget: { time: number; requestedAt: number } | null = null;
  private lastPrevTapTime = 0;
  /** стек реально проигранных треков (id): «назад» возвращает именно на них, даже если очередь перемешана/пересобрана */
  private playHistory: string[] = [];
  private trackStartedAt = 0;

  constructor() {
    configureAudioSession(true).then(() => {
      this.audioSessionConfigured = true;
    });
    this.players = this.makePlayers('native');
    this.state = {
      queue: [],
      index: -1,
      isPlaying: false,
      duration: 0,
      volume: 1,
      shuffle: false,
      repeat: 'off',
      mixing: false,
      player: this.players[0],
      sort: 'default',
      groupByAlbum: false,
      filtered: false,
      filterArtist: null,
      filterAlbum: null,
      onlyWithLyrics: false,
      onlyWithArtwork: false,
      pinned: false,
      customReordered: false,
      upNextCount: 0,
      activeFilterLabel: null,
    };
    this.attachPlayers();

    setRemoteHandler((cmd, pos) => this.handleRemote(cmd, pos));

    // Синхронизация с физической громкостью телефона (кнопки iPhone и Центр управления)
    this.volumeUnsub = volumeService.addListener((vol) => {
      if (Date.now() - this.lastUserVolumeChangeAt < 400) return;
      if (Math.abs(this.state.volume - vol) >= 0.005) {
        this.set({ volume: vol });
        this.scheduleVolumePersist();
      }
    });
  }

  /* ───────────── игроки и режимы ───────────── */

  private makePlayers(mode: 'native' | 'fx'): AudioPlayer[] {
    if (mode === 'fx') return [createFxPlayer(), createFxPlayer()];
    return [0, 1].map(
      () => createAudioPlayer(null, { updateInterval: 250, keepAudioSessionActive: false }) as unknown as AudioPlayer
    );
  }

  private attachPlayers() {
    this.subs.forEach((s) => safe(() => s.remove()));
    this.subs = [];
    this.players.forEach((p) => {
      this.subs.push(p.addListener('playbackStatusUpdate', (s: AudioStatus) => this.onStatus(p, s)));
    });
  }

  private handleRemote(cmd: string, pos?: number) {
    // сразу после переключения режима плееров iOS может прислать системное прерывание сессии — игнорируем только его,
    // а прямые нажатия пользователя на экране блокировки / в виджете обрабатываем всегда
    if ((cmd === 'interruption_pause' || cmd === 'interruption_play') && Date.now() < this.syncGuardUntil) {
      this.syncLockScreenPlayback();
      return;
    }
    if (cmd === 'play' || cmd === 'interruption_play') {
      if (!this.playIntent) this.togglePlay();
      else this.syncLockScreenPlayback();
    } else if (cmd === 'pause' || cmd === 'interruption_pause') {
      if (cmd === 'interruption_pause') this.audioSessionConfigured = false;
      if (this.playIntent) this.togglePlay();
      else this.syncLockScreenPlayback();
    } else if (cmd === 'toggle') this.togglePlay();
    else if (cmd === 'next') this.next();
    else if (cmd === 'previous') this.previous();
    else if (cmd === 'seek' && pos !== undefined) this.seek(pos);
  }

  /** Возвращает true, если для реверберации/8D доступен нативный модуль */
  get fxNativeReady() {
    return fxNativeAvailable();
  }

  private applyFx(p: AudioPlayer) {
    const f = this.fxd;
    safe(() => {
      p.setReverb?.(f.reverb);
      p.setSpatial?.(f.spatial);
      p.setPitchCents?.(f.cents);
      // time-pitch (самый тяжёлый узел цепочки) включаем только когда нужен темп/тон: Slowed, Speed Up или подгон BPM
      p.setTempoProcessing?.(this.needTempo());
      // Без нативного движка: Slowed / Speed Up работают «по-кассетному» (темп и тон вместе — так и задумано);
      // подгон BPM при склейке — с сохранением высоты тона (темп меняется всего 1–2 раза, см. STEP_SWAP_P), тон не «прыгает».
      if (!p.isFx) p.shouldCorrectPitch = !f.tape;
    });
  }

  /** Нужна ли обработка темпа/тона (иначе нативный time-pitch отключается — заметно меньше нагрузка на процессор) */
  private needTempo(): boolean {
    return (
      this.fxd.speed !== 1 ||
      Boolean(this.trans?.plan.tempo) ||
      (this.dj.crossfadeEnabled && (this.dj.bpmTransitionEnabled || Boolean(this.dj.mashupEnabled)))
    );
  }

  /** Кэш последней выставленной скорости: повторная установка того же значения у AVPlayer = лишний провал звука */
  private rateCache = new WeakMap<object, number>();

  /** Загрузка файла в плеер: заодно сбрасывает кэш скорости (у нового трека скорость выставляется заново) */
  private load(p: AudioPlayer, uri: string) {
    this.rateCache.delete(p);
    p.replace({ uri });
  }

  /** Скорость плеера = скорость склейки (подгон BPM) × скорость эффекта (Slowed / Speed Up) */
  private setRate(p: AudioPlayer, djRate: number) {
    const r = clamp(djRate * this.fxd.speed, 0.25, 2);
    const prev = this.rateCache.get(p);
    if (prev !== undefined && Math.abs(prev - r) < 1e-4) return;
    // В обычном режиме при 1.0x не вызываем setPlaybackRate(1, 'high'), чтобы не запускать спектральный питч-алгоритм
    if (!p.isFx && prev === undefined && Math.abs(r - 1) < 1e-4) {
      this.rateCache.set(p, 1);
      return;
    }
    this.rateCache.set(p, r);
    if (!p.isFx && this.fxd.tape) safe(() => p.setPlaybackRate(r));
    else safe(() => p.setPlaybackRate(r, PITCH_Q));
  }

  private resetDjFxIfDirty(p: AudioPlayer) {
    if (!this.dirtyDjFx.has(p)) return;
    this.dirtyDjFx.delete(p);
    safe(() => {
      p.setDjEq?.(0, 0, 0);
      p.setMashupStem?.(0, 0);
    });
  }

  private clearPreload() {
    if (this.preloadTimer) {
      clearTimeout(this.preloadTimer);
      this.preloadTimer = null;
    }
    this.preloadedNext = null;
  }

  private schedulePreloadUpcoming() {
    if (this.preloadTimer) {
      clearTimeout(this.preloadTimer);
      this.preloadTimer = null;
    }
    this.preloadTimer = setTimeout(() => {
      this.preloadTimer = null;
      if (!this.playIntent || this.trans || this.prep) return;
      const nextIdx = this.nextIndexAuto();
      if (nextIdx === null) return;
      const nxt = this.state.queue[nextIdx];
      if (!nxt || nxt.id === this.currentTrack?.id) return;
      const uri = resolveTrackUri(nxt.uri || nxt.id);
      if (this.mode === 'fx') {
        preloadFile(uri).catch(() => {});
        return;
      }
      if (!this.dj.crossfadeEnabled) {
        const idle = this.B;
        if (this.preloadedNext && this.preloadedNext.id === nxt.id && this.preloadedNext.player === idle) {
          return;
        }
        safe(() => {
          idle.pause();
          this.load(idle, uri);
          idle.volume = 0;
          idle.muted = true;
        });
        this.applyFx(idle);
        this.setRate(idle, 1);
        this.preloadedNext = { id: nxt.id, player: idle };
      }
    }, 250);
  }

  setFx(fx: FxSettings) {
    this.fx = fx;
    this.fxd = deriveFx(fx);
    this.updateMode();
    if (this.currentTrack) this.syncLockScreenPlayback();
  }

  /**
   * Нативный движок (AVAudioEngine) нужен для реверберации/8D и для DJ-подгона BPM:
   * его time-pitch меняет темп плавно, без «рваного» звука, который даёт AVPlayer при частой смене скорости.
   */
  private updateMode() {
    const needFx =
      this.fxd.reverb > 0 ||
      this.fxd.spatial ||
      (this.dj.crossfadeEnabled && (this.dj.bpmTransitionEnabled || Boolean(this.dj.mashupEnabled)));
    const want: 'native' | 'fx' = needFx && fxNativeAvailable() ? 'fx' : 'native';
    if (want === 'native' && this.mode === 'fx') {
      // Эффекты выключили, пока музыка играет: пересоздавать плееры посреди трека — значит прервать звук.
      // Остаёмся на AVAudioEngine без эффектов (реверберация 0 — узел в обходе) и меняем режим на паузе / при смене трека.
      if (!this.playIntent && !this.trans) {
        this.switchMode('native');
        this.pendingNative = false;
      } else {
        this.pendingNative = true;
        this.players.forEach((p) => this.applyFx(p));
        if (!this.trans) {
          this.setRate(this.A, 1);
          this.setRate(this.B, 1);
        }
      }
    } else if (want !== this.mode) {
      this.pendingNative = false;
      this.switchMode(want);
    } else {
      this.pendingNative = false;
      this.players.forEach((p) => this.applyFx(p));
      if (!this.trans) {
        this.setRate(this.A, 1);
        this.setRate(this.B, 1);
      }
    }
    this.prep = null;
  }

  /** Если эффекты уже не нужны — возвращаем обычные плееры (вызывается на паузе или при смене трека, где разрыв звука не слышен) */
  private applyPendingMode(restore: boolean) {
    if (!this.pendingNative || this.mode !== 'fx') return;
    this.pendingNative = false;
    const needFx =
      this.fxd.reverb > 0 ||
      this.fxd.spatial ||
      (this.dj.crossfadeEnabled && (this.dj.bpmTransitionEnabled || Boolean(this.dj.mashupEnabled)));
    if (needFx && fxNativeAvailable()) return;
    this.switchMode('native', restore);
  }

  /** Активен ли нативный движок (для диагностики в настройках) */
  get fxActive() {
    return this.mode === 'fx';
  }

  /** Переключает «обычные» плееры ↔ плееры эффектов, сохраняя трек, позицию и состояние воспроизведения */
  private switchMode(mode: 'native' | 'fx', restore = true) {
    if (mode === this.mode) return;
    const cur = restore ? this.currentTrack : undefined;
    const pos = this.getPosition();
    const was = this.playIntent;
    if (this.trans) this.cancelTransition();
    // Именно здесь раньше «ставилась на паузу» музыка: новый плеер ещё грузился и отдавал статус «пауза», а движок
    // принимал это за внешнюю паузу (звонок / наушники) и выключал воспроизведение. Теперь окно защиты + FX-плеер не синхронизируется по статусу.
    this.lastCommandAt = Date.now();
    this.syncGuardUntil = Date.now() + 3000;

    this.subs.forEach((s) => safe(() => s.remove()));
    this.subs = [];
    this.players.forEach((p) =>
      safe(() => {
        p.pause();
        p.clearLockScreenControls();
        p.remove();
      })
    );
    this.mode = mode;
    this.players = this.makePlayers(mode);
    this.active = 0;
    this.prep = null;
    this.clearPreload();
    this.attachPlayers();
    this.players.forEach((p) => this.applyFx(p));
    this.set({ player: this.players[0] });

    if (cur) {
      const a = this.A;
      const token = ++this.playToken;
      const uri = resolveTrackUri(cur.uri || cur.id);
      safe(() => {
        this.load(a, uri);
        a.volume = this.master();
        a.muted = false;
      });
      this.setRate(a, 1);
      if (pos > 0.5) safe(() => a.seekTo(pos));
      this.updateLockScreen(a, cur);
      if (was) {
        if (a.isFx) {
          // цепочка команд плеера эффектов сама выстраивает порядок «загрузка → перемотка → play», сессию активирует replace()
          safe(() => a.play());
        } else {
          configureAudioSession(true).then(() => {
            if (token === this.playToken && this.playIntent) safe(() => a.play());
          });
        }
      }
    }
  }

  /** Повторно активирует аудио-сессию (при возврате в приложение, только если музыка реально играет) */
  resyncSession() {
    if (this.playIntent) {
      configureAudioSession(true).then(() => {
        this.audioSessionConfigured = true;
      });
    }
    const t = this.currentTrack;
    if (t) this.updateLockScreen(this.uiPlayer(), t);
  }

  private isFilteredOrSorted(): boolean {
    return (
      Boolean(this.query) ||
      Boolean(this.filterArtist) ||
      Boolean(this.filterAlbum) ||
      this.sortMode !== 'default' ||
      this.groupByAlbum ||
      this.onlyWithLyrics ||
      this.onlyWithArtwork
    );
  }

  /** Обновляет данные треков (теги, обложки дочитываются в фоне) без сброса очереди и воспроизведения */
  patchTracks(updated: TrackFile[]) {
    if (updated.length === 0) return;
    const map = new Map(updated.map((t) => [t.id, t]));
    this.library = this.library.map((t) => map.get(t.id) ?? t);
    if (this.isFilteredOrSorted() && !this.state.customReordered) {
      // сортировка/поиск зависят от тегов: пока они дочитываются, очередь пересобирается
      const d = this.deriveQueue();
      const applied = this.applyUpNextToDerived(d.queue, d.index);
      this.set({ queue: applied.queue, index: applied.index, pinned: d.pinned, upNextCount: applied.upNextCount });
    } else {
      const queue = this.state.queue.map((t) => map.get(t.id) ?? t);
      this.set({ queue });
    }
    const cur = this.currentTrack;
    if (cur && map.has(cur.id)) this.updateLockScreen(this.uiPlayer(), cur);
  }

  /* ───────────── подписка ───────────── */

  subscribe = (l: () => void) => {
    this.listeners.add(l);
    return () => {
      this.listeners.delete(l);
    };
  };
  getState = () => this.state;

  private set(patch: Partial<EngineState>) {
    this.state = { ...this.state, ...patch };
    this.listeners.forEach((l) => l());
  }

  configure(opts: {
    bpmLookup?: (t: TrackFile) => number | undefined;
    gridLookup?: (t: TrackFile) => BeatGrid | undefined;
    onMixingChange?: (mixing: boolean) => void;
    onTrackChange?: (cur: TrackFile | undefined, upcoming: (TrackFile | undefined)[]) => void;
    onPersist?: (s: { order: string[]; shuffle: boolean; repeat: RepeatMode; volume: number; lastTrackId?: string }) => void;
  }) {
    if (opts.bpmLookup) this.bpmLookup = opts.bpmLookup;
    if (opts.gridLookup) this.gridLookup = opts.gridLookup;
    if (opts.onMixingChange) this.onMixingChange = opts.onMixingChange;
    if (opts.onTrackChange) this.onTrackChange = opts.onTrackChange;
    if (opts.onPersist) this.onPersist = opts.onPersist;
  }

  setDJ(dj: DJSettings) {
    const prev = this.dj;
    this.dj = dj;
    if (
      this.trans &&
      (!dj.crossfadeEnabled ||
        Boolean(dj.mashupEnabled) !== Boolean(prev.mashupEnabled) ||
        Boolean(dj.bpmTransitionEnabled) !== Boolean(prev.bpmTransitionEnabled))
    ) {
      this.cancelTransition();
    }
    this.prep = null;
    this.mixBlockedFor = null;
    this.updateMode();
    this.syncTimers();
  }

  /* ───────────── геттеры для UI ───────────── */

  private get A() {
    return this.players[this.active];
  }
  private get B() {
    return this.players[1 - this.active];
  }
  /** плеер, чей трек сейчас показан в UI */
  private uiPlayer(): AudioPlayer {
    return this.trans?.uiSwitched ? this.trans.to : this.A;
  }
  get currentTrack(): TrackFile | undefined {
    return this.state.queue[this.state.index];
  }
  getPosition(): number {
    if (this.lastSeekTarget && Date.now() - this.lastSeekTarget.requestedAt < 400) {
      return this.lastSeekTarget.time;
    }
    return safe(() => this.uiPlayer().currentTime) ?? 0;
  }
  getDuration(): number {
    return safe(() => this.uiPlayer().duration) ?? 0;
  }

  /* ───────────── библиотека и очередь ───────────── */

  /**
   * Очередь = (порядок библиотеки | перемешанный порядок) → сортировка → поиск.
   * Играющий трек всегда присутствует в очереди: если он не подходит под фильтр, он ставится первым (pinned) —
   * доиграет, а дальше плеер пойдёт строго по найденным трекам.
   */
  private deriveQueue(curId: string | undefined = this.currentTrack?.id, shuffle: boolean = this.state.shuffle) {
    const byId = new Map(this.library.map((t) => [t.id, t]));
    const disableShuffle = this.sortMode !== 'default' || this.groupByAlbum || Boolean(this.filterAlbum);
    // Если включена кастомная сортировка, группировка по альбомам или фильтр альбома — порядок задаётся ими, а не перемешиванием
    const ids = shuffle && !disableShuffle ? this.shufflePerm : this.baseOrder;
    const baseList: TrackFile[] = [];
    for (const id of ids) {
      const t = byId.get(id);
      if (t) baseList.push(t);
    }
    let list = applyTrackFilterAndSort(baseList, {
      query: this.query,
      searchLyrics: this.searchLyrics,
      artist: this.filterArtist,
      album: this.filterAlbum,
      sort: this.sortMode,
      groupByAlbum: this.groupByAlbum,
      onlyWithLyrics: this.onlyWithLyrics,
      onlyWithArtwork: this.onlyWithArtwork,
    });
    let index = -1;
    let pinned = false;
    const cur = curId ? byId.get(curId) : undefined;
    if (cur) {
      index = list.findIndex((t) => t.id === cur.id);
      if (index < 0) {
        list = [cur, ...list];
        index = 0;
        pinned = true;
      }
    }
    return { queue: list, index, pinned };
  }

  /**
   * Smart Weighted Shuffle:
   * Треки, которые слушаются чаще, получают больший вес и оказываются ближе к началу.
   * Скипнутые треки получают меньший вес, но не удаляются совсем.
   * Алгоритм: Efraimidis-Spirakis weighted sampling (O(N log N)).
   */
  private makeShufflePerm(curId?: string): string[] {
    const rest = this.library.map((t) => t.id).filter((id) => id !== curId);
    const weights = statsService.getTrackWeights();
    const weighted = rest.map((id) => {
      const w = weights.get(id) ?? 1;
      const key = Math.pow(Math.random(), 1 / Math.max(0.01, w));
      return { id, key };
    });
    weighted.sort((a, b) => b.key - a.key);
    const shuffled = weighted.map((item) => item.id);
    return curId ? [curId, ...shuffled] : shuffled;
  }

  setLibrary(tracks: TrackFile[], savedOrder?: string[], savedLastId?: string) {
    const prevCurrentId = this.currentTrack?.id;
    this.library = tracks;
    const byId = new Map(tracks.map((t) => [t.id, t]));

    const ordered: string[] = [];
    const seen = new Set<string>();
    for (const id of savedOrder ?? this.baseOrder) {
      if (byId.has(id) && !seen.has(id)) {
        ordered.push(id);
        seen.add(id);
      }
    }
    for (const t of tracks) if (!seen.has(t.id)) ordered.push(t.id);
    this.baseOrder = ordered;

    if (this.state.shuffle) {
      // перемешанный порядок сохраняется; новые файлы дописываются в конец
      const inPerm = new Set<string>();
      const perm: string[] = [];
      for (const id of this.shufflePerm) {
        if (byId.has(id) && !inPerm.has(id)) {
          perm.push(id);
          inPerm.add(id);
        }
      }
      for (const id of ordered) if (!inPerm.has(id)) perm.push(id);
      this.shufflePerm = perm;
    }

    const wantedId = prevCurrentId ?? savedLastId;
    const d = this.deriveQueue(wantedId);
    let index = d.index;
    const prevWasDeleted = Boolean(prevCurrentId && !byId.has(prevCurrentId));

    // Если во время активной склейки удалили входящий трек — отменяем переход, чтобы не переключиться на удалённый файл
    if (this.trans && !byId.has(this.trans.toId)) {
      this.cancelTransition();
    }

    if (prevWasDeleted) {
      if (this.trans) this.cancelTransition();
      this.playIntent = false;
      this.playToken++;
      safe(() => {
        this.A.pause();
        this.B.pause();
      });
      statsService.finalizeCurrent(true);
      index = d.queue.length > 0 ? 0 : -1;
      const upNextCount = this.syncUpNextState(d.queue, index);
      this.set({ queue: d.queue, index, isPlaying: false, duration: 0, pinned: d.pinned, upNextCount });
      this.syncTimers();
      if (index >= 0) {
        this.prepare(index);
      } else {
        safe(() => WoufyFX?.clearNowPlaying());
        this.notifyTrackChange();
      }
      return;
    }

    if (index < 0 && d.queue.length > 0 && !this.playIntent) index = 0;

    const changed = d.queue[index]?.id !== prevCurrentId;
    const upNextCount = this.syncUpNextState(d.queue, index);
    this.clearPreload();
    this.set({ queue: d.queue, index, pinned: d.pinned, upNextCount });
    if (changed && index >= 0) this.prepare(index);
    else this.notifyTrackChange();
    if (this.playIntent) this.schedulePreloadUpcoming();
  }

  /** Загружает трек в активный плеер без запуска (после старта приложения) */
  private prepare(index: number) {
    const t = this.state.queue[index];
    if (!t) return;
    const uri = resolveTrackUri(t.uri || t.id);
    safe(() => {
      this.load(this.A, uri);
      this.A.volume = this.master();
      this.A.setDjEq?.(0, 0, 0);
      this.A.setMashupStem?.(0, 0);
    });
    this.applyFx(this.A);
    this.updateLockScreen(this.A, t);
    this.notifyTrackChange();
  }

  private upcoming(): (TrackFile | undefined)[] {
    const { queue, index } = this.state;
    const n = queue.length;
    if (n === 0 || index < 0) return [];
    return [queue[(index + 1) % n], queue[(index + 2) % n]];
  }

  private notifyTrackChange() {
    const cur = this.currentTrack;
    // смена очереди/rescan не должны обрывать идущую сессию прослушивания (иначе один трек считается дважды)
    if (this.playIntent && cur && !statsService.isTracking(cur.id)) {
      statsService.onTrackStart(cur, this.state.duration, this.getPosition());
    }
    this.onTrackChange(cur, this.upcoming());
    this.persist();
  }

  private persist() {
    this.onPersist({
      order: this.baseOrder,
      shuffle: this.state.shuffle,
      repeat: this.state.repeat,
      volume: this.state.volume,
      lastTrackId: this.currentTrack?.id,
    });
  }

  /** Исходный порядок библиотеки (для сброса сортировки) */
  libraryOrder(): TrackFile[] {
    return [...this.library];
  }

  /** Склейка, идущая в момент изменения очереди, завершается/отменяется — следующий трек мог измениться */
  private settleTransition() {
    if (!this.trans) return;
    if (this.trans.uiSwitched) this.commitTransition();
    else this.cancelTransition();
  }

  moveQueueItem(from: number, to: number) {
    const q = [...this.state.queue];
    if (from < 0 || from >= q.length || to < 0 || to >= q.length || from === to) return;
    this.settleTransition();
    const prevIndex = this.state.index;
    const prevUpCount = this.upNextIds.length;
    const wasUpNext =
      prevIndex >= 0 &&
      prevUpCount > 0 &&
      from >= prevIndex + 1 &&
      from <= prevIndex + prevUpCount;

    const [item] = q.splice(from, 1);
    q.splice(to, 0, item);
    let index = prevIndex;
    if (from === index) index = to;
    else if (from < index && to >= index) index -= 1;
    else if (from > index && to <= index) index += 1;

    let upNextCount = this.upNextIds.length;
    if (prevUpCount > 0 && index >= 0) {
      if (wasUpNext) {
        const stayedInUpNext = to >= index + 1 && to <= index + prevUpCount;
        const nextCount = stayedInUpNext ? prevUpCount : prevUpCount - 1;
        this.upNextIds = q.slice(index + 1, index + 1 + nextCount).map((t) => t.id);
      } else if (from !== prevIndex) {
        const enteredUpNext = to >= index + 1 && to <= index + prevUpCount;
        const nextCount = enteredUpNext ? prevUpCount + 1 : prevUpCount;
        this.upNextIds = q.slice(index + 1, index + 1 + nextCount).map((t) => t.id);
      }
      upNextCount = this.syncUpNextState(q, index);
    }

    const isFilteredOrSorted = this.isFilteredOrSorted();
    if (!isFilteredOrSorted) {
      const ids = q.map((t) => t.id);
      if (this.state.shuffle) this.shufflePerm = ids;
      else this.baseOrder = ids;
    }

    this.prep = null;
    this.clearPreload();
    this.set({
      queue: q,
      index,
      upNextCount,
      customReordered: isFilteredOrSorted ? true : this.state.customReordered,
    });
    this.schedulePreloadUpcoming();
    setTimeout(() => this.persist(), 50);
    this.onTrackChange(this.currentTrack, this.upcoming());
  }

  /** FIFO-очередь «Играть следующим»: если после трека 1 добавить трек 2, а потом трек 3, то порядок будет 1 → 2 → 3 */
  private upNextIds: string[] = [];

  private syncUpNextState(queue: TrackFile[], index: number): number {
    if (this.upNextIds.length === 0) return 0;
    if (index < 0 || index >= queue.length) {
      this.upNextIds = [];
      return 0;
    }
    const curId = queue[index]?.id;
    // Потребляем голову upNextIds только если реально перешли на первый отложенный трек
    let ids = this.upNextIds[0] === curId ? this.upNextIds.slice(1) : this.upNextIds;
    const inQueue = new Set(queue.map((t) => t.id));
    ids = ids.filter((id) => inQueue.has(id));
    // Валидируем строго непрерывный блок сразу после index (возврат к прошлому треку не помечает промежуточные как Up Next!)
    const valid: string[] = [];
    for (let i = 0; i < ids.length; i++) {
      const slot = queue[index + 1 + i];
      if (!slot || slot.id !== ids[i]) break;
      valid.push(ids[i]);
    }
    this.upNextIds = valid;
    return valid.length;
  }

  /** Вставляет сохранённые вручную «Следующими» треки прямо после текущего трека в пересобранной очереди */
  private applyUpNextToDerived(
    queue: TrackFile[],
    index: number
  ): { queue: TrackFile[]; index: number; upNextCount: number } {
    const finalQueue = [...queue];
    let finalIndex = index;
    if (this.upNextIds.length > 0 && finalIndex >= 0) {
      const byId = new Map(this.library.map((t) => [t.id, t]));
      const curId = finalQueue[finalIndex]?.id;
      const keepUpNext = this.upNextIds.filter((id) => id !== curId && byId.has(id));
      if (keepUpNext.length > 0) {
        const upSet = new Set(keepUpNext);
        const filteredQ = finalQueue.filter((t) => !upSet.has(t.id));
        const newCurIdx = filteredQ.findIndex((t) => t.id === curId);
        if (newCurIdx >= 0) {
          const upTracks = keepUpNext.map((id) => byId.get(id)!);
          filteredQ.splice(newCurIdx + 1, 0, ...upTracks);
          finalQueue.splice(0, finalQueue.length, ...filteredQ);
          finalIndex = newCurIdx;
        }
      }
    }
    const upNextCount = this.syncUpNextState(finalQueue, finalIndex);
    return { queue: finalQueue, index: finalIndex, upNextCount };
  }

  /** Добавляет любой трек библиотеки в конец блока «Поставлены следующими» (FIFO) — работает даже если в Треках открыт поиск */
  enqueueNextTrack(trackId: string): number {
    this.settleTransition();
    const hadIndex = this.state.index >= 0;
    const curIdx = hadIndex ? this.state.index : 0;
    this.syncUpNextState(this.state.queue, curIdx);
    const curId = this.state.queue[curIdx]?.id;
    if (!trackId || trackId === curId) return curIdx;

    let q = [...this.state.queue];
    let fromIndex = q.findIndex((t) => t.id === trackId);
    if (fromIndex < 0) {
      const libTrack = this.library.find((t) => t.id === trackId);
      if (!libTrack) return -1;
      q.push(libTrack);
      fromIndex = q.length - 1;
    }

    // Убираем дубликат из upNextIds, если трек уже был там, и ставим в конец FIFO-блока
    const prevCount = this.upNextIds.length;
    const existed = this.upNextIds.includes(trackId);
    this.upNextIds = this.upNextIds.filter((id) => id !== trackId);
    const offset = existed ? Math.max(0, prevCount - 1) : prevCount;
    this.upNextIds.push(trackId);

    const [item] = q.splice(fromIndex, 1);
    let nextCurIdx = curIdx;
    if (fromIndex < curIdx) nextCurIdx -= 1;
    const insertAt = clamp(nextCurIdx + 1 + offset, 0, q.length);
    q.splice(insertAt, 0, item);

    // Обновляем базовый порядок (если очередь не отфильтрована)
    const isFilteredOrSorted = this.isFilteredOrSorted();
    if (!isFilteredOrSorted) {
      const ids = q.map((t) => t.id);
      if (this.state.shuffle) this.shufflePerm = ids;
      else this.baseOrder = ids;
    }

    this.prep = null;
    this.clearPreload();
    this.set({
      queue: q,
      index: nextCurIdx,
      upNextCount: this.upNextIds.length,
      customReordered: isFilteredOrSorted ? true : this.state.customReordered,
    });
    if (!hadIndex && q.length > 0) this.prepare(nextCurIdx);
    this.schedulePreloadUpcoming();
    setTimeout(() => this.persist(), 50);
    this.onTrackChange(this.currentTrack, this.upcoming());
    return insertAt;
  }

  /** Сбрасывает фильтр и сортировку очереди, возвращая полную библиотеку без остановки текущего трека */
  clearQueueFilter() {
    this.setFilter({
      query: '',
      artist: null,
      album: null,
      sort: 'default',
      groupByAlbum: false,
      searchLyrics: false,
      onlyWithLyrics: false,
      onlyWithArtwork: false,
    });
  }

  /** Сбрасывает ручную очередь («Поставлены следующими» и перетаскивания), не останавливая текущий трек */
  resetQueue() {
    this.resetCustomReorder();
  }

  /** Сбрасывает ручные перестановки треков и возвращает очередь к порядку текущего фильтра/сортировки */
  resetCustomReorder() {
    this.settleTransition();
    this.upNextIds = [];
    const d = this.deriveQueue();
    this.prep = null;
    this.clearPreload();
    this.set({
      queue: d.queue,
      index: d.index,
      pinned: d.pinned,
      customReordered: false,
      upNextCount: 0,
    });
    this.schedulePreloadUpcoming();
    this.onTrackChange(this.currentTrack, this.upcoming());
  }

  setShuffle(on: boolean) {
    if (on === this.state.shuffle) return;
    this.settleTransition();
    const cur = this.currentTrack;
    if (on) {
      // каждое включение — новый взвешенный порядок (веса учитывают дослушивания/скипы)
      this.shufflePerm = this.makeShufflePerm(cur?.id);
      this.sortMode = 'default';
      this.groupByAlbum = false;
    } else if (this.sortMode === 'default' && !this.groupByAlbum && this.shufflePerm.length > 0) {
      // выключение оставляет текущий (перемешанный) порядок как базовый
      this.baseOrder = [...this.shufflePerm];
    }
    const d = this.deriveQueue(cur?.id, on);
    this.upNextIds = [];
    this.prep = null;
    this.clearPreload();
    this.set({
      shuffle: on,
      sort: this.sortMode,
      groupByAlbum: this.groupByAlbum,
      queue: d.queue,
      index: d.index,
      pinned: d.pinned,
      customReordered: false,
      upNextCount: 0,
    });
    this.schedulePreloadUpcoming();
    this.persist();
    this.onTrackChange(this.currentTrack, this.upcoming());
  }

  /**
   * Комбинируемые фильтры и сортировка Очереди (альбом + группировка по альбомам + недавно добавленные + с текстом + с обложкой + артист).
   */
  setFilter(patch: {
    query?: string;
    artist?: string | null;
    album?: string | null;
    sort?: SortOption | 'album';
    groupByAlbum?: boolean;
    searchLyrics?: boolean;
    onlyWithLyrics?: boolean;
    onlyWithArtwork?: boolean;
  }) {
    const nq = patch.query !== undefined ? normQuery(patch.query) : this.query;
    const na = patch.artist !== undefined ? (patch.artist?.trim() || null) : this.filterArtist;
    const nal = patch.album !== undefined ? (patch.album?.trim() || null) : this.filterAlbum;
    let ns: SortOption = this.sortMode;
    let ng: boolean = this.groupByAlbum;
    if (patch.sort !== undefined) {
      const norm = normalizeSortAndGroup(patch.sort, patch.groupByAlbum ?? (patch.sort === 'album' ? true : this.groupByAlbum));
      ns = norm.sort;
      ng = norm.groupByAlbum;
    } else if (patch.groupByAlbum !== undefined) {
      ng = patch.groupByAlbum;
    }
    const nsl = patch.searchLyrics !== undefined ? patch.searchLyrics : this.searchLyrics;
    const nol = patch.onlyWithLyrics !== undefined ? patch.onlyWithLyrics : this.onlyWithLyrics;
    const noa = patch.onlyWithArtwork !== undefined ? patch.onlyWithArtwork : this.onlyWithArtwork;
    const isSortExplicit = patch.sort !== undefined || patch.groupByAlbum !== undefined;
    if (
      !isSortExplicit &&
      nq === this.query &&
      na === this.filterArtist &&
      nal === this.filterAlbum &&
      ns === this.sortMode &&
      ng === this.groupByAlbum &&
      nsl === this.searchLyrics &&
      nol === this.onlyWithLyrics &&
      noa === this.onlyWithArtwork &&
      !this.state.customReordered
    ) {
      return;
    }
    this.settleTransition();
    this.query = nq;
    this.filterArtist = na;
    this.filterAlbum = nal;
    this.sortMode = ns;
    this.groupByAlbum = ng;
    this.searchLyrics = nsl;
    this.onlyWithLyrics = nol;
    this.onlyWithArtwork = noa;
    // При выборе сортировки, группировки по альбомам или фильтра альбома отключаем shuffle
    const shuffle = ns !== 'default' || ng || Boolean(nal) ? false : this.state.shuffle;
    const d = this.deriveQueue(undefined, shuffle);

    // Сохраняем вручную поставленные «Следующими» треки прямо после текущего
    const applied = this.applyUpNextToDerived(d.queue, d.index);
    const finalQueue = applied.queue;
    d.index = applied.index;
    const upNextCount = applied.upNextCount;
    const labelParts: string[] = [];
    if (na) labelParts.push(na);
    if (nal) labelParts.push(`Альбом: ${nal}`);
    if (patch.query?.trim()) labelParts.push(`«${patch.query.trim()}»`);
    else if (nq) labelParts.push(`«${nq}»`);
    if (nol) labelParts.push('с текстом');
    if (noa) labelParts.push('с обложкой');
    if (ng) labelParts.push('по альбомам');
    if (ns !== 'default') {
      const sortNames: Record<SortOption, string> = {
        default: '',
        recent: 'недавние',
        title: 'А–Я',
        artist: 'по артисту',
      };
      labelParts.push(sortNames[ns]);
    }
    const activeFilterLabel = labelParts.length > 0 ? labelParts.join(' · ') : null;
    const isFiltered = this.isFilteredOrSorted();
    this.prep = null;
    this.clearPreload();
    this.set({
      shuffle,
      queue: finalQueue,
      index: d.index,
      pinned: d.pinned,
      sort: ns,
      groupByAlbum: ng,
      filtered: isFiltered,
      filterArtist: na,
      filterAlbum: nal,
      onlyWithLyrics: nol,
      onlyWithArtwork: noa,
      customReordered: false,
      upNextCount,
      activeFilterLabel,
    });
    this.schedulePreloadUpcoming();
    this.onTrackChange(this.currentTrack, this.upcoming());
  }

  setRepeat(mode: RepeatMode) {
    this.set({ repeat: mode });
    this.persist();
  }

  /** Множитель громкости плееров: при системной громкости плееры играют на 100% (громкость задаёт сам телефон) */
  private master(): number {
    return volumeService.isAvailable() ? 1 : this.state.volume;
  }

  /**
   * syncToDevice=true — значение пришло из приложения (слайдер): пишем в системную громкость.
   * syncToDevice=false — значение прочитано с устройства: только обновляем слайдер.
   */
  private scheduleVolumePersist() {
    if (this.persistVolTimer) clearTimeout(this.persistVolTimer);
    this.persistVolTimer = setTimeout(() => {
      this.persistVolTimer = null;
      this.persist();
    }, 300);
  }

  setVolume(v: number, syncToDevice = true) {
    const volume = clamp(v, 0, 1);
    if (syncToDevice) this.lastUserVolumeChangeAt = Date.now();
    this.set({ volume });
    if (syncToDevice) volumeService.setVolume(volume);
    if (!volumeService.isAvailable() && !this.trans) {
      safe(() => {
        this.A.volume = volume;
      });
    }
    this.scheduleVolumePersist();
  }

  /* ───────────── управление воспроизведением ───────────── */

  /**
   * Запускает выбранный трек, СОХРАНЯЯ текущую очередь и вручную поставленные «Следующими» треки.
   * Если трека нет в отфильтрованной очереди, аккуратно вставляет его сразу после текущего, не сбрасывая очередь и фильтры.
   */
  playTrack(trackOrId: TrackFile | string, seekTo?: number) {
    const id = typeof trackOrId === 'string' ? trackOrId : trackOrId.id;
    const q = [...this.state.queue];
    const existingIdx = q.findIndex((t) => t.id === id);

    // Если есть вручную поставленные «Следующими» треки — сохраняем их сразу после нового играющего трека
    const keepUpNext = this.upNextIds.filter((uid) => uid !== id);

    if (existingIdx >= 0) {
      if (keepUpNext.length > 0) {
        const upSet = new Set(keepUpNext);
        const upTracks = keepUpNext
          .map((uid) => q.find((t) => t.id === uid) ?? this.library.find((t) => t.id === uid))
          .filter((t): t is TrackFile => Boolean(t));
        const stripped = q.filter((t) => !upSet.has(t.id));
        const newIdx = stripped.findIndex((t) => t.id === id);
        if (newIdx >= 0) {
          stripped.splice(newIdx + 1, 0, ...upTracks);
          this.upNextIds = keepUpNext;
          this.set({ queue: stripped, upNextCount: keepUpNext.length });
          this.playIndex(newIdx, seekTo);
          return;
        }
      }
      this.playIndex(existingIdx, seekTo);
      return;
    }

    const libTrack = this.library.find((t) => t.id === id);
    if (!libTrack) return;

    // Вставляем выбранный трек в очередь сразу после текущего (или в начало), не ломая существующую очередь и фильтры
    const insertAt = this.state.index >= 0 ? Math.min(this.state.index + 1, q.length) : 0;
    q.splice(insertAt, 0, libTrack);
    if (keepUpNext.length > 0) {
      const upSet = new Set(keepUpNext);
      const upTracks = keepUpNext
        .map((uid) => q.find((t) => t.id === uid) ?? this.library.find((t) => t.id === uid))
        .filter((t): t is TrackFile => Boolean(t));
      const stripped = q.filter((t) => !upSet.has(t.id));
      const newIdx = stripped.findIndex((t) => t.id === id);
      if (newIdx >= 0) {
        stripped.splice(newIdx + 1, 0, ...upTracks);
        this.upNextIds = keepUpNext;
        this.set({ queue: stripped, upNextCount: keepUpNext.length });
        this.playIndex(newIdx, seekTo);
        return;
      }
    }
    this.set({ queue: q });
    this.playIndex(insertAt, seekTo);
  }

  /** Воспроизведение треков из Топ-10: сначала играет выбранный трек, затем остальные из топа, затем обычная библиотека */
  playTopTracks(topList: TrackFile[], startIndex: number) {
    if (topList.length === 0 || startIndex < 0 || startIndex >= topList.length) return;
    this.settleTransition();
    const selectedId = topList[startIndex].id;
    // берём только треки, реально существующие в библиотеке (иначе индексы очереди разъезжаются с топом)
    const byId = new Map(this.library.map((t) => [t.id, t]));
    const playable = topList.map((t) => byId.get(t.id)).filter((t): t is TrackFile => !!t);
    const start = playable.findIndex((t) => t.id === selectedId);
    if (start < 0) return;
    const topIds = new Set(playable.map((t) => t.id));
    const topOrdered = [...playable.slice(start), ...playable.slice(0, start)];
    const rest = this.library.filter((t) => !topIds.has(t.id));
    this.baseOrder = [...topOrdered, ...rest].map((t) => t.id);
    this.shufflePerm = this.makeShufflePerm(selectedId);
    // сбрасываем поиск/сортировку ВНУТРИ движка, иначе deriveQueue пересортирует/отфильтрует очередь
    this.query = '';
    this.filterArtist = null;
    this.filterAlbum = null;
    this.sortMode = 'default';
    this.groupByAlbum = false;
    this.searchLyrics = false;
    this.onlyWithLyrics = false;
    this.onlyWithArtwork = false;
    const d = this.deriveQueue(selectedId, false);
    this.upNextIds = [];
    this.prep = null;
    this.clearPreload();
    this.set({
      queue: d.queue,
      index: d.index,
      sort: 'default',
      groupByAlbum: false,
      filtered: false,
      filterArtist: null,
      filterAlbum: null,
      onlyWithLyrics: false,
      onlyWithArtwork: false,
      shuffle: false,
      pinned: d.pinned,
      customReordered: false,
      upNextCount: 0,
      activeFilterLabel: null,
    });
    this.playIndex(d.index);
  }

  private pushHistory(id: string | undefined, nextId: string) {
    if (!id || id === nextId) return;
    if (this.playHistory[this.playHistory.length - 1] === id) return;
    this.playHistory.push(id);
    if (this.playHistory.length > 200) this.playHistory.splice(0, this.playHistory.length - 200);
  }

  playIndex(index: number, seekTo?: number, isAutoSkip = false, fromHistory = false) {
    const t = this.state.queue[index];
    if (!t) return;
    if (!fromHistory) this.pushHistory(this.currentTrack?.id, t.id);
    statsService.finalizeCurrent(false);
    // отложенный пропуск «битого» трека не должен сработать поверх нового выбора (иначе лишний +1)
    if (this.errorSkipTimer) {
      clearTimeout(this.errorSkipTimer);
      this.errorSkipTimer = null;
    }
    if (this.trans) this.cancelTransition();
    this.mixBlockedFor = null;
    if (!isAutoSkip) {
      this.errorSkips = 0;
    }
    this.playIntent = true;
    this.lastCommandAt = Date.now();
    const token = ++this.playToken;

    // 1. Определяем, одиночное это нажатие или быстрое пролистывание
    const now = Date.now();
    const isBurst = now - this.lastSkipTime < 220;
    this.lastSkipTime = now;

    if (this.skipDebounceTimer) {
      clearTimeout(this.skipDebounceTimer);
      this.skipDebounceTimer = null;
      this.pendingBurst = null;
    }

    // Быстрый путь: следующий трек уже предзагружен в свободную деку B (native-режим) — мгновенный своп (~15 мс)!
    if (
      !isBurst &&
      (!seekTo || seekTo <= 0) &&
      this.mode === 'native' &&
      !this.pendingNative &&
      this.audioSessionConfigured &&
      this.preloadedNext &&
      this.preloadedNext.id === t.id &&
      this.preloadedNext.player === this.B &&
      (safe(() => this.B.isLoaded) ?? false)
    ) {
      const oldA = this.A;
      const newA = this.B;
      this.active = 1 - this.active;
      this.preloadedNext = null;
      this.trackStartedAt = Date.now();
      this.resetDjFxIfDirty(newA);
      this.applyFx(newA);
      this.setRate(newA, 1);
      safe(() => {
        oldA.pause();
        oldA.clearLockScreenControls();
        newA.muted = false;
        newA.volume = Math.max(0.05, this.master());
        newA.play();
      });
      const dur = safe(() => newA.duration) ?? 0;
      const upNextCount = this.syncUpNextState(this.state.queue, index);
      this.prep = null;
      statsService.onTrackStart(t, dur, 0);
      this.set({ index, isPlaying: true, duration: dur, player: newA, mixing: false, upNextCount });
      this.syncTimers();
      this.updateLockScreen(newA, t, 0);
      this.onTrackChange(t, this.upcoming());
      this.schedulePreloadUpcoming();
      this.persist();
      return;
    }

    // 2. Сначала мгновенно запускаем нативное открытие/старт трека (параллельно с рендером React!)
    if (isBurst) {
      this.clearPreload();
      safe(() => {
        this.A.pause();
        if (this.prep || this.trans) this.B.pause();
      });
      this.pendingBurst = { track: t, seekTo, token };
      this.skipDebounceTimer = setTimeout(() => {
        this.skipDebounceTimer = null;
        const pending = this.pendingBurst;
        this.pendingBurst = null;
        if (pending) this.performLoadAndPlay(pending.track, pending.seekTo, pending.token);
      }, 90);
    } else {
      this.performLoadAndPlay(t, seekTo, token);
    }

    // 3. Обновляем UI, Lock Screen, BPM-очередь и кэш уже параллельно с запуском звука
    const upNextCount = this.syncUpNextState(this.state.queue, index);
    this.prep = null;
    this.set({ index, isPlaying: true, duration: 0, player: this.A, mixing: false, upNextCount });
    this.syncTimers();
    this.updateLockScreen(this.A, t, seekTo ?? 0);
    this.onTrackChange(t, this.upcoming());
    this.persist();
  }

  private performLoadAndPlay(t: TrackFile, seekTo: number | undefined, token: number) {
    if (token !== this.playToken || !this.playIntent) return;
    this.clearPreload();
    this.trackStartedAt = Date.now();
    this.applyPendingMode(false);
    const a = this.A;
    const b = this.B;
    const uri = resolveTrackUri(t.uri || t.id);

    // Быстрый путь для нативного FxPlayer: один атомарный вызов loadAndPlay (без остановки AVAudioEngine и без двойной сессии)
    if (a.isFx && typeof a.loadAndPlay === 'function') {
      this.rateCache.delete(a);
      this.applyFx(a);
      this.setRate(a, 1);
      this.resetDjFxIfDirty(a);
      this.resetDjFxIfDirty(b);
      safe(() => {
        if (this.prep || this.trans) b.pause();
        a.volume = Math.max(0.05, this.master());
        a.muted = false;
        a.loadAndPlay!(uri, typeof seekTo === 'number' && seekTo > 0 ? seekTo : 0);
      });
      statsService.onTrackStart(t, 0, seekTo ?? 0);
      this.schedulePreloadUpcoming();
      return;
    }

    this.resetDjFxIfDirty(a);
    this.resetDjFxIfDirty(b);
    safe(() => {
      if (this.prep || this.trans) b.pause();
      this.load(a, uri);
      if (typeof seekTo === 'number' && seekTo > 0) {
        a.seekTo(seekTo);
      }
      a.volume = Math.max(0.05, this.master());
      a.muted = false;
    });
    this.applyFx(a);
    this.setRate(a, 1);

    const doPlay = () => {
      if (token !== this.playToken || !this.playIntent) return;
      safe(() => {
        if (typeof seekTo === 'number' && seekTo > 0) {
          a.seekTo(seekTo);
        }
        a.play();
      });
    };

    if (this.audioSessionConfigured) {
      doPlay();
    } else {
      configureAudioSession(true).then(() => {
        this.audioSessionConfigured = true;
        doPlay();
      });
    }

    statsService.onTrackStart(t, 0, seekTo ?? 0);
    this.schedulePreloadUpcoming();
  }

  togglePlay() {
    if (this.state.index < 0) {
      if (this.state.queue.length > 0) this.playIndex(0);
      return;
    }
    this.lastCommandAt = Date.now();
    if (this.playIntent) {
      this.playIntent = false;
      this.playToken++;
      if (this.skipDebounceTimer) {
        clearTimeout(this.skipDebounceTimer);
        this.skipDebounceTimer = null;
        this.pendingBurst = null;
      }
      safe(() => {
        this.A.pause();
        if (this.trans) this.trans.to.pause();
      });
      statsService.finalizeCurrent(true);
      this.set({ isPlaying: false });
      this.syncTimers();
      if (this.pendingNative && !this.trans) this.applyPendingMode(true);
      this.syncLockScreenPlayback();
      // Освобождаем системную аудио-сессию, чтобы iOS и другие приложения (запись голосовых в Telegram)
      // сразу видели, что музыка остановлена (виджет экрана блокировки при этом сохраняется в .paused)
      this.audioSessionConfigured = false;
      safe(() => WoufyFX?.deactivateSession?.().catch(() => {}));
    } else {
      this.playIntent = true;
      const token = ++this.playToken;
      const a = this.A;
      const to = this.trans?.to;
      const cur = this.currentTrack;

      // Если плеер пуст или еще не был готов: загружаем текущий трек с гарантированным URI
      if (cur && !(safe(() => a.isLoaded) ?? false)) {
        this.set({ isPlaying: true });
        this.syncTimers();
        this.syncLockScreenPlayback();
        this.performLoadAndPlay(cur, this.getPosition(), token);
        return;
      }

      const doPlay = () => {
        if (token !== this.playToken || !this.playIntent) return;
        // при возобновлении посреди DJ-склейки сбрасываем опорную метку времени, чтобы пауза не «съела» переход
        if (this.trans) this.trans.lastTickAt = Date.now();
        safe(() => {
          if (!this.trans?.fromPaused) {
            a.muted = false;
            a.play();
          }
          if (to) {
            to.muted = false;
            to.play();
          }
        });
      };
      // На нативном FxPlayer сессия активируется прямо внутри WoufyFX.play без задержки expo-audio
      if (a.isFx) {
        doPlay();
      } else {
        configureAudioSession(true).then(() => {
          this.audioSessionConfigured = true;
          doPlay();
        });
      }
      if (this.currentTrack) {
        statsService.onTrackStart(this.currentTrack, this.state.duration, this.getPosition());
      }
      this.set({ isPlaying: true });
      this.syncTimers();
      this.syncLockScreenPlayback();
    }
  }

  next() {
    const n = this.state.queue.length;
    if (n === 0) return;
    if (this.trans) {
      const wasSwitched = this.trans.uiSwitched;
      this.commitTransition();
      if (!wasSwitched) return; // «следующий» — это уже тот, в который шла склейка
    }
    this.playIndex((this.state.index + 1) % n);
  }

  previous(forceTrackChange = false) {
    const n = this.state.queue.length;
    if (n === 0) return;
    if (this.trans) {
      if (this.trans.uiSwitched) this.commitTransition();
      else this.cancelTransition();
    }

    const now = Date.now();
    const isDoubleTap = now - this.lastPrevTapTime < 2000;
    this.lastPrevTapTime = now;

    // Свайп обложки или повторное нажатие кнопки в течение 2 секунд: всегда переключаем на предыдущий трек
    if (forceTrackChange || isDoubleTap) {
      this.playPreviousTrack();
      return;
    }

    // Первое нажатие: если прошло больше 3 секунд — перематываем в начало трека
    if (this.getPosition() > 3) {
      this.seek(0);
      if (!this.playIntent) this.togglePlay();
      return;
    }

    this.playPreviousTrack();
  }

  /** Предыдущий трек: сначала из истории прослушивания, иначе соседний в очереди */
  private playPreviousTrack() {
    const n = this.state.queue.length;
    if (n === 0) return;
    const curId = this.currentTrack?.id;
    while (this.playHistory.length > 0) {
      const id = this.playHistory.pop()!;
      if (id === curId) continue;
      const idx = this.state.queue.findIndex((t) => t.id === id);
      if (idx >= 0) {
        this.playIndex(idx, undefined, false, true);
        return;
      }
    }
    this.playIndex((this.state.index - 1 + n) % n, undefined, false, true);
  }

  seek(seconds: number) {
    if (this.trans) {
      if (this.trans.uiSwitched) this.commitTransition();
      else this.cancelTransition();
    }
    this.mixBlockedFor = null;
    const clamped = Math.max(0, seconds);
    this.lastSeekTarget = { time: clamped, requestedAt: Date.now() };
    if (this.pendingBurst) {
      this.pendingBurst.seekTo = clamped;
    } else {
      safe(() => this.A.seekTo(clamped));
    }
    const fx = WoufyFX;
    if (fx) {
      safe(() => fx.updateNowPlaying(clamped, this.state.isPlaying ? this.fxd.speed : 0.0));
    }
  }

  /* ───────────── обработка событий плеера ───────────── */

  private onStatus(player: AudioPlayer, s: AudioStatus) {
    if (player !== this.uiPlayer()) {
      // конец трека A во время склейки обрабатывается в tick()
      return;
    }
    const pos = player.currentTime;
    if (typeof pos === 'number' && !isNaN(pos) && !this.trans?.uiSwitched) {
      statsService.onTrackPosition(pos, s.duration);
    }
    const patch: Partial<EngineState> = {};
    if (s.duration > 0 && s.duration !== this.state.duration) {
      patch.duration = s.duration;
      const fx = WoufyFX;
      if (fx && this.currentTrack) {
        const cur = this.currentTrack;
        const art = peekFullArtwork(cur) ?? cur.artworkUri ?? null;
        safe(() => {
          fx.setNowPlaying(cur.title, cur.artist, cur.album || 'WouFY.no', art, s.duration);
          fx.updateNowPlaying(typeof pos === 'number' ? pos : 0, this.state.isPlaying ? this.fxd.speed : 0.0);
        });
      }
    }

    // Синхронизация с внешними событиями (звонок, наушники, экран блокировки)
    // У плеера эффектов статус «играет/пауза» — лишь отражение наших же команд (внешние паузы приходят отдельным событием onRemote),
    // поэтому сверять с ним нечего: именно такая сверка и «выключала» музыку при включении эффектов.
    const settled = Date.now() - this.lastCommandAt > 800 && Date.now() > this.syncGuardUntil;
    if (settled && !this.trans && !player.isFx) {
      if (s.timeControlStatus === 'paused' && this.playIntent && s.isLoaded && !s.didJustFinish && !s.isBuffering) {
        this.playIntent = false;
        patch.isPlaying = false;
        statsService.finalizeCurrent(true);
      } else if (s.timeControlStatus === 'playing' && !this.playIntent) {
        this.playIntent = true;
        patch.isPlaying = true;
        if (this.currentTrack) {
          statsService.onTrackStart(this.currentTrack, s.duration || this.state.duration, typeof pos === 'number' ? pos : 0);
        }
      }
    }

    // счётчик сбрасываем только когда трек реально играет (а не на «загружен и сразу закончился»),
    // иначе лимит автопропуска никогда не срабатывает и треки листаются бесконечно
    if (s.isLoaded && s.duration > 0 && !s.error && !s.didJustFinish && typeof pos === 'number' && pos > 1.5) {
      this.errorSkips = 0;
    }

    if (Object.keys(patch).length) {
      this.set(patch);
      if (patch.isPlaying !== undefined) this.syncLockScreenPlayback();
    }

    if (s.error && this.playIntent) {
      this.handleTrackError();
      return;
    }

    if (s.didJustFinish && !this.trans) {
      if (!this.playIntent) return;

      // Защита от бесконечного пролистывания треков:
      // если трек только что запустился (< 1.2 с) и позиция у нуля (< 1 с),
      // а плеер уже рапортует didJustFinish — файл пустой/не читается, это ошибка,
      // а не естественное окончание воспроизведения.
      const curPos = typeof pos === 'number' ? pos : 0;
      const justStarted = Date.now() - this.trackStartedAt < 1200;
      if (justStarted && curPos < 1.0) {
        console.warn('[engine] abrupt finish on track:', this.currentTrack?.id);
        this.handleTrackError();
        return;
      }

      this.onEnded();
    }
  }

  private handleTrackError() {
    if (!this.playIntent) return;
    if (this.errorSkipTimer) return; // пропуск уже запланирован (статус с ошибкой приходит каждые 250 мс)
    if (this.errorSkips < 3 && this.state.queue.length > 1) {
      this.errorSkips++;
      const nextIdx = (this.state.index + 1) % this.state.queue.length;
      this.errorSkipTimer = setTimeout(() => {
        this.errorSkipTimer = null;
        if (this.playIntent) {
          this.playIndex(nextIdx, undefined, true);
        }
      }, 180);
    } else {
      this.errorSkips = 0;
      this.playIntent = false;
      safe(() => {
        this.A.pause();
        this.B.pause();
      });
      this.set({ isPlaying: false });
      this.syncLockScreenPlayback();
    }
  }

  private nextIndexAuto(): number | null {
    const { queue, index, repeat } = this.state;
    if (queue.length === 0 || index < 0) return null;
    if (repeat === 'one') return index;
    if (index + 1 < queue.length) return index + 1;
    return repeat === 'all' ? 0 : null;
  }

  private onEnded() {
    if (!this.playIntent) return;
    this.errorSkips = 0;
    const { repeat } = this.state;
    if (repeat === 'one') {
      statsService.finalizeCurrent(false);
      Promise.resolve(safe(() => this.A.seekTo(0)))
        .catch(() => {})
        .finally(() => {
          if (this.playIntent) safe(() => this.A.play());
        });
      if (this.currentTrack) {
        statsService.onTrackStart(this.currentTrack, this.state.duration, 0);
      }
      return;
    }
    const n = this.nextIndexAuto();
    if (n === null) {
      statsService.finalizeCurrent(false);
      this.playIntent = false;
      safe(() => {
        this.A.pause();
        this.A.seekTo(0);
      });
      this.set({ isPlaying: false });
      this.syncTimers();
      this.syncLockScreenPlayback();
    } else {
      this.playIndex(n);
    }
  }

  /* ───────────── DJ-склейка ───────────── */

  private tempoOf(t: TrackFile): TrackTempo {
    return { bpm: this.bpmLookup(t), grid: this.gridLookup(t) };
  }

  /**
   * Где стартует склейка. A должен закончиться ровно в конце перехода, поэтому старт — за (X · средняя скорость A)
   * секунд до конца. Если известна сетка битов — сдвигаем старт на ближайший бит A назад
   * (лучше на начало такта, если это не раньше чем на ~30% длительности), чтобы B вошёл «в долю».
   */
  private pickStart(
    plan: MixPlan,
    dur: number,
    pos: number,
    X: number,
    isMashup = false
  ): { sA: number; durationMs: number } | null {
    if (isMashup && plan.mashupTiming) {
      const pClear = plan.mashupTiming.pClear;
      const activeDurationA = X * pClear;
      const avgA = (plan.tempo ? plan.avgRateAActive : 1) * this.fxd.speed;
      const ideal = dur - activeDurationA * avgA;
      let sA = ideal;
      if (plan.beatSync) {
        const { periodA: pA, phaseA: phA } = plan;
        const kIdeal = Math.round((ideal - phA) / pA);
        // Привязываем к ближайшему такту, только если он в пределах ±2 битов (не раздуваем склейку на 30%!)
        const barK = Math.round(kIdeal / 4) * 4;
        const chosenK = Math.abs(barK - kIdeal) <= 2 ? barK : kIdeal;
        sA = phA + chosenK * pA;
        while (sA < pos - 0.04) sA += pA;
      } else if (sA < pos) {
        sA = pos;
      }
      if (sA > dur - 0.4) return null;
      const remRealA = (dur - sA) / Math.max(0.25, avgA);
      if (remRealA < activeDurationA * 0.45) return null;
      const durationMs = clamp(X * 1000, 4000, 62000);
      return { sA, durationMs };
    }

    const avg = (plan.tempo ? plan.avgRateA : 1) * this.fxd.speed;
    const ideal = dur - X * avg;
    let sA = ideal;
    if (plan.beatSync) {
      const { periodA: pA, phaseA: phA } = plan;
      const kIdeal = Math.floor((ideal - phA) / pA + 1e-6);
      const barK = kIdeal - (((kIdeal % 4) + 4) % 4);
      const barT = phA + barK * pA;
      sA = ideal - barT <= 0.3 * X * avg ? barT : phA + kIdeal * pA;
      while (sA < pos - 0.04) sA += pA; // уже проскочили — берём следующий бит
    } else if (sA < pos) {
      sA = pos;
    }
    if (sA > dur - 0.4) return null;
    const durationMs = ((dur - sA) / avg) * 1000;
    if (durationMs < X * 1000 * 0.45) return null;
    return { sA, durationMs: Math.min(durationMs, X * 1000 * 1.5) };
  }

  /** Загружает трек B заранее и ставит его на «свой» бит — к старту остаётся только play() */
  private ensurePrepared(nxt: TrackFile, plan: MixPlan) {
    this.preloadedNext = null;
    if (this.dj.mashupEnabled && !this.gridLookup(nxt)?.vocalFromLyrics && !this.vocalResolveTried.has(nxt.id)) {
      this.vocalResolveTried.add(nxt.id);
      resolveLocalVocalStartSec(nxt)
        .then((sec) => {
          if (sec !== undefined) bpmService.setVocalStart(nxt.id, sec);
        })
        .catch(() => {});
    }
    const idle = this.B;
    const startPos = plan.beatSync ? plan.bStartPos : 0;
    if (!this.prep || this.prep.id !== nxt.id) {
      const uri = resolveTrackUri(nxt.uri || nxt.id);
      safe(() => {
        idle.pause();
        this.load(idle, uri);
        idle.volume = 0;
      });
      this.applyFx(idle);
      this.setRate(idle, 1);
      this.prep = { id: nxt.id, startPos, ready: false, seeking: false, attempts: 0 };
    }
    const prep = this.prep;
    if (!prep.seeking && Math.abs(prep.startPos - startPos) > 0.03) {
      prep.startPos = startPos;
      prep.ready = false;
      prep.attempts = 0;
    }
    if (prep.ready || prep.seeking) return;
    if (!(safe(() => idle.isLoaded) ?? false)) return;
    const cur = safe(() => idle.currentTime) ?? 0;
    if (Math.abs(cur - prep.startPos) < 0.05 || prep.attempts >= 3) {
      prep.ready = true;
      return;
    }
    prep.seeking = true;
    prep.attempts++;
    const target = prep.startPos;
    Promise.resolve(safe(() => idle.seekTo(target)))
      .catch(() => {})
      .finally(() => {
        if (this.prep !== prep) return;
        prep.seeking = false;
        prep.ready = Math.abs(prep.startPos - target) < 0.03 && (Math.abs((safe(() => idle.currentTime) ?? 0) - target) < 0.08 || prep.attempts >= 3);
      });
  }

  private setBusy(b: boolean) {
    if (b === this.busy) return;
    this.busy = b;
    this.onMixingChange(b);
  }

  private syncTimers() {
    const needTick = this.playIntent && (this.dj.crossfadeEnabled || Boolean(this.trans));
    if (needTick) {
      if (!this.timer) {
        this.timer = setInterval(this.tick, this.tickMs);
      }
    } else if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
      this.tickMs = TICK_IDLE_MS;
    }
    if (this.playIntent) {
      if (!this.statsTimer) {
        this.statsTimer = setInterval(() => {
          if (!this.playIntent || this.trans?.uiSwitched) return;
          const p = this.uiPlayer();
          const pos = safe(() => p.currentTime);
          const dur = safe(() => p.duration) ?? this.state.duration;
          if (typeof pos === 'number' && !isNaN(pos)) {
            statsService.onTrackPosition(pos, dur);
          }
        }, 1000);
      }
    } else if (this.statsTimer) {
      clearInterval(this.statsTimer);
      this.statsTimer = null;
    }
  }

  private setTickRate(ms: number) {
    if (ms === this.tickMs && this.timer) return;
    this.tickMs = ms;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = setInterval(this.tick, ms);
    }
  }

  private tick = () => {
    if (!this.playIntent) {
      this.setTickRate(TICK_IDLE_MS);
      return;
    }
    const a = this.A;
    const pos = safe(() => a.currentTime) ?? 0;
    const dur = safe(() => a.duration) ?? 0;

    if (this.trans) {
      this.setTickRate(TICK_MS);
      this.setBusy(true);
      this.driveTransition(pos, dur);
      return;
    }

    if (dur <= 0) {
      this.setTickRate(TICK_IDLE_MS);
      return;
    }

    const isMashup = Boolean(this.dj.mashupEnabled && this.mode === 'fx');
    const rawX = isMashup ? clamp(Math.round(this.dj.mashupDuration ?? 30), 10, 60) : this.dj.crossfadeDuration;
    // Для коротких треков мягко ужимаем длительность склейки, чтобы переход всё равно состоялся
    const X = isMashup ? Math.min(rawX, Math.max(6, Math.floor(dur * 0.48))) : rawX;
    const remaining0 = dur - pos;
    // фоновый анализ BPM не мешает только вдали от склейки: перед ней и во время неё он приостанавливается
    this.setBusy(this.dj.crossfadeEnabled && remaining0 <= PRELOAD_AHEAD_SEC + X * 1.5 + 10);
    // таймер частый только рядом со склейкой; во всё остальное время — редкий (раньше 25 раз в секунду круглые сутки)
    const nearMix = this.dj.crossfadeEnabled && remaining0 <= PRELOAD_AHEAD_SEC + X * 1.5 + 14;
    this.setTickRate(nearMix ? TICK_MS : TICK_IDLE_MS);
    if (!this.dj.crossfadeEnabled || this.state.repeat === 'one' || !this.currentTrack) return;
    if (this.mixBlockedFor === this.currentTrack.id) return;
    const nextIdx = this.nextIndexAuto();
    if (nextIdx === null || nextIdx === this.state.index) return;
    if (dur < X + 2) return;

    const cur = this.currentTrack;
    const nxt = this.state.queue[nextIdx];
    // В мэшапе всегда включаем подгон BPM и передаём длительность пользователя, скорость FX и длину A для тактового выравнивания
    const plan = planMix(
      this.tempoOf(cur),
      this.tempoOf(nxt),
      this.dj.bpmTransitionEnabled || isMashup,
      isMashup,
      rawX,
      this.fxd.speed,
      dur
    );
    // plan.mashupDurationSec уже в реальных секундах с учётом fxSpeed и durA
    const effectiveX = isMashup && plan.mashupDurationSec !== undefined ? plan.mashupDurationSec : X;
    const remaining = dur - pos;
    const avg = (plan.tempo ? (isMashup ? plan.avgRateAActive : plan.avgRateA) : 1) * this.fxd.speed;

    // Ранняя предзагрузка: декодирование и установка на бит завершаются задолго до склейки
    if (remaining <= PRELOAD_AHEAD_SEC + effectiveX * avg) this.ensurePrepared(nxt, plan);
    else return;

    const start = this.pickStart(plan, dur, pos, effectiveX, isMashup);
    if (!start) {
      // слишком поздно для нормальной склейки — обычный переход в конце трека
      if (remaining < X * 0.6) this.mixBlockedFor = cur.id;
      return;
    }
    if (pos < start.sA - START_LEAD_SEC) return;

    const prep = this.prep;
    const idle = this.B;
    if (!prep || prep.id !== nxt.id || !prep.ready || !(safe(() => idle.isLoaded) ?? false)) return; // ждём B

    // ── Старт склейки ──
    // B стартует с темпом A (1 / ratio) и идёт с 0% громкости; A плавно ускоряется/замедляется к темпу B.
    const now = Date.now();
    const master = this.master();
    const initialRateB = plan.tempo ? clamp(plan.bpmA / plan.targetBpm, 0.5, 2) : 1;
    const initEqA: EqTriplet = [0, 0, 0];
    const initEqB: EqTriplet = isMashup ? [0, -6, 0] : [0, 0, 0];
    this.setRate(idle, initialRateB);
    if (isMashup) {
      this.dirtyDjFx.add(a);
      this.dirtyDjFx.add(idle);
    }
    safe(() => {
      if (isMashup) {
        a.setDjEq?.(initEqA[0], initEqA[1], initEqA[2]);
        a.setMashupStem?.(0, 0);
        idle.setDjEq?.(initEqB[0], initEqB[1], initEqB[2]);
        idle.setMashupStem?.(0, 1);
      }
      idle.muted = false;
      idle.volume = 0;
      a.volume = master;
      idle.play();
    });

    this.trans = {
      from: a,
      to: idle,
      toId: nxt.id,
      plan,
      durationMs: start.durationMs,
      elapsedMs: 0,
      lastTickAt: now,
      uiSwitched: false,
      lastRateA: 1 * this.fxd.speed,
      lastRateB: initialRateB * this.fxd.speed,
      lastRateAt: now,
      corr: 0,
      lastVolA: master,
      lastVolB: 0,
      phaseFixes: 0,
      lastPhaseFixAt: 0,
      swapStage: 0,
      swapAt: 0,
      seeks: 0,
      lastSeekAt: now,
      seeking: false,
      seekLatencySec: 0.025,
      mashup: isMashup,
      fromPaused: false,
      lastEqA: initEqA,
      lastEqB: initEqB,
      lastVocalA: 0,
      lastBeatB: isMashup ? 1 : 0,
    };
    this.setTickRate(TICK_MS);
    this.set({ mixing: true });
    this.setBusy(true);
  };

  private driveTransition(pos: number, dur: number) {
    const t = this.trans!;
    const now = Date.now();
    // прогресс считаем по реальному времени воспроизведения (при паузе lastTickAt сбрасывается на resume,
    // а верхняя граница 2500 мс позволяет склейке корректно идти даже в фоне iOS, где setInterval троттлится до ~1 Гц)
    t.elapsedMs += Math.min(2500, Math.max(0, now - t.lastTickAt));
    t.lastTickAt = now;
    const pWall = clamp(t.elapsedMs / t.durationMs, 0, 1);
    let p = pWall;

    const pClear = t.plan.mashupTiming?.pClear ?? 0.86;
    let tbVal: number | undefined;
    if (t.mashup && t.plan.vocalStartB !== undefined && t.plan.beatSync) {
      const tb = safe(() => t.to.currentTime);
      if (tb !== undefined && Number.isFinite(tb) && tb >= t.plan.bStartPos - 0.5) {
        tbVal = tb;
        const remBeatsB = (t.plan.vocalStartB - tb) / Math.max(0.15, t.plan.periodB);
        if (remBeatsB <= 4.0) {
          const pClosed = pClear + (1 - pClear) * clamp((4.0 - remBeatsB) / 4.0, 0, 1);
          if (pClosed > p) p = pClosed;
        }
      }
    }

    // В мэшапе как только достигли pClear или трек A доиграл — полностью глушим и паузим A,
    // но НЕ завершаем переход досрочно: даём треку B плавно раскрыться на финальном соло-такте (pClear → 1.0)
    if (t.mashup && !t.fromPaused && (p >= pClear || (dur > 0 && pos >= dur - 0.06))) {
      t.fromPaused = true;
      safe(() => {
        t.from.pause();
        t.from.volume = 0;
      });
      t.lastVolA = 0;
      if (!t.uiSwitched) this.switchUiToIncoming();
    }

    // ── громкость и (в режиме мэшапа) 3-полосный EQ-swap ──
    const master = this.master();
    let volA: number;
    let volB: number;
    if (t.mashup) {
      const m = mashupCurvesAt(p, t.plan.mashupTiming);
      volA = t.fromPaused ? 0 : m.volA;
      volB = m.volB;
      const eqDiff = (a: EqTriplet, b: EqTriplet) =>
        Math.abs(a[0] - b[0]) >= 0.25 || Math.abs(a[1] - b[1]) >= 0.25 || Math.abs(a[2] - b[2]) >= 0.25;
      if (!t.fromPaused && (eqDiff(m.eqA, t.lastEqA) || p >= 1)) {
        safe(() => t.from.setDjEq?.(m.eqA[0], m.eqA[1], m.eqA[2]));
        t.lastEqA = m.eqA;
      }
      if (eqDiff(m.eqB, t.lastEqB) || p >= 1) {
        safe(() => t.to.setDjEq?.(m.eqB[0], m.eqB[1], m.eqB[2]));
        t.lastEqB = m.eqB;
      }
      if (!t.fromPaused && (Math.abs(m.vocalA - t.lastVocalA) >= 0.015 || p >= 1)) {
        safe(() => t.from.setMashupStem?.(m.vocalA, 0));
        t.lastVocalA = m.vocalA;
      }
      if (Math.abs(m.beatB - t.lastBeatB) >= 0.015 || p >= 1) {
        safe(() => t.to.setMashupStem?.(0, m.beatB));
        t.lastBeatB = m.beatB;
      }
    } else {
      const v = volumesAt(p, this.dj.fadeVolumeEnabled);
      volA = v.volA;
      volB = v.volB;
    }
    const targetA = volA * master;
    const targetB = volB * master;
    if (!t.fromPaused && (Math.abs(targetA - t.lastVolA) >= 0.006 || p >= 1)) {
      safe(() => (t.from.volume = targetA));
      t.lastVolA = targetA;
    }
    if (Math.abs(targetB - t.lastVolB) >= 0.006 || p >= 1) {
      safe(() => (t.to.volume = targetB));
      t.lastVolB = targetB;
    }

    // ── темп: оба трека идут к общему BPM; A ускоряется, B из темпа A сходится к своему ──
    if (t.plan.tempo && p < 1) {
      if (this.mode === 'fx') this.driveSmoothTempo(t, p, pos, now);
      else this.driveSteppedTempo(t, p, pos, now);
    }

    if (t.mashup) {
      if (p >= pClear && !t.uiSwitched) this.switchUiToIncoming();
      const reachedVocal =
        tbVal !== undefined && t.plan.vocalStartB !== undefined && tbVal >= t.plan.vocalStartB - 0.02;
      if (p >= 1 || reachedVocal) this.commitTransition();
    } else {
      if (p >= 0.5 && !t.uiSwitched) this.switchUiToIncoming();
      // A дошёл до конца файла — склейка завершена
      if (p >= 1 || (dur > 0 && pos >= dur - 0.06)) this.commitTransition();
    }
  }

  /**
   * Нативный движок: непрерывная смена темпа (шаг 45 мс) + фазовая автоподстройка (PLL), чтобы удары легли ДРУГ НА ДРУГА, а не рядом.
   * Раньше B стартовал с разбросом в десятки миллисекунд (задержка команды play), а петля была слишком медленной и включалась
   * только через 0.6 с — удары «двоились». Теперь: (1) позиция нативного плеера считается по реально отрендеренным семплам,
   * (2) в первые доли склейки, пока B почти не слышен, он одной короткой перемоткой встаёт на бит, (3) дальше фазу доводит быстрый PLL.
   */
  private driveSmoothTempo(t: Transition, p: number, _pos: number, now: number) {
    if (now - t.lastRateAt < FX_RATE_STEP_MS) return;
    const base = ratesAt(t.plan, p, t.mashup);
    let rateB = base.rateB;

    if (t.plan.beatSync && !t.fromPaused && t.elapsedMs > 90 && !t.seeking) {
      // Читаем позиции A и B подряд в один момент времени — без джиттера между вызовами
      const ta = safe(() => t.from.currentTime);
      const tb = safe(() => t.to.currentTime);
      if (ta !== undefined && tb !== undefined && Number.isFinite(ta) && Number.isFinite(tb)) {
        const phiA = beatPhase(ta, t.plan.phaseA, t.plan.periodA);
        const phiB = beatPhase(tb, t.plan.phaseB, t.plan.periodB);
        const err = wrapHalf(phiA - phiB); // >0 — B отстаёт от бита A
        const errSec = err * t.plan.periodB; // то же в секундах файла B

        // 1. Бесшумная точная подгонка перемоткой, пока B почти не слышен:
        // до 3 итераций с измерением фактической задержки seek — к моменту выхода B на слышимую громкость ошибка < 5 мс
        const seekWindowP = t.mashup ? 0.08 : 0.20;
        if (t.seeks < 3 && p < seekWindowP && now - t.lastSeekAt > 160 && Math.abs(errSec) > 0.005 && Math.abs(errSec) < 0.40) {
          t.seeks++;
          t.seeking = true;
          t.lastSeekAt = now;
          const rb = Math.max(0.5, t.lastRateB / Math.max(this.fxd.speed, 0.01));
          const seekSentAt = Date.now();
          const targetB = Math.max(0, tb + errSec + t.seekLatencySec * rb);
          Promise.resolve(safe(() => t.to.seekTo(targetB)))
            .catch(() => {})
            .finally(() => {
              const rttSec = Math.min(0.08, Math.max(0.005, (Date.now() - seekSentAt) / 1000));
              t.seekLatencySec = t.seekLatencySec * 0.5 + rttSec * 0.5;
              t.seeking = false;
              t.lastSeekAt = Date.now();
              t.corr = 0;
            });
          return;
        }

        // 2. Жёсткий фазовый PLL на всём слышимом участке склейки (держит удары в ±2–4 мс)
        const target = clamp(err * PLL_GAIN, -PLL_MAX, PLL_MAX);
        t.corr += (target - t.corr) * 0.55;
      }
    }

    // В мэшапе сводим PLL в 0 к pClear (чтобы на финальном соло-такте B звучал в идеально ровном родном темпе)
    const pClear = t.plan.mashupTiming?.pClear ?? 0.86;
    const pllFade = t.mashup
      ? p < pClear * 0.85
        ? 1
        : clamp((pClear - p) / Math.max(0.05, pClear * 0.15), 0, 1)
      : p < 0.85
      ? 1
      : clamp((1 - p) / 0.15, 0, 1);
    rateB *= 1 + t.corr * pllFade;

    const fa = base.rateA * this.fxd.speed;
    const fb = rateB * this.fxd.speed;
    if (!t.fromPaused && Math.abs(fa - t.lastRateA) >= FX_RATE_EPS) {
      this.setRate(t.from, base.rateA);
      t.lastRateA = fa;
    }
    if (Math.abs(fb - t.lastRateB) >= FX_RATE_EPS) {
      this.setRate(t.to, rateB);
      t.lastRateB = fb;
    }
    t.lastRateAt = now;
  }

  /**
   * Запасной режим (AVPlayer): ни одной смены скорости «по чуть-чуть». B с самого старта идёт в темпе A (скорость выставлена
   * до запуска, пока трек не слышен), оба трека играют в одном темпе → биты совпадают. На середине склейки темп меняется
   * ОДИН раз у каждого плеера: сначала A → к темпу B, через 170 мс B → к родному (разница темпов за эти 170 мс даёт доли
   * миллисекунд расхождения, на слух незаметно). Короткий провал, который AVPlayer делает при смене скорости, приходится на
   * момент, когда звучит и второй трек.
   */
  private driveSteppedTempo(t: Transition, p: number, pos: number, now: number) {
    const plan = t.plan;

    // 1. фазовая подгонка B перемоткой, пока B почти не слышен (при p≈0.06 его громкость ≈ −30 дБ; не более двух перемоток)
    if (plan.beatSync && t.phaseFixes < 2 && p < 0.22 && t.elapsedMs >= Math.max(280, t.durationMs * 0.06) && now - t.lastPhaseFixAt >= 450) {
      const tb = safe(() => t.to.currentTime);
      if (tb !== undefined && Number.isFinite(tb)) {
        const phiA = beatPhase(pos, plan.phaseA, plan.periodA);
        const phiB = beatPhase(tb, plan.phaseB, plan.periodB);
        // ошибка в «файловом» времени B: период сетки B × доля бита
        const errSec = wrapHalf(phiA - phiB) * plan.periodB;
        t.phaseFixes++;
        t.lastPhaseFixAt = now;
        if (Math.abs(errSec) > 0.012 && Math.abs(errSec) < 0.3) {
          const rateB = plan.bpmA / plan.targetBpm;
          safe(() => t.to.seekTo(Math.max(0, tb + errSec + 0.035 * rateB))); // 35 мс — время самой перемотки
        }
      }
    }

    // 2. ступенчатая смена темпа на второй половине склейки
    if (t.swapStage === 0 && p >= STEP_SWAP_P) {
      t.swapStage = 1;
      t.swapAt = now;
      const r = ratesAt(plan, 1);
      this.setRate(t.from, r.rateA);
      t.lastRateA = r.rateA * this.fxd.speed;
    } else if (t.swapStage === 1 && now - t.swapAt >= STEP_GAP_MS) {
      t.swapStage = 2;
      this.setRate(t.to, 1);
      t.lastRateB = this.fxd.speed;
    }
  }

  /** На середине склейки обложка/название/текст переключаются на новый трек (только UI, без I/O) */
  private switchUiToIncoming() {
    const t = this.trans;
    if (!t) return;
    const idx = this.state.queue.findIndex((x) => x.id === t.toId);
    if (idx < 0) return;
    t.uiSwitched = true;
    statsService.finalizeCurrent(false);
    this.pushHistory(this.currentTrack?.id, t.toId);
    const track = this.state.queue[idx];
    const upNextCount = this.syncUpNextState(this.state.queue, idx);
    safe(() => t.from.clearLockScreenControls());
    this.updateLockScreen(t.to, track);
    this.set({ index: idx, player: t.to, duration: safe(() => t.to.duration) ?? 0, upNextCount });
  }

  /** Завершает склейку: B становится основным (темп 1.0 = родной BPM), A останавливается */
  private commitTransition() {
    const t = this.trans;
    if (!t) return;
    if (!t.uiSwitched) this.switchUiToIncoming();
    this.dirtyDjFx.delete(t.from);
    this.dirtyDjFx.delete(t.to);
    safe(() => {
      t.from.pause();
      t.from.volume = 0;
      t.from.setDjEq?.(0, 0, 0);
      t.from.setMashupStem?.(0, 0);
      t.to.setDjEq?.(0, 0, 0);
      t.to.setMashupStem?.(0, 0);
    });
    this.setRate(t.to, 1.0); // в запасном режиме B к этому моменту уже на 1.0 — кэш скорости пропустит повторную установку
    // бывший A остановлен: его скорость сбрасывается при следующей загрузке файла (у AVPlayer смена скорости на паузе может запустить воспроизведение)
    if (this.mode === 'fx') this.setRate(t.from, 1.0);
    else this.rateCache.delete(t.from);
    safe(() => {
      t.to.volume = this.master();
    });
    this.active = this.players.indexOf(t.to);
    this.trans = null;
    this.prep = null;
    this.mixBlockedFor = null;
    this.lastCommandAt = Date.now();
    this.set({ mixing: false, player: t.to, isPlaying: this.playIntent });
    // seekTo(0) на бывшем A-плеере откладываем: сначала он должен полностью остановиться (и только если его не переиспользовали)
    const fromPlayer = t.from;
    setTimeout(() => {
      if (this.B === fromPlayer && !this.prep && !this.trans && !this.preloadedNext) {
        safe(() => fromPlayer.seekTo(0));
      }
    }, 300);
    this.setBusy(false);
    this.syncTimers();
    this.notifyTrackChange();
    this.schedulePreloadUpcoming();
  }

  private cancelTransition() {
    const t = this.trans;
    if (!t) return;
    this.dirtyDjFx.delete(t.from);
    this.dirtyDjFx.delete(t.to);
    safe(() => {
      t.to.pause();
      t.to.volume = 0;
      t.to.setDjEq?.(0, 0, 0);
      t.to.setMashupStem?.(0, 0);
      t.from.setDjEq?.(0, 0, 0);
      t.from.setMashupStem?.(0, 0);
      t.from.volume = this.master();
    });
    if (this.mode === 'fx') this.setRate(t.to, 1.0);
    else this.rateCache.delete(t.to); // B на паузе: скорость сбросится при следующей загрузке
    this.setRate(t.from, 1.0);
    this.trans = null;
    this.prep = null;
    this.mixBlockedFor = this.currentTrack?.id ?? null;
    this.set({ mixing: false, player: this.A });
    this.setBusy(false);
  }

  /* ───────────── экран блокировки и Dynamic Island ───────────── */

  private updateLockScreen(player: AudioPlayer, t: TrackFile, initialPos?: number) {
    const fx = WoufyFX;
    if (fx) {
      safe(() => {
        fx.enableRemote(true);
        fx.setNowPlaying(
          t.title,
          t.artist,
          t.album || 'WouFY.no',
          t.artworkUri ?? null,
          this.state.duration > 0 ? this.state.duration : 0
        );
        const pos = initialPos !== undefined ? initialPos : this.getPosition();
        fx.updateNowPlaying(pos, this.state.isPlaying ? this.fxd.speed : 0.0);
      });
      // на экран блокировки — оригинал обложки (миниатюра там выглядела бы размытой)
      getFullArtwork(t)
        .then((full) => {
          if (!full || full === t.artworkUri || this.currentTrack?.id !== t.id) return;
          safe(() => {
            fx.setNowPlaying(t.title, t.artist, t.album || 'WouFY.no', full, this.state.duration > 0 ? this.state.duration : 0);
            fx.updateNowPlaying(this.getPosition(), this.state.isPlaying ? this.fxd.speed : 0.0);
          });
        })
        .catch(() => {});
      return;
    }
    // Fallback для сред без нативного модуля (строго запрещаем 10s skip)
    safe(() =>
      player.setActiveForLockScreen(
        true,
        { title: t.title, artist: t.artist, albumTitle: t.album || 'WouFY.no', artworkUrl: t.artworkUri },
        { showNextTrack: true, showPreviousTrack: true, showSeekForward: false, showSeekBackward: false, isLiveStream: false }
      )
    );
  }

  private syncLockScreenPlayback() {
    const fx = WoufyFX;
    if (fx) {
      safe(() => {
        const pos = this.getPosition();
        fx.updateNowPlaying(pos, this.state.isPlaying ? this.fxd.speed : 0.0);
      });
    }
  }

  dispose() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.statsTimer) clearInterval(this.statsTimer);
    this.statsTimer = null;
    if (this.persistVolTimer) clearTimeout(this.persistVolTimer);
    this.persistVolTimer = null;
    if (this.errorSkipTimer) clearTimeout(this.errorSkipTimer);
    this.errorSkipTimer = null;
    if (this.skipDebounceTimer) {
      clearTimeout(this.skipDebounceTimer);
      this.skipDebounceTimer = null;
      this.pendingBurst = null;
    }
    this.clearPreload();
    this.volumeUnsub?.();
    this.volumeUnsub = null;
    fxRemote.handler = undefined;
    this.subs.forEach((s) => safe(() => s.remove()));
    this.players.forEach((p) => safe(() => p.remove()));
  }
}
