// @test-kind contract: a page's own reload of a loading quick view passes only by opt-in and with a completed successor.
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
  return loopbackServer(t, async (req, res) => {
    const url = new URL(req.url, 'http://order-fixture.invalid');
    const html = (status, body) => res.writeHead(status, { 'content-type': 'text/html' }).end(body);
    if (answerAcceptanceStateStub(url.pathname, res)) return;
    if (url.pathname.startsWith('/order/')) {
      held = Promise.withResolvers();
      return html(200, orderPage(url.pathname.split('/').at(-1)));
    }
    if (url.pathname === '/first-view-held') {
      await held.promise;
      return res.writeHead(200, { 'content-type': 'text/plain' }).end('held');
    }
    if (url.pathname !== QUICK) return res.writeHead(404).end();
    const record = url.searchParams.get('entityid');
    if (record === 'first') return held.resolve();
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

test('a page script that changes a loading quick view passes by opt-in and is recorded', async (t) => {
  const { flows } = await runFlows(t, [flow('record', { allowQuickViewReloads: true })]);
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

test('without the option, and without a completed reload of the same control, the abort fails the flow', async (t) => {
  const accept = { allowQuickViewReloads: true };
  const { flows } = await runFlows(t, [
    flow('record'),
    flow('gone', accept),
    flow('control', accept),
    flow('unavailable', accept),
  ]);
  assert.equal(flows.length, 4);
  for (const order of flows) {
    assert.ok(
      order.steps.every(({ passed }) => passed),
      JSON.stringify(order),
    );
    assert.equal(order.passed, false, order.name);
    assert.equal(order.quickViewReplacements, undefined, order.name);
    assert.match(order.error, /Runtime observations failed:.*failedRequests/);
  }
});
