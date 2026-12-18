import React, { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { ActivityIndicator, Alert, Animated, AppState, BackHandler, Platform, Share, StyleSheet, Text, UIManager, View } from 'react-native';
import { StatusBar } from 'expo-status-bar';
import { SafeAreaProvider } from 'react-native-safe-area-context';

if (Platform.OS === 'android' && UIManager.setLayoutAnimationEnabledExperimental) {
  UIManager.setLayoutAnimationEnabledExperimental(true);
}
import { enrichTracks, scanLibrary, startLibraryWatcher } from './src/services/fileScanner';
import { invalidateArtworkCache, isUserCover } from './src/services/artwork';
import { sampleBus } from './src/services/sampleBus';
import { musicHaptics } from './src/services/musicHaptics';
import { bpmService } from './src/services/bpm';
import { volumeService } from './src/services/volumeService';
import * as FileSystem from 'expo-file-system/legacy';
import { flushState, getState, loadCachedTracks, loadState, patchState, pruneDeletedTrackState, resolveTrackUri, saveCachedTracks } from './src/services/library';
import { cachePathFor } from './src/services/lyrics';
import { deriveFx } from './src/services/audioEngine';
import { WoufyFX } from './src/services/fxPlayer';
import { useAudioEngine, useEngineState } from './src/hooks/useAudioController';
import { useMetrics } from './src/layout';
import { DEFAULT_DJ, DEFAULT_FX, DJSettings, FxSettings, TrackFile } from './src/types';
import { colors } from './src/theme';
import { AmbientBackground } from './src/components/ui';
import { NowPlayingCard } from './src/components/NowPlayingCard';
import { QueueView } from './src/components/QueueView';
import { UpcomingQueueView, QueueFilterPatch } from './src/components/UpcomingQueueView';
import { FilterSheet } from './src/components/FilterSheet';
import { LyricsView } from './src/components/LyricsView';
import { SheetMode, SheetPanel } from './src/components/SheetPanel';
import { StatsView } from './src/components/StatsView';
import { TagEditorModal } from './src/components/TagEditorModal';
import { BpmModal } from './src/components/BpmModal';
import { SettingsModal } from './src/components/SettingsModal';
import { statsService } from './src/services/statsService';
import {
  DEFAULT_TRACK_FILTER,
  TrackFilterState,
  applyTrackFilterAndSort,
  buildLibraryFacets,
  splitArtists,
} from './src/services/queueOrder';
import { checkForUpdate, UpdateInfo } from './src/services/updateService';
import { isInternetAccessEnabled, syncNetworkSettingsFromState } from './src/services/networkAccess';

const subscribeBpm = (cb: () => void) => bpmService.subscribe(cb);

function Root() {
  const m = useMetrics();
  const engine = useAudioEngine();
  const state = useEngineState(engine);

  const [ready, setReady] = useState(false);
  const [libCount, setLibCount] = useState(0);
  const [libVersion, setLibVersion] = useState(0);
  const [sheet, setSheet] = useState<SheetMode>('tracks');
  const [scrollToCurrentTrigger, setScrollToCurrentTrigger] = useState(0);
  const [queueScrollTrigger, setQueueScrollTrigger] = useState(0);
  const [expanded, setExpanded] = useState(true);
  // Поиск и фильтры вкладки «Треки» работают локально в каталоге и НИКОГДА не ломают текущую Очередь
  const [search, setSearch] = useState('');
  const [tracksFilter, setTracksFilter] = useState<TrackFilterState>(DEFAULT_TRACK_FILTER);
  const [activeFilterSheet, setActiveFilterSheet] = useState<'tracks' | 'queue' | null>(null);
  const lastFilterSheetModeRef = useRef<'tracks' | 'queue'>('tracks');
  if (activeFilterSheet) lastFilterSheetModeRef.current = activeFilterSheet;
  const [lyricsSearchTrigger, setLyricsSearchTrigger] = useState(0);
  const [showSettings, setShowSettings] = useState(false);
  const [showTagEditor, setShowTagEditor] = useState(false);
  const [tagEditorTrack, setTagEditorTrack] = useState<TrackFile | undefined>(undefined);
  const [showBpmModal, setShowBpmModal] = useState(false);
  const [bpmTrack, setBpmTrack] = useState<TrackFile | undefined>(undefined);
  const [dj, setDj] = useState<DJSettings>(DEFAULT_DJ);
  const [fx, setFxState] = useState<FxSettings>(DEFAULT_FX);
  const [hapticsOn, setHapticsOn] = useState(false);
  const [sheetScrollEnabled, setSheetScrollEnabled] = useState(true);
  const [exportingFx, setExportingFx] = useState(false);
  const [updateInfo, setUpdateInfo] = useState<UpdateInfo | null>(null);
  const updatePromptShown = useRef(false);
  const libRef = useRef<Map<string, TrackFile>>(new Map());
  const lastScanAt = useRef(0);
  const progress = useRef(new Animated.Value(1)).current;

  // перерисовка только когда изменился BPM именно ТЕКУЩЕГО трека (фоновый анализ следующих треков не трогает UI)
  const curIdForBpm = state.queue[state.index]?.id;
  const bpmKey = useSyncExternalStore(
    subscribeBpm,
    () => (curIdForBpm ? `${bpmService.get(curIdForBpm) ?? ''}|${bpmService.sourceOf(curIdForBpm) ?? ''}` : '')
  );
  void bpmKey;

  // Сбрасываем блокировку горизонтального свайпа при смене вкладки или раскрытии плеера
  useEffect(() => {
    setSheetScrollEnabled(true);
  }, [sheet, expanded]);

  const allTracks = useMemo(() => engine.libraryOrder(), [engine, libVersion]);

  // Предвычисленные фасеты альбомов и артистов для мгновенного открытия FilterSheet
  const facets = useMemo(() => buildLibraryFacets(allTracks), [allTracks]);

  // Отфильтрованный и отсортированный каталог вкладки «Треки» (независимо от Очереди!)
  const catalogTracks = useMemo(
    () => applyTrackFilterAndSort(allTracks, { ...tracksFilter, query: search }),
    [allTracks, tracksFilter, search]
  );

  const queueFilterState = useMemo<TrackFilterState>(
    () => ({
      query: '',
      searchLyrics: false,
      artist: state.filterArtist,
      album: state.filterAlbum,
      sort: state.sort,
      groupByAlbum: state.groupByAlbum,
      onlyWithLyrics: state.onlyWithLyrics,
      onlyWithArtwork: state.onlyWithArtwork,
    }),
    [
      state.filterArtist,
      state.filterAlbum,
      state.sort,
      state.groupByAlbum,
      state.onlyWithLyrics,
      state.onlyWithArtwork,
    ]
  );

  /* ───────── загрузка библиотеки ───────── */
  // Список файлов показывается МГНОВЕННО (по именам файлов); теги и обложки дочитываются в фоне пачками.
  const rescan = useCallback(async (): Promise<string> => {
    const res = await scanLibrary();
    // не откатываем уже прочитанные теги и онлайн-обложки, если кэш на диске ещё не успели обновить
    const merged = res.tracks.map((t) => {
      const known = libRef.current.get(t.id);
      if (!known) return t;
      if (known.tagged && t.tagged === false) {
        return { ...known, uri: t.uri, lrcUri: t.lrcUri, size: t.size ?? known.size, mtime: t.mtime ?? known.mtime };
      }
      if (isUserCover(known.artworkUri) && known.artworkUri !== t.artworkUri) {
        return { ...t, artworkUri: known.artworkUri, thumbDone: true };
      }
      return t;
    });
    const prev = libRef.current;
    const same = prev.size === merged.length && merged.every((t) => {
      const cur = prev.get(t.id);
      return cur && cur.uri === t.uri;
    });
    const lrcChanged = same ? merged.filter((t) => prev.get(t.id)?.lrcUri !== t.lrcUri) : [];
    libRef.current = new Map(merged.map((t) => [t.id, t]));
    bpmService.registerTags(merged);
    setLibCount(merged.length);
    const st = getState();
    // состав библиотеки не изменился (обычный возврат в приложение) — очередь не пересобираем и не перерисовываем
    if (!same) {
      engine.setLibrary(merged, st.order, st.lastTrackId);
      setLibVersion((v) => v + 1);
    } else if (lrcChanged.length) {
      engine.patchTracks(lrcChanged);
      setLibVersion((v) => v + 1);
    }
    lastScanAt.current = Date.now();
    const s = engine.getState();
    const curTrackId = s.queue[s.index]?.id ?? st.lastTrackId;
    const prio = [curTrackId, ...s.queue.slice(Math.max(0, s.index - 2), s.index + 20).map((t) => t.id)].filter(Boolean) as string[];

    enrichTracks(merged, (upd) => {
      const safeUpd = upd.map((u) => {
        const cur = libRef.current.get(u.id);
        if (cur && isUserCover(cur.artworkUri)) {
          return { ...u, artworkUri: cur.artworkUri, thumbDone: true };
        }
        return u;
      });
      for (const u of safeUpd) libRef.current.set(u.id, u);
      bpmService.registerTags([...libRef.current.values()]);
      engine.patchTracks(safeUpd);
      setLibVersion((v) => v + 1);
    }, undefined, prio);
    const parts = [`Найдено: ${merged.length}`];
    if (res.added) parts.push(`новых: ${res.added}`);
    if (res.removed) parts.push(`удалено: ${res.removed}`);
    return parts.join(' · ');
  }, [engine]);

  useEffect(() => {
    engine.configure({
      bpmLookup: (t) => bpmService.get(t.id),
      gridLookup: (t) => bpmService.gridOf(t.id),
      // анализ темпа (беззвучный «разведчик») ставим на паузу на время склейки — чтобы не нагружать процессор
      onMixingChange: (mixing) => bpmService.setPaused(mixing),
      onTrackChange: (cur, upcoming) => {
        bpmService.request(cur, true);
        upcoming.forEach((t) => bpmService.request(t));
      },
      onPersist: (s) => patchState(s),
    });
    (async () => {
      // 1. Быстрая параллельная загрузка настроек, кэша и статистики за считанные миллисекунды
      const [st, cached] = await Promise.all([
        loadState(),
        loadCachedTracks(),
        statsService.load().catch(() => {}),
      ]);

      const settings = { ...DEFAULT_DJ, ...(st.dj ?? {}) };
      setDj(settings);
      engine.setDJ(settings);
      const fxSettings = { ...DEFAULT_FX, ...(st.fx ?? {}) };
      setFxState(fxSettings);
      engine.setFx(fxSettings);
      setHapticsOn(Boolean(st.musicHaptics));
      if (st.network) {
        syncNetworkSettingsFromState(st.network);
      }

      if (st.repeat) engine.setRepeat(st.repeat);

      // Громкость запрашиваем в фоне, не блокируя мгновенный показ плеера
      volumeService.getVolume().then((curVol) => {
        engine.setVolume(curVol, false);
      }).catch(() => {
        if (st.volume !== undefined) engine.setVolume(st.volume, false);
      });

      // Мгновенная инициализация из дискового кэша: плеер готов за 20 мс!
      if (cached.length > 0) {
        libRef.current = new Map(cached.map((t) => [t.id, t]));
        bpmService.registerTags(cached);
        setLibCount(cached.length);
        engine.setLibrary(cached, st.order, st.lastTrackId);
        setLibVersion((v) => v + 1);
        if (st.shuffle) engine.setShuffle(true);
        setReady(true);
      }

      // Если кэша ещё нет (первый запуск / после сбоя) — сканируем и сразу открываем
      if (cached.length === 0) {
        try {
          await rescan();
        } catch (e) {
          console.error('Scan error:', e);
        }
        if (st.shuffle) engine.setShuffle(true);
        setReady(true);
      } else {
        // Фоновая проверка библиотеки без задержки первого кадра
        setTimeout(() => {
          rescan().catch(() => {});
        }, 250);
      }
    })();

    // Автоматический мониторинг добавления файлов через ядро iOS (как в Spotify)
    const stopWatcher = startLibraryWatcher(() => {
      rescan().catch(() => {});
    });

    const sub = AppState.addEventListener('change', (s) => {
      if (s === 'active') {
        engine.resyncSession(); // возвращаем аудио-сессию (экран блокировки / Dynamic Island) после фона
        // Мгновенно подхватываем файлы при возврате из приложения «Файлы» или Telegram
        if (Date.now() - lastScanAt.current > 1200) rescan().catch(() => {});
        volumeService.getVolume().then((vol) => engine.setVolume(vol, false));
      } else {
        statsService.checkpoint();
        flushState();
      }
    });

    return () => {
      sub.remove();
      stopWatcher();
    };
  }, [engine, rescan]);

  useEffect(() => {
    bpmService.setActivePlayback(state.isPlaying); // запасной режим анализа (без нативного модуля) работает только при остановленной музыке
  }, [state.isPlaying]);
  // шина семплов следует за главным плеером; тактильный отклик работает только во время воспроизведения
  useEffect(() => {
    sampleBus.setPlayer(state.player);
  }, [state.player]);
  const curTrackId = state.queue[state.index]?.id;
  useEffect(() => {
    // после смены трека/старта у expo-audio слетает семплирование — переустанавливаем (волна и тактильный отклик)
    sampleBus.refresh();
  }, [curTrackId, state.isPlaying, state.player]);
  useEffect(() => {
    musicHaptics.configure({
      getPosition: () => engine.getPosition(),
      getGrid: () => {
        const t = engine.currentTrack;
        return t ? bpmService.gridOf(t.id) : undefined;
      },
    });
  }, [engine]);
  useEffect(() => {
    musicHaptics.setEnabled(hapticsOn && state.isPlaying);
  }, [hapticsOn, state.isPlaying]);

  // (Поиск и фильтры вкладки «Треки» применяются локально к catalogTracks и не сбивают активную Очередь)

  const updateDj = useCallback((s: DJSettings) => {
    setDj(s);
    engine.setDJ(s);
    patchState({ dj: s });
  }, [engine]);
  const updateFx = useCallback((s: FxSettings) => {
    setFxState(s);
    engine.setFx(s);
    patchState({ fx: s });
  }, [engine]);
  const toggleHaptics = useCallback((on: boolean) => {
    setHapticsOn(on);
    patchState({ musicHaptics: on });
  }, []);

  const handleCheckUpdate = useCallback(async () => {
    const info = await checkForUpdate(true);
    setUpdateInfo(info);
    return info;
  }, []);

  useEffect(() => {
    if (!ready || !isInternetAccessEnabled()) return;
    const timer = setTimeout(() => {
      checkForUpdate(true)
        .then((info) => {
          setUpdateInfo(info);
          if (info.hasUpdate && !updatePromptShown.current) {
            updatePromptShown.current = true;
            const desc = info.notes
              ? `Вышла новая версия WouFY.no v${info.latestVersion} (у вас v${info.currentVersion}).\n\n${info.notes}`
              : `Вышла новая версия WouFY.no v${info.latestVersion} (у вас v${info.currentVersion}). Откройте настройки, чтобы обновить приложение без потери треков и настроек.`;
            Alert.alert('Доступно обновление', desc, [
              { text: 'Позже', style: 'cancel' },
              { text: 'Перейти в настройки', onPress: () => setShowSettings(true) },
            ]);
          }
        })
        .catch(() => {});
    }, 1200);
    return () => clearTimeout(timer);
  }, [ready]);

  /* ───────── карточка плеера ↔ вторичный экран ───────── */
  const settle = useCallback(
    (target: 0 | 1) => {
      setExpanded(target === 1);
      if (target === 0 && sheet === 'tracks') {
        setScrollToCurrentTrigger((v) => v + 1);
      } else if (target === 0 && sheet === 'queue') {
        setQueueScrollTrigger((v) => v + 1);
      }
      Animated.spring(progress, {
        toValue: target,
        useNativeDriver: true,
        damping: 26,
        stiffness: 230,
        mass: 1,
        overshootClamping: true,
      }).start();
    },
    [progress, sheet]
  );

  useEffect(() => {
    if (Platform.OS !== 'android') return;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (activeFilterSheet !== null) {
        setActiveFilterSheet(null);
        return true;
      }
      if (!expanded) {
        settle(1);
        return true;
      }
      return false;
    });
    return () => sub.remove();
  }, [activeFilterSheet, expanded, settle]);

  const openSheet = useCallback(
    (mode: SheetMode) => {
      setSheet(mode);
      if (mode === 'tracks') {
        setScrollToCurrentTrigger((v) => v + 1);
      } else if (mode === 'queue') {
        setQueueScrollTrigger((v) => v + 1);
      }
      settle(0);
    },
    [settle]
  );

  const handleClearQueueFilter = useCallback(() => {
    engine.clearQueueFilter();
  }, [engine]);

  const handleResetQueue = useCallback(() => {
    engine.resetQueue();
  }, [engine]);

  const handleUpdateQueueFilter = useCallback(
    (patch: QueueFilterPatch) => {
      engine.setFilter(patch);
    },
    [engine]
  );

  const onArtistPress = useCallback(
    (artist: string) => {
      const applyArtistFilter = (picked: string) => {
        engine.setFilter({ artist: picked, album: null, groupByAlbum: false });
        openSheet('queue');
      };
      const parts = splitArtists(artist);
      if (parts.length > 1) {
        Alert.alert(
          'Исполнители',
          'Выберите исполнителя для фильтра очереди:',
          [
            ...parts.map((p) => ({
              text: p,
              onPress: () => applyArtistFilter(p),
            })),
            { text: 'Отмена', style: 'cancel' as const },
          ]
        );
      } else {
        applyArtistFilter(parts[0] || artist);
      }
    },
    [engine, openSheet]
  );

  const onAlbumPress = useCallback(
    (albumName: string) => {
      if (!albumName || albumName === 'Сингл') return;
      engine.setFilter({ album: albumName, artist: null, sort: 'default', groupByAlbum: false });
      openSheet('queue');
    },
    [engine, openSheet]
  );

  const handleSaveTrack = useCallback(
    (updated: TrackFile) => {
      invalidateArtworkCache(updated.id);
      libRef.current.set(updated.id, updated);
      engine.patchTracks([updated]);
      setLibVersion((v) => v + 1);
      saveCachedTracks([...libRef.current.values()]).catch(() => {});
      bpmService.updateTag(updated);
    },
    [engine]
  );

  const handleDeleteTrack = useCallback(
    async (target: TrackFile) => {
      lastScanAt.current = Date.now();
      // 1. Аккуратно удаляем аудиофайл и связанные боковые файлы (.lrc, кэш)
      await FileSystem.deleteAsync(target.uri, { idempotent: true }).catch(() => {});
      const lrcPath = target.uri.replace(/\.[^/.]+$/, '.lrc');
      if (lrcPath !== target.uri) {
        await FileSystem.deleteAsync(lrcPath, { idempotent: true }).catch(() => {});
      }
      await FileSystem.deleteAsync(cachePathFor(target), { idempotent: true }).catch(() => {});
      if (target.artworkUri) {
        await FileSystem.deleteAsync(target.artworkUri, { idempotent: true }).catch(() => {});
      }

      // 2. Обновляем библиотеку и очередь
      libRef.current.delete(target.id);
      const nextTracks = [...libRef.current.values()];
      setLibCount(nextTracks.length);
      const st = getState();
      const nextLastId = st.lastTrackId === target.id ? undefined : st.lastTrackId;
      engine.setLibrary(nextTracks, st.order, nextLastId);
      setLibVersion((v) => v + 1);
      await saveCachedTracks(nextTracks).catch(() => {});
      await pruneDeletedTrackState(new Set(nextTracks.map((t) => t.id))).catch(() => {});
    },
    [engine]
  );

  const shareFileUri = useCallback(async (uri: string, target: TrackFile, suffix = '') => {
    try {
      const label = `${target.artist} — ${target.title}${suffix}`;
      await Share.share(
        Platform.OS === 'ios'
          ? { url: uri, title: label }
          : { message: label, title: target.title }
      );
    } catch (e) {
      console.warn('Share error:', e);
    }
  }, []);

  const track = state.queue[state.index];
  const curTrackRef = useRef<TrackFile | undefined>(track);
  curTrackRef.current = track;

  const handleShareTrack = useCallback(
    async (t?: TrackFile) => {
      const target = t ?? curTrackRef.current;
      if (!target) return;

      const derived = deriveFx(fx);
      const activeLabels: string[] = [];
      if (fx.enabled) {
        if (fx.slowed) activeLabels.push(fx.slowedReverb ? 'Slowed + Reverb' : 'Slowed');
        else if (fx.speedUp) activeLabels.push('Speed Up');
        if (fx.reverb && !fx.slowed) activeLabels.push('Реверберация');
        if (fx.spatial8d) activeLabels.push('8D аудио');
      }
      const hasActiveFx =
        fx.enabled && (derived.speed !== 1 || derived.reverb > 0 || derived.spatial);

      if (!hasActiveFx) {
        await shareFileUri(resolveTrackUri(target.uri || target.id), target);
        return;
      }

      const fxName = activeLabels.join(' · ') || 'Звуковые эффекты';
      Alert.alert(
        'Поделиться треком',
        `${target.artist} — ${target.title}\nВключён эффект: ${fxName}`,
        [
          {
            text: `С эффектом (${fxName})`,
            onPress: async () => {
              const nativeFx = WoufyFX;
              if (!nativeFx || typeof nativeFx.exportTrackWithFx !== 'function') {
                Alert.alert(
                  'Экспорт с эффектом',
                  'Рендер аудиофайла с эффектами доступен в нативной сборке iOS (.ipa). Отправляем оригинальный файл.',
                  [{ text: 'ОК', onPress: () => shareFileUri(resolveTrackUri(target.uri || target.id), target) }]
                );
                return;
              }
              setExportingFx(true);
              try {
                const outUri = await nativeFx.exportTrackWithFx({
                  uri: resolveTrackUri(target.uri || target.id),
                  title: `${target.artist} - ${target.title}`,
                  speed: derived.speed,
                  reverbAmount: derived.reverb,
                  spatial8d: derived.spatial,
                });
                setExportingFx(false);
                await shareFileUri(outUri, target, ` (${fxName})`);
              } catch (e: any) {
                setExportingFx(false);
                Alert.alert('Ошибка обработки', e?.message || 'Не удалось применить эффект к файлу');
              }
            },
          },
          {
            text: 'Без эффекта (оригинал)',
            onPress: () => shareFileUri(resolveTrackUri(target.uri || target.id), target),
          },
          { text: 'Отмена', style: 'cancel' },
        ]
      );
    },
    [fx, shareFileUri]
  );

  /* ───────── BPM ───────── */
  const bpm = track ? bpmService.get(track.id) : undefined;
  const bpmSource = track ? bpmService.sourceOf(track.id) : undefined;

  const editBpm = useCallback(() => {
    if (!track) return;
    setBpmTrack(track);
    setShowBpmModal(true);
  }, [track]);

  const handleSaveBpm = useCallback(
    (val: number) => {
      const target = bpmTrack;
      if (!target) return;
      bpmService.setManual(target.id, val, target);
      bpmService.request(target, true);
    },
    [bpmTrack]
  );

  const handleResetBpm = useCallback(() => {
    const target = bpmTrack;
    if (!target) return;
    bpmService.setManual(target.id, null, target);
    bpmService.request(target, true);
  }, [bpmTrack]);

  const handleCloseBpmModal = useCallback(() => {
    setShowBpmModal(false);
    setBpmTrack(undefined);
  }, []);

  const handleUpdateTracksFilter = useCallback((patch: Partial<TrackFilterState>) => {
    setTracksFilter((prev) => ({ ...prev, ...patch }));
  }, []);
  const handleResetTracksFilter = useCallback(() => {
    setSearch('');
    setTracksFilter(DEFAULT_TRACK_FILTER);
  }, []);
  const handleOpenTracksFilterSheet = useCallback(() => setActiveFilterSheet('tracks'), []);
  const handleOpenQueueFilterSheet = useCallback(() => setActiveFilterSheet('queue'), []);
  const handleCloseFilterSheet = useCallback(() => setActiveFilterSheet(null), []);
  const handleOpenLyricsSearch = useCallback(() => setLyricsSearchTrigger((v) => v + 1), []);
  const handlePlayQueue = useCallback((i: number, t?: TrackFile) => (t ? engine.playTrack(t) : engine.playIndex(i)), [engine]);
  const handlePlayTrackWithSeek = useCallback((t: TrackFile, seekTime?: number) => engine.playTrack(t, seekTime), [engine]);
  const handleMoveQueue = useCallback((a: number, b: number) => engine.moveQueueItem(a, b), [engine]);
  const handleEnqueueNext = useCallback((t: TrackFile) => engine.enqueueNextTrack(t.id), [engine]);
  const handleRefresh = useCallback(async () => { await rescan(); }, [rescan]);
  const handleGestureActiveChange = useCallback((active: boolean) => setSheetScrollEnabled(!active), []);
  const handleSelectUpcoming = useCallback((qi: number) => engine.playIndex(qi), [engine]);
  const handlePlayTopTracks = useCallback((topTracks: TrackFile[], index: number) => engine.playTopTracks(topTracks, index), [engine]);
  const handleOpenSettings = useCallback(() => setShowSettings(true), []);
  const handleCloseSettings = useCallback(() => setShowSettings(false), []);
  const handleOpenTagEditor = useCallback(() => {
    if (!track) return;
    setTagEditorTrack(track);
    setShowTagEditor(true);
  }, [track]);
  const handleCloseTagEditor = useCallback(() => {
    setShowTagEditor(false);
    setTagEditorTrack(undefined);
  }, []);

  const { sheetScale, sheetOpacity } = useMemo(
    () => ({
      sheetScale: progress.interpolate({ inputRange: [0, 1], outputRange: [1, 0.95] }),
      sheetOpacity: progress.interpolate({ inputRange: [0, 1], outputRange: [1, 0] }),
    }),
    [progress]
  );

  if (!ready) {
    return (
      <View style={styles.loading}>
        <StatusBar style="light" />
        <ActivityIndicator color={colors.text2} />
        <Text style={styles.loadingText}>Загрузка…</Text>
      </View>
    );
  }

  const bottomPad = m.miniArea + 12;

  return (
    <View style={styles.root}>
      <StatusBar style="light" />

      {/* Размытый фон из обложки — один на всё приложение (раньше было два, и каждый размывался при смене трека) */}
      <AmbientBackground uri={track?.artworkUri} />

      {/* Вторичный экран (под карточкой плеера) */}
      <Animated.View
        style={[StyleSheet.absoluteFill, { opacity: sheetOpacity, transform: [{ scale: sheetScale }] }]}
        pointerEvents={expanded ? 'none' : 'auto'}
      >
        <SheetPanel
          mode={sheet}
          onModeChange={(nextMode) => {
            setSheet(nextMode);
            if (nextMode === 'queue') setQueueScrollTrigger((v) => v + 1);
          }}
          progress={progress}
          onSettle={settle}
          topInset={m.top}
          width={m.W}
          scrollEnabled={sheetScrollEnabled}
        >
          <QueueView
            tracks={catalogTracks}
            allTracks={allTracks}
            currentIndex={-1}
            currentTrackId={engine.currentTrack?.id}
            isPlaying={state.isPlaying}
            searchQuery={search}
            onSearchChange={setSearch}
            sortMode={tracksFilter.sort}
            groupByAlbum={tracksFilter.groupByAlbum}
            filterArtist={tracksFilter.artist}
            filterAlbum={tracksFilter.album}
            searchLyrics={Boolean(tracksFilter.searchLyrics)}
            onlyWithLyrics={tracksFilter.onlyWithLyrics}
            onlyWithArtwork={tracksFilter.onlyWithArtwork}
            onUpdateFilter={handleUpdateTracksFilter}
            onOpenFilterSheet={handleOpenTracksFilterSheet}
            openLyricsSearchTrigger={lyricsSearchTrigger}
            visible={!expanded && sheet === 'tracks'}
            pinned={false}
            customReordered={false}
            onResetCustomReorder={handleResetTracksFilter}
            onPlay={handlePlayQueue}
            onPlayTrackWithSeek={handlePlayTrackWithSeek}
            onMove={handleMoveQueue}
            onEnqueueNext={handleEnqueueNext}
            onRefresh={handleRefresh}
            onDeleteTrack={handleDeleteTrack}
            bottomPad={bottomPad}
            scrollToCurrentTrigger={scrollToCurrentTrigger}
            onGestureActiveChange={handleGestureActiveChange}
          />
          <UpcomingQueueView
            queue={state.queue}
            allTracks={allTracks}
            currentIndex={state.index}
            isPlaying={state.isPlaying}
            shuffle={state.shuffle}
            repeat={state.repeat}
            upNextCount={state.upNextCount}
            customReordered={state.customReordered}
            activeFilterLabel={state.activeFilterLabel}
            sortMode={state.sort}
            groupByAlbum={state.groupByAlbum}
            filterArtist={state.filterArtist}
            filterAlbum={state.filterAlbum}
            onlyWithLyrics={state.onlyWithLyrics}
            onlyWithArtwork={state.onlyWithArtwork}
            onUpdateFilter={handleUpdateQueueFilter}
            onOpenFilterSheet={handleOpenQueueFilterSheet}
            onSelectTrack={handleSelectUpcoming}
            onEnqueueNext={handleEnqueueNext}
            onMove={handleMoveQueue}
            onClearFilter={handleClearQueueFilter}
            onResetQueue={handleResetQueue}
            onGestureActiveChange={handleGestureActiveChange}
            scrollToCurrentTrigger={queueScrollTrigger}
            bottomPad={bottomPad}
            visible={!expanded && sheet === 'queue'}
          />
          <LyricsView
            engine={engine}
            track={track}
            duration={state.duration}
            isPlaying={state.isPlaying}
            bottomPad={bottomPad}
            onSaved={rescan}
            visible={!expanded && sheet === 'lyrics'}
          />
          <StatsView
            tracks={allTracks}
            onPlayTopTracks={handlePlayTopTracks}
            onArtistPress={onArtistPress}
            bottomPad={bottomPad}
            visible={!expanded && sheet === 'stats'}
            onRowActiveChange={handleGestureActiveChange}
          />
        </SheetPanel>
      </Animated.View>

      <NowPlayingCard
        engine={engine}
        state={state}
        m={m}
        progress={progress}
        expanded={expanded}
        onSettle={settle}
        onOpenSheet={openSheet}
        onOpenSettings={handleOpenSettings}
        onArtistPress={onArtistPress}
        onAlbumPress={onAlbumPress}
        onEditBpm={editBpm}
        onEditTags={handleOpenTagEditor}
        onShareTrack={handleShareTrack}
        onClearFilter={handleClearQueueFilter}
        bpm={bpm}
        bpmSource={bpmSource}
        hasUpdate={Boolean(updateInfo?.hasUpdate)}
      />

      <FilterSheet
        visible={activeFilterSheet !== null}
        mode={activeFilterSheet ?? lastFilterSheetModeRef.current}
        filter={
          (activeFilterSheet ?? lastFilterSheetModeRef.current) === 'queue'
            ? queueFilterState
            : tracksFilter
        }
        facets={facets}
        resultCount={
          (activeFilterSheet ?? lastFilterSheetModeRef.current) === 'queue'
            ? state.pinned
              ? Math.max(0, state.queue.length - 1)
              : state.queue.length
            : catalogTracks.length
        }
        onChange={
          (activeFilterSheet ?? lastFilterSheetModeRef.current) === 'queue'
            ? handleUpdateQueueFilter
            : handleUpdateTracksFilter
        }
        onReset={
          (activeFilterSheet ?? lastFilterSheetModeRef.current) === 'queue'
            ? handleClearQueueFilter
            : handleResetTracksFilter
        }
        onClose={handleCloseFilterSheet}
        onOpenLyricsSearch={handleOpenLyricsSearch}
      />

      <BpmModal
        visible={showBpmModal}
        trackTitle={bpmTrack?.title}
        currentBpm={bpmTrack ? bpmService.get(bpmTrack.id) : undefined}
        bpmSource={bpmTrack ? bpmService.sourceOf(bpmTrack.id) : undefined}
        onSave={handleSaveBpm}
        onReset={handleResetBpm}
        onClose={handleCloseBpmModal}
      />

      <TagEditorModal
        visible={showTagEditor}
        track={tagEditorTrack}
        onSave={handleSaveTrack}
        onClose={handleCloseTagEditor}
      />

      <SettingsModal
        visible={showSettings}
        settings={dj}
        onUpdateSettings={updateDj}
        fx={fx}
        onUpdateFx={updateFx}
        fxNativeReady={engine.fxNativeReady}
        fxActive={engine.fxActive}
        musicHaptics={hapticsOn}
        onToggleHaptics={toggleHaptics}
        onClose={handleCloseSettings}
        trackCount={libCount}
        onRescan={rescan}
        updateInfo={updateInfo}
        onCheckUpdate={handleCheckUpdate}
      />

      {exportingFx && (
        <View style={styles.fxExportOverlay} pointerEvents="auto">
          <View style={styles.fxExportPill}>
            <ActivityIndicator size="small" color={colors.text} />
            <Text style={styles.fxExportText}>Применяем звуковой эффект…</Text>
          </View>
        </View>
      )}
    </View>
  );
}

export default function App() {
  return (
    <SafeAreaProvider>
      <Root />
    </SafeAreaProvider>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.bg },
  loading: { flex: 1, backgroundColor: colors.bg, alignItems: 'center', justifyContent: 'center', gap: 12 },
  loadingText: { color: colors.text2, fontSize: 14, fontWeight: '500' },
  fxExportOverlay: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: 'rgba(0,0,0,0.45)',
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: 999,
  },
  fxExportPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 20,
    paddingVertical: 14,
    borderRadius: 999,
    backgroundColor: 'rgba(24,24,28,0.95)',
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.2)',
  },
  fxExportText: { color: colors.text, fontSize: 14, fontWeight: '700' },
});
