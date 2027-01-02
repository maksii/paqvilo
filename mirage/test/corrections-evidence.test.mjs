// @test-kind contract: runs that give evidence refuse corrections that would falsify it, and an allowance ends while a correction repairs its defect (mirage/docs/corrections.md)
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { runAcceptance } from '../acceptance.mjs';
import { runParitySuite } from '../parity-suite.mjs';
import { createSimulator } from '../server.mjs';
import { correctionEvidence, correctionEvidenceText } from '../lib/corrections-evidence.mjs';
import { resolveCorrections } from '../lib/corrections-settings.mjs';
import {
  applyCorrectedBy,
  classifyPageErrors,
  flowExpectations,
  validateExpectedConsole,
  validateExpectedPageErrors,
} from '../lib/expected-diagnostics.mjs';
import { correctionsSite, DEFECT, entry, REPAIRED } from './support/corrections-site.mjs';

const evidence = 'The hosted site logs it too.';

test('an allowance applies only while the correction it names does not', () => {
  const lists = {
    expectedConsole: [
      { message: 'one', evidence, correctedBy: 'quotes' },
      { id: 'kept', message: 'two', evidence },
    ],
    expectedPageErrors: [{ message: 'three', page: '/', script: '/a.js', evidence, correctedBy: 'other' }],
  };
  const { active, corrected } = applyCorrectedBy(lists, ['quotes']);
  assert.deepEqual(
    active.expectedConsole.map(({ id }) => id),
    ['kept'],
  );
  assert.equal(active.expectedPageErrors.length, 1);
  assert.deepEqual(
    corrected.map(({ list, correctedBy }) => [list, correctedBy]),
    [['expectedConsole', 'quotes']],
  );
  assert.equal(
    applyCorrectedBy(lists).active.expectedConsole.length,
    2,
    'a runtime without corrections has the defect',
  );
});

test('a local correction leaves an allowance out of the local flows only', () => {
  const lists = {
    expectedConsole: [{ id: 'title', message: 'one', evidence, correctedBy: 'quotes' }],
    expectedPageErrors: [
      { id: 'script', message: 'two', page: '/', script: '/a.js', evidence, correctedBy: 'quotes', flow: 'Hosted' },
      { id: 'kept', message: 'three', page: '/', script: '/a.js', evidence },
    ],
  };
  const flows = { local: { name: 'Local' }, live: { name: 'Hosted', mode: 'live' } };
  const ids = ({ expectedConsole, expectedPageErrors }) =>
    [...expectedConsole.values(), ...expectedPageErrors].map(({ id }) => id);
  const reported = (...names) => {
    const expected = flowExpectations(
      lists,
      names.map((name) => flows[name]),
      ['quotes'],
    );
    assert.deepEqual([ids(expected.live), ids(expected.local)], [['title', 'script', 'kept'], ['kept']]);
    for (const entry of expected.live.expectedPageErrors) entry.matched++;
    const report = expected.report();
    return [
      [...(report.unmatchedExpectedConsole ?? []), ...report.unmatchedExpectedPageErrors],
      report.expectedPageErrors.map(({ id }) => id),
      (report.allowancesCorrected ?? []).map(({ id }) => id),
    ];
  };
  assert.deepEqual(reported('live'), [['title'], ['script', 'kept'], []]);
  // The entry of the hosted flow was never left out; the other one was, of the local flow.
  assert.deepEqual(reported('local', 'live'), [['title'], ['script', 'kept'], ['title']]);
  assert.deepEqual(reported('local'), [[], ['kept'], ['title', 'script']]);
});

test('correctedBy must be an id', () => {
  assert.throws(
    () => validateExpectedConsole([{ message: 'x', evidence, correctedBy: '' }]),
    /correctedBy must be the id/,
  );
  const pageError = { message: 'x', page: '/', script: '/a.js', evidence };
  assert.throws(() => validateExpectedPageErrors([{ ...pageError, correctedBy: 1 }]), /correctedBy must be the id/);
  assert.ok(validateExpectedPageErrors([{ ...pageError, correctedBy: 'quotes' }]));
});

async function runtime(t, apply) {
  const site = await correctionsSite(t);
  await site.writeCorrections([
    entry({ id: 'quotes', target: { webtemplate: 'Orders - Reports' }, replace: [{ find: DEFECT, with: REPAIRED }] }),
  ]);
  const app = await createSimulator({
    sourceDir: site.sourceDir,
    projectRoot: site.root,
    solutionRoots: [],
    corrections: { ...resolveCorrections('corrections/site.yml', site.root), ...(apply ? { apply } : {}) },
    port: 0,
    watch: false,
  });
  site.onCleanup(() => app.close());
  return { ...site, app };
}

test('runAcceptance refuses a runtime with another switch value, and an unknown value', async (t) => {
  const { app, root } = await runtime(t);
  const run = (corrections) =>
    runAcceptance({
      localUrl: app.url,
      outputDir: path.join(root, 'out'),
      flows: [{ name: 'Home', steps: [] }],
      corrections,
    });
  await assert.rejects(run('none'), /needs a runtime with corrections: none, and this one has all.*--corrections none/);
  await assert.rejects(run('some'), /corrections must be all, faithful, none/);
});

/** A side that answers every page with an empty one. */
const emptySide = (origin) => ({
  origin,
  page: async (target) => ({
    status: 200,
    finalPath: target,
    settled: true,
    blockedWrites: [],
    network: [],
    snapshot: { title: 'Orders', nodeCount: 0, signInSignals: {}, roots: [] },
  }),
});

test('parity refuses a runtime that repairs defects of the hosted site', async (t) => {
  const run = async (apply) => {
    const { app, root } = await runtime(t, apply);
    return runParitySuite({
      plan: { version: 1, scenarios: [{ id: 'home', kind: 'page-dom', path: '/' }], classifications: [] },
      localUrl: app.url,
      origin: 'https://contoso.example',
      outDir: path.join(root, 'parity'),
      identity: { use: async () => {}, describe: () => null },
      sides: { live: emptySide('https://contoso.example'), local: emptySide(app.url) },
      delayMs: 0,
    });
  };
  await assert.rejects(run(), /repairs defects of it: quotes.*--corrections faithful or none/);
  const report = await run('faithful');
  assert.deepEqual(report.localRuntime.corrections, { apply: 'faithful', configured: 1, applied: [] });
});

test('the report for the owners keeps a text with backticks whole and says when nothing is left', async () => {
  const applied = {
    ...entry({ target: { table: 'webtemplate', record: 'Main' }, field: 'source', changesAccess: true }),
    record: { id: 'main', name: 'Main' },
    sourceFile: null,
    detail: { present: 'a ```js``` b', wanted: '' },
  };
  const report = await correctionEvidence([{ ...applied, applied, appliedFor: [null, 'dev'] }], []);
  const text = correctionEvidenceText(report);
  assert.match(text, /````text\na ```js``` b\n````/);
  assert.match(text, /Wanted:\n\nEmpty\./);
  assert.match(text, /- Profiles: no profile, dev/);
  assert.match(text, /changes who may read or write/);
  const none = await correctionEvidence([{ ...applied, applied: null, appliedFor: [] }], []);
  assert.match(
    correctionEvidenceText(none),
    /Nothing to report\.\n\nNot reported, because the entry no longer applies: sample\./,
  );
});

// @test-kind contract: an expected page error names its page and script as a person writes them, the browser reports them percent-encoded
test('an expected page error matches its page and script however their addresses are spelled', () => {
  const classify = (page, script) => {
    const [entry] = validateExpectedPageErrors([
      { message: 'Sample failure', page: '/Sample Orders/é', script: '/sample list.js', evidence: 'invented' },
    ]);
    const target = { pageErrors: ['Sample failure'], pageErrorDetails: [{ message: 'Sample failure', page, script }] };
    classifyPageErrors(target, [entry]);
    return target.unexpectedPageErrors.length;
  };
  assert.equal(classify('/Sample%20Orders/%C3%A9', '/sample%20list.js'), 0);
  assert.equal(classify('/Sample Orders/é', '/sample list.js'), 0);
  assert.equal(classify('/Sample%20Orders/e', '/sample%20list.js'), 1);
  assert.equal(classify('/Sample%20Orders/%C3%A9', null), 1);
  assert.equal(classify('/Sample%20Orders%2F%C3%A9', '/sample%20list.js'), 1, 'an encoded slash is part of a name');
});
