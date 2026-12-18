import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Animated,
  Image,
  LayoutChangeEvent,
  PanResponder,
  Platform,
  Pressable,
  StyleProp,
  StyleSheet,
  View,
  ViewStyle,
  useWindowDimensions,
} from 'react-native';
import { BlurView } from 'expo-blur';
import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import { colors, radius, springs } from '../theme';
import { TrackFile } from '../types';
import { useFullArtwork } from '../hooks/useFullArtwork';

/* ───────── Liquid Glass ───────── */

interface GlassProps {
  style?: StyleProp<ViewStyle>;
  radius?: number;
  intensity?: number;
  children?: React.ReactNode;
}

/** Матовое стекло: лёгкое размытие + почти невидимая заливка + идеально плавная обводка без черных засечек на iOS */
export const Glass: React.FC<GlassProps> = React.memo(({ style, radius: r = radius.lg, intensity = 36, children }) => (
  <View style={[{ borderRadius: r, overflow: 'hidden' }, style]}>
    {Platform.OS === 'ios' ? (
      <>
        <BlurView intensity={intensity} tint="dark" style={StyleSheet.absoluteFill} />
        <View style={[StyleSheet.absoluteFill, { backgroundColor: colors.glass }]} />
      </>
    ) : (
      <View
        style={[
          StyleSheet.absoluteFill,
          { backgroundColor: intensity >= 55 ? 'rgba(20, 20, 24, 0.92)' : 'rgba(28, 28, 34, 0.78)' },
        ]}
      />
    )}
    {/* Накладная обводка поверх BlurView исключает любые черные засечки CoreAnimation на Retina экранах */}
    <View
      pointerEvents="none"
      style={[
        StyleSheet.absoluteFill,
        {
          borderRadius: r,
          borderWidth: 1,
          borderColor: colors.strokeGlass,
        },
      ]}
    />
    {children}
  </View>
));

/* ───────── Кнопка с мягкой пружиной ───────── */

interface PressableScaleProps {
  onPress?: () => void;
  onLongPress?: () => void;
  haptic?: 'light' | 'medium' | 'selection' | 'none';
  style?: StyleProp<ViewStyle>;
  hitSlop?: number;
  scaleTo?: number;
  disabled?: boolean;
  onLayout?: (e: LayoutChangeEvent) => void;
  children?: React.ReactNode;
}

const OUTER_STYLE_KEYS = new Set<string>([
  'flex',
  'flexGrow',
  'flexShrink',
  'flexBasis',
  'alignSelf',
  'width',
  'minWidth',
  'maxWidth',
  'height',
  'minHeight',
  'maxHeight',
  'margin',
  'marginTop',
  'marginBottom',
  'marginLeft',
  'marginRight',
  'marginHorizontal',
  'marginVertical',
  'position',
  'top',
  'bottom',
  'left',
  'right',
  'zIndex',
]);

export const PressableScale: React.FC<PressableScaleProps> = React.memo(({
  onPress,
  onLongPress,
  haptic = 'light',
  style,
  hitSlop = 8,
  scaleTo = 0.9,
  disabled,
  onLayout,
  children,
}) => {
  const scale = useRef(new Animated.Value(1)).current;
  const to = (v: number) =>
    Animated.spring(scale, { toValue: v, useNativeDriver: true, ...springs.snappy }).start();

  const { outerStyle, innerStyle } = useMemo(() => {
    const flat = (StyleSheet.flatten(style) || {}) as Record<string, any>;
    const outer: Record<string, any> = {};
    const inner: Record<string, any> = {};
    for (const key of Object.keys(flat)) {
      const val = flat[key];
      if (val === undefined) continue;
      if (OUTER_STYLE_KEYS.has(key)) {
        outer[key] = val;
      } else {
        inner[key] = val;
      }
    }
    if (flat.width !== undefined) inner.width = '100%';
    if (flat.height !== undefined) inner.height = '100%';
    if (flat.minHeight !== undefined) inner.minHeight = flat.minHeight;
    return { outerStyle: outer as ViewStyle, innerStyle: inner as ViewStyle };
  }, [style]);

  return (
    <Pressable
      disabled={disabled}
      hitSlop={hitSlop}
      style={outerStyle}
      onLayout={onLayout}
      onPressIn={() => to(scaleTo)}
      onPressOut={() => to(1)}
      onLongPress={onLongPress}
      onPress={() => {
        if (haptic === 'light') Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
        else if (haptic === 'medium') Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
        else if (haptic === 'selection') Haptics.selectionAsync();
        onPress?.();
      }}
    >
      <Animated.View style={[innerStyle, { transform: [{ scale }] }]}>{children}</Animated.View>
    </Pressable>
  );
});

interface IconButtonProps {
  name: React.ComponentProps<typeof Ionicons>['name'];
  onPress?: () => void;
  size?: number;
  box?: number;
  color?: string;
  glass?: boolean;
  active?: boolean;
  haptic?: PressableScaleProps['haptic'];
}

export const IconButton: React.FC<IconButtonProps> = React.memo(({
  name,
  onPress,
  size = 20,
  box = 40,
  color = colors.text,
  glass = false,
  active = false,
  haptic = 'light',
}) => (
  <PressableScale onPress={onPress} haptic={haptic} hitSlop={6}>
    {glass ? (
      <View
        style={[
          styles.glassButton,
          {
            width: box,
            height: box,
            borderRadius: box / 2,
            backgroundColor: active ? colors.glassPressed : colors.glassStrong,
            borderColor: active ? colors.highlight : colors.strokeGlass,
          },
        ]}
      >
        <Ionicons name={name} size={size} color={active ? colors.text : color} />
      </View>
    ) : (
      <View style={{ width: box, height: box, alignItems: 'center', justifyContent: 'center' }}>
        <Ionicons name={name} size={size} color={active ? colors.text : color} />
        {active && <View style={styles.activeDot} />}
      </View>
    )}
  </PressableScale>
));

/* ───────── Обложка ───────── */

interface CoverArtProps {
  uri?: string;
  size: number;
  radius?: number;
  style?: StyleProp<ViewStyle>;
}

export const CoverArt: React.FC<CoverArtProps> = React.memo(({ uri, size, radius: r = 24, style }) => {
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
  }, [uri]);

  return (
    <View style={[{ width: size, height: size, borderRadius: r, overflow: 'hidden', backgroundColor: colors.bgElevated }, style]}>
      {uri && !failed ? (
        <Image
          key={uri}
          source={{ uri }}
          style={{ width: size, height: size }}
          resizeMode="cover"
          fadeDuration={0}
          onError={() => setFailed(true)}
        />
      ) : (
        <View style={[styles.center, { backgroundColor: colors.bgElevated }]}>
          <Ionicons name="musical-notes" size={Math.max(14, size * 0.26)} color={colors.highlight} />
        </View>
      )}
    </View>
  );
});

/** Обложка главного экрана: мгновенно показывает миниатюру, поверх подгружает оригинал без сжатия */
export const FullCover: React.FC<{ track?: TrackFile; size: number; radius?: number }> = React.memo(({ track, size, radius: r = 24 }) => {
  const full = useFullArtwork(track);
  const [fullFailed, setFullFailed] = useState(false);

  useEffect(() => {
    setFullFailed(false);
  }, [full]);

  return (
    <View style={{ width: size, height: size }}>
      <CoverArt uri={track?.artworkUri} size={size} radius={r} />
      {full && full !== track?.artworkUri && !fullFailed ? (
        <Image
          key={full}
          source={{ uri: full }}
          style={{ position: 'absolute', width: size, height: size, borderRadius: r }}
          resizeMode="cover"
          fadeDuration={0}
          onError={() => setFullFailed(true)}
        />
      ) : null}
    </View>
  );
});

/* ───────── Фон из размытой обложки (с кросс-фейдом) ───────── */

export const AmbientBackground: React.FC<{ uri?: string }> = React.memo(({ uri }) => {
  const [a, setA] = useState<string | undefined>(uri);
  const [b, setB] = useState<string | undefined>(undefined);
  const mix = useRef(new Animated.Value(0)).current;
  const invMix = useMemo(() => mix.interpolate({ inputRange: [0, 1], outputRange: [1, 0] }), [mix]);
  const showingB = useRef(false);

  useEffect(() => {
    const current = showingB.current ? b : a;
    if (uri === current) return;
    if (showingB.current) {
      setA(uri);
      Animated.timing(mix, { toValue: 0, duration: 700, useNativeDriver: true }).start();
    } else {
      setB(uri);
      Animated.timing(mix, { toValue: 1, duration: 700, useNativeDriver: true }).start();
    }
    showingB.current = !showingB.current;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [uri]);

  // Размытие считается на КРОШЕЧНОМ изображении (1/{K} размера экрана), а на весь экран оно растягивается масштабом на GPU.
  // Раньше размывалась картинка размером с экран при радиусе 80 — на каждую смену трека это были сотни миллисекунд работы процессора и нагрев.
  const { width: W, height: H } = useWindowDimensions();
  const K = 6;
  const iw = Math.ceil((W + 120) / K);
  const ih = Math.ceil((H + 120) / K);
  const layer = (u: string | undefined, opacity: Animated.AnimatedInterpolation<number> | Animated.Value) =>
    u ? (
      <Animated.Image
        source={{ uri: u }}
        blurRadius={14}
        resizeMode="cover"
        style={{
          position: 'absolute',
          width: iw,
          height: ih,
          left: (W - iw) / 2,
          top: (H - ih) / 2,
          opacity,
          transform: [{ scale: K }],
        }}
      />
    ) : null;

  return (
    <View style={StyleSheet.absoluteFill} pointerEvents="none">
      <View style={[StyleSheet.absoluteFill, { backgroundColor: colors.bg }]} />
      {layer(a, invMix)}
      {layer(b, mix)}
      {/* Тёмное покрывало — без градиента, просто однородная полупрозрачность */}
      <View style={[StyleSheet.absoluteFill, { backgroundColor: colors.scrim }]} />
    </View>
  );
});

/* ───────── Скраббер (перемотка / громкость) ───────── */

interface ScrubberProps {
  value: number;
  max: number;
  onScrub?: (v: number) => void;
  onCommit: (v: number) => void;
  /** жест прерван или это было простое касание в относительном режиме */
  onCancel?: () => void;
  height?: number;
  disabled?: boolean;
  /**
   * Относительный режим (для таймлайна): палец можно поставить в любое место,
   * и трек перематывается от ТЕКУЩЕЙ позиции на столько, на сколько провели пальцем
   * (вся ширина шкалы = вся длительность). Простое касание ничего не перематывает.
   */
  relative?: boolean;
}

export const Scrubber: React.FC<ScrubberProps> = React.memo(({ value, max, onScrub, onCommit, onCancel, height = 6, disabled, relative = false }) => {
  const [width, setWidth] = useState(1);
  const [dragValue, setDragValue] = useState<number | null>(null);
  const grow = useRef(new Animated.Value(0)).current;
  const scaleY = useMemo(() => grow.interpolate({ inputRange: [0, 1], outputRange: [1, 1.7] }), [grow]);
  const w = useRef(1);
  const startRatio = useRef(0);
  const moved = useRef(false);
  const maxRef = useRef(max);
  const valueRef = useRef(value);
  const relRef = useRef(relative);
  const cbs = useRef({ onScrub, onCommit, onCancel });
  maxRef.current = max;
  valueRef.current = value;
  relRef.current = relative;
  cbs.current = { onScrub, onCommit, onCancel };

  const toValue = (ratio: number) => Math.min(1, Math.max(0, ratio)) * maxRef.current;

  const responder = useRef(
    PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onMoveShouldSetPanResponder: () => true,
      onPanResponderTerminationRequest: () => false,
      onPanResponderGrant: (e) => {
        moved.current = false;
        Haptics.selectionAsync();
        Animated.spring(grow, { toValue: 1, useNativeDriver: true, ...springs.snappy }).start();
        if (relRef.current) {
          // стартуем с того места, где трек сейчас — палец «берёт» таймлайн, а не переставляет метку
          startRatio.current = maxRef.current > 0 ? valueRef.current / maxRef.current : 0;
          setDragValue(valueRef.current);
        } else {
          startRatio.current = e.nativeEvent.locationX / w.current;
          const v = toValue(startRatio.current);
          setDragValue(v);
          cbs.current.onScrub?.(v);
        }
      },
      onPanResponderMove: (_, g) => {
        if (relRef.current && !moved.current && Math.abs(g.dx) < 2) return;
        moved.current = true;
        const v = toValue(startRatio.current + g.dx / w.current);
        setDragValue(v);
        cbs.current.onScrub?.(v);
      },
      onPanResponderRelease: (_, g) => {
        const v = toValue(startRatio.current + g.dx / w.current);
        setDragValue(null);
        // в относительном режиме простое касание без движения — ничего не перематываем
        if (!relRef.current || moved.current) cbs.current.onCommit(v);
        else cbs.current.onCancel?.();
        Animated.spring(grow, { toValue: 0, useNativeDriver: true, ...springs.snappy }).start();
      },
      onPanResponderTerminate: () => {
        setDragValue(null);
        cbs.current.onCancel?.();
        Animated.spring(grow, { toValue: 0, useNativeDriver: true, ...springs.snappy }).start();
      },
    })
  ).current;

  const shown = dragValue ?? value;
  const ratio = max > 0 ? Math.min(1, Math.max(0, shown / max)) : 0;

  return (
    <View
      style={{ height: 32, justifyContent: 'center', opacity: disabled ? 0.4 : 1 }}
      onLayout={(e: LayoutChangeEvent) => {
        w.current = Math.max(1, e.nativeEvent.layout.width);
        setWidth(w.current);
      }}
      pointerEvents={disabled ? 'none' : 'auto'}
      {...responder.panHandlers}
    >
      {/* дочерние элементы не перехватывают касания — locationX всегда считается от самой шкалы */}
      <Animated.View
        pointerEvents="none"
        style={{
          height,
          borderRadius: height,
          overflow: 'hidden',
          backgroundColor: 'rgba(255,255,255,0.18)',
          transform: [{ scaleY }],
        }}
      >
        <View style={{ height, width: width * ratio, backgroundColor: colors.text, borderRadius: height }} />
      </Animated.View>
    </View>
  );
});

const styles = StyleSheet.create({
  glassButton: {
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
  },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  activeDot: {
    position: 'absolute',
    bottom: 2,
    width: 4,
    height: 4,
    borderRadius: 2,
    backgroundColor: colors.text,
  },
});
