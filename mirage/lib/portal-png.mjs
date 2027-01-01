import { constants, crc32, deflateSync } from 'node:zlib';
import { createRequire } from 'node:module';

// The PNG codec (22 modules) loads with the first image to shrink.
const require = createRequire(import.meta.url);

const SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex');
const THUMBNAIL_EDGE = 144;
const MAX_DECODE_PIXELS = 8 * 1024 * 1024;
const MAX_DECODE_DIMENSION = 8192;

const isPng = (bytes) => bytes.subarray(0, SIGNATURE.length).equals(SIGNATURE);

// Validate the chunk framing independently of the decoder. In particular, a second header must not change its limits.
function walkChunks(bytes, visit) {
  if (!isPng(bytes)) return false;
  for (let offset = SIGNATURE.length; offset <= bytes.length - 12;) {
    const length = bytes.readUInt32BE(offset);
    const end = offset + 12 + length;
    if (end > bytes.length) return false;
    const type = bytes.toString('ascii', offset + 4, offset + 8);
    if ((type === 'IHDR') !== (offset === SIGNATURE.length) || (type === 'IHDR' && length !== 13)) return false;
    if (type === 'IEND') return length === 0;
    visit?.(type, offset, end);
    offset = end;
  }
  return false;
}

// The ancillary chunks of a hosted thumbnail (session F2, thumbs runs a and b): sRGB perceptual, gAMA 1/2.2 (45455) and
// pHYs 3779 x 3779 pixels per meter (96 dpi; the captured chunk CRC fixes the value), between IHDR and IDAT.
const chunk = (type, data) => {
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
};
const PHYS = Buffer.alloc(9);
PHYS.writeUInt32BE(3779, 0);
PHYS.writeUInt32BE(3779, 4);
PHYS[8] = 1;
const GAMA = Buffer.alloc(4);
GAMA.writeUInt32BE(45455);
const ANCILLARY = Buffer.concat([chunk('sRGB', Buffer.from([0])), chunk('gAMA', GAMA), chunk('pHYs', PHYS)]);

// The platform encoder is GDI+ (libpng): unfiltered rows, zlib level 4 with the largest hash table and the smallest window
// that holds the rows plus 262 bytes (256 bytes rounds up to 512), written through one 64 KiB buffer that the signature and the
// leading chunks share. Checked byte for byte against GDI+ for solid, gradient, noise and alpha squares of 1 to 144 px, and
// against a live one-pixel thumbnail.
const ENCODER_BUFFER = 65536;
function encodePng({ width, height, data }) {
  const stride = width * 4;
  const rows = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) data.copy(rows, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  let windowBits = 9;
  while (windowBits < 15 && 2 ** windowBits < rows.length + 262) windowBits++;
  const stream = deflateSync(rows, { level: 4, memLevel: 9, windowBits, strategy: constants.Z_DEFAULT_STRATEGY });
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 6], 8);
  const lead = Buffer.concat([SIGNATURE, chunk('IHDR', header), ANCILLARY]);
  const first = ENCODER_BUFFER - lead.length - 8;
  const parts = [lead, chunk('IDAT', stream.subarray(0, first))];
  if (stream.length > first) parts.push(chunk('IDAT', stream.subarray(first)));
  return Buffer.concat([...parts, chunk('IEND', Buffer.alloc(0))]);
}

// GDI+ draws premultiplied pixels with its default bilinear filter: no half-pixel offset, 11-bit weights. Live Dataverse thumbnails
// and local GDI+ agree on every pixel; this copy is exact up to 144 px, alpha included, and off by one on about 1% of the
// values of a larger image. From about three times the edge GDI+ averages more pixels than this does.
// Shared with the GIF and BMP thumbnails (portal-image-formats.mjs), so every re-encoded format shows the same pixels.
const WEIGHT = 2048;
// The premultiplied channel sums of the four source pixels at (x, y) to (x + 1, y + 1), each by its bilinear weight.
function weightedSums(data, width, { x, y, right, down }) {
  const sums = [0, 0, 0, 0];
  for (const [dx, dy, weight] of [
    [0, 0, (WEIGHT - right) * (WEIGHT - down)],
    [1, 0, right * (WEIGHT - down)],
    [0, 1, (WEIGHT - right) * down],
    [1, 1, right * down],
  ]) {
    if (!weight) continue;
    const at = ((y + dy) * width + x + dx) * 4;
    const alpha = data[at + 3];
    for (let c = 0; c < 3; c++) sums[c] += weight * Math.floor((data[at + c] * alpha + 127.5) / 255);
    sums[3] += weight * alpha;
  }
  return sums;
}
export function drawSquare(source, target, { side, edge, insetX, insetY }) {
  const { width, data } = source;
  const scale = side / edge;
  const position = (index) => {
    const at = Math.floor(index * scale);
    return [at, Math.round((index * scale - at) * WEIGHT)];
  };
  for (let y = 0; y < edge; y++) {
    const [top, down] = position(y);
    for (let x = 0; x < edge; x++) {
      const [left, right] = position(x);
      const sums = weightedSums(data, width, { x: insetX + left, y: insetY + top, right, down });
      const [red, green, blue, alpha] = sums.map((sum) => Math.floor(sum / WEIGHT ** 2 + 0.5));
      if (!alpha) continue;
      const inverse = Math.floor((255 * 65536) / alpha);
      const plain = (value) => Math.min(255, (value * inverse) >>> 16);
      target.data.set([plain(red), plain(green), plain(blue), alpha], (y * edge + x) * 4);
    }
  }
}

/**
 * Center-crops PNG pixels for portal reads to a square of the shorter side, at most 144 px (hosted session F2: 300x428
 * -> 144x144, 91x130 -> 91x91; session F1: 300x100 -> 100x100), encoded as 8-bit RGBA with the hosted ancillary chunks.
 * Legacy malformed or unusually large images retain their original bytes.
 */
export function pngThumbnail(bytes) {
  if (bytes.length < 33 || !isPng(bytes) || bytes.toString('ascii', 12, 16) !== 'IHDR') return bytes;
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  // The installed PNG codec bounds decompression for non-interlaced streams only.
  if (
    !width ||
    !height ||
    Math.max(width, height) > MAX_DECODE_DIMENSION ||
    width * height > MAX_DECODE_PIXELS ||
    bytes[28] !== 0
  )
    return bytes;
  const side = Math.min(width, height);
  const edge = Math.min(THUMBNAIL_EDGE, side);
  // A PNG that already is its thumbnail is re-encoded too, so no thumbnail carries eXIf or other ancillary metadata.
  if (!walkChunks(bytes)) return bytes;

  // Outside the try: a codec that cannot be loaded is a broken installation, not an image that cannot be decoded.
  const { PNG } = require('pngjs');
  try {
    const source = PNG.sync.read(bytes);
    const target = new PNG({ width: edge, height: edge });
    drawSquare(source, target, { side, edge, insetX: (width - side) >> 1, insetY: (height - side) >> 1 });
    return encodePng(target);
  } catch {
    return bytes;
  }
}
