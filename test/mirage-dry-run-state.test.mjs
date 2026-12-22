// @test-kind contract: a runtime that keeps its state in memory reports no state file, and stays selectable.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { stateReport } from '../lense/cli-contract.mjs';
import { workspace } from './mirage-stop-workspace.mjs';

const PROJECT = {
  version: 2,
  runtime: { kind: 'dataverse-api' },
  solutions: [],
  simulation: { level: 'dry-run' },
  dataverse: { enabled: true, port: 0 },
};

test('a report names the state file only when the runtime writes it', () => {
  assert.deepEqual(stateReport('/x/state.json', 'dry-run'), { stateFile: null, stateKey: '/x/state.json' });
  for (const level of ['simulation', 'deep', undefined, null])
    assert.deepEqual(stateReport('/x/state.json', level), { stateFile: '/x/state.json' });
  assert.deepEqual(stateReport(undefined, null), { stateFile: null });
});

test('start, status and stop of a dry run report no state file, write none and still select it', async (t) => {
  const { directory, run, start } = await workspace(t);
  const project = path.join(directory, 'dry.yml');
  fs.writeFileSync(project, JSON.stringify(PROJECT));
  const state = path.join(directory, 'dry', 's.json');
  const select = ['--project', project];
  const json = async (action, ...args) => {
    const result = await run(['mirage', action, ...select, ...args, '--json']);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return JSON.parse(result.stdout);
  };

  const started = await start([...select, '--state', state, '--port', '0']);
  assert.equal(started.stateFile, null);
  assert.equal(started.stateKey, state);
  assert.equal(started.launch.stateFile, null);
  assert.equal(started.launch.stateKey, state);

  const [session] = (await json('status')).sessions;
  assert.equal(session.pid, started.pid);
  assert.equal(session.stateFile, null);
  assert.equal(session.stateKey, state);

  for (const action of ['start', 'status']) {
    const text = await run([
      'mirage',
      action,
      ...select,
      ...(action === 'start' ? ['--state', state, '--port', '0'] : []),
    ]);
    assert.equal(text.status, 0, text.stderr);
    assert.match(text.stdout, /not persisted \(dry-run keeps state in memory\)/, action);
  }
  assert.equal(fs.existsSync(path.dirname(state)), false, 'no state folder was created');

  const { stopped } = await json('stop');
  assert.deepEqual(
    stopped.map(({ pid, stateFile, stateKey }) => ({ pid, stateFile, stateKey })),
    [{ pid: started.pid, stateFile: null, stateKey: state }],
  );
  assert.equal(fs.existsSync(path.dirname(state)), false);
});

test('a dry run is stopped by the --state it was started with, and a persistent one reports its file', async (t) => {
  const { directory, defaults, run, start } = await workspace(t);
  const source = ['--source', path.join(defaults, 'portal')];
  const dryState = path.join(directory, 'dry', 's.json');
  const dry = await start([...source, '--simulation', 'dry-run', '--state', dryState, '--port', '0']);
  assert.deepEqual([dry.stateFile, dry.stateKey], [null, dryState]);
  const keptState = path.join(directory, 'kept', 's.json');
  const kept = await start([...source, '--state', keptState, '--port', '0']);
  assert.equal(kept.stateFile, keptState);
  assert.equal('stateKey' in kept, false);

  const stop = await run(['mirage', 'stop', ...source, '--state', dryState, '--json']);
  assert.equal(stop.status, 0, stop.stdout + stop.stderr);
  assert.deepEqual(
    JSON.parse(stop.stdout).stopped.map((item) => item.pid),
    [dry.pid],
  );
  assert.equal(fs.existsSync(path.dirname(dryState)), false);
});

test('the readiness report of a foreground dry run names no state file', async (t) => {
  const { directory, defaults, launchCli } = await workspace(t);
  const state = path.join(directory, 'dry', 's.json');
  const { child, result } = launchCli(
    ['mirage', 'serve', '--source', path.join(defaults, 'portal'), '--simulation', 'dry-run'].concat([
      '--state',
      state,
      '--state-dir',
      path.join(directory, 'serve-state'),
      '--port',
      '0',
      '--json',
    ]),
  );
  const report = await new Promise((resolve, reject) => {
    let text = '';
    child.stdout.on('data', (chunk) => {
      text += chunk;
      try {
        resolve(JSON.parse(text));
      } catch {
        // The report is not complete yet.
      }
    });
    result.then(({ stdout, stderr }) => reject(new Error(stdout + stderr)), reject);
  });
  assert.deepEqual([report.stateFile, report.stateKey], [null, state]);
  assert.equal(fs.existsSync(path.dirname(state)), false);
  child.kill('SIGTERM');
  await result;
});
