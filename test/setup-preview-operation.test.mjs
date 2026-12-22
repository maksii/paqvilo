// @test-kind contract: a preview operation of the setup page ends with its real outcome and never blocks the next one.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { isAlive } from '../lense/process-identity.mjs';
import { cancelPreviewStart, previewOperation, runPreviewOperation } from '../lense/setup/preview.mjs';
import { runMirageStep, stopSelectedPreview } from '../lense/setup/preview-step.mjs';
import { makeTemporaryDirectory, ownedFixture, removeFixtureDirectory } from '../mirage/testing/owned-fixture.mjs';

/** Runs one step against a command that ends with `result`, and returns the options it was started with. */
function step(name, result) {
  let options;
  const run = (...call) => {
    options = call[2];
    return { status: 0, stdout: '', stderr: '', ...result };
  };
  return { json: runMirageStep(name, ['--config', 'paqvilo.config.yml'], { cwd: '.', run }), options };
}
const progress = JSON.stringify({ type: 'startup', status: 'waiting', phase: 'solution import' });

/** A folder for one project file and a function that writes its operation record. */
async function operationFolder(t) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-operation-'));
  ownedFixture(t).remove(() => removeFixtureDirectory(directory));
  await fs.mkdir(path.join(directory, '.paqvilo', 'setup'), { recursive: true });
  const record = (value) =>
    fs.writeFile(path.join(directory, '.paqvilo', 'setup', 'preview-operation.json'), JSON.stringify(value));
  return { directory, file: path.join(directory, 'mirage.project.yml'), record };
}

test('the setup page puts no limit of its own on a start', () => {
  const { json, options } = step('start', { stdout: '{"ok":true,"url":"http://127.0.0.1:8787"}', stderr: progress });
  assert.equal(json.url, 'http://127.0.0.1:8787');
  assert.equal(options.timeout, undefined, 'a preStart command may take any time; the user can cancel the start');
});

test('a failed start gives its reason, never a progress record', () => {
  const failed = (stderr) => step('start', { status: 1, stderr });
  assert.throws(() => failed(`The port is taken.\n${progress}\n`), { message: 'The port is taken.' });
  assert.throws(() => failed(`${progress}\n`), { message: 'paqvilo mirage start failed.' });
  assert.throws(() => step('start', { status: 1, stdout: '{"errors":[{"message":"No source."}]}', stderr: progress }), {
    message: 'No source.',
  });
});

test('a stop that takes too long ends the wait with a readable reason, not the preview', async () => {
  const error = Object.assign(new Error('spawnSync node ETIMEDOUT'), { code: 'ETIMEDOUT' });
  assert.throws(() => step('stop', { status: null, stderr: progress, error }), /has not stopped yet/);

  const file = path.resolve('paqvilo.config.yml');
  const identity = { env: 'test', scope: { configFile: file, siteName: 'sample' } };
  const stops = [];
  const lifecycle = {
    miragePaths: () => ({}),
    ownedSessions: async () => [{ pid: 4321, url: 'http://127.0.0.1:8787', identity }],
    stopOwnedSessions(options) {
      stops.push(options);
      return new Promise(() => {});
    },
  };
  const selected = { pid: 4321, env: 'test', port: '8787' };
  await assert.rejects(
    stopSelectedPreview(selected, { file, site: 'sample', limit: Promise.resolve(), lifecycle }),
    /has not stopped yet/,
  );
  assert.deepEqual(stops, [{ paths: {}, pids: [4321] }], 'an aborted stop would end the preview while it saves');
});

test('an operation whose runner died is failed, also when Windows gave its PID to another program', async (t) => {
  const { file, record } = await operationFolder(t);
  const written = Date.now() - 3_600_000;
  // The shared answer is remembered per PID and record time, so each case has a record of its own.
  const shown = async (index, startTimeOf, { platform = 'win32', pid = process.pid } = {}) => {
    const at = new Date(written + index).toISOString();
    await record({ action: 'start', site: null, state: 'running', step: 'start', pid, at });
    return (await previewOperation(file, { platform, startTimeOf })).state;
  };
  assert.equal(await shown(1, async () => written - 5_000), 'running', 'the runner itself');
  assert.equal(await shown(2, async () => null), 'running', 'an unreadable start time proves nothing');
  assert.equal(await shown(3, async () => written + 60_000), 'failed', 'a later program has the PID');
  assert.equal(await shown(4, async () => written + 60_000, { platform: 'linux' }), 'running');
});

test(
  'a system process with the PID of an ended runner is not the runner',
  { skip: process.platform !== 'win32' && 'only Windows refuses a signal to PID 4, its System process' },
  async (t) => {
    const { file, record } = await operationFolder(t);
    await record({ action: 'stop', site: null, state: 'running', step: 'stop', pid: 4, at: new Date().toISOString() });
    assert.equal((await previewOperation(file)).state, 'failed');
  },
);

test('a page that polls asks Windows once whether an ended runner lost its PID', async (t) => {
  const { file, record } = await operationFolder(t);
  const written = Date.now() - 7_200_000;
  await record({
    action: 'start',
    site: null,
    state: 'running',
    step: 'start',
    pid: process.pid,
    at: new Date(written).toISOString(),
  });
  let asked = 0;
  const startTimeOf = async () => {
    asked += 1;
    return written + 60_000;
  };
  for (let poll = 0; poll < 3; poll += 1)
    assert.equal((await previewOperation(file, { platform: 'win32', startTimeOf })).state, 'failed');
  assert.equal(asked, 1);
});

test('a start whose preStart command never ends can be cancelled, and the next operation may run', async (t) => {
  const { directory, file } = await operationFolder(t);
  // Ends when its note is removed, so a failed cancel leaves no process behind.
  ownedFixture(t).add(() => fs.rm(path.join(directory, 'endless.txt'), { force: true }));
  await fs.writeFile(
    path.join(directory, 'endless.mjs'),
    `import fs from 'node:fs';
     fs.writeFileSync('endless.txt', process.pid + '.');
     setInterval(() => fs.existsSync('endless.txt') || process.exit(1), 100);`,
  );
  await fs.writeFile(
    file,
    JSON.stringify({
      version: 2,
      portals: [{ path: 'portal' }],
      solutions: [],
      preStart: [[process.execPath, 'endless.mjs']],
    }),
  );
  const started = await runPreviewOperation({ kind: 'project', file, action: 'start' });
  const note = () => fs.readFile(path.join(directory, 'endless.txt'), 'utf8').catch(() => '');
  const pause = () => delay(20, undefined, { signal: t.signal });
  while (!(await note()).endsWith('.')) {
    // A record that is being written reads as none.
    const operation = await previewOperation(file);
    if (operation) assert.equal(operation.state, 'running', operation.message);
    await pause();
  }
  const endless = Number.parseInt(await note(), 10);
  await assert.rejects(runPreviewOperation({ kind: 'project', file, action: 'start' }), { status: 409 });
  const { action, state } = await cancelPreviewStart(file);
  assert.deepEqual({ action, state }, { action: 'stop', state: 'done' });
  while ([started.pid, endless].some(isAlive)) await pause();
  assert.equal((await previewOperation(file)).state, 'done');
  await assert.rejects(cancelPreviewStart(file), { status: 409, message: 'The preview is no longer starting.' });
});

test('a cancel ends only the recorded runner, and never a stop', async (t) => {
  const { file, record } = await operationFolder(t);
  const running = {
    action: 'restart',
    site: 'sample',
    state: 'running',
    pid: process.pid,
    at: new Date().toISOString(),
  };
  await record({ ...running, step: 'stop' });
  await assert.rejects(cancelPreviewStart(file), { status: 409 });
  assert.equal((await previewOperation(file)).state, 'running', 'the stop goes on');
  await record({ ...running, step: 'start', identity: null });
  await assert.rejects(cancelPreviewStart(file), /could not be stopped. End process \d+ yourself/, 'no identity');
  // This process has the PID of the record, but not its identity: the runner has ended.
  const identity = process.platform === 'win32' ? `token:${'0'.repeat(32)}` : 'another start';
  await record({ ...running, step: 'start', identity });
  const { action, site, state } = await cancelPreviewStart(file);
  assert.deepEqual({ action, site, state }, { action: 'stop', site: 'sample', state: 'done' });
});
