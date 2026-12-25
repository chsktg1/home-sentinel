/** Small PNG and PGM/PPM codecs, so tests and saved frames need no image library. */
import { crc32, deflateSync, inflateSync } from 'node:zlib';
import type { Image } from './image.js';

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_PIXELS = 50_000_000;

/** The file may be valid, but this module cannot read it. */
export class UnsupportedImageError extends Error {}

function chunk(type: string, body: Uint8Array): Buffer {
  const out = Buffer.alloc(body.length + 12);
  out.writeUInt32BE(body.length, 0);
  out.write(type, 4, 'latin1');
  out.set(body, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + body.length)), 8 + body.length);
  return out;
}

export function encodePng(image: Image): Buffer {
  const { width, height, channels, data } = image;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = channels === 1 ? 0 : 2;

  const stride = width * channels;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const out = y * (stride + 1);
    raw[out] = 1; // "Sub" filter: store the difference from the pixel to the left.
    for (let x = 0; x < stride; x++) {
      const left = x >= channels ? data[y * stride + x - channels]! : 0;
      raw[out + 1 + x] = data[y * stride + x]! - left;
    }
  }
  return Buffer.concat([
    SIGNATURE,
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function checkSize(width: number, height: number): void {
  if (!(width > 0 && height > 0 && width * height <= MAX_PIXELS)) {
    throw new UnsupportedImageError(`unsupported image size ${width}x${height}`);
  }
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

/** Reads 8-bit, non-interlaced gray, gray+alpha, RGB and RGBA. Alpha is dropped. */
export function decodePng(file: Buffer): Image {
  if (!file.subarray(0, 8).equals(SIGNATURE)) throw new UnsupportedImageError('not a PNG file');
  let width = 0;
  let height = 0;
  let samples = 0;
  const parts: Buffer[] = [];
  for (let offset = 8; offset + 12 <= file.length; ) {
    const length = file.readUInt32BE(offset);
    const type = file.toString('latin1', offset + 4, offset + 8);
    const body = file.subarray(offset + 8, offset + 8 + length);
    if (type === 'IHDR') {
      if (body.length < 13) throw new Error('PNG header is truncated');
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      samples = { 0: 1, 2: 3, 4: 2, 6: 4 }[body[9]!] ?? 0;
      checkSize(width, height);
      if (body[8] !== 8 || body[12] !== 0 || samples === 0) {
        throw new UnsupportedImageError('only 8-bit, non-interlaced, non-palette PNG is built in');
      }
    } else if (type === 'IDAT') {
      parts.push(body);
    } else if (type === 'IEND') {
      break;
    }
    offset += length + 12;
  }
  if (samples === 0) throw new Error('PNG has no header');

  const stride = width * samples;
  const expected = (stride + 1) * height;
  const raw = inflateSync(Buffer.concat(parts), { maxOutputLength: expected });
  if (raw.length !== expected) throw new Error('PNG pixel data is truncated');

  const pixels = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]!;
    if (filter > 4) throw new Error(`PNG uses unknown filter ${filter}`);
    for (let x = 0; x < stride; x++) {
      const at = y * stride + x;
      const left = x >= samples ? pixels[at - samples]! : 0;
      const up = y > 0 ? pixels[at - stride]! : 0;
      const upLeft = x >= samples && y > 0 ? pixels[at - stride - samples]! : 0;
      const predicted =
        filter === 0 ? 0
        : filter === 1 ? left
        : filter === 2 ? up
        : filter === 3 ? (left + up) >> 1
        : paeth(left, up, upLeft);
      pixels[at] = raw[y * (stride + 1) + 1 + x]! + predicted;
    }
  }

  const channels = samples >= 3 ? 3 : 1;
  if (samples === channels) return { width, height, channels, data: pixels };
  const data = new Uint8Array(width * height * channels);
  for (let i = 0; i < width * height; i++) {
    for (let c = 0; c < channels; c++) data[i * channels + c] = pixels[i * samples + c]!;
  }
  return { width, height, channels, data };
}

/** Reads binary PGM (P5) and PPM (P6) with 8-bit samples. */
export function decodePnm(file: Buffer): Image {
  const header = file.toString('latin1', 0, 1024);
  const gap = '(?:\\s|#[^\\n]*\\n)+';
  const match = new RegExp(`^P([56])${gap}(\\d+)${gap}(\\d+)${gap}(\\d+)\\s`).exec(header);
  if (!match) throw new UnsupportedImageError('not a binary PGM/PPM file');
  const channels = match[1] === '5' ? 1 : 3;
  const width = Number(match[2]);
  const height = Number(match[3]);
  checkSize(width, height);
  if (match[4] !== '255') throw new UnsupportedImageError('only 8-bit PGM/PPM is built in');
  const start = match[0].length;
  const data = file.subarray(start, start + width * height * channels);
  if (data.length !== width * height * channels) throw new Error('PGM/PPM pixel data is truncated');
  return { width, height, channels, data };
}
