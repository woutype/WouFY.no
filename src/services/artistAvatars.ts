import * as FileSystem from 'expo-file-system/legacy';
import { DATA_DIR, ensureDataDir } from './library';
import { TrackFile } from '../types';
import { splitArtists } from './queueOrder';
import { isInternetAccessEnabled } from './networkAccess';

const AVATARS_FILE = `${DATA_DIR}artist_avatars_v8.json`;
const AVATARS_IMG_DIR = `${DATA_DIR}artist_avatars/`;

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

// В памяти кэш: нормализованное имя артиста -> локальный file:// или https:// URL портрета
const memoryCache = new Map<string, string>();
const failedAt = new Map<string, number>();
const FAIL_TTL_MS = 45_000;

let isLoaded = false;
let initPromise: Promise<void> | null = null;
const inFlight = new Map<string, Promise<string | null>>();
let saveTimer: ReturnType<typeof setTimeout> | null = null;

function hashStr(s: string): string {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16);
}

function normalizeArtist(artist: string): string {
  if (!artist) return '';
  return artist
    .split(/[\/,&]|(?:\b(?:feat|ft)\.?\b)/i)[0]
    .trim()
    .toLowerCase();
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
 * пропускает Genius (images.genius.com / t2.genius.com), Apple Music (AMCArtistImages / Features),
 * TheAudioDB, Wikimedia и Deezer artist; отсекает обложки треков (/image/thumb/Music...) и заглушки.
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

  // Genius CDN (работает в РФ без VPN, отлично знает СНГ и мировых артистов)
  if (lower.includes('genius.com') || lower.includes('rapgenius.com')) {
    return !lower.includes('default_avatar') && !lower.includes('assets.genius.com/images/default');
  }

  // Apple Music CDN: только портреты артистов, никогда не обложки релизов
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

  // TheAudioDB
  if (lower.includes('theaudiodb.com') || lower.includes('r2.theaudiodb.com')) {
    return true;
  }

  // Wikimedia / Wikipedia
  if (lower.includes('upload.wikimedia.org')) {
    return !lower.endsWith('.svg') && !lower.includes('disambig') && !lower.includes('question_book');
  }

  // Deezer CDN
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

  return false;
}

function normalizeApplePortraitSize(url: string): string {
  const clean = url.replace(/\\\//g, '/').split(/[?#]/)[0];
  if (/\/(\d+x\d+|\{w\}x\{h\})[^/]*\.(jpg|jpeg|png|webp)$/i.test(clean)) {
    return clean.replace(/\/(\d+x\d+|\{w\}x\{h\})[^/]*\.(jpg|jpeg|png|webp)$/i, '/500x500bb.jpg');
  }
  if (/\.(jpg|jpeg|png|webp)$/i.test(clean)) {
    return `${clean}/500x500bb.jpg`;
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

async function fetchWithTimeout(url: string, timeoutMs = 6500, headers?: Record<string, string>): Promise<Response> {
  const ctrl = new AbortController();
  const timeout = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, { headers, signal: ctrl.signal });
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Скачивает портрет локально в artist_avatars/<hash>.jpg с правильным User-Agent,
 * чтобы iOS <Image> открывал file:// мгновенно и никогда не получал HTTP 403.
 */
async function cachePortraitLocally(norm: string, remoteUrl: string): Promise<string> {
  try {
    await ensureDataDir();
    const dirInfo = await FileSystem.getInfoAsync(AVATARS_IMG_DIR);
    if (!dirInfo.exists) {
      await FileSystem.makeDirectoryAsync(AVATARS_IMG_DIR, { intermediates: true });
    }
    const ext = /\.png(?:$|[?#])/i.test(remoteUrl) ? 'png' : 'jpg';
    const localPath = `${AVATARS_IMG_DIR}art_${hashStr(norm)}.${ext}`;
    const res = await FileSystem.downloadAsync(remoteUrl, localPath, {
      headers: { 'User-Agent': SAFARI_UA },
    });
    if (res.status >= 200 && res.status < 300) {
      const info = await FileSystem.getInfoAsync(localPath);
      if (info.exists && 'size' in info && (info.size ?? 0) > 1024) {
        return localPath;
      }
    }
    await FileSystem.deleteAsync(localPath, { idempotent: true }).catch(() => {});
  } catch {
    // фоллбек на remoteUrl
  }
  return remoteUrl;
}

/** 1. Genius Multi-Search API: работает в РФ без VPN, отличное покрытие СНГ и мировых артистов */
async function findGeniusPortrait(clean: string): Promise<string | null> {
  const cleanNorm = normCompare(clean);
  try {
    const url = `https://genius.com/api/search/multi?per_page=5&q=${encodeURIComponent(clean)}`;
    const res = await fetchWithTimeout(url, 6000, {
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

/** 2. Apple Music Connect */
async function extractAppleMusicPortrait(artistLinkUrl: string): Promise<string | null> {
  try {
    const res = await fetchWithTimeout(artistLinkUrl, 7000, {
      'User-Agent': SAFARI_UA,
      'Accept-Language': 'ru-RU,ru;q=0.9,en-US;q=0.8,en;q=0.7',
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    });
    if (!res.ok) return null;
    const html = (await res.text()).replace(/\\\//g, '/');

    // Жадный матч до закрывающей кавычки/пробела (важно: внутри URL часто есть file_cropped.png/500x500bb.jpg!)
    const amcMatches = html.match(
      /https:\/\/is\d+-ssl\.mzstatic\.com\/image\/thumb\/AMCArtistImages\d*\/[^"'\s<>\\]+/gi
    );
    if (amcMatches) {
      for (const m of amcMatches) {
        const candidate = normalizeApplePortraitSize(m);
        if (isValidArtistPortraitUrl(candidate)) return candidate;
      }
    }

    const ogMatch =
      html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i) ||
      html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i);
    if (ogMatch?.[1]) {
      const candidate = normalizeApplePortraitSize(ogMatch[1]);
      if (isValidArtistPortraitUrl(candidate)) return candidate;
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

async function findAppleArtistUrl(clean: string, sampleTitle?: string): Promise<string | undefined> {
  const cleanNorm = normCompare(clean);
  const countries = ['RU', 'US'] as const;

  if (sampleTitle) {
    const cleanedTitle = cleanTrackTitle(sampleTitle);
    for (const country of countries) {
      try {
        const songUrl = `https://itunes.apple.com/search?term=${encodeURIComponent(`${clean} ${cleanedTitle}`)}&entity=song&country=${country}&limit=8`;
        const songRes = await fetchWithTimeout(songUrl, 5000);
        if (!songRes.ok) continue;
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
        if (exactBoth?.artistViewUrl) return exactBoth.artistViewUrl;
      } catch {
        // ignore
      }
    }
  }

  for (const country of countries) {
    try {
      const itunesUrl = `https://itunes.apple.com/search?term=${encodeURIComponent(clean)}&entity=musicArtist&country=${country}&limit=10`;
      const res = await fetchWithTimeout(itunesUrl, 5500);
      if (!res.ok) continue;
      const data = await res.json();
      const results: any[] = data?.results || [];
      const exactMatches = results.filter((r) => r.artistName && normCompare(r.artistName) === cleanNorm && r.artistLinkUrl);
      if (exactMatches.length === 0) continue;
      const match = exactMatches.find((r) => r.artistName.trim() === clean) || exactMatches[0];
      if (match?.artistLinkUrl) return match.artistLinkUrl;
    } catch {
      // ignore
    }
  }

  return undefined;
}

/** 3. TheAudioDB */
async function findAudioDbPortrait(clean: string): Promise<string | null> {
  const cleanNorm = normCompare(clean);
  try {
    const url = `https://www.theaudiodb.com/api/v1/json/2/search.php?s=${encodeURIComponent(clean)}`;
    const res = await fetchWithTimeout(url, 5500);
    if (!res.ok) return null;
    const json = await res.json();
    const list: any[] = json?.artists || [];
    const match = list.find(
      (a) =>
        (a?.strArtist && normCompare(a.strArtist) === cleanNorm) ||
        (a?.strArtistAlternate && normCompare(a.strArtistAlternate) === cleanNorm)
    );
    const thumb = match?.strArtistThumb || match?.strArtistCutout;
    if (isValidArtistPortraitUrl(thumb)) return thumb;
  } catch {
    // ignore
  }
  return null;
}

/** 4. Deezer API */
async function findDeezerArtistPortrait(clean: string): Promise<string | null> {
  const cleanNorm = normCompare(clean);
  try {
    const deezerUrl = `https://api.deezer.com/search/artist?q=${encodeURIComponent(clean)}&limit=15`;
    const res = await fetchWithTimeout(deezerUrl, 4000);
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

const MAX_MEMORY_CACHE = 200;

function setMemoryCache(key: string, val: string) {
  memoryCache.delete(key);
  memoryCache.set(key, val);
  if (memoryCache.size > MAX_MEMORY_CACHE) {
    const oldest = memoryCache.keys().next().value;
    if (oldest !== undefined) memoryCache.delete(oldest);
  }
}

function rebaseAvatarPath(uri: string): string {
  if (!uri.startsWith('file://')) return uri;
  const fileName = uri.split('/').pop();
  return fileName ? `${AVATARS_IMG_DIR}${fileName}` : uri;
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
            if (typeof v === 'string' && isValidArtistPortraitUrl(v)) {
              setMemoryCache(k, rebaseAvatarPath(v));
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
      const obj: Record<string, string> = {};
      for (const [k, v] of memoryCache.entries()) {
        if (isValidArtistPortraitUrl(v)) obj[k] = v;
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
  if (prev && prev.startsWith('file://')) {
    FileSystem.deleteAsync(prev, { idempotent: true }).catch(() => {});
  }
  scheduleSave();
}

export function getCachedArtistAvatar(artist: string): string | null {
  const norm = normalizeArtist(artist);
  if (!norm) return null;
  const val = memoryCache.get(norm);
  if (val && val.length > 0) {
    if (val.startsWith('file://') || isInternetAccessEnabled()) return val;
    return null;
  }
  const verified = VERIFIED_ARTIST_AVATARS[norm];
  if (verified && isInternetAccessEnabled()) return verified;
  return null;
}

export async function getArtistAvatar(artist: string, tracks?: TrackFile[]): Promise<string | null> {
  const norm = normalizeArtist(artist);
  if (!norm) return null;

  await initArtistAvatars();

  const cached = memoryCache.get(norm);
  if (cached && cached.length > 0) {
    if (cached.startsWith('file://')) {
      const info = await FileSystem.getInfoAsync(cached).catch(() => null);
      if (info?.exists) return cached;
      memoryCache.delete(norm);
    } else if (isInternetAccessEnabled()) {
      return cached;
    } else {
      return null;
    }
  }

  const verified = VERIFIED_ARTIST_AVATARS[norm];
  if (verified) {
    if (!isInternetAccessEnabled()) return null;
    const local = await cachePortraitLocally(norm, verified);
    setMemoryCache(norm, local);
    scheduleSave();
    return local;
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
    const clean = artist.split(/[\/,&]|(?:\b(?:feat|ft)\.?\b)/i)[0].trim();
    if (!clean) return null;
    if (!isInternetAccessEnabled()) return null;

    const artistTracks = findArtistTracks(norm, tracks);
    const sampleTitle = artistTracks.find((t) => t.title && t.title.trim().length > 0)?.title?.trim();

    const saveAndReturn = async (remoteUrl: string) => {
      failedAt.delete(norm);
      const stored = await cachePortraitLocally(norm, remoteUrl);
      setMemoryCache(norm, stored);
      scheduleSave();
      return stored;
    };

    // 1. Быстрые JSON API (Genius + Deezer) параллельно — отвечают за 200–400 мс без тяжелого HTML-скрейпинга.
    // Возвращаем первый валидный портрет, не дожидаясь таймаутов Apple Music!
    const fastPic = await new Promise<string | null>((resolve) => {
      let pending = 2;
      let resolved = false;
      const done = (url: string | null) => {
        if (resolved) return;
        if (isValidArtistPortraitUrl(url)) {
          resolved = true;
          resolve(url);
          return;
        }
        pending -= 1;
        if (pending === 0) resolve(null);
      };
      findGeniusPortrait(clean).catch(() => null).then(done);
      findDeezerArtistPortrait(clean).catch(() => null).then(done);
    });
    if (isValidArtistPortraitUrl(fastPic)) return saveAndReturn(fastPic);

    // 2. Запасные источники: Apple Music Connect + TheAudioDB (только если Genius и Deezer не нашли)
    const [applePic, audioDbPic] = await Promise.all([
      (async () => {
        const link = await findAppleArtistUrl(clean, sampleTitle);
        return link ? extractAppleMusicPortrait(link) : null;
      })().catch(() => null),
      findAudioDbPortrait(clean).catch(() => null),
    ]);
    if (isValidArtistPortraitUrl(applePic)) return saveAndReturn(applePic);
    if (isValidArtistPortraitUrl(audioDbPic)) return saveAndReturn(audioDbPic);

    failedAt.set(norm, Date.now());
    return null;
  })().finally(() => {
    inFlight.delete(norm);
  });

  inFlight.set(norm, task);
  return task;
}
