// @test-kind security: the memo of accepted secrets (lib/verified-secrets.mjs) may only repeat what the slow hash check accepted: it keeps no secret, never answers for another record or another secret, and stays within its bound.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { once } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { text } from 'node:stream/consumers';
import { test } from 'node:test';
import { inspect } from 'node:util';
import { Worker } from 'node:worker_threads';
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

test('a memo shows its size alone, and what it accepted says nothing to another memo', () => {
  const [first, second] = [createVerifiedSecrets(), createVerifiedSecrets()];
  first.add(RECORD, 'invented-secret');
  const shown = inspect(first, { depth: 8, showHidden: true });
  assert.doesNotMatch(shown, /invented-secret/);
  assert.equal(JSON.stringify(first), '{"size":1}');
  assert.equal(second.has(RECORD, 'invented-secret'), false);
});

// What the memos ask of node:crypto while `run` runs: the random bytes they are given and each derivation with its
// result. lib/verified-secrets.mjs imports the functions by name, and the named exports of a builtin module follow its
// object when syncBuiltinESMExports is called, before `run` and again when the functions are put back.
function cryptoCalls(t, run) {
  const { randomBytes, hkdfSync } = crypto;
  const keys = [],
    derivations = [];
  const mocks = [
    t.mock.method(crypto, 'randomBytes', function (...args) {
      const bytes = randomBytes.apply(this, args);
      keys.push(Buffer.from(bytes));
      return bytes;
    }),
    t.mock.method(crypto, 'hkdfSync', function (...args) {
      const derived = hkdfSync.apply(this, args);
      derivations.push({ args, derived: Buffer.from(derived) });
      return derived;
    }),
  ];
  syncBuiltinESMExports();
  try {
    run();
  } finally {
    for (const mock of mocks) mock.mock.restore();
    syncBuiltinESMExports();
  }
  return { keys, derivations };
}

test('every memo derives its entries under a random key of its own', (t) => {
  const { keys, derivations } = cryptoCalls(t, () => {
    for (const memo of [createVerifiedSecrets(), createVerifiedSecrets()]) {
      memo.add(RECORD, 'invented-secret');
      assert.equal(memo.has(RECORD, 'invented-secret'), true);
    }
  });
  assert.deepEqual(
    keys.map((key) => key.length),
    [32, 32],
    'each memo takes 32 random bytes when it is made',
  );
  assert.equal(keys[0].equals(keys[1]), false);
  // The entry of the first memo and its check, then those of the second: each is derived under the key of its memo.
  assert.equal(derivations.length, 4);
  for (const [index, { args }] of derivations.entries()) {
    const key = keys[Math.floor(index / 2)];
    assert.equal(args.filter((arg) => arg instanceof Uint8Array && key.equals(arg)).length, 1, `derivation ${index}`);
  }
  const [entry, checked, entryOfOther, checkedByOther] = derivations.map(({ derived }) => derived.toString('hex'));
  assert.equal(checked, entry);
  assert.equal(checkedByOther, entryOfOther);
  assert.notEqual(entryOfOther, entry, 'the same record and secret give another entry in another memo');
});

// A thread makes a memo, has it accept a secret and lets go of the secret; with `keepSecret` it keeps the secret beside
// the memo. It reads the secret from its hexadecimal form, so its heap holds the text only where something keeps it.
const HEAP_THREAD = `
  const { parentPort, workerData } = require('node:worker_threads');
  import(workerData.module).then(({ createVerifiedSecrets }) => {
    const memo = createVerifiedSecrets();
    let secret = Buffer.from(workerData.secretHex, 'hex').toString('utf8');
    memo.add(workerData.record, secret);
    const accepted = memo.has(workerData.record, secret);
    globalThis.kept = workerData.keepSecret ? [memo, secret] : [memo];
    secret = null;
    // A thread with a listener stays until it is ended.
    parentPort.on('message', () => {});
    parentPort.postMessage(accepted);
  });
`;

/** Whether the memo of such a thread accepted `secret`, and whether a heap snapshot of the thread holds its text. */
async function heapOfMemoThread(secret, keepSecret) {
  const worker = new Worker(HEAP_THREAD, {
    eval: true,
    // No preloaded module of this process: the heap is that of the memo and of the lines above.
    execArgv: [],
    workerData: {
      module: new URL('../lib/verified-secrets.mjs', import.meta.url).href,
      record: RECORD,
      secretHex: Buffer.from(secret, 'utf8').toString('hex'),
      keepSecret,
    },
  });
  try {
    const [accepted] = await Promise.race([
      once(worker, 'message'),
      once(worker, 'exit').then(([code]) => {
        throw new Error(`the thread ended with code ${code} before it answered`);
      }),
    ]);
    const snapshot = await text(await worker.getHeapSnapshot());
    return { accepted, holdsSecret: snapshot.includes(secret) };
  } finally {
    await worker.terminate();
  }
}

test('a memo that accepted a secret leaves no text of it in the heap', async () => {
  const secret = 'invented-secret-that-only-a-memo-saw';
  // The snapshot shows a secret that is kept: the same thread, keeping the secret beside its memo.
  assert.deepEqual(await heapOfMemoThread(secret, true), { accepted: true, holdsSecret: true });
  assert.deepEqual(await heapOfMemoThread(secret, false), { accepted: true, holdsSecret: false });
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
