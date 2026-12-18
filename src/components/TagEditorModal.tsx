import React, { useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Animated,
  Image,
  KeyboardAvoidingView,
  LayoutAnimation,
  Linking,
  Modal,
  PanResponder,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  useWindowDimensions,
} from 'react-native';
import { BlurView } from 'expo-blur';
import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import { TrackFile } from '../types';
import { colors, type } from '../theme';
import { CoverArt, PressableScale } from './ui';
import { downloadCoverToCache, OnlineCoverResult, searchOnlineCovers } from '../services/onlineArtwork';
import { splitArtists } from '../services/queueOrder';
import { fetchOnlineLyrics, parseLrc, saveLrc } from '../services/lyrics';
import { embedId3TagsAndCover, Id3TagInput } from '../services/id3Writer';
import { resolveTrackUri } from '../services/library';
import { WoufyFX } from '../services/fxPlayer';
import * as FileSystem from 'expo-file-system/legacy';
import { DATA_DIR } from '../services/library';
import { invalidateLyricsCache } from './LyricsView';

interface Props {
  visible: boolean;
  track?: TrackFile;
  onSave: (updated: TrackFile) => void;
  onClose: () => void;
}

function formatSyncedToLrc(lines: { time: number; text: string }[]): string {
  return lines
    .map((l) => {
      const totalSec = Math.max(0, l.time);
      const mins = Math.floor(totalSec / 60);
      const secs = Math.floor(totalSec % 60);
      const cs = Math.floor((totalSec - Math.floor(totalSec)) * 100);
      return `[${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${String(cs).padStart(2, '0')}]${l.text}`;
    })
    .join('\n');
}

export const TagEditorModal: React.FC<Props> = React.memo(({ visible, track, onSave, onClose }) => {
  const { height: winH } = useWindowDimensions();
  const sheetHRef = useRef(winH);
  sheetHRef.current = winH;
  const [title, setTitle] = useState('');
  const [artist, setArtist] = useState('');
  const [album, setAlbum] = useState('');
  const [year, setYear] = useState('');
  const [genre, setGenre] = useState('');
  const [trackNumber, setTrackNumber] = useState('');
  const [lyrics, setLyrics] = useState('');
  const [lyricsDirty, setLyricsDirty] = useState(false);
  const [artworkUri, setArtworkUri] = useState<string | undefined>(undefined);

  const [searching, setSearching] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [fetchingLyrics, setFetchingLyrics] = useState(false);
  const [onlineCovers, setOnlineCovers] = useState<OnlineCoverResult[]>([]);
  const [searchError, setSearchError] = useState<string | null>(null);

  const [render, setRender] = useState(visible);
  const panY = useRef(new Animated.Value(winH)).current;
  const fade = useRef(new Animated.Value(visible ? 1 : 0)).current;
  const closingRef = useRef(false);

  useEffect(() => {
    if (track) {
      setTitle(track.title || '');
      setArtist(track.artist || '');
      setAlbum(track.album || '');
      setYear(track.year ? String(track.year) : '');
      setGenre(track.genre || '');
      setTrackNumber(track.trackNumber ? String(track.trackNumber) : '');
      const initialLyrics = track.lyrics?.trim()
        ? track.lyrics
        : track.syncedLyrics && track.syncedLyrics.length > 0
        ? formatSyncedToLrc(track.syncedLyrics)
        : '';
      setLyrics(initialLyrics);
      setLyricsDirty(false);
      setArtworkUri(track.artworkUri);
      setOnlineCovers([]);
      setSearchError(null);
    }
  }, [track, visible]);

  useEffect(() => {
    if (visible) {
      closingRef.current = false;
      setRender(true);
      panY.stopAnimation();
      fade.stopAnimation();
      panY.setValue(sheetHRef.current);
      fade.setValue(0);
      Animated.parallel([
        Animated.spring(panY, {
          toValue: 0,
          damping: 24,
          stiffness: 220,
          useNativeDriver: true,
        }),
        Animated.timing(fade, {
          toValue: 1,
          duration: 200,
          useNativeDriver: true,
        }),
      ]).start();
    } else if (render) {
      if (closingRef.current) {
        closingRef.current = false;
        setRender(false);
        return;
      }
      Animated.parallel([
        Animated.timing(panY, {
          toValue: sheetHRef.current,
          duration: 200,
          useNativeDriver: true,
        }),
        Animated.timing(fade, {
          toValue: 0,
          duration: 180,
          useNativeDriver: true,
        }),
      ]).start(({ finished }) => {
        if (finished) setRender(false);
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, panY, fade]);

  const handleClose = () => {
    if (closingRef.current) return;
    closingRef.current = true;
    Animated.parallel([
      Animated.timing(panY, {
        toValue: sheetHRef.current,
        duration: 200,
        useNativeDriver: true,
      }),
      Animated.timing(fade, {
        toValue: 0,
        duration: 180,
        useNativeDriver: true,
      }),
    ]).start(({ finished }) => {
      if (!finished) return;
      setRender(false);
      onClose();
    });
  };
  const handleCloseRef = useRef(handleClose);
  handleCloseRef.current = handleClose;

  const panResponder = useRef(
    PanResponder.create({
      onMoveShouldSetPanResponder: (_, g) => g.dy > 12 && Math.abs(g.dy) > Math.abs(g.dx) * 1.5,
      onPanResponderMove: (_, g) => {
        if (g.dy > 0) {
          panY.setValue(g.dy);
          fade.setValue(Math.max(0, 1 - g.dy / Math.max(1, sheetHRef.current * 0.7)));
        }
      },
      onPanResponderRelease: (_, g) => {
        if (g.dy > 140 || g.vy > 0.6) {
          handleCloseRef.current();
        } else {
          Animated.parallel([
            Animated.spring(panY, { toValue: 0, useNativeDriver: true, damping: 20 }),
            Animated.timing(fade, { toValue: 1, duration: 150, useNativeDriver: true }),
          ]).start();
        }
      },
      onPanResponderTerminate: () => {
        Animated.parallel([
          Animated.spring(panY, { toValue: 0, useNativeDriver: true, damping: 20 }),
          Animated.timing(fade, { toValue: 1, duration: 150, useNativeDriver: true }),
        ]).start();
      },
    })
  ).current;

  // Выбор фото из медиатеки устройства
  const handlePickDeviceImage = async () => {
    const fx = WoufyFX;
    if (!fx || typeof fx.pickImage !== 'function') {
      Alert.alert('Галерея', 'Выбор фото доступен на реальном iOS устройстве.');
      return;
    }
    try {
      Haptics.selectionAsync();
      const pickedUri = await fx.pickImage();
      if (pickedUri) {
        const coversDir = `${DATA_DIR}covers/`;
        const dirInfo = await FileSystem.getInfoAsync(coversDir);
        if (!dirInfo.exists) {
          await FileSystem.makeDirectoryAsync(coversDir, { intermediates: true });
        }
        const destUri = `${coversDir}user_${Date.now()}.jpg`;
        await FileSystem.copyAsync({ from: pickedUri, to: destUri });
        setArtworkUri(destUri);
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      }
    } catch (e) {
      console.warn('pickImage error:', e);
    }
  };

  // Поиск HD обложек в Apple iTunes API
  const handleSearchOnlineCovers = async () => {
    if (!title && !artist) return;
    setSearching(true);
    setSearchError(null);
    try {
      Haptics.selectionAsync();
      const results = await searchOnlineCovers(artist, title);
      LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut);
      setOnlineCovers(results);
      if (results.length === 0) {
        setSearchError('Обложки не найдены в iTunes');
      }
    } catch {
      LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut);
      setSearchError('Ошибка поиска в сети');
    } finally {
      setSearching(false);
    }
  };

  const handleSelectOnlineCover = async (cover: OnlineCoverResult) => {
    if (!track) return;
    setDownloading(true);
    try {
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
      const localUri = await downloadCoverToCache(cover.highResUrl, track.id);
      if (localUri) {
        LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut);
        setArtworkUri(localUri);
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      }
    } catch (e) {
      console.warn('Failed to download cover:', e);
    } finally {
      setDownloading(false);
    }
  };

  // Открыть поиск текста в Genius
  const handleOpenGenius = () => {
    const query = `${artist} ${title}`.trim();
    const url = `https://genius.com/search?q=${encodeURIComponent(query)}`;
    Linking.openURL(url).catch(() => {});
  };

  // Автоматический поиск текста в LRCLIB (с умной очисткой названия, скорингом и тайм-кодами)
  const handleFetchOnlineLyrics = async () => {
    if (!title && !artist) {
      Alert.alert('Текст', 'Укажите название и артиста для поиска текста.');
      return;
    }
    setFetchingLyrics(true);
    try {
      Haptics.selectionAsync();
      const probe: TrackFile = track
        ? { ...track, title: title.trim() || track.title, artist: artist.trim() || track.artist, album: album.trim() || track.album }
        : {
            id: 'probe',
            uri: '',
            filename: '',
            title: title.trim(),
            artist: artist.trim(),
            album: album.trim() || undefined,
            extension: 'mp3',
          };
      const online = await fetchOnlineLyrics(probe, 0);
      const found = online?.synced || online?.plain;
      if (found) {
        LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut);
        setLyrics(found);
        setLyricsDirty(true);
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
        Alert.alert(
          'Успех',
          online?.synced
            ? 'Найден текст с тайм-кодами! Нажмите «Сохранить», чтобы записать его в MP3.'
            : 'Текст песни найден! Нажмите «Сохранить», чтобы записать его в MP3.'
        );
        return;
      }
      Alert.alert('Не найдено', 'Текст не найден в базе LRCLIB. Вы можете открыть Genius или вставить вручную.');
    } catch {
      Alert.alert('Ошибка', 'Не удалось связаться с сервером текстов.');
    } finally {
      setFetchingLyrics(false);
    }
  };

  const handleSave = () => {
    if (!track) return;
    const trimmedTitle = title.trim() || track.filename;
    const trimmedArtist = artist.trim() || 'Неизвестный исполнитель';
    const parsedYear = parseInt(year.trim(), 10);
    const parsedTrackNo = parseInt(trackNumber.trim(), 10);
    const trimmedLyrics = lyrics.trim() || undefined;
    const parsedLines = trimmedLyrics ? parseLrc(trimmedLyrics) : null;
    const nextSyncedLyrics = lyricsDirty
      ? parsedLines
        ? parsedLines.map((l) => ({ time: l.time, text: l.text }))
        : undefined
      : parsedLines
      ? parsedLines.map((l) => ({ time: l.time, text: l.text }))
      : track.syncedLyrics;
    const nextLyrics = lyricsDirty ? trimmedLyrics : trimmedLyrics ?? track.lyrics;

    const updated: TrackFile = {
      ...track,
      title: trimmedTitle,
      artist: trimmedArtist,
      album: album.trim() || undefined,
      year: !isNaN(parsedYear) && parsedYear > 1900 && parsedYear < 2100 ? parsedYear : undefined,
      genre: genre.trim() || undefined,
      trackNumber: !isNaN(parsedTrackNo) && parsedTrackNo > 0 ? parsedTrackNo : undefined,
      artworkUri,
      thumbDone: true,
      tagged: true,
      lyrics: nextLyrics,
      syncedLyrics: nextSyncedLyrics,
    };

    invalidateLyricsCache(updated.id);

    // Если введен текст с таймингами, сохраняем в кэш текстов (без повторной записи в MP3 — запишем всё одним проходом ниже)
    if (lyricsDirty && parsedLines && parsedLines.length > 0) {
      saveLrc(updated, parsedLines, false).catch(() => {});
    }

    // Вшиваем все изменённые теги, текст и обложку прямо в MP3-файл на диске
    if (updated.extension === 'mp3') {
      const resolvedUri = resolveTrackUri(updated.uri || updated.id);
      const id3Payload: Id3TagInput = {
        title: updated.title,
        artist: updated.artist,
        album: updated.album,
        year: updated.year,
        genre: updated.genre,
        trackNumber: updated.trackNumber,
        removeCover: !artworkUri && Boolean(track.artworkUri),
        ...(lyricsDirty ? { lyrics: updated.lyrics, syncedLyrics: updated.syncedLyrics } : {}),
      };
      embedId3TagsAndCover(
        resolvedUri,
        id3Payload,
        artworkUri && artworkUri !== track.artworkUri ? artworkUri : undefined
      ).catch(() => {});
    }

    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    onSave(updated);
    handleClose();
  };

  const parsedArtists = splitArtists(artist);
  const showArtistHint = parsedArtists.length > 1;

  if (!render || !track) return null;

  return (
    <Modal visible transparent animationType="none" statusBarTranslucent onRequestClose={handleClose}>
      <View style={styles.backdrop}>
        <Animated.View style={[StyleSheet.absoluteFill, styles.backdropDim, { opacity: fade }]}>
          <Pressable style={StyleSheet.absoluteFill} onPress={handleClose} />
        </Animated.View>
        <Animated.View style={[styles.sheet, { transform: [{ translateY: panY }] }]}>
          {Platform.OS === 'ios' ? (
            <BlurView intensity={55} tint="dark" style={StyleSheet.absoluteFill} />
          ) : null}
          <KeyboardAvoidingView
            style={styles.sheetContent}
            behavior={Platform.OS === 'ios' ? 'padding' : undefined}
            keyboardVerticalOffset={Math.round(winH * 0.08)}
          >
            {/* Grabber */}
            <View style={styles.headerArea} {...panResponder.panHandlers}>
              <View style={styles.grabber} />
              <View style={styles.headerRow}>
                <Text style={styles.sheetTitle}>Тег-редактор WouFY</Text>
                <PressableScale onPress={handleSave} haptic="medium" scaleTo={0.94}>
                  <View style={styles.saveBtn}>
                    <Text style={styles.saveBtnText}>Готово</Text>
                  </View>
                </PressableScale>
              </View>
            </View>

            <ScrollView
              showsVerticalScrollIndicator={false}
              contentContainerStyle={styles.scrollBody}
              keyboardShouldPersistTaps="handled"
            >
              {/* Обложка */}
              <View style={styles.coverSection}>
                <CoverArt uri={artworkUri} size={110} radius={55} style={styles.coverPreview} />
                <View style={styles.coverActions}>
                  {/* Выбрать из галереи */}
                  <PressableScale onPress={handlePickDeviceImage} scaleTo={0.96} haptic="light">
                    <View style={styles.actionSurface}>
                      <View style={styles.actionBtnInner}>
                        <Ionicons name="images-outline" size={17} color={colors.accent} />
                        <Text style={styles.actionBtnText}>Выбрать из галереи</Text>
                      </View>
                    </View>
                  </PressableScale>

                  {/* Найти в iTunes */}
                  <PressableScale
                    onPress={handleSearchOnlineCovers}
                    scaleTo={0.96}
                    haptic="light"
                    disabled={searching || downloading}
                  >
                    <View style={styles.actionSurface}>
                      <View style={styles.actionBtnInner}>
                        {searching ? (
                          <ActivityIndicator size="small" color={colors.accent} />
                        ) : (
                          <Ionicons name="globe-outline" size={17} color={colors.accent} />
                        )}
                        <Text style={styles.actionBtnText}>
                          {searching ? 'Поиск в iTunes…' : 'Найти в сети (HD)'}
                        </Text>
                      </View>
                    </View>
                  </PressableScale>

                  {artworkUri && (
                    <PressableScale
                      onPress={() => setArtworkUri(undefined)}
                      scaleTo={0.96}
                      haptic="light"
                    >
                      <View style={styles.removeCoverBtn}>
                        <Ionicons name="trash-outline" size={14} color={colors.text3} />
                        <Text style={styles.removeCoverText}>Сбросить обложку</Text>
                      </View>
                    </PressableScale>
                  )}
                </View>
              </View>

              {/* Результаты поиска обложек онлайн */}
              {searchError && <Text style={styles.errorText}>{searchError}</Text>}

              {onlineCovers.length > 0 && (
                <View style={styles.onlineResultsBox}>
                  <Text style={styles.sectionLabel}>Найдено в iTunes (1000×1000 HD):</Text>
                  <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.coversScroll}>
                    {onlineCovers.map((c, i) => (
                      <PressableScale
                        key={i}
                        onPress={() => handleSelectOnlineCover(c)}
                        scaleTo={0.94}
                        haptic="medium"
                        style={styles.onlineThumbWrap}
                      >
                        <Image source={{ uri: c.thumbnailUrl }} style={styles.onlineThumb} />
                        <Text style={styles.onlineThumbAlbum} numberOfLines={1}>
                          {c.albumName}
                        </Text>
                      </PressableScale>
                    ))}
                  </ScrollView>
                </View>
              )}

              {/* Поля ввода метаданных */}
              <View style={styles.fieldsSection}>
                {/* Название */}
                <View style={styles.fieldBlock}>
                  <Text style={styles.fieldLabel}>Название трека</Text>
                  <View style={styles.inputSurface}>
                    <View style={styles.inputRow}>
                      <TextInput
                        style={styles.input}
                        value={title}
                        onChangeText={setTitle}
                        placeholder="Название песни"
                        placeholderTextColor={colors.text3}
                        selectionColor={colors.text}
                      />
                      {title.length > 0 && (
                        <PressableScale onPress={() => setTitle('')} hitSlop={8}>
                          <Ionicons name="close-circle" size={18} color={colors.text3} />
                        </PressableScale>
                      )}
                    </View>
                  </View>
                </View>

                {/* Артист */}
                <View style={styles.fieldBlock}>
                  <Text style={styles.fieldLabel}>Артист / Исполнители</Text>
                  <View style={styles.inputSurface}>
                    <View style={styles.inputRow}>
                      <TextInput
                        style={styles.input}
                        value={artist}
                        onChangeText={setArtist}
                        placeholder="Артист 1 / Артист 2"
                        placeholderTextColor={colors.text3}
                        selectionColor={colors.text}
                      />
                      {artist.length > 0 && (
                        <PressableScale onPress={() => setArtist('')} hitSlop={8}>
                          <Ionicons name="close-circle" size={18} color={colors.text3} />
                        </PressableScale>
                      )}
                    </View>
                  </View>
                  {showArtistHint && (
                    <View style={styles.artistHintRow}>
                      <Ionicons name="people-outline" size={14} color={colors.accent} />
                      <Text style={styles.artistHintText}>
                        Раздельно в фильтрах: {parsedArtists.join(' · ')}
                      </Text>
                    </View>
                  )}
                </View>

                {/* Альбом */}
                <View style={styles.fieldBlock}>
                  <Text style={styles.fieldLabel}>Альбом</Text>
                  <View style={styles.inputSurface}>
                    <View style={styles.inputRow}>
                      <TextInput
                        style={styles.input}
                        value={album}
                        onChangeText={setAlbum}
                        placeholder="Название альбома или сингла"
                        placeholderTextColor={colors.text3}
                        selectionColor={colors.text}
                      />
                      {album.length > 0 && (
                        <PressableScale onPress={() => setAlbum('')} hitSlop={8}>
                          <Ionicons name="close-circle" size={18} color={colors.text3} />
                        </PressableScale>
                      )}
                    </View>
                  </View>
                </View>

                {/* Год и Жанр в одну строку */}
                <View style={styles.rowTwoCols}>
                  <View style={[styles.fieldBlock, { flex: 1 }]}>
                    <Text style={styles.fieldLabel}>Год выпуска</Text>
                    <View style={styles.inputSurface}>
                      <TextInput
                        style={styles.input}
                        value={year}
                        onChangeText={setYear}
                        placeholder="Напр. 2024"
                        placeholderTextColor={colors.text3}
                        keyboardType="numeric"
                        maxLength={4}
                      />
                    </View>
                  </View>

                  <View style={[styles.fieldBlock, { flex: 1.4 }]}>
                    <Text style={styles.fieldLabel}>Жанр</Text>
                    <View style={styles.inputSurface}>
                      <TextInput
                        style={styles.input}
                        value={genre}
                        onChangeText={setGenre}
                        placeholder="Хип-хоп, Рок…"
                        placeholderTextColor={colors.text3}
                      />
                    </View>
                  </View>
                </View>

                {/* Номер дорожки */}
                <View style={styles.fieldBlock}>
                  <Text style={styles.fieldLabel}>Номер дорожки в альбоме</Text>
                  <View style={styles.inputSurface}>
                    <TextInput
                      style={styles.input}
                      value={trackNumber}
                      onChangeText={setTrackNumber}
                      placeholder="1, 2, 3…"
                      placeholderTextColor={colors.text3}
                      keyboardType="numeric"
                      maxLength={3}
                    />
                  </View>
                </View>

                {/* Текст песни (Lyrics) */}
                <View style={styles.fieldBlock}>
                  <View style={styles.lyricsHeaderRow}>
                    <Text style={[styles.fieldLabel, { flexShrink: 1 }]}>Текст песни (Lyrics)</Text>
                    <View style={styles.lyricsActions}>
                      <PressableScale onPress={handleOpenGenius} scaleTo={0.92} haptic="light">
                        <View style={styles.lyricsChip}>
                          <Ionicons name="search" size={12} color={colors.accent} />
                          <Text style={styles.lyricsChipText}>Genius</Text>
                        </View>
                      </PressableScale>
                      <PressableScale
                        onPress={handleFetchOnlineLyrics}
                        scaleTo={0.92}
                        haptic="light"
                        disabled={fetchingLyrics}
                      >
                        <View style={styles.lyricsChip}>
                          {fetchingLyrics ? (
                            <ActivityIndicator size="small" color={colors.accent} />
                          ) : (
                            <Ionicons name="cloud-download-outline" size={12} color={colors.accent} />
                          )}
                          <Text style={styles.lyricsChipText}>Найти LRCLIB</Text>
                        </View>
                      </PressableScale>
                      {lyrics.length > 0 && (
                        <PressableScale
                          onPress={() => {
                            setLyrics('');
                            setLyricsDirty(true);
                          }}
                          scaleTo={0.92}
                          hitSlop={8}
                        >
                          <View style={styles.lyricsChip}>
                            <Ionicons name="trash-outline" size={12} color={colors.text3} />
                          </View>
                        </PressableScale>
                      )}
                    </View>
                  </View>
                  <View style={styles.lyricsSurface}>
                    <TextInput
                      style={styles.lyricsInput}
                      value={lyrics}
                      onChangeText={(txt) => {
                        setLyrics(txt);
                        setLyricsDirty(true);
                      }}
                      placeholder="Вставьте слова песни или скопируйте из Genius/LRC…"
                      placeholderTextColor={colors.text3}
                      multiline
                      scrollEnabled={false}
                      textAlignVertical="top"
                    />
                  </View>
                </View>
              </View>

              <View style={{ height: 60 }} />
            </ScrollView>
          </KeyboardAvoidingView>
        </Animated.View>
      </View>
    </Modal>
  );
});

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    justifyContent: 'flex-end',
  },
  backdropDim: {
    backgroundColor: 'rgba(0,0,0,0.65)',
  },
  sheet: {
    height: '92%',
    borderTopLeftRadius: 30,
    borderTopRightRadius: 30,
    overflow: 'hidden',
    backgroundColor: 'rgba(18,18,22,0.95)',
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.1)',
  },
  sheetContent: {
    flex: 1,
  },
  headerArea: {
    paddingTop: 8,
    paddingHorizontal: 20,
    paddingBottom: 12,
    borderBottomWidth: 1,
    borderBottomColor: 'rgba(255,255,255,0.08)',
  },
  grabber: {
    alignSelf: 'center',
    width: 38,
    height: 5,
    borderRadius: 3,
    backgroundColor: 'rgba(255,255,255,0.22)',
    marginBottom: 10,
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  sheetTitle: {
    ...type.headline,
    fontSize: 18,
    color: colors.text,
    fontWeight: '700',
  },
  saveBtn: {
    backgroundColor: colors.accent,
    paddingHorizontal: 18,
    paddingVertical: 7,
    borderRadius: 999,
  },
  saveBtnText: {
    ...type.headline,
    fontSize: 14,
    color: colors.onAccent,
    fontWeight: '700',
  },
  scrollBody: {
    paddingHorizontal: 20,
    paddingTop: 18,
    paddingBottom: 40,
  },
  coverSection: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 16,
    marginBottom: 16,
  },
  coverPreview: {
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.15)',
  },
  coverActions: {
    flex: 1,
    gap: 8,
  },
  actionSurface: {
    height: 38,
    borderRadius: 999,
    backgroundColor: 'rgba(255,255,255,0.08)',
    borderWidth: 1,
    borderColor: colors.strokeGlass,
    overflow: 'hidden',
  },
  actionBtnInner: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingHorizontal: 10,
  },
  actionBtnText: {
    ...type.headline,
    fontSize: 13,
    color: colors.text,
    fontWeight: '600',
  },
  removeCoverBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingVertical: 4,
    paddingHorizontal: 6,
  },
  removeCoverText: {
    ...type.caption,
    fontSize: 12,
    color: colors.text3,
  },
  errorText: {
    ...type.caption,
    color: colors.danger,
    marginBottom: 10,
  },
  onlineResultsBox: {
    marginBottom: 16,
  },
  sectionLabel: {
    ...type.caption,
    fontSize: 12,
    color: colors.text2,
    marginBottom: 8,
    fontWeight: '600',
  },
  coversScroll: {
    flexDirection: 'row',
  },
  onlineThumbWrap: {
    width: 84,
    marginRight: 10,
    alignItems: 'center',
  },
  onlineThumb: {
    width: 84,
    height: 84,
    borderRadius: 16,
    backgroundColor: 'rgba(255,255,255,0.08)',
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.12)',
  },
  onlineThumbAlbum: {
    ...type.caption,
    fontSize: 10,
    color: colors.text2,
    marginTop: 4,
    textAlign: 'center',
  },
  fieldsSection: {
    gap: 14,
  },
  fieldBlock: {
    gap: 6,
  },
  fieldLabel: {
    ...type.caption,
    fontSize: 12,
    color: colors.text3,
    fontWeight: '600',
    textTransform: 'uppercase',
    letterSpacing: 0.5,
  },
  inputSurface: {
    minHeight: 46,
    justifyContent: 'center',
    borderRadius: 23,
    backgroundColor: 'rgba(255,255,255,0.075)',
    borderWidth: 1,
    borderColor: colors.strokeGlass,
    overflow: 'hidden',
  },
  inputRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingRight: 14,
  },
  input: {
    flex: 1,
    ...type.body,
    fontSize: 15,
    color: colors.text,
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  rowTwoCols: {
    flexDirection: 'row',
    gap: 12,
  },
  artistHintRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 4,
    marginTop: 2,
  },
  artistHintText: {
    ...type.caption,
    fontSize: 11,
    color: colors.accent,
  },
  lyricsHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    flexWrap: 'wrap',
    gap: 6,
  },
  lyricsActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    flexShrink: 0,
  },
  lyricsChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 999,
    backgroundColor: 'rgba(255,255,255,0.08)',
  },
  lyricsChipText: {
    ...type.caption,
    fontSize: 11,
    color: colors.text,
    fontWeight: '600',
  },
  lyricsSurface: {
    minHeight: 140,
    padding: 12,
    borderRadius: 22,
    backgroundColor: 'rgba(255,255,255,0.075)',
    borderWidth: 1,
    borderColor: colors.strokeGlass,
    overflow: 'hidden',
  },
  lyricsInput: {
    ...type.body,
    fontSize: 14,
    color: colors.text,
    lineHeight: 22,
    minHeight: 120,
  },
});
