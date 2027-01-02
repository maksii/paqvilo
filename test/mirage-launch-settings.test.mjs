// @test-kind contract: the start-up time limit, the preStart commands and the heap limit come from the configuration.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import mirage from '../lense/commands/mirage.mjs';
import { catalogueOptions, loadConfig } from '../lense/config.mjs';
import { launchChoices, parseSetting, runtimeIdentity } from '../mirage/lib/config-keys.mjs';
import { nodeHeapOption } from '../mirage/lib/launch-settings.mjs';
import { serveHeap } from '../mirage/lib/serve-heap.mjs';
import { launchSettingsOf } from '../mirage/lib/shared-organization.mjs';
import { ownStartedRuntimes } from './helpers/mirage-runtimes.mjs';
import { workspace } from './mirage-stop-workspace.mjs';

// Reports the heap limit of the process that loads it, and fills the heap on request.
const heapPack = `
import fs from 'node:fs';
import v8 from 'node:v8';
fs.writeFileSync(new URL('./heap.txt', import.meta.url), String(v8.getHeapStatistics().heap_size_limit / 1048576));
if (process.env.FILL_HEAP) for (const kept = []; ; ) kept.push(Array.from({ length: 100000 }, (_, i) => ({ i })));
export default { id: 'heap', name: 'Heap', description: 'Reports the heap limit', matches: () => true, presets: () => ({}) };
`;
const note = (text) => [process.execPath, '-e', `require('fs').appendFileSync('notes.txt', '${text}')`];
const failing = [process.execPath, '-e', "console.error('generator failed'); process.exit(3)"];

async function site(t, mirageSettings, more = {}) {
  const owned = await workspace(t);
  const { directory, defaults } = owned;
  const config = path.join(directory, 'catalogue.json');
  await fs.writeFile(path.join(directory, 'heap.mjs'), heapPack);
  const portal = (settings) => ({
    source: 'portal',
    environments: { dev: 'https://test.invalid' },
    mirage: { port: 0, ...settings },
  });
  const sites = {
    portal: portal(mirageSettings),
    ...Object.fromEntries(Object.entries(more.sites ?? {}).map(([name, value]) => [name, portal(value)])),
  };
  await fs.writeFile(config, JSON.stringify({ sourceRoot: defaults, ...more, sites }));
  const text = (name) => fs.readFile(path.join(directory, name), 'utf8').catch(() => '');
  const target = ['--config', config, '--site', 'portal'];
  return {
    ...owned,
    config,
    target,
    stop: async () => assert.equal((await owned.run(['mirage', 'stop', ...target])).status, 0),
    notes: () => text('notes.txt'),
    heap: async () => Number(await text('heap.txt')),
  };
}
// The limit V8 reports is the old space limit and the young generation (at most 192 MB).
const assertHeap = (reported, limit) =>
  assert.ok(reported >= limit && reported <= limit + 192, `${reported} MB for a limit of ${limit} MB`);

test('startupTimeout applies without the flag, per profile, and the flag overrides it', async (t) => {
  const { config, directory } = await site(t, {
    startupTimeout: 1100,
    profiles: { slow: { startupTimeout: 1200 }, plain: {} },
  });
  await fs.writeFile(path.join(directory, 'silent.mjs'), 'setInterval(() => {}, 1000);');
  // A runtime that never reports progress: the start fails after the silence it allows and names it. On a loaded computer
  // the work before the launch can take that long already; that failure names the same limit.
  const { spawn } = await import('node:child_process');
  const host = {
    spawnRuntime: (file, args, options) => spawn(file, [path.join(directory, 'silent.mjs')], options),
  };
  const limitOf = async (options, startup) => {
    const args = { config, site: 'portal', startup, ...options };
    const cfg = await loadConfig(catalogueOptions(args));
    const error = await mirage(cfg, args, ['start'], host).then(
      () => assert.fail('the silent runtime became ready'),
      (reason) => reason,
    );
    const limit = /--startup-timeout (\d+) ms, or mirage\.startupTimeout/;
    assert.match(error.message, limit);
    return Number(limit.exec(error.message)[1]);
  };
  assert.equal(await limitOf({}), 1100);
  assert.equal(await limitOf({ profile: 'slow' }), 1200);
  assert.equal(await limitOf({ profile: 'plain' }), 1100);
  assert.equal(await limitOf({ profile: 'slow', 'startup-timeout': '1300' }), 1300);
  // Source discovery that uses up the limit, as on a loaded computer.
  const slowDiscovery = { elapsedMs: 1100, phase() {} };
  assert.equal(await limitOf({}, slowDiscovery), 1100);
});

test('preStart runs before start and dev, stops them on failure and is skipped on request', async (t) => {
  const { target, run, start, stop, notes } = await site(t, {
    preStart: [note('first '), note('second ')],
    profiles: { broken: { preStart: [failing] }, quiet: { preStart: [] } },
  });
  const started = await start(target);
  assert.equal(await notes(), 'first second ');
  assert.equal((await start(target)).pid, started.pid, 'the settings do not keep a runtime from being reused');
  assert.equal(await notes(), 'first second first second ');
  await start([...target, '--no-pre-start']);
  await stop();
  await start([...target, '--profile', 'quiet']);
  await stop();
  assert.equal(await notes(), 'first second first second ');
  for (const [action, ...options] of [['start', '--json'], ['dev']]) {
    const result = await run(['mirage', action, ...target, '--profile', 'broken', ...options]);
    assert.equal(result.status, 1);
    assert.match(result.stdout + result.stderr, /preStart command failed \(exit code 3\)/);
    assert.match(result.stdout + result.stderr, /generator failed/);
  }
  const status = JSON.parse((await run(['mirage', 'status', ...target, '--json'])).stdout);
  assert.deepEqual(status.sessions, [], 'the failed commands started no runtime');
});

test('preStart may create the sources of a project, and sites that share a command run it once', async (t) => {
  const { directory, defaults, config, run, start, notes } = await site(
    t,
    { preStart: [note('shared ')] },
    { sites: { second: { preStart: [note('shared ')] } } },
  );
  const all = await run(['mirage', 'start', '--config', config, '--portals', 'all', '--json']);
  ownStartedRuntimes(t, all.stdout);
  assert.equal(all.status, 0, all.stdout + all.stderr);
  assert.equal(JSON.parse(all.stdout).portals.length, 2);
  assert.equal(await notes(), 'shared ');

  const project = path.join(directory, 'project.json');
  const create = `require('fs').cpSync(${JSON.stringify(path.join(defaults, 'portal'))}, 'generated', { recursive: true })`;
  await fs.writeFile(
    project,
    JSON.stringify({
      version: 2,
      portals: [{ id: 'main', path: './generated' }],
      preStart: [[process.execPath, '-e', create]],
    }),
  );
  await start(['--project', project, '--port', '0']);
});

test('inspect says what a start would do with each preStart command, and the start reports what it did', async (t) => {
  const [node, flag, append] = note('tracked ');
  const step = {
    command: [node, flag, `${append}; require('fs').writeFileSync('out.txt', 'x')`],
    inputs: ['heap.mjs'],
    outputs: ['out.txt'],
  };
  const { target, run, notes } = await site(t, { preStart: [step, note('always ')] });
  const inspected = async () => {
    const { status, stdout, stderr } = await run(['mirage', 'inspect', ...target, '--json']);
    assert.equal(status, 0, stdout + stderr);
    return JSON.parse(stdout).preStart.map((entry) => entry.status);
  };
  assert.deepEqual(await inspected(), ['needed', 'always']);
  assert.equal(await notes(), '');
  const started = async () => {
    const { status, stdout, stderr } = await run(['mirage', 'start', ...target, '--json']);
    ownStartedRuntimes(t, stdout);
    assert.equal(status, 0, stdout + stderr);
    return JSON.parse(stdout).preStart.map((entry) => [entry.status, entry.reason]);
  };
  const always = ['ran', 'it declares no inputs and outputs'];
  assert.deepEqual(await started(), [['ran', 'its output out.txt is missing'], always]);
  assert.deepEqual(await inspected(), ['current', 'always']);
  assert.deepEqual(await started(), [['current', 'its inputs are unchanged and its outputs exist'], always]);
  assert.equal(await notes(), 'tracked always always ');
});

test('inspect and start read a { sourceRoot } input below the checkout that --repo selects', async (t) => {
  const step = { command: note('x'), inputs: [{ sourceRoot: 'code' }], outputs: ['notes.txt'] };
  const { target, run, directory } = await site(t, { preStart: [step] });
  const checkout = path.join(directory, 'developer-checkout');
  await fs.cp(path.join(directory, 'default checkout'), checkout, { recursive: true });
  const args = { config: target[1], site: target[3], repo: checkout };
  const [launched] = (await launchSettingsOf(await loadConfig(args), args)).preStart;
  assert.equal(launched.sourceRoot, checkout);
  const inspected = async () => {
    const { status, stdout, stderr } = await run(['mirage', 'inspect', ...target, '--repo', checkout, '--json']);
    assert.equal(status, 0, stdout + stderr);
    return JSON.parse(stdout).preStart[0];
  };
  assert.match((await inspected()).reason, /\{ sourceRoot: code \}, but no file is there/);
  await fs.mkdir(path.join(checkout, 'code'));
  await fs.writeFile(path.join(checkout, 'code', 'Plugin.cs'), 'one');
  assert.equal((await inspected()).status, 'needed');
});

test('nodeHeapMb and --node-heap set the heap limit of the runtime; without them NODE_OPTIONS applies', async (t) => {
  const { target, run, start, stop, heap, config } = await site(t, {
    dataPacks: ['./heap.mjs'],
    profiles: { large: { nodeHeapMb: 1500 }, full: { nodeHeapMb: 256 } },
  });
  const environment = { NODE_OPTIONS: '--max-old-space-size=1000' };
  const plain = await run(['mirage', 'start', ...target, '--json'], environment);
  ownStartedRuntimes(t, plain.stdout);
  assert.equal(plain.status, 0, plain.stdout + plain.stderr);
  assertHeap(await heap(), 1000);
  // Another limit needs another process: the running one is neither reused nor replaced.
  const other = await run(['mirage', 'start', ...target, '--node-heap', '2000', '--json']);
  assert.match(other.stdout, /with different settings/);
  await stop();
  const large = await run(['mirage', 'start', ...target, '--profile', 'large', '--json'], environment);
  ownStartedRuntimes(t, large.stdout);
  assertHeap(await heap(), 1500);
  assert.equal(large.status, 0, large.stdout + large.stderr);
  await stop();
  await start([...target, '--profile', 'large', '--node-heap', '2000']);
  assertHeap(await heap(), 2000);
  await stop();

  const full = await run(['mirage', 'start', ...target, '--profile', 'full', '--json'], { FILL_HEAP: '1' });
  assert.equal(full.status, 1);
  assert.match(full.stdout, /ran out of heap memory.*--node-heap <MB> or mirage\.nodeHeapMb.*NODE_OPTIONS/);
  // The message names the log and leaves out its native stack, which stays there.
  const { message } = JSON.parse(full.stdout).error;
  const [, log] = /See startup log: (.+)$/.exec(message);
  assert.doesNotMatch(message, /v8::|FATAL ERROR|\n/);
  assert.match(await fs.readFile(log, 'utf8'), /heap/i);

  assert.equal(await serveHeap(['serve', '--config', config, '--site', 'portal', '--profile', 'large']), 1500);
  assert.equal(await serveHeap(['serve', '--config', config, '--node-heap', '700']), 700);
  assert.equal(await serveHeap(['serve', '--config', config]), null);
  assert.equal(await serveHeap(['preflight', '--config', config, '--profile', 'large']), 1500);
  const refused = await run(['mirage', 'serve', ...target, '--node-heap', '10', '--json']);
  assert.equal(refused.status, 1);
  assert.match(refused.stdout, /--node-heap must be an integer from 256 to 1048576 MB/);
});

test('mirage serve starts its runtime with the configured heap limit', async (t) => {
  const { target, launchCli, heap } = await site(t, { dataPacks: ['./heap.mjs'], nodeHeapMb: 1200 });
  const { child, result } = launchCli(['mirage', 'serve', ...target, '--port', '0', '--no-watch']);
  const ready = new Promise((resolve) => {
    let output = '';
    child.stdout.on('data', (chunk) => /"url"/.test((output += chunk)) && resolve());
  });
  const ended = result.then((value) => assert.fail('serve ended early: ' + value.stdout + value.stderr));
  await Promise.race([ready, ended]);
  assertHeap(await heap(), 1200);
});

test('serve and preflight name the setting that raises a full heap, each with the options it has', async (t) => {
  const { target, run } = await site(t, { dataPacks: ['./heap.mjs'], nodeHeapMb: 256 });
  const serve = await run(['mirage', 'serve', ...target, '--port', '0', '--no-watch'], { FILL_HEAP: '1' });
  assert.notEqual(serve.status, 0);
  assert.match(serve.stderr, /the runtime aborted\..*--node-heap <MB> or mirage\.nodeHeapMb .*NODE_OPTIONS/);
  const preflight = await run(['mirage', 'preflight', ...target], { FILL_HEAP: '1' });
  assert.notEqual(preflight.status, 0);
  assert.match(preflight.stderr, /preflight aborted\..*mirage\.nodeHeapMb .*NODE_OPTIONS/);
  assert.doesNotMatch(preflight.stderr, /--node-heap/, 'preflight has no such option');
});

test('mirage preflight loads the sources with the heap limit of the profile and runs no preStart command', async (t) => {
  const { target, run, heap, notes } = await site(t, {
    dataPacks: ['./heap.mjs'],
    startupTimeout: 1000,
    preStart: [note('prepared ')],
    profiles: { base: { nodeHeapMb: 1500 }, large: { extends: 'base', preStart: [failing] } },
  });
  const { status, stdout, stderr } = await run(['mirage', 'preflight', ...target, '--profile', 'large', '--json']);
  assert.equal(status, 0, stdout + stderr);
  assert.equal(JSON.parse(stdout).kind, 'paqvilo.mirage.preflight');
  assertHeap(await heap(), 1500);
  assert.equal(await notes(), '');
});

test('a profile replaces the project and the site; a shared organization combines its sites', async (t) => {
  const catalogue = {
    startupTimeout: 2000,
    nodeHeapMb: 1000,
    preStart: ['site'],
    profiles: { mine: { startupTimeout: 5000, preStart: [] } },
  };
  assert.deepEqual(launchChoices({ profile: 'mine' }, { catalogue, project: { nodeHeapMb: 3000, preStart: ['p'] } }), {
    startupTimeout: 5000,
    nodeHeapMb: 3000,
    preStart: [],
  });
  assert.deepEqual(launchChoices({ profile: 'a browser profile' }, { catalogue }).preStart, ['site']);
  assert.deepEqual(launchChoices(), { startupTimeout: null, nodeHeapMb: null, preStart: [] });

  const { config, directory } = await site(
    t,
    { nodeHeapMb: 1000, preStart: [note('a')] },
    {
      sites: { second: { nodeHeapMb: 2000, startupTimeout: 3000, preStart: [note('a'), note('b')] } },
      organizations: { shared: { portals: ['portal', 'second'] } },
    },
  );
  const args = { config, site: 'portal' };
  assert.deepEqual(await launchSettingsOf(await loadConfig(args), args), {
    startupTimeout: 3000,
    nodeHeapMb: 2000,
    preStart: ['a', 'b'].map((text) => ({ command: note(text), cwd: directory })),
  });
  const profile = { name: 'mine', companionServices: [] };
  assert.deepEqual(
    runtimeIdentity({ startupProfile: { ...profile, startupTimeout: 5000, preStart: [], nodeHeapMb: 900 } }),
    runtimeIdentity({ startupProfile: profile }),
  );
});

test('values outside the accepted range are refused by name', () => {
  for (const [key, values] of [
    ['startupTimeout', [999, 600_001, '2000', 1500.5]],
    ['nodeHeapMb', [255, 1_048_577, '4096']],
  ])
    for (const value of values)
      assert.throws(() => parseSetting(key, value, { label: 'mirage.' + key }), new RegExp(`mirage\\.${key} must be`));
  for (const value of ['', '1e3', '-1', '100']) assert.throws(() => nodeHeapOption(value), /--node-heap must be/);
  assert.equal(nodeHeapOption('4096'), 4096);
});
