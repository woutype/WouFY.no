import * as FileSystem from 'expo-file-system/legacy';

export interface Id3TagInput {
  title?: string;
  artist?: string;
  album?: string;
  year?: number;
  genre?: string;
  trackNumber?: number;
  bpm?: number;
}

function base64ToUint8Array(base64: string): Uint8Array {
  const binaryString = atob(base64);
  const len = binaryString.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) bytes[i] = binaryString.charCodeAt(i);
  return bytes;
}

function uint8ArrayToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 8192;
  for (let i = 0; i < bytes.byteLength; i += chunkSize) {
    const chunk = bytes.subarray(i, Math.min(i + chunkSize, bytes.byteLength));
    binary += String.fromCharCode.apply(null, chunk as unknown as number[]);
  }
  return btoa(binary);
}

function encodeAscii(str: string): Uint8Array {
  const out = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i++) {
    out[i] = str.charCodeAt(i) & 0x7f;
  }
  return out;
}

function encodeUtf16LeWithBom(str: string): Uint8Array {
  // 0x01 (UTF-16 with BOM) + FF FE + UTF-16LE + 00 00
  const len = str.length;
  const out = new Uint8Array(1 + 2 + len * 2 + 2);
  out[0] = 0x01;
  out[1] = 0xff;
  out[2] = 0xfe;
  for (let i = 0; i < len; i++) {
    const code = str.charCodeAt(i);
    out[3 + i * 2] = code & 0xff;
    out[3 + i * 2 + 1] = (code >> 8) & 0xff;
  }
  // trailing 00 00 already zero-initialized
  return out;
}

function makeFrame(id: string, payload: Uint8Array): Uint8Array {
  const frame = new Uint8Array(10 + payload.length);
  for (let i = 0; i < 4; i++) {
    frame[i] = id.charCodeAt(i) & 0x7f;
  }
  const size = payload.length;
  // ID3v2.3 frame size is standard 32-bit big-endian (not syncsafe)
  frame[4] = (size >>> 24) & 0xff;
  frame[5] = (size >>> 16) & 0xff;
  frame[6] = (size >>> 8) & 0xff;
  frame[7] = size & 0xff;
  // flags = 0x00, 0x00
  frame.set(payload, 10);
  return frame;
}

function makeTextFrame(id: string, text?: string | number): Uint8Array | null {
  if (text === undefined || text === null || text === '') return null;
  return makeFrame(id, encodeUtf16LeWithBom(String(text)));
}

function makeApicFrame(coverBytes: Uint8Array): Uint8Array | null {
  if (!coverBytes || coverBytes.length < 16) return null;
  const isPng =
    coverBytes[0] === 0x89 &&
    coverBytes[1] === 0x50 &&
    coverBytes[2] === 0x4e &&
    coverBytes[3] === 0x47;
  const mime = isPng ? 'image/png' : 'image/jpeg';
  const mimeBytes = encodeAscii(mime);

  // [0x00 encoding] + [mime] + [0x00] + [0x03 cover front] + [0x00 empty desc] + [coverBytes]
  const payload = new Uint8Array(1 + mimeBytes.length + 1 + 1 + 1 + coverBytes.length);
  let offset = 0;
  payload[offset++] = 0x00;
  payload.set(mimeBytes, offset);
  offset += mimeBytes.length;
  payload[offset++] = 0x00;
  payload[offset++] = 0x03;
  payload[offset++] = 0x00;
  payload.set(coverBytes, offset);

  return makeFrame('APIC', payload);
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

function findExistingId3End(audioBytes: Uint8Array): number {
  if (
    audioBytes.length >= 10 &&
    audioBytes[0] === 0x49 &&
    audioBytes[1] === 0x44 &&
    audioBytes[2] === 0x33
  ) {
    const tagSize =
      ((audioBytes[6] & 0x7f) << 21) |
      ((audioBytes[7] & 0x7f) << 14) |
      ((audioBytes[8] & 0x7f) << 7) |
      (audioBytes[9] & 0x7f);
    const hasFooter = audioBytes[3] === 4 && (audioBytes[5] & 0x10) !== 0;
    const end = 10 + tagSize + (hasFooter ? 10 : 0);
    if (end <= audioBytes.length) return end;
  }
  return 0;
}

/**
 * Вшивает ID3v2.3 теги и обложку (APIC) прямо в MP3-файл на диске.
 * Работает локально за ~20-50 мс без FFmpeg.
 */
export async function embedId3TagsAndCover(
  mp3Uri: string,
  tags: Id3TagInput,
  coverUri?: string | null
): Promise<boolean> {
  try {
    const mp3Base64 = await FileSystem.readAsStringAsync(mp3Uri, {
      encoding: FileSystem.EncodingType.Base64,
    });
    const audioBytes = base64ToUint8Array(mp3Base64);
    if (!audioBytes || audioBytes.length < 128) return false;

    let coverBytes: Uint8Array | null = null;
    if (coverUri) {
      try {
        const coverBase64 = await FileSystem.readAsStringAsync(coverUri, {
          encoding: FileSystem.EncodingType.Base64,
        });
        coverBytes = base64ToUint8Array(coverBase64);
      } catch {
        coverBytes = null;
      }
    }

    const frames: Uint8Array[] = [];
    const push = (f: Uint8Array | null) => {
      if (f) frames.push(f);
    };

    push(makeTextFrame('TIT2', tags.title));
    push(makeTextFrame('TPE1', tags.artist));
    push(makeTextFrame('TALB', tags.album));
    push(makeTextFrame('TYER', tags.year));
    push(makeTextFrame('TCON', tags.genre));
    push(makeTextFrame('TRCK', tags.trackNumber));
    push(makeTextFrame('TBPM', tags.bpm));
    if (coverBytes) {
      push(makeApicFrame(coverBytes));
    }

    if (frames.length === 0) return false;

    const body = concatBytes(frames);
    const header = new Uint8Array(10);
    header[0] = 0x49; // I
    header[1] = 0x44; // D
    header[2] = 0x33; // 3
    header[3] = 3; // ID3v2.3
    header[4] = 0;
    header[5] = 0;
    const size = body.length;
    header[6] = (size >>> 21) & 0x7f;
    header[7] = (size >>> 14) & 0x7f;
    header[8] = (size >>> 7) & 0x7f;
    header[9] = size & 0x7f;

    const audioStart = findExistingId3End(audioBytes);
    const rawAudio = audioStart > 0 ? audioBytes.subarray(audioStart) : audioBytes;
    const finalBytes = concatBytes([header, body, rawAudio]);

    const tmpUri = `${mp3Uri}.tmp_${Date.now()}`;
    try {
      await FileSystem.writeAsStringAsync(tmpUri, uint8ArrayToBase64(finalBytes), {
        encoding: FileSystem.EncodingType.Base64,
      });
      await FileSystem.moveAsync({ from: tmpUri, to: mp3Uri });
    } catch (e) {
      await FileSystem.deleteAsync(tmpUri, { idempotent: true }).catch(() => {});
      throw e;
    }
    return true;
  } catch (e) {
    console.warn('[id3Writer] embedId3TagsAndCover failed:', e);
    return false;
  }
}
