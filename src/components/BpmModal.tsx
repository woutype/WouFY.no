import React, { useEffect, useRef, useState } from 'react';
import {
  Animated,
  Keyboard,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import { colors, type } from '../theme';
import { PressableScale } from './ui';

interface Props {
  visible: boolean;
  trackTitle?: string;
  currentBpm?: number;
  bpmSource?: 'manual' | 'tag' | 'auto';
  onSave: (bpm: number) => void;
  onReset: () => void;
  onClose: () => void;
}

const MAX_TAPS = 8;
const TAP_RESET_MS = 2200;

export const BpmModal: React.FC<Props> = ({
  visible,
  trackTitle,
  currentBpm,
  bpmSource,
  onSave,
  onReset,
  onClose,
}) => {
  const [render, setRender] = useState(visible);
  const [input, setInput] = useState('');
  const [tapCount, setTapCount] = useState(0);
  const tapsRef = useRef<number[]>([]);
  const pulse = useRef(new Animated.Value(1)).current;
  const backdropOpacity = useRef(new Animated.Value(visible ? 1 : 0)).current;
  const modalScale = useRef(new Animated.Value(visible ? 1 : 0.94)).current;
  const currentBpmRef = useRef(currentBpm);
  currentBpmRef.current = currentBpm;
  const prevVisibleRef = useRef(false);

  useEffect(() => {
    const wasVisible = prevVisibleRef.current;
    prevVisibleRef.current = visible;
    if (visible) {
      setRender(true);
      if (!wasVisible) {
        const bpmVal = currentBpmRef.current;
        setInput(bpmVal ? String(Math.round(bpmVal * 10) / 10) : '');
        setTapCount(0);
        tapsRef.current = [];
        backdropOpacity.stopAnimation();
        modalScale.stopAnimation();
        backdropOpacity.setValue(0);
        modalScale.setValue(0.94);
        Animated.parallel([
          Animated.timing(backdropOpacity, {
            toValue: 1,
            duration: 150,
            useNativeDriver: true,
          }),
          Animated.spring(modalScale, {
            toValue: 1,
            useNativeDriver: true,
            damping: 22,
            stiffness: 300,
            mass: 0.75,
          }),
        ]).start();
      }
    } else if (render) {
      Animated.parallel([
        Animated.timing(backdropOpacity, {
          toValue: 0,
          duration: 150,
          useNativeDriver: true,
        }),
        Animated.timing(modalScale, {
          toValue: 0.94,
          duration: 150,
          useNativeDriver: true,
        }),
      ]).start(({ finished }) => {
        if (finished) setRender(false);
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, backdropOpacity, modalScale]);

  const handleTap = () => {
    Keyboard.dismiss();
    const now = Date.now();
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);

    pulse.setValue(0.92);
    Animated.spring(pulse, {
      toValue: 1,
      useNativeDriver: true,
      damping: 14,
      stiffness: 320,
      mass: 0.6,
    }).start();

    const prev = tapsRef.current;
    if (prev.length > 0 && now - prev[prev.length - 1] > TAP_RESET_MS) {
      tapsRef.current = [now];
      setTapCount(1);
      return;
    }

    const next = [...prev, now].slice(-MAX_TAPS);
    tapsRef.current = next;
    setTapCount(next.length);

    if (next.length >= 2) {
      const intervals: number[] = [];
      for (let i = 1; i < next.length; i++) {
        intervals.push(next[i] - next[i - 1]);
      }
      // Отбрасываем случайный промах, если есть >= 4 интервала (усечённое среднее)
      const sorted = [...intervals].sort((a, b) => a - b);
      const trimmed = sorted.length >= 4 ? sorted.slice(1, -1) : sorted;
      const avgMs = trimmed.reduce((a, b) => a + b, 0) / trimmed.length;
      if (avgMs > 0) {
        const rawBpm = 60000 / avgMs;
        const clamped = Math.min(240, Math.max(40, Math.round(rawBpm * 10) / 10));
        setInput(String(clamped));
      }
    }
  };

  const handleSave = () => {
    const v = parseFloat(input.replace(',', '.'));
    if (isFinite(v) && v >= 40 && v <= 240) {
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      onSave(Math.round(v * 10) / 10);
      onClose();
    }
  };

  const handleReset = () => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    onReset();
    onClose();
  };

  const parsed = parseFloat(input.replace(',', '.'));
  const canSave = isFinite(parsed) && parsed >= 40 && parsed <= 240;

  if (!render) return null;

  return (
    <Modal visible transparent animationType="none" statusBarTranslucent onRequestClose={onClose}>
      <KeyboardAvoidingView
        style={styles.backdrop}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      >
        <Animated.View style={[StyleSheet.absoluteFill, styles.backdropDim, { opacity: backdropOpacity }]}>
          <Pressable style={StyleSheet.absoluteFill} onPress={onClose} />
        </Animated.View>
        <Animated.View style={[styles.cardWrap, { opacity: backdropOpacity, transform: [{ scale: modalScale }] }]}>
          <View style={styles.card}>
            <View style={styles.inner}>
              <Text style={styles.title}>BPM трека</Text>
              {trackTitle ? (
                <Text style={styles.subtitle} numberOfLines={1}>
                  {trackTitle}
                </Text>
              ) : null}

              <View style={styles.inputRow}>
                <TextInput
                  style={styles.input}
                  value={input}
                  onChangeText={(txt) => {
                    setInput(txt);
                    tapsRef.current = [];
                    setTapCount(0);
                  }}
                  placeholder="120"
                  placeholderTextColor={colors.text3}
                  keyboardType="decimal-pad"
                  returnKeyType="done"
                  onSubmitEditing={handleSave}
                  selectTextOnFocus
                />
                <Text style={styles.bpmUnit}>BPM</Text>
                {bpmSource ? (
                  <View style={styles.sourceBadge}>
                    <Text style={styles.sourceBadgeText}>
                      {bpmSource === 'manual' ? 'ручной' : bpmSource === 'tag' ? 'тег' : 'авто'}
                    </Text>
                  </View>
                ) : null}
              </View>

              {/* Кнопка «Натапать» под бит */}
              <Pressable onPress={handleTap}>
                <Animated.View style={[styles.tapBtn, { transform: [{ scale: pulse }] }]}>
                  <Ionicons name="hand-left-outline" size={22} color={colors.accent} />
                  <View style={{ flex: 1 }}>
                    <Text style={styles.tapTitle}>Натапать под бит</Text>
                    <Text style={styles.tapSub}>
                      {tapCount === 0
                        ? 'Нажимайте сюда в такт ударам'
                        : tapCount === 1
                        ? 'Ещё 2–3 нажатия в ритм…'
                        : `Нажатий: ${tapCount} · темп обновляется`}
                    </Text>
                  </View>
                  {tapCount > 0 ? (
                    <View style={styles.tapCounter}>
                      <Text style={styles.tapCounterText}>{tapCount}</Text>
                    </View>
                  ) : null}
                </Animated.View>
              </Pressable>

              <View style={styles.actions}>
                <PressableScale onPress={handleReset} scaleTo={0.95} style={styles.actionBtn}>
                  <View style={[styles.btnPill, styles.btnDanger]}>
                    <Text style={styles.btnDangerText} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.82}>
                      Сбросить
                    </Text>
                  </View>
                </PressableScale>
                <PressableScale onPress={onClose} scaleTo={0.95} style={styles.actionBtn}>
                  <View style={styles.btnPill}>
                    <Text style={styles.btnCancelText} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.82}>
                      Отмена
                    </Text>
                  </View>
                </PressableScale>
                <PressableScale
                  onPress={handleSave}
                  scaleTo={0.95}
                  disabled={!canSave}
                  style={styles.actionBtn}
                >
                  <View style={[styles.btnPill, styles.btnSave, !canSave && { opacity: 0.45 }]}>
                    <Text style={styles.btnSaveText} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.82}>
                      Сохранить
                    </Text>
                  </View>
                </PressableScale>
              </View>
            </View>
          </View>
        </Animated.View>
      </KeyboardAvoidingView>
    </Modal>
  );
};

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 22,
  },
  backdropDim: {
    backgroundColor: 'rgba(0,0,0,0.58)',
  },
  cardWrap: { width: '100%', maxWidth: 360 },
  card: {
    backgroundColor: 'rgba(22,22,26,0.96)',
    borderWidth: 1,
    borderColor: colors.strokeGlass,
    borderRadius: 26,
    overflow: 'hidden',
  },
  inner: { padding: 20, gap: 14 },
  title: { ...type.headline, fontSize: 19, fontWeight: '700', color: colors.text, textAlign: 'center' },
  subtitle: { ...type.caption, color: colors.text2, textAlign: 'center', marginTop: -8 },
  inputRow: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: 'rgba(255,255,255,0.08)',
    borderRadius: 16,
    paddingHorizontal: 14,
    height: 50,
    gap: 8,
  },
  input: {
    flex: 1,
    ...type.mono,
    fontSize: 22,
    fontWeight: '700',
    color: colors.text,
  },
  bpmUnit: { ...type.mono, fontSize: 13, fontWeight: '700', color: colors.text3 },
  sourceBadge: {
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 999,
    backgroundColor: 'rgba(255,255,255,0.1)',
  },
  sourceBadgeText: { fontSize: 10, fontWeight: '700', color: colors.text2, textTransform: 'uppercase' },
  tapBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 16,
    paddingVertical: 14,
    borderRadius: 18,
    backgroundColor: 'rgba(255,255,255,0.09)',
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.16)',
  },
  tapTitle: { ...type.body, fontWeight: '700', color: colors.text },
  tapSub: { ...type.caption, fontSize: 12, color: colors.text2, marginTop: 2 },
  tapCounter: {
    minWidth: 26,
    height: 26,
    borderRadius: 13,
    backgroundColor: colors.accent,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 6,
  },
  tapCounterText: { ...type.mono, fontSize: 12, fontWeight: '800', color: colors.onAccent },
  actions: { flexDirection: 'row', gap: 8, marginTop: 2 },
  actionBtn: { flex: 1 },
  btnPill: {
    height: 42,
    borderRadius: 14,
    paddingHorizontal: 6,
    backgroundColor: 'rgba(255,255,255,0.09)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  btnDanger: { backgroundColor: 'rgba(255,69,58,0.16)' },
  btnDangerText: { ...type.caption, fontSize: 13, fontWeight: '700', color: '#FF6961' },
  btnCancelText: { ...type.caption, fontSize: 13, fontWeight: '600', color: colors.text2 },
  btnSave: { backgroundColor: colors.accent },
  btnSaveText: { ...type.caption, fontSize: 13, fontWeight: '700', color: colors.onAccent },
});
