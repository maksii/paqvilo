// @test-kind contract: runAcceptance judges the windows a local flow opens by the flow's own rules and closes them with it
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

// The runs share the file's browser, each in a context of its own that runAcceptance opens and closes; a run that
// passes `browser: null` keeps the browser runAcceptance launches itself.
const shared = sharedBrowser({ headless: true });

const link = (href, attributes = 'target="_blank"') => `<a id="open" href="${href}" ${attributes}>Open</a>`;
const PAGES = {
  '/broken': link('/window/broken'),
  '/noopener': link('/window/broken', 'target="_blank" rel="noopener"'),
  '/nested': link('/window/opener'),
  '/closing': link('/window/closing', 'target="_blank" rel="opener"'),
  '/saving': link('/window/saving', 'target="_blank" rel="opener"'),
  '/slow': link('/window/slow'),
  '/status': link('/window/status'),
  '/clean': link('/window/clean'),
  '/download': link('/files/orders.csv'),
  '/download-here': link('/files/orders.csv', ''),
  '/no-content': link('/files/none'),
  '/outside': link('https://reference.invalid/help'),
  '/reports-back': `<button id="open" onclick="window.open('/window/reports')">Open</button>
    <script>addEventListener('message', () => fetch('/absent-after-message'))</script>`,
  '/window/broken': `<script>console.error('window failed to load');throw new Error('window script failed')</script>`,
  '/window/opener': `<script>window.open('/window/broken')</script>`,
  '/window/closing': `<script>fetch('/absent').then((r) => r.text()).then(() => window.close())</script>`,
  '/window/saving': `<script>fetch('/rows', { method: 'POST' }).then(() => window.close())</script>`,
  '/window/slow': `<script>fetch('/slow-rows').then(() => fetch('/absent'))</script>`,
  '/window/status': `<script>fetch('/absent')</script>`,
  '/window/clean': '<p>Details</p>',
  '/window/reports': `<script>fetch('/rows').then(() => opener.postMessage('done', location.origin))</script>`,
};
const SLOW_MS = 700;

async function portal(t) {
  const seen = [];
  const { origin } = await loopbackServer(t, (req, res) => {
    const { pathname } = new URL(req.url, 'http://portal-fixture.invalid');
    if (answerAcceptanceStateStub(pathname, res)) return;
    seen.push(pathname);
    if (pathname === '/rows') return res.end('[]');
    if (pathname === '/files/none') return res.writeHead(204).end();
    if (pathname === '/files/orders.csv')
      return res.writeHead(200, { 'content-type': 'text/csv', 'content-disposition': 'attachment' }).end('id');
    // The read ends after the flow's last step: the flow has to wait for its window.
    if (pathname === '/slow-rows') return void setTimeout(() => res.end('[]'), SLOW_MS);
    if (pathname === '/favicon.ico') return res.writeHead(204).end();
    if (PAGES[pathname] === undefined) return res.writeHead(404, { 'content-type': 'text/plain' }).end('absent');
    res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><title>Sample</title>' + PAGES[pathname]);
  });
  const outputDir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-opened-windows-'));
  t.after(() => fs.rm(outputDir, { recursive: true, force: true }));
  const run = (paths, options, flow) =>
    runAcceptance({
      browser: shared.browser,
      localUrl: origin,
      outputDir,
      timeout: ACCEPTANCE_HANG_GUARD_MS,
      flows: paths.map((name) => ({
        name,
        steps: [
          { action: 'navigate', path: name },
          { action: 'click', selector: '#open' },
        ],
        ...flow,
      })),
      ...options,
    });
  return { origin, run, seen };
}
const pathsOf = (flow) => flow.openedPages.map(({ url }) => new URL(url).pathname);

test('an error in a window the flow opened fails the flow and names the window', async (t) => {
  const { origin, run } = await portal(t);
  const result = await run(['/broken', '/noopener', '/nested']);
  assert.equal(result.passed, false);
  for (const flow of result.flows) {
    assert.equal(flow.passed, false, flow.name);
    assert.equal(
      flow.error,
      `Runtime observations failed: pageErrors and consoleErrors of the opened page ${origin}/window/broken.`,
    );
    assert.deepEqual(flow.pageErrors, [], 'the lists of the flow hold its own page only');
    const broken = flow.openedPages.at(-1);
    assert.match(broken.unexpectedPageErrors[0], /window script failed/);
    assert.equal(broken.unexpectedConsoleErrors[0].text, 'window failed to load');
  }
  assert.deepEqual(result.flows.map(pathsOf), [
    ['/window/broken'],
    ['/window/broken'],
    ['/window/opener', '/window/broken'],
  ]);
});

test('a window that closes itself or is still loading at the last step is judged by what it did', async (t) => {
  const { run } = await portal(t);
  const { flows } = await run(['/closing', '/saving', '/slow', '/reports-back']);
  const [closing, saving, slow, reports] = flows;
  assert.deepEqual(closing.openedPages[0].failures, ['failedResponses']);
  assert.equal(closing.openedPages[0].closed, true);
  assert.equal(saving.passed, true, 'a window may close as soon as its write is answered');
  assert.deepEqual(slow.openedPages[0].failures, ['failedResponses']);
  assert.match(reports.error, /^Runtime observations failed: failedResponses\.$/, 'work a window starts in its opener');
});

test('the expectations and allowed statuses of the flow cover its windows', async (t) => {
  const { origin, run } = await portal(t);
  const evidence = 'The reference site shows it too.';
  const expected = {
    expectedConsole: [{ message: 'window failed to load', evidence }],
    expectedPageErrors: [
      { message: 'window script failed', page: '/window/broken', script: '/window/broken', evidence, flow: '/broken' },
    ],
  };
  const covered = await run(['/broken'], expected);
  assert.equal(covered.passed, true, JSON.stringify(covered.flows[0].openedPages));
  assert.equal(covered.expectedConsole[0].matched, 1);
  assert.equal(covered.expectedPageErrors[0].matched, 1);

  const allowed = await run(['/status'], {}, { allowedHttpStatuses: [404] });
  assert.equal(allowed.passed, true, JSON.stringify(allowed.flows[0]));
  const refused = await run(['/status']);
  assert.equal(
    refused.flows[0].error,
    `Runtime observations failed: failedResponses of the opened page ${origin}/window/status.`,
  );
});

test('a window opened on purpose passes, also one on another host, and closes with its flow', async (t) => {
  const { run } = await portal(t);
  let context, own;
  const open = [];
  const result = await run(['/clean', '/outside', '/clean'], {
    prepareContext: async (local) => {
      context = local;
      own = await local.newPage();
      local.on('page', (page) => open.push({ page, others: context.pages().length }));
    },
  });
  assert.equal(result.passed, true, JSON.stringify(result.flows));
  assert.equal(result.flows[1].openedPages[0].refusedDocuments[0].url, 'https://reference.invalid/help');
  // Each flow starts with its own page and the project's page: no window of an earlier flow is left.
  assert.deepEqual(
    open.map(({ others }) => others),
    [2, 3, 2, 3, 2, 3],
  );
  assert.ok(own, 'a page of the project is neither judged nor closed');
  assert.ok(result.flows.every((flow) => flow.openedPages.length === 1));
});

test('a file saved from a new window or the page itself is no failure, nor is a window without a document', async (t) => {
  const { origin, run } = await portal(t);
  // In the browser runAcceptance launches itself, which takes the saved files with it when it closes.
  const { flows, passed } = await run(['/download', '/download-here', '/no-content'], { browser: null });
  assert.equal(passed, true, JSON.stringify(flows));
  const [opened, own] = flows;
  const file = `${origin}/files/orders.csv`;
  // The window never shows a document, so the file names it.
  assert.deepEqual(
    opened.openedPages.map(({ url, downloads }) => [url, downloads]),
    [[file, [{ requestKey: '1', url: file }]]],
  );
  assert.deepEqual(
    own.downloads.map(({ url }) => url),
    [file],
  );
});
