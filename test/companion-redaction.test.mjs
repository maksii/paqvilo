// @test-kind security: what a started process prints keeps its numbers and words, and never shows a value that can be a secret.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { startCodeAppDevServers } from '../lense/code-app-dev-servers.mjs';
import { maskingOf, valueMask } from '../mirage/lib/companion-redaction.mjs';
import { captureCompanionStderr, outputSecrets, safeLine } from '../mirage/lib/companion-stderr.mjs';
import { outputMask } from '../mirage/lib/functions-app.mjs';
import { holdLoopbackPort } from '../mirage/lib/loopback-port.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../mirage/testing/owned-fixture.mjs';

const GENERATED = 'qZ7mW2xR9tK4vB8nL5pD';
const flags = {
  MODE: 'local',
  RETRIES: '1',
  SHARD: '0',
  ADDRESS: '127.0.0.1',
  URLS: 'http://127.0.0.1:43210',
  LOG_LEVEL: 'Information',
  VERSION: '1.0',
  VERBOSE: 'true',
};
const line = 'Information 1.0 ready at http://127.0.0.1:43210 on localhost, attempt 1 of 3 in 2026-12-22 10:31:01 true';
const maskOf = (env) => outputSecrets([{ devServer: { env } }], [], { known: true });

test('flags, counts, modes and local addresses leave a line as it is, in the log and in the captured error output', () => {
  assert.equal(safeLine(line, maskOf(flags)), line);
  const stream = new PassThrough();
  const capture = captureCompanionStderr(
    { captureStderr: true, devServer: { env: { ...flags, PORT: '43210' } } },
    stream,
  );
  stream.write(line);
  assert.equal(capture.text(), line);
  capture.detach();
  stream.end();
});

test('the name, the length and the characters of a value decide how it is masked', () => {
  const cases = {
    text: [
      ...['API_KEY', 'ApiKey', 'CLIENT_SECRET', 'ACCESS_TOKEN', 'DB_PASSWORD', 'DB_PWD', 'STORAGE_CREDENTIAL'],
      ...['BLOB_SAS', 'BlobSas', 'ORDERS_CONNECTION', 'CONNECTIONSTRINGS__ORDERS', 'BASIC_AUTH', 'PASSPHRASE', 'CODE'],
      ...['DBPASS', 'DB_PASS', 'DBPASS_FILE'],
    ].map((name) => [name, 'invented']),
    word: [
      ['API_KEY', '1'],
      ['PIN', '4711'],
      ['TOKEN', 'local'],
    ],
    declared: [
      ['ORDERS', 'two words'],
      ['ORDERS', 'inline-value'],
      ['ORDERS', 'https://contoso.example.test/'],
      ['ORDERS', 'http://127.0.0.1:4000/hook/s3cr3t'],
      ['ORDERS', 'http://name:hidden@127.0.0.1:4000/'],
      ['ORDERS', 'http://127.0.0.1:4000/?a=hidden'],
      ['ORDERS', '4111-1111-1111-1111'],
      ['ORDERS', '12345678901234567890'],
      ['ORDERS', 'abcdefghijklmnopqrstuvwxyz'],
    ],
    null: [
      ['ORDERS', ''],
      ['USE_TOKEN', 'true'],
      ['ORDERS', 'x64'],
      ['MONKEYS', ''],
      ['PASSENGERS', 'north'],
      ['KEY_SEPARATOR', '.'],
      ['TOKEN_PREFIX', '/'],
      ['TOKEN_PREFIX', ' '],
      ['COUNTRY_CODE', 'nl'],
      ['ORDERS', 'Production'],
      ['ORDERS', '10.0.19041.1'],
      ['ORDERS', '2026-12-22'],
      ['ORDERS', 'http://localhost:4000/api/data/v9.2/'],
    ],
  };
  cases.text.push(['ORDERS', GENERATED], ['ORDERS', 'Server=contoso;Password=invented']);
  for (const [kind, settings] of Object.entries(cases))
    for (const [name, value] of settings) assert.equal(String(maskingOf(name, value)), kind, `${name}=${value}`);
});

test('a short value under a secret name is masked where it stands alone, never inside a word, number or address', () => {
  const mask = maskOf({ API_KEY: '1', PIN: '4711', TOKEN: 'local', CLIENT_SECRET: 'x+?', ACCESS_CODE_KEY: '12-34' });
  const cases = [
    ['ready at http://127.0.0.1:21410 on localhost, 1.5 s, id 14711', null],
    ['key 1.', 'key [redacted].'],
    ['pin=4711, PIN:4711 "4711"', 'pin=[redacted], PIN:[redacted] "[redacted]"'],
    ['?pin%3D4711&next', '?pin%3D[redacted]&next'],
    [String.raw`{"text":"pin\n4711"}`, String.raw`{"text":"pin\n[redacted]"}`],
    ['mode local', 'mode [redacted]'],
    ['code 12-34, 112-34', 'code [redacted], 112-34'],
    ['a x+?b x%2B%3Fb', 'a [redacted]b [redacted]b'],
  ];
  for (const [text, expected] of cases) assert.equal(mask.apply(text), expected ?? text);
});

test('a short value can hold any character', () => {
  for (let code = 33; code < 127; code++) {
    const value = `a${String.fromCharCode(code)}b`;
    assert.equal(maskOf({ PIN: value }).apply(`pin ${value}.`), 'pin [redacted].');
  }
});

test('every line of a secret of several lines is masked, a short one as a word', () => {
  const mask = valueMask(['{\n  "id": 7,\n  "invented": "value"\nab\n}']);
  assert.equal(mask.apply('{ about "ab": [7] }'), '{ about "[redacted]": [7] }');
  assert.equal(mask.apply('read   "invented": "value"'), 'read [redacted]');
});

test('credentials of the runtime, connection strings and tokens are masked wherever they occur', () => {
  const store = 'AccountName=contoso;AccountKey=abc=;';
  const mask = outputSecrets([{ devServer: { env: { MIRAGE_CLIENT_SECRET: 'zz', STORE: store } } }], [{ csrf: 'q9' }], {
    known: true,
  });
  assert.equal(safeLine('azzb cq9d kabc=', mask), 'a[redacted]b c[redacted]d k[redacted]');
  assert.equal(safeLine('Bearer invented', mask), 'Bearer [redacted]');
  assert.equal(safeLine(store, mask).includes('abc='), false);
});

test('the Functions host masks a short secret of the project, but no short value of its environment', () => {
  const declared = { OrdersKey: '4711', Retries: '1', Mode: 'local', Generated: GENERATED };
  const masked = outputMask(
    { ...declared, KEYTIMEOUT: '1', PWD: '/work/contoso' },
    { declared, more: ['invented-access'] },
  );
  assert.equal(
    masked(`127.0.0.1 localhost, attempt 1 in /work/contoso\n4711 14711 ${GENERATED} invented-access`),
    '127.0.0.1 localhost, attempt 1 in /work/contoso\n[redacted] 14711 [redacted] [redacted]',
  );
});

const server = `
import http from 'node:http';
console.log(${JSON.stringify(line)});
console.log('key 4711, port 14711, ' + process.env.CLIENT_SECRET);
http.createServer((request, response) => response.end()).listen(process.env.APP_PORT, '127.0.0.1');
`;

test('a Code App dev server prints its flags and addresses, and neither of its secrets', async (t) => {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-dev-output-'));
  ownedFixture(t).remove(() => fs.rm(directory, { recursive: true, force: true, maxRetries: 5 }));
  await fs.writeFile(path.join(directory, 'server.mjs'), server);
  const reservation = await holdLoopbackPort();
  const { port } = reservation.address();
  await new Promise((resolve) => reservation.close(resolve));
  const env = { ...flags, APP_PORT: String(port), API_KEY: '4711', CLIENT_SECRET: 'invented-secret' };
  const output = [];
  const servers = await startCodeAppDevServers(
    [
      {
        name: 'orders',
        dir: directory,
        localAppUrl: `http://127.0.0.1:${port}/`,
        devServer: { command: [process.execPath, 'server.mjs'], env },
      },
    ],
    { output: (text) => output.push(text) },
  );
  await servers.close();
  const text = output.join('');
  assert.ok(text.includes(`[code app orders] ${line}\n`), text);
  assert.ok(text.includes('[code app orders] key [redacted], port 14711, [redacted]\n'), text);
});
