// @test-kind tooling: what the parity suite may call a pass, over invented loopback pages; nothing here is live evidence
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { reclassifyReport, runParitySuite, validatePlan } from '../parity-suite.mjs';
import { makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

const text = (value) => ({ t: value });
const element = (tag, children = [], className = '') => ({ g: tag, a: { class: className }, v: 1, c: children });
const root = (selector, ...nodes) => ({ selector, count: nodes.length, nodes });
const paragraphs = (count) => Array.from({ length: count }, (_, i) => element('p', [text(`Row ${i}`)], `r${i}`));
const DATA_RULE = { kind: 'missing', path: 'main>p', class: 'data-difference', note: 'Rows follow the data.' };

/** Runs one page scenario; `live` and `local` are the snapshot roots, or an observation that replaces parts of it. */
async function compare(t, { live, local, scenario = {}, classifications = [], http: read }) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'parity-verdicts-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const server = http.createServer((_req, res) => res.end(JSON.stringify({ data: {}, config: {}, status: {} })));
  await once(server.listen(0, '127.0.0.1'), 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await once(server.close(), 'close');
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const page = (side) => async (target) => ({
    status: 200,
    finalPath: target,
    settled: true,
    blockedWrites: [],
    network: side.network ?? [],
    facts: side.facts,
    snapshot:
      side.snapshot === null
        ? undefined
        : { title: 'Orders', nodeCount: 10, signInSignals: {}, roots: side.roots ?? side, ...side.snapshot },
  });
  const plan = {
    version: 1,
    scenarios: [{ id: 'orders', kind: 'page-dom', path: '/orders/', ...scenario }],
    classifications,
  };
  const report = await runParitySuite({
    plan,
    localUrl: origin,
    origin,
    delayMs: 0,
    outDir: directory,
    identity: { use: async () => {}, describe: () => null },
    sides: {
      live: { origin, page: page(live ?? []) },
      anonymous: { origin, http: read },
      local: { origin, page: page(local ?? []), http: read },
    },
  });
  return {
    plan,
    report,
    result: report.scenarios[0],
    summary: await fs.readFile(path.join(directory, 'summary.md'), 'utf8'),
  };
}

test('a delta after the stored ones still decides the verdict, and it is the one that is stored', async (t) => {
  const button = element('footer', [element('button', [text('Approve')])]);
  for (const kind of ['page-dom', 'page-text']) {
    const { result, report, summary, plan } = await compare(t, {
      scenario: { kind, maxDeltas: 5 },
      live: [root('main', element('main', [...paragraphs(20), button]))],
      local: [root('main', element('main', [element('footer')]))],
      classifications: [
        { ...DATA_RULE, kind: '/^(?:missing|text-missing)$/', path: kind === 'page-dom' ? 'main>p' : 'line 1' },
        { kind: 'text-missing', path: 'line 2', class: 'runtime-gap', owner: 'Forms', note: 'The button is missing.' },
        { kind: 'text-missing', class: 'data-difference', note: 'Rows follow the data.' },
      ],
    });
    assert.equal(result.verdict, 'delta', kind);
    assert.equal(result.deltas.length, 5);
    assert.equal(result.truncatedDeltas, 16);
    assert.equal(
      Object.values(result.deltaCounts).reduce((sum, count) => sum + count),
      21,
    );
    assert.ok(result.deltas.some(({ classification }) => !['data-difference'].includes(classification.class)));
    assert.equal(report.deltaClasses['data-difference'], result.deltaCounts['data-difference']);
    assert.match(summary, /\*\*orders\*\* 16 more deltas are counted here but not stored/);
    // The same rules reach the same verdict and counts on the saved report.
    const counts = { ...result.deltaCounts };
    const again = reclassifyReport(structuredClone(report), plan).scenarios[0];
    assert.equal(again.verdict, 'delta');
    assert.deepEqual(again.deltaCounts, counts);
  }
});

test('network differences over the stored ones are classified and counted', async (t) => {
  const network = Array.from({ length: 80 }, (_, i) => ({ method: 'GET', url: `/_api/x_rows${i}`, status: 200 }));
  const same = [root('body', element('body'))];
  const { result } = await compare(t, {
    live: { roots: same, network },
    local: { roots: same },
    classifications: [
      { kind: 'network-missing', path: 'x_rows79', class: 'runtime-gap', owner: 'Web API', note: 'Missing read.' },
      { kind: 'network-missing', class: 'data-difference', note: 'Reads follow the data.' },
    ],
  });
  assert.equal(result.verdict, 'delta');
  assert.deepEqual(result.owners, ['Web API']);
  assert.deepEqual(result.deltaCounts, { 'data-difference': 79, 'runtime-gap': 1 });
  assert.equal(result.deltas.length, 60);
  assert.ok(result.deltas.some((delta) => delta.path.endsWith('x_rows79')));
});

test('a report with deltas it does not store passes on reclassification only under the rules that counted them', async (t) => {
  const run = () =>
    compare(t, {
      scenario: { maxDeltas: 5 },
      live: [root('main', element('main', paragraphs(20)))],
      local: [root('main', element('main'))],
      classifications: [DATA_RULE],
    });
  const { report, plan, result } = await run();
  assert.equal(result.verdict, 'pass-with-expected-deltas');
  assert.deepEqual(result.deltaCounts, { 'data-difference': 20 });
  assert.equal(reclassifyReport(structuredClone(report), plan).scenarios[0].verdict, 'pass-with-expected-deltas');
  const otherRules = { ...plan, classifications: [{ ...DATA_RULE, note: 'Other rules.' }] };
  const other = reclassifyReport(structuredClone(report), otherRules).scenarios[0];
  assert.equal(other.verdict, 'blocked');
  assert.match(other.reason, /15 deltas are not stored in this report/);
  // A plan that differs elsewhere, such as in the packs it selects, has the same rules for this scenario.
  const wider = { ...plan, defaults: { settleMs: 1 } };
  assert.equal(reclassifyReport(structuredClone(report), wider).scenarios[0].verdict, 'pass-with-expected-deltas');
  // A report of an earlier version counted only what it stored.
  const old = structuredClone(report);
  delete old.scenarios[0].truncatedCounts;
  assert.equal(reclassifyReport(old, plan).scenarios[0].verdict, 'blocked');
  assert.equal(reclassifyReport(old, { ...plan, classifications: [] }).scenarios[0].verdict, 'delta');
});

test('a page cut at the snapshot limit does not pass', async (t) => {
  const roots = [root('body', element('body', [text('Same')]))];
  for (const [side, other] of [
    ['live', 'local'],
    ['local', 'live'],
  ]) {
    const { result, report, plan, summary } = await compare(t, {
      [side]: { roots, snapshot: { truncated: true } },
      [other]: { roots },
    });
    assert.equal(result.verdict, 'blocked');
    assert.match(result.reason, new RegExp(`The ${side} page has more elements than one snapshot holds`));
    assert.match(summary, new RegExp(`the ${side} page was cut at the snapshot limit`));
    assert.equal(reclassifyReport(report, plan).scenarios[0].verdict, 'blocked');
  }
});

test('a scenario that compared nothing is blocked and names its selectors; one empty root of several is listed', async (t) => {
  for (const kind of ['page-dom', 'page-text', 'error-page', 'liquid-probe']) {
    const { result, report, plan, summary } = await compare(t, {
      scenario:
        kind === 'liquid-probe' ? { kind, probe: { source: 'dom', selector: '#mian' } } : { kind, roots: ['#mian'] },
      live: [root('#mian')],
      local: [root('#mian')],
    });
    assert.deepEqual([result.verdict, result.deltas], ['blocked', []], kind);
    assert.equal(result.reason, 'Nothing was compared: #mian matches no element on either side.');
    assert.match(summary, /\| blocked \| Nothing was compared: #mian/);
    assert.equal(reclassifyReport(report, plan).scenarios[0].verdict, 'blocked');
  }
  const missing = await compare(t, { live: { snapshot: null }, local: { snapshot: null } });
  assert.equal(missing.result.verdict, 'blocked');
  assert.match(missing.result.reason, /neither page gave a snapshot/);

  const main = root('main', element('main', [text('Same')]));
  const partly = await compare(t, { live: [main, root('#aside')], local: [main, root('#aside')] });
  assert.equal(partly.result.verdict, 'pass');
  assert.deepEqual(partly.result.unmatchedRoots, ['#aside']);
  assert.match(partly.summary, /no element on either side matches `#aside`/);

  const oneSide = await compare(t, { live: [main], local: [root('main')] });
  assert.equal(oneSide.result.verdict, 'delta');
  assert.deepEqual(
    oneSide.result.deltas.map(({ kind, live, local }) => [kind, live, local]),
    [['root-count', 1, 0]],
  );
  // Both sides matched one element, and `exclude` removed it on one side only.
  const excluded = await compare(t, { live: [main], local: [{ selector: 'main', count: 1, nodes: [] }] });
  assert.equal(excluded.result.verdict, 'delta');
});

test('a selector that is no CSS is an error that names it', async (t) => {
  const roots = [root('main', element('main'))];
  const invalid = { roots, snapshot: { invalidSelectors: ['main:has-txt(x)'] } };
  const snapshot = await compare(t, { live: invalid, local: invalid });
  assert.equal(snapshot.result.verdict, 'error');
  assert.match(snapshot.result.error, /Not a valid CSS selector: main:has-txt\(x\)/);
  const facts = { roots, facts: { 'a[': { invalid: true } } };
  assert.match((await compare(t, { live: facts, local: facts })).result.error, /Not a valid CSS selector: a\[/);
});

test('web file drift is blocked when no file was compared and lists the files over its limit', async (t) => {
  const scenario = { kind: 'webfile-drift', identity: 'anonymous', paths: ['/a.css', '/b.css', '/c.css'], max: 2 };
  const read = (status) => async () => ({ status, headers: {}, body: Buffer.from('body{}') });
  const absent = await compare(t, { scenario, http: read(404) });
  assert.deepEqual([absent.result.verdict, absent.result.reason], ['blocked', 'No web file was compared.']);
  const cut = await compare(t, { scenario, http: read(200) });
  assert.equal(cut.result.verdict, 'pass');
  assert.equal(cut.result.observations.webFiles.notRead, 1);
  assert.match(cut.summary, /1 web files over `max` were not read/);
});

test('a plan with a key the suite does not read is refused before a request', () => {
  const plan = (scenario, rest) => ({
    version: 1,
    scenarios: [{ id: 'home', kind: 'page-dom', path: '/', ...scenario }],
    ...rest,
  });
  assert.ok(validatePlan(plan({ roots: ['main'] })));
  assert.throws(
    () => validatePlan(plan({ root: ['main'] })),
    /Scenario home does not know .*'root' \(did you mean 'roots'\?\)/,
  );
  assert.throws(() => validatePlan(plan({ expect: { status: 404 } })), /Scenario home expect does not know/);
  const rule = { atribute: 'href', class: 'data-difference', note: 'Links follow the data.' };
  assert.throws(() => validatePlan(plan({}, { classifications: [rule] })), /did you mean 'attribute'\?/);
  assert.throws(() => validatePlan(plan({}, { default: { facts: ['h1'] } })), /did you mean 'defaults'\?/);
  assert.throws(() => validatePlan(plan({}, { defaults: { excludes: ['nav'] } })), /did you mean 'exclude'\?/);
});
