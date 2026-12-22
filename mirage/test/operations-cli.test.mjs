// @test-kind contract: mirage/docs/operations.md (From the command line): mirage operations lists effective modes with what chose them and changes modes on both runtime hosts.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { runOperationsCommand } from '../operations-command.mjs';
import { standaloneUploadedSteps, step, uploadedSteps } from './support/uploaded-steps.mjs';

const UPLOADED = [3, 4, 5, 6, 7, 8, 9].map(step);
const HOSTS = [
  ['power-pages', uploadedSteps],
  ['standalone', standaloneUploadedSteps],
];

async function operations(...args) {
  const text = { stdout: '', stderr: '' };
  const stream = (name) => ({ write: (chunk) => (text[name] += chunk) });
  const status = await runOperationsCommand(args, { stdout: stream('stdout'), stderr: stream('stderr') });
  return { status, ...text };
}
async function json(...args) {
  const result = await operations(...args, '--json');
  assert.equal(result.stderr, '');
  return { status: result.status, ...JSON.parse(result.stdout) };
}
const modesOf = ({ operations: items }) => Object.fromEntries(items.map(({ key, mode }) => [key, mode]));

async function record(dir, entry) {
  const folder = path.join(dir, '.paqvilo', 'simulator');
  await fs.mkdir(folder, { recursive: true });
  await fs.writeFile(path.join(folder, `session-${process.pid}.json`), JSON.stringify({ pid: process.pid, ...entry }));
}

for (const [host, start] of HOSTS) {
  test(`list --json shows the steps with their effective mode and what chose it: ${host}`, async (t) => {
    const { sim } = await start(t);
    const listed = await json('list', '--origin', sim.url, '--kind', 'plugin-step');
    assert.deepEqual(
      [listed.status, listed.schemaVersion, listed.ok, listed.command, listed.origin],
      [0, 1, true, 'list', new URL(sim.url).origin],
    );
    const byKey = new Map(listed.operations.map((item) => [item.key, item]));
    assert.ok(listed.operations.every(({ kind }) => kind === 'plugin-step'));
    const chosen = (key) => [byKey.get(key).mode, byKey.get(key).modeSource, byKey.get(key).uploadedAssembly];
    assert.deepEqual(chosen(step(3)), ['clr', 'default', true]);
    assert.deepEqual(chosen(step(11)), ['placeholder', 'default', false]);
    assert.equal(byKey.get(step(10)).configurable, false, 'the export disables this step');
    const text = await operations('list', '--origin', sim.url);
    assert.equal(text.status, 0, text.stderr);
    assert.match(text.stdout, /^KIND +MODE +CHOSEN BY +KEY +NAME$/m);
    assert.ok(text.stdout.includes(step(3)));
  });

  test(`set --uploaded-assemblies changes only uploaded-assembly steps: ${host}`, async (t) => {
    const { sim } = await start(t);
    const at = ['--origin', sim.url];
    const one = await json('set', step(11), '--mode', 'disabled', ...at);
    assert.deepEqual([one.status, one.applied], [0, [{ key: step(11), mode: 'disabled', modeSource: 'state' }]]);
    const before = modesOf(await json('list', ...at));

    const receipt = await json('set', '--uploaded-assemblies', 'placeholder', ...at);
    assert.equal(receipt.status, 0);
    assert.deepEqual(receipt.applied.map(({ key }) => key).sort(), UPLOADED);
    assert.deepEqual(
      receipt.skipped.map(({ key }) => key),
      [step(10)],
    );
    const after = modesOf(await json('list', ...at));
    const placeholders = Object.fromEntries(UPLOADED.map((key) => [key, 'placeholder']));
    assert.deepEqual(after, { ...before, ...placeholders });

    const reset = await json('set', '--uploaded-assemblies', 'default', ...at);
    assert.ok(reset.applied.every(({ mode, modeSource }) => mode === 'clr' && modeSource === 'default'));
    const single = await json(
      'set',
      step(11).toUpperCase().replace('PLUGIN-STEP', 'plugin-step'),
      '--mode',
      'default',
      ...at,
    );
    assert.deepEqual(single.applied, [{ key: step(11), mode: 'placeholder', modeSource: 'default' }]);
    assert.deepEqual(sim.store.state.simulator.operations, {});
  });
}

test('the operations setting is named as what chose a mode, and a choice in the state wins over it', async (t) => {
  const { sim } = await uploadedSteps(t, {
    simulator: { operations: { [step(3)]: { mode: 'placeholder' } }, uploadedAssemblies: 'placeholder' },
  });
  const source = async (key) =>
    (await json('list', '--origin', sim.url)).operations.find((item) => item.key === key).modeSource;
  assert.equal(await source(step(3)), 'site');
  assert.equal(await source(step(4)), 'uploadedAssemblies');
  const changed = await json('set', step(3), '--mode', 'clr', '--origin', sim.url);
  assert.deepEqual(changed.applied, [{ key: step(3), mode: 'clr', modeSource: 'state' }]);
});

test('a data pack and a startup profile are named as what chose a mode, and the profile wins', async (t) => {
  const placeholder = { mode: 'placeholder' };
  const pack = {
    id: 'contoso',
    name: 'Contoso',
    description: 'Invented operation defaults',
    matches: () => true,
    presets: () => ({}),
    operationDefaults: { [step(3)]: placeholder, [step(4)]: placeholder },
  };
  const { sim } = await uploadedSteps(t, {
    simulator: {
      packs: [pack],
      startupProfile: {
        name: 'work',
        datasets: [],
        companionServices: [],
        operations: { [step(3)]: { mode: 'disabled' } },
      },
    },
  });
  const at = ['--origin', sim.url];
  const listed = new Map((await json('list', ...at)).operations.map((item) => [item.key, item]));
  const chosen = (key) => [listed.get(key).mode, listed.get(key).modeSource];
  assert.deepEqual(chosen(step(3)), ['disabled', 'profile']);
  assert.deepEqual(chosen(step(4)), ['placeholder', 'pack']);
  const { stdout } = await operations('list', ...at);
  const line = (key) => stdout.split('\n').find((row) => row.includes(key));
  assert.match(line(step(3)), /^plugin-step +disabled +startup profile +/);
  assert.match(line(step(4)), /^plugin-step +placeholder +data pack +/);
});

test('unknown keys, kinds, modes and actions are refused with the closest name and change nothing', async (t) => {
  const { sim } = await uploadedSteps(t);
  const at = ['--origin', sim.url];
  for (const [args, suggestion] of [
    [['set', step(3).slice(0, -1), '--mode', 'placeholder'], null],
    [['set', step(3), '--mode', 'placeholdr'], 'placeholder'],
    [['set', '--uploaded-assemblies', 'defalt'], 'default'],
    [['list', '--kind', 'plugin-steps'], 'plugin-step'],
    [['lst'], 'list'],
  ]) {
    const refused = await json(...args, ...at);
    assert.deepEqual([refused.status, refused.ok, refused.error.code], [1, false, 'MIRAGE_FAILED'], args.join(' '));
    // Several keys are one edit from a shortened one, so only that a key is suggested is fixed.
    if (suggestion) assert.equal(refused.error.suggestion, suggestion);
    else assert.match(refused.error.suggestion, /^plugin-step:/);
  }
  const unavailable = await operations('set', step(11), '--mode', 'clr', ...at);
  assert.equal(unavailable.status, 1);
  assert.match(unavailable.stderr, /^No explicitly trusted CLR descriptor/);
  assert.deepEqual(sim.store.state.simulator.operations ?? {}, {});
});

test('incomplete and conflicting arguments are refused before a runtime is looked for', async () => {
  for (const [args, message] of [
    [[], /^Usage: paqvilo mirage operations /],
    [['set'], /needs KEY --mode MODE/],
    [['set', step(3)], /KEY and --mode MODE together/],
    [['set', '--mode', 'disabled'], /KEY and --mode MODE together/],
    [['set', step(3), step(4), '--mode', 'disabled'], /takes one operation key/],
    [['set', step(3), '--mode', 'disabled', '--kind', 'cloud-flow'], /not of the kind cloud-flow/],
    [['set', '--uploaded-assemblies', 'clr', '--kind', 'cloud-flow'], /changes plugin steps only/],
    [['list', step(3)], /takes options only/],
    [['list', '--mode', 'clr'], /supported only by operations set/],
    [['list', '--origin', 'http://127.0.0.1:1', '--site', 'contoso'], /--site selects a catalogue site/],
  ]) {
    const refused = await operations(...args);
    assert.equal(refused.status, 1, args.join(' '));
    assert.equal(refused.stdout, '');
    assert.match(refused.stderr, message);
  }
});

test('a catalogue site and a project find their running runtime', async (t) => {
  const { dir, portal, sim } = await uploadedSteps(t);
  const config = path.join(dir, 'paqvilo.config.yml');
  await fs.writeFile(
    config,
    JSON.stringify({ sites: { contoso: { source: 'portal', environments: { local: 'http://127.0.0.1:8787' } } } }),
  );
  const project = path.join(dir, 'contoso.project.yml');
  await fs.writeFile(project, '');
  await record(dir, { project, sourceDir: portal, url: sim.url });
  for (const selection of [
    ['--config', config, '--site', 'contoso'],
    ['--project', project],
  ]) {
    const listed = await json('list', ...selection);
    assert.equal(listed.status, 0, JSON.stringify(listed.error));
    assert.equal(listed.origin, new URL(sim.url).origin);
  }
});

test('a catalogue site without a portal finds its runtime by the site that runtime names', async (t) => {
  const { dir, sim } = await standaloneUploadedSteps(t, { setup: { site: 'backend' } });
  const config = path.join(dir, 'paqvilo.config.yml');
  const site = { mirage: { runtime: { kind: 'dataverse-api' } } };
  await fs.writeFile(config, JSON.stringify({ sites: { backend: site, other: site } }));
  await record(dir, { project: null, sourceDir: null, url: sim.url });
  assert.equal((await json('list', '--config', config, '--site', 'backend')).origin, new URL(sim.url).origin);
  const other = await json('list', '--config', config, '--site', 'other');
  assert.equal(other.status, 1);
  assert.match(other.error.message, /No running runtime discovered for the site other/);
});
