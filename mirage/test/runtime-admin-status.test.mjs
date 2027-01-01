// @test-kind contract: Paqvilo's own runtime administration router, its status answer and the order of its token gate
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRuntimeAdminRouter, diagnosticsOfTrace } from '../lib/runtime-admin.mjs';
import { createStaffSessionHandler } from '../lib/staff-session.mjs';
import { DataStore } from '../lib/data.mjs';
import { pagedRecordsOf } from '../lib/record-tables.mjs';

test('unsorted administration pages only read their own dense records and still respect holes and custom permissions', async (t) => {
  const store = new DataStore({ state: { mappings: { item: { idColumn: 'itemid' } }, tables: {} } });
  t.after(() => store.close());
  const rows = store.ensureRecordSession().from(Array.from({ length: 101 }, (_, itemid) => ({ itemid })));
  store.state.tables.item = rows;
  const reads = t.mock.method(pagedRecordsOf(rows), 'at');
  let result;
  const router = createRuntimeAdminRouter({
    store,
    json: (_res, status, value) => {
      assert.equal(status, 200);
      result = value;
    },
    csrf: () => 'invented',
  });
  const page = async () => {
    const url = new URL('http://127.0.0.1/_sim/api/records/item?page=99&pageSize=3');
    await router({ method: 'GET', headers: {} }, {}, url);
    return [result.total, result.page, result.items.map((item) => item.itemid)];
  };
  assert.deepEqual(await page(), [101, 34, [99, 100]]);
  assert.equal(reads.mock.callCount(), 2);
  delete rows[0];
  assert.deepEqual(await page(), [100, 34, [100]]);
  rows[0] = { itemid: 0 };
  const original = store.rows.bind(store);
  store.rows = (...args) => {
    const selected = original(...args);
    selected.pop();
    return selected;
  };
  assert.deepEqual(await page(), [100, 34, [99]]);
  assert.equal(rows.length, 101);
  delete store.rows;
  store.allowed = (_entity, _operation, row) => row.itemid < 5;
  assert.deepEqual(await page(), [5, 2, [3, 4]]);
  store.rows = function* () {
    yield rows[2];
    yield rows[1];
  };
  assert.deepEqual(await page(), [2, 1, [2, 1]]);
});

test('the status route encodes chunks from the resolved value of an asynchronous status provider', async () => {
  const encoded = [];
  let answered;
  const router = createRuntimeAdminRouter({
    store: {},
    json: (_res, status, value, _headers, options) => {
      answered = { status, value, chunks: options?.chunks };
    },
    jsonObjectBody: async () => ({}),
    change: (fn) => fn(),
    csrf: () => 'invented-token',
    status: async () => ({ ready: true, site: 'Invented' }),
    statusChunks: (value) => {
      encoded.push(value);
      return [JSON.stringify(value)];
    },
  });
  const served = await router({ method: 'GET', headers: {} }, {}, new URL('http://127.0.0.1/_sim/api/status'));
  assert.equal(served, true);
  assert.deepEqual(encoded, [{ ready: true, site: 'Invented' }]);
  assert.deepEqual(answered, {
    status: 200,
    value: { ready: true, site: 'Invented' },
    chunks: ['{"ready":true,"site":"Invented"}'],
  });
});

// @test-kind security: the staff-session route checks its own CSRF token, so the router lets it answer before the admin token gate
test('the staff-session route answers a write with its own token, and the admin token gate still rejects other writes', async () => {
  const answered = [];
  const json = (_res, status, value) => answered.push({ status, value });
  const router = createRuntimeAdminRouter({
    store: {},
    json,
    jsonObjectBody: async () => ({}),
    change: (fn) => fn(),
    csrf: () => 'admin-x',
    status: async () => ({ ready: true }),
    statusChunks: (value) => [JSON.stringify(value)],
    staffSession: async (req, res, url) => {
      if (url.pathname !== '/_sim/api/dataverse/session') return false;
      const allowed = req.headers['x-sim-csrf'] === 'apps-y';
      json(res, allowed ? 200 : 403, { allowed });
      return true;
    },
  });
  const served = await router(
    { method: 'POST', headers: { 'x-sim-csrf': 'apps-y' } },
    {},
    new URL('http://127.0.0.1/_sim/api/dataverse/session'),
  );
  assert.equal(served, true);
  assert.deepEqual(answered, [{ status: 200, value: { allowed: true } }]);
  await assert.rejects(
    router({ method: 'POST', headers: { 'x-sim-csrf': 'apps-y' } }, {}, new URL('http://127.0.0.1/_sim/api/config')),
    { status: 403 },
  );
  assert.equal(answered.length, 1);
});

// @test-kind security: the staff-session route checks its CSRF token before its method, so a caller without the token learns nothing about the allowed methods
test('the staff-session route refuses a PUT or PATCH without its token as the token error, and answers 405 only with it', async () => {
  const answered = [];
  const json = (_res, status, value) => answered.push({ status, value });
  const router = createRuntimeAdminRouter({
    store: {},
    json,
    jsonObjectBody: async () => ({}),
    change: (fn) => fn(),
    csrf: () => 'admin-x',
    staffSession: createStaffSessionHandler({ sessions: {}, csrf: () => 'apps-y', json, readBody: async () => ({}) }),
  });
  const url = new URL('http://127.0.0.1/_sim/api/dataverse/session');
  for (const method of ['PUT', 'PATCH']) {
    await assert.rejects(router({ method, headers: {} }, {}, url), {
      status: 403,
      code: 'INVALID_REQUEST',
      message: 'Missing simulator CSRF token.',
    });
    assert.equal(await router({ method, headers: { 'x-sim-csrf': 'apps-y' } }, {}, url), true);
  }
  assert.deepEqual(answered, [
    { status: 405, value: { error: { message: 'Method not allowed.', code: 'MethodNotAllowed' } } },
    { status: 405, value: { error: { message: 'Method not allowed.', code: 'MethodNotAllowed' } } },
  ]);
});

test('the records route answers UnknownEntity for names inherited from Object.prototype', async () => {
  const store = new DataStore({ state: { mappings: { item: { idColumn: 'itemid' } }, tables: { item: [] } } });
  const answered = [];
  const router = createRuntimeAdminRouter({
    store,
    json: (_res, status, value) => answered.push({ status, value }),
    jsonObjectBody: async () => ({}),
    change: (fn) => fn(),
    csrf: () => 'admin-x',
  });
  await assert.rejects(
    router({ method: 'GET', headers: {} }, {}, new URL('http://127.0.0.1/_sim/api/records/toString/x')),
    { status: 404, code: 'UnknownEntity' },
  );
  await assert.rejects(
    router(
      { method: 'POST', headers: { 'x-sim-csrf': 'admin-x' } },
      {},
      new URL('http://127.0.0.1/_sim/api/records/hasOwnProperty'),
    ),
    { status: 404, code: 'UnknownEntity' },
  );
  assert.deepEqual(answered, []);
});

test('linked records use the sorted page of the exact key without changing ordinary search or paging', async () => {
  const store = new DataStore({
    state: {
      mappings: { item: { idColumn: 'itemid' } },
      tables: {
        item: [
          { itemid: 'target', name: 'Zulu' },
          { itemid: 'first', name: 'Alpha', parent: 'target' },
          { itemid: 'second', name: 'Bravo', parent: 'target' },
        ],
      },
    },
  });
  let result;
  const router = createRuntimeAdminRouter({
    store,
    json: (_res, status, value) => {
      assert.equal(status, 200);
      result = value;
    },
    csrf: () => 'invented',
  });
  const search = async (query) => {
    const url = new URL('http://127.0.0.1/_sim/api/records/item?pageSize=1&sort=name&search=TARGET' + query);
    await router({ method: 'GET', headers: {} }, {}, url);
    assert.equal(result.total, 3);
    assert.equal(result.items.length, 1);
    return [result.page, result.items[0].itemid];
  };
  assert.deepEqual(await search(''), [1, 'first']);
  assert.deepEqual(await search('&focus=id'), [3, 'target']);
  assert.deepEqual(await search('&page=2'), [2, 'second']);
});

// @test-kind security: the administration gate refuses any token that is not exact
test('the administration token gate accepts the exact token and refuses every variant as a wrong token', async () => {
  const router = createRuntimeAdminRouter({
    store: {},
    json: () => {},
    jsonObjectBody: async () => ({}),
    change: (fn) => fn(),
    csrf: () => 'admin-x',
    status: async () => ({ ready: true }),
    statusChunks: (value) => [JSON.stringify(value)],
  });
  const outcome = async (token) => {
    try {
      await router(
        { method: 'POST', headers: { 'x-sim-csrf': token } },
        {},
        new URL('http://127.0.0.1/_sim/api/config'),
      );
      return 'served';
    } catch (error) {
      return error.status;
    }
  };
  assert.notEqual(await outcome('admin-x'), 403);
  for (const token of ['admin-xy', 'admin-', 'admin-z', '', ['admin-x']])
    assert.equal(await outcome(token), 403, String(token));
});

// @test-kind contract: findings are filtered by trace id on every host
test('diagnosticsOfTrace narrows findings, their counts and the listed requests to one trace', () => {
  const answer = {
    diagnostics: [
      { code: 'PAGE_NOT_FOUND', traceId: 'trace-a' },
      { code: 'OBSERVATION' },
      { code: 'PAGE_NOT_FOUND', traceId: 'trace-b' },
      { code: 'PAGE_NOT_FOUND', traceId: 'trace-a' },
    ],
    byCode: { PAGE_NOT_FOUND: 3, OBSERVATION: 1 },
    requests: [
      { id: 1, traceId: 'trace-a' },
      { id: 2, traceId: 'trace-b' },
    ],
  };
  assert.equal(diagnosticsOfTrace(answer, undefined), answer, 'no trace id: the answer is unchanged');
  assert.equal(diagnosticsOfTrace(answer, ''), answer, 'an empty trace id: the answer is unchanged');
  assert.deepEqual(diagnosticsOfTrace(answer, 'trace-a'), {
    diagnostics: [
      { code: 'PAGE_NOT_FOUND', traceId: 'trace-a' },
      { code: 'PAGE_NOT_FOUND', traceId: 'trace-a' },
    ],
    byCode: { PAGE_NOT_FOUND: 2 },
    requests: [{ id: 1, traceId: 'trace-a' }],
  });
  const withoutRequests = diagnosticsOfTrace({ diagnostics: answer.diagnostics, byCode: {} }, 'trace-b');
  assert.deepEqual(withoutRequests, {
    diagnostics: [{ code: 'PAGE_NOT_FOUND', traceId: 'trace-b' }],
    byCode: { PAGE_NOT_FOUND: 1 },
  });
});

// @test-kind contract: findings are filtered by trace id on every host
test('the diagnostics route answers only the findings of the trace it names', async () => {
  const answered = [];
  const diagnostics = [
    { code: 'PAGE_NOT_FOUND', traceId: 'trace-a' },
    { code: 'OBSERVATION', traceId: 'trace-b' },
  ];
  const router = createRuntimeAdminRouter({
    store: {},
    json: (_res, status, value) => answered.push({ status, value }),
    jsonObjectBody: async () => ({}),
    change: (fn) => fn(),
    csrf: () => 'admin-x',
    diagnostics: () => ({ diagnostics, byCode: { PAGE_NOT_FOUND: 1, OBSERVATION: 1 } }),
  });
  const get = (query) =>
    router({ method: 'GET', headers: {} }, {}, new URL(`http://127.0.0.1/_sim/api/diagnostics${query}`));
  assert.equal(await get('?traceId=trace-a'), true);
  assert.deepEqual(answered.at(-1), {
    status: 200,
    value: { diagnostics: [diagnostics[0]], byCode: { PAGE_NOT_FOUND: 1 } },
  });
  assert.equal(await get(''), true);
  assert.deepEqual(answered.at(-1), {
    status: 200,
    value: { diagnostics, byCode: { PAGE_NOT_FOUND: 1, OBSERVATION: 1 } },
  });
});
