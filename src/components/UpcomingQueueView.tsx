import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Animated,
  Easing,
  FlatList,
  LayoutAnimation,
  Modal,
  PanResponder,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import { RepeatMode, TrackFile } from '../types';
import { colors, type } from '../theme';
import { CoverArt, Glass, PressableScale } from './ui';
import { SortOption, canonicalArtistKey, splitArtists, UNKNOWN_ARTIST } from '../services/queueOrder';

const QUEUE_SORT_LABELS: Record<SortOption, { label: string; icon: keyof typeof Ionicons.glyphMap }> = {
  default: { label: 'По умолчанию', icon: 'reorder-two-outline' },
  recent: { label: 'Недавно добавленные', icon: 'time-outline' },
  title: { label: 'По названию (А–Я)', icon: 'text-outline' },
  artist: { label: 'По артисту', icon: 'person-outline' },
  album: { label: 'По альбому', icon: 'disc-outline' },
};

export interface QueueFilterPatch {
  sort?: SortOption;
  artist?: string | null;
  album?: string | null;
  onlyWithLyrics?: boolean;
  onlyWithArtwork?: boolean;
}

interface Props {
  queue: TrackFile[];
  allTracks?: TrackFile[];
  currentIndex: number;
  isPlaying: boolean;
  shuffle: boolean;
  repeat: RepeatMode;
  upNextCount: number;
  customReordered?: boolean;
  activeFilterLabel: string | null;
  sortMode?: SortOption;
  filterArtist?: string | null;
  filterAlbum?: string | null;
  onlyWithLyrics?: boolean;
  onlyWithArtwork?: boolean;
  onUpdateFilter?: (patch: QueueFilterPatch) => void;
  onSelectTrack: (queueIndex: number, track: TrackFile) => void;
  onEnqueueNext: (track: TrackFile) => void;
  onMove?: (from: number, to: number) => void;
  onClearFilter?: () => void;
  onResetQueue?: () => void;
  onGestureActiveChange?: (active: boolean) => void;
  scrollToCurrentTrigger?: number;
  bottomPad?: number;
  /** Компактный режим для обратной стороны 3D-обложки на основном плеере */
  compact?: boolean;
}

interface UpcomingEntry {
  track: TrackFile;
  queueIndex: number;
  isUpNext: boolean;
}

type QueueRowItem =
  | { kind: 'header'; key: string; title: string; count?: number; accent?: boolean }
  | { kind: 'past'; key: string; track: TrackFile; queueIndex: number }
  | { kind: 'now'; key: string; track: TrackFile; queueIndex: number }
  | { kind: 'track'; key: string; track: TrackFile; queueIndex: number; upIdx: number; isUpNext: boolean };

const SWIPE_THRESHOLD = 46;
const ROW_H_FULL = 62;
const ROW_H_COMPACT = 51;
const NOW_H_FULL = 68;
const HEADER_H_FULL = 32;
const HEADER_H_COMPACT = 26;

const QueueHandleRow: React.FC<{
  track: TrackFile;
  queueIndex: number;
  upIdx: number;
  isUpNext: boolean;
  compact: boolean;
  canDrag: boolean;
  hidden: boolean;
  hasActiveDrag: boolean;
  onSelectTrack: (queueIndex: number, track: TrackFile) => void;
  onEnqueueNext: (track: TrackFile) => void;
  onDragStart: (upIdx: number) => void;
  onDragMove: (dy: number) => void;
  onDragEnd: () => void;
  onGestureActiveChange?: (active: boolean) => void;
}> = React.memo(
  ({
    track,
    queueIndex,
    upIdx,
    isUpNext,
    compact,
    canDrag,
    hidden,
    hasActiveDrag,
    onSelectTrack,
    onEnqueueNext,
    onDragStart,
    onDragMove,
    onDragEnd,
    onGestureActiveChange,
  }) => {
    const swipeX = useRef(new Animated.Value(0)).current;
    const swipeProg = useRef(new Animated.Value(0)).current;
    const modeRef = useRef<'none' | 'swipe' | 'drag'>('none');
    const armed = useRef(false);

    const cbRef = useRef({
      track,
      queueIndex,
      upIdx,
      canDrag,
      onSelectTrack,
      onEnqueueNext,
      onDragStart,
      onDragMove,
      onDragEnd,
      onGestureActiveChange,
    });
    cbRef.current = {
      track,
      queueIndex,
      upIdx,
      canDrag,
      onSelectTrack,
      onEnqueueNext,
      onDragStart,
      onDragMove,
      onDragEnd,
      onGestureActiveChange,
    };

    const handleRowPress = useCallback(() => {
      cbRef.current.onSelectTrack(cbRef.current.queueIndex, cbRef.current.track);
    }, []);

    const resetSwipe = () => {
      cbRef.current.onGestureActiveChange?.(false);
      Animated.parallel([
        Animated.spring(swipeX, { toValue: 0, damping: 20, stiffness: 280, mass: 0.7, useNativeDriver: true }),
        Animated.spring(swipeProg, { toValue: 0, damping: 20, stiffness: 280, mass: 0.7, useNativeDriver: true }),
      ]).start();
    };

    // Захват на касании ручки гарантирует, что горизонтальный пейджер SheetPanel не перехватит жест
    const handlePan = useRef(
      PanResponder.create({
        onStartShouldSetPanResponder: () => true,
        onStartShouldSetPanResponderCapture: () => true,
        onMoveShouldSetPanResponder: (_, g) => Math.abs(g.dy) > 2 || g.dx < -3,
        onPanResponderTerminationRequest: () => false,
        onPanResponderGrant: () => {
          modeRef.current = 'none';
          armed.current = false;
          cbRef.current.onGestureActiveChange?.(true);
        },
        onPanResponderMove: (_, g) => {
          if (modeRef.current === 'none') {
            if (g.dx < -6 && Math.abs(g.dx) > Math.abs(g.dy) * 1.15) {
              modeRef.current = 'swipe';
              Haptics.selectionAsync();
            } else if (cbRef.current.canDrag && Math.abs(g.dy) > 5) {
              modeRef.current = 'drag';
              cbRef.current.onDragStart(cbRef.current.upIdx);
            } else {
              return;
            }
          }

          if (modeRef.current === 'drag') {
            cbRef.current.onDragMove(g.dy);
          } else if (modeRef.current === 'swipe') {
            const clampedX = Math.max(-120, Math.min(0, g.dx));
            const prog = Math.min(1, Math.max(0, -clampedX / SWIPE_THRESHOLD));
            swipeX.setValue(clampedX * 0.86);
            swipeProg.setValue(prog);
            if (prog >= 1 && !armed.current) {
              armed.current = true;
              Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
            } else if (prog < 0.85 && armed.current) {
              armed.current = false;
              Haptics.selectionAsync();
            }
          }
        },
        onPanResponderRelease: (_, g) => {
          const m = modeRef.current;
          modeRef.current = 'none';
          if (m === 'drag') {
            cbRef.current.onGestureActiveChange?.(false);
            cbRef.current.onDragEnd();
            return;
          }
          if (m === 'swipe') {
            const ready = -g.dx >= SWIPE_THRESHOLD || (g.dx < -22 && g.vx < -0.35);
            if (ready) {
              cbRef.current.onGestureActiveChange?.(false);
              const tr = cbRef.current.track;
              Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
              Animated.parallel([
                Animated.timing(swipeX, { toValue: -360, duration: 150, easing: Easing.in(Easing.cubic), useNativeDriver: true }),
                Animated.timing(swipeProg, { toValue: 0, duration: 120, useNativeDriver: true }),
              ]).start(() => {
                swipeX.setValue(0);
                cbRef.current.onEnqueueNext(tr);
              });
              return;
            }
          }
          resetSwipe();
        },
        onPanResponderTerminate: () => {
          const m = modeRef.current;
          modeRef.current = 'none';
          if (m === 'drag') {
            cbRef.current.onGestureActiveChange?.(false);
            cbRef.current.onDragEnd();
          } else {
            resetSwipe();
          }
        },
      })
    ).current;

    const { spin, linesOpacity, linesScale, arrowOpacity, arrowScale, hintOpacity, hintTranslateX } = useMemo(
      () => ({
        spin: swipeProg.interpolate({ inputRange: [0, 1], outputRange: ['0deg', '-360deg'] }),
        linesOpacity: swipeProg.interpolate({ inputRange: [0, 0.45, 0.8], outputRange: [1, 0.25, 0] }),
        linesScale: swipeProg.interpolate({ inputRange: [0, 0.8], outputRange: [1, 0.4] }),
        arrowOpacity: swipeProg.interpolate({ inputRange: [0.15, 0.6, 1], outputRange: [0, 0.85, 1] }),
        arrowScale: swipeProg.interpolate({ inputRange: [0, 0.6, 1], outputRange: [0.3, 0.95, 1.12] }),
        hintOpacity: swipeProg.interpolate({ inputRange: [0, 0.7, 1], outputRange: [0, 0, 1] }),
        hintTranslateX: swipeProg.interpolate({ inputRange: [0, 1], outputRange: [10, 0] }),
      }),
      [swipeProg]
    );

    const artSize = compact ? 38 : 44;

    return (
      <View style={[styles.rowWrap, compact && styles.rowWrapCompact, hidden && styles.rowHidden]}>
        <Animated.View
          pointerEvents="none"
          style={[
            styles.swipeHintPill,
            { opacity: hintOpacity, transform: [{ translateX: hintTranslateX }] },
          ]}
        >
          <Text style={styles.swipeHintText}>Следующим</Text>
        </Animated.View>

        <Animated.View style={[styles.rowInner, { transform: [{ translateX: swipeX }] }]}>
          <PressableScale
            onPress={handleRowPress}
            scaleTo={0.985}
            haptic="light"
            style={styles.rowMain}
            disabled={hasActiveDrag}
          >
            <CoverArt uri={track.artworkUri} size={artSize} radius={artSize / 2} />
            <View style={styles.rowText}>
              <Text style={[styles.rowTitle, compact && styles.rowTitleCompact]} numberOfLines={1}>
                {track.title}
              </Text>
              <Text style={[styles.rowArtist, compact && styles.rowArtistCompact]} numberOfLines={1}>
                {track.artist}
                {!compact && track.album && track.album !== 'Сингл' ? ` · ${track.album}` : ''}
              </Text>
            </View>
            {isUpNext && <View style={styles.upNextDot} />}
          </PressableScale>

          <View
            style={[styles.handle, compact && styles.handleCompact]}
            {...handlePan.panHandlers}
            hitSlop={{ top: 8, bottom: 8, left: 16, right: 12 }}
          >
            <Animated.View style={[styles.handleDropletBg, { opacity: arrowOpacity }]} />
            <Animated.View style={[styles.handleIconWrap, { transform: [{ rotate: spin }] }]}>
              <Animated.View style={[styles.iconAbs, { opacity: linesOpacity, transform: [{ scale: linesScale }] }]}>
                <Ionicons name="reorder-three" size={compact ? 22 : 26} color={colors.text3} />
              </Animated.View>
              <Animated.View style={[styles.iconAbs, { opacity: arrowOpacity, transform: [{ scale: arrowScale }] }]}>
                <Ionicons name="arrow-up" size={compact ? 17 : 20} color={colors.onAccent} />
              </Animated.View>
            </Animated.View>
          </View>
        </Animated.View>
      </View>
    );
  }
);

export const UpcomingQueueView: React.FC<Props> = React.memo(({
  queue,
  allTracks,
  currentIndex,
  isPlaying,
  shuffle,
  repeat,
  upNextCount,
  customReordered = false,
  activeFilterLabel,
  sortMode = 'default',
  filterArtist = null,
  filterAlbum = null,
  onlyWithLyrics = false,
  onlyWithArtwork = false,
  onUpdateFilter,
  onSelectTrack,
  onEnqueueNext,
  onMove,
  onClearFilter,
  onResetQueue,
  onGestureActiveChange,
  scrollToCurrentTrigger,
  bottomPad = 24,
  compact = false,
}) => {
  const listRef = useRef<FlatList<QueueRowItem>>(null);
  const currentTrack = currentIndex >= 0 ? queue[currentIndex] : undefined;
  const [showFilterModal, setShowFilterModal] = useState(false);

  const rowStep = compact ? ROW_H_COMPACT : ROW_H_FULL;
  const headerH = compact ? HEADER_H_COMPACT : HEADER_H_FULL;
  const nowH = NOW_H_FULL;
  const listTop = compact ? 2 : 4;
  const padBottom = compact ? 12 : bottomPad;

  // Уникальные альбомы и артисты (без дублей по регистру) для комбинируемого фильтра очереди
  const { albumsList, artistsList } = useMemo(() => {
    const src = allTracks && allTracks.length > 0 ? allTracks : queue;
    const albumMap = new Map<string, string>();
    const artistMap = new Map<string, { name: string; count: number }>();

    for (const t of src) {
      const alb = t.album?.trim();
      if (alb && alb !== 'Сингл') {
        const key = alb.toLowerCase();
        if (!albumMap.has(key)) albumMap.set(key, alb);
      }
      for (const a of splitArtists(t.artist)) {
        if (!a || a === UNKNOWN_ARTIST) continue;
        const key = canonicalArtistKey(a);
        const cur = artistMap.get(key);
        if (!cur) {
          artistMap.set(key, { name: a, count: 1 });
        } else {
          cur.count += 1;
          const curMixed = cur.name !== cur.name.toUpperCase() && cur.name !== cur.name.toLowerCase();
          const newMixed = a !== a.toUpperCase() && a !== a.toLowerCase();
          if (newMixed && !curMixed) cur.name = a;
        }
      }
    }

    const albums = Array.from(albumMap.values()).sort((a, b) => a.localeCompare(b, ['ru', 'en'], { sensitivity: 'base' }));
    const artists = Array.from(artistMap.values())
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, ['ru', 'en'], { sensitivity: 'base' }))
      .map((x) => x.name);
    return { albumsList: albums, artistsList: artists };
  }, [allTracks, queue]);

  const pastTracks = useMemo(() => {
    if (compact || currentIndex <= 0) return [];
    return queue.slice(0, currentIndex).map((track, qi) => ({ track, queueIndex: qi }));
  }, [queue, currentIndex, compact]);

  const computedUpcoming = useMemo<UpcomingEntry[]>(() => {
    const n = queue.length;
    if (n === 0 || currentIndex < 0) return [];
    const afterCur = queue.slice(currentIndex + 1).map((track, i) => ({
      track,
      queueIndex: currentIndex + 1 + i,
      isUpNext: false,
    }));
    const wrapped =
      compact && repeat === 'all' && currentIndex > 0
        ? queue.slice(0, currentIndex).map((track, i) => ({
            track,
            queueIndex: i,
            isUpNext: false,
          }))
        : [];
    const all = [...afterCur, ...wrapped];
    const clampedUpNext = Math.min(upNextCount, afterCur.length);
    for (let i = 0; i < clampedUpNext; i++) all[i].isUpNext = true;
    return all;
  }, [queue, currentIndex, upNextCount, repeat, compact]);

  const [drag, setDrag] = useState<{ id: string } | null>(null);
  const [localUpcoming, setLocalUpcoming] = useState<UpcomingEntry[]>(computedUpcoming);
  const guardUntil = useRef(0);

  useEffect(() => {
    if (drag) return;
    const wait = guardUntil.current - Date.now();
    if (wait > 0) {
      const t = setTimeout(() => setLocalUpcoming(computedUpcoming), wait + 20);
      return () => clearTimeout(t);
    }
    setLocalUpcoming(computedUpcoming);
  }, [computedUpcoming, drag]);

  const items = useMemo<QueueRowItem[]>(() => {
    const out: QueueRowItem[] = [];

    if (!compact && pastTracks.length > 0) {
      out.push({ kind: 'header', key: 'hdr-past', title: 'Ранее в очереди', count: pastTracks.length });
      for (const entry of pastTracks) {
        out.push({
          kind: 'past',
          key: `past-${entry.track.id}-${entry.queueIndex}`,
          track: entry.track,
          queueIndex: entry.queueIndex,
        });
      }
    }

    if (!compact && currentTrack) {
      out.push({ kind: 'header', key: 'hdr-now', title: 'Сейчас играет' });
      out.push({
        kind: 'now',
        key: `now-${currentTrack.id}-${currentIndex}`,
        track: currentTrack,
        queueIndex: currentIndex,
      });
    }

    const upCount = localUpcoming.filter((e) => e.isUpNext).length;
    if (upCount > 0) {
      out.push({ kind: 'header', key: 'hdr-upnext', title: 'Поставлены следующими', count: upCount, accent: true });
      for (let i = 0; i < upCount; i++) {
        const entry = localUpcoming[i];
        out.push({
          kind: 'track',
          key: `up-${entry.track.id}-${entry.queueIndex}`,
          track: entry.track,
          queueIndex: entry.queueIndex,
          upIdx: i,
          isUpNext: true,
        });
      }
    }

    const rest = localUpcoming.slice(upCount);
    if (rest.length > 0) {
      const restTitle =
        repeat === 'one'
          ? 'Повтор текущего · далее'
          : shuffle
          ? 'Далее (вперемешку)'
          : 'Далее по очереди';
      out.push({ kind: 'header', key: 'hdr-rest', title: restTitle, count: rest.length });
      rest.forEach((entry, idx) => {
        out.push({
          kind: 'track',
          key: `q-${entry.track.id}-${entry.queueIndex}`,
          track: entry.track,
          queueIndex: entry.queueIndex,
          upIdx: upCount + idx,
          isUpNext: false,
        });
      });
    }

    return out;
  }, [compact, pastTracks, currentTrack, currentIndex, localUpcoming, shuffle, repeat]);

  // Высота одного элемента списка (для точного автоскролла к «Сейчас играет» и drag-and-drop)
  const itemHeightOf = useCallback(
    (it: QueueRowItem): number => {
      if (it.kind === 'header') return headerH;
      if (it.kind === 'now') return nowH;
      return rowStep;
    },
    [headerH, nowH, rowStep]
  );

  const itemLayouts = useMemo(() => {
    const layouts: { offset: number; length: number }[] = new Array(items.length);
    let offset = 0;
    for (let i = 0; i < items.length; i++) {
      const length = itemHeightOf(items[i]);
      layouts[i] = { offset, length };
      offset += length;
    }
    return layouts;
  }, [items, itemHeightOf]);

  const getItemLayout = useCallback(
    (_data: ArrayLike<QueueRowItem> | null | undefined, index: number) => {
      const layout = itemLayouts[index];
      if (layout) return { length: layout.length, offset: layout.offset, index };
      return { length: rowStep, offset: index * rowStep, index };
    },
    [itemLayouts, rowStep]
  );

  // При открытии вкладки «Очередь» (или смене трека) мягко позиционируем список на «Сейчас играет»,
  // чтобы предыдущие треки оставались сверху и к ним можно было легко пролистнуть пальцем вверх.
  const scrollToNow = useCallback(
    (animated = false) => {
      if (compact || pastTracks.length === 0) return;
      let y = listTop;
      for (const it of items) {
        if (it.kind === 'header' && it.key === 'hdr-now') break;
        y += itemHeightOf(it);
      }
      scrollY.current = y;
      listRef.current?.scrollToOffset({ offset: y, animated });
    },
    [compact, pastTracks.length, items, listTop, itemHeightOf]
  );

  useEffect(() => {
    if (compact || !scrollToCurrentTrigger) return;
    const t = setTimeout(() => scrollToNow(false), 40);
    return () => clearTimeout(t);
  }, [scrollToCurrentTrigger, compact]); // eslint-disable-line react-hooks/exhaustive-deps

  /* ───────── Плавное перетаскивание (оверлей + LayoutAnimation + автопрокрутка) ───────── */
  const scrollY = useRef(0);
  const dragInfo = useRef<{
    active: boolean;
    from: number;
    hover: number;
    fromQi: number;
    startTop: number;
    dy: number;
    top: number;
    listH: number;
    base: UpcomingEntry[];
  }>({ active: false, from: -1, hover: -1, fromQi: -1, startTop: 0, dy: 0, top: 0, listH: 400, base: [] });
  const overlayY = useRef(new Animated.Value(0)).current;
  const overlayScale = useRef(new Animated.Value(1)).current;
  const autoRaf = useRef<number | null>(null);
  const dragGenRef = useRef(0);
  const settleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const localRef = useRef(localUpcoming);
  localRef.current = localUpcoming;
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const geomRef = useRef({ rowStep, headerH, nowH, listTop, padBottom, compact, currentIndex });
  geomRef.current = { rowStep, headerH, nowH, listTop, padBottom, compact, currentIndex };
  const onMoveRef = useRef(onMove);
  onMoveRef.current = onMove;

  const stepOf = (it: QueueRowItem): number => {
    const g = geomRef.current;
    if (it.kind === 'header') return g.headerH;
    if (it.kind === 'now') return g.nowH;
    return g.rowStep;
  };

  /** Точная Y-координата начала слота upIdx в контенте списка (учитывает прошлые треки, текущий трек и заголовки) */
  const topForUpIdx = (listItems: QueueRowItem[], targetUpIdx: number): number => {
    const g = geomRef.current;
    let y = g.listTop;
    for (const it of listItems) {
      if (it.kind === 'track' && it.upIdx === targetUpIdx) return y;
      y += stepOf(it);
    }
    return y;
  };

  /** Ближайший слот upIdx для текущей Y-координаты в контенте */
  const upIdxAtContentY = (listItems: QueueRowItem[], contentY: number): number => {
    const g = geomRef.current;
    let y = g.listTop;
    let bestIdx = 0;
    let bestDist = Infinity;
    for (const it of listItems) {
      if (it.kind === 'track') {
        const dist = Math.abs(contentY - y);
        if (dist < bestDist) {
          bestDist = dist;
          bestIdx = it.upIdx;
        }
      }
      y += stepOf(it);
    }
    return bestIdx;
  };

  const totalContentH = (listItems: QueueRowItem[]): number => {
    const g = geomRef.current;
    let h = g.listTop + g.padBottom;
    for (const it of listItems) h += stepOf(it);
    return h;
  };

  const updateHover = useCallback(() => {
    const d = dragInfo.current;
    if (!d.active) return;
    const g = geomRef.current;
    const minTop = g.listTop - g.rowStep * 0.4;
    const maxTop = d.listH - g.rowStep * 0.6;
    const top = Math.max(minTop, Math.min(maxTop, d.startTop + d.dy));
    d.top = top;
    overlayY.setValue(top);

    const contentY = top + scrollY.current;
    const hover = upIdxAtContentY(itemsRef.current, contentY);
    if (hover !== d.hover && hover >= 0 && hover < d.base.length) {
      d.hover = hover;
      Haptics.selectionAsync();
      LayoutAnimation.configureNext(
        LayoutAnimation.create(190, LayoutAnimation.Types.easeInEaseOut, LayoutAnimation.Properties.opacity)
      );
      const next = [...d.base];
      const [mv] = next.splice(d.from, 1);
      // Сохраняем секционный флаг целевого слота для чистого визуального перехода
      const targetIsUpNext = d.base[hover]?.isUpNext ?? false;
      next.splice(hover, 0, { ...mv, isUpNext: targetIsUpNext });
      setLocalUpcoming(next);
    }
  }, [overlayY]);

  const stopAuto = useCallback(() => {
    if (autoRaf.current !== null) cancelAnimationFrame(autoRaf.current);
    autoRaf.current = null;
  }, []);

  const startAuto = useCallback(() => {
    if (autoRaf.current !== null) return;
    const ZONE = geomRef.current.compact ? 56 : 92;
    const MAX_SPEED = geomRef.current.compact ? 11 : 17;
    const loop = () => {
      const d = dragInfo.current;
      if (!d.active) {
        autoRaf.current = null;
        return;
      }
      const g = geomRef.current;
      const top = d.startTop + d.dy;
      const visibleH = d.listH - (g.compact ? 8 : g.padBottom * 0.75);
      let k = 0;
      if (top < ZONE) k = -Math.min(1, (ZONE - top) / ZONE);
      else if (top > visibleH - g.rowStep - ZONE) k = Math.min(1, (top - (visibleH - g.rowStep - ZONE)) / ZONE);
      if (k !== 0) {
        const eased = Math.sign(k) * Math.pow(Math.abs(k), 1.6);
        const maxScroll = Math.max(0, totalContentH(itemsRef.current) - d.listH);
        const next = Math.max(0, Math.min(maxScroll, scrollY.current + eased * MAX_SPEED));
        if (next !== scrollY.current) {
          scrollY.current = next;
          listRef.current?.scrollToOffset({ offset: next, animated: false });
          updateHover();
        }
      }
      autoRaf.current = requestAnimationFrame(loop);
    };
    autoRaf.current = requestAnimationFrame(loop);
  }, [updateHover]);

  useEffect(() => {
    return () => {
      stopAuto();
      if (settleTimerRef.current) {
        clearTimeout(settleTimerRef.current);
        settleTimerRef.current = null;
      }
    };
  }, [stopAuto]);

  const onDragStart = useCallback(
    (from: number) => {
      const list = localRef.current;
      if (from < 0 || from >= list.length) return;
      dragGenRef.current += 1;
      if (settleTimerRef.current) {
        clearTimeout(settleTimerRef.current);
        settleTimerRef.current = null;
      }
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
      const startTop = topForUpIdx(itemsRef.current, from) - scrollY.current;
      dragInfo.current = {
        ...dragInfo.current,
        active: true,
        from,
        hover: from,
        fromQi: list[from].queueIndex,
        startTop,
        dy: 0,
        top: startTop,
        base: list,
      };
      overlayY.stopAnimation();
      overlayY.setValue(startTop);
      overlayScale.setValue(1);
      Animated.spring(overlayScale, { toValue: 1.03, damping: 20, stiffness: 320, mass: 0.5, useNativeDriver: true }).start();
      setDrag({ id: list[from].track.id });
      startAuto();
    },
    [overlayY, overlayScale, startAuto]
  );

  const onDragMove = useCallback(
    (dy: number) => {
      const d = dragInfo.current;
      if (!d.active) return;
      d.dy = dy;
      updateHover();
    },
    [updateHover]
  );

  const onDragEnd = useCallback(() => {
    stopAuto();
    const d = dragInfo.current;
    if (!d.active) return;
    d.active = false;
    const gen = dragGenRef.current;
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    const { from, hover, fromQi, base } = d;
    const finalTop = topForUpIdx(itemsRef.current, hover) - scrollY.current;
    const dist = Math.abs(finalTop - d.top);
    const SETTLE_MS = dist < 2 ? 0 : Math.round(Math.min(150, 70 + dist * 0.45));

    let finished = false;
    const finalize = () => {
      if (finished || gen !== dragGenRef.current) return;
      finished = true;
      if (settleTimerRef.current) {
        clearTimeout(settleTimerRef.current);
        settleTimerRef.current = null;
      }
      guardUntil.current = Date.now() + 600;
      if (hover !== from && base[hover]) {
        let targetQi = base[hover].queueIndex;
        const curIdx = geomRef.current.currentIndex;
        if (geomRef.current.compact && curIdx >= 0) {
          if (fromQi < curIdx && targetQi > curIdx) targetQi -= 1;
          else if (fromQi > curIdx && targetQi < curIdx) targetQi += 1;
        }
        onMoveRef.current?.(fromQi, targetQi);
      }
      setDrag(null);
    };

    overlayScale.stopAnimation();
    overlayY.stopAnimation();
    if (SETTLE_MS === 0) {
      overlayScale.setValue(1);
      finalize();
      return;
    }
    Animated.timing(overlayScale, { toValue: 1, duration: SETTLE_MS, easing: Easing.out(Easing.cubic), useNativeDriver: true }).start();
    Animated.timing(overlayY, { toValue: finalTop, duration: SETTLE_MS, easing: Easing.out(Easing.cubic), useNativeDriver: true }).start();
    settleTimerRef.current = setTimeout(finalize, SETTLE_MS + 16);
  }, [overlayY, overlayScale, stopAuto]);

  const dragEntry = useMemo(
    () => (drag ? localUpcoming.find((e) => e.track.id === drag.id) : undefined),
    [drag, localUpcoming]
  );

  const canDrag = Boolean(onMove) && localUpcoming.length > 1;
  const keyExtractor = useCallback((it: QueueRowItem) => it.key, []);
  const renderItem = useCallback(
    ({ item }: { item: QueueRowItem }) => {
      if (item.kind === 'header') {
        return (
          <View style={[styles.sectionHeader, compact && styles.sectionHeaderCompact]}>
            <Text style={[styles.sectionLabel, item.accent && { color: colors.accent }]}>
              {item.title}
            </Text>
            {item.count !== undefined && (
              <Text style={styles.sectionCount}>{item.count}</Text>
            )}
          </View>
        );
      }
      if (item.kind === 'past') {
        return (
          <View style={[styles.rowWrap, styles.pastRow]}>
            <PressableScale
              onPress={() => onSelectTrack(item.queueIndex, item.track)}
              scaleTo={0.985}
              haptic="light"
              style={styles.rowMain}
              disabled={drag !== null}
            >
              <CoverArt uri={item.track.artworkUri} size={44} radius={22} />
              <View style={styles.rowText}>
                <Text style={[styles.rowTitle, { color: colors.text2 }]} numberOfLines={1}>
                  {item.track.title}
                </Text>
                <Text style={styles.rowArtist} numberOfLines={1}>
                  {item.track.artist}
                  {item.track.album && item.track.album !== 'Сингл' ? ` · ${item.track.album}` : ''}
                </Text>
              </View>
              <Ionicons name="return-up-back-outline" size={16} color={colors.text3} style={{ marginRight: 10 }} />
            </PressableScale>
          </View>
        );
      }
      if (item.kind === 'now') {
        return (
          <View style={styles.nowListItem}>
            <Glass radius={999} style={styles.nowCard}>
              <View style={styles.nowRow}>
                <CoverArt uri={item.track.artworkUri} size={46} radius={23} />
                <View style={styles.rowText}>
                  <Text style={styles.nowTitle} numberOfLines={1}>
                    {item.track.title}
                  </Text>
                  <Text style={styles.nowArtist} numberOfLines={1}>
                    {item.track.artist}
                    {item.track.album && item.track.album !== 'Сингл' ? ` · ${item.track.album}` : ''}
                  </Text>
                </View>
                <View style={styles.nowBadge}>
                  <Ionicons name={isPlaying ? 'musical-notes' : 'pause'} size={15} color={colors.accent} />
                </View>
              </View>
            </Glass>
          </View>
        );
      }
      return (
        <QueueHandleRow
          track={item.track}
          queueIndex={item.queueIndex}
          upIdx={item.upIdx}
          isUpNext={item.isUpNext}
          compact={compact}
          canDrag={canDrag}
          hidden={drag?.id === item.track.id}
          hasActiveDrag={drag !== null}
          onSelectTrack={onSelectTrack}
          onEnqueueNext={onEnqueueNext}
          onDragStart={onDragStart}
          onDragMove={onDragMove}
          onDragEnd={onDragEnd}
          onGestureActiveChange={onGestureActiveChange}
        />
      );
    },
    [compact, canDrag, drag, isPlaying, onSelectTrack, onEnqueueNext, onDragStart, onDragMove, onDragEnd, onGestureActiveChange]
  );

  const hasFilterActive =
    Boolean(activeFilterLabel) ||
    sortMode !== 'default' ||
    Boolean(filterArtist) ||
    Boolean(filterAlbum) ||
    onlyWithLyrics ||
    onlyWithArtwork;
  const hasCustomQueue = upNextCount > 0 || customReordered;

  const artSize = compact ? 38 : 44;
  const overlayRowH = compact ? 50 : 60;

  return (
    <View style={styles.container}>
      {!compact && (
        <View style={styles.toolbarWrap}>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.toolbarRow}>
            {onUpdateFilter && (
              <PressableScale
                onPress={() => {
                  Haptics.selectionAsync();
                  setShowFilterModal(true);
                }}
                scaleTo={0.95}
              >
                <Glass radius={999} style={[styles.toolBtn, hasFilterActive && styles.toolBtnActive]}>
                  <View style={styles.toolBtnInner}>
                    <Ionicons
                      name="options-outline"
                      size={15}
                      color={hasFilterActive ? colors.accent : colors.text}
                    />
                    <Text style={[styles.toolBtnText, hasFilterActive && { color: colors.accent }]}>
                      Фильтры
                    </Text>
                  </View>
                </Glass>
              </PressableScale>
            )}

            {hasFilterActive && onClearFilter && (
              <PressableScale
                onPress={() => {
                  Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
                  LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut);
                  onClearFilter();
                }}
                scaleTo={0.95}
              >
                <Glass radius={999} style={styles.toolBtn}>
                  <View style={styles.toolBtnInner}>
                    <Ionicons name="close-circle-outline" size={15} color={colors.text2} />
                    <Text style={styles.toolBtnText}>Сбросить фильтр</Text>
                  </View>
                </Glass>
              </PressableScale>
            )}

            {onResetQueue && (
              <PressableScale
                onPress={() => {
                  Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
                  LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut);
                  onResetQueue();
                }}
                scaleTo={0.95}
              >
                <Glass radius={999} style={[styles.toolBtn, !hasCustomQueue && { opacity: 0.65 }]}>
                  <View style={styles.toolBtnInner}>
                    <Ionicons name="refresh-outline" size={15} color={hasCustomQueue ? colors.text : colors.text2} />
                    <Text style={[styles.toolBtnText, !hasCustomQueue && { color: colors.text2 }]}>
                      Сбросить очередь
                    </Text>
                  </View>
                </Glass>
              </PressableScale>
            )}
          </ScrollView>
        </View>
      )}

      {activeFilterLabel && (
        <View style={[styles.filterBannerWrap, compact && styles.filterBannerCompact]}>
          <Glass radius={999} style={styles.filterBanner}>
            <View style={styles.filterBannerInner}>
              <Ionicons name="funnel" size={12} color={colors.accent} />
              <Text style={styles.filterBannerText} numberOfLines={1}>
                {activeFilterLabel}
              </Text>
              {onClearFilter && (
                <PressableScale onPress={onClearFilter} hitSlop={8}>
                  <Ionicons name="close-circle" size={16} color={colors.text2} />
                </PressableScale>
              )}
            </View>
          </Glass>
        </View>
      )}

      <View style={styles.listWrap}>
        <FlatList
          ref={listRef}
          data={items}
          keyExtractor={keyExtractor}
          getItemLayout={getItemLayout}
          extraData={drag}
          scrollEnabled={!drag}
          showsVerticalScrollIndicator={false}
          windowSize={7}
          initialNumToRender={12}
          maxToRenderPerBatch={10}
          onScroll={(e) => {
            scrollY.current = e.nativeEvent.contentOffset.y;
            if (dragInfo.current.active) updateHover();
          }}
          scrollEventThrottle={16}
          onLayout={(e) => {
            dragInfo.current.listH = e.nativeEvent.layout.height;
          }}
          contentContainerStyle={{
            paddingHorizontal: compact ? 8 : 16,
            paddingBottom: padBottom,
            paddingTop: listTop,
          }}
          ListEmptyComponent={
            <View style={[styles.empty, compact && styles.emptyCompact]}>
              <Ionicons name="list-outline" size={compact ? 26 : 36} color={colors.text3} />
              <Text style={styles.emptyText}>
                {repeat === 'one' ? 'Включён повтор текущего трека' : 'Дальше треков нет'}
              </Text>
              <Text style={styles.emptySub}>Потяните ручку справа влево у любого трека, чтобы поставить его следующим</Text>
            </View>
          }
          renderItem={renderItem}
        />

        {drag && dragEntry && (
          <Animated.View
            pointerEvents="none"
            style={[
              styles.overlayRow,
              {
                left: compact ? 8 : 16,
                right: compact ? 8 : 16,
                height: overlayRowH,
                borderRadius: overlayRowH / 2,
                transform: [{ translateY: overlayY }, { scale: overlayScale }],
              },
            ]}
          >
            <Glass radius={overlayRowH / 2} intensity={58} style={styles.overlayGlass}>
              <View style={styles.rowMain}>
                <CoverArt uri={dragEntry.track.artworkUri} size={artSize} radius={artSize / 2} />
                <View style={styles.rowText}>
                  <Text style={[styles.rowTitle, compact && styles.rowTitleCompact]} numberOfLines={1}>
                    {dragEntry.track.title}
                  </Text>
                  <Text style={[styles.rowArtist, compact && styles.rowArtistCompact]} numberOfLines={1}>
                    {dragEntry.track.artist}
                    {!compact && dragEntry.track.album && dragEntry.track.album !== 'Сингл' ? ` · ${dragEntry.track.album}` : ''}
                  </Text>
                </View>
              </View>
              <View style={[styles.handle, compact && styles.handleCompact]}>
                <Ionicons name="reorder-three" size={compact ? 22 : 26} color={colors.text} />
              </View>
            </Glass>
          </Animated.View>
        )}
      </View>

      {/* Модальное меню комбинируемых фильтров Очереди */}
      {!compact && onUpdateFilter && (
        <Modal
          visible={showFilterModal}
          transparent
          animationType="fade"
          onRequestClose={() => setShowFilterModal(false)}
        >
          <View style={styles.filterModalBackdrop}>
            <Pressable style={StyleSheet.absoluteFill} onPress={() => setShowFilterModal(false)} />
            <View style={styles.filterModalCardWrap}>
              <Glass radius={26} intensity={82} style={styles.filterModalCard}>
                <View style={styles.filterModalHeader}>
                  <Text style={styles.filterModalTitle}>Фильтры очереди</Text>
                  <PressableScale onPress={() => setShowFilterModal(false)} hitSlop={8}>
                    <Ionicons name="close" size={22} color={colors.text2} />
                  </PressableScale>
                </View>

                <ScrollView
                  showsVerticalScrollIndicator={false}
                  contentContainerStyle={styles.filterModalBody}
                >
                  <Text style={styles.filterSectionTitle}>Сортировка</Text>
                  {(['default', 'recent', 'title', 'artist', 'album'] as const).map((opt) => {
                    const active = sortMode === opt;
                    return (
                      <PressableScale
                        key={opt}
                        onPress={() => {
                          Haptics.selectionAsync();
                          onUpdateFilter({ sort: opt });
                        }}
                        scaleTo={0.97}
                      >
                        <View style={[styles.filterOption, active && styles.filterOptionActive]}>
                          <Ionicons
                            name={QUEUE_SORT_LABELS[opt].icon}
                            size={17}
                            color={active ? colors.onAccent : colors.text}
                          />
                          <Text style={[styles.filterOptionText, active && styles.filterOptionTextActive]}>
                            {QUEUE_SORT_LABELS[opt].label}
                          </Text>
                          {active && (
                            <Ionicons name="checkmark" size={16} color={colors.onAccent} style={{ marginLeft: 'auto' }} />
                          )}
                        </View>
                      </PressableScale>
                    );
                  })}

                  <View style={styles.filterDivider} />

                  <Text style={styles.filterSectionTitle}>Фильтры (можно совмещать)</Text>
                  <PressableScale
                    onPress={() => {
                      Haptics.selectionAsync();
                      onUpdateFilter({ onlyWithLyrics: !onlyWithLyrics });
                    }}
                    scaleTo={0.97}
                  >
                    <View style={[styles.filterOption, onlyWithLyrics && styles.filterOptionActive]}>
                      <Ionicons
                        name="musical-note-outline"
                        size={17}
                        color={onlyWithLyrics ? colors.onAccent : colors.text}
                      />
                      <Text style={[styles.filterOptionText, onlyWithLyrics && styles.filterOptionTextActive]}>
                        С текстом песни
                      </Text>
                      {onlyWithLyrics && (
                        <Ionicons name="checkmark" size={16} color={colors.onAccent} style={{ marginLeft: 'auto' }} />
                      )}
                    </View>
                  </PressableScale>

                  <PressableScale
                    onPress={() => {
                      Haptics.selectionAsync();
                      onUpdateFilter({ onlyWithArtwork: !onlyWithArtwork });
                    }}
                    scaleTo={0.97}
                  >
                    <View style={[styles.filterOption, onlyWithArtwork && styles.filterOptionActive]}>
                      <Ionicons
                        name="image-outline"
                        size={17}
                        color={onlyWithArtwork ? colors.onAccent : colors.text}
                      />
                      <Text style={[styles.filterOptionText, onlyWithArtwork && styles.filterOptionTextActive]}>
                        С обложкой
                      </Text>
                      {onlyWithArtwork && (
                        <Ionicons name="checkmark" size={16} color={colors.onAccent} style={{ marginLeft: 'auto' }} />
                      )}
                    </View>
                  </PressableScale>

                  {albumsList.length > 0 && (
                    <>
                      <View style={styles.filterDivider} />
                      <Text style={styles.filterSectionTitle}>По альбому</Text>
                      <ScrollView
                        horizontal
                        showsHorizontalScrollIndicator={false}
                        contentContainerStyle={styles.chipRow}
                      >
                        {albumsList.map((alb) => {
                          const active = filterAlbum?.toLowerCase() === alb.toLowerCase();
                          return (
                            <PressableScale
                              key={alb}
                              onPress={() => {
                                Haptics.selectionAsync();
                                onUpdateFilter({ album: active ? null : alb });
                              }}
                              scaleTo={0.95}
                            >
                              <View style={[styles.selectChip, active && styles.selectChipActive]}>
                                <Ionicons
                                  name="disc-outline"
                                  size={13}
                                  color={active ? colors.onAccent : colors.text2}
                                />
                                <Text
                                  style={[styles.selectChipText, active && styles.selectChipTextActive]}
                                  numberOfLines={1}
                                >
                                  {alb}
                                </Text>
                              </View>
                            </PressableScale>
                          );
                        })}
                      </ScrollView>
                    </>
                  )}

                  {artistsList.length > 0 && (
                    <>
                      <View style={styles.filterDivider} />
                      <Text style={styles.filterSectionTitle}>По артисту</Text>
                      <ScrollView
                        horizontal
                        showsHorizontalScrollIndicator={false}
                        contentContainerStyle={styles.chipRow}
                      >
                        {artistsList.map((art) => {
                          const active =
                            Boolean(filterArtist) &&
                            canonicalArtistKey(filterArtist!) === canonicalArtistKey(art);
                          return (
                            <PressableScale
                              key={art}
                              onPress={() => {
                                Haptics.selectionAsync();
                                onUpdateFilter({ artist: active ? null : art });
                              }}
                              scaleTo={0.95}
                            >
                              <View style={[styles.selectChip, active && styles.selectChipActive]}>
                                <Ionicons
                                  name="person-outline"
                                  size={13}
                                  color={active ? colors.onAccent : colors.text2}
                                />
                                <Text
                                  style={[styles.selectChipText, active && styles.selectChipTextActive]}
                                  numberOfLines={1}
                                >
                                  {art}
                                </Text>
                              </View>
                            </PressableScale>
                          );
                        })}
                      </ScrollView>
                    </>
                  )}
                </ScrollView>

                <View style={styles.filterModalFooter}>
                  {hasFilterActive && onClearFilter && (
                    <PressableScale
                      onPress={() => {
                        Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
                        onClearFilter();
                      }}
                      scaleTo={0.96}
                      style={{ flex: 1 }}
                    >
                      <View style={styles.footerResetBtn}>
                        <Text style={styles.footerResetText}>Сбросить</Text>
                      </View>
                    </PressableScale>
                  )}
                  <PressableScale
                    onPress={() => setShowFilterModal(false)}
                    scaleTo={0.96}
                    style={{ flex: 1 }}
                  >
                    <View style={styles.footerDoneBtn}>
                      <Text style={styles.footerDoneText}>Готово</Text>
                    </View>
                  </PressableScale>
                </View>
              </Glass>
            </View>
          </View>
        </Modal>
      )}
    </View>
  );
});

const styles = StyleSheet.create({
  container: { flex: 1 },
  listWrap: { flex: 1, position: 'relative' },
  filterBannerWrap: { paddingHorizontal: 16, paddingBottom: 8 },
  filterBannerCompact: { paddingHorizontal: 10, paddingBottom: 6 },
  filterBanner: { alignSelf: 'flex-start' },
  filterBannerInner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  filterBannerText: { ...type.caption, color: colors.text, fontWeight: '600', maxWidth: 210 },
  nowWrap: { paddingHorizontal: 16, marginBottom: 8 },
  nowCard: { marginTop: 6 },
  nowRow: { flexDirection: 'row', alignItems: 'center', paddingVertical: 8, paddingHorizontal: 10, gap: 12 },
  nowTitle: { ...type.headline, fontSize: 15.5, fontWeight: '700', color: colors.text },
  nowArtist: { ...type.caption, fontSize: 13, color: colors.text2, marginTop: 2 },
  nowBadge: {
    width: 32,
    height: 32,
    borderRadius: 16,
    backgroundColor: 'rgba(255,255,255,0.09)',
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: 2,
  },
  sectionHeader: {
    height: HEADER_H_FULL,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 4,
  },
  sectionHeaderCompact: { height: HEADER_H_COMPACT },
  sectionLabel: { ...type.caption, fontSize: 12, fontWeight: '700', color: colors.text3, textTransform: 'uppercase', letterSpacing: 0.6 },
  sectionCount: { ...type.mono, fontSize: 11, color: colors.text3 },
  rowWrap: { position: 'relative', overflow: 'hidden', borderRadius: 999, marginBottom: 2, height: 60, justifyContent: 'center' },
  rowWrapCompact: { height: 50, marginBottom: 1 },
  rowHidden: { opacity: 0 },
  overlayRow: {
    position: 'absolute',
    top: 0,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 10 },
    shadowOpacity: 0.48,
    shadowRadius: 18,
    elevation: 16,
    zIndex: 50,
  },
  overlayGlass: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    paddingLeft: 6,
  },
  swipeHintPill: {
    position: 'absolute',
    right: 12,
    backgroundColor: colors.accent,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 999,
  },
  swipeHintText: { ...type.caption, fontSize: 12, fontWeight: '800', color: colors.onAccent },
  rowInner: { flexDirection: 'row', alignItems: 'center', flex: 1 },
  rowMain: { flex: 1, flexDirection: 'row', alignItems: 'center', paddingVertical: 6, paddingLeft: 4, gap: 12 },
  rowText: { flex: 1 },
  rowTitle: { ...type.body, fontSize: 15, fontWeight: '600', color: colors.text },
  rowTitleCompact: { fontSize: 13.5 },
  rowArtist: { ...type.caption, fontSize: 13, color: colors.text2, marginTop: 2 },
  rowArtistCompact: { fontSize: 11.5, marginTop: 1 },
  upNextDot: { width: 7, height: 7, borderRadius: 3.5, backgroundColor: colors.accent, marginRight: 2 },
  handle: {
    width: 48,
    height: 48,
    alignItems: 'center',
    justifyContent: 'center',
  },
  handleCompact: { width: 40, height: 40 },
  handleDropletBg: {
    position: 'absolute',
    width: 34,
    height: 34,
    borderRadius: 17,
    backgroundColor: colors.accent,
  },
  handleIconWrap: { width: 32, height: 32, alignItems: 'center', justifyContent: 'center' },
  iconAbs: { position: 'absolute', alignItems: 'center', justifyContent: 'center' },
  empty: { alignItems: 'center', justifyContent: 'center', paddingVertical: 48, paddingHorizontal: 24, gap: 8 },
  emptyCompact: { paddingVertical: 28, paddingHorizontal: 14 },
  emptyText: { ...type.headline, fontSize: 15, color: colors.text2, textAlign: 'center' },
  emptySub: { ...type.caption, color: colors.text3, textAlign: 'center', lineHeight: 17 },
  toolbarWrap: { paddingBottom: 8 },
  toolbarRow: { paddingHorizontal: 16, gap: 8, alignItems: 'center' },
  toolBtn: { height: 34 },
  toolBtnActive: { borderWidth: 1, borderColor: 'rgba(255,255,255,0.28)' },
  toolBtnInner: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 13, height: 34 },
  toolBtnText: { ...type.caption, fontSize: 12.5, fontWeight: '700', color: colors.text },
  pastRow: { opacity: 0.64 },
  nowListItem: { height: NOW_H_FULL, justifyContent: 'center' },
  filterModalBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.58)',
    justifyContent: 'center',
    paddingHorizontal: 18,
    paddingVertical: 32,
  },
  filterModalCardWrap: { maxHeight: '82%', width: '100%', maxWidth: 400, alignSelf: 'center' },
  filterModalCard: { overflow: 'hidden' },
  filterModalHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 18,
    paddingTop: 16,
    paddingBottom: 10,
  },
  filterModalTitle: { ...type.headline, fontSize: 17, fontWeight: '700', color: colors.text },
  filterModalBody: { paddingHorizontal: 14, paddingBottom: 12, gap: 4 },
  filterSectionTitle: {
    ...type.caption,
    fontSize: 11,
    fontWeight: '700',
    color: colors.text3,
    textTransform: 'uppercase',
    letterSpacing: 0.6,
    paddingHorizontal: 6,
    paddingTop: 4,
    paddingBottom: 4,
  },
  filterOption: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 14,
  },
  filterOptionActive: { backgroundColor: colors.accent },
  filterOptionText: { ...type.body, fontSize: 14.5, fontWeight: '600', color: colors.text },
  filterOptionTextActive: { color: colors.onAccent, fontWeight: '700' },
  filterDivider: { height: 1, backgroundColor: 'rgba(255,255,255,0.09)', marginVertical: 8 },
  chipRow: { gap: 8, paddingVertical: 4, paddingHorizontal: 2 },
  selectChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 999,
    backgroundColor: 'rgba(255,255,255,0.09)',
    maxWidth: 190,
  },
  selectChipActive: { backgroundColor: colors.accent },
  selectChipText: { ...type.caption, fontSize: 13, fontWeight: '600', color: colors.text },
  selectChipTextActive: { color: colors.onAccent, fontWeight: '700' },
  filterModalFooter: {
    flexDirection: 'row',
    gap: 10,
    paddingHorizontal: 14,
    paddingVertical: 12,
    borderTopWidth: 1,
    borderTopColor: 'rgba(255,255,255,0.08)',
  },
  footerResetBtn: {
    height: 40,
    borderRadius: 14,
    backgroundColor: 'rgba(255,255,255,0.09)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  footerResetText: { ...type.caption, fontSize: 13.5, fontWeight: '700', color: colors.text2 },
  footerDoneBtn: {
    height: 40,
    borderRadius: 14,
    backgroundColor: colors.accent,
    alignItems: 'center',
    justifyContent: 'center',
  },
  footerDoneText: { ...type.caption, fontSize: 13.5, fontWeight: '700', color: colors.onAccent },
});
