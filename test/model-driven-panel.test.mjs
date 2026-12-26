// @test-kind contract: the Lense model-driven panel's native comparison budgets, lease handling and Issues shape are Paqvilo's own designed behaviour, checked on owned loopback fixtures.
import { EventEmitter } from 'node:events';
import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { createModelDrivenOverlay } from '../lense/model-driven.mjs';
import {
  createModelDrivenPanelSources,
  modelDrivenPanelData,
  modelDrivenPanelInspection,
  modelDrivenPanelUi,
} from '../lense/model-driven-panel.mjs';
import {
  NATIVE_READ_GUARD_MS,
  modelDrivenComparisonAdmission,
  startModelDrivenInspector,
} from '../lense/model-driven-inspector.mjs';
import { GitBaseline } from '../lense/git.mjs';
import { createFixture } from './fixture.mjs';
import { ownedFixture } from '../mirage/testing/owned-fixture.mjs';

const origin = 'http://127.0.0.1:1';
// Native response budgets of lense/model-driven-panel.mjs (kept private there): one observed asset and one session.
const ASSET_BUDGET = 3 * 1024 * 1024;
const SESSION_BUDGET = 16 * 1024 * 1024;
const imported = (count = 1) => ({
  assets: new Map(
    Array.from({ length: count }, (_, index) => {
      const name = `x_${index}.js`;
      return [name, { name, mime: 'text/javascript', data: Buffer.from('raw local bytes') }];
    }),
  ),
  resources: Array.from({ length: count }, (_, index) => ({ name: `x_${index}.js` })),
  diagnostics: [],
});

test('canonical data keeps actual source revision and context inspection generation separate', () => {
  const state = {
    origin,
    token: 'invented',
    revision: 2,
    inspectionVersion: 9,
    resources: [],
    catalogue: { forms: [] },
    diagnostics: [],
  };
  const data = modelDrivenPanelData(state, { cfg: {} });
  assert.equal(data.transport, 'model-driven');
  assert.equal(data.inspection.version, 9);
  assert.equal(data.catalogVersion, 2);
  assert.equal(data.keyCodes.hide, 'KeyL');
  assert.equal(data.capabilities.actions, true);
  assert.deepEqual(
    modelDrivenPanelUi({
      tab: 'actions',
      open: true,
      token: 'discard',
      pos: { h: 'left', v: 'bottom', dx: -1, dy: 1e9 },
    }),
    { tab: 'actions', open: true, pos: { h: 'left', v: 'bottom', dx: 0, dy: 100000 } },
  );
});

test('native comparisons use exact canonical encoded routes, known size and owned main frame only', () => {
  const overlay = createModelDrivenOverlay({
    origin,
    imported: imported(),
    mappings: [{ path: '/%7b123%7d/webresources/x_0.js', resource: 'x_0.js' }],
  });
  const frame = {},
    page = { mainFrame: () => frame };
  const response = (headers = { 'content-length': '12' }, extra = {}) => ({
    status: () => 200,
    url: () => origin + '/%7B123%7D/webresources/x_0.js?version=ignored',
    headers: () => headers,
    request: () => ({ method: () => 'GET', frame: () => frame }),
    ...extra,
  });
  const admit = (value) => modelDrivenComparisonAdmission(value, { origin, page, overlay });
  assert.deepEqual(admit(response()), { name: 'x_0.js', length: 12 });
  for (const headers of [
    {},
    { 'content-length': '3145729' },
    { 'content-length': '12', 'content-encoding': 'gzip' },
    { 'content-length': '12', 'x-paqvilo-source': 'local-solution' },
    { 'content-length': '-1' },
  ])
    assert.equal(admit(response(headers)), null);
  assert.equal(admit(response(undefined, { request: () => ({ method: () => 'GET', frame: () => ({}) }) })), null);
  assert.equal(admit(response(undefined, { url: () => origin + '/api/data/v9.2/x_0.js' })), null);
  assert.equal(admit(response(undefined, { url: () => 'https://foreign.invalid/WebResources/x_0.js' })), null);
});

test('native response comparison is bounded by asset and session budgets, evicts equality and survives local revision changes honestly', async () => {
  const initial = imported(7),
    sources = await createModelDrivenPanelSources(initial);
  assert.equal(sources.diff('x_0.js', 'Online').ok, false);
  assert.equal(sources.observe('x_0.js', Buffer.from('raw local bytes')), true);
  assert.equal(sources.state.facts.get('x_0.js').differs, false);
  assert.equal(
    sources.state.facts.get('x_0.js').edited,
    undefined,
    'archive-only resources have no invented Git facts',
  );
  assert.equal(sources.observe('x_0.js', Buffer.alloc(ASSET_BUDGET + 1)), false);
  for (let i = 0; i < 7; i++) sources.observe(`x_${i}.js`, Buffer.alloc(ASSET_BUDGET, i));
  assert.ok(sources.observationSize().bytes <= SESSION_BUDGET);
  assert.equal(sources.observationSize().resources, Math.floor(SESSION_BUDGET / ASSET_BUDGET));
  const next = imported(1);
  await sources.update(next);
  assert.equal(sources.observationSize().resources, 0, 'removed resources release native response memory');
  assert.throws(() => sources.setScope('changed'), /readable Git HEAD/);
});

test('internal comparison markers are stripped on invalid, expired, wrong-resource and unmapped owned requests', async () => {
  const overlay = createModelDrivenOverlay({ origin, imported: imported(2) });
  overlay.setOnline(true);
  const lease = overlay.nativeRead('x_0.js');
  for (const [url, token] of [
    ['/api/data/v9.2/x_rows', 'invalid'],
    ['/WebResources/x_1.js', lease.token],
    ['/unmapped.js', lease.token],
    ['/WebResources/x_0.js', 'expired'],
  ]) {
    const headers = { 'x-paqvilo-native-comparison': token };
    let forwarded;
    await overlay.handle({
      request: () => ({ url: () => origin + url, method: () => 'GET', headers: () => headers }),
      removeRequestHeader(name) {
        delete headers[name];
      },
      async fallback() {
        forwarded = { ...headers };
      },
    });
    assert.equal(forwarded['x-paqvilo-native-comparison'], undefined);
  }
  lease.release();
});

test('a native comparison lease is honoured however long the browser takes to answer, and only once', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const overlay = createModelDrivenOverlay({ origin, imported: imported(1) });
  const lease = overlay.nativeRead('x_0.js');
  const calls = [];
  const answer = (token) => {
    const headers = { 'x-paqvilo-native-comparison': token };
    return overlay.handle({
      request: () => ({
        url: () => origin + '/WebResources/x_0.js',
        method: () => 'GET',
        headers: () => headers,
      }),
      removeRequestHeader(name) {
        delete headers[name];
      },
      async fallback() {
        calls.push('fallback');
      },
      async fulfill() {
        calls.push('fulfill');
      },
    });
  };
  try {
    t.mock.timers.tick(20000);
    await answer(lease.token);
    await answer(lease.token);
    assert.deepEqual(calls, ['fallback', 'fulfill'], 'the lease reaches the native file once and then expires by use');
  } finally {
    lease.release();
    t.mock.timers.reset();
  }
});

test('the native read guard is a positive integer millisecond option with a 30 second default', async () => {
  assert.equal(NATIVE_READ_GUARD_MS, 30_000);
  for (const nativeReadGuardMs of [0, -1, 1.5, '1000', 2_147_483_648]) {
    await assert.rejects(
      startModelDrivenInspector({ page: {}, overlay: {}, cfg: {}, imported: {}, nativeReadGuardMs }),
      /nativeReadGuardMs must be a positive integer/,
    );
  }
});

test('diagnostics and native warning/request failure types satisfy the shared Issues contract', () => {
  const state = {
    origin,
    token: 'invented',
    revision: 1,
    inspectionVersion: 1,
    resources: [{ name: 'x_pcf/bundle.js', unbound: true }],
    diagnostics: [
      { code: 'INVENTED', message: 'Requires an observed mapping.' },
      { code: 'SOLUTION_BPF_INVENTORY', inventory: true, message: 'Listed as inventory.' },
      {
        code: 'SOLUTION_INVENTORY_READ_FAILED',
        inventory: true,
        severity: 'error',
        message: 'Could not read x.msapp.',
      },
    ],
    problems: [
      { type: 'warning', text: 'Native console warning' },
      { type: 'requestfailed', text: 'net::ERR_FAILED' },
      { type: 'pageerror', text: 'Native exception' },
    ],
  };
  const data = modelDrivenPanelData(state, { cfg: {}, baselineState: { outsideRepository: true } });
  assert.deepEqual(
    data.notes.map((note) => note.reason),
    [
      'Requires an observed mapping.',
      'Could not read x.msapp.',
      'x_pcf/bundle.js: not loaded by the app yet. Open a page that uses it to override it.',
      'Your Solution sources are not in a Git checkout, so there is no Git baseline: Edited stays empty and "changed vs Git" overrides nothing. Keep the sources in a Git checkout to use them.',
    ],
    'Solution inventory notes are not issues, a failed inventory read is; codes stay out of the text',
  );
  assert.deepEqual(
    modelDrivenPanelInspection({ ...state, catalogue: { forms: [], commands: [] }, context: {} }).unresolved.map(
      (item) => item.message,
    ),
    ['Requires an observed mapping.', 'Could not read x.msapp.'],
  );
  assert.deepEqual(
    data.problems.map((problem) => problem.type),
    ['warning', 'failed', 'error'],
  );
});

test('overlapping real Git source updates retain only the latest catalogue and coalesce pending revisions', async (t) => {
  const fixture = createFixture();
  const owner = ownedFixture(t);
  owner.remove(() => fixture.cleanup());
  const firstFile = 'web-files/source-a.js';
  const latestFile = 'web-files/source-b.js';
  fixture.write(firstFile, 'window.sourceA = 1;');
  fixture.write(latestFile, 'window.sourceB = 1;');
  fixture.commit();
  const catalogue = (name, file, body) => ({
    assets: new Map([[name, { name, file: fixture.file(file), mime: 'text/javascript', data: Buffer.from(body) }]]),
    layers: [{ dir: fixture.dir, documents: [] }],
  });
  const first = catalogue('x_a.js', firstFile, 'window.sourceA = 1;');
  const sources = await createModelDrivenPanelSources(first);
  let enter, release;
  const entered = new Promise((resolve) => {
    enter = resolve;
  });
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const read = GitBaseline.prototype.changedFilesAsync;
  let reads = 0;
  t.mock.method(GitBaseline.prototype, 'changedFilesAsync', async function (...args) {
    reads++;
    if (reads === 1) {
      enter();
      await gate;
    }
    return read.apply(this, args);
  });
  const updates = [];
  owner.add(async () => {
    release();
    await Promise.all(updates);
  });
  updates.push(sources.update(first));
  await entered;
  for (let revision = 0; revision < 20; revision++) {
    const body = `window.sourceB = ${revision + 2};`;
    fixture.write(latestFile, body);
    updates.push(sources.update(catalogue('x_b.js', latestFile, body)));
  }
  // No event marks an update that did not start a second read; one macrotask lets any update queued behind the
  // gated read reach it. The final count below (exactly two reads) proves coalescing independently of this check.
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(reads, 1, 'a pending Git read cannot publish a concurrent obsolete catalogue');
  release();
  await Promise.all(updates);
  assert.equal(reads, 2, 'the running revision is followed by only the latest pending revision');
  assert.deepEqual([...sources.state.facts.keys()], ['x_b.js']);
  assert.doesNotThrow(() => sources.setScope('changed'));
  assert.deepEqual([...sources.changed()], ['x_b.js']);
  const diff = sources.diff('x_b.js', 'Online');
  assert.equal(diff.ok, true);
  assert.equal(diff.against, 'Git HEAD');
  assert.ok(diff.added > 0, 'the latest actual source edit is compared with its committed Git bytes');
});

test('a HEAD read Git does not answer leaves the Git state unknown and the next update reads it', async (t) => {
  const fixture = createFixture();
  ownedFixture(t).remove(() => fixture.cleanup());
  fixture.write('web-files/source-a.js', 'window.sourceA = 1;');
  fixture.commit();
  const original = childProcess.execFile;
  let silent = true;
  // Only the HEAD read (rev-parse HEAD --abbrev-ref HEAD) gets no answer while silent; the baseline reads run the real Git.
  const replaced = t.mock.method(childProcess, 'execFile', function (file, args, options, callback) {
    if (!silent || !args.includes('--abbrev-ref')) return original.call(this, file, args, options, callback);
    queueMicrotask(() => callback(Object.assign(new Error('killed'), { killed: true, signal: 'SIGTERM', code: null })));
    return new EventEmitter();
  });
  syncBuiltinESMExports();
  ownedFixture(t).add(() => {
    replaced.mock.restore();
    syncBuiltinESMExports();
  });
  const name = 'x_a.js';
  const catalogue = {
    assets: new Map([
      [name, { name, file: fixture.file('web-files/source-a.js'), mime: 'text/javascript', data: Buffer.from('a') }],
    ]),
    layers: [{ dir: fixture.dir, documents: [] }],
  };
  const sources = await createModelDrivenPanelSources(catalogue);
  assert.equal(sources.state.git, null);
  assert.equal(sources.state.facts.get(name).baseline.available, true, 'the answered baseline stays usable');
  silent = false;
  await sources.update(catalogue);
  assert.match(sources.state.git?.commit ?? '', /^[0-9a-f]{40,64}$/);
});

test('only exact owned resource locations become source links and browser positions become one-based', () => {
  const state = {
    origin,
    token: 'invented',
    revision: 1,
    inspectionVersion: 1,
    resources: [{ name: 'x_0.js', paths: ['/{2026}/webresources/x_0.js'] }],
    diagnostics: [],
    problems: [
      { type: 'error', text: 'Mapped', url: origin + '/%7b2026%7d/webresources/x_0.js?redacted', line: 0, col: 4 },
      { type: 'error', text: 'Native', url: origin + '/native.js?redacted', line: 0, col: 0 },
      { type: 'error', text: 'Foreign', url: 'https://foreign.invalid/{2026}/webresources/x_0.js', line: 0, col: 0 },
    ],
  };
  const data = modelDrivenPanelData(state, { cfg: {} });
  assert.equal(data.problems[0].rel, 'x_0.js');
  assert.equal(data.problems[0].line, 1);
  assert.equal(data.problems[0].col, 5);
  for (const item of data.problems.slice(1)) {
    assert.equal(item.rel, undefined);
    assert.ok(item.where);
    assert.equal(item.where.includes('?'), false);
  }
});

test('bound text MIME enables native Diff before Git or native bytes exist, including extensionless resources', () => {
  const data = modelDrivenPanelData(
    {
      origin,
      token: 'invented',
      revision: 1,
      resources: [
        {
          name: 'x_script',
          mime: 'application/javascript',
          currentRevisionApplied: 1,
          paths: ['/WebResources/x_script'],
        },
        { name: 'x_image.js', mime: 'image/png', currentRevisionApplied: 1, paths: ['/WebResources/x_image.js'] },
        { name: 'x_pcf/bundle.js', mime: 'text/javascript', currentRevisionApplied: 0, unbound: true },
      ],
      diagnostics: [],
    },
    { cfg: {} },
  );
  assert.equal(data.items[0].canDiff, true);
  assert.equal(data.items[0].group, 'js');
  assert.equal(data.items[1].canDiff, false);
  assert.equal(data.unobserved[0].canDiff, false);
  const source = imported();
  source.assets = new Map([
    ['x_script', { name: 'x_script', mime: 'application/javascript', data: Buffer.from('/* source */') }],
  ]);
  source.resources = [{ name: 'x_script' }];
  const overlay = createModelDrivenOverlay({ origin, imported: source });
  const lease = overlay.nativeRead('x_script');
  assert.equal(lease.path, '/WebResources/x_script');
  lease.release();
});

test('a source Git ignores is neither edited nor counted as a change: it has no Git baseline', async (t) => {
  const fixture = createFixture();
  ownedFixture(t).remove(() => fixture.cleanup());
  fixture.write('.gitignore', 'ignored/\n');
  fixture.commit();
  fixture.write('ignored/x_ignored.js', 'window.ignored = 1;');
  fixture.write('fresh/x_untracked.js', 'window.untracked = 1;');
  const asset = (name, file) => [
    name,
    { name, file: fixture.file(file), mime: 'text/javascript', data: Buffer.from('window.x = 1;') },
  ];
  const sources = await createModelDrivenPanelSources({
    assets: new Map([asset('x_ignored.js', 'ignored/x_ignored.js'), asset('x_untracked.js', 'fresh/x_untracked.js')]),
    layers: [{ dir: fixture.dir, documents: [] }],
  });
  const ignored = sources.state.facts.get('x_ignored.js'),
    untracked = sources.state.facts.get('x_untracked.js');
  assert.equal(ignored.edited, false, 'an ignored file is not a change');
  assert.equal(ignored.noBaseline, true);
  assert.equal(untracked.edited, true, 'an untracked file is a change, as portal Lense marks it');
  assert.equal(untracked.noBaseline, false);
  assert.deepEqual([...sources.changed()], ['x_untracked.js']);
  assert.throws(() => sources.setScope('changed'), /ignored by Git/);
  const data = modelDrivenPanelData(
    {
      origin,
      revision: 1,
      resources: [
        { name: 'x_ignored.js', mime: 'text/javascript', currentRevisionApplied: 0, paths: ['/x_ignored.js'] },
        { name: 'x_untracked.js', mime: 'text/javascript', currentRevisionApplied: 1, paths: ['/x_untracked.js'] },
      ],
      diagnostics: [],
    },
    { cfg: {}, facts: sources.state.facts },
  );
  assert.equal(data.unobserved[0].edited, false);
  assert.equal(data.unobserved[0].note, 'not loaded since your last change · Git ignores this file');
  assert.equal(data.items[0].edited, true);
  assert.equal(data.items[0].note, 'served from your file');
});
