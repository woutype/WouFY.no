import * as FileSystem from 'expo-file-system/legacy';
import { DATA_DIR, ensureDataDir } from './library';
import { TrackFile } from '../types';
import { splitArtists } from './queueOrder';
import { isInternetAccessEnabled } from './networkAccess';

const AVATARS_FILE = `${DATA_DIR}artist_avatars_v5.json`;

// Официальные проверенные портреты артистов из Apple Music Connect (мгновенная загрузка без задержек)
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

// В памяти кэш: нормализованное имя артиста -> URL аватарки (пустая строка = проверено в этой сессии, портрета нет)
const memoryCache = new Map<string, string>();
let isLoaded = false;
let initPromise: Promise<void> | null = null;
const inFlight = new Map<string, Promise<string | null>>();
let saveTimer: ReturnType<typeof setTimeout> | null = null;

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
  return hits / Math.min(wordsA.length, wordsB.size) >= 0.6;
}

/**
 * Строгая проверка URL: пропускаем ТОЛЬКО реальные портреты артистов и отсекаем:
 * - обложки альбомов/синглов Apple Music (/image/thumb/Music...)
 * - заглушки Apple Music (apple-music-share, default_)
 * - пустые/дефолтные силуэты и обложки Deezer
 */
function isValidArtistPortraitUrl(url: string | undefined | null): url is string {
  if (!url || typeof url !== 'string' || !url.startsWith('http')) return false;
  const lower = url.toLowerCase();

  // Общие заглушки
  if (lower.includes('apple-music-share') || lower.includes('default_') || lower.includes('placeholder')) {
    return false;
  }

  // Apple Music CDN: принимаем ТОЛЬКО портреты артистов, никогда не обложки релизов (/Music...)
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

  // Deezer CDN: только /images/artist/<hash>/..., без пустого хэша и стандартного серого силуэта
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
  return url.replace(/\/(\d+x\d+|\{w\}x\{h\})[^/]*(\.(jpg|jpeg|png|webp))$/i, '/500x500bb.jpg');
}

function findArtistTracks(artistNorm: string, tracks?: TrackFile[]): TrackFile[] {
  if (!tracks || tracks.length === 0) return [];
  return tracks.filter(
    (t) =>
      normalizeArtist(t.artist) === artistNorm ||
      splitArtists(t.artist).some((a) => a.trim().toLowerCase() === artistNorm)
  );
}

async function fetchWithTimeout(url: string, timeoutMs = 6000, headers?: Record<string, string>): Promise<Response> {
  const ctrl = new AbortController();
  const timeout = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, { headers, signal: ctrl.signal });
  } finally {
    clearTimeout(timeout);
  }
}

async function extractAppleMusicPortrait(artistLinkUrl: string): Promise<string | null> {
  try {
    const res = await fetchWithTimeout(artistLinkUrl, 6000, { 'User-Agent': 'Mozilla/5.0' });
    if (!res.ok) return null;
    const html = await res.text();

    // 1. Сначала ищем og:image — но принимаем ТОЛЬКО если это реальный портрет артиста (не обложка трека!)
    const ogMatch =
      html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i) ||
      html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i);
    const ogUrl = ogMatch?.[1];
    if (isValidArtistPortraitUrl(ogUrl)) {
      return normalizeApplePortraitSize(ogUrl);
    }

    // 2. Даже если og:image оказался обложкой релиза, на странице часто есть официальный AMCArtistImages в метаданных
    const amcMatch = html.match(
      /https:\/\/is\d+-ssl\.mzstatic\.com\/image\/thumb\/AMCArtistImages\d*\/[^"'\s\\<>]+?(?:\.(?:jpg|jpeg|png|webp)|\{w\}x\{h\}[^"'\s\\<>]*\.(?:jpg|jpeg|png|webp))/i
    );
    if (amcMatch?.[0]) {
      const candidate = normalizeApplePortraitSize(amcMatch[0]);
      if (isValidArtistPortraitUrl(candidate)) return candidate;
    }
  } catch {
    // ignore
  }
  return null;
}

export function initArtistAvatars(): Promise<void> {
  if (isLoaded) return Promise.resolve();
  if (initPromise) return initPromise;

  initPromise = (async () => {
    for (const [k, v] of Object.entries(VERIFIED_ARTIST_AVATARS)) {
      memoryCache.set(k, v);
    }

    try {
      const info = await FileSystem.getInfoAsync(AVATARS_FILE);
      if (info.exists) {
        const raw = await FileSystem.readAsStringAsync(AVATARS_FILE);
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
          for (const [k, v] of Object.entries(parsed)) {
            if (typeof v === 'string' && isValidArtistPortraitUrl(v) && !VERIFIED_ARTIST_AVATARS[k]) {
              memoryCache.set(k, v);
            }
          }
        }
      }
    } catch {
      // игнорируем ошибку чтения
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
      // игнорируем ошибку сохранения
    }
  }, 800);
}

/**
 * Синхронное чтение из памяти для мгновенного рендера без мигания
 */
export function getCachedArtistAvatar(artist: string): string | null {
  const norm = normalizeArtist(artist);
  if (!norm) return null;
  const verified = VERIFIED_ARTIST_AVATARS[norm];
  if (verified) return verified;
  const val = memoryCache.get(norm);
  return val && val.length > 0 ? val : null;
}

async function findAppleArtistUrl(clean: string, sampleTitle?: string): Promise<string | undefined> {
  const cleanNorm = normCompare(clean);
  const countries = ['RU', 'US'] as const;

  // 1. Сначала уточняем артиста по его реальному треку из библиотеки (отсекает тёзок)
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
        // пробуем следующую страну
      }
    }
  }

  // 2. Поиск артиста по точному имени
  for (const country of countries) {
    try {
      const itunesUrl = `https://itunes.apple.com/search?term=${encodeURIComponent(clean)}&entity=musicArtist&country=${country}&limit=10`;
      const res = await fetchWithTimeout(itunesUrl, 5500);
      if (!res.ok) continue;
      const data = await res.json();
      const results: any[] = data?.results || [];
      const exactMatches = results.filter((r) => r.artistName && normCompare(r.artistName) === cleanNorm && r.artistLinkUrl);
      if (exactMatches.length === 0) continue;

      const match =
        exactMatches.find((r) => r.artistName.trim() === clean) ||
        exactMatches.find(
          (r) =>
            r.primaryGenreName?.includes('Хип') ||
            r.primaryGenreName?.includes('Hip') ||
            r.primaryGenreName?.includes('Поп') ||
            r.primaryGenreName?.includes('Pop') ||
            r.primaryGenreName?.includes('Рок') ||
            r.primaryGenreName?.includes('Rock')
        ) ||
        exactMatches[0];
      if (match?.artistLinkUrl) return match.artistLinkUrl;
    } catch {
      // ignore
    }
  }

  return undefined;
}

async function findDeezerArtistPortrait(clean: string, sampleTitle?: string): Promise<string | null> {
  const cleanNorm = normCompare(clean);

  // 1. Сначала ищем по связке «артист + трек», чтобы гарантированно попасть в нужного артиста, а не в однофамильца
  if (sampleTitle) {
    try {
      const cleanedTitle = cleanTrackTitle(sampleTitle);
      const dzTrackUrl = `https://api.deezer.com/search?q=${encodeURIComponent(`artist:"${clean}" track:"${cleanedTitle}"`)}&limit=8`;
      const trRes = await fetchWithTimeout(dzTrackUrl, 5000);
      if (trRes.ok) {
        const trJson = await trRes.json();
        const trList: any[] = trJson?.data || [];
        const matched = trList.find(
          (item) =>
            item?.artist?.name &&
            normCompare(item.artist.name) === cleanNorm &&
            (!item.title || titlesOverlap(item.title, sampleTitle))
        );
        const pic = matched?.artist?.picture_xl || matched?.artist?.picture_big || matched?.artist?.picture_medium;
        if (isValidArtistPortraitUrl(pic)) return pic;
      }
    } catch {
      // переходим к поиску по имени
    }
  }

  // 2. Поиск по точному имени: среди тёзок выбираем самого популярного (по nb_fan), а не случайного первого
  try {
    const deezerUrl = `https://api.deezer.com/search/artist?q=${encodeURIComponent(clean)}&limit=15`;
    const res = await fetchWithTimeout(deezerUrl, 5000);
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
 * Загрузить официальную аватарку (портрет) артиста:
 * 1) Apple Music Connect (строго AMCArtistImages / портрет артиста, обложки треков отсекаются)
 * 2) Deezer API (сначала уточнение по треку библиотеки, затем сортировка тёзок по популярности)
 * Если официального портрета нет — возвращает null (UI показывает аккуратный силуэт вместо чужой картинки или обложки трека).
 */
export async function getArtistAvatar(artist: string, tracks?: TrackFile[]): Promise<string | null> {
  const norm = normalizeArtist(artist);
  if (!norm) return null;

  const verified = VERIFIED_ARTIST_AVATARS[norm];
  if (verified) return verified;

  await initArtistAvatars();

  if (memoryCache.has(norm)) {
    const val = memoryCache.get(norm);
    return val && val.length > 0 ? val : null;
  }

  const existing = inFlight.get(norm);
  if (existing) return existing;

  const task = (async (): Promise<string | null> => {
    const clean = artist.split(/[\/,&]|(?:\b(?:feat|ft)\.?\b)/i)[0].trim();
    if (!clean) return null;
    if (!isInternetAccessEnabled()) return null;

    const artistTracks = findArtistTracks(norm, tracks);
    const sampleTitle = artistTracks.find((t) => t.title && t.title.trim().length > 0)?.title?.trim();

    // 1. Apple Music Connect (только официальные портреты артистов)
    try {
      const artistLinkUrl = await findAppleArtistUrl(clean, sampleTitle);
      if (artistLinkUrl) {
        const portraitUrl = await extractAppleMusicPortrait(artistLinkUrl);
        if (isValidArtistPortraitUrl(portraitUrl)) {
          memoryCache.set(norm, portraitUrl);
          scheduleSave();
          return portraitUrl;
        }
      }
    } catch {
      // сетевая ошибка Apple Music
    }

    // 2. Deezer API (строгий поиск портрета артиста)
    try {
      const deezerPic = await findDeezerArtistPortrait(clean, sampleTitle);
      if (isValidArtistPortraitUrl(deezerPic)) {
        memoryCache.set(norm, deezerPic);
        scheduleSave();
        return deezerPic;
      }
    } catch {
      // игнорируем
    }

    // Запоминаем отрицательный результат на время сессии (на диск не пишем)
    memoryCache.set(norm, '');
    return null;
  })().finally(() => {
    inFlight.delete(norm);
  });

  inFlight.set(norm, task);
  return task;
}
