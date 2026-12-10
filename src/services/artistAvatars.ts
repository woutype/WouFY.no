import * as FileSystem from 'expo-file-system/legacy';
import { DATA_DIR, ensureDataDir } from './library';
import { TrackFile } from '../types';
import { splitArtists } from './queueOrder';
import { isInternetAccessEnabled } from './networkAccess';

const AVATARS_FILE = `${DATA_DIR}artist_avatars_v6.json`;

const SAFARI_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';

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

// В памяти кэш: нормализованное имя артиста -> URL портрета
const memoryCache = new Map<string, string>();
// Временный отрицательный кэш (60 сек), чтобы не спамить запросы, но повторить при появлении сети
const failedAt = new Map<string, number>();
const FAIL_TTL_MS = 60_000;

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
  return hits / Math.min(wordsA.length, wordsB.size) >= 0.5;
}

/**
 * Строгая проверка URL портрета артиста:
 * пропускает Apple Music (AMCArtistImages / Features), TheAudioDB, Wikimedia/Wikipedia и Deezer artist;
 * отсекает обложки альбомов/синглов (/image/thumb/Music..., /images/cover/) и заглушки.
 */
function isValidArtistPortraitUrl(url: string | undefined | null): url is string {
  if (!url || typeof url !== 'string' || !url.startsWith('http')) return false;
  const lower = url.toLowerCase();

  if (lower.includes('apple-music-share') || lower.includes('default_') || lower.includes('placeholder')) {
    return false;
  }

  // Apple Music CDN: только портреты артистов, никогда не обложки релизов (/Music...)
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

  // TheAudioDB — выделенный URL портрета артиста
  if (lower.includes('theaudiodb.com') || lower.includes('r2.theaudiodb.com')) {
    return true;
  }

  // Wikimedia / Wikipedia
  if (lower.includes('upload.wikimedia.org')) {
    return !lower.endsWith('.svg') && !lower.includes('disambig') && !lower.includes('question_book');
  }

  // Deezer CDN: только /images/artist/<hash>/...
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
  return url
    .replace(/\\\//g, '/')
    .replace(/\/(\d+x\d+|\{w\}x\{h\})[^/"'\s]*(\.(jpg|jpeg|png|webp))$/i, '/500x500bb.jpg');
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

async function extractAppleMusicPortrait(artistLinkUrl: string): Promise<string | null> {
  try {
    const res = await fetchWithTimeout(artistLinkUrl, 7000, {
      'User-Agent': SAFARI_UA,
      'Accept-Language': 'ru-RU,ru;q=0.9,en-US;q=0.8,en;q=0.7',
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    });
    if (!res.ok) return null;
    const rawHtml = await res.text();
    const html = rawHtml.replace(/\\\//g, '/');

    // 1. Сначала ищем официальный AMCArtistImages в любом месте HTML/JSON (самый надёжный портрет артиста)
    const amcMatches = html.match(
      /https:\/\/is\d+-ssl\.mzstatic\.com\/image\/thumb\/AMCArtistImages\d*\/[^"'\s<>\\]+?(?:\.(?:jpg|jpeg|png|webp)|\{w\}x\{h\}[^"'\s<>\\]*\.(?:jpg|jpeg|png|webp))/gi
    );
    if (amcMatches) {
      for (const m of amcMatches) {
        const candidate = normalizeApplePortraitSize(m);
        if (isValidArtistPortraitUrl(candidate)) return candidate;
      }
    }

    // 2. og:image — только если это портрет (AMCArtistImages или Features), не обложка альбома
    const ogMatch =
      html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i) ||
      html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i);
    if (ogMatch?.[1]) {
      const candidate = normalizeApplePortraitSize(ogMatch[1]);
      if (isValidArtistPortraitUrl(candidate)) return candidate;
    }

    // 3. Features-портрет из метаданных страницы артиста
    const featMatch = html.match(
      /https:\/\/is\d+-ssl\.mzstatic\.com\/image\/thumb\/Features\d*\/[^"'\s<>\\]+?(?:\.(?:jpg|jpeg|png|webp)|\{w\}x\{h\}[^"'\s<>\\]*\.(?:jpg|jpeg|png|webp))/i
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

  // 1. Уточнение артиста через его реальный трек (отсекает однофамильцев)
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

/** TheAudioDB: глобально доступен (в т.ч. в РФ без VPN), отдаёт строго портрет артиста */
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

const MUSIC_HINT_RE =
  /музыкант|певец|певица|рэпер|исполнител|диджей|группа|продюсер|композитор|хип-хоп|поп-|рок-|singer|rapper|musician|band|dj|producer|songwriter|hip[- ]hop|vocalist|artist/i;

/** Wikipedia REST API (RU → EN): работает без VPN, принимается только если статья реально о музыканте/группе */
async function findWikipediaPortrait(clean: string): Promise<string | null> {
  const langs = /[а-яё]/i.test(clean) ? ['ru', 'en'] : ['en', 'ru'];
  for (const lang of langs) {
    const titles = lang === 'ru' ? [clean, `${clean} (музыкант)`, `${clean} (рэпер)`, `${clean} (певец)`] : [clean, `${clean} (musician)`, `${clean} (rapper)`, `${clean} (singer)`];
    for (const t of titles) {
      try {
        const url = `https://${lang}.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(t)}`;
        const res = await fetchWithTimeout(url, 4500, { 'User-Agent': 'WouFY/1.3 (music player)' });
        if (!res.ok) continue;
        const data = await res.json();
        if (data?.type === 'disambiguation') continue;
        const bio = `${data?.description ?? ''} ${data?.extract ?? ''}`;
        if (!MUSIC_HINT_RE.test(bio)) continue;
        const src = data?.thumbnail?.source || data?.originalimage?.source;
        if (isValidArtistPortraitUrl(src)) return src;
      } catch {
        // ignore
      }
    }
  }
  return null;
}

async function findDeezerArtistPortrait(clean: string, sampleTitle?: string): Promise<string | null> {
  const cleanNorm = normCompare(clean);

  if (sampleTitle) {
    try {
      const cleanedTitle = cleanTrackTitle(sampleTitle);
      const dzTrackUrl = `https://api.deezer.com/search?q=${encodeURIComponent(`artist:"${clean}" track:"${cleanedTitle}"`)}&limit=8`;
      const trRes = await fetchWithTimeout(dzTrackUrl, 4000);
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
      // ignore
    }
  }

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

/**
 * Загрузить официальную аватарку (портрет) артиста:
 * 1) Apple Music Connect (строго AMCArtistImages / Features, обложки релизов отсекаются)
 * 2) TheAudioDB (работает в РФ без VPN, выделенный портрет артиста)
 * 3) Deezer API (уточнение по треку + сортировка тёзок по популярности)
 * 4) Wikipedia (только подтверждённые музыканты/группы)
 */
export async function getArtistAvatar(artist: string, tracks?: TrackFile[]): Promise<string | null> {
  const norm = normalizeArtist(artist);
  if (!norm) return null;

  const verified = VERIFIED_ARTIST_AVATARS[norm];
  if (verified) return verified;

  await initArtistAvatars();

  const cached = memoryCache.get(norm);
  if (cached && cached.length > 0) return cached;

  const lastFail = failedAt.get(norm);
  if (lastFail && Date.now() - lastFail < FAIL_TTL_MS) return null;

  const existing = inFlight.get(norm);
  if (existing) return existing;

  const task = (async (): Promise<string | null> => {
    const clean = artist.split(/[\/,&]|(?:\b(?:feat|ft)\.?\b)/i)[0].trim();
    if (!clean) return null;
    if (!isInternetAccessEnabled()) return null;

    const artistTracks = findArtistTracks(norm, tracks);
    const sampleTitle = artistTracks.find((t) => t.title && t.title.trim().length > 0)?.title?.trim();

    const saveAndReturn = (url: string) => {
      failedAt.delete(norm);
      memoryCache.set(norm, url);
      scheduleSave();
      return url;
    };

    // 1. Apple Music Connect (приоритет — самые качественные портреты)
    try {
      const artistLinkUrl = await findAppleArtistUrl(clean, sampleTitle);
      if (artistLinkUrl) {
        const portraitUrl = await extractAppleMusicPortrait(artistLinkUrl);
        if (isValidArtistPortraitUrl(portraitUrl)) return saveAndReturn(portraitUrl);
      }
    } catch {
      // ignore
    }

    // 2. Параллельно TheAudioDB и Deezer (AudioDB работает в РФ без VPN, Deezer — глобально)
    const [audioDbPic, deezerPic] = await Promise.all([
      findAudioDbPortrait(clean).catch(() => null),
      findDeezerArtistPortrait(clean, sampleTitle).catch(() => null),
    ]);
    if (isValidArtistPortraitUrl(audioDbPic)) return saveAndReturn(audioDbPic);
    if (isValidArtistPortraitUrl(deezerPic)) return saveAndReturn(deezerPic);

    // 3. Wikipedia (проверенные статьи о музыкантах/группах)
    const wikiPic = await findWikipediaPortrait(clean).catch(() => null);
    if (isValidArtistPortraitUrl(wikiPic)) return saveAndReturn(wikiPic);

    failedAt.set(norm, Date.now());
    return null;
  })().finally(() => {
    inFlight.delete(norm);
  });

  inFlight.set(norm, task);
  return task;
}
