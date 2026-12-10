import React, { useEffect, useRef, useState } from 'react';
import { Animated, StyleSheet, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { colors } from '../theme';
import { TrackFile } from '../types';
import { getArtistAvatar, getCachedArtistAvatar } from '../services/artistAvatars';

interface Props {
  artist: string;
  tracks?: TrackFile[];
  size?: number;
}

export const ArtistAvatar: React.FC<Props> = React.memo(({ artist, tracks, size = 44 }) => {
  const [uri, setUri] = useState<string | null>(() => getCachedArtistAvatar(artist));
  const fadeAnim = useRef(new Animated.Value(uri ? 1 : 0)).current;
  const loadedRef = useRef(Boolean(uri));
  const tracksRef = useRef(tracks);
  tracksRef.current = tracks;

  useEffect(() => {
    let active = true;
    const cached = getCachedArtistAvatar(artist);
    if (cached) {
      loadedRef.current = true;
      setUri(cached);
      fadeAnim.setValue(1);
      return;
    }

    loadedRef.current = false;
    setUri(null);
    fadeAnim.setValue(0);

    getArtistAvatar(artist, tracksRef.current).then((res) => {
      if (active && res) {
        setUri(res);
      }
    });

    return () => {
      active = false;
    };
  }, [artist, fadeAnim]);

  const handleImageLoad = () => {
    if (loadedRef.current) {
      fadeAnim.setValue(1);
      return;
    }
    loadedRef.current = true;
    Animated.timing(fadeAnim, {
      toValue: 1,
      duration: 260,
      useNativeDriver: true,
    }).start();
  };

  const rad = size / 2;

  return (
    <View style={[styles.avatarWrap, { width: size, height: size, borderRadius: rad }]}>
      {/* Плейсхолдер: матовое стекло + силуэт */}
      <View style={[StyleSheet.absoluteFill, styles.avatarPlaceholder]}>
        <Ionicons name="person" size={Math.round(size * 0.44)} color={colors.accent} />
      </View>
      {/* Плавное проявление официального фото поверх плейсхолдера после фактической загрузки */}
      {uri ? (
        <Animated.Image
          source={{ uri }}
          style={[StyleSheet.absoluteFill, { opacity: fadeAnim, borderRadius: rad }]}
          resizeMode="cover"
          onLoad={handleImageLoad}
          onError={() => {
            loadedRef.current = false;
            fadeAnim.setValue(0);
            setUri(null);
          }}
        />
      ) : null}
    </View>
  );
});

const styles = StyleSheet.create({
  avatarWrap: {
    overflow: 'hidden',
    backgroundColor: 'rgba(255, 255, 255, 0.08)',
    marginRight: 12,
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.16)',
  },
  avatarPlaceholder: {
    alignItems: 'center',
    justifyContent: 'center',
  },
});
