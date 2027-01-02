// @test-kind contract: a page's own change of a loading quick view passes only with a completed successor in the same frame; a moved one passes when the same address completes in its place, a removed one when nothing takes it.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runAcceptance } from '../acceptance-api.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';
import { ACCEPTANCE_HANG_GUARD_MS, answerAcceptanceStateStub, loopbackServer } from './shared-browser.mjs';

const QUICK = '/_portal/quickform-template-path/7c1f2f0e-52c7-4c0b-8a35-5b8b7b1f9d10';
const view = (record, control = 'publisher-view') =>
  `${QUICK}?entityid=${record}&entityname=publisher&entityprimarykeyname=publisherid&formname=Publisher&controlid=${control}`;
// What the page's script does with the frame while the first quick view has no response yet.
const CHANGES = {
  record: `frame.src = '${view('second')}';`,
  gone: "frame.src = 'about:blank';",
  control: `frame.src = '${view('second', 'other-view')}';`,
  unavailable: `frame.src = '${view('unavailable')}';`,
  moved: 'document.body.append(frame);',
  'moved-while-body-arrives': 'document.body.append(frame);',
  removed: 'frame.remove();',
  redirected: `frame.src = '${view('redirected')}';`,
  // The first load has its answer before the script changes the address.
  answered: `frame.src = '${view('second')}';`,
  // The record changes and completes; a second quick view is given up with nothing after it.
  'another-frame': `frame.src = '${view('second')}';
    fetch('/other-view-held').then(() => { document.getElementById('other-view').src = 'about:blank'; });
    const twin = frame.cloneNode(); twin.id = 'other-view'; twin.src = '${view('held', 'other-view')}'; document.body.append(twin);`,
  // The page's own read of a quick view address is not a load of the frame.
  fetched: `frame.src = '${view('second')}'; const stop = new AbortController();
    fetch('${view('held')}', { signal: stop.signal }).catch(() => {});
    fetch('/other-view-held').then(() => stop.abort());`,
};

const orderPage = (variant) => `<!doctype html><h1>Order</h1>
<iframe id="publisher-view" src="${view('first').replaceAll('&', '&amp;')}"></iframe>
<script>
  const frame = document.querySelector('iframe');
  // Answered once the server holds the first request of the frame, so the change always meets a load in flight.
  fetch('/first-view-held').then(() => {
    ${CHANGES[variant]}
    document.querySelector('h1').textContent = 'Changed';
  });
</script>`;

/** Never answers the first quick view of a page; the browser gives it up when the script changes the frame. */
async function serveOrders(t) {
  let held = Promise.withResolvers();
  let other = Promise.withResolvers();
  let order;
  let answered = 0;
  return loopbackServer(t, async (req, res) => {
    const url = new URL(req.url, 'http://order-fixture.invalid');
    const html = (status, body) => res.writeHead(status, { 'content-type': 'text/html' }).end(body);
    if (answerAcceptanceStateStub(url.pathname, res)) return;
    if (url.pathname.startsWith('/order/')) {
      held = Promise.withResolvers();
      other = Promise.withResolvers();
      order = url.pathname.split('/').at(-1);
      answered = 0;
      return html(200, orderPage(order));
    }
    if (url.pathname === '/first-view-held') {
      await held.promise;
      return res.writeHead(200, { 'content-type': 'text/plain' }).end('held');
    }
    if (url.pathname === '/other-view-held') {
      await other.promise;
      return res.writeHead(200, { 'content-type': 'text/plain' }).end('held');
    }
    if (url.pathname === '/left') return html(200, '<!doctype html><p>left</p>');
    if (url.pathname !== QUICK) return res.writeHead(404).end();
    const record = url.searchParams.get('entityid');
    if (record === 'held') return other.resolve();
    if (record === 'redirected') return res.writeHead(302, { location: '/left' }).end();
    if (record === 'first' && answered++ === 0) {
      if (order === 'moved-while-body-arrives' || order === 'answered')
        res.writeHead(200, { 'content-type': 'text/html' }).write('<!doctype html><p>first');
      return held.resolve();
    }
    return html(record === 'unavailable' ? 503 : 200, `<!doctype html><p id="record">${record}</p>`);
  });
}

const flow = (variant, options) => ({
  name: variant,
  ...options,
  steps: [
    { action: 'navigate', path: '/order/' + variant },
    { action: 'text', selector: 'h1', value: 'Changed' },
  ],
});

async function runFlows(t, flows) {
  const outputDir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-quick-reload-'));
  ownedFixture(t).remove(() => fs.rm(outputDir, { recursive: true, force: true }));
  const { origin: localUrl } = await serveOrders(t);
  return runAcceptance({ localUrl, outputDir, timeout: ACCEPTANCE_HANG_GUARD_MS, flows });
}

// A hosted page gives the load up in the same way and then shows the new record: recorded 2027-01-01 on a hosted
// standard Bootstrap 3 site and an enhanced Bootstrap 5 site. Before that recording this needed an option.
test('a page script that changes a loading quick view passes and is recorded', async (t) => {
  const { flows } = await runFlows(t, [flow('record')]);
  const [order] = flows;
  assert.equal(order.passed, true, JSON.stringify(order));
  assert.equal(order.quickViewReplacements.length, 1);
  const [proof] = order.quickViewReplacements;
  assert.equal(proof.classification, 'page-quick-view-reloaded');
  assert.equal(proof.control, 'publisher-view');
  assert.equal(proof.record, 'first');
  assert.equal(proof.replacement.record, 'second');
  assert.equal(proof.replacement.status, 200);
  assert.notEqual(proof.loaderId, proof.replacement.loaderId);
  assert.ok(
    order.failedRequests.some(
      ({ requestKey, errorText }) => requestKey === proof.requestKey && errorText === 'net::ERR_ABORTED',
    ),
    'the abort stays in the raw list',
  );
});

test('a load that had its 200 answer passes like one without an answer', async (t) => {
  const { flows } = await runFlows(t, [flow('answered')]);
  const [order] = flows;
  assert.equal(order.passed, true, JSON.stringify(order));
  assert.deepEqual(
    order.quickViewReplacements.map(({ classification, status }) => [classification, status]),
    [['page-quick-view-reloaded', 200]],
  );
});

test('a given-up quick view without a completed successor in its frame still fails the flow', async (t) => {
  const { flows } = await runFlows(
    t,
    ['gone', 'control', 'unavailable', 'redirected', 'another-frame', 'fetched'].map((name) => flow(name)),
  );
  assert.equal(flows.length, 6);
  for (const order of flows) {
    assert.ok(
      order.steps.every(({ passed }) => passed),
      JSON.stringify(order),
    );
    assert.equal(order.passed, false, order.name);
    assert.match(order.error, /Runtime observations failed:.*failedRequests/, order.name);
    // Only the load that the record change of the first frame gave up is proven.
    const proofs = ['another-frame', 'fetched'].includes(order.name) ? ['publisher-view'] : [];
    assert.deepEqual(
      (order.quickViewReplacements ?? []).map(({ control }) => control),
      proofs,
      order.name,
    );
  }
});

test('a quick view whose iframe the page moves or removes while it loads passes, each with its own record', async (t) => {
  const { flows } = await runFlows(t, [flow('moved'), flow('moved-while-body-arrives'), flow('removed')]);
  for (const order of flows.slice(0, 2)) {
    assert.equal(order.passed, true, JSON.stringify(order));
    const [proof] = order.quickViewReplacements;
    assert.equal(order.quickViewReplacements.length, 1);
    assert.equal(proof.classification, 'page-quick-view-moved');
    assert.equal(proof.record, 'first');
    assert.equal(proof.replacement.status, 200);
    assert.notEqual(proof.frameId, proof.replacement.frameId);
  }
  // The hosted page gives the load up in the same way and shows nothing in its place: recorded 2027-01-01 on a hosted
  // Bootstrap 3 site, standard data model. Before that recording this flow was expected to fail.
  const [, , removed] = flows;
  assert.equal(removed.passed, true, JSON.stringify(removed));
  assert.equal(removed.quickViewReplacements, undefined);
  assert.deepEqual(
    removed.quickViewRemovals.map(({ classification, record }) => [classification, record]),
    [['page-quick-view-removed', 'first']],
  );
});
