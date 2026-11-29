/**
 * Прямой резолвер SoundCloud v2 API на чистом Node.js (без запуска Python и yt-dlp).
 * Время ответа: 200–500 мс вместо 15–40 секунд.
 */

let cachedClientId = (process.env.SOUNDCLOUD_CLIENT_ID || '').trim() || null;
let clientIdExpiresAt = 0;

export async function getSoundCloudClientId(forceRefresh = false, signal) {
  if (!forceRefresh && cachedClientId && Date.now() < clientIdExpiresAt) {
    return cachedClientId;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 6000);
  const activeSignal = signal || controller.signal;

  try {
    const htmlRes = await fetch('https://soundcloud.com', {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
      },
      signal: activeSignal,
    });
    if (!htmlRes.ok) throw new Error(`HTTP ${htmlRes.status} from soundcloud.com`);
    const html = await htmlRes.text();

    const scriptUrls = [...html.matchAll(/<script[^>]+src="([^">]+\.js)"/g)]
      .map((m) => m[1])
      .filter((s) => s.includes('sndcdn.com/assets/') || s.startsWith('https://'))
      .reverse();

    for (const src of scriptUrls.slice(0, 8)) {
      try {
        const fullSrc = src.startsWith('http') ? src : `https:${src}`;
        const jsRes = await fetch(fullSrc, { signal: activeSignal });
        if (!jsRes.ok) continue;
        const js = await jsRes.text();
        const match =
          js.match(/client_id\s*:\s*"([a-zA-Z0-9]{20,40})"/i) ||
          js.match(/client_id=([a-zA-Z0-9]{20,40})/i);
        if (match?.[1]) {
          cachedClientId = match[1];
          clientIdExpiresAt = Date.now() + 12 * 60 * 60 * 1000; // 12 hours TTL
          return cachedClientId;
        }
      } catch {
        /* continue to next script */
      }
    }
  } catch (err) {
    if (cachedClientId) return cachedClientId;
    throw err;
  } finally {
    clearTimeout(timer);
  }

  if (cachedClientId) return cachedClientId;
  throw new Error('Failed to resolve SoundCloud client_id');
}

export async function searchSoundCloudDirect(query, limit = 8, signal) {
  let clientId = await getSoundCloudClientId(false, signal);

  const performSearch = async (cid) => {
    const qs = new URLSearchParams({
      q: query,
      client_id: cid,
      limit: String(limit),
    });
    return fetch(`https://api-v2.soundcloud.com/search/tracks?${qs.toString()}`, {
      headers: {
        Accept: 'application/json, text/javascript, */*; q=0.01',
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
      },
      signal,
    });
  };

  let res = await performSearch(clientId);
  if (res.status === 401 || res.status === 403) {
    clientId = await getSoundCloudClientId(true, signal);
    res = await performSearch(clientId);
  }

  if (!res.ok) return [];
  const json = await res.json();
  const list = Array.isArray(json?.collection) ? json.collection : [];

  return list
    .filter((t) => t && t.policy !== 'SNIP' && (Number(t.duration) || 0) >= 40000)
    .map((t) => ({
      source: 'sc',
      id: String(t.id),
      url: t.permalink_url || `https://soundcloud.com/${t.user?.permalink || 'track'}/${t.permalink || t.id}`,
      title: String(t.title || '').trim(),
      uploader: String(t.user?.username || '').trim(),
      duration: Math.round((Number(t.duration) || 0) / 1000),
      description: String(t.description || '').trim(),
      transcodings: Array.isArray(t.media?.transcodings) ? t.media.transcodings : [],
      trackAuthorization: t.track_authorization || '',
    }));
}

export async function resolveSoundCloudStreamUrl(candidate, signal) {
  const transcodings = Array.isArray(candidate.transcodings) ? candidate.transcodings : [];
  if (!transcodings.length) return null;

  // Ищем в приоритете:
  // 1. Прогрессивный прямой MP3 (zero CPU, instant 0.1s stream!)
  // 2. HLS MP3
  // 3. HLS AAC / MP4 (высокое качество, stream copy без перекодирования)
  const progressiveMp3 = transcodings.find(
    (tr) => !tr.snipped && tr.format?.protocol === 'progressive' && tr.format?.mime_type === 'audio/mpeg'
  );
  const hlsMp3 = transcodings.find(
    (tr) => !tr.snipped && tr.format?.protocol === 'hls' && tr.format?.mime_type === 'audio/mpeg'
  );
  const hlsAac = transcodings.find(
    (tr) => !tr.snipped && tr.format?.mime_type?.includes('audio/mp4')
  );

  const selected = progressiveMp3 || hlsMp3 || hlsAac;
  if (!selected?.url) return null;

  let clientId = await getSoundCloudClientId(false, signal);
  const resolveTarget = async (cid) => {
    const sep = selected.url.includes('?') ? '&' : '?';
    const auth = candidate.trackAuthorization
      ? `&track_authorization=${encodeURIComponent(candidate.trackAuthorization)}`
      : '';
    return fetch(`${selected.url}${sep}client_id=${cid}${auth}`, {
      headers: {
        Accept: 'application/json, text/javascript, */*; q=0.01',
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
      },
      signal,
    });
  };

  let res = await resolveTarget(clientId);
  if (res.status === 401 || res.status === 403) {
    clientId = await getSoundCloudClientId(true, signal);
    res = await resolveTarget(clientId);
  }

  if (!res.ok) return null;
  const json = await res.json();
  if (!json?.url) return null;

  const isAac = Boolean(selected.format?.mime_type?.includes('audio/mp4'));
  const isProgressive = selected.format?.protocol === 'progressive';

  return {
    streamUrl: json.url,
    protocol: isProgressive ? 'progressive' : 'hls',
    mimeType: isAac ? 'audio/mp4' : 'audio/mpeg',
    ext: isAac ? 'm4a' : 'mp3',
  };
}
