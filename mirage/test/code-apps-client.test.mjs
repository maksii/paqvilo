// @test-kind unproven: local model of the code-apps client; SDK query/result and metadata semantics still need exact official or native proof.

import test from 'node:test';
import assert from 'node:assert/strict';
import { configure, dataClient, getStatus } from '../lib/code-apps-client.js';

// @test-kind security: Paqvilo debug telemetry masks an invented unclosed connector key without retaining its secret suffix or unbounded length.
test('debug events mask long unclosed keys from connector operation paths', async (t) => {
  const original = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
  });
  const events = [];
  globalThis.fetch = async (url) =>
    url.endsWith('/context') ? new Response('{}', { headers: { 'x-sim-csrf': 'local-token' } }) : new Response('{}');
  configure({ app: 'sample', onEvent: (event) => events.push(event) });
  await dataClient.execute('reference', '('.repeat(20000) + 'private-unclosed-key', {});
  const path = events.at(-1).path;
  assert.equal(path.length, '/_apps/code/sample/connectors/reference/(...)'.length);
  assert.equal(path, '/_apps/code/sample/connectors/reference/(...)');
});

// @test-kind security: local diagnostic events omit fixture payloads/query values and isolate Paqvilo per-load session headers, including observer failures.
test('debug events omit payloads and query values, preserve failures and isolate per-load sessions', async (t) => {
  const original = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
  });
  const events = [],
    requests = [];
  globalThis.fetch = async (url, init) => {
    requests.push({ url, init });
    if (url.includes('/api/status')) return new Response('{}');
    if (url.endsWith('/context')) return new Response('{}', { headers: { 'x-sim-csrf': 'private-token' } });
    if (init.method === 'PATCH') return new Response('{"error":{"message":"private-message"}}', { status: 403 });
    return new Response('{"value":[]}');
  };
  configure({ app: 'first', onEvent: (event) => events.push(event) });
  await getStatus();
  assert.equal(requests.length, 1, 'public diagnostics do not require a context request');
  await dataClient.getAll('x_items', { filter: "x_name eq 'private-filter'" });
  await assert.rejects(dataClient.update('x_items', 'private-record', { x_name: 'private-body' }), /private-message/);
  assert.equal(events.at(-1).kind, 'request-error');
  assert.equal(events.at(-1).status, 403);
  assert.equal(events.at(-1).path, '/_apps/code/first/dataverse/x_items(...)');
  assert.doesNotMatch(JSON.stringify(events), /private-/);
  const session = requests[0].init.headers['x-paqvilo-code-app-session'];
  assert.ok(requests.every((r) => r.init.headers['x-paqvilo-code-app-session'] === session));
  configure({
    app: 'second',
    onEvent: () => {
      throw new Error('observer failure');
    },
  });
  await getStatus();
  assert.notEqual(requests.at(-1).init.headers['x-paqvilo-code-app-session'], session);
});

test('client sends context token and documented query options with paging', async (t) => {
  const original = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
  });
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    if (url.endsWith('/context')) return new Response('{}', { headers: { 'x-sim-csrf': 'local-token' } });
    return new Response(
      JSON.stringify({ value: [{ name: 'A' }], '@odata.count': 3, '@odata.nextLink': '/_api/items?$skiptoken=next' }),
    );
  };
  configure({ app: 'sample' });
  const result = await dataClient.getAll('items', {
    select: ['name'],
    filter: "name eq 'A'",
    orderBy: ['name desc'],
    top: 2,
    maxPageSize: 1,
    count: true,
  });
  assert.deepEqual(result, { data: [{ name: 'A' }], count: 3, skipToken: 'next' });
  const params = new URL(calls[1].url, 'http://localhost').searchParams;
  assert.equal(params.get('$filter'), "name eq 'A'");
  assert.equal(params.get('$orderby'), 'name desc');
  assert.equal(params.get('$top'), '2');
  assert.equal(params.get('$count'), 'true');
  assert.match(calls[1].init.headers.prefer, /odata.maxpagesize=1/);
  assert.equal(calls[1].init.headers['x-sim-csrf'], 'local-token');
  await dataClient.getAll('items', { skipToken: result.skipToken });
  assert.equal(new URL(calls[2].url, 'http://localhost').searchParams.get('$skiptoken'), 'next');
});

// @test-kind contract: the bounded Paqvilo client deliberately refuses its unsupported skip/expand options and malformed paging/count input instead of issuing an altered request.
test('unsupported options fail instead of silently changing the query', async () => {
  configure({ app: 'sample' });
  await assert.rejects(dataClient.getAll('items', { skip: 1 }), /does not support skip/);
  await assert.rejects(dataClient.getAll('items', { expand: 'owner' }), /Unsupported Mirage query option: expand/);
  await assert.rejects(dataClient.getAll('items', { maxPageSize: 0 }), /positive integer/);
  await assert.rejects(dataClient.getAll('items', { count: 'yes' }), /count must be a boolean/);
});

// @test-kind contract: the local fetch adapter preserves an invented HTTP 502/statusText when its response body cannot supply a JSON error envelope.
test('HTTP errors preserve status even when the response is not JSON', async (t) => {
  const original = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
  });
  globalThis.fetch = async (url) =>
    url.endsWith('/context')
      ? new Response('{}', { headers: { 'x-sim-csrf': 'token' } })
      : new Response('<html>failure</html>', { status: 502, statusText: 'Bad Gateway' });
  configure({ app: 'sample' });
  await assert.rejects(dataClient.getAll('items'), (error) => error.status === 502 && error.message === 'Bad Gateway');
});

// @test-kind security: Paqvilo browser configuration requires an app name and confines its target to the active origin before any native-host guarantee is considered.
test('configuration rejects missing app names and cross-origin browser targets', (t) => {
  const original = globalThis.location;
  t.after(() => {
    if (original === undefined) delete globalThis.location;
    else globalThis.location = original;
  });
  globalThis.location = { href: 'http://localhost:3000/app', origin: 'http://localhost:3000', search: '' };
  assert.throws(() => configure({ app: '' }), /non-empty app name/);
  assert.throws(() => configure({ app: 'sample', origin: 'https://example.invalid' }), /current origin/);
  assert.doesNotThrow(() => configure({ app: 'sample', origin: 'http://localhost:3000' }));
});

// @test-kind security: a controlled local reconfiguration gate prevents an old app context token from authorizing a request for the newly configured app.
test('reconfiguration while context is in flight never reuses the previous app token', async (t) => {
  const original = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
  });
  const requests = [];
  let release;
  let started;
  const pending = new Promise((resolve) => {
    release = resolve;
  });
  const arrived = new Promise((resolve) => {
    started = resolve;
  });
  globalThis.fetch = async (url, init) => {
    requests.push({ url, init });
    if (url === '/_apps/code/first/context') {
      started();
      await pending;
      return new Response('{}', { headers: { 'x-sim-csrf': 'first-token' } });
    }
    if (url === '/_apps/code/second/context') return new Response('{}', { headers: { 'x-sim-csrf': 'second-token' } });
    return new Response('{"value":[]}');
  };
  configure({ app: 'first' });
  const oldRequest = dataClient.getAll('items');
  await arrived;
  configure({ app: 'second' });
  release();
  await assert.rejects(oldRequest, /configuration changed/);
  await dataClient.getAll('items');
  assert.deepEqual(
    requests.map((request) => request.url),
    ['/_apps/code/first/context', '/_apps/code/second/context', '/_apps/code/second/dataverse/items'],
  );
  assert.equal(requests[2].init.headers['x-sim-csrf'], 'second-token');
});

test('optional SDK query fields set to undefined do not reject a valid read', async (t) => {
  const original = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
  });
  globalThis.fetch = async (url) =>
    url.endsWith('/context')
      ? new Response('{}', { headers: { 'x-sim-csrf': 'token' } })
      : new Response('{"value":[]}');
  configure({ app: 'sample' });
  assert.deepEqual(await dataClient.getAll('items', { partitionId: undefined, skip: undefined }), { data: [] });
});

// @test-kind security: a controlled local fetch gate rejects stale app data after Paqvilo configuration changes rather than exposing it through the new app session.
test('reconfiguration rejects an old app data response already in flight', async (t) => {
  const original = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
  });
  let release, started;
  const pending = new Promise((resolve) => {
    release = resolve;
  });
  const arrived = new Promise((resolve) => {
    started = resolve;
  });
  globalThis.fetch = async (url) => {
    if (url.endsWith('/context')) return new Response('{}', { headers: { 'x-sim-csrf': 'token' } });
    started();
    await pending;
    return new Response('{"value":[{"name":"old app"}]}');
  };
  configure({ app: 'first' });
  const oldRequest = dataClient.getAll('items');
  await arrived;
  configure({ app: 'second' });
  release();
  await assert.rejects(oldRequest, /configuration changed/);
});

// @test-kind security: invalid entity identifiers cannot escape the local Dataverse proxy path or trigger any fetch call.
test('entity set names cannot escape the Dataverse proxy path', async (t) => {
  const original = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
  });
  globalThis.fetch = () => assert.fail('invalid entity set must not issue a request');
  configure({ app: 'sample' });
  for (const name of ['../context', 'items?x=1', 'items/other', ''])
    await assert.rejects(dataClient.getAll(name), /Entity set must be a Dataverse identifier/);
});

// @test-kind security: local origins reject credentials, paths, query, fragment and non-HTTP schemes before fetch; an accepted loopback origin retains its canonical base.
test('explicit origins are canonicalized and invalid origin prefixes are rejected before fetch', async (t) => {
  const originalFetch = globalThis.fetch;
  const originalLocation = globalThis.location;
  t.after(() => {
    globalThis.fetch = originalFetch;
    if (originalLocation === undefined) delete globalThis.location;
    else globalThis.location = originalLocation;
  });
  globalThis.location = { href: 'http://localhost:3000/app', origin: 'http://localhost:3000', search: '' };
  const urls = [];
  globalThis.fetch = async (url) => {
    urls.push(url);
    return url.endsWith('/context')
      ? new Response('{}', { headers: { 'x-sim-csrf': 'token' } })
      : new Response('{"value":[]}');
  };
  configure({ app: 'sample', origin: 'http://localhost:3000/' });
  await dataClient.getAll('items');
  assert.deepEqual(urls, [
    'http://localhost:3000/_apps/code/sample/context',
    'http://localhost:3000/_apps/code/sample/dataverse/items',
  ]);
  for (const origin of [
    null,
    1,
    'http://localhost:3000/path',
    'http://localhost:3000/?q=1',
    'http://localhost:3000/#x',
    'http://user:pass@localhost:3000/',
    'ftp://localhost/',
  ])
    assert.throws(() => configure({ app: 'sample', origin }), /Origin must be/);
  assert.equal(urls.length, 2);
});

test('metadata requests select local entity metadata and filter requested columns', async (t) => {
  const original = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
  });
  const urls = [];
  globalThis.fetch = async (url) => {
    urls.push(url);
    if (url.endsWith('/context')) return new Response('{}', { headers: { 'x-sim-csrf': 'token' } });
    return new Response(
      JSON.stringify({ LogicalName: 'x_item', Attributes: [{ LogicalName: 'x_a' }, { LogicalName: 'x_b' }] }),
    );
  };
  configure({ app: 'sample' });
  const result = await dataClient.getEntityMetadata('x_item', {
    metadata: ['LogicalName'],
    schema: { columns: ['x_b'], oneToMany: true },
  });
  assert.deepEqual(result.data.Attributes, [{ LogicalName: 'x_b' }]);
  const url = new URL(urls[1], 'http://localhost');
  assert.equal(url.pathname, "/_apps/code/sample/dataverse/EntityDefinitions(LogicalName='x_item')");
  assert.equal(url.searchParams.get('$select'), 'LogicalName');
  assert.equal(url.searchParams.get('$expand'), 'Attributes,OneToManyRelationships');
  await assert.rejects(dataClient.getEntityMetadata('x_item', { schema: { columns: ['bad/name'] } }), /identifiers/);
});

// Each fresh module instance has its own gesture helper, so a test never inherits another test's window listeners.
let freshInstances = 0;
const freshClient = () => import(`../lib/code-apps-client.js?instance=${++freshInstances}`);

// A fetch stub whose context answer names the page's trace; every other call answers an empty collection.
function traceFetch(t) {
  const calls = [];
  const original = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
  });
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    if (url.endsWith('/context'))
      return new Response('{}', {
        headers: { 'x-sim-csrf': 'local-token', 'x-trace-id': 'trace-page', 'x-sim-span-id': 'span-page' },
      });
    return new Response('{"value":[]}');
  };
  return calls;
}

// A window that records its listeners, so a test delivers the gestures a browser would.
function stubWindow(t) {
  const listeners = [];
  globalThis.window = {
    addEventListener: (type, listener) => listeners.push({ type, listener }),
  };
  t.after(() => {
    delete globalThis.window;
  });
  return (type, event) => {
    for (const entry of listeners) if (entry.type === type) entry.listener(event);
  };
}

// @test-kind contract: the code app client sends the page's trace headers until the runtime's gesture helper has loaded
test('the code app client sends the page trace until the gesture helper loads', async (t) => {
  const { configure, dataClient } = await freshClient();
  const calls = traceFetch(t);
  stubWindow(t);
  let release;
  const pending = new Promise((resolve) => {
    release = resolve;
  });
  configure({ app: 'sample', loadModule: () => pending });
  await dataClient.getAll('x_items');
  assert.equal(calls.at(-1).init.headers['X-Trace-Id'], 'trace-page');
  assert.equal(calls.at(-1).init.headers['X-Sim-Parent-Trace'], 'span-page');
  release(await import('../lib/trace-gesture.js'));
  await pending;
});

// @test-kind contract: after the runtime's gesture helper loads, a trusted gesture starts an activity linked to the page span
test('a trusted gesture starts an activity once the gesture helper has loaded', async (t) => {
  const { configure, dataClient } = await freshClient();
  const calls = traceFetch(t);
  const dispatch = stubWindow(t);
  const loaded = import('../lib/trace-gesture.js');
  configure({ app: 'sample', loadModule: () => loaded });
  await loaded;
  await dataClient.getAll('x_items');
  dispatch('keydown', { isTrusted: false });
  await dataClient.getAll('x_items');
  assert.equal(calls.at(-1).init.headers['X-Trace-Id'], 'trace-page', 'an untrusted key changes nothing');
  dispatch('keydown', { isTrusted: true });
  await dataClient.getAll('x_items');
  assert.notEqual(calls.at(-1).init.headers['X-Trace-Id'], 'trace-page');
  assert.match(calls.at(-1).init.headers['X-Trace-Id'], /^[0-9a-f-]{36}$/);
  assert.equal(calls.at(-1).init.headers['X-Sim-Parent-Request'], 'span-page');
});

// @test-kind contract: the code app client works without the gesture helper and keeps the page headers when the import is refused
test('the code app client works when the gesture helper cannot be loaded', async (t) => {
  const { configure, dataClient } = await freshClient();
  const calls = traceFetch(t);
  const dispatch = stubWindow(t);
  const refused = Promise.reject(new Error('refused'));
  configure({ app: 'sample', loadModule: () => refused });
  await assert.rejects(refused, /refused/);
  dispatch('keydown', { isTrusted: true });
  await dataClient.getAll('x_items');
  assert.equal(calls.at(-1).init.headers['X-Trace-Id'], 'trace-page');
  assert.equal(calls.at(-1).init.headers['X-Sim-Parent-Trace'], 'span-page');
  assert.equal(calls.at(-1).init.headers['X-Sim-Parent-Request'], undefined);
});

// @test-kind contract: a gesture helper load that finishes after a newer configure() does not replace the newer helper
test('an older gesture helper load does not replace the helper of a newer configure()', async (t) => {
  const { configure, dataClient } = await freshClient();
  const calls = traceFetch(t);
  const helper = (name) => ({
    createGestureTrace: () => ({ headersFor: () => ({ 'X-Helper': name }), noteAnswer() {}, reset() {} }),
  });
  let finishFirst;
  let finishSecond;
  const first = new Promise((resolve) => {
    finishFirst = resolve;
  });
  const second = new Promise((resolve) => {
    finishSecond = resolve;
  });
  configure({ app: 'first', loadModule: () => first });
  configure({ app: 'second', loadModule: () => second });
  finishSecond(helper('second'));
  await second;
  finishFirst(helper('first'));
  await first;
  await dataClient.getAll('x_items');
  assert.equal(calls.at(-1).init.headers['X-Helper'], 'second');
});

// @test-kind contract: a page keeps one gesture helper: a repeated origin reuses it, and another origin reuses it too, so the window gets two listeners in all
test('repeated configure calls keep one gesture helper with one pointerdown and one keydown listener', async (t) => {
  const { configure } = await freshClient();
  const registered = [];
  globalThis.window = { addEventListener: (type) => registered.push(type) };
  t.after(() => {
    delete globalThis.window;
  });
  const loads = [];
  const loadModule = () => {
    const load = import('../lib/trace-gesture.js');
    loads.push(load);
    return load;
  };
  configure({ app: 'sample', origin: 'http://127.0.0.1:9001', loadModule });
  await loads[0];
  configure({ app: 'sample', origin: 'http://127.0.0.1:9001', loadModule });
  configure({ app: 'sample', origin: 'http://127.0.0.1:9002', loadModule });
  await Promise.all(loads);
  assert.equal(loads.length, 2, 'the repeated origin does not load again; the other origin loads once');
  assert.deepEqual(registered.sort(), ['keydown', 'pointerdown']);
});
