// @test-kind contract: a wait that reaches its limit names the open requests of the runtime, what each waits for and the last finished ones (docs/public-api.md, "What an open request waits for")
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { createOpenRequests, requestWaits, requestsText } from '../lib/open-requests.mjs';
import { createTraceStore } from '../lib/trace-store.mjs';
import { HELD_TASK, portalWithHeldTask, waiters } from './support/held-row.mjs';

const ROUTE = `/_api/x_tasks(${HELD_TASK})`;

test('a runtime names its open requests, the row that one of them waits for and the last five finished ones', async (t) => {
  const { app, patch, first, release } = await portalWithHeldTask(t);
  let second;
  const report = async () => (await fetch(`${app.url}/_sim/api/requests`)).json();
  try {
    for (let number = 0; number < 6; number++) await (await fetch(`${app.url}/?secret=invented-${number}`)).text();
    const waits = waiters(t, app.store);
    second = patch({ x_note: 'written' });
    await waits;
    const { open, finished } = await report();
    assert.deepEqual(
      open.map(({ method, path, handler }) => [method, path, handler]),
      [
        ['PATCH', ROUTE, 'running'],
        ['PATCH', ROUTE, 'running'],
      ],
    );
    assert.ok(open.every(({ ageMs }) => Number.isInteger(ageMs) && ageMs >= 0));
    assert.deepEqual(open[1].waitsFor, ['the lock of a row of x_task']);
    assert.deepEqual(
      finished.map(({ method, path, status }) => [method, path, status]),
      Array.from({ length: 5 }, () => ['GET', '/', 200]),
    );
    assert.ok(finished.every(({ durationMs }) => durationMs >= 0));
    assert.doesNotMatch(JSON.stringify({ open, finished }), /invented-|written|Second/, 'no query value and no body');

    // simulator.settle() says the same when its limit ends while they are open. It waits for background jobs, here one
    // that never ends, and not for requests.
    t.mock.method(app.store.scheduler, 'drain', () => new Promise(() => {}), { times: 1 });
    await assert.rejects(app.settle({ timeoutMs: 50 }), (error) => {
      assert.equal(error.code, 'SettleTimeout');
      assert.deepEqual(error.requests.open[1].waitsFor, ['the lock of a row of x_task']);
      assert.match(
        error.message,
        /Open in the runtime: PATCH .*waits for the lock of a row of x_task\)\. Last finished: /,
      );
      return true;
    });
  } finally {
    // A failed assertion must not leave them waiting, or the runtime never closes.
    release();
  }
  await Promise.all([first, second]);
  assert.deepEqual((await report()).open, []);
});

test('an open request names the plug-in step, flow or call that runs for it, without what runs in the background', async () => {
  let time = 1000;
  const traces = createTraceStore();
  const requests = createOpenRequests({ traces, now: () => time });
  const res = new EventEmitter();
  const root = traces.start({ kind: 'http', name: 'GET /orders' });
  const request = requests.begin({ method: 'GET', path: '/orders', res, spanId: () => root.spanId });
  const waitsFor = () => requests.report([]).open[0].waitsFor;
  time += 250;
  assert.deepEqual(requests.report([]).open, [
    { method: 'GET', path: '/orders', ageMs: 250, handler: 'not started', waitsFor: [] },
  ]);
  request.handling();
  const under = (parent, kind, name, more) => traces.start({ kind, name, parentSpanId: parent.spanId, ...more });
  const step = under(root, 'plugin-step', 'Invented.Step');
  const stored = under(step, 'store', 'update');
  const call = under(stored, 'http-out', 'POST http://127.0.0.1:7071/api/orders?code=invented');
  under(under(root, 'job', 'later', { async: true }), 'flow-run', 'Background flow');
  assert.deepEqual(waitsFor(), ['plug-in step Invented.Step > answer of POST http://127.0.0.1:7071/api/orders']);
  call.end();
  assert.deepEqual(waitsFor(), ['plug-in step Invented.Step']);
  stored.end();
  step.end();
  assert.deepEqual(waitsFor(), []);

  request.run(() => {
    const done = requestWaits('an invented lock');
    assert.deepEqual(waitsFor(), ['an invented lock']);
    done();
  });
  assert.deepEqual(waitsFor(), []);
  requestWaits('nobody')();
  request.handled();
  assert.equal(requests.report([]).open[0].handler, 'ended');
  res.emit('close');
  assert.match(requestsText(requests.report([])), /^The runtime has no open portal request\.$/);
});
