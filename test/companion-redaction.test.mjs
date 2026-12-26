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

test('a password name is known in any case and joined form, and its value is masked in every encoded form', () => {
  const names = [
    'SMTP_PW',
    'smtpPw',
    'SmtpPW',
    'DBPW',
    'dbpw',
    'PW',
    'PWFile',
    'PW_1',
    'DB_PSW',
    'DBPSW',
    'dbPsw',
    'psw',
  ];
  names.push('DB_PASSWD', 'dbPasswd', 'DBPASSWD', 'DB_PSWD', 'DbPassPhrase', 'PASS_PHRASE', 'DB_PWRD', 'USER_PWORD');
  for (const name of names) {
    assert.equal(maskingOf(name, 'correcthorse'), 'text', name);
    assert.equal(maskOf({ [name]: 'hunter2' }).apply('login with hunter2.'), 'login with [redacted].', name);
  }
  const mask = maskOf({ SMTP_PW: 'a "b"+c/d', DB_PSW: 'x"&y' });
  for (const form of ['a "b"+c/d', 'a%20%22b%22%2Bc%2Fd', 'a+%22b%22%2Bc%2Fd', String.raw`a \"b\"+c/d`])
    assert.equal(mask.apply(`<${form}>`), '<[redacted]>');
  for (const form of ['x"&y', 'x%22%26y', String.raw`x\"&y`]) assert.equal(mask.apply(`<${form}>`), '<[redacted]>');
  for (const name of ['PWA_MODE', 'UPWARD', 'bypassWarnings']) assert.equal(maskingOf(name, 'local'), null, name);
});

test('a flag is no secret under any name', () => {
  for (const value of ['0', 'true', 'false', 'yes', 'no', 'No', 'TRUE'])
    assert.equal(maskingOf('SKIP_AUTH', value), null, value);
});

test('plainEnv keeps the values of its names readable, unless a masked setting has the same value', () => {
  const env = {
    QUEUE_NAME: 'orders-incoming',
    SKIP_AUTH: '1',
    SMTP_PW: 'hunter2',
    MIRAGE_CLIENT_SECRET: 'issued-value',
  };
  const text = 'queue orders-incoming, attempt 1 of 3, hunter2 issued-value';
  const shown = (plainEnv, more = {}, others = []) =>
    outputSecrets([{ plainEnv, devServer: { env: { ...env, ...more } } }, ...others], [], { known: true }).apply(text);
  assert.equal(shown(undefined), 'queue [redacted], attempt [redacted] of 3, [redacted] [redacted]');
  const plain = ['QUEUE_NAME', 'SKIP_AUTH'];
  assert.equal(shown(plain), 'queue orders-incoming, attempt 1 of 3, [redacted] [redacted]');
  assert.equal(shown(plain, { API_KEY: 'orders-incoming' }), 'queue [redacted], attempt 1 of 3, [redacted] [redacted]');
  // The name belongs to one service: the same setting of another one stays masked until it is named there too.
  const other = { devServer: { env: { QUEUE_NAME: 'orders-incoming' } } };
  assert.equal(shown(plain, {}, [other]), 'queue [redacted], attempt 1 of 3, [redacted] [redacted]');
  // What Mirage issues stays masked, also inside a value that is shown.
  assert.equal(
    shown([...plain, 'MIRAGE_CLIENT_SECRET', 'COPY'], { COPY: 'issued-value' }),
    'queue orders-incoming, attempt 1 of 3, [redacted] [redacted]',
  );
});

test('a forwarded value is masked whatever it looks like, unless plainEnv names it', () => {
  const forwarded = {
    SAMPLE_PHRASE: 'correcthorse',
    SAMPLE_UNLOCK: '483920174',
    SAMPLE_ID: 'abc12',
    SAMPLE_MODE: 'local',
    SAMPLE_DAY: '2026-12-22',
    SAMPLE_HOOK: 'http://127.0.0.1:4000/hook',
    SAMPLE_COUNT: '3',
    SAMPLE_VERBOSE: 'true',
  };
  const shown = (text, plainEnv = [], name = 'worker') =>
    outputSecrets([{ name, passEnv: Object.keys(forwarded), plainEnv, devServer: { env: forwarded } }], [], {
      known: true,
    }).apply(text);
  for (const [name, value] of Object.entries(forwarded)) {
    const isFlag = value === 'true';
    assert.equal(shown(`got ${value}.`), isFlag ? 'got true.' : 'got [redacted].', name);
    assert.equal(shown(`got ${value}.`, [name]), `got ${value}.`, name);
  }
  assert.equal(shown('worker 13, localhost, abc123'), 'worker 13, localhost, abc123', 'a short one only as a word');
  assert.equal(shown('correcthorse', [], 'correcthorse'), '[redacted]', 'also when it is the name of the service');
});

test('a declared word or number that could be a credential is masked where it stands alone', () => {
  const cases = [
    ['correcthorse', 'user correcthorse, correcthorses', 'user [redacted], correcthorses'],
    ['483920174', 'id 483920174, 1483920174', 'id [redacted], 1483920174'],
    ['483920', '483920 at 127.0.0.1:48392', '[redacted] at 127.0.0.1:48392'],
    ['hunter2', 'with hunter2', 'with [redacted]'],
    ['abc1234', 'abc1234 xabc1234', '[redacted] xabc1234'],
  ];
  for (const [value, text, expected] of cases) {
    assert.equal(maskOf({ ORDERS: value }).apply(text), expected);
    // Nothing that the configuration states openly.
    const named = { name: value, devServer: { env: { ORDERS: value } } };
    const started = { name: 'worker', devServer: { command: ['node', value], env: { ORDERS: value } } };
    for (const app of [named, started]) assert.equal(outputSecrets([app], []).apply(text), text);
    // But a name that sounds secret decides first.
    const secret = { name: value, devServer: { env: { ORDERS_KEY: value } } };
    assert.notEqual(outputSecrets([secret], []).apply(text), text);
  }
  const readable = ['65535', 'x64', 'north', '2026-12-22', 'Warning', 'Development', '10:31:01', 'localhost', 'FALSE'];
  for (const value of readable) assert.equal(maskOf({ ORDERS: value }).apply(`is ${value}.`), `is ${value}.`);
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
