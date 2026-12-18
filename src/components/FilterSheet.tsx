import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Animated,
  Easing,
  FlatList,
  Keyboard,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
  useWindowDimensions,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import { colors, type } from '../theme';
import { CoverArt } from './ui';
import {
  AlbumFacet,
  ArtistFacet,
  SortOption,
  TrackFilterState,
  canonicalArtistKey,
} from '../services/queueOrder';

export interface FilterSheetProps {
  visible: boolean;
  mode: 'tracks' | 'queue';
  filter: TrackFilterState;
  facets: { albums: AlbumFacet[]; artists: ArtistFacet[] };
  resultCount: number;
  onChange: (patch: Partial<TrackFilterState>) => void;
  onReset: () => void;
  onClose: () => void;
  onOpenLyricsSearch?: () => void;
}

const SORT_OPTIONS: { key: SortOption; label: string; icon: keyof typeof Ionicons.glyphMap }[] = [
  { key: 'default', label: 'По умолчанию', icon: 'reorder-two-outline' },
  { key: 'recent', label: 'Недавно добавленные', icon: 'time-outline' },
  { key: 'title', label: 'По названию (А–Я)', icon: 'text-outline' },
  { key: 'artist', label: 'По артисту', icon: 'person-outline' },
];

const PICKER_ROW_H = 48;

function pluralTracks(n: number): string {
  const a = n % 10;
  const b = n % 100;
  if (a === 1 && b !== 11) return 'трек';
  if (a >= 2 && a <= 4 && (b < 12 || b > 14)) return 'трека';
  return 'треков';
}

type PickerTab = 'albums' | 'artists';

interface AlbumRowProps {
  item: AlbumFacet;
  selected: boolean;
  onPress: (name: string, selected: boolean) => void;
}

const AlbumFacetRow = React.memo<AlbumRowProps>(({ item, selected, onPress }) => (
  <Pressable
    onPress={() => onPress(item.name, selected)}
    style={({ pressed }) => [
      styles.pickerRow,
      selected && styles.pickerRowSelected,
      pressed && styles.pickerRowPressed,
    ]}
  >
    <CoverArt uri={item.artworkUri} size={34} radius={8} />
    <View style={styles.pickerRowText}>
      <Text
        style={[styles.pickerRowTitle, selected && styles.pickerRowTitleSelected]}
        numberOfLines={1}
      >
        {item.name}
      </Text>
      {item.artist ? (
        <Text style={styles.pickerRowSub} numberOfLines={1}>
          {item.artist}
        </Text>
      ) : null}
    </View>
    <Text style={[styles.pickerRowCount, selected && styles.pickerRowCountSelected]}>
      {item.count}
    </Text>
    {selected ? (
      <Ionicons name="checkmark-circle" size={18} color={colors.accent} style={styles.pickerCheck} />
    ) : null}
  </Pressable>
));

interface ArtistRowProps {
  item: ArtistFacet;
  selected: boolean;
  onPress: (name: string, selected: boolean) => void;
}

const ArtistFacetRow = React.memo<ArtistRowProps>(({ item, selected, onPress }) => (
  <Pressable
    onPress={() => onPress(item.name, selected)}
    style={({ pressed }) => [
      styles.pickerRow,
      selected && styles.pickerRowSelected,
      pressed && styles.pickerRowPressed,
    ]}
  >
    {item.artworkUri ? (
      <CoverArt uri={item.artworkUri} size={34} radius={17} />
    ) : (
      <View style={styles.artistAvatarFallback}>
        <Ionicons name="person" size={16} color={colors.text2} />
      </View>
    )}
    <View style={styles.pickerRowText}>
      <Text
        style={[styles.pickerRowTitle, selected && styles.pickerRowTitleSelected]}
        numberOfLines={1}
      >
        {item.name}
      </Text>
    </View>
    <Text style={[styles.pickerRowCount, selected && styles.pickerRowCountSelected]}>
      {item.count}
    </Text>
    {selected ? (
      <Ionicons name="checkmark-circle" size={18} color={colors.accent} style={styles.pickerCheck} />
    ) : null}
  </Pressable>
));

const getPickerItemLayout = (_: unknown, index: number) => ({
  length: PICKER_ROW_H,
  offset: PICKER_ROW_H * index,
  index,
});

export const FilterSheet: React.FC<FilterSheetProps> = React.memo(
  ({ visible, mode, filter, facets, resultCount, onChange, onReset, onClose, onOpenLyricsSearch }) => {
    const { height: winH } = useWindowDimensions();
    const [mounted, setMounted] = useState(visible);
    const [tab, setTab] = useState<PickerTab>('albums');
    const [pickerQuery, setPickerQuery] = useState('');
    const [searchFocused, setSearchFocused] = useState(false);
    const anim = useRef(new Animated.Value(visible ? 1 : 0)).current;

    useEffect(() => {
      if (visible) {
        setMounted(true);
        // Если выбран артист, а альбом не выбран — сразу открываем вкладку «Артисты»
        if (filter.artist && !filter.album) setTab('artists');
        else if (filter.album) setTab('albums');
        anim.stopAnimation();
        Animated.spring(anim, {
          toValue: 1,
          damping: 24,
          stiffness: 320,
          mass: 0.9,
          useNativeDriver: true,
        }).start();
      } else {
        Keyboard.dismiss();
        anim.stopAnimation();
        Animated.timing(anim, {
          toValue: 0,
          duration: 160,
          easing: Easing.out(Easing.cubic),
          useNativeDriver: true,
        }).start(({ finished }) => {
          if (finished) {
            setMounted(false);
            setPickerQuery('');
            setSearchFocused(false);
          }
        });
      }
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [visible, anim]);

    const handleClose = useCallback(() => {
      Keyboard.dismiss();
      onClose();
    }, [onClose]);

    const handleSwitchTab = useCallback((next: PickerTab) => {
      Haptics.selectionAsync();
      setTab(next);
      setPickerQuery('');
    }, []);

    const handlePickAlbum = useCallback(
      (name: string, wasSelected: boolean) => {
        Haptics.selectionAsync();
        onChange({ album: wasSelected ? null : name });
      },
      [onChange]
    );

    const handlePickArtist = useCallback(
      (name: string, wasSelected: boolean) => {
        Haptics.selectionAsync();
        onChange({ artist: wasSelected ? null : name });
      },
      [onChange]
    );

    const normQ = pickerQuery.trim().toLowerCase();

    const filteredAlbums = useMemo(() => {
      if (!mounted) return [];
      if (!normQ) return facets.albums;
      return facets.albums.filter((a) => a.searchKey.includes(normQ));
    }, [mounted, facets.albums, normQ]);

    const filteredArtists = useMemo(() => {
      if (!mounted) return [];
      if (!normQ) return facets.artists;
      return facets.artists.filter((a) => a.searchKey.includes(normQ));
    }, [mounted, facets.artists, normQ]);

    const activeAlbumKey = filter.album ? filter.album.trim().toLowerCase() : null;
    const activeArtistKey = filter.artist ? canonicalArtistKey(filter.artist) : null;

    const renderAlbumItem = useCallback(
      ({ item }: { item: AlbumFacet }) => (
        <AlbumFacetRow item={item} selected={activeAlbumKey === item.key} onPress={handlePickAlbum} />
      ),
      [activeAlbumKey, handlePickAlbum]
    );

    const renderArtistItem = useCallback(
      ({ item }: { item: ArtistFacet }) => (
        <ArtistFacetRow item={item} selected={activeArtistKey === item.key} onPress={handlePickArtist} />
      ),
      [activeArtistKey, handlePickArtist]
    );

    const keyExtractor = useCallback((item: AlbumFacet | ArtistFacet) => item.key, []);

    const hasAnyFilter =
      filter.sort !== 'default' ||
      filter.groupByAlbum ||
      Boolean(filter.album) ||
      Boolean(filter.artist) ||
      filter.onlyWithLyrics ||
      filter.onlyWithArtwork ||
      Boolean(mode === 'tracks' && filter.searchLyrics);

    const cardScale = useMemo(
      () => anim.interpolate({ inputRange: [0, 1], outputRange: [0.96, 1] }),
      [anim]
    );
    const cardTranslateY = useMemo(
      () => anim.interpolate({ inputRange: [0, 1], outputRange: [18, 0] }),
      [anim]
    );

    if (!mounted) return null;

    const cardTargetH = Math.min(Math.round(winH * 0.84), 680);

    return (
      <View style={[StyleSheet.absoluteFill, styles.root]} pointerEvents={visible ? 'auto' : 'none'}>
        <Animated.View style={[StyleSheet.absoluteFill, styles.backdrop, { opacity: anim }]}>
          <Pressable style={StyleSheet.absoluteFill} onPress={handleClose} />
        </Animated.View>

        <KeyboardAvoidingView
          behavior={Platform.OS === 'ios' ? 'padding' : undefined}
          style={styles.kav}
          pointerEvents="box-none"
        >
          <Animated.View
            style={[
              styles.card,
              {
                height: cardTargetH,
                opacity: anim,
                transform: [{ translateY: cardTranslateY }, { scale: cardScale }],
              },
            ]}
          >
            {/* 1. Header */}
            <View style={styles.header}>
              <View style={styles.headerLeft}>
                <Text style={styles.title}>
                  {mode === 'tracks' ? 'Фильтры треков' : 'Фильтры очереди'}
                </Text>
                <View style={styles.countBadge}>
                  <Text style={styles.countBadgeText}>
                    {resultCount} {pluralTracks(resultCount)}
                  </Text>
                </View>
              </View>
              <Pressable onPress={handleClose} hitSlop={10} style={styles.closeBtn}>
                <Ionicons name="close" size={20} color={colors.text2} />
              </Pressable>
            </View>

            {/* 2–3. Сортировка и совмещаемые опции (скрываем при открытой клавиатуре поиска альбома/артиста, чтобы список и кнопки футера никогда не обрезались) */}
            {!searchFocused && (
              <>
                <View style={styles.section}>
                  <Text style={styles.sectionTitle}>Сортировка</Text>
                  <View style={styles.sortGrid}>
                {SORT_OPTIONS.map((opt) => {
                  const active = filter.sort === opt.key;
                  return (
                    <Pressable
                      key={opt.key}
                      onPress={() => {
                        Haptics.selectionAsync();
                        onChange({ sort: opt.key });
                      }}
                      style={({ pressed }) => [
                        styles.sortPill,
                        active && styles.sortPillActive,
                        pressed && styles.pressedFade,
                      ]}
                    >
                      <Ionicons
                        name={opt.icon}
                        size={14}
                        color={active ? colors.onAccent : colors.text2}
                      />
                      <Text
                        style={[styles.sortPillText, active && styles.sortPillTextActive]}
                        numberOfLines={1}
                      >
                        {opt.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>

            {/* 3. Совмещаемые опции */}
            <View style={styles.section}>
              <Text style={styles.sectionTitle}>Совмещаемые опции</Text>
              <View style={styles.optionsWrap}>
                <Pressable
                  onPress={() => {
                    Haptics.selectionAsync();
                    onChange({ groupByAlbum: !filter.groupByAlbum });
                  }}
                  style={({ pressed }) => [
                    styles.optPill,
                    filter.groupByAlbum && styles.optPillActive,
                    pressed && styles.pressedFade,
                  ]}
                >
                  <Ionicons
                    name="albums-outline"
                    size={14}
                    color={filter.groupByAlbum ? colors.onAccent : colors.text}
                  />
                  <Text
                    style={[styles.optPillText, filter.groupByAlbum && styles.optPillTextActive]}
                  >
                    По альбомам (1→N)
                  </Text>
                </Pressable>

                <Pressable
                  onPress={() => {
                    Haptics.selectionAsync();
                    onChange({ onlyWithLyrics: !filter.onlyWithLyrics });
                  }}
                  style={({ pressed }) => [
                    styles.optPill,
                    filter.onlyWithLyrics && styles.optPillActive,
                    pressed && styles.pressedFade,
                  ]}
                >
                  <Ionicons
                    name="musical-note-outline"
                    size={14}
                    color={filter.onlyWithLyrics ? colors.onAccent : colors.text}
                  />
                  <Text
                    style={[styles.optPillText, filter.onlyWithLyrics && styles.optPillTextActive]}
                  >
                    С текстом
                  </Text>
                </Pressable>

                <Pressable
                  onPress={() => {
                    Haptics.selectionAsync();
                    onChange({ onlyWithArtwork: !filter.onlyWithArtwork });
                  }}
                  style={({ pressed }) => [
                    styles.optPill,
                    filter.onlyWithArtwork && styles.optPillActive,
                    pressed && styles.pressedFade,
                  ]}
                >
                  <Ionicons
                    name="image-outline"
                    size={14}
                    color={filter.onlyWithArtwork ? colors.onAccent : colors.text}
                  />
                  <Text
                    style={[styles.optPillText, filter.onlyWithArtwork && styles.optPillTextActive]}
                  >
                    С обложкой
                  </Text>
                </Pressable>

                {mode === 'tracks' && (
                  <Pressable
                    onPress={() => {
                      Haptics.selectionAsync();
                      onChange({ searchLyrics: !filter.searchLyrics });
                    }}
                    style={({ pressed }) => [
                      styles.optPill,
                      filter.searchLyrics && styles.optPillActive,
                      pressed && styles.pressedFade,
                    ]}
                  >
                    <Ionicons
                      name="document-text-outline"
                      size={14}
                      color={filter.searchLyrics ? colors.onAccent : colors.text}
                    />
                    <Text
                      style={[styles.optPillText, filter.searchLyrics && styles.optPillTextActive]}
                    >
                      В текстах
                    </Text>
                  </Pressable>
                )}
              </View>

              {filter.sort === 'recent' && filter.groupByAlbum && (
                <Text style={styles.comboHint}>Новые альбомы сверху · треки 1→N</Text>
              )}

              {mode === 'tracks' && onOpenLyricsSearch && (
                <Pressable
                  onPress={() => {
                    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
                    handleClose();
                    onOpenLyricsSearch();
                  }}
                  style={({ pressed }) => [styles.lyricsActionRow, pressed && styles.pressedFade]}
                >
                  <Ionicons name="sparkles-outline" size={14} color={colors.accent} />
                  <Text style={styles.lyricsActionText}>Поиск фрагмента в текстах</Text>
                  <Ionicons name="arrow-forward" size={14} color={colors.text2} style={{ marginLeft: 'auto' }} />
                </Pressable>
              )}
            </View>
              </>
            )}

            {/* 4. Active Selection Strip */}
            {(filter.album || filter.artist) && (
              <View style={styles.activeStrip}>
                {filter.album && (
                  <Pressable
                    onPress={() => {
                      Haptics.selectionAsync();
                      onChange({ album: null });
                    }}
                    style={styles.selectedPill}
                  >
                    <Ionicons name="disc-outline" size={12} color={colors.onAccent} />
                    <Text style={styles.selectedPillText} numberOfLines={1}>
                      Альбом: {filter.album}
                    </Text>
                    <Ionicons name="close" size={13} color={colors.onAccent} />
                  </Pressable>
                )}
                {filter.artist && (
                  <Pressable
                    onPress={() => {
                      Haptics.selectionAsync();
                      onChange({ artist: null });
                    }}
                    style={styles.selectedPill}
                  >
                    <Ionicons name="person-outline" size={12} color={colors.onAccent} />
                    <Text style={styles.selectedPillText} numberOfLines={1}>
                      Артист: {filter.artist}
                    </Text>
                    <Ionicons name="close" size={13} color={colors.onAccent} />
                  </Pressable>
                )}
              </View>
            )}

            {/* 5. Vertical Scrollable + Searchable Picker Box */}
            <View style={styles.pickerBox}>
              <View style={styles.tabRow}>
                <Pressable
                  onPress={() => handleSwitchTab('albums')}
                  style={[styles.tabBtn, tab === 'albums' && styles.tabBtnActive]}
                >
                  <Text style={[styles.tabBtnText, tab === 'albums' && styles.tabBtnTextActive]}>
                    Альбомы ({facets.albums.length})
                  </Text>
                  {tab !== 'albums' && Boolean(filter.album) && <View style={styles.tabDot} />}
                </Pressable>
                <Pressable
                  onPress={() => handleSwitchTab('artists')}
                  style={[styles.tabBtn, tab === 'artists' && styles.tabBtnActive]}
                >
                  <Text style={[styles.tabBtnText, tab === 'artists' && styles.tabBtnTextActive]}>
                    Артисты ({facets.artists.length})
                  </Text>
                  {tab !== 'artists' && Boolean(filter.artist) && <View style={styles.tabDot} />}
                </Pressable>
              </View>

              <View style={styles.pickerSearchWrap}>
                <Ionicons name="search" size={14} color={colors.text3} />
                <TextInput
                  style={styles.pickerSearchInput}
                  placeholder={tab === 'albums' ? 'Найти альбом…' : 'Найти артиста…'}
                  placeholderTextColor={colors.text3}
                  value={pickerQuery}
                  onChangeText={setPickerQuery}
                  onFocus={() => setSearchFocused(true)}
                  onBlur={() => setSearchFocused(false)}
                  autoCorrect={false}
                  returnKeyType="search"
                  selectionColor={colors.text}
                />
                {pickerQuery.length > 0 && (
                  <Pressable onPress={() => setPickerQuery('')} hitSlop={8}>
                    <Ionicons name="close-circle" size={16} color={colors.text3} />
                  </Pressable>
                )}
              </View>

              {tab === 'albums' ? (
                <FlatList
                  data={filteredAlbums}
                  keyExtractor={keyExtractor}
                  renderItem={renderAlbumItem}
                  getItemLayout={getPickerItemLayout}
                  initialNumToRender={10}
                  maxToRenderPerBatch={10}
                  windowSize={5}
                  keyboardShouldPersistTaps="handled"
                  showsVerticalScrollIndicator={true}
                  extraData={activeAlbumKey}
                  ListEmptyComponent={
                    <View style={styles.pickerEmpty}>
                      <Text style={styles.pickerEmptyText}>
                        {normQ ? 'Альбомы не найдены' : 'Нет альбомов'}
                      </Text>
                    </View>
                  }
                />
              ) : (
                <FlatList
                  data={filteredArtists}
                  keyExtractor={keyExtractor}
                  renderItem={renderArtistItem}
                  getItemLayout={getPickerItemLayout}
                  initialNumToRender={10}
                  maxToRenderPerBatch={10}
                  windowSize={5}
                  keyboardShouldPersistTaps="handled"
                  showsVerticalScrollIndicator={true}
                  extraData={activeArtistKey}
                  ListEmptyComponent={
                    <View style={styles.pickerEmpty}>
                      <Text style={styles.pickerEmptyText}>
                        {normQ ? 'Артисты не найдены' : 'Нет артистов'}
                      </Text>
                    </View>
                  }
                />
              )}
            </View>

            {/* 6. Footer */}
            <View style={styles.footer}>
              {hasAnyFilter && (
                <Pressable
                  onPress={() => {
                    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
                    onReset();
                  }}
                  style={({ pressed }) => [styles.footerResetBtn, pressed && styles.pressedFade]}
                >
                  <Text style={styles.footerResetText}>Сбросить всё</Text>
                </Pressable>
              )}
              <Pressable
                onPress={handleClose}
                style={({ pressed }) => [styles.footerDoneBtn, pressed && styles.pressedFade]}
              >
                <Text style={styles.footerDoneText}>Готово</Text>
              </Pressable>
            </View>
          </Animated.View>
        </KeyboardAvoidingView>
      </View>
    );
  }
);

const styles = StyleSheet.create({
  root: {
    zIndex: 200,
    elevation: 40,
  },
  backdrop: {
    backgroundColor: 'rgba(0, 0, 0, 0.62)',
  },
  kav: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    paddingHorizontal: 14,
    paddingVertical: 24,
  },
  card: {
    width: '100%',
    maxWidth: 420,
    maxHeight: '84%',
    flexShrink: 1,
    backgroundColor: 'rgba(20, 20, 25, 0.97)',
    borderWidth: 1,
    borderColor: colors.strokeGlass,
    borderRadius: 26,
    overflow: 'hidden',
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 18 },
    shadowOpacity: 0.55,
    shadowRadius: 28,
    elevation: 24,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingTop: 14,
    paddingBottom: 10,
  },
  headerLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    flex: 1,
  },
  title: {
    ...type.headline,
    fontSize: 17,
    fontWeight: '700',
    color: colors.text,
  },
  countBadge: {
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 999,
    backgroundColor: 'rgba(255, 255, 255, 0.09)',
  },
  countBadgeText: {
    ...type.caption,
    fontSize: 11,
    fontWeight: '600',
    color: colors.text2,
  },
  closeBtn: {
    width: 30,
    height: 30,
    borderRadius: 15,
    backgroundColor: 'rgba(255, 255, 255, 0.08)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  section: {
    paddingHorizontal: 14,
    paddingBottom: 10,
  },
  sectionTitle: {
    ...type.caption,
    fontSize: 10.5,
    fontWeight: '700',
    color: colors.text3,
    textTransform: 'uppercase',
    letterSpacing: 0.6,
    marginBottom: 6,
    paddingHorizontal: 2,
  },
  sortGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
  },
  sortPill: {
    width: '48.8%',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 10,
    height: 36,
    borderRadius: 12,
    backgroundColor: 'rgba(255, 255, 255, 0.07)',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.08)',
  },
  sortPillActive: {
    backgroundColor: colors.accent,
    borderColor: colors.accent,
  },
  sortPillText: {
    ...type.caption,
    fontSize: 12.5,
    fontWeight: '600',
    color: colors.text,
    flex: 1,
  },
  sortPillTextActive: {
    color: colors.onAccent,
    fontWeight: '700',
  },
  optionsWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
  },
  optPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 11,
    height: 32,
    borderRadius: 999,
    backgroundColor: 'rgba(255, 255, 255, 0.07)',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.1)',
  },
  optPillActive: {
    backgroundColor: colors.accent,
    borderColor: colors.accent,
  },
  optPillText: {
    ...type.caption,
    fontSize: 12,
    fontWeight: '600',
    color: colors.text,
  },
  optPillTextActive: {
    color: colors.onAccent,
    fontWeight: '700',
  },
  comboHint: {
    ...type.caption,
    fontSize: 11,
    color: colors.text2,
    marginTop: 6,
    paddingHorizontal: 2,
  },
  lyricsActionRow: {
    marginTop: 8,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
    paddingHorizontal: 11,
    height: 34,
    borderRadius: 11,
    backgroundColor: 'rgba(255, 255, 255, 0.06)',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.1)',
  },
  lyricsActionText: {
    ...type.caption,
    fontSize: 12.5,
    fontWeight: '600',
    color: colors.text,
  },
  activeStrip: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
    paddingHorizontal: 14,
    paddingBottom: 8,
  },
  selectedPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 999,
    backgroundColor: colors.accent,
    maxWidth: '100%',
  },
  selectedPillText: {
    ...type.caption,
    fontSize: 11.5,
    fontWeight: '700',
    color: colors.onAccent,
    maxWidth: 220,
  },
  pickerBox: {
    flex: 1,
    minHeight: 96,
    marginHorizontal: 14,
    backgroundColor: 'rgba(255, 255, 255, 0.045)',
    borderRadius: 18,
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.08)',
    overflow: 'hidden',
  },
  tabRow: {
    flexDirection: 'row',
    padding: 4,
    gap: 4,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: 'rgba(255, 255, 255, 0.08)',
  },
  tabBtn: {
    flex: 1,
    height: 32,
    borderRadius: 12,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
  },
  tabBtnActive: {
    backgroundColor: 'rgba(255, 255, 255, 0.13)',
  },
  tabBtnText: {
    ...type.caption,
    fontSize: 12.5,
    fontWeight: '600',
    color: colors.text2,
  },
  tabBtnTextActive: {
    color: colors.text,
    fontWeight: '700',
  },
  tabDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    backgroundColor: colors.accent,
  },
  pickerSearchWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginHorizontal: 8,
    marginVertical: 7,
    paddingHorizontal: 10,
    height: 34,
    borderRadius: 10,
    backgroundColor: 'rgba(255, 255, 255, 0.06)',
  },
  pickerSearchInput: {
    flex: 1,
    color: colors.text,
    fontSize: 13.5,
    paddingVertical: 0,
  },
  pickerRow: {
    height: PICKER_ROW_H,
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 10,
    gap: 10,
  },
  pickerRowSelected: {
    backgroundColor: 'rgba(255, 255, 255, 0.11)',
  },
  pickerRowPressed: {
    backgroundColor: 'rgba(255, 255, 255, 0.07)',
  },
  pickerRowText: {
    flex: 1,
    justifyContent: 'center',
  },
  pickerRowTitle: {
    ...type.body,
    fontSize: 13.5,
    fontWeight: '500',
    color: colors.text,
  },
  pickerRowTitleSelected: {
    fontWeight: '700',
    color: colors.accent,
  },
  pickerRowSub: {
    ...type.caption,
    fontSize: 11,
    color: colors.text3,
    marginTop: 1,
  },
  pickerRowCount: {
    ...type.mono,
    fontSize: 11.5,
    color: colors.text3,
  },
  pickerRowCountSelected: {
    color: colors.text,
    fontWeight: '700',
  },
  pickerCheck: {
    marginLeft: 2,
  },
  artistAvatarFallback: {
    width: 34,
    height: 34,
    borderRadius: 17,
    backgroundColor: 'rgba(255, 255, 255, 0.09)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  pickerEmpty: {
    paddingVertical: 32,
    alignItems: 'center',
    justifyContent: 'center',
  },
  pickerEmptyText: {
    ...type.caption,
    fontSize: 13,
    color: colors.text3,
  },
  footer: {
    flexDirection: 'row',
    gap: 10,
    paddingHorizontal: 14,
    paddingVertical: 12,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: 'rgba(255, 255, 255, 0.08)',
  },
  footerResetBtn: {
    flex: 1,
    height: 40,
    borderRadius: 14,
    backgroundColor: 'rgba(255, 255, 255, 0.09)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  footerResetText: {
    ...type.caption,
    fontSize: 13.5,
    fontWeight: '700',
    color: colors.text2,
  },
  footerDoneBtn: {
    flex: 1,
    height: 40,
    borderRadius: 14,
    backgroundColor: colors.accent,
    alignItems: 'center',
    justifyContent: 'center',
  },
  footerDoneText: {
    ...type.caption,
    fontSize: 13.5,
    fontWeight: '700',
    color: colors.onAccent,
  },
  pressedFade: {
    opacity: 0.78,
  },
});
