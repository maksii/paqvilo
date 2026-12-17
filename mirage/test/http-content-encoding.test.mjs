// @test-kind contract: which content coding a request negotiates, and that the bytes decode again
import test from 'node:test';
import assert from 'node:assert/strict';
import { brotliDecompressSync } from 'node:zlib';
import { acceptsGzip, decodeContent, encodeContent, webApiCoding } from '../lib/http-content-encoding.mjs';

test('gzip negotiation respects explicit exclusions, weights, wildcards and malformed quality values', () => {
  for (const [header, expected] of [
    [undefined, false],
    ['', false],
    ['identity', false],
    ['br, deflate', false],
    ['gzip', true],
    ['GZip ; Q=0.5', true],
    ['gzip;q=0', false],
    ['gzip;q=0.000', false],
    ['*;q=1', true],
    ['gzip;q=0, *;q=1', false],
    ['gzip;q=0.2,*;q=0', true],
    ['gzip;q=invalid', false],
    ['gzip;q=1.2', false],
    ['gzip;q=0.0001', false],
    ['notgzip', false],
  ])
    assert.equal(acceptsGzip({ headers: { 'accept-encoding': header } }), expected, String(header));
});

// @test-kind observation: 15 live Accept-Encoding values against three Web API reads; the service ignores a zero weight
test('the Web API picks Brotli before gzip and reads a weight only as full or not full', () => {
  for (const [header, expected] of [
    [undefined, null],
    ['gzip', 'gzip'],
    ['br', 'br'],
    ['deflate', null],
    ['zstd', null],
    ['gzip, deflate, br', 'br'],
    ['br, gzip, deflate', 'br'],
    ['gzip, deflate, br, zstd', 'br'],
    ['br;q=0.5, gzip', 'gzip'],
    ['gzip;q=0.5, br;q=0.4', 'br'],
    ['br;q=0', 'br'],
    ['br;q=0, *', 'br'],
    ['*', 'gzip'],
    ['identity', null],
    ['gzip;q=0, *', 'gzip'],
  ])
    assert.equal(webApiCoding({ headers: { 'accept-encoding': header } }), expected, String(header));
});

// @test-kind contract: the model-driven runtime decodes what the Web API handler encodes
test('each coding round-trips', () => {
  const body = Buffer.from(JSON.stringify({ value: Array.from({ length: 50 }, (_, index) => ({ index })) }));
  for (const coding of ['br', 'gzip']) assert.deepEqual(decodeContent(encodeContent(body, coding), coding), body);
  assert.deepEqual(brotliDecompressSync(encodeContent('text', 'br')), Buffer.from('text'));
  assert.equal(decodeContent(body, undefined), body);
});
