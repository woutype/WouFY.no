import * as FileSystem from 'expo-file-system/legacy';
import { parseAudioTags } from './id3Parser';
import { loadCachedTracks, saveCachedTracks, pruneDeletedTrackState, DATA_DIR, ensureDataDir, normalizeTrackId, resolveTrackUri } from './library';
import { AudioExtension, TrackFile } from '../types';
import { WoufyFX } from '../../modules/woufy-fx';
import { cleanupOrphanCovers, cleanupOrphanLyrics, cleanupTrash, cleanupTempCache } from './storageService';
import { cachePathFor } from './lyrics';
import { isUserCover, needsThumb, THUMB_PX } from './artwork';

/** Основная папка для музыки (пользователь может класть треки и сюда, и прямо в корень WouFY.no) */
export const MUSIC_DIR_NAME = 'Music';
const AUDIO_RE = /\.(mp3|m4a|aac|wav|flac|aiff?)$/i;
const NON_DIR_RE = /\.(jpe?g|png|txt|cue|log|m3u8?|pdf|nfo|webp|gif|heic|ds_store|plist)$/i;

const docDir = () => FileSystem.documentDirectory ?? '';
export const musicDir = () => `${docDir()}${MUSIC_DIR_NAME}/`;

let cleaned = false;

/** Одноразовая уборка старых служебных файлов из Documents */
async function cleanupLegacy(): Promise<void> {
  if (cleaned) return;
  cleaned = true;
  const root = docDir();
  try {
    const hint = `${root}Положи музыку в папку Music.txt`;
    const hi = await FileSystem.getInfoAsync(hint);
    if (hi.exists) await FileSystem.deleteAsync(hint, { idempotent: true });

    const legacyLyrics = `${root}lyrics_cache/`;
    const li = await FileSystem.getInfoAsync(legacyLyrics);
    if (li.exists && li.isDirectory) {
      const target = `${DATA_DIR}lyrics_cache/`;
      await FileSystem.makeDirectoryAsync(target, { intermediates: true }).catch(() => {});
      const names = await FileSystem.readDirectoryAsync(legacyLyrics).catch(() => [] as string[]);
      for (const n of names) {
        await FileSystem.moveAsync({ from: `${legacyLyrics}${n}`, to: `${target}${n}` }).catch(() => {});
      }
      await FileSystem.deleteAsync(legacyLyrics, { idempotent: true }).catch(() => {});
    }
  } catch (e) {
    console.warn('[fileScanner] legacy cleanup failed:', e);
  }
}

/** Создаёт структуру папок приложения */
export async function ensureAppFolders(): Promise<void> {
  try {
    const dir = musicDir();
    const info = await FileSystem.getInfoAsync(dir);
    if (!info.exists) await FileSystem.makeDirectoryAsync(dir, { intermediates: true });
    await ensureDataDir();
    await cleanupLegacy();
  } catch (e) {
    console.warn('[fileScanner] ensureAppFolders failed:', e);
  }
}

interface RawFoundFile {
  id?: string;
  uri: string;
  name: string;
  size?: number;
  mtime?: number;
}

/**
 * JS-сбор файлов (запасной вариант, если нативный модуль недоступен):
 * проверяет расширения по именам и рекурсивно заходит в подпапки (исключая скрытые служебные папки).
 */
async function collectJS(dir: string, out: RawFoundFile[], lrc: Set<string>, root: string) {
  let items: string[] = [];
  try {
    items = await FileSystem.readDirectoryAsync(dir);
  } catch {
    return;
  }

  const subdirs: string[] = [];
  for (const item of items) {
    if (item.startsWith('.')) continue; // скрытые папки и файлы (.woufy, .Trash, .DS_Store)
    const itemUri = `${dir}${item}`;
    if (AUDIO_RE.test(item)) {
      const id = normalizeTrackId(itemUri);
      const uri = resolveTrackUri(id);
      out.push({ id, uri, name: item });
    } else if (/\.lrc$/i.test(item)) {
      const id = normalizeTrackId(itemUri);
      lrc.add(resolveTrackUri(id));
    } else if (!NON_DIR_RE.test(item)) {
      subdirs.push(itemUri);
    }
  }

  if (subdirs.length > 0) {
    await Promise.all(
      subdirs.map(async (s) => {
        try {
          const info = await FileSystem.getInfoAsync(s);
          if (info.exists && info.isDirectory) await collectJS(`${s}/`, out, lrc, root);
        } catch {
          /* ignore */
        }
      })
    );
  }
}

function parseName(baseName: string): { title: string; artist: string } {
  const clean = baseName.replace(/^\d{1,3}[\s.\-_)]+(?=\D)/, '').trim() || baseName;
  if (clean.includes(' - ')) {
    const parts = clean.split(' - ');
    return { artist: parts[0].trim(), title: parts.slice(1).join(' - ').trim() };
  }
  return { title: clean, artist: 'Неизвестный исполнитель' };
}

export interface ScanResult {
  tracks: TrackFile[];
  added: number;
  removed: number;
  /** сколько треков ещё без прочитанных тегов */
  untagged: number;
}

const collator = new Intl.Collator('ru', { numeric: true, sensitivity: 'base' });

let scanning: Promise<ScanResult> | null = null;
let gcTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * МГНОВЕННЫЙ показ библиотеки (архитектура Spotify Local Files).
 * Сканирует директорию нативного файлового хранилища за миллисекунды.
 * Новые файлы сразу появляются на экране с парсингом из имени файла,
 * а теги и обложки дочитываются аппаратным ImageIO в фоне без фризов UI.
 */
export function scanLibrary(): Promise<ScanResult> {
  if (scanning) return scanning;
  scanning = doScan().finally(() => {
    scanning = null;
  });
  return scanning;
}

function quickTrack(f: RawFoundFile, id: string, ext: AudioExtension, lrcUri?: string): TrackFile {
  const normId = normalizeTrackId(id || f.id || f.uri || f.name);
  const uri = resolveTrackUri(normId);
  const baseName = f.name.replace(/\.[^/.]+$/, '');
  const fb = parseName(baseName);
  let trackNumber: number | undefined;
  const m = baseName.match(/^(\d{1,3})[\s.\-_)]+\D/);
  if (m) trackNumber = parseInt(m[1], 10);
  return {
    id: normId,
    uri,
    filename: f.name,
    title: fb.title,
    artist: fb.artist,
    album: 'Сингл',
    trackNumber,
    lrcUri,
    size: f.size,
    mtime: f.mtime,
    extension: ext,
    tagged: false,
  };
}

async function doScan(): Promise<ScanResult> {
  if (gcTimer) {
    clearTimeout(gcTimer);
    gcTimer = null;
  }
  await ensureAppFolders();
  if (__DEV__ && !WoufyFX) {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { seedExpoGoTestTracks } = require('./devTestTracks') as typeof import('./devTestTracks');
    await seedExpoGoTestTracks(musicDir());
  }

  const cachedTracks = await loadCachedTracks();
  const cacheMap = new Map<string, TrackFile>(cachedTracks.map((t) => [t.id, t]));

  const found: RawFoundFile[] = [];
  const lrcSet = new Set<string>();
  const root = docDir();

  // 1. Быстрое сканирование (нативное через Swift или fallback через JS)
  let nativeSuccess = false;
  if (WoufyFX?.nativeScanDirectory) {
    try {
      const nativeItems = await WoufyFX.nativeScanDirectory(root);
      if (Array.isArray(nativeItems)) {
        for (const item of nativeItems) {
          const id = normalizeTrackId(item.id || item.uri || item.filename);
          const uri = resolveTrackUri(id);
          found.push({
            id,
            uri,
            name: item.filename,
            size: item.size,
            mtime: item.mtime,
          });
          if (item.lrcUri) lrcSet.add(uri.replace(/\.[^/.]+$/, '.lrc'));
        }
        nativeSuccess = true;
      }
    } catch (e) {
      console.warn('[fileScanner] nativeScanDirectory fallback to JS:', e);
    }
  }

  if (!nativeSuccess) {
    // Сканируем и корень Documents, и Music, избегая дублирования
    await collectJS(root, found, lrcSet, root);
  }

  const tracks: TrackFile[] = [];
  let added = 0;
  let untagged = 0;
  const seen = new Set<string>();

  for (const f of found) {
    const id = normalizeTrackId(f.id || f.uri || f.name);
    const uri = resolveTrackUri(id);
    if (seen.has(id)) continue;
    seen.add(id);

    const lrcUri = uri.replace(/\.[^/.]+$/, '.lrc');
    const hasLrc = lrcSet.has(lrcUri);

    const cached = cacheMap.get(id);
    if (cached) {
      // Инкрементальная сверка: если размер и дата изменения не менялись (или трек только что скачан с онлайн-обложкой), берём готовые теги из кэша
      const sizeChanged = Boolean(f.size && cached.size && f.size !== cached.size);
      const mtimeChanged = Boolean(
        !isUserCover(cached.artworkUri) && f.mtime && cached.mtime && f.mtime !== cached.mtime
      );
      const changed = sizeChanged || mtimeChanged;

      if (!changed && cached.tagged) {
        tracks.push({
          ...cached,
          id,
          uri,
          lrcUri: hasLrc ? lrcUri : undefined,
          size: f.size ?? cached.size,
          mtime: f.mtime ?? cached.mtime,
        });
        continue;
      }
      if (!changed && cached.tagged === false) {
        tracks.push({
          ...cached,
          id,
          uri,
          lrcUri: hasLrc ? lrcUri : undefined,
          size: f.size ?? cached.size,
          mtime: f.mtime ?? cached.mtime,
        });
        untagged++;
        continue;
      }
    }

    const extMatch = f.name.match(/\.([a-z0-9]+)$/i);
    let ext = (extMatch ? extMatch[1].toLowerCase() : 'mp3') as string;
    if (ext === 'aif') ext = 'aiff';

    const fresh = quickTrack(f, id, ext as AudioExtension, hasLrc ? lrcUri : undefined);
    if (cached && isUserCover(cached.artworkUri)) {
      fresh.artworkUri = cached.artworkUri;
      fresh.thumbDone = true;
    }
    tracks.push(fresh);
    if (!cached) added++;
    untagged++;
  }

  const removed = cachedTracks.filter((t) => !seen.has(t.id)).length;
  tracks.sort((a, b) => collator.compare(a.id, b.id));

  // Кэш обновляем сразу, чтобы мгновенный запуск работал даже при внезапном закрытии
  if (added > 0 || removed > 0) saveCachedTracks(tracks);

  // Автоматическая сборка мусора (отложена на 4 сек, чтобы не замедлять старт приложения):
  // отменяемый таймер гарантирует, что устаревший скан никогда не удалит данные свежедобавленных треков
  if (gcTimer) clearTimeout(gcTimer);
  gcTimer = setTimeout(() => {
    gcTimer = null;
    const validIds = new Set(tracks.map((t) => t.id));
    const activeLrcNames = new Set(
      tracks.map((t) => cachePathFor(t).split('/').pop()).filter((n): n is string => Boolean(n))
    );
    cleanupTrash().catch(() => {});
    cleanupTempCache().catch(() => {});
    cleanupOrphanLyrics(activeLrcNames).catch(() => {});
    // Чистим обложки здесь только если сейчас нет активного обогащения и нет новых неразмеченных треков
    // (иначе enrichTracks сам выполнит gcCovers после записи свежих миниатюр)
    if (removed > 0 && untagged === 0 && !enriching) {
      gcCovers(tracks);
    }
    pruneDeletedTrackState(validIds).catch(() => {});
  }, 4000);

  return { tracks, added, removed, untagged };
}

let enriching = false;

/** Удаляет из covers/ всё, на что не ссылается ни один трек (старые полноразмерные копии, дубликаты, удалённые треки) */
function gcCovers(tracks: Iterable<TrackFile>): void {
  const active = new Set<string>();
  for (const t of tracks) {
    const file = t.artworkUri?.split('/').pop();
    if (file) active.add(file);
  }
  cleanupOrphanCovers(active).catch(() => {});
}

/**
 * Высокоскоростное фоновое чтение тегов и обложек (как в Spotify).
 * При наличии нативного модуля читает через AVURLAsset и сжимает обложки в 512x512 JPEG нативно (ImageIO),
 * минуя медленный JS-bridge и base64.
 */
export async function enrichTracks(
  tracks: TrackFile[],
  onBatch: (updated: TrackFile[]) => void,
  isCancelled: () => boolean = () => false,
  /** id треков, чьи теги и обложки нужны в первую очередь (играющий и ближайшие в очереди) */
  priority: string[] = []
): Promise<boolean> {
  if (enriching) return false;
  const rank = new Map(priority.map((id, i) => [id, i]));
  const byRank = (a: TrackFile, b: TrackFile) => (rank.get(a.id) ?? 1e9) - (rank.get(b.id) ?? 1e9);
  const todo = tracks.filter((t) => t.tagged === false).sort(byRank);

  if (todo.length === 0 && !tracks.some(needsThumb)) {
    gcCovers(tracks);
    return true;
  }
  enriching = true;

  try {
    const all = new Map(tracks.map((t) => [t.id, t]));
    let pending: TrackFile[] = [];
    let lastFlush = Date.now();
    let sinceSave = 0;

    const coversDir = `${DATA_DIR}covers/`;
    const useNative = Boolean(WoufyFX?.nativeExtractMetadata);
    const BATCH = useNative ? 32 : 8;

    /** Лёгкие миниатюры (JPEG ~192px, имя = хэш содержимого → общий файл на альбом). Текст к этому моменту уже на экране. */
    const thumbPass = async (list: TrackFile[]) => {
      if (list.length === 0) return;
      const nativeThumbOk = new Set<string>();
      if (WoufyFX?.nativeExtractThumbnails) {
        const TB = 16;
        for (let j = 0; j < list.length; j += TB) {
          if (isCancelled()) return;
          const chunk = list.slice(j, j + TB);
          try {
            const res = await WoufyFX.nativeExtractThumbnails(
              chunk.map((t) => ({ id: t.id, uri: t.uri })),
              coversDir,
              THUMB_PX
            );
            const found = new Map(res.map((r) => [r.id, r.artworkUri]));
            const upd = chunk.map((t) => {
              nativeThumbOk.add(t.id);
              const cur = all.get(t.id) ?? t;
              const art = found.get(t.id);
              return { ...cur, artworkUri: art ?? cur.artworkUri, thumbDone: true };
            });
            for (const u of upd) all.set(u.id, u);
            onBatch(upd);
            sinceSave += upd.length;
          } catch (e) {
            console.warn('[fileScanner] nativeExtractThumbnails error:', e);
            break;
          }
          await new Promise((r) => setTimeout(r, 4));
        }
      }

      // JS fallback для треков, для которых нативное извлечение миниатюр не запускалось или завершилось ошибкой
      const missing = list.filter((t) => {
        const cur = all.get(t.id);
        return !cur?.artworkUri && !cur?.thumbDone && !nativeThumbOk.has(t.id);
      });
      if (missing.length > 0) {
        for (const t of missing) {
          if (isCancelled()) return;
          try {
            const meta = await parseAudioTags(t.uri, t.id, t.extension);
            const cur = all.get(t.id) ?? t;
            const upd: TrackFile = {
              ...cur,
              artworkUri: meta.artworkUri ?? cur.artworkUri,
              thumbDone: true,
              lyrics: meta.lyrics ?? cur.lyrics,
              syncedLyrics: meta.syncedLyrics ?? cur.syncedLyrics,
            };
            all.set(t.id, upd);
            if (meta.artworkUri || meta.lyrics || meta.syncedLyrics) {
              onBatch([upd]);
            }
            sinceSave++;
          } catch {
            const cur = all.get(t.id) ?? t;
            all.set(t.id, { ...cur, thumbDone: true });
          }
        }
      }
    };

    // Фаза 1: только текстовые теги (название, артист…) — отдаются на экран первыми
    for (let i = 0; i < todo.length; i += BATCH) {
      if (isCancelled()) break;
      const batch = todo.slice(i, i + BATCH);

      let done: TrackFile[] = [];

      if (useNative && WoufyFX?.nativeExtractMetadata) {
        try {
          const rawMetas = await WoufyFX.nativeExtractMetadata(
            batch.map((t) => ({ id: t.id, uri: t.uri })),
            coversDir
          );
          const metaMap = new Map(rawMetas.map((m) => [m.id, m]));

          done = batch.map((t) => {
            const meta = metaMap.get(t.id);
            const baseName = t.filename.replace(/\.[^/.]+$/, '');
            const fb = parseName(baseName);
            const artworkUri = meta?.artworkUri ?? t.artworkUri;
            return {
              ...t,
              title: meta?.title?.trim() || fb.title,
              artist: meta?.artist?.trim() || fb.artist,
              album: meta?.album?.trim() || 'Сингл',
              artworkUri,
              thumbDone: Boolean(artworkUri),
              lyrics: meta?.lyrics ?? t.lyrics,
              bpmTag: meta?.bpmTag ?? t.bpmTag,
              trackNumber: meta?.trackNumber ?? t.trackNumber,
              discNumber: meta?.discNumber ?? t.discNumber,
              tagged: true,
            };
          });
        } catch (nativeErr) {
          console.warn('[fileScanner] nativeExtractMetadata error, fallback to JS for batch:', nativeErr);
        }
      }

      // Если нативный метод не сработал или отсутствует — JS fallback
      if (done.length === 0) {
        done = await Promise.all(
          batch.map(async (t) => {
            const meta = await parseAudioTags(t.uri, t.id, t.extension);
            const baseName = t.filename.replace(/\.[^/.]+$/, '');
            const fb = parseName(baseName);
            return {
              ...t,
              title: meta.title?.trim() || fb.title,
              artist: meta.artist?.trim() || fb.artist,
              album: meta.album?.trim() || 'Сингл',
              artworkUri: meta.artworkUri,
              thumbDone: true, // JS-парсер сохраняет обложку один раз (по хэшу содержимого), ужимать нечем
              lyrics: meta.lyrics,
              syncedLyrics: meta.syncedLyrics,
              bpmTag: meta.bpm,
              trackNumber: meta.trackNumber ?? t.trackNumber,
              discNumber: meta.discNumber,
              tagged: true,
            };
          })
        );
      }

      for (const u of done) all.set(u.id, u);
      pending.push(...done);
      sinceSave += done.length;

      // Первая пачка (играющий трек) отдаётся немедленно
      if (Date.now() - lastFlush > 600 || i === 0) {
        onBatch(pending);
        pending = [];
        lastFlush = Date.now();
      }

      // Миниатюры самой первой (приоритетной) пачки — сразу, чтобы видимая часть очереди не ждала всю библиотеку
      if (i === 0) {
        if (pending.length) {
          onBatch(pending);
          pending = [];
        }
        await thumbPass(done.filter(needsThumb));
      }

      // Сохраняем кэш сразу после первой пачки (активный трек) и каждые 60 треков
      if (i === 0 || sinceSave >= 60) {
        sinceSave = 0;
        saveCachedTracks([...all.values()]);
      }

      await new Promise((r) => setTimeout(r, useNative ? 4 : 12));
    }

    if (isCancelled()) return false;
    if (pending.length) onBatch(pending);

    // Фаза 2: миниатюры остальных треков (приоритетные — первыми); заодно миграция старых полноразмерных копий
    await thumbPass([...all.values()].filter(needsThumb).sort(byRank));

    if (isCancelled()) return false;
    await saveCachedTracks([...all.values()]);
    gcCovers(all.values());
  } finally {
    enriching = false;
  }
  return true;
}

/**
 * Наблюдатель за файловой системой на уровне ядра iOS:
 * когда пользователь закидывает файлы через «Файлы», AirDrop или Telegram,
 * сразу вызывается onChanged.
 */
export function startLibraryWatcher(onChanged: () => void): () => void {
  const root = docDir();
  if (WoufyFX?.startDirectoryWatcher) {
    try {
      WoufyFX.startDirectoryWatcher(root);
      const sub = WoufyFX.addListener('onLibraryChanged', onChanged);
      return () => {
        sub.remove();
        WoufyFX?.stopDirectoryWatcher?.();
      };
    } catch (e) {
      console.warn('[fileScanner] failed to start native directory watcher:', e);
    }
  }
  return () => {};
}
