// @test-kind contract: observeContext refuses unusable options before it observes and leaves no listener after close().
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { observeContext } from '../acceptance-api.mjs';

const ORIGIN = 'http://127.0.0.1:3000';
const evidence = 'The reference site logs it too.';

/** A context double without pages. */
function emptyContext({ browserName = 'chromium' } = {}) {
  return Object.assign(new EventEmitter(), {
    pages: () => [],
    newCDPSession: async () => assert.fail('no page was opened'),
    browser: () => ({ browserType: () => ({ name: () => browserName }) }),
  });
}
const listening = (emitter) => emitter.eventNames().reduce((sum, name) => sum + emitter.listenerCount(name), 0);

test('observeContext refuses options it cannot use and adds no listener', async () => {
  const refused = [
    [undefined, /observeContext\(context, options\) requires an options object with origin/],
    [{}, /requires options\.origin/],
    [{ origin: 'not a URL' }, /HTTP\(S\) origin/],
    [{ origin: 'ftp://127.0.0.1' }, /HTTP\(S\) origin/],
    [{ origin: 'http://user:invented@127.0.0.1' }, /without credentials/],
    [{ origin: ORIGIN, busySelector: ['.loading'] }, /busySelector.*did you mean 'busySelectors'/],
    [{ origin: ORIGIN, busySelectors: '.loading' }, /busySelectors must be an array/],
    [{ origin: ORIGIN, busySelectors: [''] }, /busySelectors must be an array/],
    [{ origin: ORIGIN, allowedHttpStatuses: ['404'] }, /allowedHttpStatuses must be an array/],
    [{ origin: ORIGIN, allowQuickViewReloads: 'yes' }, /allowQuickViewReloads must be true or false/],
    [
      {
        origin: ORIGIN,
        expectedPageErrors: [{ message: 'x', page: '/', script: '/a.js', evidence, flow: 'Orders' }],
      },
      /only runAcceptance has flows/,
    ],
  ];
  for (const [options, message] of refused) {
    const context = emptyContext();
    await assert.rejects(observeContext(context, options), { name: 'TypeError', message });
    assert.equal(listening(context), 0, String(message));
  }
  await assert.rejects(observeContext(emptyContext(), { origin: ORIGIN, expectedConsole: [{ message: 'x' }] }), {
    message: /needs the evidence/,
  });
});

test('a refused origin does not repeat its credentials', async () => {
  const refusal = await observeContext(emptyContext(), { origin: 'http://user:invented-pass@127.0.0.1' }).catch(
    (error) => error,
  );
  assert.ok(refusal instanceof TypeError);
  assert.doesNotMatch(refusal.message, /invented-pass/);
});

test('observeContext refuses another browser engine and a value that is no context', async () => {
  const firefox = emptyContext({ browserName: 'firefox' });
  await assert.rejects(observeContext(firefox, { origin: ORIGIN }), /needs a Chromium browser.*firefox/);
  assert.equal(listening(firefox), 0);
  await assert.rejects(observeContext({}, { origin: ORIGIN }), /requires a Playwright browser context/);
});

test('close() removes every context listener and keeps the last report', async () => {
  const context = emptyContext();
  const observation = await observeContext(context, {
    origin: ORIGIN,
    expectedConsole: [{ message: 'Sample widget: no data', evidence, id: 'no-data' }],
  });
  assert.ok(listening(context) > 0);
  assert.equal((await observation.settle({ timeout: 0 })).busy.length, 0);
  await assert.rejects(observation.settle({ timeoutMs: 1 }), /did you mean 'timeout'/);
  await assert.rejects(observation.settle({ timeout: -1 }), TypeError);

  const stopping = observation.close();
  assert.equal(observation.close(), stopping, 'a second close() is the same stop');
  await stopping;
  assert.equal(listening(context), 0);
  const report = await observation.result();
  assert.equal(report.passed, false);
  assert.deepEqual(report.failures, ['pages', 'unmatchedExpectedConsole'], 'a report about no page is not a pass');
  assert.deepEqual(report.unmatchedExpectedConsole, ['no-data']);
  await assert.rejects(observation.settle(), /closed/);
});

test('requests of a window that never became a page fail the report', async () => {
  const context = emptyContext();
  const observation = await observeContext(context, { origin: ORIGIN });
  const window = {};
  const request = { frame: () => ({ page: () => window }) };
  context.emit('request', request);
  context.emit('requestfailed', request);
  const { settled } = await observation.settle({ timeout: 0 });
  assert.equal(settled, false);
  for (const report of [await observation.result(), await observation.close().then(() => observation.result())]) {
    assert.ok(report.failures.includes('observationErrors'));
    assert.deepEqual(report.observationErrors, [
      'Requests of a new window were not observed: 1 request belongs to a window that was not reported as a page.',
    ]);
  }
});
