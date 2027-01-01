// @test-kind compatibility: RFC 4122 section 4.3 (name-based UUID, version 5, SHA-1): uuidV5 (lib/uuid-v5.mjs) answers what a plain implementation of the algorithm answers, for every spelling of a namespace it accepts, whether or not it derived the id before; the refusal of a malformed namespace is Paqvilo's own.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { DataError } from '../lib/data-error.mjs';
import { uuidV5 } from '../lib/uuid-v5.mjs';

const DNS = '6ba7b810-9dad-11d1-80b4-00c04fd430c8';
const ORGANIZATION = 'a3f1c2d4-5b6e-4f70-8a91-b2c3d4e5f607';

// The algorithm as the RFC writes it, with nothing kept between calls.
function plain(namespace, name) {
  const bytes = createHash('sha1')
    .update(Buffer.from(String(namespace).replace(/[{}-]/g, ''), 'hex'))
    .update(String(name), 'utf8')
    .digest()
    .subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  return bytes.toString('hex').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
}

test('the published example ids of the DNS namespace', () => {
  // Python's uuid documentation and the RFC 4122 errata example.
  assert.equal(uuidV5(DNS, 'python.org'), '886313e1-3b8a-5372-9b90-0c9aee199e5d');
  assert.equal(uuidV5(DNS, 'www.example.com'), '2ed6657d-e927-568b-95e1-2665a8aea6a2');
  assert.equal(plain(DNS, 'python.org'), '886313e1-3b8a-5372-9b90-0c9aee199e5d');
});

test('many names of several namespaces, asked twice and in another order', () => {
  const namespaces = [DNS, ORGANIZATION, ORGANIZATION.toUpperCase(), '00000000-0000-0000-0000-000000000000'];
  for (let index = 0; index < 40; index++) namespaces.push(plain(ORGANIZATION, `namespace:${index}`));
  const names = [
    '',
    ' ',
    '\n',
    'a\nb',
    '\u0000',
    'ß',
    '日本語',
    '😀',
    '\ud83d',
    'privilege:prvReadAccount',
    'x'.repeat(5000),
  ];
  for (let index = 0; index < 600; index++) names.push(`sdkmessagefilter:Update:invented_table${index}`);
  const expected = new Map();
  for (const namespace of namespaces)
    for (const name of names) {
      const id = uuidV5(namespace, name);
      assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      assert.equal(id, plain(namespace, name), JSON.stringify([namespace, name.slice(0, 40)]));
      expected.set(`${namespace} ${name}`, id);
    }
  assert.equal(new Set(expected.values()).size, (namespaces.length - 1) * names.length);
  for (const name of names.toReversed())
    for (const namespace of namespaces.toReversed())
      assert.equal(uuidV5(namespace, name), expected.get(`${namespace} ${name}`));
});

test('every accepted spelling of a namespace gives the id of its plain spelling', () => {
  const bare = ORGANIZATION.replaceAll('-', '');
  for (const spelling of [
    ORGANIZATION.toUpperCase(),
    `{${ORGANIZATION}}`,
    `{${ORGANIZATION.toUpperCase()}}`,
    bare,
    bare.toUpperCase(),
    `${bare.slice(0, 4)}-${bare.slice(4)}`,
    `--${ORGANIZATION}--`,
    Buffer.from(ORGANIZATION),
    { toString: () => ORGANIZATION },
  ])
    for (let round = 0; round < 2; round++)
      assert.equal(uuidV5(spelling, 'businessunit:root'), plain(ORGANIZATION, 'businessunit:root'), String(spelling));
});

test('a name that is not a text is read as its text', () => {
  for (const name of [0, 5, -1.5, true, null, undefined, 10n, { toString: () => 'named' }, ['a', 'b']])
    for (let round = 0; round < 2; round++) {
      assert.equal(uuidV5(ORGANIZATION, name), plain(ORGANIZATION, String(name)), String(name));
      assert.equal(uuidV5(ORGANIZATION, name), uuidV5(ORGANIZATION, String(name)));
    }
});

test('a malformed namespace is refused every time, also where its text continues into a name derived before', () => {
  const invalid = (namespace, name = 'name') =>
    assert.throws(
      () => uuidV5(namespace, name),
      (error) => error instanceof DataError && error.status === 400 && /^Invalid namespace GUID: /.test(error.message),
      JSON.stringify(String(namespace)),
    );
  for (const namespace of [
    '',
    'not-a-guid',
    ORGANIZATION.slice(1),
    `${ORGANIZATION}0`,
    ORGANIZATION.replace('a', 'g'),
    ` ${ORGANIZATION}`,
    `${ORGANIZATION}\n`,
    `${ORGANIZATION.slice(0, 35)}\n`,
    `${ORGANIZATION.slice(0, 18)}\n${ORGANIZATION.slice(19)}`,
    'g'.repeat(36),
    ' '.repeat(36),
    null,
    undefined,
    7,
    {},
  ])
    for (let round = 0; round < 2; round++) invalid(namespace);
  // The pair below joins to the same two lines as a valid pair whose id is known.
  assert.equal(uuidV5(ORGANIZATION, 'first\nsecond'), plain(ORGANIZATION, 'first\nsecond'));
  invalid(`${ORGANIZATION}\nfirst`, 'second');
  assert.equal(uuidV5(ORGANIZATION, 'first\nsecond'), plain(ORGANIZATION, 'first\nsecond'));
});

test('ids stay the same when more are derived than are kept', () => {
  const first = Array.from({ length: 50 }, (_, index) => uuidV5(ORGANIZATION, `kept:${index}`));
  for (let index = 0; index < 140_000; index++) uuidV5(DNS, `filler:${index}`);
  for (const [index, id] of first.entries()) {
    assert.equal(uuidV5(ORGANIZATION, `kept:${index}`), id);
    assert.equal(id, plain(ORGANIZATION, `kept:${index}`));
  }
  assert.equal(uuidV5(DNS, 'filler:139999'), plain(DNS, 'filler:139999'));
  assert.equal(uuidV5(DNS, 'filler:0'), plain(DNS, 'filler:0'));
});
