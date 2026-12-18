import { TrackFile } from '../types';

/**
 * Порядок очереди. Единый источник правды — движок (audioEngine): сортировка и поиск применяются ИМЕННО к очереди,
 * поэтому плеер идёт ровно по тому списку, который вы видите (раньше поиск лишь прятал строки, а играла вся библиотека).
 */
export type SortOption = 'default' | 'recent' | 'title' | 'artist';

export interface TrackFilterState {
  query?: string;
  searchLyrics?: boolean;
  artist: string | null;
  album: string | null;
  sort: SortOption;
  /** Ортогональный флаг «По альбомам (1→N)» — свободно совмещается с «Недавно добавленные» и другими сортировками */
  groupByAlbum: boolean;
  onlyWithLyrics: boolean;
  onlyWithArtwork: boolean;
}

export const DEFAULT_TRACK_FILTER: TrackFilterState = {
  query: '',
  searchLyrics: false,
  artist: null,
  album: null,
  sort: 'default',
  groupByAlbum: false,
  onlyWithLyrics: false,
  onlyWithArtwork: false,
};

export interface AlbumFacet {
  key: string;
  name: string;
  artist: string;
  artworkUri?: string;
  count: number;
  latestMtime: number;
  searchKey: string;
}

export interface ArtistFacet {
  key: string;
  name: string;
  artworkUri?: string;
  count: number;
  latestMtime: number;
  searchKey: string;
}

export const UNKNOWN_ARTIST = 'Неизвестный исполнитель';

/** Обратная совместимость: устаревшее значение `'album'` превращается в `{ sort: 'default', groupByAlbum: true }` */
export function normalizeSortAndGroup(
  sort?: SortOption | 'album' | string,
  groupByAlbum?: boolean
): { sort: SortOption; groupByAlbum: boolean } {
  if (sort === 'album') {
    return { sort: 'default', groupByAlbum: groupByAlbum ?? true };
  }
  const normalized: SortOption =
    sort === 'recent' || sort === 'title' || sort === 'artist' || sort === 'default' ? sort : 'default';
  return { sort: normalized, groupByAlbum: Boolean(groupByAlbum) };
}

// «натуральное» сравнение: 2 < 10, регистр и ё/е не важны, кириллица и латиница сортируются каждая по алфавиту
let collator: Intl.Collator | null = null;
try {
  collator = new Intl.Collator(['ru', 'en'], { numeric: true, sensitivity: 'base' });
} catch {
  collator = null;
}

/** убираем ведущие кавычки/скобки/символы, чтобы «(Intro)» и «"Name"» вставали по первой букве */
const sortKey = (s: string) => (s || '').trim().replace(/^[^\p{L}\p{N}]+/u, '');

const cmp = (a: string, b: string): number => {
  const ka = sortKey(a);
  const kb = sortKey(b);
  if (collator) {
    try {
      return collator.compare(ka, kb);
    } catch {
      // fallback
    }
  }
  return ka.localeCompare(kb, ['ru', 'en'], { numeric: true, sensitivity: 'base' });
};

function trackNo(t: TrackFile): number {
  if (t.trackNumber && !isNaN(t.trackNumber)) return t.trackNumber;
  const m = t.filename.match(/^(\d{1,3})[\s.\-_)]+\D/);
  return m ? parseInt(m[1], 10) : Number.MAX_SAFE_INTEGER;
}

function compareAlbumTrackOrder(a: TrackFile, b: TrackFile): number {
  const da = a.discNumber ?? 1;
  const db = b.discNumber ?? 1;
  if (da !== db) return da - db;
  const na = trackNo(a);
  const nb = trackNo(b);
  if (na !== nb) return na - nb;
  return cmp(a.title, b.title);
}

export function applySort(list: TrackFile[], mode: SortOption): TrackFile[] {
  if (mode === 'default') return list;
  const copy = [...list];
  if (mode === 'recent') {
    return copy.sort((a, b) => (b.mtime ?? 0) - (a.mtime ?? 0) || cmp(a.title, b.title));
  }
  if (mode === 'title') {
    return copy.sort((a, b) => cmp(a.title, b.title) || cmp(a.artist, b.artist));
  }
  // artist
  return copy.sort((a, b) => {
    const ua = a.artist === UNKNOWN_ARTIST ? 1 : 0;
    const ub = b.artist === UNKNOWN_ARTIST ? 1 : 0;
    if (ua !== ub) return ua - ub; // «неизвестные» — в конец
    return cmp(a.artist, b.artist) || cmp(a.album || '', b.album || '') || trackNo(a) - trackNo(b) || cmp(a.title, b.title);
  });
}

interface AlbumBucket {
  key: string;
  albumName: string;
  isSingle: boolean;
  maxMtime: number;
  primaryArtist: string;
  tracks: TrackFile[];
}

export function applySortAndGroup(
  list: TrackFile[],
  sort: SortOption,
  groupByAlbum: boolean,
  filterAlbum?: string | null
): TrackFile[] {
  if (list.length <= 1) return list;

  if (filterAlbum) {
    const copy = [...list];
    if (sort === 'default' || groupByAlbum) {
      return copy.sort(compareAlbumTrackOrder);
    }
    if (sort === 'recent') {
      return copy.sort((a, b) => (b.mtime ?? 0) - (a.mtime ?? 0) || cmp(a.title, b.title));
    }
    if (sort === 'title') {
      return copy.sort((a, b) => cmp(a.title, b.title) || cmp(a.artist, b.artist));
    }
    return copy.sort((a, b) => {
      const ua = a.artist === UNKNOWN_ARTIST ? 1 : 0;
      const ub = b.artist === UNKNOWN_ARTIST ? 1 : 0;
      if (ua !== ub) return ua - ub;
      return cmp(a.artist, b.artist) || trackNo(a) - trackNo(b) || cmp(a.title, b.title);
    });
  }

  if (groupByAlbum) {
    const bucketMap = new Map<string, AlbumBucket>();
    for (const t of list) {
      const alb = t.album?.trim();
      const isSingle = !alb || alb === 'Сингл';
      const key = isSingle
        ? sort === 'recent'
          ? `single:${t.id}`
          : 'single:__all__'
        : `album:${alb.toLowerCase()}`;
      let bucket = bucketMap.get(key);
      const mtime = t.mtime ?? 0;
      if (!bucket) {
        bucket = {
          key,
          albumName: isSingle ? 'Сингл' : alb,
          isSingle,
          maxMtime: mtime,
          primaryArtist: t.artist && t.artist !== UNKNOWN_ARTIST ? t.artist : UNKNOWN_ARTIST,
          tracks: [t],
        };
        bucketMap.set(key, bucket);
      } else {
        bucket.tracks.push(t);
        if (mtime > bucket.maxMtime) bucket.maxMtime = mtime;
        if (bucket.primaryArtist === UNKNOWN_ARTIST && t.artist && t.artist !== UNKNOWN_ARTIST) {
          bucket.primaryArtist = t.artist;
        }
      }
    }

    const buckets = Array.from(bucketMap.values());
    if (sort === 'recent') {
      buckets.sort((a, b) => b.maxMtime - a.maxMtime || cmp(a.albumName, b.albumName));
      for (const b of buckets) {
        if (b.tracks.length > 1) b.tracks.sort(compareAlbumTrackOrder);
      }
    } else if (sort === 'artist') {
      buckets.sort((a, b) => {
        const ua = a.primaryArtist === UNKNOWN_ARTIST ? 1 : 0;
        const ub = b.primaryArtist === UNKNOWN_ARTIST ? 1 : 0;
        if (ua !== ub) return ua - ub;
        const artC = cmp(a.primaryArtist, b.primaryArtist);
        if (artC !== 0) return artC;
        if (a.isSingle !== b.isSingle) return a.isSingle ? 1 : -1;
        return cmp(a.albumName, b.albumName);
      });
      for (const b of buckets) {
        if (b.tracks.length > 1) b.tracks.sort(compareAlbumTrackOrder);
      }
    } else if (sort === 'title') {
      buckets.sort((a, b) => {
        if (a.isSingle !== b.isSingle) return a.isSingle ? 1 : -1;
        return cmp(a.albumName, b.albumName);
      });
      for (const b of buckets) {
        if (b.tracks.length > 1) b.tracks.sort((x, y) => cmp(x.title, y.title) || cmp(x.artist, y.artist));
      }
    } else {
      // default: альбомы А–Я, синглы в конец, внутри 1→N
      buckets.sort((a, b) => {
        if (a.isSingle !== b.isSingle) return a.isSingle ? 1 : -1;
        return cmp(a.albumName, b.albumName);
      });
      for (const b of buckets) {
        if (b.tracks.length > 1) b.tracks.sort(compareAlbumTrackOrder);
      }
    }

    const out: TrackFile[] = [];
    for (const b of buckets) {
      for (const t of b.tracks) out.push(t);
    }
    return out;
  }

  return applySort(list, sort);
}

export function applyTrackFilterAndSort(tracks: TrackFile[], f: TrackFilterState): TrackFile[] {
  let list = tracks;
  const q = normQuery(f.query ?? '');
  if (q) {
    list = list.filter((t) => matchesQuery(t, q, Boolean(f.searchLyrics)));
  }
  if (f.artist) {
    const targetKey = canonicalArtistKey(f.artist);
    list = list.filter((t) => splitArtists(t.artist).some((a) => canonicalArtistKey(a) === targetKey));
  }
  if (f.album) {
    const targetAlbum = f.album.trim().toLowerCase();
    list = list.filter((t) => (t.album || '').trim().toLowerCase() === targetAlbum);
  }
  if (f.onlyWithLyrics) {
    list = list.filter((t) => Boolean(t.lyrics?.trim() || t.syncedLyrics?.length));
  }
  if (f.onlyWithArtwork) {
    list = list.filter((t) => Boolean(t.artworkUri));
  }
  return applySortAndGroup(list, f.sort, f.groupByAlbum, f.album);
}

const isMixedCase = (s: string) => s !== s.toUpperCase() && s !== s.toLowerCase();

/** Предвычисляет фасеты альбомов и артистов за один проход по библиотеке */
export function buildLibraryFacets(tracks: TrackFile[]): { albums: AlbumFacet[]; artists: ArtistFacet[] } {
  const albumMap = new Map<string, AlbumFacet>();
  const artistMap = new Map<string, ArtistFacet>();

  for (const t of tracks) {
    const mtime = t.mtime ?? 0;
    const alb = t.album?.trim();
    if (alb && alb !== 'Сингл') {
      const key = alb.toLowerCase();
      const cur = albumMap.get(key);
      if (!cur) {
        const artist = t.artist && t.artist !== UNKNOWN_ARTIST ? t.artist : '';
        albumMap.set(key, {
          key,
          name: alb,
          artist,
          artworkUri: t.artworkUri || undefined,
          count: 1,
          latestMtime: mtime,
          searchKey: `${alb} ${artist}`.toLowerCase(),
        });
      } else {
        cur.count += 1;
        if (mtime > cur.latestMtime) cur.latestMtime = mtime;
        if (!cur.artworkUri && t.artworkUri) cur.artworkUri = t.artworkUri;
        if (!cur.artist && t.artist && t.artist !== UNKNOWN_ARTIST) {
          cur.artist = t.artist;
          cur.searchKey = `${cur.name} ${cur.artist}`.toLowerCase();
        }
        if (isMixedCase(alb) && !isMixedCase(cur.name)) {
          cur.name = alb;
        }
      }
    }

    for (const a of splitArtists(t.artist)) {
      if (!a || a === UNKNOWN_ARTIST) continue;
      const key = canonicalArtistKey(a);
      if (!key) continue;
      const cur = artistMap.get(key);
      if (!cur) {
        artistMap.set(key, {
          key,
          name: a,
          artworkUri: t.artworkUri || undefined,
          count: 1,
          latestMtime: mtime,
          searchKey: a.toLowerCase(),
        });
      } else {
        cur.count += 1;
        if (mtime > cur.latestMtime) cur.latestMtime = mtime;
        if (!cur.artworkUri && t.artworkUri) cur.artworkUri = t.artworkUri;
        if (isMixedCase(a) && !isMixedCase(cur.name)) {
          cur.name = a;
          cur.searchKey = a.toLowerCase();
        }
      }
    }
  }

  const albums = Array.from(albumMap.values()).sort((a, b) => cmp(a.name, b.name));
  const artists = Array.from(artistMap.values()).sort((a, b) => b.count - a.count || cmp(a.name, b.name));
  return { albums, artists };
}

/** Нормализованный запрос поиска (пустая строка — фильтра нет) */
export const normQuery = (q: string) => q.trim().toLowerCase();

/** Канонический ключ имени артиста (без учёта регистра и лишних пробелов) */
export function canonicalArtistKey(name: string): string {
  return (name || '').trim().replace(/\s+/g, ' ').toLowerCase();
}

/**
 * Разбивает строку исполнителей на отдельных артистов (NEXTIME/mildix -> ['NEXTIME', 'mildix'])
 * Корректно обрабатывает слэши, запятые, &, feat., ft., vs., x и убирает дубли по регистру.
 */
export function splitArtists(artistString?: string): string[] {
  if (!artistString || !artistString.trim()) return [UNKNOWN_ARTIST];
  const trimmed = artistString.trim();
  if (/^ac\/dc$/i.test(trimmed)) return ['AC/DC'];

  const parts = trimmed
    .split(/\s*(?:\/|\\|;|,|\bfeat\.?|\bft\.?|\bvs\.?|\bx\b|&)\s*/i)
    .map((s) => s.trim().replace(/\s+/g, ' '))
    .filter((s) => s.length > 0);
  if (parts.length === 0) return [trimmed];

  const seen = new Set<string>();
  const unique: string[] = [];
  for (const p of parts) {
    const key = canonicalArtistKey(p);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    unique.push(p);
  }
  return unique.length > 0 ? unique : [trimmed];
}

export function matchesQuery(t: TrackFile, q: string, searchLyrics = false): boolean {
  if (!q) return true;
  const lowerQ = q.toLowerCase();
  const titleMatch = t.title.toLowerCase().includes(lowerQ);
  const artistMatch =
    t.artist.toLowerCase().includes(lowerQ) ||
    splitArtists(t.artist).some((a) => a.toLowerCase().includes(lowerQ));
  const albumMatch = !!t.album && t.album.toLowerCase().includes(lowerQ);
  const fileMatch = t.filename.toLowerCase().includes(lowerQ);
  if (titleMatch || artistMatch || albumMatch || fileMatch) return true;
  if (searchLyrics) {
    if (t.lyrics && t.lyrics.toLowerCase().includes(lowerQ)) return true;
    if (t.syncedLyrics && t.syncedLyrics.some((l) => l.text.toLowerCase().includes(lowerQ))) return true;
  }
  return false;
}
