// @test-kind contract: a quick view that a page script moves or loads again passes only when the same address completes in its place, or when the script then removes it.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runAcceptance } from '../acceptance-api.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';
import {
  ACCEPTANCE_HANG_GUARD_MS,
  answerAcceptanceStateStub,
  loopbackServer,
  sharedBrowser,
} from './shared-browser.mjs';

const shared = sharedBrowser({ headless: true });
// Gives each site its own process, as the browser of a user does. Playwright does not ask for that by itself.
const isolated = sharedBrowser({ headless: true, args: ['--site-per-process'] });

const QUICK = '/_portal/quickform-template-path/7c1f2f0e-52c7-4c0b-8a35-5b8b7b1f9d10';
const COMPAT = '/xrm-adx/js/crmentityformview.js';
const view = (record) =>
  `${QUICK}?entityid=${record}&entityname=publisher&entityprimarykeyname=publisherid&formname=Publisher&controlid=publisher-view&isprofilepage=false&lang=en-US`;

const MOVE = 'document.body.append(frame);';
const AGAIN = 'frame.src = frame.src;';
// Chromium may ignore a second navigation to the very same URL while the first has no response. The fragment keeps it from
// that and is not part of the address the browser requests.
const AGAIN_UNANSWERED = "frame.src = frame.src.split('#')[0] + '#again-' + performance.now();";
// A second iframe that loads the very same address for the same control.
const TWIN = 'await held(1); const twin = frame.cloneNode(); document.body.append(twin); await held(2);';
const MOVED = 'page-quick-view-moved';
const LOADED_AGAIN = 'page-quick-view-loaded-again';
const REMOVED = 'page-quick-view-removed';
const RELOADED = 'page-quick-view-reloaded';
// As a hosted page does it (recorded 2027-01-01 on a hosted Bootstrap 3 site, standard data model): a script wraps the
// iframe, which moves it, and about 50 ms later removes the container while the second load still runs.
const WRAP = "const cell = document.createElement('div'); frame.before(cell); cell.append(frame);";
const REMOVE_CELL = 'await new Promise((done) => setTimeout(done, 50)); cell.remove();';
const LOADED = "await new Promise((done) => frame.addEventListener('load', done, { once: true }));";
const REFRESHED = 'bound-quick-view-replaced';
// `answers`: how the server answers the quick views of the page in turn. `held` gets no response, `open` a committed
// document whose body never ends. `script` acts once load n is held or open; `refresh()` lets the verified startup
// refresh of the runtime start. `proofs`: the classifications of the given-up loads in turn, none when the flow fails.
// `removals`: the same for loads that end with the removal of the quick view; with `fails` another load fails the flow.
// `each`: every proof names a completed load of its own, otherwise all of them name the last one.
// `failure`: the status and the error of a load that failed for its own reason.
const PAGES = {
  'moved, then refreshed': {
    answers: ['held', 'held', 'full'],
    script: `await held(1); ${MOVE} await held(2); refresh();`,
    proofs: [MOVED, REFRESHED],
  },
  'moved, then refreshed after the commit': {
    answers: ['held', 'open', 'full'],
    script: `await held(1); ${MOVE} await open(2); refresh();`,
    proofs: [MOVED, REFRESHED],
  },
  'moved twice, then refreshed': {
    answers: ['held', 'open', 'held', 'full'],
    script: `await held(1); ${MOVE} await open(2); ${MOVE} await held(3); refresh();`,
    proofs: [MOVED, MOVED, REFRESHED],
  },
  'loaded again': {
    answers: ['held', 'full'],
    script: `await held(1); ${AGAIN_UNANSWERED}`,
    proofs: [LOADED_AGAIN],
  },
  'loaded again after the commit': {
    answers: ['open', 'full'],
    script: `await open(1); ${AGAIN}`,
    proofs: [LOADED_AGAIN],
  },
  'reloaded by its location': {
    answers: ['open', 'full'],
    script: 'await open(1); frame.contentWindow.location.reload();',
    proofs: [LOADED_AGAIN],
  },
  'loaded again twice': {
    answers: ['held', 'open', 'full'],
    script: `await held(1); ${AGAIN_UNANSWERED} await open(2); frame.contentWindow.location.reload();`,
    proofs: [LOADED_AGAIN, LOADED_AGAIN],
  },
  'loaded again, then refreshed': {
    answers: ['held', 'held', 'full'],
    script: `await held(1); ${AGAIN_UNANSWERED} await held(2); refresh();`,
    proofs: [LOADED_AGAIN, REFRESHED],
  },
  'loaded again, then moved': {
    answers: ['open', 'held', 'full'],
    script: `await open(1); ${AGAIN} await held(2); ${MOVE}`,
    proofs: [LOADED_AGAIN, MOVED],
  },
  'moved, then loaded again': {
    answers: ['held', 'open', 'full'],
    script: `await held(1); ${MOVE} await open(2); ${AGAIN}`,
    proofs: [MOVED, LOADED_AGAIN],
  },
  'a row opened and loaded again': {
    answers: ['full', 'open', 'full'],
    script: `await shown; frame.src = '${view('second')}'; await open(2); ${AGAIN}`,
    proofs: [LOADED_AGAIN],
  },
  'a row opened and its dialog rebuilt': {
    answers: ['full', 'held', 'full'],
    script: `await shown; frame.src = '${view('second')}'; await held(2); frame.outerHTML = frame.outerHTML;`,
    proofs: [MOVED],
  },
  // The page gives the frame another address while it loads, as a hosted page does when its script changes the record
  // (recorded 2027-01-01 on a hosted standard Bootstrap 3 site and an enhanced Bootstrap 5 site). Both failed before.
  'loaded again in another language': {
    answers: ['held', 'full'],
    script: "await held(1); frame.src = frame.src.replace('en-US', 'de-DE');",
    proofs: [RELOADED],
  },
  'a row opened and another one instead': {
    answers: ['full', 'held', 'full'],
    script: `await shown; frame.src = '${view('second')}'; await held(2); frame.src = '${view('third')}';`,
    proofs: [RELOADED],
  },
  'two of one address moved together': {
    answers: ['held', 'held', 'full', 'full'],
    script: `${TWIN} const cell = document.createElement('div'); document.body.append(cell); cell.append(frame, twin);`,
    proofs: [MOVED, MOVED],
    each: true,
  },
  'moved, then removed with its container': {
    answers: ['open', 'open'],
    script: `await open(1); ${WRAP} await open(2); ${REMOVE_CELL}`,
    removals: [MOVED, REMOVED],
  },
  'moved, then removed before any answer': {
    answers: ['held', 'held'],
    script: `await held(1); ${WRAP} await held(2); ${REMOVE_CELL}`,
    removals: [MOVED, REMOVED],
  },
  'removed while its document arrives': {
    answers: ['open'],
    script: 'await open(1); frame.remove();',
    removals: [REMOVED],
  },
  'loaded again, then removed': {
    answers: ['open', 'held'],
    script: `await open(1); ${AGAIN} await held(2); frame.remove();`,
    removals: [LOADED_AGAIN, REMOVED],
  },
  'removed beside another quick view that stays': {
    answers: ['held', 'full'],
    script: `await held(1); const other = document.createElement('iframe');
      other.src = '${view('first').replace('controlid=publisher-view', 'controlid=contact-view')}';
      const ready = new Promise((done) => other.addEventListener('load', done, { once: true }));
      document.body.append(other); await ready; frame.remove();`,
    removals: [REMOVED],
  },
  'a row opened and its dialog removed': {
    answers: ['full', 'held'],
    script: `await shown; frame.src = '${view('second')}'; await held(2); frame.remove();`,
    removals: [REMOVED],
  },
  'another record opened, then removed': {
    answers: ['held', 'held'],
    script: `await held(1); frame.src = '${view('second')}'; await held(2); frame.remove();`,
    removals: [REMOVED],
    fails: true,
  },
  // One new frame for two removed ones: nothing tells whose place it took.
  'moved beside one of the same address that is removed': {
    answers: ['held', 'held', 'full'],
    script: `${TWIN} twin.remove(); ${MOVE} ${LOADED}`,
  },
  'removed before one of the same address is moved': {
    answers: ['held', 'held', 'full'],
    script: `${TWIN} frame.remove(); document.body.append(twin);
      await new Promise((done) => twin.addEventListener('load', done, { once: true }));`,
  },
  'emptied, then removed': {
    answers: ['held'],
    script: `await held(1); frame.src = 'about:blank'; ${LOADED} frame.remove();`,
  },
  'replaced by a copy that shows another record': {
    answers: ['held', 'full'],
    script: `await held(1); const copy = frame.cloneNode(); copy.src = '${view('second')}'; frame.replaceWith(copy);
      await new Promise((done) => copy.addEventListener('load', done, { once: true }));`,
  },
  // The browser gives the frame another process, which it reports as a removal with the reason `swap`.
  'sent to another site': {
    answers: ['held'],
    script: `await held(1); frame.src = 'http://localhost:' + location.port + '/left'; ${LOADED}`,
    swap: true,
  },
  'on a page that is left': {
    answers: ['held'],
    script: "await held(1); location.href = '/left'; await new Promise(() => {});",
  },
  'loaded again without success': { answers: ['open', 'failed'], script: `await open(1); ${AGAIN}` },
  'emptied, then loaded again': {
    answers: ['held', 'full'],
    script: `await held(1); const { src } = frame; frame.src = 'about:blank';
      await new Promise((done) => frame.addEventListener('load', done, { once: true })); frame.src = src;`,
  },
  'a row opened and closed': {
    answers: ['full', 'held'],
    script: `await shown; frame.src = '${view('second')}'; await held(2); frame.src = 'about:blank';`,
  },
  'answered with an error, then removed': {
    answers: ['failed-open'],
    script: 'await open(1); frame.remove();',
    failure: [503, 'net::ERR_ABORTED'],
  },
  'not answered at all, then removed': {
    // The browser may ask a second time when a connection ends without an answer.
    answers: ['dropped', 'dropped'],
    script: 'await shown; frame.remove();',
    failure: [undefined, 'net::ERR_EMPTY_RESPONSE'],
  },
};
const NAMES = Object.keys(PAGES);

const page = ({ script }) => `<!doctype html><h1>Order</h1>
<script>
  const commits = [];
  window.openLoad = (n) => (commits[n] ??= Promise.withResolvers());
  const open = (n) => openLoad(n).promise;
  const held = (n) => fetch('/held/' + n);
  let refresh;
  const token = new Promise((resolve) => { refresh = resolve; });
  window.shell = { getTokenDeferred: () => ({ always(callback) { void token.then(callback); } }) };
</script>
<script src="${COMPAT}"></script>
<input id="publisherid" type="hidden" value="first">
<iframe id="publisher-view" class="quickform" data-controlid="publisher-view" data-formname="Publisher"
  data-entityname="publisher" data-entityprimarykeyname="publisherid" data-path="${QUICK}"
  data-lookup-element="publisherid" src="${view('first').replaceAll('&', '&amp;')}"></iframe>
<script>
  const frame = document.querySelector('iframe');
  const shown = new Promise((resolve) => frame.addEventListener('load', resolve, { once: true }));
  (async () => { ${script} document.querySelector('h1').textContent = 'Changed'; })();
</script>`;

async function serveOrders(t) {
  const compat = await fs.readFile(new URL('../lib/crmentityformview-compat.js', import.meta.url));
  let order;
  let count;
  let held;
  const heldLoad = (n) => (held[n] ??= Promise.withResolvers());
  return loopbackServer(t, async (req, res) => {
    const url = new URL(req.url, 'http://order-fixture.invalid');
    const html = (status, body) => res.writeHead(status, { 'content-type': 'text/html' }).end(body);
    if (answerAcceptanceStateStub(url.pathname, res)) return;
    if (url.pathname === COMPAT)
      return res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' }).end(compat);
    if (url.pathname.startsWith('/order/')) {
      order = PAGES[NAMES[Number(url.pathname.split('/').at(-1))]];
      count = 0;
      held = [];
      return html(200, page(order));
    }
    if (url.pathname.startsWith('/held/')) {
      await heldLoad(Number(url.pathname.split('/').at(-1))).promise;
      return res.writeHead(200, { 'content-type': 'text/plain' }).end('held');
    }
    if (url.pathname === '/left') return html(200, '<!doctype html><h1>Changed</h1>');
    if (url.pathname !== QUICK) return res.writeHead(404).end();
    const answer = order.answers[count++];
    if (answer === 'held') return heldLoad(count).resolve();
    if (answer === 'dropped') return res.destroy();
    if (answer === 'open' || answer === 'failed-open')
      return res
        .writeHead(answer === 'open' ? 200 : 503, { 'content-type': 'text/html' })
        .write(`<!doctype html><script>parent.openLoad(${count}).resolve();</script>`);
    return html(
      answer === 'failed' ? 503 : 200,
      `<!doctype html><p id="record">${url.searchParams.get('entityid')}</p>`,
    );
  });
}

const flow = (name) => ({
  name,
  steps: [
    { action: 'navigate', path: '/order/' + NAMES.indexOf(name) },
    { action: 'text', selector: 'h1', value: 'Changed' },
  ],
});

async function runPages(t, names, { browser } = shared) {
  const outputDir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-quick-page-script-'));
  ownedFixture(t).remove(() => fs.rm(outputDir, { recursive: true, force: true }));
  const { origin: localUrl } = await serveOrders(t);
  const { flows } = await runAcceptance({
    browser,
    localUrl,
    outputDir,
    timeout: ACCEPTANCE_HANG_GUARD_MS,
    flows: names.map(flow),
  });
  assert.equal(flows.length, names.length);
  for (const order of flows)
    assert.ok(
      order.steps.every(({ passed }) => passed),
      JSON.stringify(order),
    );
  return flows;
}

const inRequestOrder = (a, b) => a.requestKey - b.requestKey;
const passes = (name) => Boolean(PAGES[name].proofs);

test('a quick view that a page script moves or loads again passes once its address completed in its place', async (t) => {
  for (const order of await runPages(t, NAMES.filter(passes))) {
    assert.equal(order.passed, true, JSON.stringify(order));
    // The browser may report the later of two given-up loads first.
    const proofs = order.quickViewReplacements.toSorted(inRequestOrder);
    assert.deepEqual(
      proofs.map(({ classification }) => classification),
      PAGES[order.name].proofs,
      order.name,
    );
    assert.deepEqual(
      order.failedRequests.toSorted(inRequestOrder).map(({ requestKey, errorText }) => [requestKey, errorText]),
      proofs.map(({ requestKey }) => [requestKey, 'net::ERR_ABORTED']),
      `${order.name}: the aborts stay in the raw list`,
    );
    const { records } = JSON.parse(await fs.readFile(order.browserNetworkFile, 'utf8'));
    const loads = records.filter(({ path: address }) => address.startsWith(QUICK));
    const completed = PAGES[order.name].each ? loads.slice(-proofs.length) : proofs.map(() => loads.at(-1));
    for (const [index, { requestId, replacement }] of proofs.entries()) {
      assert.ok(!completed.some((load) => load.requestId === requestId), order.name);
      assert.equal(
        replacement.requestId,
        completed[index].requestId,
        `${order.name}: every proof names the load that completed`,
      );
      assert.equal(replacement.status, 200);
      assert.equal(Boolean(replacement.compatibilitySha256), PAGES[order.name].proofs.includes(REFRESHED), order.name);
    }
    assert.equal(new Set(proofs.map(({ requestId }) => requestId)).size, proofs.length, order.name);
  }
});

/** Every given-up load has its own proof, and all of them name the frame that the script removed in the end. */
async function checkRemovals(order) {
  const proofs = order.quickViewRemovals.toSorted(inRequestOrder);
  assert.deepEqual(
    proofs.map(({ classification }) => classification),
    PAGES[order.name].removals,
    order.name,
  );
  const last = proofs.at(-1);
  const { frameEvents } = JSON.parse(await fs.readFile(order.browserNetworkFile, 'utf8'));
  const removal = frameEvents.find(({ event, frameId }) => event === 'frameDetached' && frameId === last.frameId);
  for (const proof of proofs) {
    const { form, control, entity, parentFrameId } = proof;
    assert.ok(
      frameEvents.some((row) => row.event === 'frameAttached' && row.parentFrameId === parentFrameId && parentFrameId),
      order.name,
    );
    assert.deepEqual([form, control, entity], ['Publisher', 'publisher-view', 'publisher'], order.name);
    assert.deepEqual(
      proof.removal,
      { requestId: last.requestId, frameId: last.frameId, removedAt: removal.observedAt },
      order.name,
    );
    assert.ok(
      order.failedRequests.some(({ requestKey }) => requestKey === proof.requestKey),
      `${order.name}: the abort stays in the raw list`,
    );
  }
  assert.equal(new Set(proofs.map(({ requestId }) => requestId)).size, proofs.length, order.name);
}

test('a quick view that a page script removes while it loads passes and is recorded', async (t) => {
  const names = NAMES.filter((name) => PAGES[name].removals && !PAGES[name].fails);
  for (const order of await runPages(t, names)) {
    assert.equal(order.passed, true, JSON.stringify(order));
    assert.equal(order.quickViewReplacements, undefined, order.name);
    await checkRemovals(order);
    assert.equal(order.quickViewRemovals.length, order.failedRequests.length, order.name);
  }
});

/** A browser whose pages report that a load failed only after the removal of its frame. */
function removalReportedFirst(browser) {
  const newContext = async (options) => {
    const context = await browser.newContext(options);
    const newPage = context.newPage.bind(context);
    context.newPage = async () => {
      const page = await newPage();
      const on = page.on.bind(page);
      const failed = [];
      page.on = (event, handler) => {
        if (event === 'requestfailed')
          return on(event, (request) => failed.push({ frame: request.frame(), report: () => handler(request) }));
        if (event !== 'framedetached') return on(event, handler);
        return on(event, (frame) => {
          handler(frame);
          for (const load of failed.filter((entry) => entry.frame === frame)) {
            failed.splice(failed.indexOf(load), 1);
            load.report();
          }
        });
      };
      return page;
    };
    return context;
  };
  return new Proxy(browser, {
    get(target, name) {
      if (name === 'newContext') return newContext;
      const value = Reflect.get(target, name, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

// Chromium was only seen to report the failure first (560 given-up loads, held, open and answered, with and without a
// process per site), so the test delivers the two events in the other order.
test('a given-up quick view has the same proof when the removal of its frame is reported before its failure', async (t) => {
  const names = [
    'a row opened and its dialog rebuilt',
    'removed while its document arrives',
    'moved, then removed with its container',
    'moved, then removed before any answer',
  ];
  for (const order of await runPages(t, names, { browser: removalReportedFirst(shared.browser) })) {
    assert.equal(order.passed, true, JSON.stringify(order));
    const { proofs, removals } = PAGES[order.name];
    assert.deepEqual(
      (order.quickViewReplacements ?? order.quickViewRemovals)
        .toSorted(inRequestOrder)
        .map(({ classification }) => classification),
      proofs ?? removals,
      order.name,
    );
    // The removal released the request before its failure arrived.
    assert.equal(order.navigationCancelledRequests.length, order.failedRequests.length, order.name);
  }
});

test('a given-up quick view that neither completed in its place nor was only removed fails the flow', async (t) => {
  const names = NAMES.filter((name) => {
    const { proofs, removals, fails, failure, swap } = PAGES[name];
    return fails || !(proofs || removals || failure || swap);
  });
  for (const order of await runPages(t, names)) {
    assert.equal(order.passed, false, order.name);
    assert.equal(order.quickViewReplacements, undefined, order.name);
    assert.match(order.error, /Runtime observations failed:.*failedRequests/, order.name);
    const aborted = order.failedRequests.filter(({ url }) => new URL(url).pathname === QUICK);
    assert.equal(aborted.at(0)?.errorText, 'net::ERR_ABORTED', order.name);
    if (PAGES[order.name].removals) await checkRemovals(order);
    else assert.equal(order.quickViewRemovals, undefined, order.name);
  }
});

test('a quick view whose frame got another process was not removed by the page and fails the flow', async (t) => {
  const [order] = await runPages(t, ['sent to another site'], isolated);
  const { frameEvents } = JSON.parse(await fs.readFile(order.browserNetworkFile, 'utf8'));
  assert.ok(
    frameEvents.some(({ event, reason }) => event === 'frameDetached' && reason === 'swap'),
    JSON.stringify(frameEvents),
  );
  assert.equal(order.passed, false);
  assert.match(order.error, /Runtime observations failed:.*failedRequests/);
  assert.equal(order.quickViewRemovals, undefined);
});

test('a quick view that failed for its own reason fails the flow also when its frame is removed afterwards', async (t) => {
  for (const order of await runPages(
    t,
    NAMES.filter((name) => PAGES[name].failure),
  )) {
    assert.equal(order.passed, false, order.name);
    assert.match(order.error, /Runtime observations failed:.*failedRequests/, order.name);
    assert.deepEqual(
      order.failedRequests.map(({ status, errorText }) => [status, errorText]),
      [PAGES[order.name].failure],
      order.name,
    );
    assert.equal(order.navigationCancelledRequests, undefined, `${order.name}: the removal explains nothing`);
    assert.equal(order.quickViewReplacements, undefined, order.name);
    assert.equal(order.quickViewRemovals, undefined, order.name);
  }
});
