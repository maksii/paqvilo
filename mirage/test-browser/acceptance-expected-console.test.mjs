// @test-kind contract: runAcceptance classifies console messages and page errors listed in expectedConsole/expectedPageErrors (exact text, script and page, with evidence) instead of failing their flow, fails other errors, and fails a run whose entry matched nothing
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runAcceptance } from '../acceptance.mjs';
import { makeTemporaryDirectory } from '../testing/owned-fixture.mjs';
import {
  ACCEPTANCE_HANG_GUARD_MS,
  answerAcceptanceStateStub,
  loopbackServer,
  sharedBrowser,
} from './shared-browser.mjs';

// The runs share the file's browser, each in a context of its own that runAcceptance opens and closes; a run without
// `browser` keeps the browser runAcceptance launches itself.
const shared = sharedBrowser({ headless: true });

// /legacy includes a script the server answers 200 with an empty body and no content type under nosniff, which the
// browser refuses on the console; /extra also logs an unrelated console error. /throws runs a script that reads a
// missing footer element and throws; /throws-twice also throws an unrelated error.
const LEGACY = '/legacy/widget.js';
const PAGES = {
  '/plain': '<!doctype html><title>Plain</title><main>Plain</main>',
  '/legacy': `<!doctype html><title>Legacy</title><script src="${LEGACY}"></script><main>Legacy</main>`,
  '/throws': '<!doctype html><title>Throws</title><main>Throws</main><script src="/legacy/thrower.js"></script>',
  '/throws-mapped': '<!doctype html><title>Mapped</title><main>Mapped</main><script src="/legacy/mapped.js"></script>',
  '/throws-twice':
    '<!doctype html><title>Twice</title><main>Twice</main><script src="/legacy/thrower.js"></script><script>throw new Error("invented page failure")</script>',
  '/extra': `<!doctype html><title>Extra</title><script src="${LEGACY}"></script><script>console.error('invented failure')</script><main>Extra</main>`,
};

function serve(req, res) {
  const { pathname } = new URL(req.url, 'http://fixture.invalid');
  if (answerAcceptanceStateStub(pathname, res)) return;
  if (pathname === '/legacy/mapped.js') {
    // A served script labelled with its exported source file, as the runtime does for exported web files.
    res.setHeader('content-type', 'text/javascript');
    return res.end(
      "(function insert() { document.querySelector('footer').insertAdjacentHTML('beforeend', 'x'); })();\n//# sourceURL=file:///srv/invented%20export/web-files/mapped.js\n",
    );
  }
  if (pathname === '/legacy/thrower.js') {
    res.setHeader('content-type', 'text/javascript');
    return res.end("(function insert() { document.querySelector('footer').insertAdjacentHTML('beforeend', 'x'); })();");
  }
  if (pathname === LEGACY)
    return res.writeHead(200, { 'content-length': 0, 'x-content-type-options': 'nosniff' }).end();
  if (!PAGES[pathname]) return res.writeHead(404).end();
  res.setHeader('content-type', 'text/html; charset=utf-8');
  res.end(PAGES[pathname]);
}

const refusal = (origin) =>
  `Refused to execute script from '${origin}${LEGACY}' because its MIME type ('') is not executable, and strict MIME type checking is enabled.`;

test('expectedConsole entries classify their exact message, other errors still fail, and an unmatched entry fails the run', async (t) => {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-acceptance-expected-console-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const { origin } = await loopbackServer(t, serve);
  const entry = { id: 'legacy-widget', message: refusal(origin), evidence: 'reference capture of the same refusal' };
  const run = (paths, expectedConsole) =>
    runAcceptance({
      browser: shared.browser,
      localUrl: origin,
      outputDir: root,
      timeout: ACCEPTANCE_HANG_GUARD_MS,
      expectedConsole,
      flows: paths.map((pagePath) => ({ name: pagePath, steps: [{ action: 'navigate', path: pagePath }] })),
    });

  const without = await run(['/legacy']);
  assert.equal(without.passed, false, 'without the entry the refusal fails the flow');
  assert.ok(without.flows[0].unexpectedConsoleErrors.some((message) => message.text === entry.message));

  const expected = await run(['/legacy', '/plain'], [entry]);
  assert.equal(
    expected.passed,
    true,
    JSON.stringify(expected.flows.map((flow) => flow.error ?? flow.unexpectedConsoleErrors)),
  );
  assert.deepEqual(expected.flows[0].unexpectedConsoleErrors, []);
  assert.deepEqual(
    expected.flows[0].expectedConsole.map(({ text, id, evidence }) => ({ text, id, evidence })),
    [{ text: entry.message, id: entry.id, evidence: entry.evidence }],
  );
  assert.deepEqual(expected.expectedConsole, [{ ...entry, matched: 1 }]);
  assert.deepEqual(expected.unmatchedExpectedConsole, []);

  const extra = await run(['/extra'], [entry]);
  assert.equal(extra.passed, false, 'another console error on the same page still fails');
  assert.deepEqual(
    extra.flows[0].unexpectedConsoleErrors.map((message) => message.text),
    ['invented failure'],
  );

  const otherOrigin = await run(['/legacy'], [{ ...entry, message: refusal('http://other.invalid') }]);
  assert.equal(otherOrigin.passed, false, 'the match is exact, including the origin');

  const stale = await run(['/plain'], [entry]);
  assert.equal(stale.flows[0].passed, true);
  assert.equal(stale.passed, false, 'an entry no flow matched fails the run');
  assert.deepEqual(stale.unmatchedExpectedConsole, ['legacy-widget']);

  await assert.rejects(run(['/plain'], [{ message: entry.message }]), /needs the evidence/);
  await assert.rejects(run(['/plain'], [{ evidence: 'x' }]), /exact console message/);
  await assert.rejects(run(['/plain'], [entry, { ...entry, id: 'again' }]), /twice/);
});

test('expectedPageErrors entries classify their exact message, script and page; other page errors still fail', async (t) => {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-acceptance-expected-page-error-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const { origin } = await loopbackServer(t, serve);
  const entry = {
    id: 'missing-footer',
    message: "Cannot read properties of null (reading 'insertAdjacentHTML')",
    script: '/legacy/thrower.js',
    page: '/throws',
    evidence: 'reference shell without a footer element',
  };
  const run = (paths, expectedPageErrors) =>
    runAcceptance({
      browser: shared.browser,
      localUrl: origin,
      outputDir: root,
      timeout: ACCEPTANCE_HANG_GUARD_MS,
      expectedPageErrors,
      flows: paths.map((pagePath) => ({ name: pagePath, steps: [{ action: 'navigate', path: pagePath }] })),
    });

  const without = await run(['/throws']);
  assert.equal(without.passed, false, 'without the entry the page error fails the flow');
  assert.deepEqual(
    without.flows[0].pageErrorDetails.map(({ message, script, page }) => ({ message, script, page })),
    [{ message: entry.message, script: entry.script, page: entry.page }],
  );

  const expected = await run(['/throws', '/plain'], [entry]);
  assert.equal(
    expected.passed,
    true,
    JSON.stringify(expected.flows.map((flow) => flow.error ?? flow.unexpectedPageErrors)),
  );
  assert.deepEqual(expected.flows[0].unexpectedPageErrors, []);
  assert.deepEqual(
    expected.flows[0].expectedPageErrors.map(({ id, evidence }) => ({ id, evidence })),
    [{ id: entry.id, evidence: entry.evidence }],
  );
  assert.deepEqual(expected.expectedPageErrors, [{ ...entry, matched: 1 }]);
  assert.deepEqual(expected.unmatchedExpectedPageErrors, []);

  const twice = await run(['/throws-twice'], [{ ...entry, page: '/throws-twice' }]);
  assert.equal(twice.passed, false, 'another page error on the same page still fails');
  assert.equal(twice.flows[0].unexpectedPageErrors.length, 1);
  assert.match(twice.flows[0].unexpectedPageErrors[0], /invented page failure/);

  for (const change of [{ page: '/other' }, { script: '/other.js' }, { message: 'Cannot read properties of null' }]) {
    const other = await run(['/throws'], [{ ...entry, ...change }]);
    assert.equal(other.flows[0].passed, false, `a different ${Object.keys(change)[0]} does not match`);
    assert.equal(other.passed, false);
  }

  const stale = await run(['/plain'], [entry]);
  assert.equal(stale.flows[0].passed, true);
  assert.equal(stale.passed, false, 'an entry no flow matched fails the run');
  assert.deepEqual(stale.unmatchedExpectedPageErrors, ['missing-footer']);

  // A flow-scoped entry covers only the flow of that name: the same error in another flow still fails it. This run
  // keeps the browser runAcceptance launches itself.
  const scoped = await runAcceptance({
    localUrl: origin,
    outputDir: root,
    timeout: ACCEPTANCE_HANG_GUARD_MS,
    expectedPageErrors: [{ ...entry, flow: 'expected role' }],
    flows: ['expected role', 'other role'].map((name) => ({ name, steps: [{ action: 'navigate', path: '/throws' }] })),
  });
  assert.deepEqual(
    scoped.flows.map((flow) => flow.passed),
    [true, false],
  );
  assert.deepEqual(scoped.expectedPageErrors, [{ ...entry, flow: 'expected role', matched: 1 }]);

  // A script labelled with its exported source file matches by a relative sourceFile path, not by its served path.
  const mapped = {
    ...entry,
    id: 'mapped',
    page: '/throws-mapped',
    script: undefined,
    sourceFile: 'web-files/mapped.js',
  };
  delete mapped.script;
  const mappedRun = await run(['/throws-mapped'], [mapped]);
  assert.equal(mappedRun.passed, true, JSON.stringify(mappedRun.flows[0].pageErrorDetails));
  assert.equal(mappedRun.flows[0].pageErrorDetails[0].scriptFile, '/srv/invented export/web-files/mapped.js');
  assert.equal((await run(['/throws-mapped'], [{ ...mapped, sourceFile: 'other/mapped.js' }])).passed, false);
  assert.equal(
    (await run(['/throws-mapped'], [{ ...entry, page: '/throws-mapped' }])).passed,
    false,
    'the served path does not match a file-labelled frame',
  );
  await assert.rejects(run(['/plain'], [{ ...entry, sourceFile: 'web-files/mapped.js' }]), /not both/);
  await assert.rejects(run(['/plain'], [{ ...entry, evidence: '' }]), /needs the evidence/);
  await assert.rejects(run(['/plain'], [{ ...entry, script: 'thrower.js' }]), /script path/);
  await assert.rejects(run(['/plain'], [entry, { ...entry, id: 'again' }]), /twice/);
});

test('an entry with a sourceGuard applies while the sources have the defect, and strict asks for its removal after the fix', async (t) => {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-acceptance-source-guard-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const sources = path.join(root, 'portal');
  const template = path.join(sources, 'Header.webtemplate.source.html');
  await fs.mkdir(sources);
  await fs.writeFile(template, `<script src="${LEGACY}"></script>`);
  const { origin } = await loopbackServer(t, serve);
  const run = (pagePath, strict = false) =>
    runAcceptance({
      browser: shared.browser,
      localUrl: origin,
      outputDir: path.join(root, 'evidence'),
      timeout: ACCEPTANCE_HANG_GUARD_MS,
      strict,
      sourceRoots: [sources],
      expectedConsole: [
        {
          id: 'legacy-widget',
          message: refusal(origin),
          evidence: 'reference capture of the same refusal',
          sourceGuard: { file: 'Header.webtemplate.source.html', contains: `src="${LEGACY}"` },
        },
      ],
      flows: [{ name: 'Open', steps: [{ action: 'navigate', path: pagePath }] }],
    });

  const present = await run('/legacy', true);
  assert.equal(present.passed, true, JSON.stringify(present.flows[0].unexpectedConsoleErrors));
  assert.equal(present.expectedConsole[0].matched, 1);
  assert.equal(present.allowancesNoLongerNeeded, undefined);

  await fs.writeFile(template, '<header></header>');
  const fixed = await run('/plain');
  assert.equal(fixed.passed, true, 'the entry is not stale: it does not apply');
  assert.equal(fixed.unmatchedExpectedConsole, undefined);
  assert.deepEqual(
    fixed.allowancesNoLongerNeeded.map(({ id, reason }) => [id, reason]),
    [['legacy-widget', `Header.webtemplate.source.html no longer contains ${JSON.stringify(`src="${LEGACY}"`)}`]],
  );
  assert.equal((await run('/plain', true)).passed, false);
  const again = await run('/legacy');
  assert.equal(again.passed, false, 'the message fails again once the sources are fixed');
  assert.equal(again.flows[0].unexpectedConsoleErrors.length, 1);
});
