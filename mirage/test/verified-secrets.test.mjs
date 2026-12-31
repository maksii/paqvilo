// @test-kind security: the memo of accepted secrets (lib/verified-secrets.mjs) may only repeat what the slow hash check accepted: it keeps no secret, never answers for another record or another secret, and stays within its bound.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inspect } from 'node:util';
import { createVerifiedSecrets } from '../lib/verified-secrets.mjs';

const RECORD = 'aW52ZW50ZWQtc2FsdA\nscrypt$n3qu7x13eHCI_V-9USK2-7hZWgtA2jygiDoW58AkQwA';
const OTHER_RECORD = 'b3RoZXItc2FsdA\nscrypt$n3qu7x13eHCI_V-9USK2-7hZWgtA2jygiDoW58AkQwA';

test('only the accepted secret of the same record is known, and a wrong one does not end it', () => {
  const memo = createVerifiedSecrets();
  assert.equal(memo.has(RECORD, 'invented-secret'), false);
  memo.add(RECORD, 'invented-secret');
  assert.equal(memo.has(RECORD, 'invented-secret'), true);
  for (const wrong of ['invented-secret ', 'Invented-secret', '', 'invented-secre', 'another-secret'])
    assert.equal(memo.has(RECORD, wrong), false, JSON.stringify(wrong));
  assert.equal(memo.has(RECORD, 'invented-secret'), true);
  assert.equal(memo.size, 1);
});

test('the same secret is not known for a record it was never accepted for', () => {
  const memo = createVerifiedSecrets();
  memo.add(RECORD, 'invented-secret');
  assert.equal(memo.has(OTHER_RECORD, 'invented-secret'), false);
  // Neither when the record and the secret only join to the same text.
  const [salt, hash] = RECORD.split('\n');
  assert.equal(memo.has(salt, `${hash}\ninvented-secret`), false);
  memo.add(OTHER_RECORD, 'invented-secret');
  assert.equal(memo.has(RECORD, 'invented-secret'), true);
  assert.equal(memo.has(OTHER_RECORD, 'invented-secret'), true);
});

test('a record keeps the last accepted secret only', () => {
  const memo = createVerifiedSecrets();
  memo.add(RECORD, 'first-secret');
  memo.add(RECORD, 'second-secret');
  assert.equal(memo.size, 1);
  assert.equal(memo.has(RECORD, 'first-secret'), false);
  assert.equal(memo.has(RECORD, 'second-secret'), true);
});

test('the memo holds neither the secret nor a digest another memo could use', () => {
  const [first, second] = [createVerifiedSecrets(), createVerifiedSecrets()];
  first.add(RECORD, 'invented-secret');
  const shown = inspect(first, { depth: 8, showHidden: true });
  assert.doesNotMatch(shown, /invented-secret/);
  assert.equal(JSON.stringify(first), '{"size":1}');
  // Every memo has a key of its own: what one accepted says nothing to another.
  assert.equal(second.has(RECORD, 'invented-secret'), false);
});

test('the memo stays within its bound and drops the record used longest ago', () => {
  const memo = createVerifiedSecrets({ limit: 3 });
  for (const name of ['a', 'b', 'c']) memo.add(`salt-${name}\nhash`, `secret-${name}`);
  assert.equal(memo.has('salt-a\nhash', 'secret-a'), true);
  memo.add('salt-d\nhash', 'secret-d');
  assert.equal(memo.size, 3);
  assert.equal(memo.has('salt-b\nhash', 'secret-b'), false);
  for (const name of ['a', 'c', 'd']) assert.equal(memo.has(`salt-${name}\nhash`, `secret-${name}`), true, name);
  for (let index = 0; index < 500; index++) memo.add(`salt-${index}\nhash`, 'secret');
  assert.equal(memo.size, 3);
  assert.equal(memo.has('salt-499\nhash', 'secret'), true);
  assert.equal(memo.has('salt-496\nhash', 'secret'), false);
});

test('a bound that could keep nothing is refused', () => {
  for (const limit of [0, -1, 1.5, Number.NaN, '3'])
    assert.throws(() => createVerifiedSecrets({ limit }), RangeError, String(limit));
});
