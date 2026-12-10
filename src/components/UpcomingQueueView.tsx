import React, { useMemo, useRef } from 'react';
import {
  Animated,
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
  onClearFilter?: () => void;
  onGestureActiveChange?: (active: boolean) => void;
  bottomPad?: number;
  /** Компактный режим для обратной стороны 3D-обложки на основном плеере */
  compact?: boolean;
}

type QueueRowItem =
  | { kind: 'header'; key: string; title: string; count?: number; accent?: boolean }
  | { kind: 'track'; key: string; track: TrackFile; queueIndex: number; isUpNext: boolean };

const SWIPE_THRESHOLD = 58;

const SwipeQueueRow: React.FC<{
  track: TrackFile;
  queueIndex: number;
  isUpNext: boolean;
  compact: boolean;
  onPress: () => void;
  onEnqueueNext: (track: TrackFile) => void;
  onGestureActiveChange?: (active: boolean) => void;
}> = React.memo(({ track, isUpNext, compact, onPress, onEnqueueNext, onGestureActiveChange }) => {
  const tx = useRef(new Animated.Value(0)).current;
  const armed = useRef(false);
  const cbRef = useRef({ onEnqueueNext, onGestureActiveChange });
  cbRef.current = { onEnqueueNext, onGestureActiveChange };

  const pan = useRef(
    PanResponder.create({
      onMoveShouldSetPanResponder: (_, g) => g.dx < -10 && Math.abs(g.dx) > Math.abs(g.dy) * 1.4,
      onPanResponderTerminationRequest: () => false,
      onPanResponderGrant: () => {
        armed.current = false;
        cbRef.current.onGestureActiveChange?.(true);
      },
      onPanResponderMove: (_, g) => {
        const dx = Math.max(-96, Math.min(0, g.dx));
        tx.setValue(dx);
        const passed = dx <= -SWIPE_THRESHOLD;
        if (passed && !armed.current) {
          armed.current = true;
          Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
        } else if (!passed && armed.current) {
          armed.current = false;
        }
      },
      onPanResponderRelease: (_, g) => {
        cbRef.current.onGestureActiveChange?.(false);
        const triggered = g.dx <= -SWIPE_THRESHOLD;
        Animated.spring(tx, {
          toValue: 0,
          useNativeDriver: true,
          damping: 20,
          stiffness: 260,
        }).start();
        if (triggered) {
          Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
          cbRef.current.onEnqueueNext(track);
        }
      },
      onPanResponderTerminate: () => {
        cbRef.current.onGestureActiveChange?.(false);
        Animated.spring(tx, { toValue: 0, useNativeDriver: true, damping: 20, stiffness: 260 }).start();
      },
    })
  ).current;

  const badgeOpacity = tx.interpolate({
    inputRange: [-SWIPE_THRESHOLD, -18, 0],
    outputRange: [1, 0.35, 0],
    extrapolate: 'clamp',
  });

  const artSize = compact ? 38 : 46;

  return (
    <View style={[styles.rowWrap, compact && styles.rowWrapCompact]}>
      <Animated.View style={[styles.swipeHint, { opacity: badgeOpacity }]} pointerEvents="none">
        <Ionicons name="return-down-forward" size={16} color={colors.accent} />
        <Text style={styles.swipeHintText}>Следующим</Text>
      </Animated.View>
      <Animated.View style={{ transform: [{ translateX: tx }] }} {...pan.panHandlers}>
        <PressableScale onPress={onPress} scaleTo={0.985} haptic="selection">
          <View style={[styles.row, compact && styles.rowCompact]}>
            <CoverArt uri={track.artworkUri} size={artSize} radius={compact ? 8 : 10} />
            <View style={styles.rowText}>
              <Text style={[styles.rowTitle, compact && styles.rowTitleCompact]} numberOfLines={1}>
                {track.title}
              </Text>
              <Text style={[styles.rowArtist, compact && styles.rowArtistCompact]} numberOfLines={1}>
                {track.artist}
              </Text>
            </View>
            {isUpNext && (
              <View style={styles.upNextDot} />
            )}
          </View>
        </PressableScale>
      </Animated.View>
    </View>
  );
});

export const UpcomingQueueView: React.FC<Props> = ({
  queue,
  currentIndex,
  isPlaying,
  shuffle,
  repeat,
  upNextCount,
  activeFilterLabel,
  onSelectTrack,
  onEnqueueNext,
  onClearFilter,
  onGestureActiveChange,
  bottomPad = 24,
  compact = false,
}) => {
  const currentTrack = currentIndex >= 0 ? queue[currentIndex] : undefined;

  const items = useMemo<QueueRowItem[]>(() => {
    const out: QueueRowItem[] = [];
    const n = queue.length;
    if (n === 0 || currentIndex < 0) return out;

    const afterCur = queue.slice(currentIndex + 1).map((track, i) => ({
      track,
      queueIndex: currentIndex + 1 + i,
    }));

    // Если включён Repeat All, добавляем треки из начала списка, которые пойдут по кругу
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

  return (
    <View style={[styles.container, compact && styles.containerCompact]}>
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
          <Glass radius={18} style={styles.nowCard}>
            <View style={styles.nowRow}>
              <CoverArt uri={currentTrack.artworkUri} size={50} radius={11} />
              <View style={styles.rowText}>
                <Text style={styles.nowTitle} numberOfLines={1}>
                  {currentTrack.title}
                </Text>
                <Text style={styles.nowArtist} numberOfLines={1}>
                  {currentTrack.artist}
                </Text>
              </View>
              <View style={styles.nowBadge}>
                <Ionicons name={isPlaying ? 'musical-notes' : 'pause'} size={14} color={colors.accent} />
              </View>
            </View>
          </Glass>
        </View>
      )}

      <FlatList
        data={items}
        keyExtractor={(it) => it.key}
        showsVerticalScrollIndicator={false}
        contentContainerStyle={{
          paddingHorizontal: compact ? 10 : 16,
          paddingBottom: compact ? 12 : bottomPad,
          paddingTop: compact ? 2 : 4,
        }}
        ListEmptyComponent={
          <View style={[styles.empty, compact && styles.emptyCompact]}>
            <Ionicons name="list-outline" size={compact ? 26 : 36} color={colors.text3} />
            <Text style={styles.emptyText}>
              {repeat === 'one' ? 'Включён повтор текущего трека' : 'Дальше треков нет'}
            </Text>
            <Text style={styles.emptySub}>Свайпните трек влево во вкладке «Треки», чтобы поставить его следующим</Text>
          </View>
        }
        renderItem={({ item }) => {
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
            <SwipeQueueRow
              track={item.track}
              queueIndex={item.queueIndex}
              isUpNext={item.isUpNext}
              compact={compact}
              onPress={() => onSelectTrack(item.queueIndex, item.track)}
              onEnqueueNext={onEnqueueNext}
              onGestureActiveChange={onGestureActiveChange}
            />
          );
        }}
      />
    </View>
  );
};

const styles = StyleSheet.create({
  container: { flex: 1 },
  containerCompact: { flex: 1 },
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
  nowRow: { flexDirection: 'row', alignItems: 'center', padding: 10, gap: 12 },
  nowTitle: { ...type.headline, fontSize: 16, color: colors.text },
  nowArtist: { ...type.caption, fontSize: 13, color: colors.text2, marginTop: 2 },
  nowBadge: {
    width: 30,
    height: 30,
    borderRadius: 15,
    backgroundColor: 'rgba(255,255,255,0.08)',
    alignItems: 'center',
    justifyContent: 'center',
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
  rowWrap: { position: 'relative', overflow: 'hidden', borderRadius: 14, marginBottom: 2 },
  rowWrapCompact: { borderRadius: 10, marginBottom: 1 },
  swipeHint: {
    position: 'absolute',
    right: 12,
    top: 0,
    bottom: 0,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  swipeHintText: { ...type.caption, fontSize: 11, fontWeight: '700', color: colors.accent },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 8,
    paddingHorizontal: 6,
    gap: 12,
  },
  rowCompact: { paddingVertical: 6, paddingHorizontal: 4, gap: 10 },
  rowText: { flex: 1 },
  rowTitle: { ...type.body, fontSize: 15, fontWeight: '600', color: colors.text },
  rowTitleCompact: { fontSize: 13.5 },
  rowArtist: { ...type.caption, fontSize: 13, color: colors.text2, marginTop: 2 },
  rowArtistCompact: { fontSize: 11.5, marginTop: 1 },
  upNextDot: { width: 7, height: 7, borderRadius: 3.5, backgroundColor: colors.accent, marginRight: 6 },
  empty: { alignItems: 'center', justifyContent: 'center', paddingVertical: 48, paddingHorizontal: 24, gap: 8 },
  emptyCompact: { paddingVertical: 28, paddingHorizontal: 14 },
  emptyText: { ...type.headline, fontSize: 15, color: colors.text2, textAlign: 'center' },
  emptySub: { ...type.caption, color: colors.text3, textAlign: 'center', lineHeight: 17 },
});
