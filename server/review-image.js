/**
 * The picture a reviewer sends, downscaled.
 *
 * A captured screen is kept at full width, and the model review sends two of
 * them with every call. Base64 adds a third again, and the model's image
 * prefill grows with the pixels, so two multi-megabyte frames dominate the
 * review latency. This decodes the PNG, averages it down to a readable width
 * and re-encodes it as a smaller PNG. Label boxes are normalized, so nothing
 * about a label's position or text changes; a frame that cannot be decoded is
 * sent as it is, because a refusal is not a reason to skip the review.
 *
 * Only what the capture path produces is handled — 8-bit, non-interlaced
 * RGB/RGBA PNGs. Anything else falls back to the original bytes.
 */
import fs from 'node:fs';
import zlib from 'node:zlib';
import { decodePng } from './png.js';

/** Enough for a control label to stay readable, small enough to send cheaply. */
export const REVIEW_MAX_WIDTH = Math.max(320, Math.min(1920, Number(process.env.SIGHTLINE_REVIEW_MAX_WIDTH) || 960));
const CACHE_LIMIT = 24;
const CACHE_MS = 30000;

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let bit = 0; bit < 8; bit += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buffer) {
  let crc = -1;
  for (let i = 0; i < buffer.length; i += 1) crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ -1) >>> 0;
}

/** One length-prefixed PNG chunk, with its own CRC. */
function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([length, body, crc]);
}

/** Encode 8-bit RGB pixels (packed, no filter bytes) as a PNG. */
export function encodePng({ width, height, data }) {
  const stride = width * 3;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0;
    data.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2; // RGB, no alpha: a screenshot has nothing transparent to keep.
  header[10] = 0;
  header[11] = 0;
  header[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', zlib.deflateSync(raw, { level: 6 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** Average the pixels in each destination cell, so thin text is not dropped. */
export function boxScalePixels(decoded, maxWidth) {
  if (!decoded || !decoded.width || !decoded.height || !decoded.data) return null;
  if (decoded.width <= maxWidth) return null;
  const width = Math.max(1, Math.min(maxWidth, decoded.width));
  const height = Math.max(1, Math.round(decoded.height * (width / decoded.width)));
  const channels = decoded.channels;
  const out = Buffer.alloc(width * height * 3);
  const xStep = decoded.width / width;
  const yStep = decoded.height / height;
  for (let y = 0; y < height; y += 1) {
    const top = Math.floor(y * yStep);
    const bottom = Math.max(top + 1, Math.min(decoded.height, Math.ceil((y + 1) * yStep)));
    for (let x = 0; x < width; x += 1) {
      const left = Math.floor(x * xStep);
      const right = Math.max(left + 1, Math.min(decoded.width, Math.ceil((x + 1) * xStep)));
      let r = 0;
      let g = 0;
      let b = 0;
      let n = 0;
      for (let sy = top; sy < bottom; sy += 1) {
        let at = (sy * decoded.width + left) * channels;
        for (let sx = left; sx < right; sx += 1) {
          r += decoded.data[at];
          g += decoded.data[at + 1];
          b += decoded.data[at + 2];
          at += channels;
          n += 1;
        }
      }
      const target = (y * width + x) * 3;
      out[target] = Math.round(r / n);
      out[target + 1] = Math.round(g / n);
      out[target + 2] = Math.round(b / n);
    }
  }
  return { width, height, data: out };
}

const cache = new Map();

/**
 * A frame's review picture: the PNG bytes downscaled, or the original bytes
 * when the image is small already or cannot be decoded.
 */
export function reviewImageBuffer(bytes, { maxWidth = REVIEW_MAX_WIDTH } = {}) {
  const original = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || []);
  const width = Math.max(320, Math.min(1920, Number(maxWidth) || REVIEW_MAX_WIDTH));
  const decoded = decodePng(original);
  const scaled = decoded ? boxScalePixels(decoded, width) : null;
  const image = scaled ? encodePng(scaled) : original;
  return {
    base64: image.toString('base64'),
    bytes: image.length,
    originalBytes: original.length,
    width: scaled?.width || decoded?.width || null,
    height: scaled?.height || decoded?.height || null,
    scaled: Boolean(scaled),
  };
}

/**
 * A kept frame file's review picture. The file's size and mtime key the cache,
 * so the two frames a review sends again are not decoded and scaled twice.
 */
export function reviewFrameImage(file, { maxWidth = REVIEW_MAX_WIDTH } = {}) {
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    return null;
  }
  const width = Math.max(320, Math.min(1920, Number(maxWidth) || REVIEW_MAX_WIDTH));
  const key = `${file}:${stat.size}:${stat.mtimeMs}:${width}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at <= CACHE_MS) return { ...hit.image, cached: true };
  let bytes;
  try {
    bytes = fs.readFileSync(file);
  } catch {
    return null;
  }
  const image = reviewImageBuffer(bytes, { maxWidth: width });
  cache.set(key, { at: Date.now(), image });
  while (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value);
  return { ...image, cached: false };
}
