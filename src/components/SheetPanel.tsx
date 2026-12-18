import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Animated,
  Dimensions,
  LayoutChangeEvent,
  NativeScrollEvent,
  NativeSyntheticEvent,
  PanResponder,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import { colors, type } from '../theme';
import { PressableScale } from './ui';

export type SheetMode = 'tracks' | 'queue' | 'lyrics' | 'stats';

const MODES: readonly SheetMode[] = ['tracks', 'queue', 'lyrics', 'stats'];

const TAB_LABELS: Record<SheetMode, string> = {
  tracks: 'Треки',
  queue: 'Очередь',
  lyrics: 'Текст',
  stats: 'Топ 10',
};

interface Props {
  mode: SheetMode;
  onModeChange: (m: SheetMode) => void;
  /** Animated.Value (0=sheet, 1=player) driving the shared transition */
  progress: Animated.Value;
  onSettle: (target: 0 | 1) => void;
  topInset: number;
  width?: number;
  scrollEnabled?: boolean;
  children: React.ReactNode[];
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

const UNDERLINE_BASE_W = 100;

/** Каркас вторичных экранов: горизонтальный пейджер между Треками, Очередью, Текстом и Топом */
export const SheetPanel: React.FC<Props> = React.memo(({
  mode,
  onModeChange,
  progress,
  onSettle,
  topInset,
  width,
  scrollEnabled = true,
  children,
}) => {
  const screenWidth = width && width > 0 ? width : Dimensions.get('window').width;
  const base = useRef(0);
  const lastVal = useRef(0);
  const [layouts, setLayouts] = useState<{ [k in SheetMode]?: { x: number; width: number } }>({});
  const scrollRef = useRef<ScrollView>(null);
  const modeIndex = (m: SheetMode) => Math.max(0, MODES.indexOf(m));
  const initialOffset = modeIndex(mode) * screenWidth;
  const scrollX = useRef(new Animated.Value(initialOffset)).current;

  // Синхронизация скролла при внешнем изменении mode
  useEffect(() => {
    const targetX = modeIndex(mode) * screenWidth;
    (scrollRef.current as any)?.scrollTo({ x: targetX, animated: true });
  }, [mode, screenWidth]);

  useEffect(() => {
    const id = progress.addListener(({ value }) => {
      lastVal.current = value;
    });
    return () => progress.removeListener(id);
  }, [progress]);

  const onSettleRef = useRef(onSettle);
  onSettleRef.current = onSettle;

  // Свайп ВНИЗ по шапке → закрытие (переход в большой плеер)
  const panGesture = useRef(
    PanResponder.create({
      onMoveShouldSetPanResponder: (_, g) => g.dy > 6 && Math.abs(g.dy) > Math.abs(g.dx) * 1.2,
      onPanResponderTerminationRequest: () => false,
      onPanResponderGrant: () => {
        progress.stopAnimation();
        base.current = lastVal.current;
      },
      onPanResponderMove: (_, g) => {
        if (g.dy > 0) {
          const range = 220;
          const newVal = clamp(base.current + g.dy / range, 0, 1);
          progress.setValue(newVal);
        }
      },
      onPanResponderRelease: (_, g) => {
        const now = lastVal.current;
        const projected = now + g.vy * 0.25;
        const target: 0 | 1 = projected > 0.45 ? 1 : 0;
        if (target === 1) Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
        onSettleRef.current(target);
      },
      onPanResponderTerminate: () => onSettleRef.current(lastVal.current > 0.45 ? 1 : 0),
    })
  ).current;

  const handleTabPress = (targetMode: SheetMode) => {
    if (targetMode === mode) return;
    onModeChange(targetMode);
  };

  const onMomentumScrollEnd = (e: NativeSyntheticEvent<NativeScrollEvent>) => {
    const page = clamp(Math.round(e.nativeEvent.contentOffset.x / screenWidth), 0, MODES.length - 1);
    const newMode = MODES[page];
    if (newMode !== mode) {
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
      onModeChange(newMode);
    }
  };

  const tX = layouts.tracks?.x ?? 0;
  const tW = layouts.tracks?.width ?? 64;
  const qX = layouts.queue?.x ?? 78;
  const qW = layouts.queue?.width ?? 82;
  const lX = layouts.lyrics?.x ?? 174;
  const lW = layouts.lyrics?.width ?? 58;
  const sX = layouts.stats?.x ?? 246;
  const sW = layouts.stats?.width ?? 66;

  // Нативная анимация индикатора (useNativeDriver: true) через translateX + scaleX — 0 нагрузки на JS-поток при свайпах
  const { lineTranslateX, lineScaleX } = useMemo(() => {
    const inputRange = [0, screenWidth, screenWidth * 2, screenWidth * 3];
    return {
      lineTranslateX: scrollX.interpolate({
        inputRange,
        outputRange: [
          tX + tW / 2 - UNDERLINE_BASE_W / 2,
          qX + qW / 2 - UNDERLINE_BASE_W / 2,
          lX + lW / 2 - UNDERLINE_BASE_W / 2,
          sX + sW / 2 - UNDERLINE_BASE_W / 2,
        ],
        extrapolate: 'clamp',
      }),
      lineScaleX: scrollX.interpolate({
        inputRange,
        outputRange: [
          tW / UNDERLINE_BASE_W,
          qW / UNDERLINE_BASE_W,
          lW / UNDERLINE_BASE_W,
          sW / UNDERLINE_BASE_W,
        ],
        extrapolate: 'clamp',
      }),
    };
  }, [scrollX, screenWidth, tX, tW, qX, qW, lX, lW, sX, sW]);

  const handleScroll = useMemo(
    () => Animated.event([{ nativeEvent: { contentOffset: { x: scrollX } } }], { useNativeDriver: true }),
    [scrollX]
  );

  const childrenArray = React.Children.toArray(children);
  const compactTabs = screenWidth < 390;

  return (
    <View style={{ flex: 1, paddingTop: topInset }}>
      <View style={styles.header} {...panGesture.panHandlers}>
        <View style={styles.grabber} />
        <View style={[styles.tabs, { gap: compactTabs ? 10 : 13 }]}>
          {MODES.map((m) => {
            const on = m === mode;
            return (
              <PressableScale
                key={m}
                onPress={() => handleTabPress(m)}
                haptic="selection"
                scaleTo={0.96}
                onLayout={(e: LayoutChangeEvent) => {
                  const { x, width: w } = e.nativeEvent.layout;
                  setLayouts((prev) => ({ ...prev, [m]: { x, width: w } }));
                }}
              >
                <View style={styles.tab}>
                  <Text
                    numberOfLines={1}
                    style={[styles.tabText, { fontSize: compactTabs ? 18 : 20 }, !on && { color: colors.text3 }]}
                  >
                    {TAB_LABELS[m]}
                  </Text>
                </View>
              </PressableScale>
            );
          })}
          <Animated.View
            style={[
              styles.slidingUnderline,
              {
                left: 0,
                width: UNDERLINE_BASE_W,
                transform: [{ translateX: lineTranslateX }, { scaleX: lineScaleX }],
              },
            ]}
          />
        </View>
        <PressableScale onPress={() => onSettle(1)} hitSlop={12}>
          <View style={styles.close}>
            <Ionicons name="chevron-up" size={20} color={colors.text} />
          </View>
        </PressableScale>
      </View>

      <Animated.ScrollView
        ref={scrollRef as any}
        horizontal
        pagingEnabled
        showsHorizontalScrollIndicator={false}
        bounces={false}
        directionalLockEnabled
        scrollEnabled={scrollEnabled}
        scrollEventThrottle={16}
        onScroll={handleScroll}
        onMomentumScrollEnd={onMomentumScrollEnd}
        contentOffset={{ x: initialOffset, y: 0 }}
        style={{ flex: 1 }}
      >
        {childrenArray.map((child, idx) => (
          <View key={idx} style={{ width: screenWidth, flex: 1 }}>
            {child}
          </View>
        ))}
      </Animated.ScrollView>
    </View>
  );
});

const styles = StyleSheet.create({
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 16, paddingTop: 4, paddingBottom: 8 },
  grabber: { position: 'absolute', top: 0, left: '50%', marginLeft: -19, width: 38, height: 5, borderRadius: 3, backgroundColor: 'rgba(255,255,255,0.22)' },
  tabs: { flexDirection: 'row', gap: 13, flex: 1, paddingTop: 10, position: 'relative' },
  tab: { paddingVertical: 6, alignItems: 'center' },
  tabText: { ...type.largeTitle, fontSize: 20, color: colors.text },
  slidingUnderline: {
    position: 'absolute',
    bottom: 2,
    height: 3,
    borderRadius: 2,
    backgroundColor: colors.text,
  },
  close: { width: 38, height: 38, borderRadius: 19, backgroundColor: colors.glassStrong, alignItems: 'center', justifyContent: 'center', marginLeft: 6 },
});
