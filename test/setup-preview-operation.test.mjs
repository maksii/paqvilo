// @test-kind contract: Setup reports a preview operation as it is: a long start keeps running, can be ended, and later saves ask for a restart.
import { makeTemporaryDirectory, ownedFixture } from '../mirage/testing/owned-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { previewOperation, runPreviewOperation } from '../lense/setup/preview.mjs';
import { runStep } from '../lense/setup/quick.mjs';
import { startSetupServer } from '../lense/setup/server.mjs';
import { SetupStore } from '../lense/setup/store.mjs';
import { isAlive } from '../lense/process-identity.mjs';

// `paqvilo mirage dev|start` exports MIRAGE_SETUP_RUNTIME to its child; inherited here it would rename restart commands.
delete process.env.MIRAGE_SETUP_RUNTIME;

const CONFIG = 'paqvilo.config.yml';
const site = (more = '') => `    mirage:
      port: 0
      runtime: { kind: dataverse-api }
      simulation: { level: dry-run }
${more}`;
const PRE_START = '      preStart: [[node, build.mjs]]\n';

async function workspace(t, files) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-setup-operation-'));
  const owner = ownedFixture(t);
  owner.remove(() => fs.rm(directory, { recursive: true, force: true, maxRetries: 25, retryDelay: 100 }));
  const at = (name) => path.join(directory, name);
  for (const [name, text] of Object.entries(files)) await fs.writeFile(at(name), text);
  const store = new SetupStore({ directory, processEnv: {} });
  const configuration = {
    identity: (id) => store.runtimeIdentity(id),
    revision: async () => (await store.files()).revision,
  };
  return { directory, at, owner, store, configuration, file: at(CONFIG) };
}
/** Repeats a read until it answers; the test's own time limit ends a wait for something that never comes. */
async function until(read) {
  for (;;) {
    const value = await read();
    if (value) return value;
    await delay(50);
  }
}
const numberIn = (file) => fs.readFile(file, 'utf8').then(Number, () => 0);

test('a start that still builds is ended by a stop of its site, with the command it runs', async (t) => {
  const { directory, at, owner } = await workspace(t, {
    [CONFIG]: `defaultSite: api\nsites:\n  api:\n${site(PRE_START)}  other:\n${site()}`,
    'build.mjs':
      "import fs from 'node:fs';\nfs.writeFileSync('build.tmp', String(process.pid));\nfs.renameSync('build.tmp', 'build.txt');\nsetInterval(() => {}, 1000);\n",
  });
  const server = await startSetupServer({ directory, processEnv: {} });
  owner.add(() => server.close());
  const { csrf } = await (await fetch(new URL('api/status', server.url))).json();
  const operation = async () => (await (await fetch(new URL('api/preview', server.url))).json()).operation;
  const post = (body) =>
    fetch(new URL('api/preview', server.url), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: new URL(server.url).origin,
        'X-Paqvilo-Setup-CSRF': csrf,
      },
      body: JSON.stringify(body),
    });
  assert.equal((await post({ action: 'start', site: 'api' })).status, 202);
  const build = await until(() => numberIn(at('build.txt')));
  // The recorded runner ends with the test even when the stop below does not end it.
  owner.add(async () => {
    if (isAlive(build)) process.kill(build);
  });
  const running = await until(async () => {
    const value = await operation();
    return value.cancellable && value;
  });
  for (const key of ['identity', 'revision', 'process']) assert.equal(Object.hasOwn(running, key), false, key);
  assert.equal((await post({ action: 'stop', site: 'other' })).status, 409, 'another site waits');
  assert.equal((await post({ action: 'start', site: 'api' })).status, 409, 'a second start waits');
  assert.equal((await post({ action: 'stop', site: 'api' })).status, 202);
  const ended = await until(async () => {
    const value = await operation();
    return value.state !== 'running' && value;
  });
  assert.deepEqual([ended.action, ended.state], ['stop', 'done'], ended.message);
  assert.equal(isAlive(build), false, 'the preStart command has ended');
});

test('of two operations requested at once only one begins', async (t) => {
  const { file, configuration } = await workspace(t, { [CONFIG]: `sites:\n  api:\n${site()}` });
  const stop = () => runPreviewOperation({ kind: 'catalogue', file, site: 'api', action: 'stop', configuration });
  const [first, second] = await Promise.allSettled([stop(), stop()]);
  assert.equal(first.value?.state, 'running');
  assert.equal(second.reason?.status, 409);
  const ended = await until(async () => {
    const value = await previewOperation(file, configuration);
    return value.state !== 'running' && value;
  });
  assert.deepEqual([ended.state, ended.pid], ['done', first.value.pid], ended.message);
});

test('a start may take longer than the limit of a stop', async (t) => {
  const { at, file, configuration, owner } = await workspace(t, {
    [CONFIG]: `sites:\n  api:\n${site(PRE_START)}`,
    'build.mjs':
      "await new Promise((resolve) => setTimeout(resolve, 2500));\nprocess.stderr.write('Invented build error\\n');\nprocess.exit(3);\n",
    // Three minutes pass in half a second for the runner alone.
    'clock.mjs': `if (/preview-runner/.test(process.argv[1] ?? '')) {
  const real = globalThis.setTimeout;
  globalThis.setTimeout = (run, ms, ...rest) => real(run, ms === 180_000 ? 500 : ms, ...rest);
}
`,
  });
  const options = process.env.NODE_OPTIONS;
  process.env.NODE_OPTIONS = `${options ?? ''} --import=${pathToFileURL(at('clock.mjs'))}`.trim();
  owner.add(() => {
    if (options === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = options;
  });
  await runPreviewOperation({ kind: 'catalogue', file, site: 'api', action: 'start', configuration });
  const failed = await until(async () => {
    const value = await previewOperation(file, configuration);
    return value.state !== 'running' && value;
  });
  assert.equal(failed.state, 'failed');
  assert.match(failed.message, /preStart.*\b3\b/s, 'the command ended by itself');
  assert.doesNotMatch(failed.message, /did not finish|"type"/);
});

test('the reason of a failed command is its error, its limit or its last line, never a progress record', async () => {
  const { failureReason, runCommand } = await import('../lense/setup/preview-command.mjs');
  const progress = JSON.stringify({ type: 'startup', status: 'waiting', phase: 'preStart' });
  const result = (more) => ({ status: 1, signal: null, stdout: '', stderr: '', ...more });
  const reported = JSON.stringify({ ok: false, errors: [{ message: 'Port 8787 is in use.' }] });
  assert.equal(failureReason('start', result({ stdout: reported, stderr: progress })), 'Port 8787 is in use.');
  assert.equal(failureReason('start', result({ stderr: `Cannot read x.yml\n${progress}\n` })), 'Cannot read x.yml');
  assert.equal(
    failureReason('start', result({ stderr: progress })),
    'paqvilo mirage start failed in the phase "preStart".',
  );
  assert.equal(
    failureReason('stop', result({ status: null, signal: 'SIGTERM', limitMs: 180_000 })),
    'paqvilo mirage stop did not finish within 180 seconds.',
  );
  assert.match(failureReason('start', result({ status: null, signal: 'SIGKILL' })), /was ended \(SIGKILL\)/);
  const node = (code, options) => runCommand(['-e', code], { cwd: os.tmpdir(), ...options });
  const limited = await node('setInterval(() => {}, 1000)', { limitMs: 100 });
  assert.equal(limited.limitMs, 100);
  const loud = await node("process.stdout.write('x'.repeat(20 * 1024 * 1024) + 'end')");
  assert.equal(loud.status, 0, 'much output does not end the command');
  assert.ok(loud.stdout.endsWith('end'));
});

/** Records an operation that has ended, as the runner leaves it. */
async function recorded(work, more) {
  const record = {
    identity: await work.configuration.identity('api'),
    revision: await work.configuration.revision(),
    action: 'start',
    site: 'api',
    state: 'done',
    step: 'start',
    at: new Date(Date.now() + 60_000).toISOString(),
    ...more,
  };
  await fs.mkdir(work.at('.paqvilo/setup'), { recursive: true });
  await fs.writeFile(work.at('.paqvilo/setup/preview-operation.json'), JSON.stringify(record));
  return () => previewOperation(work.file, work.configuration);
}
const LINKED = {
  [CONFIG]: 'sites:\n  api:\n    mirage: { port: 0, runtime: { kind: dataverse-api }, project: ./api.yml }\n',
  'api.yml': 'version: 2\nruntime: { kind: dataverse-api }\n',
};

test('settings saved to any layer after a start ask for a restart, and other edits do not', async (t) => {
  const work = await workspace(t, LINKED);
  const read = await recorded(work);
  assert.equal((await read()).settingsChanged, false);
  await fs.appendFile(work.file, '# a note\n');
  assert.equal((await read()).settingsChanged, false, 'a comment changes nothing that runs');
  for (const [name, text] of [
    ['paqvilo.config.local.yml', 'sites: { api: { mirage: { personaContexts: { maxInstances: 2 } } } }\n'],
    ['api.yml', LINKED['api.yml'] + 'lcid: 1031\n'],
  ]) {
    const again = await recorded(work);
    await fs.writeFile(work.at(name), text);
    assert.equal((await again()).settingsChanged, true, name);
  }
});

test('a failed start is forgotten once any layer of the configuration changed', async (t) => {
  const work = await workspace(t, LINKED);
  const read = await recorded(work, { state: 'failed', message: 'Port 8787 is in use.' });
  assert.equal((await read()).message, 'Port 8787 is in use.');
  await fs.writeFile(work.at('paqvilo.config.local.yml'), 'sites: { api: { mirage: { port: 0 } } }\n');
  assert.equal(await read(), null);
});

test('an operation of another configuration in the same folder is waited for and otherwise left out', async (t) => {
  const work = await workspace(t, { ...LINKED, 'other.yml': LINKED[CONFIG] });
  const store = new SetupStore({ directory: work.directory, config: 'other.yml', processEnv: {} });
  const configuration = {
    identity: (id) => store.runtimeIdentity(id),
    revision: async () => (await store.files()).revision,
  };
  const other = () => previewOperation(work.at('other.yml'), configuration);
  const own = await recorded(work, { configuration: CONFIG });
  assert.equal((await own()).settingsChanged, false);
  assert.equal(await other(), null);
  await recorded(work, { configuration: CONFIG, state: 'failed', message: 'Port 8787 is in use.' });
  assert.equal(await other(), null);
  await recorded(work, { configuration: CONFIG, state: 'running', pid: process.pid, process: 'token:0' });
  assert.equal((await own()).cancellable, true);
  const waiting = await other();
  assert.deepEqual([waiting.state, waiting.cancellable], ['running', false]);
  await assert.rejects(
    runPreviewOperation({ kind: 'catalogue', file: work.at('other.yml'), site: 'api', action: 'stop', configuration }),
    { status: 409 },
  );
});

test('Quick setup offers to cancel the start of its own project only', () => {
  const target = { id: 'api', parts: {} };
  const step = (operation) =>
    runStep({
      state: {},
      esc: String,
      target,
      operation: { state: 'running', step: 'start', site: 'api', ...operation },
    });
  assert.match(step({ cancellable: true }), /data-preview="stop">Cancel start</);
  for (const operation of [{ cancellable: false }, { cancellable: true, site: 'other' }])
    assert.doesNotMatch(step(operation), /data-preview/);
});
