// @test-kind contract: what a runtime runs is summarised without settings' values and printed for the answered, the silent and the unidentified runtime.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { runningSummary } from '../mirage/lib/running-summary.mjs';
import { runningLines } from '../lense/running-report.mjs';
import { whoami } from '../lense/commands/mirage.mjs';
import { workspace } from './helpers/mirage-in-process.mjs';

const instance = { id: 'instance-1', startedAt: '2026-01-01T00:00:00.000Z', uptimeSeconds: 3725 };
const step = (mode, extra = {}) => ({ kind: 'plugin-step', mode, ...extra });

test('the summary counts how the plug-in steps run and names the companion services without their commands', () => {
  const summary = runningSummary({
    instance,
    startupPreset: { profile: 'team-a', companionServices: 'ready' },
    persona: { key: 'manager', contactId: null, name: null },
    uploadedAssemblies: 'placeholder',
    operations: [
      step('clr'),
      step('placeholder'),
      step('placeholder'),
      step('clr', { enabled: false }),
      step('clr', { unsupported: 'no runtime' }),
      { kind: 'cloud-flow', mode: 'placeholder' },
    ],
    services: [{ name: 'worker', command: 'never-reported', env: { TOKEN: 'never-reported' } }],
  });
  assert.deepEqual(summary.plugins, {
    uploadedAssemblies: 'placeholder',
    steps: { clr: 1, placeholder: 2, disabled: 1, unsupported: 1 },
  });
  assert.deepEqual(summary.companions, { state: 'ready', services: ['worker'] });
  assert.doesNotMatch(JSON.stringify(summary), /never-reported/);
  assert.deepEqual(runningLines(summary), [
    `profile team-a · persona manager · plug-ins placeholder (steps: 1 clr, 1 disabled, 2 placeholder, 1 unsupported) · companions ready (worker) · up 1h 2m · paqvilo ${summary.version}`,
  ]);
});

// @test-kind security: the summary of a runtime is text from another process and is printed without control characters
test('a summary is printed without control characters, and nothing is printed for a runtime that says nothing', () => {
  assert.deepEqual(runningLines(null), []);
  const lines = runningLines({
    profile: 'a\u001b[31m',
    configuration: { changed: true, settings: ['x\nforged line'] },
  });
  assert.equal(lines.length, 2);
  assert.doesNotMatch(lines.join(''), /\p{Cc}/u);
});

test('whoami takes what a runtime runs only from the instance it identified', async (t) => {
  const printed = [];
  t.mock.method(console, 'log', (line) => printed.push(line));
  const identify = async (address) => ({
    state: 'mirage',
    origin: address,
    identity: { instance: { id: 'instance-1' }, runtime: { origins: {} } },
  });
  const answering = (id) => async () => ({ runtime: { instance: { id }, running: { profile: 'team-a' } } });
  const args = { url: 'http://127.0.0.1:1', json: true };
  await whoami(null, args, { identify, probe: answering('instance-1') });
  await whoami(null, args, { identify, probe: answering('another') });
  assert.deepEqual(
    printed.map((line) => JSON.parse(line).running),
    [{ profile: 'team-a' }, null],
  );
});

test('a runtime that does not answer is listed with what its discovery record said at start', async (t) => {
  const work = await workspace(t);
  const project = path.join(work.cwd, 'project.json');
  await fs.writeFile(project, JSON.stringify({ version: 2, runtime: { kind: 'model-driven' }, solutions: [] }));
  const started = await work.run(['mirage', 'start', '--project', project, '--port', '0', '--json']);
  assert.equal(started.status, 0, started.stdout + started.stderr);
  const { pid } = JSON.parse(started.stdout);
  const runtime = work.host.runtime(pid);
  const discovery = path.join(path.dirname(project), '.paqvilo', 'simulator', `session-${pid}.json`);
  const recorded = { startedAt: new Date(Date.now() - 60_000).toISOString(), profile: null, version: '1.2.3' };
  await fs.writeFile(discovery, JSON.stringify({ ...runtime.record, running: recorded }));
  const silent = runtime.hold('/_sim/api/status');
  try {
    const status = await work.run(['mirage', 'status', '--project', project]);
    assert.equal(status.status, 0, status.stdout + status.stderr);
    assert.match(status.stdout, /profile none · up 1m \d+s · paqvilo 1\.2\.3/);
    assert.doesNotMatch(status.stdout, /restart needed/);
  } finally {
    silent.release();
  }
});
