// @test-kind contract: dataverse.readCache changes how long a repeated record read takes and nothing in its answer
import assert from 'node:assert/strict';
import test from 'node:test';
import { createReadCache } from '../lib/dataverse-read-cache.mjs';
import {
  APP,
  batchOf,
  comparable,
  HEADERS,
  random,
  readOf,
  rowId,
  ROWS,
  twoListeners,
  writeOf,
  xml,
} from './support/two-listeners.mjs';

// More steps: PAQVILO_READ_CACHE_STEPS=6000 node --test mirage/test/dataverse-read-cache.test.mjs
const STEPS = Number(process.env.PAQVILO_READ_CACHE_STEPS ?? 500);

test('a kept answer is the answer of a listener that keeps none, through random reads and writes of several users', async (t) => {
  const organization = await twoListeners(t, 'RANDOM');
  const { kept, plain, call } = organization;
  const r = random(Number(process.env.PAQVILO_READ_CACHE_SEED ?? 11));
  const counts = { reads: 0, writes: 0, applied: 0, status: new Map() };
  const spans = kept.organization.api.store.traces;
  assert.equal(spans.enabled, true);
  const recent = [];
  for (let step = 0; step < STEPS; step++) {
    if (r.next() < 0.12) {
      const [method, target, body] = writeOf(r, organization);
      counts.writes++;
      if (method === 'state') await target();
      else if (method === 'batch') {
        const answer = await call(kept, null, 'POST', '$batch', {
          headers: { 'content-type': 'multipart/mixed; boundary=b' },
          body: batchOf(target, kept.origin),
        });
        assert.match(answer.text, /HTTP\/1\.1 400/);
      } else {
        const answer = await call(r.of([kept, plain]), null, method, target, { body });
        if (answer.status < 300) counts.applied++;
      }
    }
    // Most reads repeat a recent one, some of another user.
    const read =
      recent.length > 5 && r.next() < 0.7
        ? { ...r.of(recent.slice(-12)), ...(r.next() < 0.3 ? { user: r.below(6) } : {}) }
        : { user: r.below(6), url: readOf(r), headers: r.of(HEADERS) };
    recent.push(read);
    const [first, second] = r.next() < 0.5 ? [kept, plain] : [plain, kept];
    const answers = new Map();
    for (const listener of [first, second])
      answers.set(listener, comparable(await call(listener, read.user, 'GET', read.url, read)));
    counts.reads++;
    counts.status.set(answers.get(plain).status, (counts.status.get(answers.get(plain).status) ?? 0) + 1);
    assert.deepEqual(answers.get(kept), answers.get(plain), `step ${step}: ${JSON.stringify(read)}`);
  }
  assert.ok(counts.applied > counts.writes / 4, `${counts.applied} of ${counts.writes} writes changed something`);
  assert.ok(counts.status.get(200) > counts.reads / 2);
  const { hits } = kept.readCache.status();
  assert.ok(hits > counts.reads / 5, `${hits} of ${counts.reads} reads used a kept answer`);
  assert.equal(plain.readCache, null);
  t.diagnostic(`${counts.reads} reads, ${hits} of them kept answers, ${counts.writes} writes`);
});

test('a kept answer counts for the service limits and writes the spans of the read again', async (t) => {
  const { kept, call, simulator, store } = await twoListeners(t, 'SPANS');
  const url = 'x_jobs?$select=x_name&$expand=x_siteid($select=x_name)&$top=3';
  const read = async () => {
    const answer = await call(kept, 0, 'GET', url);
    const header = (name) => answer.raw[answer.raw.findIndex((entry) => entry.toLowerCase() === name) + 1];
    return {
      answer,
      remaining: Number(header('x-ms-ratelimit-burst-remaining-xrm-requests')),
      trace: header('x-trace-id'),
    };
  };
  const [first, second] = [await read(), await read()];
  assert.equal(kept.readCache.status().hits, 1);
  assert.equal(second.answer.text, first.answer.text);
  assert.equal(second.remaining, first.remaining - 1);
  assert.notEqual(second.trace, first.trace);
  const PER_SPAN = new Set([
    'traceId',
    'spanId',
    'parentSpanId',
    'sequence',
    'startedAt',
    'durationMs',
    'links',
    'offsetMs',
    'requestId',
  ]);
  const shape = (value) => JSON.parse(JSON.stringify(value, (key, item) => (PER_SPAN.has(key) ? undefined : item)));
  const traceOf = (id) => shape(store.traces.tree(id).spans);
  assert.ok(traceOf(first.trace).length > 1);
  assert.deepEqual(traceOf(second.trace), traceOf(first.trace));
  assert.ok(simulator);
});

test('a kept answer needs a token that is valid at the time of the request', async (t) => {
  const { kept, call, clock } = await twoListeners(t, 'TOKEN');
  const authorization = `Bearer ${kept.issueAccessToken({ origin: kept.origin, appId: APP, audience: kept.origin, user: null })}`;
  const read = () => call(kept, null, 'GET', 'x_jobs?$top=1', { headers: { authorization } });
  assert.deepEqual([(await read()).status, (await read()).status], [200, 200]);
  assert.equal(kept.readCache.status().hits, 1);
  clock.offset = 2 * 86_400_000;
  assert.equal((await read()).status, 401);
  clock.offset = 0;
  assert.equal((await read()).status, 200);
});

test('a failure rule answers before a kept answer', async (t) => {
  const { kept, call } = await twoListeners(t, 'FAULTS', { readCache: true, faults: [{ share: 0.5, answer: 503 }] });
  const seen = [];
  for (let n = 0; n < 20; n++) seen.push((await call(kept, 0, 'GET', 'x_jobs?$top=1')).status);
  const served = seen.filter((status) => status === 200).length;
  assert.ok(seen.lastIndexOf(503) > seen.indexOf(200), seen.join(' '));
  assert.equal(served + seen.filter((status) => status === 503).length, 20);
  assert.equal(kept.readCache.status().hits, served - 1);
});

test('a kept answer is used for the address that was called only', async (t) => {
  const publicOrigin = 'https://org.crm.example.com';
  const { kept, call, people } = await twoListeners(t, 'ADDRESS', { readCache: true, publicOrigins: [publicOrigin] });
  const token = kept.issueAccessToken({ origin: publicOrigin, appId: APP, audience: publicOrigin, user: people[0] });
  const publicly = { host: new URL(publicOrigin).host, authorization: `Bearer ${token}` };
  const read = async (headers) => {
    const headersOfPage = { prefer: 'odata.maxpagesize=2', ...headers };
    const { status, text } = await call(kept, 0, 'GET', 'x_jobs?$select=x_name', { headers: headersOfPage });
    assert.equal(status, 200, text);
    const body = JSON.parse(text);
    return [body['@odata.context'], body['@odata.nextLink']].map((address) => new URL(address).origin);
  };
  for (const [headers, origin] of [
    [{}, kept.origin],
    [publicly, publicOrigin],
    [{}, kept.origin],
    [publicly, publicOrigin],
  ])
    assert.deepEqual(await read(headers), [origin, origin]);
  assert.equal(kept.readCache.status().hits, 2);
});

// @test-kind contract: what is derived of the definitions follows the definitions and not the rows
test('the columns of a table are derived again for a change of definitions, not for a row', async (t) => {
  const { kept, call, store } = await twoListeners(t, 'DEFINITIONS');
  const { metadata } = kept.organization.api;
  const change = async (method, url, body) => {
    const { status, text } = await call(kept, null, method, url, { body });
    assert.ok(status < 300, text);
  };
  const fields = metadata.recordFields('x_job');
  await change('PATCH', `x_jobs(${rowId(1, 3)})`, { x_note: 'other' });
  assert.equal(metadata.recordFields('x_job'), fields);
  assert.equal(fields.new_added, undefined);
  await change('POST', "EntityDefinitions(LogicalName='x_job')/Attributes", {
    '@odata.type': 'Microsoft.Dynamics.CRM.StringAttributeMetadata',
    SchemaName: 'new_Added',
    MaxLength: 50,
    DisplayName: { LocalizedLabels: [{ Label: 'Added', LanguageCode: 1033 }] },
  });
  assert.ok(metadata.recordFields('x_job').new_added);
  const revisions = [store.definitionsRevision()];
  const advances = () => revisions.push(store.definitionsRevision()) && revisions.at(-1) !== revisions.at(-2);
  await change('PATCH', `x_jobs(${rowId(1, 4)})`, { x_note: 'other' });
  assert.equal(advances(), false, 'a row of a custom table');
  await change('POST', 'teams', { name: 'Contoso team' });
  assert.equal(advances(), true, 'a row of a standard table');
  await store.transact(() => (store.state.settings.currencySymbol = 'kr'));
  assert.equal(advances(), true, 'a section of the state');
});

// @test-kind contract: the rows a caller may list are tested once for several reads and again after what they follow changed
test('the roles of a caller are asked once for the rows of a table until a change of the rows or of the roles', async (t) => {
  const { plain, call, people, store } = await twoListeners(t, 'ROWS');
  const { principals } = plain.organization.api;
  const readFilter = principals.readFilter;
  let tested = 0;
  principals.readFilter = (args) => {
    const filter = readFilter.call(principals, args);
    if (args.entity !== 'x_job' || !filter) return filter;
    return Object.assign((row) => {
      tested++;
      return filter(row);
    }, filter);
  };
  // Reader 3 reads its own rows only.
  const read = async (top) => {
    tested = 0;
    const answer = await call(plain, 3, 'GET', `x_jobs?$select=x_name&$orderby=x_name&$top=${top}`);
    return { rows: JSON.parse(answer.text).value.map((row) => row.x_jobid), tested };
  };
  const first = await read(1000);
  assert.equal(first.tested, ROWS);
  assert.deepEqual(await read(999), { rows: first.rows, tested: 0 });
  const other = store.state.tables.x_job.find((row) => !first.rows.includes(row.x_jobid)).x_jobid;
  const assign = (user) => ({ 'ownerid@odata.bind': `/systemusers(${people[user].systemuserid})` });
  assert.equal((await call(plain, null, 'PATCH', `x_jobs(${other})`, { body: assign(3) })).status, 204);
  const second = await read(1000);
  assert.deepEqual([second.rows.length, second.tested], [first.rows.length + 1, ROWS]);
  // Rows that a failed transaction changed are put back, and the lists built beside it with them.
  const { promise: open, resolve: finish } = Promise.withResolvers();
  const { promise: changed, resolve: started } = Promise.withResolvers();
  const running = store.transact(async () => {
    for (const row of store.state.tables.x_job) row.ownerid = { ...row.ownerid, id: people[4].systemuserid };
    started();
    await open;
    throw new Error('undone');
  });
  running.catch(() => {});
  await changed;
  await read(1000);
  finish();
  await assert.rejects(running, /undone/);
  assert.deepEqual((await read(1000)).rows, second.rows);
  const role = `systemusers(${people[3].systemuserid})/systemuserroles_association/$ref`;
  const all = { '@odata.id': `${plain.origin}/api/data/v9.2/roles(b0b0b0b0-0000-4000-8000-000000000000)` };
  assert.equal((await call(plain, null, 'POST', role, { body: all })).status, 204);
  assert.equal((await read(1000)).rows.length, ROWS);
});

test('an answer is not kept beside an open transaction, and one kept before it stays the committed one', async (t) => {
  const { kept, call, store } = await twoListeners(t, 'OPEN');
  const known = 'x_jobs?$select=x_note&$orderby=x_name&$top=3',
    other = 'x_jobs?$select=x_note&$orderby=x_name&$top=4';
  const before = await call(kept, 0, 'GET', known);
  const { promise: open, resolve: finish } = Promise.withResolvers();
  const { promise: changed, resolve: started } = Promise.withResolvers();
  const running = store.transact(async () => {
    for (const row of store.state.tables.x_job) row.x_note = 'not committed';
    started();
    await open;
    throw new Error('undone');
  });
  running.catch(() => {});
  await changed;
  assert.equal((await call(kept, 0, 'GET', known)).text, before.text);
  assert.equal((await call(kept, 0, 'GET', other)).status, 200);
  assert.equal(kept.readCache.status().answers, 1);
  finish();
  await assert.rejects(running, /undone/);
  assert.equal((await call(kept, 0, 'GET', known)).text, before.text);
  assert.doesNotMatch((await call(kept, 0, 'GET', other)).text, /not committed/);
});

// A cache over an invented store: each part of what it follows is a value of the test.
function invented(options = {}) {
  const world = { now: 1000, ran: 1000, revision: 'a', pending: false, reads: 0 };
  const store = {
    outsideReads: 0,
    started: 0,
    transactionsStarted: () => store.started,
    transactionPending: () => world.pending,
    clock: { now: () => world.now },
  };
  const cache = createReadCache({ store, revision: () => world.revision, elapsed: () => world.ran, ...options });
  const read = async (
    query = '',
    { user = 'u1', caller = user, headers = {}, kind = 'collection', during, ...rest } = {},
  ) => {
    const before = world.reads;
    const result = await cache.read(
      {
        method: 'GET',
        route: { kind },
        url: new URL(`http://localhost/api/data/v9.2/x_jobs?${query}`),
        origin: 'http://localhost',
        headers,
        user: { systemuserid: user },
        caller: { systemuserid: caller },
        ...rest,
      },
      async () => {
        world.reads++;
        await during?.();
        return { status: 200, headers: {}, body: { value: [{ n: world.reads }] } };
      },
    );
    cache.written(result, 'application/json');
    return world.reads === before ? 'kept' : 'read';
  };
  return { world, store, cache, read, twice: async (...args) => [await read(...args), await read(...args)] };
}

test('an answer is used for the same request of the same caller only', async () => {
  const { read, twice, world } = invented();
  assert.deepEqual(await twice('$top=1'), ['read', 'kept']);
  assert.equal(await read('$top=2'), 'read');
  assert.equal(await read('$top=1', { user: 'u2' }), 'read');
  assert.equal(await read('$top=1', { user: 'u1', caller: 'u2' }), 'read');
  assert.equal(await read('$top=1', { identity: { dataverse: { appId: 'other' } } }), 'read');
  for (const headers of [
    { prefer: 'odata.maxpagesize=2' },
    { accept: 'application/json;odata.metadata=none' },
    { 'accept-language': 'de-DE' },
    { 'if-none-match': 'W/"1"' },
    { consistency: 'Strong' },
    { 'mscrm.suppressduplicatedetection': 'true' },
    { 'x-contoso': 'not known' },
  ])
    assert.deepEqual(await twice('$top=1', { headers }), ['read', 'kept'], JSON.stringify(headers));
  assert.equal(
    await read('$top=1', { headers: { 'x-ms-client-request-id': 'other', authorization: 'other' } }),
    'kept',
  );
  world.revision = 'b';
  assert.equal(await read('$top=1'), 'read');
});

test('a query that names the time, a view, a token or an unknown option is never kept', async () => {
  const { twice } = invented();
  const fetch = (condition) =>
    `fetchXml=${xml(`<fetch><entity name="x_job"><filter>${condition}</filter></entity></fetch>`)}`;
  for (const query of [
    "$filter=Microsoft.Dynamics.CRM.LastXHours(PropertyName='x_when',PropertyValue=2)",
    "$filter=Microsoft.Dynamics.CRM.Today(PropertyName='x_when')",
    "$expand=x_job_site($filter=Microsoft.Dynamics.CRM.ThisWeek(PropertyName='x_when'))",
    '$filter=x_when gt now()',
    "$filter=x_when gt '10:30'",
    "$filter=x_when gt @p&@p='10:30'",
    "$filter=Microsoft.Dynamics.CRM.On(PropertyName='x_when',PropertyValue='5.1')",
    "$filter=Microsoft.Dynamics.CRM.Between(PropertyName='x_when',PropertyValues=['PT5H','PT6H'])",
    'savedQuery=11111111-1111-4111-8111-111111111111',
    'userQuery=11111111-1111-4111-8111-111111111111',
    '$deltatoken=1',
    'UnMaskedData=true',
    '$search=a',
    fetch('<condition attribute="x_when" operator="last-x-hours" value="2"/>'),
    fetch("<condition attribute='x_when' operator='today'/>"),
    fetch('<condition attribute="x_when" operator="&#116;oday"/>'),
    fetch('<condition attribute="x_when" operator="eq" value="10:30"/>'),
  ])
    assert.deepEqual(await twice(query), ['read', 'read'], query);
  assert.deepEqual(await twice('', { headers: { prefer: 'odata.track-changes' } }), ['read', 'read']);
  assert.deepEqual(await twice('', { method: 'POST' }), ['read', 'read']);
  assert.deepEqual(await twice('', { embedded: true }), ['read', 'read']);
  assert.deepEqual(await twice('', { kind: 'property' }), ['read', 'read']);
  assert.deepEqual(await twice('$filter=x_when gt 2026-01-01T10:30:00Z'), ['read', 'kept']);
  assert.deepEqual(await twice(fetch('<condition attribute="x_kind" operator="eq" value="1"/>')), ['read', 'kept']);
});

test('a read that followed more than the committed rows is not kept', async () => {
  const { store, twice, world, read } = invented();
  assert.deepEqual(await twice('$top=1', { during: () => store.outsideReads++ }), ['read', 'read']);
  assert.deepEqual(await twice('$top=2', { during: () => store.started++ }), ['read', 'read']);
  assert.deepEqual(await twice('$top=3', { during: () => (world.revision += 'x') }), ['read', 'read']);
  world.pending = true;
  assert.deepEqual(await twice('$top=4'), ['read', 'read']);
  world.pending = false;
  world.revision = null;
  assert.deepEqual(await twice('$top=5'), ['read', 'read']);
  world.revision = 'z';
  assert.deepEqual(await twice('$top=5'), ['read', 'kept']);
  world.pending = true;
  assert.equal(await read('$top=5'), 'kept');
});

test('a clock that was set drops every answer, one that runs drops none', async () => {
  const { world, read } = invented();
  assert.equal(await read(), 'read');
  world.now += 3_600_000;
  world.ran += 3_600_000;
  assert.equal(await read(), 'kept');
  world.now += 5000;
  assert.equal(await read(), 'read');
  world.now -= 5000;
  assert.equal(await read(), 'read');
});

test('the kept answers stay within their bytes and their number, the least recently used go first', async () => {
  const few = invented({ most: 2 });
  await few.read('$top=1');
  await few.read('$top=2');
  assert.equal(await few.read('$top=1'), 'kept');
  await few.read('$top=3');
  assert.equal(few.cache.status().answers, 2);
  assert.equal(await few.read('$top=1'), 'kept');
  assert.equal(await few.read('$top=2'), 'read');
  const small = invented({ largest: 4000 });
  for (let n = 0; n < 9; n++) {
    await small.read(`$top=${n}`);
    assert.ok(small.cache.status().bytes <= 4000);
  }
  assert.ok(small.cache.status().answers > 0);
});
