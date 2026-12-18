import React, { useEffect, useRef, useState } from 'react';
import { Image, StyleSheet, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { colors } from '../theme';
import { TrackFile } from '../types';
import {
  getArtistAvatar,
  getCachedArtistAvatar,
  invalidateArtistAvatar,
  isAvatarStale,
  refreshArtistAvatarIfStale,
} from '../services/artistAvatars';
import { useNetworkSettings } from '../services/networkAccess';

interface Props {
  artist: string;
  tracks?: TrackFile[];
  size?: number;
}

export const ArtistAvatar: React.FC<Props> = React.memo(({ artist, tracks, size = 44 }) => {
  const network = useNetworkSettings();
  const [uri, setUri] = useState<string | null>(() => getCachedArtistAvatar(artist));
  const [failed, setFailed] = useState(false);
  const retriedRef = useRef(false);
  const mountedRef = useRef(true);
  const tracksRef = useRef(tracks);
  tracksRef.current = tracks;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    let active = true;
    retriedRef.current = false;
    setFailed(false);

    const cached = getCachedArtistAvatar(artist);
    if (cached) {
      setUri(cached);
      // Если в кэше только remote URL или с последнего обновления прошло > 12 часов — тихо обновляем в фоне
      if (cached.startsWith('http')) {
        getArtistAvatar(artist, tracksRef.current).then((local) => {
          if (active && local && local !== cached) {
            setFailed(false);
            setUri(local);
          }
        });
      } else if (isAvatarStale(artist)) {
        refreshArtistAvatarIfStale(artist, tracksRef.current).then((updated) => {
          if (active && updated && updated !== cached) {
            setFailed(false);
            setUri(updated);
          }
        });
      }
      return () => {
        active = false;
      };
    }

    setUri(null);
    getArtistAvatar(artist, tracksRef.current).then((res) => {
      if (!active) return;
      if (res) {
        setFailed(false);
        setUri(res);
        if (isAvatarStale(artist)) {
          refreshArtistAvatarIfStale(artist, tracksRef.current).then((updated) => {
            if (active && updated && updated !== res) {
              setFailed(false);
              setUri(updated);
            }
          });
        }
      }
    });

    return () => {
      active = false;
    };
  }, [artist, network.internetAccessEnabled]);

  const handleError = () => {
    const latest = getCachedArtistAvatar(artist);
    if (latest && latest !== uri) {
      setFailed(false);
      setUri(latest);
      return;
    }
    if (!retriedRef.current) {
      retriedRef.current = true;
      invalidateArtistAvatar(artist);
      setUri(null);
      getArtistAvatar(artist, tracksRef.current).then((res) => {
        if (!mountedRef.current) return;
        if (res) {
          setFailed(false);
          setUri(res);
        } else {
          setFailed(true);
        }
      });
      return;
    }
    setFailed(true);
    setUri(null);
  };

  const rad = size / 2;

  return (
    <View style={[styles.avatarWrap, { width: size, height: size, borderRadius: rad }]}>
      <View style={[StyleSheet.absoluteFill, styles.avatarPlaceholder]}>
        <Ionicons name="person" size={Math.round(size * 0.44)} color={colors.accent} />
      </View>
      {uri && !failed ? (
        <Image
          key={uri}
          source={{ uri }}
          style={{ width: size, height: size, borderRadius: rad }}
          resizeMode="cover"
          fadeDuration={150}
          onError={handleError}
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
