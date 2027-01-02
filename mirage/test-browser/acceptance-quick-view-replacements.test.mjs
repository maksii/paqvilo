// @test-kind contract: local acceptance only reconciles the compatibility startup refresh of the same bound quick view.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import { runAcceptance } from '../acceptance-api.mjs';
import { createSimulator } from '../server.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';
import { ACCEPTANCE_HANG_GUARD_MS, loopbackServer, sharedBrowser } from './shared-browser.mjs';

// The runs share the file's browser, each in a context of its own that runAcceptance opens and closes; a run without
// `browser` keeps the browser runAcceptance launches itself.
const shared = sharedBrowser({ headless: true });

const QUICK = '/_portal/quickform-template-path/32eeeaff-0aad-4dc4-badf-10c44e08a015';
const VIEW =
  'entityid=9f7deb25-501b-423d-908a-735e594e1788&entityname=publisher&entityprimarykeyname=publisherid&formname=Publisher&controlid=publisher-view';
const INITIAL = QUICK + '?' + VIEW + '&isprofilepage=false&lang=en-US';
const BOOTSTRAP_3 = QUICK + '?' + VIEW.replace('formname=Publisher', 'formname=Sample%20Publisher');
const COMPAT = '/xrm-adx/js/crmentityformview.js';
const SUCCESSOR_DELAYS = new Map([
  ['short-successor', 25],
  ['slow-successor', 600],
]);
const STATE = {
  config: { mode: 'local', pageMode: 'local', endpoints: [] },
  status: { sourceFingerprint: 'book-fixture', implementationFingerprint: 'book-fixture' },
};

async function simulatorBook(
  t,
  directory,
  gates,
  { pressFields = [{ name: 'name' }], press = {}, bootstrap5 = true } = {},
) {
  const sourceDir = path.join(directory, 'portal');
  const siteId = QUICK.split('/').at(-1);
  const bookid = 'a3507571-94ee-44f7-bfbd-40a0ca384c67';
  const pressid = '9f7deb25-501b-423d-908a-735e594e1788';
  const files = {
    'website.yml': `adx_websiteid: ${siteId}\nadx_name: Sample Books`,
    'Home.webpage.yml':
      'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_isroot: true\nadx_pagetemplateid: main',
    'Main.pagetemplate.yml': 'adx_pagetemplateid: main\nadx_webtemplateid: main\nadx_usewebsiteheaderandfooter: true',
    'Main.webtemplate.yml': 'adx_webtemplateid: main\nadx_name: Main',
    'Main.webtemplate.source.html': '<main>{% entityform name: "Book editor" %}</main>',
    'Details.basicform.yml':
      'adx_entityformid: details\nadx_name: Book editor\nadx_entityname: book\nadx_mode: 100000001',
    'sitesetting.yml': `- adx_sitesettingid: bs5\n  adx_name: Site/BootstrapV5Enabled\n  adx_value: "${bootstrap5}"`,
  };
  await fs.mkdir(sourceDir);
  for (const [name, body] of Object.entries(files)) await fs.writeFile(path.join(sourceDir, name), body);
  const layout = (rows) => [{ name: 'tab', columns: [{ sections: [{ name: 'details', rows }] }] }];
  const fields = [
    { name: 'note', type: 'text', label: 'Note' },
    { name: 'publisherid', type: 'lookup', label: 'Publisher', lookupTargets: ['press'] },
  ];
  const quick = {
    id: 'publisher-view',
    type: 'quickform',
    lookup: 'publisherid',
    entity: 'press',
    schema: { formName: 'Publisher details', fields: pressFields, layout: layout(pressFields.map((field) => [field])) },
  };
  const app = await createSimulator({
    sourceDir,
    port: 0,
    watch: false,
    initial: {
      mappings: {
        book: {
          idColumn: 'bookid',
          relationships: {
            book_publisher: { entity: 'press', from: 'publisherid', to: 'pressid', many: false },
          },
        },
        press: { idColumn: 'pressid', nameColumn: 'name' },
      },
      tables: {
        book: [{ bookid, note: 'Original note', publisherid: { id: pressid, logical_name: 'press' } }],
        press: [{ pressid, name: 'Sample Publisher', ...press }],
      },
      settings: { permissionMode: 'permissive' },
      simulator: {
        mode: 'local',
        pageMode: 'local',
        endpoints: [],
        externalAssets: false,
        componentSchemas: {
          details: { entity: 'book', fields, layout: layout([...fields.map(({ name }) => [{ name }]), [quick]]) },
        },
      },
    },
  });
  ownedFixture(t).add(() => app.close());
  app.server.prependListener('request', (request, response) => {
    const url = new URL(request.url, app.url);
    const parent = new URL(request.headers.referer ?? app.url);
    const gate = parent.pathname === '/' && gates.get(parent.searchParams.get('visit'));
    if (!gate) return;
    if (url.pathname === QUICK && url.searchParams.has('isprofilepage')) {
      // Let the real startup refresh win before the first HTTP response can complete.
      response.end = () => response;
      gate.held = { response, closed: new Promise((resolve) => response.once('close', resolve)) };
      gate.resolve();
    }
    // The startup script awaits the parent page's shell token before it replaces the iframe.
    if (request.method === 'GET' && url.pathname === '/_layout/tokenhtml') {
      const end = response.end.bind(response);
      response.end = (...args) => {
        gate.shellTokenSeen = true;
        void gate.promise.then(() => end(...args));
        return response;
      };
    }
  });
  return { app, bookid, pressid };
}

// @test-kind compatibility: read-only quick views show the composed address with its editor parts hidden in both shells.
test('quick-view address parts stay hidden with Bootstrap 3 and Bootstrap 5', async (t) => {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-quick-view-address-'));
  ownedFixture(t).remove(() => fs.rm(directory, { recursive: true, force: true }));
  for (const bootstrap5 of [false, true]) {
    const fixture = path.join(directory, bootstrap5 ? 'bs5' : 'bs3');
    await fs.mkdir(fixture);
    const address = '12 Sample Street, Leeds';
    const { app, bookid } = await simulatorBook(t, fixture, new Map(), {
      bootstrap5,
      pressFields: [
        {
          name: 'address1_composite',
          label: 'Address',
          type: 'textarea',
          composite: 'address',
          dataverseType: 'virtual',
          validForCreate: false,
          validForUpdate: false,
        },
      ],
      press: { address1_composite: address, address1_line1: '12 Sample Street', address1_city: 'Leeds' },
    });
    const frame = '#publisher-view';
    const result = await runAcceptance({
      browser: shared.browser,
      localUrl: app.url,
      outputDir: path.join(fixture, 'evidence'),
      timeout: ACCEPTANCE_HANG_GUARD_MS,
      flows: [
        {
          name: 'Read the publisher address',
          steps: [
            { action: 'navigate', path: `/?id=${bookid}` },
            { action: 'value', frame, selector: '#address1_composite', value: address },
            { action: 'visible', frame, selector: '#address1_composite', visible: true },
            { action: 'visible', frame, selector: '#address1_composite_line1', visible: false },
            { action: 'visible', frame, selector: 'input[aria-label="Done"]', visible: false },
          ],
        },
      ],
    });
    assert.equal(result.passed, true, JSON.stringify(result));
  }
});

test('the exported basic form keeps passing after the actual simulator quick view and shell token reissue', async (t) => {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-portal-quick-view-'));
  ownedFixture(t).remove(() => fs.rm(directory, { recursive: true, force: true }));
  const gates = new Map([
    ['open', Promise.withResolvers()],
    ['reopen', Promise.withResolvers()],
  ]);
  const { app, bookid } = await simulatorBook(t, directory, gates);
  const publisher = { action: 'value', frame: '#publisher-view', selector: '#name', value: 'Sample Publisher' };
  try {
    const result = await runAcceptance({
      browser: shared.browser,
      localUrl: app.url,
      outputDir: path.join(directory, 'evidence'),
      timeout: ACCEPTANCE_HANG_GUARD_MS,
      flows: [
        {
          name: 'Edit a book',
          steps: [
            { action: 'navigate', path: `/?id=${bookid}&visit=open` },
            publisher,
            { action: 'fill', selector: '#note', value: 'Saved note' },
            { action: 'click', selector: '#UpdateButton' },
            { action: 'waitRecord', entity: 'book', fields: { note: 'Saved note' } },
            { action: 'navigate', path: `/?id=${bookid}&visit=reopen` },
            { action: 'value', selector: '#note', value: 'Saved note' },
            publisher,
          ],
        },
      ],
    });
    assert.equal(result.passed, true, JSON.stringify(result));
    const flow = result.flows[0];
    assert.equal(flow.quickViewReplacements.length, 2);
    for (const [visit, { held, shellTokenSeen }] of gates) {
      assert.ok(shellTokenSeen, `${visit} gates the parent document's shell token response`);
      assert.ok(held, `${visit} holds an initial response`);
      assert.equal(held.response.writableFinished, false, `${visit} leaves the initial response unfinished`);
    }
    const { records } = JSON.parse(await fs.readFile(flow.browserNetworkFile, 'utf8'));
    for (const proof of flow.quickViewReplacements) {
      assert.equal(proof.status, null);
      assert.equal(proof.replacement.status, 200);
      assert.match(proof.replacement.compatibilitySha256, /^[a-f\d]{64}$/);
      assert.notEqual(proof.requestId, proof.replacement.requestId);
      assert.notEqual(proof.loaderId, proof.replacement.loaderId);
      assert.ok(
        flow.failedRequests.some(
          ({ requestKey, method, errorText }) =>
            requestKey === proof.requestKey && method === 'GET' && errorText === 'net::ERR_ABORTED',
        ),
      );
      assert.ok(
        records.some(({ requestId, loaderId }) => requestId === proof.requestId && loaderId === proof.loaderId),
      );
      assert.ok(
        records.some(
          ({ requestId, loaderId }) =>
            requestId === proof.replacement.requestId && loaderId === proof.replacement.loaderId,
        ),
      );
    }
  } finally {
    // Browser cancellation and server transport cleanup are separate events.
    await Promise.all(
      [...gates.values()].map(async ({ held }) => {
        if (!held) return;
        if (!held.response.destroyed) held.response.destroy();
        await held.closed;
      }),
    );
  }
});

function bookForm(variant, saved) {
  const source = variant === 'bs3' ? BOOTSTRAP_3 : INITIAL;
  const frameSource = variant === 'mutation' ? '' : `src="${source.replaceAll('&', '&amp;')}"`;
  const mutating =
    variant === 'mutation'
      ? `<form id="mutating" action="${INITIAL.replaceAll('&', '&amp;')}" method="post" target="publisher-view"></form><script>document.querySelector('#mutating').submit()</script>`
      : '';
  const onReady =
    {
      record: "document.querySelector('#publisherid').value = '3a7bec3e-53ca-42fb-b212-bbb4ecfea776';",
      entity: "document.querySelector('iframe').dataset.entityname = 'imprint';",
      form: "document.querySelector('iframe').dataset.formname = 'Other Publisher';",
      control: "document.querySelector('iframe').dataset.controlid = 'different-control';",
      frame: `let frame = document.querySelector('iframe'); let copy = frame.cloneNode(); copy.className = ''; copy.src = '${QUICK}?${VIEW}'; frame.replaceWith(copy);`,
      missing: "document.querySelector('iframe').remove();",
      unrelated: "fetch('/network-reset').catch(() => {});",
      arbitrary: "let frame = document.querySelector('iframe'); frame.className = ''; frame.src = '/intermediate';",
    }[variant] ?? '';
  return `<!doctype html>
    <form method="post" action="/save"><label>Note <input name="note" value="${saved}"></label><button>Save</button></form>
    <script>
      let initial;
      const initialStreaming = new Promise(resolve => { initial = resolve; });
      window.initialReady = () => { ${onReady} initial(); };
      window.shell = {getTokenDeferred() {
        const token = fetch('/shell-token');
        return {always(callback) { void ${variant === 'no-headers' ? 'token' : 'Promise.all([token, initialStreaming])'}.then(callback); return this; }};
      }};
    </script>
    <script src="${COMPAT}"></script>
    <input id="publisherid" type="hidden" value="9f7deb25-501b-423d-908a-735e594e1788">
    <iframe class="quickform" name="publisher-view" id="publisher-view" data-controlid="publisher-view"
      data-formname="${variant === 'bs3' ? 'Sample Publisher' : 'Publisher'}"
      ${variant === 'bs3' ? 'data-entityname="publisher" data-entityprimarykeyname="publisherid"' : ''}
      data-path="${QUICK}" data-lookup-element="publisherid" ${frameSource}></iframe>${mutating}`;
}

async function serveBooks(t) {
  const compat = await fs.readFile(new URL('../lib/crmentityformview-compat.js', import.meta.url));
  const firstUnanswered = Promise.withResolvers();
  const streams = new Map();
  let bs3Visit = 0;
  let note = '';
  return loopbackServer(t, async (req, res) => {
    const url = new URL(req.url, 'http://book-fixture.invalid');
    const variant = new URL(req.headers.referer ?? 'http://book-fixture.invalid').pathname.split('/').at(-1);
    if (url.pathname.startsWith('/__sim/api/'))
      return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(STATE));
    if (url.pathname === COMPAT) {
      const authored = `
        function refreshQuickView() { document.querySelector('iframe').setAttribute('src', '${QUICK}?${VIEW}'); }
        function refreshQuickViews() { refreshQuickView(); }
        function refreshBound() { refreshQuickViews(); }
        void initialStreaming.then(refreshBound);
      `;
      return res
        .writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' })
        .end(variant === 'authored' ? authored : compat);
    }
    if (url.pathname === '/network-reset') return res.destroy();
    if (url.pathname === '/held-image') {
      // Start a subresource before letting the parent request the replacement.
      streams.get(url.searchParams.get('variant')).write('<script>parent.initialReady();</script>');
      return;
    }
    if (url.pathname === '/shell-token') {
      if (variant === 'no-headers') await firstUnanswered.promise;
      return res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
    }
    if (url.pathname === '/save' && req.method === 'POST') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      note = new URLSearchParams(Buffer.concat(chunks).toString()).get('note');
      return res.writeHead(303, { location: '/book/matching' }).end();
    }
    if (url.pathname.startsWith('/book/'))
      return res.writeHead(200, { 'content-type': 'text/html' }).end(bookForm(url.pathname.split('/').at(-1), note));
    if (url.pathname === '/intermediate')
      return res
        .writeHead(200, { 'content-type': 'text/html' })
        .end(`<!doctype html><script>frameElement.src = '${QUICK}?${VIEW}';</script>`);
    if (url.pathname !== QUICK) return res.writeHead(404).end();
    if (url.searchParams.has('isprofilepage') || (variant === 'bs3' && ++bs3Visit === 1)) {
      if (variant === 'no-headers') return firstUnanswered.resolve();
      res.writeHead(variant === 'initial-error' ? 503 : 200, { 'content-type': 'text/html' });
      // This first document has received headers and committed, but the stream stays open until
      // the parent receives the gate from the parser and the bound startup refresh abandons it.
      if (SUCCESSOR_DELAYS.has(variant)) {
        streams.set(variant, res);
        res.write(`<!doctype html><img alt="" src="/held-image?variant=${variant}">`);
        return;
      }
      res.write('<!doctype html><script>parent.initialReady();</script>');
      return;
    }
    if (variant === 'interrupted') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.write('<!doctype html>', () => res.destroy());
      return;
    }
    const successorDelay = SUCCESSOR_DELAYS.get(variant);
    if (successorDelay !== undefined) await delay(successorDelay);
    return res
      .writeHead(variant === 'replacement-error' ? 503 : 200, { 'content-type': 'text/html' })
      .end('<!doctype html><p id="publisher">Sample Publisher</p>');
  });
}

test('acceptance qualifies a committed streaming quick view when its replacement commits later', async (t) => {
  const outputDir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-quick-delay-'));
  ownedFixture(t).remove(() => fs.rm(outputDir, { recursive: true, force: true }));
  const { origin: localUrl } = await serveBooks(t);
  const result = await runAcceptance({
    browser: shared.browser,
    localUrl,
    outputDir,
    timeout: ACCEPTANCE_HANG_GUARD_MS,
    flows: [...SUCCESSOR_DELAYS.keys()].map((name) => ({
      name,
      steps: [
        { action: 'navigate', path: '/book/' + name },
        { action: 'text', frame: '#publisher-view', selector: '#publisher', value: 'Sample Publisher' },
      ],
    })),
  });
  for (const flow of result.flows) {
    assert.equal(flow.passed, true, JSON.stringify(flow));
    const [proof] = flow.quickViewReplacements;
    assert.equal(flow.quickViewReplacements.length, 1);
    const { frameEvents } = JSON.parse(await fs.readFile(flow.browserNetworkFile, 'utf8'));
    const commit = (loaderId) =>
      frameEvents.find(
        (row) => row.event === 'frameNavigated' && row.frameId === proof.frameId && row.loaderId === loaderId,
      );
    const before = commit(proof.loaderId);
    const after = commit(proof.replacement.loaderId);
    const intent = frameEvents.find(
      (row) =>
        row.event === 'frameRequestedNavigation' &&
        row.frameId === proof.frameId &&
        row.observedTicks > before.observedTicks,
    );
    assert.notEqual(proof.requestId, proof.replacement.requestId);
    assert.notEqual(proof.loaderId, proof.replacement.loaderId);
    assert.ok(after.observedTicks - intent.observedTicks >= SUCCESSOR_DELAYS.get(flow.name) - 10);
    assert.ok(
      flow.failedRequests.some(
        ({ requestKey, status, errorText }) =>
          requestKey === proof.requestKey && status === 200 && errorText === 'net::ERR_ABORTED',
      ),
    );
    assert.ok(
      flow.navigationCancelledRequests.some(
        ({ reason, url }) => reason === 'document-replaced' && new URL(url).pathname === '/held-image',
      ),
    );
  }
});

test('acceptance retains both loader IDs for a committed quick-view replacement during edit, save and reopen', async (t) => {
  const outputDir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-quick-acceptance-'));
  ownedFixture(t).remove(() => fs.rm(outputDir, { recursive: true, force: true }));
  const { origin: localUrl } = await serveBooks(t);
  const result = await runAcceptance({
    browser: shared.browser,
    localUrl,
    outputDir,
    timeout: ACCEPTANCE_HANG_GUARD_MS,
    flows: [
      {
        name: 'Book note',
        steps: [
          { action: 'navigate', path: '/book/matching' },
          { action: 'text', frame: '#publisher-view', selector: '#publisher', value: 'Sample Publisher' },
          { action: 'fill', selector: 'input[name=note]', value: 'Saved note' },
          { action: 'click', selector: 'button' },
          { action: 'navigate', path: '/book/matching' },
          { action: 'value', selector: 'input[name=note]', value: 'Saved note' },
          { action: 'text', frame: '#publisher-view', selector: '#publisher', value: 'Sample Publisher' },
        ],
      },
      ...[
        'bs3',
        'no-headers',
        'unrelated',
        'missing',
        'record',
        'entity',
        'control',
        'form',
        'frame',
        'arbitrary',
        'authored',
        'initial-error',
        'replacement-error',
        'interrupted',
        'mutation',
      ].map((variant) => ({
        name: variant,
        steps: [
          { action: 'navigate', path: '/book/' + variant },
          { action: 'visible', selector: 'button' },
        ],
      })),
    ],
  });
  const [matching, bootstrap3, noHeaders, unrelated, missing, ...others] = result.flows;
  // A page script, or a compatibility script of the project's own, gave the frame another quick view address of the
  // control after the first document had its answer. How far a load had come is a matter of timing, and a hosted page
  // gives the load up in the same way (recorded 2027-01-01 on a hosted standard Bootstrap 3 site and an enhanced
  // Bootstrap 5 site). Before, these failed.
  const changed = others.filter(({ name }) => ['record', 'entity', 'form', 'authored'].includes(name));
  const refused = others.filter((flow) => !changed.includes(flow));
  assert.equal(matching.passed, true, JSON.stringify(matching));
  assert.ok(matching.quickViewReplacements.length >= 2);
  const { records, frameEvents } = JSON.parse(await fs.readFile(matching.browserNetworkFile, 'utf8'));
  for (const proof of matching.quickViewReplacements) {
    assert.equal(proof.control, 'publisher-view');
    assert.notEqual(proof.loaderId, proof.replacement.loaderId);
    assert.ok(
      matching.failedRequests.some((failure) => failure.requestKey === proof.requestKey && failure.status === 200),
    );
    assert.ok(records.some((row) => row.requestId === proof.requestId && row.loaderId === proof.loaderId));
    assert.ok(
      frameEvents.some(
        (row) =>
          row.event === 'frameNavigated' &&
          row.loaderId === proof.replacement.loaderId &&
          row.frameId === proof.frameId,
      ),
    );
  }
  for (const flow of [bootstrap3, noHeaders]) {
    assert.equal(flow.passed, true, JSON.stringify(flow));
    assert.equal(flow.quickViewReplacements.length, 1);
  }
  assert.equal(bootstrap3.quickViewReplacements[0].form, 'Sample Publisher');
  assert.equal(noHeaders.quickViewReplacements[0].status, null);
  assert.equal(unrelated.passed, false);
  assert.equal(unrelated.quickViewReplacements.length, 1);
  assert.match(unrelated.error, /failedRequests/);
  assert.ok(unrelated.failedRequests.some(({ url }) => new URL(url).pathname === '/network-reset'));
  // The hosted page gives the load of a removed iframe up in the same way: recorded 2027-01-01 on a hosted Bootstrap 3
  // site, standard data model. Before that recording this flow was expected to fail.
  assert.equal(missing.passed, true, JSON.stringify(missing));
  assert.equal(missing.quickViewReplacements, undefined);
  assert.deepEqual(
    missing.quickViewRemovals.map(({ classification, status }) => [classification, status]),
    [['page-quick-view-removed', 200]],
  );
  assert.equal(changed.length, 4);
  for (const flow of changed) {
    assert.equal(flow.passed, true, JSON.stringify(flow));
    assert.deepEqual(
      flow.quickViewReplacements.map(({ classification, status }) => [classification, status]),
      [['page-quick-view-reloaded', 200]],
      flow.name,
    );
  }
  for (const flow of refused) {
    assert.equal(flow.passed, false, flow.name);
    assert.equal(flow.quickViewRemovals, undefined, flow.name);
    assert.ok(
      flow.steps.every(({ passed }) => passed),
      JSON.stringify(flow),
    );
    assert.equal(flow.quickViewReplacements, undefined, flow.name);
    assert.match(flow.error, /Runtime observations failed:.*failedRequests/);
  }
  const mutation = refused.find(({ name }) => name === 'mutation');
  assert.ok(mutation.failedRequests.some(({ method, status }) => method === 'POST' && status === 200));
});

test('a reissued quick-view URL keeps its replacement proof when the browser reads its wall clock late for one session', async (t) => {
  const outputDir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-quick-clock-'));
  ownedFixture(t).remove(() => fs.rm(outputDir, { recursive: true, force: true }));
  const { origin: localUrl } = await serveBooks(t);
  // The browser takes each DevTools session's wallTime of a document request on its own. A browser process that loses the
  // processor between two sessions gives the runner's session a later time than Playwright's: 50 ms here. The run
  // keeps the browser runAcceptance launches itself, whose transport this test delays.
  const { launch } = chromium;
  let skewed = 0;
  t.mock.method(chromium, 'launch', async (...args) => {
    const browser = await launch.apply(chromium, args);
    const transport = browser._connection.toImpl(browser)._connection._transport;
    const { onmessage } = transport;
    const seen = new Set();
    transport.onmessage = (message) => {
      if (message.method === 'Network.requestWillBeSent' && message.params.type === 'Document') {
        if (seen.has(message.params.requestId)) {
          message.params.wallTime += 0.05;
          skewed += 1;
        } else seen.add(message.params.requestId);
      }
      onmessage.call(transport, message);
    };
    return browser;
  });
  const result = await runAcceptance({
    localUrl,
    outputDir,
    timeout: ACCEPTANCE_HANG_GUARD_MS,
    flows: [
      {
        name: 'bs3',
        steps: [
          { action: 'navigate', path: '/book/bs3' },
          { action: 'visible', selector: 'button' },
        ],
      },
    ],
  });
  const [flow] = result.flows;
  assert.ok(skewed, 'the runner has its own session');
  assert.equal(flow.passed, true, JSON.stringify(flow));
  assert.equal(flow.quickViewReplacements.length, 1);
});

// @test-kind observation: a hosted Bootstrap 3 quick view frame with a date-time column (2026-12 capture, signed in) loaded crmentityformview.js then crmentityformview-datetime.js, hid the bound text box and showed a formatted, read-only picker box instead of the stored ISO value.
test('a quick view frame with a date-time control loads the date-time script and shows a formatted picker box', async (t) => {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-portal-quick-view-date-'));
  ownedFixture(t).remove(() => fs.rm(directory, { recursive: true, force: true }));
  const { app, pressid } = await simulatorBook(t, directory, new Map(), {
    pressFields: [{ name: 'name' }, { name: 'founded', type: 'datetime-local', label: 'Founded' }],
    press: { founded: '2022-07-17T18:22:00Z' },
  });
  const page = await shared.page(t, { timezoneId: 'UTC' });
  const view = `entityid=${pressid}&entityname=press&entityprimarykeyname=pressid&formname=Publisher%20details&controlid=publisher-view`;
  const response = await page.goto(`${app.url}${QUICK}?${view}`);
  assert.equal(response.status(), 200);
  const html = await response.text();
  assert.match(html, /<input[^>]*id="founded"[^>]*data-ui="datetimepicker"/);
  assert.match(
    html,
    /<script[^>]*src="\/xrm-adx\/js\/crmentityformview\.js"[\s\S]*<script[^>]*src="\/xrm-adx\/js\/(?:BootstrapV5\/)?crmentityformview-datetime\.js"/,
  );
  await page.waitForSelector('#founded + div.datetimepicker', { state: 'attached', timeout: 10000 });
  assert.equal(await page.locator('#founded').evaluate((input) => input.style.display), 'none');
  const shown = await page.locator('#founded_datepicker_description').inputValue();
  assert.ok(shown && !shown.includes('T18:22'), `formatted picker value, got ${JSON.stringify(shown)}`);
  assert.equal(await page.locator('#founded_datepicker_description').getAttribute('readonly'), 'readonly');
});
