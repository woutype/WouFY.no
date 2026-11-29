import { spawn } from 'node:child_process';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { buildId3v23Header } from '../id3.js';
import { resolveSoundCloudStreamUrl, searchSoundCloudDirect } from './soundcloud.js';

/** Кэш метаданных найденных треков (TTL 30 мин) */
const trackCache = new Map();
const CACHE_TTL_MS = 30 * 60 * 1000;

function cacheSet(map, key, value, maxSize = 600) {
  map.set(key, { value, expiresAt: Date.now() + CACHE_TTL_MS });
  if (map.size > maxSize) {
    const firstKey = map.keys().next().value;
    if (firstKey) map.delete(firstKey);
  }
}

function cacheGet(map, key) {
  const entry = map.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    map.delete(key);
    return null;
  }
  return entry.value;
}

function runCommandWithSignal(bin, args, timeoutMs = 25000, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('Aborted'));

    const proc = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';

    const timer = setTimeout(() => {
      proc.kill('SIGKILL');
      reject(new Error(`${bin} timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    const onAbort = () => {
      clearTimeout(timer);
      proc.kill('SIGKILL');
      reject(new Error(`${bin} aborted`));
    };

    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    proc.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });
    proc.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
      if (stderr.length > 4000) stderr = stderr.slice(-4000);
    });
    proc.on('error', (err) => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      reject(err);
    });
    proc.on('close', (code) => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      if (code === 0) resolve(stdout);
      else reject(new Error(`${bin} exited with code ${code}: ${stderr.slice(-300)}`));
    });
  });
}

function normStr(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

function primaryArtistNorm(artist) {
  const first = String(artist || '').split(/[,;&/]|feat\.?|ft\.?/i)[0] || artist;
  return normStr(first);
}

function sanitizeDownloadFilename(artist, title, ext = 'mp3') {
  const raw = `${artist || 'Unknown'} - ${title || 'Track'}`
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 110);
  return `${raw || 'track'}.${ext}`;
}

/* ───────── 1. Поиск в iTunes (3000x3000bb.jpg) + Deezer ───────── */

function mapItunesTrack(raw) {
  if (!raw?.trackId || !raw?.trackName) return null;
  const id = `it:${raw.trackId}`;
  const rawArt = typeof raw.artworkUrl100 === 'string' ? raw.artworkUrl100 : undefined;
  const coverUrl = rawArt ? rawArt.replace(/\d+x\d+bb\.(jpg|png)$/i, '3000x3000bb.jpg') : undefined;
  const thumbnailUrl = rawArt ? rawArt.replace(/\d+x\d+bb\.(jpg|png)$/i, '300x300bb.jpg') : undefined;
  const yearMatch = typeof raw.releaseDate === 'string' ? raw.releaseDate.match(/^(\d{4})/) : null;
  const year = yearMatch ? Number(yearMatch[1]) : undefined;
  const duration = Number.isFinite(Number(raw.trackTimeMillis))
    ? Math.round(Number(raw.trackTimeMillis) / 1000)
    : undefined;

  return {
    id,
    title: String(raw.trackName).trim(),
    artist: String(raw.artistName || 'Неизвестный исполнитель').trim(),
    album: raw.collectionName ? String(raw.collectionName).trim() : undefined,
    year,
    genre: raw.primaryGenreName ? String(raw.primaryGenreName).trim() : undefined,
    duration: duration && duration > 0 ? duration : undefined,
    trackNumber:
      Number.isFinite(Number(raw.trackNumber)) && Number(raw.trackNumber) > 0 ? Number(raw.trackNumber) : undefined,
    discNumber:
      Number.isFinite(Number(raw.discNumber)) && Number(raw.discNumber) > 0 ? Number(raw.discNumber) : undefined,
    coverUrl,
    thumbnailUrl: thumbnailUrl || coverUrl,
    explicit: raw.trackExplicitness === 'explicit',
    extension: 'mp3',
  };
}

function mapDeezerTrack(raw) {
  if (!raw?.id || !raw?.title) return null;
  const id = `dz:${raw.id}`;
  const coverUrl =
    raw.album?.cover_xl ||
    raw.album?.cover_big ||
    raw.album?.cover_medium ||
    raw.album?.cover ||
    undefined;
  const thumbnailUrl =
    raw.album?.cover_medium ||
    raw.album?.cover_big ||
    raw.album?.cover ||
    coverUrl;

  const yearMatch = typeof raw.release_date === 'string' ? raw.release_date.match(/^(\d{4})/) : null;
  const year = yearMatch ? Number(yearMatch[1]) : undefined;

  return {
    id,
    title: String(raw.title).trim(),
    artist: String(raw.artist?.name || 'Неизвестный исполнитель').trim(),
    album: raw.album?.title ? String(raw.album.title).trim() : undefined,
    year,
    duration:
      Number.isFinite(Number(raw.duration)) && Number(raw.duration) > 0 ? Math.round(Number(raw.duration)) : undefined,
    bpm:
      Number.isFinite(Number(raw.bpm)) && Number(raw.bpm) >= 40 && Number(raw.bpm) <= 240
        ? Math.round(Number(raw.bpm))
        : undefined,
    trackNumber:
      Number.isFinite(Number(raw.track_position)) && Number(raw.track_position) > 0
        ? Number(raw.track_position)
        : undefined,
    discNumber:
      Number.isFinite(Number(raw.disk_number)) && Number(raw.disk_number) > 0 ? Number(raw.disk_number) : undefined,
    coverUrl,
    thumbnailUrl,
    explicit: Boolean(raw.explicit_lyrics),
    extension: 'mp3',
  };
}

async function searchDeezer(query, limit) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4500);
  try {
    const url = `https://api.deezer.com/search?q=${encodeURIComponent(query)}&limit=${Math.min(30, limit)}`;
    const res = await fetch(url, {
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    if (!res.ok) return [];
    const json = await res.json();
    const list = Array.isArray(json?.data) ? json.data : [];
    return list.map(mapDeezerTrack).filter(Boolean);
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

async function searchItunes(query, limit) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4500);
  try {
    const qs = new URLSearchParams({
      term: query,
      media: 'music',
      entity: 'song',
      limit: String(Math.min(30, limit)),
    });
    const res = await fetch(`https://itunes.apple.com/search?${qs.toString()}`, {
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    if (!res.ok) return [];
    const json = await res.json();
    const list = Array.isArray(json?.results) ? json.results : [];
    return list.map(mapItunesTrack).filter(Boolean);
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

function isStrictSameRelease(dz, it) {
  if (!dz || !it || !it.coverUrl) return false;
  if (normStr(dz.title) !== normStr(it.title)) return false;
  const a1 = primaryArtistNorm(dz.artist);
  const a2 = primaryArtistNorm(it.artist);
  if (!a1 || !a2 || (a1 !== a2 && !normStr(dz.artist).includes(a2) && !normStr(it.artist).includes(a1))) {
    return false;
  }
  if (dz.duration && it.duration && Math.abs(dz.duration - it.duration) > 3) {
    return false;
  }
  return true;
}

export async function searchHybridTracks({ q, title, artist, limit = 25 }) {
  const cleanTitle = (title || '').trim();
  const cleanArtist = (artist || '').trim();
  const plainQuery = (q || [cleanArtist, cleanTitle].filter(Boolean).join(' ')).trim();
  if (!plainQuery) return [];

  const dzQuery = cleanArtist && cleanTitle ? `artist:"${cleanArtist}" track:"${cleanTitle}"` : plainQuery;

  // Параллельный опрос Deezer + iTunes (~200 мс)
  const [dzInitial, itItems] = await Promise.all([
    searchDeezer(dzQuery, limit),
    searchItunes(plainQuery, limit),
  ]);

  const dzItems =
    dzInitial.length === 0 && dzQuery !== plainQuery
      ? await searchDeezer(plainQuery, limit)
      : dzInitial;

  const merged = [];
  const seenKeys = new Set();

  for (const dz of dzItems) {
    const matchedIt = itItems.find((it) => isStrictSameRelease(dz, it));
    if (matchedIt) {
      dz.coverUrl = matchedIt.coverUrl;
      dz.thumbnailUrl = matchedIt.thumbnailUrl;
      dz.year = dz.year ?? matchedIt.year;
      dz.genre = dz.genre || matchedIt.genre;
    }
    cacheSet(trackCache, dz.id, dz);
    const key = `${primaryArtistNorm(dz.artist)}__${normStr(dz.title)}__${Math.round((dz.duration || 0) / 4)}`;
    seenKeys.add(key);
    merged.push(dz);
  }

  for (const it of itItems) {
    const key = `${primaryArtistNorm(it.artist)}__${normStr(it.title)}__${Math.round((it.duration || 0) / 4)}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    cacheSet(trackCache, it.id, it);
    merged.push(it);
  }

  return merged.slice(0, limit);
}

export async function resolveHybridTrack(id) {
  const cached = cacheGet(trackCache, id);
  if (cached) return cached;

  if (id.startsWith('dz:')) {
    const dzId = id.replace(/^dz:/, '');
    try {
      const res = await fetch(`https://api.deezer.com/track/${dzId}`);
      if (res.ok) {
        const item = mapDeezerTrack(await res.json());
        if (item) {
          cacheSet(trackCache, id, item);
          return item;
        }
      }
    } catch {}
  } else if (id.startsWith('it:')) {
    const itId = id.replace(/^it:/, '');
    try {
      const res = await fetch(`https://itunes.apple.com/lookup?id=${itId}&entity=song`);
      if (res.ok) {
        const json = await res.json();
        const item = mapItunesTrack(json.results?.[0]);
        if (item) {
          cacheSet(trackCache, id, item);
          return item;
        }
      }
    } catch {}
  }

  return null;
}

/* ───────── 2. Интеллектуальный скоринг кандидатов (защита от ускоренных/ночных версий) ───────── */

const DISQUALIFY_WORDS = [
  'nightcore',
  'speed up',
  'sped up',
  'slowed',
  'reverb',
  'pitched',
  '8d',
  'bass boosted',
  'ringtone',
  'remake',
  'cover',
  'tribute',
  'parody',
  'karaoke',
  'instrumental',
];

const PENALTY_WORDS = ['remix', 'mix', 'edit', 'vip', 'mashup', 'bootleg', 'flip'];

function scoreCandidate(cand, track) {
  const targetTitleNorm = normStr(track.title);
  const targetArtistNorm = primaryArtistNorm(track.artist);
  const fullTargetNorm = `${normStr(track.artist)} ${targetTitleNorm}`;

  const candTitleNorm = normStr(cand.title);
  const candUploaderNorm = normStr(cand.uploader);
  const candCombined = `${candUploaderNorm} ${candTitleNorm}`;

  for (const word of DISQUALIFY_WORDS) {
    if (candCombined.includes(word) && !fullTargetNorm.includes(word)) {
      return -Infinity;
    }
  }

  const targetDur = Number(track.duration);
  const candDur = Number(cand.duration);

  if (Number.isFinite(candDur) && candDur > 0) {
    if (candDur < 40 && (!targetDur || targetDur >= 50)) {
      return -Infinity;
    }
    if (Number.isFinite(targetDur) && targetDur > 0) {
      const diff = Math.abs(candDur - targetDur);
      if (diff > 14) return -Infinity;
    }
  }

  let score = 0;

  if (Number.isFinite(targetDur) && targetDur > 0 && Number.isFinite(candDur) && candDur > 0) {
    const diff = Math.abs(candDur - targetDur);
    if (diff <= 1) score += 90;
    else if (diff <= 2) score += 75;
    else if (diff <= 4) score += 50;
    else if (diff <= 7) score += 25;
    else score -= diff * 2;
  }

  for (const word of PENALTY_WORDS) {
    if (candTitleNorm.includes(word) && !fullTargetNorm.includes(word)) {
      score -= 70;
    }
  }

  if (targetArtistNorm && (candTitleNorm.includes(targetArtistNorm) || candUploaderNorm.includes(targetArtistNorm))) {
    score += 40;
  } else {
    score -= 25;
  }

  if (targetTitleNorm && candTitleNorm.includes(targetTitleNorm)) {
    score += 40;
  } else {
    score -= 20;
  }

  // Приоритет прямого SoundCloud (работает без блокировок, отдает прямой поток)
  if (cand.source === 'sc') score += 100;

  return score;
}

/* ───────── 3. Сверхбыстрый HTTP-стриминг (TTFB < 0.8s, длительность 1.5–4s) ───────── */

export async function streamHybridTrackToResponse(track, res, signal) {
  const query = `${track.artist} - ${track.title}`.trim();
  console.log(`[hybrid:download] Resolving audio for "${query}" (duration=${track.duration}s)...`);

  // 1. Быстрый поиск в SoundCloud Direct (~200–400 мс)
  let bestCandidate = null;
  try {
    const scCandidates = await searchSoundCloudDirect(query, 8, signal);
    let bestScore = -Infinity;
    for (const cand of scCandidates) {
      const s = scoreCandidate(cand, track);
      if (s > bestScore) {
        bestScore = s;
        bestCandidate = cand;
      }
    }
    if (bestScore <= -50) bestCandidate = null;
  } catch (err) {
    console.warn('[hybrid:sc-search] Direct search failed:', err?.message || err);
  }

  // 2. Если SoundCloud вернул отличного кандидата — мгновенный стрим!
  if (bestCandidate) {
    try {
      const streamInfo = await resolveSoundCloudStreamUrl(bestCandidate, signal);
      if (streamInfo?.streamUrl) {
        console.log(`[hybrid:stream] Streaming via SoundCloud [${streamInfo.protocol}] (${streamInfo.ext})...`);

        if (streamInfo.protocol === 'progressive' && streamInfo.ext === 'mp3') {
          // ПРЯМОЙ прогрессивный MP3 поток — ZERO CPU, instant TTFB!
          const upstream = await fetch(streamInfo.streamUrl, { signal });
          if (!upstream.ok || !upstream.body) throw new Error(`Upstream HTTP ${upstream.status}`);

          const id3 = buildId3v23Header(track);
          const upstreamLen = Number(upstream.headers.get('content-length') || 0);
          const filename = sanitizeDownloadFilename(track.artist, track.title, 'mp3');

          res.setHeader('Content-Type', 'audio/mpeg');
          if (upstreamLen > 0) {
            res.setHeader('Content-Length', String(id3.length + upstreamLen));
          }
          res.setHeader(
            'Content-Disposition',
            `attachment; filename="track.mp3"; filename*=UTF-8''${encodeURIComponent(filename)}`
          );
          res.flushHeaders?.();
          if (id3.length) res.write(id3);

          await pipeline(Readable.fromWeb(upstream.body), res, { signal });
          return;
        }

        // HLS MP3 или HLS AAC — транслируем через ffmpeg со STREAM COPY (-c:a copy, 0% перекодирования!)
        const isAac = streamInfo.ext === 'm4a';
        const filename = sanitizeDownloadFilename(track.artist, track.title, isAac ? 'm4a' : 'mp3');
        res.setHeader('Content-Type', isAac ? 'audio/mp4' : 'audio/mpeg');
        res.setHeader(
          'Content-Disposition',
          `attachment; filename="track.${isAac ? 'm4a' : 'mp3'}"; filename*=UTF-8''${encodeURIComponent(filename)}`
        );
        res.flushHeaders?.();

        const ffmpegArgs = [
          '-y',
          '-loglevel',
          'error',
          '-i',
          streamInfo.streamUrl,
          '-c:a',
          'copy',
        ];

        if (isAac) {
          ffmpegArgs.push('-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4', 'pipe:1');
        } else {
          ffmpegArgs.push('-f', 'mp3', 'pipe:1');
        }

        const ffmpegProc = spawn('ffmpeg', ffmpegArgs, { stdio: ['ignore', 'pipe', 'pipe'] });
        const onAbort = () => ffmpegProc.kill('SIGKILL');
        if (signal) signal.addEventListener('abort', onAbort, { once: true });

        try {
          await pipeline(ffmpegProc.stdout, res, { signal });
          return;
        } finally {
          if (signal) signal.removeEventListener('abort', onAbort);
          ffmpegProc.kill('SIGKILL');
        }
      }
    } catch (err) {
      console.warn('[hybrid:sc-stream] Streaming candidate failed, falling back:', err?.message || err);
    }
  }

  // 3. Резервный источник: yt-dlp для прямого извлечения URL (-g)
  console.log(`[hybrid:fallback] Falling back to yt-dlp URL extractor for "${query}"...`);
  const ytArgs = [
    '--get-url',
    '-f',
    'bestaudio[ext=m4a]/bestaudio[ext=mp3]/bestaudio/best',
    '--no-playlist',
    '--no-warnings',
    '--no-check-certificates',
    `ytsearch1:${query} audio`,
  ];

  const extractedUrlRaw = await runCommandWithSignal('yt-dlp', ytArgs, 16000, signal);
  const directUrl = extractedUrlRaw.trim().split(/\r?\n/)[0];
  if (!directUrl || !directUrl.startsWith('http')) {
    throw new Error('Не удалось получить аудиопоток трека');
  }

  // Прокачиваем через ffmpeg stream copy live
  const filename = sanitizeDownloadFilename(track.artist, track.title, 'mp3');
  res.setHeader('Content-Type', 'audio/mpeg');
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="track.mp3"; filename*=UTF-8''${encodeURIComponent(filename)}`
  );
  res.flushHeaders?.();

  const ffmpegFallback = spawn(
    'ffmpeg',
    ['-y', '-loglevel', 'error', '-i', directUrl, '-c:a', 'copy', '-f', 'mp3', 'pipe:1'],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  );

  const onAbort = () => ffmpegFallback.kill('SIGKILL');
  if (signal) signal.addEventListener('abort', onAbort, { once: true });

  try {
    await pipeline(ffmpegFallback.stdout, res, { signal });
  } finally {
    if (signal) signal.removeEventListener('abort', onAbort);
    ffmpegFallback.kill('SIGKILL');
  }
}
