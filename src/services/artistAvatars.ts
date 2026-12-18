import * as FileSystem from 'expo-file-system/legacy';
import { DATA_DIR, ensureDataDir } from './library';
import { TrackFile } from '../types';
import { splitArtists } from './queueOrder';
import { isInternetAccessEnabled } from './networkAccess';

function encodeFileUri(uri: string): string {
  if (!uri.startsWith('file://')) return uri;
  return uri.replace(/ /g, '%20');
}

const SAFE_DATA_DIR = encodeFileUri(DATA_DIR);
const AVATARS_FILE = `${SAFE_DATA_DIR}artist_avatars_v10.json`;
const LEGACY_AVATARS_FILE = `${SAFE_DATA_DIR}artist_avatars_v9.json`;
const AVATARS_IMG_DIR = `${SAFE_DATA_DIR}artist_avatars/`;
/** Обновляем аватарки артистов раз в 12 часов из официальных источников */
const REFRESH_TTL_MS = 12 * 60 * 60 * 1000;

interface AvatarCacheEntry {
  uri: string;
  remoteUrl?: string;
  updatedAt: number;
}

const SAFARI_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';

// Официальные проверенные портреты артистов (мгновенная загрузка)
const VERIFIED_ARTIST_AVATARS: Record<string, string> = {
  nextime:
    'https://is1-ssl.mzstatic.com/image/thumb/AMCArtistImages221/v4/e5/09/a9/e509a98a-a348-a788-9027-51fcad5601e8/file_cropped.png/500x500bb.jpg',
  'даник':
    'https://is1-ssl.mzstatic.com/image/thumb/Features221/v4/4d/eb/9a/4deb9ac1-01bc-48b2-1238-b236f0bc2662/mzl.wrxngoxa.jpg/500x500bb.jpg',
  mildix:
    'https://is1-ssl.mzstatic.com/image/thumb/AMCArtistImages221/v4/f4/93/9f/f4939f40-ca24-1bc9-c887-029c3c540605/file_cropped.png/500x500bb.jpg',
  morgenshtern:
    'https://is1-ssl.mzstatic.com/image/thumb/AMCArtistImages211/v4/73/2d/a0/732da044-3496-a11c-b6ec-f3f493e9abda/ami-identity-f74de44858acf4e46cf73df69aa7c4f8-2026-08-31T19-01-28.637Z_cropped.png/500x500bb.jpg',
};

// В памяти кэш: нормализованное имя артиста -> запись с локальным URI, исходным URL и временем обновления
const memoryCache = new Map<string, AvatarCacheEntry>();
const failedAt = new Map<string, number>();
const FAIL_TTL_MS = 45_000;

let isLoaded = false;
let initPromise: Promise<void> | null = null;
const inFlight = new Map<string, Promise<string | null>>();
const refreshInFlight = new Map<string, Promise<string | null>>();
let saveTimer: ReturnType<typeof setTimeout> | null = null;

function hashStr(s: string): string {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16);
}

function primaryArtistName(artist: string): string {
  if (!artist) return '';
  const trimmed = artist.trim();
  if (/^ac\/dc$/i.test(trimmed)) return 'AC/DC';
  return trimmed.split(/[\/,&]|(?:\b(?:feat|ft)\.?\b)/i)[0].trim();
}

function normalizeArtist(artist: string): string {
  return primaryArtistName(artist).toLowerCase();
}

function normCompare(s: string): string {
  return s
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[\u2018\u2019'`"«»()\[\]]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function cleanTrackTitle(title: string): string {
  return title
    .replace(/\s*[\(\[](?:feat\.?|ft\.?|prod\.?|slowed|reverb|speed\s*up|remix|official|audio|video).*?[\)\]]/gi, '')
    .trim();
}

function titlesOverlap(a: string, b: string): boolean {
  const na = normCompare(cleanTrackTitle(a));
  const nb = normCompare(cleanTrackTitle(b));
  if (!na || !nb) return false;
  if (na === nb || na.includes(nb) || nb.includes(na)) return true;
  const wordsA = na.split(' ').filter((w) => w.length >= 2);
  const wordsB = new Set(nb.split(' ').filter((w) => w.length >= 2));
  if (wordsA.length === 0 || wordsB.size === 0) return false;
  let hits = 0;
  for (const w of wordsA) if (wordsB.has(w)) hits++;
  return hits / Math.min(wordsA.length, wordsB.size) >= 0.5;
}

/**
 * Строгая проверка URL портрета артиста:
 * пропускает Deezer, Apple Music (AMCArtistImages / Features), Spotify CDN (i.scdn.co),
 * Fanart.tv (assets.fanart.tv), TheAudioDB, Genius и Wikimedia;
 * отсекает обложки треков (/image/thumb/Music...) и заглушки.
 */
function isValidArtistPortraitUrl(url: string | undefined | null): url is string {
  if (!url || typeof url !== 'string') return false;
  if (url.startsWith('file://')) return true;
  if (!url.startsWith('http')) return false;
  const lower = url.toLowerCase();

  if (
    lower.includes('default_avatar') ||
    lower.includes('apple-music-share') ||
    lower.includes('default_') ||
    lower.includes('placeholder')
  ) {
    return false;
  }

  // 1. Deezer CDN
  if (lower.includes('dzcdn.net') || lower.includes('deezer.com')) {
    if (
      lower.includes('2e018122cb56986277102d2041a592c8') ||
      lower.includes('/images/artist//') ||
      lower.includes('/images/cover/') ||
      !lower.includes('/images/artist/')
    ) {
      return false;
    }
    return true;
  }

  // 2. Apple Music CDN: только портреты артистов, никогда не обложки релизов
  if (lower.includes('mzstatic.com')) {
    if (
      lower.includes('/image/thumb/music') ||
      lower.includes('/image/thumb/video') ||
      lower.includes('/image/thumb/purple')
    ) {
      return false;
    }
    return lower.includes('amcartistimages') || lower.includes('/image/thumb/features');
  }

  // 3. Spotify CDN
  if (lower.includes('i.scdn.co/image/')) {
    return true;
  }

  // 4. Fanart.tv & TheAudioDB
  if (
    lower.includes('assets.fanart.tv') ||
    lower.includes('theaudiodb.com') ||
    lower.includes('r2.theaudiodb.com')
  ) {
    return true;
  }

  // 5. Genius CDN (fallback)
  if (lower.includes('genius.com') || lower.includes('rapgenius.com')) {
    return !lower.includes('default_avatar') && !lower.includes('assets.genius.com/images/default');
  }

  // Wikimedia / Wikipedia
  if (lower.includes('upload.wikimedia.org')) {
    return !lower.endsWith('.svg') && !lower.includes('disambig') && !lower.includes('question_book');
  }

  return false;
}

function normalizeApplePortraitSize(url: string): string {
  const clean = url.replace(/\\\//g, '/').split(/[?#]/)[0];
  if (/\/(\d+x\d+|\{w\}x\{h\})[^/]*\.(jpg|jpeg|png|webp)$/i.test(clean)) {
    return clean.replace(/\/(\d+x\d+|\{w\}x\{h\})[^/]*\.(jpg|jpeg|png|webp)$/i, '/1000x1000bb.jpg');
  }
  if (/\.(jpg|jpeg|png|webp)$/i.test(clean)) {
    return `${clean}/1000x1000bb.jpg`;
  }
  return clean;
}

function findArtistTracks(artistNorm: string, tracks?: TrackFile[]): TrackFile[] {
  if (!tracks || tracks.length === 0) return [];
  return tracks.filter(
    (t) =>
      normalizeArtist(t.artist) === artistNorm ||
      splitArtists(t.artist).some((a) => a.trim().toLowerCase() === artistNorm)
  );
}

async function fetchWithTimeout(
  url: string,
  timeoutMs = 6500,
  headers?: Record<string, string>,
  init?: Omit<RequestInit, 'headers' | 'signal'>
): Promise<Response> {
  const ctrl = new AbortController();
  const timeout = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, headers, signal: ctrl.signal });
  } finally {
    clearTimeout(timeout);
  }
}

const B64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
function toBase64(input: string): string {
  if (typeof globalThis.btoa === 'function') {
    return globalThis.btoa(input);
  }
  let out = '';
  for (let i = 0; i < input.length; i += 3) {
    const a = input.charCodeAt(i);
    const b = i + 1 < input.length ? input.charCodeAt(i + 1) : 0;
    const c = i + 2 < input.length ? input.charCodeAt(i + 2) : 0;
    const n = (a << 16) | (b << 8) | c;
    out += B64_CHARS[(n >> 18) & 63];
    out += B64_CHARS[(n >> 12) & 63];
    out += i + 1 < input.length ? B64_CHARS[(n >> 6) & 63] : '=';
    out += i + 2 < input.length ? B64_CHARS[n & 63] : '=';
  }
  return out;
}

/**
 * Скачивает портрет локально в artist_avatars/<hash>.jpg с таймаутом 6 сек и проверкой целостности.
 * Возвращает корректно percent-encoded `file://` URI (без сырых пробелов в Application%20Support —
 * иначе iOS <Image> возвращает nil из [NSURL URLWithString:] и показывает заглушку!),
 * либо `null`, если CDN недоступен / заблокирован (чтобы перейти к следующему источнику).
 */
async function cachePortraitLocally(
  norm: string,
  remoteUrl: string,
  prevLocalUri?: string
): Promise<string | null> {
  const ext = /\.png(?:$|[?#])/i.test(remoteUrl) ? 'png' : 'jpg';
  const localPath = `${AVATARS_IMG_DIR}art_${hashStr(norm)}_${Date.now()}.${ext}`;
  let resumable: FileSystem.DownloadResumable | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  try {
    await ensureDataDir();
    const dirInfo = await FileSystem.getInfoAsync(AVATARS_IMG_DIR);
    if (!dirInfo.exists) {
      await FileSystem.makeDirectoryAsync(AVATARS_IMG_DIR, { intermediates: true });
    }

    resumable = FileSystem.createDownloadResumable(remoteUrl, localPath, {
      headers: {
        'User-Agent': SAFARI_UA,
        Accept: 'image/*,*/*;q=0.8',
      },
    });

    const downloadPromise = resumable.downloadAsync();
    const timeoutPromise = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        resumable?.cancelAsync().catch(() => {});
        resolve(null);
      }, 6500);
    });

    const res = await Promise.race([downloadPromise, timeoutPromise]);
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }

    if (res && res.status >= 200 && res.status < 300) {
      const ct = (res.headers?.['content-type'] || res.headers?.['Content-Type'] || '').toLowerCase();
      if (ct && (ct.includes('text/html') || ct.includes('application/json'))) {
        await FileSystem.deleteAsync(localPath, { idempotent: true }).catch(() => {});
        return null;
      }
      const savedUri = encodeFileUri(res.uri || localPath);
      const info = await FileSystem.getInfoAsync(savedUri);
      if (info.exists && 'size' in info && (info.size ?? 0) > 1024) {
        if (prevLocalUri && prevLocalUri.startsWith('file://') && prevLocalUri !== savedUri) {
          FileSystem.deleteAsync(prevLocalUri, { idempotent: true }).catch(() => {});
        }
        return savedUri;
      }
    }
    await FileSystem.deleteAsync(localPath, { idempotent: true }).catch(() => {});
  } catch {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    await FileSystem.deleteAsync(localPath, { idempotent: true }).catch(() => {});
  }
  return null;
}

/**
 * 1. Deezer API (1000x1000 picture_xl, без авторизации, быстрый JSON)
 * Сначала проверяем по реальным трекам артиста из библиотеки (исключает тёзок), затем по точному имени.
 */
async function findDeezerArtistPortrait(clean: string, sampleTitles: string[] = []): Promise<string | null> {
  const cleanNorm = normCompare(clean);

  for (const sampleTitle of sampleTitles.slice(0, 2)) {
    try {
      const q = `${clean} ${cleanTrackTitle(sampleTitle)}`;
      const trackUrl = `https://api.deezer.com/search?q=${encodeURIComponent(q)}&limit=8`;
      const res = await fetchWithTimeout(trackUrl, 4500);
      if (res.ok) {
        const json = await res.json();
        const list: any[] = json?.data || [];
        const hit = list.find(
          (item) =>
            item?.artist?.name &&
            normCompare(item.artist.name) === cleanNorm &&
            item?.title &&
            titlesOverlap(item.title, sampleTitle)
        );
        const pic = hit?.artist?.picture_xl || hit?.artist?.picture_big || hit?.artist?.picture_medium;
        if (isValidArtistPortraitUrl(pic)) return pic;
      }
    } catch {
      // ignore
    }
  }

  try {
    const deezerUrl = `https://api.deezer.com/search/artist?q=${encodeURIComponent(clean)}&limit=15`;
    const res = await fetchWithTimeout(deezerUrl, 4500);
    if (res.ok) {
      const json = await res.json();
      const list: any[] = json?.data || [];
      const exactMatches = list
        .filter((item) => item?.name && normCompare(item.name) === cleanNorm)
        .sort((a, b) => (Number(b?.nb_fan) || 0) - (Number(a?.nb_fan) || 0));
      for (const item of exactMatches) {
        const pic = item?.picture_xl || item?.picture_big || item?.picture_medium;
        if (isValidArtistPortraitUrl(pic)) return pic;
      }
    }
  } catch {
    // ignore
  }

  return null;
}

/**
 * 2. Apple Music (iTunes Search + AMCArtistImages / og:image, до 1000x1000, без авторизации)
 */
async function extractAppleMusicPortrait(artistLinkUrl: string): Promise<string | null> {
  try {
    const res = await fetchWithTimeout(artistLinkUrl, 7000, {
      'User-Agent': SAFARI_UA,
      'Accept-Language': 'ru-RU,ru;q=0.9,en-US;q=0.8,en;q=0.7',
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    });
    if (!res.ok) return null;
    const html = (await res.text()).replace(/\\\//g, '/');

    // Сначала og:image — это гарантированно портрет именно этого артиста (а не похожих артистов ниже по странице)
    const ogMatch =
      html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i) ||
      html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i);
    if (ogMatch?.[1]) {
      const candidate = normalizeApplePortraitSize(ogMatch[1]);
      if (isValidArtistPortraitUrl(candidate)) return candidate;
    }

    // Жадный матч до закрывающей кавычки/пробела (внутри URL часто есть file_cropped.png/1000x1000bb.jpg)
    const amcMatches = html.match(
      /https:\/\/is\d+-ssl\.mzstatic\.com\/image\/thumb\/AMCArtistImages\d*\/[^"'\s<>\\]+/gi
    );
    if (amcMatches) {
      for (const m of amcMatches) {
        const candidate = normalizeApplePortraitSize(m);
        if (isValidArtistPortraitUrl(candidate)) return candidate;
      }
    }

    const featMatch = html.match(
      /https:\/\/is\d+-ssl\.mzstatic\.com\/image\/thumb\/Features\d*\/[^"'\s<>\\]+/i
    );
    if (featMatch?.[0]) {
      const candidate = normalizeApplePortraitSize(featMatch[0]);
      if (isValidArtistPortraitUrl(candidate)) return candidate;
    }
  } catch {
    // ignore
  }
  return null;
}

async function findAppleArtistUrl(clean: string, sampleTitles: string[] = []): Promise<string | undefined> {
  const cleanNorm = normCompare(clean);
  const countries = ['RU', 'US'] as const;

  for (const sampleTitle of sampleTitles.slice(0, 2)) {
    const cleanedTitle = cleanTrackTitle(sampleTitle);
    const songResults = await Promise.all(
      countries.map(async (country): Promise<string | undefined> => {
        try {
          const songUrl = `https://itunes.apple.com/search?term=${encodeURIComponent(`${clean} ${cleanedTitle}`)}&entity=song&country=${country}&limit=8`;
          const songRes = await fetchWithTimeout(songUrl, 5000);
          if (!songRes.ok) return undefined;
          const songData = await songRes.json();
          const songs: any[] = songData?.results || [];
          const exactBoth = songs.find(
            (s) =>
              s.artistName &&
              normCompare(s.artistName) === cleanNorm &&
              s.trackName &&
              titlesOverlap(s.trackName, sampleTitle) &&
              s.artistViewUrl
          );
          return exactBoth?.artistViewUrl;
        } catch {
          return undefined;
        }
      })
    );
    const matchedSongArtist = songResults.find(Boolean);
    if (matchedSongArtist) return matchedSongArtist;
  }

  const artistResults = await Promise.all(
    countries.map(async (country): Promise<string | undefined> => {
      try {
        const itunesUrl = `https://itunes.apple.com/search?term=${encodeURIComponent(clean)}&entity=musicArtist&country=${country}&limit=10`;
        const res = await fetchWithTimeout(itunesUrl, 5500);
        if (!res.ok) return undefined;
        const data = await res.json();
        const results: any[] = data?.results || [];
        const exactMatches = results.filter(
          (r) => r.artistName && normCompare(r.artistName) === cleanNorm && r.artistLinkUrl
        );
        if (exactMatches.length === 0) return undefined;
        const match = exactMatches.find((r) => r.artistName.trim() === clean) || exactMatches[0];
        return match?.artistLinkUrl;
      } catch {
        return undefined;
      }
    })
  );

  return artistResults.find(Boolean);
}

async function findAppleMusicPortrait(clean: string, sampleTitles: string[] = []): Promise<string | null> {
  const link = await findAppleArtistUrl(clean, sampleTitles);
  return link ? extractAppleMusicPortrait(link) : null;
}

/**
 * 3. Spotify Web API (~640x640, Client Credentials OAuth через EXPO_PUBLIC_SPOTIFY_CLIENT_ID / SECRET)
 */
let spotifyToken: string | null = null;
let spotifyTokenExpiresAt = 0;
let spotifyTokenPromise: Promise<string | null> | null = null;

async function getSpotifyAccessToken(): Promise<string | null> {
  const clientId = process.env.EXPO_PUBLIC_SPOTIFY_CLIENT_ID?.trim();
  const clientSecret = process.env.EXPO_PUBLIC_SPOTIFY_CLIENT_SECRET?.trim();
  if (!clientId || !clientSecret) return null;

  const now = Date.now();
  if (spotifyToken && now < spotifyTokenExpiresAt) return spotifyToken;
  if (spotifyTokenPromise) return spotifyTokenPromise;

  spotifyTokenPromise = (async () => {
    try {
      const auth = toBase64(`${clientId}:${clientSecret}`);
      const res = await fetchWithTimeout(
        'https://accounts.spotify.com/api/token',
        5500,
        {
          Authorization: `Basic ${auth}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        {
          method: 'POST',
          body: 'grant_type=client_credentials',
        }
      );
      if (!res.ok) return null;
      const json = await res.json();
      if (typeof json?.access_token === 'string' && json.access_token.length > 0) {
        const ttlSec = Math.max(60, Number(json.expires_in) || 3600);
        spotifyToken = json.access_token;
        spotifyTokenExpiresAt = Date.now() + (ttlSec - 60) * 1000;
        return spotifyToken;
      }
    } catch {
      // ignore
    }
    return null;
  })().finally(() => {
    spotifyTokenPromise = null;
  });

  return spotifyTokenPromise;
}

async function findSpotifyArtistPortrait(clean: string, sampleTitle?: string): Promise<string | null> {
  const token = await getSpotifyAccessToken();
  if (!token) return null;

  const cleanNorm = normCompare(clean);
  const authHeaders = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/json',
  };

  // 1. Сначала точный поиск по паре "артист + реальный трек из библиотеки" -> точный artist.id (100% без путаницы тёзок)
  if (sampleTitle) {
    try {
      const cleanedTitle = cleanTrackTitle(sampleTitle);
      const q = `${clean} ${cleanedTitle}`.trim();
      const trackUrl = `https://api.spotify.com/v1/search?q=${encodeURIComponent(q)}&type=track&limit=8`;
      const res = await fetchWithTimeout(trackUrl, 5500, authHeaders);
      if (res.status === 401) {
        spotifyToken = null;
        spotifyTokenExpiresAt = 0;
        return null;
      }
      if (res.ok) {
        const json = await res.json();
        const tracks: any[] = json?.tracks?.items || [];
        let matchedArtistId: string | null = null;
        for (const tr of tracks) {
          if (!tr?.name || !titlesOverlap(tr.name, sampleTitle)) continue;
          const artists: any[] = tr?.artists || [];
          const hit = artists.find((a) => a?.id && a?.name && normCompare(a.name) === cleanNorm);
          if (hit?.id) {
            matchedArtistId = hit.id;
            break;
          }
        }
        if (matchedArtistId) {
          const artRes = await fetchWithTimeout(
            `https://api.spotify.com/v1/artists/${encodeURIComponent(matchedArtistId)}`,
            5500,
            authHeaders
          );
          if (artRes.ok) {
            const artJson = await artRes.json();
            const pic = artJson?.images?.[0]?.url;
            if (isValidArtistPortraitUrl(pic)) return pic;
          }
        }
      }
    } catch {
      // ignore and fall through to artist search
    }
  }

  // 2. Поиск напрямую по имени артиста (сортировка по followers / popularity)
  try {
    const url = `https://api.spotify.com/v1/search?q=${encodeURIComponent(clean)}&type=artist&limit=10`;
    const res = await fetchWithTimeout(url, 5500, authHeaders);
    if (res.status === 401) {
      spotifyToken = null;
      spotifyTokenExpiresAt = 0;
      return null;
    }
    if (!res.ok) return null;
    const json = await res.json();
    const items: any[] = json?.artists?.items || [];
    const exactMatches = items
      .filter((item) => item?.name && normCompare(item.name) === cleanNorm && Array.isArray(item.images) && item.images.length > 0)
      .sort(
        (a, b) =>
          (Number(b?.followers?.total) || 0) - (Number(a?.followers?.total) || 0) ||
          (Number(b?.popularity) || 0) - (Number(a?.popularity) || 0)
      );
    for (const item of exactMatches) {
      const pic = item.images[0]?.url;
      if (isValidArtistPortraitUrl(pic)) return pic;
    }
  } catch {
    // ignore
  }
  return null;
}

/**
 * 4. Fanart.tv / TheAudioDB (1000x1000+, бесплатный API-ключ)
 */
async function resolveMusicBrainzId(clean: string): Promise<string | null> {
  const cleanNorm = normCompare(clean);
  try {
    const url = `https://musicbrainz.org/ws/2/artist/?query=artist:${encodeURIComponent(`"${clean}"`)}&fmt=json&limit=5`;
    const res = await fetchWithTimeout(url, 5000, {
      'User-Agent': 'WouFY/1.4 (https://woufy.no)',
      Accept: 'application/json',
    });
    if (!res.ok) return null;
    const json = await res.json();
    const artists: any[] = json?.artists || [];
    const exact = artists.find((a) => a?.name && normCompare(a.name) === cleanNorm && typeof a?.id === 'string');
    return exact?.id ?? null;
  } catch {
    return null;
  }
}

async function findFanartPortraitByMbid(mbid: string, apiKey: string): Promise<string | null> {
  try {
    const url = `https://webservice.fanart.tv/v3/music/${encodeURIComponent(mbid)}?api_key=${encodeURIComponent(apiKey)}`;
    const res = await fetchWithTimeout(url, 5500, { Accept: 'application/json' });
    if (!res.ok) return null;
    const json = await res.json();
    const thumbs: any[] = json?.artistthumb || [];
    for (const t of thumbs) {
      if (isValidArtistPortraitUrl(t?.url)) return t.url;
    }
  } catch {
    // ignore
  }
  return null;
}

async function findFanartOrAudioDbPortrait(clean: string): Promise<string | null> {
  const cleanNorm = normCompare(clean);
  const audioDbKey = process.env.EXPO_PUBLIC_THEAUDIODB_KEY?.trim() || '123';
  const fanartKey = process.env.EXPO_PUBLIC_FANART_API_KEY?.trim();

  let audioDbThumb: string | null = null;
  let mbid: string | null = null;

  try {
    const url = `https://www.theaudiodb.com/api/v1/json/${encodeURIComponent(audioDbKey)}/search.php?s=${encodeURIComponent(clean)}`;
    const res = await fetchWithTimeout(url, 5500);
    if (res.ok) {
      const json = await res.json();
      const list: any[] = json?.artists || [];
      const match = list.find(
        (a) =>
          (a?.strArtist && normCompare(a.strArtist) === cleanNorm) ||
          (a?.strArtistAlternate && normCompare(a.strArtistAlternate) === cleanNorm)
      );
      if (match) {
        const thumb = match.strArtistThumb || match.strArtistCutout;
        if (isValidArtistPortraitUrl(thumb)) audioDbThumb = thumb;
        if (typeof match.strMusicBrainzID === 'string' && match.strMusicBrainzID.length > 8) {
          mbid = match.strMusicBrainzID;
        }
      }
    }
  } catch {
    // ignore
  }

  // Если задан ключ Fanart.tv — пробуем 1000x1000 artistthumb (приоритетно, т.к. выше качество)
  if (fanartKey) {
    const resolvedMbid = mbid || (await resolveMusicBrainzId(clean));
    if (resolvedMbid) {
      const fanartPic = await findFanartPortraitByMbid(resolvedMbid, fanartKey);
      if (isValidArtistPortraitUrl(fanartPic)) return fanartPic;
    }
  }

  return audioDbThumb;
}

/**
 * 5. Genius Multi-Search API (сначала сверка по треку -> primary_artist, затем поиск артиста; отлично для СНГ-артистов)
 */
async function findGeniusPortrait(clean: string, sampleTitles: string[] = []): Promise<string | null> {
  const cleanNorm = normCompare(clean);
  for (const sampleTitle of sampleTitles.slice(0, 1)) {
    try {
      const q = `${clean} ${cleanTrackTitle(sampleTitle)}`;
      const url = `https://genius.com/api/search/song?per_page=5&q=${encodeURIComponent(q)}`;
      const res = await fetchWithTimeout(url, 5000, {
        'User-Agent': SAFARI_UA,
        Accept: 'application/json',
      });
      if (res.ok) {
        const json = await res.json();
        const sections: any[] = json?.response?.sections || [];
        for (const sec of sections) {
          for (const h of sec?.hits || []) {
            const song = h?.result;
            const primary = song?.primary_artist;
            if (
              primary?.name &&
              normCompare(primary.name) === cleanNorm &&
              song?.title &&
              titlesOverlap(song.title, sampleTitle) &&
              isValidArtistPortraitUrl(primary.image_url)
            ) {
              return primary.image_url;
            }
          }
        }
      }
    } catch {
      // ignore
    }
  }

  try {
    const url = `https://genius.com/api/search/multi?per_page=5&q=${encodeURIComponent(clean)}`;
    const res = await fetchWithTimeout(url, 5500, {
      'User-Agent': SAFARI_UA,
      Accept: 'application/json',
    });
    if (!res.ok) return null;
    const json = await res.json();
    const sections: any[] = json?.response?.sections || [];
    const artistHits: any[] = [];
    for (const sec of sections) {
      if (sec?.type === 'artist' || sec?.type === 'top_hit') {
        for (const h of sec?.hits || []) {
          if (h?.type === 'artist' && h?.result) artistHits.push(h.result);
        }
      }
    }
    const exact = artistHits.find((a) => a?.name && normCompare(a.name) === cleanNorm);
    const pic = exact?.image_url;
    if (isValidArtistPortraitUrl(pic)) return pic;
  } catch {
    // ignore
  }
  return null;
}

const MAX_MEMORY_CACHE = 200;

function setMemoryCache(key: string, entry: AvatarCacheEntry) {
  memoryCache.delete(key);
  memoryCache.set(key, entry);
  if (memoryCache.size > MAX_MEMORY_CACHE) {
    const oldest = memoryCache.keys().next().value;
    if (oldest !== undefined) memoryCache.delete(oldest);
  }
}

function rebaseAvatarPath(uri: string): string {
  if (!uri.startsWith('file://')) return uri;
  const fileName = uri.split('/').pop();
  return fileName ? encodeFileUri(`${AVATARS_IMG_DIR}${fileName}`) : encodeFileUri(uri);
}

export function initArtistAvatars(): Promise<void> {
  if (isLoaded) return Promise.resolve();
  if (initPromise) return initPromise;

  initPromise = (async () => {
    try {
      const info = await FileSystem.getInfoAsync(AVATARS_FILE);
      if (info.exists) {
        const raw = await FileSystem.readAsStringAsync(AVATARS_FILE);
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
          for (const [k, v] of Object.entries(parsed)) {
            if (v && typeof v === 'object' && typeof (v as any).uri === 'string' && isValidArtistPortraitUrl((v as any).uri)) {
              const rec = v as AvatarCacheEntry;
              setMemoryCache(k, {
                uri: rebaseAvatarPath(rec.uri),
                remoteUrl: typeof rec.remoteUrl === 'string' ? rec.remoteUrl : undefined,
                updatedAt: typeof rec.updatedAt === 'number' ? rec.updatedAt : 0,
              });
            }
          }
        }
      } else {
        // Миграция с v9: помечаем updatedAt = 0, чтобы при следующем показе тихо обновились из официальных источников
        const legInfo = await FileSystem.getInfoAsync(LEGACY_AVATARS_FILE);
        if (legInfo.exists) {
          const raw = await FileSystem.readAsStringAsync(LEGACY_AVATARS_FILE);
          const parsed = JSON.parse(raw);
          if (parsed && typeof parsed === 'object') {
            for (const [k, v] of Object.entries(parsed)) {
              if (typeof v === 'string' && isValidArtistPortraitUrl(v)) {
                setMemoryCache(k, { uri: rebaseAvatarPath(v), updatedAt: 0 });
              }
            }
          }
        }
      }
    } catch {
      // ignore
    } finally {
      isLoaded = true;
    }
  })();

  return initPromise;
}

initArtistAvatars().catch(() => {});

function scheduleSave(): void {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    try {
      await ensureDataDir();
      const obj: Record<string, AvatarCacheEntry> = {};
      for (const [k, v] of memoryCache.entries()) {
        if (isValidArtistPortraitUrl(v.uri)) obj[k] = v;
      }
      await FileSystem.writeAsStringAsync(AVATARS_FILE, JSON.stringify(obj));
    } catch {
      // ignore
    }
  }, 800);
}

export function invalidateArtistAvatar(artist: string): void {
  const norm = normalizeArtist(artist);
  if (!norm) return;
  const prev = memoryCache.get(norm);
  memoryCache.delete(norm);
  failedAt.delete(norm);
  if (prev?.uri && prev.uri.startsWith('file://')) {
    FileSystem.deleteAsync(prev.uri, { idempotent: true }).catch(() => {});
  }
  scheduleSave();
}

export function isAvatarStale(artist: string): boolean {
  const norm = normalizeArtist(artist);
  if (!norm || !isInternetAccessEnabled()) return false;
  const entry = memoryCache.get(norm);
  if (!entry) return true;
  return Date.now() - (entry.updatedAt || 0) >= REFRESH_TTL_MS;
}

export function getCachedArtistAvatar(artist: string): string | null {
  const norm = normalizeArtist(artist);
  if (!norm) return null;
  const entry = memoryCache.get(norm);
  if (entry && entry.uri.length > 0) {
    if (entry.uri.startsWith('file://') || isInternetAccessEnabled()) return entry.uri;
    return null;
  }
  const verified = VERIFIED_ARTIST_AVATARS[norm];
  if (verified && isInternetAccessEnabled()) return verified;
  return null;
}

async function fetchBestRemotePortrait(clean: string, sampleTitles: string[]): Promise<string | null> {
  // Строгий приоритет официальных источников с проверкой по трекам из библиотеки:
  // 1. Spotify Web API (640x640, если настроены ключи)
  const spotify = await findSpotifyArtistPortrait(clean, sampleTitles[0]);
  if (isValidArtistPortraitUrl(spotify)) return spotify;

  // 2. Apple Music (1000x1000, официальные AMCArtistImages / og:image через сверку трека в RU/US)
  const apple = await findAppleMusicPortrait(clean, sampleTitles);
  if (isValidArtistPortraitUrl(apple)) return apple;

  // 3. Deezer API (1000x1000, сверка по треку -> официальный портрет артиста)
  const deezer = await findDeezerArtistPortrait(clean, sampleTitles);
  if (isValidArtistPortraitUrl(deezer)) return deezer;

  // 4. Fanart.tv / TheAudioDB (1000x1000+, официальная база MusicBrainz)
  const fanartAudioDb = await findFanartOrAudioDbPortrait(clean);
  if (isValidArtistPortraitUrl(fanartAudioDb)) return fanartAudioDb;

  // 5. Genius (сверка по песне -> портрет артиста, хорошо для СНГ/нишевых артистов)
  const genius = await findGeniusPortrait(clean, sampleTitles);
  if (isValidArtistPortraitUrl(genius)) return genius;

  return null;
}

export async function refreshArtistAvatarIfStale(artist: string, tracks?: TrackFile[]): Promise<string | null> {
  const norm = normalizeArtist(artist);
  if (!norm || !isInternetAccessEnabled()) return null;
  await initArtistAvatars();

  const existing = memoryCache.get(norm);
  if (existing && Date.now() - (existing.updatedAt || 0) < REFRESH_TTL_MS) {
    return existing.uri;
  }

  const running = refreshInFlight.get(norm);
  if (running) return running;

  const task = (async (): Promise<string | null> => {
    const clean = primaryArtistName(artist);
    if (!clean) return existing?.uri ?? null;

    const artistTracks = findArtistTracks(norm, tracks);
    const sampleTitles = artistTracks
      .map((t) => t.title?.trim())
      .filter((t): t is string => Boolean(t && t.length > 0))
      .slice(0, 3);

    const remoteUrl = await fetchBestRemotePortrait(clean, sampleTitles);
    const now = Date.now();
    if (!remoteUrl) {
      // Источники недоступны — продлеваем кэш на 2 часа, чтобы не спамить сеть
      if (existing) {
        setMemoryCache(norm, { ...existing, updatedAt: now - REFRESH_TTL_MS + 2 * 60 * 60 * 1000 });
        scheduleSave();
        return existing.uri;
      }
      return null;
    }

    // Если официальная картинка не изменилась и локальный файл на месте — просто обновляем метку времени
    if (existing && existing.remoteUrl === remoteUrl && existing.uri.startsWith('file://')) {
      const info = await FileSystem.getInfoAsync(existing.uri).catch(() => null);
      if (info?.exists) {
        setMemoryCache(norm, { ...existing, updatedAt: now });
        scheduleSave();
        return existing.uri;
      }
    }

    const local = await cachePortraitLocally(norm, remoteUrl, existing?.uri);
    const resolved = local ?? remoteUrl;
    setMemoryCache(norm, { uri: resolved, remoteUrl, updatedAt: now });
    scheduleSave();
    return resolved;
  })().finally(() => {
    refreshInFlight.delete(norm);
  });

  refreshInFlight.set(norm, task);
  return task;
}

export async function getArtistAvatar(artist: string, tracks?: TrackFile[]): Promise<string | null> {
  const norm = normalizeArtist(artist);
  if (!norm) return null;

  await initArtistAvatars();

  const cached = memoryCache.get(norm);
  if (cached && cached.uri.length > 0) {
    if (cached.uri.startsWith('file://')) {
      const info = await FileSystem.getInfoAsync(cached.uri).catch(() => null);
      if (info?.exists) {
        // Если прошло > 12 часов — тихо запускаем фоновое обновление
        if (isInternetAccessEnabled() && Date.now() - (cached.updatedAt || 0) >= REFRESH_TTL_MS) {
          void refreshArtistAvatarIfStale(artist, tracks);
        }
        return cached.uri;
      }
      memoryCache.delete(norm);
    } else if (isInternetAccessEnabled()) {
      const local = await cachePortraitLocally(norm, cached.uri);
      if (local) {
        setMemoryCache(norm, { uri: local, remoteUrl: cached.remoteUrl ?? cached.uri, updatedAt: Date.now() });
        scheduleSave();
        return local;
      }
      return cached.uri;
    } else {
      return null;
    }
  }

  const now = Date.now();
  const lastFail = failedAt.get(norm);
  if (lastFail && now - lastFail < FAIL_TTL_MS) return null;
  if (failedAt.size > 100) {
    for (const [k, ts] of failedAt.entries()) {
      if (now - ts >= FAIL_TTL_MS) failedAt.delete(k);
    }
  }

  const existing = inFlight.get(norm);
  if (existing) return existing;

  const task = (async (): Promise<string | null> => {
    const clean = primaryArtistName(artist);
    if (!clean) return null;
    if (!isInternetAccessEnabled()) return null;

    const artistTracks = findArtistTracks(norm, tracks);
    const sampleTitles = artistTracks
      .map((t) => t.title?.trim())
      .filter((t): t is string => Boolean(t && t.length > 0))
      .slice(0, 3);

    const remoteUrl = await fetchBestRemotePortrait(clean, sampleTitles);
    if (remoteUrl) {
      const local = await cachePortraitLocally(norm, remoteUrl);
      const resolved = local ?? remoteUrl;
      failedAt.delete(norm);
      setMemoryCache(norm, { uri: resolved, remoteUrl, updatedAt: Date.now() });
      scheduleSave();
      return resolved;
    }

    // Резервный проверенный портрет, если все живые API не ответили
    const verified = VERIFIED_ARTIST_AVATARS[norm];
    if (verified) {
      const local = await cachePortraitLocally(norm, verified);
      const resolved = local ?? verified;
      setMemoryCache(norm, { uri: resolved, remoteUrl: verified, updatedAt: Date.now() });
      scheduleSave();
      return resolved;
    }

    failedAt.set(norm, Date.now());
    return null;
  })().finally(() => {
    inFlight.delete(norm);
  });

  inFlight.set(norm, task);
  return task;
}
