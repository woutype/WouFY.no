import React, { useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { Animated, PanResponder, Pressable, StyleSheet, View } from 'react-native';
import * as Haptics from 'expo-haptics';
import { TrackFile } from '../types';
import { FullCover } from './ui';
import { WaveOverlay, useWaveLevels } from './WaveformVisualizer';
import { springs } from '../theme';

interface Props {
  queue: TrackFile[];
  index: number;
  size: number;
  isPlaying: boolean;
  showWaveform: boolean;
  onNext: () => void;
  onPrevious: () => void;
  onTapCover?: () => void;
  onDragDownGrant?: () => void;
  onDragDownMove?: (dy: number) => void;
  onDragDownRelease?: (dy: number, vy: number) => void;
}

const GAP = 20;
const COVER_RADIUS = 28;
const mod = (a: number, n: number) => ((a % n) + n) % n;

/**
 * Обложка-карусель с идеальной синхронизацией:
 * - Палец ведёт обложку 1:1 по горизонтали: свайп влево → следующий трек, вправо → предыдущий.
 * - Свайп вниз → плавно открывает очередь.
 * - В покое текущая обложка ВСЕГДА на 100% видима (opacity: 1), а соседние скрыты.
 * - Отсутствие динамических нод Animated внутри render исключает сбои нативного драйвера iOS.
 */
export const ArtworkCarousel: React.FC<Props> = ({
  queue,
  index,
  size,
  isPlaying,
  showWaveform,
  onNext,
  onPrevious,
  onTapCover,
  onDragDownGrant,
  onDragDownMove,
  onDragDownRelease,
}) => {
  const n = queue.length;
  const STEP = size + GAP;
  const bars = useWaveLevels(showWaveform, isPlaying);

  const panX = useRef(new Animated.Value(0)).current;
  const nRef = useRef(n);
  nRef.current = n;
  const sizeRef = useRef(size);
  sizeRef.current = size;
  const cbs = useRef({ onNext, onPrevious, onDragDownGrant, onDragDownMove, onDragDownRelease });
  cbs.current = { onNext, onPrevious, onDragDownGrant, onDragDownMove, onDragDownRelease };
  const dragMode = useRef<'none' | 'horizontal' | 'vertical'>('none');
  const lastDragX = useRef(0);
  const pendingSwipeRef = useRef<{ dir: 1 | -1; releaseX: number } | null>(null);
  const swipeFallbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const currentTrack = n > 0 ? queue[index >= 0 && index < n ? index : 0] : undefined;
  const currentTrackId = currentTrack?.id;
  const prevIndexRef = useRef(index);
  const prevTrackIdRef = useRef(currentTrackId);

  useEffect(() => {
    return () => {
      if (swipeFallbackTimerRef.current) {
        clearTimeout(swipeFallbackTimerRef.current);
        swipeFallbackTimerRef.current = null;
      }
    };
  }, []);

  useLayoutEffect(() => {
    const prev = prevIndexRef.current;
    const prevId = prevTrackIdRef.current;
    prevIndexRef.current = index;
    prevTrackIdRef.current = currentTrackId;

    // Если играющий трек не менялся (например, включили Shuffle или переставили очередь) — не дёргаем обложку
    if (!prevId || prevId === currentTrackId) return;

    const pending = pendingSwipeRef.current;
    pendingSwipeRef.current = null;
    if (swipeFallbackTimerRef.current) {
      clearTimeout(swipeFallbackTimerRef.current);
      swipeFallbackTimerRef.current = null;
    }

    if (nRef.current <= 1) {
      panX.setValue(0);
      return;
    }

    panX.stopAnimation();

    if (pending) {
      // Мгновенный свайп: переносим panX в непрерывную позицию нового центрального слота и доводим пружиной до 0
      const startX =
        pending.dir === 1
          ? Math.min(STEP, Math.max(0, pending.releaseX + STEP))
          : Math.max(-STEP, Math.min(0, pending.releaseX - STEP));
      panX.setValue(startX);
      Animated.spring(panX, {
        toValue: 0,
        useNativeDriver: true,
        damping: 24,
        stiffness: 280,
        mass: 0.85,
      }).start();
      return;
    }

    const isPrev = index !== prev && (prev - index + nRef.current) % nRef.current === 1;
    const isNext = (index - prev + nRef.current) % nRef.current === 1 || index === prev;

    if (isNext) {
      // Кнопка «Следующий трек» (или автопереход / скип в Smart Shuffle): старая обложка уезжает влево, новая заезжает справа
      panX.setValue(STEP);
      Animated.spring(panX, {
        toValue: 0,
        useNativeDriver: true,
        damping: 24,
        stiffness: 280,
        mass: 0.85,
      }).start();
    } else if (isPrev) {
      // Кнопка «Предыдущий трек»: старая обложка уезжает вправо, новая заезжает слева
      panX.setValue(-STEP);
      Animated.spring(panX, {
        toValue: 0,
        useNativeDriver: true,
        damping: 24,
        stiffness: 280,
        mass: 0.85,
      }).start();
    } else {
      // Выбор трека в очереди: мягкий заезд справа
      panX.setValue(STEP * 0.4);
      Animated.spring(panX, {
        toValue: 0,
        useNativeDriver: true,
        damping: 24,
        stiffness: 280,
        mass: 0.85,
      }).start();
    }
  }, [index, currentTrackId, panX, STEP]);

  // Обложка «дышит»: на паузе чуть меньше
  const playScale = useRef(new Animated.Value(isPlaying ? 1 : 0.9)).current;
  useEffect(() => {
    Animated.spring(playScale, { toValue: isPlaying ? 1 : 0.9, useNativeDriver: true, ...springs.sheet }).start();
  }, [isPlaying, playScale]);

  // Стабильные симметричные интерполяции для 3 слотов (непрерывны при мгновенной смене индекса)
  const centerOpacity = useMemo(
    () =>
      panX.interpolate({
        inputRange: [-STEP, -STEP * 0.5, 0, STEP * 0.5, STEP],
        outputRange: [0, 0.5, 1, 0.5, 0],
        extrapolate: 'clamp',
      }),
    [panX, STEP]
  );

  const centerScale = useMemo(
    () =>
      panX.interpolate({
        inputRange: [-STEP, 0, STEP],
        outputRange: [0.88, 1, 0.88],
        extrapolate: 'clamp',
      }),
    [panX, STEP]
  );

  const leftTranslateX = useMemo(
    () =>
      panX.interpolate({
        inputRange: [-STEP, 0, STEP],
        outputRange: [-2 * STEP, -STEP, 0],
      }),
    [panX, STEP]
  );

  const leftOpacity = useMemo(
    () =>
      panX.interpolate({
        inputRange: [0, STEP * 0.5, STEP],
        outputRange: [0, 0.5, 1],
        extrapolate: 'clamp',
      }),
    [panX, STEP]
  );

  const leftScale = useMemo(
    () =>
      panX.interpolate({
        inputRange: [0, STEP],
        outputRange: [0.88, 1],
        extrapolate: 'clamp',
      }),
    [panX, STEP]
  );

  const rightTranslateX = useMemo(
    () =>
      panX.interpolate({
        inputRange: [-STEP, 0, STEP],
        outputRange: [0, STEP, 2 * STEP],
      }),
    [panX, STEP]
  );

  const rightOpacity = useMemo(
    () =>
      panX.interpolate({
        inputRange: [-STEP, -STEP * 0.5, 0],
        outputRange: [1, 0.5, 0],
        extrapolate: 'clamp',
      }),
    [panX, STEP]
  );

  const rightScale = useMemo(
    () =>
      panX.interpolate({
        inputRange: [-STEP, 0],
        outputRange: [1, 0.88],
        extrapolate: 'clamp',
      }),
    [panX, STEP]
  );

  const responder = useRef(
    PanResponder.create({
      onMoveShouldSetPanResponder: (_, g) => {
        const isH = Math.abs(g.dx) > 8 && Math.abs(g.dx) > Math.abs(g.dy) * 1.2;
        const isV = g.dy > 8 && g.dy > Math.abs(g.dx) * 1.2;
        return isH || isV;
      },
      onPanResponderTerminationRequest: () => false,
      onPanResponderGrant: () => {
        dragMode.current = 'none';
        lastDragX.current = 0;
        pendingSwipeRef.current = null;
        if (swipeFallbackTimerRef.current) {
          clearTimeout(swipeFallbackTimerRef.current);
          swipeFallbackTimerRef.current = null;
        }
        panX.stopAnimation();
      },
      onPanResponderMove: (_, g) => {
        if (dragMode.current === 'none') {
          if (Math.abs(g.dx) > Math.abs(g.dy) && Math.abs(g.dx) > 6) {
            dragMode.current = 'horizontal';
          } else if (g.dy > 6 && g.dy > Math.abs(g.dx)) {
            dragMode.current = 'vertical';
            cbs.current.onDragDownGrant?.();
          }
        }
        if (dragMode.current === 'horizontal') {
          const resist = nRef.current <= 1 ? 0.25 : 1;
          const dx = g.dx * resist;
          lastDragX.current = dx;
          panX.setValue(dx);
        } else if (dragMode.current === 'vertical') {
          cbs.current.onDragDownMove?.(g.dy);
        }
      },
      onPanResponderRelease: (_, g) => {
        if (dragMode.current === 'vertical') {
          cbs.current.onDragDownRelease?.(g.dy, g.vy);
        } else if (dragMode.current === 'horizontal') {
          const commit = Math.abs(g.dx) > sizeRef.current * 0.2 || Math.abs(g.vx) > 0.45;
          if (commit && nRef.current > 1) {
            const isNext = Math.abs(g.dx) > 15 ? g.dx < 0 : g.vx < 0;
            Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
            pendingSwipeRef.current = { dir: isNext ? 1 : -1, releaseX: lastDragX.current };
            if (swipeFallbackTimerRef.current) clearTimeout(swipeFallbackTimerRef.current);
            swipeFallbackTimerRef.current = setTimeout(() => {
              swipeFallbackTimerRef.current = null;
              if (pendingSwipeRef.current) {
                pendingSwipeRef.current = null;
                Animated.spring(panX, {
                  toValue: 0,
                  useNativeDriver: true,
                  damping: 22,
                  stiffness: 260,
                  mass: 1,
                }).start();
              }
            }, 100);
            if (isNext) cbs.current.onNext();
            else cbs.current.onPrevious();
          } else {
            Animated.spring(panX, {
              toValue: 0,
              useNativeDriver: true,
              damping: 22,
              stiffness: 260,
              mass: 1,
            }).start();
          }
        }
        dragMode.current = 'none';
      },
      onPanResponderTerminate: (_, g) => {
        if (dragMode.current === 'vertical') {
          cbs.current.onDragDownRelease?.(g.dy, g.vy);
        } else {
          Animated.spring(panX, {
            toValue: 0,
            useNativeDriver: true,
            damping: 22,
            stiffness: 260,
            mass: 1,
          }).start();
        }
        dragMode.current = 'none';
      },
    })
  ).current;

  if (n === 0) return <View style={{ width: size, height: size }} />;

  const prevTrack = n > 1 ? queue[mod(index - 1, n)] : undefined;
  const nextTrack = n > 1 ? queue[mod(index + 1, n)] : undefined;

  return (
    <Animated.View style={{ width: size, height: size, transform: [{ scale: playScale }] }} {...responder.panHandlers}>
      {/* Предыдущая обложка (слева) */}
      {prevTrack && (
        <Animated.View
          pointerEvents="none"
          style={[
            styles.item,
            {
              width: size,
              height: size,
              opacity: leftOpacity,
              transform: [{ translateX: leftTranslateX }, { scale: leftScale }],
            },
          ]}
        >
          <FullCover track={prevTrack} size={size} radius={COVER_RADIUS} />
        </Animated.View>
      )}

      {/* Следующая обложка (справа) */}
      {nextTrack && (
        <Animated.View
          pointerEvents="none"
          style={[
            styles.item,
            {
              width: size,
              height: size,
              opacity: rightOpacity,
              transform: [{ translateX: rightTranslateX }, { scale: rightScale }],
            },
          ]}
        >
          <FullCover track={nextTrack} size={size} radius={COVER_RADIUS} />
        </Animated.View>
      )}

      {/* Центральная активная обложка */}
      <Animated.View
        style={[
          styles.item,
          {
            width: size,
            height: size,
            opacity: centerOpacity,
            transform: [{ translateX: panX }, { scale: centerScale }],
          },
        ]}
      >
        <Pressable onPress={onTapCover} disabled={!onTapCover} style={{ width: size, height: size }}>
          <FullCover track={currentTrack} size={size} radius={COVER_RADIUS} />
          {showWaveform && <WaveOverlay bars={bars} size={size} radius={COVER_RADIUS} />}
        </Pressable>
      </Animated.View>
    </Animated.View>
  );
};

const styles = StyleSheet.create({
  item: {
    position: 'absolute',
    left: 0,
    top: 0,
    borderRadius: COVER_RADIUS,
    backgroundColor: '#161618',
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 18 },
    shadowOpacity: 0.4,
    shadowRadius: 26,
  },
});
