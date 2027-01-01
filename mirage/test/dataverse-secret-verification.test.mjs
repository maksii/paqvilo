// @test-kind security: the toolkit's own credential check accepts a secret only when its stored salted hash says so, also after it remembered an accepted secret (lib/verified-secrets.mjs): a rotated, removed, expired or altered record stops working at once and a wrong secret is always refused. Microsoft's token-service storage is outside this guarantee.
import assert from 'node:assert/strict';
import { generateKeyPairSync, scryptSync } from 'node:crypto';
import { test } from 'node:test';
import { createAuthority, hashSecret, newClientSecret, verifySecret } from '../lib/dataverse-auth.mjs';

const ORIGIN = 'https://127.0.0.1:9443';
const TENANT = '7e1a2b3c-4d5e-4f60-8a71-92b3c4d5e6f7';
const FIRST_APP = '5a6b7c8d-9e0f-4a1b-8c2d-3e4f5a6b7c8d';
const SECOND_APP = '6b7c8d9e-0f1a-4b2c-9d3e-4f5a6b7c8d9e';
const T0 = Date.parse('2026-10-19T10:00:00Z');
const KEYS = generateKeyPairSync('rsa', { modulusLength: 2048 });
// The scrypt record of 'invented-cold-secret', written by another process: this one has neither hashed nor checked it,
// so its first check here is the slow one.
const COLD = { salt: 'aW52ZW50ZWQtc2FsdA', hash: 'scrypt$n3qu7x13eHCI_V-9USK2-7hZWgtA2jygiDoW58AkQwA' };
const COLD_SECRET = 'invented-cold-secret';

const registration = (appId, secrets) => ({
  appId,
  displayName: 'Invented client',
  secrets,
  certificates: [],
  publicClient: false,
  redirectUris: [],
});
const stored = (secret, more = {}) => ({
  id: newClientSecret(),
  ...hashSecret(secret),
  hint: null,
  expiresOn: null,
  ...more,
});

function fixture(applications) {
  const state = { now: T0 };
  const auth = createAuthority({
    tenantId: TENANT,
    applications: () => applications,
    users: { byObjectId: () => null, byDomainName: () => null, list: () => [] },
    clock: () => state.now,
    signingKey: KEYS,
  });
  const token = (appId, secret) =>
    auth.handleToken({
      origin: ORIGIN,
      tenantSegment: TENANT,
      form: { grant_type: 'client_credentials', client_id: appId, client_secret: secret, scope: `${ORIGIN}/.default` },
    });
  const accepted = (appId, secret) => {
    const answer = token(appId, secret);
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    assert.equal(typeof answer.body.access_token, 'string');
  };
  const refused = (appId, secret, code = 7000215) => {
    const answer = token(appId, secret);
    assert.deepEqual(answer.body.error_codes, [code]);
    assert.equal(answer.status, code === 7000215 ? 401 : 400);
    assert.equal(answer.body.access_token, undefined);
  };
  return { state, accepted, refused };
}

test('a record this process never saw is checked in full, and a wrong secret is refused before and after the right one', () => {
  assert.equal(verifySecret('invented-cold-secre', COLD), false);
  assert.equal(verifySecret(COLD_SECRET, COLD), true);
  for (let round = 0; round < 3; round++) {
    assert.equal(verifySecret(COLD_SECRET, COLD), true);
    for (const wrong of ['', ' ', `${COLD_SECRET} `, COLD_SECRET.toUpperCase(), COLD.hash, COLD.salt, 'undefined'])
      assert.equal(verifySecret(wrong, COLD), false, JSON.stringify(wrong));
    assert.equal(verifySecret(undefined, COLD), false);
  }
});

test('an accepted secret says nothing for a record that differs in its salt or its hash', () => {
  assert.equal(verifySecret(COLD_SECRET, COLD), true);
  const other = hashSecret('invented-other-secret');
  for (const record of [
    // Another last byte; a salt text that only differs in its unused last bits is the same salt.
    { ...COLD, salt: 'aW52ZW50ZWQtc2FsdQ' },
    { ...COLD, salt: `${COLD.salt}A` },
    { ...COLD, hash: `${COLD.hash.slice(0, -1)}E` },
    { ...COLD, hash: COLD.hash.slice('scrypt$'.length) },
    { ...COLD, hash: other.hash },
    { salt: other.salt, hash: COLD.hash },
    { ...COLD, salt: '' },
    { hash: COLD.hash },
    {},
  ])
    assert.equal(verifySecret(COLD_SECRET, record), false, JSON.stringify(record));
  assert.equal(verifySecret(COLD_SECRET, COLD), true);
});

test('a hash that was just written accepts its secret and no other, and one the check refuses stays refused', () => {
  const record = hashSecret('invented-secret');
  assert.equal(verifySecret('invented-secret', record), true);
  assert.equal(verifySecret('invented-secret-2', record), false);
  // Every hash has a salt of its own: two records of one secret share nothing.
  const again = hashSecret('invented-secret');
  assert.notEqual(again.salt, record.salt);
  assert.notEqual(again.hash, record.hash);
  // verifySecret refuses a record without a salt; having written it does not change that.
  const unsalted = hashSecret('invented-secret', Buffer.alloc(0));
  assert.equal(unsalted.salt, '');
  assert.equal(verifySecret('invented-secret', unsalted), false);
});

// What a process that holds only the stored record computes: scrypt over the salt the record names.
const acceptedFromRecordAlone = (secret, { hash, salt }) =>
  hash ===
  `scrypt$${scryptSync(secret, Buffer.from(salt, 'base64url'), 32, { N: 16384, r: 8, p: 1, maxmem: 32 * 1024 * 1024 }).toString('base64url')}`;

test('a hash written with a salt given as text or as plain bytes is accepted exactly where its stored record is', () => {
  for (const salt of [
    'c2FsdC1hcy10ZXh0',
    'invented salt ü',
    new Uint8Array([1, 2, 250, 251]),
    Buffer.from('invented'),
  ]) {
    const record = hashSecret('invented-secret', salt);
    assert.match(record.salt, /^[A-Za-z0-9_-]+$/);
    assert.deepEqual(Buffer.from(record.salt, 'base64url'), Buffer.from(salt));
    // The process that wrote it and one that only reads the record agree.
    assert.equal(acceptedFromRecordAlone('invented-secret', record), true, String(salt));
    assert.equal(verifySecret('invented-secret', record), true);
    assert.equal(verifySecret('invented-secret-2', record), false);
  }
  // The text is the salt itself, not an encoding of it: the same letters as bytes are another salt.
  const asText = hashSecret('invented-secret', 'c2FsdA');
  const asBytes = hashSecret('invented-secret', Buffer.from('c2FsdA', 'base64url'));
  assert.notEqual(asText.salt, asBytes.salt);
  assert.notEqual(asText.hash, asBytes.hash);
  // A view of part of a buffer is those bytes only.
  const part = new Uint8Array(new Uint8Array(Buffer.from('xxinventedxx')).buffer, 2, 8);
  assert.equal(hashSecret('invented-secret', part).salt, Buffer.from('invented').toString('base64url'));
  // A longer salt than the check reads from a record is refused there; having written it does not change that.
  const long = hashSecret('invented-secret', Buffer.alloc(97, 1));
  assert.equal(acceptedFromRecordAlone('invented-secret', long), true);
  assert.equal(verifySecret('invented-secret', long), false);
  for (const salt of [null, 16, {}, [1, 2], new Uint16Array(4)])
    assert.throws(() => hashSecret('invented-secret', salt), TypeError, JSON.stringify(salt));
});

test('a secret that is not text is read once: the text that was hashed is the only one accepted', () => {
  // Another text at every reading.
  const changing = (...texts) => ({ toString: () => texts.shift() ?? 'invented-nothing' });
  const record = hashSecret(changing('invented-first', 'invented-second'));
  assert.equal(acceptedFromRecordAlone('invented-first', record), true);
  assert.equal(verifySecret('invented-second', record), false);
  assert.equal(verifySecret('invented-first', record), true);

  // The same for a check: a secret whose second reading is the right one.
  assert.equal(verifySecret(changing('invented-wrong', COLD_SECRET, 'invented-third'), COLD), false);
  assert.equal(verifySecret('invented-third', COLD), false);
  assert.equal(verifySecret(changing(COLD_SECRET, 'invented-fourth', 'invented-fifth'), COLD), true);
  assert.equal(verifySecret('invented-fourth', COLD), false);
  assert.equal(verifySecret('invented-fifth', COLD), false);
  // Values that are not text are their text.
  const number = hashSecret(12345);
  assert.deepEqual(
    [verifySecret(12345, number), verifySecret('12345', number), verifySecret('12346', number)],
    [true, true, false],
  );
});

test('a wrong client secret is refused after the right one was accepted, every time', () => {
  const secret = newClientSecret();
  const { accepted, refused } = fixture([registration(FIRST_APP, [stored(secret, { hint: secret.slice(0, 3) })])]);
  refused(FIRST_APP, `${secret}x`);
  for (let round = 0; round < 3; round++) {
    accepted(FIRST_APP, secret);
    for (const wrong of [secret.slice(0, -1), `${secret}x`, secret.slice(0, 3), secret.toUpperCase() + '!', ''])
      refused(FIRST_APP, wrong);
  }
});

test('a rotated client secret stops working with the request after the rotation', () => {
  const [old, next] = [newClientSecret(), newClientSecret()];
  const app = registration(FIRST_APP, [stored(old)]);
  const { accepted, refused } = fixture([app]);
  accepted(FIRST_APP, old);
  accepted(FIRST_APP, old);
  app.secrets = [stored(next)];
  refused(FIRST_APP, old);
  accepted(FIRST_APP, next);
  refused(FIRST_APP, old);
  // The same value stored again is a new record that accepts it again.
  app.secrets = [stored(old)];
  accepted(FIRST_APP, old);
  refused(FIRST_APP, next);
});

test('a removed client secret or registration stops working with the next request', () => {
  const secret = newClientSecret();
  const app = registration(FIRST_APP, [stored(secret)]);
  const applications = [app];
  const { accepted, refused } = fixture(applications);
  accepted(FIRST_APP, secret);
  const [removed] = app.secrets.splice(0, 1);
  refused(FIRST_APP, secret);
  app.secrets.push(removed);
  accepted(FIRST_APP, secret);
  applications.length = 0;
  refused(FIRST_APP, secret, 700016);
  // A new registration of the same id with another secret does not take the old one.
  applications.push(registration(FIRST_APP, [stored(newClientSecret())]));
  refused(FIRST_APP, secret);
});

test('two applications with the same secret are checked apart', () => {
  const [shared, own] = [newClientSecret(), newClientSecret()];
  const first = registration(FIRST_APP, [stored(shared)]);
  const second = registration(SECOND_APP, [stored(shared)]);
  const { accepted, refused } = fixture([first, second]);
  assert.notEqual(first.secrets[0].salt, second.secrets[0].salt);
  accepted(FIRST_APP, shared);
  accepted(SECOND_APP, shared);
  second.secrets = [stored(own)];
  accepted(FIRST_APP, shared);
  refused(SECOND_APP, shared);
  accepted(SECOND_APP, own);
  refused(FIRST_APP, own);
  // One copied record on both: ending it for one leaves the other.
  second.secrets = [{ ...first.secrets[0] }];
  accepted(SECOND_APP, shared);
  first.secrets = [];
  refused(FIRST_APP, shared);
  accepted(SECOND_APP, shared);
});

test('an expired client secret is refused although it was accepted before, and its record alone decides', () => {
  const secret = newClientSecret();
  const app = registration(FIRST_APP, [stored(secret, { expiresOn: new Date(T0 + 60_000).toISOString() })]);
  const { state, accepted, refused } = fixture([app]);
  accepted(FIRST_APP, secret);
  state.now = T0 + 59_999;
  accepted(FIRST_APP, secret);
  state.now = T0 + 60_000;
  refused(FIRST_APP, secret, 7000222);
  refused(FIRST_APP, `${secret}x`);
  // A second record of the same secret that has not expired is not reached: the first match answers, as before.
  app.secrets.push(stored(secret));
  refused(FIRST_APP, secret, 7000222);
  app.secrets.shift();
  accepted(FIRST_APP, secret);
});

test('a stored record that was altered no longer accepts the secret it accepted', () => {
  const secret = newClientSecret();
  const app = registration(FIRST_APP, [stored(secret)]);
  const { accepted, refused } = fixture([app]);
  accepted(FIRST_APP, secret);
  const record = app.secrets[0];
  const { hash, salt } = record;
  record.hash = hashSecret(newClientSecret()).hash;
  refused(FIRST_APP, secret);
  record.hash = hash;
  record.salt = hashSecret(secret).salt;
  refused(FIRST_APP, secret);
  record.salt = salt;
  accepted(FIRST_APP, secret);
});

test('a changed or cleared password stops working at once', () => {
  const passwords = { user: hashSecret('invented-password-1') };
  // The check itself answers for a record that is gone: no guard of the caller stands in for it.
  const signsIn = (password) => verifySecret(password, passwords.user);
  assert.equal(signsIn('invented-password-1'), true);
  assert.equal(signsIn('invented-password-1'), true);
  passwords.user = hashSecret('invented-password-2');
  assert.equal(signsIn('invented-password-1'), false);
  assert.equal(signsIn('invented-password-2'), true);
  delete passwords.user;
  assert.equal(signsIn('invented-password-2'), false);
});
