// @test-kind contract: a companion service writes a log file only when asked, inside the state directory, fresh at each start.
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { companionLogFile, companionLogs } from '../mirage/lib/companion-log.mjs';
import { outputSecrets } from '../mirage/lib/companion-stderr.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../mirage/testing/owned-fixture.mjs';
import { workspace } from './mirage-stop-workspace.mjs';

const TOKEN = 'invented-token-value';
const service = `
import http from 'node:http';
import fs from 'node:fs';
http.createServer((request, response) => {
  if (request.url === '/exit') return response.end('bye', () => process.kill(process.pid, 'SIGKILL'));
  if (request.url === '/fail') { console.log('request failed for', process.env.TOKEN); console.error('stack on stderr'); }
  response.end('ok');
}).listen(Number(process.env.PORT), '127.0.0.1', () => fs.writeFileSync('port.txt', process.env.PORT));
`;
const worker = {
  name: 'worker',
  command: [process.execPath, 'service.mjs'],
  port: 0,
  readinessPath: '/',
  env: { TOKEN },
};

async function folder(t) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-companion-log-'));
  ownedFixture(t).remove(() => fs.promises.rm(directory, { recursive: true, force: true, maxRetries: 5 }));
  return directory;
}

test('a request-time error reaches the log with declared values masked; start and status name the file', async (t) => {
  const { directory, defaults, start, run } = await workspace(t);
  await fs.promises.writeFile(path.join(directory, 'service.mjs'), service);
  const config = path.join(directory, 'catalogue.json');
  const profiles = {
    logged: { companionServices: [{ ...worker, logFile: true }] },
    silent: { companionServices: [worker] },
  };
  await fs.promises.writeFile(
    config,
    JSON.stringify({
      sourceRoot: defaults,
      sites: {
        portal: { source: 'portal', environments: { dev: 'https://test.invalid' }, mirage: { port: 0, profiles } },
      },
    }),
  );
  const target = ['--config', config, '--site', 'portal'];
  const stateDir = path.join(directory, '.paqvilo');
  const file = path.join(stateDir, 'mirage', 'companions', 'portal', 'worker.log');
  const failRequest = async () => {
    const port = Number(await fs.promises.readFile(path.join(directory, 'port.txt'), 'utf8'));
    await (await fetch(`http://127.0.0.1:${port}/fail`)).text();
  };

  await start([...target, '--profile', 'silent']);
  await failRequest();
  assert.equal((await run(['mirage', 'stop', ...target])).status, 0);
  const stored = (await fs.promises.readdir(stateDir, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => fs.readFileSync(path.join(entry.parentPath, entry.name), 'utf8'));
  assert.equal(fs.existsSync(file), false);
  assert.ok(stored.length > 0 && stored.every((text) => !text.includes('request failed for')), 'nothing is stored');

  for (let attempt = 0; attempt < 2; attempt++) {
    const session = await start([...target, '--profile', 'logged']);
    assert.deepEqual(session.runtime.startupPreset.companionLogs, { worker: file });
    await failRequest();
    const status = await run(['mirage', 'status', ...target]);
    assert.ok(status.stdout.includes(`log of worker: ${file}`), status.stdout);
    assert.equal((await run(['mirage', 'stop', ...target])).status, 0);
    // One set of lines after the second start as well: each start begins a new log.
    assert.deepEqual(fs.readFileSync(file, 'utf8').trim().split('\n').sort(), [
      'request failed for [redacted]',
      'stack on stderr',
    ]);
    if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  }
  const shown = await run(['mirage', 'start', ...target, '--profile', 'logged']);
  assert.ok(shown.stdout.includes(`log of worker: ${file}`), shown.stdout + shown.stderr);
  // A service that ends later: the diagnostic names it, how it ended and the log with its last output.
  const { url } = await start([...target, '--profile', 'logged']);
  const port = await fs.promises.readFile(path.join(directory, 'port.txt'), 'utf8');
  await (await fetch(`http://127.0.0.1:${port}/exit`)).text();
  const status = async () => (await (await fetch(url + '/_sim/api/status')).json()).startupPreset.companionServices;
  while ((await status()) !== 'stopped') await delay(50);
  const { diagnostics } = await (await fetch(url + '/_sim/api/diagnostics')).json();
  const ended = process.platform === 'win32' ? String.raw`\w+` : 'SIGKILL';
  const { message } = diagnostics.find(({ code }) => code === 'COMPANION_SERVICE_EXITED');
  assert.match(message, new RegExp(`stopped unexpectedly\\. Companion service worker exited \\(${ended}\\)\\. `));
  assert.ok(message.endsWith(` Its output is in ${file}.`), message);
  assert.equal((await run(['mirage', 'stop', ...target])).status, 0);
});

test('mirage dev names the log file before it opens the browser', async (t) => {
  const { directory, defaults, launchCli } = await workspace(t);
  await fs.promises.writeFile(path.join(directory, 'service.mjs'), service);
  const config = path.join(directory, 'catalogue.json');
  const sites = {
    portal: {
      source: 'portal',
      environments: { dev: 'https://test.invalid' },
      mirage: { port: 0, profiles: { logged: { companionServices: [{ ...worker, logFile: true }] } } },
    },
  };
  await fs.promises.writeFile(config, JSON.stringify({ sourceRoot: defaults, sites }));
  // No browser starts: the development session ends right after the runtime it announces is ready.
  const browser = path.join(directory, 'no-browser');
  const { result } = launchCli(
    ['mirage', 'dev', '--config', config, '--site', 'portal', '--profile', 'logged', '--headless'],
    { PLAYWRIGHT_BROWSERS_PATH: browser, PAQVILO_BROWSER: 'chromium' },
  );
  const { stdout, stderr } = await result;
  const file = path.join(directory, '.paqvilo', 'mirage', 'companions', 'portal', 'worker.log');
  assert.ok(stdout.includes(`log of worker: ${file}`), stdout + stderr);
});

function fakeChild() {
  return Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
}
async function finish(child) {
  const ended = [once(child.stdout, 'end'), once(child.stderr, 'end')];
  child.stdout.end();
  child.stderr.end();
  await Promise.all(ended);
  child.emit('close');
}
const app = (extra = {}) => ({
  name: 'worker',
  logFile: true,
  logPath: 'worker.log',
  devServer: { env: { TOKEN, PORT: '43210', MIRAGE_COMPANION_ORIGIN: 'http://127.0.0.1:43210', VERBOSE: 'true' } },
  ...extra,
});

// @test-kind security: a value split over chunks or cut by a line limit must not reach the file unmasked.
test('the log masks values across chunks, omits endless lines and keeps local addresses readable', async (t) => {
  const stateDir = await folder(t);
  const child = fakeChild();
  const target = app();
  const logs = companionLogs([target], [{ csrf: 'invented-csrf-value' }], stateDir);
  logs.capture(target, child);
  child.stdout.write('token=' + TOKEN.slice(0, 8));
  child.stdout.write(TOKEN.slice(8) + ' csrf invented-csrf-value\nlistening on http://127.0.0.1:43210 true\n');
  child.stderr.write('x'.repeat(70_000) + TOKEN.slice(0, 5));
  child.stderr.write(TOKEN.slice(5) + '\nafter the long line');
  await finish(child);
  const lines = fs.readFileSync(path.join(stateDir, 'worker.log'), 'utf8').trim().split('\n');
  assert.deepEqual(
    lines.filter((line) => !line.includes('[redacted]')).sort(),
    ['[a line without an end was omitted]', 'after the long line', 'listening on http://127.0.0.1:43210 true'].sort(),
  );
  assert.equal(lines.length, 4);
  assert.doesNotMatch(lines.join('\n'), /invented-|n-value/);
});

// @test-kind security: numbers and plain words stay readable; every value, line and key that can be a secret is masked, in the log and in the captured error output.
test('the log keeps its digits readable and masks every value that could be a secret', async (t) => {
  const stateDir = await folder(t);
  const child = fakeChild();
  const env = {
    RETRIES: '1',
    LEVEL: 'ok',
    CODE: 'x7q',
    PIN: '4711',
    PEM: 'first line\nsecond line',
    STORE: 'AccountName=contoso;AccountKey=abc=;',
    MIRAGE_CLIENT_SECRET: 'zz',
  };
  const target = app({ devServer: { env } });
  companionLogs([target], [{ csrf: 'q9' }], stateDir).capture(target, child);
  child.stdout.write('2026-12-22 10:31:01 ok listening, 1 worker\n');
  child.stdout.write('code x7q\npin 4711\nsecond line\nkey abc=\nclient zz\ntoken q9\n');
  await finish(child);
  assert.deepEqual(fs.readFileSync(path.join(stateDir, 'worker.log'), 'utf8').trim().split('\n'), [
    '2026-12-22 10:31:01 ok listening, 1 worker',
    'code [redacted]',
    'pin [redacted]',
    '[redacted]',
    'key [redacted]',
    'client [redacted]',
    'token [redacted]',
  ]);
  const mask = outputSecrets([target], [{ csrf: 'q9' }]);
  for (const secret of ['x7q', '4711', 'first line', 'second line', env.STORE, 'abc=', 'zz', 'q9'])
    assert.ok(mask.found(`value ${secret}`), secret);
  assert.equal(mask.found('2026-12-22 10:31:01 ok listening, 1 worker'), false);
});

test('a log that reaches its size limit starts again with a note', async (t) => {
  const stateDir = await folder(t);
  const target = app();
  const child = fakeChild();
  companionLogs([target], [], stateDir, { maxBytes: 200 }).capture(target, child);
  for (let index = 0; index < 20; index++) child.stdout.write(`line number ${index}\n`);
  await finish(child);
  const text = fs.readFileSync(path.join(stateDir, 'worker.log'), 'utf8');
  assert.ok(text.startsWith('[earlier output was removed at the size limit]\n'), text);
  assert.ok(text.endsWith('line number 19\n') && Buffer.byteLength(text) <= 200);
});

// @test-kind security: a configured path must not reach or replace a file outside the log files of the state directory.
test('logFile accepts true or a relative .log path and stays inside the state directory', async (t) => {
  assert.equal(companionLogFile(true, 'logFile'), true);
  assert.equal(companionLogFile(false, 'logFile'), undefined);
  assert.equal(companionLogFile(undefined, 'logFile'), undefined);
  assert.equal(companionLogFile('logs\\worker.log', 'logFile'), 'logs/worker.log');
  for (const value of [
    '../worker.log',
    'logs/../../worker.log',
    '/tmp/worker.log',
    'C:\\worker.log',
    'state.json',
    'mirage/sessions.json',
    '.log',
    'logs/',
    '',
    1,
    null,
    ['worker.log'],
  ])
    assert.throws(
      () => companionLogFile(value, 'worker.logFile'),
      /worker\.logFile must be true, or the relative path/,
    );
  const outside = await folder(t);
  const stateDir = await folder(t);
  fs.writeFileSync(path.join(outside, 'kept.log'), 'kept');
  fs.symlinkSync(outside, path.join(stateDir, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(
    () => companionLogs([app({ logPath: 'linked/kept.log' })], [], stateDir),
    /Companion service worker: logFile leaves the state directory/,
  );
  if (process.platform !== 'win32') {
    fs.symlinkSync(path.join(outside, 'kept.log'), path.join(stateDir, 'worker.log'));
    assert.throws(() => companionLogs([app()], [], stateDir), { code: 'ELOOP' });
  }
  assert.equal(fs.readFileSync(path.join(outside, 'kept.log'), 'utf8'), 'kept');
  assert.throws(
    () => companionLogs([app({ logPath: 'a.log' }), app({ name: 'other', logPath: 'A.log' })], [], stateDir),
    /Two companion services write the same logFile A\.log/,
  );
  assert.throws(() => companionLogs([app()], [], undefined), /logFile needs the stateDir option of createSimulator/);
});
