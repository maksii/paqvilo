// @test-kind observation: recorded live 2026-12-22, two equal runs: a URL-encoded POST to a normal page, without a form target, answers the page
import test from 'node:test';
import assert from 'node:assert/strict';
import { drainFixture } from '../testing/owned-fixture.mjs';
import { monitorPortal, monitorState, startMonitorRuntime } from './support/monitor-runtime.mjs';

const ROW = '11111111-1111-4111-8111-000000000001';

async function start(t) {
  const closers = [];
  t.after(() => drainFixture(closers));
  const files = monitorPortal({ name: 'Orders', source: 'Q[{{ request.params.q }}]' });
  const state = monitorState({ rows: [{ x_itemid: ROW, x_name: 'stored' }] });
  const { sim } = await startMonitorRuntime(closers, { prefix: 'page-post-', files, state });
  const send = async (body, headers = {}) => {
    const response = await fetch(sim.url + '/', { method: 'POST', body, headers });
    return { status: response.status, text: await response.text() };
  };
  return { sim, send };
}

test('a URL-encoded post without a form target renders the page with its values', async (t) => {
  const { sim, send } = await start(t);
  const before = structuredClone(sim.store.snapshot().tables.x_item);
  const answer = await send(new URLSearchParams({ q: 'a&b', x_itemid: ROW, x_name: 'posted' }));
  assert.equal(answer.status, 200, answer.text.slice(0, 200));
  assert.match(answer.text, /Q\[a&amp;b\]/);
  assert.match(answer.text, /<html/i, 'the page keeps its header and footer');
  assert.deepEqual(sim.store.snapshot().tables.x_item, before);
});

// @test-kind security: a post that names a form target is a form submission, which needs the page's anti-forgery token
test('a post with a form target and no token stays refused', async (t) => {
  const { send } = await start(t);
  const answer = await send(new URLSearchParams({ __EVENTTARGET: 'ctl00$InsertButton', q: 'forged' }));
  assert.ok(answer.status >= 400, String(answer.status));
  assert.doesNotMatch(answer.text, /forged/);
});

// @test-kind unproven: a JSON body to a page with header and footer was not recorded and stays refused
test('a JSON post to a page with header and footer stays refused', async (t) => {
  const { send } = await start(t);
  assert.equal((await send('{"q":"x"}', { 'content-type': 'application/json' })).status, 400);
});
