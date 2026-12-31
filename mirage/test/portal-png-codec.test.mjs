// @test-kind contract: the PNG codec loads with the first image to shrink, and an installation without it fails with the loader's error instead of serving the image unshrunk with its metadata
import assert from 'node:assert/strict';
import test from 'node:test';
import { registerHooks } from 'node:module';
import { crc32, deflateSync } from 'node:zlib';
import { pngThumbnail } from '../lib/portal-png.mjs';

const chunk = (type, data) => {
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const out = Buffer.alloc(8 + data.length + 4);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc32(body) >>> 0, 8 + data.length);
  return out;
};

/** A 400 x 400 RGBA image with a text chunk, encoded here: the test reads no codec. */
function pngWithText() {
  const size = 400;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 6, 0, 0, 0], 8);
  const rows = Buffer.alloc(size * (size * 4 + 1), 0x7f);
  for (let y = 0; y < size; y++) rows[y * (size * 4 + 1)] = 0;
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', header),
    chunk('tEXt', Buffer.from('Comment\0invented metadata', 'latin1')),
    chunk('IDAT', deflateSync(rows)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

test('a PNG codec that cannot be loaded fails the thumbnail; what is no PNG never asks for it', (t) => {
  const asked = [];
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier !== 'pngjs') return next(specifier, context);
      asked.push(specifier);
      throw Object.assign(new Error("Cannot find module 'pngjs'"), { code: 'MODULE_NOT_FOUND' });
    },
  });
  t.after(() => hooks.deregister());

  const text = Buffer.from('not an image');
  assert.equal(pngThumbnail(text), text);
  assert.deepEqual(asked, [], 'the codec is not loaded for bytes that are no PNG');

  const image = pngWithText();
  assert.throws(() => pngThumbnail(image), { code: 'MODULE_NOT_FOUND' });
  assert.deepEqual(asked, ['pngjs']);

  // With the codec the thumbnail is 144 pixels wide and carries no text chunk.
  hooks.deregister();
  const thumbnail = pngThumbnail(image);
  assert.equal(thumbnail.readUInt32BE(16), 144);
  assert.equal(thumbnail.includes('invented metadata'), false);
});
