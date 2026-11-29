function encodeUtf16Frame(id, text) {
  if (text === undefined || text === null || text === '') return Buffer.alloc(0);
  const strBuf = Buffer.from(String(text), 'utf16le');
  // 0x01 (UTF-16 with BOM) + FF FE + UTF-16LE string + 00 00
  const payload = Buffer.concat([Buffer.from([0x01, 0xff, 0xfe]), strBuf, Buffer.from([0x00, 0x00])]);
  const header = Buffer.alloc(10);
  header.write(id, 0, 4, 'ascii');
  header.writeUInt32BE(payload.length, 4);
  return Buffer.concat([header, payload]);
}

/**
 * Генерирует чистый бинарный заголовок ID3v2.3 в памяти за < 0.5 мс.
 * Содержит базовые теги (название, артист, альбом, год, жанр, номер трека, BPM).
 * Не требует запуска ffmpeg и не нагружает vCPU.
 */
export function buildId3v23Header(track = {}) {
  const frames = [
    encodeUtf16Frame('TIT2', track.title),
    encodeUtf16Frame('TPE1', track.artist),
    encodeUtf16Frame('TALB', track.album),
    encodeUtf16Frame('TYER', track.year ? String(track.year) : ''),
    encodeUtf16Frame('TCON', track.genre),
    encodeUtf16Frame('TRCK', track.trackNumber ? String(track.trackNumber) : ''),
    encodeUtf16Frame('TBPM', track.bpm ? String(track.bpm) : ''),
  ].filter((b) => b.length > 0);

  const body = Buffer.concat(frames);
  if (!body.length) return Buffer.alloc(0);

  const header = Buffer.alloc(10);
  header.write('ID3', 0, 3, 'ascii');
  header[3] = 3; // ID3v2.3
  header[4] = 0;
  header[5] = 0; // flags
  const size = body.length;
  // 4 байта syncsafe integer
  header[6] = (size >> 21) & 0x7f;
  header[7] = (size >> 14) & 0x7f;
  header[8] = (size >> 7) & 0x7f;
  header[9] = size & 0x7f;

  return Buffer.concat([header, body]);
}
