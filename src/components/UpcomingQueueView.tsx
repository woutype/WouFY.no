import React, { useCallback, useMemo, useRef, useState } from 'react';
import {
  Animated,
  Easing,
  FlatList,
  PanResponder,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import { RepeatMode, TrackFile } from '../types';
import { colors, type } from '../theme';
import { CoverArt, Glass, PressableScale } from './ui';

interface Props {
  queue: TrackFile[];
  currentIndex: number;
  isPlaying: boolean;
  shuffle: boolean;
  repeat: RepeatMode;
  upNextCount: number;
  activeFilterLabel: string | null;
  onSelectTrack: (queueIndex: number, track: TrackFile) => void;
  onEnqueueNext: (track: TrackFile) => void;
  onMove?: (from: number, to: number) => void;
  onClearFilter?: () => void;
  onGestureActiveChange?: (active: boolean) => void;
  bottomPad?: number;
  /** Компактный режим для обратной стороны 3D-обложки на основном плеере */
  compact?: boolean;
}

type QueueRowItem =
  | { kind: 'header'; key: string; title: string; count?: number; accent?: boolean }
  | { kind: 'track'; key: string; track: TrackFile; queueIndex: number; isUpNext: boolean };

const SWIPE_THRESHOLD = 46;
const ROW_STEP = 60;

const QueueHandleRow: React.FC<{
  track: TrackFile;
  queueIndex: number;
  totalLen: number;
  minMoveIndex: number;
  isUpNext: boolean;
  compact: boolean;
  onSelectTrack: (queueIndex: number, track: TrackFile) => void;
  onEnqueueNext: (track: TrackFile) => void;
  onMove?: (from: number, to: number) => void;
  onGestureActiveChange?: (active: boolean) => void;
  onDragActiveChange?: (dragging: boolean) => void;
}> = React.memo(
  ({
    track,
    queueIndex,
    totalLen,
    minMoveIndex,
    isUpNext,
    compact,
    onSelectTrack,
    onEnqueueNext,
    onMove,
    onGestureActiveChange,
    onDragActiveChange,
  }) => {
    const swipeX = useRef(new Animated.Value(0)).current;
    const swipeProg = useRef(new Animated.Value(0)).current;
    const dragY = useRef(new Animated.Value(0)).current;
    const modeRef = useRef<'none' | 'swipe' | 'drag'>('none');
    const armed = useRef(false);
    const liveIdx = useRef(queueIndex);
    const stepOriginY = useRef(0);

    const cbRef = useRef({
      track,
      queueIndex,
      totalLen,
      minMoveIndex,
      onSelectTrack,
      onEnqueueNext,
      onMove,
      onGestureActiveChange,
      onDragActiveChange,
    });
    cbRef.current = {
      track,
      queueIndex,
      totalLen,
      minMoveIndex,
      onSelectTrack,
      onEnqueueNext,
      onMove,
      onGestureActiveChange,
      onDragActiveChange,
    };

    const handleRowPress = useCallback(() => {
      cbRef.current.onSelectTrack(cbRef.current.queueIndex, cbRef.current.track);
    }, []);

    const resetSwipe = () => {
      cbRef.current.onGestureActiveChange?.(false);
      cbRef.current.onDragActiveChange?.(false);
      Animated.parallel([
        Animated.spring(swipeX, { toValue: 0, damping: 20, stiffness: 280, mass: 0.7, useNativeDriver: true }),
        Animated.spring(swipeProg, { toValue: 0, damping: 20, stiffness: 280, mass: 0.7, useNativeDriver: true }),
        Animated.spring(dragY, { toValue: 0, damping: 20, stiffness: 280, mass: 0.7, useNativeDriver: true }),
      ]).start();
    };

    // Захват на касании ручки (onStartShouldSetPanResponderCapture) гарантирует,
    // что горизонтальный пейджер SheetPanel НИКОГДА не перехватит свайп строки!
    const handlePan = useRef(
      PanResponder.create({
        onStartShouldSetPanResponder: () => true,
        onStartShouldSetPanResponderCapture: () => true,
        onMoveShouldSetPanResponder: () => true,
        onPanResponderTerminationRequest: () => false,
        onPanResponderGrant: () => {
          modeRef.current = 'none';
          armed.current = false;
          liveIdx.current = cbRef.current.queueIndex;
          stepOriginY.current = 0;
          cbRef.current.onGestureActiveChange?.(true);
        },
        onPanResponderMove: (_, g) => {
          if (modeRef.current === 'none') {
            if (g.dx < -5 && Math.abs(g.dx) > Math.abs(g.dy) * 1.1) {
              modeRef.current = 'swipe';
              Haptics.selectionAsync();
            } else if (cbRef.current.onMove && Math.abs(g.dy) > 6) {
              modeRef.current = 'drag';
              cbRef.current.onDragActiveChange?.(true);
              Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
            } else {
              return;
            }
          }

          if (modeRef.current === 'swipe') {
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
          } else if (modeRef.current === 'drag') {
            const relDy = g.dy - stepOriginY.current;
            dragY.setValue(Math.max(-28, Math.min(28, relDy * 0.45)));
            if (Math.abs(relDy) >= ROW_STEP * 0.65) {
              const dir = relDy > 0 ? 1 : -1;
              const cur = liveIdx.current;
              const next = Math.max(cbRef.current.minMoveIndex, Math.min(cbRef.current.totalLen - 1, cur + dir));
              if (next !== cur) {
                cbRef.current.onMove?.(cur, next);
                liveIdx.current = next;
                stepOriginY.current += dir * ROW_STEP * 0.65;
                dragY.setValue(0);
                Haptics.selectionAsync();
              }
            }
          }
        },
        onPanResponderRelease: (_, g) => {
          const m = modeRef.current;
          modeRef.current = 'none';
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
        onPanResponderTerminate: resetSwipe,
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
      <View style={[styles.rowWrap, compact && styles.rowWrapCompact]}>
        <Animated.View
          pointerEvents="none"
          style={[
            styles.swipeHintPill,
            { opacity: hintOpacity, transform: [{ translateX: hintTranslateX }] },
          ]}
        >
          <Text style={styles.swipeHintText}>Следующим</Text>
        </Animated.View>

        <Animated.View style={[styles.rowInner, { transform: [{ translateX: swipeX }, { translateY: dragY }] }]}>
          <PressableScale onPress={handleRowPress} scaleTo={0.985} haptic="light" style={styles.rowMain}>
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
  currentIndex,
  isPlaying,
  shuffle,
  repeat,
  upNextCount,
  activeFilterLabel,
  onSelectTrack,
  onEnqueueNext,
  onMove,
  onClearFilter,
  onGestureActiveChange,
  bottomPad = 24,
  compact = false,
}) => {
  const [isDragging, setIsDragging] = useState(false);
  const currentTrack = currentIndex >= 0 ? queue[currentIndex] : undefined;

  const items = useMemo<QueueRowItem[]>(() => {
    const out: QueueRowItem[] = [];
    const n = queue.length;
    if (n === 0 || currentIndex < 0) return out;

    const afterCur = queue.slice(currentIndex + 1).map((track, i) => ({
      track,
      queueIndex: currentIndex + 1 + i,
    }));

    const wrapped =
      repeat === 'all' && currentIndex > 0
        ? queue.slice(0, currentIndex).map((track, i) => ({
            track,
            queueIndex: i,
          }))
        : [];

    const allUpcoming = [...afterCur, ...wrapped];
    const clampedUpNext = Math.min(upNextCount, afterCur.length);

    if (clampedUpNext > 0) {
      out.push({ kind: 'header', key: 'hdr-upnext', title: 'Поставлены следующими', count: clampedUpNext, accent: true });
      for (let i = 0; i < clampedUpNext; i++) {
        const entry = allUpcoming[i];
        out.push({
          kind: 'track',
          key: `up-${entry.track.id}-${entry.queueIndex}`,
          track: entry.track,
          queueIndex: entry.queueIndex,
          isUpNext: true,
        });
      }
    }

    const rest = allUpcoming.slice(clampedUpNext);
    if (rest.length > 0) {
      const restTitle =
        repeat === 'one'
          ? 'Повтор текущего · далее'
          : shuffle
          ? 'Далее (вперемешку)'
          : 'Далее по очереди';
      out.push({ kind: 'header', key: 'hdr-rest', title: restTitle, count: rest.length });
      for (const entry of rest) {
        out.push({
          kind: 'track',
          key: `q-${entry.track.id}-${entry.queueIndex}`,
          track: entry.track,
          queueIndex: entry.queueIndex,
          isUpNext: false,
        });
      }
    }

    return out;
  }, [queue, currentIndex, upNextCount, shuffle, repeat]);

  const minMoveIndex = Math.min(queue.length - 1, currentIndex + 1);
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
      return (
        <QueueHandleRow
          track={item.track}
          queueIndex={item.queueIndex}
          totalLen={queue.length}
          minMoveIndex={minMoveIndex}
          isUpNext={item.isUpNext}
          compact={compact}
          onSelectTrack={onSelectTrack}
          onEnqueueNext={onEnqueueNext}
          onMove={onMove}
          onGestureActiveChange={onGestureActiveChange}
          onDragActiveChange={setIsDragging}
        />
      );
    },
    [compact, queue.length, minMoveIndex, onSelectTrack, onEnqueueNext, onMove, onGestureActiveChange]
  );

  return (
    <View style={styles.container}>
      {activeFilterLabel && (
        <View style={[styles.filterBannerWrap, compact && styles.filterBannerCompact]}>
          <Glass radius={999} style={styles.filterBanner}>
            <View style={styles.filterBannerInner}>
              <Ionicons name="funnel" size={12} color={colors.accent} />
              <Text style={styles.filterBannerText} numberOfLines={1}>
                Фильтр: {activeFilterLabel}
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

      {!compact && currentTrack && (
        <View style={styles.nowWrap}>
          <Text style={styles.sectionLabel}>Сейчас играет</Text>
          <Glass radius={999} style={styles.nowCard}>
            <View style={styles.nowRow}>
              <CoverArt uri={currentTrack.artworkUri} size={46} radius={23} />
              <View style={styles.rowText}>
                <Text style={styles.nowTitle} numberOfLines={1}>
                  {currentTrack.title}
                </Text>
                <Text style={styles.nowArtist} numberOfLines={1}>
                  {currentTrack.artist}
                  {currentTrack.album && currentTrack.album !== 'Сингл' ? ` · ${currentTrack.album}` : ''}
                </Text>
              </View>
              <View style={styles.nowBadge}>
                <Ionicons name={isPlaying ? 'musical-notes' : 'pause'} size={15} color={colors.accent} />
              </View>
            </View>
          </Glass>
        </View>
      )}

      <FlatList
        data={items}
        keyExtractor={keyExtractor}
        scrollEnabled={!isDragging}
        showsVerticalScrollIndicator={false}
        windowSize={7}
        initialNumToRender={12}
        maxToRenderPerBatch={10}
        contentContainerStyle={{
          paddingHorizontal: compact ? 8 : 16,
          paddingBottom: compact ? 12 : bottomPad,
          paddingTop: compact ? 2 : 4,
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
    </View>
  );
});

const styles = StyleSheet.create({
  container: { flex: 1 },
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
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginTop: 10,
    marginBottom: 4,
    paddingHorizontal: 4,
  },
  sectionHeaderCompact: { marginTop: 6, marginBottom: 2 },
  sectionLabel: { ...type.caption, fontSize: 12, fontWeight: '700', color: colors.text3, textTransform: 'uppercase', letterSpacing: 0.6 },
  sectionCount: { ...type.mono, fontSize: 11, color: colors.text3 },
  rowWrap: { position: 'relative', overflow: 'hidden', borderRadius: 999, marginBottom: 2, height: 60, justifyContent: 'center' },
  rowWrapCompact: { height: 50, marginBottom: 1 },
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
});
