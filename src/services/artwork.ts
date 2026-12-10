import * as FileSystem from 'expo-file-system/legacy';
import { WoufyFX } from '../../modules/woufy-fx';
import { DATA_DIR } from './library';
import { TrackFile } from '../types';
import { parseAudioTags } from './id3Parser';

/** Размер миниатюры (px по длинной стороне): хватает для строк очереди/статистики на 3x-экранах */
export const THUMB_PX = 192;

const COVERS_DIR = `${DATA_DIR}covers/`;
/** Оригиналы обложек для главного экрана: временный кэш (iOS может его чистить, хранится не более 16 файлов) */
const originalsDir = () => `${FileSystem.cacheDirectory ?? ''}artwork/`;

/** Обложка выбрана пользователем (онлайн/галерея) — её нельзя подменять обложкой из тегов */
export function isUserCover(uri?: string): boolean {
  if (!uri) return false;
  const name = uri.split('/').pop() ?? '';
  return name.startsWith('online_') || name.startsWith('user_') || !uri.startsWith(COVERS_DIR);
}

/** Нужно ли сформировать миниатюру (теги прочитаны, но миниатюры ещё нет, либо это старая полноразмерная копия) */
export function needsThumb(t: TrackFile): boolean {
  return t.tagged === true && !t.thumbDone && !isUserCover(t.artworkUri);
}

const memo = new Map<string, string | null>();
const inFlight = new Map<string, Promise<string | null>>();
const MEMO_MAX = 12;

function memoSet(key: string, val: string | null) {
  memo.set(key, val);
  if (memo.size > MEMO_MAX) memo.delete(memo.keys().next().value as string);
}

/** Сбрасывает кэш оригиналов обложек (после редактирования тегов или очистки кэша) */
export function invalidateArtworkCache(trackId?: string) {
  if (trackId) {
    memo.delete(trackId);
    inFlight.delete(trackId);
  } else {
    memo.clear();
    inFlight.clear();
  }
}

/** Мгновенное синхронное получение уже прочитанного оригинала обложки (без мигания при перелистывании) */
export function peekFullArtwork(t?: TrackFile): string | undefined {
  if (!t) return undefined;
  if (isUserCover(t.artworkUri)) return t.artworkUri;
  const hit = memo.get(t.id);
  return hit ?? undefined;
}

/**
 * Оригинал обложки без сжатия: байты берутся прямо из тега аудиофайла (нативно, без base64 через JS).
 * null — оригинала нет (в этом случае UI остаётся на миниатюре).
 */
export async function getFullArtwork(t: TrackFile): Promise<string | null> {
  if (isUserCover(t.artworkUri)) return t.artworkUri ?? null;
  const key = t.id;
  const hit = memo.get(key);
  if (hit) {
    const info = await FileSystem.getInfoAsync(hit).catch(() => null);
    if (info?.exists) {
      memo.delete(key);
      memo.set(key, hit);
      return hit;
    }
    memo.delete(key);
  } else if (hit === null) {
    return t.artworkUri ?? null;
  }

  const existing = inFlight.get(key);
  if (existing) return existing;

  const task = (async (): Promise<string | null> => {
    // 1. Нативный Swift метод (быстро, аппаратно)
    if (WoufyFX?.nativeExtractArtwork) {
      try {
        const uri = await WoufyFX.nativeExtractArtwork(t.uri, originalsDir());
        if (uri) {
          memoSet(key, uri);
          return uri;
        }
      } catch (e) {
        console.warn('[artwork] nativeExtractArtwork failed:', e);
      }
    }

    // 2. JS fallback: читаем оригинальные несжатые байты обложки из тегов во временный кэш originalsDir()
    try {
      const meta = await parseAudioTags(t.uri, t.id, t.extension, originalsDir());
      if (meta.artworkUri) {
        memoSet(key, meta.artworkUri);
        return meta.artworkUri;
      }
    } catch (e) {
      console.warn('[artwork] JS parseAudioTags failed:', e);
    }

    memoSet(key, null);
    return t.artworkUri ?? null;
  })();

  inFlight.set(key, task);
  try {
    return await task;
  } finally {
    inFlight.delete(key);
  }
}
