// @test-kind security+contract: every Dataverse listener signs its tokens with a pair of its own unless one is passed in (startDataverseApi signingKey); the signed-in test support passes one pair per process. This isolation is the toolkit's policy, not an Entra key-management parity claim.
import assert from 'node:assert/strict';
import { createPublicKey, generateKeyPairSync, verify } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createSimulator } from '../api.mjs';
import { MIRAGE_SETTINGS } from '../lib/config-keys.mjs';
import { emptyState } from '../lib/data.mjs';
import { TOKEN_SIGNING_KEY } from '../lib/organization-host.mjs';
import { SIMULATOR_OPTIONS } from '../lib/runtime-option-names.mjs';
import { makeTemporaryDirectory, ownedFixture, removeFixtureDirectory } from '../testing/owned-fixture.mjs';
import { signedInDataverse, testSigningKey } from './support/signed-in-dataverse.mjs';

const APP = '10000000-0000-4000-8000-0000000000e7';
const SECRET = 'PAQVILO_LISTENER_SIGNING_KEY_TEST_SECRET';

const publishedKey = async (api) => {
  const answer = await fetch(`${api.authority}/discovery/v2.0/keys`);
  assert.equal(answer.status, 200);
  const { keys } = await answer.json();
  assert.equal(keys.length, 1);
  return keys[0];
};
const modulus = (pair) => pair.publicKey.export({ format: 'jwk' }).n;
const signedBy = (token, jwk) => {
  const [head, body, signature] = token.split('.');
  assert.equal(JSON.parse(Buffer.from(head, 'base64url').toString('utf8')).kid, jwk.kid);
  const key = createPublicKey({ key: { kty: jwk.kty, n: jwk.n, e: jwk.e }, format: 'jwk' });
  return verify('sha256', Buffer.from(`${head}.${body}`), key, Buffer.from(signature, 'base64url'));
};
const listener = (t, options = {}) =>
  signedInDataverse(t, { app: APP, secret: SECRET, state: emptyState(), ...options });
const reads = async ({ api }, token) =>
  (await fetch(`${api.origin}/api/data/v9.2/WhoAmI`, { headers: { authorization: `Bearer ${token}` } })).status;

test('a listener without a given pair generates its own, and a sibling does not accept its tokens', async (t) => {
  const [first, second] = [await listener(t, { signingKey: null }), await listener(t, { signingKey: null })];
  const [firstKey, secondKey] = [await publishedKey(first.api), await publishedKey(second.api)];
  assert.notEqual(firstKey.kid, secondKey.kid);
  assert.notEqual(firstKey.n, secondKey.n);
  assert.notEqual(firstKey.n, modulus(testSigningKey()));
  assert.equal(signedBy(first.token, firstKey), true);
  assert.equal(signedBy(second.token, secondKey), true);
  assert.equal(await reads(first, first.token), 200);
  assert.equal(await reads(first, second.token), 401);
  assert.equal(await reads(second, first.token), 401);
});

test('a listener signs with the pair it is given', async (t) => {
  const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const given = await listener(t, { signingKey: pair });
  const key = await publishedKey(given.api);
  assert.equal(key.n, modulus(pair));
  assert.equal(signedBy(given.token, key), true);
  assert.equal(await reads(given, given.token), 200);
});

test('the listeners of the signed-in support share one generated pair, and each still refuses the tokens of another', async (t) => {
  const [first, second] = [await listener(t), await listener(t)];
  const [firstKey, secondKey] = [await publishedKey(first.api), await publishedKey(second.api)];
  assert.equal(firstKey.kid, secondKey.kid);
  assert.equal(firstKey.n, modulus(testSigningKey()));
  assert.equal(signedBy(first.token, firstKey), true);
  assert.equal(signedBy(second.token, firstKey), true);
  assert.equal(await reads(second, second.token), 200);
  // The token names the listener it was issued for (its origin is the audience and the issuer).
  assert.equal(await reads(second, first.token), 401);
});

// createSimulator takes the pair under a symbol (organization-host.mjs TOKEN_SIGNING_KEY) and under no name.
const simulator = async (t, options = {}) => {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'signing-pair-'));
  const owner = ownedFixture(t);
  owner.remove(() => removeFixtureDirectory(root));
  const sim = await createSimulator({
    runtime: { kind: 'dataverse-api' },
    projectRoot: root,
    port: 0,
    watch: false,
    log: () => {},
    dataverse: { enabled: true, port: 0 },
    ...options,
  });
  owner.add(() => sim.close());
  return sim;
};

test('a simulator signs with the pair given under the private key of the option, and with its own otherwise', async (t) => {
  const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const sourceDir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'signing-pair-site-'));
  ownedFixture(t).remove(() => removeFixtureDirectory(sourceDir));
  await fs.writeFile(path.join(sourceDir, 'website.yml'), 'adx_name: Site\nadx_websiteid: site\n');
  for (const host of [{}, { runtime: { kind: 'power-pages' }, sourceDir }]) {
    const given = await simulator(t, { ...host, [TOKEN_SIGNING_KEY]: pair });
    assert.equal((await publishedKey(given.dataverse)).n, modulus(pair));
    const own = await simulator(t, host);
    const [first, second] = [
      await publishedKey(own.dataverse),
      await publishedKey((await simulator(t, host)).dataverse),
    ];
    assert.notEqual(first.n, modulus(pair));
    assert.notEqual(first.n, second.n);
  }
});

test('no name gives a simulator a signing pair: not an option, a setting, a registered key or a public export', async (t) => {
  const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const names = ['signingKey', 'tokenSigningKey', 'TOKEN_SIGNING_KEY', TOKEN_SIGNING_KEY.description];
  for (const name of names) {
    await assert.rejects(simulator(t, { [name]: pair }), (error) => {
      assert.ok(error instanceof TypeError);
      assert.ok(error.message.startsWith(`createSimulator(options) does not know the option '${name}'`));
      return true;
    });
    await assert.rejects(simulator(t, { dataverse: { enabled: true, port: 0, [name]: pair } }), {
      message: new RegExp(`^Unknown dataverse key '${name}'`),
    });
    assert.equal(SIMULATOR_OPTIONS.includes(name), false);
    assert.equal(name in MIRAGE_SETTINGS, false);
    assert.equal(
      Object.values(MIRAGE_SETTINGS).some(({ option }) => option === name),
      false,
    );
  }
  // A registered symbol of the same description is another key: the pair it carries is not read.
  const ignored = await simulator(t, { [Symbol.for(TOKEN_SIGNING_KEY.description)]: pair });
  assert.equal(Symbol.keyFor(TOKEN_SIGNING_KEY), undefined);
  assert.notEqual((await publishedKey(ignored.dataverse)).n, modulus(pair));
  // The key is in no module that the package names: a caller reaches it only by the file of the implementation.
  for (const entry of ['../api.mjs', '../testing.mjs', '../acceptance-api.mjs', '../packs.mjs', '../fixtures.mjs']) {
    const exported = Object.values(await import(entry));
    assert.equal(exported.includes(TOKEN_SIGNING_KEY), false, entry);
  }
});
