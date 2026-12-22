// @test-kind contract: a preview operation of the setup page ends with its real outcome and never blocks the next one.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { previewOperation } from '../lense/setup/preview.mjs';
import { runMirageStep, stopSelectedPreview } from '../lense/setup/preview-step.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../mirage/testing/owned-fixture.mjs';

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

test('the setup page puts no limit of its own on a start that makes progress', () => {
  const { json, options } = step('start', { stdout: '{"ok":true,"url":"http://127.0.0.1:8787"}', stderr: progress });
  assert.equal(json.url, 'http://127.0.0.1:8787');
  assert.equal(options.timeout, undefined, 'mirage start ends a start that hangs, together with its runtime');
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
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-operation-'));
  ownedFixture(t).remove(() => fs.rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'mirage.project.yml');
  const written = Date.now() - 3_600_000;
  // The shared answer is remembered per PID and record time, so each case has a record of its own.
  const shown = async (index, startTimeOf, { platform = 'win32', pid = process.pid } = {}) => {
    const at = new Date(written + index).toISOString();
    await fs.mkdir(path.join(directory, '.paqvilo', 'setup'), { recursive: true });
    await fs.writeFile(
      path.join(directory, '.paqvilo', 'setup', 'preview-operation.json'),
      JSON.stringify({ action: 'start', site: null, state: 'running', step: 'start', pid, at }),
    );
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
    const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-operation-'));
    ownedFixture(t).remove(() => fs.rm(directory, { recursive: true, force: true }));
    await fs.mkdir(path.join(directory, '.paqvilo', 'setup'), { recursive: true });
    await fs.writeFile(
      path.join(directory, '.paqvilo', 'setup', 'preview-operation.json'),
      JSON.stringify({
        action: 'stop',
        site: null,
        state: 'running',
        step: 'stop',
        pid: 4,
        at: new Date().toISOString(),
      }),
    );
    assert.equal((await previewOperation(path.join(directory, 'mirage.project.yml'))).state, 'failed');
  },
);
