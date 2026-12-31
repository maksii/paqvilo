// @test-kind contract: request interception answers every paused request, installs and releases its DevTools settings per tab, and reports target failures
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { interceptOrigin, interceptOrigins, MAX_ANSWER_BYTES } from '../lense/intercept.mjs';
import { createInspectionProvenanceTransport } from '../lense/inspection-provenance-transport.mjs';
import { OverlaySession } from '../lense/session.mjs';
import { fakeBrowser, pausedAnswers } from './fake-browser.mjs';
import { createFixture, SITE } from './fixture.mjs';
import { liveTimers } from './helpers/live-timers.mjs';

const INTERCEPT = import.meta.resolve('../lense/intercept.mjs');

const ORIGIN = 'https://portal.example.com';
const URL = `${ORIGIN}/form`;
const pause = (tab, extra = {}, request = {}) =>
  tab.cdp.emit('Fetch.requestPaused', {
    requestId: 'paused',
    frameId: 'main',
    resourceType: 'Document',
    ...extra,
    request: { url: URL, method: 'POST', headers: {}, ...request },
  });

test('attachment setup runs before Fetch and disposes its own hooks on target release', async () => {
  const fake = fakeBrowser(),
    tab = fake.openTab();
  let cleaned = 0;
  const detach = await interceptOrigin(fake.context, ORIGIN, (route) => route.fallback(), {
    onAttach: async ({ cdp, configure, page }) => {
      assert.equal(page, tab.page);
      assert.equal(
        fake.sent.some(({ method }) => method === 'Fetch.enable'),
        false,
      );
      await configure('Page.addScriptToEvaluateOnNewDocument', { source: '/* owned test bootstrap */' });
      cdp.on('Runtime.executionContextCreated', () => {});
      return () => {
        cleaned++;
        cdp.removeAllListeners('Runtime.executionContextCreated');
      };
    },
  });
  await detach();
  await detach();
  assert.equal(cleaned, 1);
  assert.equal(tab.cdp.listenerCount('Runtime.executionContextCreated'), 0);
});

test('draft tracking survives a document replaced while its initialization is registered', async () => {
  const fake = fakeBrowser(),
    tab = fake.openTab();
  const registered = Promise.withResolvers(),
    navigation = Promise.withResolvers();
  const send = tab.cdp.send;
  let replaced = false,
    registration;
  tab.cdp.send = async (method, params) => {
    if (method === 'Page.addScriptToEvaluateOnNewDocument') {
      registration = params;
      registered.resolve();
      await navigation.promise;
      replaced = true;
      return { identifier: 'navigation-safe-draft' };
    }
    if (method === 'Runtime.evaluate' && replaced && params.expression.includes('installLateDraftTracker'))
      throw new Error('Protocol error (Runtime.evaluate): Inspected target navigated or closed');
    return send(method, params);
  };
  const opening = interceptOrigin(fake.context, ORIGIN, (route) => route.fallback());
  await registered.promise;
  navigation.resolve();
  const detach = await opening;
  assert.equal(registration.runImmediately, true, 'the existing document receives the tracker during registration');
  assert.ok(
    fake.sent.some(({ method }) => method === 'Fetch.enable'),
    'the new document retains interception',
  );
  await detach();
  assert.ok(
    fake.sent.some(
      (item) =>
        item.method === 'Page.removeScriptToEvaluateOnNewDocument' && item.identifier === 'navigation-safe-draft',
    ),
  );
  assert.ok(fake.sent.some((item) => item.method === 'Runtime.removeBinding'));
  assert.equal(tab.cdp.listenerCount('Runtime.bindingCalled'), 0);
});

test('a failed draft registration on a live target still fails interception and releases its binding', async () => {
  const fake = fakeBrowser(),
    tab = fake.openTab();
  const send = tab.cdp.send;
  tab.cdp.send = async (method, params) => {
    if (method === 'Page.addScriptToEvaluateOnNewDocument') throw new Error('fixture target registration rejected');
    return send(method, params);
  };
  await assert.rejects(
    interceptOrigin(fake.context, ORIGIN, (route) => route.fallback()),
    /fixture target registration rejected/,
  );
  assert.ok(fake.sent.some(({ method }) => method === 'Runtime.removeBinding'));
  assert.equal(tab.cdp.listenerCount('Runtime.bindingCalled'), 0);
  assert.equal(tab.page.listenerCount('close'), 0);
});

test('an initial blank DOMContentLoaded leaves late admission available for an escaped portal document', async () => {
  const fake = fakeBrowser(),
    tab = fake.openTab();
  const detach = await interceptOrigin(fake.context, ORIGIN, (route) => route.fallback());
  tab.page.emit('domcontentloaded');
  await setImmediate();
  assert.equal(tab.page.reloads, 0);
  assert.equal(tab.page.listenerCount('domcontentloaded'), 1, 'a blank document cannot consume portal admission');
  tab.page.url = () => ORIGIN + '/escaped';
  tab.page.emit('domcontentloaded');
  await setImmediate();
  assert.equal(tab.page.reloads, 1, 'the later unobserved portal document is repaired');
  tab.page.emit('domcontentloaded');
  await setImmediate();
  assert.equal(tab.page.reloads, 1, 'one completed repair is not replayed');
  await detach();
  assert.equal(tab.page.listenerCount('domcontentloaded'), 0);
});

test('a DOMContentLoaded received during an obsolete capture admits the latest unobserved document', async () => {
  const fake = fakeBrowser(),
    tab = fake.openTab(ORIGIN + '/first');
  const held = Promise.withResolvers(),
    entered = Promise.withResolvers();
  const send = tab.cdp.send;
  let frames = 0;
  tab.cdp.send = async (method, params) => {
    const result = await send(method, params);
    if (method === 'Page.getFrameTree' && ++frames === 2) {
      entered.resolve();
      await held.promise;
    }
    return result;
  };
  const opening = interceptOrigin(fake.context, ORIGIN, (route) => route.fallback());
  await entered.promise;
  tab.page.url = () => ORIGIN + '/second';
  tab.page.emit('domcontentloaded');
  held.resolve();
  const detach = await opening;
  assert.equal(tab.page.reloads, 1, 'an obsolete capture is not evidence of an intercepted current document');
  tab.page.emit('domcontentloaded');
  await setImmediate();
  assert.equal(tab.page.reloads, 1);
  await detach();
});

test('an intercepted main request supersedes late repair while its cancellation binding is refreshed', async (t) => {
  const fake = fakeBrowser(),
    tab = fake.openTab(ORIGIN + '/old');
  const entered = Promise.withResolvers(),
    refreshGate = Promise.withResolvers(),
    routeEntered = Promise.withResolvers(),
    routeGate = Promise.withResolvers(),
    answered = Promise.withResolvers();
  const send = tab.cdp.send;
  let bindings = 0,
    detach;
  tab.cdp.send = async (method, params) => {
    const result = await send(method, params);
    if (method === 'Runtime.addBinding' && ++bindings === 2) {
      entered.resolve();
      await refreshGate.promise;
    }
    return result;
  };
  const opening = interceptOrigin(fake.context, ORIGIN, async (route) => {
    routeEntered.resolve();
    await routeGate.promise;
    await route.fulfill({ body: 'new document' });
    answered.resolve();
  });
  t.after(async () => {
    refreshGate.resolve();
    routeGate.resolve();
    await (detach ?? (await opening))();
  });
  await entered.promise;
  tab.pause('new-navigation', ORIGIN + '/new', { type: 'Document' });
  await routeEntered.promise;
  refreshGate.resolve();
  detach = await opening;
  assert.equal(tab.page.reloads, 0, 'the old document cannot replace the intercepted pending navigation');
  assert.deepEqual(fake.answers('new-navigation'), [], 'the newer response remains deliberately held');
  routeGate.resolve();
  await answered.promise;
  assert.equal(fake.answers('new-navigation').length, 1);
  assert.equal(fake.answers('new-navigation')[0].method, 'Fetch.fulfillRequest');
  assert.equal(Buffer.from(fake.answers('new-navigation')[0].body, 'base64').toString(), 'new document');
});

test('draft cancellation bindings are bounded and removed after normal or failed setup', async () => {
  for (const fail of [false, true]) {
    const fake = fakeBrowser(),
      tab = fake.openTab(),
      errors = [];
    const send = tab.cdp.send;
    tab.cdp.send = async (method, params) => {
      if (fail && method === 'Fetch.enable') throw new Error('fixture setup failure');
      const result = await send(method, params);
      return method === 'Page.addScriptToEvaluateOnNewDocument' ? { identifier: 'owned-draft-script' } : result;
    };
    const opening = interceptOrigin(fake.context, ORIGIN, (route) => route.fallback(), {
      onError: (error) => errors.push(error),
    });
    if (fail) await assert.rejects(opening, /fixture setup failure/);
    else {
      const detach = await opening;
      const name = fake.sent.find((item) => item.method === 'Runtime.addBinding').name;
      tab.page.url = () => ORIGIN + '/form';
      tab.cdp.emit('Runtime.bindingCalled', { name, payload: 'cancelled' });
      tab.cdp.emit('Runtime.bindingCalled', { name, payload: 'cancelled' });
      assert.equal(errors.length, 1, 'one owned repair can emit at most one cancellation warning');
      assert.equal(errors[0].code, 'reload_required');
      await detach();
    }
    const name = fake.sent.find((item) => item.method === 'Runtime.addBinding').name;
    assert.equal(tab.cdp.listenerCount('Runtime.bindingCalled'), 0);
    assert.ok(fake.sent.some((item) => item.method === 'Runtime.removeBinding' && item.name === name));
    assert.ok(
      fake.sent.some(
        (item) =>
          item.method === 'Page.removeScriptToEvaluateOnNewDocument' && item.identifier === 'owned-draft-script',
      ),
    );
  }
});

/**
 * A tab whose late repair is reloading; `cancelled` is what the page's draft tracker reports when asked, once `answer`
 * settles. With `repairRefused` the repair call is refused after the page has run it.
 */
async function reloadingRepair({ cancelled, answer, repairRefused = false }) {
  const fake = fakeBrowser(),
    tab = fake.openTab(ORIGIN + '/form'),
    errors = [];
  const send = tab.cdp.send;
  tab.cdp.send = async (method, params) => {
    const result = await send(method, params);
    if (method === 'Runtime.evaluate' && params.expression.includes('cancelled')) {
      await answer;
      return { result: { value: cancelled } };
    }
    if (repairRefused && method === 'Runtime.callFunctionOn') throw new Error('Invented lost execution context');
    return result;
  };
  const detach = await interceptOrigin(fake.context, ORIGIN, (route) => route.fallback(), {
    onError: (error) => errors.push(error),
  });
  assert.equal(tab.page.reloads, 1, 'the late document repair ran in the page');
  const reads = () =>
    fake.sent.filter((item) => item.method === 'Runtime.evaluate' && item.expression.includes('cancelled'));
  const name = fake.sent.findLast((item) => item.method === 'Runtime.addBinding').name;
  return { tab, errors, detach, reads, name };
}

test('a cancelled repair whose notification is lost is read when the repair stops loading', async () => {
  const { tab, errors, detach, reads, name } = await reloadingRepair({ cancelled: true });
  // No Runtime.bindingCalled arrives: Chromium dropped it while the session moved between documents.
  tab.cdp.emit('Page.frameStoppedLoading', { frameId: 'main' });
  await setImmediate();
  assert.equal(reads().length, 1);
  assert.deepEqual(
    errors.map((error) => error.code),
    ['reload_required'],
  );
  // A restored main context, a late notification and another stop report nothing more.
  tab.cdp.emit('Runtime.executionContextCreated', {
    context: { id: 7, auxData: { frameId: 'main', isDefault: true } },
  });
  tab.cdp.emit('Runtime.bindingCalled', { name, payload: 'cancelled' });
  tab.cdp.emit('Page.frameStoppedLoading', { frameId: 'main' });
  await setImmediate();
  assert.equal(errors.length, 1, 'exactly one reload warning');
  await detach();
});

test('a restored main context reads a cancelled repair; subframes and other worlds do not', async () => {
  const { tab, errors, detach, reads } = await reloadingRepair({ cancelled: true });
  tab.cdp.emit('Page.frameStoppedLoading', { frameId: 'child' });
  tab.cdp.emit('Runtime.executionContextCreated', {
    context: { id: 8, auxData: { frameId: 'main', isDefault: false } },
  });
  await setImmediate();
  assert.equal(reads().length, 0);
  tab.cdp.emit('Runtime.executionContextCreated', {
    context: { id: 9, auxData: { frameId: 'main', isDefault: true } },
  });
  await setImmediate();
  assert.deepEqual(
    errors.map((error) => error.code),
    ['reload_required'],
  );
  await detach();
});

test('a repair that was not cancelled, or whose document committed, reports no warning', async () => {
  const { tab, errors, detach, reads } = await reloadingRepair({ cancelled: false });
  tab.cdp.emit('Page.frameStoppedLoading', { frameId: 'main' });
  await setImmediate();
  assert.equal(reads().length, 1);
  tab.cdp.emit('Page.frameNavigated', { frame: { id: 'main', loaderId: 'repaired' } });
  tab.cdp.emit('Page.frameStoppedLoading', { frameId: 'main' });
  await setImmediate();
  assert.equal(reads().length, 1, 'the committed document replaced the tracker of the repaired one');
  assert.deepEqual(errors, []);
  await detach();
  assert.equal(tab.cdp.listenerCount('Page.frameStoppedLoading'), 0);
  assert.equal(tab.cdp.listenerCount('Runtime.executionContextCreated'), 0);
  assert.equal(tab.cdp.listenerCount('Page.frameNavigated'), 0);
});

test('a cancellation answered after the repaired document committed reports no warning', async () => {
  const answer = Promise.withResolvers();
  const { tab, errors, detach, reads, name } = await reloadingRepair({ cancelled: true, answer: answer.promise });
  tab.cdp.emit('Page.frameStoppedLoading', { frameId: 'main' });
  await setImmediate();
  assert.equal(reads().length, 1, 'the read is in flight');
  tab.cdp.emit('Page.frameNavigated', { frame: { id: 'main', loaderId: 'repaired' } });
  // Both channels can still deliver the old document's cancellation after the commit.
  tab.cdp.emit('Runtime.bindingCalled', { name, payload: 'cancelled' });
  answer.resolve();
  await setImmediate();
  assert.deepEqual(errors, []);
  await detach();
});

test('a refused repair call and its cancelled document report one warning', async () => {
  const { tab, errors, detach } = await reloadingRepair({ cancelled: true, repairRefused: true });
  assert.deepEqual(
    errors.map((error) => error.code),
    ['reload_required'],
    'the refused call of a current document asks for a reload',
  );
  tab.cdp.emit('Page.frameStoppedLoading', { frameId: 'main' });
  await setImmediate();
  assert.equal(errors.length, 1, 'exactly one reload warning');
  await detach();
});

test('a refusal that arrives while the tab is released is not reported as a tab failure', async () => {
  const fake = fakeBrowser(),
    tab = fake.openTab(),
    errors = [];
  const send = tab.cdp.send,
    refusal = Promise.withResolvers(),
    sent = Promise.withResolvers();
  tab.cdp.send = async (name, params) => {
    const result = await send(name, params);
    if (name !== 'Fetch.fulfillRequest') return result;
    sent.resolve();
    await refusal.promise;
    throw new Error('Invented refusal during release');
  };
  const answered = Promise.withResolvers();
  const detach = await interceptOrigin(
    fake.context,
    ORIGIN,
    async (route) => answered.resolve(await route.fulfill({ body: '<p>Invented</p>' })),
    { onError: (error) => errors.push(error) },
  );
  pause(tab);
  await sent.promise;
  const releasing = detach();
  refusal.resolve();
  assert.equal(await answered.promise, false);
  await releasing;
  assert.ok(fake.answers('paused').some((answer) => answer.method === 'Fetch.failRequest'));
  assert.deepEqual(errors, []);
});

test('a refused answer for a request that still exists fails it and reports the refusal', async () => {
  for (const method of ['Fetch.fulfillRequest', 'Fetch.continueRequest']) {
    const fake = fakeBrowser(),
      tab = fake.openTab(),
      errors = [],
      published = [];
    const send = tab.cdp.send;
    tab.cdp.send = (name, params) =>
      name === method
        ? send(name, params).then(() => Promise.reject(new Error('Invented invalid header')))
        : send(name, params);
    const answered = Promise.withResolvers();
    const detach = await interceptOrigin(
      fake.context,
      ORIGIN,
      async (route) => {
        answered.resolve(
          await (method === 'Fetch.fulfillRequest'
            ? route.fulfill({ body: '<p>Invented</p>', provenance: { proofId: 'invented' } })
            : route.fallback()),
        );
      },
      {
        onError: (error) => errors.push(error),
        onAttach: () => ({ publishProvenance: (_event, proof) => published.push(proof) }),
      },
    );
    pause(tab);
    assert.equal(await answered.promise, false);
    assert.deepEqual(
      fake.answers('paused').map((answer) => [answer.method, answer.errorReason]),
      [
        [method, undefined],
        ['Fetch.failRequest', 'Failed'],
      ],
      'the request is not left paused',
    );
    assert.equal(errors.length, 1);
    assert.equal(errors[0].phase, method);
    assert.match(errors[0].message, /refused .*Invented invalid header.*was failed/);
    assert.equal(errors[0].message.includes(ORIGIN.slice('https://'.length)), false, 'the report names no address');
    assert.deepEqual(published, [], 'a refused fulfillment publishes no proof even though its request still existed');
    await detach();
  }
});

test('only acknowledged fulfillments publish a proof; cancellation and protocol rejection never publish', async () => {
  for (const outcome of ['acknowledged', 'rejected', 'aborted']) {
    const fake = fakeBrowser(),
      tab = fake.openTab(),
      published = [];
    const nativeSend = tab.cdp.send;
    // A cancelled navigation no longer exists, so the browser refuses every answer for it.
    tab.cdp.send = (method, params) =>
      method.startsWith('Fetch.') && method !== 'Fetch.enable' && outcome === 'rejected'
        ? Promise.reject(new Error('Invented navigation cancellation'))
        : nativeSend(method, params);
    const acknowledgments = [];
    const detach = await interceptOrigin(
      fake.context,
      ORIGIN,
      async (route) => {
        if (outcome === 'aborted') await route.abort();
        acknowledgments.push(await route.fulfill({ body: '<p>Invented</p>', provenance: { proofId: 'invented' } }));
      },
      { onAttach: () => ({ publishProvenance: (_event, proof) => published.push(proof) }) },
    );
    pause(tab);
    await setImmediate();
    assert.deepEqual(acknowledgments, [outcome === 'acknowledged']);
    assert.equal(published.length, outcome === 'acknowledged' ? 1 : 0);
    await detach();
  }
});

test('page ownership is admitted before attaching CDP or changing cache and CSP', async () => {
  const b = fakeBrowser(),
    user = b.openTab(`${ORIGIN}/existing`),
    owned = b.openTab();
  let attachments = 0;
  const attach = b.context.newCDPSession;
  b.context.newCDPSession = async (page) => {
    attachments++;
    assert.equal(page, owned.page);
    return attach(page);
  };
  const dispose = await interceptOrigin(b.context, ORIGIN, async (route) => route.fallback(), {
    ownsPage: (page) => page === owned.page,
    bypassCSP: true,
  });
  b.context.emit('page', b.openTab(`${ORIGIN}/user-popup`).page);
  b.context.emit('page', user.page);
  await setImmediate();
  assert.equal(attachments, 1);
  assert.equal(user.cdp.listenerCount('Fetch.requestPaused'), 0);
  assert.equal(
    b.sent.filter((command) => command.method === 'Network.setCacheDisabled' && command.cacheDisabled).length,
    1,
  );
  assert.equal(
    b.sent.filter((command) => command.method === 'Network.setBypassServiceWorker' && command.bypass).length,
    1,
  );
  await dispose();
  assert.equal(owned.cdp.listenerCount('Fetch.requestPaused'), 0);
  assert.equal(b.context.listenerCount('page'), 0);
  assert.equal(
    b.sent.filter((command) => command.method === 'Network.setBypassServiceWorker' && command.bypass === false).length,
    1,
  );
});

test('all configured origins share one interceptor and foreign origins pass through', async () => {
  const b = fakeBrowser();
  const tab = b.openTab();
  const other = 'https://second.example.com';
  const seen = [];
  const dispose = await interceptOrigins(b.context, [ORIGIN, other, `${ORIGIN}/`], async (route) => {
    seen.push(route.request().url());
    await route.fulfill({ body: 'local' });
  });
  try {
    const enabled = b.sent.filter((s) => s.method === 'Fetch.enable');
    assert.equal(enabled.length, 1);
    assert.deepEqual(enabled[0].patterns, [{ urlPattern: `${ORIGIN}/*` }, { urlPattern: `${other}/*` }]);
    for (const [i, url] of [`${ORIGIN}/first`, `${other}/second`, `${other}.foreign.example/third`].entries()) {
      pause(tab, { requestId: `multi-${i}` }, { url, method: 'GET' });
      await setImmediate();
    }
    assert.deepEqual(seen, [`${ORIGIN}/first`, `${other}/second`]);
    assert.equal(b.answers('multi-0')[0].method, 'Fetch.fulfillRequest');
    assert.equal(b.answers('multi-1')[0].method, 'Fetch.fulfillRequest');
    assert.equal(b.answers('multi-2')[0].method, 'Fetch.continueRequest');
  } finally {
    await dispose();
  }
  assert.equal(b.sent.filter((s) => s.method === 'Fetch.disable').length, 1);
});

test('interception and popup reload require the exact origin', async () => {
  const b = fakeBrowser();
  const tab = b.openTab(`${ORIGIN}.other.example/form`);
  let handled = 0;
  await interceptOrigin(b.context, `${ORIGIN}/`, async () => handled++);
  assert.equal(tab.page.reloads, 0);
  pause(tab, {}, { url: `${ORIGIN}.other.example/form` });
  await setImmediate();
  assert.equal(handled, 0);
  assert.equal(b.answers('paused')[0].method, 'Fetch.continueRequest');
});

test('a page announced twice gets one interception session', async () => {
  const b = fakeBrowser();
  const tab = b.openTab();
  await interceptOrigin(b.context, ORIGIN, async () => {});
  b.context.emit('page', tab.page);
  await setImmediate();
  assert.equal(b.sent.filter((s) => s.method === 'Fetch.enable').length, 1);
});

test('binary postDataEntries are replayed without UTF-8 corruption', async () => {
  const b = fakeBrowser({ [URL]: { body: 'done' } });
  const tab = b.openTab();
  await interceptOrigin(b.context, ORIGIN, async (route) => route.fulfill({ response: await route.fetch() }));
  const bytes = Buffer.from([0xff, 0x00, 0x80, 0x31]);
  pause(
    tab,
    {},
    {
      hasPostData: true,
      postData: 'incorrect text',
      postDataEntries: [
        { bytes: bytes.subarray(0, 2).toString('base64') },
        { bytes: bytes.subarray(2).toString('base64') },
      ],
    },
  );
  await setImmediate();
  assert.deepEqual(b.fetched[0].data, bytes);
});

test('an omitted body is fetched with the Network request ID', async () => {
  const b = fakeBrowser({ [URL]: { body: 'done' } });
  const tab = b.openTab();
  const send = tab.cdp.send;
  tab.cdp.send = async (method, params) => {
    if (method === 'Network.getRequestPostData') {
      assert.equal(params.requestId, 'network-id');
      return { postData: 'a=1&b=2' };
    }
    return send(method, params);
  };
  await interceptOrigin(b.context, ORIGIN, async (route) => route.fulfill({ response: await route.fetch() }));
  pause(tab, { networkId: 'network-id' }, { hasPostData: true });
  await setImmediate();
  assert.equal(b.fetched[0].data, 'a=1&b=2');
});

test('an unavailable body never causes an empty replay', async () => {
  const b = fakeBrowser();
  const tab = b.openTab();
  await interceptOrigin(b.context, ORIGIN, async (route) => route.fetch());
  pause(tab, {}, { hasPostData: true });
  await setImmediate();
  assert.equal(b.fetched.length, 0);
  assert.equal(b.answers('paused')[0].method, 'Fetch.continueRequest');
});

test('a handler failure after a POST was sent cannot repeat the POST', async () => {
  const b = fakeBrowser({ [URL]: { body: 'saved' } });
  const tab = b.openTab();
  await interceptOrigin(b.context, ORIGIN, async (route) => {
    await route.fetch();
    throw new Error('rewrite failed');
  });
  pause(tab);
  await setImmediate();
  assert.equal(b.fetched.length, 1);
  assert.deepEqual(
    b.answers('paused').map((s) => s.method),
    ['Fetch.failRequest'],
  );
});

test('a paused request receives only one terminal answer', async () => {
  const b = fakeBrowser();
  const tab = b.openTab();
  await interceptOrigin(b.context, ORIGIN, async (route) => {
    await route.fulfill({ body: 'done' });
    await route.fallback();
    await route.abort();
  });
  pause(tab);
  await setImmediate();
  assert.deepEqual(
    b.answers('paused').map((s) => s.method),
    ['Fetch.fulfillRequest'],
  );
});

test('edited responses remove stale body validators, apply overrides, and release API response memory', async () => {
  const b = fakeBrowser({
    [URL]: {
      headers: {
        'content-type': 'text/plain',
        'Content-Encoding': 'gzip',
        'Content-Length': '100',
        etag: 'old',
        digest: 'old',
        'cache-control': 'public, max-age=86400',
      },
      body: 'old',
    },
  });
  const tab = b.openTab();
  let disposed = 0;
  const fetch = b.context.request.fetch;
  b.context.request.fetch = async (...args) => ({ ...(await fetch(...args)), dispose: async () => disposed++ });
  await interceptOrigin(b.context, ORIGIN, async (route) =>
    route.fulfill({
      response: await route.fetch(),
      status: 201,
      headers: { 'Content-Type': 'text/html', 'Content-Length': '999' },
      body: 'new body',
    }),
  );
  pause(tab);
  await setImmediate();
  const [answer] = b.answers('paused');
  const headers = Object.fromEntries(answer.responseHeaders.map((h) => [h.name.toLowerCase(), h.value]));
  assert.equal(answer.responseCode, 201);
  assert.equal(headers['content-type'], 'text/html');
  assert.equal(headers['content-length'], '8');
  assert.equal(headers['cache-control'], 'no-store');
  assert.equal(headers.etag, undefined);
  assert.equal(headers.digest, undefined);
  assert.equal(headers['content-encoding'], undefined);
  assert.equal(disposed, 1);
});

test('responses that forbid bodies never replay payload bytes', async () => {
  for (const status of [204, 205, 304]) {
    const b = fakeBrowser();
    const tab = b.openTab();
    await interceptOrigin(b.context, ORIGIN, async (route) => route.fulfill({ status, body: 'must not be sent' }));
    pause(tab);
    await setImmediate();
    assert.equal(b.answers('paused')[0].body, '');
    assert.ok(!b.answers('paused')[0].responseHeaders.some((h) => h.name.toLowerCase() === 'content-length'));
  }
});

test('disposing an overlay restores browser cache and CSP and stops new attachments', async () => {
  const b = fakeBrowser();
  b.openTab();
  const dispose = await interceptOrigin(b.context, ORIGIN, async () => {}, { bypassCSP: true });
  assert.ok(b.sent.some((s) => s.method === 'Page.setBypassCSP' && s.enabled));
  await dispose();
  assert.ok(b.sent.some((s) => s.method === 'Page.setBypassCSP' && s.enabled === false));
  assert.ok(b.sent.some((s) => s.method === 'Network.setCacheDisabled' && s.cacheDisabled === false));
  assert.ok(b.sent.some((s) => s.method === 'Network.setBypassServiceWorker' && s.bypass === false));
  assert.ok(b.sent.some((s) => s.method === 'Fetch.disable'));
  b.context.emit('page', b.openTab().page);
  await setImmediate();
  assert.equal(b.sent.filter((s) => s.method === 'Fetch.enable').length, 1);
});

test('a DevTools command that never answers cannot hold the release open, and is named', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const b = fakeBrowser();
  const tab = b.openTab();
  const answer = tab.cdp.send;
  tab.cdp.send = (method, params) =>
    method === 'Fetch.disable' ? (b.sent.push({ method }), new Promise(() => {})) : answer(method, params);
  const errors = [];
  const dispose = await interceptOrigin(b.context, ORIGIN, async () => {}, {
    onError: (error) => errors.push(error.message),
  });
  let released = false;
  const disposal = dispose().then(() => {
    released = true;
  });
  for (let i = 0; i < 20 && !released; i++) {
    await setImmediate();
    t.mock.timers.tick(5_000);
  }
  await disposal;
  assert.deepEqual(errors, ['Releasing development interception: Fetch.disable did not answer within 5000 ms']);
  // the remaining restore steps still ran after the unanswered command
  assert.ok(b.sent.some((s) => s.method === 'Network.setCacheDisabled' && s.cacheDisabled === false));
});

test('a document request that pauses during the release does not hold back the commands of its page', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const b = fakeBrowser();
  const tab = b.openTab();
  const answer = tab.cdp.send;
  const resumed = Promise.withResolvers();
  let releasing = false;
  // The browser holds what the page itself answers until the navigation goes on, and only Fetch.disable lets it.
  tab.cdp.send = async (method, params) => {
    if (method === 'Fetch.disable') resumed.resolve();
    else if (releasing && /^(?:Runtime|Page)\./.test(method)) await resumed.promise;
    return answer(method, params);
  };
  const errors = [];
  const dispose = await interceptOrigin(b.context, ORIGIN, async () => {}, {
    onError: (error) => errors.push(error.message),
  });
  releasing = true;
  let released = false;
  const disposal = dispose().then(() => {
    released = true;
  });
  for (let i = 0; i < 20 && !released; i++) {
    await setImmediate();
    t.mock.timers.tick(5_000);
  }
  await disposal;
  assert.deepEqual(errors, []);
});

test('interception setup fails, instead of waiting forever, when a DevTools command never answers', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const b = fakeBrowser();
  const tab = b.openTab();
  const answer = tab.cdp.send;
  tab.cdp.send = (method, params) => (method === 'Fetch.enable' ? new Promise(() => {}) : answer(method, params));
  let outcome;
  const ready = interceptOrigin(b.context, ORIGIN, async () => {}, { onError: () => {} }).then(
    () => {
      outcome = 'ready';
    },
    (error) => {
      outcome = error.message;
    },
  );
  for (let i = 0; i < 20 && !outcome; i++) {
    await setImmediate();
    t.mock.timers.tick(5_000);
  }
  await ready;
  assert.match(outcome, /Could not enable development interception: Fetch\.enable did not answer within 30000 ms/);
});

/** A clock whose armed guards fire only when the test fires them. */
function ownedClock() {
  const guards = new Set();
  const clock = {
    setTimeout: (fire, ms, ...args) => {
      const guard = { fire: () => fire(...args), ms };
      guards.add(guard);
      return guard;
    },
    clearTimeout: (guard) => guards.delete(guard),
  };
  return { guards, clock };
}

test('a closed, crashed or timed out initial tab stops waiting for CDP and never starts late setup', async () => {
  for (const event of ['close', 'crash', 'timeout']) {
    const { guards, clock } = ownedClock();
    const b = fakeBrowser(),
      tab = b.openTab();
    const session = Promise.withResolvers();
    let detached = 0;
    b.context.newCDPSession = () => session.promise;
    tab.cdp.detach = async () => void detached++;
    const opening = interceptOrigin(b.context, ORIGIN, (route) => route.fallback(), { clock });
    assert.deepEqual(
      [...guards].map(({ ms }) => ms),
      [30_000],
    );
    if (event === 'timeout') {
      [...guards][0].fire();
      await assert.rejects(opening, /CDP attachment did not answer within 30000 ms/);
    } else {
      tab.page.emit(event);
      const stop = await opening;
      await stop();
    }
    assert.equal(tab.page.listenerCount('close') + tab.page.listenerCount('crash'), 0);
    assert.equal(b.context.listenerCount('page'), 0);
    assert.equal(guards.size, 0);
    session.resolve(tab.cdp);
    await setImmediate();
    assert.equal(detached, event === 'crash' ? 0 : 1);
    assert.deepEqual(b.sent, []);
  }
});

test('interrupted Fetch and frame registration release local provenance and listeners before the late reply', async () => {
  for (const [phase, event] of [
    ['Fetch.enable', 'crash'],
    ['Target.setAutoAttach', 'close'],
    ['Target.setAutoAttach', 'crash'],
    ['Target.setAutoAttach', 'timeout'],
  ]) {
    const { guards, clock } = ownedClock();
    const b = fakeBrowser(),
      tab = b.openTab();
    const command = Promise.withResolvers(),
      entered = Promise.withResolvers();
    const answer = tab.cdp.send;
    tab.cdp.send = (method, params) => {
      if (method !== phase || params?.autoAttach === false) return answer(method, params);
      entered.resolve();
      return command.promise;
    };
    const provenance = createInspectionProvenanceTransport(b.context, [{ origin: ORIGIN }]);
    const opening = interceptOrigin(b.context, ORIGIN, (route) => route.fallback(), {
      clock,
      onAttach: provenance.onAttach,
    });
    await entered.promise;
    const before = b.sent.length;
    if (event === 'timeout') {
      [...guards][0].fire();
      await assert.rejects(opening, /Target.setAutoAttach did not answer/);
    } else {
      tab.page.emit(event);
      const stop = await opening;
      await stop();
    }
    assert.deepEqual(tab.cdp.eventNames(), [], phase);
    assert.equal(tab.page.listenerCount('crash'), 0);
    assert.equal(guards.size, 0);
    const sent = b.sent.length;
    if (event === 'crash') assert.equal(sent, before);
    command.resolve({});
    await setImmediate();
    assert.equal(b.sent.length, sent);
  }
});

function answerFrameCommands(tab, refused = {}) {
  const resumed = [];
  const answer = tab.cdp.send;
  tab.cdp.send = async (method, params) => {
    const result = await answer(method, params);
    if (method === 'Target.sendMessageToTarget') {
      const { sessionId, message } = params;
      const child = JSON.parse(message);
      if (child.method === 'Runtime.runIfWaitingForDebugger') resumed.push(sessionId);
      const reply = child.method === 'Page.getFrameTree' ? { frameTree: { frame: { id: sessionId } } } : {};
      const payload =
        refused[sessionId] === child.method ? { error: { message: 'Refused ' + child.method } } : { result: reply };
      tab.cdp.emit('Target.receivedMessageFromTarget', {
        sessionId,
        message: JSON.stringify({ id: child.id, ...payload }),
      });
    }
    return result;
  };
  return resumed;
}

test('a failed frame resumes and rolls back while a sibling without nested frame support keeps serving', async (t) => {
  const b = fakeBrowser(),
    tab = b.openTab();
  const { clock, guards } = ownedClock();
  const retired = [],
    errors = [];
  const resumed = answerFrameCommands(tab, { broken: 'Fetch.enable', sibling: 'Target.setAutoAttach' });
  const stop = await interceptOrigin(b.context, ORIGIN, (route) => route.fallback(), {
    clock,
    onError: (error) => errors.push(error.message),
    onAttach({ frame }) {
      return () => retired.push(frame?.targetId ?? 'tab');
    },
  });
  t.after(stop);
  for (const sessionId of ['broken', 'sibling']) {
    tab.cdp.emit('Target.attachedToTarget', {
      sessionId,
      targetInfo: { type: 'iframe', targetId: sessionId },
      waitingForDebugger: true,
    });
    await setImmediate();
  }
  assert.deepEqual(errors, ['Refused Fetch.enable', 'Refused Target.setAutoAttach']);
  assert.deepEqual(resumed, ['broken', 'sibling']);
  assert.deepEqual(retired, ['broken']);
  const commands = b.sent
    .filter((item) => item.sessionId === 'broken' && item.message)
    .map((item) => JSON.parse(item.message));
  const resume = commands.findIndex(({ method }) => method === 'Runtime.runIfWaitingForDebugger');
  assert.ok(commands.findIndex(({ method }) => method === 'Fetch.disable') > resume);
  assert.ok(commands.some(({ params }) => params?.cacheDisabled === false));
  assert.ok(commands.some(({ params }) => params?.bypass === false));
  assert.ok(b.sent.some((item) => item.sessionId === 'broken' && item.method === 'Target.detachFromTarget'));
  tab.cdp.emit('Target.receivedMessageFromTarget', {
    sessionId: 'sibling',
    message: JSON.stringify({ method: 'Fetch.requestPaused', params: { requestId: 'active', request: { url: URL } } }),
  });
  await setImmediate();
  assert.equal(JSON.parse(b.sent.at(-1).message).method, 'Fetch.continueRequest');
  await stop();
  assert.deepEqual(retired.sort(), ['broken', 'sibling', 'tab']);
  assert.equal(guards.size, 0);
});

test('a late frame attachment is disposed silently after the tab closes or interception stops', async () => {
  for (const event of ['close', 'stop']) {
    const b = fakeBrowser(),
      tab = b.openTab();
    answerFrameCommands(tab);
    const errors = [];
    const entered = Promise.withResolvers(),
      attachment = Promise.withResolvers();
    let disposed = 0;
    const stop = await interceptOrigin(b.context, ORIGIN, (route) => route.fallback(), {
      onError: (error) => errors.push(error.message),
      onAttach({ frame }) {
        if (!frame) return;
        entered.resolve();
        return attachment.promise;
      },
    });
    tab.cdp.emit('Target.attachedToTarget', {
      sessionId: 'pending',
      targetInfo: { type: 'iframe', targetId: 'pending' },
      waitingForDebugger: true,
    });
    await entered.promise;
    if (event === 'close') tab.page.emit(event);
    await stop();
    const before = b.sent.length;
    attachment.resolve({ dispose: () => disposed++ });
    await setImmediate();
    assert.equal(disposed, 1);
    assert.deepEqual(errors, []);
    assert.equal(b.sent.length, before);
  }
});

test('a detached frame retires its own provenance while a sibling and the tab keep serving requests', async () => {
  const { guards, clock } = ownedClock();
  const b = fakeBrowser(),
    tab = b.openTab();
  const provenance = createInspectionProvenanceTransport(b.context, [{ origin: ORIGIN }]);
  const retired = [],
    errors = [];
  const resumed = answerFrameCommands(tab);
  const stop = await interceptOrigin(b.context, ORIGIN, (route) => route.fallback(), {
    clock,
    onError: (error) => errors.push(error),
    async onAttach(options) {
      const attachment = await provenance.onAttach(options);
      return {
        async dispose() {
          await attachment.dispose();
          retired.push(options.frame?.targetId ?? 'tab');
        },
      };
    },
  });
  for (const sessionId of ['first', 'second']) {
    tab.cdp.emit('Target.attachedToTarget', {
      sessionId,
      targetInfo: { type: 'iframe', targetId: sessionId },
      waitingForDebugger: true,
    });
    await setImmediate();
  }
  assert.deepEqual(resumed, ['first', 'second']);
  const before = b.sent.length;
  tab.cdp.emit('Target.detachedFromTarget', { sessionId: 'first' });
  await setImmediate();
  assert.deepEqual(retired, ['first']);
  assert.equal(b.sent.length, before);
  pause(tab);
  tab.cdp.emit('Target.receivedMessageFromTarget', {
    sessionId: 'second',
    message: JSON.stringify({ method: 'Fetch.requestPaused', params: { requestId: 'child', request: { url: URL } } }),
  });
  await setImmediate();
  assert.deepEqual(
    b.sent.slice(before).map(({ method, message }) => (message ? JSON.parse(message).params.requestId : method)),
    ['Fetch.continueRequest', 'child'],
  );
  const throughCrash = b.sent.length;
  tab.page.emit('crash');
  await stop();
  assert.deepEqual(retired.sort(), ['first', 'second', 'tab']);
  assert.equal(b.sent.length, throughCrash);
  assert.deepEqual(tab.cdp.eventNames(), []);
  assert.deepEqual(errors, []);
  assert.equal(guards.size, 0);
});

test('a handler released after a crash cannot fetch or answer the dead request', async () => {
  const b = fakeBrowser(),
    tab = b.openTab();
  const entered = Promise.withResolvers(),
    resume = Promise.withResolvers(),
    result = Promise.withResolvers();
  const stop = await interceptOrigin(b.context, ORIGIN, async (route) => {
    entered.resolve();
    await resume.promise;
    result.resolve(route.fetch());
  });
  pause(tab);
  await entered.promise;
  const before = b.sent.length;
  tab.page.emit('crash');
  resume.resolve();
  await assert.rejects(result.promise, /Request already answered/);
  await stop();
  assert.deepEqual(b.fetched, []);
  assert.equal(b.sent.length, before);
});

test('a crash and a finishing handler release their response only once', async () => {
  const b = fakeBrowser(),
    tab = b.openTab();
  const fetched = Promise.withResolvers(),
    resume = Promise.withResolvers(),
    release = Promise.withResolvers();
  let disposals = 0;
  b.context.request.fetch = async () => ({
    dispose() {
      disposals++;
      return release.promise;
    },
  });
  const stop = await interceptOrigin(b.context, ORIGIN, async (route) => {
    await route.fetch();
    fetched.resolve();
    await resume.promise;
  });
  pause(tab);
  await fetched.promise;
  tab.page.emit('crash');
  await setImmediate();
  assert.equal(disposals, 1);
  resume.resolve();
  await setImmediate();
  release.resolve();
  await stop();
  assert.equal(disposals, 1);
});

test('the setup hang guard runs on the clock its caller passes', async () => {
  const { guards, clock } = ownedClock();
  const b = fakeBrowser();
  const tab = b.openTab();
  const answer = tab.cdp.send;
  const hanging = Promise.withResolvers();
  tab.cdp.send = (method, params) =>
    method === 'Fetch.enable' ? (hanging.resolve(), new Promise(() => {})) : answer(method, params);
  const ready = interceptOrigin(b.context, ORIGIN, async () => {}, { onError: () => {}, clock });
  await hanging.promise;
  // Every answered step cleared its guard; only the unanswered command still waits on the passed clock.
  assert.deepEqual(
    [...guards].map(({ ms }) => ms),
    [30_000],
  );
  [...guards][0].fire();
  await assert.rejects(
    ready,
    /Could not enable development interception: Fetch\.enable did not answer within 30000 ms/,
  );
  assert.equal(guards.size, 0, 'the fired guard is released');
});

test('the release hang guard runs on the clock its caller passes', async () => {
  const { guards, clock } = ownedClock();
  const b = fakeBrowser();
  const tab = b.openTab();
  const answer = tab.cdp.send;
  const disabling = Promise.withResolvers();
  tab.cdp.send = (method, params) =>
    method === 'Fetch.disable' ? (disabling.resolve(), new Promise(() => {})) : answer(method, params);
  const errors = [];
  const dispose = await interceptOrigin(b.context, ORIGIN, async () => {}, {
    onError: (error) => errors.push(error.message),
    clock,
  });
  assert.equal(guards.size, 0, 'setup left no guard armed');
  const released = dispose();
  await disabling.promise;
  // Every answered release step cleared its guard; only the unanswered command still waits on the passed clock.
  assert.deepEqual(
    [...guards].map(({ ms }) => ms),
    [5_000],
  );
  [...guards][0].fire();
  await released;
  assert.deepEqual(errors, ['Releasing development interception: Fetch.disable did not answer within 5000 ms']);
  assert.ok(b.sent.some((s) => s.method === 'Network.setCacheDisabled' && s.cacheDisabled === false));
  assert.equal(guards.size, 0, 'no release guard remains armed');
});

test('a crashed tab is released without waiting for DevTools answers it cannot give, and a healthy tab is restored', async () => {
  const { guards, clock } = ownedClock();
  const b = fakeBrowser();
  const crashed = b.openTab();
  const healthy = b.openTab();
  const errors = [];
  const dispose = await interceptOrigin(b.context, ORIGIN, async () => {}, {
    onError: (error) => errors.push(error.message),
    clock,
  });
  // The renderer of the first tab is gone: from here none of its DevTools commands, the detach included, answers.
  const asked = [];
  crashed.cdp.send = (method) => (asked.push(method), new Promise(() => {}));
  crashed.cdp.detach = () => (asked.push('detach'), new Promise(() => {}));
  let healthyDetached = 0;
  healthy.cdp.detach = async () => void healthyDetached++;
  crashed.page.emit('crash');
  const before = b.sent.filter((command) => command.method === 'Fetch.disable').length;
  await dispose();
  assert.deepEqual(asked, [], 'the crashed tab was asked nothing');
  assert.equal(guards.size, 0, 'no release guard was left waiting for the crashed tab');
  assert.deepEqual(errors, []);
  assert.equal(b.sent.filter((command) => command.method === 'Fetch.disable').length, before + 1);
  assert.equal(healthyDetached, 1);
  assert.equal(crashed.cdp.listenerCount('Fetch.requestPaused'), 0);
  assert.equal(crashed.page.listenerCount('crash'), 0);
  assert.equal(crashed.page.listenerCount('close'), 0);
});

test('setup commands and an attachment answering after a renderer start of any length still install interception', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const live = liveTimers(t, INTERCEPT);
  const b = fakeBrowser(),
    tab = b.openTab();
  const frameTree = Promise.withResolvers(),
    attaching = Promise.withResolvers(),
    attachment = Promise.withResolvers();
  const answer = tab.cdp.send;
  let first = true;
  tab.cdp.send = (method, params) => {
    if (method === 'Page.getFrameTree' && first) {
      first = false;
      return frameTree.promise.then(() => answer(method, params));
    }
    return answer(method, params);
  };
  const errors = [];
  let ready = false;
  const opening = interceptOrigin(b.context, ORIGIN, (route) => route.fallback(), {
    onError: (error) => errors.push(error),
    onAttach: () => {
      attaching.resolve();
      return attachment.promise;
    },
  }).then((dispose) => {
    ready = true;
    return dispose;
  });
  // The first command waits for the new tab's renderer; the old 10 s deadline passes without ending setup.
  await setImmediate();
  t.mock.timers.tick(10_001);
  await setImmediate();
  assert.equal(ready, false);
  frameTree.resolve();
  await attaching.promise;
  t.mock.timers.tick(10_001);
  await setImmediate();
  assert.equal(ready, false, 'the attachment is still awaited');
  attachment.resolve({ dispose: () => {} });
  const dispose = await opening;
  assert.deepEqual(errors, []);
  assert.ok(b.sent.some(({ method }) => method === 'Fetch.enable'));
  assert.equal(live.size, 0, 'no setup guard remains armed');
  await dispose();
});

test('a page that closes, or interception that stops, ends a waiting setup at once and leaves nothing armed', async (t) => {
  for (const ending of ['page closed', 'interception stopped']) {
    const live = liveTimers(t, INTERCEPT);
    const b = fakeBrowser();
    const failures = [];
    const dispose = await interceptOrigins(b.context, [ORIGIN], async () => {}, {
      onError: (error) => failures.push(error),
      onTargetError: (error) => failures.push(error),
    });
    const tab = b.openTab();
    const answer = tab.cdp.send;
    const asked = Promise.withResolvers();
    tab.cdp.send = (method, params) => {
      if (method !== 'Page.getFrameTree') return answer(method, params);
      asked.resolve();
      return new Promise(() => {});
    };
    b.context.emit('page', tab.page);
    await asked.promise;
    assert.equal(live.size, 1, `${ending}: the hang guard is armed while the renderer is awaited`);
    let stopped = false;
    if (ending === 'page closed') {
      tab.page.isClosed = () => true;
      tab.page.emit('close');
    } else
      dispose().then(() => {
        stopped = true;
      });
    for (let i = 0; i < 20 && (live.size || (ending !== 'page closed' && !stopped)); i++) await setImmediate();
    assert.equal(live.size, 0, `${ending}: the wait ended without its guard`);
    if (ending !== 'page closed') assert.equal(stopped, true, 'stopping does not wait for the unanswered command');
    assert.equal(tab.cdp.listenerCount('Fetch.requestPaused'), 0);
    assert.deepEqual(failures, [], `${ending}: a closed or stopped setup is not a failure`);
    await dispose();
    t.mock.restoreAll();
  }
});

test('an attachment reports provenance it could not deliver while its tab is live, and nothing after release', async () => {
  const b = fakeBrowser(),
    tab = b.openTab();
  let report;
  const errors = [];
  const dispose = await interceptOrigin(b.context, ORIGIN, (route) => route.fallback(), {
    onError: (error) => errors.push(error),
    onAttach: (options) => {
      report = options.report;
      return () => {};
    },
  });
  report(new Error('Runtime.callFunctionOn did not answer within 30000 ms'));
  await setImmediate();
  assert.equal(errors.length, 1);
  assert.equal(errors[0].code, 'reload_required');
  assert.equal(errors[0].phase, 'provenance');
  assert.match(
    errors[0].message,
    /Local provenance for this tab is incomplete: Runtime\.callFunctionOn did not answer.*Reload this tab/,
  );
  // A loss that a reload cannot repair is reported under its own code, without the reload advice.
  report(Object.assign(new Error('a page script holds the place of the registry'), { reloadHelps: false }));
  await setImmediate();
  assert.equal(errors.length, 2);
  assert.equal(errors[1].code, 'provenance_unrecorded');
  assert.equal(
    errors[1].message,
    'Local provenance for this tab is incomplete: a page script holds the place of the registry.',
  );
  tab.page.emit('close');
  report(new Error('late'));
  await dispose();
  report(new Error('later'));
  await setImmediate();
  assert.equal(errors.length, 2);
});

test('CSP is preserved unless bypass is explicitly requested', async () => {
  const b = fakeBrowser();
  b.openTab();
  const dispose = await interceptOrigin(b.context, ORIGIN, async () => {});
  await dispose();
  assert.ok(!b.sent.some((s) => s.method === 'Page.setBypassCSP'));
});

test('disposing while a POST is fetched aborts the original before interception is disabled', async () => {
  const b = fakeBrowser({ [URL]: { body: 'saved' } });
  const tab = b.openTab();
  let finish;
  const pending = new Promise((resolve) => {
    finish = resolve;
  });
  const dispose = await interceptOrigin(b.context, ORIGIN, async (route) => {
    const response = await route.fetch();
    await pending;
    await route.fulfill({ response });
  });
  pause(tab);
  await setImmediate();
  await dispose();
  finish();
  await setImmediate();
  assert.deepEqual(
    b.answers('paused').map((s) => s.method),
    ['Fetch.failRequest'],
  );
  assert.ok(
    b.sent.findIndex((s) => s.method === 'Fetch.failRequest') < b.sent.findIndex((s) => s.method === 'Fetch.disable'),
  );
});

test('an API response arriving after shutdown is released without answering twice', async () => {
  const b = fakeBrowser();
  const tab = b.openTab();
  let finish;
  let disposed = 0;
  b.context.request.fetch = () =>
    new Promise((resolve) => {
      finish = resolve;
    });
  const dispose = await interceptOrigin(b.context, ORIGIN, async (route) =>
    route.fulfill({ response: await route.fetch() }),
  );
  pause(tab);
  await setImmediate();
  await dispose();
  finish({
    dispose: async () => {
      disposed++;
    },
    body: () => {
      throw new Error('must not read a stopped response');
    },
  });
  await setImmediate();
  assert.equal(disposed, 1);
  assert.deepEqual(
    b.answers('paused').map((s) => s.method),
    ['Fetch.failRequest'],
  );
});

test('shutdown before replay starts never sends an API request', async () => {
  const b = fakeBrowser();
  const tab = b.openTab();
  let continueHandler;
  const pending = new Promise((resolve) => {
    continueHandler = resolve;
  });
  const dispose = await interceptOrigin(b.context, ORIGIN, async (route) => {
    await pending;
    await route.fetch();
  });
  pause(tab);
  await setImmediate();
  await dispose();
  continueHandler();
  await setImmediate();
  assert.equal(b.fetched.length, 0);
  assert.deepEqual(
    b.answers('paused').map((s) => s.method),
    ['Fetch.failRequest'],
  );
});

test('closing tabs immediately releases their interception listeners and CDP sessions', async () => {
  const b = fakeBrowser();
  const tabs = Array.from({ length: 50 }, () => b.openTab());
  let detached = 0;
  tabs.forEach((tab) => {
    tab.cdp.detach = async () => {
      detached++;
    };
  });
  const dispose = await interceptOrigin(b.context, ORIGIN, async () => {});
  tabs.forEach((tab) => tab.page.emit('close'));
  await setImmediate();
  assert.equal(detached, 50);
  assert.ok(tabs.every((tab) => tab.cdp.listenerCount('Fetch.requestPaused') === 0));
  assert.ok(tabs.every((tab) => tab.page.listenerCount('domcontentloaded') === 0));
  const restored = b.sent.filter((command) => command.method === 'Fetch.disable').length;
  await Promise.all([dispose(), dispose()]);
  assert.equal(b.sent.filter((command) => command.method === 'Fetch.disable').length, restored);
  assert.equal(detached, 50);
});

test('failed interception setup rejects readiness, restores settings and detaches', async () => {
  const b = fakeBrowser();
  const tab = b.openTab();
  const send = tab.cdp.send;
  let detached = 0;
  tab.cdp.detach = async () => {
    detached++;
  };
  tab.cdp.send = async (method, params) => {
    if (method === 'Fetch.enable') throw new Error('target setup failed');
    return send(method, params);
  };
  await assert.rejects(
    interceptOrigin(b.context, ORIGIN, async () => {}, { bypassCSP: true }),
    /Could not enable development interception: target setup failed/,
  );
  assert.equal(detached, 1);
  assert.equal(tab.cdp.listenerCount('Fetch.requestPaused'), 0);
  assert.equal(tab.page.listenerCount('close'), 0);
  assert.ok(b.sent.some((command) => command.method === 'Page.setBypassCSP' && command.enabled === false));
  assert.equal(b.context.listenerCount('page'), 0);
});

test('a live tab CDP attachment failure rejects readiness and removes the page listener', async () => {
  const b = fakeBrowser();
  b.openTab();
  b.context.newCDPSession = async () => {
    throw new Error('CDP unavailable');
  };
  await assert.rejects(
    interceptOrigins(b.context, [ORIGIN], async () => {}),
    /Could not attach development interception: CDP unavailable/,
  );
  assert.equal(b.context.listenerCount('page'), 0);
});

test('one failed initial tab releases all concurrent multi-origin attachments', async () => {
  const b = fakeBrowser();
  const tabs = [b.openTab(), b.openTab(), b.openTab()];
  const detached = new Set();
  tabs.forEach((tab) => {
    tab.cdp.detach = async () => detached.add(tab);
  });
  const send = tabs[1].cdp.send;
  tabs[1].cdp.send = async (method, params) => {
    if (method === 'Fetch.enable') throw new Error('one tab failed');
    return send(method, params);
  };
  await assert.rejects(
    interceptOrigins(b.context, [ORIGIN, 'https://second.example.com'], async () => {}),
    /one tab failed/,
  );
  assert.equal(detached.size, tabs.length);
  assert.equal(b.context.listenerCount('page'), 0);
  for (const tab of tabs) {
    assert.equal(tab.cdp.listenerCount('Fetch.requestPaused'), 0);
    assert.equal(tab.page.listenerCount('close'), 0);
    assert.equal(tab.page.listenerCount('domcontentloaded'), 0);
  }
});

test('later tab failures call onError through the single-origin wrapper without leaking listeners', async () => {
  const b = fakeBrowser();
  b.openTab();
  let reported;
  const errorReported = new Promise((resolve) => {
    reported = resolve;
  });
  const dispose = await interceptOrigin(b.context, ORIGIN, async () => {}, {
    onError: (error) => {
      reported(error);
      throw new Error('reporting callback failed');
    },
  });
  const tab = b.openTab();
  const send = tab.cdp.send;
  let detached = 0;
  tab.cdp.detach = async () => {
    detached++;
  };
  tab.cdp.send = async (method, params) => {
    if (method === 'Fetch.enable') throw new Error('later tab failed');
    return send(method, params);
  };
  b.context.emit('page', tab.page);
  assert.match((await errorReported).message, /later tab failed/);
  await setImmediate();
  assert.equal(detached, 1);
  assert.equal(tab.cdp.listenerCount('Fetch.requestPaused'), 0);
  assert.equal(tab.page.listenerCount('close'), 0);
  await dispose();
  assert.equal(b.context.listenerCount('page'), 0);
});

test('tab closure during attachment or setup stays a harmless race', async () => {
  for (const phase of ['attach', 'configure']) {
    const b = fakeBrowser();
    const tab = b.openTab();
    let closed = false;
    tab.page.isClosed = () => closed;
    if (phase === 'attach')
      b.context.newCDPSession = async () => {
        closed = true;
        throw new Error('page closed');
      };
    else {
      const send = tab.cdp.send;
      tab.cdp.send = async (method, params) => {
        if (method === 'Fetch.enable') {
          closed = true;
          throw new Error('page closed');
        }
        return send(method, params);
      };
    }
    const dispose = await interceptOrigins(b.context, [ORIGIN], async () => {}, {
      onError: () => assert.fail('closed pages must not report setup errors'),
    });
    assert.equal(tab.cdp.listenerCount('Fetch.requestPaused'), 0);
    assert.equal(tab.page.listenerCount('close'), 0);
    await dispose();
    assert.equal(b.context.listenerCount('page'), 0);
  }
});

test('a later frame-tree timeout is target-scoped and healthy draft tabs retain interception and retry', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const b = fakeBrowser(),
    healthy = [b.openTab(), b.openTab()];
  healthy.forEach((tab, index) => {
    tab.page.draft = `unsaved ${index}`;
  });
  const errors = [],
    failed = [];
  const dispose = await interceptOrigins(b.context, [ORIGIN], (route) => route.fulfill({ body: 'overlaid' }), {
    onError: (error) => errors.push(error),
    onTargetError: (error, page) => {
      failed.push({ error, page });
    },
  });
  const broken = b.openTab();
  const send = broken.cdp.send;
  broken.cdp.send = (method, params) => (method === 'Page.getFrameTree' ? new Promise(() => {}) : send(method, params));
  b.context.emit('page', broken.page);
  for (let i = 0; i < 10 && !failed.length; i++) {
    await setImmediate();
    t.mock.timers.tick(10000);
  }
  await setImmediate();
  assert.equal(errors.length, 0);
  assert.equal(failed.length, 1);
  assert.equal(failed[0].page, broken.page);
  assert.equal(failed[0].error.scope, 'target');
  assert.equal(failed[0].error.phase, 'Page.getFrameTree');
  assert.equal(broken.cdp.listenerCount('Fetch.requestPaused'), 0);
  for (const [index, tab] of healthy.entries()) {
    assert.equal(tab.page.draft, `unsaved ${index}`);
    tab.pause(`healthy-${index}`, URL);
  }
  const retry = b.openTab();
  b.context.emit('page', retry.page);
  await setImmediate();
  retry.pause('retry', URL);
  await setImmediate();
  for (const id of ['healthy-0', 'healthy-1', 'retry']) assert.equal(b.answers(id)[0].method, 'Fetch.fulfillRequest');
  assert.equal(b.fetched.length, 0);
  await dispose();
});

test('inspecting and fulfilling an unchanged response obtains its bytes only once', async () => {
  const b = fakeBrowser({ [URL]: { body: 'original document' } });
  const tab = b.openTab();
  const fetch = b.context.request.fetch;
  let bodyReads = 0;
  b.context.request.fetch = async (...args) => {
    const response = await fetch(...args);
    return {
      ...response,
      body: async () => {
        bodyReads++;
        return response.body();
      },
    };
  };
  await interceptOrigin(b.context, ORIGIN, async (route) => {
    const response = await route.fetch();
    assert.equal(await response.text(), 'original document');
    assert.equal(await response.text(), 'original document');
    await route.fulfill({ response });
  });
  pause(tab);
  await setImmediate();
  assert.equal(bodyReads, 1);
  assert.equal(Buffer.from(b.answers('paused')[0].body, 'base64').toString(), 'original document');
});

test('bodyless responses never request an API response body', async () => {
  for (const [method, status] of [
    ['HEAD', 200],
    ['GET', 204],
    ['GET', 205],
    ['GET', 304],
  ]) {
    const b = fakeBrowser();
    const tab = b.openTab();
    let bodyReads = 0;
    const response = {
      status: () => status,
      headersArray: () => [],
      body: async () => {
        bodyReads++;
        throw new Error('body must not be loaded');
      },
    };
    await interceptOrigin(b.context, ORIGIN, (route) => route.fulfill({ response }));
    pause(tab, {}, { method });
    await setImmediate();
    assert.equal(bodyReads, 0);
    assert.equal(b.answers('paused')[0].method, 'Fetch.fulfillRequest');
    assert.equal(b.answers('paused')[0].body, '');
  }
});

test('stopping does not wait for a DevTools session that is still being opened, and detaches it when it arrives', async () => {
  const b = fakeBrowser();
  const dispose = await interceptOrigins(b.context, [ORIGIN], async () => {});
  const tab = b.openTab();
  const session = Promise.withResolvers(),
    asked = Promise.withResolvers();
  let detached = 0;
  tab.cdp.detach = async () => {
    detached++;
  };
  b.context.newCDPSession = () => {
    asked.resolve();
    return session.promise;
  };
  b.context.emit('page', tab.page);
  await asked.promise;
  let stopped = false;
  dispose().then(() => {
    stopped = true;
  });
  for (let i = 0; i < 20 && !stopped; i++) await setImmediate();
  assert.equal(stopped, true, 'stopping does not wait for the unanswered attachment');
  session.resolve(tab.cdp);
  await setImmediate();
  assert.equal(detached, 1, 'the late session is detached');
  assert.deepEqual(b.sent, [], 'no command is sent on a session that arrived after the stop');
  assert.equal(tab.page.listenerCount('close'), 0);
});

test('a release that overtakes the answer of a draft tracker command still undoes that command', async () => {
  for (const overtaken of ['Runtime.addBinding', 'Page.addScriptToEvaluateOnNewDocument']) {
    const b = fakeBrowser();
    const dispose = await interceptOrigins(b.context, [ORIGIN], async () => {});
    const tab = b.openTab();
    const answer = tab.cdp.send;
    const carriedOut = Promise.withResolvers(),
      answered = Promise.withResolvers();
    tab.cdp.send = async (method, params) => {
      const result = await answer(method, params);
      if (method !== overtaken) return result;
      // The browser has carried the command out; only its answer is withheld.
      carriedOut.resolve();
      await answered.promise;
      return method === 'Page.addScriptToEvaluateOnNewDocument' ? { identifier: 'overtaken-draft-script' } : result;
    };
    b.context.emit('page', tab.page);
    await carriedOut.promise;
    const stopping = dispose();
    answered.resolve();
    await stopping;
    const binding = b.sent.find((item) => item.method === 'Runtime.addBinding').name;
    assert.ok(
      b.sent.some((item) => item.method === 'Runtime.removeBinding' && item.name === binding),
      `${overtaken}: the cancellation binding is removed`,
    );
    if (overtaken === 'Page.addScriptToEvaluateOnNewDocument') {
      const slot = binding.slice(0, -'Changed'.length);
      assert.ok(
        b.sent.some(
          (item) =>
            item.method === 'Page.removeScriptToEvaluateOnNewDocument' && item.identifier === 'overtaken-draft-script',
        ),
        'the tracker registration is removed',
      );
      assert.ok(
        b.sent.some(
          (item) =>
            item.method === 'Runtime.evaluate' && item.expression === `window[${JSON.stringify(slot)}]?.dispose()`,
        ),
        'the tracker installed in the current document is disposed',
      );
    }
    assert.equal(tab.cdp.listenerCount('Runtime.bindingCalled'), 0);
  }
});

test('a request that must not be sent twice is sent by the browser itself and only its response is read and replaced', async () => {
  const fake = fakeBrowser({
      [URL]: { status: 200, headers: { 'content-type': 'text/html', etag: 'w-1' }, body: '<p>saved</p>' },
    }),
    tab = fake.openTab();
  let seen;
  let attached;
  const done = new Promise((resolve) => {
    attached = interceptOrigin(fake.context, ORIGIN, async (route) => {
      const response = await route.response();
      seen = { status: response.status(), type: response.headers()['content-type'], text: await response.text() };
      await route.fulfill({ response, body: seen.text.replace('saved', 'saved, with local sources') });
      resolve();
    });
  });
  await attached;
  tab.pause('upload', URL, {
    type: 'Document',
    method: 'POST',
    headers: { 'content-type': 'multipart/form-data; boundary=b' },
  });
  await done;
  assert.deepEqual(seen, { status: 200, type: 'text/html', text: '<p>saved</p>' });
  assert.equal(fake.fetched.length, 0, 'nothing was asked from the portal a second time');
  assert.deepEqual(
    fake.answers('upload').map((answer) => [answer.method, Boolean(answer.interceptResponse)]),
    [
      ['Fetch.continueRequest', true],
      ['Fetch.getResponseBody', false],
      ['Fetch.fulfillRequest', false],
    ],
  );
  const fulfilled = fake.answers('upload').at(-1);
  assert.equal(Buffer.from(fulfilled.body, 'base64').toString(), '<p>saved, with local sources</p>');
  assert.equal(
    fulfilled.responseHeaders.some((header) => header.name === 'etag'),
    false,
    'validators of the replaced body are not sent with another body',
  );
});

/** The portal has not answered these addresses yet: no response is paused until the test pauses one. */
const held = (...names) => Object.fromEntries(names.map((name) => [`${ORIGIN}/${name}`, { held: true }]));
const asked = (requestId) => ({ method: 'Fetch.continueRequest', requestId, interceptResponse: true });
const letOn = (requestId) => ({ method: 'Fetch.continueRequest', requestId });
/** What a request the browser holds no longer is still sent, each refused: its answer, then an attempt to fail it. */
const refused = (requestId) => [letOn(requestId), { method: 'Fetch.failRequest', requestId, errorReason: 'Failed' }];
/** Asks the portal itself for a POST and the browser for the response of anything else; keeps what came of each address. */
const outcomes = (seen) => async (route) => {
  const name = route
    .request()
    .url()
    .slice(ORIGIN.length + 1);
  try {
    const response = await (route.request().method() === 'POST' ? route.fetch() : route.response());
    seen.push([name, response.status()]);
  } catch (error) {
    seen.push([name, error.message]);
  }
};

test('a stopped navigation releases only its own response wait and forwards any late answer untouched', async (t) => {
  const fake = fakeBrowser({ [URL]: { held: true } }),
    tab = fake.openTab();
  const results = [];
  t.after(
    await interceptOrigin(fake.context, ORIGIN, async (route) => {
      try {
        const response = await route.response();
        results.push(response.status());
      } catch (error) {
        results.push(error.message);
      }
    }),
  );
  tab.pause('first', URL, { type: 'Document', networkId: 'stopped' });
  tab.pause('second', URL, { type: 'Document', networkId: 'continuing' });
  await setImmediate();
  assert.deepEqual(
    fake.staged.map(({ requestId }) => requestId),
    ['first', 'second'],
  );
  tab.cdp.emit('Network.loadingFailed', { requestId: 'stopped', errorText: 'net::ERR_ABORTED' });
  await setImmediate();
  assert.deepEqual(results, ['Navigation cancelled']);
  assert.deepEqual(fake.answers('first'), [asked('first')], 'the stopped request was not sent again');
  for (const [requestId, responseStatusCode] of [
    ['first', 200],
    ['second', 302],
  ])
    pause(tab, { requestId, responseStatusCode });
  await setImmediate();
  assert.deepEqual(results, ['Navigation cancelled', 302]);
  for (const id of ['first', 'second']) assert.deepEqual(fake.answers(id), [asked(id), letOn(id)]);
  // Redirects keep the network id. A cancellation can also overtake the route handler itself.
  tab.pause('redirected', URL, { type: 'Document', networkId: 'continuing' });
  tab.cdp.emit('Network.loadingFailed', { requestId: 'continuing', errorText: 'net::ERR_ABORTED' });
  await setImmediate();
  assert.deepEqual(results, ['Navigation cancelled', 302, 'Navigation cancelled']);
  assert.deepEqual(fake.finalAnswers('redirected'), []);
  // It is sent on once, in case the browser still holds it, and its response is not waited for.
  assert.deepEqual(fake.answers('redirected'), [asked('redirected')]);
});

test('a cancelled request stops being waited for, whatever asked for it, and one that outlives its page goes on', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const live = liveTimers(t, INTERCEPT);
  const fake = fakeBrowser(held('data', 'inner', 'beacon')),
    tab = fake.openTab();
  const seen = [];
  const stop = await interceptOrigin(fake.context, ORIGIN, outcomes(seen));
  t.after(stop);
  tab.pause('data', `${ORIGIN}/data`, { type: 'Fetch', networkId: 'net-data' });
  tab.pause('inner', `${ORIGIN}/inner`, { type: 'Document', frameId: 'child', networkId: 'net-inner' });
  tab.pause('beacon', `${ORIGIN}/beacon`, { type: 'Fetch', networkId: 'net-beacon' });
  await setImmediate();
  assert.equal(live.size, 3, 'each wait has its own time limit');
  // A fetch is aborted, and a frame is removed while its page loads: the frame is reported after its request.
  tab.cancel('data', 'net-data');
  tab.cancel('inner', 'net-inner');
  tab.cdp.emit('Page.frameDetached', { frameId: 'child', reason: 'remove' });
  // The page is stopped. A request that outlives it is reported cancelled like any other, and its response is still
  // paused when the portal answers: here before the handler has heard of the end.
  tab.cancel('beacon', 'net-beacon', { outlives: true });
  pause(tab, { requestId: 'beacon', responseStatusCode: 200 });
  await setImmediate();
  assert.deepEqual(seen, [
    ['data', 'Request cancelled'],
    ['inner', 'Request cancelled'],
    ['beacon', 'Request cancelled'],
  ]);
  assert.equal(live.size, 0, 'no time limit is left armed');
  // Nothing more is sent for a request that is with the portal; the response that arrived went on as the portal sent it.
  for (const id of ['data', 'inner']) assert.deepEqual(fake.answers(id), [asked(id)]);
  assert.deepEqual(fake.answers('beacon'), [asked('beacon'), letOn('beacon')]);
  t.mock.timers.tick(120_000);
  await setImmediate();
  assert.equal(seen.length, 3);
  await stop();
  assert.deepEqual(tab.cdp.eventNames(), []);
});

test('a replaced document takes no request with it: the browser may keep the document and show it again', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const fake = fakeBrowser(held('kept', 'kept-frame', 'dropped', 'early', 'first')),
    tab = fake.openTab();
  const seen = [];
  t.after(await interceptOrigin(fake.context, ORIGIN, outcomes(seen)));
  const ask = (name, options) =>
    tab.pause(name, `${ORIGIN}/${name}`, { type: 'Fetch', networkId: `net-${name}`, ...options });
  const answer = (requestId) => pause(tab, { requestId, responseStatusCode: 200 });
  ask('kept');
  ask('kept-frame', { frameId: 'child' });
  ask('dropped');
  await setImmediate();
  // The tab opens a document this session does not intercept. Chromium reports nothing for what the document before
  // asked for, in the tab or in a frame, and a first request of the new document can be paused before the report that
  // the document opened.
  ask('early');
  tab.cdp.emit('Page.frameNavigated', { frame: { id: 'main', loaderId: 'elsewhere' }, type: 'Navigation' });
  ask('first');
  tab.cdp.emit('Page.navigatedWithinDocument', { frameId: 'main', url: `${ORIGIN}/elsewhere#part` });
  await setImmediate();
  assert.deepEqual(seen, []);
  answer('early');
  answer('first');
  await setImmediate();
  assert.deepEqual(seen, [
    ['early', 200],
    ['first', 200],
  ]);
  // The browser kept the document before: its requests are answered while it is away, and after it is shown again.
  answer('kept-frame');
  tab.cdp.emit('Page.frameNavigated', { frame: { id: 'main', loaderId: 'before' }, type: 'BackForwardCacheRestore' });
  answer('kept');
  await setImmediate();
  assert.deepEqual(seen.slice(2), [
    ['kept-frame', 200],
    ['kept', 200],
  ]);
  for (const id of ['early', 'first', 'kept-frame', 'kept']) assert.deepEqual(fake.answers(id), [asked(id), letOn(id)]);
  // A request the browser did not keep never has its response paused: its wait ends at its limit, with nothing sent.
  tab.drop('dropped');
  t.mock.timers.tick(120_000);
  await setImmediate();
  assert.deepEqual(seen.slice(4), [['dropped', 'The response did not arrive in time']]);
  assert.deepEqual(fake.answers('dropped'), [asked('dropped')]);
});

test('a request cancelled before its handler asks is sent on without a wait for its response, and not asked of the portal', async (t) => {
  const fake = fakeBrowser(held('beacon')),
    tab = fake.openTab();
  const seen = [];
  const portal = Promise.withResolvers();
  let released = 0;
  fake.context.request.fetch = (url, options) => {
    fake.fetched.push({ url, ...options });
    return portal.promise;
  };
  // This one is cancelled while the command that sends it on is under way.
  const send = tab.cdp.send;
  tab.cdp.send = async (method, params) => {
    if (params?.requestId === 'racing' && params.interceptResponse) tab.cancel('racing', 'net-racing');
    return send(method, params);
  };
  t.after(await interceptOrigin(fake.context, ORIGIN, outcomes(seen)));
  const ask = (name, options) => tab.pause(name, `${ORIGIN}/${name}`, { networkId: `net-${name}`, ...options });
  // A navigation is stopped while it is paused: the browser holds it no longer and refuses what is sent for it.
  ask('stopped', { type: 'Document' });
  tab.cancel('stopped', 'net-stopped');
  ask('posted', { type: 'Document', method: 'POST' });
  tab.cancel('posted', 'net-posted');
  // One that outlives its page is still held: it goes to the portal, and its response is not waited for.
  ask('beacon', { type: 'Fetch' });
  tab.cancel('beacon', 'net-beacon', { outlives: true });
  ask('racing', { type: 'Document' });
  await setImmediate();
  assert.equal(seen.length, 4);
  assert.deepEqual(Object.fromEntries(seen), {
    stopped: 'Navigation cancelled',
    posted: 'Navigation cancelled',
    beacon: 'Request cancelled',
    racing: 'Navigation cancelled',
  });
  for (const id of ['stopped', 'racing']) assert.deepEqual(fake.answers(id), [asked(id), ...refused(id)]);
  assert.deepEqual(fake.answers('posted'), refused('posted'));
  assert.deepEqual(fake.fetched, []);
  assert.deepEqual(fake.answers('beacon'), [asked('beacon')]);
  pause(tab, { requestId: 'beacon', responseStatusCode: 200 });
  await setImmediate();
  assert.deepEqual(fake.answers('beacon'), [asked('beacon'), letOn('beacon')]);
  // Cancelled while the portal is being asked: the wait ends at once, and the portal's late answer is released.
  ask('upload', { type: 'Document', method: 'POST' });
  await setImmediate();
  assert.equal(fake.fetched.length, 1);
  tab.cancel('upload', 'net-upload');
  await setImmediate();
  assert.deepEqual(seen.at(-1), ['upload', 'Navigation cancelled']);
  portal.resolve({ status: () => 200, dispose: async () => void released++ });
  await setImmediate();
  assert.equal(released, 1);
  // A post the portal was asked for is failed, never sent again.
  assert.deepEqual(fake.answers('upload'), [
    { method: 'Fetch.failRequest', requestId: 'upload', errorReason: 'Aborted' },
  ]);
  assert.equal(seen.length, 5);
});

test('an out-of-process frame gives up the request its own session reports cancelled, and no other', async (t) => {
  const b = fakeBrowser(),
    tab = b.openTab();
  answerFrameCommands(tab);
  const seen = [];
  t.after(await interceptOrigin(b.context, ORIGIN, outcomes(seen)));
  tab.cdp.emit('Target.attachedToTarget', {
    sessionId: 'frame',
    targetInfo: { type: 'iframe', targetId: 'frame' },
    waitingForDebugger: true,
  });
  await setImmediate();
  const fromFrame = (method, params) =>
    tab.cdp.emit('Target.receivedMessageFromTarget', {
      sessionId: 'frame',
      message: JSON.stringify({ method, params }),
    });
  const ask = (name, resourceType) =>
    fromFrame('Fetch.requestPaused', {
      requestId: name,
      networkId: `net-${name}`,
      frameId: 'frame',
      resourceType,
      request: { url: `${ORIGIN}/${name}`, method: 'GET', headers: {} },
    });
  const answer = (name) =>
    fromFrame('Fetch.requestPaused', {
      requestId: name,
      frameId: 'frame',
      request: { url: `${ORIGIN}/${name}` },
      responseStatusCode: 200,
    });
  const commands = (id) =>
    b.sent
      .filter((item) => item.sessionId === 'frame' && item.message)
      .map((item) => JSON.parse(item.message))
      .filter((message) => message.params?.requestId === id)
      .map(({ method, params }) => ({ method, ...params }));
  ask('aborted', 'Fetch');
  ask('left', 'XHR');
  ask('page', 'Document');
  await setImmediate();
  // The frame aborts a fetch, then opens another page: Chromium reports the first and nothing for what the page before
  // asked for.
  fromFrame('Network.loadingFailed', { requestId: 'net-aborted', errorText: 'net::ERR_ABORTED', canceled: true });
  fromFrame('Page.frameNavigated', { frame: { id: 'frame', parentId: 'main', loaderId: 'net-page' } });
  await setImmediate();
  assert.deepEqual(seen, [['aborted', 'Request cancelled']]);
  answer('page');
  await setImmediate();
  assert.deepEqual(seen.slice(1), [['page', 200]]);
  for (const id of ['aborted', 'left']) assert.deepEqual(commands(id), [asked(id)]);
  assert.deepEqual(commands('page'), [asked('page'), letOn('page')]);
});

test('waiting for the response of a navigation leaves nothing on the navigation or the session, hop after hop', async (t) => {
  const fake = fakeBrowser(held('hop')),
    tab = fake.openTab();
  const navigations = [];
  t.after(
    await interceptOrigin(fake.context, ORIGIN, async (route) => {
      navigations.push(route.navigation);
      await route.response();
    }),
  );
  const listeners = () =>
    ['Network.loadingFailed', 'Page.frameNavigated', 'Page.frameDetached'].map((name) => tab.cdp.listenerCount(name));
  const idle = listeners();
  for (const hop of ['hop-1', 'hop-2', 'hop-3']) {
    tab.pause(hop, `${ORIGIN}/hop`, { type: 'Document', networkId: 'navigation' });
    await setImmediate();
    assert.equal(navigations.at(-1).listeners.length, 0);
    assert.deepEqual(listeners(), idle);
    pause(tab, { requestId: hop, responseStatusCode: 302 });
    await setImmediate();
    assert.deepEqual(fake.answers(hop), [asked(hop), letOn(hop)]);
  }
  assert.equal(new Set(navigations).size, 1, 'redirects keep their navigation');
});

// @test-kind contract: a ledger row of lense/session.mjs names a request of the document it is listed under, shown with invented pages on a fake portal
test('a frame page cancelled as its document is replaced is no request of the document the tab shows next', async (t) => {
  const fx = createFixture();
  t.after(() => fx.cleanup());
  const session = new OverlaySession({
    origin: ORIGIN,
    sourceDir: fx.dir,
    site: structuredClone(SITE),
    sourceMaps: false,
  });
  const html = { headers: { 'content-type': 'text/html' } };
  const b = fakeBrowser({
    [`${ORIGIN}/`]: { ...html, body: '<!doctype html><title>Home</title>' },
    [`${ORIGIN}/next`]: { ...html, body: '<!doctype html><title>Next</title>' },
    [`${ORIGIN}/inner`]: { held: true },
  });
  const tab = b.openTab(`${ORIGIN}/`);
  t.after(await interceptOrigin(b.context, ORIGIN, session.route));
  const answered = pausedAnswers(tab);
  const shows = (loaderId) => tab.cdp.emit('Page.frameNavigated', { frame: { id: 'main', loaderId } });
  const listed = () =>
    session.requestSummary(tab.page).items.map((item) => new globalThis.URL(item.url, ORIGIN).pathname);
  await answered('/', `${ORIGIN}/`, { type: 'Document', networkId: 'home' });
  shows('home');
  tab.pause('inner', `${ORIGIN}/inner`, { type: 'Document', frameId: 'child', networkId: 'net-inner' });
  await setImmediate();
  assert.deepEqual(b.answers('inner'), [asked('inner')]);
  // The tab's next page is answered. As the browser opens it, it cancels the page a frame of the document before was
  // loading, and reports that before the new document.
  await answered('/next', `${ORIGIN}/next`, { type: 'Document', networkId: 'next' });
  tab.cancel('inner', 'net-inner');
  shows('next');
  await setImmediate();
  assert.deepEqual(listed(), ['/next']);
  assert.deepEqual(b.answers('inner'), [asked('inner')]);
});

test('a paused response that is left alone, or that nobody waits for any more, goes on to the browser as the portal sent it', async () => {
  const fake = fakeBrowser({ [URL]: { status: 302, headers: { location: '/next' }, body: '' } }),
    tab = fake.openTab();
  let attached;
  const done = new Promise((resolve) => {
    attached = interceptOrigin(fake.context, ORIGIN, async (route) => {
      const response = await route.response();
      assert.equal(response.status(), 302);
      await route.fallback();
      resolve();
    });
  });
  await attached;
  tab.pause('redirected', URL, { type: 'Document', method: 'POST' });
  await done;
  assert.deepEqual(
    fake.answers('redirected').map((answer) => [answer.method, Boolean(answer.interceptResponse)]),
    [
      ['Fetch.continueRequest', true],
      ['Fetch.continueRequest', false],
    ],
  );
  // A response stage of a request this session never asked to see is continued, not routed as a new request.
  tab.cdp.emit('Fetch.requestPaused', {
    requestId: 'stray',
    frameId: 'main',
    request: { url: URL },
    responseStatusCode: 200,
  });
  await setImmediate();
  assert.deepEqual(
    fake.answers('stray').map((answer) => answer.method),
    ['Fetch.continueRequest'],
  );
});

// @test-kind contract: a file the browser saves by itself is no document of the page it was asked from
test('a file saved from a link is not a document of its page, and a document without a network id still is', async (t) => {
  const fake = fakeBrowser();
  const tab = fake.openTab();
  const seen = [];
  t.after(
    await interceptOrigin(fake.context, ORIGIN, async (route) => {
      seen.push([route.request().resourceType(), route.request().isNavigationRequest()]);
      await route.fulfill({ body: '' });
    }),
  );
  for (const networkId of [undefined, 'named', undefined]) {
    pause(tab, { networkId }, { method: 'GET' });
    await setImmediate();
  }
  assert.deepEqual(seen, [
    ['document', true],
    ['document', true],
    ['other', false],
  ]);
});

test('an answer too large for one DevTools message is never sent: a held response goes on, anything else is failed', async () => {
  const fake = fakeBrowser({ [URL]: { headers: { 'content-type': 'text/html' }, body: '<p>portal</p>' } }),
    tab = fake.openTab(),
    errors = [],
    results = [];
  const large = Buffer.alloc(MAX_ANSWER_BYTES + 1);
  let settled;
  await interceptOrigin(
    fake.context,
    ORIGIN,
    async (route) => {
      const local = route.request().method() === 'GET';
      const response = local ? null : await route.response();
      results.push(await route.fulfill(local ? { status: 200, body: large } : { response, body: large }));
      settled();
    },
    { onError: (error) => errors.push(error.message) },
  );
  for (const [requestId, method] of [
    ['held', 'POST'],
    ['local', 'GET'],
  ]) {
    const done = new Promise((resolve) => (settled = resolve));
    pause(tab, { requestId }, { method });
    await done;
  }
  assert.deepEqual(results, [false, false]);
  assert.deepEqual(
    fake.answers('held').map((answer) => [answer.method, Boolean(answer.interceptResponse)]),
    [
      ['Fetch.continueRequest', true],
      ['Fetch.continueRequest', false],
    ],
    'the portal answer goes on, and the request is not sent again',
  );
  assert.deepEqual(
    fake.answers('local').map((answer) => answer.method),
    ['Fetch.failRequest'],
  );
  assert.equal(fake.fetched.length, 0);
  assert.equal(errors.length, 2);
  for (const message of errors) assert.match(message, /document request is \d+ MB, .* at most 72 MB in one answer/);
});
